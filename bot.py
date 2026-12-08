"""Main CLI entry point for UK Schools Cold Email Outreach Automation.

Usage:
    python bot.py RESEARCH <N> [--user-id ID]
    python bot.py SEND <N> [--force] [--user-id ID]
    python bot.py CHECK [--user-id ID]
    python bot.py FOLLOWUP <N> [--force] [--user-id ID]
    python bot.py REPORT [--user-id ID]
"""

from __future__ import annotations

import argparse
import logging
import sys
from collections import Counter

from config import Settings, load_settings
from db import Database, UserRecord, monday_of_week
from inbox_sync import InboxSynchronizer, SyncSummary, print_sync_summary
from mailer import (
    OutsideWorkingHoursError,
    SMTPMailer,
    add_calendar_days,
    build_followup_1_body,
    build_followup_2_body,
    ensure_uk_working_hours,
    format_reply_subject,
    merge_thread_ids,
    uk_now,
)
from researcher import OutreachResearcher
from sheets_client import (
    STATUS_BOUNCED,
    STATUS_CLOSED_NO_REPLY,
    STATUS_FOLLOWUP_1,
    STATUS_FOLLOWUP_2,
    STATUS_OPT_OUT,
    STATUS_PENDING,
    STATUS_REPLIED,
    STATUS_SENT,
    STATUS_SKIPPED,
    SheetsClient,
)

logger = logging.getLogger("uk_school_outreach")

COMMANDS_REQUIRING_LIMIT = {"RESEARCH", "SEND", "FOLLOWUP"}
VALID_COMMANDS = {"RESEARCH", "SEND", "CHECK", "FOLLOWUP", "REPORT"}


def configure_logging(verbose: bool = False) -> None:
    level = logging.DEBUG if verbose else logging.INFO
    logging.basicConfig(
        level=level,
        format="%(asctime)s | %(levelname)-7s | %(message)s",
        datefmt="%H:%M:%S",
    )
    for noisy in ("httpx", "httpcore", "urllib3", "google", "google_genai"):
        logging.getLogger(noisy).setLevel(logging.WARNING)


def _record_and_sync_scorecard(
    db: Database | None,
    user: UserRecord | None,
    sheets: SheetsClient,
    settings: Settings,
    events: list[tuple[str, int]],
) -> None:
    """Log actions into SQLite `activity_logs` and upsert `Weekly scorecard`."""
    if db is None or user is None or not events:
        return
    today_uk = uk_now(settings).date()
    week_str = monday_of_week(today_uk)
    for action, row_num in events:
        db.log_activity(
            user_id=user.id,
            action=action,
            tab_name=sheets.worksheet_name,
            row_num=row_num,
            action_date=today_uk,
        )
    totals = db.get_weekly_totals(user.id, week_str)
    try:
        row_idx = sheets.sync_weekly_scorecard(
            display_name=user.display_name,
            week_starting=week_str,
            counts=totals,
        )
        logger.info("Synced Weekly scorecard row %d for %s (%s).", row_idx, user.display_name, week_str)
    except Exception as exc:
        logger.warning("Weekly scorecard sync failed (non-fatal): %s", exc)


def _events_from_sync_summary(summary: SyncSummary) -> list[tuple[str, int]]:
    items: list[tuple[str, int]] = []
    for ev in summary.replied:
        items.append(("reply", ev.row_number))
    for ev in summary.opted_out:
        items.append(("opt_out", ev.row_number))
    for ev in summary.bounced:
        items.append(("bounce", ev.row_number))
    return items


def cmd_research(
    settings: Settings,
    sheets: SheetsClient,
    limit: int,
    db: Database | None = None,
    user: UserRecord | None = None,
) -> int:
    """Scrape websites and draft single-offer pitches for the next N pending leads."""
    leads = sheets.fetch_all_leads()
    candidates = [lead for lead in leads if lead.is_ready_for_research()][:limit]

    if not candidates:
        print(
            f"No eligible rows found on tab '{sheets.worksheet_name}' "
            "(need Status='Pending'/blank, empty Draft Body, non-empty Name)."
        )
        return 0

    researcher = OutreachResearcher(settings)
    print(f"Starting RESEARCH on '{sheets.worksheet_name}' for {len(candidates)} lead(s) using {settings.gemini_model}...\n")

    succeeded = 0
    failed = 0
    logged_events: list[tuple[str, int]] = []

    for idx, lead in enumerate(candidates, start=1):
        print(f"[{idx}/{len(candidates)}] Row {lead.row_number} | {lead.school_name} ({lead.website_address or 'No URL'})")
        try:
            scrape, draft = researcher.research_and_draft(lead)
            scrape_tag = (
                f"HTTP {scrape.status_code}"
                if scrape.reachable
                else f"Unreachable ({scrape.error_summary[:60]})"
            )
            sheets.save_research(
                lead=lead,
                recommended_offer=draft.recommended_offer,
                research_notes=draft.research_notes,
                draft_subject=draft.draft_subject,
                draft_body=draft.draft_body,
                subject_line_used=draft.subject_line_used,
                log_note=(
                    f"RESEARCH ok | Subject={draft.subject_line_used} | "
                    f"Offer={draft.recommended_offer} | Site={scrape_tag}"
                ),
                assigned_to=user.display_name if user else None,
            )
            logged_events.append(("verified", lead.row_number))
            succeeded += 1
            print(f"    -> Offer:   {draft.recommended_offer}")
            print(f"    -> Subject: {draft.draft_subject}")
            print(f"    -> Notes:   {draft.research_notes[:120]}")
        except Exception as exc:
            failed += 1
            logger.error("Failed researching row %d (%s): %s", lead.row_number, lead.school_name, exc)
            try:
                sheets.log_row_error(lead, f"RESEARCH failed: {exc}")
            except Exception as sheet_exc:
                logger.error("Could not write error log to row %d: %s", lead.row_number, sheet_exc)

    _record_and_sync_scorecard(db, user, sheets, settings, logged_events)
    print(f"\nRESEARCH complete: {succeeded} drafted, {failed} failed. No emails were sent.")
    return 0 if failed == 0 else 1


def cmd_send(
    settings: Settings,
    sheets: SheetsClient,
    limit: int,
    force: bool,
    db: Database | None = None,
    user: UserRecord | None = None,
) -> int:
    """Send initial plain-text outreach emails for up to N researched pending leads."""
    ensure_uk_working_hours(settings, force=force)

    leads = sheets.fetch_all_leads()
    candidates = [lead for lead in leads if lead.is_ready_for_send()][:limit]

    if not candidates:
        print(
            f"No researched leads ready to send on tab '{sheets.worksheet_name}' "
            "(need Status='Pending'/blank, non-empty Draft Subject/Body, and email)."
        )
        return 0

    mailer = SMTPMailer(settings)
    mode_label = "DRY RUN" if settings.dry_run else "LIVE SMTP"
    print(f"Starting SEND ({mode_label}) on '{sheets.worksheet_name}' for {len(candidates)} lead(s)...\n")

    sent_count = 0
    failed_count = 0
    logged_events: list[tuple[str, int]] = []

    for idx, lead in enumerate(candidates, start=1):
        try:
            ensure_uk_working_hours(settings, force=force)
        except OutsideWorkingHoursError as exc:
            print(f"\nStopping batch early: {exc}")
            break

        print(f"[{idx}/{len(candidates)}] Row {lead.row_number} | {lead.school_name} -> {lead.email}")
        try:
            result = mailer.send_email(
                to_email=lead.email,
                subject=lead.draft_subject,
                body=lead.draft_body,
            )
            followup_due = add_calendar_days(
                uk_now(settings).date(),
                settings.followup1_days,
            ).isoformat()

            if result.dry_run:
                print(
                    f"    -> [DRY RUN] Would mark Row {lead.row_number} as Sent "
                    f"(Next Action={followup_due}, Message-ID={result.message_id})"
                )
            else:
                sheets.save_initial_send(
                    lead=lead,
                    message_id=result.message_id,
                    sent_timestamp_iso=result.sent_at_iso,
                    followup_date_iso=followup_due,
                    log_note=f"SEND ok | NextFU={followup_due}",
                    assigned_to=user.display_name if user else None,
                )
                logged_events.append(("email_1", lead.row_number))
                print(f"    -> Sent! Message-ID={result.message_id} | Follow-up due {followup_due}")

            sent_count += 1
        except Exception as exc:
            failed_count += 1
            logger.error("SMTP send failed for row %d (%s): %s", lead.row_number, lead.email, exc)
            if not settings.dry_run:
                try:
                    sheets.log_row_error(lead, f"SEND failed: {exc}")
                except Exception as sheet_exc:
                    logger.error("Could not log error to row %d: %s", lead.row_number, sheet_exc)

        if idx < len(candidates):
            mailer.sleep_between_emails()

    _record_and_sync_scorecard(db, user, sheets, settings, logged_events)
    print(f"\nSEND complete ({mode_label}): {sent_count} processed, {failed_count} failed.")
    return 0 if failed_count == 0 else 1


def cmd_check(
    settings: Settings,
    sheets: SheetsClient,
    db: Database | None = None,
    user: UserRecord | None = None,
) -> int:
    """Sync IMAP replies, opt-outs, and bounces back into Google Sheets."""
    syncer = InboxSynchronizer(settings, sheets)
    summary = syncer.sync()
    print_sync_summary(summary)
    _record_and_sync_scorecard(db, user, sheets, settings, _events_from_sync_summary(summary))
    return 0


def cmd_followup(
    settings: Settings,
    sheets: SheetsClient,
    limit: int,
    force: bool,
    db: Database | None = None,
    user: UserRecord | None = None,
) -> int:
    """Run CHECK first, then send up to N due threaded follow-up emails."""
    print("Step 1/2: Running mandatory IMAP CHECK before sending follow-ups...")
    syncer = InboxSynchronizer(settings, sheets)
    sync_summary = syncer.sync()
    print_sync_summary(sync_summary)
    _record_and_sync_scorecard(db, user, sheets, settings, _events_from_sync_summary(sync_summary))

    ensure_uk_working_hours(settings, force=force)

    print("Step 2/2: Reloading sheet to find due follow-ups...")
    today_uk = uk_now(settings).date()
    leads = sheets.fetch_all_leads()
    due_leads = [lead for lead in leads if lead.is_due_for_followup(today_uk)][:limit]

    if not due_leads:
        print(f"No follow-ups due on or before {today_uk.isoformat()}.")
        return 0

    mailer = SMTPMailer(settings)
    mode_label = "DRY RUN" if settings.dry_run else "LIVE SMTP"
    print(f"Sending {len(due_leads)} due follow-up(s) ({mode_label})...\n")

    sent_count = 0
    failed_count = 0
    logged_events: list[tuple[str, int]] = []

    for idx, lead in enumerate(due_leads, start=1):
        try:
            ensure_uk_working_hours(settings, force=force)
        except OutsideWorkingHoursError as exc:
            print(f"\nStopping follow-up batch early: {exc}")
            break

        current_status = lead.outreach_status.strip()
        is_fu1 = current_status == STATUS_SENT
        step_label = "Follow-up 1 (Day 5)" if is_fu1 else "Follow-up 2 (Day 12 Breakup)"

        print(f"[{idx}/{len(due_leads)}] Row {lead.row_number} | {lead.school_name} ({step_label}) -> {lead.email}")
        try:
            if is_fu1:
                body = build_followup_1_body(lead, settings.sender_name)
                new_status = STATUS_FOLLOWUP_1
                next_followup_date = add_calendar_days(
                    uk_now(settings).date(),
                    settings.followup2_days,
                ).isoformat()
            else:
                body = build_followup_2_body(lead, settings.sender_name)
                new_status = STATUS_FOLLOWUP_2
                next_followup_date = ""

            reply_subject = format_reply_subject(lead.draft_subject)
            existing_ids = lead.thread_message_ids
            in_reply_to = existing_ids[-1] if existing_ids else None
            references = existing_ids if existing_ids else None

            result = mailer.send_email(
                to_email=lead.email,
                subject=reply_subject,
                body=body,
                in_reply_to=in_reply_to,
                references=references,
            )

            updated_thread = merge_thread_ids(existing_ids, result.message_id)

            if result.dry_run:
                print(
                    f"    -> [DRY RUN] Would update Row {lead.row_number}: "
                    f"Status={new_status}, NextFU={next_followup_date or '(none)'}"
                )
            else:
                sheets.save_followup_send(
                    lead=lead,
                    new_status=new_status,
                    updated_thread_ids=updated_thread,
                    next_followup_date_iso=next_followup_date,
                    log_note=f"{step_label} sent | NextFU={next_followup_date or 'Done'}",
                    sent_date_iso=result.sent_at_iso,
                )
                logged_events.append(("followup", lead.row_number))
                print(
                    f"    -> {step_label} sent! Status={new_status} | "
                    f"Next Follow-up={next_followup_date or 'None (Sequence Complete)'}"
                )

            sent_count += 1
        except Exception as exc:
            failed_count += 1
            logger.error("Follow-up failed for row %d (%s): %s", lead.row_number, lead.email, exc)
            if not settings.dry_run:
                try:
                    sheets.log_row_error(lead, f"{step_label} failed: {exc}")
                except Exception as sheet_exc:
                    logger.error("Could not log error to row %d: %s", lead.row_number, sheet_exc)

        if idx < len(due_leads):
            mailer.sleep_between_emails()

    _record_and_sync_scorecard(db, user, sheets, settings, logged_events)
    print(f"\nFOLLOWUP complete ({mode_label}): {sent_count} processed, {failed_count} failed.")
    return 0 if failed_count == 0 else 1


def cmd_report(settings: Settings, sheets: SheetsClient) -> int:
    """Print a clean daily executive outreach dashboard from the active tab."""
    leads = sheets.fetch_all_leads()
    today_uk = uk_now(settings).date()
    now_str = uk_now(settings).strftime("%a %Y-%m-%d %H:%M %Z")

    status_counts = Counter(lead.outreach_status.strip() or "(Blank)" for lead in leads)
    valid_leads = [lead for lead in leads if lead.is_clean_valid]
    researched_ready = [lead for lead in leads if lead.is_ready_for_send()]
    due_today = [lead for lead in leads if lead.is_due_for_followup(today_uk)]
    replied_leads = [lead for lead in leads if lead.outreach_status.strip() == STATUS_REPLIED]

    divider = "=" * 72
    print(f"\n{divider}")
    print(f"UK SCHOOLS OUTREACH [{sheets.worksheet_name}] — REPORT ({now_str})")
    print(divider)
    print(f"  Total Rows in Tab         : {len(leads)} (With Email: {len(valid_leads)})")
    print(f"  Pending / Blank           : {status_counts.get(STATUS_PENDING, 0) + status_counts.get('(Blank)', 0)}")
    print(f"  Researched & Ready to Send: {len(researched_ready)}")
    print(f"  Sent (Step 1)             : {status_counts.get(STATUS_SENT, 0)}")
    print(f"  FollowUp1                 : {status_counts.get(STATUS_FOLLOWUP_1, 0)}")
    print(f"  FollowUp2                 : {status_counts.get(STATUS_FOLLOWUP_2, 0)}")
    print(f"  Replied                   : {status_counts.get(STATUS_REPLIED, 0)}")
    print(f"  Bounced                   : {status_counts.get(STATUS_BOUNCED, 0)}")
    print(f"  Opt-Out                   : {status_counts.get(STATUS_OPT_OUT, 0)}")
    print(f"  Closed - No Reply         : {status_counts.get(STATUS_CLOSED_NO_REPLY, 0)}")
    print(f"  Skipped                   : {status_counts.get(STATUS_SKIPPED, 0)}")
    print(f"  Follow-ups Due Today      : {len(due_today)} (as of {today_uk.isoformat()})")

    if replied_leads:
        print("\n--- REPLIED SCHOOLS ---")
        for lead in replied_leads:
            snippet = lead.reply_snippet or "(No snippet saved)"
            print(f"  Row {lead.row_number} | {lead.school_name} <{lead.email}>")
            print(f"    Snippet: {snippet}")
    else:
        print("\n--- REPLIED SCHOOLS ---")
        print("  None yet.")

    if due_today:
        print("\n--- FOLLOW-UPS DUE TODAY ---")
        for lead in due_today[:20]:
            print(
                f"  Row {lead.row_number} | {lead.school_name} | "
                f"Status={lead.outreach_status} | Due={lead.followup_date}"
            )
        if len(due_today) > 20:
            print(f"  ... and {len(due_today) - 20} more.")

    print(f"{divider}\n")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="bot.py",
        description="UK Schools Cold Email Outreach Automation CLI",
    )
    parser.add_argument(
        "command",
        type=str.upper,
        choices=sorted(VALID_COMMANDS),
        help="Action to execute: RESEARCH, SEND, CHECK, FOLLOWUP, or REPORT.",
    )
    parser.add_argument(
        "limit",
        nargs="?",
        type=int,
        default=None,
        help="Maximum number of rows to process (required for RESEARCH, SEND, FOLLOWUP).",
    )
    parser.add_argument(
        "--user-id",
        type=int,
        default=None,
        help="Run scoped to a specific database user ID (encrypted credentials + assigned tab).",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Override the UK working-hours guard (Mon-Fri 08:30-15:30 Europe/London) for testing.",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Enable verbose debug logging.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    configure_logging(verbose=args.verbose)

    if args.command in COMMANDS_REQUIRING_LIMIT:
        if args.limit is None or args.limit <= 0:
            parser.error(f"Command '{args.command}' requires a positive integer LIMIT (e.g. `python bot.py {args.command} 10`).")

    db: Database | None = None
    user: UserRecord | None = None
    try:
        settings = load_settings()
        if args.user_id is not None:
            db = Database()
            user = db.get_user_by_id(args.user_id)
            if not user:
                raise ValueError(f"User ID {args.user_id} not found in database.")
            smtp_pw = db.decrypted_smtp_password(user, settings.app_secret_key)
            imap_pw = db.decrypted_imap_password(user, settings.app_secret_key)
            settings = settings.with_user_overrides(
                worksheet_name=user.assigned_tab,
                sender_name=user.sender_name,
                sender_email=user.sender_email,
                smtp_host=user.smtp_host,
                smtp_port=user.smtp_port,
                smtp_use_ssl=user.smtp_use_ssl,
                smtp_user=user.smtp_user,
                smtp_password=smtp_pw,
                imap_host=user.imap_host,
                imap_port=user.imap_port,
                imap_user=user.imap_user,
                imap_password=imap_pw,
                dry_run=user.dry_run,
            )

        sheets = SheetsClient(settings, worksheet_name=settings.worksheet_name)

        if args.command == "RESEARCH":
            return cmd_research(settings, sheets, limit=args.limit, db=db, user=user)
        if args.command == "SEND":
            return cmd_send(settings, sheets, limit=args.limit, force=args.force, db=db, user=user)
        if args.command == "CHECK":
            return cmd_check(settings, sheets, db=db, user=user)
        if args.command == "FOLLOWUP":
            return cmd_followup(settings, sheets, limit=args.limit, force=args.force, db=db, user=user)
        if args.command == "REPORT":
            return cmd_report(settings, sheets)

        parser.error(f"Unknown command: {args.command}")
        return 2
    except OutsideWorkingHoursError as exc:
        print(f"\n[BLOCKED] {exc}", file=sys.stderr)
        return 2
    except (ValueError, FileNotFoundError) as exc:
        print(f"\n[CONFIG ERROR] {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("\nInterrupted by user.", file=sys.stderr)
        return 130
    except Exception as exc:
        logger.exception("Unhandled error during %s: %s", args.command, exc)
        return 1
    finally:
        if db is not None:
            db.close()


if __name__ == "__main__":
    raise SystemExit(main())

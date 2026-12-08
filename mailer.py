"""SMTP plain-text mailer with UK working-hours guard, threading headers, and random delays."""

from __future__ import annotations

import imaplib
import logging
import random
import re
import smtplib
import socket
import ssl
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from email.message import EmailMessage
from email.utils import format_datetime, formataddr, make_msgid

from config import Settings
from inbox_sync import open_imap_connection
from sheets_client import LeadRow

logger = logging.getLogger(__name__)


class OutsideWorkingHoursError(RuntimeError):
    """Raised when attempting to send outside UK school working hours without --force."""


class UnfilledPlaceholderError(ValueError):
    """Raised when a subject or body contains `[` or `]` placeholder characters."""


def validate_no_placeholders(subject: str, body: str) -> None:
    """Abort sending if either subject or body contains `[` or `]` brackets."""
    for field_name, content in (("Subject", subject), ("Body", body)):
        if "[" in content or "]" in content:
            match = re.search(r"\[[^\]]*\]|[\[\]]", content)
            offending = match.group(0) if match else "["
            raise UnfilledPlaceholderError(
                f"Aborted send: {field_name} contains unfilled bracket placeholder {offending!r}."
            )


@dataclass(frozen=True)
class SendResult:
    """Result returned after sending (or dry-running) an outbound email."""

    message_id: str
    sent_at_iso: str
    dry_run: bool


def uk_now(settings: Settings) -> datetime:
    """Return the current timezone-aware datetime in Europe/London."""
    return datetime.now(settings.tz)


def add_calendar_days(start_date: date, days: int) -> date:
    """Advance `start_date` by exact calendar `days` (e.g. +5 days, +7 days)."""
    if days < 0:
        raise ValueError("days must be non-negative")
    return start_date + timedelta(days=days)


def add_business_days(start_date: date, business_days: int) -> date:
    """Advance `start_date` by `business_days`, skipping Saturdays and Sundays."""
    if business_days < 0:
        raise ValueError("business_days must be non-negative")
    current = start_date
    remaining = business_days
    while remaining > 0:
        current += timedelta(days=1)
        if current.weekday() < 5:  # Mon=0 .. Fri=4
            remaining -= 1
    return current


def is_within_uk_working_hours(
    settings: Settings,
    now: datetime | None = None,
) -> tuple[bool, str]:
    """Check whether `now` falls inside Mon-Fri 08:30-15:30 Europe/London."""
    local_now = now.astimezone(settings.tz) if now is not None else uk_now(settings)
    weekday = local_now.weekday()
    current_t = local_now.time().replace(tzinfo=None)
    window_str = (
        f"Mon-Fri {settings.work_start_time.strftime('%H:%M')}-"
        f"{settings.work_end_time.strftime('%H:%M')} {settings.timezone_name}"
    )
    now_str = local_now.strftime("%a %Y-%m-%d %H:%M %Z")

    if weekday >= 5:
        return False, f"Outside UK working hours ({now_str}; allowed: {window_str})."
    if not (settings.work_start_time <= current_t <= settings.work_end_time):
        return False, f"Outside UK working hours ({now_str}; allowed: {window_str})."
    return True, f"Within UK working hours ({now_str})."


def ensure_uk_working_hours(settings: Settings, force: bool = False) -> None:
    """Enforce the UK working-hours guard unless `--force` is supplied."""
    allowed, reason = is_within_uk_working_hours(settings)
    if allowed:
        return
    if force:
        logger.warning("--force enabled: overriding UK working-hours guard (%s)", reason)
        return
    raise OutsideWorkingHoursError(f"{reason} Use --force to override for testing.")


def make_custom_message_id(domain: str) -> str:
    """Generate a standard RFC 5322 Message-ID under the sender's domain."""
    clean_domain = domain.strip().lstrip("@") or "techmiresolutions.com"
    return make_msgid(domain=clean_domain)


def format_reply_subject(original_subject: str) -> str:
    """Format a threaded reply subject without duplicating `Re:`."""
    subj = original_subject.strip()
    if not subj:
        return "Re: Quick question"
    if subj.lower().startswith("re:"):
        return subj
    return f"Re: {subj}"


def merge_thread_ids(existing_ids: list[str], new_message_id: str) -> str:
    """Append a new Message-ID to a space-separated thread history without duplicates."""
    ordered = [mid.strip() for mid in existing_ids if mid.strip()]
    if new_message_id not in ordered:
        ordered.append(new_message_id)
    return " ".join(ordered)


_IMAP_LIST_RE = re.compile(
    r'^\((?P<flags>[^)]*)\)\s+(?:"(?P<delim>[^"]*)"|NIL)\s+(?P<name>.+)$'
)


def _format_imap_mailbox_arg(name: str) -> str:
    clean = name.strip()
    if clean.startswith('"') and clean.endswith('"'):
        return clean
    if " " in clean:
        return f'"{clean}"'
    return clean


def detect_sent_mailbox(imap: imaplib.IMAP4_SSL) -> str:
    """Auto-detect the IMAP Sent folder via the `\\Sent` attribute, with fallbacks."""
    status, raw_boxes = imap.list()
    if status != "OK" or not raw_boxes:
        return "INBOX.Sent"

    parsed_names: list[str] = []
    for item in raw_boxes:
        if not item:
            continue
        line = item.decode("utf-8", errors="replace") if isinstance(item, bytes) else str(item)
        match = _IMAP_LIST_RE.match(line.strip())
        if not match:
            continue
        flags = match.group("flags").lower().split()
        raw_name = match.group("name").strip()
        unquoted = raw_name[1:-1] if (raw_name.startswith('"') and raw_name.endswith('"')) else raw_name
        if r"\sent" in flags:
            return unquoted
        parsed_names.append(unquoted)

    # Fallback by common mailbox names
    lower_map = {name.lower(): name for name in parsed_names}
    for candidate in ("inbox.sent", "sent", "sent items", "sent messages"):
        if candidate in lower_map:
            return lower_map[candidate]

    return "INBOX.Sent"


def _derive_followup1_finding(lead: LeadRow) -> tuple[str, str]:
    """Derive a truthful (common_issue, true_result) pair from AI Research Notes."""
    notes = (lead.ai_research_notes or "").lower()
    audit = (lead.website_audit or "").lower()

    if "accessibility statement: missing" in notes:
        return (
            "no accessibility statement",
            "couldn't find an accessibility statement linked on the site",
        )
    if "pdf admissions: yes" in notes or ("pdf" in notes and "admission" in notes):
        return (
            "hard-to-use mobile admissions forms",
            "noticed the admissions form relies on a downloadable PDF rather than a mobile-friendly page",
        )
    if any(
        tok in notes or tok in audit
        for tok in (
            "http 403",
            "http 404",
            "http 5",
            "unreachable",
            "no website",
            "blank",
            "access error",
            "council",
            "glow",
        )
    ):
        return (
            "outdated or hard-to-reach council directory pages",
            "saw your listed web link is currently unavailable or hosted on a basic council page",
        )
    if any(tok in notes or tok in audit for tok in ("http only", "ssl", "mobile viewport", "slow")):
        return (
            "mobile usability and HTTPS issues on key parent pages",
            "spotted mobile or HTTPS issues that can make browsing awkward for parents on phones",
        )
    if "accessibility statement: found" in notes:
        return (
            "hard-to-use mobile admissions",
            "saw you already have an accessibility statement in place, though the mobile admissions journey could still be streamlined",
        )
    return (
        "hard-to-use mobile admissions",
        "spotted a few practical improvements around mobile usability and the admissions journey",
    )


def build_followup_1_body(lead: LeadRow, sender_name: str) -> str:
    """Build Email 2 (Day 5 after Email 1) per Techmire School Outreach Kit playbook."""
    greeting = lead.followup_greeting
    common_issue, true_result = _derive_followup1_finding(lead)
    clean_sender = sender_name.strip() or "Mohib"
    return (
        f"{greeting}\n\n"
        f"Quick follow-up. One thing we see on many school sites is {common_issue}. "
        f"I checked yours and {true_result}.\n\n"
        "The free health check is still on offer if it would help. I can send it within 48 hours.\n\n"
        f"{clean_sender}"
    )


def build_followup_2_body(lead: LeadRow, sender_name: str) -> str:
    """Build Email 3 (Day 12 after Email 1 / +7 days after Email 2) breakup note."""
    greeting = lead.followup_greeting
    clean_sender = sender_name.strip() or "Mohib"
    return (
        f"{greeting}\n\n"
        "I won't keep emailing. If a website or admissions review would be useful later in the year, "
        "just reply to this email and I'll pick it up.\n\n"
        "Best wishes for the term,\n"
        f"{clean_sender}"
    )


class SMTPMailer:
    """Plain-text SMTP email sender with RFC 5322 threading and dry-run support."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.settings.validate_for_smtp()
        self._sent_mailbox: str | None = None

    def build_message(
        self,
        to_email: str,
        subject: str,
        body: str,
        message_id: str,
        in_reply_to: str | None = None,
        references: list[str] | None = None,
    ) -> EmailMessage:
        msg = EmailMessage()
        msg["From"] = formataddr((self.settings.sender_name, self.settings.sender_email))
        msg["To"] = to_email.strip()
        msg["Subject"] = subject.strip()
        msg["Date"] = format_datetime(datetime.now(timezone.utc))
        msg["Message-ID"] = message_id

        if in_reply_to:
            msg["In-Reply-To"] = in_reply_to.strip()
        if references:
            clean_refs = [ref.strip() for ref in references if ref.strip()]
            if clean_refs:
                msg["References"] = " ".join(clean_refs)

        msg.set_content(body.strip() + "\n", subtype="plain", charset="utf-8")
        return msg

    def send_email(
        self,
        to_email: str,
        subject: str,
        body: str,
        in_reply_to: str | None = None,
        references: list[str] | None = None,
    ) -> SendResult:
        """Send a plain-text email (or print a full preview when DRY_RUN=True)."""
        validate_no_placeholders(subject, body)
        message_id = make_custom_message_id(self.settings.message_id_domain)
        msg = self.build_message(
            to_email=to_email,
            subject=subject,
            body=body,
            message_id=message_id,
            in_reply_to=in_reply_to,
            references=references,
        )
        sent_at_iso = uk_now(self.settings).isoformat(timespec="seconds")

        if self.settings.dry_run:
            self._print_dry_run_preview(msg)
            return SendResult(message_id=message_id, sent_at_iso=sent_at_iso, dry_run=True)

        self._deliver_via_smtp(msg)
        self._append_to_sent_folder(msg)
        return SendResult(message_id=message_id, sent_at_iso=sent_at_iso, dry_run=False)

    def _append_to_sent_folder(self, msg: EmailMessage) -> None:
        """Non-fatally copy a sent message into the Webmail Sent folder via IMAP."""
        if not (self.settings.imap_host and self.settings.imap_user and self.settings.imap_password):
            logger.warning("Skipping IMAP Sent sync: IMAP credentials are not configured.")
            return
        try:
            with open_imap_connection(self.settings) as imap:
                imap.login(self.settings.imap_user, self.settings.imap_password)
                if not self._sent_mailbox:
                    self._sent_mailbox = detect_sent_mailbox(imap)
                mailbox_arg = _format_imap_mailbox_arg(self._sent_mailbox)
                date_time = imaplib.Time2Internaldate(time.time())
                status, response = imap.append(
                    mailbox_arg,
                    r"(\Seen)",
                    date_time,
                    msg.as_bytes(),
                )
                if status != "OK":
                    logger.warning(
                        "IMAP append to %s returned %s (%s); email was still sent via SMTP.",
                        self._sent_mailbox,
                        status,
                        response,
                    )
                else:
                    logger.info("Saved sent copy to IMAP folder %r.", self._sent_mailbox)
        except Exception as exc:
            logger.warning(
                "Could not save sent copy to IMAP Sent folder (non-fatal; email was sent via SMTP): %s",
                exc,
            )

    def _deliver_via_smtp(self, msg: EmailMessage, max_attempts: int = 3) -> None:
        context = ssl.create_default_context()
        delay = 2.0
        for attempt in range(1, max_attempts + 1):
            try:
                if self.settings.smtp_use_ssl:
                    with smtplib.SMTP_SSL(
                        self.settings.smtp_host,
                        self.settings.smtp_port,
                        timeout=30,
                        context=context,
                    ) as server:
                        server.login(self.settings.smtp_user, self.settings.smtp_password)
                        server.send_message(msg)
                else:
                    with smtplib.SMTP(
                        self.settings.smtp_host,
                        self.settings.smtp_port,
                        timeout=30,
                    ) as server:
                        server.ehlo()
                        server.starttls(context=context)
                        server.ehlo()
                        server.login(self.settings.smtp_user, self.settings.smtp_password)
                        server.send_message(msg)
                return
            except (
                socket.gaierror,
                TimeoutError,
                ConnectionError,
                smtplib.SMTPConnectError,
                smtplib.SMTPServerDisconnected,
            ) as exc:
                if attempt == max_attempts:
                    raise
                logger.warning(
                    "Transient SMTP/DNS error connecting to %s:%d (attempt %d/%d: %s); retrying in %.1fs...",
                    self.settings.smtp_host,
                    self.settings.smtp_port,
                    attempt,
                    max_attempts,
                    exc,
                    delay,
                )
                time.sleep(delay)
                delay *= 2

    @staticmethod
    def _print_dry_run_preview(msg: EmailMessage) -> None:
        divider = "=" * 72
        print(f"\n{divider}")
        print("[DRY RUN] Email NOT sent (set DRY_RUN=False in .env to send live)")
        print(f"From:        {msg['From']}")
        print(f"To:          {msg['To']}")
        print(f"Subject:     {msg['Subject']}")
        print(f"Message-ID:  {msg['Message-ID']}")
        if msg["In-Reply-To"]:
            print(f"In-Reply-To: {msg['In-Reply-To']}")
        if msg["References"]:
            print(f"References:  {msg['References']}")
        print("-" * 72)
        print(msg.get_content().rstrip())
        print(f"{divider}\n")

    def sleep_between_emails(self) -> int:
        """Sleep a random interval between MIN_DELAY_SECONDS and MAX_DELAY_SECONDS."""
        delay = random.randint(self.settings.min_delay_seconds, self.settings.max_delay_seconds)
        if self.settings.dry_run:
            print(f"[DRY RUN] Would sleep {delay}s before next email (skipped in dry run).")
            return 0
        next_at = (uk_now(self.settings) + timedelta(seconds=delay)).strftime("%H:%M:%S %Z")
        print(f"Sleeping {delay}s before next send (resuming ~{next_at})...")
        time.sleep(delay)
        return delay

"""IMAP reply, opt-out, and bounce detector that syncs inbound events to Google Sheets."""

from __future__ import annotations

import email
import imaplib
import logging
import re
import ssl
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from email import policy
from email.message import Message
from email.utils import parseaddr

from bs4 import BeautifulSoup

from config import Settings
from sheets_client import (
    ACTIVE_SENT_STATUSES,
    STATUS_BOUNCED,
    STATUS_OPT_OUT,
    STATUS_REPLIED,
    LeadRow,
    SheetsClient,
)

logger = logging.getLogger(__name__)

_IMAP_MONTHS = (
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
)

_BOUNCE_SENDER_KEYWORDS = (
    "mailer-daemon",
    "mail-daemon",
    "postmaster",
    "mail delivery subsystem",
    "mail delivery system",
    "microsoftexchange",
    "bounce",
)

_BOUNCE_SUBJECT_PATTERNS = re.compile(
    r"("
    r"undeliverable|delivery status notification|mail delivery fail|"
    r"failure notice|returned mail|delivery has failed|couldn't be delivered|"
    r"could not be delivered|address not found|user unknown|delivery failure|"
    r"message not delivered|permanent error"
    r")",
    re.IGNORECASE,
)

_AUTO_REPLY_SUBJECT_PATTERNS = re.compile(
    r"^\s*(automatic reply|out of office|auto[- ]?reply|auto:|autoreply|away from the office)\b",
    re.IGNORECASE,
)

_OPT_OUT_SHORT_EXACT = {
    "no",
    "no thanks",
    "no thank you",
    "no, thanks",
    "no, thank you",
    "not interested",
    "unsubscribe",
    "opt out",
    "opt-out",
    "remove",
    "stop",
}

_OPT_OUT_PHRASE_PATTERNS = re.compile(
    r"\b("
    r"unsubscribe|opt[- ]?out|please remove (?:us|me|our email|this address)|"
    r"remove (?:us|me) from (?:your|this) list|do not contact|"
    r"don't contact|stop emailing|take (?:us|me) off"
    r")\b",
    re.IGNORECASE,
)

_EMAIL_REGEX = re.compile(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}")
_MSG_ID_REGEX = re.compile(r"<[^<>\s]+@[^<>\s]+>")


@dataclass
class SyncEvent:
    row_number: int
    school_name: str
    email: str
    status: str
    snippet: str
    subject: str


@dataclass
class SyncSummary:
    scanned_messages: int = 0
    replied: list[SyncEvent] = field(default_factory=list)
    opted_out: list[SyncEvent] = field(default_factory=list)
    bounced: list[SyncEvent] = field(default_factory=list)
    auto_replies: list[SyncEvent] = field(default_factory=list)


def _format_imap_since_date(dt: datetime) -> str:
    """Format an English locale-independent IMAP date string (`DD-Mon-YYYY`)."""
    return f"{dt.day:02d}-{_IMAP_MONTHS[dt.month - 1]}-{dt.year}"


def _normalize_msg_id(raw_id: str) -> str:
    return raw_id.strip().strip("<>").lower()


def _extract_message_ids(*values: str | None) -> list[str]:
    found: list[str] = []
    for val in values:
        if not val:
            continue
        for match in _MSG_ID_REGEX.findall(val):
            norm = _normalize_msg_id(match)
            if norm and norm not in found:
                found.append(norm)
    return found


def _extract_text_and_dsn(msg: Message) -> tuple[str, str, list[str]]:
    """Extract clean body text, delivery-status text, and embedded RFC822 message IDs."""
    plain_parts: list[str] = []
    html_parts: list[str] = []
    dsn_parts: list[str] = []
    embedded_msg_ids: list[str] = []

    if msg.is_multipart():
        for part in msg.walk():
            ctype = part.get_content_type().lower()
            disposition = (part.get_content_disposition() or "").lower()

            if ctype == "message/delivery-status":
                raw = part.get_payload()
                if isinstance(raw, list):
                    for item in raw:
                        dsn_parts.append(str(item))
                elif raw:
                    dsn_parts.append(str(raw))
                continue

            if ctype in {"message/rfc822", "text/rfc822-headers"}:
                raw_payload = part.as_string()
                embedded_msg_ids.extend(_extract_message_ids(raw_payload))
                dsn_parts.append(raw_payload[:2000])
                continue

            if disposition == "attachment":
                continue

            try:
                content = part.get_content()
            except Exception:
                payload_bytes = part.get_payload(decode=True)
                content = (
                    payload_bytes.decode("utf-8", errors="replace")
                    if isinstance(payload_bytes, bytes)
                    else ""
                )

            if not isinstance(content, str):
                continue

            if ctype == "text/plain":
                plain_parts.append(content)
            elif ctype == "text/html":
                html_parts.append(content)
    else:
        try:
            content = msg.get_content()
        except Exception:
            payload_bytes = msg.get_payload(decode=True)
            content = (
                payload_bytes.decode("utf-8", errors="replace")
                if isinstance(payload_bytes, bytes)
                else ""
            )
        if isinstance(content, str):
            if msg.get_content_type().lower() == "text/html":
                html_parts.append(content)
            else:
                plain_parts.append(content)

    if plain_parts:
        body_text = "\n".join(plain_parts)
    elif html_parts:
        soup = BeautifulSoup("\n".join(html_parts), "html.parser")
        for tag in soup(["script", "style"]):
            tag.decompose()
        body_text = soup.get_text("\n", strip=True)
    else:
        body_text = ""

    dsn_text = "\n".join(dsn_parts)
    embedded_msg_ids.extend(_extract_message_ids(body_text, dsn_text))
    return body_text, dsn_text, list(dict.fromkeys(embedded_msg_ids))


def clean_reply_snippet(raw_body: str, max_chars: int = 250) -> str:
    """Strip quoted thread history and signatures to capture the human reply cleanly."""
    lines: list[str] = []
    for raw_line in raw_body.splitlines():
        line = raw_line.strip()
        # Stop at standard email reply/quote delimiters
        if line.startswith(">"):
            break
        if re.match(r"^On .+ wrote:\s*$", line, re.IGNORECASE):
            break
        if re.match(r"^-{2,}\s*Original Message\s*-{2,}$", line, re.IGNORECASE):
            break
        if re.match(r"^From:\s+.+@.+", line, re.IGNORECASE) and lines:
            break
        if line in {"--", "---", "__"} and lines:
            break
        lines.append(line)

    cleaned = " ".join(part for part in lines if part)
    if not cleaned:
        cleaned = " ".join(raw_body.split())
    return cleaned[:max_chars].strip()


def is_bounce_message(msg: Message, from_header: str, subject: str) -> bool:
    """Detect Mailer-Daemon / Delivery Status Notification bounces."""
    from_lower = from_header.lower()
    if any(kw in from_lower for kw in _BOUNCE_SENDER_KEYWORDS):
        return True

    ctype = (msg.get_content_type() or "").lower()
    report_type = (msg.get_param("report-type") or "").lower()
    if ctype == "multipart/report" and report_type == "delivery-status":
        return True

    if msg.get("X-Failed-Recipients"):
        return True

    if _BOUNCE_SUBJECT_PATTERNS.search(subject):
        return True

    return False


def is_auto_reply_message(msg: Message, subject: str) -> bool:
    """Detect Out-Of-Office and automated acknowledgements (non-bounce)."""
    auto_submitted = (msg.get("Auto-Submitted") or "").strip().lower()
    if auto_submitted and auto_submitted != "no":
        return True
    if (msg.get("X-Autoreply") or "").strip().lower() in {"yes", "true", "1"}:
        return True
    if _AUTO_REPLY_SUBJECT_PATTERNS.search(subject):
        return True
    return False


def is_pecr_opt_out(cleaned_snippet: str) -> bool:
    """Detect clear UK PECR opt-out replies (e.g., replying 'no' or 'unsubscribe')."""
    normalized = re.sub(r"[.!?\s]+$", "", cleaned_snippet.strip().lower())
    # Check first sentence/line too in case a signature follows "No"
    first_clause = re.split(r"[\r\n.!?]+", normalized)[0].strip()
    if normalized in _OPT_OUT_SHORT_EXACT or first_clause in _OPT_OUT_SHORT_EXACT:
        return True
    if _OPT_OUT_PHRASE_PATTERNS.search(cleaned_snippet):
        return True
    return False


def _extract_bounce_reason(body_text: str, dsn_text: str, subject: str) -> str:
    combined = f"{dsn_text}\n{body_text}"
    diag_match = re.search(r"Diagnostic-Code:\s*(.+)", combined, re.IGNORECASE)
    if diag_match:
        return f"Bounce: {diag_match.group(1).strip()}"[:250]
    status_match = re.search(r"Status:\s*([45]\.\d+\.\d+.*)", combined, re.IGNORECASE)
    if status_match:
        return f"Bounce ({status_match.group(1).strip()}): {subject}"[:250]
    snippet = clean_reply_snippet(body_text, max_chars=230)
    return f"Bounce: {snippet or subject}"[:250]


def _dns_name_matches(pattern: str, hostname: str) -> bool:
    pat = pattern.strip().lower().rstrip(".")
    host = hostname.strip().lower().rstrip(".")
    if not pat or not host:
        return False
    if pat == host:
        return True
    if pat.startswith("*.") and "." in host:
        suffix = pat[2:]
        left, _, remainder = host.partition(".")
        return bool(left) and remainder == suffix
    return False


def _verify_cert_hostname(cert: dict | None, expected_hostname: str) -> None:
    if not cert:
        raise ssl.SSLCertVerificationError("Peer did not present a TLS certificate.")
    san_dns = [
        value for key, value in cert.get("subjectAltName", ()) if key.lower() == "dns"
    ]
    candidates = san_dns
    if not candidates:
        candidates = [
            value
            for rdn in cert.get("subject", ())
            for key, value in rdn
            if key == "commonName"
        ]
    if not any(_dns_name_matches(cand, expected_hostname) for cand in candidates):
        raise ssl.SSLCertVerificationError(
            f"Certificate does not match expected IMAP_CERT_HOSTNAME={expected_hostname!r} "
            f"(certificate names: {candidates!r})."
        )


def open_imap_connection(settings: Settings) -> imaplib.IMAP4_SSL:
    """Open an IMAP4_SSL connection with full CA verification (CERT_REQUIRED).

    When `IMAP_CERT_HOSTNAME` is configured (e.g., server SNI returns a CA-signed cert
    for the root domain instead of `mail.<domain>`), full CA chain & expiry verification
    remains enforced while hostname matching validates against `IMAP_CERT_HOSTNAME`.
    """
    ctx = ssl.create_default_context()
    ctx.verify_mode = ssl.CERT_REQUIRED

    expected_cert_host = settings.imap_cert_hostname.strip()
    custom_hostname_check = bool(
        expected_cert_host and expected_cert_host.lower() != settings.imap_host.strip().lower()
    )
    if custom_hostname_check:
        ctx.check_hostname = False

    imap = imaplib.IMAP4_SSL(
        settings.imap_host,
        settings.imap_port,
        ssl_context=ctx,
    )
    if custom_hostname_check:
        try:
            peer_cert = imap.socket().getpeercert()
            _verify_cert_hostname(peer_cert, expected_cert_host)
        except Exception:
            try:
                imap.shutdown()
            except Exception:
                pass
            raise
    return imap


class InboxSynchronizer:
    """Scans IMAP inbox for replies, opt-outs, and bounces, then updates Sheet1."""

    def __init__(self, settings: Settings, sheets: SheetsClient) -> None:
        self.settings = settings
        self.sheets = sheets
        self.settings.validate_for_imap()

    def sync(self, leads: list[LeadRow] | None = None) -> SyncSummary:
        """Scan recent IMAP messages and update matching active leads in Google Sheets."""
        all_leads = leads if leads is not None else self.sheets.fetch_all_leads()
        summary = SyncSummary()

        # Index active sent leads by Message-ID and normalized email
        msg_id_map: dict[str, LeadRow] = {}
        email_map: dict[str, list[LeadRow]] = {}
        updated_rows: set[int] = set()

        for lead in all_leads:
            if lead.outreach_status.strip() not in ACTIVE_SENT_STATUSES:
                continue
            for mid in lead.thread_message_ids:
                norm = _normalize_msg_id(mid)
                if norm:
                    msg_id_map[norm] = lead
            if lead.normalized_email:
                email_map.setdefault(lead.normalized_email, []).append(lead)

        if not msg_id_map and not email_map:
            logger.info("No active sent leads in sheet to match against IMAP.")
            return summary

        since_dt = datetime.now(timezone.utc) - timedelta(days=self.settings.imap_lookback_days)
        since_str = _format_imap_since_date(since_dt)
        self_email = self.settings.sender_email.lower()

        with open_imap_connection(self.settings) as imap:
            imap.login(self.settings.imap_user, self.settings.imap_password)
            status, _ = imap.select(self.settings.imap_folder, readonly=True)
            if status != "OK":
                raise RuntimeError(f"Failed to select IMAP folder: {self.settings.imap_folder}")

            search_status, data = imap.uid("SEARCH", None, "SINCE", since_str)
            if search_status != "OK" or not data or not data[0]:
                return summary

            uids = data[0].split()
            summary.scanned_messages = len(uids)

            # Process newest-first so latest human reply takes precedence
            for uid in reversed(uids):
                fetch_status, msg_data = imap.uid("FETCH", uid, "(BODY.PEEK[])")
                if fetch_status != "OK" or not msg_data:
                    continue

                raw_bytes = None
                for item in msg_data:
                    if isinstance(item, tuple) and isinstance(item[1], (bytes, bytearray)):
                        raw_bytes = bytes(item[1])
                        break
                if not raw_bytes:
                    continue

                msg = email.message_from_bytes(raw_bytes, policy=policy.default)
                from_header = str(msg.get("From") or "")
                _, from_addr = parseaddr(from_header)
                from_email = from_addr.strip().lower()
                subject = str(msg.get("Subject") or "").strip()

                # Ignore messages sent by ourselves
                if from_email == self_email:
                    continue

                header_ref_ids = _extract_message_ids(
                    msg.get("In-Reply-To"),
                    msg.get("References"),
                )
                body_text, dsn_text, embedded_ids = _extract_text_and_dsn(msg)
                all_candidate_ids = list(dict.fromkeys(header_ref_ids + embedded_ids))

                if is_bounce_message(msg, from_header, subject):
                    matched_lead = self._match_bounce_lead(
                        candidate_ids=all_candidate_ids,
                        msg=msg,
                        body_text=body_text,
                        dsn_text=dsn_text,
                        msg_id_map=msg_id_map,
                        email_map=email_map,
                    )
                    if matched_lead and matched_lead.row_number not in updated_rows:
                        reason = _extract_bounce_reason(body_text, dsn_text, subject)
                        self.sheets.save_inbox_event(
                            lead=matched_lead,
                            new_status=STATUS_BOUNCED,
                            reply_snippet=reason,
                            log_note=f"CHECK detected bounce ({subject[:80]})",
                        )
                        updated_rows.add(matched_lead.row_number)
                        summary.bounced.append(
                            SyncEvent(
                                row_number=matched_lead.row_number,
                                school_name=matched_lead.school_name,
                                email=matched_lead.email,
                                status=STATUS_BOUNCED,
                                snippet=reason,
                                subject=subject,
                            )
                        )
                    continue

                matched_lead = self._match_reply_lead(
                    candidate_ids=header_ref_ids,
                    from_email=from_email,
                    msg_id_map=msg_id_map,
                    email_map=email_map,
                )
                if not matched_lead or matched_lead.row_number in updated_rows:
                    continue

                snippet = clean_reply_snippet(body_text, max_chars=250)

                if is_auto_reply_message(msg, subject):
                    summary.auto_replies.append(
                        SyncEvent(
                            row_number=matched_lead.row_number,
                            school_name=matched_lead.school_name,
                            email=from_email or matched_lead.email,
                            status="Auto-Reply",
                            snippet=snippet,
                            subject=subject,
                        )
                    )
                    continue

                if is_pecr_opt_out(snippet):
                    self.sheets.save_inbox_event(
                        lead=matched_lead,
                        new_status=STATUS_OPT_OUT,
                        reply_snippet=snippet,
                        log_note=f"CHECK detected PECR opt-out from {from_email}",
                    )
                    updated_rows.add(matched_lead.row_number)
                    summary.opted_out.append(
                        SyncEvent(
                            row_number=matched_lead.row_number,
                            school_name=matched_lead.school_name,
                            email=from_email or matched_lead.email,
                            status=STATUS_OPT_OUT,
                            snippet=snippet,
                            subject=subject,
                        )
                    )
                else:
                    self.sheets.save_inbox_event(
                        lead=matched_lead,
                        new_status=STATUS_REPLIED,
                        reply_snippet=snippet,
                        log_note=f"CHECK detected reply from {from_email}",
                    )
                    updated_rows.add(matched_lead.row_number)
                    summary.replied.append(
                        SyncEvent(
                            row_number=matched_lead.row_number,
                            school_name=matched_lead.school_name,
                            email=from_email or matched_lead.email,
                            status=STATUS_REPLIED,
                            snippet=snippet,
                            subject=subject,
                        )
                    )

        return summary

    @staticmethod
    def _match_reply_lead(
        candidate_ids: list[str],
        from_email: str,
        msg_id_map: dict[str, LeadRow],
        email_map: dict[str, list[LeadRow]],
    ) -> LeadRow | None:
        for mid in candidate_ids:
            if mid in msg_id_map:
                return msg_id_map[mid]
        if from_email and from_email in email_map:
            return email_map[from_email][0]
        return None

    @staticmethod
    def _match_bounce_lead(
        candidate_ids: list[str],
        msg: Message,
        body_text: str,
        dsn_text: str,
        msg_id_map: dict[str, LeadRow],
        email_map: dict[str, list[LeadRow]],
    ) -> LeadRow | None:
        for mid in candidate_ids:
            if mid in msg_id_map:
                return msg_id_map[mid]

        header_candidates = " ".join(
            str(msg.get(h) or "")
            for h in ("X-Failed-Recipients", "Final-Recipient", "Original-Recipient")
        )
        search_blob = f"{header_candidates}\n{dsn_text}\n{body_text}"
        for addr in _EMAIL_REGEX.findall(search_blob):
            norm = addr.strip().lower()
            if norm in email_map:
                return email_map[norm][0]
        return None


def print_sync_summary(summary: SyncSummary) -> None:
    """Print a clean executive terminal summary of IMAP sync findings."""
    divider = "=" * 72
    print(f"\n{divider}")
    print(f"INBOX SYNC SUMMARY (Scanned {summary.scanned_messages} recent message(s))")
    print(divider)
    print(f"  Human Replies : {len(summary.replied)}")
    print(f"  PECR Opt-Outs : {len(summary.opted_out)}")
    print(f"  Bounces       : {len(summary.bounced)}")
    print(f"  Auto-Replies  : {len(summary.auto_replies)} (not marked as Replied/Bounced)")

    if summary.replied:
        print("\n--- REPLIED ---")
        for ev in summary.replied:
            print(f"  Row {ev.row_number} | {ev.school_name} <{ev.email}>")
            print(f"    Snippet: {ev.snippet}")

    if summary.opted_out:
        print("\n--- OPT-OUT ---")
        for ev in summary.opted_out:
            print(f"  Row {ev.row_number} | {ev.school_name} <{ev.email}>")
            print(f"    Snippet: {ev.snippet}")

    if summary.bounced:
        print("\n--- BOUNCED ---")
        for ev in summary.bounced:
            print(f"  Row {ev.row_number} | {ev.school_name} <{ev.email}>")
            print(f"    Reason:  {ev.snippet}")

    if summary.auto_replies:
        print("\n--- AUTO-REPLIES / OOO ---")
        for ev in summary.auto_replies:
            print(f"  Row {ev.row_number} | {ev.school_name} <{ev.email}> | {ev.subject}")

    print(f"{divider}\n")

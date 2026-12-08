"""Google Sheets client mapped to the shared `techmire-uk-education-leads-2015-data` schema."""

from __future__ import annotations

import logging
import re
import threading
import time
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Callable, TypeVar

import gspread
from google.oauth2.service_account import Credentials
from gspread.exceptions import APIError, WorksheetNotFound

from config import Settings

logger = logging.getLogger(__name__)

T = TypeVar("T")

SCOPES = [
    "https://www.googleapis.com/auth/spreadsheets",
    "https://www.googleapis.com/auth/drive",
]

# Global lock to serialize concurrent gspread operations across multi-user threads
_SHEETS_LOCK = threading.RLock()

# Exact 1-based A1 column letters across all 3 outreach tabs:
#   Independent schools | Colleges and 16-19 | Academies and free schools
COL_LETTERS: dict[str, str] = {
    "school_name": "B",
    "website_address": "J",
    "email_2015": "K",
    "assigned_to": "O",
    "outreach_status": "P",
    "notes": "Q",
    "contact_name": "R",
    "contact_role": "S",
    "contact_email": "T",
    "last_contact_date": "U",
    "next_action_date": "V",
    "subject_line_used": "W",
    "call_notes_link": "X",
    # Auto-appended helper columns in Y:AB
    "draft_subject": "Y",
    "draft_body": "Z",
    "thread_message_id": "AA",
    "reply_snippet": "AB",
}

HELPER_COLUMNS: tuple[tuple[str, str], ...] = (
    ("Y", "Draft Subject"),
    ("Z", "Draft Body"),
    ("AA", "Thread / Message ID"),
    ("AB", "Reply Snippet"),
)

SCORECARD_TAB_NAME = "Weekly scorecard"


def col_letter_to_index(letter: str) -> int:
    """Convert an A1 column letter (e.g. 'AA') to a 0-based list index."""
    idx = 0
    for ch in letter.upper():
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx - 1


COL_INDICES: dict[str, int] = {
    key: col_letter_to_index(letter) for key, letter in COL_LETTERS.items()
}

# Canonical Outreach Status values
STATUS_PENDING = "Pending"
STATUS_VERIFIED = "Verified"
STATUS_SENT = "Sent"
STATUS_FOLLOWUP_1 = "FollowUp1"
STATUS_FOLLOWUP_2 = "FollowUp2"
STATUS_REPLIED = "Replied"
STATUS_CHECK_SENT = "Check Sent"
STATUS_CALL_BOOKED = "Call Booked"
STATUS_PROPOSAL_SENT = "Proposal Sent"
STATUS_WON = "Won"
STATUS_NOT_NOW = "Not Now"
STATUS_NOT_A_FIT = "Not a Fit"
STATUS_BOUNCED = "Bounced"
STATUS_OPT_OUT = "Opt-Out"
STATUS_CLOSED_NO_REPLY = "Closed - No Reply"
STATUS_CLOSED_SCHOOL = "Closed (School)"
STATUS_SKIPPED = "Skipped"

ACTIVE_SENT_STATUSES = {STATUS_SENT, STATUS_FOLLOWUP_1, STATUS_FOLLOWUP_2}
FOLLOWUP_ELIGIBLE_STATUSES = {STATUS_SENT, STATUS_FOLLOWUP_1}

_HONORIFICS = {
    "mr", "mrs", "ms", "miss", "mx", "dr", "prof",
    "professor", "rev", "reverend", "sir", "dame",
}

_GENERIC_EMAIL_PREFIXES = {
    "admin", "administration", "admissions", "bursar", "business", "clerk",
    "contact", "deputy", "director", "enquiries", "enquiry", "exec", "finance",
    "general", "governor", "governors", "head", "headmaster", "headmistress",
    "headteacher", "hello", "help", "ht", "info", "information", "it", "mail",
    "manager", "nursery", "office", "parent", "parents", "post", "primary",
    "principal", "reception", "school", "schooloffice", "sec", "secondary",
    "secretary", "senco", "sen", "special", "staff", "support", "team",
    "webmaster", "welcome",
}


def _cell(row: list[str], field: str) -> str:
    idx = COL_INDICES[field]
    if idx < len(row):
        return row[idx].strip()
    return ""


def parse_sheet_date(raw_value: str) -> date | None:
    """Parse ISO dates, ISO timestamps, or UK DD/MM/YYYY dates from a sheet cell."""
    val = raw_value.strip()
    if not val:
        return None

    try:
        return datetime.fromisoformat(val.replace("Z", "+00:00")).date()
    except ValueError:
        pass

    for fmt in ("%Y-%m-%d", "%d/%m/%Y", "%d-%m-%Y", "%Y/%m/%d"):
        try:
            return datetime.strptime(val[:10], fmt).date()
        except ValueError:
            continue
    return None


def append_log_entry(existing_log: str, message: str, max_chars: int = 1500) -> str:
    """Append a timestamped log entry while capping total cell size."""
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M")
    entry = f"[{stamp}] {message.strip()}"
    combined = f"{existing_log.strip()}\n{entry}".strip() if existing_log.strip() else entry
    if len(combined) > max_chars:
        combined = "..." + combined[-(max_chars - 3) :]
    return combined


@dataclass
class LeadRow:
    """Strongly typed representation of a single row in the shared leads sheet."""

    row_number: int
    school_name: str
    website_address: str
    email_2015: str
    assigned_to: str
    outreach_status: str
    notes: str
    contact_name: str
    contact_role: str
    contact_email: str
    last_contact_date: str
    next_action_date: str
    subject_line_used: str
    call_notes_link: str
    draft_subject: str = ""
    draft_body: str = ""
    thread_message_id: str = ""
    reply_snippet: str = ""

    @classmethod
    def from_raw_row(cls, row_number: int, row: list[str]) -> "LeadRow":
        return cls(
            row_number=row_number,
            school_name=_cell(row, "school_name"),
            website_address=_cell(row, "website_address"),
            email_2015=_cell(row, "email_2015"),
            assigned_to=_cell(row, "assigned_to"),
            outreach_status=_cell(row, "outreach_status"),
            notes=_cell(row, "notes"),
            contact_name=_cell(row, "contact_name"),
            contact_role=_cell(row, "contact_role"),
            contact_email=_cell(row, "contact_email"),
            last_contact_date=_cell(row, "last_contact_date"),
            next_action_date=_cell(row, "next_action_date"),
            subject_line_used=_cell(row, "subject_line_used"),
            call_notes_link=_cell(row, "call_notes_link"),
            draft_subject=_cell(row, "draft_subject"),
            draft_body=_cell(row, "draft_body"),
            thread_message_id=_cell(row, "thread_message_id"),
            reply_snippet=_cell(row, "reply_snippet"),
        )

    @property
    def email(self) -> str:
        """Email target priority: Contact email (Col T) if present, else Email (2015) (Col K)."""
        return self.contact_email.strip() or self.email_2015.strip()

    @property
    def normalized_email(self) -> str:
        return self.email.strip().lower()

    # Compatibility aliases for existing modules
    @property
    def step1_sent_date(self) -> str:
        return self.last_contact_date

    @property
    def followup_date(self) -> str:
        return self.next_action_date

    @property
    def ai_research_notes(self) -> str:
        return self.notes

    @property
    def logs_error(self) -> str:
        return self.notes

    @logs_error.setter
    def logs_error(self, value: str) -> None:
        self.notes = value

    @property
    def la_name(self) -> str:
        return ""

    @property
    def website_audit(self) -> str:
        return ""

    @property
    def recommended_offer(self) -> str:
        match = re.search(r"Offer\s*[:=]\s*(Website|Gradewise AI|IMS)", self.notes, re.IGNORECASE)
        return match.group(1) if match else ""

    @property
    def recipient_type(self) -> str:
        if self.contact_first_name:
            return "Named"
        return "Other"

    @property
    def departments(self) -> list[str]:
        return []

    @property
    def department_details(self) -> dict[str, str]:
        return {}

    @property
    def is_multi_department(self) -> bool:
        return False

    @property
    def is_clean_valid(self) -> bool:
        return bool(self.normalized_email)

    @property
    def contact_first_name(self) -> str | None:
        """Extract a real first name from Col R (Contact name), else personal email prefix."""
        raw_contact = self.contact_name.strip().replace("[", "").replace("]", "")
        if raw_contact:
            tokens = [t.strip(".,") for t in raw_contact.split() if t.strip(".,")]
            if tokens:
                first_lower = tokens[0].lower()
                if first_lower in _HONORIFICS:
                    if len(tokens) >= 3:
                        return tokens[1]
                    if len(tokens) == 2:
                        return f"{tokens[0]} {tokens[1]}"
                    return None
                if len(tokens[0]) >= 2 and tokens[0].replace("-", "").replace("'", "").isalpha():
                    return tokens[0]

        local = self.normalized_email.split("@", 1)[0] if "@" in self.normalized_email else ""
        parts = [p for p in re.split(r"[._-]+", local) if p]
        if len(parts) < 2:
            return None
        candidate = parts[0]
        if len(candidate) < 3 or not candidate.isalpha():
            return None
        if candidate.lower() in _GENERIC_EMAIL_PREFIXES:
            return None
        return candidate.capitalize()

    @property
    def email1_greeting(self) -> str:
        first = self.contact_first_name
        return f"Hi {first}," if first else "Dear Headteacher,"

    @property
    def followup_greeting(self) -> str:
        first = self.contact_first_name
        return f"Hi {first}," if first else "Hi Headteacher,"

    @property
    def thread_message_ids(self) -> list[str]:
        if not self.thread_message_id:
            return []
        tokens = re.split(r"[\s,]+", self.thread_message_id.strip())
        return [tok for tok in tokens if tok]

    @property
    def parsed_followup_date(self) -> date | None:
        return parse_sheet_date(self.next_action_date)

    def _is_pending_or_blank(self) -> bool:
        st = self.outreach_status.strip().lower()
        return st in {"", STATUS_PENDING.lower(), STATUS_VERIFIED.lower()}

    def is_ready_for_research(self) -> bool:
        return (
            self._is_pending_or_blank()
            and not self.draft_body.strip()
            and bool(self.school_name.strip())
        )

    def is_ready_for_send(self) -> bool:
        return (
            self._is_pending_or_blank()
            and bool(self.draft_body.strip())
            and bool(self.draft_subject.strip())
            and bool(self.normalized_email)
        )

    def is_due_for_followup(self, today: date) -> bool:
        if self.outreach_status.strip() not in FOLLOWUP_ELIGIBLE_STATUSES:
            return False
        if not self.normalized_email:
            return False
        due = self.parsed_followup_date
        return due is not None and due <= today


class SheetsClient:
    """Thread-safe, rate-limit-resilient wrapper over gspread for the shared workbook."""

    def __init__(self, settings: Settings, worksheet_name: str | None = None) -> None:
        self.settings = settings
        self.settings.validate_for_sheets()
        self.worksheet_name = (worksheet_name or settings.worksheet_name).strip()

        creds = Credentials.from_service_account_file(
            str(self.settings.google_credentials_path),
            scopes=SCOPES,
        )
        self._gc = gspread.authorize(creds)
        if self.settings.spreadsheet_id:
            self._spreadsheet = self._with_retry(
                lambda: self._gc.open_by_key(self.settings.spreadsheet_id)
            )
        else:
            self._spreadsheet = self._with_retry(
                lambda: self._gc.open(self.settings.spreadsheet_name)
            )
        self._worksheet = self._with_retry(
            lambda: self._spreadsheet.worksheet(self.worksheet_name)
        )
        self.ensure_helper_columns()

    @staticmethod
    def _with_retry(fn: Callable[[], T], max_attempts: int = 5) -> T:
        delay = 2.0
        for attempt in range(1, max_attempts + 1):
            try:
                with _SHEETS_LOCK:
                    return fn()
            except APIError as exc:
                status_code = getattr(getattr(exc, "response", None), "status_code", None)
                retryable = status_code in {429, 500, 502, 503, 504}
                if not retryable or attempt == max_attempts:
                    raise
                logger.warning(
                    "Google Sheets API HTTP %s (attempt %d/%d); retrying in %.1fs...",
                    status_code,
                    attempt,
                    max_attempts,
                    delay,
                )
                time.sleep(delay)
                delay = min(delay * 2, 32.0)
        raise RuntimeError("Unreachable retry state")

    def ensure_helper_columns(self) -> None:
        """Auto-append helper columns Y:AB (`Draft Subject`, `Draft Body`, `Thread / Message ID`, `Reply Snippet`) if missing."""
        def _check_and_append() -> None:
            if self._worksheet.col_count < 28:
                self._worksheet.resize(cols=28)
            header_row = self._worksheet.row_values(1)
            updates = []
            for col_letter, expected_title in HELPER_COLUMNS:
                idx = col_letter_to_index(col_letter)
                current = header_row[idx].strip() if idx < len(header_row) else ""
                if not current:
                    updates.append({"range": f"{col_letter}1", "values": [[expected_title]]})
            if updates:
                self._worksheet.batch_update(updates, value_input_option="RAW")
                logger.info("Initialized helper columns Y:AB on tab %r.", self.worksheet_name)

        self._with_retry(_check_and_append)

    def fetch_all_leads(self) -> list[LeadRow]:
        """Read all rows from the active worksheet (starting at row 2)."""
        all_rows: list[list[str]] = self._with_retry(self._worksheet.get_all_values)
        leads: list[LeadRow] = []
        for row_number, raw_row in enumerate(all_rows[1:], start=2):
            if not any(cell.strip() for cell in raw_row):
                continue
            leads.append(LeadRow.from_raw_row(row_number=row_number, row=raw_row))
        return leads

    def update_fields(self, row_number: int, field_values: dict[str, Any]) -> None:
        """Batch-update specific named columns on a single row in one API call."""
        if not field_values:
            return
        payload = []
        for field_name, value in field_values.items():
            col_letter = COL_LETTERS[field_name]
            payload.append(
                {
                    "range": f"{col_letter}{row_number}",
                    "values": [["" if value is None else str(value)]],
                }
            )
        self._with_retry(
            lambda: self._worksheet.batch_update(payload, value_input_option="RAW")
        )

    def save_research(
        self,
        lead: LeadRow,
        recommended_offer: str,
        research_notes: str,
        draft_subject: str,
        draft_body: str,
        subject_line_used: str | None = None,
        log_note: str | None = None,
        assigned_to: str | None = None,
    ) -> None:
        note_body = f"Offer: {recommended_offer} | {research_notes}".strip()
        if log_note:
            note_body = append_log_entry(note_body, log_note)
        updates: dict[str, Any] = {
            "notes": note_body,
            "draft_subject": draft_subject,
            "draft_body": draft_body,
        }
        if not lead.outreach_status.strip():
            updates["outreach_status"] = STATUS_PENDING
        if subject_line_used:
            updates["subject_line_used"] = subject_line_used
        if assigned_to and not lead.assigned_to.strip():
            updates["assigned_to"] = assigned_to
        self.update_fields(lead.row_number, updates)

    def save_initial_send(
        self,
        lead: LeadRow,
        message_id: str,
        sent_timestamp_iso: str,
        followup_date_iso: str,
        log_note: str,
        assigned_to: str | None = None,
    ) -> None:
        updates: dict[str, Any] = {
            "outreach_status": STATUS_SENT,
            "last_contact_date": sent_timestamp_iso[:10],
            "next_action_date": followup_date_iso,
            "thread_message_id": message_id,
            "notes": append_log_entry(lead.notes, log_note),
        }
        if assigned_to and not lead.assigned_to.strip():
            updates["assigned_to"] = assigned_to
        self.update_fields(lead.row_number, updates)

    def save_followup_send(
        self,
        lead: LeadRow,
        new_status: str,
        updated_thread_ids: str,
        next_followup_date_iso: str,
        log_note: str,
        sent_date_iso: str | None = None,
    ) -> None:
        updates: dict[str, Any] = {
            "outreach_status": new_status,
            "next_action_date": next_followup_date_iso,
            "thread_message_id": updated_thread_ids,
            "notes": append_log_entry(lead.notes, log_note),
        }
        if sent_date_iso:
            updates["last_contact_date"] = sent_date_iso[:10]
        self.update_fields(lead.row_number, updates)

    def save_inbox_event(
        self,
        lead: LeadRow,
        new_status: str,
        reply_snippet: str,
        log_note: str,
    ) -> None:
        updates = {
            "outreach_status": new_status,
            "next_action_date": "",
            "reply_snippet": reply_snippet[:250],
            "notes": append_log_entry(lead.notes, log_note),
        }
        self.update_fields(lead.row_number, updates)

    def log_row_error(self, lead: LeadRow, error_message: str) -> None:
        updated_log = append_log_entry(lead.notes, f"ERROR: {error_message}")
        self.update_fields(lead.row_number, {"notes": updated_log})
        lead.notes = updated_log

    def sync_weekly_scorecard(
        self,
        *,
        display_name: str,
        week_starting: str,
        counts: dict[str, int],
    ) -> int:
        """Upsert the matching (Week starting, Intern) row in `Weekly scorecard`."""
        def _upsert() -> int:
            try:
                ws = self._spreadsheet.worksheet(SCORECARD_TAB_NAME)
            except WorksheetNotFound:
                ws = self._spreadsheet.add_worksheet(title=SCORECARD_TAB_NAME, rows=200, cols=10)
                ws.update(
                    "A1:H1",
                    [[
                        "Week starting",
                        "Intern",
                        "Verified",
                        "Email 1 sent",
                        "Follow-ups sent",
                        "Replies",
                        "Opt-outs",
                        "Bounces",
                    ]],
                    value_input_option="RAW",
                )

            all_rows = ws.get_all_values()
            if not all_rows:
                headers = [
                    "Week starting", "Intern", "Verified",
                    "Email 1 sent", "Follow-ups sent", "Replies", "Opt-outs", "Bounces",
                ]
                ws.update("A1:H1", [headers], value_input_option="RAW")
                all_rows = [headers]
            else:
                headers = all_rows[0]

            # Map scorecard header names dynamically to activity_logs action keys
            col_map: dict[int, str] = {}
            for idx, raw_h in enumerate(headers):
                h = raw_h.strip().lower()
                if not h:
                    continue
                if "verified" in h:
                    col_map[idx] = "verified"
                elif "follow" in h:
                    col_map[idx] = "followup"
                elif "email" in h or "sent" in h:
                    col_map[idx] = "email_1"
                elif "repl" in h:
                    col_map[idx] = "reply"
                elif "opt" in h:
                    col_map[idx] = "opt_out"
                elif "bounc" in h:
                    col_map[idx] = "bounce"

            target_row_num: int | None = None
            for r_num, row in enumerate(all_rows[1:], start=2):
                wk = row[0].strip() if len(row) > 0 else ""
                intern = row[1].strip() if len(row) > 1 else ""
                if wk == week_starting and intern.lower() == display_name.strip().lower():
                    target_row_num = r_num
                    break

            if target_row_num is None:
                # Reuse first blank row if present, else append
                for r_num, row in enumerate(all_rows[1:], start=2):
                    if not any(c.strip() for c in row):
                        target_row_num = r_num
                        break
                if target_row_num is None:
                    target_row_num = len(all_rows) + 1

            payload = [
                {"range": f"A{target_row_num}", "values": [[week_starting]]},
                {"range": f"B{target_row_num}", "values": [[display_name.strip()]]},
            ]
            for idx, action_key in col_map.items():
                col_let = gspread.utils.rowcol_to_a1(1, idx + 1)[:-1]
                payload.append(
                    {
                        "range": f"{col_let}{target_row_num}",
                        "values": [[int(counts.get(action_key, 0))]],
                    }
                )
            ws.batch_update(payload, value_input_option="USER_ENTERED")
            return target_row_num

        return self._with_retry(_upsert)

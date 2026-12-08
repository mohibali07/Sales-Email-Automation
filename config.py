"""Application configuration loader backed by environment variables (.env)."""

from __future__ import annotations

import os
from dataclasses import dataclass, replace
from datetime import time
from pathlib import Path
from zoneinfo import ZoneInfo

from dotenv import load_dotenv


def _parse_bool(value: str | None, default: bool = False) -> bool:
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "y", "on"}


def _parse_int(value: str | None, default: int) -> int:
    if value is None or not value.strip():
        return default
    try:
        return int(value.strip())
    except ValueError as exc:
        raise ValueError(f"Expected integer config value, got: {value!r}") from exc


def _parse_time(value: str | None, default: str) -> time:
    raw = (value or default).strip()
    parts = raw.split(":")
    if len(parts) != 2:
        raise ValueError(f"Expected HH:MM time format, got: {raw!r}")
    return time(hour=int(parts[0]), minute=int(parts[1]))


@dataclass(frozen=True)
class Settings:
    """Validated runtime settings for the UK Schools outreach automation."""

    # Google Sheets
    google_credentials_path: Path
    spreadsheet_id: str
    spreadsheet_name: str
    worksheet_name: str

    # App Security
    app_secret_key: str

    # Gemini AI
    gemini_api_key: str
    gemini_model: str
    gemini_fallback_model: str

    # Sender identity
    sender_name: str
    sender_email: str
    message_id_domain: str

    # SMTP
    smtp_host: str
    smtp_port: int
    smtp_use_ssl: bool
    smtp_user: str
    smtp_password: str

    # IMAP
    imap_host: str
    imap_port: int
    imap_cert_hostname: str
    imap_user: str
    imap_password: str
    imap_folder: str
    imap_lookback_days: int

    # Safety & cadence
    dry_run: bool
    min_delay_seconds: int
    max_delay_seconds: int
    timezone_name: str
    work_start_time: time
    work_end_time: time
    followup1_days: int
    followup2_days: int
    scrape_timeout_seconds: int

    @property
    def tz(self) -> ZoneInfo:
        return ZoneInfo(self.timezone_name)

    def validate_for_sheets(self) -> None:
        if not self.google_credentials_path.exists():
            raise FileNotFoundError(
                f"Google credentials file not found: {self.google_credentials_path}"
            )

    def validate_for_gemini(self) -> None:
        if not self.gemini_api_key:
            raise ValueError("GEMINI_API_KEY is required in .env for AI generation.")

    def validate_for_smtp(self) -> None:
        if self.dry_run:
            return
        missing = [
            name
            for name, val in [
                ("SMTP_HOST", self.smtp_host),
                ("SMTP_USER", self.smtp_user),
                ("SMTP_PASSWORD", self.smtp_password),
                ("SENDER_EMAIL", self.sender_email),
            ]
            if not val
        ]
        if missing:
            raise ValueError(f"Missing required SMTP settings in .env: {', '.join(missing)}")

    def validate_for_imap(self) -> None:
        missing = [
            name
            for name, val in [
                ("IMAP_HOST", self.imap_host),
                ("IMAP_USER", self.imap_user),
                ("IMAP_PASSWORD", self.imap_password),
            ]
            if not val
        ]
        if missing:
            raise ValueError(f"Missing required IMAP settings in .env: {', '.join(missing)}")

    def with_user_overrides(
        self,
        *,
        worksheet_name: str,
        sender_name: str,
        sender_email: str,
        smtp_host: str,
        smtp_port: int,
        smtp_use_ssl: bool,
        smtp_user: str,
        smtp_password: str,
        imap_host: str,
        imap_port: int,
        imap_user: str,
        imap_password: str,
        dry_run: bool,
    ) -> "Settings":
        """Return a copy of Settings scoped to an authenticated user's mailbox and tab."""
        email_domain = sender_email.split("@", 1)[1].strip() if "@" in sender_email else self.message_id_domain
        return replace(
            self,
            worksheet_name=worksheet_name or self.worksheet_name,
            sender_name=sender_name or self.sender_name,
            sender_email=sender_email or self.sender_email,
            message_id_domain=email_domain or self.message_id_domain,
            smtp_host=smtp_host or self.smtp_host,
            smtp_port=smtp_port or self.smtp_port,
            smtp_use_ssl=smtp_use_ssl,
            smtp_user=smtp_user or sender_email or self.smtp_user,
            smtp_password=smtp_password,
            imap_host=imap_host or self.imap_host,
            imap_port=imap_port or self.imap_port,
            imap_user=imap_user or sender_email or self.imap_user,
            imap_password=imap_password,
            dry_run=dry_run,
        )


def _clean_host(value: str | None) -> str:
    """Sanitize hostnames against accidental whitespace, quotes, or URL schemes."""
    raw = (value or "").strip().strip('"').strip("'").strip()
    for prefix in ("https://", "http://"):
        if raw.lower().startswith(prefix):
            raw = raw[len(prefix) :]
    return raw.split("/", 1)[0].strip()


def load_settings(env_path: str | Path | None = None) -> Settings:
    """Load settings from `.env` (always preferring latest `.env` edits)."""
    if env_path is not None:
        load_dotenv(dotenv_path=env_path, override=True)
    else:
        load_dotenv(override=True)

    base_dir = Path(__file__).resolve().parent
    raw_creds = os.getenv("GOOGLE_CREDENTIALS_PATH", "credentials.json").strip()
    creds_path = Path(raw_creds)
    if not creds_path.is_absolute():
        creds_path = base_dir / creds_path

    sender_email = os.getenv("SENDER_EMAIL", "mohib@techmiresolutions.com").strip()
    smtp_port = _parse_int(os.getenv("SMTP_PORT"), 465)
    smtp_use_ssl_default = smtp_port == 465

    min_delay = _parse_int(os.getenv("MIN_DELAY_SECONDS"), 180)
    max_delay = _parse_int(os.getenv("MAX_DELAY_SECONDS"), 420)
    if min_delay < 0 or max_delay < min_delay:
        raise ValueError(
            f"Invalid delay range: MIN_DELAY_SECONDS={min_delay}, MAX_DELAY_SECONDS={max_delay}"
        )

    return Settings(
        google_credentials_path=creds_path,
        spreadsheet_id=os.getenv("SPREADSHEET_ID", "").strip(),
        spreadsheet_name=os.getenv("SPREADSHEET_NAME", "techmire-uk-education-leads-2015-data").strip(),
        worksheet_name=os.getenv("WORKSHEET_NAME", "Independent schools").strip(),
        app_secret_key=os.getenv("APP_SECRET_KEY", "").strip(),
        gemini_api_key=os.getenv("GEMINI_API_KEY", "").strip(),
        gemini_model=os.getenv("GEMINI_MODEL", "gemini-3.8-flash").strip(),
        gemini_fallback_model=os.getenv("GEMINI_FALLBACK_MODEL", "gemini-3.5-flash").strip(),
        sender_name=os.getenv("SENDER_NAME", "Mohib").strip(),
        sender_email=sender_email,
        message_id_domain=_clean_host(os.getenv("MESSAGE_ID_DOMAIN", "techmiresolutions.com")),
        smtp_host=_clean_host(os.getenv("SMTP_HOST", "")),
        smtp_port=smtp_port,
        smtp_use_ssl=_parse_bool(os.getenv("SMTP_USE_SSL"), default=smtp_use_ssl_default),
        smtp_user=os.getenv("SMTP_USER", sender_email).strip(),
        smtp_password=os.getenv("SMTP_PASSWORD", "").strip(),
        imap_host=_clean_host(os.getenv("IMAP_HOST", "")),
        imap_port=_parse_int(os.getenv("IMAP_PORT"), 993),
        imap_cert_hostname=_clean_host(os.getenv("IMAP_CERT_HOSTNAME", "")),
        imap_user=os.getenv("IMAP_USER", sender_email).strip(),
        imap_password=os.getenv("IMAP_PASSWORD", "").strip(),
        imap_folder=os.getenv("IMAP_FOLDER", "INBOX").strip(),
        imap_lookback_days=_parse_int(os.getenv("IMAP_LOOKBACK_DAYS"), 14),
        dry_run=_parse_bool(os.getenv("DRY_RUN"), default=True),
        min_delay_seconds=min_delay,
        max_delay_seconds=max_delay,
        timezone_name=os.getenv("TIMEZONE", "Europe/London").strip(),
        work_start_time=_parse_time(os.getenv("WORK_START_TIME"), "08:30"),
        work_end_time=_parse_time(os.getenv("WORK_END_TIME"), "15:30"),
        followup1_days=_parse_int(os.getenv("FOLLOWUP1_DAYS"), 5),
        followup2_days=_parse_int(os.getenv("FOLLOWUP2_DAYS"), 7),
        scrape_timeout_seconds=_parse_int(os.getenv("SCRAPE_TIMEOUT_SECONDS"), 10),
    )

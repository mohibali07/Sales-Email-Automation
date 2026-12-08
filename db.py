"""SQLite database, Fernet credential encryption, PBKDF2 password hashing, and session tokens."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import sqlite3
import threading
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

from cryptography.fernet import Fernet, InvalidToken

VALID_TABS: tuple[str, ...] = (
    "Independent schools",
    "Colleges and 16-19",
    "Academies and free schools",
)
VALID_ROLES: tuple[str, ...] = ("admin", "intern")
VALID_ACTIONS: tuple[str, ...] = (
    "verified",
    "email_1",
    "followup",
    "reply",
    "opt_out",
    "bounce",
)

DEFAULT_DB_PATH = Path(__file__).resolve().parent / "data" / "app.db"


def monday_of_week(target_date: date) -> str:
    """Return the Monday (YYYY-MM-DD) for the week containing `target_date`."""
    monday = target_date - timedelta(days=target_date.weekday())
    return monday.isoformat()


def _derive_fernet_key(secret_key: str) -> bytes:
    clean = (secret_key or "").strip()
    if not clean:
        raise ValueError("APP_SECRET_KEY is required in .env for encryption and sessions.")
    raw_bytes = clean.encode("utf-8")
    # Accept a pre-formatted 44-char Fernet key directly if valid
    if len(raw_bytes) == 44:
        try:
            Fernet(raw_bytes)
            return raw_bytes
        except Exception:
            pass
    digest = hashlib.sha256(raw_bytes).digest()
    return base64.urlsafe_b64encode(digest)


def encrypt_secret(plaintext: str, secret_key: str) -> str:
    if not plaintext:
        return ""
    f = Fernet(_derive_fernet_key(secret_key))
    return f.encrypt(plaintext.encode("utf-8")).decode("ascii")


def decrypt_secret(ciphertext: str, secret_key: str) -> str:
    if not ciphertext:
        return ""
    f = Fernet(_derive_fernet_key(secret_key))
    try:
        return f.decrypt(ciphertext.encode("ascii")).decode("utf-8")
    except InvalidToken as exc:
        raise ValueError("Could not decrypt stored credential (APP_SECRET_KEY mismatch?).") from exc


def hash_password(password: str) -> str:
    if not password:
        raise ValueError("Password cannot be empty.")
    salt = secrets.token_bytes(16)
    iterations = 260_000
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return f"pbkdf2_sha256${iterations}${base64.b64encode(salt).decode('ascii')}${base64.b64encode(dk).decode('ascii')}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        scheme, iter_str, salt_b64, dk_b64 = stored_hash.split("$", 3)
        if scheme != "pbkdf2_sha256":
            return False
        iterations = int(iter_str)
        salt = base64.b64decode(salt_b64.encode("ascii"))
        expected_dk = base64.b64decode(dk_b64.encode("ascii"))
        actual_dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
        return hmac.compare_digest(actual_dk, expected_dk)
    except Exception:
        return False


def _signing_key(secret_key: str) -> bytes:
    clean = (secret_key or "").strip()
    if not clean:
        raise ValueError("APP_SECRET_KEY is required in .env for session signing.")
    return hashlib.sha256(f"session:{clean}".encode("utf-8")).digest()


def create_session_token(user_id: int, secret_key: str, max_age_seconds: int = 7 * 86400) -> str:
    payload = {"uid": user_id, "exp": int(time.time()) + max_age_seconds}
    payload_b64 = base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).decode("ascii")
    sig = hmac.new(_signing_key(secret_key), payload_b64.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{payload_b64}.{sig}"


def verify_session_token(token: str, secret_key: str) -> int | None:
    if not token or "." not in token:
        return None
    try:
        payload_b64, sig = token.rsplit(".", 1)
        expected_sig = hmac.new(_signing_key(secret_key), payload_b64.encode("ascii"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expected_sig):
            return None
        padded = payload_b64 + "=" * (-len(payload_b64) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        if int(data.get("exp", 0)) < int(time.time()):
            return None
        return int(data["uid"])
    except Exception:
        return None


@dataclass(frozen=True)
class UserRecord:
    id: int
    username: str
    password_hash: str
    display_name: str
    role: str
    assigned_tab: str
    sender_name: str
    sender_email: str
    smtp_host: str
    smtp_port: int
    smtp_use_ssl: bool
    smtp_user: str
    smtp_password_enc: str
    imap_host: str
    imap_port: int
    imap_user: str
    imap_password_enc: str
    dry_run: bool
    created_at: str

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "username": self.username,
            "display_name": self.display_name,
            "role": self.role,
            "assigned_tab": self.assigned_tab,
            "sender_name": self.sender_name,
            "sender_email": self.sender_email,
            "smtp_host": self.smtp_host,
            "smtp_port": self.smtp_port,
            "smtp_use_ssl": self.smtp_use_ssl,
            "smtp_user": self.smtp_user,
            "has_smtp_password": bool(self.smtp_password_enc),
            "imap_host": self.imap_host,
            "imap_port": self.imap_port,
            "imap_user": self.imap_user,
            "has_imap_password": bool(self.imap_password_enc),
            "dry_run": self.dry_run,
            "created_at": self.created_at,
        }


class Database:
    """Thread-safe SQLite store for users and outreach activity logs."""

    def __init__(self, db_path: Path | str | None = None) -> None:
        self.db_path = Path(db_path) if db_path else DEFAULT_DB_PATH
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA foreign_keys = ON;")
        self._conn.execute("PRAGMA journal_mode = WAL;")
        self.init_db()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def init_db(self) -> None:
        with self._lock:
            self._conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                    password_hash TEXT NOT NULL,
                    display_name TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT 'intern',
                    assigned_tab TEXT NOT NULL,
                    sender_name TEXT NOT NULL DEFAULT '',
                    sender_email TEXT NOT NULL DEFAULT '',
                    smtp_host TEXT NOT NULL DEFAULT 'smtp.hostinger.com',
                    smtp_port INTEGER NOT NULL DEFAULT 465,
                    smtp_use_ssl INTEGER NOT NULL DEFAULT 1,
                    smtp_user TEXT NOT NULL DEFAULT '',
                    smtp_password_enc TEXT NOT NULL DEFAULT '',
                    imap_host TEXT NOT NULL DEFAULT 'imap.hostinger.com',
                    imap_port INTEGER NOT NULL DEFAULT 993,
                    imap_user TEXT NOT NULL DEFAULT '',
                    imap_password_enc TEXT NOT NULL DEFAULT '',
                    dry_run INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS activity_logs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    date TEXT NOT NULL,
                    week_starting TEXT NOT NULL,
                    tab_name TEXT NOT NULL,
                    row_num INTEGER NOT NULL,
                    action TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_activity_user_week
                    ON activity_logs (user_id, week_starting);
                CREATE INDEX IF NOT EXISTS idx_activity_user_date
                    ON activity_logs (user_id, date);
                """
            )
            self._conn.commit()

    @staticmethod
    def _row_to_user(row: sqlite3.Row | None) -> UserRecord | None:
        if row is None:
            return None
        return UserRecord(
            id=int(row["id"]),
            username=str(row["username"]),
            password_hash=str(row["password_hash"]),
            display_name=str(row["display_name"]),
            role=str(row["role"]),
            assigned_tab=str(row["assigned_tab"]),
            sender_name=str(row["sender_name"]),
            sender_email=str(row["sender_email"]),
            smtp_host=str(row["smtp_host"]),
            smtp_port=int(row["smtp_port"]),
            smtp_use_ssl=bool(row["smtp_use_ssl"]),
            smtp_user=str(row["smtp_user"]),
            smtp_password_enc=str(row["smtp_password_enc"]),
            imap_host=str(row["imap_host"]),
            imap_port=int(row["imap_port"]),
            imap_user=str(row["imap_user"]),
            imap_password_enc=str(row["imap_password_enc"]),
            dry_run=bool(row["dry_run"]),
            created_at=str(row["created_at"]),
        )

    def create_user(
        self,
        *,
        username: str,
        password: str,
        display_name: str,
        role: str = "intern",
        assigned_tab: str = VALID_TABS[0],
        sender_name: str = "",
        sender_email: str = "",
        smtp_host: str = "smtp.hostinger.com",
        smtp_port: int = 465,
        smtp_use_ssl: bool = True,
        smtp_user: str = "",
        smtp_password: str = "",
        imap_host: str = "imap.hostinger.com",
        imap_port: int = 993,
        imap_user: str = "",
        imap_password: str = "",
        dry_run: bool = True,
        secret_key: str = "",
    ) -> UserRecord:
        if role not in VALID_ROLES:
            raise ValueError(f"Invalid role: {role!r}")
        if assigned_tab not in VALID_TABS:
            raise ValueError(f"Invalid assigned_tab: {assigned_tab!r}")

        pw_hash = hash_password(password)
        smtp_enc = encrypt_secret(smtp_password, secret_key) if smtp_password else ""
        imap_enc = encrypt_secret(imap_password, secret_key) if imap_password else ""
        created_at = datetime.utcnow().isoformat(timespec="seconds") + "Z"

        with self._lock:
            cur = self._conn.execute(
                """
                INSERT INTO users (
                    username, password_hash, display_name, role, assigned_tab,
                    sender_name, sender_email, smtp_host, smtp_port, smtp_use_ssl,
                    smtp_user, smtp_password_enc, imap_host, imap_port, imap_user,
                    imap_password_enc, dry_run, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    username.strip().lower(),
                    pw_hash,
                    display_name.strip(),
                    role,
                    assigned_tab,
                    sender_name.strip() or display_name.strip(),
                    sender_email.strip(),
                    smtp_host.strip(),
                    int(smtp_port),
                    1 if smtp_use_ssl else 0,
                    smtp_user.strip() or sender_email.strip(),
                    smtp_enc,
                    imap_host.strip(),
                    int(imap_port),
                    imap_user.strip() or sender_email.strip(),
                    imap_enc,
                    1 if dry_run else 0,
                    created_at,
                ),
            )
            self._conn.commit()
            user = self.get_user_by_id(int(cur.lastrowid))
            assert user is not None
            return user

    def get_user_by_id(self, user_id: int) -> UserRecord | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
            return self._row_to_user(row)

    def get_user_by_username(self, username: str) -> UserRecord | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM users WHERE username = ? COLLATE NOCASE",
                (username.strip().lower(),),
            ).fetchone()
            return self._row_to_user(row)

    def list_users(self) -> list[UserRecord]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM users ORDER BY id ASC").fetchall()
            return [u for u in (self._row_to_user(r) for r in rows) if u is not None]

    def count_users(self) -> int:
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) AS cnt FROM users").fetchone()
            return int(row["cnt"]) if row else 0

    def authenticate_user(self, username: str, password: str) -> UserRecord | None:
        user = self.get_user_by_username(username)
        if not user:
            return None
        if not verify_password(password, user.password_hash):
            return None
        return user

    def update_user_settings(
        self,
        user_id: int,
        *,
        secret_key: str,
        display_name: str | None = None,
        assigned_tab: str | None = None,
        sender_name: str | None = None,
        sender_email: str | None = None,
        smtp_host: str | None = None,
        smtp_port: int | None = None,
        smtp_use_ssl: bool | None = None,
        smtp_user: str | None = None,
        smtp_password: str | None = None,
        imap_host: str | None = None,
        imap_port: int | None = None,
        imap_user: str | None = None,
        imap_password: str | None = None,
        dry_run: bool | None = None,
        new_password: str | None = None,
    ) -> UserRecord:
        existing = self.get_user_by_id(user_id)
        if not existing:
            raise ValueError(f"User {user_id} not found.")

        if assigned_tab is not None and assigned_tab not in VALID_TABS:
            raise ValueError(f"Invalid assigned_tab: {assigned_tab!r}")

        fields: dict[str, Any] = {}
        if display_name is not None and display_name.strip():
            fields["display_name"] = display_name.strip()
        if assigned_tab is not None:
            fields["assigned_tab"] = assigned_tab
        if sender_name is not None:
            fields["sender_name"] = sender_name.strip()
        if sender_email is not None:
            fields["sender_email"] = sender_email.strip()
        if smtp_host is not None:
            fields["smtp_host"] = smtp_host.strip()
        if smtp_port is not None:
            fields["smtp_port"] = int(smtp_port)
        if smtp_use_ssl is not None:
            fields["smtp_use_ssl"] = 1 if smtp_use_ssl else 0
        if smtp_user is not None:
            fields["smtp_user"] = smtp_user.strip()
        if smtp_password is not None and smtp_password != "":
            fields["smtp_password_enc"] = encrypt_secret(smtp_password, secret_key)
        if imap_host is not None:
            fields["imap_host"] = imap_host.strip()
        if imap_port is not None:
            fields["imap_port"] = int(imap_port)
        if imap_user is not None:
            fields["imap_user"] = imap_user.strip()
        if imap_password is not None and imap_password != "":
            fields["imap_password_enc"] = encrypt_secret(imap_password, secret_key)
        if dry_run is not None:
            fields["dry_run"] = 1 if dry_run else 0
        if new_password is not None and new_password.strip():
            fields["password_hash"] = hash_password(new_password.strip())

        if not fields:
            return existing

        assignments = ", ".join(f"{col} = ?" for col in fields.keys())
        values = list(fields.values()) + [user_id]
        with self._lock:
            self._conn.execute(f"UPDATE users SET {assignments} WHERE id = ?", values)
            self._conn.commit()
        updated = self.get_user_by_id(user_id)
        assert updated is not None
        return updated

    def update_user_admin(
        self,
        user_id: int,
        *,
        display_name: str | None = None,
        role: str | None = None,
        assigned_tab: str | None = None,
        new_password: str | None = None,
    ) -> UserRecord:
        if role is not None and role not in VALID_ROLES:
            raise ValueError(f"Invalid role: {role!r}")
        if assigned_tab is not None and assigned_tab not in VALID_TABS:
            raise ValueError(f"Invalid assigned_tab: {assigned_tab!r}")
        fields: dict[str, Any] = {}
        if display_name is not None and display_name.strip():
            fields["display_name"] = display_name.strip()
        if role is not None:
            fields["role"] = role
        if assigned_tab is not None:
            fields["assigned_tab"] = assigned_tab
        if new_password is not None and new_password.strip():
            fields["password_hash"] = hash_password(new_password.strip())
        if not fields:
            user = self.get_user_by_id(user_id)
            if not user:
                raise ValueError(f"User {user_id} not found.")
            return user
        assignments = ", ".join(f"{col} = ?" for col in fields.keys())
        values = list(fields.values()) + [user_id]
        with self._lock:
            self._conn.execute(f"UPDATE users SET {assignments} WHERE id = ?", values)
            self._conn.commit()
        updated = self.get_user_by_id(user_id)
        assert updated is not None
        return updated

    def delete_user(self, user_id: int) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
            self._conn.commit()
            return cur.rowcount > 0

    def decrypted_smtp_password(self, user: UserRecord, secret_key: str) -> str:
        return decrypt_secret(user.smtp_password_enc, secret_key)

    def decrypted_imap_password(self, user: UserRecord, secret_key: str) -> str:
        return decrypt_secret(user.imap_password_enc, secret_key)

    def log_activity(
        self,
        *,
        user_id: int,
        action: str,
        tab_name: str,
        row_num: int,
        action_date: date | None = None,
    ) -> dict[str, Any]:
        if action not in VALID_ACTIONS:
            raise ValueError(f"Invalid activity action: {action!r}")
        d = action_date or date.today()
        date_str = d.isoformat()
        week_str = monday_of_week(d)
        created_at = datetime.utcnow().isoformat(timespec="seconds") + "Z"

        with self._lock:
            cur = self._conn.execute(
                """
                INSERT INTO activity_logs (user_id, date, week_starting, tab_name, row_num, action, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (user_id, date_str, week_str, tab_name, int(row_num), action, created_at),
            )
            self._conn.commit()
            return {
                "id": int(cur.lastrowid),
                "user_id": user_id,
                "date": date_str,
                "week_starting": week_str,
                "tab_name": tab_name,
                "row_num": row_num,
                "action": action,
                "created_at": created_at,
            }

    def get_weekly_totals(self, user_id: int, week_starting: str) -> dict[str, int]:
        counts: dict[str, int] = {a: 0 for a in VALID_ACTIONS}
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT action, COUNT(*) AS cnt
                FROM activity_logs
                WHERE user_id = ? AND week_starting = ?
                GROUP BY action
                """,
                (user_id, week_starting),
            ).fetchall()
        for row in rows:
            act = str(row["action"])
            if act in counts:
                counts[act] = int(row["cnt"])
        return counts

    def get_distinct_weeks(self, user_id: int) -> list[str]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT DISTINCT week_starting FROM activity_logs WHERE user_id = ? ORDER BY week_starting DESC",
                (user_id,),
            ).fetchall()
        return [str(r["week_starting"]) for r in rows]

    def get_activity_summary(self, user_id: int | None = None, days: int = 14) -> dict[str, Any]:
        since_date = (date.today() - timedelta(days=max(days - 1, 0))).isoformat()
        where = "WHERE a.date >= ?"
        params: list[Any] = [since_date]
        if user_id is not None:
            where += " AND a.user_id = ?"
            params.append(user_id)

        with self._lock:
            daily_rows = self._conn.execute(
                f"""
                SELECT a.date, a.week_starting, a.action, COUNT(*) AS cnt
                FROM activity_logs a
                {where}
                GROUP BY a.date, a.week_starting, a.action
                ORDER BY a.date DESC
                """,
                params,
            ).fetchall()

            weekly_where = "WHERE a.user_id = ?" if user_id is not None else ""
            weekly_params = [user_id] if user_id is not None else []
            weekly_rows = self._conn.execute(
                f"""
                SELECT a.week_starting, u.id AS user_id, u.display_name, a.action, COUNT(*) AS cnt
                FROM activity_logs a
                JOIN users u ON u.id = a.user_id
                {weekly_where}
                GROUP BY a.week_starting, u.id, u.display_name, a.action
                ORDER BY a.week_starting DESC, u.display_name ASC
                """,
                weekly_params,
            ).fetchall()

        daily_map: dict[str, dict[str, Any]] = {}
        for r in daily_rows:
            d = str(r["date"])
            if d not in daily_map:
                daily_map[d] = {
                    "date": d,
                    "week_starting": str(r["week_starting"]),
                    **{a: 0 for a in VALID_ACTIONS},
                }
            act = str(r["action"])
            if act in daily_map[d]:
                daily_map[d][act] = int(r["cnt"])

        weekly_map: dict[tuple[str, int], dict[str, Any]] = {}
        for r in weekly_rows:
            key = (str(r["week_starting"]), int(r["user_id"]))
            if key not in weekly_map:
                weekly_map[key] = {
                    "week_starting": str(r["week_starting"]),
                    "user_id": int(r["user_id"]),
                    "display_name": str(r["display_name"]),
                    **{a: 0 for a in VALID_ACTIONS},
                }
            act = str(r["action"])
            if act in weekly_map[key]:
                weekly_map[key][act] = int(r["cnt"])

        return {
            "daily": list(daily_map.values()),
            "weekly": list(weekly_map.values()),
        }

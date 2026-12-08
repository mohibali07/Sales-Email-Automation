r"""Multi-user FastAPI web application for UK Schools Cold Email Outreach.

Run locally or in Docker:
    uvicorn app:app --host 0.0.0.0 --port 8000
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import signal
import smtplib
import ssl
import subprocess
import sys
import threading
import time
from collections import Counter, deque
from datetime import datetime
from pathlib import Path
from typing import Any, Literal

import uvicorn
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, StreamingResponse
from pydantic import BaseModel, Field

from config import Settings, load_settings
from db import (
    VALID_ROLES,
    VALID_TABS,
    Database,
    UserRecord,
    create_session_token,
    monday_of_week,
    verify_session_token,
)
from inbox_sync import open_imap_connection
from mailer import is_within_uk_working_hours, uk_now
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

BASE_DIR = Path(__file__).resolve().parent
ENV_PATH = BASE_DIR / ".env"
TEMPLATE_PATH = BASE_DIR / "templates" / "index.html"
BOT_SCRIPT_PATH = BASE_DIR / "bot.py"
SESSION_COOKIE_NAME = "uk_outreach_session"

app = FastAPI(title="UK Schools Outreach Dashboard", docs_url="/api/docs")
db = Database()


# ---------------------------------------------------------------------------
# Request / Response Models
# ---------------------------------------------------------------------------
class LoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=150)
    password: str = Field(min_length=1, max_length=200)


class StartJobRequest(BaseModel):
    command: Literal["RESEARCH", "SEND", "CHECK", "FOLLOWUP"]
    limit: int | None = Field(default=15, ge=1, le=200)
    force: bool = False


class DryRunToggleRequest(BaseModel):
    dry_run: bool


class UpdateDraftRequest(BaseModel):
    draft_subject: str = Field(min_length=1, max_length=300)
    draft_body: str = Field(min_length=1, max_length=5000)


class UpdateSettingsRequest(BaseModel):
    display_name: str = Field(min_length=1, max_length=100)
    assigned_tab: str
    sender_name: str = Field(default="", max_length=100)
    sender_email: str = Field(default="", max_length=200)
    smtp_host: str = Field(default="smtp.hostinger.com", max_length=200)
    smtp_port: int = Field(default=465, ge=1, le=65535)
    smtp_use_ssl: bool = True
    smtp_user: str = Field(default="", max_length=200)
    smtp_password: str = Field(default="", max_length=500)
    imap_host: str = Field(default="imap.hostinger.com", max_length=200)
    imap_port: int = Field(default=993, ge=1, le=65535)
    imap_user: str = Field(default="", max_length=200)
    imap_password: str = Field(default="", max_length=500)
    dry_run: bool = True
    new_password: str = Field(default="", max_length=200)


class TestConnectionRequest(BaseModel):
    smtp_host: str | None = None
    smtp_port: int | None = None
    smtp_use_ssl: bool | None = None
    smtp_user: str | None = None
    smtp_password: str | None = None
    imap_host: str | None = None
    imap_port: int | None = None
    imap_user: str | None = None
    imap_password: str | None = None


class AdminCreateUserRequest(BaseModel):
    username: str = Field(min_length=2, max_length=150)
    password: str = Field(min_length=6, max_length=200)
    display_name: str = Field(min_length=1, max_length=100)
    role: Literal["admin", "intern"] = "intern"
    assigned_tab: str = VALID_TABS[0]


class AdminUpdateUserRequest(BaseModel):
    display_name: str | None = Field(default=None, min_length=1, max_length=100)
    role: Literal["admin", "intern"] | None = None
    assigned_tab: str | None = None
    new_password: str | None = Field(default=None, max_length=200)


# ---------------------------------------------------------------------------
# Helpers: Settings, Auth, Clock
# ---------------------------------------------------------------------------
def get_fresh_settings() -> Settings:
    if ENV_PATH.exists():
        load_dotenv(dotenv_path=ENV_PATH, override=True)
    return load_settings(env_path=ENV_PATH if ENV_PATH.exists() else None)


def get_user_settings(base: Settings, user: UserRecord) -> Settings:
    smtp_pw = db.decrypted_smtp_password(user, base.app_secret_key)
    imap_pw = db.decrypted_imap_password(user, base.app_secret_key)
    return base.with_user_overrides(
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


def build_uk_clock_payload(settings: Settings) -> dict[str, Any]:
    now_uk = uk_now(settings)
    within, reason = is_within_uk_working_hours(settings, now=now_uk)
    return {
        "time_str": now_uk.strftime("%a %d %b %Y, %H:%M:%S %Z"),
        "short_time": now_uk.strftime("%H:%M %Z"),
        "date_iso": now_uk.date().isoformat(),
        "within_hours": within,
        "window": (
            f"Mon–Fri {settings.work_start_time.strftime('%H:%M')}–"
            f"{settings.work_end_time.strftime('%H:%M')} {settings.timezone_name}"
        ),
        "reason": reason,
    }


def get_current_user(request: Request) -> UserRecord:
    settings = get_fresh_settings()
    token = request.cookies.get(SESSION_COOKIE_NAME, "")
    user_id = verify_session_token(token, settings.app_secret_key) if settings.app_secret_key else None
    if user_id is None:
        raise HTTPException(status_code=401, detail="Not authenticated.")
    user = db.get_user_by_id(user_id)
    if user is None:
        raise HTTPException(status_code=401, detail="User session invalid.")
    return user


def require_admin(user: UserRecord = Depends(get_current_user)) -> UserRecord:
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="Admin privileges required.")
    return user


# ---------------------------------------------------------------------------
# Isolated Per-User Subprocess Job Manager (jobs[user_id])
# ---------------------------------------------------------------------------
class UserJobRunner:
    """Manages a single user's `bot.py` subprocess and SSE log stream."""

    def __init__(self, user_id: int, max_lines: int = 1200) -> None:
        self.user_id = user_id
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[str] | None = None
        self._running: bool = False
        self._stopping: bool = False
        self._command_label: str = ""
        self._started_at: str | None = None
        self._finished_at: str | None = None
        self._exit_code: int | None = None
        self._logs: deque[dict[str, Any]] = deque(maxlen=max_lines)
        self._seq: int = 0
        self._subscribers: set[tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]] = set()

    def status_dict(self) -> dict[str, Any]:
        with self._lock:
            return {
                "user_id": self.user_id,
                "running": self._running,
                "stopping": self._stopping,
                "command": self._command_label,
                "started_at": self._started_at,
                "finished_at": self._finished_at,
                "exit_code": self._exit_code,
                "pid": self._proc.pid if self._proc and self._running else None,
            }

    def snapshot_logs(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._logs)

    def clear_logs(self) -> None:
        with self._lock:
            self._logs.clear()
        self._broadcast({"event": "clear", "data": {}})

    def subscribe(
        self, loop: asyncio.AbstractEventLoop
    ) -> tuple[list[dict[str, Any]], dict[str, Any], asyncio.Queue[dict[str, Any]]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=500)
        with self._lock:
            logs_copy = list(self._logs)
            status = {
                "user_id": self.user_id,
                "running": self._running,
                "stopping": self._stopping,
                "command": self._command_label,
                "started_at": self._started_at,
                "finished_at": self._finished_at,
                "exit_code": self._exit_code,
                "pid": self._proc.pid if self._proc and self._running else None,
            }
            self._subscribers.add((loop, q))
        return logs_copy, status, q

    def unsubscribe(
        self, loop: asyncio.AbstractEventLoop, q: asyncio.Queue[dict[str, Any]]
    ) -> None:
        with self._lock:
            self._subscribers.discard((loop, q))

    def _broadcast(self, payload: dict[str, Any]) -> None:
        with self._lock:
            subs = list(self._subscribers)
        for loop, q in subs:
            if loop.is_closed():
                continue

            def _put(queue: asyncio.Queue[dict[str, Any]] = q, item: dict[str, Any] = payload) -> None:
                if queue.full():
                    try:
                        queue.get_nowait()
                    except asyncio.QueueEmpty:
                        pass
                try:
                    queue.put_nowait(item)
                except asyncio.QueueFull:
                    pass

            loop.call_soon_threadsafe(_put)

    def _append_log(self, text: str, stream_kind: str = "output") -> None:
        clean = text.rstrip("\r\n")
        with self._lock:
            self._seq += 1
            entry = {
                "id": self._seq,
                "ts": datetime.now().strftime("%H:%M:%S"),
                "kind": stream_kind,
                "text": clean,
            }
            self._logs.append(entry)
        self._broadcast({"event": "log", "data": entry})

    def start_job(self, command: str, limit: int | None = None, force: bool = False) -> dict[str, Any]:
        args = [sys.executable, "-u", str(BOT_SCRIPT_PATH), command]
        label_parts = [command]

        if command in {"RESEARCH", "SEND", "FOLLOWUP"}:
            if limit is None or limit < 1:
                raise HTTPException(status_code=400, detail=f"{command} requires a positive limit.")
            args.append(str(limit))
            label_parts.append(str(limit))

        args.extend(["--user-id", str(self.user_id)])

        if force and command in {"SEND", "FOLLOWUP"}:
            args.append("--force")
            label_parts.append("--force")

        command_label = " ".join(label_parts)

        with self._lock:
            if self._running:
                raise HTTPException(
                    status_code=409,
                    detail=f"You already have a job running ({self._command_label}). Stop it first.",
                )
            self._running = True
            self._stopping = False
            self._command_label = command_label
            self._started_at = datetime.now().isoformat(timespec="seconds")
            self._finished_at = None
            self._exit_code = None

        env = os.environ.copy()
        env["PYTHONUNBUFFERED"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"

        creationflags = 0
        if os.name == "nt":
            creationflags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)

        try:
            proc = subprocess.Popen(
                args,
                cwd=str(BASE_DIR),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                env=env,
                creationflags=creationflags,
            )
        except Exception as exc:
            with self._lock:
                self._running = False
                self._exit_code = 1
                self._finished_at = datetime.now().isoformat(timespec="seconds")
            self._append_log(f"[SYSTEM ERROR] Could not start job: {exc}", stream_kind="error")
            self._broadcast({"event": "status", "data": self.status_dict()})
            raise HTTPException(status_code=500, detail=str(exc)) from exc

        with self._lock:
            self._proc = proc

        self._append_log(f"▶ Started: python bot.py {command_label}", stream_kind="system")
        self._broadcast({"event": "status", "data": self.status_dict()})

        worker = threading.Thread(
            target=self._stream_reader,
            args=(proc, command_label),
            daemon=True,
        )
        worker.start()
        return self.status_dict()

    def _stream_reader(self, proc: subprocess.Popen[str], command_label: str) -> None:
        try:
            if proc.stdout is not None:
                for raw_line in iter(proc.stdout.readline, ""):
                    if not raw_line:
                        break
                    kind = "output"
                    upper = raw_line.upper()
                    if "[BLOCKED]" in upper or "ERROR" in upper or "TRACEBACK" in upper:
                        kind = "error"
                    elif "[DRY RUN]" in upper or "WARNING" in upper:
                        kind = "warn"
                    elif "COMPLETE" in upper or "-> SENT!" in upper or "-> OFFER:" in upper:
                        kind = "success"
                    self._append_log(raw_line, stream_kind=kind)
        finally:
            if proc.stdout is not None:
                try:
                    proc.stdout.close()
                except Exception:
                    pass
            exit_code = proc.wait()
            with self._lock:
                was_stopping = self._stopping
                self._running = False
                self._stopping = False
                self._exit_code = exit_code
                self._finished_at = datetime.now().isoformat(timespec="seconds")
                self._proc = None

            if was_stopping:
                self._append_log(
                    f"■ Stopped: {command_label} (exit code {exit_code})",
                    stream_kind="warn",
                )
            elif exit_code == 0:
                self._append_log(
                    f"✓ Finished: {command_label} (exit code 0)",
                    stream_kind="success",
                )
            else:
                self._append_log(
                    f"✕ Exited: {command_label} (exit code {exit_code})",
                    stream_kind="error",
                )

            self._broadcast({"event": "status", "data": self.status_dict()})

    def stop_job(self) -> dict[str, Any]:
        with self._lock:
            if not self._running or self._proc is None:
                return {"stopped": False, "message": "No job is currently running."}
            proc = self._proc
            self._stopping = True
            label = self._command_label

        self._append_log(f"⏹ Gracefully stopping {label}...", stream_kind="warn")
        self._broadcast({"event": "status", "data": self.status_dict()})

        def _graceful_terminate() -> None:
            try:
                if os.name == "nt":
                    try:
                        proc.send_signal(signal.CTRL_BREAK_EVENT)
                    except Exception:
                        proc.terminate()
                else:
                    proc.send_signal(signal.SIGINT)

                deadline = time.monotonic() + 3.0
                while proc.poll() is None and time.monotonic() < deadline:
                    time.sleep(0.15)
                if proc.poll() is None:
                    proc.terminate()
                    time.sleep(1.0)
                if proc.poll() is None:
                    proc.kill()
            except Exception as exc:
                self._append_log(f"[STOP WARNING] {exc}", stream_kind="warn")

        threading.Thread(target=_graceful_terminate, daemon=True).start()
        return {"stopped": True, "message": f"Stop signal sent to {label}."}


class MultiUserJobRegistry:
    """Registry of isolated `UserJobRunner` instances keyed by `user_id`."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._runners: dict[int, UserJobRunner] = {}

    def get(self, user_id: int) -> UserJobRunner:
        with self._lock:
            if user_id not in self._runners:
                self._runners[user_id] = UserJobRunner(user_id=user_id)
            return self._runners[user_id]


jobs = MultiUserJobRegistry()


# ---------------------------------------------------------------------------
# Startup: Bootstrap Admin if DB is empty & env vars provided
# ---------------------------------------------------------------------------
@app.on_event("startup")
def _bootstrap_admin_if_needed() -> None:
    if db.count_users() > 0:
        return
    settings = get_fresh_settings()
    admin_user = os.getenv("ADMIN_USERNAME", "").strip()
    admin_pass = os.getenv("ADMIN_PASSWORD", "").strip()
    if admin_user and admin_pass and settings.app_secret_key:
        db.create_user(
            username=admin_user,
            password=admin_pass,
            display_name=os.getenv("ADMIN_DISPLAY_NAME", "Admin").strip() or "Admin",
            role="admin",
            assigned_tab=VALID_TABS[0],
            dry_run=True,
            secret_key=settings.app_secret_key,
        )


# ---------------------------------------------------------------------------
# Auth & UI Routes
# ---------------------------------------------------------------------------
@app.get("/", response_class=HTMLResponse)
@app.get("/login", response_class=HTMLResponse)
async def serve_dashboard() -> HTMLResponse:
    if not TEMPLATE_PATH.exists():
        raise HTTPException(status_code=500, detail="Dashboard template not found.")
    return HTMLResponse(content=TEMPLATE_PATH.read_text(encoding="utf-8"))


@app.post("/api/auth/login")
@app.post("/login")
async def login(payload: LoginRequest, response: Response) -> dict[str, Any]:
    settings = get_fresh_settings()
    if not settings.app_secret_key:
        raise HTTPException(status_code=500, detail="APP_SECRET_KEY is not configured in .env.")
    user = db.authenticate_user(payload.username, payload.password)
    if not user:
        raise HTTPException(status_code=401, detail="Invalid username or password.")
    token = create_session_token(user.id, settings.app_secret_key)
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        samesite="lax",
        max_age=7 * 86400,
    )
    return {"user": user.to_public_dict(), "valid_tabs": list(VALID_TABS)}


@app.post("/api/auth/logout")
@app.post("/logout")
async def logout(response: Response) -> dict[str, Any]:
    response.delete_cookie(key=SESSION_COOKIE_NAME)
    return {"logged_out": True}


@app.get("/api/me")
async def get_me(current_user: UserRecord = Depends(get_current_user)) -> dict[str, Any]:
    return {
        "user": current_user.to_public_dict(),
        "valid_tabs": list(VALID_TABS),
        "valid_roles": list(VALID_ROLES),
    }


# ---------------------------------------------------------------------------
# My Settings & Connection Tester
# ---------------------------------------------------------------------------
@app.get("/api/settings")
async def get_my_settings(current_user: UserRecord = Depends(get_current_user)) -> dict[str, Any]:
    return {
        "settings": current_user.to_public_dict(),
        "valid_tabs": list(VALID_TABS),
    }


@app.put("/api/settings")
async def update_my_settings(
    payload: UpdateSettingsRequest,
    current_user: UserRecord = Depends(get_current_user),
) -> dict[str, Any]:
    if payload.assigned_tab not in VALID_TABS:
        raise HTTPException(status_code=400, detail=f"Invalid tab. Must be one of: {', '.join(VALID_TABS)}")
    runner = jobs.get(current_user.id)
    if runner.status_dict()["running"] and (
        payload.assigned_tab != current_user.assigned_tab or payload.dry_run != current_user.dry_run
    ):
        raise HTTPException(
            status_code=409,
            detail="Cannot change Assigned Tab or DRY_RUN while your background job is running.",
        )

    settings = get_fresh_settings()
    updated = db.update_user_settings(
        current_user.id,
        secret_key=settings.app_secret_key,
        display_name=payload.display_name,
        assigned_tab=payload.assigned_tab,
        sender_name=payload.sender_name,
        sender_email=payload.sender_email,
        smtp_host=payload.smtp_host,
        smtp_port=payload.smtp_port,
        smtp_use_ssl=payload.smtp_use_ssl,
        smtp_user=payload.smtp_user,
        smtp_password=payload.smtp_password,
        imap_host=payload.imap_host,
        imap_port=payload.imap_port,
        imap_user=payload.imap_user,
        imap_password=payload.imap_password,
        dry_run=payload.dry_run,
        new_password=payload.new_password,
    )
    return {"saved": True, "settings": updated.to_public_dict()}


@app.post("/api/settings/dry-run")
async def set_dry_run(
    payload: DryRunToggleRequest,
    current_user: UserRecord = Depends(get_current_user),
) -> dict[str, Any]:
    runner = jobs.get(current_user.id)
    if runner.status_dict()["running"]:
        raise HTTPException(
            status_code=409,
            detail="Cannot toggle DRY_RUN while your background job is running.",
        )
    settings = get_fresh_settings()
    updated = db.update_user_settings(
        current_user.id,
        secret_key=settings.app_secret_key,
        dry_run=payload.dry_run,
    )
    return {"dry_run": updated.dry_run}


@app.post("/api/settings/test-connection")
async def test_smtp_imap_connection(
    payload: TestConnectionRequest,
    current_user: UserRecord = Depends(get_current_user),
) -> dict[str, Any]:
    base = get_fresh_settings()
    user_settings = get_user_settings(base, current_user)

    smtp_host = (payload.smtp_host or user_settings.smtp_host).strip()
    smtp_port = payload.smtp_port or user_settings.smtp_port
    smtp_ssl = payload.smtp_use_ssl if payload.smtp_use_ssl is not None else user_settings.smtp_use_ssl
    smtp_user = (payload.smtp_user or user_settings.smtp_user).strip()
    smtp_pass = payload.smtp_password if payload.smtp_password else user_settings.smtp_password

    imap_host = (payload.imap_host or user_settings.imap_host).strip()
    imap_port = payload.imap_port or user_settings.imap_port
    imap_user = (payload.imap_user or user_settings.imap_user).strip()
    imap_pass = payload.imap_password if payload.imap_password else user_settings.imap_password

    def _run_tests() -> dict[str, Any]:
        smtp_res: dict[str, Any] = {"ok": False, "detail": "Not tested"}
        imap_res: dict[str, Any] = {"ok": False, "detail": "Not tested"}

        # Test SMTP
        if not (smtp_host and smtp_user and smtp_pass):
            smtp_res = {"ok": False, "detail": "Missing SMTP host, username, or password."}
        else:
            try:
                ctx = ssl.create_default_context()
                if smtp_ssl:
                    with smtplib.SMTP_SSL(smtp_host, smtp_port, timeout=15, context=ctx) as srv:
                        srv.login(smtp_user, smtp_pass)
                else:
                    with smtplib.SMTP(smtp_host, smtp_port, timeout=15) as srv:
                        srv.ehlo()
                        srv.starttls(context=ctx)
                        srv.ehlo()
                        srv.login(smtp_user, smtp_pass)
                smtp_res = {"ok": True, "detail": f"Connected to {smtp_host}:{smtp_port} as {smtp_user}"}
            except Exception as exc:
                smtp_res = {"ok": False, "detail": str(exc)}

        # Test IMAP
        if not (imap_host and imap_user and imap_pass):
            imap_res = {"ok": False, "detail": "Missing IMAP host, username, or password."}
        else:
            try:
                test_cfg = user_settings.with_user_overrides(
                    worksheet_name=user_settings.worksheet_name,
                    sender_name=user_settings.sender_name,
                    sender_email=user_settings.sender_email,
                    smtp_host=smtp_host,
                    smtp_port=smtp_port,
                    smtp_use_ssl=smtp_ssl,
                    smtp_user=smtp_user,
                    smtp_password=smtp_pass,
                    imap_host=imap_host,
                    imap_port=imap_port,
                    imap_user=imap_user,
                    imap_password=imap_pass,
                    dry_run=user_settings.dry_run,
                )
                with open_imap_connection(test_cfg) as imap:
                    imap.login(imap_user, imap_pass)
                    imap.select(test_cfg.imap_folder, readonly=True)
                imap_res = {"ok": True, "detail": f"Connected to {imap_host}:{imap_port} as {imap_user}"}
            except Exception as exc:
                imap_res = {"ok": False, "detail": str(exc)}

        return {"smtp": smtp_res, "imap": imap_res}

    return await asyncio.to_thread(_run_tests)


# ---------------------------------------------------------------------------
# Admin User Management
# ---------------------------------------------------------------------------
@app.get("/api/admin/users")
async def admin_list_users(_: UserRecord = Depends(require_admin)) -> dict[str, Any]:
    return {
        "users": [u.to_public_dict() for u in db.list_users()],
        "valid_tabs": list(VALID_TABS),
    }


@app.post("/api/admin/users")
async def admin_create_user(
    payload: AdminCreateUserRequest,
    _: UserRecord = Depends(require_admin),
) -> dict[str, Any]:
    if payload.assigned_tab not in VALID_TABS:
        raise HTTPException(status_code=400, detail="Invalid assigned_tab.")
    if db.get_user_by_username(payload.username):
        raise HTTPException(status_code=409, detail="Username already exists.")
    settings = get_fresh_settings()
    user = db.create_user(
        username=payload.username,
        password=payload.password,
        display_name=payload.display_name,
        role=payload.role,
        assigned_tab=payload.assigned_tab,
        dry_run=True,
        secret_key=settings.app_secret_key,
    )
    return {"created": True, "user": user.to_public_dict()}


@app.put("/api/admin/users/{target_id}")
async def admin_update_user(
    target_id: int,
    payload: AdminUpdateUserRequest,
    _: UserRecord = Depends(require_admin),
) -> dict[str, Any]:
    try:
        updated = db.update_user_admin(
            target_id,
            display_name=payload.display_name,
            role=payload.role,
            assigned_tab=payload.assigned_tab,
            new_password=payload.new_password,
        )
        return {"updated": True, "user": updated.to_public_dict()}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.delete("/api/admin/users/{target_id}")
async def admin_delete_user(
    target_id: int,
    admin_user: UserRecord = Depends(require_admin),
) -> dict[str, Any]:
    if target_id == admin_user.id:
        raise HTTPException(status_code=400, detail="Cannot delete your own admin account.")
    deleted = db.delete_user(target_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="User not found.")
    return {"deleted": True}


# ---------------------------------------------------------------------------
# Dashboard, Drafts, Scorecard & Activity
# ---------------------------------------------------------------------------
@app.get("/api/clock")
async def get_clock(current_user: UserRecord = Depends(get_current_user)) -> dict[str, Any]:
    settings = get_fresh_settings()
    runner = jobs.get(current_user.id)
    return {
        "uk_clock": build_uk_clock_payload(settings),
        "dry_run": current_user.dry_run,
        "job": runner.status_dict(),
    }


@app.get("/api/dashboard")
async def get_dashboard_data(current_user: UserRecord = Depends(get_current_user)) -> dict[str, Any]:
    """Fetch live KPIs, Ready Drafts, and Replies & Activity from the user's assigned tab."""
    base = get_fresh_settings()
    user_settings = get_user_settings(base, current_user)
    runner = jobs.get(current_user.id)

    def _load_sheet() -> list[Any]:
        client = SheetsClient(user_settings, worksheet_name=current_user.assigned_tab)
        return client.fetch_all_leads()

    try:
        leads = await asyncio.to_thread(_load_sheet)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Google Sheets read failed: {exc}") from exc

    today_uk = uk_now(user_settings).date()
    status_counts = Counter(lead.outreach_status.strip() or "(Blank)" for lead in leads)
    valid_leads = [lead for lead in leads if lead.is_clean_valid]
    ready_drafts = [lead for lead in leads if lead.is_ready_for_send()]
    due_today = [lead for lead in leads if lead.is_due_for_followup(today_uk)]

    activity_statuses = {STATUS_REPLIED, STATUS_BOUNCED, STATUS_OPT_OUT}
    activity_leads = [
        lead for lead in leads if lead.outreach_status.strip() in activity_statuses
    ]
    order_map = {STATUS_REPLIED: 0, STATUS_OPT_OUT: 1, STATUS_BOUNCED: 2}
    activity_leads.sort(key=lambda l: (order_map.get(l.outreach_status.strip(), 9), l.row_number))

    return {
        "user": current_user.to_public_dict(),
        "kpis": {
            "total_rows": len(leads),
            "valid_rows": len(valid_leads),
            "pending": status_counts.get(STATUS_PENDING, 0) + status_counts.get("(Blank)", 0),
            "researched_ready": len(ready_drafts),
            "sent": status_counts.get(STATUS_SENT, 0),
            "followup1": status_counts.get(STATUS_FOLLOWUP_1, 0),
            "followup2": status_counts.get(STATUS_FOLLOWUP_2, 0),
            "replied": status_counts.get(STATUS_REPLIED, 0),
            "bounced": status_counts.get(STATUS_BOUNCED, 0),
            "opt_out": status_counts.get(STATUS_OPT_OUT, 0),
            "closed_no_reply": status_counts.get(STATUS_CLOSED_NO_REPLY, 0),
            "skipped": status_counts.get(STATUS_SKIPPED, 0),
            "due_today": len(due_today),
        },
        "uk_clock": build_uk_clock_payload(user_settings),
        "dry_run": current_user.dry_run,
        "gemini_model": user_settings.gemini_model,
        "ready_drafts": [
            {
                "row_number": lead.row_number,
                "school_name": lead.school_name,
                "assigned_to": lead.assigned_to or current_user.display_name,
                "email": lead.email,
                "website_address": lead.website_address,
                "recipient_type": lead.recipient_type,
                "recommended_offer": lead.recommended_offer,
                "ai_research_notes": lead.ai_research_notes,
                "draft_subject": lead.draft_subject,
                "draft_body": lead.draft_body,
            }
            for lead in ready_drafts
        ],
        "activity": [
            {
                "row_number": lead.row_number,
                "school_name": lead.school_name,
                "email": lead.email,
                "recommended_offer": lead.recommended_offer or "—",
                "outreach_status": lead.outreach_status.strip(),
                "reply_snippet": lead.reply_snippet,
                "step1_sent_date": lead.step1_sent_date,
            }
            for lead in activity_leads
        ],
        "job": runner.status_dict(),
    }


@app.put("/api/drafts/{row_number}")
async def update_draft(
    row_number: int,
    payload: UpdateDraftRequest,
    current_user: UserRecord = Depends(get_current_user),
) -> dict[str, Any]:
    if row_number < 2:
        raise HTTPException(status_code=400, detail="row_number must be >= 2.")

    base = get_fresh_settings()
    user_settings = get_user_settings(base, current_user)
    subject = payload.draft_subject.strip()
    body = payload.draft_body.strip()

    def _save() -> None:
        client = SheetsClient(user_settings, worksheet_name=current_user.assigned_tab)
        client.update_fields(
            row_number,
            {
                "draft_subject": subject,
                "draft_body": body,
            },
        )

    try:
        await asyncio.to_thread(_save)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Google Sheets update failed: {exc}") from exc

    word_count = len(re.findall(r"\b\S+\b", body))
    return {
        "saved": True,
        "row_number": row_number,
        "draft_subject": subject,
        "draft_body": body,
        "word_count": word_count,
    }


@app.get("/api/activity")
async def get_activity_stats(
    days: int = 14,
    current_user: UserRecord = Depends(get_current_user),
) -> dict[str, Any]:
    """Return Daily & Weekly Activity breakdown from SQLite `activity_logs`."""
    my_stats = db.get_activity_summary(user_id=current_user.id, days=days)
    team_weekly = (
        db.get_activity_summary(user_id=None, days=days)["weekly"]
        if current_user.role == "admin"
        else my_stats["weekly"]
    )
    return {
        "daily": my_stats["daily"],
        "weekly": team_weekly,
    }


@app.post("/api/scorecard/sync")
async def sync_scorecard_now(current_user: UserRecord = Depends(get_current_user)) -> dict[str, Any]:
    """Recalculate and upsert Weekly scorecard rows from SQLite `activity_logs`."""
    base = get_fresh_settings()
    user_settings = get_user_settings(base, current_user)
    today_week = monday_of_week(uk_now(user_settings).date())

    target_users = db.list_users() if current_user.role == "admin" else [current_user]

    def _sync_all() -> list[dict[str, Any]]:
        client = SheetsClient(user_settings, worksheet_name=current_user.assigned_tab)
        synced: list[dict[str, Any]] = []
        for u in target_users:
            weeks = db.get_distinct_weeks(u.id)
            if today_week not in weeks:
                weeks.append(today_week)
            for wk in weeks:
                counts = db.get_weekly_totals(u.id, wk)
                row_idx = client.sync_weekly_scorecard(
                    display_name=u.display_name,
                    week_starting=wk,
                    counts=counts,
                )
                synced.append(
                    {
                        "display_name": u.display_name,
                        "week_starting": wk,
                        "row_number": row_idx,
                        "counts": counts,
                    }
                )
        return synced

    try:
        synced_rows = await asyncio.to_thread(_sync_all)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Scorecard sync failed: {exc}") from exc

    return {"synced": True, "rows": synced_rows}


# ---------------------------------------------------------------------------
# Per-User Job Control & Live SSE Logs
# ---------------------------------------------------------------------------
@app.post("/api/jobs/start")
async def start_job(
    payload: StartJobRequest,
    current_user: UserRecord = Depends(get_current_user),
) -> dict[str, Any]:
    runner = jobs.get(current_user.id)
    return runner.start_job(
        command=payload.command,
        limit=payload.limit,
        force=payload.force,
    )


@app.post("/api/jobs/stop")
async def stop_job(current_user: UserRecord = Depends(get_current_user)) -> dict[str, Any]:
    runner = jobs.get(current_user.id)
    return runner.stop_job()


@app.get("/api/jobs/status")
async def get_job_status(current_user: UserRecord = Depends(get_current_user)) -> dict[str, Any]:
    runner = jobs.get(current_user.id)
    return {
        "job": runner.status_dict(),
        "logs": runner.snapshot_logs(),
    }


@app.post("/api/jobs/clear-logs")
async def clear_job_logs(current_user: UserRecord = Depends(get_current_user)) -> dict[str, Any]:
    runner = jobs.get(current_user.id)
    runner.clear_logs()
    return {"cleared": True}


@app.get("/api/jobs/stream")
async def stream_job_logs(current_user: UserRecord = Depends(get_current_user)) -> StreamingResponse:
    loop = asyncio.get_running_loop()
    runner = jobs.get(current_user.id)
    initial_logs, initial_status, queue = runner.subscribe(loop)

    async def event_generator():
        try:
            yield f"event: status\ndata: {json.dumps(initial_status)}\n\n"
            for entry in initial_logs:
                yield f"event: log\ndata: {json.dumps(entry)}\n\n"

            while True:
                try:
                    msg = await asyncio.wait_for(queue.get(), timeout=15.0)
                    yield f"event: {msg['event']}\ndata: {json.dumps(msg['data'])}\n\n"
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        except asyncio.CancelledError:
            pass
        finally:
            runner.unsubscribe(loop, queue)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


if __name__ == "__main__":
    uvicorn.run(
        "app:app",
        host="0.0.0.0",
        port=8000,
        reload=False,
        log_level="info",
    )

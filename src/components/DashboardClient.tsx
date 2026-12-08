"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  FileEdit,
  Inbox,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Mail,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Reply,
  Search,
  Send,
  Settings,
  Shield,
  Square,
  Terminal,
  Trash2,
  UserPlus,
  Users,
  X,
  XCircle,
} from "lucide-react";
import type { PublicUser } from "@/lib/db";
import type { JobCommand, JobLogEntry, JobStatus } from "@/lib/jobs";
import type { UkClockPayload } from "@/lib/mailer";

type SectionId = "overview" | "drafts" | "inbox" | "activity" | "settings" | "admin";

interface DraftItem {
  row_number: number;
  school_name: string;
  assigned_to: string;
  email: string;
  website_address: string;
  recommended_offer: string;
  notes: string;
  draft_subject: string;
  draft_body: string;
}

interface InboxItem {
  row_number: number;
  school_name: string;
  email: string;
  recommended_offer: string;
  outreach_status: string;
  reply_snippet: string;
  last_contact_date: string;
}

interface DashboardKpis {
  total_rows: number;
  pending: number;
  researched_ready: number;
  sent: number;
  followup1: number;
  followup2: number;
  replied: number;
  bounced: number;
  opt_out: number;
  closed_no_reply: number;
  skipped: number;
  due_today: number;
}

interface ActivityStats {
  daily: Array<{
    date: string;
    week_starting: string;
    verified: number;
    email_1: number;
    followup: number;
    reply: number;
    opt_out: number;
    bounce: number;
  }>;
  weekly: Array<{
    week_starting: string;
    user_id: number;
    display_name: string;
    verified: number;
    email_1: number;
    followup: number;
    reply: number;
    opt_out: number;
    bounce: number;
  }>;
}

interface ToastState {
  id: number;
  message: string;
  type: "success" | "error" | "info";
}

function formatLiveUkTime(): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date());
}

export default function DashboardClient({
  initialUser,
  validTabs,
}: {
  initialUser: PublicUser;
  validTabs: string[];
}) {
  const router = useRouter();
  const [user, setUser] = useState<PublicUser>(initialUser);
  const [activeSection, setActiveSection] = useState<SectionId>("overview");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  const [loadingDash, setLoadingDash] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [kpis, setKpis] = useState<DashboardKpis | null>(null);
  const [clock, setClock] = useState<UkClockPayload | null>(null);
  const [liveUkStr, setLiveUkStr] = useState("");
  const [drafts, setDrafts] = useState<DraftItem[]>([]);
  const [inboxItems, setInboxItems] = useState<InboxItem[]>([]);
  const [activity, setActivity] = useState<ActivityStats>({ daily: [], weekly: [] });

  // Job state & SSE logs
  const [job, setJob] = useState<JobStatus>({
    userId: initialUser.id,
    running: false,
    stopping: false,
    command: "",
    startedAt: null,
    finishedAt: null,
    exitCode: null,
  });
  const [logs, setLogs] = useState<JobLogEntry[]>([]);
  const [terminalOpen, setTerminalOpen] = useState(true);
  const [batchLimit, setBatchLimit] = useState(15);
  const [forceHours, setForceHours] = useState(false);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  // Drafts filter & slide-over editor
  const [draftSearch, setDraftSearch] = useState("");
  const [offerFilter, setOfferFilter] = useState("ALL");
  const draftSearchRef = useRef<HTMLInputElement | null>(null);
  const [editingDraft, setEditingDraft] = useState<DraftItem | null>(null);
  const [editSubject, setEditSubject] = useState("");
  const [editBody, setEditBody] = useState("");
  const [savingDraft, setSavingDraft] = useState(false);

  // Settings form state
  const [settingsForm, setSettingsForm] = useState({
    display_name: initialUser.display_name,
    assigned_tab: initialUser.assigned_tab,
    sender_name: initialUser.sender_name,
    sender_email: initialUser.sender_email,
    smtp_host: initialUser.smtp_host,
    smtp_port: initialUser.smtp_port,
    smtp_use_ssl: initialUser.smtp_use_ssl,
    smtp_user: initialUser.smtp_user,
    smtp_password: "",
    imap_host: initialUser.imap_host,
    imap_port: initialUser.imap_port,
    imap_user: initialUser.imap_user,
    imap_password: "",
    gemini_api_key: "",
    groq_api_key: "",
    dry_run: initialUser.dry_run,
    new_password: "",
  });
  const [savingSettings, setSavingSettings] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [connResult, setConnResult] = useState<{
    smtp: { ok: boolean; detail: string };
    imap: { ok: boolean; detail: string };
  } | null>(null);

  // Admin team state
  const [teamUsers, setTeamUsers] = useState<PublicUser[]>([]);
  const [newUser, setNewUser] = useState({
    username: "",
    display_name: "",
    password: "",
    role: "intern" as "admin" | "intern",
    assigned_tab: validTabs[0] || "Independent schools",
  });
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [syncingScorecard, setSyncingScorecard] = useState(false);

  // Toast
  const [toast, setToast] = useState<ToastState | null>(null);
  const notify = useCallback((message: string, type: ToastState["type"] = "info") => {
    const id = Date.now();
    setToast({ id, message, type });
    setTimeout(() => {
      setToast((prev) => (prev?.id === id ? null : prev));
    }, 3800);
  }, []);

  const loadDashboard = useCallback(async (isManual = false) => {
    if (isManual) setRefreshing(true);
    try {
      const res = await fetch("/api/dashboard");
      if (res.status === 401) {
        router.push("/login");
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Failed to load dashboard");
      setUser(data.user);
      setKpis(data.kpis);
      setClock(data.uk_clock);
      setDrafts(data.ready_drafts || []);
      setInboxItems(data.activity || []);
      setJob(data.job);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : "Dashboard error", "error");
    } finally {
      setLoadingDash(false);
      setRefreshing(false);
    }
  }, [notify, router]);

  const loadActivity = useCallback(async () => {
    try {
      const res = await fetch("/api/activity");
      if (!res.ok) return;
      setActivity(await res.json());
    } catch {
      // Ignore
    }
  }, []);

  const loadAdminUsers = useCallback(async () => {
    if (user.role !== "admin") return;
    try {
      const res = await fetch("/api/admin/users");
      if (!res.ok) return;
      const data = await res.json();
      setTeamUsers(data.users || []);
    } catch {
      // Ignore
    }
  }, [user.role]);

  useEffect(() => {
    void loadDashboard();
    void loadActivity();
    if (user.role === "admin") void loadAdminUsers();
  }, [loadDashboard, loadActivity, loadAdminUsers, user.role]);

  // Live 1-second UK clock tick
  useEffect(() => {
    setLiveUkStr(formatLiveUkTime());
    const t = setInterval(() => setLiveUkStr(formatLiveUkTime()), 1000);
    return () => clearInterval(t);
  }, []);

  // Keyboard shortcuts: Esc closes drawer, "/" focuses search in Drafts
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && editingDraft) {
        setEditingDraft(null);
      } else if (
        e.key === "/" &&
        activeSection === "drafts" &&
        document.activeElement?.tagName !== "INPUT" &&
        document.activeElement?.tagName !== "TEXTAREA"
      ) {
        e.preventDefault();
        draftSearchRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeSection, editingDraft]);

  // SSE stream for per-user job logs
  useEffect(() => {
    const sse = new EventSource("/api/jobs/stream");
    sse.addEventListener("status", (ev) => {
      const next = JSON.parse((ev as MessageEvent).data) as JobStatus;
      setJob(next);
      if (!next.running && next.finishedAt) {
        void loadDashboard();
        void loadActivity();
      }
    });
    sse.addEventListener("log", (ev) => {
      const entry = JSON.parse((ev as MessageEvent).data) as JobLogEntry;
      setLogs((prev) => [...prev.slice(-1199), entry]);
    });
    sse.addEventListener("clear", () => setLogs([]));
    return () => sse.close();
  }, [loadActivity, loadDashboard]);

  useEffect(() => {
    if (terminalOpen) {
      logEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [logs, terminalOpen]);

  // Periodic UK working-hours status poll
  useEffect(() => {
    const timer = setInterval(async () => {
      try {
        const res = await fetch("/api/clock");
        if (!res.ok) return;
        const data = await res.json();
        setClock(data.uk_clock);
      } catch {
        // Ignore
      }
    }, 30000);
    return () => clearInterval(timer);
  }, []);

  async function handleStartJob(command: JobCommand) {
    try {
      const res = await fetch("/api/jobs/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command, limit: batchLimit, force: forceHours }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Could not start job");
      setJob(data);
      setTerminalOpen(true);
      notify(`Started ${command}`, "info");
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : "Failed to start job", "error");
    }
  }

  async function handleStopJob() {
    try {
      const res = await fetch("/api/jobs/stop", { method: "POST" });
      const data = await res.json();
      if (data.stopped) notify(data.message, "info");
    } catch {
      notify("Failed to send stop signal", "error");
    }
  }

  async function handleToggleDryRun() {
    try {
      const next = !user.dry_run;
      const res = await fetch("/api/settings/dry-run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dry_run: next }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Could not toggle mode");
      setUser((u) => ({ ...u, dry_run: data.dry_run }));
      setSettingsForm((f) => ({ ...f, dry_run: data.dry_run }));
      notify(data.dry_run ? "Dry Run enabled" : "Live SMTP enabled", "success");
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : "Toggle failed", "error");
    }
  }

  async function handleSaveDraft(e: React.FormEvent) {
    e.preventDefault();
    if (!editingDraft) return;
    setSavingDraft(true);
    try {
      const res = await fetch(`/api/drafts/${editingDraft.row_number}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ draft_subject: editSubject, draft_body: editBody }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Save failed");
      setDrafts((prev) =>
        prev.map((d) =>
          d.row_number === editingDraft.row_number
            ? { ...d, draft_subject: editSubject, draft_body: editBody }
            : d
        )
      );
      setEditingDraft((prev) =>
        prev ? { ...prev, draft_subject: editSubject, draft_body: editBody } : null
      );
      notify(`Saved Row #${editingDraft.row_number}`, "success");
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : "Save failed", "error");
    } finally {
      setSavingDraft(false);
    }
  }

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    setSavingSettings(true);
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(settingsForm),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Failed to save settings");
      setUser(data.settings);
      setSettingsForm((f) => ({
        ...f,
        smtp_password: "",
        imap_password: "",
        gemini_api_key: "",
        groq_api_key: "",
        new_password: "",
      }));
      notify("Settings saved & encrypted", "success");
      void loadDashboard();
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : "Failed to save settings", "error");
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleTestConnections() {
    setTestingConn(true);
    setConnResult(null);
    try {
      const res = await fetch("/api/settings/test-connection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          smtp_host: settingsForm.smtp_host,
          smtp_port: settingsForm.smtp_port,
          smtp_use_ssl: settingsForm.smtp_use_ssl,
          smtp_user: settingsForm.smtp_user,
          smtp_password: settingsForm.smtp_password || null,
          imap_host: settingsForm.imap_host,
          imap_port: settingsForm.imap_port,
          imap_user: settingsForm.imap_user,
          imap_password: settingsForm.imap_password || null,
        }),
      });
      setConnResult(await res.json());
    } catch {
      notify("Connection test failed", "error");
    } finally {
      setTestingConn(false);
    }
  }

  async function handleSyncScorecard() {
    setSyncingScorecard(true);
    try {
      const res = await fetch("/api/scorecard/sync", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Sync failed");
      notify(`Synced ${data.rows.length} scorecard row(s)`, "success");
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : "Scorecard sync failed", "error");
    } finally {
      setSyncingScorecard(false);
    }
  }

  async function handleCreateUser(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await fetch("/api/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(newUser),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Failed to create user");
      setNewUser({
        username: "",
        display_name: "",
        password: "",
        role: "intern",
        assigned_tab: validTabs[0] || "Independent schools",
      });
      notify(`Created ${data.user.display_name}`, "success");
      void loadAdminUsers();
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : "Create user failed", "error");
    }
  }

  async function handleDeleteUser(id: number) {
    try {
      const res = await fetch(`/api/admin/users/${id}`, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Delete failed");
      setConfirmDeleteId(null);
      notify("User deleted", "success");
      void loadAdminUsers();
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : "Delete failed", "error");
    }
  }

  async function handleLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  }

  const filteredDrafts = useMemo(() => {
    const q = draftSearch.trim().toLowerCase();
    return drafts.filter((d) => {
      const matchesOffer = offerFilter === "ALL" || d.recommended_offer === offerFilter;
      const matchesQuery =
        !q ||
        d.school_name.toLowerCase().includes(q) ||
        d.email.toLowerCase().includes(q) ||
        d.draft_subject.toLowerCase().includes(q);
      return matchesOffer && matchesQuery;
    });
  }, [drafts, draftSearch, offerFilter]);

  const editingIndex = useMemo(() => {
    if (!editingDraft) return -1;
    return filteredDrafts.findIndex((d) => d.row_number === editingDraft.row_number);
  }, [editingDraft, filteredDrafts]);

  function openDraftAt(idx: number) {
    const item = filteredDrafts[idx];
    if (!item) return;
    setEditingDraft(item);
    setEditSubject(item.draft_subject);
    setEditBody(item.draft_body);
  }

  const draftWordCount = useMemo(() => {
    const txt = editBody.trim();
    return txt ? txt.split(/\s+/).length : 0;
  }, [editBody]);

  const hasBrackets = useMemo(() => {
    return /[\[\]]/.test(editSubject) || /[\[\]]/.test(editBody);
  }, [editSubject, editBody]);

  const latestLog = logs.length > 0 ? logs[logs.length - 1] : null;

  const navItems: Array<{ id: SectionId; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: "overview", label: "Overview", icon: <LayoutDashboard className="h-4 w-4" /> },
    { id: "drafts", label: "Leads & Drafts", icon: <FileEdit className="h-4 w-4" />, badge: drafts.length },
    { id: "inbox", label: "Replies & Inbox", icon: <Inbox className="h-4 w-4" />, badge: inboxItems.length },
    { id: "activity", label: "Activity", icon: <BarChart3 className="h-4 w-4" /> },
    { id: "settings", label: "Settings", icon: <Settings className="h-4 w-4" /> },
    ...(user.role === "admin"
      ? [{ id: "admin" as SectionId, label: "Team", icon: <Users className="h-4 w-4" /> }]
      : []),
  ];

  return (
    <div className="min-h-screen flex bg-[#09090b] text-zinc-100">
      {/* Toast */}
      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 flex items-center gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs font-medium shadow-2xl animate-slide-in ${
            toast.type === "error"
              ? "border-rose-500/40 bg-zinc-900 text-rose-300"
              : toast.type === "success"
              ? "border-emerald-500/40 bg-zinc-900 text-emerald-300"
              : "border-zinc-700 bg-zinc-900 text-zinc-200"
          }`}
        >
          {toast.type === "error" ? (
            <XCircle className="h-4 w-4 text-rose-400 shrink-0" />
          ) : (
            <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
          )}
          <span>{toast.message}</span>
        </div>
      )}

      {/* Left Sidebar */}
      <aside
        className={`${
          sidebarCollapsed ? "w-[60px]" : "w-56"
        } shrink-0 border-r border-zinc-800/80 bg-[#0c0c0f] flex flex-col transition-all duration-150`}
      >
        <div className="h-14 flex items-center justify-between px-3.5 border-b border-zinc-800/80">
          {!sidebarCollapsed && (
            <div className="flex items-center gap-2">
              <div className="h-6 w-6 rounded-md bg-zinc-100 text-zinc-950 flex items-center justify-center">
                <Mail className="h-3.5 w-3.5" />
              </div>
              <span className="text-xs font-semibold tracking-tight text-zinc-100">Techmire</span>
            </div>
          )}
          <button
            type="button"
            onClick={() => setSidebarCollapsed((v) => !v)}
            className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-800/70 hover:text-zinc-200 transition"
            title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            {sidebarCollapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
          </button>
        </div>

        <nav className="flex-1 p-2 space-y-0.5">
          {navItems.map((item) => {
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveSection(item.id)}
                className={`w-full flex items-center justify-between rounded-lg px-2.5 py-2 text-xs font-medium transition ${
                  active
                    ? "bg-zinc-800/90 text-zinc-100"
                    : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                }`}
                title={item.label}
              >
                <span className="flex items-center gap-2.5 truncate">
                  <span className={active ? "text-zinc-100" : "text-zinc-500"}>{item.icon}</span>
                  {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
                </span>
                {!sidebarCollapsed && item.badge !== undefined && item.badge > 0 && (
                  <span className="rounded-md bg-zinc-950 border border-zinc-800 px-1.5 py-0.5 text-[10px] tabular-nums text-zinc-400">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-2.5 border-t border-zinc-800/80 space-y-2">
          {!sidebarCollapsed && (
            <div className="rounded-lg bg-zinc-900/70 border border-zinc-800/80 px-2.5 py-2">
              <div className="flex items-center justify-between gap-1">
                <span className="text-xs font-medium text-zinc-100 truncate">{user.display_name}</span>
                <span className="text-[10px] text-zinc-500 uppercase">{user.role}</span>
              </div>
              <div className="mt-0.5 text-[11px] text-zinc-500 truncate">{user.assigned_tab}</div>
            </div>
          )}
          <button
            type="button"
            onClick={handleLogout}
            className="w-full flex items-center justify-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200 transition"
            title="Sign Out"
          >
            <LogOut className="h-3.5 w-3.5" />
            {!sidebarCollapsed && <span>Sign Out</span>}
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar */}
        <header className="h-14 sticky top-0 z-20 border-b border-zinc-800/80 bg-[#09090b]/85 backdrop-blur-md px-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 text-xs">
            <div className="flex items-center gap-2 text-zinc-300 tabular-nums">
              <span className={`h-1.5 w-1.5 rounded-full ${clock?.withinHours ? "bg-emerald-400" : "bg-amber-400"}`} />
              <Clock className="h-3.5 w-3.5 text-zinc-500" />
              <span>{liveUkStr || clock?.timeStr || "—"}</span>
              <span className="hidden sm:inline text-zinc-600">·</span>
              <span className={`hidden sm:inline ${clock?.withinHours ? "text-emerald-400" : "text-amber-400"}`}>
                {clock?.withinHours ? "UK Hours" : "After Hours"}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Segmented Mode Switch */}
            <button
              type="button"
              disabled={job.running}
              onClick={handleToggleDryRun}
              className="inline-flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium transition hover:border-zinc-700 disabled:opacity-40"
              title="Toggle Dry Run vs Live SMTP"
            >
              <span className={`h-1.5 w-1.5 rounded-full ${user.dry_run ? "bg-amber-400" : "bg-emerald-400"}`} />
              <span className={user.dry_run ? "text-amber-300" : "text-emerald-300"}>
                {user.dry_run ? "Dry Run" : "Live SMTP"}
              </span>
            </button>

            <button
              type="button"
              disabled={refreshing}
              onClick={() => {
                void loadDashboard(true);
                void loadActivity();
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:border-zinc-700 hover:text-white transition disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-6 max-w-6xl w-full mx-auto space-y-6">
          {/* OVERVIEW SECTION */}
          {activeSection === "overview" && (
            <>
              {/* 4 Focused Primary Metric Cards */}
              <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                {loadingDash || !kpis ? (
                  Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="h-24 rounded-xl border border-zinc-800/80 bg-[#111114] animate-pulse" />
                  ))
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setActiveSection("drafts")}
                      className="text-left rounded-xl border border-zinc-800/80 bg-[#111114] p-4 transition hover:border-zinc-700"
                    >
                      <div className="flex items-center justify-between text-xs text-zinc-400">
                        <span>Ready Drafts</span>
                        <FileEdit className="h-3.5 w-3.5 text-zinc-500" />
                      </div>
                      <div className="mt-2 text-2xl font-semibold tracking-tight text-zinc-100 tabular-nums">
                        {kpis.researched_ready}
                      </div>
                      <div className="mt-1 text-[11px] text-zinc-500 tabular-nums">
                        {kpis.pending} pending · {kpis.total_rows} total rows
                      </div>
                    </button>

                    <div className="rounded-xl border border-zinc-800/80 bg-[#111114] p-4">
                      <div className="flex items-center justify-between text-xs text-zinc-400">
                        <span>Outreach Sent</span>
                        <Send className="h-3.5 w-3.5 text-zinc-500" />
                      </div>
                      <div className="mt-2 text-2xl font-semibold tracking-tight text-zinc-100 tabular-nums">
                        {kpis.sent}
                      </div>
                      <div className="mt-1 text-[11px] text-zinc-500 tabular-nums">
                        {kpis.followup1 + kpis.followup2} follow-ups sent
                      </div>
                    </div>

                    <div className="rounded-xl border border-zinc-800/80 bg-[#111114] p-4">
                      <div className="flex items-center justify-between text-xs text-zinc-400">
                        <span>Follow-Ups Due</span>
                        <Clock className="h-3.5 w-3.5 text-amber-400/80" />
                      </div>
                      <div className="mt-2 text-2xl font-semibold tracking-tight text-amber-300 tabular-nums">
                        {kpis.due_today}
                      </div>
                      <div className="mt-1 text-[11px] text-zinc-500">
                        Day 5 &amp; Day 12 threaded queue
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => setActiveSection("inbox")}
                      className="text-left rounded-xl border border-zinc-800/80 bg-[#111114] p-4 transition hover:border-zinc-700"
                    >
                      <div className="flex items-center justify-between text-xs text-zinc-400">
                        <span>Replies</span>
                        <Inbox className="h-3.5 w-3.5 text-emerald-400/80" />
                      </div>
                      <div className="mt-2 text-2xl font-semibold tracking-tight text-emerald-400 tabular-nums">
                        {kpis.replied}
                      </div>
                      <div className="mt-1 text-[11px] text-zinc-500 tabular-nums">
                        {kpis.opt_out} opt-out · {kpis.bounced} bounced
                      </div>
                    </button>
                  </>
                )}
              </section>

              {/* Dynamic Action Bar + Live Terminal */}
              <section className="rounded-xl border border-zinc-800/80 bg-[#111114] p-4 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  {/* Batch Size Presets & Force Toggle */}
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="inline-flex items-center rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 text-xs">
                      {[5, 15, 30].map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => setBatchLimit(preset)}
                          className={`rounded-md px-2 py-1 text-[11px] font-medium tabular-nums transition ${
                            batchLimit === preset
                              ? "bg-zinc-800 text-zinc-100"
                              : "text-zinc-500 hover:text-zinc-300"
                          }`}
                        >
                          {preset}
                        </button>
                      ))}
                      <input
                        type="number"
                        min={1}
                        max={200}
                        value={batchLimit}
                        onChange={(e) => setBatchLimit(Number(e.target.value) || 15)}
                        className="w-12 bg-transparent px-1.5 py-1 text-center text-[11px] font-medium text-zinc-200 tabular-nums focus:outline-none border-l border-zinc-800 ml-0.5"
                        title="Custom batch size"
                      />
                    </div>

                    <label className="inline-flex items-center gap-2 text-xs text-zinc-400 cursor-pointer select-none hover:text-zinc-200">
                      <input
                        type="checkbox"
                        checked={forceHours}
                        onChange={(e) => setForceHours(e.target.checked)}
                        className="rounded border-zinc-700 bg-zinc-950 text-zinc-100"
                      />
                      <span>Override UK hours</span>
                    </label>
                  </div>

                  {/* Primary Action Buttons */}
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={job.running}
                      onClick={() => handleStartJob("RESEARCH")}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-40 transition"
                    >
                      <Search className="h-3.5 w-3.5 text-zinc-400" />
                      Research
                    </button>
                    <button
                      type="button"
                      disabled={job.running}
                      onClick={() => handleStartJob("SEND")}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-100 px-3 py-1.5 text-xs font-medium text-zinc-950 hover:bg-white disabled:opacity-40 transition"
                    >
                      <Send className="h-3.5 w-3.5" />
                      Send Email 1
                    </button>
                    <button
                      type="button"
                      disabled={job.running}
                      onClick={() => handleStartJob("FOLLOWUP")}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-40 transition"
                    >
                      <Reply className="h-3.5 w-3.5 text-zinc-400" />
                      Follow-Ups
                    </button>
                    <button
                      type="button"
                      disabled={job.running}
                      onClick={() => handleStartJob("CHECK")}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-40 transition"
                    >
                      <Inbox className="h-3.5 w-3.5 text-zinc-400" />
                      Check Inbox
                    </button>
                    {job.running && (
                      <button
                        type="button"
                        onClick={handleStopJob}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/25 transition"
                      >
                        <Square className="h-3 w-3 fill-current" />
                        Stop
                      </button>
                    )}
                  </div>
                </div>

                {/* Collapsible Console */}
                <div className="rounded-lg border border-zinc-800/90 bg-[#09090b] overflow-hidden">
                  <div className="flex items-center justify-between border-b border-zinc-800/80 px-3.5 py-2 text-xs">
                    <button
                      type="button"
                      onClick={() => setTerminalOpen((v) => !v)}
                      className="flex items-center gap-2 text-zinc-300 hover:text-white min-w-0"
                    >
                      <span className={`h-2 w-2 rounded-full shrink-0 ${job.running ? "bg-emerald-400 animate-pulse" : "bg-zinc-600"}`} />
                      <Terminal className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                      <span className="font-medium truncate">
                        {job.running
                          ? `Running ${job.command}`
                          : job.command
                          ? `Last: ${job.command} (exit ${job.exitCode ?? 0})`
                          : "Console"}
                      </span>
                      {!terminalOpen && latestLog && (
                        <span className="hidden md:inline text-zinc-500 font-mono text-[11px] truncate max-w-md">
                          — {latestLog.text}
                        </span>
                      )}
                      {terminalOpen ? (
                        <ChevronUp className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => void fetch("/api/jobs/clear-logs", { method: "POST" })}
                      className="text-[11px] text-zinc-500 hover:text-zinc-200 shrink-0"
                    >
                      Clear
                    </button>
                  </div>
                  {terminalOpen && (
                    <div className="scroller h-64 overflow-y-auto p-3.5 font-mono text-[11px] leading-relaxed space-y-0.5">
                      {logs.length === 0 ? (
                        <div className="text-zinc-600">Ready. Select an action above to begin.</div>
                      ) : (
                        logs.map((entry) => (
                          <div
                            key={entry.id}
                            className={
                              entry.kind === "error"
                                ? "text-rose-400"
                                : entry.kind === "warn"
                                ? "text-amber-300"
                                : entry.kind === "success"
                                ? "text-emerald-400"
                                : entry.kind === "system" || entry.kind === "info"
                                ? "text-zinc-200"
                                : "text-zinc-400"
                            }
                          >
                            <span className="text-zinc-600 mr-2">{entry.ts}</span>
                            {entry.text}
                          </div>
                        ))
                      )}
                      <div ref={logEndRef} />
                    </div>
                  )}
                </div>
              </section>
            </>
          )}

          {/* LEADS & DRAFTS SECTION */}
          {activeSection === "drafts" && (
            <section className="rounded-xl border border-zinc-800/80 bg-[#111114] overflow-hidden">
              <div className="p-4 border-b border-zinc-800/80 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  {["ALL", "Website", "Gradewise AI", "IMS"].map((offer) => (
                    <button
                      key={offer}
                      type="button"
                      onClick={() => setOfferFilter(offer)}
                      className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                        offerFilter === offer
                          ? "bg-zinc-800 text-zinc-100"
                          : "text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      {offer === "ALL" ? `All (${drafts.length})` : offer}
                    </button>
                  ))}
                </div>

                <div className="relative">
                  <Search className="h-3.5 w-3.5 text-zinc-500 absolute left-3 top-2" />
                  <input
                    ref={draftSearchRef}
                    type="search"
                    value={draftSearch}
                    onChange={(e) => setDraftSearch(e.target.value)}
                    placeholder="Filter drafts... (press /)"
                    className="w-60 rounded-lg border border-zinc-800 bg-zinc-950 pl-8 pr-3 py-1.5 text-xs text-zinc-100 placeholder-zinc-600 focus:border-zinc-600 focus:outline-none"
                  />
                </div>
              </div>

              <div className="overflow-x-auto scroller max-h-[68vh]">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#0c0c0f] text-[11px] text-zinc-500 border-b border-zinc-800/80 sticky top-0">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">Row</th>
                      <th className="px-4 py-2.5 font-medium">School</th>
                      <th className="px-4 py-2.5 font-medium">Email</th>
                      <th className="px-4 py-2.5 font-medium">Offer</th>
                      <th className="px-4 py-2.5 font-medium">Subject</th>
                      <th className="px-4 py-2.5 font-medium text-right">Edit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/60">
                    {filteredDrafts.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-4 py-12 text-center text-zinc-500">
                          No researched drafts match your filter.
                        </td>
                      </tr>
                    ) : (
                      filteredDrafts.map((d, idx) => (
                        <tr
                          key={d.row_number}
                          onClick={() => openDraftAt(idx)}
                          className="cursor-pointer hover:bg-zinc-900/70 transition"
                        >
                          <td className="px-4 py-3 font-mono text-[11px] text-zinc-500">#{d.row_number}</td>
                          <td className="px-4 py-3 font-medium text-zinc-100">{d.school_name}</td>
                          <td className="px-4 py-3 text-zinc-400">{d.email}</td>
                          <td className="px-4 py-3">
                            <span className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300">
                              {d.recommended_offer || "—"}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-zinc-300 max-w-xs truncate">{d.draft_subject}</td>
                          <td className="px-4 py-3 text-right text-zinc-400 hover:text-zinc-100">
                            Open
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* REPLIES & INBOX SECTION */}
          {activeSection === "inbox" && (
            <section className="rounded-xl border border-zinc-800/80 bg-[#111114] overflow-hidden">
              <div className="p-4 border-b border-zinc-800/80 flex items-center justify-between">
                <h2 className="text-xs font-semibold text-zinc-200">
                  Replies, Opt-Outs &amp; Bounces ({inboxItems.length})
                </h2>
                <span className="text-[11px] text-zinc-500">{user.assigned_tab}</span>
              </div>
              <div className="overflow-x-auto scroller max-h-[68vh]">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#0c0c0f] text-[11px] text-zinc-500 border-b border-zinc-800/80">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">Row</th>
                      <th className="px-4 py-2.5 font-medium">School</th>
                      <th className="px-4 py-2.5 font-medium">Email</th>
                      <th className="px-4 py-2.5 font-medium">Status</th>
                      <th className="px-4 py-2.5 font-medium">Snippet</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/60">
                    {inboxItems.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="px-4 py-12 text-center text-zinc-500">
                          No replies, opt-outs, or bounces recorded yet.
                        </td>
                      </tr>
                    ) : (
                      inboxItems.map((item) => (
                        <tr key={item.row_number} className="hover:bg-zinc-900/50">
                          <td className="px-4 py-3 font-mono text-[11px] text-zinc-500">#{item.row_number}</td>
                          <td className="px-4 py-3 font-medium text-zinc-100">{item.school_name}</td>
                          <td className="px-4 py-3 text-zinc-400">{item.email}</td>
                          <td className="px-4 py-3">
                            <span
                              className={`inline-flex rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                                item.outreach_status === "Replied"
                                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                                  : item.outreach_status === "Opt-Out"
                                  ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                                  : "border-rose-500/30 bg-rose-500/10 text-rose-300"
                              }`}
                            >
                              {item.outreach_status}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-zinc-400 max-w-md truncate">{item.reply_snippet || "—"}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* ACTIVITY & SCORECARD SECTION */}
          {activeSection === "activity" && (
            <div className="space-y-5">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-zinc-100">Activity &amp; Weekly Scorecard</h2>
                  <p className="text-xs text-zinc-500">Synced with the Weekly scorecard tab in Google Sheets.</p>
                </div>
                <button
                  type="button"
                  disabled={syncingScorecard}
                  onClick={handleSyncScorecard}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
                >
                  <Activity className="h-3.5 w-3.5 text-emerald-400" />
                  {syncingScorecard ? "Syncing..." : "Sync Scorecard"}
                </button>
              </div>

              <div className="rounded-xl border border-zinc-800/80 bg-[#111114] overflow-hidden">
                <div className="px-4 py-2.5 border-b border-zinc-800/80 text-xs font-medium text-zinc-300">
                  Weekly Scorecard
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs tabular-nums">
                    <thead className="bg-[#0c0c0f] text-[11px] text-zinc-500 border-b border-zinc-800/80">
                      <tr>
                        <th className="px-4 py-2.5 font-medium">Week Starting</th>
                        <th className="px-4 py-2.5 font-medium">Intern</th>
                        <th className="px-4 py-2.5 font-medium text-right">Verified</th>
                        <th className="px-4 py-2.5 font-medium text-right">Email 1</th>
                        <th className="px-4 py-2.5 font-medium text-right">Follow-ups</th>
                        <th className="px-4 py-2.5 font-medium text-right">Replies</th>
                        <th className="px-4 py-2.5 font-medium text-right">Opt-Outs</th>
                        <th className="px-4 py-2.5 font-medium text-right">Bounces</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/60">
                      {activity.weekly.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="px-4 py-8 text-center text-zinc-500">
                            No weekly activity logged yet.
                          </td>
                        </tr>
                      ) : (
                        activity.weekly.map((w) => (
                          <tr key={`${w.week_starting}-${w.user_id}`}>
                            <td className="px-4 py-2.5 font-mono text-[11px] text-zinc-400">{w.week_starting}</td>
                            <td className="px-4 py-2.5 font-medium text-zinc-100">{w.display_name}</td>
                            <td className="px-4 py-2.5 text-right text-zinc-300">{w.verified}</td>
                            <td className="px-4 py-2.5 text-right text-zinc-300">{w.email_1}</td>
                            <td className="px-4 py-2.5 text-right text-zinc-300">{w.followup}</td>
                            <td className="px-4 py-2.5 text-right text-emerald-400 font-medium">{w.reply}</td>
                            <td className="px-4 py-2.5 text-right text-amber-300">{w.opt_out}</td>
                            <td className="px-4 py-2.5 text-right text-rose-400">{w.bounce}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="rounded-xl border border-zinc-800/80 bg-[#111114] overflow-hidden">
                <div className="px-4 py-2.5 border-b border-zinc-800/80 text-xs font-medium text-zinc-300">
                  Daily Breakdown (Last 14 Days)
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs tabular-nums">
                    <thead className="bg-[#0c0c0f] text-[11px] text-zinc-500 border-b border-zinc-800/80">
                      <tr>
                        <th className="px-4 py-2.5 font-medium">Date</th>
                        <th className="px-4 py-2.5 font-medium text-right">Verified</th>
                        <th className="px-4 py-2.5 font-medium text-right">Email 1</th>
                        <th className="px-4 py-2.5 font-medium text-right">Follow-ups</th>
                        <th className="px-4 py-2.5 font-medium text-right">Replies</th>
                        <th className="px-4 py-2.5 font-medium text-right">Opt-Outs</th>
                        <th className="px-4 py-2.5 font-medium text-right">Bounces</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/60">
                      {activity.daily.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="px-4 py-8 text-center text-zinc-500">
                            No daily activity logged yet.
                          </td>
                        </tr>
                      ) : (
                        activity.daily.map((d) => (
                          <tr key={d.date}>
                            <td className="px-4 py-2.5 font-mono text-[11px] text-zinc-400">{d.date}</td>
                            <td className="px-4 py-2.5 text-right text-zinc-300">{d.verified}</td>
                            <td className="px-4 py-2.5 text-right text-zinc-300">{d.email_1}</td>
                            <td className="px-4 py-2.5 text-right text-zinc-300">{d.followup}</td>
                            <td className="px-4 py-2.5 text-right text-emerald-400 font-medium">{d.reply}</td>
                            <td className="px-4 py-2.5 text-right text-amber-300">{d.opt_out}</td>
                            <td className="px-4 py-2.5 text-right text-rose-400">{d.bounce}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* MY SETTINGS SECTION */}
          {activeSection === "settings" && (
            <form onSubmit={handleSaveSettings} className="max-w-3xl space-y-5">
              <div>
                <h2 className="text-sm font-semibold text-zinc-100">Settings</h2>
                <p className="text-xs text-zinc-500">
                  Credentials and AI keys are encrypted with AES-256-GCM.
                </p>
              </div>

              <div className="rounded-xl border border-zinc-800/80 bg-[#111114] p-5 space-y-4">
                <h3 className="text-xs font-medium text-zinc-300">Profile &amp; Assigned Tab</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                  <div>
                    <label className="block text-zinc-400 mb-1">Display Name</label>
                    <input
                      type="text"
                      required
                      value={settingsForm.display_name}
                      onChange={(e) => setSettingsForm({ ...settingsForm, display_name: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100 focus:border-zinc-600 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-zinc-400 mb-1">Assigned Tab</label>
                    <select
                      value={settingsForm.assigned_tab}
                      onChange={(e) => setSettingsForm({ ...settingsForm, assigned_tab: e.target.value as PublicUser["assigned_tab"] })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100 focus:border-zinc-600 focus:outline-none"
                    >
                      {validTabs.map((t) => (
                        <option key={t} value={t}>{t}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-zinc-400 mb-1">Sender Name</label>
                    <input
                      type="text"
                      value={settingsForm.sender_name}
                      onChange={(e) => setSettingsForm({ ...settingsForm, sender_name: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100 focus:border-zinc-600 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-zinc-400 mb-1">Sender Email</label>
                    <input
                      type="email"
                      value={settingsForm.sender_email}
                      onChange={(e) => setSettingsForm({ ...settingsForm, sender_email: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100 focus:border-zinc-600 focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-zinc-800/80 bg-[#111114] p-5 space-y-4">
                <h3 className="text-xs font-medium text-zinc-300">Mailbox (SMTP &amp; IMAP)</h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                  <div className="sm:col-span-2">
                    <label className="block text-zinc-500 mb-1">SMTP Host</label>
                    <input
                      type="text"
                      value={settingsForm.smtp_host}
                      onChange={(e) => setSettingsForm({ ...settingsForm, smtp_host: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                    />
                  </div>
                  <div>
                    <label className="block text-zinc-500 mb-1">SMTP Port</label>
                    <input
                      type="number"
                      value={settingsForm.smtp_port}
                      onChange={(e) => setSettingsForm({ ...settingsForm, smtp_port: Number(e.target.value) || 465 })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                    />
                  </div>
                  <div>
                    <label className="block text-zinc-500 mb-1">SMTP User</label>
                    <input
                      type="text"
                      value={settingsForm.smtp_user}
                      onChange={(e) => setSettingsForm({ ...settingsForm, smtp_user: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                    />
                  </div>
                  <div>
                    <label className="block text-zinc-500 mb-1">
                      SMTP Password {user.has_smtp_password && <span className="text-emerald-400">· saved</span>}
                    </label>
                    <input
                      type="password"
                      placeholder="Leave blank to keep"
                      value={settingsForm.smtp_password}
                      onChange={(e) => setSettingsForm({ ...settingsForm, smtp_password: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                    />
                  </div>
                  <div className="flex items-end pb-2">
                    <label className="inline-flex items-center gap-2 text-zinc-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={settingsForm.smtp_use_ssl}
                        onChange={(e) => setSettingsForm({ ...settingsForm, smtp_use_ssl: e.target.checked })}
                        className="rounded border-zinc-700 bg-zinc-950"
                      />
                      <span>Use SSL (465)</span>
                    </label>
                  </div>

                  <div className="sm:col-span-2 pt-2">
                    <label className="block text-zinc-500 mb-1">IMAP Host</label>
                    <input
                      type="text"
                      value={settingsForm.imap_host}
                      onChange={(e) => setSettingsForm({ ...settingsForm, imap_host: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                    />
                  </div>
                  <div className="pt-2">
                    <label className="block text-zinc-500 mb-1">IMAP Port</label>
                    <input
                      type="number"
                      value={settingsForm.imap_port}
                      onChange={(e) => setSettingsForm({ ...settingsForm, imap_port: Number(e.target.value) || 993 })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                    />
                  </div>
                  <div>
                    <label className="block text-zinc-500 mb-1">IMAP User</label>
                    <input
                      type="text"
                      value={settingsForm.imap_user}
                      onChange={(e) => setSettingsForm({ ...settingsForm, imap_user: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-zinc-500 mb-1">
                      IMAP Password {user.has_imap_password && <span className="text-emerald-400">· saved</span>}
                    </label>
                    <input
                      type="password"
                      placeholder="Leave blank to keep"
                      value={settingsForm.imap_password}
                      onChange={(e) => setSettingsForm({ ...settingsForm, imap_password: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                    />
                  </div>
                </div>

                {connResult && (
                  <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs space-y-1">
                    <div className={connResult.smtp.ok ? "text-emerald-400" : "text-rose-400"}>
                      SMTP: {connResult.smtp.ok ? "PASS" : "FAIL"} — {connResult.smtp.detail}
                    </div>
                    <div className={connResult.imap.ok ? "text-emerald-400" : "text-rose-400"}>
                      IMAP: {connResult.imap.ok ? "PASS" : "FAIL"} — {connResult.imap.detail}
                    </div>
                  </div>
                )}

                <div>
                  <button
                    type="button"
                    disabled={testingConn}
                    onClick={handleTestConnections}
                    className="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                  >
                    <Mail className="h-3.5 w-3.5 text-zinc-400" />
                    {testingConn ? "Testing..." : "Test SMTP & IMAP"}
                  </button>
                </div>
              </div>

              <div className="rounded-xl border border-zinc-800/80 bg-[#111114] p-5 space-y-4">
                <h3 className="text-xs font-medium text-zinc-300 flex items-center gap-1.5">
                  <KeyRound className="h-3.5 w-3.5 text-zinc-400" /> Personal AI Keys &amp; Security
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                  <div>
                    <label className="block text-zinc-500 mb-1">
                      Gemini API Key {user.has_gemini_api_key && <span className="text-emerald-400">· saved</span>}
                    </label>
                    <input
                      type="password"
                      placeholder="Falls back to .env"
                      value={settingsForm.gemini_api_key}
                      onChange={(e) => setSettingsForm({ ...settingsForm, gemini_api_key: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                    />
                  </div>
                  <div>
                    <label className="block text-zinc-500 mb-1">
                      Groq API Key (429 Fallback) {user.has_groq_api_key && <span className="text-emerald-400">· saved</span>}
                    </label>
                    <input
                      type="password"
                      placeholder="Optional"
                      value={settingsForm.groq_api_key}
                      onChange={(e) => setSettingsForm({ ...settingsForm, groq_api_key: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                    />
                  </div>
                  <div>
                    <label className="block text-zinc-500 mb-1">New Login Password</label>
                    <input
                      type="password"
                      placeholder="Leave blank to keep"
                      value={settingsForm.new_password}
                      onChange={(e) => setSettingsForm({ ...settingsForm, new_password: e.target.value })}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                    />
                  </div>
                  <div className="flex items-end pb-2">
                    <label className="inline-flex items-center gap-2 text-amber-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={settingsForm.dry_run}
                        onChange={(e) => setSettingsForm({ ...settingsForm, dry_run: e.target.checked })}
                        className="rounded border-zinc-700 bg-zinc-950"
                      />
                      <span>Enable DRY_RUN mode</span>
                    </label>
                  </div>
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={savingSettings}
                  className="rounded-lg bg-zinc-100 px-5 py-2 text-xs font-medium text-zinc-950 hover:bg-white disabled:opacity-50"
                >
                  {savingSettings ? "Saving..." : "Save Settings"}
                </button>
              </div>
            </form>
          )}

          {/* TEAM ADMIN SECTION */}
          {activeSection === "admin" && user.role === "admin" && (
            <div className="space-y-5">
              <div>
                <h2 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                  <Shield className="h-4 w-4 text-zinc-400" /> Team Accounts
                </h2>
                <p className="text-xs text-zinc-500">Manage teammate logins and assigned Google Sheet tabs.</p>
              </div>

              <form
                onSubmit={handleCreateUser}
                className="rounded-xl border border-zinc-800/80 bg-[#111114] p-4 grid grid-cols-1 sm:grid-cols-6 gap-2.5 text-xs"
              >
                <input
                  type="text"
                  required
                  placeholder="Username / email"
                  value={newUser.username}
                  onChange={(e) => setNewUser({ ...newUser, username: e.target.value })}
                  className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                />
                <input
                  type="text"
                  required
                  placeholder="Display name"
                  value={newUser.display_name}
                  onChange={(e) => setNewUser({ ...newUser, display_name: e.target.value })}
                  className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                />
                <input
                  type="password"
                  required
                  minLength={6}
                  placeholder="Password (min 6)"
                  value={newUser.password}
                  onChange={(e) => setNewUser({ ...newUser, password: e.target.value })}
                  className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                />
                <select
                  value={newUser.role}
                  onChange={(e) => setNewUser({ ...newUser, role: e.target.value as "admin" | "intern" })}
                  className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                >
                  <option value="intern">Intern</option>
                  <option value="admin">Admin</option>
                </select>
                <select
                  value={newUser.assigned_tab}
                  onChange={(e) => setNewUser({ ...newUser, assigned_tab: e.target.value })}
                  className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-zinc-100"
                >
                  {validTabs.map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>
                <button
                  type="submit"
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-zinc-100 px-3 py-2 font-medium text-zinc-950 hover:bg-white"
                >
                  <UserPlus className="h-3.5 w-3.5" /> Add
                </button>
              </form>

              <div className="rounded-xl border border-zinc-800/80 bg-[#111114] overflow-hidden">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#0c0c0f] text-[11px] text-zinc-500 border-b border-zinc-800/80">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">Username</th>
                      <th className="px-4 py-2.5 font-medium">Display Name</th>
                      <th className="px-4 py-2.5 font-medium">Role</th>
                      <th className="px-4 py-2.5 font-medium">Assigned Tab</th>
                      <th className="px-4 py-2.5 font-medium">Mode</th>
                      <th className="px-4 py-2.5 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/60">
                    {teamUsers.map((u) => (
                      <tr key={u.id}>
                        <td className="px-4 py-3 font-medium text-zinc-100">{u.username}</td>
                        <td className="px-4 py-3 text-zinc-300">{u.display_name}</td>
                        <td className="px-4 py-3 text-zinc-400">{u.role}</td>
                        <td className="px-4 py-3 text-zinc-300">{u.assigned_tab}</td>
                        <td className="px-4 py-3">
                          {u.dry_run ? (
                            <span className="text-amber-300">Dry Run</span>
                          ) : (
                            <span className="text-emerald-300">Live</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {u.id === user.id ? (
                            <span className="text-zinc-600">You</span>
                          ) : confirmDeleteId === u.id ? (
                            <span className="inline-flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleDeleteUser(u.id)}
                                className="text-rose-400 font-medium hover:underline"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="text-zinc-400 hover:text-white"
                              >
                                Cancel
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(u.id)}
                              className="inline-flex items-center gap-1 text-rose-400 hover:text-rose-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" /> Delete
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* SLIDE-OVER DRAFT EDITOR WITH PREV/NEXT */}
      {editingDraft && (
        <div
          className="fixed inset-0 z-40 flex justify-end bg-black/60 backdrop-blur-xs"
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditingDraft(null);
          }}
        >
          <form
            onSubmit={handleSaveDraft}
            className="w-full max-w-xl h-full bg-[#0f0f12] border-l border-zinc-800 p-6 flex flex-col gap-4 shadow-2xl animate-slide-in"
          >
            <div className="flex items-start justify-between border-b border-zinc-800 pb-4">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-zinc-100 truncate">
                  Row #{editingDraft.row_number} — {editingDraft.school_name}
                </h3>
                <p className="text-xs text-zinc-500 mt-0.5 truncate">{editingDraft.email}</p>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  disabled={editingIndex <= 0}
                  onClick={() => openDraftAt(editingIndex - 1)}
                  className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-white disabled:opacity-30"
                  title="Previous draft"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  disabled={editingIndex < 0 || editingIndex >= filteredDrafts.length - 1}
                  onClick={() => openDraftAt(editingIndex + 1)}
                  className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-white disabled:opacity-30"
                  title="Next draft"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setEditingDraft(null)}
                  className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-white ml-1"
                  title="Close (Esc)"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-1.5">Subject</label>
              <input
                type="text"
                required
                value={editSubject}
                onChange={(e) => setEditSubject(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 focus:border-zinc-600 focus:outline-none"
              />
            </div>

            <div className="flex-1 flex flex-col min-h-0">
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-medium text-zinc-400">Plain-Text Body</label>
                <span className="text-[11px] text-zinc-500 tabular-nums">{draftWordCount} words</span>
              </div>
              <textarea
                required
                value={editBody}
                onChange={(e) => setEditBody(e.target.value)}
                className="flex-1 w-full rounded-lg border border-zinc-800 bg-zinc-950 p-3.5 text-xs text-zinc-100 leading-relaxed resize-none focus:border-zinc-600 focus:outline-none scroller"
              />
            </div>

            {hasBrackets && (
              <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>Contains `[` or `]` brackets. Remove before sending.</span>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-3 border-t border-zinc-800">
              <button
                type="button"
                onClick={() => setEditingDraft(null)}
                className="rounded-lg border border-zinc-800 px-3.5 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-900"
              >
                Close
              </button>
              <button
                type="submit"
                disabled={savingDraft}
                className="rounded-lg bg-zinc-100 px-4 py-2 text-xs font-medium text-zinc-950 hover:bg-white disabled:opacity-50"
              >
                {savingDraft ? "Saving..." : "Save to Sheet"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

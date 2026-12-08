"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  BookOpen,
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
  Menu,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Reply,
  Search,
  Send,
  Settings,
  Shield,
  Square,
  Sun,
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
import { FrostedSelect, FrostedSwitch } from "./FrostedControls";

type SectionId = "overview" | "drafts" | "inbox" | "activity" | "settings" | "admin" | "guide";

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
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [darkMode, setDarkMode] = useState(false);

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

  // Drafts & Inbox filters + slide-over editor
  const [draftSearch, setDraftSearch] = useState("");
  const [offerFilter, setOfferFilter] = useState("ALL");
  const [inboxFilter, setInboxFilter] = useState("ALL");
  const [inboxSearch, setInboxSearch] = useState("");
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
    const saved = localStorage.getItem("outreach_theme") === "dark";
    setDarkMode(saved);
    document.documentElement.classList.toggle("dark", saved);
  }, []);

  function toggleTheme() {
    const next = !darkMode;
    setDarkMode(next);
    localStorage.setItem("outreach_theme", next ? "dark" : "light");
    document.documentElement.classList.toggle("dark", next);
  }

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

  // Keyboard shortcuts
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

  // SSE stream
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

  const filteredInbox = useMemo(() => {
    const q = inboxSearch.trim().toLowerCase();
    return inboxItems.filter((item) => {
      const matchesStatus = inboxFilter === "ALL" || item.outreach_status === inboxFilter;
      const matchesQuery =
        !q ||
        item.school_name.toLowerCase().includes(q) ||
        item.email.toLowerCase().includes(q) ||
        item.reply_snippet.toLowerCase().includes(q);
      return matchesStatus && matchesQuery;
    });
  }, [inboxItems, inboxFilter, inboxSearch]);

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
    { id: "guide", label: "Guide", icon: <BookOpen className="h-4 w-4" /> },
  ];

  const inputCls =
    "w-full rounded-xl border border-slate-200/90 bg-white/80 px-3 py-2 text-xs text-slate-900 placeholder-slate-400 transition focus:border-slate-400 focus:bg-white focus:outline-none";

  return (
    <div className="min-h-screen flex text-slate-900">
      {/* Toast */}
      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 flex items-center gap-2.5 rounded-full border px-4 py-2.5 text-xs font-medium shadow-xl backdrop-blur-xl animate-slide-in ${
            toast.type === "error"
              ? "border-rose-200 bg-rose-50/95 text-rose-800"
              : toast.type === "success"
              ? "border-emerald-200 bg-white/95 text-emerald-800"
              : "border-white/80 bg-[#182430] text-white"
          }`}
        >
          {toast.type === "error" ? (
            <XCircle className="h-4 w-4 text-rose-500 shrink-0" />
          ) : (
            <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
          )}
          <span>{toast.message}</span>
        </div>
      )}

      {/* Mobile Sidebar Drawer Backdrop */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-30 bg-slate-900/25 backdrop-blur-xs md:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Frosted Left Sidebar */}
      <aside
        className={`${
          sidebarCollapsed ? "w-[68px]" : "w-60"
        } ${
          mobileMenuOpen ? "fixed inset-y-0 left-0 z-40 flex" : "hidden md:flex"
        } shrink-0 frosted-sidebar flex-col transition-all duration-200`}
      >
        <div className="h-16 flex items-center justify-between px-4">
          {!sidebarCollapsed && (
            <div className="flex items-center gap-2.5">
              <div className="h-7 w-7 rounded-xl bg-[#182430] text-white flex items-center justify-center shadow-sm">
                <Mail className="h-3.5 w-3.5" />
              </div>
              <span className="text-xs font-semibold tracking-tight text-slate-900">
                Techmire Outreach
              </span>
            </div>
          )}
          <button
            type="button"
            onClick={() => setSidebarCollapsed((v) => !v)}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-white/70 hover:text-slate-900 transition"
            title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            {sidebarCollapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
          </button>
        </div>

        {/* Quick 2-tile switcher like the reference */}
        {!sidebarCollapsed && (
          <div className="px-3 pb-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setActiveSection("overview")}
              className={`outline-none focus:outline-none flex flex-col items-center justify-center gap-1 rounded-2xl py-2.5 text-[11px] font-medium transition ${
                activeSection === "overview"
                  ? "bg-white/95 text-slate-900 shadow-sm border border-white"
                  : "bg-white/40 text-slate-600 hover:bg-white/75 border border-white/50"
              }`}
            >
              <LayoutDashboard className="h-4 w-4" />
              <span>Workspace</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveSection("drafts")}
              className={`outline-none focus:outline-none flex flex-col items-center justify-center gap-1 rounded-2xl py-2.5 text-[11px] font-medium transition ${
                activeSection === "drafts"
                  ? "bg-white/95 text-slate-900 shadow-sm border border-white"
                  : "bg-white/40 text-slate-600 hover:bg-white/75 border border-white/50"
              }`}
            >
              <FileEdit className="h-4 w-4" />
              <span>Drafts</span>
            </button>
          </div>
        )}

        <nav className="flex-1 px-2.5 py-2 space-y-1">
          {navItems.map((item) => {
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveSection(item.id);
                  setMobileMenuOpen(false);
                }}
                className={`outline-none focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-400/50 w-full flex items-center justify-between rounded-xl px-3 py-2.5 text-xs font-medium transition ${
                  active
                    ? "bg-white/90 text-slate-900 shadow-xs"
                    : "text-slate-600 hover:bg-white/55 hover:text-slate-900"
                }`}
                title={item.label}
              >
                <span className="flex items-center gap-2.5 truncate">
                  <span className={active ? "text-[#182430]" : "text-slate-500"}>{item.icon}</span>
                  {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
                </span>
                {!sidebarCollapsed && item.badge !== undefined && item.badge > 0 && (
                  <span className="rounded-full bg-[#182430] px-2 py-0.5 text-[10px] font-medium tabular-nums text-white">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-white/60 space-y-2.5">
          {!sidebarCollapsed && (
            <div className="rounded-2xl bg-white/65 border border-white/80 p-3 shadow-xs">
              <div className="flex items-center justify-between gap-1">
                <span className="text-xs font-semibold text-slate-900 truncate">{user.display_name}</span>
                <span className="rounded-full bg-slate-200/80 px-2 py-0.5 text-[10px] font-medium text-slate-700 uppercase">
                  {user.role}
                </span>
              </div>
              <div className="mt-1 text-[11px] text-slate-500 truncate">{user.assigned_tab}</div>
            </div>
          )}
          <button
            type="button"
            onClick={handleLogout}
            className="w-full flex items-center justify-center gap-2 rounded-full bg-[#182430] px-3 py-2 text-xs font-medium text-white shadow-sm hover:bg-[#233446] transition"
            title="Sign Out"
          >
            <LogOut className="h-3.5 w-3.5" />
            {!sidebarCollapsed && <span>Sign Out</span>}
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Frosted Top Bar */}
        <header className="h-16 sticky top-0 z-20 px-4 sm:px-6 flex items-center justify-between gap-4 backdrop-blur-md">
          <div className="flex items-center gap-2.5 text-xs">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="md:hidden rounded-full bg-white/75 border border-white/90 p-2 text-slate-700 shadow-xs"
              title="Open menu"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="inline-flex items-center gap-2 rounded-full bg-white/75 border border-white/90 px-3.5 py-1.5 text-slate-700 shadow-xs tabular-nums">
              <span className={`h-2 w-2 rounded-full ${clock?.withinHours ? "bg-emerald-500" : "bg-amber-500"}`} />
              <Clock className="h-3.5 w-3.5 text-slate-500" />
              <span className="font-medium">{liveUkStr || clock?.timeStr || "—"}</span>
              <span className="hidden sm:inline text-slate-300">|</span>
              <span className={`hidden sm:inline font-medium ${clock?.withinHours ? "text-emerald-700" : "text-amber-700"}`}>
                {clock?.withinHours ? "UK Hours" : "After Hours"}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={toggleTheme}
              className="inline-flex items-center justify-center rounded-full bg-white/75 border border-white/90 p-2 text-slate-700 shadow-xs hover:bg-white transition"
              title={darkMode ? "Switch to Light Mode" : "Switch to Dark Mode"}
            >
              {darkMode ? <Sun className="h-3.5 w-3.5 text-amber-400" /> : <Moon className="h-3.5 w-3.5" />}
            </button>

            <button
              type="button"
              disabled={refreshing}
              onClick={() => {
                void loadDashboard(true);
                void loadActivity();
              }}
              className="inline-flex items-center gap-1.5 rounded-full bg-white/75 border border-white/90 px-3.5 py-1.5 text-xs font-medium text-slate-700 shadow-xs hover:bg-white transition disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </button>

            <button
              type="button"
              disabled={job.running}
              onClick={handleToggleDryRun}
              className="inline-flex items-center gap-2 rounded-full bg-[#182430] px-4 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-[#233446] transition disabled:opacity-40"
              title="Toggle Dry Run vs Live SMTP"
            >
              <span className={`h-2 w-2 rounded-full ${user.dry_run ? "bg-amber-400" : "bg-emerald-400"}`} />
              <span>{user.dry_run ? "Dry Run Mode" : "Live SMTP"}</span>
            </button>
          </div>
        </header>

        <main className="flex-1 px-6 pb-8 pt-1 w-full space-y-5">
          {/* OVERVIEW SECTION */}
          {activeSection === "overview" && (
            <>
              <div className="flex flex-wrap items-end justify-between gap-2 px-1">
                <div>
                  <h1 className="text-xl font-semibold tracking-tight text-slate-900">
                    Outreach Overview
                  </h1>
                  <p className="text-xs text-slate-600 mt-0.5">
                    {user.assigned_tab} · {kpis ? `${kpis.total_rows.toLocaleString()} leads in tab` : "Loading sheet..."}
                  </p>
                </div>
              </div>
              {/* 4 Frosted KPI Cards */}
              <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                {loadingDash || !kpis ? (
                  Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="h-28 rounded-2xl frosted-card animate-pulse" />
                  ))
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setActiveSection("drafts")}
                      className="text-left frosted-card rounded-2xl p-5 transition-all duration-150 hover:bg-white/90 hover:-translate-y-0.5 hover:shadow-lg"
                    >
                      <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                        <span>Ready Drafts</span>
                        <FileEdit className="h-4 w-4 text-slate-400" />
                      </div>
                      <div className="mt-2.5 text-3xl font-medium tracking-tight text-slate-900 tabular-nums">
                        {kpis.researched_ready}
                      </div>
                      <div className="mt-1.5 text-[11px] text-slate-500 tabular-nums">
                        {kpis.pending} pending · {kpis.total_rows} total
                      </div>
                    </button>

                    <div className="frosted-card rounded-2xl p-5">
                      <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                        <span>Outreach Sent</span>
                        <Send className="h-4 w-4 text-slate-400" />
                      </div>
                      <div className="mt-2.5 text-3xl font-medium tracking-tight text-slate-900 tabular-nums">
                        {kpis.sent}
                      </div>
                      <div className="mt-1.5 text-[11px] text-slate-500 tabular-nums">
                        {kpis.followup1 + kpis.followup2} follow-ups sent
                      </div>
                    </div>

                    <div className="frosted-card rounded-2xl p-5">
                      <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                        <span>Follow-Ups Due</span>
                        <Clock className="h-4 w-4 text-amber-500" />
                      </div>
                      <div className="mt-2.5 text-3xl font-medium tracking-tight text-slate-900 tabular-nums">
                        {kpis.due_today}
                      </div>
                      <div className="mt-1.5 text-[11px] text-slate-500">
                        Day 5 &amp; Day 12 queue
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => setActiveSection("inbox")}
                      className="text-left frosted-card rounded-2xl p-5 transition-all duration-150 hover:bg-white/90 hover:-translate-y-0.5 hover:shadow-lg"
                    >
                      <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                        <span>Replies</span>
                        <Inbox className="h-4 w-4 text-emerald-600" />
                      </div>
                      <div className="mt-2.5 text-3xl font-medium tracking-tight text-slate-900 tabular-nums">
                        {kpis.replied}
                      </div>
                      <div className="mt-1.5 text-[11px] text-slate-500 tabular-nums">
                        {kpis.opt_out} opt-out · {kpis.bounced} bounced
                      </div>
                    </button>
                  </>
                )}
              </section>

              {/* Action Bar + Frosted Live Console */}
              <section className="frosted-card rounded-3xl p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="inline-flex items-center rounded-full bg-white/80 border border-slate-200/80 p-1 text-xs shadow-2xs">
                      {[5, 15, 30].map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => setBatchLimit(preset)}
                          className={`rounded-full px-2.5 py-1 text-[11px] font-medium tabular-nums transition ${
                            batchLimit === preset
                              ? "bg-[#182430] text-white"
                              : "text-slate-600 hover:text-slate-900"
                          }`}
                        >
                          {preset}
                        </button>
                      ))}
                      <div className="inline-flex items-center border-l border-slate-200 ml-1 pl-1.5 gap-0.5">
                        <button
                          type="button"
                          onClick={() => setBatchLimit((v) => Math.max(1, v - 1))}
                          className="h-6 w-6 rounded-full text-slate-500 hover:bg-slate-100 hover:text-slate-900 flex items-center justify-center text-xs font-medium"
                          title="Decrease batch"
                        >
                          −
                        </button>
                        <input
                          type="number"
                          min={1}
                          max={200}
                          value={batchLimit}
                          onChange={(e) => setBatchLimit(Math.max(1, Math.min(200, Number(e.target.value) || 15)))}
                          className="w-9 bg-transparent py-1 text-center text-[11px] font-semibold text-slate-800 tabular-nums focus:outline-none"
                          title="Custom batch size"
                        />
                        <button
                          type="button"
                          onClick={() => setBatchLimit((v) => Math.min(200, v + 1))}
                          className="h-6 w-6 rounded-full text-slate-500 hover:bg-slate-100 hover:text-slate-900 flex items-center justify-center text-xs font-medium"
                          title="Increase batch"
                        >
                          +
                        </button>
                      </div>
                    </div>

                    <FrostedSwitch
                      checked={forceHours}
                      onChange={setForceHours}
                      label="Override UK hours"
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={job.running}
                      onClick={() => handleStartJob("RESEARCH")}
                      className="inline-flex items-center gap-1.5 rounded-full bg-white/85 border border-white px-3.5 py-2 text-xs font-medium text-slate-800 shadow-xs hover:bg-white disabled:opacity-40 transition"
                    >
                      <Search className="h-3.5 w-3.5 text-slate-500" />
                      Research
                    </button>
                    <button
                      type="button"
                      disabled={job.running}
                      onClick={() => handleStartJob("SEND")}
                      className="inline-flex items-center gap-1.5 rounded-full bg-[#182430] px-4 py-2 text-xs font-medium text-white shadow-sm hover:bg-[#223344] disabled:opacity-40 transition"
                    >
                      <Send className="h-3.5 w-3.5" />
                      Send Email 1
                    </button>
                    <button
                      type="button"
                      disabled={job.running}
                      onClick={() => handleStartJob("FOLLOWUP")}
                      className="inline-flex items-center gap-1.5 rounded-full bg-white/85 border border-white px-3.5 py-2 text-xs font-medium text-slate-800 shadow-xs hover:bg-white disabled:opacity-40 transition"
                    >
                      <Reply className="h-3.5 w-3.5 text-slate-500" />
                      Follow-Ups
                    </button>
                    <button
                      type="button"
                      disabled={job.running}
                      onClick={() => handleStartJob("CHECK")}
                      className="inline-flex items-center gap-1.5 rounded-full bg-white/85 border border-white px-3.5 py-2 text-xs font-medium text-slate-800 shadow-xs hover:bg-white disabled:opacity-40 transition"
                    >
                      <Inbox className="h-3.5 w-3.5 text-slate-500" />
                      Check Inbox
                    </button>
                    {job.running && (
                      <button
                        type="button"
                        onClick={handleStopJob}
                        className="inline-flex items-center gap-1.5 rounded-full bg-rose-600 px-3.5 py-2 text-xs font-medium text-white shadow-sm hover:bg-rose-500 transition"
                      >
                        <Square className="h-3 w-3 fill-current" />
                        Stop
                      </button>
                    )}
                  </div>
                </div>

                {/* Soft Frosted Console */}
                <div className="rounded-2xl border border-white/80 bg-slate-900/[0.045] text-slate-800 overflow-hidden">
                  <div className="flex items-center justify-between border-b border-slate-200/70 bg-white/40 px-4 py-2.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setTerminalOpen((v) => !v)}
                      className="outline-none focus:outline-none flex items-center gap-2 text-slate-700 hover:text-slate-950 min-w-0"
                    >
                      <span className={`h-2 w-2 rounded-full shrink-0 ${job.running ? "bg-emerald-500 animate-pulse" : "bg-slate-400"}`} />
                      <Terminal className="h-3.5 w-3.5 text-slate-500 shrink-0" />
                      <span className="font-semibold truncate">
                        {job.running
                          ? `Running ${job.command}`
                          : job.command
                          ? `Last: ${job.command} (exit ${job.exitCode ?? 0})`
                          : "Live Console"}
                      </span>
                      {!terminalOpen && latestLog && (
                        <span className="hidden md:inline text-slate-500 font-mono text-[11px] truncate max-w-md">
                          — {latestLog.text}
                        </span>
                      )}
                      {terminalOpen ? (
                        <ChevronUp className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => void fetch("/api/jobs/clear-logs", { method: "POST" })}
                      className="text-[11px] font-medium text-slate-500 hover:text-slate-900 shrink-0"
                    >
                      Clear
                    </button>
                  </div>
                  {terminalOpen && (
                    <div className="scroller h-48 overflow-y-auto p-4 font-mono text-[11px] leading-relaxed space-y-0.5">
                      {logs.length === 0 ? (
                        <div className="text-slate-500">Ready. Select an action above to begin.</div>
                      ) : (
                        logs.map((entry) => (
                          <div
                            key={entry.id}
                            className={
                              entry.kind === "error"
                                ? "text-rose-700"
                                : entry.kind === "warn"
                                ? "text-amber-700"
                                : entry.kind === "success"
                                ? "text-emerald-700"
                                : entry.kind === "system" || entry.kind === "info"
                                ? "text-slate-900 font-medium"
                                : "text-slate-600"
                            }
                          >
                            <span className="text-slate-400 mr-2">{entry.ts}</span>
                            {entry.text}
                          </div>
                        ))
                      )}
                      <div ref={logEndRef} />
                    </div>
                  )}
                </div>
              </section>

              {/* 2-Column Bento: Pipeline Breakdown + Up Next Drafts */}
              <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="frosted-card rounded-3xl p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-slate-800">Pipeline Breakdown</h3>
                    <span className="text-[11px] text-slate-500">{user.assigned_tab}</span>
                  </div>
                  {kpis ? (
                    <div className="space-y-3">
                      {[
                        { label: "Pending Research", val: kpis.pending, color: "bg-slate-400" },
                        { label: "Ready Drafts", val: kpis.researched_ready, color: "bg-[#182430]" },
                        { label: "Sent (Step 1)", val: kpis.sent, color: "bg-sky-600" },
                        { label: "Follow-Ups (FU1 + FU2)", val: kpis.followup1 + kpis.followup2, color: "bg-indigo-500" },
                        { label: "Human Replies", val: kpis.replied, color: "bg-emerald-500" },
                      ].map((row) => {
                        const pct = kpis.total_rows > 0 ? Math.min(100, Math.round((row.val / kpis.total_rows) * 100)) : 0;
                        return (
                          <div key={row.label} className="space-y-1">
                            <div className="flex items-center justify-between text-xs">
                              <span className="text-slate-600">{row.label}</span>
                              <span className="font-semibold text-slate-900 tabular-nums">{row.val.toLocaleString()}</span>
                            </div>
                            <div className="h-1.5 w-full rounded-full bg-slate-200/70 overflow-hidden">
                              <div className={`h-full rounded-full ${row.color} transition-all duration-300`} style={{ width: `${Math.max(row.val > 0 ? 3 : 0, pct)}%` }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="h-36 rounded-2xl bg-white/40 animate-pulse" />
                  )}
                </div>

                <div className="frosted-card rounded-3xl p-5 flex flex-col justify-between space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-slate-800">Up Next — Ready Drafts</h3>
                    <button
                      type="button"
                      onClick={() => setActiveSection("drafts")}
                      className="text-[11px] font-medium text-slate-600 hover:text-slate-950"
                    >
                      View all →
                    </button>
                  </div>
                  {drafts.length === 0 ? (
                    <div className="flex-1 flex flex-col items-center justify-center py-6 text-center space-y-3">
                      <p className="text-xs text-slate-500 max-w-xs">
                        No researched drafts queued yet. Run Research to scrape school websites and draft Email 1.
                      </p>
                      <button
                        type="button"
                        disabled={job.running}
                        onClick={() => handleStartJob("RESEARCH")}
                        className="rounded-full bg-[#182430] px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-[#233446] disabled:opacity-40"
                      >
                        Research Next {batchLimit} Leads
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {drafts.slice(0, 4).map((d) => (
                        <button
                          key={d.row_number}
                          type="button"
                          onClick={() => {
                            setEditingDraft(d);
                            setEditSubject(d.draft_subject);
                            setEditBody(d.draft_body);
                          }}
                          className="w-full text-left flex items-center justify-between gap-3 rounded-2xl bg-white/65 border border-white px-3.5 py-2.5 hover:bg-white transition"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-slate-900 truncate">{d.school_name}</div>
                            <div className="text-[11px] text-slate-500 truncate">{d.draft_subject}</div>
                          </div>
                          <span className="shrink-0 rounded-full bg-slate-100 px-2.5 py-0.5 text-[10px] font-medium text-slate-700">
                            {d.recommended_offer || "Draft"}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            </>
          )}

          {/* LEADS & DRAFTS SECTION */}
          {activeSection === "drafts" && (
            <section className="frosted-card rounded-3xl overflow-hidden">
              <div className="p-5 border-b border-slate-200/70 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-1.5">
                  {["ALL", "Website", "Gradewise AI", "IMS"].map((offer) => (
                    <button
                      key={offer}
                      type="button"
                      onClick={() => setOfferFilter(offer)}
                      className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                        offerFilter === offer
                          ? "bg-[#182430] text-white"
                          : "bg-white/60 text-slate-600 hover:bg-white"
                      }`}
                    >
                      {offer === "ALL" ? `All (${drafts.length})` : offer}
                    </button>
                  ))}
                </div>

                <div className="relative">
                  <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3.5 top-2.5" />
                  <input
                    ref={draftSearchRef}
                    type="search"
                    value={draftSearch}
                    onChange={(e) => setDraftSearch(e.target.value)}
                    placeholder="Filter drafts... (press /)"
                    className="w-64 rounded-full border border-slate-200/90 bg-white/80 pl-9 pr-4 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:bg-white focus:outline-none"
                  />
                </div>
              </div>

              <div className="overflow-x-auto scroller max-h-[68vh]">
                <table className="w-full text-left text-xs">
                  <thead className="bg-white/60 text-[11px] text-slate-500 border-b border-slate-200/70 sticky top-0 backdrop-blur-md">
                    <tr>
                      <th className="px-5 py-3 font-medium">Row</th>
                      <th className="px-5 py-3 font-medium">School</th>
                      <th className="px-5 py-3 font-medium">Email</th>
                      <th className="px-5 py-3 font-medium">Offer</th>
                      <th className="px-5 py-3 font-medium">Subject</th>
                      <th className="px-5 py-3 font-medium text-right">Edit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/60">
                    {filteredDrafts.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-5 py-12 text-center text-slate-500">
                          No researched drafts match your filter.
                        </td>
                      </tr>
                    ) : (
                      filteredDrafts.map((d, idx) => (
                        <tr
                          key={d.row_number}
                          onClick={() => openDraftAt(idx)}
                          className="cursor-pointer hover:bg-white/60 transition"
                        >
                          <td className="px-5 py-3.5 font-mono text-[11px] text-slate-400">#{d.row_number}</td>
                          <td className="px-5 py-3.5 font-medium text-slate-900">{d.school_name}</td>
                          <td className="px-5 py-3.5 text-slate-600">{d.email}</td>
                          <td className="px-5 py-3.5">
                            <span className="rounded-full bg-white border border-slate-200 px-2.5 py-0.5 text-[11px] font-medium text-slate-700">
                              {d.recommended_offer || "—"}
                            </span>
                          </td>
                          <td className="px-5 py-3.5 text-slate-700 max-w-xs truncate">{d.draft_subject}</td>
                          <td className="px-5 py-3.5 text-right font-medium text-[#182430]">Open</td>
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
            <section className="frosted-card rounded-3xl overflow-hidden animate-fade-up">
              <div className="p-5 border-b border-slate-200/70 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  {["ALL", "Replied", "Opt-Out", "Bounced"].map((st) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => setInboxFilter(st)}
                      className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                        inboxFilter === st
                          ? "bg-[#182430] text-white"
                          : "bg-white/60 text-slate-600 hover:bg-white"
                      }`}
                    >
                      {st === "ALL" ? `All (${inboxItems.length})` : st}
                    </button>
                  ))}
                </div>
                <div className="relative">
                  <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3.5 top-2.5" />
                  <input
                    type="search"
                    value={inboxSearch}
                    onChange={(e) => setInboxSearch(e.target.value)}
                    placeholder="Search replies or emails..."
                    className="w-60 rounded-full border border-slate-200/90 bg-white/80 pl-9 pr-4 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:bg-white focus:outline-none"
                  />
                </div>
              </div>
              <div className="overflow-x-auto scroller max-h-[68vh]">
                <table className="w-full text-left text-xs">
                  <thead className="bg-white/60 text-[11px] text-slate-500 border-b border-slate-200/70">
                    <tr>
                      <th className="px-5 py-3 font-medium">Row</th>
                      <th className="px-5 py-3 font-medium">School</th>
                      <th className="px-5 py-3 font-medium">Email</th>
                      <th className="px-5 py-3 font-medium">Status</th>
                      <th className="px-5 py-3 font-medium">Snippet</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/60">
                    {filteredInbox.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="px-5 py-12 text-center text-slate-500">
                          No matching replies, opt-outs, or bounces.
                        </td>
                      </tr>
                    ) : (
                      filteredInbox.map((item) => (
                        <tr key={item.row_number} className="hover:bg-white/50">
                          <td className="px-5 py-3.5 font-mono text-[11px] text-slate-400">#{item.row_number}</td>
                          <td className="px-5 py-3.5 font-medium text-slate-900">{item.school_name}</td>
                          <td className="px-5 py-3.5 text-slate-600">{item.email}</td>
                          <td className="px-5 py-3.5">
                            <span
                              className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                                item.outreach_status === "Replied"
                                  ? "bg-emerald-100 text-emerald-800"
                                  : item.outreach_status === "Opt-Out"
                                  ? "bg-amber-100 text-amber-800"
                                  : "bg-rose-100 text-rose-800"
                              }`}
                            >
                              {item.outreach_status}
                            </span>
                          </td>
                          <td className="px-5 py-3.5 text-slate-600 max-w-md truncate">{item.reply_snippet || "—"}</td>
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
                  <h2 className="text-base font-semibold text-slate-900">Activity &amp; Weekly Scorecard</h2>
                  <p className="text-xs text-slate-600">Synced with the Weekly scorecard tab in Google Sheets.</p>
                </div>
                <button
                  type="button"
                  disabled={syncingScorecard}
                  onClick={handleSyncScorecard}
                  className="inline-flex items-center gap-2 rounded-full bg-[#182430] px-4 py-2 text-xs font-medium text-white shadow-sm hover:bg-[#223344] disabled:opacity-50"
                >
                  <Activity className="h-3.5 w-3.5 text-emerald-400" />
                  {syncingScorecard ? "Syncing..." : "Sync Scorecard"}
                </button>
              </div>

              <div className="frosted-card rounded-3xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-200/70 text-xs font-semibold text-slate-800">
                  Weekly Scorecard
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs tabular-nums">
                    <thead className="bg-white/60 text-[11px] text-slate-500 border-b border-slate-200/70">
                      <tr>
                        <th className="px-4 py-3 font-medium">Week Starting</th>
                        <th className="px-4 py-3 font-medium">Intern</th>
                        <th className="px-4 py-3 font-medium text-right">Verified</th>
                        <th className="px-4 py-3 font-medium text-right">Email 1</th>
                        <th className="px-4 py-3 font-medium text-right">Follow-ups</th>
                        <th className="px-4 py-3 font-medium text-right">Replies</th>
                        <th className="px-4 py-3 font-medium text-right">Opt-Outs</th>
                        <th className="px-4 py-3 font-medium text-right">Bounces</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/60">
                      {activity.weekly.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="px-4 py-8 text-center text-slate-500">
                            No weekly activity logged yet.
                          </td>
                        </tr>
                      ) : (
                        activity.weekly.map((w) => (
                          <tr key={`${w.week_starting}-${w.user_id}`}>
                            <td className="px-4 py-3 font-mono text-[11px] text-slate-500">{w.week_starting}</td>
                            <td className="px-4 py-3 font-medium text-slate-900">{w.display_name}</td>
                            <td className="px-4 py-3 text-right text-slate-700">{w.verified}</td>
                            <td className="px-4 py-3 text-right text-slate-700">{w.email_1}</td>
                            <td className="px-4 py-3 text-right text-slate-700">{w.followup}</td>
                            <td className="px-4 py-3 text-right text-emerald-700 font-semibold">{w.reply}</td>
                            <td className="px-4 py-3 text-right text-amber-700">{w.opt_out}</td>
                            <td className="px-4 py-3 text-right text-rose-700">{w.bounce}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="frosted-card rounded-3xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-slate-200/70 text-xs font-semibold text-slate-800">
                  Daily Breakdown (Last 14 Days)
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs tabular-nums">
                    <thead className="bg-white/60 text-[11px] text-slate-500 border-b border-slate-200/70">
                      <tr>
                        <th className="px-4 py-3 font-medium">Date</th>
                        <th className="px-4 py-3 font-medium text-right">Verified</th>
                        <th className="px-4 py-3 font-medium text-right">Email 1</th>
                        <th className="px-4 py-3 font-medium text-right">Follow-ups</th>
                        <th className="px-4 py-3 font-medium text-right">Replies</th>
                        <th className="px-4 py-3 font-medium text-right">Opt-Outs</th>
                        <th className="px-4 py-3 font-medium text-right">Bounces</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/60">
                      {activity.daily.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                            No daily activity logged yet.
                          </td>
                        </tr>
                      ) : (
                        activity.daily.map((d) => (
                          <tr key={d.date}>
                            <td className="px-4 py-3 font-mono text-[11px] text-slate-500">{d.date}</td>
                            <td className="px-4 py-3 text-right text-slate-700">{d.verified}</td>
                            <td className="px-4 py-3 text-right text-slate-700">{d.email_1}</td>
                            <td className="px-4 py-3 text-right text-slate-700">{d.followup}</td>
                            <td className="px-4 py-3 text-right text-emerald-700 font-semibold">{d.reply}</td>
                            <td className="px-4 py-3 text-right text-amber-700">{d.opt_out}</td>
                            <td className="px-4 py-3 text-right text-rose-700">{d.bounce}</td>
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
            <form onSubmit={handleSaveSettings} className="w-full space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold text-slate-900">Settings</h2>
                  <p className="text-xs text-slate-600">
                    Credentials and AI keys are encrypted with AES-256-GCM.
                  </p>
                </div>
                <button
                  type="submit"
                  disabled={savingSettings}
                  className="rounded-full bg-[#182430] px-6 py-2 text-xs font-medium text-white shadow-sm hover:bg-[#223344] disabled:opacity-50"
                >
                  {savingSettings ? "Saving..." : "Save Settings"}
                </button>
              </div>

              <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-start">
                <div className="space-y-5">
                  <div className="frosted-card rounded-3xl p-6 space-y-4">
                    <h3 className="text-xs font-semibold text-slate-800">Profile &amp; Assigned Tab</h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                      <div>
                        <label className="block text-slate-600 mb-1">Display Name</label>
                        <input
                          type="text"
                          required
                          value={settingsForm.display_name}
                          onChange={(e) => setSettingsForm({ ...settingsForm, display_name: e.target.value })}
                          className={inputCls}
                        />
                      </div>
                      <div>
                        <label className="block text-slate-600 mb-1">Assigned Tab</label>
                        <FrostedSelect
                          value={settingsForm.assigned_tab}
                          onChange={(val) =>
                            setSettingsForm({ ...settingsForm, assigned_tab: val as PublicUser["assigned_tab"] })
                          }
                          options={validTabs.map((t) => ({ value: t, label: t }))}
                        />
                      </div>
                      <div>
                        <label className="block text-slate-600 mb-1">Sender Name</label>
                        <input
                          type="text"
                          value={settingsForm.sender_name}
                          onChange={(e) => setSettingsForm({ ...settingsForm, sender_name: e.target.value })}
                          className={inputCls}
                        />
                      </div>
                      <div>
                        <label className="block text-slate-600 mb-1">Sender Email</label>
                        <input
                          type="email"
                          value={settingsForm.sender_email}
                          onChange={(e) => setSettingsForm({ ...settingsForm, sender_email: e.target.value })}
                          className={inputCls}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="frosted-card rounded-3xl p-6 space-y-4">
                    <h3 className="text-xs font-semibold text-slate-800 flex items-center gap-1.5">
                      <KeyRound className="h-3.5 w-3.5 text-slate-500" /> Personal AI Keys &amp; Security
                    </h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                      <div>
                        <label className="block text-slate-600 mb-1">
                          Gemini API Key {user.has_gemini_api_key && <span className="text-emerald-600 font-medium">· saved</span>}
                        </label>
                        <input
                          type="password"
                          placeholder="Falls back to .env"
                          value={settingsForm.gemini_api_key}
                          onChange={(e) => setSettingsForm({ ...settingsForm, gemini_api_key: e.target.value })}
                          className={inputCls}
                        />
                      </div>
                      <div>
                        <label className="block text-slate-600 mb-1">
                          Groq API Key (429 Fallback) {user.has_groq_api_key && <span className="text-emerald-600 font-medium">· saved</span>}
                        </label>
                        <input
                          type="password"
                          placeholder="Optional"
                          value={settingsForm.groq_api_key}
                          onChange={(e) => setSettingsForm({ ...settingsForm, groq_api_key: e.target.value })}
                          className={inputCls}
                        />
                      </div>
                      <div>
                        <label className="block text-slate-600 mb-1">New Login Password</label>
                        <input
                          type="password"
                          placeholder="Leave blank to keep"
                          value={settingsForm.new_password}
                          onChange={(e) => setSettingsForm({ ...settingsForm, new_password: e.target.value })}
                          className={inputCls}
                        />
                      </div>
                      <div className="flex items-end pb-2">
                        <FrostedSwitch
                          checked={settingsForm.dry_run}
                          onChange={(val) => setSettingsForm({ ...settingsForm, dry_run: val })}
                          label="Enable DRY_RUN mode"
                          tone="amber"
                        />
                      </div>
                    </div>
                  </div>
                </div>

                <div className="frosted-card rounded-3xl p-6 space-y-4">
                  <h3 className="text-xs font-semibold text-slate-800">Mailbox (SMTP &amp; IMAP)</h3>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                    <div className="sm:col-span-2">
                      <label className="block text-slate-600 mb-1">SMTP Host</label>
                      <input
                        type="text"
                        value={settingsForm.smtp_host}
                        onChange={(e) => setSettingsForm({ ...settingsForm, smtp_host: e.target.value })}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 mb-1">SMTP Port</label>
                      <input
                        type="number"
                        value={settingsForm.smtp_port}
                        onChange={(e) => setSettingsForm({ ...settingsForm, smtp_port: Number(e.target.value) || 465 })}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 mb-1">SMTP User</label>
                      <input
                        type="text"
                        value={settingsForm.smtp_user}
                        onChange={(e) => setSettingsForm({ ...settingsForm, smtp_user: e.target.value })}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 mb-1">
                        SMTP Password {user.has_smtp_password && <span className="text-emerald-600 font-medium">· saved</span>}
                      </label>
                      <input
                        type="password"
                        placeholder="Leave blank to keep"
                        value={settingsForm.smtp_password}
                        onChange={(e) => setSettingsForm({ ...settingsForm, smtp_password: e.target.value })}
                        className={inputCls}
                      />
                    </div>
                    <div className="flex items-end pb-2">
                      <FrostedSwitch
                        checked={settingsForm.smtp_use_ssl}
                        onChange={(val) => setSettingsForm({ ...settingsForm, smtp_use_ssl: val })}
                        label="Use SSL (465)"
                      />
                    </div>

                    <div className="sm:col-span-2 pt-2">
                      <label className="block text-slate-600 mb-1">IMAP Host</label>
                      <input
                        type="text"
                        value={settingsForm.imap_host}
                        onChange={(e) => setSettingsForm({ ...settingsForm, imap_host: e.target.value })}
                        className={inputCls}
                      />
                    </div>
                    <div className="pt-2">
                      <label className="block text-slate-600 mb-1">IMAP Port</label>
                      <input
                        type="number"
                        value={settingsForm.imap_port}
                        onChange={(e) => setSettingsForm({ ...settingsForm, imap_port: Number(e.target.value) || 993 })}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className="block text-slate-600 mb-1">IMAP User</label>
                      <input
                        type="text"
                        value={settingsForm.imap_user}
                        onChange={(e) => setSettingsForm({ ...settingsForm, imap_user: e.target.value })}
                        className={inputCls}
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block text-slate-600 mb-1">
                        IMAP Password {user.has_imap_password && <span className="text-emerald-600 font-medium">· saved</span>}
                      </label>
                      <input
                        type="password"
                        placeholder="Leave blank to keep"
                        value={settingsForm.imap_password}
                        onChange={(e) => setSettingsForm({ ...settingsForm, imap_password: e.target.value })}
                        className={inputCls}
                      />
                    </div>
                  </div>

                  {connResult && (
                    <div className="rounded-xl border border-slate-200 bg-white/80 p-3.5 text-xs space-y-1">
                      <div className={connResult.smtp.ok ? "text-emerald-700" : "text-rose-700"}>
                        SMTP: {connResult.smtp.ok ? "PASS" : "FAIL"} — {connResult.smtp.detail}
                      </div>
                      <div className={connResult.imap.ok ? "text-emerald-700" : "text-rose-700"}>
                        IMAP: {connResult.imap.ok ? "PASS" : "FAIL"} — {connResult.imap.detail}
                      </div>
                    </div>
                  )}

                  <div>
                    <button
                      type="button"
                      disabled={testingConn}
                      onClick={handleTestConnections}
                      className="inline-flex items-center gap-2 rounded-full bg-white border border-slate-200 px-4 py-2 text-xs font-medium text-slate-800 shadow-2xs hover:bg-slate-50 disabled:opacity-50"
                    >
                      <Mail className="h-3.5 w-3.5 text-slate-500" />
                      {testingConn ? "Testing..." : "Test SMTP & IMAP"}
                    </button>
                  </div>
                </div>
              </div>
            </form>
          )}

          {/* TEAM ADMIN SECTION */}
          {activeSection === "admin" && user.role === "admin" && (
            <div className="space-y-5">
              <div>
                <h2 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                  <Shield className="h-4 w-4 text-slate-600" /> Team Accounts
                </h2>
                <p className="text-xs text-slate-600">Manage teammate logins and assigned Google Sheet tabs.</p>
              </div>

              <form
                onSubmit={handleCreateUser}
                className="frosted-card rounded-3xl p-4 grid grid-cols-1 sm:grid-cols-6 gap-2.5 text-xs"
              >
                <input
                  type="text"
                  required
                  placeholder="Username / email"
                  value={newUser.username}
                  onChange={(e) => setNewUser({ ...newUser, username: e.target.value })}
                  className={inputCls}
                />
                <input
                  type="text"
                  required
                  placeholder="Display name"
                  value={newUser.display_name}
                  onChange={(e) => setNewUser({ ...newUser, display_name: e.target.value })}
                  className={inputCls}
                />
                <input
                  type="password"
                  required
                  minLength={6}
                  placeholder="Password (min 6)"
                  value={newUser.password}
                  onChange={(e) => setNewUser({ ...newUser, password: e.target.value })}
                  className={inputCls}
                />
                <FrostedSelect
                  value={newUser.role}
                  onChange={(val) => setNewUser({ ...newUser, role: val as "admin" | "intern" })}
                  options={[
                    { value: "intern", label: "Intern" },
                    { value: "admin", label: "Admin" },
                  ]}
                />
                <FrostedSelect
                  value={newUser.assigned_tab}
                  onChange={(val) => setNewUser({ ...newUser, assigned_tab: val })}
                  options={validTabs.map((t) => ({ value: t, label: t }))}
                />
                <button
                  type="submit"
                  className="inline-flex items-center justify-center gap-1.5 rounded-full bg-[#182430] px-4 py-2 font-medium text-white hover:bg-[#223344]"
                >
                  <UserPlus className="h-3.5 w-3.5" /> Add
                </button>
              </form>

              <div className="frosted-card rounded-3xl overflow-hidden">
                <table className="w-full text-left text-xs">
                  <thead className="bg-white/60 text-[11px] text-slate-500 border-b border-slate-200/70">
                    <tr>
                      <th className="px-5 py-3 font-medium">Username</th>
                      <th className="px-5 py-3 font-medium">Display Name</th>
                      <th className="px-5 py-3 font-medium">Role</th>
                      <th className="px-5 py-3 font-medium">Assigned Tab</th>
                      <th className="px-5 py-3 font-medium">Mode</th>
                      <th className="px-5 py-3 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/60">
                    {teamUsers.map((u) => (
                      <tr key={u.id}>
                        <td className="px-5 py-3.5 font-medium text-slate-900">{u.username}</td>
                        <td className="px-5 py-3.5 text-slate-700">{u.display_name}</td>
                        <td className="px-5 py-3.5 text-slate-600 uppercase text-[11px]">{u.role}</td>
                        <td className="px-5 py-3.5 text-slate-700">{u.assigned_tab}</td>
                        <td className="px-5 py-3.5">
                          {u.dry_run ? (
                            <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-medium text-amber-800">
                              Dry Run
                            </span>
                          ) : (
                            <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-medium text-emerald-800">
                              Live
                            </span>
                          )}
                        </td>
                        <td className="px-5 py-3.5 text-right">
                          {u.id === user.id ? (
                            <span className="text-slate-400">You</span>
                          ) : confirmDeleteId === u.id ? (
                            <span className="inline-flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleDeleteUser(u.id)}
                                className="text-rose-600 font-semibold hover:underline"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="text-slate-500 hover:text-slate-900"
                              >
                                Cancel
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(u.id)}
                              className="inline-flex items-center gap-1 text-rose-600 hover:text-rose-700"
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

          {/* GUIDE SECTION */}
          {activeSection === "guide" && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-xl font-semibold tracking-tight text-slate-900">
                    How This App Works
                  </h2>
                  <p className="text-xs text-slate-600 mt-0.5">
                    A simple 4-step guide to researching schools, sending emails safely, and tracking replies.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveSection("overview")}
                  className="rounded-full bg-[#182430] px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-[#233446]"
                >
                  Back to Overview
                </button>
              </div>

              {/* 4-Step Daily Workflow */}
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
                {[
                  {
                    step: "Step 1",
                    title: "Connect Your Mailbox",
                    desc: "Go to Settings and enter your Sender Name, Sender Email, and Hostinger SMTP/IMAP details. Click 'Test SMTP & IMAP' to make sure both pass.",
                    tip: "Keep Dry Run Mode ON while testing so no real emails leave.",
                  },
                  {
                    step: "Step 2",
                    title: "Research & Draft",
                    desc: "On Overview, pick a batch size (e.g. 15) and click Research. The app visits each school's website and writes a custom Email 1 draft into your Google Sheet.",
                    tip: "Zero emails are sent during Research — it only prepares drafts.",
                  },
                  {
                    step: "Step 3",
                    title: "Review & Send Email 1",
                    desc: "Open Leads & Drafts to read or edit any email. When ready, switch Dry Run Mode to Live SMTP and click Send Email 1 during configured working hours.",
                    tip: "Emails are spaced 3–5 minutes apart automatically for deliverability.",
                  },
                  {
                    step: "Step 4",
                    title: "Check Inbox & Follow-Ups",
                    desc: "Click Check Inbox to sync replies, opt-outs ('no thanks'), and bounces. Click Follow-Ups to send Day 5 and Day 12 replies in the same email thread.",
                    tip: "Schools that reply or opt out are never emailed again.",
                  },
                ].map((card) => (
                  <div key={card.step} className="frosted-card rounded-3xl p-5 flex flex-col justify-between space-y-3">
                    <div className="space-y-2">
                      <span className="inline-flex rounded-full bg-[#182430] px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-white">
                        {card.step}
                      </span>
                      <h3 className="text-sm font-semibold text-slate-900">{card.title}</h3>
                      <p className="text-xs text-slate-600 leading-relaxed">{card.desc}</p>
                    </div>
                    <div className="rounded-2xl bg-white/70 border border-white px-3 py-2 text-[11px] text-slate-600">
                      <strong className="text-slate-800">Tip:</strong> {card.tip}
                    </div>
                  </div>
                ))}
              </div>

              {/* How It Works Under the Hood */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="frosted-card rounded-3xl p-6 space-y-3">
                  <h3 className="text-sm font-semibold text-slate-900">Built-In Safety &amp; Deliverability</h3>
                  <ul className="space-y-2.5 text-xs text-slate-600">
                    <li>
                      <strong className="text-slate-800">UK Working Hours Guard:</strong> Outbound sends only run Mon–Fri between 08:30 and 15:30 UK time (unless you toggle <em>Override UK hours</em>).
                    </li>
                    <li>
                      <strong className="text-slate-800">Placeholder Guard:</strong> If any subject or body still has <code className="font-mono text-slate-800">[</code> or <code className="font-mono text-slate-800">]</code> brackets, sending is blocked automatically.
                    </li>
                    <li>
                      <strong className="text-slate-800">Sent Folder Sync:</strong> Every live email sent is also saved into your Webmail <em>Sent</em> folder via IMAP.
                    </li>
                    <li>
                      <strong className="text-slate-800">Target Email Priority:</strong> Uses <em>Contact email</em> (Col T) first, and falls back to <em>Email (2015)</em> (Col K) if Col T is empty.
                    </li>
                  </ul>
                </div>

                <div className="frosted-card rounded-3xl p-6 space-y-3">
                  <h3 className="text-sm font-semibold text-slate-900">AI Quota &amp; Team Scorecard</h3>
                  <ul className="space-y-2.5 text-xs text-slate-600">
                    <li>
                      <strong className="text-slate-800">Smart Zero-AI Paths:</strong> Dead or unreachable school websites and Day 5 / Day 12 follow-ups use fast deterministic templates (0 AI API calls).
                    </li>
                    <li>
                      <strong className="text-slate-800">Gemini + Groq Fallback:</strong> Live websites use your Gemini key (or shared <code className="font-mono text-slate-800">.env</code> key) and fall back to Groq if rate-limited.
                    </li>
                    <li>
                      <strong className="text-slate-800">Weekly Scorecard Auto-Sync:</strong> Every verified lead, email, follow-up, reply, opt-out, and bounce is automatically summed into the <em>Weekly scorecard</em> tab under your Display Name.
                    </li>
                    <li>
                      <strong className="text-slate-800">Concurrent Team Jobs:</strong> All 3 teammates can run Research, Send, and Inbox checks at the same time on their own assigned sheet tab.
                    </li>
                  </ul>
                </div>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* SLIDE-OVER DRAFT EDITOR */}
      {editingDraft && (
        <div
          className="fixed inset-0 z-40 flex justify-end bg-slate-900/25 backdrop-blur-xs"
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditingDraft(null);
          }}
        >
          <form
            onSubmit={handleSaveDraft}
            className="w-full max-w-xl h-full bg-white/90 backdrop-blur-2xl border-l border-white p-6 flex flex-col gap-4 shadow-2xl animate-slide-in"
          >
            <div className="flex items-start justify-between border-b border-slate-200/80 pb-4">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-slate-900 truncate">
                  Row #{editingDraft.row_number} — {editingDraft.school_name}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5 truncate">{editingDraft.email}</p>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  disabled={editingIndex <= 0}
                  onClick={() => openDraftAt(editingIndex - 1)}
                  className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-30"
                  title="Previous draft"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  disabled={editingIndex < 0 || editingIndex >= filteredDrafts.length - 1}
                  onClick={() => openDraftAt(editingIndex + 1)}
                  className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-30"
                  title="Next draft"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setEditingDraft(null)}
                  className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 ml-1"
                  title="Close (Esc)"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1.5">Subject</label>
              <input
                type="text"
                required
                value={editSubject}
                onChange={(e) => setEditSubject(e.target.value)}
                className={inputCls}
              />
            </div>

            <div className="flex-1 flex flex-col min-h-0">
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-medium text-slate-600">Plain-Text Body</label>
                <span className="text-[11px] text-slate-500 tabular-nums">{draftWordCount} words</span>
              </div>
              <textarea
                required
                value={editBody}
                onChange={(e) => setEditBody(e.target.value)}
                className="flex-1 w-full rounded-2xl border border-slate-200/90 bg-white p-4 text-xs text-slate-900 leading-relaxed resize-none focus:border-slate-400 focus:outline-none scroller"
              />
            </div>

            {hasBrackets && (
              <div className="flex items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>Contains `[` or `]` brackets. Remove before sending.</span>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200/80">
              <button
                type="button"
                onClick={() => setEditingDraft(null)}
                className="rounded-full border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Close
              </button>
              <button
                type="submit"
                disabled={savingDraft}
                className="rounded-full bg-[#182430] px-5 py-2 text-xs font-medium text-white hover:bg-[#223344] disabled:opacity-50"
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

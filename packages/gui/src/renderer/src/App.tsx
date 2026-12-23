import { useCallback, useEffect, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  BadgeCheck,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleX,
  Copy,
  ExternalLink,
  Eye,
  type LucideIcon,
  MessageSquareWarning,
  Minus,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  SmilePlus,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type {
  ActiveClaim,
  Activity,
  Campaign,
  CampaignRepo,
  CampaignStep,
  ConfigRule,
  DaemonHealth,
  DaemonResult,
  FleetHost,
  FleetOverview,
  Gallery,
  Notification,
  OverseerNeed,
  PrGridRow,
  SessionOverview,
  TaskDefinition,
  TerminalSession,
} from "../../shared/types.js";
import { CommandPalette, usePaletteShortcut } from "./CommandPalette.js";
import { FleetMap } from "./FleetMap.js";
import { GalleryChip } from "./Gallery.js";
import { LinkOverlay } from "./LinkOverlay.js";
import { notificationIdOf, openNeeds, OverseerPanel, useOverseer } from "./OverseerPanel.js";
import { mostUrgent, sessionTitle, useActivityById, useSessionOverview } from "./sessions.js";
import { TerminalsMain } from "./Terminals.js";
import { ActivityDot, CampaignIcon, Collapse, EmptyState } from "./ui.js";
import favicon from "../../web/client/public/favicon.png";

const POLL_FAST = 3000;
const POLL_GRID = 5000;

type Tab = "campaigns" | "live" | "rules";

// Display labels only — internal tab/component names are unchanged so this
// is a pure cosmetic rename, not a functional split.
const TAB_LABEL: Record<Tab, string> = { campaigns: "Campaigns", live: "Fleet", rules: "Edicts" };
const TAB_HELPTEXT: Record<Tab, string> = {
  campaigns: "Coordinate multi-repo initiatives and track their progress from start to finish.",
  live: "See each machine's agents and the services it shares with the rest of the fleet.",
  rules: "Define standing rules and context that guide your agents.",
};

export function App({ chrome = true }: { chrome?: boolean } = {}) {
  const [tab, setTab] = useState<Tab>("campaigns");
  // The campaign currently in focus — set by CampaignsPanel's or LivePanel's
  // selector (whichever tab was used last), read by the main terminal area
  // so "new terminal" knows which campaign it belongs to. One shared notion
  // of "current campaign" across the sidebar tabs and the terminal area, so
  // switching to Army/Campaigns lands on whatever was already selected
  // instead of resetting to the first campaign in the list.
  const [activeCampaignId, setActiveCampaignId] = useState<number | null>(null);
  // The campaign list itself, lifted here (rather than fetched separately by
  // CampaignsPanel and LivePanel) so the pinned campaign switcher in the
  // sidebar header can render once and stay in sync with whichever tab is
  // acting on it.
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [showArchived, setShowArchived] = useState(false);
  const reloadCampaigns = (selectId?: number) => {
    window.api.listCampaigns(showArchived).then((res) => {
      if (!res.ok) return;
      setCampaigns(res.result);
      if (selectId !== undefined) {
        setActiveCampaignId(selectId);
      } else {
        // Keep the current selection if it's still in the list; otherwise
        // (e.g. it was just archived/deleted) fall back to the first one.
        setActiveCampaignId((cur) =>
          cur !== null && res.result.some((c) => c.id === cur) ? cur : (res.result[0]?.id ?? null),
        );
      }
    });
  };
  useEffect(() => {
    reloadCampaigns();
    // Picks up changes made on other devices. Leaves the selection alone: a
    // jump can select a campaign that isn't in this list.
    let cancelled = false;
    const id = setInterval(async () => {
      const res = await window.api.listCampaigns(showArchived);
      if (!cancelled && res.ok) setCampaigns(res.result);
    }, POLL_GRID);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showArchived]);
  // Set by "Jump to agent" (Inbox, Army tab) — see TerminalsMain's
  // focusRequest prop for how the terminal area resolves this into an
  // actual tab/pane selection once that campaign's grid has loaded.
  const [focusRequest, setFocusRequest] = useState<{ campaignId: number; terminalId: number } | null>(null);
  const jumpToSession = (campaignId: number, terminalId: number) => {
    setActiveCampaignId(campaignId);
    setFocusRequest({ campaignId, terminalId });
  };
  // Lifted up from TerminalsMain so the Army tab can show a session's live
  // title too, not just whichever pane happens to be mounted.
  const [titles, setTitles] = useState<Record<number, string>>({});
  const onTitleChange = (id: number, title: string) => setTitles((prev) => ({ ...prev, [id]: title }));
  // Which terminal session's pane is currently focused — lifted from
  // TerminalsMain so the Inbox can auto-acknowledge a notification once the
  // operator has actually spent a moment looking at the session that raised
  // it, rather than requiring a manual "Acknowledge" click.
  const [activeSessionId, setActiveSessionId] = useState<number | null>(null);

  // No application menu (frame: false, no visible menu bar) supplies the
  // conventional Ctrl/Cmd +/- zoom accelerators, so handle them here. Not
  // needed outside Electron's frameless window — a browser tab has its own
  // native zoom, which this would otherwise fight (preventDefault blocks it).
  useEffect(() => {
    if (!chrome) return;
    const handler = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        window.api.zoomIn();
      } else if (e.key === "-") {
        e.preventDefault();
        window.api.zoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        window.api.zoomReset();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [chrome]);

  const sidebar = useSidebarLayout();
  const overseer = useOverseer();
  const inbox = useInbox(activeSessionId);
  // An agent's question that Overseer already lists isn't shown twice.
  const listed = new Set(overseer.data?.needs.map(notificationIdOf));
  const alerts = inbox.notifications.filter((n) => !listed.has(n.id));
  const waiting = openNeeds(overseer.data).length;
  const unread = overseer.data?.unread ?? 0;
  const [overseerExpanded, setOverseerExpanded] = useState(false);
  const [focusOverseer, setFocusOverseer] = useState(0);
  const inboxRef = useRef<HTMLDivElement>(null);
  const [showInbox, setShowInbox] = useState(0);
  useEffect(() => {
    if (showInbox > 0) inboxRef.current?.scrollIntoView({ block: "nearest" });
  }, [showInbox]);

  const sessions = useSessionOverview();
  const activityById = useActivityById(sessions);
  const railCampaigns = campaigns.map((campaign) => ({
    campaign,
    ...callsFrom(campaign.id, openNeeds(overseer.data), alerts, sessions),
  }));
  // What no campaign icon accounts for, so that nothing goes unseen or is counted twice.
  const otherAlerts = alerts.length - railCampaigns.reduce((sum, c) => sum + c.alerts, 0);
  const otherNeeds = waiting - railCampaigns.reduce((sum, c) => sum + c.needs, 0);
  const openFromRail = (campaignId: number, callers: number[]) => {
    if (callers.length === 0) return setActiveCampaignId(campaignId);
    const current = activeSessionId === null ? -1 : callers.indexOf(activeSessionId);
    jumpToSession(campaignId, callers[(current + 1) % callers.length]);
  };

  const [paletteOpen, setPaletteOpen] = useState(false);
  const togglePalette = useCallback(() => setPaletteOpen((o) => !o), []);
  usePaletteShortcut(togglePalette);

  return (
    <div className="app-frame">
      <TitleBar
        chrome={chrome}
        campaigns={campaigns}
        activeCampaignId={activeCampaignId}
        onSelectCampaign={setActiveCampaignId}
        sessions={sessions}
        onOpenPalette={togglePalette}
        onJump={jumpToSession}
      />
      {paletteOpen && (
        <CommandPalette
          campaigns={campaigns}
          sessions={sessions}
          titles={titles}
          onClose={() => setPaletteOpen(false)}
          onSelectCampaign={setActiveCampaignId}
          onJump={jumpToSession}
        />
      )}
      <LinkOverlay />
      <div className={`shell${sidebar.dragging ? " resizing" : ""}`}>
        {sidebar.collapsed && (
          <div className="sidebar-rail">
            <button
              className="sidebar-toggle"
              aria-label="Expand sidebar"
              title="Expand sidebar (Ctrl/Cmd+B)"
              onClick={sidebar.toggle}
            >
              <PanelLeftOpen size={16} />
            </button>
            <RailItem
              label={otherAlerts ? `Besiege: ${otherAlerts} other alert${otherAlerts > 1 ? "s" : ""}` : "Besiege: no other alerts"}
              count={otherAlerts}
              onClick={() => {
                sidebar.toggle();
                setOverseerExpanded(false);
                setShowInbox((n) => n + 1);
              }}
            >
              <img src={favicon} alt="" />
            </RailItem>
            <RailItem
              label={overseer.data ? `Overseer: ${otherNeeds} other need${otherNeeds === 1 ? "s" : ""} you, ${unread} unread` : "Overseer isn't running"}
              count={otherNeeds + unread}
              off={!overseer.data}
              onClick={() => {
                sidebar.toggle();
                setFocusOverseer((n) => n + 1);
              }}
            >
              <Eye size={16} />
            </RailItem>
            {railCampaigns.length > 0 && (
              <div className="sidebar-rail-campaigns">
                {railCampaigns.map(({ campaign, alerts, needs, callers }) => {
                  const calls = alerts + needs;
                  return (
                    <RailItem
                      key={campaign.id}
                      label={calls ? `${campaign.name}: ${calls} need${calls === 1 ? "s" : ""} you` : campaign.name}
                      count={calls}
                      selected={campaign.id === activeCampaignId}
                      onClick={() => openFromRail(campaign.id, callers)}
                    >
                      {campaign.icon ? (
                        <CampaignIcon icon={campaign.icon} />
                      ) : (
                        <span className="campaign-initials">{initials(campaign.name)}</span>
                      )}
                    </RailItem>
                  );
                })}
              </div>
            )}
          </div>
        )}
        <aside className="sidebar" hidden={sidebar.collapsed} style={{ flexBasis: sidebar.width }}>
          <div className="sidebar-header">
            <img src={favicon} className="brand-icon" alt="Besiege" />
            <p className="tab-helptext">{TAB_HELPTEXT[tab]}</p>
            <button
              className="sidebar-toggle"
              aria-label="Collapse sidebar"
              title="Collapse sidebar (Ctrl/Cmd+B)"
              onClick={sidebar.toggle}
            >
              <PanelLeftClose size={16} />
            </button>
          </div>
          <nav className="tabs">
            {(["campaigns", "live", "rules"] as Tab[]).map((t) => (
              <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
                {TAB_LABEL[t]}
              </button>
            ))}
          </nav>
          {/* Pinned above .sidebar-content (not inside it) so switching
              campaigns never requires scrolling back up first. */}
          {tab !== "rules" && campaigns.length > 0 && (
            <div className="campaign-tabs-pinned">
              <CampaignPicker
                campaigns={campaigns}
                sessions={sessions}
                selectedId={activeCampaignId}
                onSelect={setActiveCampaignId}
              />
            </div>
          )}
          <div className="sidebar-content" hidden={overseerExpanded && overseer.data !== null}>
            {tab === "campaigns" && (
              <CampaignsPanel
                activeCampaignId={activeCampaignId}
                campaigns={campaigns}
                showArchived={showArchived}
                setShowArchived={setShowArchived}
                reloadCampaigns={reloadCampaigns}
              />
            )}
            {tab === "live" && (
              <LivePanel
                activeCampaignId={activeCampaignId}
                onJump={jumpToSession}
                titles={titles}
                activityById={activityById}
              />
            )}
            {tab === "rules" && <RulesPanel />}
          </div>
          {(alerts.length > 0 || !overseer.data) && (
            <InboxPanel
              ref={inboxRef}
              title={overseer.data ? "Besiege alerts" : "Inbox"}
              notifications={alerts}
              onAck={inbox.ack}
              onJump={jumpToSession}
              titles={titles}
              hint={overseer.data ? null : overseer.error}
            />
          )}
          {overseer.data && (
            <OverseerPanel
              overseer={overseer}
              visible={!sidebar.collapsed}
              expanded={overseerExpanded}
              onToggleExpanded={() => setOverseerExpanded((e) => !e)}
              focusSignal={focusOverseer}
              onJump={jumpToSession}
            />
          )}
          <div className="sidebar-footer">
            <StatusPanel />
          </div>
        </aside>
        {!sidebar.collapsed && (
          <div
            className="sidebar-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={SIDEBAR_MAX_WIDTH}
            aria-valuenow={sidebar.width}
            tabIndex={0}
            onPointerDown={sidebar.onResizePointerDown}
            onKeyDown={sidebar.onResizeKeyDown}
            onDoubleClick={sidebar.resetWidth}
          />
        )}
        <main className="main">
          <TerminalsMain
            campaignId={activeCampaignId}
            focusRequest={focusRequest}
            onFocusHandled={() => setFocusRequest(null)}
            titles={titles}
            onTitleChange={onTitleChange}
            onActiveSessionChange={setActiveSessionId}
            activityById={activityById}
          />
        </main>
      </div>
    </div>
  );
}

// What in one campaign is waiting on the user, and the sessions to jump to for it.
function callsFrom(campaignId: number, needs: OverseerNeed[], alerts: Notification[], sessions: SessionOverview[]) {
  const ownNeeds = needs.filter((n) => n.campaignId === campaignId);
  const alerting = alerts.flatMap(
    (a) => sessions.find((s) => s.campaignId === campaignId && s.agentSessionId === a.sessionId)?.id ?? [],
  );
  const callers = [...new Set([...alerting, ...ownNeeds.flatMap((n) => n.sessionId ?? [])])];
  return { alerts: alerting.length, needs: ownNeeds.length, callers };
}

function initials(name: string): string {
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? ["?"];
  const letters = words.length > 1 ? words.slice(0, 2).map((w) => [...w][0]) : [...words[0]].slice(0, 2);
  return letters.join("").toUpperCase();
}

function RailItem({
  label,
  count,
  off,
  selected,
  onClick,
  children,
}: {
  label: string;
  count: number;
  off?: boolean;
  selected?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      className={`sidebar-rail-item ${off ? "off" : ""} ${selected ? "selected" : ""}`}
      aria-label={label}
      aria-current={selected || undefined}
      title={label}
      onClick={onClick}
    >
      {children}
      {count > 0 && <span className="rail-badge">{count > 99 ? "99+" : count}</span>}
    </button>
  );
}

const SIDEBAR_WIDTH_KEY = "besiege.sidebar.width";
const SIDEBAR_COLLAPSED_KEY = "besiege.sidebar.collapsed";
const SIDEBAR_DEFAULT_WIDTH = 352;
const SIDEBAR_MIN_WIDTH = 240;
const SIDEBAR_MAX_WIDTH = 720;
const SIDEBAR_KEY_STEP = 16;

const clampSidebarWidth = (w: number) =>
  Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(w)));

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Persistence is a convenience; a blocked store must not break the layout.
  }
}

function useSidebarLayout() {
  const [width, setWidth] = useState(() => {
    const stored = Number(readStored(SIDEBAR_WIDTH_KEY));
    return Number.isFinite(stored) && stored > 0 ? clampSidebarWidth(stored) : SIDEBAR_DEFAULT_WIDTH;
  });
  const [collapsed, setCollapsed] = useState(() => readStored(SIDEBAR_COLLAPSED_KEY) === "1");
  const [dragging, setDragging] = useState(false);

  useEffect(() => writeStored(SIDEBAR_WIDTH_KEY, String(width)), [width]);
  useEffect(() => writeStored(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0"), [collapsed]);

  const toggle = useCallback(() => setCollapsed((c) => !c), []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        toggle();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [toggle]);

  const onResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = width;
    setDragging(true);
    const onMove = (ev: PointerEvent) => setWidth(clampSidebarWidth(startWidth + ev.clientX - startX));
    const onEnd = () => {
      setDragging(false);
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onEnd);
      handle.removeEventListener("pointercancel", onEnd);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onEnd);
    handle.addEventListener("pointercancel", onEnd);
  };

  const onResizeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft") setWidth((w) => clampSidebarWidth(w - SIDEBAR_KEY_STEP));
    else if (e.key === "ArrowRight") setWidth((w) => clampSidebarWidth(w + SIDEBAR_KEY_STEP));
    else return;
    e.preventDefault();
  };

  return {
    width,
    collapsed,
    dragging,
    toggle,
    resetWidth: () => setWidth(SIDEBAR_DEFAULT_WIDTH),
    onResizePointerDown,
    onResizeKeyDown,
  };
}

// ── Title bar ─────────────────────────────────────────────────────────────────

const PALETTE_KEY = navigator.userAgent.includes("Mac") ? "⌘K" : "Ctrl K";

function TitleBar({
  chrome,
  campaigns,
  activeCampaignId,
  onSelectCampaign,
  sessions,
  onOpenPalette,
  onJump,
}: {
  // False in a browser, which supplies its own window controls.
  chrome: boolean;
  campaigns: Campaign[];
  activeCampaignId: number | null;
  onSelectCampaign: (id: number) => void;
  sessions: SessionOverview[];
  onOpenPalette: () => void;
  onJump: (campaignId: number, terminalId: number) => void;
}) {
  const working = sessions.filter((s) => s.activity === "working").length;
  const waiting = sessions.filter((s) => s.activity === "waiting");

  return (
    <div className="title-bar">
      <CampaignStepper campaigns={campaigns} selectedId={activeCampaignId} onSelect={onSelectCampaign} />
      <button className="title-bar-search" title="Command palette (Ctrl/Cmd+Shift+P)" onClick={onOpenPalette}>
        <Search size={13} />
        <span>Jump to…</span>
        <kbd>{PALETTE_KEY}</kbd>
      </button>
      <div className="title-bar-end">
        {working > 0 && (
          <span className="title-bar-count">
            <ActivityDot activity="working" /> {working} working
          </span>
        )}
        {waiting.length > 0 && (
          <button
            className="title-bar-count title-bar-waiting"
            title="Go to the first waiting agent"
            onClick={() => onJump(waiting[0].campaignId, waiting[0].id)}
          >
            <ActivityDot activity="waiting" /> {waiting.length} waiting
          </button>
        )}
        {chrome && <WindowControls />}
      </div>
    </div>
  );
}

function CampaignStepper({
  campaigns,
  selectedId,
  onSelect,
}: {
  campaigns: Campaign[];
  selectedId: number | null;
  onSelect: (id: number) => void;
}) {
  const index = campaigns.findIndex((c) => c.id === selectedId);
  const current = campaigns[index];
  const name = current?.name ?? "Besiege";
  const label = (
    <span className="title-bar-label" title={name} aria-live="polite">
      {current?.icon && <CampaignIcon icon={current.icon} />} {name}
    </span>
  );
  if (campaigns.length < 2) return label;

  // A jump can land on a campaign that isn't listed (archived); step in from the ends.
  const previous = campaigns.at(index === -1 ? -1 : index - 1)!;
  const next = campaigns[(index + 1) % campaigns.length];

  return (
    <div className="campaign-stepper" role="group" aria-label="Switch campaign">
      <button
        aria-label={`Previous campaign: ${previous.name}`}
        title={`Previous: ${previous.name}`}
        onClick={() => onSelect(previous.id)}
      >
        <ChevronLeft size={14} />
      </button>
      {label}
      <button
        aria-label={`Next campaign: ${next.name}`}
        title={`Next: ${next.name}`}
        onClick={() => onSelect(next.id)}
      >
        <ChevronRight size={14} />
      </button>
    </div>
  );
}

function WindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    window.api.isWindowMaximized().then(setMaximized);
    return window.api.onWindowMaximizeChanged(setMaximized);
  }, []);

  return (
    <div className="title-bar-controls">
      <button
        className="title-bar-btn"
        aria-label="Minimize"
        onClick={() => window.api.minimizeWindow()}
      >
        <Minus size={14} />
      </button>
      <button
        className="title-bar-btn"
        aria-label={maximized ? "Restore" : "Maximize"}
        onClick={() => window.api.toggleMaximizeWindow()}
      >
        {maximized ? <Copy size={13} /> : <Square size={12} />}
      </button>
      <button
        className="title-bar-btn title-bar-btn-close"
        aria-label="Close"
        onClick={() => window.api.closeWindow()}
      >
        <X size={14} />
      </button>
    </div>
  );
}

// ── Status ────────────────────────────────────────────────────────────────────

function StatusPanel() {
  const [result, setResult] = useState<DaemonResult<DaemonHealth> | null>(null);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      const next = await window.api.getDaemonHealth();
      if (!cancelled) setResult(next);
    };
    poll();
    const id = setInterval(poll, POLL_FAST);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  if (result === null) return <p className="status status-pending">Checking daemon…</p>;
  if (!result.ok) return <p className="status status-down">Daemon unreachable — {result.error}</p>;

  return (
    <p className="status status-up" title={`Startups recorded: ${result.result.db.startupCount}`}>
      Daemon connected — pid {result.result.pid}, up {result.result.uptimeSeconds}s
    </p>
  );
}

function elapsed(iso: string) {
  const ms = Date.now() - new Date(iso).getTime();
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// ── PR board ──────────────────────────────────────────────────────────────────

// Rows/cols ordered most- to least-urgent — CI unknown (no checks
// configured at all) counts as "running" here: neither is confirmed safe,
// and the distinction isn't worth a 4th row on this board.
interface Bucket {
  key: string;
  label: string;
  icon: LucideIcon;
  match: (p: PrGridRow) => boolean;
}

const CI_BUCKETS: Bucket[] = [
  { key: "failing", label: "CI failing", icon: CircleX, match: (p) => p.ciStatus === "failing" },
  { key: "running", label: "CI running", icon: CircleDashed, match: (p) => p.ciStatus === "running" || p.ciStatus === "unknown" },
  { key: "passing", label: "CI green", icon: CircleCheck, match: (p) => p.ciStatus === "passing" },
];

const REVIEW_BUCKETS: Bucket[] = [
  { key: "changes-requested", label: "Changes requested", icon: MessageSquareWarning, match: (p) => p.reviewState === "changes-requested" },
  { key: "missing", label: "Missing review", icon: Eye, match: (p) => p.reviewState === "missing" },
  { key: "approved", label: "Approved", icon: BadgeCheck, match: (p) => p.reviewState === "approved" },
];

// A campaign typically branches identically across every repo it touches —
// grouping by that branch name is what lets "40 PRs, same branch" collapse
// into one line instead of 40.
function groupByBranch(prs: PrGridRow[]): { branch: string; prs: PrGridRow[] }[] {
  const map = new Map<string, PrGridRow[]>();
  for (const p of prs) {
    const key = p.branchName ?? "(branch unknown)";
    const list = map.get(key);
    if (list) list.push(p);
    else map.set(key, [p]);
  }
  return Array.from(map, ([branch, groupPrs]) => ({ branch, prs: groupPrs })).sort(
    (a, b) => b.prs.length - a.prs.length || a.branch.localeCompare(b.branch),
  );
}

function cellTone(ciKey: string, reviewKey: string): "danger" | "warning" | "success" | "neutral" {
  if (ciKey === "failing") return "danger";
  if (reviewKey === "changes-requested") return "warning";
  if (ciKey === "passing" && reviewKey === "approved") return "success";
  return "neutral";
}

function CampaignProgress({ prs }: { prs: PrGridRow[] }) {
  // Closed without merging: neither progress nor work left to do.
  const counted = prs.filter((p) => p.lifecycle !== "closed");
  if (counted.length === 0) return null;
  const merged = counted.filter((p) => p.lifecycle === "merged").length;
  const open = counted.filter((p) => p.lifecycle !== "merged");
  const blocked = open.filter((p) => p.ciStatus === "failing" || p.reviewState === "changes-requested").length;
  const ready = open.filter((p) => p.ciStatus === "passing" && p.reviewState === "approved").length;
  const segments = [
    { key: "merged", count: merged },
    { key: "ready", count: ready },
    { key: "in progress", count: open.length - ready - blocked },
    { key: "blocked", count: blocked },
  ].filter((s) => s.count > 0);

  return (
    <div className="campaign-progress">
      <div className="campaign-progress-bar" aria-hidden="true">
        {segments.map((s) => (
          <span key={s.key} className={`progress-${s.key.replace(" ", "-")}`} style={{ flexGrow: s.count }} />
        ))}
      </div>
      <div className="campaign-progress-legend">
        {segments.map((s) => (
          <span key={s.key}>
            <i className={`progress-${s.key.replace(" ", "-")}`} />
            {s.count} {s.key}
          </span>
        ))}
      </div>
    </div>
  );
}

// A branch×CI×review breakdown of every PR in the campaign — branch is the
// outermost grouping because a campaign typically pushes the same branch
// name across every repo it touches, so "this branch is still failing CI"
// is the operator's real unit of attention, not an isolated PR. Branches
// start collapsed so the board opens as a scannable list of names instead
// of a wall of PRs. Within an expanded branch, every review cell starts
// expanded except the fully "safe" one (green + approved): that's the
// "good to go" pile the operator explicitly doesn't need to look at, so it
// collapses to a count.
function PrBoard({
  prs,
  onDeleted,
  syncStartedAt,
}: {
  prs: PrGridRow[];
  onDeleted: (id: number) => void;
  syncStartedAt: number | null;
}) {
  const [collapsedCells, setCollapsedCells] = useState<Set<string>>(new Set(["passing|approved"]));
  const [expandedBranches, setExpandedBranches] = useState<Set<string>>(new Set());

  const handleDelete = async (id: number) => {
    const res = await window.api.deletePr(id);
    if (res.ok) onDeleted(id);
  };

  // Merged/closed PRs stop being synced (github.ts treats them as terminal),
  // so their ci_status/review_state are frozen at whatever they were on the
  // last sync before merge — e.g. a PR merged while a non-required check was
  // still running stays "CI running" forever otherwise. This board is a
  // triage view of what's still actionable, so terminal PRs don't belong.
  const active = prs.filter((p) => p.lifecycle !== "merged" && p.lifecycle !== "closed");

  const toggleCell = (key: string) =>
    setCollapsedCells((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const toggleBranch = (branch: string) =>
    setExpandedBranches((prev) => {
      const next = new Set(prev);
      if (next.has(branch)) next.delete(branch);
      else next.add(branch);
      return next;
    });

  return (
    <div className="pr-board">
      {active.length === 0 && <p className="status status-pending">No open PRs need attention.</p>}
      {groupByBranch(active).map((g) => {
        const branchExpanded = expandedBranches.has(g.branch);
        return (
          <div key={g.branch} className="pr-board-row">
            <button className="pr-board-branch-header" aria-expanded={branchExpanded} onClick={() => toggleBranch(g.branch)}>
              <span className="pr-board-branch-name">
                <ChevronRight size={13} className={`chevron ${branchExpanded ? "open" : ""}`} />
                <code title={g.branch}>{g.branch}</code>
              </span>
              <span className="pr-board-count">{g.prs.length}</span>
            </button>
            <Collapse open={branchExpanded}>
              <div className="pr-board pr-board-nested">
                {CI_BUCKETS.map((ci) => {
                  const ciPrs = g.prs.filter(ci.match);
                  if (ciPrs.length === 0) return null;
                  return (
                    <div key={ci.key}>
                      <h3 className={`pr-board-row-title ci-${ci.key}`}>
                        <ci.icon size={13} />
                        {ci.label} <span className="pr-board-count">{ciPrs.length}</span>
                      </h3>
                      <div className="pr-board-row-cells">
                        {REVIEW_BUCKETS.map((rv) => {
                          const cellPrs = ciPrs.filter(rv.match);
                          if (cellPrs.length === 0) return null;
                          const cellKey = `${ci.key}|${rv.key}`;
                          const expanded = !collapsedCells.has(cellKey);
                          const openablePrs = cellPrs.filter((p) => p.githubPrNumber != null);
                          return (
                            <div
                              key={rv.key}
                              className={`pr-board-cell pr-board-cell-${cellTone(ci.key, rv.key)}`}
                            >
                              <div className="pr-board-cell-header-row">
                                <button
                                  className="pr-board-cell-header"
                                  aria-expanded={expanded}
                                  onClick={() => toggleCell(cellKey)}
                                >
                                  <span className="pr-board-cell-label">
                                    <ChevronRight size={13} className={`chevron ${expanded ? "open" : ""}`} />
                                    <rv.icon size={13} />
                                    {rv.label}
                                  </span>
                                  <span className="pr-board-count">{cellPrs.length}</span>
                                </button>
                                {openablePrs.length > 0 && (
                                  <button
                                    className="pr-board-cell-open-all"
                                    title={`Open all ${openablePrs.length} in browser`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      for (const p of openablePrs) {
                                        void window.api.openExternal(
                                          `https://github.com/${p.repoName}/pull/${p.githubPrNumber}`,
                                        );
                                      }
                                    }}
                                  >
                                    Open all
                                  </button>
                                )}
                              </div>
                              <Collapse open={expanded}>
                                <ul className="pr-board-repo-list">
                                  {cellPrs.map((p) => {
                                    const isStale =
                                      syncStartedAt !== null &&
                                      p.syncedAt !== null &&
                                      new Date(p.syncedAt).getTime() < syncStartedAt;
                                    return (
                                      <li key={p.id} className="pr-board-pr-row">
                                        <span className="pr-board-pr-row-status">
                                          {isStale && <RefreshCw size={12} className="pr-board-pr-row-spin" />}
                                        </span>
                                        <span className="pr-board-pr-row-main">
                                          {p.githubPrNumber != null ? (
                                            <a
                                              className="pr-board-pr-link"
                                              href={`https://github.com/${p.repoName}/pull/${p.githubPrNumber}`}
                                              target="_blank"
                                              rel="noreferrer"
                                              onClick={(e) => e.stopPropagation()}
                                            >
                                              {p.repoName}
                                              <span className="pr-board-pr-number"> #{p.githubPrNumber}</span>
                                            </a>
                                          ) : (
                                            p.repoName
                                          )}
                                          {p.pendingTasksCount > 0 && (
                                            <span className="pending-badge"> +{p.pendingTasksCount} pending</span>
                                          )}
                                        </span>
                                        <button
                                          className="pr-board-pr-delete"
                                          title="Stop tracking this PR"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            handleDelete(p.id);
                                          }}
                                        >
                                          <X size={12} />
                                        </button>
                                      </li>
                                    );
                                  })}
                                </ul>
                              </Collapse>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </Collapse>
          </div>
        );
      })}
    </div>
  );
}

// Notebook-tab campaign switcher, pinned above the sidebar's scrollable
// content (see App's render) so it stays visible across scroll position and
// is shared by whichever tab is acting on the selected campaign.
function CampaignPicker({
  campaigns,
  sessions,
  selectedId,
  onSelect,
}: {
  campaigns: Campaign[];
  sessions: SessionOverview[];
  selectedId: number | null;
  onSelect: (id: number) => void;
}) {
  // Idle is the resting state; marking it on every campaign would be noise.
  const busiest = (campaignId: number) => {
    const activity = mostUrgent(sessions.filter((s) => s.campaignId === campaignId).map((s) => s.activity));
    return activity === "idle" ? undefined : activity;
  };

  return (
    <div className="campaign-tabs">
      {campaigns.map((c) => (
        <button
          key={c.id}
          className={`campaign-tab ${selectedId === c.id ? "selected" : ""}`}
          onClick={() => onSelect(c.id)}
        >
          <ActivityDot activity={busiest(c.id)} />
          {c.icon && <CampaignIcon icon={c.icon} />}
          {c.name}
        </button>
      ))}
    </div>
  );
}

const ICON_SUGGESTIONS = ["🏰", "🚀", "🛡️", "⚔️", "🔥", "🧪", "🐛", "📦", "🌍", "💳", "📅", "📣", "🔒", "🎨", "📊", "🧹"];

const ICON_PIXELS = 64;

async function toIcon(file: File): Promise<string> {
  const image = await createImageBitmap(file);
  const scale = Math.min(ICON_PIXELS / image.width, ICON_PIXELS / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = ICON_PIXELS;
  const context = canvas.getContext("2d")!;
  context.imageSmoothingQuality = "high";
  context.drawImage(image, (ICON_PIXELS - width) / 2, (ICON_PIXELS - height) / 2, width, height);
  image.close();
  return canvas.toDataURL("image/png");
}

function CampaignIconForm({ campaign, onSaved }: { campaign: Campaign; onSaved: () => void }) {
  const [icon, setIcon] = useState(campaign.icon?.startsWith("data:") ? "" : (campaign.icon ?? ""));
  const fileInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);

  const save = async (value: string | null) => {
    const res = await window.api.updateCampaign(campaign.id, { icon: value });
    if (res.ok) onSaved();
    else setError(res.error);
  };

  const saveImage = async (file: File) => {
    const image = await toIcon(file).catch(() => null);
    if (image) await save(image);
    else setError(`Couldn't read ${file.name} as an image`);
  };

  return (
    <form
      className="campaign-icon-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save(icon.trim());
      }}
    >
      <div className="campaign-icon-suggestions">
        {ICON_SUGGESTIONS.map((s) => (
          <button key={s} type="button" aria-label={`Use ${s}`} onClick={() => void save(s)}>
            {s}
          </button>
        ))}
      </div>
      <div className="campaign-icon-custom">
        <input
          aria-label="Custom icon"
          placeholder="Any emoji or two letters"
          value={icon}
          onChange={(e) => setIcon(e.target.value)}
        />
        <button type="submit" disabled={!icon.trim()}>
          Save
        </button>
        <button type="button" onClick={() => fileInput.current?.click()}>
          Image…
        </button>
        <input
          ref={fileInput}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void saveImage(file);
          }}
        />
        {campaign.icon && (
          <button type="button" onClick={() => void save(null)}>
            Remove
          </button>
        )}
      </div>
      {error && <p className="status status-down">{error}</p>}
    </form>
  );
}

function NewCampaignForm({ onCreated }: { onCreated: (c: Campaign) => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [defaultDir, setDefaultDir] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setCreating(true);
    const res = await window.api.createCampaign(name, description || undefined, defaultDir.trim() || undefined);
    setCreating(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setName("");
    setDescription("");
    setDefaultDir("");
    onCreated(res.result);
  };

  return (
    <form className="rule-form new-campaign-form" onSubmit={submit}>
      <input placeholder="Campaign name" value={name} onChange={(e) => setName(e.target.value)} />
      <textarea
        placeholder="Description (optional)"
        value={description}
        onChange={(e) => setDescription(e.target.value)}
      />
      <input
        placeholder="Default directory (optional)"
        value={defaultDir}
        onChange={(e) => setDefaultDir(e.target.value)}
      />
      {error && <p className="status status-down">{error}</p>}
      <button type="submit" disabled={creating || !name.trim()}>
        {creating ? "Creating…" : "Create campaign"}
      </button>
    </form>
  );
}

function CampaignsPanel({
  activeCampaignId,
  campaigns,
  showArchived,
  setShowArchived,
  reloadCampaigns,
}: {
  activeCampaignId: number | null;
  campaigns: Campaign[];
  showArchived: boolean;
  setShowArchived: (v: boolean) => void;
  reloadCampaigns: (selectId?: number) => void;
}) {
  const selectedId = activeCampaignId;
  const [steps, setSteps] = useState<CampaignStep[]>([]);
  const [prs, setPrs] = useState<PrGridRow[]>([]);
  const [repos, setRepos] = useState<CampaignRepo[]>([]);
  const [galleries, setGalleries] = useState<Gallery[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncStartedAt, setSyncStartedAt] = useState<number | null>(null);
  const [showNewForm, setShowNewForm] = useState(false);
  const [editingIcon, setEditingIcon] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const handleCreated = (c: Campaign) => {
    setShowNewForm(false);
    reloadCampaigns(c.id);
  };

  useEffect(() => {
    setDeleteError(null);
    if (selectedId === null) return;
    let cancelled = false;

    const load = async () => {
      const [stepsRes, prsRes, reposRes, galleriesRes] = await Promise.all([
        window.api.listSteps(selectedId),
        window.api.listCampaignPrs(selectedId, false),
        window.api.listRepos(selectedId),
        window.api.listGalleries(selectedId),
      ]);
      if (cancelled) return;
      if (stepsRes.ok) setSteps(stepsRes.result);
      if (prsRes.ok) setPrs(prsRes.result);
      if (reposRes.ok) setRepos(reposRes.result);
      setGalleries(galleriesRes.ok ? galleriesRes.result : []);
    };

    load();
    const id = setInterval(load, POLL_GRID);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [selectedId]);

  const handleSync = async () => {
    if (selectedId === null) return;
    setSyncing(true);
    const startTime = Date.now();
    setSyncStartedAt(startTime);
    await window.api.syncCampaign(selectedId);
    setTimeout(() => setSyncing(false), 1500);
    // Safety net: if some PRs never update (silent network error, etc.),
    // don't leave their spinners running forever.
    setTimeout(() => setSyncStartedAt((prev) => (prev === startTime ? null : prev)), 60_000);
  };

  useEffect(() => {
    if (syncStartedAt === null) return;
    // Only wait for PRs that had a syncedAt before — those without one have
    // never been synced and syncCampaign may legitimately skip them (no
    // github_node_id yet), so they must not block the spinner from clearing.
    const allCaughtUp = prs.every(
      (p) => p.syncedAt === null || new Date(p.syncedAt).getTime() >= syncStartedAt,
    );
    if (allCaughtUp) setSyncStartedAt(null);
  }, [prs, syncStartedAt]);

  const toggleRepoPinned = async (repo: CampaignRepo) => {
    if (selectedId === null) return;
    const res = await window.api.setRepoPinned(selectedId, repo.id, !repo.pinned);
    if (res.ok) setRepos((prev) => prev.map((r) => (r.id === repo.id ? res.result : r)));
  };

  const selectedCampaign = campaigns.find((c) => c.id === selectedId) ?? null;

  const handleArchiveToggle = async () => {
    if (!selectedCampaign) return;
    setArchiving(true);
    await (selectedCampaign.archivedAt
      ? window.api.unarchiveCampaign(selectedCampaign.id)
      : window.api.archiveCampaign(selectedCampaign.id));
    setArchiving(false);
    // Archiving the selected campaign (with the archived list hidden) drops
    // it out of the switcher entirely — reloadCampaigns falls back to
    // whatever's left rather than leaving the board pointed at a campaign no
    // longer listed.
    reloadCampaigns();
  };

  const handleDelete = async () => {
    if (!selectedCampaign) return;
    // Cascading and permanent (unlike archive) — everything under the
    // campaign (PRs, tasks, claims, terminal sessions) goes with it.
    if (
      !window.confirm(
        `Permanently delete "${selectedCampaign.name}" and everything under it (PRs, tasks, claims, terminal sessions)? This can't be undone.`,
      )
    ) {
      return;
    }
    setDeleting(true);
    setDeleteError(null);
    const res = await window.api.deleteCampaign(selectedCampaign.id);
    setDeleting(false);
    if (!res.ok) {
      setDeleteError(res.error);
      return;
    }
    reloadCampaigns();
  };

  if (campaigns.length === 0) {
    return (
      <div className="panel">
        <EmptyState title={showArchived ? "No campaigns yet" : "No active campaigns"}>
          Create one below to start laying siege.
        </EmptyState>
        <label className="show-archived-toggle">
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
          Show archived
        </label>
        <NewCampaignForm onCreated={handleCreated} />
      </div>
    );
  }

  return (
    <div className="panel">
      <label className="show-archived-toggle">
        <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
        Show archived
      </label>
      <div className="campaign-actions-row">
        <button title={syncing ? "Syncing…" : "Sync GitHub"} onClick={handleSync} disabled={syncing}>
          <RefreshCw size={15} className={syncing ? "pr-board-pr-row-spin" : ""} />
        </button>
        {selectedCampaign && (
          <button title={editingIcon ? "Cancel" : "Set icon"} onClick={() => setEditingIcon((v) => !v)}>
            <SmilePlus size={15} />
          </button>
        )}
        {selectedCampaign && (
          <button
            title={selectedCampaign.archivedAt ? "Unarchive" : "Archive"}
            onClick={handleArchiveToggle}
            disabled={archiving}
          >
            {selectedCampaign.archivedAt ? <ArchiveRestore size={15} /> : <Archive size={15} />}
          </button>
        )}
        {selectedCampaign && (
          <button
            className="danger-btn"
            title={deleting ? "Deleting…" : "Delete campaign"}
            onClick={handleDelete}
            disabled={deleting}
          >
            <Trash2 size={15} />
          </button>
        )}
        <button title={showNewForm ? "Cancel" : "New campaign"} onClick={() => setShowNewForm((v) => !v)}>
          {showNewForm ? <X size={15} /> : <Plus size={15} />}
        </button>
      </div>
      {deleteError && <p className="status status-down">Couldn't delete campaign: {deleteError}</p>}
      {editingIcon && selectedCampaign && (
        <CampaignIconForm
          key={selectedCampaign.id}
          campaign={selectedCampaign}
          onSaved={() => {
            setEditingIcon(false);
            reloadCampaigns();
          }}
        />
      )}
      {selectedCampaign?.archivedAt && (
        <p className="status status-pending">This campaign is archived (read-only from the switcher elsewhere).</p>
      )}

      {showNewForm && <NewCampaignForm onCreated={handleCreated} />}

      {repos.some((r) => r.pinned) && (
        <div className="pinned-repos">
          {repos
            .filter((r) => r.pinned)
            .map((r) => (
              <div key={r.id} className="pinned-repo-chip">
                <a
                  className="pinned-repo-link"
                  href={`https://github.com/${r.githubFullName}`}
                  target="_blank"
                  rel="noreferrer"
                  title={r.githubFullName}
                >
                  <ExternalLink size={13} />
                  {r.githubFullName.split("/").pop()}
                </a>
                <button className="pinned-repo-unpin" title="Unpin" onClick={() => toggleRepoPinned(r)}>
                  <PinOff size={13} />
                </button>
              </div>
            ))}
        </div>
      )}

      {galleries.length > 0 && (
        <div className="campaign-galleries">
          {galleries.map((g) => (
            <GalleryChip key={g.id} gallery={g} />
          ))}
        </div>
      )}

      {prs.length === 0 ? (
        <EmptyState title="No PRs registered yet">Agents add them here as they open them.</EmptyState>
      ) : (
        <>
          <CampaignProgress prs={prs} />
          <PrBoard
            prs={prs}
            onDeleted={(id) => setPrs((prev) => prev.filter((p) => p.id !== id))}
            syncStartedAt={syncStartedAt}
          />
        </>
      )}

      {selectedId !== null && <TasksPanel campaignId={selectedId} steps={steps} onStepsChange={setSteps} />}
    </div>
  );
}

// Human-authored task definitions per step — instructions applied to every PR
// in that step (agents can also self-serve this via the create_task MCP
// tool; this is the same underlying route, just from the GUI side).
function TasksPanel({
  campaignId,
  steps,
  onStepsChange,
}: {
  campaignId: number;
  steps: CampaignStep[];
  onStepsChange: (steps: CampaignStep[]) => void;
}) {
  const [selectedStepId, setSelectedStepId] = useState<number | null>(null);
  const [tasks, setTasks] = useState<TaskDefinition[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [context, setContext] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editName, setEditName] = useState("");
  const [editContext, setEditContext] = useState("");

  const [stepError, setStepError] = useState<string | null>(null);
  const [showStepForm, setShowStepForm] = useState(false);
  const [newStepName, setNewStepName] = useState("");
  const [editingStepId, setEditingStepId] = useState<number | null>(null);
  const [editStepName, setEditStepName] = useState("");

  useEffect(() => {
    setSelectedStepId((cur) => (cur !== null && steps.some((s) => s.id === cur) ? cur : (steps[0]?.id ?? null)));
  }, [steps]);

  const reloadSteps = async () => {
    const res = await window.api.listSteps(campaignId);
    if (res.ok) onStepsChange(res.result);
  };

  const addStep = async (e: React.FormEvent) => {
    e.preventDefault();
    setStepError(null);
    const res = await window.api.createStep(campaignId, newStepName);
    if (!res.ok) {
      setStepError(res.error);
      return;
    }
    setNewStepName("");
    setShowStepForm(false);
    reloadSteps();
  };

  const startEditStep = (step: CampaignStep) => {
    setEditingStepId(step.id);
    setEditStepName(step.name);
  };

  const cancelEditStep = () => setEditingStepId(null);

  const saveEditStep = async (e: React.FormEvent) => {
    e.preventDefault();
    if (editingStepId === null) return;
    setStepError(null);
    const res = await window.api.updateStep(campaignId, editingStepId, editStepName);
    if (!res.ok) {
      setStepError(res.error);
      return;
    }
    setEditingStepId(null);
    reloadSteps();
  };

  const removeStep = async (step: CampaignStep) => {
    if (
      !window.confirm(
        `Permanently delete step "${step.name}" and everything under it (tasks, PRs, claims)? This can't be undone.`,
      )
    ) {
      return;
    }
    setStepError(null);
    const res = await window.api.deleteStep(campaignId, step.id);
    if (!res.ok) {
      setStepError(res.error);
      return;
    }
    reloadSteps();
  };

  const reload = async (stepId: number) => {
    const res = await window.api.listTasks(campaignId, stepId);
    if (res.ok) setTasks(res.result);
  };

  useEffect(() => {
    if (selectedStepId !== null) reload(selectedStepId);
    else setTasks([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [campaignId, selectedStepId]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedStepId === null) return;
    setError(null);
    const res = await window.api.createTask(campaignId, selectedStepId, name, context);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setName("");
    setContext("");
    setShowForm(false);
    reload(selectedStepId);
  };

  const retire = async (taskId: number) => {
    if (selectedStepId === null) return;
    await window.api.retireTask(campaignId, selectedStepId, taskId);
    reload(selectedStepId);
  };

  const remove = async (taskId: number) => {
    if (selectedStepId === null) return;
    const res = await window.api.deleteTask(campaignId, selectedStepId, taskId);
    if (!res.ok) setError(res.error);
    reload(selectedStepId);
  };

  const startEdit = (task: TaskDefinition) => {
    setEditingId(task.id);
    setEditName(task.name);
    setEditContext(task.context);
  };

  const cancelEdit = () => setEditingId(null);

  const saveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedStepId === null || editingId === null) return;
    setError(null);
    const res = await window.api.updateTask(campaignId, selectedStepId, editingId, {
      name: editName,
      context: editContext,
    });
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setEditingId(null);
    reload(selectedStepId);
  };

  return (
    <div className="tasks-panel">
      <h2>Steps</h2>
      <div className="campaign-picker">
        {steps.map((s) =>
          editingStepId === s.id ? (
            <form key={s.id} className="step-edit-form" onSubmit={saveEditStep}>
              <input
                autoFocus
                value={editStepName}
                onChange={(e) => setEditStepName(e.target.value)}
              />
              <button type="submit" title="Save" className="step-icon-btn">
                Save
              </button>
              <button type="button" title="Cancel" className="step-icon-btn" onClick={cancelEditStep}>
                Cancel
              </button>
            </form>
          ) : (
            <div key={s.id} className="campaign-picker-pill">
              <button
                className={`campaign-picker-btn ${selectedStepId === s.id ? "selected" : ""}`}
                onClick={() => setSelectedStepId(s.id)}
              >
                {s.name}
              </button>
              <button className="step-icon-btn" title="Rename step" onClick={() => startEditStep(s)}>
                <Pencil size={12} />
              </button>
              <button className="step-icon-btn" title="Delete step" onClick={() => removeStep(s)}>
                <Trash2 size={12} />
              </button>
            </div>
          ),
        )}
        {showStepForm ? (
          <form className="step-edit-form" onSubmit={addStep}>
            <input
              autoFocus
              placeholder="step name"
              value={newStepName}
              onChange={(e) => setNewStepName(e.target.value)}
            />
            <button type="submit" className="step-icon-btn" disabled={!newStepName.trim()}>
              Add
            </button>
            <button
              type="button"
              className="step-icon-btn"
              onClick={() => {
                setShowStepForm(false);
                setNewStepName("");
              }}
            >
              Cancel
            </button>
          </form>
        ) : (
          <button className="campaign-picker-btn campaign-picker-add" title="Add step" onClick={() => setShowStepForm(true)}>
            <Plus size={13} />
          </button>
        )}
      </div>

      {stepError && <p className="status status-down">{stepError}</p>}

      {steps.length === 0 && <span className="empty-hint">No steps yet — add one to start creating tasks.</span>}

      {steps.length > 0 && (
        <>
          <h2>Tasks</h2>

          {error && <p className="status status-down">{error}</p>}

          <ul className="rule-list">
            {tasks.length === 0 && <span className="empty-hint">No tasks for this step yet.</span>}
            {tasks.map((t) =>
              editingId === t.id ? (
                <li key={t.id} className="rule-item">
                  <form className="rule-edit-form" onSubmit={saveEdit}>
                    <div className="rule-item-row">
                      <input value={editName} onChange={(e) => setEditName(e.target.value)} />
                      <div className="rule-item-actions">
                        <button type="submit">Save</button>
                        <button type="button" onClick={cancelEdit}>
                          Cancel
                        </button>
                      </div>
                    </div>
                    <textarea
                      className="rule-item-context rule-edit-context"
                      value={editContext}
                      onChange={(e) => setEditContext(e.target.value)}
                    />
                  </form>
                </li>
              ) : (
                <li key={t.id} className="rule-item">
                  <div className="rule-item-row">
                    <code>{t.name}</code>
                    <div className="rule-item-actions">
                      <button onClick={() => startEdit(t)}>Edit</button>
                      <button onClick={() => remove(t.id)}>Delete</button>
                      <button onClick={() => retire(t.id)}>Retire</button>
                    </div>
                  </div>
                  <span className="rule-item-context">{t.context}</span>
                </li>
              ),
            )}
          </ul>

          {showForm ? (
            <form className="rule-form" onSubmit={submit}>
              <input autoFocus placeholder="task name" value={name} onChange={(e) => setName(e.target.value)} />
              <textarea
                placeholder="instructions to apply to every PR in this step"
                value={context}
                onChange={(e) => setContext(e.target.value)}
              />
              <div className="rule-item-actions">
                <button type="submit" disabled={!name.trim() || !context.trim()}>
                  Add task
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowForm(false);
                    setName("");
                    setContext("");
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <button className="btn" onClick={() => setShowForm(true)}>
              Add task
            </button>
          )}
        </>
      )}
    </div>
  );
}

// ── Notifications (shared by the always-visible Inbox and the Live board) ──────

// A notification only carries the raw BESIEGE_SESSION_ID string of whoever
// raised it — this resolves that to the terminal session that owns it (if
// any), so the UI can show something meaningful instead of a bare id, and
// offer a way to jump straight to it. Cached across notifications, since the
// same session commonly raises more than one.
function useSessionLookup(sessionIds: string[]): Record<string, TerminalSession | null> {
  const [cache, setCache] = useState<Record<string, TerminalSession | null>>({});

  useEffect(() => {
    const missing = sessionIds.filter((id) => !(id in cache));
    for (const id of missing) {
      window.api.getTerminalByAgentSession(id).then((res) => {
        setCache((prev) => (id in prev ? prev : { ...prev, [id]: res.ok ? res.result : null }));
      });
    }
    // Re-run only when the *set* of ids changes, not when `cache` fills in —
    // otherwise every resolved id would immediately re-trigger this effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionIds.join(",")]);

  return cache;
}

// Message and meta/actions are deliberately separate rows — cramming a
// multi-line message next to a button in one flex row is what made this
// unreadable before. The whole tile is clickable (not just a small link)
// when it resolves to a session, per feedback that a tiny button was easy
// to miss.
function NotificationCard({
  notification,
  session,
  titles,
  onAck,
  onJump,
}: {
  notification: Notification;
  session: TerminalSession | null | undefined;
  titles: Record<number, string>;
  onAck: (id: number) => void;
  onJump: (campaignId: number, terminalId: number) => void;
}) {
  const title = session ? sessionTitle(session, titles) : null;
  const isSystem = notification.kind === "hooks-missing";

  return (
    <li
      className={`notification-card ${isSystem ? "notification-card-system" : ""} ${notification.acknowledgedAt ? "acked" : ""} ${session ? "clickable" : ""}`}
      onClick={session ? () => onJump(session.campaignId, session.id) : undefined}
    >
      {isSystem ? (
        <pre className="n-message n-message-system">{notification.message}</pre>
      ) : (
        <p className="n-message">{notification.message}</p>
      )}
      <div className="n-meta-row">
        <span className="n-meta">
          {title ?? notification.cwd ?? "unknown session"} · {elapsed(notification.createdAt)} ago
        </span>
        <div className="n-actions">
          {isSystem && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                void navigator.clipboard.writeText(notification.message).catch(() => {});
              }}
            >
              Copy
            </button>
          )}
          {!notification.acknowledgedAt && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onAck(notification.id);
              }}
            >
              Acknowledge
            </button>
          )}
        </div>
      </div>
    </li>
  );
}

// ── Fleet ─────────────────────────────────────────────────────────────────────

// The "Fleet" tab: one card per machine, with the agents running on it and
// the services it shares with the rest of the fleet. PR claims for the
// focused campaign stay underneath, since they're what ties an agent to the
// work it's doing. Notifications used to be duplicated here as "Waiting on
// you", but the always-visible Inbox covers that completely now.
function LivePanel({
  activeCampaignId,
  onJump,
  titles,
  activityById,
}: {
  activeCampaignId: number | null;
  onJump: (campaignId: number, terminalId: number) => void;
  titles: Record<number, string>;
  activityById: Record<number, Activity>;
}) {
  const selectedId = activeCampaignId;
  const [fleet, setFleet] = useState<FleetOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [claims, setClaims] = useState<ActiveClaim[]>([]);

  const reloadFleet = async () => {
    const res = await window.api.listFleet();
    if (res.ok) {
      setFleet(res.result);
      setError(null);
    } else {
      setError(res.error);
    }
  };

  useEffect(() => {
    let cancelled = false;

    const poll = async () => {
      const [fleetRes, claimsRes] = await Promise.all([
        window.api.listFleet(),
        selectedId === null ? null : window.api.listCampaignClaims(selectedId),
      ]);
      if (cancelled) return;
      if (fleetRes.ok) {
        setFleet(fleetRes.result);
        setError(null);
      } else {
        setError(fleetRes.error);
      }
      if (claimsRes?.ok) setClaims(claimsRes.result);
    };

    poll();
    const id = setInterval(poll, POLL_FAST);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [selectedId]);

  // A claim only carries the raw session_id string it was made with — this
  // is what makes a claim tile clickable/jumpable, same mechanism as Inbox.
  const sessionsForClaims = useSessionLookup(claims.map((c) => c.sessionId));

  const release = async (prId: number) => {
    await window.api.releaseClaim(prId);
    if (selectedId !== null) {
      const res = await window.api.listCampaignClaims(selectedId);
      if (res.ok) setClaims(res.result);
    }
  };

  const hostIds = fleet?.hosts.map((h) => h.hostId) ?? [];

  return (
    <div className="panel">
      {error && <p className="status status-down">{error}</p>}
      {fleet === null && !error && <p className="status status-pending">Loading…</p>}
      {fleet?.configError && <p className="status status-down">fleet.yaml: {fleet.configError}</p>}
      {fleet && fleet.hosts.length > 0 && <FleetMap fleet={fleet} activityById={activityById} onJump={onJump} />}
      {fleet?.hosts.map((host) => (
        <FleetHostCard
          key={host.hostId}
          host={host}
          controlPlane={host.hostId === fleet.controlPlane}
          hostIds={hostIds}
          titles={titles}
          activityById={activityById}
          onJump={onJump}
          onChanged={reloadFleet}
        />
      ))}
      {claims.length > 0 && (
        <>
          <h3 className="fleet-section-title">Claimed PRs</h3>
          <ul className="claim-list">
            {claims.map((c) => {
              const session = sessionsForClaims[c.sessionId];
              return (
                <li
                  key={`claim-${c.id}`}
                  className={`claim-card ${session ? "clickable" : ""}`}
                  onClick={session ? () => onJump(session.campaignId, session.id) : undefined}
                >
                  <div className="c-repo">{c.repoName}</div>
                  <div className="c-step">
                    {c.stepName ?? "no step"} · {c.lifecycle}
                  </div>
                  {c.note && <div className="c-note">{c.note}</div>}
                  <div className="c-agent-row">
                    <div className="c-agent">
                      {c.agentId} · {elapsed(c.claimedAt)} ago
                    </div>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        release(c.prId);
                      }}
                    >
                      Release
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

function hostLoad(stats: NonNullable<FleetHost["stats"]>) {
  const mem = Math.round(((stats.memTotalBytes - stats.memAvailableBytes) / stats.memTotalBytes) * 100);
  return `load ${stats.load1.toFixed(1)}/${stats.cpus} · mem ${mem}%`;
}

function FleetHostCard({
  host,
  controlPlane,
  hostIds,
  titles,
  activityById,
  onJump,
  onChanged,
}: {
  host: FleetHost;
  controlPlane: boolean;
  hostIds: string[];
  titles: Record<number, string>;
  activityById: Record<number, Activity>;
  onJump: (campaignId: number, terminalId: number) => void;
  onChanged: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [port, setPort] = useState("");
  const [localPort, setLocalPort] = useState("");
  // Machines left unticked; empty means "every other machine", which also
  // covers ones that join the fleet later.
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  const others = hostIds.filter((id) => id !== host.hostId);
  const chosen = others.filter((id) => !skipped.has(id));
  const portNumber = Number(port);
  const localPortNumber = Number(localPort);
  const valid =
    name.trim() !== "" &&
    Number.isInteger(portNumber) &&
    portNumber >= 1 &&
    portNumber <= 65535 &&
    (localPort === "" || (Number.isInteger(localPortNumber) && localPortNumber >= 1 && localPortNumber <= 65535)) &&
    chosen.length > 0;

  const run = async (call: () => Promise<DaemonResult<unknown>>) => {
    const res = await call();
    if (!res.ok) setError(res.error);
    onChanged();
    return res.ok;
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const ok = await run(() =>
      window.api.createFleetService({
        name: name.trim(),
        host_id: host.hostId,
        port: portNumber,
        expose_on: skipped.size === 0 ? null : chosen,
        local_port: localPort === "" ? null : localPortNumber,
      }),
    );
    if (!ok) return;
    setAdding(false);
    setName("");
    setPort("");
    setLocalPort("");
    setSkipped(new Set());
  };

  return (
    <div className="fleet-host">
      <div className="fleet-host-header">
        <span className="fleet-host-name">{host.hostId}</span>
        {controlPlane && <span className="fleet-badge">control plane</span>}
        <span
          className={`fleet-host-status ${host.status === "online" ? "status-up" : host.status === "offline" ? "status-down" : "status-pending"}`}
        >
          {host.status}
        </span>
      </div>
      {host.stats && host.status === "online" && <div className="fleet-host-stats">{hostLoad(host.stats)}</div>}

      <h3 className="fleet-section-title">Agents</h3>
      {host.agents.length === 0 ? (
        <p className="empty-hint">No agents running.</p>
      ) : (
        <ul className="claim-list">
          {host.agents.map((a) => (
            <li key={a.sessionId} className="claim-card clickable" onClick={() => onJump(a.campaignId, a.sessionId)}>
              <div className="c-repo">
                <ActivityDot activity={activityById[a.sessionId]} />
                {titles[a.sessionId] ?? a.label ?? a.adapter}
              </div>
              <div className="c-step">{a.cwd}</div>
              <div className="c-agent">
                {a.adapter} · {elapsed(a.createdAt)}
              </div>
            </li>
          ))}
        </ul>
      )}

      <h3 className="fleet-section-title">Shared from here</h3>
      {host.services.length === 0 && !adding && <p className="empty-hint">Nothing shared.</p>}
      <ul className="fleet-rows">
        {host.services.map((svc) => (
          <li key={svc.id} className={`fleet-row ${svc.enabled ? "" : "fleet-row-off"}`}>
            <div className="fleet-row-main">
              <span className="fleet-row-name">{svc.name}</span>
              <code>
                :{svc.port}
                {svc.localPort !== null && svc.localPort !== svc.port ? ` → :${svc.localPort}` : ""}
              </code>
            </div>
            <div className="fleet-row-sub">
              {svc.enabled ? "to" : "off · was to"} {svc.exposeOn === null ? "every other machine" : svc.exposeOn.join(", ")}
              {" · "}/s/{svc.slug}/
            </div>
            <div className="fleet-row-actions">
              <button onClick={() => run(() => window.api.setFleetServiceEnabled(svc.id, !svc.enabled))}>
                {svc.enabled ? "Disable" : "Enable"}
              </button>
              <button onClick={() => run(() => window.api.deleteFleetService(svc.id))}>Delete</button>
            </div>
          </li>
        ))}
      </ul>
      {adding ? (
        <form className="rule-form fleet-add-form" onSubmit={submit}>
          <input placeholder="name" value={name} onChange={(e) => setName(e.target.value)} />
          <div className="fleet-add-ports">
            <input
              placeholder="port on this machine"
              inputMode="numeric"
              value={port}
              onChange={(e) => setPort(e.target.value)}
            />
            <input
              placeholder={`port there (${port || "same"})`}
              inputMode="numeric"
              value={localPort}
              onChange={(e) => setLocalPort(e.target.value)}
            />
          </div>
          {others.length === 0 ? (
            <p className="empty-hint">No other machines in the fleet yet.</p>
          ) : (
            others.map((id) => (
              <label key={id} className="rule-besiege-only">
                <input
                  type="checkbox"
                  checked={!skipped.has(id)}
                  onChange={(e) => {
                    const next = new Set(skipped);
                    if (e.target.checked) next.delete(id);
                    else next.add(id);
                    setSkipped(next);
                  }}
                />
                Reachable from {id}
              </label>
            ))
          )}
          <div className="fleet-row-actions">
            <button type="submit" disabled={!valid}>
              Share
            </button>
            <button type="button" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button className="fleet-add-button" onClick={() => setAdding(true)}>
          <Plus size={12} /> Share a service
        </button>
      )}
      {error && <p className="status status-down">{error}</p>}

      {host.exposed.length > 0 && (
        <>
          <h3 className="fleet-section-title">Reachable here</h3>
          <ul className="fleet-rows">
            {host.exposed.map((x) => (
              <li key={x.serviceId} className="fleet-row">
                <div className="fleet-row-main">
                  <span className="fleet-row-name">{x.name}</span>
                  <code>localhost:{x.localPort}</code>
                </div>
                <div className="fleet-row-sub">
                  from {x.sourceHost} · /s/{x.slug}/ ·{" "}
                  <span className={x.state === "listening" ? "status-up" : x.state === "error" ? "status-down" : ""}>
                    {x.state}
                  </span>
                  {x.error && <span className="status-down"> · {x.error}</span>}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

// ── Config rules ──────────────────────────────────────────────────────────────

function RulesPanel() {
  const [rules, setRules] = useState<ConfigRule[] | null>(null);
  const [pattern, setPattern] = useState("");
  const [context, setContext] = useState("");
  const [besiegeOnly, setBesiegeOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editPattern, setEditPattern] = useState("");
  const [editContext, setEditContext] = useState("");
  const [editBesiegeOnly, setEditBesiegeOnly] = useState(false);

  const reload = async () => {
    const res = await window.api.listConfigRules();
    setRules(res.ok ? res.result : null);
    if (!res.ok) setError(res.error);
  };

  useEffect(() => {
    reload();
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const res = await window.api.createConfigRule(pattern, context, besiegeOnly);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setPattern("");
    setContext("");
    setBesiegeOnly(false);
    reload();
  };

  const remove = async (id: number) => {
    const res = await window.api.deleteConfigRule(id);
    if (!res.ok) setError(res.error);
    reload();
  };

  const startEdit = (rule: ConfigRule) => {
    setEditingId(rule.id);
    setEditPattern(rule.pattern);
    setEditContext(rule.context);
    setEditBesiegeOnly(rule.besiegeOnly);
  };

  const cancelEdit = () => setEditingId(null);

  const saveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (editingId === null) return;
    setError(null);
    const res = await window.api.updateConfigRule(editingId, {
      pattern: editPattern,
      context: editContext,
      besiege_only: editBesiegeOnly,
    });
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setEditingId(null);
    reload();
  };

  return (
    <div className="panel">
      <form className="rule-form" onSubmit={submit}>
        <input
          placeholder="pattern (e.g. * or **/app-shedul*)"
          value={pattern}
          onChange={(e) => setPattern(e.target.value)}
        />
        <textarea
          placeholder="context to inject"
          value={context}
          onChange={(e) => setContext(e.target.value)}
        />
        <label className="rule-besiege-only">
          <input
            type="checkbox"
            checked={besiegeOnly}
            onChange={(e) => setBesiegeOnly(e.target.checked)}
          />
          Besiege-only (skip this rule for sessions Besiege didn't dispatch)
        </label>
        <button type="submit">Add rule</button>
      </form>
      {error && <p className="status status-down">{error}</p>}
      {rules === null && <p className="status status-pending">Loading…</p>}
      {rules?.length === 0 && <p className="status status-pending">No rules yet.</p>}
      <ul className="rule-list">
        {rules?.map((rule) =>
          editingId === rule.id ? (
            <li key={rule.id} className="rule-item">
              <form className="rule-edit-form" onSubmit={saveEdit}>
                <div className="rule-item-row">
                  <input
                    className="rule-edit-pattern"
                    value={editPattern}
                    onChange={(e) => setEditPattern(e.target.value)}
                  />
                  <div className="rule-item-actions">
                    <button type="submit">Save</button>
                    <button type="button" onClick={cancelEdit}>
                      Cancel
                    </button>
                  </div>
                </div>
                <textarea
                  className="rule-item-context rule-edit-context"
                  value={editContext}
                  onChange={(e) => setEditContext(e.target.value)}
                />
                <label className="rule-besiege-only">
                  <input
                    type="checkbox"
                    checked={editBesiegeOnly}
                    onChange={(e) => setEditBesiegeOnly(e.target.checked)}
                  />
                  Besiege-only
                </label>
              </form>
            </li>
          ) : (
            <li key={rule.id} className="rule-item">
              <div className="rule-item-row">
                <code>{rule.pattern}</code>
                {rule.besiegeOnly && <span className="rule-besiege-only-badge">Besiege-only</span>}
                <div className="rule-item-actions">
                  <button onClick={() => startEdit(rule)}>Edit</button>
                  <button onClick={() => remove(rule.id)}>Delete</button>
                </div>
              </div>
              <span className="rule-item-context">{rule.context}</span>
            </li>
          ),
        )}
      </ul>
    </div>
  );
}

// ── Inbox ─────────────────────────────────────────────────────────────────────

// Focusing the session that raised a notification for this long auto-acks
// it — long enough that merely tabbing/cycling past a pane doesn't count,
// short enough that it doesn't feel like it's ignoring you.
const AUTO_ACK_DWELL_MS = 2000;

// `activeSessionId` is the terminal session of whichever pane is currently
// focused, if any — used to auto-ack a notification once its session has had
// the operator's attention for AUTO_ACK_DWELL_MS.
function useInbox(activeSessionId: number | null) {
  const [notifications, setNotifications] = useState<Notification[]>([]);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      const res = await window.api.listNotifications(true);
      if (!cancelled && res.ok) setNotifications(res.result);
    };
    poll();
    const id = setInterval(poll, POLL_FAST);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  const sessions = useSessionLookup(notifications.map((n) => n.sessionId));

  const ack = async (id: number) => {
    await window.api.acknowledgeNotification(id);
    const res = await window.api.listNotifications(true);
    if (res.ok) setNotifications(res.result);
  };

  // Only the notification's *id* drives the timer — not the notifications
  // array itself, which gets a new identity every POLL_FAST tick and would
  // otherwise restart the dwell before it ever completes.
  const autoAckId =
    activeSessionId === null
      ? null
      : (notifications.find((n) => !n.acknowledgedAt && sessions[n.sessionId]?.id === activeSessionId)?.id ?? null);

  useEffect(() => {
    if (autoAckId === null) return;
    const timer = setTimeout(() => void ack(autoAckId), AUTO_ACK_DWELL_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoAckId]);

  return { notifications, ack };
}

// Always visible below whichever sidebar tab is active — not a tab itself,
// so it can't be navigated away from and forgotten about. With Overseer
// running it only holds what Overseer doesn't list.
function InboxPanel({
  ref,
  title,
  notifications,
  onAck,
  onJump,
  titles,
  hint,
}: {
  ref: React.Ref<HTMLDivElement>;
  title: string;
  notifications: Notification[];
  onAck: (id: number) => void;
  onJump: (campaignId: number, terminalId: number) => void;
  titles: Record<number, string>;
  hint: string | null;
}) {
  const sessions = useSessionLookup(notifications.map((n) => n.sessionId));
  return (
    <div className="inbox-section" ref={ref}>
      <h2>{title}</h2>
      {hint && <p className="empty-hint">{hint}.</p>}
      {notifications.length === 0 ? (
        <p className="empty-hint">Nothing waiting on you.</p>
      ) : (
        <ul className="notification-list">
          {notifications.map((n) => (
            <NotificationCard
              key={n.id}
              notification={n}
              session={sessions[n.sessionId]}
              titles={titles}
              onAck={onAck}
              onJump={onJump}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

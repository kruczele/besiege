import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import { Check, Copy, FileText, GripVertical, LayoutGrid, PanelBottomOpen, PanelRightOpen, Plus, X } from "lucide-react";
import type {
  ActiveClaim,
  Activity,
  AgentAdapter,
  Campaign,
  Gallery,
  Task,
  PaneEditor,
  PaneNode,
  PaneNote,
  StatusUpdate,
  TerminalLayout,
  TerminalSession,
} from "../../shared/types.js";
import {
  appendLeaf,
  closePane,
  emptyTree,
  findLeaf,
  insertBeside,
  leavesInOrder,
  setPaneEditor,
  setPaneSession,
  setSizes,
  splitPane,
  type DropEdge,
} from "./pane-tree.js";
import FileBrowser from "./FileBrowser.js";
import { GalleryChip } from "./Gallery.js";
import { askToOpenLink } from "./LinkOverlay.js";
import { mostUrgent } from "./sessions.js";
import { MONO_FONT, terminalTheme } from "./theme.js";
import { ActivityDot, EmptyState } from "./ui.js";

const POLL_SESSIONS = 3000;

// Monaco is several MB; terminal-only sessions never load it.
const EditorView = lazy(() => import("./Editor.js"));

// Reserved so the shell/agent inside a pane never sees these keystrokes —
// TerminalView's attachCustomKeyEventHandler blocks them from reaching the
// pty, and this same window-level listener (added by TerminalsMain) acts on
// them instead.
type ShortcutAction = "split-right" | "split-down" | "cycle-next" | "cycle-prev";

function matchShortcut(e: KeyboardEvent): ShortcutAction | null {
  if (e.ctrlKey && e.shiftKey && !e.altKey) {
    if (e.key === "ArrowRight") return "split-right";
    if (e.key === "ArrowDown") return "split-down";
  }
  if (e.ctrlKey && e.altKey && !e.shiftKey) {
    if (e.key === "ArrowRight") return "cycle-next";
    if (e.key === "ArrowLeft") return "cycle-prev";
  }
  return null;
}

// xterm instances outlive their pane: switching campaigns (or tabs) unmounts
// every TerminalView, and rebuilding means a fresh Terminal plus a replay of
// the daemon's ~200KB ring buffer per pane. Parked instances stay subscribed
// to their stream, so reattaching is just moving a DOM node back in.
interface CachedTerminal {
  term: Terminal;
  fit: FitAddon;
  host: HTMLDivElement;
  webgl: WebglAddon | null;
  onTitle: (title: string) => void;
  teardown: () => void;
}

const terminalCache = new Map<number, CachedTerminal>();
// Parked instances only cost memory and a stream subscription, but sessions
// that are never shown again (other machine closed them, campaign deleted)
// would otherwise pile up — evict least recently parked past this cap.
const MAX_PARKED_TERMINALS = 24;
const parkedOrder: number[] = [];

function createCachedTerminal(id: number): CachedTerminal {
  const host = document.createElement("div");
  host.className = "terminal-host";

  const term = new Terminal({
    convertEol: true,
    fontSize: 13,
    // The default (courier) lacks block-element glyphs like ▀ ▄ (agy's logo),
    // so they fall back to a font with a different advance and misalign.
    fontFamily: MONO_FONT,
    theme: terminalTheme,
    // xterm's defaults, here and for plain URLs below, show a confirm() dialog
    // and open a blank window before navigating it, which Electron can't follow.
    linkHandler: { activate: askToOpenLink },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon(askToOpenLink));
  term.open(host);

  // Reserved pane-split/navigation combos must never reach the shell —
  // returning false here stops xterm from handling (and writing) them,
  // and the keydown event still bubbles to the window-level listener.
  // Ctrl+Shift+C is handled the same way, as an explicit copy shortcut
  // alongside the copy-on-select below (xterm has no clipboard integration
  // of its own — selecting text here otherwise does nothing).
  term.attachCustomKeyEventHandler((e) => {
    if (matchShortcut(e) !== null) return false;
    if (e.type === "keydown" && e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === "c") {
      const selection = term.getSelection();
      if (selection) void navigator.clipboard.writeText(selection).catch(() => {});
      return false;
    }
    return true;
  });
  // Copy-on-select, like most terminal emulators — no explicit action
  // needed, selecting text is enough.
  const selectionSub = term.onSelectionChange(() => {
    const selection = term.getSelection();
    if (selection) void navigator.clipboard.writeText(selection).catch(() => {});
  });

  let disposed = false;
  const dataSub = term.onData((data) => {
    window.api.writeTerminal(id, data);
  });

  const entry: CachedTerminal = { term, fit, host, webgl: null, onTitle: () => {}, teardown: () => {} };

  // Tabs rename themselves the way real terminal tabs do: shells and CLIs
  // (Claude Code included) set this via an OSC 0/2 title escape sequence.
  const titleSub = term.onTitleChange((title) => {
    if (title) entry.onTitle(title);
  });

  const unsubscribe = window.api.attachTerminal(
    id,
    (chunk) => {
      if (!disposed) term.write(chunk);
    },
    (exitCode) => {
      if (!disposed) {
        term.write(`\r\n\x1b[90m[process exited${exitCode !== null ? ` with code ${exitCode}` : ""}]\x1b[0m\r\n`);
      }
    },
  );
  window.api.openTerminalStream(id);

  entry.teardown = () => {
    disposed = true;
    releaseWebgl(entry);
    dataSub.dispose();
    titleSub.dispose();
    selectionSub.dispose();
    unsubscribe();
    window.api.closeTerminalStream(id);
    term.dispose();
  };
  return entry;
}

// The WebGL renderer draws block/box characters itself instead of via font
// glyphs. Only held while the terminal is on screen: Chromium caps live
// WebGL contexts per page (~16) and force-loses the oldest past that, and
// xterm's addon never calls loseContext on dispose, so contexts from
// unmounted panes would otherwise linger until GC and crowd out live ones.
function acquireWebgl(entry: CachedTerminal) {
  if (entry.webgl) return;
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => releaseWebgl(entry));
    entry.term.loadAddon(webgl);
    entry.webgl = webgl;
  } catch {}
}

function releaseWebgl(entry: CachedTerminal) {
  const webgl = entry.webgl;
  if (!webgl) return;
  entry.webgl = null;
  const canvases = [...entry.host.querySelectorAll("canvas")];
  webgl.dispose();
  for (const canvas of canvases) {
    canvas.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

function parkTerminal(id: number, entry: CachedTerminal) {
  releaseWebgl(entry);
  entry.host.remove();
  parkedOrder.push(id);
  while (parkedOrder.length > MAX_PARKED_TERMINALS) {
    const evict = parkedOrder.shift()!;
    terminalCache.get(evict)?.teardown();
    terminalCache.delete(evict);
  }
}

function unpark(id: number) {
  const i = parkedOrder.indexOf(id);
  if (i !== -1) parkedOrder.splice(i, 1);
}

// For sessions that are gone for good (pane closed): drops the cached
// instance and its stream instead of waiting for LRU eviction.
function disposeCachedTerminal(id: number) {
  unpark(id);
  terminalCache.get(id)?.teardown();
  terminalCache.delete(id);
}

export const liveTerminal = (id: number): Terminal | undefined => terminalCache.get(id)?.term;

export function TerminalView({ id, onTitle }: { id: number; onTitle: (title: string) => void }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const onTitleRef = useRef(onTitle);
  onTitleRef.current = onTitle;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let entry = terminalCache.get(id);
    if (!entry) {
      entry = createCachedTerminal(id);
      terminalCache.set(id, entry);
    }
    unpark(id);
    const mounted = entry;
    mounted.onTitle = (title) => onTitleRef.current(title);
    container.appendChild(mounted.host);
    acquireWebgl(mounted);

    // Also fires once on observe, covering the initial fit and any size
    // change that happened while parked.
    const resizeObserver = new ResizeObserver(() => {
      mounted.fit.fit();
      window.api.resizeTerminal(id, mounted.term.cols, mounted.term.rows);
    });
    resizeObserver.observe(container);

    // The PTY has one size, set by whichever viewer resized last. Coming back
    // to a pane takes it back from, say, a phone that opened the same session.
    const reclaimSize = () => window.api.resizeTerminal(id, mounted.term.cols, mounted.term.rows);
    mounted.host.addEventListener("focusin", reclaimSize);

    return () => {
      resizeObserver.disconnect();
      mounted.host.removeEventListener("focusin", reclaimSize);
      // A pane closed via handleClosePane has already been torn down.
      if (terminalCache.get(id) === mounted) parkTerminal(id, mounted);
    };
  }, [id]);

  return <div className="terminal-viewport" ref={containerRef} />;
}

const POLL_TASKS = 5000;

function TaskPicker({
  selected,
  onSelect,
  onOpenEditor,
}: {
  selected: string | null;
  onSelect: (slug: string | null) => void;
  onOpenEditor: (editor: PaneEditor) => void;
}) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const res = await window.api.listTasks();
      if (!cancelled && res.ok) setTasks(res.result);
    };
    void load();
    const timer = setInterval(() => void load(), POLL_TASKS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  const complete = async (task: Task) => {
    if (!window.confirm(`Mark "${task.title}" as done?`)) return;
    const res = await window.api.completeTask(task.slug);
    setError(res.ok ? null : res.error);
    if (!res.ok) return;
    setTasks((prev) => prev.filter((t) => t.slug !== task.slug));
    if (selected === task.slug) onSelect(null);
  };

  if (tasks.length === 0) return null;
  return (
    <div className="pane-launcher-tasks">
      <span className="pane-launcher-resume-hint">
        {selected ? "Now pick an agent to work on it:" : "Pick a task to start an agent on, or just launch one:"}
      </span>
      <ul>
        {tasks.map((t) => (
          <li key={t.slug} className={selected === t.slug ? "selected" : ""}>
            <button
              className="pane-launcher-task"
              aria-pressed={selected === t.slug}
              title={t.title}
              onClick={() => onSelect(selected === t.slug ? null : t.slug)}
            >
              <span>{t.title}</span>
              {t.inProgress && <em>in progress</em>}
            </button>
            <button title="Open the task file" onClick={() => onOpenEditor({ host: t.hostId, path: t.path })}>
              <FileText size={13} />
            </button>
            <button title="Mark as done" onClick={() => void complete(t)}>
              <Check size={13} />
            </button>
          </li>
        ))}
      </ul>
      {error && <p className="status status-down">{error}</p>}
    </div>
  );
}

// The button row shown inside an empty pane — direct one-click launch per
// agent instead of a dropdown + separate "go" step.
function PaneLauncher({
  adapters,
  hosts,
  defaultDir,
  onLaunch,
  onOpenEditor,
  resume,
}: {
  adapters: AgentAdapter[];
  // Online fleet machines to pick from; empty (no fleet) hides the picker.
  hosts: string[];
  // Pre-fills the editor's path prompt.
  defaultDir: string | null;
  onLaunch: (
    adapterName: string | undefined,
    yolo: boolean,
    extraArgs: string,
    host: string | undefined,
    taskSlug: string | undefined,
  ) => void;
  onOpenEditor: (editor: PaneEditor) => void;
  // Present when this pane's previous occupant exited but left behind a
  // resumable agent conversation (resume_flag + agent_session_id) — offers
  // continuing it instead of only falling back to a fresh shell/agent.
  resume?: { agentName: string; hostId: string | null; onResume: (host: string | undefined) => void };
}) {
  const [yolo, setYolo] = useState(false);
  const [extraArgs, setExtraArgs] = useState("");
  const [host, setHost] = useState("");
  const chosenHost = host || undefined;
  const [browsing, setBrowsing] = useState(false);
  const [task, setTask] = useState<string | null>(null);

  return (
    <div className="pane-launcher">
      {!resume && !browsing && <EmptyState title="Ready when you are" />}
      {resume && (
        <div className="pane-launcher-resume">
          <button className="pane-launcher-resume-btn" onClick={() => resume.onResume(chosenHost)}>
            Resume {resume.agentName}
            {resume.hostId && ` on ${chosenHost ?? resume.hostId}`}
          </button>
          <span className="pane-launcher-resume-hint">or start something new:</span>
        </div>
      )}
      {!browsing && <TaskPicker selected={task} onSelect={setTask} onOpenEditor={onOpenEditor} />}
      <div className="pane-launcher-options">
        {hosts.length > 1 && (
          <select
            className="pane-launcher-host"
            title="Machine to run on — Auto lets the fleet pick the least loaded"
            value={host}
            onChange={(e) => setHost(e.target.value)}
          >
            <option value="">Auto</option>
            {hosts.map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        )}
        <input
          className="pane-launcher-args"
          placeholder="extra args"
          value={extraArgs}
          onChange={(e) => setExtraArgs(e.target.value)}
        />
        <button
          type="button"
          className={`pane-launcher-yolo ${yolo ? "active" : ""}`}
          title="Apply each agent's yolo/skip-permissions flag to the next launch"
          onClick={() => setYolo((v) => !v)}
        >
          YOLO
        </button>
      </div>
      <div className="pane-launcher-buttons">
        <button
          disabled={task !== null}
          title={task !== null ? "A task needs an agent" : undefined}
          onClick={() => onLaunch(undefined, false, extraArgs, chosenHost, undefined)}
        >
          Shell
        </button>
        {adapters.map((a) => (
          <button
            key={a.name}
            disabled={task !== null && !a.promptArgs}
            title={task !== null && !a.promptArgs ? "Set promptArgs for this agent to start it on a task" : undefined}
            onClick={() => onLaunch(a.name, yolo, extraArgs, chosenHost, task ?? undefined)}
          >
            {a.name}
          </button>
        ))}
        <button onClick={() => setBrowsing(true)}>Editor</button>
      </div>
      {browsing && (
        <FileBrowser
          // "Auto" has no meaning for a file: it lives on a specific machine,
          // and with no pick that is the daemon this GUI talks to.
          host={chosenHost ?? null}
          startDir={defaultDir ?? "~"}
          onOpen={(path) => onOpenEditor({ host: chosenHost ?? null, path })}
          onCancel={() => setBrowsing(false)}
        />
      )}
    </div>
  );
}

// Short relative-age string ("3s", "5m", "2h 4m") — a local duplicate of
// App.tsx's elapsed(), kept separate rather than imported since App.tsx
// already imports this module (importing back would be circular).
export function relativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const STATUS_HISTORY_PER_PANE = 10;

function PrChip({ repo, number, url }: { repo: string; number: number; url: string }) {
  return (
    <a
      className="pr-chip"
      href={url}
      title={url}
      onClick={(e) => {
        e.preventDefault();
        void window.api.openExternal(url);
      }}
    >
      {repo.split("/").pop()}
      <span className="pr-chip-number">#{number}</span>
    </a>
  );
}

// The PRs from the agent's latest report plus any it has claimed (claim_pr),
// until they merge or close.
function openPrs(latest: StatusUpdate | undefined, claims: ActiveClaim[]) {
  const candidates = [
    ...(latest?.prs ?? []),
    ...claims.flatMap((c) =>
      c.githubPrNumber === null
        ? []
        : [
            {
              repo: c.repoName,
              number: c.githubPrNumber,
              url: `https://github.com/${c.repoName}/pull/${c.githubPrNumber}`,
              lifecycle: c.lifecycle,
            },
          ],
    ),
  ];
  const done = new Set(
    candidates.filter((p) => p.lifecycle === "merged" || p.lifecycle === "closed").map((p) => p.url),
  );
  return [...new Map(candidates.filter((p) => !done.has(p.url)).map((p) => [p.url, p])).values()];
}

// Agent-written "where things stand" summaries (report_status MCP tool, fed
// by the global edict). Scoped to the pane's own agent: the newest sits in a
// bar at the bottom of the pane, a few more behind the toggle, and its
// galleries and open PRs in a row below.
function PaneStatusBar({
  updates,
  claims,
  galleries,
}: {
  updates: StatusUpdate[];
  claims: ActiveClaim[];
  galleries: Gallery[];
}) {
  const [open, setOpen] = useState(false);
  const latest: StatusUpdate | undefined = updates[0];
  const older = updates.slice(1);
  const prs = openPrs(latest, claims);
  const hasLinks = prs.length > 0 || galleries.length > 0;
  if (!latest && !hasLinks) return null;

  return (
    <div className="status-bar">
      {open && older.length > 0 && (
        <ul className="status-bar-history">
          {older.map((u) => (
            <li key={u.id}>
              {u.summary}{" "}
              {(u.prs ?? []).map((pr) => (
                <PrChip key={pr.url} {...pr} />
              ))}{" "}
              <span className="status-bar-age">{relativeTime(u.createdAt)} ago</span>
            </li>
          ))}
        </ul>
      )}
      {latest && (
        <div className="status-bar-row">
          <span className="status-bar-summary" title={latest.summary}>
            {latest.summary}
          </span>
          <span className="status-bar-age">{relativeTime(latest.createdAt)} ago</span>
          {older.length > 0 && (
            <button className="status-bar-toggle" onClick={() => setOpen((o) => !o)}>
              {open ? "Hide earlier" : "Earlier"}
            </button>
          )}
        </div>
      )}
      {hasLinks && (
        <div
          className="status-bar-links"
          onWheel={(e) => {
            if (e.deltaX === 0) e.currentTarget.scrollLeft += e.deltaY;
          }}
        >
          {galleries.map((g) => (
            <GalleryChip key={g.id} gallery={g} />
          ))}
          {prs.map((pr) => (
            <PrChip key={pr.url} {...pr} />
          ))}
        </div>
      )}
    </div>
  );
}

// A panel pinned by the pin_note MCP tool — plain, pre-wrapped text (not
// rendered markdown) so it shows exactly what the agent sent, with no new
// rendering dependency.
function NotePane({ note }: { note: PaneNote }) {
  return (
    <div className="pane-note">
      <div className="pane-note-meta">pinned {relativeTime(note.createdAt)} ago</div>
      <pre className="pane-note-content">{note.content}</pre>
    </div>
  );
}

// Present only while layout editing is on; `dragPaneId` is null until a pane
// header is actually picked up.
interface PaneDnd {
  dragPaneId: string | null;
  onDragStart: (paneId: string) => void;
  onDragEnd: () => void;
  onDrop: (targetPaneId: string, edge: DropEdge) => void;
}

function edgeAt(e: React.DragEvent<HTMLElement>): DropEdge {
  const rect = e.currentTarget.getBoundingClientRect();
  const x = (e.clientX - rect.left) / rect.width;
  const y = (e.clientY - rect.top) / rect.height;
  const distances: [DropEdge, number][] = [
    ["left", x],
    ["right", 1 - x],
    ["top", y],
    ["bottom", 1 - y],
  ];
  return distances.reduce((best, d) => (d[1] < best[1] ? d : best))[0];
}

// Covers a pane while another pane is being dragged, so the terminal under it
// can't swallow the drop; the nearest edge to the cursor picks where it lands.
function PaneDropOverlay({ onDrop }: { onDrop: (edge: DropEdge) => void }) {
  const [edge, setEdge] = useState<DropEdge | null>(null);
  return (
    <div
      className="pane-drop-overlay"
      onDragOver={(e) => {
        e.preventDefault();
        setEdge(edgeAt(e));
      }}
      onDragLeave={() => setEdge(null)}
      onDrop={(e) => {
        e.preventDefault();
        onDrop(edgeAt(e));
        setEdge(null);
      }}
    >
      {edge && <div className={`pane-drop-zone pane-drop-zone-${edge}`} />}
    </div>
  );
}

// Recursively renders a PaneNode: a split becomes two flex children plus a
// draggable divider, a leaf becomes a live terminal pane, a pinned note
// panel, or (session null, note null) the launcher above.
function PaneView({
  node,
  sessions,
  titles,
  adapters,
  hosts,
  defaultDir,
  claimsBySessionId,
  statusBySessionId,
  galleries,
  activityById,
  activePaneId,
  dnd,
  onTitle,
  onActivate,
  onSplit,
  onClosePane,
  onLaunch,
  onOpenEditor,
  onResume,
  onSizesChange,
  onSizesCommit,
}: {
  node: PaneNode;
  sessions: TerminalSession[];
  titles: Record<number, string>;
  adapters: AgentAdapter[];
  hosts: string[];
  defaultDir: string | null;
  // Keyed by the agent's own session id (TerminalSession.agentSessionId,
  // what claim_pr attributes a claim to) — not the terminal id — so a pane
  // can look up its own agent's claims regardless of which terminal row
  // currently backs it (e.g. after a resume).
  claimsBySessionId: Record<string, ActiveClaim[]>;
  // Newest-first report_status updates, keyed the same way.
  statusBySessionId: Record<string, StatusUpdate[]>;
  galleries: Gallery[];
  // Keyed by terminal id. Empty when the daemon predates /terminal-sessions.
  activityById: Record<number, Activity>;
  activePaneId: string | null;
  dnd: PaneDnd | null;
  onTitle: (id: number, title: string) => void;
  onActivate: (paneId: string) => void;
  onSplit: (paneId: string, dir: "row" | "col") => void;
  onClosePane: (paneId: string, sessionId?: number) => void;
  onLaunch: (
    paneId: string,
    adapterName: string | undefined,
    yolo: boolean,
    extraArgs: string,
    host: string | undefined,
    taskSlug: string | undefined,
  ) => void;
  onOpenEditor: (paneId: string, editor: PaneEditor) => void;
  // A host other than the session's own moves it there.
  onResume: (paneId: string, session: TerminalSession, host?: string) => void;
  onSizesChange: (splitId: string, sizes: number[]) => void;
  onSizesCommit: (splitId: string, sizes: number[]) => void;
}) {
  if (node.type === "split") {
    return (
      <PaneSplitView
        node={node}
        sessions={sessions}
        titles={titles}
        adapters={adapters}
        hosts={hosts}
        defaultDir={defaultDir}
        claimsBySessionId={claimsBySessionId}
        galleries={galleries}
        statusBySessionId={statusBySessionId}
        activityById={activityById}
        activePaneId={activePaneId}
        dnd={dnd}
        onTitle={onTitle}
        onActivate={onActivate}
        onSplit={onSplit}
        onClosePane={onClosePane}
        onLaunch={onLaunch}
        onOpenEditor={onOpenEditor}
        onResume={onResume}
        onSizesChange={onSizesChange}
        onSizesCommit={onSizesCommit}
      />
    );
  }

  const session = node.sessionId !== null ? sessions.find((s) => s.id === node.sessionId) : undefined;
  const isActive = activePaneId === node.id;
  const isExited = session?.status === "exited";
  const adapter = session?.agentAdapterName != null ? adapters.find((a) => a.name === session.agentAdapterName) : undefined;
  const canResume = isExited && adapter?.resumeFlag != null && session?.agentSessionId != null;
  const canMove =
    !isExited &&
    session?.placementStatus === "placed" &&
    session.agentSessionId != null &&
    adapter?.conversationPaths != null &&
    hosts.some((h) => h !== session.hostId);
  const paneStatus = session?.agentSessionId != null ? statusBySessionId[session.agentSessionId] ?? [] : [];
  const paneGalleries = galleries.filter((g) => g.sessionId === session?.agentSessionId);
  const paneClaims = session?.agentSessionId != null ? claimsBySessionId[session.agentSessionId] ?? [] : [];

  const activity = session && !isExited ? activityById[session.id] : undefined;

  return (
    <div
      className={`terminal-grid-pane ${isActive ? "active" : ""} ${activity === "waiting" ? "waiting" : ""}`}
      onMouseDownCapture={() => onActivate(node.id)}
    >
      <div
        className={`terminal-grid-pane-header ${dnd ? "draggable" : ""}`}
        draggable={dnd !== null}
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", node.id);
          dnd?.onDragStart(node.id);
        }}
        onDragEnd={() => dnd?.onDragEnd()}
      >
        {dnd && <GripVertical size={13} className="terminal-grid-pane-grip" />}
        <ActivityDot activity={activity} />
        <span className={`terminal-grid-pane-title ${isExited ? "exited" : ""}`}>
          {node.note ? node.note.title : node.editor ? node.editor.path.split("/").pop() : session ? titles[session.id] ?? session.label ?? `Terminal #${session.id}` : "Empty"}
        </span>
        {session?.fleetPlaced && canMove ? (
          <select
            className="terminal-grid-pane-host"
            title={`${session.placementNote ?? session.hostId}. Pick another machine to move this session to it.`}
            aria-label="Machine this session runs on"
            value={session.hostId}
            onChange={(e) => onResume(node.id, session, e.target.value)}
          >
            {[...new Set([session.hostId, ...hosts])].map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        ) : session?.fleetPlaced && (
          <span className="terminal-grid-pane-host" title={session.placementNote ?? undefined}>
            {session.hostId}
          </span>
        )}
        <div className="terminal-grid-pane-actions">
          {node.note && (
            <button
              title="Copy pinned text"
              onClick={() => void navigator.clipboard.writeText(node.note!.content).catch(() => {})}
            >
              <Copy size={13} />
            </button>
          )}
          <button title="Split right" onClick={() => onSplit(node.id, "row")}>
            <PanelRightOpen size={13} />
          </button>
          <button title="Split down" onClick={() => onSplit(node.id, "col")}>
            <PanelBottomOpen size={13} />
          </button>
          <button title="Close pane" onClick={() => onClosePane(node.id, session?.id)}>
            <X size={13} />
          </button>
        </div>
      </div>
      {dnd && dnd.dragPaneId !== null && dnd.dragPaneId !== node.id && (
        <PaneDropOverlay onDrop={(edge) => dnd.onDrop(node.id, edge)} />
      )}
      {node.note ? (
        <NotePane note={node.note} />
      ) : node.editor ? (
        <Suspense fallback={<p className="status status-pending pane-loading">Loading editor…</p>}>
          <EditorView editor={node.editor} onOpenFile={(path) => onOpenEditor(node.id, { host: node.editor!.host, path })} />
        </Suspense>
      ) : node.sessionId === null ? (
        <PaneLauncher
          adapters={adapters}
          hosts={hosts}
          defaultDir={defaultDir}
          onLaunch={(...launch) => onLaunch(node.id, ...launch)}
          onOpenEditor={(editor) => onOpenEditor(node.id, editor)}
        />
      ) : !session ? (
        <p className="status status-pending pane-loading">Loading…</p>
      ) : isExited ? (
        // Falls back to a fresh launcher instead of sitting on a dead,
        // uninteractive terminal — with an option to pick up the same
        // agent conversation again when it's resumable.
        <PaneLauncher
          adapters={adapters}
          hosts={hosts}
          defaultDir={defaultDir}
          onLaunch={(...launch) => onLaunch(node.id, ...launch)}
          onOpenEditor={(editor) => onOpenEditor(node.id, editor)}
          resume={
            canResume
              ? {
                  agentName: adapter!.name,
                  hostId: session.fleetPlaced ? session.hostId : null,
                  onResume: (host) => onResume(node.id, session, host),
                }
              : undefined
          }
        />
      ) : (
        <>
          <TerminalView id={session.id} onTitle={(title) => onTitle(session.id, title)} />
          <PaneStatusBar updates={paneStatus} claims={paneClaims} galleries={paneGalleries} />
        </>
      )}
    </div>
  );
}

// The minimum share (of the split's total) either side of a divider is
// allowed to shrink to while dragging.
const MIN_PANE_SIZE = 0.08;

function PaneSplitView(props: Parameters<typeof PaneView>[0] & { node: Extract<PaneNode, { type: "split" }> }) {
  const { node } = props;
  const containerRef = useRef<HTMLDivElement>(null);
  const isRow = node.dir === "row";

  // Dragging the divider between children[i] and children[i+1] only ever
  // trades size between those two neighbors — every other child's share
  // stays fixed, same as a tmux/VS Code split resize.
  const startDrag = (i: number) => (e: React.MouseEvent) => {
    e.preventDefault();
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const before = node.sizes.slice(0, i).reduce((sum, s) => sum + s, 0);
    const span = node.sizes[i] + node.sizes[i + 1];
    let latestSizes = node.sizes;

    const onMove = (ev: MouseEvent) => {
      const pos = isRow ? ev.clientX - rect.left : ev.clientY - rect.top;
      const size = isRow ? rect.width : rect.height;
      const frac = Math.min(before + span - MIN_PANE_SIZE, Math.max(before + MIN_PANE_SIZE, pos / size));
      latestSizes = node.sizes.map((s, idx) => {
        if (idx === i) return frac - before;
        if (idx === i + 1) return before + span - frac;
        return s;
      });
      props.onSizesChange(node.id, latestSizes);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      props.onSizesCommit(node.id, latestSizes);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div ref={containerRef} className={`pane-split pane-split-${node.dir}`}>
      {node.children.flatMap((child, i) => [
        ...(i > 0
          ? [<div key={`divider-${child.id}`} className={`pane-divider pane-divider-${node.dir}`} onMouseDown={startDrag(i - 1)} />]
          : []),
        <div key={child.id} className="pane-split-child" style={{ flexBasis: `${node.sizes[i] * 100}%` }}>
          <PaneView {...props} node={child} />
        </div>,
      ])}
    </div>
  );
}

export function TerminalsMain({
  campaignId,
  focusRequest,
  onFocusHandled,
  titles,
  onTitleChange,
  onActiveSessionChange,
  activityById,
}: {
  campaignId: number | null;
  // Set by App (e.g. "Jump to agent" from the Inbox) to ask this campaign's
  // grid to switch to whichever tab/pane holds this terminal session, once
  // it's actually loaded. Cleared via onFocusHandled once acted on so it
  // doesn't keep re-triggering.
  focusRequest?: { campaignId: number; terminalId: number } | null;
  onFocusHandled?: () => void;
  // Lifted to App so the Army tab can also show a session's live title
  // (nicer than its adapter name/label) without duplicating this state.
  titles: Record<number, string>;
  onTitleChange: (id: number, title: string) => void;
  // Lifted to App so the Inbox can auto-acknowledge a session's notification
  // once the operator has actually focused that pane for a while — the pane
  // tree only knows pane ids, not terminal session ids, so this is resolved
  // here and reported up rather than duplicated in App.
  onActiveSessionChange?: (sessionId: number | null) => void;
  activityById: Record<number, Activity>;
}) {
  const [campaign, setCampaign] = useState<Campaign | null>(null);
  const [sessions, setSessions] = useState<TerminalSession[]>([]);
  const [galleries, setGalleries] = useState<Gallery[]>([]);
  const [claims, setClaims] = useState<ActiveClaim[]>([]);
  const [statusUpdates, setStatusUpdates] = useState<StatusUpdate[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [adapters, setAdapters] = useState<AgentAdapter[]>([]);
  const [hosts, setHosts] = useState<string[]>([]);

  // Every tab is a saved grid (a TerminalLayout) — there is no "single
  // session" view any more, so activeLayoutId is only ever null transiently
  // while a campaign's tabs are still loading.
  const [layouts, setLayouts] = useState<TerminalLayout[]>([]);
  const [activeLayoutId, setActiveLayoutId] = useState<number | null>(null);
  const [activePaneId, setActivePaneId] = useState<string | null>(null);
  const [renamingLayoutId, setRenamingLayoutId] = useState<number | null>(null);
  const [renameValue, setRenameValue] = useState("");

  const [editingLayout, setEditingLayout] = useState(false);
  const [dragPaneId, setDragPaneId] = useState<string | null>(null);
  const [dropTabId, setDropTabId] = useState<number | null>(null);

  const layoutsRef = useRef(layouts);
  useEffect(() => {
    layoutsRef.current = layouts;
  }, [layouts]);

  // Set while a divider drag is in progress, so the background layouts poll
  // doesn't fight the live (unpersisted-until-mouseup) ratio.
  const draggingRef = useRef(false);

  const reloadLayouts = async (selectId?: number) => {
    if (campaignId === null) return;
    const res = await window.api.listLayouts(campaignId);
    if (!res.ok) return;
    let list = res.result;
    if (list.length === 0) {
      const created = await window.api.createLayout(campaignId, "Tab 1", emptyTree());
      if (created.ok) list = [created.result];
    }
    setLayouts(list);
    setActiveLayoutId((cur) => {
      if (selectId !== undefined && list.some((l) => l.id === selectId)) return selectId;
      if (cur !== null && list.some((l) => l.id === cur)) return cur;
      return list[0]?.id ?? null;
    });
  };

  useEffect(() => {
    setActiveLayoutId(null);
    setActivePaneId(null);
    if (campaignId === null) {
      setLayouts([]);
      return;
    }
    reloadLayouts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [campaignId]);

  // Picks up server-side changes (chiefly: a daemon restart resuming agent
  // sessions under new ids and rewriting the tree to match).
  useEffect(() => {
    if (campaignId === null) return;
    const poll = async () => {
      if (draggingRef.current) return;
      const res = await window.api.listLayouts(campaignId);
      if (res.ok) setLayouts(res.result);
    };
    const t = setInterval(poll, POLL_SESSIONS);
    return () => clearInterval(t);
  }, [campaignId]);

  useEffect(() => {
    window.api.listAgentAdapters().then((res) => {
      if (res.ok) setAdapters(res.result);
    });
  }, []);

  useEffect(() => {
    const load = () =>
      window.api.listFleet().then((res) => {
        if (res.ok) setHosts(res.result.hosts.filter((h) => h.status === "online").map((h) => h.hostId));
      });
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (campaignId === null) {
      setCampaign(null);
      return;
    }
    window.api.listCampaigns().then((res) => {
      if (res.ok) setCampaign(res.result.find((c) => c.id === campaignId) ?? null);
    });
  }, [campaignId]);

  useEffect(() => {
    if (campaignId === null) {
      setSessions([]);
      setClaims([]);
      setGalleries([]);
      return;
    }
    let cancelled = false;

    const poll = async () => {
      const [sessionsRes, claimsRes, statusRes, galleriesRes] = await Promise.all([
        window.api.listTerminals(campaignId),
        window.api.listCampaignClaims(campaignId),
        window.api.listStatusUpdates(200),
        window.api.listGalleries(campaignId),
      ]);
      if (cancelled) return;
      if (sessionsRes.ok) setSessions(sessionsRes.result);
      if (claimsRes.ok) setClaims(claimsRes.result);
      if (statusRes.ok) setStatusUpdates(statusRes.result);
      if (galleriesRes.ok) setGalleries(galleriesRes.result);
    };

    poll();
    const t = setInterval(poll, POLL_SESSIONS);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [campaignId]);

  // Regrouped only when the claims list itself changes — the pane tree
  // re-renders on every layouts poll tick regardless, but there's no reason
  // to rebuild this map on ticks where claims didn't move.
  const claimsBySessionId = useMemo(() => {
    const map: Record<string, ActiveClaim[]> = {};
    for (const c of claims) {
      (map[c.sessionId] ??= []).push(c);
    }
    return map;
  }, [claims]);

  const statusBySessionId = useMemo(() => {
    const map: Record<string, StatusUpdate[]> = {};
    for (const u of statusUpdates) {
      const list = (map[u.sessionId] ??= []);
      if (list.length < STATUS_HISTORY_PER_PANE) list.push(u);
    }
    return map;
  }, [statusUpdates]);

  const activeLayout = layouts.find((l) => l.id === activeLayoutId) ?? null;

  useEffect(() => {
    const activeLeaf = activeLayout ? leavesInOrder(activeLayout.tree).find((l) => l.id === activePaneId) : undefined;
    onActiveSessionChange?.(activeLeaf?.sessionId ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeLayout, activePaneId]);

  const persistTree = (layoutId: number, tree: PaneNode) => {
    setLayouts((prev) => prev.map((l) => (l.id === layoutId ? { ...l, tree } : l)));
    void window.api.updateLayout(layoutId, { tree });
  };

  const handleSplit = (paneId: string, dir: "row" | "col") => {
    if (!activeLayout) return;
    const result = splitPane(activeLayout.tree, paneId, dir);
    if (!result) return;
    persistTree(activeLayout.id, result.tree);
    setActivePaneId(result.newLeafId);
  };

  const handleClosePane = async (paneId: string, sessionId?: number) => {
    if (!activeLayout || campaignId === null) return;
    if (sessionId !== undefined) {
      disposeCachedTerminal(sessionId);
      await window.api.deleteTerminal(sessionId);
    }
    const collapsed = closePane(activeLayout.tree, paneId);
    persistTree(activeLayout.id, collapsed ?? emptyTree());
    if (activePaneId === paneId) setActivePaneId(null);
    const res = await window.api.listTerminals(campaignId);
    if (res.ok) setSessions(res.result);
  };

  const handleLaunch = async (
    paneId: string,
    adapterName: string | undefined,
    yolo: boolean,
    extraArgs: string,
    host: string | undefined,
    taskSlug: string | undefined,
  ) => {
    if (!activeLayout || campaignId === null) return;
    setError(null);
    if (!campaign?.defaultDir) {
      setError("This campaign has no default directory set — add one on the Campaigns tab first.");
      return;
    }
    const res = await window.api.createTerminal(
      campaignId,
      undefined,
      undefined,
      adapterName,
      adapterName ? yolo : undefined,
      adapterName && extraArgs.trim() ? extraArgs.trim() : undefined,
      undefined,
      host,
      taskSlug,
    );
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setSessions((prev) => [res.result, ...prev]);
    persistTree(activeLayout.id, setPaneSession(activeLayout.tree, paneId, res.result.id));
  };

  const handleOpenEditor = (paneId: string, editor: PaneEditor) => {
    if (!activeLayout) return;
    persistTree(activeLayout.id, setPaneEditor(activeLayout.tree, paneId, editor));
  };

  // Manual counterpart to the daemon's boot-time auto-resume: relaunches the
  // same agent conversation (adapter/cwd/yolo/extraArgs all come from the
  // prior row server-side) from a pane whose agent process has exited.
  const handleResume = async (paneId: string, session: TerminalSession, host?: string) => {
    if (!activeLayout || campaignId === null) return;
    if (
      host !== undefined &&
      host !== session.hostId &&
      !window.confirm(
        `Move this session from ${session.hostId} to ${host}?\n\nIt stops on ${session.hostId} and its conversation ` +
          `continues on ${host}. Files don't move: commit and push anything it still needs.`,
      )
    ) {
      return;
    }
    setError(null);
    const res = await window.api.createTerminal(
      campaignId,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      session.id,
      host,
    );
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setSessions((prev) => [res.result, ...prev]);
    persistTree(activeLayout.id, setPaneSession(activeLayout.tree, paneId, res.result.id));
  };

  const handleSizesChange = (splitId: string, sizes: number[]) => {
    draggingRef.current = true;
    if (activeLayoutId === null) return;
    setLayouts((prev) => prev.map((l) => (l.id === activeLayoutId ? { ...l, tree: setSizes(l.tree, splitId, sizes) } : l)));
  };

  const handleSizesCommit = (splitId: string, sizes: number[]) => {
    draggingRef.current = false;
    const layout = layoutsRef.current.find((l) => l.id === activeLayoutId);
    if (!layout) return;
    persistTree(layout.id, setSizes(layout.tree, splitId, sizes));
  };

  const endDrag = () => {
    draggingRef.current = false;
    setDragPaneId(null);
    setDropTabId(null);
  };

  // The dragged pane's drop handlers run after it may already have been
  // re-parented (and its header unmounted), so dragend can't be relied on to
  // reset — every drop path calls endDrag itself.
  const handleDropPane = (targetPaneId: string, edge: DropEdge) => {
    const paneId = dragPaneId;
    endDrag();
    if (!activeLayout || paneId === null || paneId === targetPaneId) return;
    const leaf = findLeaf(activeLayout.tree, paneId);
    const rest = closePane(activeLayout.tree, paneId);
    if (!leaf || !rest) return;
    const tree = insertBeside(rest, targetPaneId, leaf, edge);
    if (!tree) return;
    persistTree(activeLayout.id, tree);
    setActivePaneId(paneId);
  };

  const handleDropOnTab = (layoutId: number) => {
    const paneId = dragPaneId;
    endDrag();
    const target = layouts.find((l) => l.id === layoutId);
    if (!activeLayout || paneId === null || !target || target.id === activeLayout.id) return;
    const leaf = findLeaf(activeLayout.tree, paneId);
    if (!leaf) return;
    // Target first: if the second write fails the pane is duplicated, not lost.
    persistTree(target.id, appendLeaf(target.tree, leaf));
    persistTree(activeLayout.id, closePane(activeLayout.tree, paneId) ?? emptyTree());
    if (activePaneId === paneId) setActivePaneId(null);
  };

  const handleNewTab = async () => {
    if (campaignId === null) return;
    const res = await window.api.createLayout(campaignId, `Tab ${layouts.length + 1}`, emptyTree());
    if (res.ok) {
      setLayouts((prev) => [...prev, res.result]);
      setActiveLayoutId(res.result.id);
      setActivePaneId(null);
    }
  };

  const handleDeleteLayout = async (id: number) => {
    if (campaignId === null) return;
    await window.api.deleteLayout(id);
    await reloadLayouts();
    setActivePaneId(null);
  };

  const displayName = (layout: TerminalLayout): string => {
    if (layout.isNameCustom) return layout.name;
    const firstFilled = leavesInOrder(layout.tree).find((l) => l.sessionId !== null);
    if (!firstFilled || firstFilled.sessionId === null) return layout.name;
    const session = sessions.find((s) => s.id === firstFilled.sessionId);
    return titles[firstFilled.sessionId] ?? session?.label ?? layout.name;
  };

  const layoutActivity = (layout: TerminalLayout) =>
    mostUrgent(leavesInOrder(layout.tree).map((l) => (l.sessionId === null ? undefined : activityById[l.sessionId])));

  const startRename = (layout: TerminalLayout) => {
    setRenamingLayoutId(layout.id);
    setRenameValue(displayName(layout));
  };

  const commitRename = async () => {
    const id = renamingLayoutId;
    const value = renameValue.trim();
    setRenamingLayoutId(null);
    if (id === null || !value) return;
    const res = await window.api.updateLayout(id, { name: value, isNameCustom: true });
    if (res.ok) setLayouts((prev) => prev.map((l) => (l.id === id ? res.result : l)));
  };

  // Resolves a pending "jump to agent" request once this campaign's own
  // tabs have actually loaded — App sets campaignId first (so this
  // component even mounts for the right campaign), and this fires again
  // once `layouts` catches up.
  useEffect(() => {
    if (!focusRequest || focusRequest.campaignId !== campaignId) return;
    for (const layout of layouts) {
      const leaf = leavesInOrder(layout.tree).find((l) => l.sessionId === focusRequest.terminalId);
      if (leaf) {
        setActiveLayoutId(layout.id);
        setActivePaneId(leaf.id);
        onFocusHandled?.();
        return;
      }
    }
  }, [focusRequest, campaignId, layouts, onFocusHandled]);

  // Split/cycle shortcuts — TerminalView blocks these from reaching the
  // shell (attachCustomKeyEventHandler above), so they always land here.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const action = matchShortcut(e);
      if (!action || !activeLayout) return;
      if (action === "split-right" || action === "split-down") {
        if (!activePaneId) return;
        e.preventDefault();
        handleSplit(activePaneId, action === "split-right" ? "row" : "col");
      } else {
        e.preventDefault();
        const leaves = leavesInOrder(activeLayout.tree);
        if (leaves.length === 0) return;
        const idx = leaves.findIndex((l) => l.id === activePaneId);
        const delta = action === "cycle-next" ? 1 : -1;
        setActivePaneId(leaves[(idx === -1 ? 0 : idx + delta + leaves.length) % leaves.length].id);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeLayout, activePaneId]);

  if (campaignId === null) {
    return <EmptyState title="No campaign selected">Pick or create one in the sidebar to open a terminal.</EmptyState>;
  }

  return (
    <div className="terminal-area">
      <div className="layout-tabs">
        {layouts.map((l) => (
          <div
            key={l.id}
            className={`layout-tab ${activeLayoutId === l.id ? "selected" : ""} ${dropTabId === l.id ? "drop-target" : ""}`}
            onDragOver={(e) => {
              if (dragPaneId === null || l.id === activeLayoutId) return;
              e.preventDefault();
              setDropTabId(l.id);
            }}
            onDragLeave={() => setDropTabId((cur) => (cur === l.id ? null : cur))}
            onDrop={(e) => {
              e.preventDefault();
              handleDropOnTab(l.id);
            }}
          >
            {renamingLayoutId === l.id ? (
              <input
                className="layout-tab-rename"
                autoFocus
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitRename();
                  if (e.key === "Escape") setRenamingLayoutId(null);
                }}
              />
            ) : (
              <span
                onClick={() => {
                  setActiveLayoutId(l.id);
                  setActivePaneId(null);
                }}
                onDoubleClick={() => startRename(l)}
                title="Double-click to rename"
              >
                <ActivityDot activity={layoutActivity(l)} />
                {displayName(l)}
              </span>
            )}
            <button title="Close tab" onClick={() => handleDeleteLayout(l.id)}>
              <X size={12} />
            </button>
          </div>
        ))}
        <button className="layout-tab-new" title="New tab (split it with Ctrl+Shift+→/↓)" onClick={handleNewTab}>
          <Plus size={13} /> tab
        </button>
        <button
          className={`layout-tab-edit ${editingLayout ? "active" : ""}`}
          title="Drag panes by their header to rearrange them, or onto another tab"
          onClick={() => {
            setEditingLayout((v) => !v);
            endDrag();
          }}
        >
          <LayoutGrid size={13} /> {editingLayout ? "Done" : "Edit layout"}
        </button>
      </div>

      {error && <p className="status status-down">{error}</p>}

      {activeLayout ? (
        <div className={`terminal-grid ${activePaneId !== null ? "has-active" : ""}`}>
          <PaneView
            node={activeLayout.tree}
            sessions={sessions}
            titles={titles}
            adapters={adapters}
            hosts={hosts}
            defaultDir={campaign?.defaultDir ?? null}
            claimsBySessionId={claimsBySessionId}
            statusBySessionId={statusBySessionId}
            galleries={galleries}
            activityById={activityById}
            activePaneId={activePaneId}
            dnd={
              editingLayout
                ? {
                    dragPaneId,
                    onDragStart: (paneId) => {
                      draggingRef.current = true;
                      setDragPaneId(paneId);
                    },
                    onDragEnd: endDrag,
                    onDrop: handleDropPane,
                  }
                : null
            }
            onTitle={onTitleChange}
            onActivate={setActivePaneId}
            onSplit={handleSplit}
            onClosePane={handleClosePane}
            onLaunch={handleLaunch}
            onOpenEditor={handleOpenEditor}
            onResume={handleResume}
            onSizesChange={handleSizesChange}
            onSizesCommit={handleSizesCommit}
          />
        </div>
      ) : (
        <p className="status status-pending main-empty">Loading…</p>
      )}
    </div>
  );
}

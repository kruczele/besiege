import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, SendHorizontal } from "lucide-react";
import type { Activity, SessionOverview } from "../../shared/types.js";
import { LinkOverlay } from "../../renderer/src/LinkOverlay.js";
import { sessionTitle } from "../../renderer/src/sessions.js";
import { liveTerminal, relativeTime, TerminalView } from "../../renderer/src/Terminals.js";
import { ActivityDot, EmptyState } from "../../renderer/src/ui.js";
import { isStreamOpen, onConnectionChange } from "./api.js";
import "./mobile.css";

const POLL_MS = 3000;
const AUTO_ACK_DWELL_MS = 2000;
// An agent's TUI takes an Enter arriving together with the text as part of a paste.
const ENTER_DELAY_MS = 150;
const ORDER: Activity[] = ["waiting", "working", "starting", "idle", "unknown", "exited"];

function useSessions() {
  const [sessions, setSessions] = useState<SessionOverview[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      if (document.hidden) return;
      const res = await window.api.listAllSessions();
      if (cancelled) return;
      setError(res.ok ? null : res.error);
      if (res.ok) setSessions(res.result.filter((s) => !s.campaignArchived));
    };
    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    document.addEventListener("visibilitychange", poll);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, []);

  return { sessions, error };
}

// In the URL, so Android's back button returns to the list.
function useOpenSessionId(): number | null {
  const hash = useSyncExternalStore(
    (onChange) => {
      window.addEventListener("hashchange", onChange);
      return () => window.removeEventListener("hashchange", onChange);
    },
    () => location.hash,
  );
  const match = hash.match(/^#\/session\/(\d+)$/);
  return match ? Number(match[1]) : null;
}

export function Mobile() {
  const { sessions, error } = useSessions();
  const [titles, setTitles] = useState<Record<number, string>>({});
  const openId = useOpenSessionId();

  return (
    <div className="m-app">
      <LinkOverlay />
      {error && <p className="m-banner">Can't reach Besiege: {error}</p>}
      {openId === null ? (
        <SessionList sessions={sessions} titles={titles} />
      ) : (
        <SessionScreen
          key={openId}
          id={openId}
          session={sessions?.find((s) => s.id === openId)}
          loaded={sessions !== null}
          titles={titles}
          onTitle={(title) => setTitles((prev) => ({ ...prev, [openId]: title }))}
        />
      )}
    </div>
  );
}

function SessionList({ sessions, titles }: { sessions: SessionOverview[] | null; titles: Record<number, string> }) {
  if (sessions === null) return null;
  if (sessions.length === 0) return <EmptyState title="No sessions running" />;
  const sorted = [...sessions].sort(
    (a, b) =>
      ORDER.indexOf(a.activity) - ORDER.indexOf(b.activity) ||
      (b.lastOutputAt ?? b.createdAt).localeCompare(a.lastOutputAt ?? a.createdAt),
  );
  return (
    <ul className="m-list">
      {sorted.map((s) => {
        const detail = s.notification?.message ?? s.lastReport?.summary;
        return (
          <li key={s.id}>
            <a className={`m-card ${s.activity === "waiting" ? "waiting" : ""}`} href={`#/session/${s.id}`}>
              <span className="m-card-title">
                <ActivityDot activity={s.activity} />
                <strong>{sessionTitle(s, titles)}</strong>
                <time>{relativeTime(s.lastOutputAt ?? s.createdAt)}</time>
              </span>
              <span className="m-card-meta">
                {s.campaignName} · {s.hostId}
              </span>
              {detail && <span className="m-card-detail">{detail}</span>}
            </a>
          </li>
        );
      })}
    </ul>
  );
}

function SessionScreen({
  id,
  session,
  loaded,
  titles,
  onTitle,
}: {
  id: number;
  session: SessionOverview | undefined;
  loaded: boolean;
  titles: Record<number, string>;
  onTitle: (title: string) => void;
}) {
  const connected = useSyncExternalStore(onConnectionChange, () => isStreamOpen(id));
  const ended = loaded && !session;

  const notificationId = session?.notification?.id;
  useEffect(() => {
    if (notificationId === undefined) return;
    const timer = setTimeout(() => void window.api.acknowledgeNotification(notificationId), AUTO_ACK_DWELL_MS);
    return () => clearTimeout(timer);
  }, [notificationId]);

  const surface = useRef<HTMLDivElement>(null);
  useTouchScroll(surface, id);

  return (
    <div className="m-session">
      <header className="m-header">
        <a href="#/" aria-label="Back to sessions">
          <ArrowLeft size={20} />
        </a>
        <ActivityDot activity={session?.activity} />
        <span className="m-header-title">{session ? sessionTitle(session, titles) : `Session #${id}`}</span>
        <span className="m-header-status">{ended ? "Ended" : connected ? session?.hostId : "Connecting…"}</span>
      </header>
      <div className="m-terminal" ref={surface}>
        <TerminalView id={id} onTitle={onTitle} />
      </div>
      <Keys id={id} disabled={!connected} />
      <Prompt id={id} disabled={!connected} />
    </div>
  );
}

// xterm has no touch scrolling. A program that scrolls itself (full-screen, or
// tracking the mouse) gets the drag as wheel events instead.
function useTouchScroll(ref: React.RefObject<HTMLDivElement | null>, id: number) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let anchorY: number | null = null;
    const start = (e: TouchEvent) => {
      anchorY = e.touches.length === 1 ? e.touches[0]!.clientY : null;
    };
    const move = (e: TouchEvent) => {
      const term = liveTerminal(id);
      const screen = el.querySelector(".xterm-screen");
      if (anchorY === null || e.touches.length !== 1 || !term || !screen) return;
      e.preventDefault();
      const { clientX, clientY } = e.touches[0]!;
      const rowHeight = screen.clientHeight / term.rows;
      const lines = Math.trunc((anchorY - clientY) / rowHeight);
      if (lines === 0) return;
      anchorY -= lines * rowHeight;
      if (term.buffer.active.type === "normal" && term.modes.mouseTrackingMode === "none") {
        term.scrollLines(lines);
        return;
      }
      const wheel = { deltaY: Math.sign(lines), deltaMode: WheelEvent.DOM_DELTA_LINE, clientX, clientY };
      for (let i = 0; i < Math.abs(lines); i++) {
        screen.dispatchEvent(new WheelEvent("wheel", { ...wheel, bubbles: true, cancelable: true }));
      }
    };
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("touchmove", move, { passive: false });
    return () => {
      el.removeEventListener("touchstart", start);
      el.removeEventListener("touchmove", move);
    };
  }, [ref, id]);
}

const KEYS: { label: string; name?: string; data?: string; arrow?: string }[] = [
  { label: "Esc", data: "\x1b" },
  { label: "1", data: "1" },
  { label: "2", data: "2" },
  { label: "3", data: "3" },
  { label: "↑", name: "Up", arrow: "A" },
  { label: "↓", name: "Down", arrow: "B" },
  { label: "⏎", name: "Enter", data: "\r" },
  { label: "←", name: "Left", arrow: "D" },
  { label: "→", name: "Right", arrow: "C" },
  { label: "Tab", data: "\t" },
  { label: "⇧Tab", name: "Shift Tab", data: "\x1b[Z" },
  { label: "^C", name: "Control C", data: "\x03" },
];

function Keys({ id, disabled }: { id: number; disabled: boolean }) {
  const press = ({ data, arrow }: (typeof KEYS)[number]) => {
    const prefix = liveTerminal(id)?.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b[";
    void window.api.writeTerminal(id, data ?? prefix + arrow);
  };
  return (
    <div className="m-keys">
      {KEYS.map((key) => (
        <button
          key={key.label}
          aria-label={key.name}
          disabled={disabled}
          // Keeps focus, and so the on-screen keyboard, where it was.
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => press(key)}
        >
          {key.label}
        </button>
      ))}
    </div>
  );
}

function Prompt({ id, disabled }: { id: number; disabled: boolean }) {
  const [text, setText] = useState("");
  const send = () => {
    const term = liveTerminal(id);
    if (!term || !text.trim()) return;
    term.paste(text);
    setTimeout(() => void window.api.writeTerminal(id, "\r"), ENTER_DELAY_MS);
    setText("");
  };
  return (
    <form
      className="m-prompt"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <textarea
        rows={1}
        value={text}
        placeholder="Message this session"
        aria-label="Message this session"
        onChange={(e) => setText(e.target.value)}
      />
      <button type="submit" aria-label="Send" disabled={disabled || !text.trim()}>
        <SendHorizontal size={20} />
      </button>
    </form>
  );
}

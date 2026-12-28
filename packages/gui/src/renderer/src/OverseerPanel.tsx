import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ChevronRight, MessageSquareX, Send } from "lucide-react";
import type { OverseerMessage, OverseerNeed, OverseerPanelData } from "../../shared/types.js";
import { readStored, writeStored } from "./storage.js";
import { Collapse } from "./ui.js";

const POLL_MS = 3000;
const POLL_PENDING_MS = 1000;
const STALE_MS = 2 * 60_000;
const HOUR_MS = 3_600_000;
// Long enough for Overseer to restart without the panel giving way to the inbox.
const RECONNECT_MS = 15_000;
const CLOSED_UP_TO_KEY = "besiege.overseer.closedUpTo";

interface Draft {
  text: string;
  about: OverseerNeed | null;
}

export interface Overseer {
  // Kept through a short outage, during which `error` is set as well.
  data: OverseerPanelData | null;
  error: string | null;
  // Outlives the panel, which goes away in a longer one.
  draft: RefObject<Draft>;
  // Resolves to an error message, or null when it worked.
  act: (path: string, body?: object) => Promise<string | null>;
}

export function useOverseer(): Overseer {
  const [data, setData] = useState<OverseerPanelData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const lastOk = useRef(0);
  const draft = useRef<Draft>({ text: "", about: null });

  const load = useCallback(async () => {
    const request = ++latest.current;
    const res = await window.api.overseer<OverseerPanelData>("/panel");
    if (request !== latest.current) return;
    if (res.ok) {
      lastOk.current = Date.now();
      setData(res.result);
    } else if (Date.now() - lastOk.current > RECONNECT_MS) {
      setData(null);
    }
    setError(res.ok ? null : res.error);
  }, []);

  const pending = data?.messages.some((m) => m.status === "pending") ?? false;
  useEffect(() => {
    void load();
    const id = setInterval(load, pending ? POLL_PENDING_MS : POLL_MS);
    return () => clearInterval(id);
  }, [load, pending]);

  const act = useCallback(
    async (path: string, body: object = {}) => {
      const res = await window.api.overseer(path, body);
      await load();
      return res.ok ? null : res.error;
    },
    [load],
  );
  return { data, error, draft, act };
}

export const openNeeds = (data: OverseerPanelData | null) => data?.needs.filter((n) => !isSnoozed(n)) ?? [];
const isSnoozed = (n: OverseerNeed) => n.snoozedUntil !== null && Date.parse(n.snoozedUntil) > Date.now();

export const notificationIdOf = (n: OverseerNeed): number | null => {
  const m = /^notification:(\d+)$/.exec(n.key);
  return m ? Number(m[1]) : null;
};

function tomorrowMorning(): number {
  const d = new Date();
  if (d.getHours() >= 6) d.setDate(d.getDate() + 1);
  return d.setHours(6, 0, 0, 0);
}

const INLINE = /(\*\*[^*\n]+\*\*|`[^`\n]+`|https?:\/\/[^\s<>"'`)\]]*[^\s<>"'`)\].,:;!?])/;

function inline(text: string): ReactNode[] {
  return text.split(INLINE).map((part, i) => {
    if (i % 2 === 0) return part;
    if (part.startsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`")) return <code key={i}>{part.slice(1, -1)}</code>;
    return (
      <a key={i} href={part} target="_blank" rel="noreferrer">
        {part}
      </a>
    );
  });
}

// The little Markdown Overseer writes. It quotes agents, so nothing here may
// turn text into HTML.
function RichText({ text }: { text: string }) {
  return (
    <>
      {text.split("\n").map((line, i) => {
        const item = /^(\s*)(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
        if (item) {
          return (
            <div key={i} className={`rich-item ${item[1].length >= 2 ? "nested" : ""}`}>
              {inline(item[2])}
            </div>
          );
        }
        const heading = /^#{1,6}\s+(.*)$/.exec(line);
        if (heading) {
          return (
            <div key={i}>
              <strong>{inline(heading[1])}</strong>
            </div>
          );
        }
        return line.trim() ? <div key={i}>{inline(line)}</div> : <div key={i} className="rich-gap" />;
      })}
    </>
  );
}

function NeedCard({
  need,
  onOpen,
  onAsk,
  onSnooze,
  onDismiss,
}: {
  need: OverseerNeed;
  onOpen: (() => void) | null;
  onAsk: () => void;
  onSnooze: (until: number | null) => void;
  onDismiss: () => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const snooze = (until: number) => {
    setChoosing(false);
    onSnooze(until);
  };
  return (
    <li className="need-card">
      <span className="n-meta">
        {need.thread} · {need.domain ?? "no domain"}
      </span>
      <div className="need-text">{inline(need.text)}</div>
      {need.quote && <blockquote className="need-quote">{need.quote}</blockquote>}
      <div className="need-actions">
        {isSnoozed(need) ? (
          <button onClick={() => onSnooze(null)}>Bring back</button>
        ) : choosing ? (
          <>
            <button onClick={() => snooze(Date.now() + HOUR_MS)}>1 hour</button>
            <button onClick={() => snooze(tomorrowMorning())}>Until 6am</button>
            <button onClick={() => setChoosing(false)}>Cancel</button>
          </>
        ) : (
          <>
            {onOpen && <button onClick={onOpen}>Open agent</button>}
            <button onClick={onAsk}>Ask</button>
            <button onClick={() => setChoosing(true)}>Snooze</button>
            <button onClick={onDismiss}>Dismiss</button>
          </>
        )}
      </div>
    </li>
  );
}

function Message({ message, onRetry }: { message: OverseerMessage; onRetry: (() => void) | null }) {
  const time = new Date(message.at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return (
    <div className={`chat-message chat-${message.role}`}>
      {message.role === "digest" && <div className="chat-label">Digest</div>}
      {message.status === "pending" ? (
        <span className="chat-pending" role="status">
          Looking…
        </span>
      ) : message.status === "failed" ? (
        <div className="chat-failed">
          Couldn't answer: {message.error}
          {onRetry && <button onClick={onRetry}>Send again</button>}
        </div>
      ) : message.role === "user" ? (
        <div className="chat-own">{message.text}</div>
      ) : (
        <RichText text={message.text} />
      )}
      <time className="chat-time" dateTime={message.at}>
        {time}
      </time>
    </div>
  );
}

export function OverseerPanel({
  overseer,
  visible,
  focusRequested,
  onFocused,
  onJump,
}: {
  overseer: Overseer;
  visible: boolean;
  // Set when the rail icon asks for the input to be focused.
  focusRequested: boolean;
  onFocused: () => void;
  onJump: (campaignId: number, terminalId: number) => void;
}) {
  const { act } = overseer;
  const data = overseer.data!;
  const [older, setOlder] = useState<OverseerMessage[]>([]);
  const [noOlder, setNoOlder] = useState(false);
  const [draft, setDraft] = useState(overseer.draft.current.text);
  const [about, setAbout] = useState(overseer.draft.current.about);
  useEffect(() => {
    overseer.draft.current = { text: draft, about };
  }, [overseer.draft, draft, about]);
  const [problem, setProblem] = useState<string | null>(null);
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [sending, setSending] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const atBottom = useRef(true);

  const firstRecent = data.messages[0]?.id ?? Infinity;
  const allMessages = [...older.filter((m) => m.id < firstRecent), ...data.messages];
  // Overseer keeps one endless conversation, so closing it only hides what has
  // been said so far, on this device.
  const [closedUpTo, setClosedUpTo] = useState(() => Number(readStored(CLOSED_UP_TO_KEY)) || 0);
  const messages = allMessages.filter((m) => m.id > closedUpTo);
  const closeUpTo = (id: number) => {
    atBottom.current = true;
    setClosedUpTo(id);
    writeStored(CLOSED_UP_TO_KEY, String(id));
  };
  const needs = openNeeds(data);
  const snoozed = data.needs.filter(isSnoozed);
  const last = data.messages.at(-1);
  const stale = data.besiege.lastOkAt === null || Date.now() - Date.parse(data.besiege.lastOkAt) > STALE_MS;

  const run = async (path: string, body?: object) => {
    const failure = await act(path, body);
    setProblem(failure);
    return failure === null;
  };

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && visible && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [last?.id, last?.status, visible, closedUpTo]);

  useEffect(() => {
    if (!visible || !focusRequested) return;
    input.current?.focus();
    onFocused();
  }, [focusRequested, onFocused, visible]);

  const lastSettled = data.messages.filter((m) => m.status !== "pending").at(-1)?.id;
  useEffect(() => {
    if (!visible || data.unread === 0 || lastSettled === undefined) return;
    const read = () => {
      if (document.hasFocus() && atBottom.current) void act("/read", { upTo: lastSettled });
    };
    read();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [visible, data.unread, lastSettled, act]);

  const loadOlder = async () => {
    if (!messages[0]) return;
    const res = await window.api.overseer<OverseerMessage[]>(`/messages?before=${messages[0].id}`);
    if (!res.ok) return setProblem(res.error);
    if (res.result.length === 0) setNoOlder(true);
    setOlder([...res.result, ...messages.filter((m) => m.id < firstRecent)]);
  };

  const send = async (text: string, aboutNeed?: number) => {
    if (!text.trim() || sending) return false;
    setSending(true);
    atBottom.current = true;
    const ok = await run("/messages", { text, ...(aboutNeed === undefined ? {} : { aboutNeed }) });
    setSending(false);
    return ok;
  };
  const submit = async () => {
    if (await send(draft, about?.id)) {
      setDraft("");
      setAbout(null);
    }
  };

  const dismiss = async (need: OverseerNeed) => {
    const alert = notificationIdOf(need);
    // Otherwise the alert behind it would come back as a Besiege one. It may
    // have been acknowledged already, which is fine.
    if (alert !== null) await window.api.acknowledgeNotification(alert);
    await run(`/needs/${need.id}/dismiss`);
  };

  const card = (n: OverseerNeed) => (
    <NeedCard
      key={n.id}
      need={n}
      onOpen={n.sessionId === undefined ? null : () => onJump(n.campaignId, n.sessionId!)}
      onAsk={() => {
        setAbout(n);
        input.current?.focus();
      }}
      onSnooze={(until) => void run(`/needs/${n.id}/snooze`, { until: until === null ? null : new Date(until).toISOString() })}
      onDismiss={() => void dismiss(n)}
    />
  );

  return (
    <section className={`overseer ${messages.length === 0 ? "no-chat" : ""}`} aria-label="Overseer">
      <header className="overseer-header">
        <h2>Overseer</h2>
        {overseer.error ? (
          <span className="n-meta" role="status" title={overseer.error}>
            reconnecting…
          </span>
        ) : stale && (
          <span className="n-meta" title={data.besiege.lastError ?? "It catches up as soon as you use it or a session"}>
            {data.besiege.lastOkAt
              ? `as of ${new Date(data.besiege.lastOkAt).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}`
              : "no data yet"}
          </span>
        )}
        <button
          className="sidebar-toggle"
          aria-label="Close conversation"
          title="Close conversation (hides it on this device)"
          disabled={!last || messages.length === 0 || last.status === "pending"}
          onClick={() => last && closeUpTo(last.id)}
        >
          <MessageSquareX size={14} />
        </button>
      </header>
      {data.needs.length > 0 && (
        <div className="overseer-needs">
          {needs.length > 0 && <ul className="need-list">{needs.map(card)}</ul>}
          {snoozed.length > 0 && (
            <>
              <button className="snoozed-toggle" aria-expanded={showSnoozed} onClick={() => setShowSnoozed((s) => !s)}>
                <ChevronRight size={12} className={showSnoozed ? "open" : ""} /> {snoozed.length} snoozed
              </button>
              <Collapse open={showSnoozed}>
                <ul className="need-list">{snoozed.map(card)}</ul>
              </Collapse>
            </>
          )}
        </div>
      )}
      <div
        className="chat-log"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {messages.length < allMessages.length ? (
          <button className="snoozed-toggle" onClick={() => closeUpTo(0)}>
            Show closed conversation
          </button>
        ) : (
          !noOlder &&
          data.messages.length >= 50 && (
            <button className="snoozed-toggle" onClick={() => void loadOlder()}>
              Earlier messages
            </button>
          )
        )}
        {messages.map((m, i) => {
          const question = messages.slice(0, i).filter((q) => q.role === "user").at(-1);
          const retry = m.id === last?.id && question ? () => void send(question.text, question.aboutNeed ?? undefined) : null;
          return <Message key={m.id} message={m} onRetry={retry} />;
        })}
      </div>
      {problem && <p className="chat-failed">{problem}</p>}
      {about && (
        <div className="chat-about">
          <span>
            About {about.thread}: {about.text}
          </span>
          <button onClick={() => setAbout(null)}>Clear</button>
        </div>
      )}
      <form
        className="chat-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <textarea
          ref={input}
          rows={1}
          value={draft}
          placeholder="Ask Overseer"
          aria-label="Message to Overseer"
          onFocus={() => stale && void act("/wake")}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <button type="submit" aria-label="Send" title="Send (Enter)" disabled={!draft.trim() || sending}>
          <Send size={14} />
        </button>
      </form>
    </section>
  );
}

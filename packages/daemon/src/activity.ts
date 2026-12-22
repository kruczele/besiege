// Whether a session is working, idle or waiting for the operator. Derived from
// heartbeats and the inbox and never stored: after a restart it is unknown
// until each host's next heartbeat.
import type { Heartbeat } from "./heartbeat.js";
import type { TerminalSessionRow } from "./terminals.js";

// Long enough to span a pause between two screen updates, short enough that a
// finished turn shows as idle within a couple of heartbeats.
const WORKING_WINDOW_MS = 10_000;
// Three missed heartbeats: what we last heard no longer describes the session.
const STALE_MS = 15_000;

export type Activity = "starting" | "working" | "waiting" | "idle" | "unknown" | "exited";

export interface OpenNotification {
  id: number;
  message: string;
  kind: string;
  createdAt: string;
}

interface Seen {
  hostId: string;
  heardAt: number;
  lastOutputAt: number;
}

const seen = new Map<string, Seen>();

// Each heartbeat recomputes the time of the same keystroke with a little
// network jitter; only a clearly later one is a new interaction.
const JITTER_MS = 1000;
let lastInteractionAt: number | null = null;
const listeners = new Set<(at: number) => void>();

export const lastInteraction = () => lastInteractionAt;

export function onInteraction(listener: (at: number) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function noteInteraction(at: number): void {
  if (lastInteractionAt !== null && at <= lastInteractionAt + JITTER_MS) return;
  lastInteractionAt = at;
  for (const listener of listeners) listener(at);
}

export function recordActivity(hb: Heartbeat, now = Date.now()): void {
  for (const [execId, s] of seen) if (s.hostId === hb.hostId) seen.delete(execId);
  for (const exec of hb.execs) {
    if (exec.status !== "active") continue;
    if (typeof exec.inputAgoMs === "number") noteInteraction(now - exec.inputAgoMs);
    if (exec.silentMs === undefined) continue;
    seen.set(exec.execId, { hostId: hb.hostId, heardAt: now, lastOutputAt: now - exec.silentMs });
  }
}

export function activityOf(
  row: Pick<TerminalSessionRow, "status" | "placement_status" | "exec_id">,
  open: OpenNotification | null,
  now = Date.now(),
): { activity: Activity; lastOutputAt: string | null } {
  if (row.status === "exited") return { activity: "exited", lastOutputAt: null };
  if (row.placement_status === "placing") return { activity: "starting", lastOutputAt: null };
  const s = row.exec_id ? seen.get(row.exec_id) : undefined;
  if (!s) return { activity: "unknown", lastOutputAt: null };
  const lastOutputAt = new Date(s.lastOutputAt).toISOString();
  if (now - s.heardAt > STALE_MS) return { activity: "unknown", lastOutputAt };
  // An agent that resumed after asking is working, even if nobody dismissed the
  // notification. How long it has been silent is measured when it was heard
  // from, so waiting for the next heartbeat doesn't look like silence.
  if (s.heardAt - s.lastOutputAt < WORKING_WINDOW_MS) return { activity: "working", lastOutputAt };
  return { activity: open?.kind === "agent" ? "waiting" : "idle", lastOutputAt };
}

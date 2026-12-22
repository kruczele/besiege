// A heartbeat is a full snapshot of this host — stats plus every exec it
// knows about — rather than a stream of events, so a control plane that
// missed anything (its own restart, a dropped request) is fully caught up
// by the next one.
import { bootId, hostId } from "./host.js";
import { hostStats, processTreeUsage, type HostStats } from "./host-stats.js";
import { listExecs, type ExecRecord } from "./pty-host.js";
import { applyAssignments, relayStatuses, type Assignments, type RelayStatus } from "./services.js";

export const HEARTBEAT_INTERVAL_MS = 5000;

export interface HeartbeatExec extends ExecRecord {
  // Relative to the sender's own clock, so the receiver needn't trust
  // clocks being in sync.
  ageMs: number;
  // Missing from hosts running an older daemon.
  silentMs?: number;
  inputAgoMs?: number | null;
  rssBytes: number | null;
  cpuPercent: number | null;
}

export interface Heartbeat {
  hostId: string;
  bootId: string;
  // Where the control plane reaches this host's /exec/* API. Null when the
  // host has no reachable TCP listener, which keeps it out of placement.
  url: string | null;
  stats: HostStats;
  execs: HeartbeatExec[];
  // What this host's shared-service listeners are doing (see services.ts).
  relays: RelayStatus[];
}

export function advertisedUrl(): string | null {
  if (process.env.BESIEGE_ADVERTISE_URL) return process.env.BESIEGE_ADVERTISE_URL;
  const port = process.env.BESIEGE_TCP_PORT;
  const host = process.env.BESIEGE_TCP_HOST;
  if (!port || !host || host === "127.0.0.1" || host === "localhost") return null;
  return `http://${host}:${port}`;
}

export function buildHeartbeat(): Heartbeat {
  const execs = listExecs();
  const usage = processTreeUsage(execs.filter((e) => e.status === "active").map((e) => e.pid));
  const now = Date.now();
  return {
    hostId,
    bootId,
    url: advertisedUrl(),
    stats: hostStats(),
    execs: execs.map((e) => ({
      ...e,
      ageMs: now - e.startedAt,
      silentMs: now - e.lastOutputAt,
      inputAgoMs: e.lastInputAt === null ? null : now - e.lastInputAt,
      rssBytes: usage.get(e.pid)?.rssBytes ?? null,
      cpuPercent: usage.get(e.pid)?.cpuPercent ?? null,
    })),
    relays: relayStatuses(),
  };
}

async function send(primaryUrl: string, token: string | undefined, timeoutMs: number): Promise<void> {
  const res = await fetch(new URL("/fleet/heartbeat", primaryUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(buildHeartbeat()),
    signal: AbortSignal.timeout(timeoutMs),
  });
  // The reply says which shared services this host should serve and expose.
  // An older control plane answers 204 with nothing to apply.
  if (res.status === 200) {
    const body = (await res.json()) as { assignments?: Assignments };
    if (body.assignments) applyAssignments(body.assignments);
  }
}

// Runs on every daemon configured with BESIEGE_PRIMARY_URL. Failures are
// expected (primary rebooting, laptop offline) and simply retried next tick.
export function startHeartbeatLoop(primaryUrl: string, token: string | undefined): {
  // Sent on clean shutdown after every PTY is killed, so the control plane
  // records those sessions as deliberately ended rather than lost to a
  // crash (which it would auto-resume).
  sendFinal(): Promise<void>;
  stop(): void;
} {
  if (!advertisedUrl()) {
    console.warn(
      "BESIEGE_PRIMARY_URL is set but this host advertises no reachable URL (set BESIEGE_TCP_HOST/BESIEGE_TCP_PORT " +
        "or BESIEGE_ADVERTISE_URL) — the control plane will see it but never place sessions on it",
    );
  }
  const tick = () => void send(primaryUrl, token, 4000).catch(() => {});
  tick();
  const timer = setInterval(tick, HEARTBEAT_INTERVAL_MS);
  return {
    sendFinal: () => send(primaryUrl, token, 1500).catch(() => {}),
    stop: () => clearInterval(timer),
  };
}

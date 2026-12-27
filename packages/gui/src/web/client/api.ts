// Browser-side mirror of ../../preload/index.ts's `api` object — assembled
// from daemon-api.ts (fetch-based) plus a plain WebSocket per terminal id
// (no Electron IPC indirection needed: one browser tab, not multiple
// isolated renderer webContents to multiplex across).
import type { Api } from "../../preload/index.js";
import type { DaemonResult } from "../../shared/types.js";
import * as daemon from "./daemon-api.js";

async function wrap<T>(fn: () => Promise<T>): Promise<DaemonResult<T>> {
  try {
    return { ok: true, result: await fn() };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

interface StreamHandlers {
  onData: Set<(chunk: string) => void>;
  onExit: Set<(exitCode: number | null) => void>;
}

interface StreamEntry {
  ws: WebSocket;
  handlers: StreamHandlers;
  // Sent whenever the socket opens: a pane asks for its size before the first
  // handshake finishes, and a reconnected stream has to be told again.
  size?: { cols: number; rows: number };
  // The session itself is over, as opposed to the connection to it.
  ended: boolean;
  retries: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}

const streams = new Map<number, StreamEntry>();
const connectionListeners = new Set<() => void>();

export function onConnectionChange(listener: () => void): () => void {
  connectionListeners.add(listener);
  return () => connectionListeners.delete(listener);
}

export const isStreamOpen = (id: number) => streams.get(id)?.ws.readyState === WebSocket.OPEN;

const notifyConnection = () => connectionListeners.forEach((listener) => listener());

const RESET_TERMINAL = "\x1bc";
const MAX_RETRY_MS = 10_000;

function openStream(id: number): void {
  if (streams.has(id)) return;
  const entry: StreamEntry = {
    ws: connect(id),
    handlers: { onData: new Set(), onExit: new Set() },
    ended: false,
    retries: 0,
  };
  streams.set(id, entry);
  listen(id, entry, false);
}

function connect(id: number): WebSocket {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return new WebSocket(`${proto}//${location.host}/api/terminals/${id}/stream`);
}

function listen(id: number, entry: StreamEntry, reconnected: boolean): void {
  const { ws, handlers } = entry;
  let replaying = reconnected;

  ws.onopen = () => {
    if (entry.size) ws.send(JSON.stringify({ type: "resize", ...entry.size }));
    notifyConnection();
  };

  ws.onmessage = (event) => {
    let msg: unknown;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (typeof msg !== "object" || msg === null || !("type" in msg)) return;
    const m = msg as { type: string; data?: string; exitCode?: number | null };
    if (m.type === "output" && typeof m.data === "string") {
      entry.retries = 0;
      // The daemon replays its whole buffer to a new connection.
      const data = replaying ? RESET_TERMINAL + m.data : m.data;
      replaying = false;
      for (const cb of handlers.onData) cb(data);
    } else if (m.type === "exit") {
      entry.ended = true;
      for (const cb of handlers.onExit) cb(m.exitCode ?? null);
    } else if (m.type === "error") {
      entry.ended = true;
    }
  };

  ws.onclose = () => {
    if (streams.get(id) !== entry || entry.ws !== ws) return;
    notifyConnection();
    if (entry.ended) return;
    const delay = Math.min(1000 * 2 ** entry.retries++, MAX_RETRY_MS);
    entry.retryTimer = setTimeout(() => reconnect(id, entry), delay);
  };
}

function reconnect(id: number, entry: StreamEntry): void {
  clearTimeout(entry.retryTimer);
  const stale = entry.ws;
  entry.ws = connect(id);
  stale.close();
  listen(id, entry, true);
  notifyConnection();
}

// A phone that slept or changed networks can hold a socket that still claims to
// be open, so after a long absence every stream is replaced.
const LONG_ABSENCE_MS = 20_000;
let hiddenAt: number | null = null;

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }
  const isLocal = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  const wasAway = !isLocal && hiddenAt !== null && Date.now() - hiddenAt > LONG_ABSENCE_MS;
  for (const [id, entry] of streams) {
    if (!entry.ended && (wasAway || entry.ws.readyState === WebSocket.CLOSED)) reconnect(id, entry);
  }
});

export const webApi: Api = {
  getDaemonHealth: () => wrap(daemon.fetchDaemonHealth),

  listFleet: () => wrap(daemon.fetchFleet),
  createFleetService: (input) => wrap(() => daemon.createFleetService(input)),
  setFleetServiceEnabled: (id, enabled) => wrap(() => daemon.updateFleetService(id, { enabled })),
  deleteFleetService: (id) => wrap(() => daemon.deleteFleetService(id)),

  listDevices: () => wrap(daemon.fetchDevices),
  startPairing: () => wrap(daemon.startPairing),
  revokeDevice: (id) => wrap(() => daemon.revokeDevice(id)),

  listConfigRules: () => wrap(daemon.fetchConfigRules),
  createConfigRule: (pattern, context, besiegeOnly) =>
    wrap(() => daemon.createConfigRule(pattern, context, besiegeOnly)),
  updateConfigRule: (id, fields) => wrap(() => daemon.updateConfigRule(id, fields)),
  deleteConfigRule: (id) => wrap(() => daemon.deleteConfigRule(id)),

  listNotifications: (unacknowledgedOnly) => wrap(() => daemon.fetchNotifications(unacknowledgedOnly)),
  listStatusUpdates: (limit) => wrap(() => daemon.fetchStatusUpdates(limit)),
  acknowledgeNotification: (id) => wrap(() => daemon.acknowledgeNotification(id)),

  overseer: <T>(path: string, body?: object) => wrap(() => daemon.callOverseer<T>(path, body)),

  listCampaigns: (includeArchived) => wrap(() => daemon.fetchCampaigns(includeArchived)),
  listSteps: (campaignId) => wrap(() => daemon.fetchSteps(campaignId)),
  createStep: (campaignId, name, stepOrder) => wrap(() => daemon.createStep(campaignId, name, stepOrder)),
  updateStep: (campaignId, stepId, name) => wrap(() => daemon.updateStep(campaignId, stepId, name)),
  deleteStep: (campaignId, stepId) => wrap(() => daemon.deleteStep(campaignId, stepId)),
  listCampaignPrs: (campaignId, needsMe) =>
    wrap(() => daemon.fetchCampaignPrs(campaignId, needsMe ? "needs-me" : undefined)),
  deletePr: (id) => wrap(() => daemon.deletePr(id)),
  listCampaignClaims: (campaignId) => wrap(() => daemon.fetchCampaignClaims(campaignId)),
  listRepos: (campaignId) => wrap(() => daemon.fetchRepos(campaignId)),
  setRepoPinned: (campaignId, repoId, pinned) => wrap(() => daemon.setRepoPinned(campaignId, repoId, pinned)),
  syncCampaign: (campaignId) => wrap(() => daemon.triggerCampaignSync(campaignId)),
  createCampaign: (name, description, defaultDir) => wrap(() => daemon.createCampaign(name, description, defaultDir)),
  updateCampaign: (id, fields) => wrap(() => daemon.updateCampaign(id, fields)),
  archiveCampaign: (id) => wrap(() => daemon.archiveCampaign(id)),
  unarchiveCampaign: (id) => wrap(() => daemon.unarchiveCampaign(id)),
  deleteCampaign: (id) => wrap(() => daemon.deleteCampaign(id)),

  releaseClaim: (prId) => wrap(() => daemon.releasePrClaim(prId)),

  listAllSessions: () => wrap(daemon.listAllSessions),
  listTerminals: (campaignId) => wrap(() => daemon.listTerminals(campaignId)),
  createTerminal: (campaignId, cwd, label, agentAdapterName, yolo, extraArgs, resumeFromTerminalId, host, taskSlug) =>
    wrap(() =>
      daemon.createTerminal(campaignId, cwd, label, agentAdapterName, yolo, extraArgs, resumeFromTerminalId, host, taskSlug),
    ),
  killTerminal: (id) => wrap(() => daemon.killTerminal(id)),
  getTerminalByAgentSession: (agentSessionId) => wrap(() => daemon.getTerminalByAgentSession(agentSessionId)),
  deleteTerminal: (id) => wrap(() => daemon.deleteTerminal(id)),

  listAgentAdapters: () => wrap(daemon.fetchAgentAdapters),

  listLayouts: (campaignId) => wrap(() => daemon.fetchLayouts(campaignId)),
  createLayout: (campaignId, name, tree) => wrap(() => daemon.createLayout(campaignId, name, tree)),
  updateLayout: (id, fields) => wrap(() => daemon.updateLayout(id, fields)),
  deleteLayout: (id) => wrap(() => daemon.deleteLayout(id)),
  listDirectory: (host, path) => wrap(() => daemon.fetchDirectory(host, path)),
  readFile: (host, path) => wrap(() => daemon.fetchFile(host, path)),
  writeFile: (host, path, content, expectedMtimeMs) => wrap(() => daemon.saveFile(host, path, content, expectedMtimeMs)),

  listTasks: () => wrap(daemon.fetchTasks),
  completeTask: (slug) => wrap(() => daemon.completeTask(slug)),
  listGalleries: (campaignId) => wrap(() => daemon.fetchGalleries(campaignId)),
  galleryImageUrl: (slug, name, sha256) => `/api/local/gallery/${slug}/${name}?sha256=${sha256}`,

  openTerminalStream: async (id) => {
    openStream(id);
  },
  closeTerminalStream: async (id) => {
    const entry = streams.get(id);
    if (!entry) return;
    streams.delete(id);
    clearTimeout(entry.retryTimer);
    entry.ws.close();
  },
  writeTerminal: async (id, data) => {
    const ws = streams.get(id)?.ws;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "input", data }));
  },
  resizeTerminal: async (id, cols, rows) => {
    const entry = streams.get(id);
    if (!entry) return;
    entry.size = { cols, rows };
    if (entry.ws.readyState === WebSocket.OPEN) entry.ws.send(JSON.stringify({ type: "resize", cols, rows }));
  },

  // Electron's shell.openExternal has no browser equivalent — window.open
  // is the closest thing, though unlike the Electron IPC path it's still
  // subject to the browser's own popup blocker for calls beyond the first
  // per click.
  openExternal: async (url) => {
    window.open(url, "_blank", "noopener,noreferrer");
  },

  // No custom window chrome or Electron zoom API in a browser tab — App's
  // `chrome={false}` keeps these from ever being called.
  minimizeWindow: async () => {},
  toggleMaximizeWindow: async () => {},
  closeWindow: async () => {},
  isWindowMaximized: async () => false,
  zoomIn: async () => {},
  zoomOut: async () => {},
  zoomReset: async () => {},
  onWindowMaximizeChanged: () => () => {},

  attachTerminal: (id, onData, onExit) => {
    openStream(id);
    const entry = streams.get(id);
    if (!entry) return () => {};
    entry.handlers.onData.add(onData);
    entry.handlers.onExit.add(onExit);
    return () => {
      entry.handlers.onData.delete(onData);
      entry.handlers.onExit.delete(onExit);
    };
  },
};

// Phones paired with the control plane. Each holds its own token, so one can
// be revoked without touching the fleet's shared one.
import { createHash, randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import type Database from "better-sqlite3";

const PAIRING_TTL_MS = 5 * 60_000;
// Writing the time on every poll would be a DB write every few seconds.
const SEEN_RESOLUTION_MS = 60_000;

export interface Device {
  id: number;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const COLUMNS = "id, name, created_at AS createdAt, last_seen_at AS lastSeenAt";

export const listDevices = (db: Database.Database) =>
  db.prepare(`SELECT ${COLUMNS} FROM devices ORDER BY id`).all() as Device[];

// One at a time: showing a new code invalidates the previous one.
let pairing: { hash: string; expiresAt: number } | null = null;

export function startPairing(now = Date.now()): { code: string; expiresAt: string } {
  const code = randomBytes(16).toString("hex");
  pairing = { hash: sha256(code), expiresAt: now + PAIRING_TTL_MS };
  return { code, expiresAt: new Date(pairing.expiresAt).toISOString() };
}

export function pairDevice(
  db: Database.Database,
  code: string,
  name: string,
  now = Date.now(),
): { device: Device; token: string } | null {
  if (!pairing || now > pairing.expiresAt || sha256(code) !== pairing.hash) return null;
  pairing = null;
  const token = randomBytes(32).toString("hex");
  const device = db
    .prepare(`INSERT INTO devices (name, token_hash, created_at) VALUES (?, ?, ?) RETURNING ${COLUMNS}`)
    .get(name, sha256(token), new Date(now).toISOString()) as Device;
  return { device, token };
}

export function authenticateDevice(db: Database.Database, token: string, now = Date.now()): number | null {
  const device = db.prepare(`SELECT ${COLUMNS} FROM devices WHERE token_hash = ?`).get(sha256(token)) as
    | Device
    | undefined;
  if (!device) return null;
  if (!device.lastSeenAt || now - Date.parse(device.lastSeenAt) > SEEN_RESOLUTION_MS) {
    db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(new Date(now).toISOString(), device.id);
  }
  return device.id;
}

const connections = new Map<number, Set<Duplex>>();

export function trackConnection(deviceId: number, socket: Duplex): void {
  const sockets = connections.get(deviceId) ?? new Set();
  if (sockets.has(socket)) return;
  connections.set(deviceId, sockets.add(socket));
  socket.once("close", () => {
    sockets.delete(socket);
    if (sockets.size === 0 && connections.get(deviceId) === sockets) connections.delete(deviceId);
  });
}

// A terminal stream is only authenticated when it opens, so it has to be cut.
export function revokeDevice(db: Database.Database, id: number): boolean {
  const { changes } = db.prepare("DELETE FROM devices WHERE id = ?").run(id);
  for (const socket of connections.get(id) ?? []) socket.destroy();
  return changes > 0;
}

// Everything the app calls, by route pattern. What isn't listed is refused, so
// a new route is out of a phone's reach until someone adds it here.
const DEVICE_ROUTES = new Set([
  "GET /health",
  "GET /campaigns",
  "GET /agents",
  "GET /fleet/hosts",
  "POST /campaigns/:campaignId/terminals",
  "GET /terminal-sessions",
  "GET /terminals/:id/stream",
  "POST /terminals/:id/kill",
  "POST /notifications/:id/ack",
]);

export const deviceMayCall = (method: string, route: string | undefined) =>
  DEVICE_ROUTES.has(`${method} ${route ?? ""}`);

import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { listDevices, pairDevice, revokeDevice, startPairing } from "../devices.js";
import { advertisedUrl } from "../heartbeat.js";

export const PAIR_ROUTE = "/devices/pair";

export function registerDeviceRoutes(app: FastifyInstance, db: Database.Database) {
  app.get("/devices", async () => listDevices(db));

  app.post("/devices/pairing", async (_req, reply) => {
    // A follower only answers this itself while the control plane is down, and
    // a phone paired with it would see none of the fleet.
    if (process.env.BESIEGE_PRIMARY_URL) {
      reply.code(503);
      return { error: "the control plane is unreachable" };
    }
    const url = advertisedUrl();
    if (!url) {
      reply.code(409);
      return { error: "set BESIEGE_TCP_HOST to this machine's Tailscale IP and BESIEGE_TCP_PORT, then restart the daemon" };
    }
    const { code, expiresAt } = startPairing();
    return { uri: `besiege://pair?${new URLSearchParams({ url, code })}`, expiresAt };
  });

  app.post<{ Body: { code?: unknown; name?: unknown } | null }>(PAIR_ROUTE, async (req, reply) => {
    const { code, name } = req.body ?? {};
    if (typeof code !== "string" || typeof name !== "string" || !name.trim()) {
      reply.code(400);
      return { error: "code and name are required" };
    }
    const paired = pairDevice(db, code, name.trim().slice(0, 80));
    if (!paired) {
      reply.code(403);
      return { error: "this pairing code is wrong, used or expired" };
    }
    reply.code(201);
    return paired;
  });

  app.delete<{ Params: { id: string } }>("/devices/:id", async (req, reply) => {
    if (!revokeDevice(db, Number(req.params.id))) {
      reply.code(404);
      return { error: "not found" };
    }
    reply.code(204);
  });
}

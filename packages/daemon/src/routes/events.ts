import type { ServerResponse } from "node:http";
import type { FastifyInstance } from "fastify";
import { lastInteraction, onInteraction } from "../activity.js";

// The dispatcher drops upstream requests that stay silent for 10 seconds.
const KEEPALIVE_MS = 5000;

const interaction = (at: number) => `event: interaction\ndata: ${JSON.stringify({ at: new Date(at).toISOString() })}\n\n`;

export function registerEventRoutes(app: FastifyInstance) {
  const open = new Set<ServerResponse>();

  // Server-sent events, so a client can sleep until something happens instead
  // of polling. `interaction`: a person typed or clicked in a session on any
  // host. The latest one is sent on connect.
  app.get("/events", (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.write(": connected\n\n");
    const last = lastInteraction();
    if (last !== null) res.write(interaction(last));
    const off = onInteraction((at) => res.write(interaction(at)));
    const keepalive = setInterval(() => res.write(": keepalive\n\n"), KEEPALIVE_MS);
    open.add(res);
    res.on("close", () => {
      off();
      clearInterval(keepalive);
      open.delete(res);
    });
  });

  // Otherwise closing the server waits for these forever.
  app.addHook("preClose", async () => {
    for (const res of open) res.end();
  });
}

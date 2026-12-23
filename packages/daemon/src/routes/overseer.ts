import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

const TIMEOUT_MS = 5000;

const overseerSocket = () => join(process.env.OVERSEER_HOME ?? join(homedir(), ".overseer"), "overseer.sock");

// Passes /overseer/* through to Overseer, which runs next to the control plane
// and has no network listener of its own.
export function registerOverseerRoutes(app: FastifyInstance) {
  app.route({
    method: ["GET", "POST"],
    url: "/overseer/*",
    handler: (req, reply) => {
      const payload = req.method === "POST" ? JSON.stringify(req.body ?? {}) : undefined;
      return new Promise((resolve) => {
        const unavailable = () => resolve(reply.code(503).send({ error: "Overseer isn't running" }));
        const upstream = request(
          {
            socketPath: overseerSocket(),
            path: req.url.slice("/overseer".length),
            method: req.method,
            timeout: TIMEOUT_MS,
            headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : undefined,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("error", unavailable);
            res.on("end", () => resolve(reply.code(res.statusCode ?? 502).type("application/json").send(Buffer.concat(chunks))));
          },
        );
        upstream.on("timeout", () => upstream.destroy(new Error("timed out")));
        upstream.on("error", unavailable);
        upstream.end(payload);
      });
    },
  });
}

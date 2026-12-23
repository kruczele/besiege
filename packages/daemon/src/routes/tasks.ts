import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { completeTask, createTask, listTasks, readTask } from "../tasks.js";
import { hostId } from "../host.js";

export function registerTaskRoutes(app: FastifyInstance, db: Database.Database) {
  app.get("/tasks", async () => {
    const running = new Set(
      db
        .prepare("SELECT DISTINCT task_slug FROM terminal_sessions WHERE status = 'active' AND task_slug IS NOT NULL")
        .pluck()
        .all(),
    );
    return (await listTasks()).map((h) => ({ ...h, hostId, inProgress: running.has(h.slug) }));
  });

  app.post<{ Body: { title?: string; content?: string } }>("/tasks", async (req, reply) => {
    const { title, content } = req.body ?? {};
    if (typeof title !== "string" || typeof content !== "string" || !title.trim() || !content.trim()) {
      reply.code(400);
      return { error: "title and content are required" };
    }
    reply.code(201);
    return createTask(title.trim().replace(/\s+/g, " "), content);
  });

  app.get<{ Params: { slug: string } }>("/tasks/:slug/content", async (req, reply) => {
    const content = await readTask(req.params.slug);
    if (content === null) {
      reply.code(404);
      return { error: "no active task with that slug" };
    }
    reply.type("text/markdown; charset=utf-8");
    return content;
  });

  app.post<{ Params: { slug: string } }>("/tasks/:slug/complete", async (req, reply) => {
    if (!(await completeTask(req.params.slug))) {
      reply.code(404);
      return { error: "no active task with that slug" };
    }
    return { ok: true };
  });
}

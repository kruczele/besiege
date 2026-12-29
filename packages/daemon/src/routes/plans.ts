import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { autoTagPlan, buildProjectMap, detectProject, PLAN_STATUSES, slugify, type PlanProgressEntry, type PlanStatus } from "../plans.js";

interface PlanRow {
  id: number;
  slug: string;
  project: string;
  title: string;
  summary: string;
  body: string;
  status: PlanStatus;
  areas: string;
  progress: string;
  campaign_id: number | null;
  session_id: string | null;
  host_id: string | null;
  cwd: string | null;
  created_at: string;
  updated_at: string;
}

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function toIndexEntry(row: PlanRow) {
  const areas = parseJsonArray<string>(row.areas);
  const progress = parseJsonArray<PlanProgressEntry>(row.progress);
  return {
    id: row.id,
    slug: row.slug,
    project: row.project,
    title: row.title,
    summary: row.summary,
    status: row.status,
    areas,
    progressCount: progress.length,
    lastProgress: progress.at(-1) ?? null,
    campaignId: row.campaign_id,
    sessionId: row.session_id,
    hostId: row.host_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toFullPlan(row: PlanRow) {
  return {
    ...toIndexEntry(row),
    body: row.body,
    progress: parseJsonArray<PlanProgressEntry>(row.progress),
    cwd: row.cwd,
  };
}

function isPlanStatus(v: unknown): v is PlanStatus {
  return typeof v === "string" && (PLAN_STATUSES as readonly string[]).includes(v);
}

function findPlan(db: Database.Database, slugOrId: string): PlanRow | undefined {
  if (/^\d+$/.test(slugOrId)) {
    const byId = db.prepare("SELECT * FROM plans WHERE id = ?").get(Number(slugOrId)) as PlanRow | undefined;
    if (byId) return byId;
  }
  return db.prepare("SELECT * FROM plans WHERE slug = ?").get(slugOrId) as PlanRow | undefined;
}

function uniqueSlug(db: Database.Database, base: string): string {
  const clean = slugify(base);
  if (!db.prepare("SELECT 1 FROM plans WHERE slug = ?").get(clean)) return clean;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${clean}-${i}`;
    if (!db.prepare("SELECT 1 FROM plans WHERE slug = ?").get(candidate)) return candidate;
  }
  return `${clean}-${Date.now()}`;
}

function mergeAreas(explicit: string[] | undefined, auto: string[]): string[] {
  const set = new Set<string>();
  for (const a of explicit ?? []) {
    const clean = a.trim().toLowerCase();
    if (clean) set.add(clean);
  }
  for (const a of auto) {
    if (a) set.add(a);
  }
  return [...set].slice(0, 12);
}

export function registerPlanRoutes(app: FastifyInstance, db: Database.Database) {
  // Lightweight index query — never returns `body`, so Overseer can find
  // relevant plans efficiently without reading full plan files.
  app.get<{
    Querystring: { project?: string; area?: string; tag?: string; status?: string; q?: string; limit?: string };
  }>("/plans", async (req) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const where: string[] = [];
    const params: unknown[] = [];

    if (req.query.project?.trim()) {
      where.push("LOWER(project) = LOWER(?)");
      params.push(req.query.project.trim());
    }

    if (req.query.status?.trim()) {
      const statuses = req.query.status
        .split(",")
        .map((s) => s.trim())
        .filter(isPlanStatus);
      if (statuses.length > 0) {
        where.push(`status IN (${statuses.map(() => "?").join(", ")})`);
        params.push(...statuses);
      }
    }

    const sql = `SELECT * FROM plans ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, id DESC`;
    const rows = db.prepare(sql).all(...params) as PlanRow[];

    const areaFilter = (req.query.area ?? req.query.tag)?.trim().toLowerCase();
    const q = req.query.q?.trim().toLowerCase();

    const filtered = rows.filter((row) => {
      const areas = parseJsonArray<string>(row.areas);
      if (areaFilter && !areas.some((a) => a.toLowerCase() === areaFilter)) return false;
      if (q) {
        const hay = `${row.title}\n${row.summary}\n${row.project}\n${areas.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return filtered.slice(0, limit).map(toIndexEntry);
  });

  app.get<{ Params: { slugOrId: string } }>("/plans/:slugOrId", async (req, reply) => {
    const row = findPlan(db, req.params.slugOrId);
    if (!row) {
      reply.code(404);
      return { error: `plan '${req.params.slugOrId}' not found` };
    }
    return toFullPlan(row);
  });

  app.post<{
    Body: {
      slug?: string;
      project?: string;
      cwd?: string;
      title?: string;
      summary?: string;
      body?: string;
      status?: string;
      areas?: string[];
      campaignId?: number | string | null;
      sessionId?: string | null;
      hostId?: string | null;
    };
  }>("/plans", async (req, reply) => {
    const b = req.body ?? {};
    if (!b.title?.trim() || !b.summary?.trim() || !b.body?.trim()) {
      reply.code(400);
      return { error: "title, summary, and body are required" };
    }
    const status: PlanStatus = b.status === undefined ? "planned" : isPlanStatus(b.status) ? b.status : ("invalid" as PlanStatus);
    if (!isPlanStatus(status)) {
      reply.code(400);
      return { error: `status must be one of ${PLAN_STATUSES.join(", ")}` };
    }

    const cwd = b.cwd?.trim() || null;
    const project = b.project?.trim() || (cwd ? detectProject(cwd) : "unknown");
    const autoAreas = cwd ? autoTagPlan(buildProjectMap(cwd, project), `${b.title}\n${b.summary}\n${b.body}`) : [];
    const areas = mergeAreas(b.areas, autoAreas);
    const campaignId = b.campaignId != null && b.campaignId !== "" ? Number(b.campaignId) : null;
    const now = new Date().toISOString();

    const existing = b.slug?.trim() ? findPlan(db, b.slug.trim()) : undefined;
    if (existing) {
      db.prepare(
        `UPDATE plans
         SET project = ?, title = ?, summary = ?, body = ?, status = ?, areas = ?,
             campaign_id = COALESCE(?, campaign_id), session_id = COALESCE(?, session_id),
             host_id = COALESCE(?, host_id), cwd = COALESCE(?, cwd), updated_at = ?
         WHERE id = ?`,
      ).run(
        project,
        b.title.trim(),
        b.summary.trim(),
        b.body.trim(),
        status,
        JSON.stringify(areas),
        Number.isFinite(campaignId) ? campaignId : null,
        b.sessionId?.trim() ?? null,
        b.hostId?.trim() ?? null,
        cwd,
        now,
        existing.id,
      );
      const updated = db.prepare("SELECT * FROM plans WHERE id = ?").get(existing.id) as PlanRow;
      return toFullPlan(updated);
    }

    const slug = b.slug?.trim() ? slugify(b.slug.trim()) : uniqueSlug(db, `${project.split("/").pop() ?? project}-${b.title}`);
    const info = db
      .prepare(
        `INSERT INTO plans (slug, project, title, summary, body, status, areas, progress, campaign_id, session_id, host_id, cwd, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        slug,
        project,
        b.title.trim(),
        b.summary.trim(),
        b.body.trim(),
        status,
        JSON.stringify(areas),
        Number.isFinite(campaignId) ? campaignId : null,
        b.sessionId?.trim() ?? null,
        b.hostId?.trim() ?? null,
        cwd,
        now,
        now,
      );
    const created = db.prepare("SELECT * FROM plans WHERE id = ?").get(info.lastInsertRowid) as PlanRow;
    reply.code(201);
    return toFullPlan(created);
  });

  app.patch<{
    Params: { slugOrId: string };
    Body: {
      title?: string;
      summary?: string;
      body?: string;
      status?: string;
      areas?: string[];
      note?: string;
      sessionId?: string | null;
      cwd?: string | null;
    };
  }>("/plans/:slugOrId", async (req, reply) => {
    const existing = findPlan(db, req.params.slugOrId);
    if (!existing) {
      reply.code(404);
      return { error: `plan '${req.params.slugOrId}' not found` };
    }
    const b = req.body ?? {};
    if (b.status !== undefined && !isPlanStatus(b.status)) {
      reply.code(400);
      return { error: `status must be one of ${PLAN_STATUSES.join(", ")}` };
    }

    const title = b.title?.trim() || existing.title;
    const summary = b.summary?.trim() || existing.summary;
    const body = b.body?.trim() || existing.body;
    const status = (b.status as PlanStatus | undefined) ?? existing.status;
    const cwd = b.cwd?.trim() || existing.cwd;
    const now = new Date().toISOString();

    let areas = parseJsonArray<string>(existing.areas);
    if (b.areas !== undefined) {
      const autoAreas = cwd ? autoTagPlan(buildProjectMap(cwd, existing.project), `${title}\n${summary}\n${body}`) : [];
      areas = mergeAreas(b.areas, autoAreas);
    } else if ((b.title || b.summary || b.body) && cwd) {
      const autoAreas = autoTagPlan(buildProjectMap(cwd, existing.project), `${title}\n${summary}\n${body}`);
      areas = mergeAreas(areas, autoAreas);
    }

    const progress = parseJsonArray<PlanProgressEntry>(existing.progress);
    if (b.note?.trim()) {
      progress.push({
        at: now,
        sessionId: b.sessionId?.trim() ?? null,
        note: b.note.trim(),
      });
    }

    db.prepare(
      `UPDATE plans
       SET title = ?, summary = ?, body = ?, status = ?, areas = ?, progress = ?,
           session_id = COALESCE(?, session_id), cwd = COALESCE(?, cwd), updated_at = ?
       WHERE id = ?`,
    ).run(
      title,
      summary,
      body,
      status,
      JSON.stringify(areas),
      JSON.stringify(progress),
      b.sessionId?.trim() ?? null,
      cwd,
      now,
      existing.id,
    );

    const updated = db.prepare("SELECT * FROM plans WHERE id = ?").get(existing.id) as PlanRow;
    return toFullPlan(updated);
  });
}

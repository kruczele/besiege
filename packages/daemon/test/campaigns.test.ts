import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

process.env.BESIEGE_STATE_DIR = mkdtempSync(join(tmpdir(), "besiege-test-"));
const { startDispatcher } = await import("../src/dispatcher.js");
const { openDb } = await import("../src/db.js");
const { buildServer } = await import("../src/server.js");

it("sets, rejects and clears a campaign icon", async () => {
  const db = openDb();
  const app = await buildServer(db);
  const { id } = (await app.inject({ method: "POST", url: "/campaigns", payload: { name: "Atlas" } })).json();
  const setIcon = (icon: unknown) => app.inject({ method: "PATCH", url: `/campaigns/${id}`, payload: { icon } });

  for (const icon of ["🛡️", "👩🏽‍💻", "B2", "data:image/png;base64,iVBORw0KGgo=", null]) assert.equal((await setIcon(icon)).json().icon, icon);
  for (const icon of ["abc", "", " ", 5, "data:image/svg+xml;base64,PHN2Zz4=", `data:image/png;base64,${"A".repeat(70_000)}`]) assert.equal((await setIcon(icon)).statusCode, 400);

  await app.close();
  db.close();
});

it("shows an icon set on one device to another one with the same primary", async (t) => {
  const db = openDb();
  const primary = await buildServer(db, null, null, ["secret"]);
  t.after(async () => {
    primary.server.closeAllConnections();
    await primary.close();
    db.close();
  });
  const primaryUrl = await primary.listen({ host: "127.0.0.1", port: 0 });
  const { id } = db.prepare("INSERT INTO campaigns (name, created_at) VALUES ('Shared', 'x') RETURNING id").get() as { id: number };

  const device = async (name: string) => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const { port } = probe.address() as AddressInfo;
    await new Promise((r) => probe.close(r));
    const dir = mkdtempSync(join(tmpdir(), `besiege-${name}-`));
    const dispatcher = startDispatcher({
      publicSocketPath: join(dir, "public.sock"),
      internalSocketPath: join(dir, "none.sock"),
      primaryUrl,
      primaryToken: "secret",
      clientTcp: { port, token: name },
    });
    t.after(() => dispatcher.close());
    const call = (path: string, init?: RequestInit) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${name}`, "Content-Type": "application/json" },
      });
    for (let i = 0; i < 100; i++) {
      if (await call("/health").then((r) => r.ok, () => false)) return call;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`${name} never reached the primary`);
  };
  const [x, y] = await Promise.all([device("x"), device("y")]);

  const set = await x(`/campaigns/${id}`, { method: "PATCH", body: JSON.stringify({ icon: "🚀" }) });
  assert.equal(set.status, 200);
  const seen = (await (await y("/campaigns")).json()) as { id: number; icon: string | null }[];
  assert.equal(seen.find((c) => c.id === id)?.icon, "🚀");
});

it("deletes a campaign whose PRs, with and without a step, have claims and pending tasks", async (t) => {
  const db = openDb();
  const app = await buildServer(db);
  t.after(async () => {
    await app.close();
    db.close();
  });
  const insert = (sql: string, ...args: unknown[]) => (db.prepare(`${sql} RETURNING id`).get(...args) as { id: number }).id;
  const seed = (name: string) => {
    const campaign = insert("INSERT INTO campaigns (name, created_at) VALUES (?, 'x')", name);
    const step = insert("INSERT INTO campaign_steps (campaign_id, name, step_order, created_at) VALUES (?, 's', 1, 'x')", campaign);
    const repo = insert("INSERT INTO campaign_repos (campaign_id, github_full_name, created_at) VALUES (?, 'a/b', 'x')", campaign);
    const task = insert("INSERT INTO task_definitions (step_id, name, context, since, created_at) VALUES (?, 't', 'c', 'x', 'x')", step);
    const prs = [step, null].map((stepId) => {
      const pr = insert("INSERT INTO prs (step_id, repo_id, created_at) VALUES (?, ?, 'x')", stepId, repo);
      insert("INSERT INTO pr_claims (pr_id, agent_id, session_id, claimed_at, heartbeat_at) VALUES (?, 'a', 's', 'x', 'x')", pr);
      insert("INSERT INTO pr_pending_tasks (pr_id, task_definition_id, created_at) VALUES (?, ?, 'x')", pr, task);
      return pr;
    });
    return { campaign, prs };
  };
  const doomed = seed("Doomed");
  const kept = seed("Kept");

  const res = await app.inject({ method: "DELETE", url: `/campaigns/${doomed.campaign}` });
  assert.equal(res.statusCode, 204, res.body);
  assert.equal(db.prepare("SELECT 1 FROM campaigns WHERE id = ?").get(doomed.campaign), undefined);
  const prIds = (table: string) =>
    (db.prepare(`SELECT pr_id FROM ${table} ORDER BY pr_id`).all() as { pr_id: number }[]).map((r) => r.pr_id);
  assert.deepEqual(prIds("pr_claims"), kept.prs);
  assert.deepEqual(prIds("pr_pending_tasks"), kept.prs);
});

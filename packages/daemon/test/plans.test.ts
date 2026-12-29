import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { migrations } from "../src/migrations/index.js";
import { buildServer } from "../src/server.js";
import { autoTagPlan, buildProjectMap } from "../src/plans.js";

test("static project map and auto-tagging match repo structure and .besiege-map.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "besiege-plan-map-"));
  try {
    mkdirSync(join(dir, "packages/daemon/src/routes"), { recursive: true });
    mkdirSync(join(dir, "packages/gui/src/components"), { recursive: true });
    writeFileSync(join(dir, "packages/daemon/src/routes/plans.ts"), "");
    writeFileSync(join(dir, "packages/gui/src/components/Sidebar.tsx"), "");
    writeFileSync(
      join(dir, ".besiege-map.json"),
      JSON.stringify({ areas: { billing: ["invoice", "stripe", "payout"] } }),
    );

    const map = buildProjectMap(dir, "kruczele/demo");
    const tags = autoTagPlan(map, "Add stripe invoice retry to daemon routes and plans");
    assert.ok(tags.includes("billing"), `expected billing in ${tags}`);
    assert.ok(tags.includes("daemon"), `expected daemon in ${tags}`);
    assert.ok(tags.includes("routes"), `expected routes in ${tags}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plans HTTP API creates, auto-tags, queries lightweight index, and appends progress", async () => {
  const dir = mkdtempSync(join(tmpdir(), "besiege-plans-api-"));
  mkdirSync(join(dir, "src/auth"), { recursive: true });
  writeFileSync(join(dir, "src/auth/oauth.ts"), "");

  const db = new Database(":memory:");
  for (const m of migrations) {
    if (m.disableForeignKeys) db.pragma("foreign_keys = OFF");
    db.exec(m.sql);
    m.after?.(db);
    if (m.disableForeignKeys) db.pragma("foreign_keys = ON");
  }
  const app = await buildServer(db);

  try {
    // Create plan
    const createRes = await app.inject({
      method: "POST",
      url: "/plans",
      payload: {
        cwd: dir,
        project: "kruczele/app",
        title: "OAuth token refresh",
        summary: "Refresh expired OAuth tokens before API calls.",
        body: "## Steps\n1. Refresh oauth tokens in src/auth/oauth.ts\n2. Retry 401 once.",
      },
    });
    assert.equal(createRes.statusCode, 201);
    const created = createRes.json();
    assert.equal(created.status, "planned");
    assert.equal(created.project, "kruczele/app");
    assert.ok(created.areas.includes("auth"), `expected auth tag in ${JSON.stringify(created.areas)}`);

    // Lightweight index does not include full body
    const listRes = await app.inject({ method: "GET", url: "/plans?area=auth&status=planned,in_progress" });
    assert.equal(listRes.statusCode, 200);
    const list = listRes.json();
    assert.equal(list.length, 1);
    assert.equal(list[0].slug, created.slug);
    assert.equal("body" in list[0], false);

    // Append progress and move to in_progress
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/plans/${created.slug}`,
      payload: {
        status: "in_progress",
        note: "Implemented refresh helper; retry middleware still pending.",
        sessionId: "sess-1",
      },
    });
    assert.equal(patchRes.statusCode, 200);
    const patched = patchRes.json();
    assert.equal(patched.status, "in_progress");
    assert.equal(patched.progress.length, 1);
    assert.match(patched.progress[0].note, /retry middleware/);

    // Full plan read includes body and progress
    const getRes = await app.inject({ method: "GET", url: `/plans/${created.slug}` });
    assert.equal(getRes.statusCode, 200);
    const full = getRes.json();
    assert.match(full.body, /Refresh oauth tokens/);
    assert.equal(full.progress.length, 1);
  } finally {
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

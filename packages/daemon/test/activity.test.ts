import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Heartbeat, HeartbeatExec } from "../src/heartbeat.js";

process.env.BESIEGE_STATE_DIR = mkdtempSync(join(tmpdir(), "besiege-test-"));
const { activityOf, recordActivity } = await import("../src/activity.js");
const { openDb } = await import("../src/db.js");
const { buildServer } = await import("../src/server.js");

const T = Date.parse("2026-01-01T00:00:00Z");
const beat = (hostId: string, execs: Record<string, number | undefined>) =>
  ({
    hostId,
    execs: Object.entries(execs).map(([execId, silentMs]) => ({ execId, silentMs, status: "active" }) as HeartbeatExec),
  }) as Heartbeat;
const row = (exec_id: string | null) => ({ status: "active", placement_status: "placed", exec_id }) as const;
const ask = { id: 1, message: "Which branch?", kind: "agent", createdAt: "2026-01-01T00:00:00Z" };
const at = (execId: string, open: typeof ask | null = null, now = T) => activityOf(row(execId), open, now).activity;

describe("activityOf", () => {
  it("tells working, idle and waiting apart", () => {
    recordActivity(beat("a", { busy: 500, quiet: 60_000 }), T);
    assert.equal(at("busy"), "working");
    assert.equal(at("quiet"), "idle");
    assert.equal(at("quiet", ask), "waiting");
    assert.equal(at("busy", ask), "working", "a stale notification doesn't hide that the agent moved on");
    assert.equal(at("quiet", { ...ask, kind: "fleet" }), "idle", "only the agent itself can be waiting");
  });

  it("doesn't take the gap between heartbeats for silence", () => {
    recordActivity(beat("a", { busy: 6000 }), T);
    assert.equal(at("busy", null, T + 5000), "working");
  });

  it("says unknown rather than guess", () => {
    recordActivity(beat("a", { x: 100, old: undefined }), T);
    assert.equal(at("never-seen"), "unknown");
    assert.equal(at("old"), "unknown", "host runs a daemon that doesn't report silence");
    assert.equal(at("x", null, T + 60_000), "unknown", "host stopped reporting");
    recordActivity(beat("b", { y: 100 }), T);
    assert.equal(at("x"), "working", "another host's heartbeat leaves it alone");
    recordActivity(beat("a", {}), T);
    assert.equal(at("x"), "unknown", "its own host no longer has it");
  });

  it("reports starting and exited from the row", () => {
    assert.equal(activityOf({ ...row(null), placement_status: "placing" }, null).activity, "starting");
    assert.equal(activityOf({ ...row("busy"), status: "exited" }, ask).activity, "exited");
  });
});

describe("GET /terminal-sessions", () => {
  it("lists sessions across campaigns with activity, open notification and last report", async () => {
    const db = openDb();
    const app = await buildServer(db);
    const campaign = db.prepare("INSERT INTO campaigns (name, created_at) VALUES (?, 'now')");
    const session = db.prepare(
      `INSERT INTO terminal_sessions (campaign_id, cwd, status, created_at, agent_session_id, exec_id, placement_status)
       VALUES (?, '/r', ?, 'now', ?, ?, 'placed')`,
    );
    const one = campaign.run("One").lastInsertRowid;
    const two = campaign.run("Two").lastInsertRowid;
    session.run(one, "active", "s1", "e1");
    session.run(two, "active", "s2", "e2");
    session.run(two, "exited", "s3", null);
    recordActivity(beat("h", { e1: 100, e2: 90_000 }));
    for (const summary of ["Started", "Tests pass"]) {
      await app.inject({ method: "POST", url: "/status-updates", payload: { sessionId: "s1", summary } });
    }
    const note = await app.inject({ method: "POST", url: "/notifications", payload: { sessionId: "s2", message: "Which branch?" } });

    const list = async (q = "") => (await app.inject(`/terminal-sessions${q}`)).json();
    const [s2, s1] = await list();
    assert.deepEqual([s1.campaignName, s1.activity, s1.lastReport.summary, s1.notification], ["One", "working", "Tests pass", null]);
    assert.deepEqual([s2.campaignName, s2.activity, s2.lastReport, s2.notification.message], ["Two", "waiting", null, "Which branch?"]);

    await app.inject({ method: "POST", url: `/notifications/${note.json().id}/ack` });
    assert.equal((await list())[0].activity, "idle");
    assert.equal((await list("?status=all")).length, 3);
    assert.deepEqual((await list("?status=exited")).map((s: { activity: string }) => s.activity), ["exited"]);
    assert.equal((await app.inject("/terminal-sessions?status=bogus")).statusCode, 400);
    await app.close();
    db.close();
  });
});

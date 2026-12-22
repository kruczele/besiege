import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Heartbeat, HeartbeatExec } from "../src/heartbeat.js";

process.env.BESIEGE_STATE_DIR = mkdtempSync(join(tmpdir(), "besiege-test-"));
const { activityOf, recordActivity } = await import("../src/activity.js");
const { isFromPerson } = await import("../src/pty-host.js");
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

describe("isFromPerson", () => {
  it("counts typing and clicking, not what the terminal answers by itself", () => {
    for (const data of ["a", "\r", "\x1b[A", "\x1b", "\x1b[200~pasted\x1b[201~", "\x1b[<0;10;5M", "\x1b[Ihi"]) {
      assert.equal(isFromPerson(data), true, JSON.stringify(data));
    }
    for (const data of ["\x1b[I", "\x1b[O", "\x1b[12;40R", "\x1b[?1;2c", "\x1b[?2026;2$y", "\x1b]11;rgb:00/00/00\x07", "\x1bP>|xterm\x1b\\"]) {
      assert.equal(isFromPerson(data), false, JSON.stringify(data));
    }
  });
});

describe("GET /events", () => {
  it("announces each interaction once and ends when the server closes", async () => {
    const db = openDb();
    const app = await buildServer(db);
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const typed = (agoMs: number, now: number) =>
      recordActivity({ hostId: "k", execs: [{ execId: "k1", status: "active", silentMs: 0, inputAgoMs: agoMs }] } as unknown as Heartbeat, now);
    const start = Date.now();
    typed(2000, start);
    const res = await fetch(`${base}/events`);
    typed(7003, start + 5000);
    typed(100, start + 10_000);
    recordActivity(beat("k", { k1: 0 }), start + 15_000);
    const done = res.text();
    await app.close();
    const times = [...(await done).matchAll(/event: interaction\ndata: (.*)\n/g)].map((m) => Date.parse(JSON.parse(m[1]).at) - start);
    assert.deepEqual(times, [-2000, 9900]);
    db.close();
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

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it, mock } from "node:test";
import type { Heartbeat } from "../src/heartbeat.js";

process.env.BESIEGE_STATE_DIR = mkdtempSync(join(tmpdir(), "besiege-test-"));
const { openDb } = await import("../src/db.js");
const { buildServer } = await import("../src/server.js");
const { reconcileHost } = await import("../src/terminals.js");

const db = openDb();
const app = await buildServer(db);
after(() => app.close());
db.prepare("INSERT INTO campaigns (id, name, created_at) VALUES (901, 'c', 'x')").run();

let boots = 0;
async function restart(hostId: string) {
  db.prepare(
    `INSERT INTO terminal_sessions (campaign_id, cwd, status, created_at, host_id, exec_id, placement_status)
     VALUES (901, '/', 'active', ?, ?, ?, 'placed')`,
  ).run(new Date().toISOString(), hostId, `x${++boots}`);
  await reconcileHost(db, { hostId, bootId: `b${boots}`, execs: [] as Heartbeat["execs"] } as Heartbeat, "before");
}
const open = async () =>
  (await app.inject("/notifications?unacknowledged=true")).json() as { id: number; message: string }[];

it("keeps one counting alert per restarting host until it is acknowledged", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00Z") });
  try {
    await restart("alpha");
    assert.doesNotMatch((await open())[0].message, /restarts in/);

    await restart("beta");
    for (let i = 0; i < 149; i++) {
      mock.timers.tick(600_000);
      await restart("alpha");
    }
    const alerts = await open();
    assert.equal(alerts.length, 2, "one per host");
    assert.match(alerts[0].message, /^alpha restarted .* That's 150 restarts in 25h\.$/);
    assert.match(alerts[1].message, /^beta restarted/);

    await app.inject({ method: "POST", url: `/notifications/${alerts[0].id}/ack` });
    assert.equal((await open()).length, 1, "one acknowledgement clears them all");

    await restart("alpha");
    assert.doesNotMatch((await open())[0].message, /restarts in/, "the count starts over");
  } finally {
    mock.timers.reset();
  }
});

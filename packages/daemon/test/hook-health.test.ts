import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

process.env.BESIEGE_STATE_DIR = mkdtempSync(join(tmpdir(), "besiege-test-"));
process.env.BESIEGE_HOST_ID = "primary";

const { openDb } = await import("../src/db.js");
const { checkHookHealth } = await import("../src/hook-health.js");

it("warns once per host and adapter, with paths that fit the host", () => {
  const db = openDb();
  const old = new Date(Date.now() - 60_000).toISOString();
  db.prepare("INSERT INTO campaigns (id, name, created_at) VALUES (902, 'c', ?)").run(old);
  const add = (session: string, host: string, adapter: string, placedAt: string | null, confirmedAt: string | null = null, conversation: string | null = null) =>
    db
      .prepare(
        `INSERT INTO terminal_sessions (campaign_id, cwd, status, created_at, agent_adapter_name, agent_session_id,
           host_id, placed_at, hook_confirmed_at, resume_session_id)
         VALUES (902, '/', 'active', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(old, adapter, session, host, placedAt, confirmedAt, conversation);
  const warnings = () =>
    db.prepare("SELECT session_id AS session, message FROM notifications WHERE kind = 'hooks-missing' ORDER BY id").all() as {
      session: string;
      message: string;
    }[];

  add("local", "primary", "Claude", old);
  add("remote", "other", "Claude", old);
  add("remote-again", "other", "Claude", old);
  add("remote-agy", "other", "Antigravity (agy)", old, null, "conv");
  add("agy-unprompted", "healthy", "Antigravity (agy)", old);
  add("agy-resumed", "healthy", "Antigravity (agy)", old, old, "conv2");
  add("agy-resumed", "healthy", "Antigravity (agy)", old, null, "conv2");
  add("still-placing", "waking", "Claude", null);
  add("confirmed", "healthy", "Claude", old, old);
  checkHookHealth(db);

  const [local, remote, agy, ...rest] = warnings();
  assert.deepEqual([local.session, remote.session, agy.session, rest.length], ["local", "remote", "remote-agy", 0]);
  const localHooks = join(import.meta.dirname, "..", "dist", "hooks");
  assert.match(local.message, /config on primary\./);
  assert.ok(local.message.includes(localHooks));
  for (const { message } of [remote, agy]) {
    assert.match(message, /config on other\./);
    assert.ok(!message.includes(localHooks));
    assert.match(message, /Replace \/path\/to\/besiege /);
  }

  add("later", "other", "Claude", old);
  checkHookHealth(db);
  assert.equal(warnings().length, 3);
  db.close();
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it, mock } from "node:test";
import type { Heartbeat } from "../src/heartbeat.js";

const root = mkdtempSync(join(tmpdir(), "besiege-test-"));
process.env.BESIEGE_STATE_DIR = root;
process.env.HOME = root;
writeFileSync(join(root, "agy"), '#!/bin/sh\n[ "$1" = mcp ] || exec cat\n');
chmodSync(join(root, "agy"), 0o755);
process.env.PATH = `${root}:${process.env.PATH}`;
const cacheDir = join(root, ".gemini/antigravity-cli/cache");
mkdirSync(cacheDir, { recursive: true });
const setCache = (id: string) => writeFileSync(join(cacheDir, "last_conversations.json"), JSON.stringify({ [root]: id }));

const ptyHost = await import("../src/pty-host.js");
const { openDb } = await import("../src/db.js");
const { buildServer } = await import("../src/server.js");
const { reconcileHost } = await import("../src/terminals.js");

const launch = () =>
  ptyHost.launch({ campaignId: 1, cwd: root, adapterName: "Antigravity (agy)", sessionId: "s", owner: "test" }).execId;
const resumeId = (execId: string) => ptyHost.listExecs().find((e) => e.execId === execId)?.resumeSessionId;

after(() => ptyHost.killAll());

describe("agy conversation discovery", () => {
  it("waits for the first prompt and ignores other sessions' conversations until then", () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
      setCache("stale");
      const execId = launch();
      mock.timers.tick(60_000);
      setCache("someone-elses");
      mock.timers.tick(60_000);
      assert.equal(resumeId(execId), null);
      ptyHost.write(execId, "hello\r");
      mock.timers.tick(5000);
      assert.equal(resumeId(execId), null);
      setCache("mine");
      mock.timers.tick(1000);
      assert.equal(resumeId(execId), "mine");
    } finally {
      mock.timers.reset();
    }
  });
});

describe("hook-reported conversation", () => {
  it("wins over the one a host inferred, and survives a bare confirm", async () => {
    const db = openDb();
    const app = await buildServer(db);
    const now = new Date().toISOString();
    db.prepare("INSERT INTO campaigns (id, name, created_at) VALUES (901, 'c', ?)").run(now);
    db.prepare(
      `INSERT INTO terminal_sessions (campaign_id, cwd, status, created_at, agent_adapter_name, agent_session_id,
         host_id, exec_id, placement_status)
       VALUES (901, '/', 'active', ?, 'Antigravity (agy)', 'sess', 'other', 'x1', 'placed')`,
    ).run(now);
    const stored = () =>
      (db.prepare("SELECT resume_session_id AS id FROM terminal_sessions WHERE exec_id = 'x1'").get() as { id: string }).id;
    const beat = () =>
      reconcileHost(
        db,
        { hostId: "other", bootId: "b", execs: [{ execId: "x1", status: "active", resumeSessionId: "inferred" }] } as Heartbeat,
        "b",
      );
    const confirm = (payload: object) =>
      app.inject({ method: "POST", url: "/terminal-sessions/by-agent-session/sess/hook-confirm", payload });

    await beat();
    assert.equal(stored(), "inferred");
    assert.equal((await confirm({ conversationId: "real" })).statusCode, 204);
    await beat();
    await confirm({});
    assert.equal(stored(), "real");
    await app.close();
  });

  it("is the root conversation when a subagent runs the hook", async () => {
    const state = mkdtempSync(join(tmpdir(), "besiege-test-"));
    const bodies: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.url?.endsWith("/hook-confirm")) bodies.push(body);
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(join(state, "daemon.sock"), resolve));
    const hook = spawn(process.execPath, ["--import", "tsx", "src/hooks/agy-pre-invocation.ts"], {
      env: { ...process.env, BESIEGE_STATE_DIR: state, BESIEGE_SESSION_ID: "sess" },
      stdio: ["pipe", "ignore", "inherit"],
    });
    hook.stdin.end(JSON.stringify({ conversationId: "sub", rootConversationId: "root" }));
    await new Promise((resolve) => hook.on("exit", resolve));
    server.close();
    assert.deepEqual(bodies.map((b) => JSON.parse(b)), [{ conversationId: "root" }]);
  });
});

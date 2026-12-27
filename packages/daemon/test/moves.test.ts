import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { type ChildProcess, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

// Two daemons, each with its own home: "alpha" is the control plane and runs
// in this process, "beta" is a host. `claude` is a stand-in that appends to
// the transcript it was asked to start or resume.
const root = mkdtempSync(join(tmpdir(), "besiege-moves-"));
const home = (host: string) => join(root, host);
const TOKEN = "fleet-token";
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const at = (flag) => { const i = process.argv.indexOf(flag); return i < 0 ? null : process.argv[i + 1]; };
const id = at("--resume") ?? at("--session-id");
const dir = path.join(process.env.HOME, ".claude/projects", fs.realpathSync(process.cwd()).replace(/[^a-zA-Z0-9]/g, "-"));
const file = path.join(dir, id + ".jsonl");
if (at("--resume") && !fs.existsSync(file)) { console.log("No conversation found"); process.exit(1); }
fs.mkdirSync(dir, { recursive: true });
const log = (line) => fs.appendFileSync(file, line + "\\n");
log((at("--resume") ? "resumed on " : "started on ") + path.basename(process.env.HOME));
fs.mkdirSync(path.join(dir, id, "subagents"), { recursive: true });
fs.writeFileSync(path.join(dir, id, "subagents", "a.jsonl"), "sub");
process.on("SIGHUP", () => setTimeout(() => { log("last words"); process.exit(0); }, 300));
process.stdin.on("data", (d) => log("typed " + String(d).trim()));
setInterval(() => {}, 1000);
`;
for (const host of ["alpha", "beta"]) {
  mkdirSync(join(home(host), "bin"), { recursive: true });
  mkdirSync(join(home(host), "state"));
  mkdirSync(join(home(host), "work.dir"));
  writeFileSync(join(home(host), "bin", "claude"), FAKE_CLAUDE);
  chmodSync(join(home(host), "bin", "claude"), 0o755);
  writeFileSync(join(home(host), "state", "tcp-token"), TOKEN, { mode: 0o600 });
}
const path = process.env.PATH;
process.env.HOME = home("alpha");
process.env.PATH = `${home("alpha")}/bin:${path}`;
process.env.BESIEGE_STATE_DIR = join(home("alpha"), "state");
process.env.BESIEGE_HOST_ID = "alpha";
delete process.env.BESIEGE_PRIMARY_URL;

const { openDb } = await import("../src/db.js");
const { buildServer } = await import("../src/server.js");
const ptyHost = await import("../src/pty-host.js");

const db = openDb();
const app = await buildServer(db, null, null, [TOKEN]);
const auth = { authorization: `Bearer ${TOKEN}` };
let beta: ChildProcess;

async function until<T>(what: string, check: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting: ${what}`);
}

const api = async (method: "GET" | "POST", url: string, payload?: object) => {
  const res = await app.inject({ method, url, headers: auth, payload });
  return { status: res.statusCode, body: res.json() };
};
const online = async (id: string) =>
  (await api("GET", "/fleet/hosts")).body.hosts.some(
    (h: { hostId: string; status: string }) => h.hostId === id && h.status === "online",
  );
const transcript = (host: string, id: string) => {
  const project = join(home(host), "work.dir").replace(/[^a-zA-Z0-9]/g, "-");
  const file = join(home(host), ".claude/projects", project, `${id}.jsonl`);
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
};

let campaign: number;
before(async () => {
  writeFileSync(join(home("alpha"), "state", "fleet.yaml"), "placement:\n  offline_after: 6s\n");
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const probe = (await import("node:net")).createServer();
  const port = await new Promise<number>((resolve) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    }),
  );
  beta = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    env: {
      ...process.env,
      HOME: home("beta"),
      PATH: `${home("beta")}/bin:${path}`,
      BESIEGE_STATE_DIR: join(home("beta"), "state"),
      BESIEGE_HOST_ID: "beta",
      BESIEGE_PRIMARY_URL: base,
      BESIEGE_PRIMARY_TOKEN: TOKEN,
      BESIEGE_TCP_HOST: "127.0.0.1",
      BESIEGE_TCP_PORT: String(port),
      BESIEGE_ADVERTISE_URL: `http://127.0.0.1:${port}`,
    },
    stdio: "ignore",
  });
  await until("beta online", () => online("beta"));
  campaign = (await api("POST", "/campaigns", { name: "Moves", default_dir: "~/work.dir" })).body.id;
});
after(async () => {
  beta.kill("SIGKILL");
  ptyHost.killAll();
  await app.close();
  db.close();
});

const start = async (host: string) => {
  const { status, body } = await api("POST", `/campaigns/${campaign}/terminals`, {
    agentAdapterName: "Claude",
    host,
    openTab: true,
  });
  assert.equal(status, 201, JSON.stringify(body));
  await until("transcript", () => transcript(host, body.agentSessionId).length);
  return body as { id: number; agentSessionId: string; execId: string };
};
const move = (from: number, host?: string) =>
  api("POST", `/campaigns/${campaign}/terminals`, { resumeFromTerminalId: from, host });
const placed = (id: number) =>
  until("placed", async () => {
    const { body } = await api("GET", `/terminals/${id}`);
    assert.notEqual(body.placementStatus, "failed", body.placementNote);
    return body.placementStatus === "placed" && body;
  });

test("a running session continues on another host and back, in the same pane", async () => {
  const first = await start("alpha");
  const id = first.agentSessionId;

  const away = await move(first.id, "beta");
  assert.equal(away.status, 201, JSON.stringify(away.body));
  assert.equal((await placed(away.body.id)).hostId, "beta");
  const expected = ["started on alpha", "last words", "resumed on beta"];
  await until("resumed on beta", () => transcript("beta", id).length === 3);
  assert.deepEqual(transcript("beta", id), expected);
  assert.equal((await api("GET", `/terminals/${first.id}`)).body.status, "exited");

  const tabs = (await api("GET", `/campaigns/${campaign}/layouts`)).body;
  assert.equal(tabs.filter((t: { tree: { sessionId: number } }) => t.tree.sessionId === away.body.id).length, 1);

  const back = await move(away.body.id, "alpha");
  await placed(back.body.id);
  await until("resumed on alpha", () => transcript("alpha", id).length === 5);
  assert.deepEqual(transcript("alpha", id), [...expected, "last words", "resumed on alpha"]);
  assert.ok(existsSync(join(home("alpha"), "state/replaced-conversations", id, "0")), "the older copy is kept");
});

test("a move that can't work leaves the session running", async () => {
  const session = await start("alpha");
  db.prepare("UPDATE terminal_sessions SET cwd = '/nowhere' WHERE id = ?").run(session.id);
  const refused = await move(session.id, "beta");
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /beta: \/nowhere doesn't exist/);
  assert.ok(ptyHost.isLive(session.execId));

  assert.equal((await move(session.id)).status, 409, "resuming what still runs");
  assert.equal((await move(session.id, "gamma")).status, 503);
  assert.ok(ptyHost.isLive(session.execId));
});

test("a session moves off a host that is gone, from the copy of its last turn", async () => {
  const session = await start("beta");
  const unprompted = await start("beta");
  const { WebSocket } = await import("ws");
  const address = app.server.address() as { port: number };
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/terminals/${session.id}/stream`, { headers: auth });
  await new Promise((resolve) => ws.once("open", resolve));
  ws.send(JSON.stringify({ type: "input", data: "hello\r" }));
  await until("prompt", () => transcript("beta", session.agentSessionId).includes("typed hello"));
  ws.close();
  await until(
    "copy on the control plane",
    () => existsSync(join(home("alpha"), "state/conversations", `${session.agentSessionId}.bin`)),
    30_000,
  );

  beta.kill("SIGKILL");
  await until("beta offline", async () => !(await online("beta")), 20_000);

  const stuck = await move(session.id);
  assert.equal(stuck.status, 503);
  assert.match(stuck.body.error, /offline/);
  assert.match((await move(unprompted.id, "alpha")).body.error, /no copy/);

  const moved = await move(session.id, "alpha");
  assert.equal(moved.status, 201, JSON.stringify(moved.body));
  assert.match((await placed(moved.body.id)).placementNote, /moved from beta, as of/);
  await until("resumed", () => transcript("alpha", session.agentSessionId).at(-1) === "resumed on alpha");
  assert.ok(transcript("alpha", session.agentSessionId).includes("typed hello"));
});

test("a host refuses paths that leave the conversation's own", async () => {
  const { unpackConversation } = await import("../src/conversations.js");
  const pack = (over: object) => {
    const header = Buffer.from(
      JSON.stringify({ adapterName: "Claude", conversationId: "x", cwd: "~", files: [{ path: 1, below: "a", size: 0 }], ...over }),
    );
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    return Buffer.concat([length, header]);
  };
  await assert.rejects(unpackConversation(pack({ conversationId: "../x" })), /malformed/);
  await assert.rejects(unpackConversation(pack({ files: [{ path: 1, below: "../../x", size: 0 }] })), /malformed/);
});

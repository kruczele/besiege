import assert from "node:assert/strict";
import { exec } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { it } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const dir = mkdtempSync(join(tmpdir(), "besiege-tasks-"));
process.env.BESIEGE_STATE_DIR = dir;
process.env.BESIEGE_FLEET_CONFIG = join(dir, "fleet.yaml");
process.env.PATH = `${dir}${delimiter}${process.env.PATH}`;
const argvPath = join(dir, "argv");
writeFileSync(join(dir, "claude"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvPath}.tmp'\nmv '${argvPath}.tmp' '${argvPath}'\nexec sleep 60\n`);
chmodSync(join(dir, "claude"), 0o755);

const { openDb } = await import("../src/db.js");
const { buildServer } = await import("../src/server.js");
const { killAll } = await import("../src/pty-host.js");
const { socketPath } = await import("../src/paths.js");

it("hands a task from one agent to a new session", async (t) => {
  const db = openDb();
  const app = await buildServer(db);
  await app.listen({ path: socketPath });
  const mcp = new Client({ name: "test", version: "1" });
  t.after(async () => {
    killAll();
    await mcp.close();
    await app.close();
    db.close();
  });
  await mcp.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", join(import.meta.dirname, "..", "src", "mcp.ts")],
      env: { ...(process.env as Record<string, string>) },
      stderr: "ignore",
    }),
  );
  const call = async (name: string, args: Record<string, string>) => {
    const res = await mcp.callTool({ name, arguments: args });
    const [{ text }] = res.content as { text: string }[];
    assert.ok(!res.isError, text);
    return text;
  };
  const list = async () => (await app.inject("/tasks")).json() as { slug: string; title: string; inProgress: boolean }[];

  assert.deepEqual(await list(), []);
  await call("create_task", { title: "Zażółć billing", content: "Move it to v2.\n\n## Done when\nCI is green." });
  await call("create_task", { title: "Zażółć billing", content: "# Another one\nBody" });
  assert.deepEqual(
    (await list()).map((h) => [h.slug, h.title, h.inProgress]).sort(),
    [["zazo-c-billing", "Zażółć billing", false], ["zazo-c-billing-2", "Another one", false]],
  );
  const text = "# Zażółć billing\n\nMove it to v2.\n\n## Done when\nCI is green.\n";
  assert.equal(await call("read_task", { slug: "zazo-c-billing" }), text);

  const { id } = (await app.inject({ method: "POST", url: "/campaigns", payload: { name: "C", default_dir: dir } })).json();
  const launch = (payload: object) => app.inject({ method: "POST", url: `/campaigns/${id}/terminals`, payload });
  assert.equal((await launch({ taskSlug: "zazo-c-billing" })).statusCode, 400);
  assert.equal((await launch({ taskSlug: "nope", agentAdapterName: "Claude" })).statusCode, 404);
  const started = await launch({ taskSlug: "zazo-c-billing", agentAdapterName: "Claude" });
  assert.equal(started.statusCode, 201, started.body);
  for (let i = 0; i < 100 && !existsSync(argvPath); i++) await new Promise((r) => setTimeout(r, 50));
  const argv = readFileSync(argvPath, "utf8").trimEnd().split("\n");
  assert.equal(argv.at(-2), "--");
  assert.match(argv.at(-1)!, /"zazo-c-billing".*read_task.*wait for my confirmation/);
  const [, curl] = argv.at(-1)!.match(/run: (curl .*?content')/)!;
  // Asynchronous, since this process is also the server.
  assert.equal((await promisify(exec)(curl)).stdout, text);
  assert.equal((await list()).find((h) => h.slug === "zazo-c-billing")?.inProgress, true);

  await call("complete_task", { slug: "zazo-c-billing" });
  assert.deepEqual((await list()).map((h) => h.slug), ["zazo-c-billing-2"]);
  assert.equal(readFileSync(join(dir, "tasks", "done", "zazo-c-billing.md"), "utf8"), text);

  writeFileSync(join(dir, "tasks", "It's mine.md"), "no heading");
  assert.ok((await list()).some((h) => h.title === "It's mine"));
  writeFileSync(join(dir, "secret.md"), "secret");
  assert.equal((await app.inject("/tasks/..%2Fsecret/content")).statusCode, 404);
});

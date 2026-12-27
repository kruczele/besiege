import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";

process.env.BESIEGE_STATE_DIR = mkdtempSync(join(tmpdir(), "besiege-devices-"));
process.env.BESIEGE_ADVERTISE_URL = "http://100.64.0.1:4570";
delete process.env.BESIEGE_PRIMARY_URL;

const { openDb } = await import("../src/db.js");
const { buildServer } = await import("../src/server.js");
const { killAll } = await import("../src/pty-host.js");
const { pairDevice, startPairing } = await import("../src/devices.js");

const db = openDb();
const local = await buildServer(db);
const tcp = await buildServer(db, null, null, ["fleet-token"]);
let base: string;

before(async () => {
  base = await tcp.listen({ host: "127.0.0.1", port: 0 });
});
after(async () => {
  killAll();
  await tcp.close();
  await local.close();
  db.close();
});

const as = (token: string) => ({ authorization: `Bearer ${token}` });

async function pair(name: string) {
  const { uri } = (await local.inject({ method: "POST", url: "/devices/pairing" })).json();
  const code = new URL(uri).searchParams.get("code")!;
  const res = await tcp.inject({ method: "POST", url: "/devices/pair", payload: { code, name } });
  return { code, uri, res, ...(res.json() as { token: string; device: { id: number } }) };
}

test("a pairing code works once", async () => {
  const { code, uri, res } = await pair("Pixel");
  assert.equal(new URL(uri).searchParams.get("url"), "http://100.64.0.1:4570");
  assert.equal(res.statusCode, 201);
  const again = await tcp.inject({ method: "POST", url: "/devices/pair", payload: { code, name: "Thief" } });
  assert.equal(again.statusCode, 403);
});

test("a pairing code expires", () => {
  const { code } = startPairing(0);
  assert.equal(pairDevice(db, code, "Late", 5 * 60_000 + 1), null);
});

test("a device reaches only what the app uses", async () => {
  const { token } = await pair("Pixel");
  const status = async (method: "GET" | "POST" | "DELETE", url: string) =>
    (await tcp.inject({ method, url, headers: as(token) })).statusCode;
  assert.equal(await status("GET", "/terminal-sessions"), 200);
  assert.equal(await status("POST", "/notifications/999/ack"), 404);
  for (const url of ["/campaigns", "/agents", "/fleet/hosts"]) assert.equal(await status("GET", url), 200, url);
  assert.equal(await status("POST", "/campaigns/999/terminals"), 404);
  assert.equal(await status("POST", "/terminals/999/kill"), 404);
  for (const [method, url] of [
    ["GET", "/devices"],
    ["POST", "/devices/pairing"],
    ["DELETE", "/devices/1"],
    ["DELETE", "/terminals/1"],
    ["POST", "/exec/sessions"],
    ["GET", "/files?path=/etc/passwd"],
    ["GET", "/nope"],
  ] as const) {
    assert.equal(await status(method, url), 403, `${method} ${url}`);
  }
});

test("pairing is the only thing open without a token", async () => {
  assert.equal((await tcp.inject("/terminal-sessions")).statusCode, 401);
  assert.equal((await tcp.inject({ method: "POST", url: "/devices/pairing" })).statusCode, 401);
  assert.equal((await tcp.inject({ url: "/devices", headers: as("fleet-token") })).statusCode, 200);
});

test("a device can terminate a session, which keeps its record", async () => {
  const { token } = await pair("Pixel");
  const campaign = (await local.inject({ method: "POST", url: "/campaigns", payload: { name: "k" } })).json();
  const session = (
    await local.inject({ method: "POST", url: `/campaigns/${campaign.id}/terminals`, payload: { cwd: tmpdir() } })
  ).json();
  const listed = async () =>
    ((await tcp.inject({ url: "/terminal-sessions", headers: as(token) })).json() as { id: number }[]).some(
      (s) => s.id === session.id,
    );
  assert.equal(await listed(), true);
  const kill = () => tcp.inject({ method: "POST", url: `/terminals/${session.id}/kill`, headers: as(token) });
  assert.equal((await kill()).statusCode, 200);
  assert.equal(await listed(), false);
  assert.equal((await local.inject(`/terminals/${session.id}`)).json().status, "exited");
  assert.equal((await kill()).statusCode, 200, "already over is fine");
});

test("revoking a device cuts its open terminal and its token", async () => {
  const { token, device } = await pair("Lost phone");
  const campaign = (await local.inject({ method: "POST", url: "/campaigns", payload: { name: "c" } })).json();
  const session = (
    await local.inject({ method: "POST", url: `/campaigns/${campaign.id}/terminals`, payload: { cwd: tmpdir() } })
  ).json();
  const ws = new WebSocket(`${base.replace("http", "ws")}/terminals/${session.id}/stream`, { headers: as(token) });
  await new Promise((resolve, reject) => ws.on("open", resolve).on("error", reject));
  const closed = new Promise((resolve) => ws.on("close", resolve));
  assert.equal((await local.inject({ method: "DELETE", url: `/devices/${device.id}` })).statusCode, 204);
  await closed;
  assert.equal((await tcp.inject({ url: "/terminal-sessions", headers: as(token) })).statusCode, 401);
});

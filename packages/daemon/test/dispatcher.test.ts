import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { startDispatcher } from "../src/dispatcher.js";

const dir = mkdtempSync(join(tmpdir(), "besiege-dispatcher-"));
const internalSocketPath = join(dir, "internal.sock");
const token = "secret";
let upstream: Server;
let dispatcher: { close(): void };
let port: number;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function waitForPort(port: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const up = await new Promise<boolean>((resolve) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.destroy();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });
    if (up) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("dispatcher never listened");
}

before(async () => {
  upstream = createServer((req, res) => res.end(`reached ${req.url}`));
  const wss = new WebSocketServer({ server: upstream });
  wss.on("connection", (ws) => ws.on("message", (data) => ws.send(`echo ${data}`)));
  await new Promise<void>((resolve) => upstream.listen(internalSocketPath, resolve));
  port = await freePort();
  dispatcher = startDispatcher({
    publicSocketPath: join(dir, "public.sock"),
    internalSocketPath,
    clientTcp: { port, token },
  });
  await waitForPort(port);
});

after(() => {
  dispatcher.close();
  upstream.close();
  upstream.closeAllConnections();
  rmSync(dir, { recursive: true, force: true });
});

test("client TCP listener rejects requests without the token", async () => {
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 401);
  const wrong = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Authorization: "Bearer nope" } });
  assert.equal(wrong.status, 401);
});

test("client TCP listener routes authorized requests like the socket does", async () => {
  const res = await fetch(`http://127.0.0.1:${port}/campaigns`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(await res.text(), "reached /campaigns");
});

test("client TCP listener rejects terminal streams without the token", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/terminals/1/stream`);
  const err = await new Promise<Error>((resolve) => ws.on("error", resolve));
  assert.match(err.message, /401/);
});

test("client TCP listener relays terminal streams with the token", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/terminals/1/stream`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  ws.on("open", () => ws.send("hi"));
  const reply = await new Promise<string>((resolve, reject) => {
    ws.on("message", (data) => resolve(data.toString()));
    ws.on("error", reject);
  });
  ws.close();
  assert.equal(reply, "echo hi");
});

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

const home = mkdtempSync(join(tmpdir(), "besiege-test-"));
process.env.BESIEGE_STATE_DIR = home;
process.env.OVERSEER_HOME = home;
const { openDb } = await import("../src/db.js");
const { buildServer } = await import("../src/server.js");

it("passes /overseer through, and says so when it isn't running", async () => {
  const db = openDb();
  const app = await buildServer(db);
  assert.equal((await app.inject("/overseer/panel")).statusCode, 503);

  const overseer = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    res.writeHead(req.url === "/bad" ? 400 : 201, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ got: `${req.method} ${req.url} ${body}` }));
  });
  await new Promise<void>((r) => overseer.listen(join(home, "overseer.sock"), r));
  const get = await app.inject("/overseer/messages?before=3&q=a%20b");
  assert.deepEqual([get.statusCode, get.json().got], [201, "GET /messages?before=3&q=a%20b "]);
  const post = await app.inject({ method: "POST", url: "/overseer/messages", payload: { text: "zażółć" } });
  assert.equal(post.json().got, 'POST /messages {"text":"zażółć"}');
  assert.equal((await app.inject("/overseer/bad")).statusCode, 400);
  assert.equal((await app.inject({ method: "DELETE", url: "/overseer/panel" })).statusCode, 404);

  overseer.closeAllConnections();
  await new Promise((r) => overseer.close(r));
  await app.close();
  db.close();
});

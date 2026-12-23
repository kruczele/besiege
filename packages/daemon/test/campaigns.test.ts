import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

process.env.BESIEGE_STATE_DIR = mkdtempSync(join(tmpdir(), "besiege-test-"));
const { startDispatcher } = await import("../src/dispatcher.js");
const { openDb } = await import("../src/db.js");
const { buildServer } = await import("../src/server.js");

it("sets, rejects and clears a campaign icon", async () => {
  const db = openDb();
  const app = await buildServer(db);
  const { id } = (await app.inject({ method: "POST", url: "/campaigns", payload: { name: "Atlas" } })).json();
  const setIcon = (icon: unknown) => app.inject({ method: "PATCH", url: `/campaigns/${id}`, payload: { icon } });

  for (const icon of ["🛡️", "👩🏽‍💻", "B2", "data:image/png;base64,iVBORw0KGgo=", null]) assert.equal((await setIcon(icon)).json().icon, icon);
  for (const icon of ["abc", "", " ", 5, "data:image/svg+xml;base64,PHN2Zz4=", `data:image/png;base64,${"A".repeat(70_000)}`]) assert.equal((await setIcon(icon)).statusCode, 400);

  await app.close();
  db.close();
});

it("shows an icon set on one device to another one with the same primary", async (t) => {
  const db = openDb();
  const primary = await buildServer(db, null, null, ["secret"]);
  t.after(async () => {
    primary.server.closeAllConnections();
    await primary.close();
    db.close();
  });
  const primaryUrl = await primary.listen({ host: "127.0.0.1", port: 0 });
  const { id } = db.prepare("INSERT INTO campaigns (name, created_at) VALUES ('Shared', 'x') RETURNING id").get() as { id: number };

  const device = async (name: string) => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const { port } = probe.address() as AddressInfo;
    await new Promise((r) => probe.close(r));
    const dir = mkdtempSync(join(tmpdir(), `besiege-${name}-`));
    const dispatcher = startDispatcher({
      publicSocketPath: join(dir, "public.sock"),
      internalSocketPath: join(dir, "none.sock"),
      primaryUrl,
      primaryToken: "secret",
      clientTcp: { port, token: name },
    });
    t.after(() => dispatcher.close());
    const call = (path: string, init?: RequestInit) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${name}`, "Content-Type": "application/json" },
      });
    for (let i = 0; i < 100; i++) {
      if (await call("/health").then((r) => r.ok, () => false)) return call;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`${name} never reached the primary`);
  };
  const [x, y] = await Promise.all([device("x"), device("y")]);

  const set = await x(`/campaigns/${id}`, { method: "PATCH", body: JSON.stringify({ icon: "🚀" }) });
  assert.equal(set.status, 200);
  const seen = (await (await y("/campaigns")).json()) as { id: number; icon: string | null }[];
  assert.equal(seen.find((c) => c.id === id)?.icon, "🚀");
});

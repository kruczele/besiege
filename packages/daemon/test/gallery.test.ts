import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { addToGallery, gallerySlug, isImageName, isSlug } from "../src/gallery.js";

const packageRoot = join(import.meta.dirname, "..");
const root = mkdtempSync(join(tmpdir(), "besiege-gallery-"));

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  return port;
}

async function until<T>(what: string, check: () => Promise<T | undefined | false>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 300; i++) {
    const value = await check().catch((err) => void (last = err));
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}: ${last}`);
}

interface Device {
  env: Record<string, string>;
  dir: string;
  gallery: string;
  process: ChildProcess;
  token: string;
  tcpUrl: string;
  // What a GUI on that device would get.
  get: (path: string) => Promise<Response>;
}

async function startDevice(t: TestContext, name: string, primary?: Device): Promise<Device> {
  const dir = join(root, name);
  const gallery = join(dir, "gallery");
  mkdirSync(dir);
  const [tcpPort, clientPort] = [await freePort(), await freePort()];
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: dir,
    GITHUB_TOKEN: "",
    BESIEGE_STATE_DIR: dir,
    BESIEGE_GALLERY_DIR: gallery,
    BESIEGE_HOST_ID: name,
    BESIEGE_TCP_HOST: "127.0.0.1",
    BESIEGE_TCP_PORT: String(tcpPort),
    BESIEGE_ADVERTISE_URL: `http://127.0.0.1:${tcpPort}`,
    BESIEGE_CLIENT_PORT: String(clientPort),
    ...(primary ? { BESIEGE_PRIMARY_URL: primary.tcpUrl, BESIEGE_PRIMARY_TOKEN: primary.token } : {}),
  };
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: packageRoot, env, stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  const token = await until(`${name}'s token`, async () => readFileSync(join(dir, "tcp-token"), "utf8").trim());
  const get = (path: string) =>
    fetch(`http://127.0.0.1:${clientPort}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  await until(`${name} to start`, async () => (await get("/health")).ok);
  return { env, dir, gallery, process: child, token, tcpUrl: `http://127.0.0.1:${tcpPort}`, get };
}

it("copies a gallery to the same place on every device that views it", { timeout: 60_000 }, async (t) => {
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mac = await startDevice(t, "mac");
  const [x, y] = await Promise.all([startDevice(t, "x", mac), startDevice(t, "y", mac)]);
  await until("x to be known to the control plane", async () => {
    const { hosts } = (await (await mac.get("/fleet/hosts")).json()) as { hosts: { hostId: string; url: string | null }[] };
    return hosts.some((h) => h.hostId === "x" && h.url !== null);
  });
  const created = await fetch(`${mac.tcpUrl}/campaigns`, {
    method: "POST",
    headers: { Authorization: `Bearer ${mac.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Atlas" }),
  });
  const { id } = (await created.json()) as { id: number };
  await until("x and y to route to the control plane", async () =>
    [x, y].map((d) => d.get("/campaigns")).reduce(
      async (all, res) => (await all) && ((await (await res).json()) as unknown[]).length === 1,
      Promise.resolve(true),
    ),
  );

  const shot = join(x.dir, "Login Page.PNG");
  const other = join(x.dir, "other.png");
  const mcp = new Client({ name: "test", version: "1" });
  await mcp.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/mcp.ts"],
      cwd: packageRoot,
      env: { ...x.env, BESIEGE_SESSION_ID: "session-1", BESIEGE_CAMPAIGN_ID: String(id) },
    }),
  );
  t.after(() => mcp.close());
  const publish = async (images: { path: string; caption?: string }[]) => {
    const res = await mcp.callTool({ name: "add_to_gallery", arguments: { title: "Login UI", images } });
    assert.ok(!res.isError, JSON.stringify(res.content));
    const [gallery] = (await (await y.get(`/campaigns/${id}/galleries`)).json()) as {
      sessionId: string;
      hostId: string;
      slug: string;
      images: { name: string; caption: string | null; sha256: string }[];
    }[];
    return gallery;
  };
  const view = (d: Device, slug: string, image: { name: string; sha256: string }) =>
    d.get(`/local/gallery/${slug}/${image.name}?sha256=${image.sha256}`);

  writeFileSync(shot, "first");
  writeFileSync(other, "never viewed");
  const gallery = await publish([{ path: shot, caption: "The form" }, { path: other }]);
  const file = join(gallery.slug, "login-page.png");
  assert.deepEqual([gallery.sessionId, gallery.hostId], ["session-1", "x"]);
  assert.deepEqual(gallery.images.map((i) => [i.name, i.caption]), [["login-page.png", "The form"], ["other.png", null]]);
  assert.equal(readFileSync(join(x.gallery, file), "utf8"), "first");
  assert.equal(existsSync(join(y.gallery, file)), false);

  const res = await view(y, gallery.slug, gallery.images[0]);
  assert.deepEqual([res.status, res.headers.get("content-type"), await res.text()], [200, "image/png", "first"]);
  assert.equal(readFileSync(join(y.gallery, file), "utf8"), "first");

  writeFileSync(shot, "second");
  const updated = await publish([{ path: shot }]);
  assert.equal(updated.images.length, 2, "publishing again adds to the gallery");
  assert.equal(await (await view(y, updated.slug, updated.images[0])).text(), "second");
  assert.equal(readFileSync(join(y.gallery, file), "utf8"), "second", "a stale copy is replaced");

  x.process.kill("SIGKILL");
  rmSync(join(y.gallery, file));
  assert.equal(await (await view(y, updated.slug, updated.images[0])).text(), "second", "the control plane kept a copy");
  assert.equal((await view(y, updated.slug, updated.images[1])).status, 502, "x is gone and nobody viewed this one");
});

it("only accepts names that stay inside the gallery folder", async () => {
  for (const name of ["../a.png", "a/b.png", ".png", "a.svg", "a.html", "A.png", "a.png\n"]) {
    assert.equal(isImageName(name), false, JSON.stringify(name));
  }
  for (const slug of ["..", "a/b", "", "-a"]) assert.equal(isSlug(slug), false, slug);
  assert.ok(isSlug(gallerySlug("../../Zażółć: UI!", "s")));
  assert.ok(isSlug(gallerySlug("🎨", "s")));
  await assert.rejects(addToGallery("a", [{ path: "relative.png" }]), /absolute/);
  await assert.rejects(addToGallery("a", [{ path: "/etc/passwd" }]), /unsupported/);
});

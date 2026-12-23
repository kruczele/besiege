// Images agents publish for the user to look at. The control plane knows which
// galleries exist and which host published each; the files live in every
// host's own gallery folder, copied there the first time they're viewed.
import type Database from "better-sqlite3";
import type { FastifyInstance, FastifyReply } from "fastify";
import { extname } from "node:path";
import { fleetToken, hostUrl } from "../fleet.js";
import {
  type GalleryImage,
  IMAGE_TYPES,
  isImageName,
  isSlug,
  readImage,
  saveImage,
  sha256,
} from "../gallery.js";
import { ORIGIN_HOST_HEADER, hostId as selfId } from "../host.js";

const FETCH_TIMEOUT_MS = 30_000;

interface GalleryRow {
  id: number;
  campaign_id: number;
  session_id: string;
  host_id: string;
  slug: string;
  title: string;
  images: string;
  created_at: string;
  updated_at: string;
}

const toGallery = (r: GalleryRow) => ({
  id: r.id,
  campaignId: r.campaign_id,
  sessionId: r.session_id,
  hostId: r.host_id,
  slug: r.slug,
  title: r.title,
  images: JSON.parse(r.images) as GalleryImage[],
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

type ImageParams = { Params: { slug: string; name: string } };

class Unavailable extends Error {}

async function download(baseUrl: string, path: string, token: string | undefined): Promise<Buffer> {
  const res = await fetch(new URL(path, baseUrl), {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  }).catch((err: Error) => {
    throw new Unavailable(err.message);
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Unavailable(body?.error ?? `responded with ${res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function keep(slug: string, name: string, data: Buffer, expected: string): Promise<Buffer> {
  if (sha256(data) !== expected) throw new Unavailable("the image changed since it was published");
  await saveImage(slug, name, data);
  return data;
}

function sendImage(reply: FastifyReply, name: string, data: Buffer) {
  return reply
    .header("Content-Type", IMAGE_TYPES[extname(name)])
    .header("X-Content-Type-Options", "nosniff")
    .send(data);
}

export function registerGalleryRoutes(app: FastifyInstance, db: Database.Database) {
  app.get<{ Params: { campaignId: string } }>("/campaigns/:campaignId/galleries", async (req) =>
    (
      db
        .prepare("SELECT * FROM galleries WHERE campaign_id = ? ORDER BY updated_at DESC, id DESC")
        .all(req.params.campaignId) as GalleryRow[]
    ).map(toGallery),
  );

  app.post<{
    Body: { campaignId?: string; sessionId?: string; slug?: string; title?: string; images?: GalleryImage[] };
  }>("/galleries", async (req, reply) => {
    const { campaignId, sessionId, slug, title, images } = req.body ?? {};
    const valid =
      Array.isArray(images) &&
      images.length > 0 &&
      images.every((i) => isImageName(i?.name) && /^[0-9a-f]{64}$/.test(i.sha256));
    if (!campaignId || !sessionId?.trim() || !title?.trim() || !isSlug(slug) || !valid) {
      reply.code(400);
      return { error: "campaignId, sessionId, title, slug and images are required" };
    }
    if (!db.prepare("SELECT id FROM campaigns WHERE id = ?").get(campaignId)) {
      reply.code(404);
      return { error: "campaign not found" };
    }

    const host = (req.headers[ORIGIN_HOST_HEADER] as string | undefined)?.toLowerCase() ?? selfId;
    const existing = db.prepare("SELECT * FROM galleries WHERE slug = ?").get(slug) as GalleryRow | undefined;
    const merged = new Map((existing ? toGallery(existing).images : []).map((i) => [i.name, i]));
    for (const { name, caption, sha256 } of images) merged.set(name, { name, caption: caption ?? null, sha256 });
    const now = new Date().toISOString();
    const row = db
      .prepare(
        `INSERT INTO galleries (campaign_id, session_id, host_id, slug, title, images, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (slug) DO UPDATE SET
           host_id = excluded.host_id, title = excluded.title, images = excluded.images, updated_at = excluded.updated_at
         RETURNING *`,
      )
      .get(campaignId, sessionId.trim(), host, slug, title.trim(), JSON.stringify([...merged.values()]), now, now);
    reply.code(201);
    return toGallery(row as GalleryRow);
  });

  async function fromPublisher(slug: string, name: string): Promise<Buffer | null> {
    const row = db.prepare("SELECT * FROM galleries WHERE slug = ?").get(slug) as GalleryRow | undefined;
    const image = row && toGallery(row).images.find((i) => i.name === name);
    if (!image) return null;
    const own = await readImage(slug, name, image.sha256);
    if (own) return own;
    if (row.host_id === selfId) throw new Unavailable(`${name} is no longer in ${selfId}'s gallery folder`);
    const url = hostUrl(row.host_id);
    if (!url) throw new Unavailable(`${row.host_id} is unreachable`);
    return keep(slug, name, await download(url, `/exec/gallery/${slug}/${name}`, fleetToken()), image.sha256);
  }

  async function respond(reply: FastifyReply, { slug, name }: ImageParams["Params"], load: () => Promise<Buffer | null>) {
    if (!isSlug(slug) || !isImageName(name)) return reply.code(400).send({ error: "invalid gallery image" });
    try {
      const data = await load();
      return data ? sendImage(reply, name, data) : reply.code(404).send({ error: "not found" });
    } catch (err) {
      if (err instanceof Unavailable) return reply.code(502).send({ error: err.message });
      throw err;
    }
  }

  // What the GUI loads. /local/* is always answered by the viewer's own
  // machine (see dispatcher.ts), which is what makes the copy land there.
  app.get<ImageParams & { Querystring: { sha256?: string } }>("/local/gallery/:slug/:name", (req, reply) => {
    const { slug, name } = req.params;
    const expected = req.query.sha256;
    if (!expected) return reply.code(400).send({ error: "sha256 is required" });
    return respond(reply, req.params, async () => {
      const own = await readImage(slug, name, expected);
      if (own) return own;
      const primary = process.env.BESIEGE_PRIMARY_URL;
      if (!primary) return fromPublisher(slug, name);
      const data = await download(primary, `/galleries/${slug}/${name}`, process.env.BESIEGE_PRIMARY_TOKEN);
      return keep(slug, name, data, expected);
    });
  });

  app.get<ImageParams>("/galleries/:slug/:name", (req, reply) =>
    respond(reply, req.params, () => fromPublisher(req.params.slug, req.params.name)),
  );

  // The publishing host's side. Never looks further than its own disk, so a
  // missing file can't bounce between it and the control plane.
  app.get<ImageParams>("/exec/gallery/:slug/:name", (req, reply) =>
    respond(reply, req.params, () => readImage(req.params.slug, req.params.name)),
  );
}

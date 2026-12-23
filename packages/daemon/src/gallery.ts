import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

// The besiege checkout's own (gitignored) gallery/ folder. This file is one
// level below the package root both as src/ and as dist/.
export const galleryDir =
  process.env.BESIEGE_GALLERY_DIR ??
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "gallery");

// No SVG: it can carry scripts, and agents produce these from untrusted repos.
export const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
};
const MAX_IMAGE_BYTES = 25 * 1024 ** 2;

export interface GalleryImage {
  name: string;
  caption: string | null;
  // Tells a device's copy apart from a newer image published under the same name.
  sha256: string;
}

export const isSlug = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9][a-z0-9-]{0,99}$/.test(v);
export const isImageName = (v: unknown): v is string =>
  typeof v === "string" && /^[a-z0-9][a-z0-9._-]{0,120}$/.test(v) && extname(v) in IMAGE_TYPES;

const sanitize = (text: string, allowed: RegExp) =>
  text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(allowed, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");

export const slugify = (text: string) => sanitize(text, /[^a-z0-9]+/g);

// Stable per session and title, so publishing again adds to the same folder.
export function gallerySlug(title: string, sessionId: string): string {
  const session = createHash("sha256").update(sessionId).digest("hex").slice(0, 8);
  return `${slugify(title).slice(0, 60) || "gallery"}-${session}`;
}

export const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export function imagePath(slug: string, name: string): string {
  if (!isSlug(slug) || !isImageName(name)) throw new Error("invalid gallery image");
  return join(galleryDir, slug, name);
}

// Written aside and renamed, so a concurrent read never sees half an image.
export async function saveImage(slug: string, name: string, data: Buffer): Promise<void> {
  const path = imagePath(slug, name);
  await mkdir(dirname(path), { recursive: true });
  const partial = `${path}.${randomUUID()}.partial`;
  await writeFile(partial, data);
  await rename(partial, path);
}

export async function readImage(slug: string, name: string, expectedSha256?: string): Promise<Buffer | null> {
  const data = await readFile(imagePath(slug, name)).catch(() => null);
  return data && (expectedSha256 === undefined || sha256(data) === expectedSha256) ? data : null;
}

export async function addToGallery(
  slug: string,
  images: { path: string; caption?: string }[],
): Promise<GalleryImage[]> {
  const loaded = new Map<string, { data: Buffer; caption: string | null }>();
  for (const { path, caption } of images) {
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error(`image paths must be absolute, got ${path}`);
    const ext = extname(path).toLowerCase();
    if (!(ext in IMAGE_TYPES)) {
      throw new Error(`${path}: unsupported image type, use one of ${Object.keys(IMAGE_TYPES).join(" ")}`);
    }
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) throw new Error(`${path} is not a file`);
    if (info.size > MAX_IMAGE_BYTES) throw new Error(`${path} is larger than ${MAX_IMAGE_BYTES / 1024 ** 2} MB`);

    const stem = sanitize(basename(path, extname(path)), /[^a-z0-9._-]+/g).slice(0, 100) || "image";
    const name = `${stem}${ext}`;
    if (loaded.has(name)) throw new Error(`two images would both be saved as ${name}; rename one`);
    loaded.set(name, { data: await readFile(path), caption: caption?.trim() || null });
  }

  const result: GalleryImage[] = [];
  for (const [name, { data, caption }] of loaded) {
    await saveImage(slug, name, data);
    result.push({ name, caption, sha256: sha256(data) });
  }
  return result;
}

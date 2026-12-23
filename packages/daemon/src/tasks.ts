// Work handed from one agent session to another: one markdown file per task,
// in a folder on the control plane. The folder is the whole state, so files
// added, edited or moved by hand count too.
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { slugify } from "./gallery.js";
import { stateDir } from "./paths.js";

export const taskDir = join(stateDir, "tasks");
const doneDir = join(taskDir, "done");

export interface Task {
  slug: string;
  title: string;
  path: string;
  updatedAt: string;
}

const isTaskSlug = (slug: string) => /^[^./\\\0][^/\\\0]{0,99}$/.test(slug);
const pathOf = (slug: string) => join(taskDir, `${slug}.md`);

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

async function describe(slug: string): Promise<Task | null> {
  try {
    const path = pathOf(slug);
    const [content, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    const title = content.match(/^#\s+(.+)$/m)?.[1].trim() ?? slug;
    return { slug, title, path, updatedAt: info.mtime.toISOString() };
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

export async function listTasks(): Promise<Task[]> {
  const entries = await readdir(taskDir, { withFileTypes: true }).catch((err) => {
    if (isMissing(err)) return [];
    throw err;
  });
  const slugs = entries
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name.slice(0, -".md".length))
    .filter(isTaskSlug);
  const tasks = (await Promise.all(slugs.map(describe))).filter((h) => h !== null);
  return tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export const isActiveTask = (slug: string) => isTaskSlug(slug) && existsSync(pathOf(slug));

export async function readTask(slug: string): Promise<string | null> {
  if (!isActiveTask(slug)) return null;
  return readFile(pathOf(slug), "utf8");
}

export async function createTask(title: string, content: string): Promise<Task> {
  await mkdir(taskDir, { recursive: true });
  const base = slugify(title).slice(0, 60).replace(/-$/, "") || "task";
  const text = /^#\s/.test(content.trimStart()) ? content : `# ${title}\n\n${content}`;
  for (let n = 1; ; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    if (existsSync(join(doneDir, `${slug}.md`))) continue;
    try {
      await writeFile(pathOf(slug), text.endsWith("\n") ? text : `${text}\n`, { flag: "wx" });
      return (await describe(slug))!;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}

export async function completeTask(slug: string): Promise<boolean> {
  if (!isActiveTask(slug)) return false;
  await mkdir(doneDir, { recursive: true });
  let target = join(doneDir, `${slug}.md`);
  for (let n = 2; existsSync(target); n++) target = join(doneDir, `${slug}-${n}.md`);
  await rename(pathOf(slug), target);
  return true;
}

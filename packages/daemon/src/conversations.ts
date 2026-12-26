// An agent conversation as files on this machine: packing them up for another
// host, and unpacking what another host packed. Which files make up a
// conversation is the adapter's conversationPaths.
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { findAgentConfig, type AgentConfig } from "./agent-config.js";
import { stateDir } from "./paths.js";
import { expandHome, LaunchError } from "./pty-host.js";

export const MAX_CONVERSATION_BYTES = 256 * 1024 ** 2;

export interface ConversationRef {
  adapterName: string;
  conversationId: string;
  cwd: string;
}

interface PackedFile {
  // Index into conversationPaths.
  path: number;
  // Below that path, when it is a directory; empty when it is the file itself.
  below: string;
  size: number;
}

interface Header extends ConversationRef {
  files: PackedFile[];
}

function movableAdapter(name: string): AgentConfig & { conversationPaths: string[] } {
  const adapter = findAgentConfig(name);
  if (!adapter) throw new LaunchError(`agent adapter not found: ${name}`);
  if (!adapter.conversationPaths?.length || !adapter.resumeFlag) {
    throw new LaunchError(`${name} sessions can't move between machines: the adapter has no conversationPaths`);
  }
  return adapter as AgentConfig & { conversationPaths: string[] };
}

// The id becomes part of a path, and arrives over the network.
function safeId(id: string): string {
  if (!/^[\w-]+$/.test(id)) throw new LaunchError("malformed conversation id");
  return id;
}

// Home directories differ between machines.
function portable(cwd: string): string {
  const home = homedir();
  if (cwd === home) return "~";
  return cwd.startsWith(home + sep) ? `~/${cwd.slice(home.length + 1)}` : cwd;
}

// Claude Code's name for a directory under ~/.claude/projects.
const projectSlug = (dir: string) => dir.replace(/[^a-zA-Z0-9]/g, "-");

async function resolvedProject(cwd: string): Promise<string> {
  const dir = expandHome(cwd);
  return projectSlug(await realpath(dir).catch(() => dir));
}

async function findPath(template: string, ref: ConversationRef): Promise<string | null> {
  const path = expandHome(template).replaceAll("{sessionId}", safeId(ref.conversationId));
  const [base, rest] = path.split("{project}");
  if (rest === undefined) return existsSync(path) ? path : null;
  // The agent may file it under another directory than the one it was started
  // in, so every project is searched, that one first.
  const projects = await readdir(base).catch(() => []);
  for (const project of [await resolvedProject(ref.cwd), ...projects]) {
    if (existsSync(base + project + rest)) return base + project + rest;
  }
  return null;
}

async function filesUnder(path: string): Promise<string[]> {
  if ((await stat(path)).isFile()) return [""];
  const entries = await readdir(path, { withFileTypes: true, recursive: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(path.length + 1));
}

// Answers whether there is anything to move before the session is stopped for it.
export async function locateConversation(ref: ConversationRef): Promise<{ cwd: string }> {
  const { conversationPaths } = movableAdapter(ref.adapterName);
  if (!(await findPath(conversationPaths[0], ref))) {
    throw new LaunchError("this session has no saved conversation yet, so there is nothing to move");
  }
  return { cwd: portable(ref.cwd) };
}

export async function packConversation(ref: ConversationRef): Promise<Buffer> {
  const { conversationPaths } = movableAdapter(ref.adapterName);
  const { cwd } = await locateConversation(ref);
  const files: PackedFile[] = [];
  const contents: Buffer[] = [];
  let total = 0;
  for (const [path, template] of conversationPaths.entries()) {
    const root = await findPath(template, ref);
    if (!root) continue;
    for (const below of await filesUnder(root)) {
      const content = await readFile(join(root, below));
      total += content.length;
      if (total > MAX_CONVERSATION_BYTES) {
        throw new LaunchError(`the conversation is larger than ${MAX_CONVERSATION_BYTES / 1024 ** 2} MB`);
      }
      files.push({ path, below, size: content.length });
      contents.push(content);
    }
  }
  const header = Buffer.from(JSON.stringify({ ...ref, cwd, files } satisfies Header));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  return Buffer.concat([length, header, await promisify(gzip)(Buffer.concat(contents))]);
}

export function readHeader(archive: Buffer): Header {
  return JSON.parse(archive.toString("utf8", 4, 4 + archive.readUInt32BE(0))) as Header;
}

// Whether a session could continue here, asked before it is stopped elsewhere.
export function checkCanReceive(adapterName: string, cwd: string): void {
  const { binary } = movableAdapter(adapterName);
  const dir = expandHome(cwd);
  if (!existsSync(dir)) throw new LaunchError(`${cwd} doesn't exist there`);
  const installed = (process.env.PATH ?? "").split(delimiter).some((d) => existsSync(join(d, binary)));
  if (!installed && !existsSync(expandHome(binary))) throw new LaunchError(`${binary} isn't installed there`);
}

export async function unpackConversation(archive: Buffer): Promise<void> {
  const header = readHeader(archive);
  checkCanReceive(header.adapterName, header.cwd);
  const id = safeId(header.conversationId);
  const project = await resolvedProject(header.cwd);
  const roots = movableAdapter(header.adapterName).conversationPaths.map((template) =>
    expandHome(template).replaceAll("{sessionId}", id).replaceAll("{project}", project),
  );
  for (const { path, below } of header.files) {
    if (!roots[path] || below.split(/[\\/]/).includes("..")) throw new LaunchError("malformed conversation archive");
  }
  const contents = await promisify(gunzip)(archive.subarray(4 + archive.readUInt32BE(0)), {
    maxOutputLength: MAX_CONVERSATION_BYTES,
  });

  // An earlier copy is out of date if the session has been here before, but it
  // may hold turns from while this host was cut off, so the last one is kept.
  const replaced = join(stateDir, "replaced-conversations", id);
  await rm(replaced, { recursive: true, force: true });
  for (const [i, root] of roots.entries()) {
    if (!existsSync(root)) continue;
    await mkdir(replaced, { recursive: true, mode: 0o700 });
    await cp(root, join(replaced, String(i)), { recursive: true });
    await rm(root, { recursive: true });
  }

  let offset = 0;
  for (const { path, below, size } of header.files) {
    const target = join(roots[path], below);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, contents.subarray(offset, offset + size), { mode: 0o600 });
    offset += size;
  }
}

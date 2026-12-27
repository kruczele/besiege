// The control plane's part in continuing a session on another machine: it
// carries the conversation from the host that has it to the one that wants it,
// and keeps a copy of each for when the former is switched off.
import type Database from "better-sqlite3";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findAgentConfig } from "./agent-config.js";
import * as conversations from "./conversations.js";
import type { ConversationRef } from "./conversations.js";
import { fleetToken, hostUrl, isHostOnline } from "./fleet.js";
import type { HeartbeatExec } from "./heartbeat.js";
import { hostId as selfId } from "./host.js";
import { stateDir } from "./paths.js";
import { LaunchError, resolveResumeConversationId, waitForExit } from "./pty-host.js";
import * as remote from "./remote-exec.js";
import { killSession, sessionHost, type TerminalSessionRow } from "./terminals.js";

// Quiet this long means the turn is over and its transcript is on disk.
const SETTLED_MS = 10_000;

const copiesDir = join(stateDir, "conversations");
const copyPath = (sessionId: string) => join(copiesDir, `${sessionId}.bin`);

function conversationOf(row: TerminalSessionRow): ConversationRef {
  const adapterName = row.agent_adapter_name;
  const conversationId = adapterName
    ? resolveResumeConversationId(findAgentConfig(adapterName), row.agent_session_id, row.resume_session_id)
    : null;
  if (!adapterName || !conversationId) throw new LaunchError("session has no resumable agent conversation");
  return { adapterName, conversationId, cwd: row.cwd };
}

function on(host: string) {
  if (host === selfId) {
    return {
      locate: conversations.locateConversation,
      check: async (adapterName: string, cwd: string) => conversations.checkCanReceive(adapterName, cwd),
      unpack: conversations.unpackConversation,
      pack: async (ref: ConversationRef, execId: string | null) => {
        if (execId) await waitForExit(execId);
        return conversations.packConversation(ref);
      },
    };
  }
  const url = hostUrl(host);
  if (!url) throw new LaunchError(`${host} is unreachable`);
  const explain = async <T>(call: Promise<T>): Promise<T> => {
    try {
      return await call;
    } catch (err) {
      if (err instanceof remote.UnknownRouteError) {
        throw new LaunchError(`Besiege on ${host} is too old to move sessions. Update it first.`);
      }
      if (err instanceof LaunchError) throw new LaunchError(`${host}: ${err.message}`);
      throw err;
    }
  };
  const token = fleetToken();
  return {
    locate: (ref: ConversationRef) => explain(remote.locateConversationRemote(url, token, ref)),
    check: (adapterName: string, cwd: string) => explain(remote.checkCanReceiveRemote(url, token, adapterName, cwd)),
    unpack: (archive: Buffer) => explain(remote.unpackConversationRemote(url, token, archive)),
    pack: (ref: ConversationRef, execId: string | null) =>
      explain(remote.packConversationRemote(url, token, ref, execId)),
  };
}

async function readCopy(row: TerminalSessionRow): Promise<{ archive: Buffer; savedAt: Date } | null> {
  const path = copyPath(row.agent_session_id!);
  try {
    return { archive: await readFile(path), savedAt: (await stat(path)).mtime };
  } catch {
    return null;
  }
}

// Ends `prior` and puts its conversation on `target`. Everything that can
// refuse is asked first, so that a move that can't work leaves it running.
export async function moveConversation(
  db: Database.Database,
  prior: TerminalSessionRow,
  target: string,
  note: (message: string) => void,
): Promise<{ cwd: string; reason: string }> {
  const source = sessionHost(prior);
  const ref = conversationOf(prior);
  const running = prior.status === "active";

  if (!isHostOnline(source)) {
    const copy = await readCopy(prior);
    if (!copy) {
      throw new LaunchError(`${source} is offline and there is no copy of this conversation. Bring it back to move it.`);
    }
    const { cwd } = conversations.readHeader(copy.archive);
    await on(target).check(ref.adapterName, cwd);
    note(`copying the conversation to ${target}…`);
    await on(target).unpack(copy.archive);
    // If it still runs there, the host is told to stop it when it returns.
    if (running) {
      db.prepare("UPDATE terminal_sessions SET status = 'exited', exited_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        prior.id,
      );
    }
    return { cwd, reason: `moved from ${source}, as of ${copy.savedAt.toISOString()}` };
  }

  const { cwd } = await on(source).locate(ref);
  await on(target).check(ref.adapterName, cwd);
  if (running) {
    note(`stopping the session on ${source}…`);
    await killSession(db, prior);
  }
  note(`copying the conversation from ${source} to ${target}…`);
  await on(target).unpack(await on(source).pack(ref, running ? prior.exec_id : null));
  return { cwd, reason: `moved from ${source}` };
}

// Exec id to the output its copy includes.
const copied = new Map<string, number>();
const copying = new Set<string>();

// Called for every heartbeat; fetches the conversation once per finished turn.
export async function keepCopy(row: TerminalSessionRow, host: string, exec: HeartbeatExec): Promise<void> {
  if (!row.agent_adapter_name || !row.agent_session_id || exec.lastInputAt === null) return;
  if (!findAgentConfig(row.agent_adapter_name)?.conversationPaths) return;
  if (exec.status === "active" && (exec.silentMs ?? 0) < SETTLED_MS) return;
  if ((copied.get(exec.execId) ?? 0) >= exec.lastOutputAt || copying.has(host)) return;

  copying.add(host);
  // Not retried until there is new output: a host that can't do it would
  // otherwise be asked on every heartbeat.
  copied.set(exec.execId, exec.lastOutputAt);
  try {
    const archive = await on(host).pack(conversationOf(row), null);
    await mkdir(copiesDir, { recursive: true, mode: 0o700 });
    const path = copyPath(row.agent_session_id);
    await writeFile(`${path}.tmp`, archive, { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  } catch (err) {
    if (!(err instanceof LaunchError)) {
      console.error(`copying session ${row.id} from ${host} failed: ${(err as Error).message}`);
    }
  } finally {
    copying.delete(host);
  }
}

export async function dropCopy(sessionId: string): Promise<void> {
  await rm(copyPath(sessionId), { force: true });
}

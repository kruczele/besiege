// Detects the SessionStart hook silently never firing for a Claude session
// — i.e. `packages/daemon/README.md`'s "Wiring Claude Code hooks" step was
// never done on this machine (or this project's .claude/settings.json) —
// and raises a system notification with a copy-paste-ready fix, instead of
// every session just silently missing its edicts context forever. Wiring is
// per-machine, and the control plane runs this check for sessions on every
// host, so each warning names the host it's about.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { hostId as selfId } from "./host.js";

// This module runs as either dist/hook-health.js (prod) or
// src/hook-health.ts (dev, under tsx watch) — import.meta.url differs
// between the two, so it is NOT a stable anchor for locating the built hook
// scripts. Going one directory up from wherever this file happens to live
// always lands on the daemon package root, from which dist/hooks/*.js — the
// built, runnable entry points, regardless of which mode the daemon itself
// is running under — is stable. Same technique as terminals.ts's
// MCP_ENTRY_POINT.
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL_HOOKS_DIR = join(PACKAGE_ROOT, "dist", "hooks");
// Another host's checkout path isn't known here, and this machine's would be
// wrong there.
const REMOTE_HOOKS_DIR = "/path/to/besiege/packages/daemon/dist/hooks";

// How long to give a session, once running, before concluding its
// SessionStart/PreInvocation hook never fired at all, rather than
// misflagging one that's simply still starting up.
const CONFIRM_GRACE_MS = 20_000;

// Adapters this module knows how to detect/fix missing hook wiring for —
// keyed by agent_adapter_name, same as the hardcoded check used to be.
// Widen this if a third adapter grows hook support.
const HOOKED_ADAPTERS = ["Claude", "Antigravity (agy)"] as const;

function buildHooksMissingMessage(adapterName: string, host: string): string {
  const isLocal = host === selfId;
  const hooksDir = isLocal ? LOCAL_HOOKS_DIR : REMOTE_HOOKS_DIR;
  const pathNote = isLocal ? [] : ["", `Replace /path/to/besiege with the absolute path of the Besiege checkout on ${host}.`];

  if (adapterName === "Antigravity (agy)") {
    const hooksJsonSnippet = JSON.stringify(
      {
        besiege: {
          PreInvocation: [{ type: "command", command: `node ${hooksDir}/agy-pre-invocation.js` }],
          Stop: [{ type: "command", command: `node ${hooksDir}/agy-stop.js` }],
        },
      },
      null,
      2,
    );

    return [
      "In order for Besiege to work with Antigravity (agy), its PreInvocation/Stop hooks need to be " +
        `registered in agy's global hooks config on ${host}. An agent or a user needs to add the ` +
        'following to ~/.gemini/config/hooks.json there (create the file with {} first if it doesn\'t exist; ' +
        "merge into it rather than overwriting, if it already has other named hooks):",
      "",
      "```json",
      hooksJsonSnippet,
      "```",
      ...pathNote,
      "",
      "Note: agy's hook schema was reverse-engineered (no official reference was available) — if this " +
        "doesn't take effect, double-check the field names against `packages/daemon/README.md`'s " +
        '"Wiring Antigravity (agy) hooks" section.',
    ].join("\n");
  }

  const settingsSnippet = JSON.stringify(
    {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: `node ${hooksDir}/session-start.js` }] }],
        Notification: [{ hooks: [{ type: "command", command: `node ${hooksDir}/notification.js` }] }],
      },
    },
    null,
    2,
  );

  return [
    "In order for Besiege to work, its SessionStart/Notification hooks need to be registered in Claude " +
      `Code's global config on ${host}. An agent or a user needs to add the following to ` +
      "~/.claude/settings.json there (create the file with {} first if it doesn't exist; merge into any " +
      'existing "hooks" key rather than overwriting it):',
    "",
    "```json",
    settingsSnippet,
    "```",
    ...pathNote,
  ].join("\n");
}

interface HookOffenderRow {
  id: number;
  agentSessionId: string;
  cwd: string;
  agentAdapterName: string;
  hostId: string;
}

// Called on the same interval as expireStaleClaims (index.ts) — cheap
// no-op query when there's nothing overdue, which is the common case once
// hooks are actually working.
export function checkHookHealth(db: Database.Database): void {
  const cutoff = new Date(Date.now() - CONFIRM_GRACE_MS).toISOString();
  // agy's hook first fires on a prompt, not at startup, so an unprompted
  // session proves nothing. A conversation id means it was prompted, except on
  // a resumed session, which inherits one.
  const offenders = db
    .prepare(
      `SELECT id, agent_session_id AS agentSessionId, cwd, agent_adapter_name AS agentAdapterName,
              COALESCE(host_id, ?) AS hostId
       FROM terminal_sessions ts
       WHERE agent_adapter_name IN (${HOOKED_ADAPTERS.map(() => "?").join(", ")})
         AND agent_session_id IS NOT NULL
         AND hook_confirmed_at IS NULL
         AND hook_warning_sent_at IS NULL
         AND placed_at < ?
         AND (agent_adapter_name != 'Antigravity (agy)'
              OR (resume_session_id IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM terminal_sessions prior
                                  WHERE prior.agent_session_id = ts.agent_session_id AND prior.id < ts.id)))`,
    )
    .all(selfId, ...HOOKED_ADAPTERS, cutoff) as HookOffenderRow[];

  if (offenders.length === 0) return;

  const now = new Date().toISOString();
  const markWarned = db.prepare("UPDATE terminal_sessions SET hook_warning_sent_at = ? WHERE id = ?");
  for (const offender of offenders) markWarned.run(now, offender.id);

  // One open warning per host and adapter is enough until the operator
  // dismisses it — every session spawned while hooks are broken would
  // otherwise queue up its own identical copy in the inbox.
  const findOpen = db.prepare(
    "SELECT 1 FROM notifications WHERE kind = 'hooks-missing' AND acknowledged_at IS NULL AND message = ?",
  );
  const insert = db.prepare(
    "INSERT INTO notifications (session_id, cwd, message, kind, created_at) VALUES (?, ?, ?, 'hooks-missing', ?)",
  );
  for (const offender of offenders) {
    const message = buildHooksMissingMessage(offender.agentAdapterName, offender.hostId);
    if (!findOpen.get(message)) insert.run(offender.agentSessionId, offender.cwd, message, now);
  }
}

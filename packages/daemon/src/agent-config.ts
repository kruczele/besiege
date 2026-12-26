// Agent adapters are a hand-edited YAML config, not a database table — the
// flags for third-party CLIs are easy to get wrong or for the CLI to change,
// and a config file the user can fix in an editor beats a CRUD UI/API for
// that. agents.default.yaml ships with Besiege (checked in); agents.local.yaml
// is gitignored and joined on top of it by name, so a user's own additions
// or overrides never conflict with an upstream update to the defaults.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

export interface AgentConfig {
  name: string;
  binary: string;
  yoloFlag?: string;
  mcpConfigFlag?: string;
  // How to open an interactive session with a first message already sent;
  // {prompt} is substituted. Always passed last. Needed to start on a task.
  promptArgs?: string;
  sessionIdFlag?: string;
  resumeFlag?: string;
  // For CLIs with no per-launch --mcp-config-style flag (e.g. agy, where
  // MCP servers are a persistent named registry) — an argv template run
  // once before spawn to (idempotently) register Besiege's MCP server,
  // instead of pointing the launch itself at a config file. {execPath} and
  // {mcpEntryPoint} get substituted, same spirit as {path}/{sessionId}
  // elsewhere. See ensureMcpRegistered in terminals.ts.
  mcpRegisterCommand?: string;
  // For CLIs with no way to pre-assign/learn a conversation id at launch
  // (e.g. agy) — path to a JSON file (map of absolute cwd -> conversation
  // id) that gets a fresh entry on a session's first prompt, polled
  // post-spawn to discover the id for resumeFlag. See pty-host.ts. "~" is expanded the same way cwd is.
  sessionIdFromWorkspaceCache?: string;
  // Same purpose as sessionIdFromWorkspaceCache, for CLIs that persist each
  // conversation as a rollout-*.jsonl file under a date-sharded directory
  // (codex: ~/.codex/sessions/YYYY/MM/DD/) whose first line is a
  // session_meta record carrying the conversation id and cwd.
  sessionIdFromRolloutDir?: string;
  // The files and directories that hold one conversation, copied when a session
  // moves to another machine; the first must exist. {sessionId} is the
  // conversation id and {project} the working directory the way Claude Code
  // names it (every non-alphanumeric character as "-"). Without it, sessions
  // can only be resumed where they ran.
  conversationPaths?: string[];
  // Always place this adapter's sessions on this host (a fleet host id)
  // instead of letting the scheduler choose. For agents that only work where
  // their data lives. A host named in the spawn request still wins, and
  // resuming a session stays on its original host by default. Read by the
  // control plane, which does the placing, so it only needs to be set there.
  host?: string;
}

// Same anchor logic as terminals.ts's MCP_ENTRY_POINT: this module runs as
// either dist/agent-config.js (prod) or src/agent-config.ts (dev, tsx watch),
// so one directory up from wherever it happens to live is the stable way to
// reach the package root either way.
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PATH = join(PACKAGE_ROOT, "agents.default.yaml");
const LOCAL_PATH = join(PACKAGE_ROOT, "agents.local.yaml");

function loadYamlList(path: string): AgentConfig[] {
  if (!existsSync(path)) return [];
  const parsed: unknown = parse(readFileSync(path, "utf8"));
  return Array.isArray(parsed) ? (parsed as AgentConfig[]) : [];
}

// Re-read on every call rather than cached once — these are hand-edited
// files a user expects to take effect on the next launch without a daemon
// restart, and reading two small YAML files is cheap.
export function loadAgentConfigs(): AgentConfig[] {
  const byName = new Map<string, AgentConfig>();
  for (const entry of loadYamlList(DEFAULT_PATH)) byName.set(entry.name, entry);
  for (const entry of loadYamlList(LOCAL_PATH)) byName.set(entry.name, entry);
  return [...byName.values()];
}

export function findAgentConfig(name: string): AgentConfig | undefined {
  return loadAgentConfigs().find((a) => a.name === name);
}

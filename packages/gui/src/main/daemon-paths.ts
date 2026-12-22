import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Mirrors packages/daemon/src/paths.ts — must stay in sync with it.
// Worth extracting into a shared workspace package once a third
// consumer (TUI, MCP server, wrapper) needs the same resolution.
const override = process.env.BESIEGE_STATE_DIR;
const xdgStateHome = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
export const stateDir = override ?? join(xdgStateHome, "besiege");
export const socketPath = join(stateDir, "daemon.sock");

// Set when the daemon isn't reachable over a Unix socket: the app running
// natively on Windows against a daemon in WSL2 (its BESIEGE_CLIENT_PORT).
const daemonUrl = process.env.BESIEGE_DAEMON_URL ? new URL(process.env.BESIEGE_DAEMON_URL) : null;

let cachedToken: string | undefined;

// Read on first use and retried until it succeeds, because the file is
// typically on \\wsl.localhost, which may not be up when the app starts.
function authHeaders(): Record<string, string> {
  if (!cachedToken) {
    const file = process.env.BESIEGE_DAEMON_TOKEN_FILE;
    cachedToken = process.env.BESIEGE_DAEMON_TOKEN ?? (file ? readFileSync(file, "utf8").trim() : undefined);
  }
  return cachedToken ? { Authorization: `Bearer ${cachedToken}` } : {};
}

export function daemonHttpTarget() {
  if (!daemonUrl) return { socketPath, headers: {} };
  return { hostname: daemonUrl.hostname, port: daemonUrl.port, headers: authHeaders() };
}

export function daemonWsTarget(path: string): { url: string; headers: Record<string, string> } {
  if (!daemonUrl) return { url: `ws+unix://${socketPath}:${path}`, headers: {} };
  return { url: `ws://${daemonUrl.host}${path}`, headers: authHeaders() };
}

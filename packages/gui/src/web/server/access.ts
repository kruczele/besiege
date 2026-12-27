import type { IncomingMessage } from "node:http";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

// Why a request must be refused, or null to let it through. Listening on
// loopback keeps other machines out, but not web pages open in this machine's
// browser, and the API runs arbitrary commands. So this has to cover every
// route and WebSocket upgrade.
export function refusal(req: Pick<IncomingMessage, "headers">): string | null {
  const host = req.headers.host?.toLowerCase() ?? "";
  // Any other name means a page rebound its own DNS name to 127.0.0.1.
  if (!LOOPBACK_HOSTS.has(host.replace(/:\d+$/, ""))) return "unexpected Host";

  const { origin } = req.headers;
  if (origin !== undefined && (!URL.canParse(origin) || new URL(origin).host !== host)) return "cross-origin request";
  return null;
}

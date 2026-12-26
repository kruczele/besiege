import type { IncomingMessage } from "node:http";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

export function parseUsers(value: string | undefined): Set<string> {
  return new Set((value ?? "").split(",").map((u) => u.trim().toLowerCase()).filter(Boolean));
}

// Why a request must be refused, or null to let it through. The API runs
// arbitrary commands, so this covers every route and WebSocket upgrade.
//
// The server only listens on loopback, so a request comes either from this
// machine or through `tailscale serve`. The proxy overwrites X-Forwarded-For
// and Tailscale-User-Login itself, so a remote caller can neither hide that it
// was forwarded nor claim another login. Tagged devices and Funnel visitors
// get no login, and so no access.
export function refusal(req: Pick<IncomingMessage, "headers">, users: Set<string>): string | null {
  const { headers } = req;
  const host = headers.host?.toLowerCase() ?? "";
  const hostname = host.replace(/:\d+$/, "");

  if (headers["x-forwarded-for"] === undefined) {
    // Any other name means a page rebound its own DNS name to 127.0.0.1.
    if (!LOOPBACK_HOSTS.has(hostname)) return "unexpected Host";
  } else {
    if (!hostname.endsWith(".ts.net")) return "unexpected Host: open the machine's full .ts.net name";
    const login = headers["tailscale-user-login"];
    if (typeof login !== "string") return "no Tailscale identity on this request";
    if (!users.has(login.toLowerCase())) return `${login} is not in BESIEGE_WEB_ALLOWED_USERS`;
  }

  if (headers.origin !== undefined) {
    const origin = URL.canParse(headers.origin) ? new URL(headers.origin).host : null;
    if (origin !== host) return "cross-origin request";
  }
  return null;
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseUsers, refusal } from "../src/web/server/access.js";

const users = parseUsers(" Me@example.com, ");
const check = (headers: Record<string, string>, allowed = users) => refusal({ headers }, allowed);

const viaServe = {
  host: "box.tail1234.ts.net",
  "x-forwarded-for": "100.64.0.2",
  "tailscale-user-login": "me@example.com",
};

test("this machine needs no identity", () => {
  assert.equal(check({ host: "127.0.0.1:4571" }), null);
  assert.equal(check({ host: "localhost:4571", origin: "http://localhost:4571" }, new Set()), null);
});

test("a DNS name rebound to loopback is refused", () => {
  assert.match(check({ host: "evil.example:4571" })!, /Host/);
  assert.match(check({ host: "box.tail1234.ts.net" })!, /Host/);
  assert.match(check({})!, /Host/);
});

test("an allowed login gets in through tailscale serve", () => {
  assert.equal(check(viaServe), null);
  assert.equal(check({ ...viaServe, origin: "https://box.tail1234.ts.net" }), null);
});

test("other logins, tagged devices and an empty allowlist are refused", () => {
  assert.match(check({ ...viaServe, "tailscale-user-login": "you@example.com" })!, /ALLOWED_USERS/);
  assert.match(check(viaServe, parseUsers(undefined))!, /ALLOWED_USERS/);
  const { "tailscale-user-login": _, ...anonymous } = viaServe;
  assert.match(check(anonymous)!, /identity/);
});

test("a forwarded request can't pass as local by its Host", () => {
  assert.match(check({ host: "localhost:4571", "x-forwarded-for": "100.64.0.2" })!, /Host/);
});

test("cross-origin requests are refused", () => {
  assert.match(check({ ...viaServe, origin: "https://evil.example" })!, /cross-origin/);
  assert.match(check({ ...viaServe, origin: "null" })!, /cross-origin/);
  assert.match(check({ host: "127.0.0.1:4571", origin: "http://127.0.0.1:3000" })!, /cross-origin/);
});

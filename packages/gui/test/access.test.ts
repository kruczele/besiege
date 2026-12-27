import assert from "node:assert/strict";
import { test } from "node:test";
import { refusal } from "../src/web/server/access.js";

const check = (headers: Record<string, string>) => refusal({ headers });

test("the UI's own requests get through", () => {
  assert.equal(check({ host: "127.0.0.1:4571" }), null);
  assert.equal(check({ host: "localhost:4571", origin: "http://localhost:4571" }), null);
});

test("a DNS name rebound to loopback is refused", () => {
  assert.match(check({ host: "evil.example:4571" })!, /Host/);
  assert.match(check({ host: "evil.example:4571", origin: "http://evil.example:4571" })!, /Host/);
  assert.match(check({})!, /Host/);
});

test("cross-origin requests are refused", () => {
  assert.match(check({ host: "127.0.0.1:4571", origin: "https://evil.example" })!, /cross-origin/);
  assert.match(check({ host: "127.0.0.1:4571", origin: "null" })!, /cross-origin/);
  assert.match(check({ host: "127.0.0.1:4571", origin: "http://127.0.0.1:3000" })!, /cross-origin/);
});

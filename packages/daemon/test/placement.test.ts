import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const state = mkdtempSync(join(tmpdir(), "besiege-placement-"));
process.env.BESIEGE_STATE_DIR = state;
process.env.BESIEGE_HOST_ID = "control";
delete process.env.BESIEGE_PRIMARY_URL;
writeFileSync(join(state, "fleet.yaml"), "hosts:\n  control:\n    pool: false\n");

const { openDb } = await import("../src/db.js");
const { choosePlacement, recordHeartbeat } = await import("../src/fleet.js");

const db = openDb();
const GiB = 1024 ** 3;
const beat = (hostId: string, load1: number, usedMemory: number) =>
  recordHeartbeat(db, {
    hostId,
    bootId: "boot",
    url: `http://${hostId}`,
    execs: [],
    stats: {
      platform: "linux",
      cpus: 16,
      load1,
      load5: load1,
      memTotalBytes: 100 * GiB,
      memAvailableBytes: (100 - usedMemory) * GiB,
    },
  } as Parameters<typeof recordHeartbeat>[1]);
const place = async () => {
  const placement = await choosePlacement(db, { adapterName: "Claude", origin: null, requires: [] }, () => {});
  placement.settle();
  return placement;
};

test("a CPU burst does not refuse a session that fits in memory", async () => {
  beat("busy", 14, 10);
  beat("busier", 30, 10);
  const placement = await place();
  assert.equal(placement.hostId, "busy");
  assert.equal(placement.reason, "cpu busy");
});

test("a host with spare CPU is preferred over a busy one", async () => {
  beat("idle", 1, 50);
  assert.equal((await place()).hostId, "idle");
});

test("the memory limit stays hard", async () => {
  for (const id of ["busy", "busier", "idle"]) beat(id, 1, 90);
  await assert.rejects(place(), /no host can take this session/);
});

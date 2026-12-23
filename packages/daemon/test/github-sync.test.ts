import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

const home = mkdtempSync(join(tmpdir(), "besiege-test-"));
process.env.BESIEGE_STATE_DIR = home;
process.env.GH_CONFIG_DIR = home;
process.env.PATH = `${home}:${process.env.PATH}`;
delete process.env.GITHUB_TOKEN;
writeFileSync(join(home, "hosts.yml"), "github.com:\n  user: personal\n  users:\n    personal:\n    work:\n");
writeFileSync(join(home, "gh"), '#!/bin/sh\ncase "$*" in *"--user work"*) echo work;; *) echo personal;; esac\n');
chmodSync(join(home, "gh"), 0o755);

const { openDb } = await import("../src/db.js");
const { buildServer } = await import("../src/server.js");
const { syncAllActivePrs, syncStatusLinks } = await import("../src/github.js");

it("releases claims on merged PRs that only a non-active gh account can see", async () => {
  const seen: { token: string; ids: string[] }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const token = (init.headers as Record<string, string>).Authorization.replace("bearer ", "");
    if (url.includes("/pulls/")) {
      return token === "work"
        ? Response.json({ node_id: "N3", head: { ref: "b3" } })
        : new Response("", { status: 404 });
    }
    const ids = [...(JSON.parse(init.body as string).query as string).matchAll(/id: "(\w+)"/g)].map((m) => m[1]);
    seen.push({ token, ids });
    const visible = (id: string) => token === "work" || id === "N1";
    return Response.json({
      data: Object.fromEntries(
        ids.map((id, i) => [
          `pr${i}`,
          visible(id)
            ? { state: "MERGED", isDraft: false, merged: true, reviewDecision: "APPROVED", headRefName: "b", commits: { nodes: [] } }
            : null,
        ]),
      ),
    });
  }) as typeof fetch;

  const db = openDb();
  const now = new Date().toISOString();
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60_000).toISOString();
  db.prepare("INSERT INTO campaigns (id, name, created_at) VALUES (1, 'c', ?)").run(now);
  db.prepare("INSERT INTO campaign_repos (id, campaign_id, github_full_name, created_at) VALUES (1, 1, 'o/r', ?)").run(now);
  const addPr = db.prepare(
    `INSERT INTO prs (id, repo_id, github_pr_number, github_node_id, lifecycle, ci_status, review_state, synced_at, created_at)
     VALUES (?, 1, ?, ?, 'open', 'passing', 'approved', ?, ?)`,
  );
  const claim = db.prepare(
    "INSERT INTO pr_claims (pr_id, agent_id, session_id, claimed_at, heartbeat_at) VALUES (?, 'a', 's', ?, ?)",
  );
  addPr.run(1, 1, "N1", fiveMinutesAgo, now);
  addPr.run(2, 2, "N2", fiveMinutesAgo, now);
  addPr.run(3, 3, null, null, now);
  addPr.run(4, 4, "N4", fiveMinutesAgo, now);
  for (const id of [1, 2, 3]) claim.run(id, now, now);

  await syncAllActivePrs(db);

  assert.deepEqual(seen, [
    { token: "personal", ids: ["N1", "N2", "N3"] },
    { token: "work", ids: ["N2", "N3"] },
  ]);
  assert.deepEqual(db.prepare("SELECT lifecycle FROM prs ORDER BY id").pluck().all(), ["merged", "merged", "merged", "open"]);
  assert.equal(db.prepare("SELECT COUNT(*) FROM pr_claims WHERE released_at IS NULL").pluck().get(), 0);
  db.close();
});

it("tracks unregistered PRs linked from a live session's latest status", async () => {
  const asked: { token: string; numbers: number[] }[] = [];
  const github: Record<number, { state: string; merged: boolean }> = {
    11: { state: "MERGED", merged: true },
    12: { state: "CLOSED", merged: false },
    13: { state: "OPEN", merged: false },
  };
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const token = (init.headers as Record<string, string>).Authorization.replace("bearer ", "");
    const numbers = [...(JSON.parse(init.body as string).query as string).matchAll(/number: (\d+)/g)].map((m) => Number(m[1]));
    asked.push({ token, numbers });
    return Response.json({
      data: Object.fromEntries(
        numbers.map((n, i) => [`l${i}`, token === "work" ? { pullRequest: { ...github[n], isDraft: false } } : null]),
      ),
    });
  }) as typeof fetch;

  const db = openDb();
  const app = await buildServer(db);
  const now = new Date().toISOString();
  const addSession = db.prepare(
    "INSERT INTO terminal_sessions (campaign_id, cwd, status, agent_session_id, created_at) VALUES (1, '/', ?, ?, ?)",
  );
  addSession.run("active", "live", now);
  addSession.run("exited", "gone", now);
  const report = (sessionId: string, numbers: number[]) =>
    app.inject({
      method: "POST",
      url: "/status-updates",
      payload: { sessionId, summary: "x", prUrls: numbers.map((n) => `https://github.com/o/r/pull/${n}`) },
    });
  await report("live", [10]);
  await report("live", [11, 12, 13]);
  await report("gone", [14]);

  await syncStatusLinks(db);
  const updates = (await app.inject("/status-updates")).json() as { prs: { number: number; lifecycle: string | null }[] }[];
  assert.deepEqual(
    updates.flatMap((u) => u.prs.map((p) => [p.number, p.lifecycle])),
    [[14, null], [11, "merged"], [12, "closed"], [13, "open"], [10, null]],
  );

  await syncStatusLinks(db);
  assert.deepEqual(asked, [
    { token: "personal", numbers: [11, 12, 13] },
    { token: "work", numbers: [11, 12, 13] },
    { token: "personal", numbers: [12, 13] },
    { token: "work", numbers: [12, 13] },
  ]);
  await app.close();
  db.close();
});

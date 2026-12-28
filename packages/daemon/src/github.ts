import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { parse as parseYaml } from "yaml";

interface PrRow {
  id: number;
  github_node_id: string;
}

interface PrRowPartial {
  id: number;
  github_pr_number: number | null;
  github_node_id: string | null;
  repo_full_name: string;
}

interface GitHubPrState {
  lifecycle: string;
  ciStatus: string;
  ciCheckName: string | null;
  reviewState: string;
  branchName: string | null;
}

// Maps GitHub PR state to our lifecycle enum.
function mapState(state: string, isDraft: boolean, merged: boolean): string {
  if (merged) return "merged";
  if (state === "CLOSED") return "closed";
  if (isDraft) return "open";
  return "open";
}

// Maps GitHub's aggregate review decision (accounts for required reviewers
// and dismissed reviews, unlike a single `reviews(last: 1)` node) to our
// review_state. REVIEW_REQUIRED and null (no reviews requested at all) are
// both "missing" — the board only needs to know whether a human has to look.
function mapReview(reviewDecision: string | null): string {
  if (reviewDecision === "APPROVED") return "approved";
  if (reviewDecision === "CHANGES_REQUESTED") return "changes-requested";
  return "missing";
}

// Maps GitHub CI rollup state to our ci_status. PENDING/EXPECTED (checks
// queued or not yet reported) both count as "running" rather than
// "unknown" — "unknown" is reserved for a PR with no CI configured at all
// (null rollup), which the board treats the same as "running" (not
// confirmed safe) but is worth keeping distinct in the data itself.
function mapCi(rollupState: string | null, contexts: { name: string; conclusion: string | null }[]): {
  ciStatus: string;
  ciCheckName: string | null;
} {
  if (!rollupState) return { ciStatus: "unknown", ciCheckName: null };
  if (rollupState === "SUCCESS") return { ciStatus: "passing", ciCheckName: null };
  if (rollupState === "PENDING" || rollupState === "EXPECTED") return { ciStatus: "running", ciCheckName: null };
  const failed = contexts.find((c) => c.conclusion === "FAILURE" || c.conclusion === "TIMED_OUT");
  return { ciStatus: "failing", ciCheckName: failed?.name ?? null };
}

function buildBatchQuery(nodeIds: string[]): string {
  const aliases = nodeIds
    .map(
      (id, i) => `
    pr${i}: node(id: "${id}") {
      ... on PullRequest {
        state
        isDraft
        merged
        reviewDecision
        headRefName
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                state
                contexts(first: 20) {
                  nodes {
                    ... on CheckRun { name conclusion }
                    ... on StatusContext { context state }
                  }
                }
              }
            }
          }
        }
      }
    }`,
    )
    .join("\n");
  return `{ ${aliases} }`;
}

async function postGraphql(query: string, token: string): Promise<Record<string, unknown> | null> {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "besiege-daemon",
    },
    body: JSON.stringify({ query }),
  });
  if (!res.ok) {
    throw new Error(`GitHub GraphQL responded ${res.status}: ${await res.text()}`);
  }

  const json = (await res.json()) as { data?: Record<string, unknown> | null; errors?: { type?: string }[] };
  const unexpected = json.errors?.filter((e) => e.type !== "NOT_FOUND") ?? [];
  if (unexpected.length > 0) {
    console.warn("GitHub GraphQL partial errors:", unexpected);
  }
  return json.data ?? null;
}

async function graphqlBatch(
  nodeIds: string[],
  token: string,
): Promise<{ states: Map<string, GitHubPrState>; notVisible: string[] }> {
  // Kept well under GitHub's alias-batch cost ceiling: each aliased node here
  // also pulls a nested commits→statusCheckRollup→contexts tree, so a batch
  // of 100 of these is cost-heavy enough to occasionally get rejected by
  // GitHub outright. When that happened at BATCH_SIZE=100, one failing batch
  // used to throw and take every other batch's already-fetched results down
  // with it (see the try/catch below) — with 100+ PRs needing 2+ batches,
  // that meant a single bad batch could block *all* PRs, including merged
  // ones, from ever having their lifecycle refreshed.
  const BATCH_SIZE = 50;
  const result = new Map<string, GitHubPrState>();
  const notVisible: string[] = [];

  for (let i = 0; i < nodeIds.length; i += BATCH_SIZE) {
    const batch = nodeIds.slice(i, i + BATCH_SIZE);
    const query = buildBatchQuery(batch);

    let data: Record<string, unknown> | null;
    try {
      data = await postGraphql(query, token);
    } catch (err) {
      // A single failing batch (rate limit, cost limit, transient network
      // error) must not discard the results already fetched from other
      // batches in this call — skip just this batch's PRs and let them pick
      // up their state on the next sync cycle instead.
      console.warn(`GitHub GraphQL batch of ${batch.length} failed, skipping:`, err);
      continue;
    }

    batch.forEach((nodeId, j) => {
      const pr = data?.[`pr${j}`] as {
        state: string;
        isDraft: boolean;
        merged: boolean;
        reviewDecision: string | null;
        headRefName: string;
        commits: {
          nodes: {
            commit: {
              statusCheckRollup: {
                state: string;
                contexts: { nodes: { name?: string; context?: string; conclusion?: string | null; state?: string }[] };
              } | null;
            };
          }[];
        };
      } | null;

      if (!pr) {
        // No data at all means the query failed, which says nothing about access.
        if (data) notVisible.push(nodeId);
        return;
      }

      const lifecycle = mapState(pr.state, pr.isDraft, pr.merged);
      const reviewState = mapReview(pr.reviewDecision);
      const rollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? null;
      const contexts = (rollup?.contexts?.nodes ?? []).map((n) => ({
        name: n.name ?? n.context ?? "unknown",
        conclusion: n.conclusion ?? (n.state === "FAILURE" ? "FAILURE" : null),
      }));
      const { ciStatus, ciCheckName } = mapCi(rollup?.state ?? null, contexts);

      result.set(nodeId, { lifecycle, ciStatus, ciCheckName, reviewState, branchName: pr.headRefName ?? null });
    });
  }

  return { states: result, notVisible };
}

async function fetchPrStates(nodeIds: string[]): Promise<Map<string, GitHubPrState>> {
  const all = new Map<string, GitHubPrState>();
  let remaining = nodeIds;
  for (const token of gitHubTokens()) {
    const { states, notVisible } = await graphqlBatch(remaining, token);
    for (const [nodeId, state] of states) all.set(nodeId, state);
    remaining = notVisible;
    if (remaining.length === 0) return all;
  }
  console.warn(`${remaining.length} tracked PR(s) not visible to any GitHub account: ${remaining.join(", ")}`);
  return all;
}

export function getGitHubToken(): string | null {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;

  return ghAuthToken();
}

function ghAuthToken(user?: string): string | null {
  const result = spawnSync(
    "gh",
    ["auth", "token", "--hostname", "github.com", ...(user ? ["--user", user] : [])],
    { encoding: "utf8", timeout: 5000 },
  );
  return result.stdout?.trim() || null;
}

// Read from gh's config because `gh auth status` makes a network call per account.
function ghUsers(): string[] {
  const dir = process.env.GH_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "gh");
  try {
    const hosts = parseYaml(readFileSync(join(dir, "hosts.yml"), "utf8")) as Record<
      string,
      { users?: Record<string, unknown> } | undefined
    > | null;
    return Object.keys(hosts?.["github.com"]?.users ?? {});
  } catch {
    return [];
  }
}

// The active gh account first, then the others. `gh auth switch` is global to
// the machine, so the active account may not be able to see a tracked PR's repo.
// Lazy, so the others are only looked up when the active one falls short.
function* gitHubTokens(): Generator<string> {
  const active = getGitHubToken();
  if (active) yield active;
  if (process.env.GITHUB_TOKEN) return;
  for (const user of ghUsers()) {
    const token = ghAuthToken(user);
    if (token && token !== active) yield token;
  }
}

// A one-off REST lookup (not the batched GraphQL path above) for the case
// where an agent registered a PR by number only, with no node id — there's
// nothing to batch, and this is the only way to *get* a node id from just a
// repo + PR number. Also grabs head.ref for free so branch_name has a value
// immediately, without waiting on the next syncPr/syncAllActivePrs pass.
export async function fetchPrNodeId(
  repoFullName: string,
  prNumber: number,
): Promise<{ nodeId: string; branchName: string | null } | null> {
  for (const token of gitHubTokens()) {
    const res = await fetch(`https://api.github.com/repos/${repoFullName}/pulls/${prNumber}`, {
      headers: {
        Authorization: `bearer ${token}`,
        "User-Agent": "besiege-daemon",
        Accept: "application/vnd.github+json",
      },
    });
    if (!res.ok) continue;

    const json = (await res.json()) as { node_id?: string; head?: { ref?: string } };
    if (json.node_id) return { nodeId: json.node_id, branchName: json.head?.ref ?? null };
  }
  return null;
}

export async function syncPr(db: Database.Database, prId: number): Promise<void> {
  const pr = db
    .prepare("SELECT id, github_node_id FROM prs WHERE id = ? AND github_node_id IS NOT NULL")
    .get(prId) as PrRow | undefined;
  if (pr) await syncPrRows(db, [pr]);
}

async function syncPrRows(db: Database.Database, prs: PrRow[]): Promise<void> {
  if (prs.length === 0) return;
  const states = await fetchPrStates(prs.map((p) => p.github_node_id));

  const update = db.prepare(
    `UPDATE prs SET lifecycle = ?, ci_status = ?, ci_check_name = ?,
     review_state = ?, branch_name = COALESCE(?, branch_name), synced_at = ?
     WHERE id = ?`,
  );

  db.transaction(() => {
    for (const pr of prs) {
      const state = states.get(pr.github_node_id);
      if (!state) continue;
      update.run(
        state.lifecycle,
        state.ciStatus,
        state.ciCheckName,
        state.reviewState,
        state.branchName,
        new Date().toISOString(),
        pr.id,
      );
      if (state.lifecycle === "merged" || state.lifecycle === "closed") {
        releaseClaimsForPr(db, pr.id);
      }
    }
  })();
}

// A PR that merges or closes is done — any claim left open on it (an agent
// that forgot to release, or whose session died) should drop off the
// pinned/claims board immediately rather than wait for the 5-minute
// heartbeat expiry in expireStaleClaims.
function releaseClaimsForPr(db: Database.Database, prId: number): void {
  db.prepare("UPDATE pr_claims SET released_at = ? WHERE pr_id = ? AND released_at IS NULL").run(
    new Date().toISOString(),
    prId,
  );
}

// Resolves node IDs for PRs still missing one (e.g. registered by number only
// and fetchPrNodeId failed at registration time) — nothing can sync without it.
async function resolveMissingNodeIds(db: Database.Database, campaignId?: string | number): Promise<void> {
  const unresolved = db
    .prepare(
      `SELECT p.id, p.github_pr_number, p.github_node_id, cr.github_full_name AS repo_full_name
       FROM prs p
       JOIN campaign_repos cr ON cr.id = p.repo_id
       WHERE p.github_pr_number IS NOT NULL
         AND p.github_node_id IS NULL
         AND p.lifecycle NOT IN ('merged', 'closed')
         ${campaignId === undefined ? "" : "AND cr.campaign_id = ?"}`,
    )
    .all(...(campaignId === undefined ? [] : [campaignId])) as PrRowPartial[];

  for (const pr of unresolved) {
    try {
      const resolved = await fetchPrNodeId(pr.repo_full_name, pr.github_pr_number!);
      if (resolved) {
        db.prepare("UPDATE prs SET github_node_id = ?, branch_name = COALESCE(branch_name, ?) WHERE id = ?").run(
          resolved.nodeId,
          resolved.branchName,
          pr.id,
        );
      }
    } catch {
      // Best-effort — skip this PR for now, will retry on next sync.
    }
  }
}

export async function syncCampaign(db: Database.Database, campaignId: string | number): Promise<void> {
  await resolveMissingNodeIds(db, campaignId);

  const prs = db
    .prepare(
      `SELECT p.id, p.github_node_id
       FROM prs p
       JOIN campaign_repos cr ON cr.id = p.repo_id
       WHERE cr.campaign_id = ?
         AND p.github_node_id IS NOT NULL
         AND p.lifecycle NOT IN ('merged', 'closed')`,
    )
    .all(campaignId) as PrRow[];

  await syncPrRows(db, prs);
}

// A PR that's fully green (CI passing, review approved) is as "done" as it
// gets short of merging — polling it as often as one that's failing or
// waiting on a re-review just burns rate limit. Anything not confirmed safe
// (failing, running, changes-requested, or simply never synced) gets the
// short interval instead, as does a PR an agent has claimed: it is pinned to
// that agent's pane, and approved PRs are the ones about to merge.
const SAFE_RESYNC_MS = 30 * 60 * 1000;
const WATCH_RESYNC_MS = 2 * 60 * 1000;

export async function syncAllActivePrs(db: Database.Database): Promise<void> {
  await resolveMissingNodeIds(db);

  const safeCutoff = new Date(Date.now() - SAFE_RESYNC_MS).toISOString();
  const watchCutoff = new Date(Date.now() - WATCH_RESYNC_MS).toISOString();

  const prs = db
    .prepare(
      `SELECT id, github_node_id FROM prs
       WHERE github_node_id IS NOT NULL
         AND lifecycle NOT IN ('merged', 'closed')
         AND (
           synced_at IS NULL
           OR synced_at < ?
           OR (synced_at < ? AND (
             NOT (ci_status = 'passing' AND review_state = 'approved')
             OR EXISTS (SELECT 1 FROM pr_claims pc WHERE pc.pr_id = prs.id AND pc.released_at IS NULL)
           ))
         )`,
    )
    .all(safeCutoff, watchCutoff) as PrRow[];

  await syncPrRows(db, prs);
}

// The PRs in each live session's latest report_status, shown in its pane until
// they merge or close. Agents link PRs they never registered, so these can't
// rely on the prs table. A closed PR stays in the query because it can reopen.
export async function syncStatusLinks(db: Database.Database): Promise<void> {
  const rows = db
    .prepare(
      `SELECT DISTINCT json_extract(l.value, '$.repo') AS repo, json_extract(l.value, '$.number') AS number
       FROM status_updates su, json_each(su.pr_links) l
       WHERE su.id IN (
         SELECT MAX(id) FROM status_updates
         WHERE session_id IN (SELECT agent_session_id FROM terminal_sessions WHERE status = 'active')
         GROUP BY session_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM pr_link_states s
         WHERE s.repo = json_extract(l.value, '$.repo')
           AND s.number = json_extract(l.value, '$.number')
           AND s.lifecycle = 'merged'
       )`,
    )
    .all() as { repo: string; number: number }[];
  if (rows.length === 0) return;

  const save = db.prepare(
    `INSERT INTO pr_link_states (repo, number, lifecycle) VALUES (?, ?, ?)
     ON CONFLICT (repo, number) DO UPDATE SET lifecycle = excluded.lifecycle`,
  );
  let remaining = rows;
  for (const token of gitHubTokens()) {
    const query = remaining.map(({ repo, number }, i) => {
      const [owner, name] = repo.split("/");
      return `l${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
        pullRequest(number: ${number}) { state isDraft merged }
      }`;
    });
    const data = await postGraphql(`{ ${query.join("\n")} }`, token);
    if (!data) return;
    remaining = remaining.filter(({ repo, number }, i) => {
      const link = data[`l${i}`] as {
        pullRequest: { state: string; isDraft: boolean; merged: boolean } | null;
      } | null;
      if (!link?.pullRequest) return true;
      const { state, isDraft, merged } = link.pullRequest;
      save.run(repo, number, mapState(state, isDraft, merged));
      return false;
    });
    if (remaining.length === 0) return;
  }
}

export function expireStaleClaims(db: Database.Database): void {
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  db.prepare(
    "UPDATE pr_claims SET released_at = ? WHERE released_at IS NULL AND heartbeat_at < ?",
  ).run(new Date().toISOString(), fiveMinutesAgo);
}

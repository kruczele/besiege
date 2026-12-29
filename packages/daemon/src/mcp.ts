// MCP server entry point (separate binary from index.ts/daemon).
// Exposes read tools so agents can query campaign state without hitting
// GitHub's API directly (rate-limit conservation at fleet scale), plus write
// tools so an agent can self-claim a PR, write down a task, and raise a
// notification — closing the loop for sessions launched from a GUI pane,
// which (unlike `besiege dispatch`) never claim anything on their own.
// Configured per-session via each agent_adapter's mcp_config_flag
// (terminals.ts) or, for `besiege dispatch`, the CLI's own --mcp-config flag.
import { join } from "node:path";
import { hostname } from "node:os";
import { addToGallery, galleryDir, gallerySlug } from "./gallery.js";
import { autoTagPlan, buildProjectMap, detectProject, PLAN_STATUSES } from "./plans.js";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { deleteJson, getJson, patchJson, postJson } from "./hooks/client.js";
import { socketPath } from "./paths.js";

const server = new Server(
  { name: "besiege", version: "0.1.0" },
  { capabilities: { tools: {} } },
);

// Besiege-launched sessions (GUI pane launch or `besiege dispatch`) set
// these — see terminals.ts spawnSession / cli.ts dispatch — so most calls
// don't need to pass `campaign` explicitly. A bare MCP server run outside
// either launch path (e.g. manual testing) still requires it as an argument.
const ENV_CAMPAIGN_ID = process.env.BESIEGE_CAMPAIGN_ID;
// Identifies this session to claims/notifications. Falls back to a fresh id
// for the rare case this process was started without Besiege's own env vars.
const SESSION_ID = process.env.BESIEGE_SESSION_ID ?? randomUUID();

function resolveCampaign(a: Record<string, string>): string {
  const campaign = a.campaign ?? ENV_CAMPAIGN_ID;
  if (!campaign) {
    throw new Error(
      "campaign is required (no BESIEGE_CAMPAIGN_ID in the environment to default from)",
    );
  }
  return campaign;
}

interface CampaignRepo {
  id: number;
  githubFullName: string;
}

interface CampaignStep {
  id: number;
  name: string;
  stepOrder: number;
}

interface Pr {
  id: number;
}

// Repos register themselves into the campaign the first time a PR touches
// them — requiring a human to pre-register every repo before an agent can
// report a PR defeats the point of a campaign spanning however many repos
// turn out to need one, especially at the "hundreds of repos" end.
async function resolveRepoId(campaign: string, repo: string): Promise<number> {
  const repos = await getJson<CampaignRepo[]>(
    `/campaigns/${encodeURIComponent(campaign)}/repos?name=${encodeURIComponent(repo)}`,
  );
  if (repos.length > 0) return repos[0].id;
  const created = await postJson<CampaignRepo>(`/campaigns/${encodeURIComponent(campaign)}/repos`, {
    github_full_name: repo,
  });
  return created.id;
}

// Steps register themselves the first time an agent references them by name
// — same reasoning as resolveRepoId above: requiring a human to pre-create
// every step (there was previously no UI or tool to do so at all) before an
// agent can claim or register a PR against it defeats the point of an agent
// driving a campaign end-to-end from a plain description of the work.
async function resolveStepId(campaign: string, step: string): Promise<number> {
  const steps = await getJson<CampaignStep[]>(`/campaigns/${encodeURIComponent(campaign)}/steps`);
  const match = steps.find((s) => s.name.toLowerCase() === step.toLowerCase());
  if (match) return match.id;
  // step_order is left for the server to compute atomically (routes/campaigns.ts)
  // rather than derived from `steps` here — concurrent register_pr entries
  // creating different-named steps in the same batch would otherwise all
  // compute the same "next" order from this same GET and race each other's
  // insert.
  const created = await postJson<CampaignStep>(`/campaigns/${encodeURIComponent(campaign)}/steps`, {
    name: step,
  });
  return created.id;
}

async function resolvePrId(
  campaign: string,
  repo: string,
  step: string | undefined,
  githubPrNumber?: number,
  githubNodeId?: string,
  // POST /prs backfills github_node_id from a live GitHub call when only a PR
  // number is given (see prs.ts) — register_pr hits that path and needs more
  // than the 2s default the daemon socket otherwise uses for everything else.
  timeoutMs?: number,
  // The caller (an agent that just pushed/opened the PR) already knows this
  // — passing it here skips the daemon needing a GitHub round-trip (which
  // needs a token and network access) just to learn something the caller
  // could just say.
  branchName?: string,
): Promise<number> {
  const repoId = await resolveRepoId(campaign, repo);
  const stepId = step ? await resolveStepId(campaign, step) : null;
  // Upsert — idempotent per (repo_id, github_pr_number) once a PR number is
  // known, same as `besiege dispatch` (cli.ts); step_id is an updatable
  // field on that row, not part of its identity, so registering the same PR
  // under a different step moves it instead of forking a duplicate. Without
  // a number yet, (repo_id, step_id) is used instead (see routes/prs.ts).
  // github_pr_number/github_node_id/branch_name are COALESCEd server-side,
  // so omitting them here never clobbers a value register_pr already set.
  const pr = await postJson<Pr>(
    "/prs",
    {
      step_id: stepId,
      repo_id: repoId,
      github_pr_number: githubPrNumber,
      github_node_id: githubNodeId,
      branch_name: branchName,
    },
    timeoutMs,
  );
  return pr.id;
}

// Looks up a PR by (repo, githubPrNumber) without auto-creating anything —
// unlike resolvePrId, unregister_pr has nothing useful to do with a repo or
// PR that doesn't already exist, so it should report "nothing to remove"
// rather than create one just to immediately delete it.
async function findPrId(campaign: string, repo: string, githubPrNumber: number): Promise<number | null> {
  const repos = await getJson<CampaignRepo[]>(
    `/campaigns/${encodeURIComponent(campaign)}/repos?name=${encodeURIComponent(repo)}`,
  );
  if (repos.length === 0) return null;
  const prs = await getJson<{ id: number; githubPrNumber: number | null }[]>(
    `/campaigns/${encodeURIComponent(campaign)}/prs?repo=${encodeURIComponent(repo)}`,
  );
  const match = prs.find((p) => p.githubPrNumber === githubPrNumber);
  return match ? match.id : null;
}

// Bounded-concurrency map — register_pr entries used to all fire at once via
// Promise.all, which under a large batch (e.g. 40+ repos sharing one step)
// piled up concurrent daemon requests and GitHub API calls faster than either
// could keep up, cascading into client-side timeouts. Chunking here means
// callers no longer need to split large batches themselves.
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  async function worker() {
    for (let i = next++; i < items.length; i = next++) {
      try {
        results[i] = { status: "fulfilled", value: await fn(items[i], i) };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const REGISTER_PR_CONCURRENCY = 8;
const REGISTER_PR_TIMEOUT_MS = 10_000;

// PRs this MCP server process has claimed — heartbeated below for as long as
// the process (i.e. the agent's session) is alive, and best-effort released
// on exit, so a self-claim behaves like `besiege dispatch`'s claim without
// requiring the agent to remember to heartbeat or release itself.
const claimedPrIds = new Set<number>();

setInterval(() => {
  for (const id of claimedPrIds) {
    postJson(`/prs/${id}/claim/heartbeat`, {}).catch(() => {
      // Best-effort — daemon might be temporarily unreachable.
    });
  }
}, 30_000);

async function releaseAllClaims(): Promise<void> {
  await Promise.all(
    [...claimedPrIds].map((id) =>
      deleteJson(`/prs/${id}/claim`).catch(() => {
        // Already expired or released — not an error.
      }),
    ),
  );
  claimedPrIds.clear();
}

const CAMPAIGN_PROPERTY = {
  type: "string" as const,
  description:
    "Campaign ID (integer as string). Optional inside a Besiege-launched session — defaults to BESIEGE_CAMPAIGN_ID.",
};

const TOOLS = [
  {
    name: "pr_state",
    description:
      "Get the current state of PRs in a campaign. Pass repo to scope to one repo (all its steps); omit it " +
      "to get every PR registered anywhere in the campaign in a single call — use this for campaign-wide " +
      "triage (e.g. \"which of my PRs have changes requested\") instead of looping pr_state per repo. " +
      "Optionally narrow further with reviewState/ciStatus/lifecycle. " +
      "Prefer this over gh/GitHub API for status reads — it uses the cached daemon state and conserves rate limits.",
    inputSchema: {
      type: "object" as const,
      properties: {
        repo: { type: "string", description: 'GitHub full name, e.g. "org/repo". Omit for every repo in the campaign.' },
        reviewState: { type: "string", description: 'Optional exact-match filter, e.g. "changes-requested", "approved".' },
        ciStatus: { type: "string", description: 'Optional exact-match filter, e.g. "failing", "passing", "pending".' },
        lifecycle: { type: "string", description: 'Optional exact-match filter, e.g. "open", "merged", "not-started".' },
        campaign: CAMPAIGN_PROPERTY,
      },
      required: [],
    },
  },
  {
    name: "failure_pattern",
    description:
      "Look up a known failure signature to get the documented fix. " +
      "Call this when a CI check fails before attempting to diagnose from scratch — " +
      "the fix may already be documented from a prior session.",
    inputSchema: {
      type: "object" as const,
      properties: {
        signature: {
          type: "string",
          description:
            'Failure identifier — the CI check name, lint rule, or short error key. E.g. "eslint-no-unused-vars"',
        },
        campaign: CAMPAIGN_PROPERTY,
      },
      required: ["signature"],
    },
  },
  {
    name: "claim_pr",
    description:
      "Claim the PR for (repo, step) in a campaign as the agent working on it, so it shows up as an " +
      "active agent on the campaign's Live board. Claiming is advisory: it force-releases any existing " +
      "claim rather than failing, so check pr_state first if you want to avoid stepping on another agent. " +
      "The claim is kept alive automatically (heartbeated) for as long as this session runs — call " +
      "release_pr when you're done, or just let the session end and it will expire on its own.",
    inputSchema: {
      type: "object" as const,
      properties: {
        repo: { type: "string", description: 'GitHub full name, e.g. "org/repo"' },
        step: {
          type: "string",
          description:
            "Step name within the campaign. Optional, same as register_pr — omit it for a single-feature " +
            "task with no real pipeline stage rather than inventing a step name just to have one.",
        },
        note: { type: "string", description: "Optional short note about what you're doing" },
        campaign: CAMPAIGN_PROPERTY,
      },
      required: ["repo"],
    },
  },
  {
    name: "release_pr",
    description: "Release your claim on the PR for (repo, step), e.g. once the work is handed off or done.",
    inputSchema: {
      type: "object" as const,
      properties: {
        repo: { type: "string", description: 'GitHub full name, e.g. "org/repo"' },
        step: { type: "string", description: "Step name within the campaign. Optional — omit if claim_pr was called with no step." },
        campaign: CAMPAIGN_PROPERTY,
      },
      required: ["repo"],
    },
  },
  {
    name: "register_pr",
    description:
      "Record GitHub PR numbers (and optionally node ids) for one or many (repo, step) pairs once they've " +
      "actually been opened, e.g. right after a batch of `gh pr create` runs across a campaign's repos. Takes " +
      "a list so one call covers however many PRs you have, instead of one call per PR — entries are " +
      `processed with bounded concurrency (${REGISTER_PR_CONCURRENCY} at a time) internally, so there's no ` +
      "need to pre-split a large batch yourself. This is what lets the campaign board show real PR state " +
      "(CI, review, lifecycle) instead of 'not started' — without it, the daemon has no way to know a PR " +
      "exists. This never pins the repo — pinning is a separate, human-requested action (see pin_repo); " +
      "don't call pin_repo alongside this unless explicitly asked to.",
    inputSchema: {
      type: "object" as const,
      properties: {
        entries: {
          type: "array",
          description: "One entry per PR to register",
          items: {
            type: "object",
            properties: {
              repo: { type: "string", description: 'GitHub full name, e.g. "org/repo"' },
              step: {
                type: "string",
                description:
                  "Step name within the campaign. Optional — omit to register the PR with no step association.",
              },
              githubPrNumber: { type: "number", description: "The PR number from GitHub, e.g. 42" },
              githubNodeId: { type: "string", description: "Optional GitHub GraphQL node id, if you have it" },
              branchName: {
                type: "string",
                description:
                  "The PR's head branch name (required, non-empty — e.g. from `git branch --show-current`). " +
                  "The campaign board groups PRs by branch, so omitting it breaks PR tracking.",
              },
            },
            required: ["repo", "githubPrNumber", "branchName"],
          },
        },
        campaign: CAMPAIGN_PROPERTY,
      },
      required: ["entries"],
    },
  },
  {
    name: "unregister_pr",
    description:
      "Remove a single PR record for (repo, githubPrNumber) from tracking entirely — e.g. a stray " +
      "registration left under the wrong step, or a placeholder claim_pr created that never got a real PR. " +
      "This is a hard delete: any active claim goes with it. It's a no-op (not an " +
      "error) if no matching record exists, so it's safe to retry. Not for the normal merged/closed case — " +
      "that's a lifecycle change on an existing record, not a removal.",
    inputSchema: {
      type: "object" as const,
      properties: {
        repo: { type: "string", description: 'GitHub full name, e.g. "org/repo"' },
        githubPrNumber: { type: "number", description: "The PR number from GitHub, e.g. 42" },
        campaign: CAMPAIGN_PROPERTY,
      },
      required: ["repo", "githubPrNumber"],
    },
  },
  {
    name: "delete_step",
    description:
      "Permanently remove a step from the campaign's pipeline. This cascades: any PRs still registered " +
      "under the step (and their claims) are deleted along with it, not just checked for emptiness. Use it to clean up a step created by mistake, or one whose PRs " +
      "have all since been moved to a different step via register_pr. It's a no-op (not an error) if no step " +
      "by that name exists, so it's safe to retry.",
    inputSchema: {
      type: "object" as const,
      properties: {
        step: { type: "string", description: "Step name within the campaign" },
        campaign: CAMPAIGN_PROPERTY,
      },
      required: ["step"],
    },
  },
  {
    name: "pin_repo",
    description:
      "Pin a repo in the campaign for one-click access from the GUI (a quick-open bar linking straight to " +
      "its GitHub page). Only call this when a human explicitly asks you to pin (or unpin) a specific repo — " +
      "never as a side effect of register_pr or claim_pr, and never on your own judgment about which repos " +
      "seem more important. A campaign can span hundreds of repos; pinning is a human curation choice for the " +
      "one or two worth watching closely, not something to apply per-PR or per-repo automatically.",
    inputSchema: {
      type: "object" as const,
      properties: {
        repo: { type: "string", description: 'GitHub full name, e.g. "org/repo"' },
        pinned: { type: "boolean", description: "true to pin (default), false to unpin" },
        campaign: CAMPAIGN_PROPERTY,
      },
      required: ["repo"],
    },
  },
  {
    name: "create_step",
    description:
      "Declare a step in the campaign's pipeline (e.g. \"Bump dependency\", \"Verify\", \"Cleanup\"), so PRs " +
      "can be registered against it. Idempotent by name — calling this again for a step that " +
      "already exists just returns it, so it's safe to call up front for every step of a plan without " +
      "checking first. New steps are appended after the last existing one; claim_pr/register_pr " +
      "also auto-create a step by this same name the first time you reference it, so this is only needed " +
      "when you want the full pipeline to show up on the campaign board before any PR exists.",
    inputSchema: {
      type: "object" as const,
      properties: {
        name: { type: "string", description: "Step name" },
        campaign: CAMPAIGN_PROPERTY,
      },
      required: ["name"],
    },
  },
  {
    name: "notify",
    description:
      "Push a message into the operator's attention inbox — use this when you're blocked, waiting on " +
      "input, or have a question that needs a human before you can continue.",
    inputSchema: {
      type: "object" as const,
      properties: {
        message: { type: "string", description: "The question or message for the operator" },
      },
      required: ["message"],
    },
  },
  {
    name: "report_status",
    description:
      "Leave a one-to-two sentence summary of where things stand — call it each time you finish a piece " +
      "of work or stop to wait on a human. It appears in the bar at the bottom of this session's pane in the Besiege GUI; " +
      "PRs you pass in prUrls render as buttons below the summary until they merge or close. Write it for someone who hasn't been following " +
      "your session, and keep URLs out of the summary text.",
    inputSchema: {
      type: "object" as const,
      properties: {
        summary: {
          type: "string",
          description: 'One-two sentences: the current state of the work, e.g. "Added retry to the sender; CI is green, awaiting review."',
        },
        prUrls: {
          type: "array",
          items: { type: "string" },
          description: 'Full GitHub PR URLs this update is about, e.g. ["https://github.com/org/repo/pull/42"]. Omit if no PR is involved.',
        },
      },
      required: ["summary"],
    },
  },
  {
    name: "pin_note",
    description:
      "Pin text to a new panel in the GUI grid, opened directly below the pane running this session — " +
      "use when the user asks to pin, keep on screen, or save something (e.g. a summary) so it stops " +
      "scrolling away as the conversation continues. Only works when this session is running in a " +
      "Besiege GUI pane (not a headless besiege dispatch run).",
    inputSchema: {
      type: "object" as const,
      properties: {
        title: {
          type: "string",
          description: 'Short panel title, e.g. "PR failure summary". Defaults to "Pinned".',
        },
        content: { type: "string", description: "The text to pin, shown as-is (plain text, not rendered)." },
      },
      required: ["content"],
    },
  },
  {
    name: "add_to_gallery",
    description:
      "Show the user images, such as screenshots of UI work you've done. Copies them into their own subfolder " +
      "of Besiege's gallery and registers them with this campaign and session, so they open from the status bar " +
      "of this session's pane on any of the user's devices. Take the screenshots first, then pass their paths. " +
      "Using the same title again adds to that gallery, replacing images with the same file name.",
    inputSchema: {
      type: "object" as const,
      properties: {
        title: { type: "string", description: 'Short gallery title, e.g. "Checkout redesign"' },
        images: {
          type: "array",
          description: "The images, in the order to show them",
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "Absolute path to a png, jpg, gif, webp or avif file" },
              caption: { type: "string", description: "What the image shows, in a few words" },
            },
            required: ["path"],
          },
        },
        campaign: CAMPAIGN_PROPERTY,
      },
      required: ["title", "images"],
    },
  },
  {
    name: "create_task",
    description:
      "Save a task for a separate agent session to pick up. The user starts that session from Besiege's launcher, " +
      "choosing the agent and machine. Use it when the user asks to hand work off, and suggest it when a subtask is big enough to " +
      "deserve its own session rather than a subagent. The new agent sees only this document, possibly on another " +
      "machine, so make it self-contained: the goal, repo and branch, what is already done, decisions and " +
      "constraints from the user, relevant files or links, and how to tell it is finished. Push any work it depends " +
      "on first.",
    inputSchema: {
      type: "object" as const,
      properties: {
        title: { type: "string", description: 'Short title shown in the launcher, e.g. "Migrate billing to v2 webhooks"' },
        content: { type: "string", description: "The full task definition, in markdown" },
      },
      required: ["title", "content"],
    },
  },
  {
    name: "list_tasks",
    description:
      "List the active tasks created with create_task. inProgress means a live session was started on it.",
    inputSchema: { type: "object" as const, properties: {}, required: [] },
  },
  {
    name: "read_task",
    description: "Read the full markdown definition of an active task.",
    inputSchema: {
      type: "object" as const,
      properties: { slug: { type: "string", description: "The task's slug" } },
      required: ["slug"],
    },
  },
  {
    name: "complete_task",
    description:
      "Mark a task as done, which takes it off the launcher's list. Call it once the user agrees the work is finished.",
    inputSchema: {
      type: "object" as const,
      properties: { slug: { type: "string", description: "The task's slug" } },
      required: ["slug"],
    },
  },
  {
    name: "save_plan",
    description:
      "Save an approved plan to Besiege's central control plane store. Automatically tags the plan by project and static functionality map from the current repo.",
    inputSchema: {
      type: "object" as const,
      properties: {
        title: { type: "string", description: "Short, clear title for the plan" },
        summary: { type: "string", description: "1-2 sentence summary for quick indexing" },
        body: { type: "string", description: "Full markdown plan" },
        status: { type: "string", enum: [...PLAN_STATUSES], description: "Default: planned" },
        slug: { type: "string", description: "Optional slug to update an existing plan" },
        areas: { type: "array", items: { type: "string" }, description: "Optional extra functional area tags" },
      },
      required: ["title", "summary", "body"],
    },
  },
  {
    name: "update_plan",
    description:
      "Update a plan's status and/or append a progress note (when finishing a milestone, hitting a blocker, completing, or stopping with work remaining).",
    inputSchema: {
      type: "object" as const,
      properties: {
        slug: { type: "string", description: "Plan slug or numeric id" },
        status: { type: "string", enum: [...PLAN_STATUSES] },
        note: { type: "string", description: "Brief progress update to append" },
        summary: { type: "string", description: "Optional updated 1-2 sentence summary" },
        body: { type: "string", description: "Optional updated full plan markdown" },
      },
      required: ["slug"],
    },
  },
  {
    name: "list_plans",
    description: "List saved plans (lightweight index without full bodies), optionally filtered by project, area, status, or query.",
    inputSchema: {
      type: "object" as const,
      properties: {
        project: { type: "string" },
        area: { type: "string" },
        status: { type: "string", description: "Single status or comma-separated list (e.g. planned,in_progress,blocked)" },
        q: { type: "string" },
      },
    },
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  const a = (args ?? {}) as Record<string, string>;

  try {
    switch (name) {
      case "pr_state": {
        const { repo, reviewState, ciStatus, lifecycle } = a;
        const campaign = resolveCampaign(a);
        const qs = new URLSearchParams();
        if (repo) qs.set("repo", repo);
        if (reviewState) qs.set("reviewState", reviewState);
        if (ciStatus) qs.set("ciStatus", ciStatus);
        if (lifecycle) qs.set("lifecycle", lifecycle);
        const query = qs.toString();
        const data = await getJson(
          `/campaigns/${encodeURIComponent(campaign)}/prs${query ? `?${query}` : ""}`,
        );
        return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
      }

      case "failure_pattern": {
        const { signature } = a;
        const campaign = resolveCampaign(a);
        if (!signature) throw new Error("signature is required");
        const data = await getJson(
          `/campaigns/${encodeURIComponent(campaign)}/failures?signature=${encodeURIComponent(signature)}`,
        );
        return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
      }

      case "claim_pr": {
        const { repo, step, note } = a;
        const campaign = resolveCampaign(a);
        if (!repo) throw new Error("repo is required");
        const prId = await resolvePrId(campaign, repo, step || undefined);
        await postJson(`/prs/${prId}/claim`, {
          agent_id: `mcp:${SESSION_ID}`,
          session_id: SESSION_ID,
          note,
        });
        claimedPrIds.add(prId);
        return {
          content: [{ type: "text", text: `Claimed PR ${prId} (${repo}${step ? `, step ${step}` : ""}).` }],
        };
      }

      case "release_pr": {
        const { repo, step } = a;
        const campaign = resolveCampaign(a);
        if (!repo) throw new Error("repo is required");
        const prId = await resolvePrId(campaign, repo, step || undefined);
        await deleteJson(`/prs/${prId}/claim`);
        claimedPrIds.delete(prId);
        return {
          content: [{ type: "text", text: `Released claim on PR ${prId} (${repo}${step ? `, step ${step}` : ""}).` }],
        };
      }

      case "register_pr": {
        const campaign = resolveCampaign(a);
        const entries = (args as { entries?: unknown[] } | undefined)?.entries;
        if (!Array.isArray(entries) || entries.length === 0) {
          throw new Error("entries (a non-empty array) is required");
        }
        const outcomes = await mapWithConcurrency(entries, REGISTER_PR_CONCURRENCY, async (raw) => {
          const entry = raw as {
            repo?: string;
            step?: string;
            githubPrNumber?: number;
            githubNodeId?: string;
            branchName?: string;
          };
          const branchName = typeof entry.branchName === "string" ? entry.branchName.trim() : "";
          if (!entry.repo || !entry.githubPrNumber || !branchName) {
            throw new Error(
              `invalid entry (repo, githubPrNumber, and non-empty branchName are required): ${JSON.stringify(raw)}`,
            );
          }
          const prId = await resolvePrId(
            campaign,
            entry.repo,
            entry.step,
            entry.githubPrNumber,
            entry.githubNodeId,
            REGISTER_PR_TIMEOUT_MS,
            branchName,
          );
          return `${entry.repo}${entry.step ? ` (${entry.step})` : ""} -> PR #${entry.githubPrNumber}, pr id ${prId}`;
        });
        const lines = outcomes.map((o, i) =>
          o.status === "fulfilled"
            ? `ok: ${o.value}`
            : `failed (entry ${i}): ${o.reason instanceof Error ? o.reason.message : String(o.reason)}`,
        );
        const allFailed = outcomes.length > 0 && outcomes.every((o) => o.status === "rejected");
        return { content: [{ type: "text", text: lines.join("\n") }], isError: allFailed };
      }

      case "unregister_pr": {
        const campaign = resolveCampaign(a);
        const { repo, githubPrNumber } = (args ?? {}) as { repo?: string; githubPrNumber?: number };
        if (!repo || !githubPrNumber) throw new Error("repo and githubPrNumber are required");
        const prId = await findPrId(campaign, repo, githubPrNumber);
        if (prId === null) {
          return { content: [{ type: "text", text: `No PR record found for ${repo} #${githubPrNumber} — nothing to remove.` }] };
        }
        await deleteJson(`/prs/${prId}`);
        return { content: [{ type: "text", text: `Removed PR record for ${repo} #${githubPrNumber} (pr id ${prId}).` }] };
      }

      case "delete_step": {
        const campaign = resolveCampaign(a);
        const { step } = a;
        if (!step) throw new Error("step is required");
        const steps = await getJson<CampaignStep[]>(`/campaigns/${encodeURIComponent(campaign)}/steps`);
        const match = steps.find((s) => s.name.toLowerCase() === step.toLowerCase());
        if (!match) {
          return { content: [{ type: "text", text: `No step named '${step}' found — nothing to delete.` }] };
        }
        await deleteJson(`/campaigns/${encodeURIComponent(campaign)}/steps/${match.id}`);
        return { content: [{ type: "text", text: `Deleted step '${step}' (and any PRs under it).` }] };
      }

      case "pin_repo": {
        const campaign = resolveCampaign(a);
        const { repo, pinned } = (args ?? {}) as { repo?: string; pinned?: boolean };
        if (!repo) throw new Error("repo is required");
        const repoId = await resolveRepoId(campaign, repo);
        await patchJson(`/campaigns/${encodeURIComponent(campaign)}/repos/${repoId}`, {
          pinned: pinned ?? true,
        });
        return {
          content: [{ type: "text", text: `${repo} is now ${pinned === false ? "unpinned" : "pinned"}.` }],
        };
      }

      case "create_step": {
        const { name: stepName } = a;
        const campaign = resolveCampaign(a);
        if (!stepName) throw new Error("name is required");
        const stepId = await resolveStepId(campaign, stepName);
        return { content: [{ type: "text", text: `Step '${stepName}' is registered (id ${stepId}).` }] };
      }

      case "notify": {
        const { message } = a;
        if (!message) throw new Error("message is required");
        await postJson("/notifications", { sessionId: SESSION_ID, cwd: process.cwd(), message });
        return { content: [{ type: "text", text: "Notification sent." }] };
      }

      case "report_status": {
        const { summary, prUrls } = (args ?? {}) as { summary?: string; prUrls?: string[] };
        if (!summary) throw new Error("summary is required");
        await postJson("/status-updates", { sessionId: SESSION_ID, cwd: process.cwd(), summary, prUrls });
        return { content: [{ type: "text", text: "Status recorded." }] };
      }

      case "pin_note": {
        const { title, content } = a;
        if (!content) throw new Error("content is required");
        await postJson("/pin-note", { sessionId: SESSION_ID, title, content });
        return { content: [{ type: "text", text: "Pinned to a new panel below this pane." }] };
      }

      case "add_to_gallery": {
        const campaignId = resolveCampaign(a);
        const { title, images } = (args ?? {}) as { title?: string; images?: { path: string; caption?: string }[] };
        if (!title?.trim()) throw new Error("title is required");
        if (!Array.isArray(images) || images.length === 0) throw new Error("images (a non-empty array) is required");
        const slug = gallerySlug(title, SESSION_ID);
        const added = await addToGallery(slug, images);
        await postJson("/galleries", { campaignId, sessionId: SESSION_ID, slug, title, images: added });
        return {
          content: [{ type: "text", text: `Added ${added.length} image(s) to "${title}" in ${join(galleryDir, slug)}.` }],
        };
      }

      case "create_task": {
        const { title, content } = a;
        if (!title?.trim() || !content?.trim()) throw new Error("title and content are required");
        const { slug } = await postJson<{ slug: string }>("/tasks", { title, content });
        return {
          content: [{ type: "text", text: `Created task '${slug}'. The user can start an agent on it from any empty Besiege pane.` }],
        };
      }

      case "list_tasks": {
        return { content: [{ type: "text", text: JSON.stringify(await getJson("/tasks"), null, 2) }] };
      }

      case "read_task": {
        const { slug } = a;
        if (!slug) throw new Error("slug is required");
        const text = await getJson<string>(`/tasks/${encodeURIComponent(slug)}/content`);
        return { content: [{ type: "text", text }] };
      }

      case "save_plan": {
        const { title, summary, body, status, slug, areas } = (args ?? {}) as {
          title?: string;
          summary?: string;
          body?: string;
          status?: string;
          slug?: string;
          areas?: string[];
        };
        if (!title?.trim() || !summary?.trim() || !body?.trim()) {
          throw new Error("title, summary, and body are required");
        }
        const cwd = process.cwd();
        const project = detectProject(cwd);
        const autoAreas = autoTagPlan(buildProjectMap(cwd, project), `${title}\n${summary}\n${body}`);
        const mergedAreas = [...new Set([...(areas ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean), ...autoAreas])];
        const saved = await postJson<{ slug: string; project: string; areas: string[]; status: string }>("/plans", {
          slug,
          project,
          cwd,
          title,
          summary,
          body,
          status,
          areas: mergedAreas,
          campaignId: ENV_CAMPAIGN_ID ? Number(ENV_CAMPAIGN_ID) : null,
          sessionId: SESSION_ID,
          hostId: hostname(),
        });
        return {
          content: [
            {
              type: "text",
              text: `Saved plan '${saved.slug}' (${saved.status}, project: ${saved.project}, areas: ${saved.areas.join(", ") || "none"}).`,
            },
          ],
        };
      }

      case "update_plan": {
        const { slug, status, note, summary, body } = (args ?? {}) as {
          slug?: string;
          status?: string;
          note?: string;
          summary?: string;
          body?: string;
        };
        if (!slug?.trim()) throw new Error("slug is required");
        const updated = await patchJson<{ slug: string; status: string; progress: unknown[] }>(
          `/plans/${encodeURIComponent(slug.trim())}`,
          {
            status,
            note,
            summary,
            body,
            sessionId: SESSION_ID,
            cwd: process.cwd(),
          },
        );
        return {
          content: [
            {
              type: "text",
              text: `Updated plan '${updated.slug}' (${updated.status}, ${updated.progress.length} progress entries).`,
            },
          ],
        };
      }

      case "list_plans": {
        const qs = new URLSearchParams();
        for (const k of ["project", "area", "status", "q"] as const) {
          if (a[k]) qs.set(k, a[k]);
        }
        const path = qs.size ? `/plans?${qs.toString()}` : "/plans";
        return { content: [{ type: "text", text: JSON.stringify(await getJson(path), null, 2) }] };
      }

      case "complete_task": {
        const { slug } = a;
        if (!slug) throw new Error("slug is required");
        await postJson(`/tasks/${encodeURIComponent(slug)}/complete`, {});
        return { content: [{ type: "text", text: `Task '${slug}' is done.` }] };
      }

      default:
        return {
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
          isError: true,
        };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text", text: `Error: ${message}` }],
      isError: true,
    };
  }
});

async function shutdown() {
  await releaseAllClaims();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

async function main() {
  process.stderr.write(`besiege MCP server starting — daemon socket: ${socketPath}\n`);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("besiege MCP server ready\n");
}

main().catch((err) => {
  process.stderr.write(`besiege MCP fatal: ${err}\n`);
  process.exit(1);
});

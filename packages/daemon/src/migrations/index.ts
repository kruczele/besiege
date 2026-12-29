import type Database from "better-sqlite3";
import { chainFromSessionIds } from "../layout-tree.js";

export interface Migration {
  name: string;
  sql: string;
  // Runs once, in the same transaction as `sql`, right after it — for
  // backfills that need JS logic (e.g. JSON tree construction) rather than
  // being expressible as a plain SQL statement.
  after?: (db: Database.Database) => void;
  // Set for a migration that rebuilds a table referenced by others' foreign
  // keys (SQLite has no ALTER COLUMN, so relaxing a NOT NULL/constraint means
  // CREATE-copy-DROP-RENAME). `PRAGMA foreign_keys` is a no-op while a
  // transaction is open, so db.ts toggles it off/on around this migration's
  // transaction instead of inside it.
  disableForeignKeys?: boolean;
}

// Applied in array order, once each, tracked in schema_migrations.
// Append new migrations here — never edit one that has already shipped.
export const migrations: Migration[] = [
  {
    name: "0001_daemon_startups",
    sql: `
      CREATE TABLE daemon_startups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL
      );
    `,
  },
  {
    name: "0002_config_rules",
    sql: `
      -- Glob pattern -> context text. Resolved by matching a session's cwd
      -- against every rule and concatenating hits in id (insertion) order —
      -- not "most specific wins". "*" is just the trivial always-match rule.
      CREATE TABLE config_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pattern TEXT NOT NULL,
        context TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    name: "0003_notifications",
    sql: `
      -- Posted by the Notification hook when a session is idle/waiting on
      -- input, so the operator sees it in one place instead of checking
      -- every terminal. acknowledged_at is null until dismissed.
      CREATE TABLE notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        cwd TEXT,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        acknowledged_at TEXT
      );
    `,
  },
  {
    name: "0004_campaigns",
    sql: `
      CREATE TABLE campaigns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    name: "0005_campaign_steps",
    sql: `
      CREATE TABLE campaign_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL REFERENCES campaigns(id),
        name TEXT NOT NULL,
        step_order INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(campaign_id, step_order)
      );
    `,
  },
  {
    name: "0006_campaign_repos",
    sql: `
      CREATE TABLE campaign_repos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL REFERENCES campaigns(id),
        github_full_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(campaign_id, github_full_name)
      );
    `,
  },
  {
    name: "0007_task_definitions",
    sql: `
      -- Instructions for a step. 'since' enables retroactive assignment: any PR
      -- in this step that predates 'since' gets this task added as pending.
      CREATE TABLE task_definitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        step_id INTEGER NOT NULL REFERENCES campaign_steps(id),
        name TEXT NOT NULL,
        context TEXT NOT NULL,
        since TEXT NOT NULL,
        retired_at TEXT,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    name: "0008_prs",
    sql: `
      -- One PR per (step, repo). github_pr_number and github_node_id are null
      -- until an agent opens the PR and reports back.
      -- ci_failure_signature_id reserved for §5 memory service (not yet built).
      CREATE TABLE prs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        step_id INTEGER NOT NULL REFERENCES campaign_steps(id),
        repo_id INTEGER NOT NULL REFERENCES campaign_repos(id),
        github_pr_number INTEGER,
        github_node_id TEXT,
        lifecycle TEXT NOT NULL DEFAULT 'not-started',
        ci_status TEXT NOT NULL DEFAULT 'unknown',
        ci_check_name TEXT,
        review_approved INTEGER NOT NULL DEFAULT 0,
        unaddressed_feedback INTEGER NOT NULL DEFAULT 0,
        synced_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(step_id, repo_id)
      );
    `,
  },
  {
    name: "0009_pr_pending_tasks",
    sql: `
      -- Tasks assigned to a PR but not yet applied. closed_at null = still pending.
      CREATE TABLE pr_pending_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_id INTEGER NOT NULL REFERENCES prs(id),
        task_definition_id INTEGER NOT NULL REFERENCES task_definitions(id),
        closed_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(pr_id, task_definition_id)
      );
    `,
  },
  {
    name: "0010_pr_claims",
    sql: `
      -- Advisory lease on a PR. Agents heartbeat while working; daemon expires
      -- stale claims automatically. released_at null = active.
      CREATE TABLE pr_claims (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pr_id INTEGER NOT NULL REFERENCES prs(id),
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        note TEXT,
        claimed_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL,
        released_at TEXT
      );
      CREATE INDEX pr_claims_active_idx ON pr_claims(pr_id) WHERE released_at IS NULL;
    `,
  },
  {
    name: "0011_failure_signatures",
    sql: `
      -- Organically accumulated failure patterns. Keyed on campaign × signature so
      -- the same lint rule appearing in different steps resolves to the same fix.
      -- hit_count increments on each upsert so the operator can see recurrence rate.
      CREATE TABLE failure_signatures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL REFERENCES campaigns(id),
        signature TEXT NOT NULL,
        fix_context TEXT NOT NULL,
        hit_count INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(campaign_id, signature)
      );
    `,
  },
  {
    name: "0012_prs_failure_sig_index",
    sql: `
      -- Column was reserved (see 0008 comment) but never actually added until now.
      ALTER TABLE prs ADD COLUMN ci_failure_signature_id INTEGER REFERENCES failure_signatures(id);

      -- Index for efficient lookup of PRs by failure signature (used by sync engine).
      CREATE INDEX IF NOT EXISTS prs_failure_sig_idx
        ON prs(ci_failure_signature_id)
        WHERE ci_failure_signature_id IS NOT NULL;
    `,
  },
  {
    name: "0013_campaign_default_dir",
    sql: `
      -- Directory a new terminal session for this campaign starts in by default.
      ALTER TABLE campaigns ADD COLUMN default_dir TEXT;
    `,
  },
  {
    name: "0014_terminal_sessions",
    sql: `
      -- One row per PTY the daemon has ever spawned. 'status' tracks whether the
      -- process is alive *in this daemon process* — a restart can never resume a
      -- live PTY, so boot logic marks all 'active' rows 'exited' (exit_code NULL,
      -- meaning "lost to a daemon restart" rather than a real exit) before the
      -- HTTP server starts listening. Scrollback itself is NOT persisted here —
      -- it lives in an in-memory ring buffer per session and is lost on restart
      -- same as the live process is.
      CREATE TABLE terminal_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL REFERENCES campaigns(id),
        label TEXT,
        cwd TEXT NOT NULL,
        pid INTEGER,
        status TEXT NOT NULL DEFAULT 'active',
        exit_code INTEGER,
        created_at TEXT NOT NULL,
        exited_at TEXT
      );
    `,
  },
  {
    name: "0015_agent_adapters",
    sql: `
      -- User-editable launch definitions for interactive coding-agent CLIs
      -- (claude/opencode/agy/...). Deliberately a plain data table rather than
      -- hardcoded adapter logic in daemon source: flags for third-party CLIs
      -- are easy to get wrong or for the CLI to change, and the user can fix
      -- a row here without a code change. Seed rows below are a best-effort
      -- starting point, not guaranteed-correct forever.
      CREATE TABLE agent_adapters (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        binary TEXT NOT NULL,
        yolo_flag TEXT,
        created_at TEXT NOT NULL
      );

      INSERT INTO agent_adapters (name, binary, yolo_flag, created_at) VALUES
        ('Claude', 'claude', '--dangerously-skip-permissions', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        ('OpenCode', 'opencode', '--auto', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        ('Antigravity (agy)', 'agy', '--dangerously-skip-permissions', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    `,
  },
  {
    name: "0016_terminal_sessions_agent",
    sql: `
      -- Which agent adapter (if any) a terminal session was launched with, and
      -- the launch options chosen at creation time. NULL agent_adapter_id means
      -- a plain shell, the pre-existing default behavior.
      ALTER TABLE terminal_sessions ADD COLUMN agent_adapter_id INTEGER REFERENCES agent_adapters(id);
      ALTER TABLE terminal_sessions ADD COLUMN yolo INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE terminal_sessions ADD COLUMN extra_args TEXT;
    `,
  },
  {
    name: "0017_agent_adapter_mcp_config",
    sql: `
      -- Flag template (e.g. "--mcp-config {path}") for wiring the besiege MCP
      -- server into a spawned agent session. {path} is substituted with the
      -- absolute path to the daemon-generated mcp-config.json at spawn time.
      -- NULL means this adapter's CLI has no known MCP-config flag.
      ALTER TABLE agent_adapters ADD COLUMN mcp_config_flag TEXT;
      UPDATE agent_adapters SET mcp_config_flag = '--mcp-config {path}' WHERE binary = 'claude';
    `,
  },
  {
    name: "0018_terminal_layouts",
    sql: `
      -- A "meta-tab": a named, saved grid of terminal sessions shown together
      -- as one visual context (e.g. 4 agents side by side), as an alternative
      -- to viewing sessions one at a time via the plain session tabs.
      CREATE TABLE terminal_layouts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- Ordered membership: which sessions appear in a layout's grid, and in
      -- what order. position is dense (0..n-1) per layout.
      CREATE TABLE terminal_layout_members (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        layout_id INTEGER NOT NULL REFERENCES terminal_layouts(id) ON DELETE CASCADE,
        terminal_session_id INTEGER NOT NULL REFERENCES terminal_sessions(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        UNIQUE (layout_id, terminal_session_id)
      );
    `,
  },
  {
    name: "0019_terminal_layout_tree",
    sql: `
      -- The grid is now an arbitrary tmux-style split tree (see PaneNode in
      -- layout-tree.ts) instead of a flat, fixed-size square grid, so a
      -- layout's content is a single JSON column rather than a join table.
      -- terminal_layout_members is left in place (harmless, unused) rather
      -- than dropped, matching this file's additive-only convention.
      -- is_name_custom tracks whether 'name' was set by the user (sticks) or
      -- should keep being recomputed from the first pane's live terminal
      -- title.
      ALTER TABLE terminal_layouts ADD COLUMN layout_tree TEXT NOT NULL DEFAULT '';
      ALTER TABLE terminal_layouts ADD COLUMN is_name_custom INTEGER NOT NULL DEFAULT 0;
    `,
    after: (db) => {
      const layouts = db.prepare("SELECT id FROM terminal_layouts").all() as { id: number }[];
      const memberStmt = db.prepare(
        "SELECT terminal_session_id FROM terminal_layout_members WHERE layout_id = ? ORDER BY position ASC",
      );
      const update = db.prepare("UPDATE terminal_layouts SET layout_tree = ? WHERE id = ?");
      for (const { id } of layouts) {
        const memberIds = (memberStmt.all(id) as { terminal_session_id: number }[]).map(
          (r) => r.terminal_session_id,
        );
        update.run(JSON.stringify(chainFromSessionIds(memberIds)), id);
      }
    },
  },
  {
    name: "0020_agent_adapter_resume_flags",
    sql: `
      -- Flag templates (e.g. "--session-id {sessionId}" / "--resume {sessionId}")
      -- for pinning and later resuming an agent CLI's own conversation, same
      -- {placeholder} substitution pattern as mcp_config_flag's {path}. NULL
      -- means this adapter's CLI has no known resume support — a daemon
      -- restart just loses that session like it always has.
      ALTER TABLE agent_adapters ADD COLUMN session_id_flag TEXT;
      ALTER TABLE agent_adapters ADD COLUMN resume_flag TEXT;
      UPDATE agent_adapters SET session_id_flag = '--session-id {sessionId}', resume_flag = '--resume {sessionId}'
        WHERE binary = 'claude';
    `,
  },
  {
    name: "0021_terminal_session_agent_session_id",
    sql: `
      -- The agent CLI's own conversation/session id (distinct from this row's
      -- own id, which changes across a resume since it's a new PID) — set at
      -- spawn time when the adapter has a session_id_flag, carried forward
      -- across a boot-time resume so the same id can be reused again next time.
      ALTER TABLE terminal_sessions ADD COLUMN agent_session_id TEXT;
    `,
  },
  {
    // A one-time seed, not a schema change — a plain INSERT would also work
    // as `sql`, but `after` sidesteps SQL-escaping a long free-text blob.
    name: "0022_besiege_orientation_rule",
    sql: "-- seed-only migration, see BESIEGE_ORIENTATION_RULE below (inserted via `after`)",
    after: (db) => {
      db.prepare("INSERT INTO config_rules (pattern, context, created_at) VALUES ('*', ?, ?)").run(
        BESIEGE_ORIENTATION_RULE_0022,
        new Date().toISOString(),
      );
    },
  },
  {
    name: "0023_terminal_session_agent_adapter_name",
    sql: `
      -- Agent adapters moved from the agent_adapters table to a hand-edited
      -- YAML config (agents.default.yaml + agents.local.yaml, see
      -- agent-config.ts) — a name is a stable identifier there, an
      -- autoincrement id isn't. agent_adapter_id is left in place (additive
      -- migrations only) but no longer written to.
      ALTER TABLE terminal_sessions ADD COLUMN agent_adapter_name TEXT;
    `,
  },
  {
    name: "0024_hook_health",
    sql: `
      -- Set by the SessionStart hook (routes/terminals.ts' hook-confirm
      -- route) shortly after a Claude session actually launches, so the
      -- daemon can tell whether Claude Code's hooks are wired up on this
      -- machine at all — see hook-health.ts. hook_warning_sent_at guards
      -- against re-warning about the same already-flagged session on every
      -- health sweep.
      ALTER TABLE terminal_sessions ADD COLUMN hook_confirmed_at TEXT;
      ALTER TABLE terminal_sessions ADD COLUMN hook_warning_sent_at TEXT;
      -- Distinguishes a daemon-raised system notice (e.g. hooks unwired)
      -- from an agent-raised one (the Notification hook relay) — 'agent'
      -- default keeps every pre-existing row's meaning unchanged.
      ALTER TABLE notifications ADD COLUMN kind TEXT NOT NULL DEFAULT 'agent';
    `,
  },
  {
    name: "0025_pr_review_state_and_branch",
    sql: `
      -- review_approved/unaddressed_feedback (0008) never actually
      -- distinguished "changes requested" from "no review yet" — both
      -- mapped to the same false/false, and unaddressed_feedback was never
      -- written as true by anything. review_state replaces both with
      -- GitHub's actual reviewDecision (approved / changes-requested /
      -- missing), which does make that distinction. The old columns are
      -- left in place (additive migrations only) but no longer written to.
      ALTER TABLE prs ADD COLUMN review_state TEXT NOT NULL DEFAULT 'missing';
      -- The PR's head branch name — lets the campaign board group PRs that
      -- share one across many repos (a campaign typically uses the same
      -- branch name everywhere) instead of listing each repo separately.
      ALTER TABLE prs ADD COLUMN branch_name TEXT;
    `,
  },
  {
    // Another seed-only update, not a schema change (see 0022). Only touches
    // the row if its content still matches the original 0022 text verbatim —
    // the rule is deliberately freely editable/deletable from the Edicts
    // tab, so a user edit or delete must be left alone rather than clobbered.
    name: "0026_besiege_orientation_rule_notify_on_done",
    sql: "-- seed-update-only migration, see BESIEGE_ORIENTATION_RULE_0022 below (updated via `after`)",
    after: (db) => {
      db.prepare("UPDATE config_rules SET context = ? WHERE pattern = '*' AND context = ?").run(
        BESIEGE_ORIENTATION_RULE_0026,
        BESIEGE_ORIENTATION_RULE_0022,
      );
    },
  },
  {
    name: "0027_campaign_archived_at",
    sql: `
      -- A campaign a user is done actively driving but doesn't want to lose
      -- the history of (PRs, tasks, claims). NULL = active/default-listed;
      -- set = hidden from the default campaign list/switcher but still
      -- readable and reversible, unlike DELETE /campaigns/:id which is a
      -- real cascading delete of everything underneath it.
      ALTER TABLE campaigns ADD COLUMN archived_at TEXT;
    `,
  },
  {
    name: "0028_campaign_repos_pinned",
    sql: `
      -- Lets the operator flag a handful of repos in a large campaign for
      -- one-click access (GitHub page jump) instead of hunting the grid.
      ALTER TABLE campaign_repos ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    name: "0029_config_rules_besiege_only",
    sql: `
      -- The SessionStart hook is registered globally (~/.claude/settings.json),
      -- so it fires for every Claude Code session on the machine, not just
      -- ones Besiege dispatched. Ordinary Edicts (cwd-glob rules) are meant
      -- to apply everywhere regardless of launcher, but a rule that only
      -- makes sense inside a Besiege session (env vars/MCP tools that won't
      -- exist otherwise) needs to be gated on actually being one — this
      -- flag marks which rules those are. See resolveContext in config.ts.
      ALTER TABLE config_rules ADD COLUMN besiege_only INTEGER NOT NULL DEFAULT 0;
    `,
    after: (db) => {
      db.prepare("UPDATE config_rules SET besiege_only = 1 WHERE pattern = '*' AND context = ?").run(
        BESIEGE_ORIENTATION_RULE_0026,
      );
    },
  },
  {
    name: "0030_notifications_superseded_at",
    sql: `
      -- One agent finishing a task and immediately hitting another blocker
      -- (or just being chatty) used to pile up several inbox rows for the
      -- same session. Only the latest per session_id should stay "active" —
      -- see the supersede-on-insert logic in routes/notifications.ts.
      ALTER TABLE notifications ADD COLUMN superseded_at TEXT;
    `,
  },
  {
    name: "0031_pane_tree_flat_splits",
    sql: "-- data-only migration, see convertLegacyPaneTree below (applied via `after`)",
    after: (db) => {
      const layouts = db.prepare("SELECT id, layout_tree FROM terminal_layouts").all() as {
        id: number;
        layout_tree: string;
      }[];
      const update = db.prepare("UPDATE terminal_layouts SET layout_tree = ? WHERE id = ?");
      for (const { id, layout_tree } of layouts) {
        if (!layout_tree) continue;
        update.run(JSON.stringify(convertLegacyPaneTree(JSON.parse(layout_tree))), id);
      }
    },
  },
  {
    name: "0032_terminal_session_resume_session_id",
    sql: `
      -- agent_session_id doubles today as (a) the BESIEGE_SESSION_ID value
      -- used for claims/notifications/hook-confirm correlation and (b) —
      -- for adapters that mint the id up front and hand it to a
      -- session-id-at-launch flag (Claude) — the CLI's own resumable id.
      -- Some adapters (Antigravity/agy) can't pre-assign a conversation id
      -- at all; theirs is only discoverable after the fact (see
      -- sessionIdFromWorkspaceCache in terminals.ts), and is a genuinely
      -- different value from the correlation id. Overwriting
      -- agent_session_id with it would break notification/claim lookups
      -- keyed on the original BESIEGE_SESSION_ID, so it gets its own
      -- column instead. NULL for every adapter that doesn't need it
      -- (i.e. everything except agy) — resume call sites fall back to
      -- agent_session_id when this is unset, so existing adapters are
      -- unaffected.
      ALTER TABLE terminal_sessions ADD COLUMN resume_session_id TEXT;
    `,
  },
  {
    name: "0033_campaign_steps_name_unique",
    sql: `
      -- campaign_steps was only unique on (campaign_id, step_order). Concurrent
      -- register_pr entries sharing a step name (mcp.ts resolveStepId) race a
      -- check-then-insert against that same name — nothing stopped two of them
      -- from both passing the check and creating two rows for it. Enforcing
      -- uniqueness on the name itself (case-insensitive, matching
      -- resolveStepId's own comparison) makes the race resolve at the DB layer
      -- instead of silently forking the step.
      CREATE UNIQUE INDEX idx_campaign_steps_campaign_name ON campaign_steps(campaign_id, name COLLATE NOCASE);
    `,
  },
  {
    name: "0034_prs_nullable_step_id",
    disableForeignKeys: true,
    sql: `
      -- A PR can now be registered with no step at all. SQLite can't ALTER
      -- COLUMN to drop NOT NULL, so this rebuilds the table (foreign_keys is
      -- disabled around this migration — see db.ts — since pr_pending_tasks
      -- and pr_claims both reference prs(id)).
      -- The old UNIQUE(step_id, repo_id) is replaced by two partial unique
      -- indexes so routes/prs.ts's upsert can target the null-step and
      -- real-step cases with separate ON CONFLICT clauses — a plain UNIQUE
      -- already treats distinct NULLs as non-colliding, so this split is for
      -- upsert targeting, not to prevent false collisions.
      CREATE TABLE prs_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        step_id INTEGER REFERENCES campaign_steps(id),
        repo_id INTEGER NOT NULL REFERENCES campaign_repos(id),
        github_pr_number INTEGER,
        github_node_id TEXT,
        lifecycle TEXT NOT NULL DEFAULT 'not-started',
        ci_status TEXT NOT NULL DEFAULT 'unknown',
        ci_check_name TEXT,
        review_approved INTEGER NOT NULL DEFAULT 0,
        unaddressed_feedback INTEGER NOT NULL DEFAULT 0,
        synced_at TEXT,
        created_at TEXT NOT NULL,
        ci_failure_signature_id INTEGER REFERENCES failure_signatures(id),
        review_state TEXT NOT NULL DEFAULT 'missing',
        branch_name TEXT
      );

      INSERT INTO prs_new (
        id, step_id, repo_id, github_pr_number, github_node_id, lifecycle, ci_status,
        ci_check_name, review_approved, unaddressed_feedback, synced_at, created_at,
        ci_failure_signature_id, review_state, branch_name
      )
      SELECT
        id, step_id, repo_id, github_pr_number, github_node_id, lifecycle, ci_status,
        ci_check_name, review_approved, unaddressed_feedback, synced_at, created_at,
        ci_failure_signature_id, review_state, branch_name
      FROM prs;

      DROP TABLE prs;
      ALTER TABLE prs_new RENAME TO prs;

      CREATE UNIQUE INDEX idx_prs_step_repo ON prs(step_id, repo_id) WHERE step_id IS NOT NULL;
      CREATE UNIQUE INDEX idx_prs_repo_no_step ON prs(repo_id) WHERE step_id IS NULL;
      CREATE INDEX IF NOT EXISTS prs_failure_sig_idx
        ON prs(ci_failure_signature_id)
        WHERE ci_failure_signature_id IS NOT NULL;
    `,
  },
  {
    name: "0035_prs_identity_by_pr_number",
    sql: `
      -- Keying a PR on (step_id, repo_id) meant every register_pr entry for
      -- the same repo with no step collided on idx_prs_repo_no_step (unique
      -- on repo_id alone) and silently overwrote each other down to the last
      -- entry in a batch. A GitHub PR number is the real, permanent identity
      -- of a PR within its repo, so that becomes the upsert key instead —
      -- step_id is now just an updatable field on the row (see routes/prs.ts),
      -- which also means moving a PR between steps no longer forks a dupe.
      --
      -- claim_pr/release_pr still call resolvePrId with no PR number at all
      -- (a slot can be claimed before a PR exists), so a placeholder row
      -- (github_pr_number IS NULL) keeps the old (repo_id, step_id) dedup —
      -- otherwise every repeat claim on the same slot would insert a new row.
      DROP INDEX idx_prs_step_repo;
      DROP INDEX idx_prs_repo_no_step;
    `,
    // A real database can already have multiple prs rows sharing
    // (repo_id, github_pr_number) under different steps — that's exactly the
    // bug being fixed here, so CREATE UNIQUE INDEX below would fail against
    // it otherwise. Merge those groups down to one row per (repo_id,
    // github_pr_number) first, in JS (not expressible as a single DELETE),
    // then create the new indexes. The two placeholder indexes need no such
    // cleanup — they're strictly narrower than the old indexes they replace
    // (same columns plus "AND github_pr_number IS NULL"), so any data that
    // satisfied the old ones already satisfies these.
    after: (db) => {
      const dupGroups = db
        .prepare(
          `SELECT repo_id, github_pr_number
           FROM prs
           WHERE github_pr_number IS NOT NULL
           GROUP BY repo_id, github_pr_number
           HAVING COUNT(*) > 1`,
        )
        .all() as { repo_id: number; github_pr_number: number }[];

      const now = new Date().toISOString();
      for (const { repo_id, github_pr_number } of dupGroups) {
        const rows = db
          .prepare("SELECT * FROM prs WHERE repo_id = ? AND github_pr_number = ? ORDER BY id ASC")
          .all(repo_id, github_pr_number) as {
            id: number;
            github_node_id: string | null;
            branch_name: string | null;
            synced_at: string | null;
          }[];
        // Prefer a row that's actually been synced (has a node id) as the
        // survivor — most likely to carry accurate CI/review state — falling
        // back to the most recently created one.
        const keep = rows.find((r) => r.github_node_id) ?? rows[rows.length - 1];
        for (const dup of rows) {
          if (dup.id === keep.id) continue;
          // Backfill anything the survivor is missing from this duplicate
          // before dropping it, so merging doesn't erase state the survivor
          // never got (e.g. a node id resolved on the row about to go away).
          db.prepare(
            `UPDATE prs SET
               github_node_id = COALESCE(github_node_id, ?),
               branch_name = COALESCE(branch_name, ?),
               synced_at = COALESCE(synced_at, ?)
             WHERE id = ?`,
          ).run(dup.github_node_id, dup.branch_name, dup.synced_at, keep.id);
          // Move pending tasks the survivor doesn't already have; drop the
          // rest (pr_pending_tasks is UNIQUE(pr_id, task_definition_id)).
          db.prepare(
            `UPDATE pr_pending_tasks SET pr_id = ?
             WHERE pr_id = ? AND task_definition_id NOT IN
               (SELECT task_definition_id FROM pr_pending_tasks WHERE pr_id = ?)`,
          ).run(keep.id, dup.id, keep.id);
          db.prepare("DELETE FROM pr_pending_tasks WHERE pr_id = ?").run(dup.id);
          // Release the duplicate's active claim (if any) before moving its
          // claim history onto the survivor, which may already have an
          // active claim of its own — pr_claims only allows one unreleased
          // claim per pr_id.
          db.prepare("UPDATE pr_claims SET released_at = COALESCE(released_at, ?) WHERE pr_id = ?").run(now, dup.id);
          db.prepare("UPDATE pr_claims SET pr_id = ? WHERE pr_id = ?").run(keep.id, dup.id);
          db.prepare("DELETE FROM prs WHERE id = ?").run(dup.id);
        }
      }

      db.exec(`
        CREATE UNIQUE INDEX idx_prs_repo_pr_number ON prs(repo_id, github_pr_number) WHERE github_pr_number IS NOT NULL;
        CREATE UNIQUE INDEX idx_prs_step_placeholder ON prs(step_id, repo_id) WHERE step_id IS NOT NULL AND github_pr_number IS NULL;
        CREATE UNIQUE INDEX idx_prs_no_step_placeholder ON prs(repo_id) WHERE step_id IS NULL AND github_pr_number IS NULL;
      `);
    },
  },
  {
    // Another seed-update-only migration (see 0022/0026) — adds a bullet
    // clarifying that register_pr/claim_pr aren't reserved for multi-repo
    // rollouts, so a single-feature/single-PR task still gets registered and
    // claimed instead of agents treating that machinery as campaign-scale-only.
    name: "0036_besiege_orientation_rule_single_feature",
    sql: "-- seed-update-only migration, see BESIEGE_ORIENTATION_RULE_0026 below (updated via `after`)",
    after: (db) => {
      db.prepare("UPDATE config_rules SET context = ? WHERE pattern = '*' AND context = ?").run(
        BESIEGE_ORIENTATION_RULE_0036,
        BESIEGE_ORIENTATION_RULE_0026,
      );
    },
  },
  {
    // Another seed-update-only migration (see 0022/0026/0036). 0036's bullet
    // told agents to claim_pr a single-feature PR "unprompted" without
    // mentioning step was still required at the time — agents complied by
    // inventing a throwaway step name per PR, cluttering the campaign's
    // Steps list with junk. claim_pr/release_pr are now step-optional (same
    // MCP tool schema change, see mcp.ts) and this bullet says so.
    name: "0037_besiege_orientation_rule_claim_step_optional",
    sql: "-- seed-update-only migration, see BESIEGE_ORIENTATION_RULE_0036 below (updated via `after`)",
    after: (db) => {
      db.prepare("UPDATE config_rules SET context = ? WHERE pattern = '*' AND context = ?").run(
        BESIEGE_ORIENTATION_RULE_0037,
        BESIEGE_ORIENTATION_RULE_0036,
      );
    },
  },
  {
    name: "0038_fleet_placement",
    sql: `
      -- Which machine runs each session, and its handle there. host_id NULL
      -- means "this daemon" (every row written before fleets existed).
      -- exec_id is the PTY's id on that host (see pty-host.ts), distinct
      -- from the row id so a session can live on a machine whose own DB
      -- never hears of it.
      ALTER TABLE terminal_sessions ADD COLUMN host_id TEXT;
      ALTER TABLE terminal_sessions ADD COLUMN exec_id TEXT;
      -- 'placing' while the scheduler picks (and possibly wakes) a host,
      -- 'placed' once the PTY exists, 'failed' if nothing could run it.
      ALTER TABLE terminal_sessions ADD COLUMN placement_status TEXT NOT NULL DEFAULT 'placed';
      ALTER TABLE terminal_sessions ADD COLUMN placement_note TEXT;
      ALTER TABLE terminal_sessions ADD COLUMN placed_at TEXT;
      -- Highest process-tree RSS seen for this session; feeds the
      -- scheduler's per-adapter cost estimate.
      ALTER TABLE terminal_sessions ADD COLUMN peak_rss_bytes INTEGER;
      CREATE INDEX terminal_sessions_exec_id ON terminal_sessions(exec_id);

      -- Last heartbeat per host. Persisted (not just in memory) so a
      -- control-plane restart can still tell that a host rebooted while it
      -- was down, by comparing boot_id.
      CREATE TABLE fleet_hosts (
        host_id TEXT PRIMARY KEY,
        boot_id TEXT NOT NULL,
        url TEXT,
        stats TEXT,
        last_seen_at TEXT NOT NULL
      );
    `,
  },
  {
    name: "0039_fleet_services",
    sql: `
      -- A service listening on loopback of one machine that other fleet
      -- machines reach at their own localhost (see services.ts). Kept in
      -- the DB, not fleet.yaml, because it's edited from the Fleet tab.
      CREATE TABLE fleet_services (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        host_id TEXT NOT NULL,
        port INTEGER NOT NULL,
        -- JSON array of host ids, or NULL for every other host.
        expose_on TEXT,
        -- Port to listen on where it's exposed; NULL means the same as port.
        local_port INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    name: "0040_status_updates",
    sql: `
      -- One row per report_status call: a one-two sentence "where things
      -- stand" an agent leaves each time it finishes something. The GUI's
      -- bottom bar shows the newest; older rows are history.
      CREATE TABLE status_updates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        cwd TEXT,
        repo TEXT,
        pr_number INTEGER,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_status_updates_created ON status_updates (id DESC);
    `,
  },
  {
    name: "0041_status_report_rule",
    sql: "-- seed-only migration, see STATUS_REPORT_RULE below (inserted via `after`)",
    after: (db) => {
      db.prepare(
        "INSERT INTO config_rules (pattern, context, besiege_only, created_at) VALUES ('*', ?, 1, ?)",
      ).run(STATUS_REPORT_RULE, new Date().toISOString());
    },
  },
  {
    name: "0042_status_update_pr_links",
    sql: `
      -- JSON array of {repo, number}: every PR the update is about. Older rows
      -- keep their single repo/pr_number pair, folded into the array on read.
      ALTER TABLE status_updates ADD COLUMN pr_links TEXT;
    `,
    after: (db) => {
      // Only rewrite the seeded edict if the user hasn't edited it.
      db.prepare("UPDATE config_rules SET context = ? WHERE context = ?").run(
        STATUS_REPORT_RULE,
        STATUS_REPORT_RULE_V1,
      );
    },
  },
  {
    name: "0043_pr_link_states",
    sql: `
      -- Last known GitHub state of PRs linked from status updates, which may
      -- never have been registered in prs.
      CREATE TABLE pr_link_states (
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        lifecycle TEXT NOT NULL,
        PRIMARY KEY (repo, number)
      );
    `,
  },
  {
    name: "0044_campaign_icon",
    sql: "ALTER TABLE campaigns ADD COLUMN icon TEXT;",
  },
  {
    name: "0045_galleries",
    sql: `
      -- Images an agent published for the user. slug is the subfolder they sit
      -- in under each host's gallery folder; images is a JSON array of
      -- {name, caption, sha256}. host_id is where they were published from.
      CREATE TABLE galleries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        images TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_galleries_campaign ON galleries (campaign_id);
    `,
    after: (db) => {
      db.prepare(
        "INSERT INTO config_rules (pattern, context, besiege_only, created_at) VALUES ('*', ?, 1, ?)",
      ).run(GALLERY_RULE, new Date().toISOString());
    },
  },
  {
    name: "0046_terminal_session_task",
    sql: "ALTER TABLE terminal_sessions ADD COLUMN task_slug TEXT;",
  },
  {
    // Per-step tasks are gone (their tables stay, unused, so nothing written
    // there is lost); create_task now hands work to another session.
    name: "0047_besiege_orientation_rule_tasks",
    sql: "-- seed-update-only migration, see BESIEGE_ORIENTATION_RULE below (updated via `after`)",
    after: (db) => {
      db.prepare("UPDATE config_rules SET context = ? WHERE pattern = '*' AND context = ?").run(
        BESIEGE_ORIENTATION_RULE,
        BESIEGE_ORIENTATION_RULE_0037,
      );
    },
  },
  {
    name: "0048_devices",
    sql: `
      CREATE TABLE devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_seen_at TEXT
      );
    `,
  },
  {
    name: "0049_notifications_source",
    sql: `
      -- What a daemon-raised alert is about (e.g. 'fleet:<host>'). session_id
      -- can't serve: it points at whichever session the alert jumps to.
      ALTER TABLE notifications ADD COLUMN source TEXT;
    `,
  },
  {
    name: "0050_plans",
    sql: `
      -- Central store of approved plans and progress updates saved by agents
      -- across all devices, auto-tagged by project and static functionality map.
      CREATE TABLE plans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT NOT NULL UNIQUE,
        project TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'planned',
        areas TEXT NOT NULL DEFAULT '[]',
        progress TEXT NOT NULL DEFAULT '[]',
        campaign_id INTEGER,
        session_id TEXT,
        host_id TEXT,
        cwd TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_plans_project_status ON plans (project, status);
      CREATE INDEX idx_plans_updated ON plans (updated_at);
    `,
    after: (db) => {
      db.prepare(
        "INSERT INTO config_rules (pattern, context, besiege_only, created_at) VALUES ('*', ?, 1, ?)",
      ).run(PLAN_RULE, new Date().toISOString());
    },
  },
];

// Seeded as a besiege_only '*' rule so agents routinely save approved plans
// and progress updates to the central daemon without needing Overseer.
const PLAN_RULE = `When the user approves a plan for a non-trivial piece of work, call the besiege MCP tool save_plan with a concise title, a 1-2 sentence summary, and the full plan body (status "planned" or "in_progress"). As you make meaningful progress, hit a blocker, finish, or stop with work remaining, call update_plan with the slug, updated status, and a brief progress note. Besiege automatically tags plans by project and functional area so they can be found later without reading every file.

This rule was seeded by Besiege and applies in every Besiege session. Edit or delete it from the Edicts tab if it stops being accurate.`;

// Seeded as a besiege_only '*' rule, like the orientation rule below — plain
// data in the Edicts tab, editable or deletable by the user.
const STATUS_REPORT_RULE = `Each time you finish a piece of work (or stop to wait on a human), call the besiege MCP tool report_status with a one-to-two sentence summary of where things stand — what you were working on and its current state, e.g. "Added retry to the webhook sender; CI is green and it's waiting on review." Pass prUrls (an array of full GitHub PR URLs) whenever the work is tied to pull requests, so the GUI can render a button for each; keep the summary itself free of URLs. Keep it short and concrete; this is what the operator reads at a glance in the bar at the bottom of the Besiege window, so write it for someone who hasn't been following your session.

This rule was seeded by Besiege and applies in every Besiege session. Edit or delete it from the Edicts tab if it stops being accurate.`;

// Seeded the same way as STATUS_REPORT_RULE.
const GALLERY_RULE = `When the user asks to see something visual (e.g. "prepare me screenshots of the UI work you've done"), take the screenshots, then publish them with the besiege MCP tool add_to_gallery: a short title plus the absolute path of each image, with a caption saying what it shows. It copies them into their own subfolder of Besiege's gallery and shows them in this session's status bar, on every device. Don't just leave the files on disk and reply with paths, which the user may not be able to open from where they are.

This rule was seeded by Besiege and applies in every Besiege session. Edit or delete it from the Edicts tab if it stops being accurate.`;

// Text seeded by 0041, kept so 0042 can tell whether the user edited it.
const STATUS_REPORT_RULE_V1 = `Each time you finish a piece of work (or stop to wait on a human), call the besiege MCP tool report_status with a one-to-two sentence summary of where things stand — what you were working on and its current state, e.g. "Added retry to the webhook sender; CI is green and it's waiting on review." Pass repo (org/name) and prNumber whenever the work is tied to a pull request, so the GUI can link straight to it. Keep it short and concrete; this is what the operator reads at a glance in the bar at the bottom of the Besiege window, so write it for someone who hasn't been following your session.

This rule was seeded by Besiege and applies in every Besiege session. Edit or delete it from the Edicts tab if it stops being accurate.`;

// Pre-0031, a split was a binary { dir, ratio, a, b } node (nesting two
// children at a time), so repeated same-direction splits produced a
// left/right-leaning chain rather than one flat row/col. This converts a
// tree in that shape into 0031's flat { dir, children, sizes } shape,
// merging any run of same-dir splits into a single flat list (weights
// distributed proportionally down the old chain) so the result matches what
// splitPane would have produced under the new model all along.
interface LegacyPaneLeaf {
  type: "leaf";
  id: string;
  sessionId: number | null;
}
interface LegacyPaneSplit {
  type: "split";
  id: string;
  dir: "row" | "col";
  ratio: number;
  a: LegacyPaneNode;
  b: LegacyPaneNode;
}
type LegacyPaneNode = LegacyPaneLeaf | LegacyPaneSplit;

function convertLegacyPaneTree(node: LegacyPaneNode): unknown {
  if (node.type === "leaf") return node;

  const flatChildren: unknown[] = [];
  const flatSizes: number[] = [];
  const flatten = (child: LegacyPaneNode, weight: number) => {
    if (child.type === "split" && child.dir === node.dir) {
      flatten(child.a, weight * child.ratio);
      flatten(child.b, weight * (1 - child.ratio));
    } else {
      flatChildren.push(convertLegacyPaneTree(child));
      flatSizes.push(weight);
    }
  };
  flatten(node.a, node.ratio);
  flatten(node.b, 1 - node.ratio);

  const total = flatSizes.reduce((sum, s) => sum + s, 0) || 1;
  return { type: "split", id: node.id, dir: node.dir, children: flatChildren, sizes: flatSizes.map((s) => s / total) };
}

// Seeded once as a `config_rules` row (pattern '*', so it's injected into
// every session's SessionStart additionalContext regardless of cwd) —
// deliberately just data, not special-cased code, so it shows up in the
// Edicts tab like any other rule and the user can edit or delete it freely.
// Frozen exactly as migration 0022 inserted it — needed verbatim so 0026 can
// tell whether a row still holds the original seed (and is therefore safe to
// update) or has since been user-edited/deleted (and must be left alone).
const BESIEGE_ORIENTATION_RULE_0022 = `You're running inside Besiege, a daemon-backed console for coding-agent work across multiple repos in a campaign. A few things worth knowing:

- Environment: BESIEGE_CAMPAIGN_ID and BESIEGE_SESSION_ID identify this session; BESIEGE_STEP_ID/BESIEGE_PR_ID/BESIEGE_REPO are also set if you were dispatched against a specific PR.
- The besiege MCP server, if wired into this session, exposes pr_state / pending_tasks / failure_pattern for reading campaign state, and claim_pr / release_pr / create_task / notify / register_pr for acting on it.
- Once you've actually opened a PR (e.g. after \`gh pr create\`), call register_pr — that's the only way the daemon learns it exists at all. It takes a list, so if you're working across many repos, register them all in one call instead of one call each. A repo doesn't need to be registered in the campaign beforehand — register_pr (and claim_pr) add it automatically the first time you mention it.
- Once you know which (repo, step) you're actually working on, call claim_pr — that's what makes you show up with real PR context on the campaign's Army tab. It's cheap and advisory, so call it as soon as you know, not only once you're sure.
- If you get blocked or have a question that needs a human, call notify instead of just stopping silently — it goes straight into the operator's attention inbox.
- If you find work that should apply to every PR in a step, not just the one you're on, register it with create_task instead of only fixing it locally.

This rule was seeded by Besiege and applies everywhere (pattern '*'). Edit or delete it from the Edicts tab if it stops being accurate.`;

// What 0026 updated a still-unedited row to — frozen exactly as shipped so
// 0036 can tell whether a row still holds this text (and is therefore safe
// to update) or has since been user-edited/deleted (and must be left alone).
const BESIEGE_ORIENTATION_RULE_0026 = `You're running inside Besiege, a daemon-backed console for coding-agent work across multiple repos in a campaign. A few things worth knowing:

- Environment: BESIEGE_CAMPAIGN_ID and BESIEGE_SESSION_ID identify this session; BESIEGE_STEP_ID/BESIEGE_PR_ID/BESIEGE_REPO are also set if you were dispatched against a specific PR.
- The besiege MCP server, if wired into this session, exposes pr_state / pending_tasks / failure_pattern for reading campaign state, and claim_pr / release_pr / create_task / notify / register_pr for acting on it.
- Once you've actually opened a PR (e.g. after \`gh pr create\`), call register_pr — that's the only way the daemon learns it exists at all. It takes a list, so if you're working across many repos, register them all in one call instead of one call each. A repo doesn't need to be registered in the campaign beforehand — register_pr (and claim_pr) add it automatically the first time you mention it.
- Once you know which (repo, step) you're actually working on, call claim_pr — that's what makes you show up with real PR context on the campaign's Army tab. It's cheap and advisory, so call it as soon as you know, not only once you're sure.
- Call notify any time a human needs to look: you're blocked or have a question, or you've finished the task you were given and it's ready for review — either way, notify goes straight into the operator's attention inbox instead of you just stopping silently.
- If you find work that should apply to every PR in a step, not just the one you're on, register it with create_task instead of only fixing it locally.

This rule was seeded by Besiege and applies everywhere (pattern '*'). Edit or delete it from the Edicts tab if it stops being accurate.`;

// What 0036 updated a still-unedited row to — frozen exactly as shipped so
// 0037 can tell whether a row still holds this text (and is therefore safe
// to update) or has since been user-edited/deleted (and must be left alone).
const BESIEGE_ORIENTATION_RULE_0036 = `You're running inside Besiege, a daemon-backed console for coding-agent work across multiple repos in a campaign. A few things worth knowing:

- Environment: BESIEGE_CAMPAIGN_ID and BESIEGE_SESSION_ID identify this session; BESIEGE_STEP_ID/BESIEGE_PR_ID/BESIEGE_REPO are also set if you were dispatched against a specific PR.
- The besiege MCP server, if wired into this session, exposes pr_state / pending_tasks / failure_pattern for reading campaign state, and claim_pr / release_pr / create_task / notify / register_pr for acting on it.
- Once you've actually opened a PR (e.g. after \`gh pr create\`), call register_pr — that's the only way the daemon learns it exists at all. It takes a list, so if you're working across many repos, register them all in one call instead of one call each. A repo doesn't need to be registered in the campaign beforehand — register_pr (and claim_pr) add it automatically the first time you mention it.
- Once you know which (repo, step) you're actually working on, call claim_pr — that's what makes you show up with real PR context on the campaign's Army tab. It's cheap and advisory, so call it as soon as you know, not only once you're sure.
- register_pr and claim_pr aren't just for multi-repo rollouts — if the task is delivering a single feature behind one PR, register and claim that PR too, unprompted, as soon as it exists and you're on it. Same payoff at any scale: accurate board state and one-click access from the GUI, instead of a task that's invisible until someone asks.
- Call notify any time a human needs to look: you're blocked or have a question, or you've finished the task you were given and it's ready for review — either way, notify goes straight into the operator's attention inbox instead of you just stopping silently.
- If you find work that should apply to every PR in a step, not just the one you're on, register it with create_task instead of only fixing it locally.

This rule was seeded by Besiege and applies everywhere (pattern '*'). Edit or delete it from the Edicts tab if it stops being accurate.`;

// What 0037 updated a still-unedited row to — frozen like the ones above.
const BESIEGE_ORIENTATION_RULE_0037 = `You're running inside Besiege, a daemon-backed console for coding-agent work across multiple repos in a campaign. A few things worth knowing:

- Environment: BESIEGE_CAMPAIGN_ID and BESIEGE_SESSION_ID identify this session; BESIEGE_STEP_ID/BESIEGE_PR_ID/BESIEGE_REPO are also set if you were dispatched against a specific PR.
- The besiege MCP server, if wired into this session, exposes pr_state / pending_tasks / failure_pattern for reading campaign state, and claim_pr / release_pr / create_task / notify / register_pr for acting on it.
- Once you've actually opened a PR (e.g. after \`gh pr create\`), call register_pr — that's the only way the daemon learns it exists at all. It takes a list, so if you're working across many repos, register them all in one call instead of one call each. A repo doesn't need to be registered in the campaign beforehand — register_pr (and claim_pr) add it automatically the first time you mention it.
- Once you know which (repo, step) you're actually working on, call claim_pr — that's what makes you show up with real PR context on the campaign's Army tab. It's cheap and advisory, so call it as soon as you know, not only once you're sure. step is optional on both, same as register_pr — leave it out rather than inventing a step name for a task that doesn't actually have one; only pass a real step when the campaign genuinely organizes work into pipeline stages.
- register_pr and claim_pr aren't just for multi-repo rollouts — if the task is delivering a single feature behind one PR, register and claim that PR too, unprompted, as soon as it exists and you're on it. Same payoff at any scale: accurate board state and one-click access from the GUI, instead of a task that's invisible until someone asks.
- Call notify any time a human needs to look: you're blocked or have a question, or you've finished the task you were given and it's ready for review — either way, notify goes straight into the operator's attention inbox instead of you just stopping silently.
- If you find work that should apply to every PR in a step, not just the one you're on, register it with create_task instead of only fixing it locally.

This rule was seeded by Besiege and applies everywhere (pattern '*'). Edit or delete it from the Edicts tab if it stops being accurate.`;

// Current version — what 0047 updates a still-unedited row to.
const BESIEGE_ORIENTATION_RULE = `You're running inside Besiege, a daemon-backed console for coding-agent work across multiple repos in a campaign. A few things worth knowing:

- Environment: BESIEGE_CAMPAIGN_ID and BESIEGE_SESSION_ID identify this session; BESIEGE_STEP_ID/BESIEGE_PR_ID/BESIEGE_REPO are also set if you were dispatched against a specific PR.
- The besiege MCP server, if wired into this session, exposes pr_state / failure_pattern for reading campaign state, and claim_pr / release_pr / notify / register_pr for acting on it.
- Once you've actually opened a PR (e.g. after \`gh pr create\`), call register_pr — that's the only way the daemon learns it exists at all. It takes a list, so if you're working across many repos, register them all in one call instead of one call each. A repo doesn't need to be registered in the campaign beforehand — register_pr (and claim_pr) add it automatically the first time you mention it.
- Once you know which (repo, step) you're actually working on, call claim_pr — that's what makes you show up with real PR context on the campaign's Army tab. It's cheap and advisory, so call it as soon as you know, not only once you're sure. step is optional on both, same as register_pr — leave it out rather than inventing a step name for a task that doesn't actually have one; only pass a real step when the campaign genuinely organizes work into pipeline stages.
- register_pr and claim_pr aren't just for multi-repo rollouts — if the task is delivering a single feature behind one PR, register and claim that PR too, unprompted, as soon as it exists and you're on it. Same payoff at any scale: accurate board state and one-click access from the GUI, instead of a task that's invisible until someone asks.
- Call notify any time a human needs to look: you're blocked or have a question, or you've finished the task you were given and it's ready for review — either way, notify goes straight into the operator's attention inbox instead of you just stopping silently.
- If a subtask is big enough to deserve its own session instead of a subagent, offer to write it down with create_task. The user can then start another agent on it, on any machine.

This rule was seeded by Besiege and applies everywhere (pattern '*'). Edit or delete it from the Edicts tab if it stops being accurate.`;

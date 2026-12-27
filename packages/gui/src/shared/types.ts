// Types shared between the main process and the renderer (via preload).
// Kept type-only and dependency-free so both tsconfig.node.json and
// tsconfig.web.json can include this file without crossing their
// Node/DOM project boundary.

export interface DaemonHealth {
  status: string;
  pid: number;
  uptimeSeconds: number;
  db: { startupCount: number; lastStartedAt?: string };
}

export interface ConfigRule {
  id: number;
  pattern: string;
  context: string;
  besiegeOnly: boolean;
  createdAt: string;
}

export interface Notification {
  id: number;
  sessionId: string;
  cwd: string | null;
  message: string;
  // 'hooks-missing' is a daemon-raised system notice (hook-health.ts), not
  // relayed from an agent's Notification hook — the Inbox renders it
  // differently (preserved formatting + a copy button for its fix snippet).
  kind: "agent" | "hooks-missing";
  createdAt: string;
  acknowledgedAt: string | null;
  // Set when a later notification from the same sessionId arrived before
  // this one was acknowledged — the inbox only ever surfaces the latest per
  // session, so this one is history, not something still waiting on you.
  supersededAt: string | null;
}

// A phone paired with the control plane.
export interface Device {
  id: number;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
}

export interface Pairing {
  uri: string;
  expiresAt: string;
}

export interface StatusUpdate {
  id: number;
  sessionId: string;
  cwd: string | null;
  // lifecycle is null until the daemon has looked the PR up on GitHub.
  prs: { repo: string; number: number; url: string; lifecycle?: string | null }[];
  summary: string;
  createdAt: string;
}

// A markdown task on the control plane, waiting for an agent to be started on it.
export interface Task {
  slug: string;
  title: string;
  path: string;
  hostId: string;
  updatedAt: string;
  inProgress: boolean;
}

export interface Gallery {
  id: number;
  campaignId: number;
  sessionId: string;
  hostId: string;
  slug: string;
  title: string;
  images: { name: string; caption: string | null; sha256: string }[];
  createdAt: string;
  updatedAt: string;
}

export type DaemonResult<T> = { ok: true; result: T } | { ok: false; error: string };

export interface Campaign {
  id: number;
  name: string;
  description: string | null;
  defaultDir: string | null;
  icon: string | null;
  createdAt: string;
  archivedAt: string | null;
}

export type TerminalStatus = "active" | "exited";

export interface TerminalSession {
  id: number;
  campaignId: number;
  label: string | null;
  cwd: string;
  pid: number | null;
  status: TerminalStatus;
  exitCode: number | null;
  createdAt: string;
  exitedAt: string | null;
  agentAdapterName: string | null;
  yolo: boolean;
  extraArgs: string | null;
  agentSessionId: string | null;
  // Which machine runs this session (see the daemon's fleet.yaml docs).
  hostId: string;
  placementStatus: "placing" | "placed" | "failed";
  placementNote: string | null;
  fleetPlaced: boolean;
}

// Mirrored from the daemon's activity.ts, which derives it from heartbeats.
export type Activity = "starting" | "working" | "waiting" | "idle" | "unknown" | "exited";

// One row of GET /terminal-sessions: every active session, across campaigns.
export interface SessionOverview extends TerminalSession {
  campaignName: string;
  campaignArchived: boolean;
  activity: Activity;
  lastOutputAt: string | null;
  // The question or alert nobody has acknowledged yet.
  notification: { id: number; message: string; kind: string; createdAt: string } | null;
  lastReport: { summary: string; createdAt: string } | null;
}

// A hand-edited YAML config (agents.default.yaml + agents.local.yaml), not a
// database table — read-only from the GUI's perspective, no id/createdAt.
export interface AgentAdapter {
  name: string;
  binary: string;
  yoloFlag: string | null;
  mcpConfigFlag: string | null;
  sessionIdFlag: string | null;
  resumeFlag: string | null;
  // Absent when the agent can't be opened with a first message, so can't start on a task.
  promptArgs?: string;
  // Absent when its sessions can only be resumed on the machine they ran on.
  conversationPaths?: string[];
}

// A pane grid is a tree that strictly alternates row-lists and col-lists: a
// leaf is one pane (empty, or holding a terminal session); a split is an
// ordered, flat list of >= 2 same-orientation children (all "row" siblings
// side by side, or all "col" siblings stacked), each with a size (fraction of
// the split, summing to 1). Splitting a pane in the same direction as its
// immediate parent appends a flat sibling there instead of nesting; splitting
// in the other direction wraps just that pane in a new nested split — so a
// child split's dir is never equal to its parent's. Mirrored (duplicated, not
// shared — different runtimes) in packages/daemon/src/layout-tree.ts, which
// owns the authoritative pure tree-manipulation functions server-side.
//
// A note pinned into a leaf by the pin_note MCP tool (daemon POST
// /pin-note). Mutually exclusive with sessionId by construction: a leaf
// either holds a live terminal session or a pinned note, never both.
export interface PaneNote {
  title: string;
  content: string;
  createdAt: string;
}

// A file open in a Monaco pane. `host` is the machine whose disk holds it
// (null: the daemon serving the request). Mutually exclusive with sessionId.
export interface PaneEditor {
  host: string | null;
  path: string;
}

export interface PaneLeaf {
  type: "leaf";
  id: string;
  sessionId: number | null;
  note?: PaneNote | null;
  editor?: PaneEditor | null;
}

export interface DirEntry {
  name: string;
  kind: "dir" | "file";
}

export interface DirListing {
  path: string;
  parent: string | null;
  entries: DirEntry[];
}

export interface FileContent {
  path: string;
  content: string;
  // Pass back on save so a write can detect the file changing underneath.
  mtimeMs: number;
}

export interface PaneSplit {
  type: "split";
  id: string;
  dir: "row" | "col";
  children: PaneNode[];
  sizes: number[];
}

export type PaneNode = PaneLeaf | PaneSplit;

export interface TerminalLayout {
  id: number;
  campaignId: number;
  name: string;
  createdAt: string;
  isNameCustom: boolean;
  tree: PaneNode;
}

export interface CampaignStep {
  id: number;
  campaignId: number;
  name: string;
  stepOrder: number;
  createdAt: string;
}

export interface CampaignRepo {
  id: number;
  campaignId: number;
  githubFullName: string;
  pinned: boolean;
  createdAt: string;
}

export type PrLifecycle = "not-started" | "open" | "approved" | "changes-requested" | "merged" | "closed";
export type CiStatus = "unknown" | "running" | "passing" | "failing";
export type ReviewState = "missing" | "changes-requested" | "approved";

export interface Pr {
  id: number;
  // Null means the PR was registered with no step association.
  stepId: number | null;
  repoId: number;
  githubPrNumber: number | null;
  githubNodeId: string | null;
  lifecycle: PrLifecycle;
  ciStatus: CiStatus;
  ciCheckName: string | null;
  reviewState: ReviewState;
  // The PR's head branch — lets the campaign board group PRs that share one
  // across many repos, since a campaign typically branches identically
  // everywhere. Null until the first sync (or if the PR has no node id yet).
  branchName: string | null;
  syncedAt: string | null;
  createdAt: string;
}

export interface PrGridRow extends Pr {
  repoName: string;
  stepName: string | null;
  stepOrder: number | null;
}

export interface PrClaim {
  id: number;
  prId: number;
  agentId: string;
  sessionId: string;
  note: string | null;
  claimedAt: string;
  heartbeatAt: string;
  releasedAt: string | null;
}

export interface ActiveClaim extends PrClaim {
  githubPrNumber: number | null;
  lifecycle: string;
  // Null when the claimed PR has no step association — claim_pr/register_pr
  // both allow that (e.g. a single-feature task with no real pipeline stage).
  stepName: string | null;
  repoName: string;
}

export interface FailureSignature {
  id: number;
  campaignId: number;
  signature: string;
  fixContext: string;
  hitCount: number;
  createdAt: string;
  updatedAt: string;
}

// One machine in the fleet, as GET /fleet/hosts describes it. Mirrored from
// the daemon's HostView (fleet.ts), which owns the shape.
export interface FleetHost {
  hostId: string;
  self: boolean;
  status: "online" | "recovering" | "offline";
  lastSeenAt: string | null;
  stats: {
    cpus: number;
    load1: number;
    memTotalBytes: number;
    memAvailableBytes: number;
  } | null;
  agents: FleetAgent[];
  // Services on this machine that other machines can reach.
  services: FleetService[];
  // Other machines' services reachable from this one's localhost.
  exposed: FleetExposure[];
}

export interface FleetAgent {
  sessionId: number;
  campaignId: number;
  label: string | null;
  cwd: string;
  adapter: string;
  createdAt: string;
}

export interface FleetService {
  id: number;
  name: string;
  // Its path on the web port: /s/<slug>/.
  slug: string;
  port: number;
  enabled: boolean;
  // null: every other machine.
  exposeOn: string[] | null;
  localPort: number | null;
}

export interface FleetExposure {
  serviceId: number;
  name: string;
  slug: string;
  sourceHost: string;
  localPort: number;
  state: "pending" | "listening" | "error" | "offline";
  error: string | null;
}

export interface FleetOverview {
  controlPlane: string;
  configError: string | null;
  hosts: FleetHost[];
}

export interface FleetServiceInput {
  name: string;
  host_id: string;
  port: number;
  expose_on: string[] | null;
  local_port: number | null;
}

// Overseer's panel API (see /overseer/* in the daemon).
export interface OverseerNeed {
  id: number;
  key: string;
  kind: "asked" | "ready" | "ci" | "changes";
  text: string;
  quote?: string;
  sessionId?: number;
  openedAt: string;
  snoozedUntil: string | null;
  threadId: number;
  campaignId: number;
  thread: string;
  domain: string | null;
}

export interface OverseerMessage {
  id: number;
  at: string;
  role: "user" | "overseer" | "digest";
  text: string;
  status: "pending" | "done" | "failed";
  error: string | null;
  aboutNeed: number | null;
}

export interface OverseerPanelData {
  besiege: { lastOkAt: string | null; lastErrorAt: string | null; lastError: string | null };
  needs: OverseerNeed[];
  unread: number;
  messages: OverseerMessage[];
}

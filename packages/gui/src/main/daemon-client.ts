import { request } from "node:http";
import { daemonHttpTarget } from "./daemon-paths.js";
import type {
  ActiveClaim,
  AgentAdapter,
  Campaign,
  CampaignRepo,
  CampaignStep,
  ConfigRule,
  DaemonHealth,
  DirListing,
  FailureSignature,
  FileContent,
  FleetOverview,
  FleetService,
  FleetServiceInput,
  Gallery,
  Notification,
  SessionOverview,
  StatusUpdate,
  PaneNode,
  Pr,
  PrClaim,
  PrGridRow,
  PrPendingTask,
  TaskDefinition,
  TerminalLayout,
  TerminalSession,
} from "../shared/types.js";

export type {
  ActiveClaim,
  AgentAdapter,
  Campaign,
  CampaignRepo,
  CampaignStep,
  ConfigRule,
  DaemonHealth,
  FailureSignature,
  FleetOverview,
  FleetService,
  FleetServiceInput,
  Notification,
  Pr,
  PrClaim,
  PrGridRow,
  PrPendingTask,
  TaskDefinition,
  TerminalLayout,
  TerminalSession,
};

function callDaemon<T>(method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH", path: string, body?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const { headers, ...target } = daemonHttpTarget();
    const req = request(
      {
        ...target,
        path,
        method,
        timeout: 2000,
        headers: payload
          ? { ...headers, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
          : headers,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          if (!res.statusCode || res.statusCode >= 300) {
            let detail: string | undefined;
            try {
              detail = (JSON.parse(data) as { error?: string }).error;
            } catch {}
            reject(new Error(detail ?? `daemon responded with ${res.statusCode}`));
            return;
          }
          try {
            resolve(data ? (JSON.parse(data) as T) : (undefined as T));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("daemon request timed out")));
    req.on("error", reject);
    req.end(payload);
  });
}

export const fetchDaemonHealth = () => callDaemon<DaemonHealth>("GET", "/health");

export const fetchConfigRules = () => callDaemon<ConfigRule[]>("GET", "/config/rules");

export const fetchFleet = () => callDaemon<FleetOverview>("GET", "/fleet/hosts");
export const createFleetService = (input: FleetServiceInput) =>
  callDaemon<unknown>("POST", "/fleet/services", input);
export const updateFleetService = (id: number, fields: Partial<{ enabled: boolean }>) =>
  callDaemon<unknown>("PATCH", `/fleet/services/${id}`, fields);
export const deleteFleetService = (id: number) => callDaemon<void>("DELETE", `/fleet/services/${id}`);

export const createConfigRule = (pattern: string, context: string, besiegeOnly?: boolean) =>
  callDaemon<ConfigRule>("POST", "/config/rules", { pattern, context, besiege_only: besiegeOnly });

export const updateConfigRule = (
  id: number,
  fields: Partial<{ pattern: string; context: string; besiege_only: boolean }>,
) => callDaemon<ConfigRule>("PATCH", `/config/rules/${id}`, fields);

export const deleteConfigRule = (id: number) => callDaemon<void>("DELETE", `/config/rules/${id}`);

export const fetchNotifications = (unacknowledgedOnly: boolean) =>
  callDaemon<Notification[]>(
    "GET",
    `/notifications${unacknowledgedOnly ? "?unacknowledged=true" : ""}`,
  );

export const acknowledgeNotification = (id: number) =>
  callDaemon<Notification>("POST", `/notifications/${id}/ack`);

export const fetchStatusUpdates = (limit?: number) =>
  callDaemon<StatusUpdate[]>("GET", `/status-updates${limit ? `?limit=${limit}` : ""}`);

// Campaigns
export const fetchCampaigns = (includeArchived?: boolean) =>
  callDaemon<Campaign[]>("GET", `/campaigns${includeArchived ? "?includeArchived=1" : ""}`);
export const createCampaign = (name: string, description?: string, defaultDir?: string) =>
  callDaemon<Campaign>("POST", "/campaigns", { name, description, default_dir: defaultDir });
export const updateCampaign = (
  id: number,
  fields: Partial<{ name: string; description: string | null; default_dir: string | null; icon: string | null }>,
) => callDaemon<Campaign>("PATCH", `/campaigns/${id}`, fields);
export const archiveCampaign = (id: number) => callDaemon<Campaign>("POST", `/campaigns/${id}/archive`);
export const unarchiveCampaign = (id: number) => callDaemon<Campaign>("POST", `/campaigns/${id}/unarchive`);
export const deleteCampaign = (id: number) => callDaemon<void>("DELETE", `/campaigns/${id}`);

// Steps
export const fetchSteps = (campaignId: number) =>
  callDaemon<CampaignStep[]>("GET", `/campaigns/${campaignId}/steps`);
export const createStep = (campaignId: number, name: string, stepOrder?: number) =>
  callDaemon<CampaignStep>("POST", `/campaigns/${campaignId}/steps`, { name, step_order: stepOrder });
export const updateStep = (campaignId: number, stepId: number, name: string) =>
  callDaemon<CampaignStep>("PATCH", `/campaigns/${campaignId}/steps/${stepId}`, { name });
export const deleteStep = (campaignId: number, stepId: number) =>
  callDaemon<void>("DELETE", `/campaigns/${campaignId}/steps/${stepId}`);

// Repos
export const fetchRepos = (campaignId: number) =>
  callDaemon<CampaignRepo[]>("GET", `/campaigns/${campaignId}/repos`);
export const createRepo = (campaignId: number, githubFullName: string) =>
  callDaemon<CampaignRepo>("POST", `/campaigns/${campaignId}/repos`, { github_full_name: githubFullName });
export const deleteRepo = (campaignId: number, repoId: number) =>
  callDaemon<void>("DELETE", `/campaigns/${campaignId}/repos/${repoId}`);
export const setRepoPinned = (campaignId: number, repoId: number, pinned: boolean) =>
  callDaemon<CampaignRepo>("PATCH", `/campaigns/${campaignId}/repos/${repoId}`, { pinned });

// Task definitions
export const fetchTasks = (campaignId: number, stepId: number) =>
  callDaemon<TaskDefinition[]>("GET", `/campaigns/${campaignId}/steps/${stepId}/tasks`);
export const createTask = (campaignId: number, stepId: number, name: string, context: string) =>
  callDaemon<TaskDefinition>("POST", `/campaigns/${campaignId}/steps/${stepId}/tasks`, {
    name,
    context,
  });
export const retireTask = (campaignId: number, stepId: number, taskId: number) =>
  callDaemon<TaskDefinition>(
    "POST",
    `/campaigns/${campaignId}/steps/${stepId}/tasks/${taskId}/retire`,
  );
export const updateTask = (
  campaignId: number,
  stepId: number,
  taskId: number,
  fields: Partial<{ name: string; context: string }>,
) =>
  callDaemon<TaskDefinition>(
    "PATCH",
    `/campaigns/${campaignId}/steps/${stepId}/tasks/${taskId}`,
    fields,
  );
export const deleteTask = (campaignId: number, stepId: number, taskId: number) =>
  callDaemon<void>("DELETE", `/campaigns/${campaignId}/steps/${stepId}/tasks/${taskId}`);

// PRs
export const fetchCampaignPrs = (campaignId: number, filter?: "needs-me") =>
  callDaemon<PrGridRow[]>(
    "GET",
    `/campaigns/${campaignId}/prs${filter ? `?filter=${filter}` : ""}`,
  );
export const registerPr = (
  stepId: number,
  repoId: number,
  githubPrNumber?: number,
  githubNodeId?: string,
) =>
  callDaemon<Pr>("POST", "/prs", {
    step_id: stepId,
    repo_id: repoId,
    github_pr_number: githubPrNumber,
    github_node_id: githubNodeId,
  });
export const updatePr = (id: number, fields: Partial<Pr>) =>
  callDaemon<Pr>("PATCH", `/prs/${id}`, fields);
export const deletePr = (id: number) => callDaemon<void>("DELETE", `/prs/${id}`);
export const fetchPendingTasks = (prId: number) =>
  callDaemon<PrPendingTask[]>("GET", `/prs/${prId}/pending-tasks`);
export const closePendingTask = (prId: number, taskDefinitionId: number) =>
  callDaemon<{ ok: boolean }>("POST", `/prs/${prId}/pending-tasks/${taskDefinitionId}/close`);
export const triggerCampaignSync = (campaignId: number) =>
  callDaemon<{ queued: boolean }>("POST", `/campaigns/${campaignId}/sync`);
export const triggerPrSync = (prId: number) =>
  callDaemon<{ queued: boolean }>("POST", `/prs/${prId}/sync`);

// Claims
export const claimPr = (prId: number, agentId: string, sessionId: string, note?: string) =>
  callDaemon<PrClaim>("POST", `/prs/${prId}/claim`, { agent_id: agentId, session_id: sessionId, note });
export const releasePrClaim = (prId: number) => callDaemon<void>("DELETE", `/prs/${prId}/claim`);
export const heartbeatPrClaim = (prId: number) =>
  callDaemon<{ ok: boolean }>("POST", `/prs/${prId}/claim/heartbeat`);

export const fetchCampaignClaims = (campaignId: number) =>
  callDaemon<ActiveClaim[]>("GET", `/campaigns/${campaignId}/claims`);

// Failure signatures
export const fetchFailures = (campaignId: number) =>
  callDaemon<FailureSignature[]>("GET", `/campaigns/${campaignId}/failures`);
export const lookupFailure = (campaignId: number, signature: string) =>
  callDaemon<FailureSignature | null>(
    "GET",
    `/campaigns/${campaignId}/failures?signature=${encodeURIComponent(signature)}`,
  );
export const upsertFailure = (campaignId: number, signature: string, fixContext: string) =>
  callDaemon<FailureSignature>("POST", `/campaigns/${campaignId}/failures`, {
    signature,
    fix_context: fixContext,
  });
export const deleteFailure = (campaignId: number, id: number) =>
  callDaemon<void>("DELETE", `/campaigns/${campaignId}/failures/${id}`);

// Terminal sessions
export const listAllSessions = () => callDaemon<SessionOverview[]>("GET", "/terminal-sessions");
export const listTerminals = (campaignId: number) =>
  callDaemon<TerminalSession[]>("GET", `/campaigns/${campaignId}/terminals`);
export const createTerminal = (
  campaignId: number,
  cwd?: string,
  label?: string,
  agentAdapterName?: string,
  yolo?: boolean,
  extraArgs?: string,
  resumeFromTerminalId?: number,
  host?: string,
) =>
  callDaemon<TerminalSession>("POST", `/campaigns/${campaignId}/terminals`, {
    cwd,
    label,
    agentAdapterName,
    yolo,
    extraArgs,
    resumeFromTerminalId,
    host,
  });
export const getTerminal = (id: number) => callDaemon<TerminalSession>("GET", `/terminals/${id}`);
export const getTerminalByAgentSession = (agentSessionId: string) =>
  callDaemon<TerminalSession>("GET", `/terminal-sessions/by-agent-session/${encodeURIComponent(agentSessionId)}`);
export const killTerminal = (id: number) =>
  callDaemon<{ ok: boolean }>("POST", `/terminals/${id}/kill`);
export const deleteTerminal = (id: number) => callDaemon<void>("DELETE", `/terminals/${id}`);

// Agent adapters — a hand-edited YAML config now, read-only from the GUI.
export const fetchAgentAdapters = () => callDaemon<AgentAdapter[]>("GET", "/agents");

// Terminal layouts ("tabs": a saved split-pane grid of sessions)
export const fetchLayouts = (campaignId: number) =>
  callDaemon<TerminalLayout[]>("GET", `/campaigns/${campaignId}/layouts`);
export const createLayout = (campaignId: number, name: string, tree: PaneNode) =>
  callDaemon<TerminalLayout>("POST", `/campaigns/${campaignId}/layouts`, { name, tree });
export const updateLayout = (id: number, fields: Partial<{ name: string; isNameCustom: boolean; tree: PaneNode }>) =>
  callDaemon<TerminalLayout>("PATCH", `/layouts/${id}`, fields);
export const deleteLayout = (id: number) => callDaemon<void>("DELETE", `/layouts/${id}`);

// Files for the editor pane. `host` picks the machine whose disk is read or
// written; the daemon relays to that peer when it isn't its own.
export const fetchFile = (host: string | null, path: string) =>
  callDaemon<FileContent>("GET", `/files?${new URLSearchParams({ ...(host ? { host } : {}), path })}`);
export const saveFile = (host: string | null, path: string, content: string, expectedMtimeMs?: number) =>
  callDaemon<FileContent>("PUT", "/files", { host: host ?? undefined, path, content, expectedMtimeMs });
export const fetchDirectory = (host: string | null, path: string) =>
  callDaemon<DirListing>("GET", `/files/list?${new URLSearchParams({ ...(host ? { host } : {}), path })}`);

// A body makes it a POST.
export const callOverseer = <T>(path: string, body?: object) =>
  callDaemon<T>(body === undefined ? "GET" : "POST", `/overseer${path}`, body);

export const fetchGalleries = (campaignId: number) =>
  callDaemon<Gallery[]>("GET", `/campaigns/${campaignId}/galleries`);

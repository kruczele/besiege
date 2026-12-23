// Browser-side mirror of ../../main/daemon-client.ts — same exported
// functions/signatures, but calling the web server's /api proxy over fetch
// instead of the daemon's Unix socket directly over node:http.
import type {
  ActiveClaim,
  AgentAdapter,
  Campaign,
  CampaignRepo,
  CampaignStep,
  ConfigRule,
  DaemonHealth,
  DirListing,
  FileContent,
  FleetOverview,
  FleetServiceInput,
  Gallery,
  Notification,
  SessionOverview,
  StatusUpdate,
  PaneNode,
  PrGridRow,
  TaskDefinition,
  TerminalLayout,
  TerminalSession,
} from "../../shared/types.js";

async function callDaemon<T>(method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH", path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    // Routes that explain themselves ({error}) — the editor shows these.
    let detail: string | undefined;
    try {
      detail = (JSON.parse(text) as { error?: string }).error;
    } catch {}
    throw new Error(detail ?? `daemon responded with ${res.status}`);
  }
  return text ? (JSON.parse(text) as T) : (undefined as T);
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
  callDaemon<Notification[]>("GET", `/notifications${unacknowledgedOnly ? "?unacknowledged=true" : ""}`);
export const acknowledgeNotification = (id: number) =>
  callDaemon<Notification>("POST", `/notifications/${id}/ack`);

export const fetchStatusUpdates = (limit?: number) =>
  callDaemon<StatusUpdate[]>("GET", `/status-updates${limit ? `?limit=${limit}` : ""}`);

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

export const fetchSteps = (campaignId: number) =>
  callDaemon<CampaignStep[]>("GET", `/campaigns/${campaignId}/steps`);
export const createStep = (campaignId: number, name: string, stepOrder?: number) =>
  callDaemon<CampaignStep>("POST", `/campaigns/${campaignId}/steps`, { name, step_order: stepOrder });
export const updateStep = (campaignId: number, stepId: number, name: string) =>
  callDaemon<CampaignStep>("PATCH", `/campaigns/${campaignId}/steps/${stepId}`, { name });
export const deleteStep = (campaignId: number, stepId: number) =>
  callDaemon<void>("DELETE", `/campaigns/${campaignId}/steps/${stepId}`);

export const fetchTasks = (campaignId: number, stepId: number) =>
  callDaemon<TaskDefinition[]>("GET", `/campaigns/${campaignId}/steps/${stepId}/tasks`);
export const createTask = (campaignId: number, stepId: number, name: string, context: string) =>
  callDaemon<TaskDefinition>("POST", `/campaigns/${campaignId}/steps/${stepId}/tasks`, { name, context });
export const retireTask = (campaignId: number, stepId: number, taskId: number) =>
  callDaemon<TaskDefinition>("POST", `/campaigns/${campaignId}/steps/${stepId}/tasks/${taskId}/retire`);
export const updateTask = (
  campaignId: number,
  stepId: number,
  taskId: number,
  fields: Partial<{ name: string; context: string }>,
) => callDaemon<TaskDefinition>("PATCH", `/campaigns/${campaignId}/steps/${stepId}/tasks/${taskId}`, fields);
export const deleteTask = (campaignId: number, stepId: number, taskId: number) =>
  callDaemon<void>("DELETE", `/campaigns/${campaignId}/steps/${stepId}/tasks/${taskId}`);

export const fetchCampaignPrs = (campaignId: number, filter?: "needs-me") =>
  callDaemon<PrGridRow[]>("GET", `/campaigns/${campaignId}/prs${filter ? `?filter=${filter}` : ""}`);
export const deletePr = (id: number) => callDaemon<void>("DELETE", `/prs/${id}`);
export const triggerCampaignSync = (campaignId: number) =>
  callDaemon<{ queued: boolean }>("POST", `/campaigns/${campaignId}/sync`);

export const releasePrClaim = (prId: number) => callDaemon<void>("DELETE", `/prs/${prId}/claim`);
export const fetchCampaignClaims = (campaignId: number) =>
  callDaemon<ActiveClaim[]>("GET", `/campaigns/${campaignId}/claims`);

export const fetchRepos = (campaignId: number) =>
  callDaemon<CampaignRepo[]>("GET", `/campaigns/${campaignId}/repos`);
export const setRepoPinned = (campaignId: number, repoId: number, pinned: boolean) =>
  callDaemon<CampaignRepo>("PATCH", `/campaigns/${campaignId}/repos/${repoId}`, { pinned });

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
export const killTerminal = (id: number) => callDaemon<{ ok: boolean }>("POST", `/terminals/${id}/kill`);
export const getTerminalByAgentSession = (agentSessionId: string) =>
  callDaemon<TerminalSession>("GET", `/terminal-sessions/by-agent-session/${encodeURIComponent(agentSessionId)}`);
export const deleteTerminal = (id: number) => callDaemon<void>("DELETE", `/terminals/${id}`);

export const fetchAgentAdapters = () => callDaemon<AgentAdapter[]>("GET", "/agents");

export const fetchLayouts = (campaignId: number) =>
  callDaemon<TerminalLayout[]>("GET", `/campaigns/${campaignId}/layouts`);
export const createLayout = (campaignId: number, name: string, tree: PaneNode) =>
  callDaemon<TerminalLayout>("POST", `/campaigns/${campaignId}/layouts`, { name, tree });
export const updateLayout = (id: number, fields: Partial<{ name: string; isNameCustom: boolean; tree: PaneNode }>) =>
  callDaemon<TerminalLayout>("PATCH", `/layouts/${id}`, fields);
export const deleteLayout = (id: number) => callDaemon<void>("DELETE", `/layouts/${id}`);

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

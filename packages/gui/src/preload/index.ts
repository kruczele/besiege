import { contextBridge, ipcRenderer } from "electron";
import type {
  ActiveClaim,
  AgentAdapter,
  Campaign,
  CampaignRepo,
  CampaignStep,
  ConfigRule,
  DaemonHealth,
  DaemonResult,
  FleetOverview,
  FleetServiceInput,
  Gallery,
  Notification,
  SessionOverview,
  StatusUpdate,
  PaneNode,
  PrGridRow,
  TaskDefinition,
  DirListing,
  FileContent,
  TerminalLayout,
  TerminalSession,
} from "../shared/types.js";

export type { DaemonResult };

const api = {
  getDaemonHealth: (): Promise<DaemonResult<DaemonHealth>> => ipcRenderer.invoke("daemon:health"),

  listFleet: (): Promise<DaemonResult<FleetOverview>> => ipcRenderer.invoke("fleet:list"),
  createFleetService: (input: FleetServiceInput): Promise<DaemonResult<unknown>> =>
    ipcRenderer.invoke("fleet:create-service", input),
  setFleetServiceEnabled: (id: number, enabled: boolean): Promise<DaemonResult<unknown>> =>
    ipcRenderer.invoke("fleet:update-service", id, { enabled }),
  deleteFleetService: (id: number): Promise<DaemonResult<void>> => ipcRenderer.invoke("fleet:delete-service", id),

  listConfigRules: (): Promise<DaemonResult<ConfigRule[]>> => ipcRenderer.invoke("config:list"),
  createConfigRule: (pattern: string, context: string, besiegeOnly?: boolean): Promise<DaemonResult<ConfigRule>> =>
    ipcRenderer.invoke("config:create", pattern, context, besiegeOnly),
  updateConfigRule: (
    id: number,
    fields: Partial<{ pattern: string; context: string; besiege_only: boolean }>,
  ): Promise<DaemonResult<ConfigRule>> => ipcRenderer.invoke("config:update", id, fields),
  deleteConfigRule: (id: number): Promise<DaemonResult<void>> =>
    ipcRenderer.invoke("config:delete", id),

  listNotifications: (unacknowledgedOnly: boolean): Promise<DaemonResult<Notification[]>> =>
    ipcRenderer.invoke("notifications:list", unacknowledgedOnly),
  listStatusUpdates: (limit?: number): Promise<DaemonResult<StatusUpdate[]>> =>
    ipcRenderer.invoke("status-updates:list", limit),
  acknowledgeNotification: (id: number): Promise<DaemonResult<Notification>> =>
    ipcRenderer.invoke("notifications:ack", id),

  overseer: <T>(path: string, body?: object): Promise<DaemonResult<T>> => ipcRenderer.invoke("overseer:call", path, body),

  listCampaigns: (includeArchived?: boolean): Promise<DaemonResult<Campaign[]>> =>
    ipcRenderer.invoke("campaigns:list", includeArchived),
  listSteps: (campaignId: number): Promise<DaemonResult<CampaignStep[]>> =>
    ipcRenderer.invoke("campaigns:steps", campaignId),
  createStep: (campaignId: number, name: string, stepOrder?: number): Promise<DaemonResult<CampaignStep>> =>
    ipcRenderer.invoke("steps:create", campaignId, name, stepOrder),
  updateStep: (campaignId: number, stepId: number, name: string): Promise<DaemonResult<CampaignStep>> =>
    ipcRenderer.invoke("steps:update", campaignId, stepId, name),
  deleteStep: (campaignId: number, stepId: number): Promise<DaemonResult<void>> =>
    ipcRenderer.invoke("steps:delete", campaignId, stepId),
  listCampaignPrs: (campaignId: number, needsMe: boolean): Promise<DaemonResult<PrGridRow[]>> =>
    ipcRenderer.invoke("campaigns:prs", campaignId, needsMe),
  deletePr: (id: number): Promise<DaemonResult<void>> => ipcRenderer.invoke("prs:delete", id),
  listCampaignClaims: (campaignId: number): Promise<DaemonResult<ActiveClaim[]>> =>
    ipcRenderer.invoke("campaigns:claims", campaignId),
  listRepos: (campaignId: number): Promise<DaemonResult<CampaignRepo[]>> =>
    ipcRenderer.invoke("campaigns:repos", campaignId),
  setRepoPinned: (campaignId: number, repoId: number, pinned: boolean): Promise<DaemonResult<CampaignRepo>> =>
    ipcRenderer.invoke("campaigns:repos:pin", campaignId, repoId, pinned),
  syncCampaign: (campaignId: number): Promise<DaemonResult<{ queued: boolean }>> =>
    ipcRenderer.invoke("campaigns:sync", campaignId),
  createCampaign: (
    name: string,
    description: string | undefined,
    defaultDir: string | undefined,
  ): Promise<DaemonResult<Campaign>> => ipcRenderer.invoke("campaigns:create", name, description, defaultDir),
  updateCampaign: (
    id: number,
    fields: Partial<{ name: string; description: string | null; default_dir: string | null; icon: string | null }>,
  ): Promise<DaemonResult<Campaign>> => ipcRenderer.invoke("campaigns:update", id, fields),
  archiveCampaign: (id: number): Promise<DaemonResult<Campaign>> => ipcRenderer.invoke("campaigns:archive", id),
  unarchiveCampaign: (id: number): Promise<DaemonResult<Campaign>> => ipcRenderer.invoke("campaigns:unarchive", id),
  deleteCampaign: (id: number): Promise<DaemonResult<void>> => ipcRenderer.invoke("campaigns:delete", id),

  listTasks: (campaignId: number, stepId: number): Promise<DaemonResult<TaskDefinition[]>> =>
    ipcRenderer.invoke("tasks:list", campaignId, stepId),
  createTask: (
    campaignId: number,
    stepId: number,
    name: string,
    context: string,
  ): Promise<DaemonResult<TaskDefinition>> =>
    ipcRenderer.invoke("tasks:create", campaignId, stepId, name, context),
  retireTask: (campaignId: number, stepId: number, taskId: number): Promise<DaemonResult<TaskDefinition>> =>
    ipcRenderer.invoke("tasks:retire", campaignId, stepId, taskId),
  updateTask: (
    campaignId: number,
    stepId: number,
    taskId: number,
    fields: Partial<{ name: string; context: string }>,
  ): Promise<DaemonResult<TaskDefinition>> =>
    ipcRenderer.invoke("tasks:update", campaignId, stepId, taskId, fields),
  deleteTask: (campaignId: number, stepId: number, taskId: number): Promise<DaemonResult<void>> =>
    ipcRenderer.invoke("tasks:delete", campaignId, stepId, taskId),

  releaseClaim: (prId: number): Promise<DaemonResult<void>> => ipcRenderer.invoke("claims:release", prId),

  listAllSessions: (): Promise<DaemonResult<SessionOverview[]>> => ipcRenderer.invoke("terminals:list-all"),
  listTerminals: (campaignId: number): Promise<DaemonResult<TerminalSession[]>> =>
    ipcRenderer.invoke("terminals:list", campaignId),
  createTerminal: (
    campaignId: number,
    cwd: string | undefined,
    label: string | undefined,
    agentAdapterName: string | undefined,
    yolo: boolean | undefined,
    extraArgs: string | undefined,
    resumeFromTerminalId: number | undefined,
    host: string | undefined,
  ): Promise<DaemonResult<TerminalSession>> =>
    ipcRenderer.invoke(
      "terminals:create",
      campaignId,
      cwd,
      label,
      agentAdapterName,
      yolo,
      extraArgs,
      resumeFromTerminalId,
      host,
    ),
  killTerminal: (id: number): Promise<DaemonResult<{ ok: boolean }>> =>
    ipcRenderer.invoke("terminals:kill", id),
  getTerminalByAgentSession: (agentSessionId: string): Promise<DaemonResult<TerminalSession>> =>
    ipcRenderer.invoke("terminals:byAgentSession", agentSessionId),
  deleteTerminal: (id: number): Promise<DaemonResult<void>> => ipcRenderer.invoke("terminals:delete", id),

  // Agent adapters are a hand-edited YAML config now — read-only from here.
  listAgentAdapters: (): Promise<DaemonResult<AgentAdapter[]>> => ipcRenderer.invoke("agents:list"),

  listLayouts: (campaignId: number): Promise<DaemonResult<TerminalLayout[]>> =>
    ipcRenderer.invoke("layouts:list", campaignId),
  createLayout: (campaignId: number, name: string, tree: PaneNode): Promise<DaemonResult<TerminalLayout>> =>
    ipcRenderer.invoke("layouts:create", campaignId, name, tree),
  updateLayout: (
    id: number,
    fields: Partial<{ name: string; isNameCustom: boolean; tree: PaneNode }>,
  ): Promise<DaemonResult<TerminalLayout>> => ipcRenderer.invoke("layouts:update", id, fields),
  deleteLayout: (id: number): Promise<DaemonResult<void>> => ipcRenderer.invoke("layouts:delete", id),

  listDirectory: (host: string | null, path: string): Promise<DaemonResult<DirListing>> =>
    ipcRenderer.invoke("files:list", host, path),
  readFile: (host: string | null, path: string): Promise<DaemonResult<FileContent>> =>
    ipcRenderer.invoke("files:read", host, path),
  writeFile: (
    host: string | null,
    path: string,
    content: string,
    expectedMtimeMs?: number,
  ): Promise<DaemonResult<FileContent>> => ipcRenderer.invoke("files:write", host, path, content, expectedMtimeMs),

  // Live PTY streaming: openTerminalStream tells main to attach the WS to the
  // daemon (idempotent — safe to call again on remount); attachTerminal wires
  // this renderer up to receive the resulting data/exit events. contextBridge
  // can't pass raw sockets/emitters, so this wraps ipcRenderer.on/removeListener
  // filtered by session id instead of exposing ipcRenderer directly.
  openTerminalStream: (id: number): Promise<void> => ipcRenderer.invoke("terminal:open", id),
  closeTerminalStream: (id: number): Promise<void> => ipcRenderer.invoke("terminal:close", id),
  writeTerminal: (id: number, data: string): Promise<void> => ipcRenderer.invoke("terminal:write", id, data),
  resizeTerminal: (id: number, cols: number, rows: number): Promise<void> =>
    ipcRenderer.invoke("terminal:resize", id, cols, rows),
  listGalleries: (campaignId: number): Promise<DaemonResult<Gallery[]>> =>
    ipcRenderer.invoke("galleries:list", campaignId),
  // Served by main's protocol handler, since the page itself can't reach the daemon.
  galleryImageUrl: (slug: string, name: string, sha256: string): string =>
    `besiege-gallery://image/${slug}/${name}?sha256=${sha256}`,

  openExternal: (url: string): Promise<void> => ipcRenderer.invoke("shell:open-external", url),

  minimizeWindow: (): Promise<void> => ipcRenderer.invoke("window:minimize"),
  toggleMaximizeWindow: (): Promise<void> => ipcRenderer.invoke("window:toggle-maximize"),
  closeWindow: (): Promise<void> => ipcRenderer.invoke("window:close"),
  isWindowMaximized: (): Promise<boolean> => ipcRenderer.invoke("window:is-maximized"),
  zoomIn: (): Promise<void> => ipcRenderer.invoke("window:zoom-in"),
  zoomOut: (): Promise<void> => ipcRenderer.invoke("window:zoom-out"),
  zoomReset: (): Promise<void> => ipcRenderer.invoke("window:zoom-reset"),
  onWindowMaximizeChanged: (onChange: (maximized: boolean) => void): (() => void) => {
    const handler = (_event: unknown, maximized: boolean) => onChange(maximized);
    ipcRenderer.on("window:maximize-changed", handler);
    return () => ipcRenderer.removeListener("window:maximize-changed", handler);
  },

  attachTerminal: (
    id: number,
    onData: (chunk: string) => void,
    onExit: (exitCode: number | null) => void,
  ): (() => void) => {
    const dataHandler = (_event: unknown, msg: { id: number; chunk: string }) => {
      if (msg.id === id) onData(msg.chunk);
    };
    const exitHandler = (_event: unknown, msg: { id: number; exitCode: number | null }) => {
      if (msg.id === id) onExit(msg.exitCode);
    };
    ipcRenderer.on("terminal:data", dataHandler);
    ipcRenderer.on("terminal:exit", exitHandler);
    return () => {
      ipcRenderer.removeListener("terminal:data", dataHandler);
      ipcRenderer.removeListener("terminal:exit", exitHandler);
    };
  },
};

contextBridge.exposeInMainWorld("api", api);

export type Api = typeof api;

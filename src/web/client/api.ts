/* Typed wrappers for the /console/* JSON endpoints. The payloads are trusted
   (first-party server) and typed by hand in types.ts — no runtime validation
   in the browser bundle. */

import { get, post, upload } from "./dom.js";
import type {
  Catalog, DeviceOptions, DeviceSyncResult, DreamRunRecord, DreamSettings, DreamStatusResponse, EnrollResponse,
  FetchModelsResponse, FsListResponse, FsRootsResponse, HistoryPage, MessageAttachment, MessageBody, MessageReceipt,
  ModelContextWindow, ModelProtocol, ModelRoutingConfig, ModelsOverviewResponse, OutputsResponse, Overview, ProxyOpenResponse,
  PluginRegistryChoice, PluginSource, PublicModelProvider, SessionGoal, SessionListResult, SessionReadResult, TaskDetail, TaskListResponse, TestModelResponse,
} from "./types.js";

export const HISTORY_PAGE = 100;

export function fetchOverview(): Promise<Overview> {
  return get<Overview>("/console");
}

export function fetchFsRoots(workerId: string): Promise<FsRootsResponse> {
  return get<FsRootsResponse>(`/console/fs/${encodeURIComponent(workerId)}`);
}

/** One directory, or with `query` the matching files below it. */
export function fetchFsList(workerId: string, dirPath: string, query?: string): Promise<FsListResponse> {
  const params = new URLSearchParams({ path: dirPath });
  if (query) params.set("q", query);
  return get<FsListResponse>(`/console/fs/${encodeURIComponent(workerId)}?${params.toString()}`);
}

export function fetchOutputs(): Promise<OutputsResponse> {
  return get<OutputsResponse>("/console/outputs");
}

export function postOpenProxy(workerId: string, port: number, path = "/"): Promise<ProxyOpenResponse> {
  return post<ProxyOpenResponse>("/console/proxy/open", { workerId, port, path });
}

export function fetchHistory(query: string): Promise<HistoryPage> {
  return get<HistoryPage>(`/console/history?limit=${HISTORY_PAGE}${query}`);
}

export function fetchTasks(query: string): Promise<TaskListResponse> {
  return get<TaskListResponse>("/console/tasks" + query);
}

export function fetchTaskDetail(taskId: string): Promise<TaskDetail> {
  return get<TaskDetail>(`/console/tasks/${encodeURIComponent(taskId)}`);
}

export function postMessage(body: MessageBody): Promise<MessageReceipt> {
  return post<MessageReceipt>("/console/messages", body);
}

/** Upload one file into the main agent's workspace; the id goes into a message's attachments. */
export function uploadAttachment(file: File): Promise<MessageAttachment> {
  return upload<MessageAttachment>(`/console/uploads?name=${encodeURIComponent(file.name || "file")}`, file);
}

export function postInterruptAgent(): Promise<{ interrupted: boolean }> {
  return post<{ interrupted: boolean }>("/console/agent/interrupt", {});
}

export function postRenameDevice(workerId: string, name: string): Promise<{ workerId: string; displayName: string | null }> {
  return post(`/console/devices/${encodeURIComponent(workerId)}/rename`, { name });
}

export function postRenameProject(
  workerId: string,
  path: string,
  name: string,
): Promise<{ workerId: string; path: string; displayName: string | null }> {
  return post("/console/projects/rename", { workerId, path, name });
}

export function postTaskAction(taskId: string, action: "cancel" | "archive" | "unarchive"): Promise<unknown> {
  return post(`/console/tasks/${encodeURIComponent(taskId)}/${action}`, {});
}

export function fetchCatalog(): Promise<Catalog> {
  return get<Catalog>("/console/catalog");
}

export function postProviderAgent(workerId: string, providerId: string, agentId: string, enabled: boolean): Promise<void> {
  return post(`/console/plugins/${encodeURIComponent(workerId)}/install`, { providerId, agentId, enabled });
}

export interface PluginHeldBack {
  latestVersion: string;
  minWorkerVersion?: string;
  apiVersion?: number;
}

/** Install a plugin from the Worker's active registry; the device downloads and verifies it. */
export function postInstallPlugin(workerId: string, spec: string): Promise<{ pluginId: string; source?: PluginSource; unchanged?: boolean; heldBack?: PluginHeldBack }> {
  return post(`/console/plugins/${encodeURIComponent(workerId)}/install`, { spec });
}

export function postUpdatePlugin(workerId: string, pluginId: string): Promise<{ pluginId: string; source?: PluginSource; unchanged?: boolean; heldBack?: PluginHeldBack }> {
  return post(`/console/plugins/${encodeURIComponent(workerId)}/${encodeURIComponent(pluginId)}/update`, {});
}

export function postPluginRegistry(workerId: string, source: PluginRegistryChoice): Promise<{ workerId: string; registry: PluginRegistryChoice }> {
  return post(`/console/plugins/${encodeURIComponent(workerId)}/registry`, { source });
}

export function postUninstallPlugin(workerId: string, pluginId: string): Promise<{ pluginId: string }> {
  return post(`/console/plugins/${encodeURIComponent(workerId)}/${encodeURIComponent(pluginId)}/uninstall`, {});
}

export function postPluginAction(workerId: string, pluginId: string, action: "enable" | "disable"): Promise<unknown> {
  return post(`/console/plugins/${encodeURIComponent(workerId)}/${encodeURIComponent(pluginId)}/${action}`, {});
}

export function fetchSessions(params: URLSearchParams): Promise<SessionListResult> {
  return get<SessionListResult>(`/console/catalog/sessions?${params}`);
}

export function fetchSessionExcerpt(sessionId: string, params: URLSearchParams): Promise<SessionReadResult> {
  return get<SessionReadResult>(`/console/catalog/sessions/${encodeURIComponent(sessionId)}?${params}`);
}

export function fetchSessionGoal(sessionId: string, params: URLSearchParams): Promise<{ goal: SessionGoal | null }> {
  return get(`/console/catalog/sessions/${encodeURIComponent(sessionId)}/goal?${params}`);
}

export function postSessionAppend(sessionId: string, body: { workerId: string; workspace: string; pluginId: string; requestId: string; text: string }): Promise<{ taskId: string }> {
  return post(`/console/catalog/sessions/${encodeURIComponent(sessionId)}/append`, body);
}

export function postEnrollDevice(body: { deviceName: string } & DeviceOptions): Promise<EnrollResponse> {
  return post<EnrollResponse>("/console/devices/enroll", body);
}

/** Rebuild the device index; with a selection, only from those sessions. */
/** (Re)build one project's summary, or every project's without a workspace. */
export function postRefreshSummaries(workerId: string, workspace?: string): Promise<{ queued: string[] }> {
  return post(`/console/devices/${encodeURIComponent(workerId)}/summaries/refresh`, workspace ? { workspace } : {});
}

export function postSessionSync(workerId: string): Promise<DeviceSyncResult> {
  return post<DeviceSyncResult>(`/console/devices/${encodeURIComponent(workerId)}/sessions/sync`, {});
}

export function postSyncSettings(workerId: string, settings: { autoSync?: boolean; indexNewProjects?: boolean }): Promise<unknown> {
  return post(`/console/devices/${encodeURIComponent(workerId)}/sessions/settings`, settings);
}

export function postWorkerCheck(workerId: string): Promise<unknown> {
  return post(`/console/devices/${encodeURIComponent(workerId)}/worker/check`, {});
}

export function postWorkerUpdateSettings(workerId: string, settings: { autoCheck: boolean }): Promise<unknown> {
  return post(`/console/devices/${encodeURIComponent(workerId)}/worker/settings`, settings);
}

export function postWorkerUpdate(workerId: string): Promise<{ version: string; restarting: boolean }> {
  return post(`/console/devices/${encodeURIComponent(workerId)}/worker/update`, {});
}

export function postDeviceNote(workerId: string, note: string): Promise<unknown> {
  return post(`/console/devices/${encodeURIComponent(workerId)}/note`, { note });
}

export function postDeleteDevice(workerId: string): Promise<{ workerId: string; deleted: boolean }> {
  return post(`/console/devices/${encodeURIComponent(workerId)}/delete`, {});
}

export function fetchDreamStatus(): Promise<DreamStatusResponse> {
  return get<DreamStatusResponse>("/console/dream");
}

export function postDreamSettings(patch: Partial<DreamSettings>): Promise<{ settings: DreamSettings }> {
  return post<{ settings: DreamSettings }>("/console/dream/settings", patch);
}

export function postDreamRun(): Promise<{ run: DreamRunRecord }> {
  return post<{ run: DreamRunRecord }>("/console/dream/run", {});
}

export function postDreamRollback(runId: string): Promise<{ run: DreamRunRecord }> {
  return post<{ run: DreamRunRecord }>(`/console/dream/runs/${encodeURIComponent(runId)}/rollback`, {});
}

export function fetchModelsConfig(): Promise<ModelsOverviewResponse> {
  return get<ModelsOverviewResponse>("/console/models");
}

export function postSaveModelProvider(body: {
  id?: string;
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  apiKey?: string;
  models?: string[];
  defaultModel?: string;
  detectedContextWindows?: ModelContextWindow[];
  contextWindowOverrides?: ModelContextWindow[];
  detectContextWindows?: boolean;
}): Promise<{ provider: PublicModelProvider; providers: PublicModelProvider[]; routing: ModelRoutingConfig }> {
  return post("/console/models/providers", body);
}

export function postDeleteModelProvider(id: string): Promise<{ deleted: boolean; providers: PublicModelProvider[]; routing: ModelRoutingConfig }> {
  return post(`/console/models/providers/${encodeURIComponent(id)}/delete`, {});
}

export function postModelRouting(routing: ModelRoutingConfig): Promise<{ routing: ModelRoutingConfig }> {
  return post("/console/models/routing", routing);
}

export function postCompactionThreshold(thresholdPercent: number | null): Promise<{ thresholdPercent: number | null }> {
  return post("/console/models/compaction", { thresholdPercent });
}

export function postFetchProviderModels(body: {
  providerId?: string;
  protocol?: ModelProtocol;
  baseUrl?: string;
  apiKey?: string;
  save?: boolean;
}): Promise<FetchModelsResponse> {
  return post<FetchModelsResponse>("/console/models/fetch-models", body);
}

export function postTestModel(body: {
  providerId?: string;
  protocol?: ModelProtocol;
  baseUrl?: string;
  apiKey?: string;
  modelId?: string;
}): Promise<TestModelResponse> {
  return post<TestModelResponse>("/console/models/test", body);
}

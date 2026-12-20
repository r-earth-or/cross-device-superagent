/* Shared mutable workbench state. Feature modules read and write this object;
   refresh.ts schedules the re-fetching that keeps it current. */

import type {
  Catalog, HistoryMessage, Overview, OverviewTask, TaskDetail, TaskListEntry,
} from "./types.js";

export type View = "dialogue" | "tasks" | "devices" | "settings";

export interface DrawerState {
  taskId: string;
  /** Last known list/overview row, used while the detail loads. */
  task: TaskListEntry | OverviewTask | null;
  detail: TaskDetail | null;
}

export interface SessionsState {
  workerId: string;
  pluginId: string;
  workspace: string;
  label: string;
}

export interface ExcerptState {
  sessionId: string;
  pluginId: string;
  appendRequest?: { requestId: string; text: string };
  appendTaskId?: string;
  text: string;
  nextOffsetBytes: number | null;
  showingTail: boolean;
  loading: boolean;
  sourceFormat?: string;
  truncated?: boolean;
}

export interface PendingSend {
  requestId: string;
  text: string;
  /** Upload ids the retained send carried. */
  attachments: string[];
}

export interface WorkbenchState {
  view: View;
  overview: Overview | null;
  tasks: TaskListEntry[];
  filters: { status: string; archived: string; q: string };
  messages: HistoryMessage[];
  historyLoaded: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  catalog: Catalog | null;
  drawer: DrawerState | null;
  sessions: SessionsState | null;
  excerpt: ExcerptState | null;
  /** Retained requestId/text/target of a send interrupted by a network error,
      so a retry is deduplicated server-side. */
  pendingSend: PendingSend | null;
  sendingMessage: boolean;
}

export const state: WorkbenchState = {
  view: "dialogue",
  overview: null,
  tasks: [],
  filters: { status: "", archived: "false", q: "" },
  messages: [],
  historyLoaded: false,
  hasOlder: false,
  loadingOlder: false,
  catalog: null,
  drawer: null,
  sessions: null,
  excerpt: null,
  pendingSend: null,
  sendingMessage: false,
};

import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { z } from "zod";
import {
  CONSOLE_HEARTBEAT_MS, consoleOverviewSchema, consoleHistoryPageSchema, consoleMessageSchema,
  type ConsoleHistoryMessage, type ConsoleHistoryPage, type ConsoleMessage, type ConsoleOverview,
} from "../protocol/console.js";
import { uuidSchema } from "../protocol/index.js";
import { CenterError, request } from "../shared/http.js";

export interface ConsoleState {
  snapshot: ConsoleOverview | null;
  messages: ConsoleHistoryMessage[];
  focus: string | null;
  connection: "connecting" | "online" | "offline" | "unauthorized";
  notice: string | null;
  pending: number;
  hasOlder: boolean;
  failedDrafts: string[];
}

interface QueuedInput {
  body: ConsoleMessage;
}

// The receipt taskId is a client-sequencing hint, present only when the
// message itself carried a task hint. Routing is asynchronous, so the receipt
// never carries a created task id.
const receiptSchema = z.object({ taskId: z.string().optional(), requestId: uuidSchema, duplicate: z.boolean() });
const detailSchema = z.object({ reports: z.array(z.object({
  bindingId: uuidSchema, kind: z.string(), receivedAt: z.string(), body: z.object({ text: z.string() }),
})) });

function mergeMessages(current: ConsoleHistoryMessage[], incoming: ConsoleHistoryMessage[]) {
  const bySequence = new Map(current.map(entry => [entry.sequence, entry]));
  for (const entry of incoming) bySequence.set(entry.sequence, entry);
  return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
}

export class ConsoleClient {
  readonly state: ConsoleState = {
    snapshot: null, messages: [], focus: null, connection: "connecting",
    notice: null, pending: 0, hasOlder: false, failedDrafts: [],
  };
  private readonly listeners = new Set<() => void>();
  private readonly outbox: QueuedInput[] = [];
  private readonly lifetime = new AbortController();
  private readonly socketUrl: string;
  private socket?: WebSocket;
  private retry?: NodeJS.Timeout;
  private ready = false;
  private previouslyOnline = false;
  private backoff = 250;
  private refreshing = false;
  private dirty = false;
  private sending = false;
  private loadingOlder = false;
  private historyLoaded = false;

  constructor(private readonly config: { baseUrl: string; token: string }, private readonly source = "pi-tui-" + randomUUID().slice(0, 8)) {
    const address = new URL(config.baseUrl);
    if (!["http:", "https:"].includes(address.protocol) || address.username || address.password || address.hash || address.search) {
      throw new Error("SUPERAGENT_URL 需要 HTTP 或 HTTPS 中心地址");
    }
    address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
    address.pathname = address.pathname.replace(/\/+$/, "") + "/console/events";
    this.socketUrl = address.href;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  start(): void {
    if (this.socket || this.lifetime.signal.aborted || this.state.connection === "unauthorized") return;
    const ws = new WebSocket(this.socketUrl, {
      headers: { authorization: "Bearer " + this.config.token }, handshakeTimeout: 8_000, maxPayload: 512 * 1024,
    });
    this.socket = ws;
    // A sleeping or roaming terminal can lose a TCP path without receiving close.
    let heartbeat: NodeJS.Timeout | undefined;
    ws.on("open", () => {
      heartbeat = setTimeout(() => ws.terminate(), 3 * CONSOLE_HEARTBEAT_MS).unref();
    });
    ws.on("ping", () => heartbeat?.refresh());
    ws.on("unexpected-response", (_req, response) => {
      response.resume();
      if (response.statusCode === 401 || response.statusCode === 403) this.deny();
      ws.terminate();
    });
    ws.on("error", () => { /* close handles reconnect and preserves the outbox */ });
    ws.on("message", (raw, binary) => {
      if (this.socket !== ws || binary) return;
      let message: { type?: string };
      try { message = JSON.parse(raw.toString()); } catch { ws.terminate(); return; }
      if (message?.type === "ready") this.ready = true;
      if (this.ready && (message?.type === "ready" || message?.type === "invalidate")) this.invalidate();
    });
    ws.on("close", () => {
      clearTimeout(heartbeat);
      if (this.socket !== ws) return;
      this.socket = undefined;
      this.ready = false;
      if (this.lifetime.signal.aborted || this.state.connection === "unauthorized") return;
      this.state.connection = "offline";
      this.state.notice = "连接中断，重连后补齐对话并发送暂存的输入";
      this.emit();
      this.retry = setTimeout(() => this.start(), this.backoff);
      this.backoff = Math.min(8_000, this.backoff * 2);
    });
  }

  stop(): void {
    this.lifetime.abort();
    clearTimeout(this.retry);
    this.ready = false;
    this.socket?.terminate();
    this.listeners.clear();
  }

  private deny(): void {
    this.ready = false;
    this.state.connection = "unauthorized";
    this.state.notice = "中心拒绝了终端凭据，请检查 SUPERAGENT_CLI_TOKEN";
    this.emit();
    this.socket?.terminate();
  }

  private transportError(error: unknown): void {
    if (this.lifetime.signal.aborted) return;
    this.ready = false;
    if (error instanceof CenterError && [401, 403].includes(error.status)) this.deny();
    else this.socket?.terminate();
  }

  private async get(path: string): Promise<unknown> {
    return (await request(this.config, "GET", path, undefined, this.lifetime.signal)).json;
  }

  private async history(cursor?: { before: number } | { after: number }): Promise<ConsoleHistoryPage> {
    const params = new URLSearchParams({ limit: "50" });
    if (cursor) for (const [key, sequence] of Object.entries(cursor)) params.set(key, String(sequence));
    return consoleHistoryPageSchema.parse(await this.get("/console/history?" + params));
  }

  private invalidate(): void {
    this.dirty = true;
    if (this.ready && !this.refreshing) void this.refresh();
  }

  private async refresh(): Promise<void> {
    this.refreshing = true;
    try {
      while (this.dirty && this.ready && !this.lifetime.signal.aborted) {
        this.dirty = false;
        const ws = this.socket;
        const catchUp = this.historyLoaded;
        let cursor = this.state.messages.at(-1)?.sequence ?? 0;
        const [overviewJson, first] = await Promise.all([
          this.get("/console"), this.history(catchUp ? { after: cursor } : undefined),
        ]);
        if (ws !== this.socket || !this.ready) continue;
        const snapshot = consoleOverviewSchema.parse(overviewJson);
        let page = first;
        const received = [...first.messages];
        // 'after' returns the oldest missing page first. Drain every page
        // before reconnecting the outbox, so the screen reflects missed replies.
        while (catchUp && page.hasMore) {
          const last = page.messages.at(-1)?.sequence ?? 0;
          if (last <= cursor) throw new Error("中心历史游标未前进");
          cursor = last;
          page = await this.history({ after: cursor });
          received.push(...page.messages);
          if (ws !== this.socket || !this.ready) break;
        }
        if (ws !== this.socket || !this.ready || this.lifetime.signal.aborted) continue;
        this.state.snapshot = snapshot;
        this.state.messages = mergeMessages(this.state.messages, received);
        if (!catchUp) this.state.hasOlder = first.hasMore;
        this.historyLoaded = true;
        if (this.state.connection !== "online") {
          this.state.notice = this.previouslyOnline ? `已重连，已补齐 ${received.length} 条消息` : null;
        }
        this.state.connection = "online";
        this.previouslyOnline = true;
        this.backoff = 250;
        this.emit();
        void this.flush();
      }
    } catch (error) {
      this.transportError(error);
    } finally {
      this.refreshing = false;
      if (this.dirty && this.ready && !this.lifetime.signal.aborted) this.invalidate();
    }
  }

  setFocus(taskId: string | null): void {
    if (this.state.focus === taskId) return;
    // Focus routes this window's next input. Every window reads the same main conversation.
    this.state.focus = taskId;
    this.emit();
  }

  async loadOlder(): Promise<void> {
    const oldest = this.state.messages[0];
    if (!oldest || !this.state.hasOlder || !this.ready || this.loadingOlder) return;
    this.loadingOlder = true;
    try {
      const page = await this.history({ before: oldest.sequence });
      if (this.lifetime.signal.aborted) return;
      this.state.messages = mergeMessages(this.state.messages, page.messages);
      this.state.hasOlder = page.hasMore;
      this.emit();
    } catch (error) {
      this.transportError(error);
    } finally {
      this.loadingOlder = false;
    }
  }

  submit(text: string, options: { taskId?: string; questionId?: string; newTask?: true } = {}): void {
    if (this.state.connection === "unauthorized") throw new Error("终端凭据被拒绝");
    // Focus and /new are target hints for the router, nothing more: the
    // receipt no longer carries a created task id, so input cannot be chained
    // onto it. A /new message drops the focus hint; other input carries the
    // focused task as a hint and the router decides what it means.
    const focused = this.state.focus || undefined;
    const taskId = options.newTask ? undefined : options.taskId ?? focused;
    const parsed = consoleMessageSchema.safeParse({ text, ...options, taskId, source: this.source, requestId: randomUUID() });
    if (!parsed.success) throw new Error("输入内容或答复目标无效，请检查长度及选中的问题");
    this.outbox.push({ body: parsed.data });
    if (options.newTask) this.setFocus(null);
    this.state.pending = this.outbox.length;
    this.emit();
    void this.flush();
  }

  private async flush(): Promise<void> {
    if (this.sending || !this.ready || this.state.connection !== "online") return;
    this.sending = true;
    try {
      while (this.outbox.length && this.ready && this.state.connection === "online" && !this.lifetime.signal.aborted) {
        const head = this.outbox[0];
        try {
          const response = await request(this.config, "POST", "/console/messages", head.body, this.lifetime.signal);
          const receipt = receiptSchema.parse(response.json);
          if (receipt.requestId !== head.body.requestId) throw new Error("中心回执与输入不匹配");
          this.outbox.shift();
          this.invalidate();
        } catch (error) {
          if (!(error instanceof CenterError) || error.status < 400 || error.status >= 500 || [401, 403, 408, 429].includes(error.status)) {
            this.transportError(error);
            break;
          }
          // A refused question may have been answered on another terminal.
          this.state.failedDrafts.push(head.body.text);
          this.outbox.shift();
          this.state.notice = `未发送，草稿已保留 · ${error.message}`;
          this.invalidate();
        }
        this.state.pending = this.outbox.length;
        this.emit();
      }
    } finally {
      this.sending = false;
    }
  }

  takeFailedDraft(): string | undefined {
    const text = this.state.failedDrafts.shift();
    if (text !== undefined) this.emit();
    return text;
  }

  async reports(taskId: string, bindingId: string): Promise<{ kind: string; text: string; receivedAt: string }[]> {
    const session = this.state.snapshot?.tasks.find(task => task.taskId === taskId)?.sessions
      .find(session => session.bindingId === bindingId);
    const bindings = new Set(session?.bindingIds ?? [bindingId]);
    const detail = detailSchema.parse(await this.get("/tasks/" + encodeURIComponent(taskId)));
    return detail.reports.filter(row => bindings.has(row.bindingId))
      .sort((left, right) => right.receivedAt.localeCompare(left.receivedAt))
      .map(row => ({ kind: row.kind, text: row.body.text, receivedAt: row.receivedAt }));
  }
}

import {
  Editor, isKeyRelease, matchesKey, ProcessTerminal, ScrollView, truncateToWidth, TuiAltScreen, visibleWidth, VStack,
  type Component, type Terminal, type TuiInputListenerResult,
} from "@earendil-works/pi-tui";
import type { ConsoleClient } from "./console-client.js";
import { cleanConsoleInput, wrapConsoleText } from "./console-format.js";

type Snapshot = NonNullable<ConsoleClient["state"]["snapshot"]>;
type Task = Snapshot["tasks"][number];
type Session = Task["sessions"][number];
type Report = Awaited<ReturnType<ConsoleClient["reports"]>>[number];
type Panel = "tasks" | "workers" | "reports";

function label(id: string): string {
  return id.slice(0, 8);
}

function questionLabel(id: string): string {
  return label(id.split(":").at(-1) ?? id);
}

function statusText(value: string): string {
  return ({
    completed: "已完成", failed: "失败", failed_dispatch: "派工失败",
    cancelled: "已取消", waiting: "等待澄清",
    started: "执行中", running: "运行中", planning: "规划中", submitted: "已提交",
    execution_unknown: "待核对", planning_failed: "规划失败",
  } as Record<string, string>)[value] ?? value;
}

const activeStates = new Set([
  "submitted", "planning", "running", "waiting", "started", "execution_unknown",
]);
const identityStyle = (value: string) => value;
const editorTheme = {
  borderColor: identityStyle,
  selectList: {
    selectedPrefix: identityStyle, selectedText: identityStyle, description: identityStyle,
    scrollInfo: identityStyle, noMatch: identityStyle,
  },
};

function component(render: (width: number) => string[]): Component {
  return { render, invalidate() {} };
}

class ConsoleEditor extends Editor {
  // Pi Editor expands literal tabs. Store one printable internal cell per tab
  // so editing, cursor movement and undo still work and submission is lossless.
  private encode(text: string): string {
    return text.replace(/[\t\u{f0000}\u{f0001}]/gu, value =>
      value === "\t" ? "\u{f0000}" : "\u{f0001}" + value);
  }

  override insertTextAtCursor(text: string): void {
    super.insertTextAtCursor(this.encode(text));
  }

  override setText(text: string): void {
    super.setText(this.encode(text));
  }

  override getExpandedText(): string {
    return super.getExpandedText().replace(/\u{f0001}([\u{f0000}\u{f0001}])|\u{f0000}/gu,
      (_, escaped: string | undefined) => escaped ?? "\t");
  }

  override get capturesViewportInput(): boolean {
    return true;
  }

  override render(width: number): string[] {
    return super.render(width).map(line => {
      const displayed = line.replaceAll("\u{f0000}", "⇥").replaceAll("\u{f0001}", "·");
      return visibleWidth(displayed) > width ? truncateToWidth(displayed, width, "") : displayed;
    });
  }
}

class ConsoleHistory extends ScrollView {
  private nextScrollTop: number | undefined;
  onReachTop?: () => void;

  preserveAfterPrepend(lines: number): void {
    if (!this.isFollowingEnd) this.nextScrollTop = this.scrollTop + lines;
  }

  override scrollBy(lines: number): number {
    const remaining = super.scrollBy(lines);
    if (lines < 0 && this.scrollTop === 0) this.onReachTop?.();
    return remaining;
  }

  override updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): void {
    super.updateLayout(contentHeight, viewportHeight, requestRender);
    if (this.nextScrollTop !== undefined) {
      const top = this.nextScrollTop;
      this.nextScrollTop = undefined;
      this.scrollTo(top, { disableFollow: true });
    }
  }
}

type TaskRow = { key: string; task: Task; session?: Session };

export class ConsoleView {
  readonly tui: TuiAltScreen;
  readonly editor: Editor;
  private readonly history: ConsoleHistory;
  private readonly questionView: ScrollView;
  private unsubscribe?: () => void;
  private panel: Panel | undefined;
  private replyId: string | undefined;
  private selectedKey: string | undefined;
  private readonly expanded = new Map<string, boolean>();
  private selectedSession: TaskRow | undefined;
  private recentReports: Report[] | undefined;
  private detailsOffset = 0;
  private fetchingHistory = false;
  private restoringDraft = false;
  private notice: string | undefined;
  private exitRequested = false;
  private closed = false;

  constructor(private readonly client: ConsoleClient, terminal: Terminal, private readonly quit: () => void) {
    this.tui = new TuiAltScreen(terminal, true, undefined, { mouse: true, copyOnSelect: false });
    this.editor = new ConsoleEditor(this.tui, editorTheme, { paddingX: 0 });
    this.editor.disableSubmit = true;
    this.history = new ConsoleHistory(component(width => this.historyLines(width)), {
      primary: true, follow: "end", scrollbar: "hidden",
    });
    this.history.onReachTop = () => { void this.loadOlder(); };
    this.questionView = new ScrollView(component(width => this.questionLines(width)), {
      scrollbar: "hidden", overscroll: "contain",
    });
    this.tui.setLayoutRoot(new VStack([
      { component: component(width => this.header(width)), shrink: 0 },
      { component: this.history, grow: 1, basis: 0, visible: () => !this.panel },
      { component: component(width => this.renderPanel(width)), grow: 1, basis: 0, visible: () => !!this.panel },
      { component: this.questionView, maxSize: 7, shrink: 1, visible: () => !!this.replyId && !this.panel },
      { component: component(width => this.prompt(width)), shrink: 1 },
      { component: this.editor, shrink: 0 },
    ]));
    this.tui.setFocus(this.editor);
    this.tui.addInputListener(data => this.input(data));
  }

  start(): void {
    this.unsubscribe = this.client.subscribe(() => {
      if (!this.panel && !this.replyId && !this.exitRequested && !this.editor.getExpandedText()) this.restoreFailedDraft();
      this.tui.requestRender();
    });
    if (!this.editor.getExpandedText()) this.restoreFailedDraft();
    this.tui.start();
  }

  stop(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.tui.stop();
  }

  private get snapshot(): Snapshot | null {
    return this.client.state.snapshot;
  }

  private header(width: number): string[] {
    const { connection, pending } = this.client.state;
    const counts = this.snapshot?.counts;
    const label = {
      connecting: "正在连接中心 Pi…",
      online: this.snapshot?.agent.ready ? "已连接中心 Pi · 会话 #主" : "中心已连接 · Pi 尚未就绪",
      offline: "重连中…",
      unauthorized: "中心鉴权失败",
    }[connection];
    const status = `在线 Worker ${counts?.onlineWorkers ?? 0} · 运行中 ${counts?.runningTasks ?? 0} · 待答 ${counts?.pendingQuestions ?? 0}`;
    const lines = [label, status];
    if (pending) lines.push(`待发送 ${pending}`);
    if (this.client.state.failedDrafts.length) lines.push(`未送达草稿 ${this.client.state.failedDrafts.length} · /draft 恢复`);
    if (this.client.state.notice) lines.push(this.client.state.notice);
    if (this.notice) lines.push(this.notice);
    return wrapConsoleText(lines.join("\n"), width).slice(0, Math.max(2, Math.floor(this.tui.terminal.rows / 3)));
  }

  private messageLines(message: ConsoleClient["state"]["messages"][number], width: number): string[] {
    const author = message.role === "assistant" ? "中心 Pi" : "用户";
    const source = message.role === "user" && message.source ? ` · 来自 ${message.source}` : "";
    return wrapConsoleText(`${author}${source}\n${message.text}\n`, width);
  }

  private historyLines(width: number): string[] {
    const { messages } = this.client.state;
    if (!messages.length) return wrapConsoleText("输入与主 Pi 对话 · Ctrl+T 任务 · Ctrl+R 待答 · /workers", width);
    return messages.flatMap(message => this.messageLines(message, width));
  }

  private async loadOlder(): Promise<void> {
    if (this.fetchingHistory || !this.client.state.hasOlder) return;
    this.fetchingHistory = true;
    const anchor = this.client.state.messages[0]?.sequence;
    try {
      await this.client.loadOlder();
      if (this.closed) return;
      const older = this.client.state.messages;
      const anchorIndex = anchor !== undefined ? older.findIndex(message => message.sequence === anchor) : -1;
      if (anchorIndex > 0) {
        const width = this.tui.terminal.columns;
        this.history.preserveAfterPrepend(
          older.slice(0, anchorIndex).reduce((sum, message) => sum + this.messageLines(message, width).length, 0),
        );
      }
      this.tui.requestRender();
    } catch {
      this.setNotice("暂时无法加载更早的会话记录。");
    } finally {
      this.fetchingHistory = false;
    }
  }

  private prompt(width: number): string[] {
    if (this.panel) return [];
    const taskId = this.client.state.focus;
    const tip = this.replyId
      ? `答复 Q${questionLabel(this.replyId)} ›`
      : taskId ? `[T${label(taskId)}] ›` : "›";
    return wrapConsoleText(tip, width);
  }

  private questionLines(width: number): string[] {
    const question = this.snapshot?.questions.find(entry => entry.id === this.replyId);
    if (!question) return wrapConsoleText("待答已变化，按 Esc 返回普通输入。", width);
    const lines = [question.text];
    if (question.options?.length) {
      lines.push(question.multiSelect ? "可多选（输入选项文本或编号答复）：" : "可选项：");
      for (const [index, option] of question.options.entries()) {
        lines.push(`${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}`);
      }
    }
    return wrapConsoleText(lines.join("\n"), width);
  }

  private taskIsExpanded(task: Task): boolean {
    return this.expanded.get(task.taskId) ?? activeStates.has(task.status);
  }

  private rows(): TaskRow[] {
    return (this.snapshot?.tasks ?? []).flatMap(task => [
      { key: task.taskId, task },
      ...(this.taskIsExpanded(task) ? task.sessions.map(session => ({ key: session.bindingId, task, session })) : []),
    ]);
  }

  private activeRow(rows: TaskRow[]): number {
    return Math.max(0, rows.findIndex(row => row.key === this.selectedKey));
  }

  private renderPanel(width: number): string[] {
    const height = Math.max(1, this.tui.terminal.rows - this.header(width).length - this.editor.render(width).length);
    if (this.panel === "tasks") {
      const rows = this.rows();
      const selected = this.activeRow(rows);
      const title = wrapConsoleText(width < 42 ? "任务" : "任务 · ↑↓ 选择 · ←→ 折叠/展开 · Enter 查看 · Esc 收起", width);
      if (!rows.length) return [...title, ...wrapConsoleText("暂无任务。", width)].slice(0, height);
      const formatted = rows.map((row, index) => {
        const prefix = index === selected ? "› " : "  ";
        const { task, session } = row;
        const text = session
          ? `  S${label(session.bindingId)} · ${session.hostname ?? session.workerId} · ${session.pluginId} · ${statusText(session.status)}`
          : `${this.taskIsExpanded(task) ? "▾" : "▸"} T${label(task.taskId)} ${task.text.split("\n")[0]} · ${statusText(task.status)}`;
        return wrapConsoleText(prefix + text, width);
      });
      const room = Math.max(1, height - title.length);
      const before = formatted.slice(0, selected).flat();
      const selectedLines = formatted[selected].slice(0, room);
      const near = Math.min(before.length, Math.max(0, room - selectedLines.length - 1));
      const after = formatted.slice(selected + 1).flat();
      const visible = [...before.slice(before.length - near), ...selectedLines, ...after].slice(0, room);
      return [...title, ...visible].slice(0, height);
    }

    let lines: string[];
    if (this.panel === "workers") {
      const allSessions = this.snapshot?.tasks.flatMap(task => task.sessions) ?? [];
      const workers = this.snapshot?.workers ?? [];
      lines = ["Worker · ↑↓ 滚动 · Esc 收起", ...workers.flatMap(worker => {
        const sessions = allSessions.filter(session =>
          session.workerId === worker.workerId && activeStates.has(session.status));
        return [
          `${worker.hostname} · ${worker.workerId} · ${worker.online ? "在线" : "离线"} · ${worker.plugins.map(plugin => plugin.id).join("、")}`,
          ...sessions.map(session => `  S${label(session.bindingId)} · ${session.pluginId} · ${session.harnessSessionRef}`),
        ];
      })];
      if (!workers.length) lines.push("暂无 Worker。");
    } else {
      const session = this.selectedSession?.session;
      lines = [
        "最近会话回报 · ↑↓ 滚动 · Esc 返回任务树",
        ...(session ? [
          `S${label(session.bindingId)} · ${session.hostname ?? session.workerId} · ${session.pluginId}`,
          `原生会话 ${session.harnessSessionRef}`,
        ] : []),
        ...(this.recentReports === undefined ? ["正在载入…"] : this.recentReports.length
          ? this.recentReports.flatMap(report => [`${report.receivedAt} · ${report.kind}`, report.text])
          : ["暂无回报。"]),
      ];
    }
    const wrapped = wrapConsoleText(lines.join("\n"), width);
    const offset = Math.min(this.detailsOffset, Math.max(0, wrapped.length - height));
    this.detailsOffset = offset;
    return wrapped.slice(offset, offset + height);
  }

  private setNotice(text?: string): void {
    this.notice = text;
    if (!this.closed) this.tui.requestRender();
  }

  private restoreFailedDraft(): boolean {
    if (this.restoringDraft || !this.client.state.failedDrafts.length) return false;
    this.restoringDraft = true;
    try {
      const draft = this.client.takeFailedDraft();
      if (draft === undefined) return false;
      this.editor.setText(draft);
      this.setNotice("已恢复未送达草稿。");
      return true;
    } finally {
      this.restoringDraft = false;
    }
  }

  private requestQuit(draft: string): void {
    const { pending, failedDrafts } = this.client.state;
    if (this.exitRequested || (!pending && !failedDrafts.length && !draft)) {
      this.quit();
      return;
    }
    this.exitRequested = true;
    this.setNotice("仍有未送达内容。再按 Ctrl+D 确认退出，或按 Esc 继续编辑。");
  }

  private openPanel(panel?: Panel): void {
    this.panel = panel;
    this.detailsOffset = 0;
    this.editor.focused = !panel;
    this.tui.requestRender();
  }

  private async showReports(row: TaskRow): Promise<void> {
    const session = row.session;
    if (!session) return;
    this.selectedSession = row;
    this.recentReports = undefined;
    this.openPanel("reports");
    try {
      const reports = await this.client.reports(row.task.taskId, session.bindingId);
      if (this.closed || this.selectedSession !== row) return;
      this.recentReports = reports;
    } catch {
      if (this.closed || this.selectedSession !== row) return;
      this.recentReports = [];
      this.setNotice("暂时无法读取该会话的回报。");
    }
    if (!this.closed) this.tui.requestRender();
  }

  private selectQuestion(): boolean {
    const question = this.snapshot?.questions.find(entry => !entry.replyPending);
    if (!question) {
      this.setNotice("当前没有可以答复的问题。");
      return false;
    }
    this.replyId = question.id;
    this.questionView.scrollToStart();
    this.setNotice();
    return true;
  }

  private send(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const [command, ...args] = trimmed.split(/\s+/);
    const argument = trimmed.slice(command.length).trimStart();
    try {
      if (this.replyId) {
        const question = this.snapshot?.questions.find(question => question.id === this.replyId && !question.replyPending);
        if (!question) {
          this.setNotice("该问题已不再待答，按 Esc 保留草稿并返回普通输入。");
          return false;
        }
        this.client.submit(text, { taskId: question.taskId, questionId: this.replyId });
        this.replyId = undefined;
      } else if (command === "/exit" || command === "/quit") {
        this.requestQuit("");
        return true;
      } else if (command === "/task") {
        if (args.length === 0) {
          this.client.setFocus(null);
        } else {
          const prefix = argument.replace(/^T/i, "").toLowerCase();
          const matches = this.snapshot?.tasks.filter(task => task.taskId.startsWith(prefix)) ?? [];
          if (matches.length !== 1) {
            this.setNotice(matches.length ? "任务编号不唯一，请输入更长的前缀。" : "找不到匹配的任务。");
            return false;
          }
          this.client.setFocus(matches[0].taskId);
        }
      } else if (command === "/new") {
        if (!argument.trim()) {
          this.setNotice("请输入新任务的描述。");
          return false;
        }
        this.client.submit(argument, { newTask: true });
      } else if (command === "/tasks") {
        this.openPanel(this.panel === "tasks" ? undefined : "tasks");
      } else if (command === "/workers") {
        this.openPanel("workers");
      } else if (command === "/reply") {
        this.selectQuestion();
        return true;
      } else {
        this.client.submit(text);
      }
      this.setNotice();
      return true;
    } catch (error) {
      this.setNotice(error instanceof Error ? error.message : "发送失败，草稿已保留。");
      return false;
    }
  }

  private input(data: string): TuiInputListenerResult {
    if (isKeyRelease(data)) return { consume: true };
    if (matchesKey(data, "ctrl+c") || matchesKey(data, "ctrl+d")) {
      this.requestQuit(this.editor.getExpandedText());
      return { consume: true };
    }
    if (this.exitRequested) {
      this.exitRequested = false;
      this.setNotice();
    }
    if (data.startsWith("\x1b[200~")) {
      // ProcessTerminal delivers a complete bracketed paste as one input event.
      // Using Editor insertion keeps whitespace and avoids the default submit trim.
      if (!this.panel && data.endsWith("\x1b[201~")) {
        const pasted = cleanConsoleInput(data.slice(6, -6));
        this.editor.insertTextAtCursor(pasted);
        this.tui.requestRender();
      }
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+t")) {
      this.openPanel(this.panel === "tasks" ? undefined : "tasks");
      return { consume: true };
    }
    if (matchesKey(data, "escape")) {
      if (this.panel) this.openPanel(this.panel === "reports" ? "tasks" : undefined);
      else if (this.replyId) {
        this.replyId = undefined;
        this.setNotice();
      }
      return { consume: true };
    }
    if (this.panel) {
      this.panelInput(data);
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+r")) {
      this.selectQuestion();
      return { consume: true };
    }
    if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
      const direction = matchesKey(data, "pageUp") ? -1 : 1;
      const target = this.replyId ? this.questionView : this.history;
      target.scrollBy(direction * Math.max(1, target.viewportHeight - 1));
      this.tui.requestRender();
      return { consume: true };
    }
    if (matchesKey(data, "shift+enter") || matchesKey(data, "alt+enter") ||
        data === "\x1b\r" || data === "\x1b[13;2~" || data === "\n") {
      this.editor.insertTextAtCursor("\n");
      this.tui.requestRender();
      return { consume: true };
    }
    if (data === "\t") {
      this.editor.insertTextAtCursor("\t");
      this.tui.requestRender();
      return { consume: true };
    }
    if (matchesKey(data, "enter")) {
      const text = this.editor.getExpandedText();
      if (!this.replyId && text.trim() === "/draft") {
        if (!this.restoreFailedDraft()) {
          this.editor.setText("");
          this.setNotice("当前没有未送达草稿。");
        }
      } else if (this.send(text)) {
        this.editor.setText("");
        if (!this.panel && !this.replyId && !this.exitRequested) this.restoreFailedDraft();
      }
      this.tui.requestRender();
      return { consume: true };
    }
  }

  private panelInput(data: string): void {
    const up = matchesKey(data, "up") || matchesKey(data, "pageUp");
    const down = matchesKey(data, "down") || matchesKey(data, "pageDown");
    if (this.panel !== "tasks") {
      if (up || down) {
        const step = matchesKey(data, "pageUp") || matchesKey(data, "pageDown") ? 5 : 1;
        this.detailsOffset = Math.max(0, this.detailsOffset + (up ? -step : step));
        this.tui.requestRender();
      }
      return;
    }
    const rows = this.rows();
    const index = this.activeRow(rows);
    const row = rows[index];
    if (!row) return;
    if (up || down) {
      this.selectedKey = rows[Math.min(rows.length - 1, Math.max(0, index + (up ? -1 : 1)))].key;
    } else if (matchesKey(data, "left") || matchesKey(data, "right")) {
      this.expanded.set(row.task.taskId, matchesKey(data, "right"));
      this.selectedKey = row.task.taskId;
    } else if (matchesKey(data, "enter")) {
      if (row.session) void this.showReports(row);
      else {
        this.expanded.set(row.task.taskId, !this.taskIsExpanded(row.task));
        this.selectedKey = row.key;
      }
    }
    this.tui.requestRender();
  }
}

export async function runConsoleView(client: ConsoleClient): Promise<void> {
  let resolveExit!: () => void;
  const exiting = new Promise<void>(resolve => { resolveExit = resolve; });
  const view = new ConsoleView(client, new ProcessTerminal(), resolveExit);
  process.once("SIGINT", resolveExit);
  process.once("SIGTERM", resolveExit);
  try {
    view.start();
    await exiting;
  } finally {
    process.off("SIGINT", resolveExit);
    process.off("SIGTERM", resolveExit);
    view.stop();
    const { pending, failedDrafts } = client.state;
    if (pending || failedDrafts.length) {
      process.stderr.write(`退出终端：有 ${pending} 条待发送、${failedDrafts.length} 条未送达草稿。\n`);
    }
  }
}

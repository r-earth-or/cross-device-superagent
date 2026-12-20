import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { cleanTerminalText, wrapConsoleText } from "../dist/cli/console-format.js";
import { ConsoleView } from "../dist/cli/console-view.js";

const taskId = "11111111-1111-4111-8111-111111111111";
const bindingId = "22222222-2222-4222-8222-222222222222";
const nativeRef = "33333333-3333-4333-8333-333333333333";
const questionId = "report:44444444-4444-4444-8444-444444444444";

class TestTerminal {
  constructor(columns = 110, rows = 24) {
    this.columns = columns;
    this.rows = rows;
    this.kittyProtocolActive = false;
  }
  start(onInput) { this.onInput = onInput; }
  stop() {}
  async drainInput() {}
  write() {}
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
}

function fixture(t, terminal = new TestTerminal()) {
  const calls = { sent: [], reports: [], history: 0, quit: 0 };
  let notify;
  const client = {
    state: {
      focus: null, connection: "online", notice: null, pending: 0,
      messages: [], hasOlder: false, failedDrafts: [],
      snapshot: {
        agent: { ready: true },
        counts: { onlineWorkers: 1, runningTasks: 1, pendingQuestions: 0 },
        tasks: [{
          taskId, text: "正在核对测试", status: "running",
          sessions: [{
            bindingId, hostname: "工作电脑", workerId: "desktop", pluginId: "claude-code",
            harnessSessionRef: nativeRef, status: "started",
          }],
        }],
        workers: [{ hostname: "工作电脑", workerId: "desktop", online: true, plugins: [{ id: "claude-code" }] }],
        questions: [],
      },
    },
    subscribe(listener) {
      notify = listener;
      return () => { notify = undefined; };
    },
    setFocus(id) { this.state.focus = id; notify?.(); },
    submit(text, options) { calls.sent.push({ text, options }); },
    async reports(task, binding) {
      calls.reports.push([task, binding]);
      return [{ kind: "progress", text: "已经检查测试", receivedAt: "2026-11-30T00:00:00Z" }];
    },
    async loadOlder() { calls.history += 1; this.state.hasOlder = false; notify?.(); },
    takeFailedDraft() { return this.state.failedDrafts.shift(); },
  };
  const view = new ConsoleView(client, terminal, () => { calls.quit += 1; });
  view.start();
  t.after(() => view.stop());
  return {
    client, view, terminal, calls,
    notify: () => notify?.(),
    key: input => terminal.onInput(input),
    screen() {
      view.tui.renderNow(true);
      return view.tui.getScreenLines().map(stripTerminalSequences).join("\n");
    },
    paste: text => terminal.onInput(`\x1b[200~${text}\x1b[201~`),
  };
}

test("multiline paste and modified Enter stay in the editor and submit the original text exactly once", t => {
  const f = fixture(t);
  const original = "  " + Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 行中文🙂`).join("\n") + "  ";
  assert.match(f.screen(), /输入与主 Pi 对话 · Ctrl\+T 任务 · Ctrl\+R 待答/);
  f.paste(original);
  assert.equal(f.view.editor.getExpandedText(), original);
  assert.equal(f.calls.sent.length, 0);
  f.key("\x1b\r");
  f.key("\x1b[13;2u");
  f.paste("末尾\t制表符 ");
  assert.equal(f.view.editor.getExpandedText(), original + "\n\n末尾\t制表符 ");
  f.key("\r");
  assert.deepEqual(f.calls.sent, [{ text: original + "\n\n末尾\t制表符 ", options: undefined }]);
  assert.equal(f.view.editor.getExpandedText(), "");
});

test("worker questions refresh during editing and only explicit reply mode answers them", t => {
  const f = fixture(t);
  f.paste("草稿🙂");
  f.key("\x1b[D");
  const cursor = f.view.editor.getCursor();
  f.client.state.snapshot.counts.pendingQuestions = 1;
  f.client.state.snapshot.questions.push({
    id: questionId, taskId, text: "请确认摘要范围。", replyPending: false,
  });
  f.notify();
  assert.match(f.screen(), /待答 1/);
  assert.equal(f.view.editor.getExpandedText(), "草稿🙂");
  assert.deepEqual(f.view.editor.getCursor(), cursor);
  f.key("\r");
  assert.deepEqual(f.calls.sent[0], { text: "草稿🙂", options: undefined });
  f.key("\x12");
  assert.match(f.screen(), /请确认摘要范围。/);
  assert.match(f.screen(), /答复 Q44444444/);
  f.paste("继续草稿");
  f.key("\x1b");
  assert.equal(f.view.editor.getExpandedText(), "继续草稿");
  assert.doesNotMatch(f.screen(), /答复 Q44444444/);
  f.key("\x12");
  f.key("\r");
  assert.deepEqual(f.calls.sent[1], { text: "继续草稿", options: { taskId, questionId } });
});

test("keyboard task navigation shows a full native reference and its bound report", async t => {
  const f = fixture(t);
  f.key("\x14");
  assert.match(f.screen(), /T11111111/);
  assert.match(f.screen(), /S22222222 · 工作电脑 · claude-code/);
  f.key("\x1b[D");
  assert.doesNotMatch(f.screen(), /S22222222/);
  f.key("\x1b[C");
  f.key("\x1b[B");
  f.key("\r");
  await Promise.resolve();
  assert.match(f.screen(), new RegExp(nativeRef));
  assert.match(f.screen(), /已经检查测试/);
  assert.deepEqual(f.calls.reports, [[taskId, bindingId]]);
  f.key("\x1b");
  assert.match(f.screen(), /T11111111/);
  f.key("\x1b");
  f.paste("/workers");
  f.key("\r");
  assert.match(f.screen(), /工作电脑 · desktop · 在线/);
  assert.match(f.screen(), new RegExp(nativeRef));
});

test("focus, new task, slash-prefixed prompts, offline queue, and independent exit", t => {
  const f = fixture(t);
  for (const text of ["!ls", "/model"]) {
    f.paste(text);
    f.key("\r");
  }
  assert.deepEqual(f.calls.sent.map(entry => entry.text), ["!ls", "/model"]);
  f.calls.sent.length = 0;
  f.paste("/task T11111111");
  f.key("\r");
  assert.equal(f.client.state.focus, taskId);
  assert.match(f.screen(), /\[T11111111\]/);
  f.paste("/task");
  f.key("\r");
  assert.equal(f.client.state.focus, null);
  f.paste("/new 查资料");
  f.key("\r");
  assert.deepEqual(f.calls.sent, [{ text: "查资料", options: { newTask: true } }]);
  f.client.state.connection = "offline";
  f.client.state.pending = 1;
  f.notify();
  assert.match(f.screen(), /重连中/);
  assert.match(f.screen(), /待发送 1/);
  f.client.state.connection = "online";
  f.client.state.pending = 0;
  f.notify();
  f.key("\x04");
  assert.equal(f.calls.quit, 1);
});

test("history pages at the top and narrow views remove terminal-control bytes", async t => {
  const f = fixture(t, new TestTerminal(19, 22));
  f.client.state.hasOlder = true;
  f.client.state.messages = Array.from({ length: 30 }, (_, sequence) => ({
    id: String(sequence), sequence: sequence + 100, role: "user",
    source: "终端 B", text: "测试[32m中文[0m🙂",
  }));
  const load = f.client.loadOlder.bind(f.client);
  f.client.loadOlder = async () => {
    f.client.state.messages.unshift({
      id: "0", sequence: 99, role: "user", source: "终端 A", text: "更早记录",
    });
    await load();
  };
  f.notify();
  assert.match(f.screen(), /来自 终端 B/);
  for (let i = 0; i < 10; i++) f.key("\x1b[5~");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(f.calls.history, 1);
  assert.ok(f.screen().split("\n").every(line => visibleWidth(line) <= 19));
  assert.ok(f.view.history.scrollTop > 0);
  assert.equal(cleanTerminalText("a\x1b]0;bad\x07b\x1b[31mc\x1b[0m\r\n"), "abc\n");
  assert.equal(cleanTerminalText("a\x1bPunsafe\x1b\\b\x9b31mc\x9d0;unsafe\x9cd"), "abcd");
  assert.ok(wrapConsoleText("中文🙂", 1).every(line => visibleWidth(line) === 1));
});

test("exiting with an unsent draft needs confirmation and Escape preserves it", t => {
  const f = fixture(t);
  f.paste("还没发送。");
  f.key("\x04");
  assert.equal(f.calls.quit, 0);
  assert.match(f.screen(), /再按 Ctrl\+D 确认退出/);
  f.key("\x1b");
  assert.equal(f.view.editor.getExpandedText(), "还没发送。");
  f.key("\x04");
  assert.equal(f.calls.quit, 0);
  f.key("\x04");
  assert.equal(f.calls.quit, 1);
});

test("rejected and failed drafts are recoverable without overwriting live input", t => {
  const f = fixture(t);
  f.paste("现场草稿");
  f.client.state.failedDrafts.push("未送达原文");
  f.notify();
  assert.equal(f.view.editor.getExpandedText(), "现场草稿");
  f.view.editor.setText("");
  f.notify();
  assert.equal(f.view.editor.getExpandedText(), "未送达原文");
  assert.match(f.screen(), /已恢复未送达草稿/);
  f.client.state.failedDrafts.push("另一条原文");
  f.view.editor.setText("/draft");
  f.key("\r");
  assert.equal(f.view.editor.getExpandedText(), "另一条原文");
  f.client.submit = () => { throw new Error("当前未连接"); };
  f.key("\r");
  assert.equal(f.view.editor.getExpandedText(), "另一条原文");
  assert.match(f.screen(), /当前未连接/);
});

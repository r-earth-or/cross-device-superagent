#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { request } from "../shared/http.js";
import { randomUUID } from "node:crypto";
import { taskReplySchema } from "../protocol/index.js";
import { errorMessage, sanitizeSecrets } from "../shared/diagnostics.js";

interface CliConfig {
  baseUrl: string;
  token: string;
}

function loadCliConfig(): CliConfig {
  const baseUrl = (process.env.SUPERAGENT_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
  let token = process.env.SUPERAGENT_CLI_TOKEN?.trim();
  if (!token && process.env.SUPERAGENT_STATE_DIR) {
    const tokenFile = path.join(process.env.SUPERAGENT_STATE_DIR, "cli-token");
    if (existsSync(tokenFile)) token = readFileSync(tokenFile, "utf8").trim();
  }
  if (!token) {
    throw new Error("Missing required environment variable SUPERAGENT_CLI_TOKEN");
  }
  return { baseUrl, token };
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

const USAGE = "superagent [pi]  ·  打开中心 Pi 交互终端\nsuperagent <workers|catalog|sessions WORKER WORKSPACE [--refresh]|session WORKER WORKSPACE SESSION_ID [--tail] [--offset N] [--limit N]|submit TEXT|status TASK_ID|result TASK_ID|reply TASK_ID [--question-id ID] [--request-id UUID] TEXT>\nsuperagent <tasks [--archived] [--status STATUS] [--q TEXT]|cancel TASK_ID|archive TASK_ID|unarchive TASK_ID|supplement TASK_ID TEXT|dream [status|run|memory [SLUG]|rollback RUN_ID]>";

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "--help" || command === "-h") {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!command || command === "pi") {
    if (!process.stdin.isTTY || !process.stdout.isTTY || rest.length > 0) {
      process.stderr.write(`交互模式需要终端，请在终端运行 superagent pi。\n${USAGE}\n`);
      return 1;
    }
    const config = loadCliConfig();
    const [{ ConsoleClient }, { runConsoleView }] = await Promise.all([
      import("./console-client.js"), import("./console-view.js"),
    ]);
    const client = new ConsoleClient(config, process.env.SUPERAGENT_CLIENT_NAME || undefined);
    try {
      client.start();
      await runConsoleView(client);
    } finally {
      client.stop();
    }
    return 0;
  }
  const config = loadCliConfig();
  switch (command) {
    case "workers": {
      const { json } = await request(config, "GET", "/workers");
      printJson(json);
      return 0;
    }
    case "catalog": {
      const { json } = await request(config, "GET", "/console/catalog");
      printJson(json);
      return 0;
    }
    case "sessions": {
      const args = [...rest];
      const refresh = args.includes("--refresh");
      const [workerId, workspace] = args.filter(arg => arg !== "--refresh");
      if (!workerId || !workspace || args.filter(arg => arg !== "--refresh").length !== 2) {
        process.stderr.write("sessions requires <workerId> <workspace> [--refresh]\n");
        return 1;
      }
      const params = new URLSearchParams({ workerId, workspace, ...(refresh && { refresh: "1" }) });
      const { json } = await request(config, "GET", `/console/catalog/sessions?${params}`);
      printJson(json);
      return 0;
    }
    case "session": {
      const args = [...rest];
      const params = new URLSearchParams();
      const positional: string[] = [];
      while (args.length) {
        const arg = args.shift()!;
        if ((arg === "--offset" || arg === "--limit") && args.length) params.set(arg.slice(2), args.shift()!);
        else if (arg === "--tail") params.set("tail", "1");
        else positional.push(arg);
      }
      const [workerId, workspace, sessionId] = positional;
      if (!workerId || !workspace || !sessionId || positional.length !== 3) {
        process.stderr.write("session requires <workerId> <workspace> <sessionId> [--tail] [--offset N] [--limit N]\n");
        return 1;
      }
      params.set("workerId", workerId);
      params.set("workspace", workspace);
      const { json } = await request(config, "GET", `/console/catalog/sessions/${encodeURIComponent(sessionId)}?${params}`);
      printJson(json);
      return 0;
    }
    case "submit": {
      // The user's text is preserved exactly as typed — leading and trailing
      // whitespace included; trimming only decides whether anything was typed.
      const text = rest.join(" ");
      if (text.trim().length === 0) {
        process.stderr.write("submit requires the task text\n");
        return 1;
      }
      const { json } = await request(config, "POST", "/tasks", { text });
      printJson(json);
      // Routing is asynchronous: the main agent creates the task after this
      // command returns. There is no task id to print yet.
      process.stderr.write("已受理，主 Agent 将异步建立任务；用 superagent tasks 查看新建的任务。\n");
      return 0;
    }
    case "reply": {
      const [taskId, ...args] = rest;
      let requestId: string = randomUUID();
      let questionId: string | undefined;
      while (args[0] === "--question-id" || args[0] === "--request-id") {
        const [flag, id] = args.splice(0, 2);
        if (flag === "--request-id") requestId = id;
        else questionId = id;
      }
      const body = taskReplySchema.safeParse({ requestId, questionId, text: args.join(" ") });
      if (!taskId || !body.success) {
        process.stderr.write(`${USAGE}\n`);
        return 1;
      }
      const { json } = await request(config, "POST", `/tasks/${encodeURIComponent(taskId)}/reply`, body.data);
      printJson(json);
      return 0;
    }
    case "status": {
      const taskId = rest[0];
      if (!taskId) {
        process.stderr.write("status requires a task id\n");
        return 1;
      }
      const { json } = await request(config, "GET", `/tasks/${encodeURIComponent(taskId)}`);
      printJson(json);
      return 0;
    }
    case "tasks": {
      const params = new URLSearchParams();
      const args = [...rest];
      while (args.length) {
        const flag = args.shift();
        if (flag === "--archived") params.set("archived", "true");
        else if (flag === "--status" && args.length) params.set("status", args.shift()!);
        else if (flag === "--q" && args.length) params.set("q", args.shift()!);
        else {
          process.stderr.write(`tasks: unknown or incomplete flag ${flag}\n`);
          return 1;
        }
      }
      const query = params.size ? `?${params}` : "";
      const { json } = await request(config, "GET", `/console/tasks${query}`);
      printJson(json);
      return 0;
    }
    case "cancel": {
      const taskId = rest[0];
      if (!taskId) {
        process.stderr.write("cancel requires a task id\n");
        return 1;
      }
      const { json } = await request(config, "POST", `/console/tasks/${encodeURIComponent(taskId)}/cancel`, {});
      printJson(json);
      return 0;
    }
    case "archive":
    case "unarchive": {
      const taskId = rest[0];
      if (!taskId) {
        process.stderr.write(`${command} requires a task id\n`);
        return 1;
      }
      const { json } = await request(config, "POST", `/console/tasks/${encodeURIComponent(taskId)}/${command}`, {});
      printJson(json);
      return 0;
    }
    case "supplement": {
      const [taskId, ...words] = rest;
      const text = words.join(" ");
      if (!taskId || text.trim().length === 0) {
        process.stderr.write("supplement requires a task id and the supplement text\n");
        return 1;
      }
      const { json } = await request(config, "POST", `/console/tasks/${encodeURIComponent(taskId)}/supplement`, {
        requestId: randomUUID(), text,
      });
      printJson(json);
      return 0;
    }
    case "result": {
      const taskId = rest[0];
      if (!taskId) {
        process.stderr.write("result requires a task id\n");
        return 1;
      }
      const { json } = await request(config, "GET", `/tasks/${encodeURIComponent(taskId)}`);
      if (typeof json === "object" && json !== null) {
        const task = json as { status?: unknown; summary?: unknown };
        if (task.status === "coordination_stalled") {
          printJson({ status: task.status, summary: task.summary });
          return 0;
        }
        if (typeof task.summary === "string" && task.summary.length > 0) {
          process.stdout.write(`${task.summary}\n`);
          return 0;
        }
        printJson({ status: typeof task.status === "string" ? task.status : null, summary: null });
        return 0;
      }
      printJson(json);
      return 0;
    }
    case "dream": {
      const sub = rest[0] || "status";
      if (sub === "status") {
        const { json } = await request(config, "GET", "/console/dream");
        printJson(json);
        return 0;
      }
      if (sub === "run") {
        const reason = rest.slice(1).join(" ").trim();
        const { json } = await request(config, "POST", "/console/dream/run", reason ? { reason } : {});
        printJson(json);
        return 0;
      }
      if (sub === "memory") {
        const topic = rest[1];
        const query = topic ? `?topic=${encodeURIComponent(topic)}` : "";
        const { json } = await request(config, "GET", `/console/dream/memory${query}`);
        printJson(json);
        return 0;
      }
      if (sub === "rollback") {
        const runId = rest[1];
        if (!runId) {
          process.stderr.write("dream rollback requires a runId\n");
          return 1;
        }
        const { json } = await request(config, "POST", `/console/dream/runs/${encodeURIComponent(runId)}/rollback`, {});
        printJson(json);
        return 0;
      }
      process.stderr.write("dream requires status | run | memory [slug] | rollback <runId>\n");
      return 1;
    }
    default:
      process.stderr.write(`cli: unknown command ${command}\n${USAGE}\n`);
      return 1;
  }
}

main()
  .then(code => {
    process.exitCode = code;
  })
  .catch(err => {
    const message = errorMessage(err);
    process.stderr.write(`cli: ${sanitizeSecrets(message)}\n`);
    process.exitCode = 1;
  });

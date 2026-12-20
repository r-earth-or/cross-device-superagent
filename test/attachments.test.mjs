import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { startCenter } from "../dist/center/index.js";
import { consoleHistoryPageSchema } from "../dist/protocol/console.js";
import { sanitizeUploadName } from "../dist/center/uploads.js";

async function eventually(read, condition) {
  const until = Date.now() + 4_000;
  while (Date.now() < until) {
    const value = await read();
    if (condition(value)) return value;
    await delay(25);
  }
  assert.fail("expected a committed update");
}

// A 1x1 transparent PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

function textOf(content) {
  if (typeof content === "string") return content;
  return content.find(part => part.type === "text")?.text ?? "";
}

test("upload names are reduced to one safe path component", () => {
  assert.equal(sanitizeUploadName("../../etc/passwd"), "passwd");
  assert.equal(sanitizeUploadName("C:\\Users\\me\\shot.png"), "shot.png");
  assert.equal(sanitizeUploadName(".env"), ".env");
  assert.equal(sanitizeUploadName(".gitignore"), ".gitignore");
  assert.equal(sanitizeUploadName("a\u0000b\nc.txt"), "abc.txt");
  assert.equal(sanitizeUploadName("..."), "file");
  const long = sanitizeUploadName(`${"x".repeat(400)}.pdf`);
  assert.ok(long.length <= 180 && long.endsWith(".pdf"));
});

test("console attachments upload into the main workspace, reach the router model as images and travel to the watcher", async t => {
  const stateDir = mkdtempSync(join(tmpdir(), "attachments-test-"));
  const agentDir = join(stateDir, "pi-agent");
  mkdirSync(agentDir);
  const routerRequests = [];
  const watcherTriggers = [];
  let serverError;
  const model = createServer(async (req, res) => {
    try {
      const buffers = [];
      for await (const buffer of req) buffers.push(buffer);
      const request = JSON.parse(Buffer.concat(buffers).toString("utf8"));
      const last = request.messages.at(-1);
      const done = last.role === "tool";
      let delta = { content: "INTERNAL_MODEL_TEXT" };
      if (!done) {
        const payload = JSON.parse(textOf(last.content));
        let name;
        let args;
        if (payload.coordination) {
          const { taskId, eventId, trigger } = payload.coordination;
          watcherTriggers.push(trigger);
          name = "superagent_decide";
          args = { taskId, eventId, finish: { status: "completed", answer: "看过附件了" } };
        } else {
          name = "superagent_route";
          const event = payload.routerEvent;
          routerRequests.push({ event, payload, content: last.content });
          if (event.kind === "user_message") {
            args = {
              eventId: event.eventId, answer: "任务已建立",
              createTask: { title: "看附件", brief: { goal: "inspect", scope: "attachments", completion: "seen", evidence: "a note" } },
            };
          } else {
            args = { eventId: event.eventId, ...(event.body.type !== "progress" && { answer: `转述：${event.body.text}` }) };
          }
        }
        delta = { tool_calls: [{
          index: 0, id: `call_${routerRequests.length + watcherTriggers.length}`, type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }] };
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({
        id: "completion-test", object: "chat.completion.chunk", created: 1, model: "test-model",
        choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: done ? "stop" : "tool_calls" }],
      })}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      serverError = error;
      res.writeHead(500).end();
    }
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: { attachmodel: {
      baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
      api: "openai-completions", apiKey: "local-test", models: [{ id: "test-model", input: ["text", "image"] }],
    } },
  }));
  const cliToken = "attachments-cli-test";
  const environment = {
    SUPERAGENT_STATE_DIR: stateDir, SUPERAGENT_CLI_TOKEN: cliToken, SUPERAGENT_PORT: "0",
    PI_CODING_AGENT_DIR: agentDir, SUPERAGENT_PI_PROVIDER: "attachmodel", SUPERAGENT_PI_MODEL: "test-model",
  };
  const original = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  const center = await startCenter();
  t.after(async () => {
    await center.close();
    await new Promise(resolve => model.close(resolve));
    rmSync(stateDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const base = `http://127.0.0.1:${center.port}`;
  const auth = { authorization: `Bearer ${cliToken}` };
  async function request(endpoint, body) {
    const response = await fetch(base + endpoint, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  async function upload(name, bytes) {
    const response = await fetch(`${base}/console/uploads?name=${encodeURIComponent(name)}`, {
      method: "POST", headers: { ...auth, "content-type": "application/octet-stream" }, body: bytes,
    });
    return { status: response.status, body: await response.json() };
  }

  // Uploads land in the main workspace under uploads/<id>/<name>.
  const image = await upload("shot.png", PNG);
  assert.equal(image.status, 201);
  assert.equal(image.body.mime, "image/png");
  assert.equal(image.body.size, PNG.length);
  assert.equal(image.body.path, `uploads/${image.body.id}/shot.png`);
  const notes = await upload("../notes.txt", Buffer.from("第一行\n"));
  assert.equal(notes.status, 201);
  assert.equal(notes.body.name, "notes.txt", "a client path never leaves the upload directory");
  assert.equal((await upload("", PNG)).status, 400);
  assert.equal((await upload("empty.txt", Buffer.alloc(0))).status, 400);

  // The center serves the upload back through the ordinary center file route.
  const served = await fetch(`${base}/console/files/center?path=${encodeURIComponent(image.body.path)}`, { headers: auth });
  assert.equal(served.status, 200);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG);

  // Messages reference uploads by id only.
  assert.equal((await request("/console/messages", { requestId: randomUUID(), text: "  " })).status, 400);
  assert.equal((await request("/console/messages", { requestId: randomUUID(), text: "x", attachments: [randomUUID()] })).status, 400);
  assert.equal((await request("/console/messages", {
    requestId: randomUUID(), text: "x", attachments: [image.body.id, image.body.id],
  })).status, 400);

  const message = { requestId: randomUUID(), text: "看看这张图和笔记", attachments: [image.body.id, notes.body.id] };
  assert.equal((await request("/console/messages", message)).status, 202);
  assert.equal((await request("/console/messages", message)).body.duplicate, true);
  assert.equal((await request("/console/messages", { ...message, attachments: [image.body.id] })).status, 409);
  // An attachment-only message is accepted too.
  const silent = { requestId: randomUUID(), text: "", attachments: [notes.body.id] };

  // The router model sees the image inline and both attachments by path.
  const routed = await eventually(async () => routerRequests, list => list.some(entry => entry.event.kind === "user_message"));
  const userTurn = routed.find(entry => entry.event.kind === "user_message");
  assert.ok(Array.isArray(userTurn.content), "the router prompt carries image content");
  const imagePart = userTurn.content.find(part => part.type === "image_url");
  assert.ok(imagePart, "the image reaches the model request");
  assert.ok(imagePart.image_url.url.endsWith(PNG.toString("base64")));
  assert.equal(userTurn.content.filter(part => part.type === "image_url").length, 1, "text files are not inlined as images");
  assert.deepEqual(userTurn.event.body.attachments.map(attachment => attachment.path), [image.body.path, notes.body.path]);

  // createTask hands the attachments to the watcher with the user's words.
  const brief = await eventually(async () => watcherTriggers, list => list.some(trigger => trigger.kind === "brief"));
  const briefBody = brief.find(trigger => trigger.kind === "brief").body;
  assert.equal(briefBody.userText, message.text);
  assert.deepEqual(briefBody.attachments.map(attachment => attachment.id), [image.body.id, notes.body.id]);

  // The main conversation shows the attachments on the user message.
  const page = consoleHistoryPageSchema.parse((await request("/console/history")).body);
  const shown = page.messages.find(entry => entry.role === "user" && entry.text === message.text);
  assert.deepEqual(shown.attachments.map(attachment => attachment.name), ["shot.png", "notes.txt"]);

  assert.equal((await request("/console/messages", silent)).status, 202);
  await eventually(async () => center.store.nextRouterEvent() === null, idle => idle);

  // Uploads are inputs: the outputs panel does not list them.
  const outputs = (await request("/console/outputs")).body.outputs;
  assert.ok(!outputs.some(output => String(output.path ?? "").startsWith("uploads/")));
  assert.equal(serverError, undefined);
});

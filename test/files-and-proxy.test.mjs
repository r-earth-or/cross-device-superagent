import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { networkInterfaces, tmpdir } from "node:os";
import test from "node:test";
import JSZip from "jszip";
import WebSocket, { WebSocketServer } from "ws";
import { startCenter } from "../dist/center/index.js";
import { WorkerSocketClient } from "../dist/worker/client.js";
import { createWorkerTunnelHandler } from "../dist/worker/file-proxy.js";

function setupFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "m2-files-proxy-"));
  const agentDir = join(dir, "pi");
  const workspaceDir = join(dir, "workspace");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: { localtest: {
      baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "test",
      models: [{ id: "unused", name: "Unused" }],
    } },
  }));
  const env = {
    SUPERAGENT_CLI_TOKEN: randomUUID(),
    SUPERAGENT_WORKER_ID: "test-worker-1",
    SUPERAGENT_WORKER_TOKEN: randomUUID(),
    SUPERAGENT_PI_PROVIDER: "localtest",
    SUPERAGENT_PI_MODEL: "unused",
    PI_CODING_AGENT_DIR: agentDir,
    SUPERAGENT_WORKSPACE_DIR: workspaceDir,
  };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, workspaceDir, cliToken: env.SUPERAGENT_CLI_TOKEN, workerId: env.SUPERAGENT_WORKER_ID, workerToken: env.SUPERAGENT_WORKER_TOKEN };
}

function manageProxyTest(t, center) {
  const resources = {};
  t.after(async () => {
    // Stop reconnects and release upgraded sockets before waiting for servers to close.
    resources.ws?.terminate();
    resources.client?.close();
    resources.tunnel?.closeAll();
    await center.close();
  });
  return resources;
}

async function minimalDocxBuffer(text) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);
  zip.file("_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  zip.file("word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body>
</w:document>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

test("cross-worker file transfer, docx preview, center workspace confinement, and HTTP port forwarding", { timeout: 20000 }, async t => {
  const { dir, workspaceDir, cliToken, workerId, workerToken: wToken } = setupFixture(t);
  const localAddress = Object.values(networkInterfaces()).flat().find(entry => entry?.family === "IPv4" && !entry.internal)?.address ?? "127.0.0.1";
  const cert = join(dir, "proxy.crt");
  const key = join(dir, "proxy.key");
  const tlsReady = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
    "-subj", `/CN=${localAddress}`, "-addext", `subjectAltName=IP:${localAddress}`, "-keyout", key, "-out", cert],
  { stdio: "ignore" }).status === 0;
  if (tlsReady) {
    const savedCa = process.env.SUPERAGENT_PROXY_CA_FILE;
    process.env.SUPERAGENT_PROXY_CA_FILE = cert;
    t.after(() => {
      if (savedCa === undefined) delete process.env.SUPERAGENT_PROXY_CA_FILE;
      else process.env.SUPERAGENT_PROXY_CA_FILE = savedCa;
    });
  }
  const center = await startCenter({
    host: "127.0.0.1",
    port: 0,
    stateDir: dir,
    proxyPorts: { portStart: 0, useEphemeral: true },
  });
  const resources = manageProxyTest(t, center);
  const base = `http://127.0.0.1:${center.port}`;

  // Spin up a local mock HTTP + WebSocket server on an ephemeral port to simulate a Worker web app.
  let seenCookie = null;
  const upstream = createServer((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/sub/page" });
      res.end();
      return;
    }
    if (req.url === "/spa/route") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("spa-route-ok");
      return;
    }
    if (req.method === "POST" && req.url === "/echo") {
      seenCookie = req.headers.cookie ?? "";
      const chunks = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ received: Buffer.concat(chunks).toString("utf8"), cookie: seenCookie }));
      });
      return;
    }
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'",
    });
    res.end(`<html><head><title>App</title></head><body><script src="/assets/app.js"></script><a href="/about">about</a></body></html>`);
  });
  const upstreamWss = new WebSocketServer({ noServer: true });
  upstreamWss.on("connection", ws => {
    ws.on("message", (data, isBinary) => {
      const text = isBinary ? data : `echo:${data.toString("utf8")}`;
      ws.send(text, { binary: isBinary });
    });
  });
  upstream.on("upgrade", (req, socket, head) => {
    upstreamWss.handleUpgrade(req, socket, head, ws => upstreamWss.emit("connection", ws, req));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of upstreamWss.clients) socket.terminate();
    upstreamWss.close();
    return new Promise(resolve => upstream.close(resolve));
  });
  const upstreamPort = upstream.address().port;

  // Connect a real WorkerSocketClient with createWorkerTunnelHandler wired.
  const client = new WorkerSocketClient(
    `ws://127.0.0.1:${center.port}/worker/ws`,
    wToken,
    {
      protocolVersion: 1,
      runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId,
      instanceId: randomUUID(),
      journalEpoch: randomUUID(),
      hostname: "worker-host",
      plugins: [{
        id: "claude-code",
        capabilities: ["review", "test", "execute", "reply"], source: { kind: "local" },
        contexts: [{ kind: "workspace", path: workspaceDir, readable: true, resumable: true, writable: true }],
      }],
    },
    msg => {
      if (msg.type === "file_read") void tunnel.handleFileRead(msg);
      else if (msg.type === "file_abort") tunnel.handleFileAbort(msg.requestId);
      else if (msg.type === "fs_list") void tunnel.handleFsList(msg);
      else if (msg.type === "proxy_req") tunnel.handleProxyReq(msg);
      else if (msg.type === "proxy_req_chunk") tunnel.handleProxyReqChunk(msg.requestId, msg.data);
      else if (msg.type === "proxy_req_end") tunnel.handleProxyReqEnd(msg.requestId);
      else if (msg.type === "proxy_abort") tunnel.handleProxyAbort(msg.requestId);
      else if (msg.type === "proxy_ws_open") tunnel.handleProxyWsOpen(msg);
      else if (msg.type === "proxy_ws_msg") tunnel.handleProxyWsMsg(msg);
      else if (msg.type === "proxy_ws_close") tunnel.handleProxyWsClose(msg);
    },
  );
  const tunnel = createWorkerTunnelHandler(m => client.send(m));
  Object.assign(resources, { client, tunnel });
  client.connect();

  // Wait until Worker registers online.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const workers = await fetch(`${base}/workers`, { headers: { authorization: `Bearer ${cliToken}` } });
    const list = await workers.json();
    if (list.some(w => w.workerId === workerId && w.online)) break;
    await new Promise(r => setTimeout(r, 50));
  }

  // Authenticate as web user (requires changing initial password first).
  const initialPw = readFileSync(join(dir, "initial-password.txt"), "utf8").trim();
  const loginRes = await fetch(`${base}/web/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-superagent-web": "1" },
    body: JSON.stringify({ password: initialPw }),
  });
  const { token: tempToken } = await loginRes.json();
  await fetch(`${base}/web/password`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-superagent-web": "1", cookie: `superagent_web=${tempToken}` },
    body: JSON.stringify({ currentPassword: initialPw, newPassword: "proxy-test-password-1" }),
  });
  const reloginRes = await fetch(`${base}/web/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-superagent-web": "1" },
    body: JSON.stringify({ password: "proxy-test-password-1" }),
  });
  const { token: webToken } = await reloginRes.json();
  const webCookie = `superagent_web=${webToken}; other_cookie=keep`;

  // 1. Multi-chunk binary file over Worker WS (> 256 KiB triggers multiple chunks).
  const bigPath = join(dir, "large.bin");
  const bigBuf = Buffer.alloc(310_000);
  for (let i = 0; i < bigBuf.length; i++) bigBuf[i] = i % 251;
  writeFileSync(bigPath, bigBuf);

  const fileRes = await fetch(`${base}/console/files/${workerId}?path=${encodeURIComponent(bigPath)}&download=1`, {
    headers: { cookie: webCookie },
  });
  assert.equal(fileRes.status, 200);
  assert.match(fileRes.headers.get("content-disposition"), /^attachment;/);
  const downloaded = Buffer.from(await fileRes.arrayBuffer());
  assert.equal(Buffer.compare(downloaded, bigBuf), 0, "multi-chunk file round-tripped identically");

  // 2. Center workspace file + .docx preview + path traversal rejection.
  const docxPath = join(workspaceDir, "design.docx");
  writeFileSync(docxPath, await minimalDocxBuffer("Hello Word Preview 世界"));
  const docxRes = await fetch(`${base}/console/files/center?path=design.docx&preview=docx`, {
    headers: { cookie: webCookie },
  });
  assert.equal(docxRes.status, 200);
  const docxJson = await docxRes.json();
  assert.equal(docxJson.name, "design.docx");
  assert.match(docxJson.html, /Hello Word Preview 世界/);

  const forbidden = await fetch(`${base}/console/files/center?path=${encodeURIComponent("/etc/hosts")}`, {
    headers: { cookie: webCookie },
  });
  assert.equal(forbidden.status, 403);

  // 3. Offline worker & unauthenticated access checks.
  const offlineRes = await fetch(`${base}/console/files/offline-worker?path=/etc/hosts`, {
    headers: { cookie: webCookie },
  });
  assert.equal(offlineRes.status, 503);
  const unauthRes = await fetch(`${base}/console/files/${workerId}?path=${encodeURIComponent(bigPath)}`);
  assert.equal(unauthRes.status, 401);

  // 4. Legacy path-rewriting proxy and slot management endpoints are removed (404).
  const legacyProxyRes = await fetch(`${base}/console/proxy/${workerId}/${upstreamPort}/`, {
    headers: { cookie: webCookie },
  });
  assert.equal(legacyProxyRes.status, 404);
  const legacyFileRes = await fetch(`${base}/console/files/${workerId}/${encodeURIComponent(bigPath)}`, {
    headers: { cookie: webCookie },
  });
  assert.equal(legacyFileRes.status, 404);

  // 5. Blocked high-risk ports (SSH 22 / RDP 3389 / VNC 5900).
  for (const dangerousPort of [22, 3389, 5900]) {
    const blockedOpen = await fetch(`${base}/console/proxy/open`, {
      method: "POST",
      headers: { cookie: webCookie, "x-superagent-web": "1", "content-type": "application/json" },
      body: JSON.stringify({ workerId, port: dangerousPort }),
    });
    assert.equal(blockedOpen.status, 403, `port ${dangerousPort} must be blocked`);
  }

  // 6. Dynamic Origin Port Pool + ticket handshake + unmodified SPA paths + WebSocket forwarding.
  const openRes = await fetch(`${base}/console/proxy/open`, {
    method: "POST",
    headers: { cookie: webCookie, "x-superagent-web": "1", "content-type": "application/json" },
    body: JSON.stringify({ workerId, port: upstreamPort, path: "/" }),
  });
  assert.equal(openRes.status, 200);
  const slot = await openRes.json();
  assert.equal(slot.mode, "port");
  assert.ok(slot.allocatedPort > 0);
  assert.ok(slot.url.startsWith(`${slot.origin}/_sa_auth?ticket=`));

  // Unauthenticated access directly to the allocated port must return 401.
  const unauthSlotRes = await fetch(`${slot.origin}/spa/route`);
  assert.equal(unauthSlotRes.status, 401);

  // Follow one-time ticket handshake manually to grab the slot-specific _sa_proxy_auth cookie.
  const ticketRes = await fetch(slot.url, { redirect: "manual" });
  assert.equal(ticketRes.status, 302);
  assert.equal(ticketRes.headers.get("location"), "/");
  const setCookieHeader = ticketRes.headers.get("set-cookie");
  assert.match(setCookieHeader, /^_sa_proxy_auth=/);
  const slotCookie = setCookieHeader.split(";", 1)[0];

  // CLI-token callers can also open a slot and exchange the one-time ticket for a slot cookie.
  const cliOpenRes = await fetch(`${base}/console/proxy/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
    body: JSON.stringify({ workerId, port: upstreamPort, path: "/spa/route" }),
  });
  assert.equal(cliOpenRes.status, 200);
  const cliSlot = await cliOpenRes.json();
  const cliTicketRes = await fetch(cliSlot.url, { redirect: "manual" });
  assert.equal(cliTicketRes.status, 302);
  assert.equal(cliTicketRes.headers.get("location"), "/spa/route");

  // Unmodified root HTML & nested SPA routes work natively without <base> path hacks!
  const rootSlotRes = await fetch(`${slot.origin}/`, { headers: { cookie: slotCookie } });
  assert.equal(rootSlotRes.status, 200);
  const rootSlotHtml = await rootSlotRes.text();
  assert.equal(
    rootSlotHtml,
    `<html><head><title>App</title></head><body><script src="/assets/app.js"></script><a href="/about">about</a></body></html>`,
  );
  const spaRes = await fetch(`${slot.origin}/spa/route`, { headers: { cookie: slotCookie } });
  assert.equal(spaRes.status, 200);
  assert.equal(await spaRes.text(), "spa-route-ok");

  // WebSocket upgrade & bidirectional message echo through the dynamic port origin.
  const wsUrl = slot.origin.replace(/^http/, "ws") + "/ws";
  const clientWs = new WebSocket(wsUrl, { headers: { cookie: slotCookie } });
  resources.ws = clientWs;
  await once(clientWs, "open");
  clientWs.send("hello-hmr");
  const [wsReply] = await once(clientWs, "message");
  assert.equal(wsReply.toString("utf8"), "echo:hello-hmr");
  clientWs.close();
  await once(clientWs, "close");

  await t.test("detect HTTPS on a local interface and forward WSS with the configured CA", { skip: !tlsReady }, async t => {
    const tlsWeb = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.end(`secure ${Buffer.concat(chunks)}`);
    });
    const wss = new WebSocketServer({ server: tlsWeb });
    wss.on("connection", ws => ws.on("message", message => ws.send(`wss:${message}`)));
    await new Promise(resolve => tlsWeb.listen(0, localAddress, resolve));
    t.after(async () => {
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      await new Promise(resolve => tlsWeb.close(resolve));
    });
    for (const target of [workerId, "center"]) {
      const port = tlsWeb.address().port;
      const opened = await fetch(`${base}/console/proxy/open`, {
        method: "POST",
        headers: { cookie: webCookie, "x-superagent-web": "1", "content-type": "application/json" },
        body: JSON.stringify({ workerId: target, port }),
      }).then(response => response.json());
      const ticket = await fetch(opened.url, { redirect: "manual" });
      const cookie = ticket.headers.get("set-cookie").split(";")[0];
      const secure = await fetch(opened.origin + "/", {
        method: "POST", headers: { cookie }, body: "first request body",
      });
      assert.equal(secure.status, 200, target);
      assert.equal(await secure.text(), "secure first request body");
      const ws = new WebSocket(opened.origin.replace("http", "ws"), { headers: { cookie } });
      await once(ws, "open");
      ws.send("ping");
      const [reply] = await once(ws, "message");
      assert.equal(reply.toString(), "wss:ping");
      ws.close();
      await once(ws, "close");
    }
  });

  // 7. Auto-aggregated outputs endpoint excludes images and Mermaid charts, keeping docs/files/ports.
  writeFileSync(join(workspaceDir, "shot.png"), Buffer.from([137, 80, 78, 71]));
  center.store.saveDialogue(null, [{
    id: `msg:${randomUUID()}`,
    role: "assistant",
    kind: "answer",
    text: `查看结果：sa-file://${workerId}${bigPath} 、 sa-file://${workerId}/tmp/photo.png 和 sa-port://${workerId}:${upstreamPort}/dashboard\n\`\`\`mermaid\ngraph TD\n  A-->B\n\`\`\``,
    createdAt: new Date().toISOString(),
  }]);
  const outputsRes = await fetch(`${base}/console/outputs`, { headers: { cookie: webCookie } });
  assert.equal(outputsRes.status, 200);
  const outputsBody = await outputsRes.json();
  assert.ok(outputsBody.outputs.some(o => o.kind === "file" && o.workerId === workerId && o.path === bigPath));
  assert.ok(outputsBody.outputs.some(o => o.kind === "file" && o.workerId === "center" && o.path === "design.docx"));
  assert.ok(outputsBody.outputs.some(o => o.kind === "web" && o.workerId === workerId && o.port === upstreamPort));
  assert.equal(outputsBody.outputs.some(o => o.kind === "mermaid"), false);
  assert.equal(outputsBody.outputs.some(o => typeof o.path === "string" && o.path.endsWith(".png")), false);

  // 8. Worker HARNESS_ONLY / disabled capability policy rejects file reads & port forwarding with 403.
  const sentRestricted = [];
  const restrictedTunnel = createWorkerTunnelHandler(m => sentRestricted.push(m), {
    allowFileRead: false,
    allowPortProxy: false,
  });
  await restrictedTunnel.handleFileRead({ type: "file_read", requestId: randomUUID(), path: bigPath });
  restrictedTunnel.handleProxyReq({
    type: "proxy_req", requestId: randomUUID(), port: upstreamPort, method: "GET", path: "/", headers: [], hasBody: false,
  });
  assert.equal(sentRestricted[0]?.type, "file_error");
  assert.equal(sentRestricted[0]?.status, 403);
  assert.equal(sentRestricted[1]?.type, "proxy_res_error");
  assert.equal(sentRestricted[1]?.status, 403);
  restrictedTunnel.closeAll();
});

test("subdomain previewDomain mode serves HTTP and WebSocket upgrades through the center port", { timeout: 15000 }, async t => {
  const { dir, cliToken, workerId, workerToken: wToken } = setupFixture(t);
  const center = await startCenter({
    host: "127.0.0.1",
    port: 0,
    stateDir: dir,
    proxyPorts: { previewDomain: "preview.local" },
  });
  const resources = manageProxyTest(t, center);

  const upstream = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("sub-http-ok");
  });
  const upstreamWss = new WebSocketServer({ noServer: true });
  upstreamWss.on("connection", ws => ws.on("message", msg => ws.send(`sub-echo:${msg}`)));
  upstream.on("upgrade", (req, socket, head) => {
    upstreamWss.handleUpgrade(req, socket, head, ws => upstreamWss.emit("connection", ws, req));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const socket of upstreamWss.clients) socket.terminate();
    upstreamWss.close();
    await new Promise(resolve => upstream.close(resolve));
  });

  const client = new WorkerSocketClient(
    `ws://127.0.0.1:${center.port}/worker/ws`,
    wToken,
    { protocolVersion: 1, runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false }, workerId, hostname: "w", plugins: [{ id: "claude-code", capabilities: ["execute"], source: { kind: "local" } }] },
    msg => {
      if (msg.type === "proxy_req") tunnel.handleProxyReq(msg);
      else if (msg.type === "proxy_req_chunk") tunnel.handleProxyReqChunk(msg.requestId, msg.data);
      else if (msg.type === "proxy_req_end") tunnel.handleProxyReqEnd(msg.requestId);
      else if (msg.type === "proxy_abort") tunnel.handleProxyAbort(msg.requestId);
      else if (msg.type === "proxy_ws_open") tunnel.handleProxyWsOpen(msg);
      else if (msg.type === "proxy_ws_msg") tunnel.handleProxyWsMsg(msg);
      else if (msg.type === "proxy_ws_close") tunnel.handleProxyWsClose(msg);
    },
  );
  const tunnel = createWorkerTunnelHandler(m => client.send(m));
  Object.assign(resources, { client, tunnel });
  client.connect();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const list = await (await fetch(`http://127.0.0.1:${center.port}/workers`, { headers: { authorization: `Bearer ${cliToken}` } })).json();
    if (list.some(w => w.workerId === workerId && w.online)) break;
    await new Promise(r => setTimeout(r, 50));
  }

  const openRes = await fetch(`http://127.0.0.1:${center.port}/console/proxy/open`, {
    method: "POST",
    headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
    body: JSON.stringify({ workerId, port: upstream.address().port, path: "/" }),
  });
  assert.equal(openRes.status, 200);
  const slot = await openRes.json();
  assert.equal(slot.mode, "subdomain");
  const slotHost = new URL(slot.origin).host;

  // Hit the center TCP port with Host: <slotId>.preview.local for both HTTP & WebSocket
  // (using node:http since fetch/undici ignores a custom Host header).
  const rawHttp = (pathAndQuery, headers) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: center.port, path: pathAndQuery, method: "GET", headers }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
  const ticketUrl = new URL(slot.url);
  const ticketRes = await rawHttp(`${ticketUrl.pathname}${ticketUrl.search}`, { host: slotHost });
  assert.equal(ticketRes.status, 302);
  const slotCookie = ticketRes.headers["set-cookie"][0].split(";")[0];

  const httpRes = await rawHttp("/hello", { host: slotHost, cookie: slotCookie });
  assert.equal(httpRes.status, 200);
  assert.equal(httpRes.body, "sub-http-ok");

  const ws = new WebSocket(`ws://127.0.0.1:${center.port}/ws`, {
    headers: { host: slotHost, cookie: slotCookie },
  });
  resources.ws = ws;
  await once(ws, "open");
  ws.send("ping-sub");
  const [wsMsg] = await once(ws, "message");
  assert.equal(wsMsg.toString("utf8"), "sub-echo:ping-sub");
  ws.close();
  await once(ws, "close");
});

test("outputs endpoint filters missing center/online-worker files, keeps offline entries, and prunes on 404 read", { timeout: 15000 }, async t => {
  const { dir, workspaceDir, cliToken, workerId, workerToken: wToken } = setupFixture(t);
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir: dir });
  const resources = manageProxyTest(t, center);
  const base = `http://127.0.0.1:${center.port}`;

  const remoteDir = join(dir, "remote-docs");
  mkdirSync(remoteDir, { recursive: true });
  const keepRemote = join(remoteDir, "keep.md");
  const deletedRemote = join(remoteDir, "deleted.md");
  const missingDirRemote = join(dir, "removed-dir", "gone.md");
  const vanishLaterRemote = join(remoteDir, "vanish-later.md");
  writeFileSync(keepRemote, "# keep\n");
  writeFileSync(vanishLaterRemote, "# vanish later\n");

  const keepCenter = join(workspaceDir, "keep-center.md");
  writeFileSync(keepCenter, "# keep center\n");
  const deletedCenterRel = "deleted-center.md";

  const offlineWorkerId = "offline-worker-1";
  const offlineRemote = "/nonexistent/offline-note.md";

  const client = new WorkerSocketClient(
    `ws://127.0.0.1:${center.port}/worker/ws`,
    wToken,
    {
      protocolVersion: 1,
      runtime: { version: "test", build: null, node: "24", platform: "linux", arch: "x64", updatable: false },
      workerId,
      instanceId: randomUUID(),
      journalEpoch: randomUUID(),
      hostname: "w-docs",
      plugins: [{
        id: "claude-code",
        capabilities: ["execute"],
        source: { kind: "local" },
        contexts: [{ kind: "workspace", path: remoteDir, readable: true, resumable: true, writable: true }],
      }],
    },
    msg => {
      if (msg.type === "file_read") void tunnel.handleFileRead(msg);
      else if (msg.type === "file_abort") tunnel.handleFileAbort(msg.requestId);
      else if (msg.type === "fs_list") void tunnel.handleFsList(msg);
    },
  );
  const tunnel = createWorkerTunnelHandler(m => client.send(m));
  Object.assign(resources, { client, tunnel });
  client.connect();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const list = await (await fetch(`${base}/workers`, { headers: { authorization: `Bearer ${cliToken}` } })).json();
    if (list.some(w => w.workerId === workerId && w.online)) break;
    await new Promise(r => setTimeout(r, 50));
  }

  center.store.saveDialogue(null, [{
    id: `msg:${randomUUID()}`,
    role: "assistant",
    kind: "answer",
    text: [
      `sa-file://${workerId}${keepRemote}`,
      `sa-file://${workerId}${deletedRemote}`,
      `sa-file://${workerId}${missingDirRemote}`,
      `sa-file://${workerId}${vanishLaterRemote}`,
      `sa-file://center/keep-center.md`,
      `sa-file://center/${deletedCenterRel}`,
      `sa-file://${offlineWorkerId}${offlineRemote}`,
    ].join("\n"),
    createdAt: new Date().toISOString(),
  }]);

  const getOutputs = async () => {
    const res = await fetch(`${base}/console/outputs`, { headers: { authorization: `Bearer ${cliToken}` } });
    assert.equal(res.status, 200);
    return (await res.json()).outputs;
  };

  // First call caches remoteDir listing containing keep.md & vanish-later.md.
  const first = await getOutputs();
  const paths1 = new Set(first.map(o => `${o.workerId}:${o.path}`));
  assert.ok(paths1.has(`${workerId}:${keepRemote}`), "existing remote file should remain");
  assert.ok(paths1.has(`${workerId}:${vanishLaterRemote}`), "existing remote file should remain before deletion");
  assert.ok(!paths1.has(`${workerId}:${deletedRemote}`), "missing file in existing dir should be filtered out");
  assert.ok(!paths1.has(`${workerId}:${missingDirRemote}`), "file in missing dir should be filtered out");
  assert.ok(paths1.has("center:keep-center.md"), "existing center file should remain");
  assert.ok(!paths1.has(`center:${deletedCenterRel}`), "missing center file should be filtered out");
  assert.ok(paths1.has(`${offlineWorkerId}:${offlineRemote}`), "offline worker file should stay visible");

  // Delete vanish-later.md while the directory cache is still hot, then trigger a 404 read.
  rmSync(vanishLaterRemote);
  const readRes = await fetch(`${base}/console/files/${workerId}?path=${encodeURIComponent(vanishLaterRemote)}`, {
    headers: { authorization: `Bearer ${cliToken}` },
  });
  assert.equal(readRes.status, 404);

  // Immediately after 404, outputs must prune vanish-later.md without waiting for TTL expiry.
  const second = await getOutputs();
  const paths2 = new Set(second.map(o => `${o.workerId}:${o.path}`));
  assert.ok(paths2.has(`${workerId}:${keepRemote}`), "existing remote file should still remain");
  assert.ok(!paths2.has(`${workerId}:${vanishLaterRemote}`), "404-read file must be pruned immediately");
});

test("worker file proxy enforces authorizedRoots and rejects symlink escapes", async t => {
  const root = mkdtempSync(join(tmpdir(), "worker-scope-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceDir = join(root, "workspace");
  const outsideDir = join(root, "outside");
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const insideFile = join(workspaceDir, "ok.txt");
  const outsideFile = join(outsideDir, "secret.txt");
  writeFileSync(insideFile, "inside-ok");
  writeFileSync(outsideFile, "outside-secret");

  const escapeFileLink = join(workspaceDir, "escape.txt");
  const escapeDirLink = join(workspaceDir, "escape-dir");
  symlinkSync(outsideFile, escapeFileLink);
  symlinkSync(outsideDir, escapeDirLink);

  const sent = [];
  const tunnel = createWorkerTunnelHandler(m => sent.push(m), {
    allowFileRead: true,
    allowPortProxy: false,
    authorizedRoots: () => [workspaceDir],
  });
  t.after(() => tunnel.closeAll());

  const runRead = async (id, filePath, maxBytes) => {
    const start = sent.length;
    await tunnel.handleFileRead({ type: "file_read", requestId: id, path: filePath, maxBytes });
    for (let i = 0; i < 40; i++) {
      const slice = sent.slice(start);
      if (slice.some(m => m.type === "file_end" || m.type === "file_error")) return slice;
      await new Promise(r => setTimeout(r, 10));
    }
    return sent.slice(start);
  };

  const runList = async (id, dirPath) => {
    const start = sent.length;
    await tunnel.handleFsList({ type: "fs_list", requestId: id, path: dirPath });
    return sent.slice(start);
  };

  // Allowed read and listing inside workspace.
  const okRead = await runRead("r-ok", insideFile);
  assert.ok(okRead.some(m => m.type === "file_end"), "read inside workspace succeeds");
  const prefix = await runRead("r-prefix", insideFile, 6);
  assert.deepEqual(prefix.map(m => m.type), ["file_head", "file_chunk", "file_end"]);
  assert.equal(prefix[0].size, Buffer.byteLength("inside-ok"), "a project excerpt reports the original file size");
  assert.equal(Buffer.from(prefix[1].data, "base64").toString(), "inside");
  const okList = await runList("l-ok", workspaceDir);
  assert.ok(okList.some(m => m.type === "fs_result"), "list inside workspace succeeds");

  // Out-of-scope existing file, nonexistent path, and directory are rejected with 403.
  const outRead = await runRead("r-out", outsideFile);
  assert.equal(outRead.find(m => m.type === "file_error")?.status, 403);
  const outMissing = await runRead("r-missing", join(outsideDir, "does-not-exist.txt"));
  assert.equal(outMissing.find(m => m.type === "file_error")?.status, 403);
  const outList = await runList("l-out", outsideDir);
  assert.equal(outList.find(m => m.type === "fs_error")?.status, 403);

  // Symlink escapes pointing outside workspace are rejected with 403.
  const linkRead = await runRead("r-link", escapeFileLink);
  assert.equal(linkRead.find(m => m.type === "file_error")?.status, 403);
  const linkList = await runList("l-link", escapeDirLink);
  assert.equal(linkList.find(m => m.type === "fs_error")?.status, 403);
});

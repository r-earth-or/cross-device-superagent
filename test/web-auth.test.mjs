import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { get as httpGet } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createNetServer } from "node:net";
import { spawnSync } from "node:child_process";
import WebSocket from "ws";
import { startCenter } from "../dist/center/index.js";
import { CONSOLE_SUBPROTOCOL } from "../dist/center/console-events.js";

function fixtureEnv(t, dir) {
  const agentDir = join(dir, "pi");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { localtest: {
    baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "test",
    models: [{ id: "unused", name: "Unused in web auth test" }],
  } } }));
  const env = {
    SUPERAGENT_CLI_TOKEN: randomUUID(),
    SUPERAGENT_PI_PROVIDER: "localtest",
    SUPERAGENT_PI_MODEL: "unused",
    PI_CODING_AGENT_DIR: agentDir,
  };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  return env;
}

// Tests use a one-second window and a 3-attempt budget so the throttle is
// observable without waiting out the production 60-second window.
function boot(t, dir) {
  return startCenter({ host: "127.0.0.1", port: 0, stateDir: dir, webRateLimit: { windowMs: 1000, maxAttempts: 3 } }).then(center => {
    t.after(async () => { await center.close(); });
    return center;
  });
}

const initialPassword = dir => readFileSync(join(dir, "initial-password.txt"), "utf8").trim();

/** Log in with the initial password, complete the forced change, and log in again. */
async function activeSession(center, dir, newPassword = "changed-password-1") {
  const password = initialPassword(dir);
  const first = await (await webPost(center, "/web/login", { password })).json();
  const changed = await webPost(center, "/web/password", { currentPassword: password, newPassword },
    { authorization: `Bearer ${first.token}` });
  assert.equal(changed.status, 200);
  const again = await webPost(center, "/web/login", { password: newPassword });
  assert.equal(again.status, 200);
  const body = await again.json();
  assert.equal(body.mustChangePassword, false);
  return { token: body.token, password: newPassword, initial: password, initialToken: first.token };
}

function webPost(center, path, body, headers = {}) {
  return fetch(`http://127.0.0.1:${center.port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-superagent-web": "1", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("web auth: initial password lifecycle, sessions, CSRF and static serving", { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "m2-web-auth-"));
  const env = fixtureEnv(t, dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const center = await boot(t, dir);

  // First boot generates a readable initial password, written 0600 to stateDir.
  assert.ok(existsSync(join(dir, "initial-password.txt")));
  const password = initialPassword(dir);
  assert.match(password, /^[a-z2-9]{12}$/);
  assert.equal(center.store.getMeta("web.initialPasswordPending"), "1");
  assert.match(center.store.getMeta("web.passwordHash"), /^scrypt:/);

  // GET / without a session serves the login shell.
  const anon = await fetch(`http://127.0.0.1:${center.port}/`);
  assert.equal(anon.status, 200);
  const loginHtml = await anon.text();
  assert.match(loginHtml, /登录/);
  assert.match(loginHtml, /data-initial-password="1"/);
  assert.equal(anon.headers.get("content-security-policy"), "default-src 'self'");
  assert.equal(anon.headers.get("x-content-type-options"), "nosniff");
  assert.equal(anon.headers.get("cache-control"), "no-store");

  // CSRF guard: state-changing endpoints require the custom header.
  const noHeader = await fetch(`http://127.0.0.1:${center.port}/web/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  assert.equal(noHeader.status, 403);

  // Wrong password is rejected; a rate limit kicks in after repeated failures.
  const wrong = await webPost(center, "/web/login", { password: "wrong-password" });
  assert.equal(wrong.status, 401);
  const wrong2 = await webPost(center, "/web/login", { password: "wrong-password" });
  assert.equal(wrong2.status, 401);
  const wrong3 = await webPost(center, "/web/login", { password: "wrong-password" });
  assert.equal(wrong3.status, 401);
  const limited = await webPost(center, "/web/login", { password });
  assert.equal(limited.status, 429);
  // Wait out the one-second rate limit window before continuing.
  await new Promise(resolve => setTimeout(resolve, 1100));

  // Correct password yields a bearer token, a HttpOnly cookie, and the
  // must-change-password flag while the initial password is pending.
  const login = await webPost(center, "/web/login", { password });
  assert.equal(login.status, 200);
  const session = await login.json();
  assert.match(session.token, /^[0-9a-f]{64}$/);
  assert.equal(session.mustChangePassword, true);
  const cookie = login.headers.get("set-cookie");
  assert.match(cookie, /^superagent_web=[0-9a-f]{64}/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);

  // While the initial password is pending, GET / keeps serving the login
  // shell (with its forced change form), never the workbench.
  const pendingShell = await fetch(`http://127.0.0.1:${center.port}/`, {
    headers: { cookie: `superagent_web=${session.token}` },
  });
  assert.doesNotMatch(await pendingShell.text(), /id="workbench-app"/);

  // Static assets are served, but path traversal is rejected. Use raw HTTP
  // paths here: fetch() would normalize dot segments away client-side before
  // the request ever reaches the server, which would test nothing.
  const css = await fetch(`http://127.0.0.1:${center.port}/web/static/style.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type"), /text\/css/);
  const raw = path => new Promise((resolve, reject) => {
    const request = httpGet({ host: "127.0.0.1", port: center.port, path }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject);
  });
  for (const attempt of ["/web/static/../../center/index.js", "/web/static/..%2f..%2fcenter.db", "/web/static/../../../etc/passwd"]) {
    const traversal = await raw(attempt);
    assert.notEqual(traversal.status, 200, `traversal not served: ${attempt}`);
    assert.equal(traversal.body.includes("root:"), false);
  }
  assert.equal((await fetch(`http://127.0.0.1:${center.port}/web/static/nope.js`)).status, 404);

  // Nor is the console API reachable with a pending-password session.
  const consolePending = await fetch(`http://127.0.0.1:${center.port}/console`, {
    headers: { cookie: `superagent_web=${session.token}` },
  });
  assert.equal(consolePending.status, 403);
  assert.equal((await consolePending.json()).error, "password change required");
  const detailPending = await fetch(`http://127.0.0.1:${center.port}/console/tasks/00000000-0000-4000-8000-000000000000`, {
    headers: { cookie: `superagent_web=${session.token}` },
  });
  assert.equal(detailPending.status, 403);
  const consoleWrong = await fetch(`http://127.0.0.1:${center.port}/console`, {
    headers: { authorization: "Bearer nope" },
  });
  assert.equal(consoleWrong.status, 401);

  // Changing the password invalidates every session, clears the pending flag,
  // and removes the initial password file.
  const weak = await webPost(center, "/web/password", { currentPassword: password, newPassword: "short" },
    { authorization: `Bearer ${session.token}` });
  assert.equal(weak.status, 400);
  const wrongCurrent = await webPost(center, "/web/password", { currentPassword: "nope", newPassword: "new-password-1" },
    { authorization: `Bearer ${session.token}` });
  assert.equal(wrongCurrent.status, 401);
  const unauthenticated = await webPost(center, "/web/password", { currentPassword: password, newPassword: "new-password-1" });
  assert.equal(unauthenticated.status, 401);
  const changed = await webPost(center, "/web/password", { currentPassword: password, newPassword: "new-password-1" },
    { authorization: `Bearer ${session.token}` });
  assert.equal(changed.status, 200);
  assert.equal(center.store.getMeta("web.initialPasswordPending"), "0");
  assert.equal(existsSync(join(dir, "initial-password.txt")), false);

  // After initial password change, anonymous GET / no longer sets data-initial-password.
  const postChangeLogin = await fetch(`http://127.0.0.1:${center.port}/`);
  assert.equal(postChangeLogin.status, 200);
  const postChangeHtml = await postChangeLogin.text();
  assert.doesNotMatch(postChangeHtml, /data-initial-password="1"/);

  // The old session is dead everywhere: web page, console HTTP API.
  const oldSession = await fetch(`http://127.0.0.1:${center.port}/`, {
    headers: { cookie: `superagent_web=${session.token}` },
  });
  assert.match(await oldSession.text(), /登录/);
  const oldConsole = await fetch(`http://127.0.0.1:${center.port}/console`, {
    headers: { authorization: `Bearer ${session.token}` },
  });
  assert.equal(oldConsole.status, 401);

  // The new password logs in without the must-change flag; the old one fails.
  await new Promise(resolve => setTimeout(resolve, 1100));
  const stale = await webPost(center, "/web/login", { password });
  assert.equal(stale.status, 401);
  await new Promise(resolve => setTimeout(resolve, 1100));
  const relogin = await webPost(center, "/web/login", { password: "new-password-1" });
  assert.equal(relogin.status, 200);
  const active = await relogin.json();
  assert.equal(active.mustChangePassword, false);

  // Authenticated GET / now serves the workbench shell (cookie or bearer both work).
  const withCookie = await fetch(`http://127.0.0.1:${center.port}/`, {
    headers: { cookie: `superagent_web=${active.token}` },
  });
  assert.match(await withCookie.text(), /id="workbench-app"/);
  const withBearer = await fetch(`http://127.0.0.1:${center.port}/`, {
    headers: { authorization: `Bearer ${active.token}` },
  });
  assert.match(await withBearer.text(), /id="workbench-app"/);

  // The web session token authorizes the console HTTP API exactly like the CLI token.
  const consoleAsWeb = await fetch(`http://127.0.0.1:${center.port}/console`, {
    headers: { authorization: `Bearer ${active.token}` },
  });
  assert.equal(consoleAsWeb.status, 200);
  const consoleViaCookie = await fetch(`http://127.0.0.1:${center.port}/console`, {
    headers: { cookie: `superagent_web=${active.token}` },
  });
  assert.equal(consoleViaCookie.status, 200);

  // State-changing console calls with a web session require the CSRF header;
  // the CLI token does not.
  const consolePost = (headers) => fetch(`http://127.0.0.1:${center.port}/console/messages`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}",
  });
  assert.equal((await consolePost({ cookie: `superagent_web=${active.token}` })).status, 403);
  assert.equal((await consolePost({ cookie: `superagent_web=${active.token}`, "x-superagent-web": "1" })).status, 400);
  assert.equal((await consolePost({ authorization: `Bearer ${env.SUPERAGENT_CLI_TOKEN}` })).status, 400);
});

test("web session token authorizes the console events WebSocket", { timeout: 15000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "m2-web-ws-"));
  const env = fixtureEnv(t, dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const center = await boot(t, dir);
  const address = `127.0.0.1:${center.port}`;
  const url = `ws://${address}/console/events`;
  const cookieHdr = value => ({ cookie: `superagent_web=${value}`, origin: `http://${address}` });

  // A session opened with the still-pending initial password cannot subscribe.
  const pendingLogin = await webPost(center, "/web/login", { password: initialPassword(dir) });
  const pendingToken = (await pendingLogin.json()).token;
  const pendingWs = new WebSocket(url, [CONSOLE_SUBPROTOCOL], { headers: cookieHdr(pendingToken) });
  const [pendingError] = await once(pendingWs, "error");
  assert.match(pendingError.message, /401/);

  const { token, password } = await activeSession(center, dir);

  // Browser cookie auth with CONSOLE_SUBPROTOCOL succeeds.
  const ws = new WebSocket(url, [CONSOLE_SUBPROTOCOL], { headers: cookieHdr(token) });
  const [frame] = await once(ws, "message");
  assert.deepEqual(JSON.parse(frame.toString()), { type: "ready" });
  const closing = once(ws, "close");
  ws.close();
  await closing;

  // Authorization header works as well.
  const headerWs = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
  const [headerFrame] = await once(headerWs, "message");
  assert.deepEqual(JSON.parse(headerFrame.toString()), { type: "ready" });
  const headerClosing = once(headerWs, "close");
  headerWs.close();
  await headerClosing;

  // A random token is rejected, legacy bearer subprotocol without cookie/header is rejected, and the CLI token keeps working.
  const bad = new WebSocket(url, [CONSOLE_SUBPROTOCOL], { headers: cookieHdr("nope") });
  const [badError] = await once(bad, "error");
  assert.match(badError.message, /401/);
  const legacyProto = new WebSocket(url, [CONSOLE_SUBPROTOCOL, "bearer." + Buffer.from(token).toString("base64url")], { origin: `http://${address}` });
  const [legacyError] = await once(legacyProto, "error");
  assert.match(legacyError.message, /401/);
  const cli = new WebSocket(url, [CONSOLE_SUBPROTOCOL], { headers: { authorization: `Bearer ${env.SUPERAGENT_CLI_TOKEN}`, origin: `http://${address}` } });
  const [cliFrame] = await once(cli, "message");
  assert.deepEqual(JSON.parse(cliFrame.toString()), { type: "ready" });
  const cliClosing = once(cli, "close");
  cli.close();
  await cliClosing;

  // After a password change the web token no longer authorizes the socket.
  const changed = await webPost(center, "/web/password", { currentPassword: password, newPassword: "rotated-password" },
    { authorization: `Bearer ${token}` });
  assert.equal(changed.status, 200);
  const stale = new WebSocket(url, [CONSOLE_SUBPROTOCOL], { headers: cookieHdr(token) });
  const [staleError] = await once(stale, "error");
  assert.match(staleError.message, /401/);
});

test("logout and password change close established events sockets", { timeout: 15000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "m2-web-revoke-"));
  fixtureEnv(t, dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const center = await boot(t, dir);
  const address = `127.0.0.1:${center.port}`;
  const url = `ws://${address}/console/events`;
  const cookieHdr = value => ({ cookie: `superagent_web=${value}`, origin: `http://${address}` });
  const { token, password } = await activeSession(center, dir);

  // A socket upgraded with the session token closes when that session logs out.
  const logoutWs = new WebSocket(url, [CONSOLE_SUBPROTOCOL], { headers: cookieHdr(token) });
  assert.deepEqual(JSON.parse((await once(logoutWs, "message"))[0].toString()), { type: "ready" });
  const logoutClose = once(logoutWs, "close");
  await webPost(center, "/web/logout", undefined, { authorization: `Bearer ${token}` });
  await logoutClose;

  // A password change ends every established socket authenticated by any web session.
  const relogin = await webPost(center, "/web/login", { password });
  assert.equal(relogin.status, 200);
  const token2 = (await relogin.json()).token;
  const changeWs = new WebSocket(url, [CONSOLE_SUBPROTOCOL], { headers: cookieHdr(token2) });
  assert.deepEqual(JSON.parse((await once(changeWs, "message"))[0].toString()), { type: "ready" });
  const changeClose = once(changeWs, "close");
  const changed = await webPost(center, "/web/password", { currentPassword: password, newPassword: "rotated-password-1" },
    { authorization: `Bearer ${token2}` });
  assert.equal(changed.status, 200);
  await changeClose;
});

test("web auth input validation: non-string and oversized passwords are 400", { timeout: 15000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "m2-web-validation-"));
  fixtureEnv(t, dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const center = await boot(t, dir);
  const { token } = await activeSession(center, dir);

  // String({}) coercion bugs: objects/numbers/arrays must never become passwords.
  for (const bad of [{}, [], 42, null, { toString: () => "x" }]) {
    const login = await webPost(center, "/web/login", { password: bad });
    assert.equal(login.status, 400, `login password ${JSON.stringify(bad)}`);
    const change = await webPost(center, "/web/password", { currentPassword: "changed-password-1", newPassword: bad },
      { authorization: `Bearer ${token}` });
    assert.equal(change.status, 400, `newPassword ${JSON.stringify(bad)}`);
  }
  const nonStringCurrent = await webPost(center, "/web/password", { currentPassword: {}, newPassword: "long-enough-1" },
    { authorization: `Bearer ${token}` });
  assert.equal(nonStringCurrent.status, 400);

  // Oversized passwords are rejected before hashing, on both endpoints.
  const oversized = "x".repeat(1025);
  const bigLogin = await webPost(center, "/web/login", { password: oversized });
  assert.equal(bigLogin.status, 400);
  const bigChange = await webPost(center, "/web/password", { currentPassword: "changed-password-1", newPassword: oversized },
    { authorization: `Bearer ${token}` });
  assert.equal(bigChange.status, 400);
  const bigCurrent = await webPost(center, "/web/password", { currentPassword: oversized, newPassword: "long-enough-1" },
    { authorization: `Bearer ${token}` });
  assert.equal(bigCurrent.status, 400);

  // A 1024-character password is still within bounds.
  const maxed = "y".repeat(1024);
  const maxChange = await webPost(center, "/web/password", { currentPassword: "changed-password-1", newPassword: maxed },
    { authorization: `Bearer ${token}` });
  assert.equal(maxChange.status, 200);
});

test("/web/password is throttled like login", { timeout: 15000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "m2-web-pwlimit-"));
  fixtureEnv(t, dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const center = await boot(t, dir);
  const { token } = await activeSession(center, dir);

  // Three wrong current passwords exhaust the shared per-IP budget; the next
  // attempt is 429 even with the correct current password.
  for (let i = 0; i < 3; i++) {
    const wrong = await webPost(center, "/web/password", { currentPassword: "nope-nope-nope", newPassword: "long-enough-1" },
      { authorization: `Bearer ${token}` });
    assert.equal(wrong.status, 401);
  }
  const limited = await webPost(center, "/web/password", { currentPassword: "changed-password-1", newPassword: "long-enough-1" },
    { authorization: `Bearer ${token}` });
  assert.equal(limited.status, 429);
  const limitedLogin = await webPost(center, "/web/login", { password: "changed-password-1" });
  assert.equal(limitedLogin.status, 429);
});

test("web endpoints map body parse failures to 400/413, not 500", { timeout: 15000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "m2-web-bodyerror-"));
  fixtureEnv(t, dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const center = await boot(t, dir);

  const invalidJson = await fetch(`http://127.0.0.1:${center.port}/web/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-superagent-web": "1" },
    body: "{not json",
  });
  assert.equal(invalidJson.status, 400);

  const oversized = await fetch(`http://127.0.0.1:${center.port}/web/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-superagent-web": "1" },
    body: JSON.stringify({ password: "x".repeat(200 * 1024) }),
  });
  assert.equal(oversized.status, 413);
});

test("logout invalidates the session", { timeout: 15000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "m2-web-logout-"));
  fixtureEnv(t, dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const center = await boot(t, dir);
  const { token } = await activeSession(center, dir);
  const before = await fetch(`http://127.0.0.1:${center.port}/`, { headers: { authorization: `Bearer ${token}` } });
  assert.match(await before.text(), /工作台/);
  const logout = await webPost(center, "/web/logout", undefined, { authorization: `Bearer ${token}` });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  const after = await fetch(`http://127.0.0.1:${center.port}/`, { headers: { authorization: `Bearer ${token}` } });
  assert.match(await after.text(), /登录/);
  // Logging out without a session is unauthorized.
  const anonLogout = await webPost(center, "/web/logout", undefined);
  assert.equal(anonLogout.status, 401);
});

test("workbench cookies and session expiry survive center restarts", { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "web-session-restart-"));
  fixtureEnv(t, dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = await boot(t, dir);
  const { password } = await activeSession(first, dir);
  const login = await webPost(first, "/web/login", { password });
  assert.equal(login.status, 200);
  const { token } = await login.json();
  const cookieHeader = login.headers.get("set-cookie");
  assert.match(cookieHeader, /Max-Age=2592000/);
  const cookie = cookieHeader.split(";")[0];
  const hash = createHash("sha256").update(token).digest("hex");
  const storedSession = center => center.store.db.prepare("SELECT token_hash, expires_at FROM web_sessions WHERE token_hash = ?").get(hash);
  assert.equal(storedSession(first).token_hash, hash);
  assert.equal(first.store.db.prepare("SELECT 1 FROM web_sessions WHERE token_hash = ?").get(token), undefined);
  const soon = Date.now() + 60_000;
  first.store.db.prepare("UPDATE web_sessions SET expires_at = ? WHERE token_hash = ?").run(soon, hash);
  await first.close();

  const second = await boot(t, dir);
  assert.equal(storedSession(second).expires_at, soon);
  const overview = await fetch(`http://127.0.0.1:${second.port}/console`, { headers: { cookie } });
  assert.equal(overview.status, 200);
  assert.equal(overview.headers.get("set-cookie").split(";")[0], cookie);
  assert.match(overview.headers.get("set-cookie"), /Max-Age=2592000/);
  await overview.text();
  const renewed = storedSession(second).expires_at;
  assert.ok(renewed > soon);
  await second.close();

  const third = await boot(t, dir);
  assert.equal(storedSession(third).expires_at, renewed);
  const page = await fetch(`http://127.0.0.1:${third.port}/`, { headers: { cookie } });
  assert.match(await page.text(), /工作台/);
  const logout = await webPost(third, "/web/logout", undefined, { cookie });
  assert.equal(logout.status, 200);
  assert.equal(storedSession(third), undefined);
  const otherLogin = await webPost(third, "/web/login", { password });
  assert.equal(otherLogin.status, 200);
  const otherSession = await otherLogin.json();
  third.store.db.prepare("UPDATE web_sessions SET expires_at = ?").run(Date.now() - 1);
  await third.close();

  const fourth = await boot(t, dir);
  for (const rejected of [token, otherSession.token]) {
    const response = await fetch(`http://127.0.0.1:${fourth.port}/console`, {
      headers: { cookie: `superagent_web=${rejected}` },
    });
    assert.equal(response.status, 401);
    await response.text();
  }
  assert.equal(fourth.store.db.prepare("SELECT count(*) AS count FROM web_sessions").get().count, 0);
});

test("an optional TLS listener serves login with a Secure cookie and the events socket", { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "web-tls-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  fixtureEnv(t, dir);
  const key = join(dir, "tls.key");
  const cert = join(dir, "tls.crt");
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert]);
  if (made.status !== 0) return t.skip("openssl unavailable");
  const probe = createNetServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const tlsPort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const center = await startCenter({ host: "127.0.0.1", port: 0, stateDir: dir, tls: { host: "127.0.0.1", port: tlsPort, key, cert } });
  t.after(async () => { await center.close(); });
  const ca = readFileSync(cert);
  const base = `https://127.0.0.1:${tlsPort}`;
  const request = (method, path, body, headers = {}) => new Promise((resolve, reject) => {
    const req = httpsRequest(`${base}${path}`, { method, ca, headers: { "content-type": "application/json", "x-superagent-web": "1", ...headers } }, res => {
      let text = "";
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  const password = readFileSync(join(dir, "initial-password.txt"), "utf8").trim();
  const login = await request("POST", "/web/login", { password });
  assert.equal(login.status, 200);
  const setCookie = String(login.headers["set-cookie"]);
  assert.match(setCookie, /; Secure/, "TLS logins mark the session cookie Secure");
  const cookie = setCookie.split(";")[0];
  const changed = await request("POST", "/web/password", { currentPassword: password, newPassword: "tls-password-1" },
    { cookie });
  assert.equal(changed.status, 200);
  const relogin = await request("POST", "/web/login", { password: "tls-password-1" });
  const session = String(relogin.headers["set-cookie"]).split(";")[0];
  const ws = new WebSocket(`wss://127.0.0.1:${tlsPort}/console/events`, [CONSOLE_SUBPROTOCOL], {
    ca, headers: { origin: base, cookie: session },
  });
  const [raw] = await once(ws, "message");
  assert.equal(JSON.parse(String(raw)).type, "ready");
  ws.close();
  const plain = await new Promise(resolve => httpGet(`http://127.0.0.1:${center.port}/`, res => { res.resume(); resolve(res.statusCode); }));
  assert.equal(plain, 200, "the plain loopback listener keeps serving");
});

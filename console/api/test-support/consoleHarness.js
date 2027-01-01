import nodeTest from "node:test";
import { createServer as createTcpServer } from "node:net";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Starts a real Console for the tests of the Kynes map (kynesMapProxy.test.js).

const apiRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

// ---- ports ----
//
// getFreePort() opens a listener on port 0 and closes it again, so nothing holds the port between two
// calls and the kernel can hand the same number out twice: the Console's port and a fake server's port
// came out equal in about 1 set of three picks in 2500 on Linux, the fake bound first (the Console
// takes far longer to boot), the Console died with EADDRINUSE and the fake answered /api/health with
// 200, so a bare health wait passed on the wrong server. Three layers close this:
//   1. the allocator never hands out a number twice in one process;
//   2. waitForHealth counts an answer only once the Console started for that port says it is
//      listening there, and reports a port that was taken (code PORT_TAKEN);
//   3. test() runs a test body again on new ports when it hit PORT_TAKEN (fakes report it too, via
//      listenOn).

// Hands out ports from `pick` (an async function returning a free port), never one it handed out before.
export function createPortAllocator(pick, { attempts = 50 } = {}) {
  const handedOut = new Set();
  return async function allocate() {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const port = await pick();
      if (!handedOut.has(port)) {
        handedOut.add(port);
        return port;
      }
    }
    throw new Error(`no port that was not handed out before after ${attempts} tries`);
  };
}

function pickKernelPort() {
  return new Promise((resolve, reject) => {
    const s = createTcpServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}

export const getFreePort = createPortAllocator(pickKernelPort);

function portTaken(port) {
  return Object.assign(new Error(`port ${port} was taken by another process before it could be used`), { code: "PORT_TAKEN" });
}

// Binds a fake server to its port; a port somebody else got first rejects with PORT_TAKEN instead of
// raising an uncaught error. Resolves with `value` (default: the server).
export function listenOn(server, port, value = server) {
  return new Promise((resolve, reject) => {
    server.once("error", (error) => reject(error.code === "EADDRINUSE" ? portTaken(port) : error));
    server.listen(port, "127.0.0.1", () => resolve(value));
  });
}

// Runs `body`, and again on new ports when it failed with PORT_TAKEN, up to `attempts` tries in all.
// Any other error fails at once.
export async function retryWhenPortTaken(body, attempts = 4) {
  for (let attempt = 1; ; attempt += 1) {
    try { return await body(); } catch (error) {
      if (error?.code !== "PORT_TAKEN" || attempt >= attempts) throw error;
    }
  }
}

// node:test's test(), with a body that hit PORT_TAKEN run again from the top. Same call forms:
// test(name, fn) and test(name, options, fn); the body gets the TestContext.
export function test(name, optionsOrBody, maybeBody) {
  const [options, body] = typeof optionsOrBody === "function" ? [undefined, optionsOrBody] : [optionsOrBody, maybeBody];
  const run = (t) => retryWhenPortTaken(() => body(t));
  return options ? nodeTest(name, options, run) : nodeTest(name, run);
}

// ---- starting a Console ----

// The Console each port was handed to, so a wait can tell whose server answers on it.
const consolesByPort = new Map();

// Captures a spawned Console's output and remembers it by port. `logs()` returns everything the child
// wrote -- surface it in assertion messages when a boot or a request fails, otherwise the child's real
// error (EADDRINUSE, a config stack trace) is deleted along with the temp dir and the failure is
// undiagnosable. `closed` resolves once its output streams have ended.
export function trackConsole(port, child) {
  let logs = "";
  child.stdout?.on("data", (c) => { logs += c; });
  child.stderr?.on("data", (c) => { logs += c; });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const started = { child, logs: () => logs, closed };
  consolesByPort.set(port, started);
  return started;
}

// Spawns a console against an isolated DUNE_DOCKER_DIR.
export function startConsole(port, tempDir, extraEnv = {}) {
  const child = spawn(process.execPath, ["server.js"], {
    cwd: apiRoot,
    env: { ...process.env, DUNE_DOCKER_DIR: tempDir, ADMIN_BIND_PORT: String(port), ADMIN_SECURE_COOKIES: "0", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return trackConsole(port, child);
}

// Waits until the Console started for this port says it is listening there. If it exits first it
// throws: PORT_TAKEN when the log shows EADDRINUSE, CONSOLE_EXITED otherwise (with the log tail).
// A port nobody started a Console on (no trackConsole) is not checked.
export async function waitForListening(port, timeoutMs = 20000) {
  const owner = consolesByPort.get(port);
  if (!owner) return;
  const listening = new RegExp(`API listening on http://[^\\s]*:${port}\\b`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (owner.child.exitCode !== null || owner.child.signalCode !== null) {
      await Promise.race([owner.closed, new Promise((r) => setTimeout(r, 1000))]);
      if (owner.logs().includes("EADDRINUSE")) throw portTaken(port);
      throw Object.assign(
        new Error(`console exited with ${owner.child.exitCode ?? owner.child.signalCode} before it was listening:\n${owner.logs().slice(-2000)}`),
        { code: "CONSOLE_EXITED" }
      );
    }
    if (listening.test(owner.logs())) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`console did not start listening within ${timeoutMs}ms. Console output:\n${owner.logs()}`);
}

// Waits until the Console started for this port is listening and answers /api/health. An answer on the
// port from anything else does not count (see the note on ports above).
export async function waitForHealth(port, timeoutMs = 20000, logs = () => "") {
  const deadline = Date.now() + timeoutMs;
  await waitForListening(port, timeoutMs);
  while (Date.now() < deadline) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  // Include the child's own output: without it this throw says only that the
  // console did not start, never why.
  throw new Error(`console did not become healthy within ${timeoutMs}ms. Console output:\n${(consolesByPort.get(port)?.logs ?? logs)()}`);
}

export async function stopProcess(child) {
  // exitCode stays null when a child is reaped by a signal, so signalCode has to
  // be checked too -- otherwise the `once("exit")` below never fires again and
  // every such teardown pays the full timeout.
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  let timer;
  const exited = new Promise((r) => child.once("exit", r));
  const timedOut = new Promise((r) => { timer = setTimeout(() => r("timeout"), 5000); });
  const result = await Promise.race([exited, timedOut]);
  clearTimeout(timer); // Promise.race does not cancel the loser; an uncleared
                       // timer keeps the event loop alive after the suite ends.
  if (result === "timeout") {
    // Resolving while the child still runs lets the caller's rmSync delete the
    // live server's data directory out from under it. Escalate instead.
    child.kill("SIGKILL");
    await Promise.race([new Promise((r) => child.once("exit", r)), new Promise((r) => setTimeout(r, 2000))]);
  }
}

export function cookieFrom(res, name = "asc_session") {
  const entry = (res.headers.getSetCookie() || []).find((v) => v.startsWith(`${name}=`));
  return entry ? entry.split(";")[0].slice(name.length + 1) : null;
}

export function api(port, path, { method = "POST", cookie, csrf, body } = {}) {
  const headers = { "content-type": "application/json" };
  if (cookie) headers.cookie = `asc_session=${cookie}`;
  if (csrf) headers["x-csrf-token"] = csrf;
  return fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: "manual" });
}

export async function login(port, body) {
  const res = await api(port, "/api/auth/login", { body });
  const parsed = await res.json();
  return { status: res.status, cookie: cookieFrom(res), csrf: parsed.csrfToken, body: parsed };
}

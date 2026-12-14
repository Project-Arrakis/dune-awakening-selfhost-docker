// The port and start-up helpers the Console integration tests share (test-support/consoleHarness.js).
// What they guard against (#1631, #1650): getFreePort() used to hand the same port out twice in one
// test, a fake server then held the Console's port, the Console died with EADDRINUSE, and the fake's
// 200 on /api/health made a bare health wait pass on the wrong server.

import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createPortAllocator,
  getFreePort,
  listenOn,
  retryWhenPortTaken,
  startConsole,
  stopProcess,
  trackConsole,
  waitForHealth,
  waitForListening,
} from "../test-support/consoleHarness.js";

const taken = () => Object.assign(new Error("port taken"), { code: "PORT_TAKEN" });

function listening(server, port) {
  return new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
}

test("the port allocator never hands out a number twice, even when the kernel picks it again", async () => {
  const picks = [5, 5, 6, 5, 6, 7];
  const allocate = createPortAllocator(async () => picks.shift());
  assert.deepEqual([await allocate(), await allocate(), await allocate()], [5, 6, 7]);
});

test("the port allocator gives up when it only ever gets numbers it handed out before", async () => {
  const allocate = createPortAllocator(async () => 9, { attempts: 3 });
  assert.equal(await allocate(), 9);
  await assert.rejects(allocate(), /no port that was not handed out before/);
});

test("getFreePort gives different ports in a run of picks", async () => {
  const ports = [];
  for (let i = 0; i < 200; i += 1) ports.push(await getFreePort());
  assert.equal(new Set(ports).size, ports.length);
});

test("a console whose port another server already holds is reported as taken, never mistaken for healthy", async () => {
  const port = await getFreePort();
  const squatter = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await listening(squatter, port);
  const tempDir = mkdtempSync(join(tmpdir(), "console-harness-porttaken-"));
  const console_ = startConsole(port, tempDir);
  try {
    await assert.rejects(waitForHealth(port, 15000), (error) => error.code === "PORT_TAKEN");
  } finally {
    await stopProcess(console_.child);
    await new Promise((resolve) => { squatter.closeAllConnections?.(); squatter.close(resolve); });
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("a console that exits for another reason is reported as exited, with its output", async () => {
  const port = await getFreePort();
  const child = spawn(process.execPath, ["-e", "console.error('boom'); process.exit(3)"], { stdio: ["ignore", "pipe", "pipe"] });
  trackConsole(port, child);
  await assert.rejects(
    waitForListening(port, 10000),
    (error) => error.code === "CONSOLE_EXITED" && /boom/.test(error.message)
  );
});

test("listenOn reports a port somebody else holds as PORT_TAKEN and otherwise resolves with its value", async () => {
  const port = await getFreePort();
  const first = createServer();
  assert.equal(await listenOn(first, port, "bound"), "bound");
  try {
    await assert.rejects(listenOn(createServer(), port), (error) => error.code === "PORT_TAKEN");
  } finally {
    await new Promise((resolve) => first.close(resolve));
  }
});

test("retryWhenPortTaken runs a body again after a taken port, gives up after four tries, and leaves other errors alone", async () => {
  let runs = 0;
  assert.equal(await retryWhenPortTaken(async () => { runs += 1; if (runs < 3) throw taken(); return "done"; }), "done");
  assert.equal(runs, 3, "two taken ports, then a clean third run");

  runs = 0;
  await assert.rejects(retryWhenPortTaken(async () => { runs += 1; throw taken(); }), (error) => error.code === "PORT_TAKEN");
  assert.equal(runs, 4, "a port that stays taken is reported after four tries, not retried forever");

  runs = 0;
  await assert.rejects(retryWhenPortTaken(async () => { runs += 1; throw new Error("real failure"); }), /real failure/);
  assert.equal(runs, 1, "any other error fails at once");
});

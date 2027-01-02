// The route in server.js itself: what the page gets when it asks what players
// have in the copies of a map that a lower number would remove.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getFreePort, test, trackConsole, waitForHealth } from "../test-support/consoleHarness.js";

const apiRoot = resolve(import.meta.dirname, "..", "src");

async function withConsole(script, env, check) {
  const root = mkdtempSync(join(tmpdir(), "dune-removal-route-"));
  mkdirSync(join(root, "runtime/scripts"), { recursive: true });
  writeFileSync(join(root, "runtime/scripts/dune"), script, { mode: 0o700 });
  const port = await getFreePort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd: apiRoot, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, DUNE_DOCKER_DIR: root, ADMIN_BIND_HOST: "127.0.0.1", ADMIN_BIND_PORT: String(port), ADMIN_AUTH_DISABLED: "1", ...env }
  });
  const exited = new Promise((done) => child.once("exit", done));
  trackConsole(port, child);
  const ask = async (query) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/maps/removal-preview?${query}`);
    return { status: response.status, body: await response.json() };
  };
  try {
    await waitForHealth(port);
    await check(ask, () => readFileSync(join(root, "calls"), "utf8").trim().split("\n"));
  } finally {
    child.kill();
    await exited;
    rmSync(root, { recursive: true, force: true });
  }
}

const ANSWER = { map: "Survival_1", online: 2, copies: [{ copy: 1, read: true, count: 2, things: [{ kind: "buildings", count: 2 }] }], confirm: "1:2" };
const SCRIPT = `#!/bin/sh
case "$*" in
  "sietches removal-preview Survival_1 1") echo look >> calls; sleep 1; echo '${JSON.stringify(ANSWER)}' ;;
  "sietches removal-preview Survival_1 2") echo "Refused: the list of copies of Survival_1 could not be read." >&2; exit 1 ;;
  "sietches removal-preview Survival_1 3") echo "Unknown sietches command: removal-preview"; exit 2 ;;
esac
`;

test("the removal preview route: an answer, one look for the same question at the same time, and every failure", { timeout: 60000 }, async () => {
  await withConsole(SCRIPT, {}, async (ask, calls) => {
    const same = await Promise.all([1, 2, 3].map(() => ask("map=Survival_1&count=1")));
    for (const answer of same) assert.deepEqual(answer, { status: 200, body: ANSWER });
    assert.equal(calls().length, 1);
    // A later question looks again.
    await ask("map=Survival_1&count=1");
    assert.equal(calls().length, 2);
    assert.equal((await ask("map=Survival_1&count=2")).status, 502);
    assert.equal((await ask("map=Survival_1&count=3")).status, 404);
    for (const wrong of ["", "map=Survival_1", "map=Survival_1&count=0", "map=a%3Bb&count=1"]) assert.equal((await ask(wrong)).status, 400, wrong);
  });
});

test("the removal preview route in mock mode shows a list that can be confirmed", { timeout: 60000 }, async () => {
  await withConsole("#!/bin/sh\nexit 1\n", { ADMIN_MOCK_MODE: "1" }, async (ask) => {
    const { status, body } = await ask("map=DeepDesert_1&count=1");
    assert.equal(status, 200);
    assert.deepEqual([body.map, body.online, body.copies.length, body.confirm], ["DeepDesert_1", 0, 1, "1:3"]);
  });
});

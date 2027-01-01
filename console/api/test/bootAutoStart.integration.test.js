import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { getFreePort, startConsole, stopProcess, test, waitForHealth, waitForLog } from "../test-support/consoleHarness.js";

// #1890: five seconds after it starts, the Console asks Docker which containers run and may start the
// whole Battlegroup. A question that failed used to count as "none runs", so a busy Docker made the
// Console start the Battlegroup over the running one, with players online. These tests boot the real
// Console with a stand-in `docker` and a stand-in start-all.sh that only leaves a note.

const SECOND = 1000;
const FIRST_QUESTION = 5 * SECOND;
const DOCKER_LIMIT = 10 * SECOND;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// `answer` is the shell code of `docker ps`; $asked is the number of the question, from 1.
// `names` prints the given containers in the format that was asked for.
async function bootConsole(answer, extraEnv = {}) {
  const tempDir = mkdtempSync(join(tmpdir(), "boot-auto-start-"));
  const bin = join(tempDir, "bin");
  for (const dir of ["bin", "runtime/scripts", "runtime/secrets", "runtime/generated"]) mkdirSync(join(tempDir, dir), { recursive: true });
  writeFileSync(join(tempDir, ".env"), "");
  writeFileSync(join(tempDir, "runtime/secrets/funcom-token.txt"), "invented\n");
  writeFileSync(join(tempDir, "runtime/generated/battlegroup.env"), "");
  const count = join(tempDir, "docker-ps-count");
  const started = join(tempDir, "started");
  writeFileSync(count, "");
  writeFileSync(join(bin, "docker"), `#!/bin/sh
[ "$1" = ps ] || exit 1
echo x >> '${count}'
asked=$(wc -l < '${count}' | tr -d ' ')
case "$*" in *table*) heading=1 ;; *) heading=0 ;; esac
names() { [ "$heading" = 0 ] || echo NAMES; for name in "$@"; do echo "$name"; done; }
${answer}
`);
  writeFileSync(join(tempDir, "runtime/scripts/start-all.sh"), `#!/bin/sh\nwc -l < '${count}' | tr -d ' ' > '${started}'\n`);
  chmodSync(join(bin, "docker"), 0o755);
  chmodSync(join(tempDir, "runtime/scripts/start-all.sh"), 0o755);
  const port = await getFreePort();
  const proc = startConsole(port, tempDir, { PATH: `${bin}${delimiter}${process.env.PATH}`, ...extraEnv });
  const stop = async () => { await stopProcess(proc.child); rmSync(tempDir, { recursive: true, force: true }); };
  try { await waitForHealth(port); } catch (error) { await stop(); throw error; }
  return {
    child: proc.child,
    logs: proc.logs,
    stop,
    started: () => existsSync(started),
    questionsBeforeStart: () => Number(readFileSync(started, "utf8"))
  };
}

async function withConsole(answer, extraEnv, check) {
  const consoleProc = await bootConsole(answer, extraEnv);
  try { await check(consoleProc); } finally { await consoleProc.stop(); }
}

const nothingStarted = (c) => assert.equal(c.started(), false, `start-all.sh was run. Console output:\n${c.logs()}`);

test("the Console's automatic start of the Battlegroup (#1890)", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("docker ps fails: nothing is started and the log does not claim anything else", () =>
      withConsole("echo 'Cannot connect to the Docker daemon' >&2; exit 1", {}, async (c) => {
        await wait(FIRST_QUESTION + 3 * SECOND);
        nothingStarted(c);
        assert.match(c.logs(), /Boot auto-start: .*Cannot connect to the Docker daemon.*attempt 1 of \d+.*Nothing was started/);
        assert.doesNotMatch(c.logs(), /Boot auto-start skipped: /);
      })),
    t.test("docker ps does not answer in time: nothing is started", () =>
      withConsole("exec sleep 120", {}, async (c) => {
        await wait(FIRST_QUESTION + DOCKER_LIMIT + 3 * SECOND);
        nothingStarted(c);
        assert.match(c.logs(), /Boot auto-start: .*no answer within 10 seconds.*Nothing was started/);
      })),
    t.test("docker ps answers that none of the main containers runs: the Battlegroup is started", () =>
      withConsole("names redblink-dune-docker-console dune-orchestrator", {}, async (c) => {
        assert.ok(await waitForLog(c.logs, /Boot auto-start completed\./, { timeoutMs: FIRST_QUESTION + 5 * SECOND }), c.logs());
        assert.equal(c.started(), true);
      })),
    t.test("docker ps answers with one of the main containers: nothing is started", () =>
      withConsole("names redblink-dune-docker-console dune-postgres", {}, async (c) => {
        await wait(FIRST_QUESTION + 3 * SECOND);
        nothingStarted(c);
      })),
    t.test("the first question fails, the next one is answered: the start follows the answer, not the failure", () =>
      withConsole("[ \"$asked\" -gt 1 ] || exit 1\nnames redblink-dune-docker-console", {}, async (c) => {
        assert.ok(await waitForLog(c.logs, /Boot auto-start completed\./, { timeoutMs: 30 * SECOND }), c.logs());
        assert.ok(c.questionsBeforeStart() >= 2, `started after ${c.questionsBeforeStart()} question(s)`);
      })),
    t.test("the Console is stopped between two attempts: nothing is started afterwards", () =>
      withConsole("[ \"$asked\" -gt 1 ] || exit 1\nnames redblink-dune-docker-console", {}, async (c) => {
        assert.ok(await waitForLog(c.logs, /Boot auto-start/, { timeoutMs: FIRST_QUESTION + 5 * SECOND }), c.logs());
        await stopProcess(c.child);
        await wait(13 * SECOND);
        nothingStarted(c);
      })),
    t.test("an answer that does not even name the Console's own container is no answer", () =>
      withConsole("names", { DUNE_CONTAINER_REPO_ROOT: "/repo" }, async (c) => {
        await wait(FIRST_QUESTION + 3 * SECOND);
        nothingStarted(c);
        assert.match(c.logs(), /Boot auto-start: .*redblink-dune-docker-console.*Nothing was started/);
      }))
  ]);
});

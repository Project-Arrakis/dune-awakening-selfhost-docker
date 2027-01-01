import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  askDockerWhatRuns,
  CONSOLE_CONTAINER,
  runningContainers,
  autoStartBattlegroup
} from "../src/services/bootAutoStart.js";

const list = (...names) => ["NAMES", ...names, ""].join("\n");

// Runs the decision with the given answers, one per attempt; an Error is a failed question.
// `codes` are the exit codes of start-all.sh.
async function decide(answers, { codes = [0], ...overrides } = {}) {
  const seen = { asked: 0, starts: 0, pauses: [], lines: [] };
  const start = await autoStartBattlegroup({
    start: async () => codes[(seen.starts += 1) - 1],
    skipReason: () => "",
    ask: async () => {
      const answer = answers[seen.asked];
      seen.asked += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    mustInclude: CONSOLE_CONTAINER,
    pause: async (ms) => { seen.pauses.push(ms); },
    log: (line) => seen.lines.push(line),
    warn: (line) => seen.lines.push(line),
    ...overrides
  });
  return { start, ...seen };
}

test("only a complete answer without any main container leads to a start", async () => {
  const result = await decide([list(CONSOLE_CONTAINER, "dune-orchestrator", "dune-autoscaler")]);
  assert.equal(result.start, true);
  assert.equal(result.asked, 1);
  assert.deepEqual(result.lines, []);
});

test("each of the main containers alone prevents the start", async () => {
  for (const name of ["dune-postgres", "dune-rmq-admin", "dune-rmq-game", "dune-text-router", "dune-director", "dune-server-gateway", "dune-server-survival-1", "dune-server-overmap"]) {
    const result = await decide([list(CONSOLE_CONTAINER, name)]);
    assert.equal(result.start, false, name);
    assert.equal(result.asked, 1, name);
    assert.match(result.lines[0], /not needed/);
  }
});

// Six quick attempts, ten seconds apart, then once a minute for about half an hour.
const busy = (count) => Array(count).fill(new Error("busy"));

test("when every attempt fails nothing is started, and the log says so without filling up", async () => {
  const result = await decide(Array(36).fill(new Error("Cannot connect")));
  assert.equal(result.start, false);
  assert.equal(result.starts, 0);
  assert.equal(result.asked, 36);
  assert.deepEqual(result.pauses, [...Array(5).fill(10000), ...Array(30).fill(60000)]);
  assert.deepEqual(result.lines.map((line) => Number(line.match(/attempt (\d+) of 36/)?.[1])), [1, 2, 3, 4, 5, 6, 16, 26, 36]);
  for (const line of result.lines) {
    assert.match(line, /Cannot connect/);
    assert.match(line, /Nothing was started\./);
  }
  for (const line of result.lines.slice(0, 5)) assert.match(line, /Trying again in 10 seconds\.$/);
  for (const line of result.lines.slice(5, 8)) assert.match(line, /Trying again once a minute\.$/);
  assert.match(result.lines.at(-1), /No further attempt.*dune start/);
});

test("seven failures, then an answer without a main container: the Battlegroup is started", async () => {
  const result = await decide([...busy(7), list(CONSOLE_CONTAINER)]);
  assert.equal(result.start, true);
  assert.equal(result.starts, 1);
  assert.equal(result.asked, 8);
});

test("seven failures, then an answer with a main container: nothing is started", async () => {
  const result = await decide([...busy(7), list(CONSOLE_CONTAINER, "dune-postgres")]);
  assert.equal(result.start, false);
  assert.equal(result.starts, 0);
  assert.equal(result.asked, 8);
  assert.match(result.lines.at(-1), /not needed/);
});

test("a reason not to start that comes up in the slow attempts ends them before Docker is asked again", async () => {
  for (const reason of ["automatic Battlegroup startup is disabled", "manual stop is active for this Linux boot", "first-time setup is not complete"]) {
    let calls = 0;
    const result = await decide([...busy(9), list(CONSOLE_CONTAINER)], { skipReason: () => { calls += 1; return calls > 9 ? reason : ""; } });
    assert.equal(result.start, false, reason);
    assert.equal(result.starts, 0, reason);
    assert.equal(result.asked, 9, reason);
    assert.equal(result.lines.at(-1), `Boot auto-start skipped because ${reason}.`);
  }
});

test("another start, stop or update holds the lock: nothing was started, and Docker is asked again before the next try", async () => {
  const freed = await decide([list(CONSOLE_CONTAINER), list(CONSOLE_CONTAINER)], { codes: [75, 0] });
  assert.equal(freed.start, true);
  assert.equal(freed.starts, 2);
  assert.equal(freed.asked, 2);
  assert.match(freed.lines[0], /another start, stop or update of the Battlegroup is running.*attempt 1 of 36\. Nothing was started\./);
  const started = await decide([list(CONSOLE_CONTAINER), list(CONSOLE_CONTAINER, "dune-postgres")], { codes: [75, 0] });
  assert.equal(started.start, false);
  assert.equal(started.starts, 1);
});

test("a start that failed is not tried again", async () => {
  for (const code of [1, 2, null]) {
    const result = await decide([list(CONSOLE_CONTAINER), list(CONSOLE_CONTAINER)], { codes: [code] });
    assert.equal(result.start, true);
    assert.equal(result.starts, 1);
    assert.equal(result.asked, 1);
  }
});

test("the manual stop marker counts as start-all.sh counts it", async () => {
  const { manualStopActive } = await import("../src/services/bootAutoStart.js");
  const root = mkdtempSync(join(tmpdir(), "manual-stop-"));
  try {
    mkdirSync(join(root, "runtime/generated"), { recursive: true });
    const marker = join(root, "runtime/generated/manual-stop.env");
    const bootId = join(root, "boot_id");
    writeFileSync(bootId, "this-boot\n");
    assert.equal(manualStopActive(root, bootId), false);
    for (const [text, expected] of [
      ["DUNE_MANUAL_STOP=1\nDUNE_MANUAL_STOP_BOOT_ID=this-boot\n", true],
      ["DUNE_MANUAL_STOP=1\nDUNE_MANUAL_STOP_BOOT_ID=an-older-boot\n", false],
      ["DUNE_MANUAL_STOP=1\nDUNE_MANUAL_STOP_BOOT_ID=\n", true],
      ["DUNE_MANUAL_STOP=1\n", true],
      ["", true]
    ]) {
      writeFileSync(marker, text);
      assert.equal(manualStopActive(root, bootId), expected, JSON.stringify(text));
    }
    writeFileSync(marker, "DUNE_MANUAL_STOP_BOOT_ID=an-older-boot\n");
    assert.equal(manualStopActive(root, join(root, "no-such-file")), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a later answer is judged like a first one", async () => {
  assert.equal((await decide([new Error("busy"), new Error("busy"), list(CONSOLE_CONTAINER)])).start, true);
  assert.equal((await decide([new Error("busy"), list(CONSOLE_CONTAINER, "dune-postgres")])).start, false);
});

test("an answer that is empty, cut off or from another Docker is a fault, not 'none runs'", async () => {
  const faults = {
    "": /answer was empty/,
    "\n": /answer was empty/,
    "NAMES": /cut off/,
    [`NAMES\n${CONSOLE_CONTAINER}\ndune-orch`]: /cut off/,
    "NAMES\n": /does not name redblink-dune-docker-console/,
    [list("dune-orchestrator")]: /does not name redblink-dune-docker-console/,
    [`${CONSOLE_CONTAINER}\n`]: /not a list of containers/,
    "WARNING: something else\n": /not a list of containers/
  };
  for (const [output, reason] of Object.entries(faults)) {
    assert.throws(() => runningContainers(output, CONSOLE_CONTAINER), reason, JSON.stringify(output));
    const result = await decide(Array(36).fill(output));
    assert.equal(result.starts, 0, JSON.stringify(output));
    assert.equal(result.asked, 36);
  }
});

test("a Console that does not run in its container takes the bare heading as 'none runs'", async () => {
  assert.deepEqual(runningContainers("NAMES\n"), []);
  assert.deepEqual(runningContainers("NAMES\r\ndune-postgres\r\n"), ["dune-postgres"]);
  assert.equal((await decide(["NAMES\n"], { mustInclude: "" })).start, true);
  assert.equal((await decide(Array(36).fill(""), { mustInclude: "" })).starts, 0);
});

test("automatic startup switched off, or setup incomplete: Docker is not asked", async () => {
  const result = await decide([list(CONSOLE_CONTAINER)], { skipReason: () => "automatic Battlegroup startup is disabled" });
  assert.equal(result.start, false);
  assert.equal(result.asked, 0);
  assert.deepEqual(result.lines, ["Boot auto-start skipped because automatic Battlegroup startup is disabled."]);
});

test("automatic startup switched off between two attempts, or during the question, still counts", async () => {
  for (const offFrom of [2, 3]) {
    // Asked before each question and once more before the start: 1 before the first question, 2 before the second, 3 after its answer.
    let calls = 0;
    const result = await decide([new Error("busy"), list(CONSOLE_CONTAINER)], {
      skipReason: () => { calls += 1; return calls >= offFrom ? "automatic Battlegroup startup is disabled" : ""; }
    });
    assert.equal(result.start, false, `off from call ${offFrom}`);
    assert.match(result.lines.at(-1), /skipped because automatic Battlegroup startup is disabled/);
  }
});

// A stand-in for the docker process.
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = [];
  child.kill = (signal) => child.killed.push(signal);
  return child;
}

test("a docker process that never ends is given up at the limit", async () => {
  const child = fakeChild();
  await assert.rejects(askDockerWhatRuns({ spawnImpl: () => child, timeoutMs: 20 }), /no answer within 0\.02 seconds/);
  assert.deepEqual(child.killed, ["SIGKILL"]);
  child.stdout.emit("data", list(CONSOLE_CONTAINER));
  child.emit("close", 0, null); // too late to count
});

test("a failed docker process reports its own words, its exit code or its signal", async () => {
  const run = (act) => {
    const child = fakeChild();
    const asked = askDockerWhatRuns({ spawnImpl: () => child, timeoutMs: 5000 });
    act(child);
    return asked;
  };
  await assert.rejects(run((c) => { c.stderr.emit("data", "Cannot connect\nto the daemon\n"); c.emit("close", 1, null); }), /^Error: Cannot connect to the daemon$/);
  await assert.rejects(run((c) => c.emit("close", 125, null)), /ended with exit code 125/);
  await assert.rejects(run((c) => { c.stdout.emit("data", list("x")); c.emit("close", null, "SIGKILL"); }), /ended with SIGKILL/);
  await assert.rejects(run((c) => c.emit("error", new Error("spawn docker ENOENT"))), /ENOENT/);
  assert.equal(await run((c) => { c.stdout.emit("data", "NAMES\n"); c.stdout.emit("data", "a\n"); c.emit("close", 0, null); }), "NAMES\na\n");
});

test("docker-compose.web.yml sets the variable and the name that the check relies on", () => {
  const compose = readFileSync(new URL("../../../docker-compose.web.yml", import.meta.url), "utf8");
  assert.match(compose, new RegExp(`^ {4}container_name: ${CONSOLE_CONTAINER}$`, "m"));
  assert.match(compose, /^ {6}DUNE_CONTAINER_REPO_ROOT: \/repo$/m);
});

let realDocker = true;
try { execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10000 }); } catch { realDocker = false; }

test("the real docker prints the heading and a full last line", { skip: realDocker ? false : "no Docker here" }, async () => {
  const output = await askDockerWhatRuns({});
  assert.doesNotThrow(() => runningContainers(output));
  // No container has this name: the same form with nothing to list.
  assert.equal(execFileSync("docker", ["ps", "--filter", "name=^/no-such-container-1890$", "--format", "table {{.Names}}"], { encoding: "utf8" }).trim(), "NAMES");
});

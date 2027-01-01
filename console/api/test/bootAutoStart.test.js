import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import {
  askDockerWhatRuns,
  ATTEMPTS,
  CONSOLE_CONTAINER,
  PAUSE_MS,
  runningContainers,
  autoStartBattlegroup
} from "../src/services/bootAutoStart.js";

const list = (...names) => ["NAMES", ...names, ""].join("\n");

// Runs the decision with the given answers, one per attempt; an Error is a failed question.
async function decide(answers, overrides = {}) {
  const seen = { asked: 0, starts: 0, pauses: [], lines: [] };
  const start = await autoStartBattlegroup({
    start: async () => { seen.starts += 1; return 0; },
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
  assert.equal(seen.starts, start ? 1 : 0);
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

test("when every attempt fails nothing is started, and each line says so", async () => {
  const result = await decide(Array(ATTEMPTS).fill(new Error("Cannot connect")));
  assert.equal(result.start, false);
  assert.equal(result.asked, ATTEMPTS);
  assert.deepEqual(result.pauses, Array(ATTEMPTS - 1).fill(PAUSE_MS));
  assert.equal(result.lines.length, ATTEMPTS);
  for (const [index, line] of result.lines.entries()) {
    assert.match(line, /\(Cannot connect\)/);
    assert.ok(line.includes(`attempt ${index + 1} of ${ATTEMPTS}. Nothing was started.`), line);
    assert.equal(/Trying again in 10 seconds/.test(line), index < ATTEMPTS - 1, line);
  }
  assert.match(result.lines.at(-1), /No further attempt/);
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
    const result = await decide(Array(ATTEMPTS).fill(output));
    assert.equal(result.start, false, JSON.stringify(output));
    assert.equal(result.asked, ATTEMPTS);
  }
});

test("a Console that does not run in its container takes the bare heading as 'none runs'", async () => {
  assert.deepEqual(runningContainers("NAMES\n"), []);
  assert.deepEqual(runningContainers("NAMES\r\ndune-postgres\r\n"), ["dune-postgres"]);
  assert.equal((await decide(["NAMES\n"], { mustInclude: "" })).start, true);
  assert.equal((await decide([""], { mustInclude: "", attempts: 1 })).start, false);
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

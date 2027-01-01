import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Whether the Console, shortly after its own start, starts the Battlegroup (#1890).
//
// start-all.sh stops and recreates the database and the game servers, so a wrong "nothing runs" throws
// every player out. Only a complete answer from Docker that names none of the main containers leads to
// a start. A question that failed is asked again: six times quickly, then once a minute for about half an
// hour, because a host can take long to boot. When every attempt fails nothing is started.

export const CONSOLE_CONTAINER = "redblink-dune-docker-console";
export const DOCKER_TIMEOUT_MS = 10000;
const QUICK_ATTEMPTS = 6;
const QUICK_PAUSE_MS = 10000;
const ATTEMPTS = QUICK_ATTEMPTS + 30;
const SLOW_PAUSE_MS = 60000;
const SLOW_ATTEMPTS_PER_LOG_LINE = 10;

// start-all.sh ends with this code, and has done nothing, when another start, stop or update holds its lock.
export const LOCK_HELD = 75;

const MAIN_CONTAINERS = [
  "dune-postgres",
  "dune-rmq-admin",
  "dune-rmq-game",
  "dune-text-router",
  "dune-director",
  "dune-server-gateway",
  "dune-server-survival-1",
  "dune-server-overmap"
];

// Resolves with the output of `docker ps`. The `table` form prints a heading even when no container
// runs, which is what tells "none" from "no answer". Rejects at the limit, also when the process
// does not go away.
export function askDockerWhatRuns({ cwd, spawnImpl = spawn, timeoutMs = DOCKER_TIMEOUT_MS } = {}) {
  return new Promise((resolveOutput, rejectOutput) => {
    const child = spawnImpl("docker", ["ps", "--format", "table {{.Names}}"], { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      rejectOutput(new Error(`no answer within ${timeoutMs / 1000} seconds`));
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timeout); rejectOutput(error); });
    child.on("close", (code, signal) => {
      clearTimeout(timeout);
      if (code === 0) resolveOutput(stdout);
      else rejectOutput(new Error(stderr.trim().replace(/\s+/g, " ") || `docker ps ended with ${signal || `exit code ${code}`}`));
    });
  });
}

// The container names in a complete answer; throws on anything else. An empty output with exit code 0
// is a fault, not "none runs": Docker always prints the heading. `mustInclude` is a container that has
// to be there, so an answer from another Docker, or one with lines missing, does not count either.
export function runningContainers(output, mustInclude = "") {
  if (!output.trim()) throw new Error("the answer was empty");
  if (!output.endsWith("\n")) throw new Error("the answer was cut off");
  const [heading, ...names] = output.split("\n").map((line) => line.trim()).filter(Boolean);
  if (heading !== "NAMES") throw new Error("the answer was not a list of containers");
  if (mustInclude && !names.includes(mustInclude)) throw new Error(`the answer does not name ${mustInclude}, which is running`);
  return names;
}

// The rule of start-all.sh (dune_manual_stop_applies_to_boot): a stop by hand counts until the host boots again,
// and also when it cannot be told which boot it belongs to.
export function manualStopActive(repoRoot, bootIdFile = "/proc/sys/kernel/random/boot_id") {
  const marker = join(repoRoot, "runtime/generated/manual-stop.env");
  if (!existsSync(marker)) return false;
  const read = (file) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
  const stoppedIn = read(marker).match(/^DUNE_MANUAL_STOP_BOOT_ID=(.*)$/m)?.[1].trim();
  const current = read(bootIdFile).trim();
  return !stoppedIn || !current || stoppedIn === current;
}

// Asks Docker and calls `start` when nothing runs; `start` resolves with the exit code of start-all.sh.
// Resolves with whether a start was made. `skipReason` returns why not to start at all (automatic startup is
// off, a stop by hand, setup is not complete) or "". It is asked again after every wait, because each can
// change meanwhile. The lock needs no question of its own: start-all.sh takes it before it does anything.
export async function autoStartBattlegroup({ skipReason, ask, start, mustInclude, pause, log, warn }) {
  const skipped = () => {
    const reason = skipReason();
    if (reason) log(`Boot auto-start skipped because ${reason}.`);
    return Boolean(reason);
  };
  for (let attempt = 1; ; attempt += 1) {
    if (skipped()) return false;
    let names;
    let fault = "";
    try {
      names = runningContainers(await ask(), mustInclude);
    } catch (error) {
      fault = `Docker did not say which containers run (${error?.message || "unknown error"})`;
    }
    if (!fault) {
      if (MAIN_CONTAINERS.some((name) => names.includes(name))) {
        log("Boot auto-start not needed: Battlegroup containers are already running.");
        return false;
      }
      if (skipped()) return false;
      if (await start() !== LOCK_HELD) return true;
      fault = "another start, stop or update of the Battlegroup is running";
    }
    const line = `Boot auto-start: ${fault}, attempt ${attempt} of ${ATTEMPTS}. Nothing was started.`;
    if (attempt === ATTEMPTS) {
      warn(`${line} No further attempt. If the Battlegroup is stopped, start it from the Console or with dune start.`);
      return false;
    }
    if (attempt < QUICK_ATTEMPTS) warn(`${line} Trying again in ${QUICK_PAUSE_MS / 1000} seconds.`);
    else if ((attempt - QUICK_ATTEMPTS) % SLOW_ATTEMPTS_PER_LOG_LINE === 0) warn(`${line} Trying again once a minute.`);
    await pause(attempt < QUICK_ATTEMPTS ? QUICK_PAUSE_MS : SLOW_PAUSE_MS);
  }
}

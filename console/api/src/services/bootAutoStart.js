import { spawn } from "node:child_process";

// Whether the Console, shortly after its own start, starts the Battlegroup (#1890).
//
// start-all.sh stops and recreates the database and the game servers, so a wrong "nothing runs" throws
// every player out. Only a complete answer from Docker that names none of the main containers leads to
// a start. A question that failed is asked again, and when every attempt fails nothing is started.

export const CONSOLE_CONTAINER = "redblink-dune-docker-console";
export const DOCKER_TIMEOUT_MS = 10000;
export const ATTEMPTS = 6;
export const PAUSE_MS = 10000;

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

// Asks, and calls `start` when the Battlegroup is to be started. Resolves with whether it did. `skipReason` returns why not to start at
// all (automatic startup is off, setup is not complete) or "". It is asked again after every wait,
// because either can change meanwhile.
export async function autoStartBattlegroup({ skipReason, ask, start, mustInclude, pause, log, warn, attempts = ATTEMPTS, pauseMs = PAUSE_MS }) {
  for (let attempt = 1; ; attempt += 1) {
    const before = skipReason();
    if (before) { log(`Boot auto-start skipped because ${before}.`); return false; }
    try {
      const names = runningContainers(await ask(), mustInclude);
      const running = MAIN_CONTAINERS.filter((name) => names.includes(name));
      if (running.length) { log("Boot auto-start not needed: Battlegroup containers are already running."); return false; }
      const now = skipReason();
      if (now) { log(`Boot auto-start skipped because ${now}.`); return false; }
      await start();
      return true;
    } catch (error) {
      const fault = `Boot auto-start: Docker did not say which containers run (${error?.message || "unknown error"}), attempt ${attempt} of ${attempts}. Nothing was started.`;
      if (attempt >= attempts) {
        warn(`${fault} No further attempt. If the Battlegroup is stopped, start it from the Console or with dune start.`);
        return false;
      }
      warn(`${fault} Trying again in ${pauseMs / 1000} seconds.`);
    }
    await pause(pauseMs);
  }
}

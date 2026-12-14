// The steps around a vehicle edit that has to stop a managed map (issue #1592). server.js passes the real commands
// and database reads; the tests pass stubs and inject failures. Nothing here talks to the database or the host.
//
// Why a map is stopped at all: the game keeps a loaded vehicle's parts in memory and would overwrite the edit.
// Edits (part augments, decay repair) that stop and restart the same map take turns on one lock, so one cannot start
// the map while another, which saw it stopped, is still writing.
//
// End state: a map this code stopped, or that a failed stop may have taken down, is started again whatever the write
// did. If that start itself fails, the error or the result names the map and the operator starts it from Server
// Control (the map is then left down; nothing here can start it by another route).

const unlabeled = (target) => target.partitionMap || target.actorMap || `Partition ${target.partitionId}`;

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SETTLE_ATTEMPTS = 3;
const SETTLE_DELAY_MS = 2000;
// After a stop that succeeded, how long to wait for the map's database connection to go away before the write is tried.
const DOWN_WAIT_ATTEMPTS = 5;

// After a stop that failed: is the map down? A stop can time out after the server went away, and the map's database
// connection can linger for a moment, so one read is not enough. It is read up to SETTLE_ATTEMPTS times with a short
// pause: "down" as soon as one read says so, "running" if every read says so, and "unknown" the moment a read throws.
async function settleStoppedState(target, isDown, sleep) {
  for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt += 1) {
    try {
      if (await isDown(target)) return "down";
    } catch {
      return "unknown";
    }
    if (attempt < SETTLE_ATTEMPTS - 1) await sleep(SETTLE_DELAY_MS);
  }
  return "running";
}

// After a stop that returned success: the server's database connection can outlive the stop command for a moment, and the
// write refuses a map that is still connected. Reads the map until it is down, at most DOWN_WAIT_ATTEMPTS times with a pause;
// a read that fails or a map that never goes down ends the wait and the write goes ahead, where the database check decides.
async function waitUntilDown(target, isDown, sleep) {
  for (let attempt = 0; attempt < DOWN_WAIT_ATTEMPTS; attempt += 1) {
    try {
      if (await isDown(target)) return;
    } catch {
      return;
    }
    if (attempt < DOWN_WAIT_ATTEMPTS - 1) await sleep(SETTLE_DELAY_MS);
  }
}

// Stops each target, runs write(), and starts back what it stopped. A stop that fails may still have taken the map
// down, so the map is read again (see settleStoppedState): a map seen down is started again, a map seen running is
// left running, and a map whose state cannot be read gets NO start (a start sent to a map that may be running is
// worse than leaving the choice to the operator): the error says to check Server Control.
export async function runWithStoppedMaps({ targets, stop, start, isDown, write, label = unlabeled, redact = (message) => message, sleep = realSleep, waitForDown = false }) {
  const stopped = [];
  const unknownState = [];
  const runningAfterFailedStop = [];
  let operationError = null;
  let result = null;
  try {
    for (const target of targets) {
      try {
        await stop(target);
        stopped.push(target);
        if (waitForDown) await waitUntilDown(target, isDown, sleep);
      } catch (error) {
        const state = await settleStoppedState(target, isDown, sleep);
        if (state === "down") stopped.push(target);
        if (state === "unknown") unknownState.push(target);
        if (state === "running") runningAfterFailedStop.push(target);
        throw error;
      }
    }
    result = await write();
  } catch (error) {
    operationError = error;
  }
  const restartFailures = [];
  for (const target of [...stopped].reverse()) {
    try {
      await start(target);
    } catch (error) {
      restartFailures.push(`${label(target)}: ${redact(error?.message || "restart failed")}`);
    }
  }
  if (operationError) {
    let message = operationError.message;
    if (restartFailures.length) message += ` Affected map restart also failed: ${restartFailures.join("; ")}`;
    if (runningAfterFailedStop.length) message += ` The stop failed while ${runningAfterFailedStop.map(label).join(", ")} still looked running, so it was not started: it may still be shutting down, check Server Control.`;
    if (unknownState.length) message += ` The state of ${unknownState.map(label).join(", ")} could not be read after the failed stop, so it was not started: check Server Control.`;
    if (message === operationError.message) throw operationError;
    throw new Error(message);
  }
  return { result, stopped, restartFailures };
}

// The refusal for a request that would stop a running map without naming it. It is a conflict with a code and the map
// so a client can ask the operator and send the same request again with acknowledgeMapStop set to that map.
function mapStopRequiredError(target) {
  const map = String(target.partitionMap);
  const error = new Error(`Applying this edit stops ${map} and disconnects every player on it. Confirm the stop to continue.`);
  error.conflict = true;
  error.code = "map_stop_required";
  error.map = map;
  return error;
}

// One part edit: look, take the map's turn, back up, look again, then stop (only if running), write, start.
// inspect() returns { target: { partitionId, partitionMap, actorMap, connected } , restartSupported }.
export async function runVehiclePartEdit({ lock, inspect, requireVerifiable, assertNotDeletePending, mapKeyOf, backup, stop, start, write, label = unlabeled, redact, acknowledgedMap = "", sleep }) {
  const preflight = await inspect();
  requireVerifiable(preflight);
  // Stopping a map disconnects every player on it, so a request that would do that must say so by naming the map.
  const requireStopAcknowledged = (target) => {
    if (target.partitionId > 0 && target.connected && String(acknowledgedMap || "") !== String(target.partitionMap)) {
      throw mapStopRequiredError(target);
    }
  };
  requireStopAcknowledged(preflight.target);
  const mapKey = mapKeyOf(preflight.target);
  return lock.run(mapKey ? [mapKey] : [], async () => {
    await backup();
    // Read again once the turn is held and the backup is done: both can take minutes, the map may have started or
    // stopped, the vehicle may have moved, and a delete may have been queued.
    const liveInspection = await inspect();
    requireVerifiable(liveInspection);
    const live = liveInspection.target;
    if (mapKeyOf(live) !== mapKey) throw new Error("The vehicle moved to another map while the edit was waiting. Try again.");
    assertNotDeletePending();
    // A map that started while the edit waited needs the same acknowledgement as one that was running at the start.
    requireStopAcknowledged(live);
    const targets = live.partitionId > 0 && live.connected ? [live] : [];
    const { result, stopped, restartFailures } = await runWithStoppedMaps({
      targets, stop, start, write, label, redact, sleep, waitForDown: true,
      isDown: async () => {
        const again = await inspect();
        return !again.target.connected;
      }
    });
    const droppedParts = [
      ...(result?.droppedRepeatedAugments || []).map((id) => `a repeat of ${id}`),
      ...(result?.droppedUnnamedEntries > 0 ? [`${result.droppedUnnamedEntries} with no name`] : [])
    ];
    const droppedNote = result?.droppedStoredEntries > 0
      ? ` ${result.droppedStoredEntries} stored augment ${result.droppedStoredEntries === 1 ? "entry" : "entries"} on this part (${droppedParts.join(", ")}) ${result.droppedStoredEntries === 1 ? "was" : "were"} removed by the rewrite.`
      : "";
    return {
      ...result,
      backupCreated: true,
      mapServersRestarted: stopped.length,
      restartedMaps: stopped.map(label),
      restartFailures,
      message: restartFailures.length
        ? `Vehicle part augments were saved, but the affected map did not restart: ${restartFailures.join("; ")}${droppedNote}`
        : stopped.length
          ? `Vehicle part augments were saved and the affected map server was restarted.${droppedNote}`
          : `Vehicle part augments were saved. The vehicle's map was not running.${droppedNote}`
    };
  });
}

// Vehicle decay repair: the same turn-taking and the same stop and restart steps, over every map the repair touches.
// inspect() returns { eligible, restartSupported, targets: [{ partitionId, partitionMap, actorMap, connected }] }.
export async function runVehicleDecayRepair({ lock, inspect, mapKeyOf, repairWithoutMaps, stop, start, isDown, write, label = unlabeled, redact, sleep }) {
  const firstLook = await inspect();
  if (!firstLook.eligible) return repairWithoutMaps();
  const lockKeys = [...new Set(firstLook.targets.filter((target) => target.partitionId > 0).map(mapKeyOf).filter(Boolean))];
  return lock.run(lockKeys, async () => {
    // Looked at again once the lock is held, so a map another edit stopped or started while this one waited is seen as it is now.
    const inspection = await inspect();
    if (!inspection.eligible) return repairWithoutMaps();
    const heldKeys = new Set(lockKeys);
    if (inspection.targets.some((target) => target.partitionId > 0 && !heldKeys.has(mapKeyOf(target)))) {
      throw new Error("The vehicle moved to another map while the repair was waiting. Try again.");
    }
    if (!inspection.restartSupported) {
      throw new Error("Vehicle repair cannot safely verify the affected map servers on this database version.");
    }
    const unresolved = inspection.targets.filter((target) => target.partitionId > 0 && !target.partitionMap);
    if (unresolved.length) {
      throw new Error(`Vehicle repair cannot safely resolve ${unresolved.map(label).join(", ")} to a managed map server.`);
    }
    // Vehicles with no partition are stored or unloaded and safe to update. A connected partition is stopped first so
    // its in-memory vehicle state can no longer overwrite PostgreSQL; only partitions stopped here are started again,
    // preserving maps that were already intentionally down.
    const running = inspection.targets.filter((target) => target.partitionId > 0 && target.connected);
    const { result, stopped, restartFailures } = await runWithStoppedMaps({ targets: running, stop, start, isDown, write, label, redact, sleep });
    return {
      ...result,
      mapServersRestarted: stopped.length,
      restartedMaps: stopped.map(label),
      restartFailures,
      message: restartFailures.length
        ? `Vehicle durability was repaired, but some affected maps did not restart: ${restartFailures.join("; ")}`
        : stopped.length
          ? `Vehicle durability was repaired and ${stopped.length} affected map server${stopped.length === 1 ? " was" : "s were"} restarted.`
          : "Vehicle durability was repaired. All affected maps were already stopped."
    };
  });
}

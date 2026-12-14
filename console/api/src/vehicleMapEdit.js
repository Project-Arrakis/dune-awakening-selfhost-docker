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

// Stops each target, runs write(), and starts back what it stopped. A stop that fails may still have taken the map
// down (it can time out after the server went away), so the map is read again and counted as stopped unless it is
// plainly still running; a map whose state cannot be read is counted as stopped, because a map left down is worse
// than a start sent to a running one.
export async function runWithStoppedMaps({ targets, stop, start, isDown, write, label = unlabeled, redact = (message) => message }) {
  const stopped = [];
  let operationError = null;
  let result = null;
  try {
    for (const target of targets) {
      try {
        await stop(target);
        stopped.push(target);
      } catch (error) {
        let down = true;
        try {
          down = await isDown(target);
        } catch {
          down = true;
        }
        if (down) stopped.push(target);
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
    if (restartFailures.length) throw new Error(`${operationError.message} Affected map restart also failed: ${restartFailures.join("; ")}`);
    throw operationError;
  }
  return { result, stopped, restartFailures };
}

// One part edit: look, take the map's turn, back up, look again, then stop (only if running), write, start.
// inspect() returns { target: { partitionId, partitionMap, actorMap, connected } , restartSupported }.
export async function runVehiclePartEdit({ lock, inspect, requireVerifiable, assertNotDeletePending, mapKeyOf, backup, stop, start, write, label = unlabeled, redact }) {
  const preflight = await inspect();
  requireVerifiable(preflight);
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
    const targets = live.partitionId > 0 && live.connected ? [live] : [];
    const { result, stopped, restartFailures } = await runWithStoppedMaps({
      targets, stop, start, write, label, redact,
      isDown: async () => {
        const again = await inspect();
        return !again.target.connected;
      }
    });
    return {
      ...result,
      backupCreated: true,
      mapServersRestarted: stopped.length,
      restartedMaps: stopped.map(label),
      restartFailures,
      message: restartFailures.length
        ? `Vehicle part augments were saved, but the affected map did not restart: ${restartFailures.join("; ")}`
        : stopped.length
          ? "Vehicle part augments were saved and the affected map server was restarted."
          : "Vehicle part augments were saved. The vehicle's map was not running."
    };
  });
}

// Vehicle decay repair: the same turn-taking and the same stop and restart steps, over every map the repair touches.
// inspect() returns { eligible, restartSupported, targets: [{ partitionId, partitionMap, actorMap, connected }] }.
export async function runVehicleDecayRepair({ lock, inspect, mapKeyOf, repairWithoutMaps, stop, start, isDown, write, label = unlabeled, redact }) {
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
    const { result, stopped, restartFailures } = await runWithStoppedMaps({ targets: running, stop, start, isDown, write, label, redact });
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

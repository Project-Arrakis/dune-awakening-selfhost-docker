// Failure-injection tests for the steps around a vehicle edit that stops a map (issue #1592, independent review M3).
// The steps run here for real with stubbed commands and database reads, and each test asserts the end state: which
// commands ran, in which order, whether the write happened and whether the map was left down.
import test from "node:test";
import assert from "node:assert/strict";
import { createKeyedLock } from "../src/keyedLock.js";
import { runVehicleDecayRepair, runVehiclePartEdit, runWithStoppedMaps } from "../src/vehicleMapEdit.js";

const HAGGA = { partitionId: 12, partitionMap: "Survival_1", actorMap: "Survival_1", connected: true };
const label = (target) => target.partitionMap || `Partition ${target.partitionId}`;
const mapKeyOf = (target) => (target.partitionId > 0 ? String(target.partitionMap || `partition:${target.partitionId}`) : "");
const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

// Stubs that record every step. `fail` names the steps that throw; `state.connected` follows stop and start like a real map.
function rig({ target = HAGGA, fail = {}, lock = createKeyedLock(), liveTarget, deletePending = false, stopLeavesRunning = false, isDownThrows = false, downAfterPolls = 0, acknowledgedMap = "Survival_1" } = {}) {
  const log = [];
  const state = { connected: target.connected, polls: 0 };
  const inspectCalls = { n: 0 };
  const deps = {
    lock,
    mapKeyOf,
    label,
    acknowledgedMap,
    sleep: async () => { log.push("sleep"); },
    redact: (message) => message,
    inspect: async () => {
      inspectCalls.n += 1;
      log.push("inspect");
      if (log.includes("stop")) {
        // a read made after the stop is the part edit asking whether the map is down
        state.polls += 1;
        if (isDownThrows) throw new Error("cannot tell");
        if (downAfterPolls && state.polls >= downAfterPolls) state.connected = false;
      }
      const base = inspectCalls.n > 1 && liveTarget ? liveTarget : target;
      return { target: { ...base, connected: state.connected }, restartSupported: true };
    },
    requireVerifiable: (inspection) => {
      if (inspection.restartSupported === false) throw new Error("cannot verify the map");
      if (inspection.target.partitionId > 0 && !inspection.target.partitionMap) throw new Error("cannot resolve the map");
    },
    assertNotDeletePending: () => {
      if (deletePending && inspectCalls.n > 1) throw new Error("pending delete");
    },
    backup: async () => {
      log.push("backup");
      if (fail.backup) throw new Error("backup failed");
    },
    stop: async () => {
      log.push("stop");
      if (fail.stop) {
        if (!stopLeavesRunning) state.connected = false;
        throw new Error("stop timed out");
      }
      // a map whose connection lingers (downAfterPolls) is still connected when the stop command returns
      state.connected = downAfterPolls ? true : false;
    },
    start: async () => {
      log.push("start");
      if (fail.start) throw new Error("start failed");
      state.connected = true;
    },
    isDown: async () => {
      log.push("isDown");
      return !state.connected;
    },
    write: async () => {
      log.push("write");
      if (fail.write) throw new Error("write failed");
      return { ok: true };
    }
  };
  return { deps, log, state };
}

test("a vehicle edit on a running map: backup, stop, write, start, and the map ends running", async () => {
  const { deps, log, state } = rig();
  const result = await runVehiclePartEdit(deps);
  assert.deepEqual(log, ["inspect", "backup", "inspect", "stop", "inspect", "write", "start"]);
  assert.equal(state.connected, true);
  assert.equal(result.backupCreated, true);
  assert.equal(result.mapServersRestarted, 1);
  assert.deepEqual(result.restartedMaps, ["Survival_1"]);
  assert.deepEqual(result.restartFailures, []);
});

test("a vehicle edit on a map that is not running stops and starts nothing", async () => {
  const { deps, log } = rig({ target: { ...HAGGA, connected: false } });
  const result = await runVehiclePartEdit(deps);
  assert.deepEqual(log, ["inspect", "backup", "inspect", "write"]);
  assert.equal(result.mapServersRestarted, 0);
  assert.match(result.message, /not running/);
});

test("a backup that fails stops the edit before anything is stopped or written", async () => {
  const { deps, log, state } = rig({ fail: { backup: true } });
  await assert.rejects(() => runVehiclePartEdit(deps), /backup failed/);
  assert.deepEqual(log, ["inspect", "backup"]);
  assert.equal(state.connected, true);
});

test("a stop that fails after the map went down starts it again and does not write", async () => {
  const { deps, log, state } = rig({ fail: { stop: true } });
  await assert.rejects(() => runVehiclePartEdit(deps), /stop timed out/);
  assert.ok(!log.includes("write"));
  assert.ok(log.includes("start"), "the map the failed stop took down is started again");
  assert.equal(state.connected, true, "the map is not left down");
});

test("a stop that fails while the map is still running does not start it a second time", async () => {
  const { deps, log, state } = rig({ fail: { stop: true }, stopLeavesRunning: true });
  await assert.rejects(() => runVehiclePartEdit(deps), /stop timed out/);
  assert.ok(!log.includes("start"));
  assert.ok(!log.includes("write"));
  assert.equal(state.connected, true);
});

const pollsAfterStop = (log) => log.slice(log.indexOf("stop") + 1).filter((entry) => entry === "inspect").length;

// Verification round 2 (e): one read after a failed stop can be stale, so the map is read again a few times before it is
// called down or running, and an unreadable state is never answered with a start.
test("a stop that fails while the map's connection lingers: the map is read again, seen down on a later read, and started", async () => {
  const { deps, log, state } = rig({ fail: { stop: true }, stopLeavesRunning: true, downAfterPolls: 3 });
  await assert.rejects(() => runVehiclePartEdit(deps), /stop timed out/);
  assert.equal(pollsAfterStop(log), 3);
  assert.ok(log.includes("start"), "the map that went down a moment after the failed stop is started again");
  assert.ok(!log.includes("write"));
  assert.equal(state.connected, true);
});

test("a stop that fails with the map still running after every read does not start it, writes nothing and says to check Server Control", async () => {
  const { deps, log, state } = rig({ fail: { stop: true }, stopLeavesRunning: true });
  await assert.rejects(() => runVehiclePartEdit(deps), (error) => /stop timed out/.test(error.message) && /Server Control/.test(error.message) && /still be shutting down/.test(error.message) && /Survival_1/.test(error.message));
  assert.equal(pollsAfterStop(log), 3);
  assert.ok(!log.includes("start"));
  assert.ok(!log.includes("write"));
  assert.equal(state.connected, true);
});

test("a stop that fails when the map state cannot be read sends no start and tells the operator to check Server Control", async () => {
  const { deps, log } = rig({ fail: { stop: true }, isDownThrows: true });
  await assert.rejects(() => runVehiclePartEdit(deps), (error) => /stop timed out/.test(error.message) && /Survival_1/.test(error.message) && /could not be read/i.test(error.message) && /Server Control/.test(error.message));
  assert.ok(!log.includes("start"), "a start is never sent to a map whose state is unknown");
  assert.ok(!log.includes("write"));
});

// Verification round 2 (g): the stop itself must be acknowledged by name, server-side.
test("an edit on a running map without the stop acknowledgement is refused before the backup, with a code and the map", async () => {
  const { deps, log, state } = rig({ acknowledgedMap: "" });
  await assert.rejects(() => runVehiclePartEdit(deps), (error) => error.conflict === true && error.code === "map_stop_required" && error.map === "Survival_1" && /disconnects every player/.test(error.message));
  assert.deepEqual(log, ["inspect"]);
  assert.equal(state.connected, true);
});

test("an acknowledgement for a different map does not count", async () => {
  const { deps, log } = rig({ acknowledgedMap: "DeepDesert_1" });
  await assert.rejects(() => runVehiclePartEdit(deps), (error) => error.code === "map_stop_required");
  assert.deepEqual(log, ["inspect"]);
});

test("a map that started while the edit waited needs the acknowledgement too: refused after the backup, before any stop", async () => {
  const { deps, log, state } = rig({ target: { ...HAGGA, connected: false }, acknowledgedMap: "" });
  // Looks stopped on the first read; a map started outside the Console before the second.
  let reads = 0;
  const inspect = deps.inspect;
  deps.inspect = async () => { const out = await inspect(); reads += 1; if (reads === 1) state.connected = true; return reads === 1 ? { ...out, target: { ...out.target, connected: false } } : out; };
  await assert.rejects(() => runVehiclePartEdit(deps), (error) => error.code === "map_stop_required");
  assert.ok(!log.includes("stop"));
  assert.ok(!log.includes("write"));
  assert.equal(state.connected, true);
});

test("a map that is not running needs no acknowledgement", async () => {
  const { deps, log } = rig({ target: { ...HAGGA, connected: false }, acknowledgedMap: "" });
  await runVehiclePartEdit(deps);
  assert.deepEqual(log, ["inspect", "backup", "inspect", "write"]);
});

test("a write that fails after the map was stopped still starts the map and reports the write error", async () => {
  const { deps, log, state } = rig({ fail: { write: true } });
  await assert.rejects(() => runVehiclePartEdit(deps), /write failed/);
  assert.deepEqual(log.slice(-4), ["stop", "inspect", "write", "start"]);
  assert.equal(state.connected, true);
});

test("a write and a restart that both fail report both, and the map is left down for the operator to start", async () => {
  const { deps, state } = rig({ fail: { write: true, start: true } });
  await assert.rejects(() => runVehiclePartEdit(deps), (error) => /write failed/.test(error.message) && /restart also failed/.test(error.message) && /Survival_1/.test(error.message));
  assert.equal(state.connected, false);
});

test("a restart that fails after a good write reports the save, names the map and says it did not restart", async () => {
  const { deps, state } = rig({ fail: { start: true } });
  const result = await runVehiclePartEdit(deps);
  assert.equal(state.connected, false);
  assert.equal(result.restartFailures.length, 1);
  assert.match(result.restartFailures[0], /Survival_1/);
  assert.match(result.message, /saved, but the affected map did not restart/);
});

test("a vehicle that moved to another map while the edit waited is refused after the backup, with nothing stopped or written", async () => {
  const { deps, log } = rig({ liveTarget: { ...HAGGA, partitionId: 20, partitionMap: "DeepDesert_1" } });
  await assert.rejects(() => runVehiclePartEdit(deps), /moved to another map/);
  assert.deepEqual(log, ["inspect", "backup", "inspect"]);
});

test("a map the console cannot verify is refused before the backup", async () => {
  const { deps, log } = rig({ target: { ...HAGGA, partitionMap: "" } });
  await assert.rejects(() => runVehiclePartEdit(deps), /cannot resolve the map/);
  assert.deepEqual(log, ["inspect"]);
});

test("a map the console cannot verify after the backup is refused before anything is stopped", async () => {
  const { deps, log } = rig({ liveTarget: { ...HAGGA, partitionMap: "" } });
  await assert.rejects(() => runVehiclePartEdit(deps), /cannot resolve the map/);
  assert.deepEqual(log, ["inspect", "backup", "inspect"]);
});

test("a vehicle delete queued while the edit waited is refused after the backup, with nothing stopped or written", async () => {
  const { deps, log } = rig({ deletePending: true });
  await assert.rejects(() => runVehiclePartEdit(deps), /pending delete/);
  assert.deepEqual(log, ["inspect", "backup", "inspect"]);
});

test("two edits on the same map take turns: the second does not stop the map until the first has started it", async () => {
  const lock = createKeyedLock();
  const first = rig({ lock });
  const second = rig({ lock });
  const events = [];
  first.deps.write = async () => { events.push("first write"); await pause(30); events.push("first written"); return { ok: true }; };
  first.deps.stop = async () => { events.push("first stop"); };
  first.deps.start = async () => { events.push("first start"); };
  second.deps.stop = async () => { events.push("second stop"); };
  second.deps.write = async () => { events.push("second write"); return { ok: true }; };
  second.deps.start = async () => { events.push("second start"); };
  await Promise.all([runVehiclePartEdit(first.deps), runVehiclePartEdit(second.deps)]);
  assert.deepEqual(events, ["first stop", "first write", "first written", "first start", "second stop", "second write", "second start"]);
});

test("edits on different maps do not wait for each other", async () => {
  const lock = createKeyedLock();
  const a = rig({ lock });
  const b = rig({ lock, target: { ...HAGGA, partitionId: 30, partitionMap: "Overmap" }, acknowledgedMap: "Overmap" });
  const events = [];
  a.deps.write = async () => { events.push("a write"); await pause(30); events.push("a written"); return { ok: true }; };
  b.deps.write = async () => { events.push("b write"); return { ok: true }; };
  await Promise.all([runVehiclePartEdit(a.deps), runVehiclePartEdit(b.deps)]);
  assert.ok(events.indexOf("b write") < events.indexOf("a written"), events.join(","));
});

// Vehicle decay repair shares the lock and has the same stop and restart steps.
function decayRig({ targets = [HAGGA], fail = {}, lock = createKeyedLock(), restartSupported = true, secondTargets, isDownThrows = false } = {}) {
  const log = [];
  const state = new Map(targets.map((target) => [target.partitionId, target.connected]));
  let calls = 0;
  const deps = {
    lock, mapKeyOf, label, redact: (message) => message, sleep: async () => {},
    inspect: async () => {
      calls += 1;
      log.push("inspect");
      const base = calls > 1 && secondTargets ? secondTargets : targets;
      return { eligible: true, restartSupported, targets: base.map((target) => ({ ...target, connected: state.get(target.partitionId) ?? target.connected })) };
    },
    repairWithoutMaps: async () => { log.push("repair without maps"); return { ok: true, repaired: 0 }; },
    stop: async (target) => { log.push(`stop ${target.partitionId}`); if (fail.stop) { state.set(target.partitionId, false); throw new Error("stop timed out"); } state.set(target.partitionId, false); },
    start: async (target) => { log.push(`start ${target.partitionId}`); if (fail.start) throw new Error("start failed"); state.set(target.partitionId, true); },
    isDown: async (target) => { log.push(`isDown ${target.partitionId}`); if (isDownThrows) throw new Error("cannot tell"); return !state.get(target.partitionId); },
    write: async () => { log.push("repair"); if (fail.write) throw new Error("repair failed"); return { ok: true, repaired: 1 }; }
  };
  return { deps, log, state };
}

test("a decay repair on a running map stops it, repairs, starts it again and ends running", async () => {
  const { deps, log, state } = decayRig();
  const result = await runVehicleDecayRepair(deps);
  assert.deepEqual(log, ["inspect", "inspect", "stop 12", "repair", "start 12"]);
  assert.equal(state.get(12), true);
  assert.equal(result.mapServersRestarted, 1);
});

test("a decay repair on a vehicle that is not eligible repairs without touching any map", async () => {
  const { deps, log } = decayRig();
  deps.inspect = async () => { log.push("inspect"); return { eligible: false, targets: [] }; };
  const result = await runVehicleDecayRepair(deps);
  assert.deepEqual(log, ["inspect", "repair without maps"]);
  assert.equal(result.repaired, 0);
});

test("a decay repair whose map moved while it waited for the lock is refused, with nothing stopped", async () => {
  const { deps, log } = decayRig({ secondTargets: [{ ...HAGGA, partitionId: 30, partitionMap: "Overmap" }] });
  await assert.rejects(() => runVehicleDecayRepair(deps), /moved to another map/);
  assert.ok(!log.some((entry) => entry.startsWith("stop")));
  assert.ok(!log.includes("repair"));
});

test("a decay repair that cannot verify the map server is refused before any stop", async () => {
  const { deps, log } = decayRig({ restartSupported: false });
  await assert.rejects(() => runVehicleDecayRepair(deps), /cannot safely verify/);
  assert.ok(!log.some((entry) => entry.startsWith("stop")));
});

test("a decay repair whose stop fails after the map went down starts it again and does not repair", async () => {
  const { deps, log, state } = decayRig({ fail: { stop: true } });
  await assert.rejects(() => runVehicleDecayRepair(deps), /stop timed out/);
  assert.ok(!log.includes("repair"));
  assert.equal(state.get(12), true);
});

test("a decay repair whose stop fails when the map state cannot be read sends no start and says to check Server Control", async () => {
  const { deps, log } = decayRig({ fail: { stop: true }, isDownThrows: true });
  await assert.rejects(() => runVehicleDecayRepair(deps), (error) => /stop timed out/.test(error.message) && /Server Control/.test(error.message));
  assert.ok(!log.some((entry) => entry.startsWith("start")));
  assert.ok(!log.includes("repair"));
});

test("a decay repair and a part edit on the same map take turns", async () => {
  const lock = createKeyedLock();
  const edit = rig({ lock });
  const decay = decayRig({ lock });
  const events = [];
  edit.deps.stop = async () => { events.push("edit stop"); };
  edit.deps.write = async () => { events.push("edit write"); await pause(30); return { ok: true }; };
  edit.deps.start = async () => { events.push("edit start"); };
  decay.deps.stop = async () => { events.push("decay stop"); };
  decay.deps.write = async () => { events.push("decay repair"); return { ok: true }; };
  decay.deps.start = async () => { events.push("decay start"); };
  await Promise.all([runVehiclePartEdit(edit.deps), runVehicleDecayRepair(decay.deps)]);
  assert.deepEqual(events, ["edit stop", "edit write", "edit start", "decay stop", "decay repair", "decay start"]);
});

test("runWithStoppedMaps stops only the maps it is given and starts them back in reverse order", async () => {
  const log = [];
  const targets = [{ partitionId: 1, partitionMap: "A" }, { partitionId: 2, partitionMap: "B" }];
  const outcome = await runWithStoppedMaps({
    targets, label, redact: (m) => m, sleep: async () => {},
    stop: async (t) => log.push(`stop ${t.partitionMap}`), start: async (t) => log.push(`start ${t.partitionMap}`),
    isDown: async () => true, write: async () => { log.push("write"); return { ok: true }; }
  });
  assert.deepEqual(log, ["stop A", "stop B", "write", "start B", "start A"]);
  assert.equal(outcome.stopped.length, 2);
});

test("a part edit says how many unusable stored entries the rewrite dropped", async () => {
  const { deps } = rig();
  deps.write = async () => ({ ok: true, droppedStoredEntries: 2 });
  const result = await runVehiclePartEdit(deps);
  assert.equal(result.droppedStoredEntries, 2);
  assert.match(result.message, /2 stored augment entries/);
  const clean = rig();
  clean.deps.write = async () => ({ ok: true, droppedStoredEntries: 0 });
  assert.doesNotMatch((await runVehiclePartEdit(clean.deps)).message, /stored augment/);
});

// Round 3 (3): a stop that succeeds can return before the map's database connection is gone, and the write refuses a
// map that is still connected. So after a good stop the map is read until it is down, for a bounded time.
test("after a good stop the map is read until it is down, and the write waits for that", async () => {
  const { deps, log, state } = rig({ downAfterPolls: 3 });
  const result = await runVehiclePartEdit(deps);
  const afterStop = log.slice(log.indexOf("stop") + 1);
  assert.deepEqual(afterStop, ["inspect", "sleep", "inspect", "sleep", "inspect", "write", "start"]);
  assert.equal(result.mapServersRestarted, 1);
  assert.equal(state.connected, true);
});

test("the wait after a good stop is bounded: five reads, then the write goes ahead and the database check decides", async () => {
  const { deps, log } = rig({ downAfterPolls: 99 });
  await runVehiclePartEdit(deps);
  assert.equal(pollsAfterStop(log), 5);
  assert.ok(log.includes("write"), "the write is attempted; the database refuses it if the map is still connected");
  assert.equal(log.at(-1), "start", "and the map is started again either way");
});

test("a part edit names the repeated augments and the unnamed entries the rewrite removed", async () => {
  const { deps } = rig();
  deps.write = async () => ({ ok: true, droppedStoredEntries: 3, droppedRepeatedAugments: ["T6_Augment_Vehicle_HeatReduction1"], droppedUnnamedEntries: 2 });
  const result = await runVehiclePartEdit(deps);
  assert.match(result.message, /3 stored augment entries/);
  assert.match(result.message, /a repeat of T6_Augment_Vehicle_HeatReduction1/);
  assert.match(result.message, /2 with no name/);
});

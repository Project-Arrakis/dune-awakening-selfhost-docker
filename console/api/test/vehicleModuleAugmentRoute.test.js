import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { actionForRoute } from "../src/actions.js";

const here = dirname(fileURLToPath(import.meta.url));
const serverSource = readFileSync(join(here, "../src/server.js"), "utf8");

function functionBody(source, name) {
  let start = source.indexOf(`async function ${name}(`);
  if (start === -1) start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const parameters = source.indexOf("(", start);
  let parentheses = 1;
  let cursor = parameters + 1;
  for (; cursor < source.length && parentheses > 0; cursor += 1) {
    if (source[cursor] === "(") parentheses += 1;
    if (source[cursor] === ")") parentheses -= 1;
  }
  const brace = source.indexOf("{", cursor);
  let depth = 1;
  for (let index = brace + 1; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") depth -= 1;
    if (depth === 0) return source.slice(brace + 1, index);
  }
  throw new Error(`${name} has no closing brace`);
}

test("the vehicle part augment route is registered and sits behind the same permission as augmenting an item", () => {
  assert.match(serverSource, /\/api\\\/players\\\/\[\^\/\]\+\\\/augment-vehicle-module\$\/\)[^\n]*"POST"[^\n]*playerVehicleModuleAugmentRoute/);
  assert.equal(actionForRoute("/api/players/12/augment-vehicle-module", "POST"), "players:give-item");
  assert.equal(actionForRoute("/api/players/12/augment-item", "POST"), "players:give-item");
});

test("the vehicle part augment route checks first, takes a backup, stops a live map, writes, then restarts only what it stopped", () => {
  const route = functionBody(serverSource, "playerVehicleModuleAugmentRoute");
  assert.match(route, /"players\.augment-vehicle-module", "APPLY AUGMENTS"/);
  const body = route + functionBody(serverSource, "applyVehicleModuleAugments");
  const pending = body.indexOf("vehicleDeletePending");
  const inspect = body.indexOf("duneDb.inspectVehicleModuleAugment");
  const backup = body.indexOf('buildDuneArgs("backupCreate")');
  const stop = body.indexOf("vehicleRepairRestartCommands(live).stop");
  const write = body.indexOf("await duneDb.augmentVehicleModule", stop);
  const restart = body.indexOf("restartVehicleRepairTargets", write);
  assert.ok(pending >= 0 && inspect > pending && backup > inspect && stop > backup && write > stop && restart > write,
    `order was pending ${pending}, inspect ${inspect}, backup ${backup}, stop ${stop}, write ${write}, restart ${restart}`);
  assert.match(body, /live\.connected/);
  assert.match(body, /stoppedTargets\.push\(live\)/);
  assert.match(body, /if \(operationError\)/);
  assert.match(body, /DB_BACKUP_ORIGIN: "restore-safety"/);
});

test("the map state is read again after the backup and only then used to decide what to stop", () => {
  const body = functionBody(serverSource, "applyVehicleModuleAugments");
  const backup = body.indexOf('buildDuneArgs("backupCreate")');
  const again = body.indexOf("inspectVehicleModuleAugment", backup);
  const stop = body.indexOf("vehicleRepairRestartCommands(live).stop");
  assert.ok(backup >= 0 && again > backup && stop > again);
  assert.doesNotMatch(body.slice(backup), /vehicleRepairRestartCommands\(target\)/);
});

test("only one augment edit runs on a vehicle at a time", () => {
  const body = functionBody(serverSource, "playerVehicleModuleAugmentRoute");
  assert.match(body, /vehicleModuleAugmentsInFlight\.has\(vehicleKey\)/);
  assert.match(body, /finally \{\s*vehicleModuleAugmentsInFlight\.delete\(vehicleKey\)/);
});

test("a vehicle on a partition the console cannot verify is refused before anything is backed up or stopped", () => {
  const body = functionBody(serverSource, "applyVehicleModuleAugments");
  const check = body.indexOf("requireVerifiableVehicleTarget(preflight");
  const backup = body.indexOf('buildDuneArgs("backupCreate")');
  assert.ok(check >= 0 && backup > check);
  const helper = functionBody(serverSource, "requireVerifiableVehicleTarget");
  assert.match(helper, /restartSupported/);
  assert.match(helper, /partitionMap/);
});

// Copilot review on the 1592 draft.
test("edits on the same map are serialized, and vehicle decay repair takes part in the same coordination", () => {
  assert.match(serverSource, /const vehicleMapLock = createKeyedLock\(\)/);
  const augment = functionBody(serverSource, "applyVehicleModuleAugments");
  const lockAt = augment.indexOf("vehicleMapLock.run(");
  assert.ok(lockAt >= 0, "the augment edit must run under the map lock");
  for (const step of ['buildDuneArgs("backupCreate")', "vehicleRepairRestartCommands(live).stop", "await duneDb.augmentVehicleModule", "restartVehicleRepairTargets"]) {
    assert.ok(augment.indexOf(step) > lockAt, `${step} must run inside the lock`);
  }
  const repair = functionBody(serverSource, "playerVehicleDecayRepairRoute");
  const repairLock = repair.indexOf("vehicleMapLock.run(");
  assert.ok(repairLock >= 0, "decay repair must use the same lock");
  assert.ok(repair.indexOf("runVehicleRepairRestartCommand(vehicleRepairRestartCommands(target).stop)") > repairLock);
  assert.ok(repair.indexOf("duneDb.repairVehicleDecay(db, playerId, body);\n    } catch") > repairLock || repair.lastIndexOf("duneDb.repairVehicleDecay") > repairLock);
});

test("the map state is looked at again inside the lock, not carried over from before waiting for it", () => {
  const augment = functionBody(serverSource, "applyVehicleModuleAugments");
  const lockAt = augment.indexOf("vehicleMapLock.run(");
  assert.ok(augment.indexOf("inspectVehicleModuleAugment", lockAt) > lockAt);
  const repair = functionBody(serverSource, "playerVehicleDecayRepairRoute");
  const repairLock = repair.indexOf("vehicleMapLock.run(");
  assert.ok(repair.indexOf("inspectVehicleDecayRepair", repairLock) > repairLock, "decay repair must inspect again once it holds the lock");
});

test("the post-backup inspection is checked for map support and resolution before deciding to stop or write", () => {
  const body = functionBody(serverSource, "applyVehicleModuleAugments");
  const backup = body.indexOf('buildDuneArgs("backupCreate")');
  const checkAfterBackup = body.indexOf("requireVerifiableVehicleTarget(liveInspection", backup);
  const stop = body.indexOf("vehicleRepairRestartCommands(live).stop");
  assert.ok(checkAfterBackup > backup && stop > checkAfterBackup, "the live inspection must pass the same safety check as the first one");
  assert.ok(body.indexOf("requireVerifiableVehicleTarget(preflight") >= 0 && body.indexOf("requireVerifiableVehicleTarget(preflight") < backup);
  const helper = functionBody(serverSource, "requireVerifiableVehicleTarget");
  assert.match(helper, /restartSupported/);
  assert.match(helper, /partitionMap/);
});

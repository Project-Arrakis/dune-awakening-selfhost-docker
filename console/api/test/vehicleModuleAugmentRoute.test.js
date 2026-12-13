import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { actionForRoute } from "../src/actions.js";

const here = dirname(fileURLToPath(import.meta.url));
const serverSource = readFileSync(join(here, "../src/server.js"), "utf8");

function functionBody(source, name) {
  const start = source.indexOf(`async function ${name}(`);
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
  assert.match(body, /target\.connected/);
  assert.match(body, /stoppedTargets\.push\(target\)/);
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
  const unverifiable = body.indexOf("restartSupported");
  const unresolved = body.indexOf("partitionMap");
  const backup = body.indexOf('buildDuneArgs("backupCreate")');
  assert.ok(unverifiable >= 0 && unresolved >= 0 && backup > unverifiable && backup > unresolved);
});

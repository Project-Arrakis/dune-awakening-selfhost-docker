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

// What the steps do (order, failures, end state) is tested by running them with injected failures in
// vehicleMapEdit.test.js. server.js is an entrypoint, so these only check the wiring (same technique as vehicleRouteStatus.test.js).
test("the part edit and the decay repair run their steps through vehicleMapEdit.js, under one shared map lock", () => {
  assert.match(serverSource, /const vehicleMapLock = createKeyedLock\(\)/);
  const edit = functionBody(serverSource, "applyVehicleModuleAugments");
  assert.match(edit, /runVehiclePartEdit\(\{[\s\S]*lock: vehicleMapLock/);
  assert.match(edit, /requireVerifiable: requireVerifiableVehicleTarget/);
  assert.match(edit, /DB_BACKUP_ORIGIN: "restore-safety"/);
  assert.match(edit, /vehicleDeletePending\(Number\(body\?\.vehicleId\)\)/, "a delete queued while the edit waited is checked again");
  assert.match(edit, /write: \(\) => duneDb\.augmentVehicleModule\(db, playerId, body\)/);
  const repair = functionBody(serverSource, "playerVehicleDecayRepairRoute");
  assert.match(repair, /runVehicleDecayRepair\(\{[\s\S]*lock: vehicleMapLock/);
});

test("only one augment edit runs on a vehicle at a time", () => {
  const body = functionBody(serverSource, "playerVehicleModuleAugmentRoute");
  assert.match(body, /vehicleModuleAugmentsInFlight\.has\(vehicleKey\)/);
  assert.match(body, /finally \{\s*vehicleModuleAugmentsInFlight\.delete\(vehicleKey\)/);
});

test("the console refuses a vehicle on a partition it cannot verify, in one helper used for both looks", () => {
  const helper = functionBody(serverSource, "requireVerifiableVehicleTarget");
  assert.match(helper, /restartSupported/);
  assert.match(helper, /partitionMap/);
});

// The behaviour (a running map is not stopped without the acknowledgement) is run in vehicleMapEdit.test.js; this only
// checks that the request's acknowledgeMapStop reaches it and that the error's code and map reach the response body.
test("the request's acknowledgeMapStop reaches the part edit, and the wrapper answers through mutationFailure.js", () => {
  const edit = functionBody(serverSource, "applyVehicleModuleAugments");
  assert.match(edit, /acknowledgedMap: typeof body\?\.acknowledgeMapStop === "string" \? body\.acknowledgeMapStop : ""/);
  assert.match(serverSource, /import \{ conflictCode, mutationFailureStatus \} from "\.\/mutationFailure\.js"/);
});

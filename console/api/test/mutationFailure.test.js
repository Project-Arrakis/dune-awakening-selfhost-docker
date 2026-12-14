// What the mutation wrapper answers for each kind of refusal: the status and the machine-readable code and map.
// Running the real error through the real functions, instead of reading server.js (issue #1592, round 2 verification).
import test from "node:test";
import assert from "node:assert/strict";
import { createKeyedLock } from "../src/keyedLock.js";
import { conflictCode, mutationFailureStatus } from "../src/mutationFailure.js";
import { runVehiclePartEdit } from "../src/vehicleMapEdit.js";

const HAGGA = { partitionId: 12, partitionMap: "Survival_1", actorMap: "Survival_1", connected: true };

test("an edit on a running map without the acknowledgement answers 409 with code map_stop_required and the map", async () => {
  const error = await runVehiclePartEdit({
    lock: createKeyedLock(),
    inspect: async () => ({ target: HAGGA, restartSupported: true }),
    requireVerifiable: () => {},
    assertNotDeletePending: () => {},
    mapKeyOf: (target) => target.partitionMap,
    backup: async () => { throw new Error("must not run"); },
    stop: async () => { throw new Error("must not run"); },
    start: async () => { throw new Error("must not run"); },
    write: async () => { throw new Error("must not run"); },
    acknowledgedMap: ""
  }).then(() => null, (caught) => caught);
  assert.ok(error, "the edit is refused");
  assert.equal(mutationFailureStatus(error), 409);
  assert.deepEqual(conflictCode(error), { code: "map_stop_required", map: "Survival_1" });
});

test("the other refusals keep their statuses: unsupported 501, conflict 409 with only its code, anything else 400 with no code", () => {
  assert.equal(mutationFailureStatus(Object.assign(new Error("x"), { unsupported: true })), 501);
  const locked = Object.assign(new Error("x"), { conflict: true, code: "research_locked_by_game" });
  assert.equal(mutationFailureStatus(locked), 409);
  assert.deepEqual(conflictCode(locked), { code: "research_locked_by_game" });
  assert.equal(mutationFailureStatus(new Error("plain")), 400);
  assert.deepEqual(conflictCode(new Error("plain")), {});
  assert.deepEqual(conflictCode(Object.assign(new Error("x"), { conflict: true })), {}, "a conflict with no code adds nothing");
});

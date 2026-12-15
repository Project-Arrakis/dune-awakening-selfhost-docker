import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BASE_CONTAINER_ADD_GROUP_REFUSAL, addSafetyFromProbe } from "../src/baseContainerAddSafety.js";

// Fork issue #1615 (2026-12-15): "Add Item to Container" no longer waits for the owning map to stop. Only the
// Storage-group rule refuses; the map and partition of the liveness probe are reported for display only.

test("a storage container is safe to add to whatever the map is doing", () => {
  const probes = [
    { groupOk: true, known: true, writeSafeNow: false, map: "HaggaBasin", partitionId: 68, threw: false },
    { groupOk: true, known: true, writeSafeNow: true, map: "HaggaBasin", partitionId: 68, threw: false },
    { groupOk: true, known: false, writeSafeNow: false, map: "", partitionId: 0, threw: false },
    { groupOk: true, known: false, writeSafeNow: false, map: "", partitionId: 0, threw: true }
  ];
  for (const probe of probes) {
    const verdict = addSafetyFromProbe(probe);
    assert.equal(verdict.safe, true, JSON.stringify(probe));
    assert.equal(verdict.reason, "");
  }
});

test("the probe's map and partition are still reported, and blanked when the probe threw", () => {
  assert.deepEqual(addSafetyFromProbe({ groupOk: true, known: true, writeSafeNow: false, map: "HaggaBasin", partitionId: 68, threw: false }),
    { safe: true, known: true, map: "HaggaBasin", partitionId: 68, reason: "" });
  assert.deepEqual(addSafetyFromProbe({ groupOk: true, known: false, writeSafeNow: false, map: "Stale", partitionId: 9, threw: true }),
    { safe: true, known: false, map: "", partitionId: 0, reason: "" });
});

test("crafting and refining containers still refuse, with the group wording", () => {
  assert.deepEqual(addSafetyFromProbe({ groupOk: false }),
    { safe: false, known: true, map: "", partitionId: 0, reason: BASE_CONTAINER_ADD_GROUP_REFUSAL });
  assert.match(BASE_CONTAINER_ADD_GROUP_REFUSAL, /only for Storage containers/);
});

test("the add route builds its verdict through addSafetyFromProbe and carries no map-state refusal text", () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const source = readFileSync(resolve(repoRoot, "console/api/src/server.js"), "utf8");
  assert.match(source, /return addSafetyFromProbe\(await resolveBaseContainerAddSafety\(baseId, group\)\)/);
  const start = source.indexOf("async function baseContainerItemAddRoute(");
  const body = source.slice(start, source.indexOf("\n}\n", start));
  assert.match(body, /await baseContainerAddSafety\(baseId\)/);
  assert.doesNotMatch(body, /writeSafeNow|baseRefillTarget|queueSupported/, "the add route must not read the map state itself");
  assert.doesNotMatch(source, /is running\. Stop that map before/, "the stopped-map refusal text must be gone");
});

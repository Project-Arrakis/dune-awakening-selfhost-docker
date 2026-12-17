// The delivery path the unified give route names in its answer (fork issue #1734).
import test from "node:test";
import assert from "node:assert/strict";
import { annotateDelivery, deliveryOfResult } from "../src/giveItemsSet.js";

test("a result that wrote the row is database, one that asked the game is live, one without an operation has none", () => {
  assert.equal(deliveryOfResult({ ok: true, operation: "dbGiveItemToPlayer" }), "database");
  assert.equal(deliveryOfResult({ ok: true, operation: "adminGiveItemId" }), "live");
  assert.equal(deliveryOfResult({ ok: false, operation: "adminGiveItem" }), "live");
  assert.equal(deliveryOfResult({ ok: false, error: "threw before it ran" }), null);
  assert.equal(deliveryOfResult(null), null);
  assert.equal(deliveryOfResult("x"), null);
});

test("the set names one delivery when every item took the same path and mixed when they differ", () => {
  const db = { index: 0, ok: true, operation: "dbGiveItemToPlayer" };
  const live = { index: 1, ok: true, operation: "adminGiveItemId" };
  assert.equal(annotateDelivery({ ok: true, results: [db, { ...db, index: 1 }] }).delivery, "database");
  assert.equal(annotateDelivery({ ok: true, results: [live, { ...live, index: 0 }] }).delivery, "live");
  const mixed = annotateDelivery({ ok: true, results: [{ ...live, index: 0 }, { ...db, index: 1 }] });
  assert.equal(mixed.delivery, "mixed");
  assert.deepEqual(mixed.results.map((result) => result.delivery), ["live", "database"]);
});

test("a grant that threw still says how it was going to be delivered, from the plan", () => {
  const body = { ok: false, results: [{ index: 0, ok: false, error: "the game refused" }, { index: 1, ok: false, error: "the game refused" }] };
  const answer = annotateDelivery(body, ["live", "live"]);
  assert.equal(answer.delivery, "live");
  assert.deepEqual(answer.results.map((result) => result.delivery), ["live", "live"]);
});

test("a refusal has no results and so carries no delivery, and the input is not changed", () => {
  const refusal = { ok: false, error: "Nothing was granted.", results: [] };
  assert.deepEqual(annotateDelivery(refusal), refusal);
  assert.equal("delivery" in annotateDelivery(refusal), false);
  const body = { ok: true, results: [{ index: 0, ok: true, operation: "dbGiveItemToPlayer" }] };
  annotateDelivery(body, ["database"]);
  assert.equal("delivery" in body.results[0], false);
  assert.equal(annotateDelivery(undefined), undefined);
});

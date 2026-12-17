// POST /api/give: the request shapes added by fork issue #1734 (a player target, a typed Storage target id with an optional
// expectation). Pure parsing; the writes are proven in giveRouteTargets.integration.test.js on real PostgreSQL.

import test from "node:test";
import assert from "node:assert/strict";
import { parseUnifiedGiveRequest } from "../src/giveRoute.js";

const ITEM = { itemId: "ScrapMetal", quantity: 3 };
const ok = (body) => {
  const parsed = parseUnifiedGiveRequest(body);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  return parsed;
};
const refused = (body, pattern) => {
  const parsed = parseUnifiedGiveRequest(body);
  assert.equal(parsed.ok, false, "the request must be refused");
  assert.match(parsed.error, pattern);
};

test("a Storage target takes actorId, and the old storageId stays an alias with the same meaning", () => {
  const typed = ok({ mode: "give", target: { type: "storage", actorId: 4242 }, items: [ITEM], confirmation: "GIVE ITEM TO STORAGE" });
  const alias = ok({ mode: "give", target: { type: "storage", storageId: "4242" }, items: [ITEM], confirmation: "GIVE ITEM TO STORAGE" });
  assert.equal(typed.storageId, "4242");
  assert.equal(alias.storageId, "4242");
  assert.equal(typed.action, "storage:mutate");
  assert.equal(typed.phrase, "GIVE ITEM TO STORAGE");
});

test("a Storage target that sends both names must send the same id", () => {
  assert.equal(ok({ mode: "fill", target: { type: "storage", actorId: "7", storageId: 7 }, items: [ITEM] }).storageId, "7");
  refused({ mode: "fill", target: { type: "storage", actorId: "7", storageId: "8" }, items: [ITEM] }, /actorId and .*storageId.*same/i);
});

test("a Storage target needs an id, and a number that could round to a neighbour is refused", () => {
  refused({ mode: "give", target: { type: "storage" }, items: [ITEM] }, /actorId/i);
  refused({ mode: "give", target: { type: "storage", actorId: "9007199254740993" }, items: [ITEM] }, /actorId/i);
  refused({ mode: "give", target: { type: "storage", actorId: -4 }, items: [ITEM] }, /actorId/i);
});

test("expect says what kind of Storage target the caller means, and only placeable or vehicle are allowed", () => {
  assert.equal(ok({ mode: "give", target: { type: "storage", actorId: 5, expect: "vehicle" }, items: [ITEM] }).expect, "vehicle");
  assert.equal(ok({ mode: "give", target: { type: "storage", actorId: 5, expect: "placeable" }, items: [ITEM] }).expect, "placeable");
  assert.equal(ok({ mode: "give", target: { type: "storage", actorId: 5 }, items: [ITEM] }).expect, undefined);
  refused({ mode: "give", target: { type: "storage", actorId: 5, expect: "base" }, items: [ITEM] }, /expect must be placeable or vehicle/i);
  refused({ mode: "give", target: { type: "baseContainer", baseId: 1, containerId: 2, expect: "vehicle" }, items: [ITEM] }, /expect.*Storage target/i);
});

test("a player target takes give, needs the player give action and no confirmation phrase", () => {
  const single = ok({ mode: "give", target: { type: "player", playerId: "71001" }, items: [ITEM] });
  assert.equal(single.targetType, "player");
  assert.equal(single.playerId, "71001");
  assert.equal(single.action, "players:give-item");
  assert.equal(single.phrase, null, "the old player routes ask for no phrase, so this one asks for none");
  assert.deepEqual(single.innerBody, ITEM);
  assert.equal(single.playerRoute, "give-item-id");

  const named = ok({ mode: "give", target: { type: "player", playerId: 71001 }, items: [{ itemName: "Scrap Metal", quantity: 1 }] });
  assert.equal(named.playerId, "71001");
  assert.equal(named.playerRoute, "give-item");

  const list = ok({ mode: "give", target: { type: "player", playerId: "71001" }, items: [ITEM, { itemId: "Stone", quantity: 2 }] });
  assert.equal(list.playerRoute, "give-items");
  assert.deepEqual(list.innerBody, { items: [ITEM, { itemId: "Stone", quantity: 2 }] });
});

test("a player target takes at most 25 items, like Give Multiple Items", () => {
  const many = (n) => Array.from({ length: n }, () => ITEM);
  assert.equal(ok({ mode: "give", target: { type: "player", playerId: "1" }, items: many(25) }).items.length, 25);
  refused({ mode: "give", target: { type: "player", playerId: "1" }, items: many(26) }, /1-25 items/);
});

test("a player target refuses fill and add, and a bad player id", () => {
  refused({ mode: "fill", target: { type: "player", playerId: "71001" }, items: [ITEM] }, /player.*give/i);
  refused({ mode: "add", target: { type: "player", playerId: "71001" }, items: [ITEM] }, /player.*give/i);
  for (const playerId of ["", " ", "../x", "a/b", "x".repeat(129), null, undefined, {}, ["1"]]) {
    refused({ mode: "give", target: { type: "player", playerId }, items: [ITEM] }, /playerId/i);
  }
});

test("a confirmation key inside a player item never stands in for anything", () => {
  const parsed = ok({ mode: "give", target: { type: "player", playerId: "1" }, items: [{ ...ITEM, confirmation: "x" }] });
  assert.equal("confirmation" in parsed.innerBody, false);
});

test("the old refusals for a bad target type name the allowed types, now including player", () => {
  refused({ mode: "give", target: { type: "vehicle", actorId: 1 }, items: [ITEM] }, /baseContainer, storage or player/);
});

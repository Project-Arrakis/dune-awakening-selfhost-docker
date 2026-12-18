// POST /api/give with mode "delete": the request shapes (fork issue #1740). Pure parsing; the deletes are proven in
// giveRouteDelete.integration.test.js on real PostgreSQL.
//
// Every target and selection pair is either one of the eight old delete routes (D1 to D8) or refused before anything runs, so the
// table below is the proof that no pair maps to the wrong old route: each row names the action the pair narrows to, the phrase
// the old route asks for, the audit entry it writes and the body the old handler will read.

import test from "node:test";
import assert from "node:assert/strict";
import {
  DELETE_ROUTE_ACTION,
  DELETE_ROUTE_ALTERNATIVE_ACTIONS,
  GIVE_ROUTE_ACTION,
  parseUnifiedGiveRequest
} from "../src/giveRoute.js";
import { isExplicitlyDenied } from "../src/policy.js";

const BASE = { type: "baseContainer", baseId: 12, containerId: 345 };
const VEHICLE = { type: "vehicle", vehicleId: 9500 };
const STORAGE = { type: "storage", actorId: 4242 };
const PLAYER = { type: "player", playerId: "71001" };
const ok = (body) => {
  const parsed = parseUnifiedGiveRequest(body);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  return parsed;
};
const refused = (body, pattern) => {
  const parsed = parseUnifiedGiveRequest(body);
  assert.equal(parsed.ok, false, `the request must be refused: ${JSON.stringify(body)}`);
  assert.match(parsed.error, pattern);
};

test("the delete gate action is its own name, beside the give one, and the alternatives are the old delete actions", () => {
  assert.equal(DELETE_ROUTE_ACTION, "bases:unified-delete");
  assert.notEqual(DELETE_ROUTE_ACTION, GIVE_ROUTE_ACTION);
  // No prefix shared with a specific action: a "bases:delete-item*" wildcard in a hand-written policy must not grant it.
  for (const action of DELETE_ROUTE_ALTERNATIVE_ACTIONS) {
    assert.equal(action.startsWith(DELETE_ROUTE_ACTION), false);
    assert.equal(DELETE_ROUTE_ACTION.startsWith(action), false);
  }
  assert.deepEqual([...DELETE_ROUTE_ALTERNATIVE_ACTIONS].sort(), [
    "bases:bulk-delete-items", "bases:delete-item", "players:delete-item", "storage:mutate", "vehicles:bulk-delete-items", "vehicles:delete-item"
  ]);
});

// target, selection, then what the old route is: [action, phrase, audit, inner body (without the phrase)]
const PAIRS = [
  ["baseContainer one", BASE, { itemId: 61001 }, "bases:delete-item", "DELETE ITEM", "bases.container-item-delete", {}],
  ["baseContainer one with count", BASE, { itemId: "61001", count: 5 }, "bases:delete-item", "DELETE ITEM", "bases.container-item-delete", { count: 5 }],
  ["baseContainer several", BASE, { itemIds: [61001, "61002"] }, "bases:bulk-delete-items", "DELETE ITEMS", "bases.container-items-delete", { itemIds: [61001, "61002"] }],
  ["baseContainer all", BASE, { all: true }, "bases:bulk-delete-items", "DELETE ALL ITEMS", "bases.container-all-items-delete", {}],
  ["vehicle one", VEHICLE, { itemId: 61001 }, "vehicles:delete-item", "DELETE ITEM", "vehicles.storage-item-delete", {}],
  ["vehicle one with count", VEHICLE, { itemId: 61001, count: 2 }, "vehicles:delete-item", "DELETE ITEM", "vehicles.storage-item-delete", { count: 2 }],
  ["vehicle several", VEHICLE, { itemIds: [61001, 61002] }, "vehicles:bulk-delete-items", "DELETE ITEMS", "vehicles.storage-items-delete", { itemIds: [61001, 61002] }],
  ["vehicle all", VEHICLE, { all: true }, "vehicles:bulk-delete-items", "DELETE ALL ITEMS", "vehicles.storage-all-items-delete", {}],
  ["storage several", STORAGE, { itemIds: [61001, 61002] }, "storage:mutate", "REMOVE ITEMS FROM STORAGE", "storage.remove-items", { itemIds: [61001, 61002] }],
  ["storage one (a list of one)", STORAGE, { itemId: 61001 }, "storage:mutate", "REMOVE ITEMS FROM STORAGE", "storage.remove-items", { itemIds: [61001] }],
  ["player one", PLAYER, { itemId: 61001 }, "players:delete-item", "DELETE ITEM", "players.inventory-delete", {}]
];

for (const [name, target, selection, action, phrase, audit, inner] of PAIRS) {
  test(`delete: ${name} runs the old route with its own action, phrase, audit entry and body`, () => {
    const parsed = ok({ mode: "delete", target, selection, confirmation: phrase });
    assert.equal(parsed.mode, "delete");
    assert.equal(parsed.targetType, target.type);
    assert.equal(parsed.action, action);
    assert.equal(parsed.phrase, phrase);
    assert.equal(parsed.audit, audit);
    // The phrase is the request's own and travels on; the old handler checks it.
    assert.deepEqual(parsed.innerBody, { ...inner, confirmation: phrase });
    assert.ok(DELETE_ROUTE_ALTERNATIVE_ACTIONS.includes(parsed.action), "every action a pair narrows to is one the gate lets in");
  });
}

test("delete: the ids the old route reads come out typed (a base, a container, a vehicle, an item, a player)", () => {
  const base = ok({ mode: "delete", target: BASE, selection: { itemId: "61001" } });
  assert.equal(base.baseId, 12);
  assert.equal(base.placeableId, 345);
  assert.equal(base.itemId, "61001");
  assert.equal(ok({ mode: "delete", target: VEHICLE, selection: { all: true } }).vehicleId, 9500);
  const storage = ok({ mode: "delete", target: { ...STORAGE, expect: "vehicle", expectName: "Sandy Buggy" }, selection: { itemIds: [1] } });
  assert.equal(storage.storageId, "4242");
  assert.equal(storage.expect, "vehicle");
  assert.equal(storage.expectName, "Sandy Buggy");
  assert.equal(ok({ mode: "delete", target: PLAYER, selection: { itemId: 5 } }).playerId, "71001");
});

test("delete: a missing confirmation is not invented; the old handler refuses it", () => {
  const parsed = ok({ mode: "delete", target: BASE, selection: { all: true } });
  assert.deepEqual(parsed.innerBody, {});
});

test("delete: exactly one selection key, and the keys only the right pair can use are refused before anything runs", () => {
  refused({ mode: "delete", target: BASE }, /selection is required/);
  refused({ mode: "delete", target: BASE, selection: [] }, /selection is required/);
  refused({ mode: "delete", target: BASE, selection: {} }, /exactly one of itemId, itemIds or all/);
  refused({ mode: "delete", target: BASE, selection: { itemId: 1, itemIds: [2] } }, /exactly one of itemId, itemIds or all/);
  refused({ mode: "delete", target: BASE, selection: { itemId: 1, all: true } }, /exactly one of itemId, itemIds or all/);
  refused({ mode: "delete", target: BASE, selection: { all: false } }, /all must be true/);
  refused({ mode: "delete", target: BASE, selection: { all: "yes" } }, /all must be true/);
  refused({ mode: "delete", target: BASE, selection: { itemIds: [1], count: 2 } }, /count is for one item/);
  refused({ mode: "delete", target: BASE, selection: { all: true, count: 2 } }, /count is for one item/);
  refused({ mode: "delete", target: BASE, selection: { itemId: 1, extra: 1 } }, /selection takes only/);
  // A pair with no old route.
  refused({ mode: "delete", target: PLAYER, selection: { itemIds: [1, 2] } }, /player.*one item/i);
  refused({ mode: "delete", target: PLAYER, selection: { all: true } }, /player.*one item/i);
  refused({ mode: "delete", target: PLAYER, selection: { itemId: 1, count: 2 } }, /count is for a base container or a vehicle/);
  refused({ mode: "delete", target: STORAGE, selection: { all: true } }, /storage.*itemId or itemIds/i);
  refused({ mode: "delete", target: STORAGE, selection: { itemId: 1, count: 2 } }, /count is for a base container or a vehicle/);
});

test("delete: item ids are positive whole numbers the old routes could name, and a list is 1-200 of them", () => {
  for (const bad of [0, -1, 1.5, "0", "1.5", "abc", "", null, {}, [], "9223372036854775808", "0123", Number.MAX_SAFE_INTEGER + 1, true]) {
    refused({ mode: "delete", target: BASE, selection: { itemId: bad } }, /itemId must be a positive whole number/);
  }
  assert.equal(ok({ mode: "delete", target: BASE, selection: { itemId: "9223372036854775807" } }).itemId, "9223372036854775807");
  refused({ mode: "delete", target: BASE, selection: { itemIds: [] } }, /itemIds must be a list of 1-200/);
  refused({ mode: "delete", target: BASE, selection: { itemIds: "1,2" } }, /itemIds must be a list of 1-200/);
  refused({ mode: "delete", target: BASE, selection: { itemIds: Array.from({ length: 201 }, (_, i) => i + 1) } }, /itemIds must be a list of 1-200/);
  refused({ mode: "delete", target: BASE, selection: { itemIds: [1, "x"] } }, /every itemIds entry must be a positive whole number/);
  assert.equal(ok({ mode: "delete", target: BASE, selection: { itemIds: Array.from({ length: 200 }, (_, i) => i + 1) } }).innerBody.itemIds.length, 200);
  for (const bad of [0, -2, 1.5, "2", null, Number.MAX_SAFE_INTEGER + 1]) {
    refused({ mode: "delete", target: BASE, selection: { itemId: 1, count: bad } }, /count must be a positive whole number/);
  }
});

test("delete: targets are checked as strictly as the give modes check theirs", () => {
  refused({ mode: "delete", selection: { all: true } }, /target is required/);
  refused({ mode: "delete", target: { type: "vehicle" }, selection: { all: true } }, /target\.vehicleId must be a positive whole number/);
  refused({ mode: "delete", target: { type: "vehicle", vehicleId: "x" }, selection: { all: true } }, /target\.vehicleId/);
  refused({ mode: "delete", target: { ...BASE, baseId: 0 }, selection: { all: true } }, /target\.baseId/);
  refused({ mode: "delete", target: { ...BASE, containerId: "x" }, selection: { all: true } }, /target\.containerId/);
  refused({ mode: "delete", target: { type: "storage" }, selection: { itemIds: [1] } }, /target\.actorId/);
  refused({ mode: "delete", target: { ...STORAGE, expect: "boat" }, selection: { itemIds: [1] } }, /expect must be placeable or vehicle/);
  refused({ mode: "delete", target: { type: "player", playerId: "" }, selection: { itemId: 1 } }, /target\.playerId/);
  refused({ mode: "delete", target: { type: "chest" }, selection: { all: true } }, /target\.type must be baseContainer, vehicle, storage or player/);
  // expect is for a Storage target, as for the give modes.
  refused({ mode: "delete", target: { ...BASE, expect: "vehicle" }, selection: { all: true } }, /expect and expectName are for a Storage target/);
});

test("delete takes selection, never items; the other modes take items, never selection; a vehicle target is for delete only", () => {
  refused({ mode: "delete", target: BASE, selection: { all: true }, items: [{ itemId: "ScrapMetal", quantity: 1 }] }, /delete takes selection, not items/);
  refused({ mode: "give", target: BASE, items: [{ itemId: "ScrapMetal", quantity: 1 }], selection: { all: true } }, /selection is for delete/);
  refused({ mode: "fill", target: BASE, items: [{ itemId: "ScrapMetal", quantity: 1 }], selection: { itemId: 1 } }, /selection is for delete/);
  refused({ mode: "add", target: BASE, items: [{ itemId: "ScrapMetal", quantity: 1 }], selection: { itemId: 1 } }, /selection is for delete/);
  refused({ mode: "give", target: VEHICLE, items: [{ itemId: "ScrapMetal", quantity: 1 }] }, /target\.type must be baseContainer, storage or player/);
  refused({ mode: "delete", target: BASE, selection: { all: true }, asList: true }, /asList and the history fields are for a player give/);
  refused({ mode: "delete", target: PLAYER, selection: { itemId: 1 }, historyScope: "admin-tools" }, /asList and the history fields are for a player give/);
  refused({ mode: "delete", target: PLAYER, selection: { itemId: 1 }, historyFriendly: "x" }, /asList and the history fields are for a player give/);
});

test("the modes are give, fill, add and delete, and the message says so", () => {
  refused({ mode: "steal", target: BASE, items: [{}] }, /mode must be give, fill, add or delete/);
  refused({ target: BASE, items: [{}] }, /mode must be give, fill, add or delete/);
});

test("a confirmation key inside the selection is not a phrase", () => {
  refused({ mode: "delete", target: BASE, selection: { all: true, confirmation: "DELETE ALL ITEMS" } }, /selection takes only/);
});

// V2 finding L1 of the 1746 review: the parser must refuse an id the handler would refuse, before the route spends a rate-limit tick
// or writes an audit row. A base container and a vehicle read item ids as bigint; the Storage route and the player route read them
// as a safe integer, so an id above 2^53 is refused for those two here and still accepted for the others.
test("delete: an item id above the safe integer range is refused for the Storage and player targets, which cannot read it, and kept for the base and vehicle ones", () => {
  const big = ["9007199254740993", "9223372036854775807", "9007199254740992"];
  for (const id of big) {
    refused({ mode: "delete", target: STORAGE, selection: { itemId: id } }, /itemId must be a positive whole number/);
    refused({ mode: "delete", target: STORAGE, selection: { itemIds: [1, id] } }, /every itemIds entry must be a positive whole number/);
    refused({ mode: "delete", target: PLAYER, selection: { itemId: id } }, /itemId must be a positive whole number/);
    assert.equal(ok({ mode: "delete", target: BASE, selection: { itemId: id } }).itemId, id);
    assert.equal(ok({ mode: "delete", target: VEHICLE, selection: { itemId: id } }).itemId, id);
    assert.deepEqual(ok({ mode: "delete", target: BASE, selection: { itemIds: [id] } }).innerBody.itemIds, [id]);
    assert.deepEqual(ok({ mode: "delete", target: VEHICLE, selection: { itemIds: [id] } }).innerBody.itemIds, [id]);
  }
  assert.equal(ok({ mode: "delete", target: STORAGE, selection: { itemId: "9007199254740991" } }).innerBody.itemIds[0], "9007199254740991");
  assert.equal(ok({ mode: "delete", target: PLAYER, selection: { itemId: Number.MAX_SAFE_INTEGER } }).itemId, String(Number.MAX_SAFE_INTEGER));
});

// V2 review question (a): a Deny written with a wildcard counts as a Deny of the delete route's own action, because the same
// matcher decides it as decides every other action. Pinned so a change to the matcher cannot loosen it unnoticed.
test("delete: an explicit Deny written as a wildcard denies bases:unified-delete and bases:unified-give, a Deny of another bases action does not", () => {
  const session = { tier: "owner" };
  const docs = (action) => ({ owner: { statements: [{ Effect: "Allow", Action: ["*"] }, { Effect: "Deny", Action: [action] }] } });
  for (const pattern of ["bases:*", "*", "bases:unified-*", "bases:unified-delete"]) {
    assert.equal(isExplicitlyDenied(session, DELETE_ROUTE_ACTION, docs(pattern)), true, `${pattern} denies the delete action`);
  }
  assert.equal(isExplicitlyDenied(session, GIVE_ROUTE_ACTION, docs("bases:*")), true);
  assert.equal(isExplicitlyDenied(session, GIVE_ROUTE_ACTION, docs("bases:unified-delete")), false, "a Deny of the delete action leaves the give action alone");
  assert.equal(isExplicitlyDenied(session, DELETE_ROUTE_ACTION, docs("bases:delete-item")), false, "a Deny of a specific delete action is not a Deny of the route's own action");
  assert.equal(isExplicitlyDenied(session, DELETE_ROUTE_ACTION, docs("bases:delete-*")), false, "bases:delete-* shares no prefix with bases:unified-delete");
});

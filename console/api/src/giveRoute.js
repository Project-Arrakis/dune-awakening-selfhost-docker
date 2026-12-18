// POST /api/give: the one route to give, fill or add items to a base container, a Storage-tab container (a placeable chest
// or a vehicle) or, for give only, a player (fork issues #1702 and #1734), and to delete item rows (mode "delete", fork issue
// #1740). This module only reads and checks the request body and says which action the request needs; server.js runs it through
// the same write functions, phrase checks, rate limits and audit entries as the old routes.
//
// One route with the target in the body; give takes a list, fill and add take one item; no dry run.
//
// Delete takes a selection instead of items: { itemId, count? } (one stack, or part of it), { itemIds: [...] } (several whole
// stacks) or { all: true } (every item). Each target and selection pair is one of the eight old delete routes or is refused here,
// before anything runs; the table is DELETE_PLAN below.
//
// A Storage target is an actor id, typed: "actorId" (the old "storageId" stays an alias). A bare number cannot be told from an
// inventory id by looking at it, so the write says what it resolved (kind, name, class), and the request may say what it
// expects: "expect" (placeable or vehicle) and "expectName" are checked against that, and a mismatch writes nothing.
//
// A player target is give only. The route picks the delivery path with the old player routes' own rules (see server.js) and the
// answer says which one it used ("delivery"). The old player routes ask for no confirmation phrase, so this one asks for none.

// The gate action. A body-dependent route is gated on a fixed action first (handleApi cannot read the body), then on the
// action its mode and target need (requireAction in server.js), so this route can only narrow access. The name shares no
// prefix with bases:give-item, bases:fill-item or bases:add-item, so a "bases:give-item*" style wildcard in a hand-written
// policy does not grant it by accident; the shipped owner and admin policies grant it through "*" and "bases:*".
export const GIVE_ROUTE_ACTION = "bases:unified-give";
// The route's gate lets a principal in with its own action OR with any of the specific actions a mode can narrow to, and the
// specific action is still required afterwards (requireAction). A policy saved before the route existed lists those actions
// one by one and must keep working on the pages that now call the route (fork issue #1738). An explicit Deny of the route's own
// action still refuses. players:give-item is a player target's action (PLAYER_GIVE_ACTION below).
export const GIVE_ROUTE_ALTERNATIVE_ACTIONS = Object.freeze(["bases:give-item", "bases:fill-item", "bases:add-item", "storage:mutate", "players:give-item"]);
// The delete mode has its own action beside the give one, so a policy can allow gives and refuse deletes (fork issue #1740). It
// is decided from the body, so no route maps to it (actions.js lists it with the other content-conditional actions). Like the
// give action it can only narrow: the specific action the pair needs is always required, holding this one alone grants nothing,
// holding any one of the specific actions is the other way in, and an explicit Deny of it refuses a delete. The name shares no
// prefix with the specific actions, so a "bases:delete-item*" wildcard in a hand-written policy does not grant it by accident.
export const DELETE_ROUTE_ACTION = "bases:unified-delete";
export const DELETE_ROUTE_ALTERNATIVE_ACTIONS = Object.freeze(["bases:delete-item", "bases:bulk-delete-items", "vehicles:delete-item", "vehicles:bulk-delete-items", "storage:mutate", "players:delete-item"]);

export const GIVE_MAX_ITEMS = 50;
// The old Give Multiple Items route takes 1-25 items; a player target keeps that limit.
export const PLAYER_GIVE_MAX_ITEMS = 25;
export const PLAYER_GIVE_ACTION = "players:give-item";
const STORAGE_KINDS = new Set(["placeable", "vehicle"]);
// The old player routes took the id as the page held it and looked it up (an unknown id was a 404); this is no stricter: any
// 1-256 characters with a visible one and no control character. It is only looked up and sent URL-encoded, never put in a query.
const PLAYER_ID = /^(?=.*\S)[^\u0000-\u001f\u007f]{1,256}$/u;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/gu;

const POSITIVE_ID = /^[1-9][0-9]{0,15}$/;
const asId = (value) => {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  // A long digit string can name a number the engine cannot hold exactly (it would round to a neighbour id), so it is refused.
  if (typeof value === "string" && POSITIVE_ID.test(value)) return Number.isSafeInteger(Number(value)) ? Number(value) : null;
  return null;
};

const fail = (error) => ({ ok: false, error });

// An item id as the old delete routes took it: a positive whole number up to the database's bigint, as a number the engine can hold
// exactly or as a digit string (an id past 2^53 cannot be a number). Returns the id as a string, or null.
const ITEM_ID = /^[1-9][0-9]{0,18}$/;
const BIGINT_MAX = 9223372036854775807n;
// `wide` is for the targets whose handlers read the id as a bigint (a base container, a vehicle); the Storage and player handlers
// read it as a safe integer, so for them an id above 2^53 is refused here, before the route takes a rate-limit tick or writes an
// audit row (V2 finding L1 of the 1746 review).
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const asItemId = (value, wide = true) => {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  if (typeof value === "string" && ITEM_ID.test(value) && BigInt(value) <= (wide ? BIGINT_MAX : MAX_SAFE)) return value;
  return null;
};
// Both batch delete functions refuse more than 200 ids at once.
export const DELETE_MAX_ITEMS = 200;

// The old routes' own gates, by mode and target.
const BASE_PLAN = {
  give: { action: "bases:give-item", phrase: "GIVE ITEMS TO STORAGE", audit: "bases.container-give-items" },
  fill: { action: "bases:fill-item", phrase: "FILL ITEM TO STORAGE", audit: "bases.container-fill-item" },
  add: { action: "bases:add-item", phrase: "ADD ITEM TO CONTAINER", audit: "bases.container-item-add" }
};
const STORAGE_PLAN = {
  give: { action: "storage:mutate", phrase: "GIVE ITEM TO STORAGE", audit: "storage.give-item" },
  fill: { action: "storage:mutate", phrase: "FILL ITEM TO STORAGE", audit: "storage.fill-item" }
};

// A player target: give only, one to 25 items, and the route the old player routes would have taken for this shape of request:
// a list goes through Give Multiple Items; one item goes through Give Item (by name) or Give Item by id.
// The Admin Tools page records its give in the admin history: the list route reads historyScope (only "admin-tools" does anything)
// and historyFriendly (the label) from its body. They are carried on to it, and a request that names a scope always runs as a list
// (of one if need be), because only the list route records the history (fork issue #1738). A label alone, with one item, has nothing
// to label (the single routes record no admin history) and is dropped.
const HISTORY_SCOPE = "admin-tools";
const HISTORY_FRIENDLY_MAX = 80;
function parseHistoryFields(body) {
  const { historyScope, historyFriendly } = body;
  if (historyScope !== undefined && historyScope !== HISTORY_SCOPE) return fail(`historyScope must be ${HISTORY_SCOPE}.`);
  // Control characters are cut (a label goes into the admin history file and the log), then the label must still be 1-80 characters.
  const label = typeof historyFriendly === "string" ? historyFriendly.replace(CONTROL_CHARACTERS, " ").replace(/\s+/g, " ").trim() : historyFriendly;
  if (historyFriendly !== undefined && (typeof label !== "string" || label === "" || label.length > HISTORY_FRIENDLY_MAX)) {
    return fail(`historyFriendly must be a label of 1-${HISTORY_FRIENDLY_MAX} characters.`);
  }
  const fields = {};
  if (historyScope !== undefined) fields.historyScope = historyScope;
  if (historyFriendly !== undefined) fields.historyFriendly = label;
  return { ok: true, fields };
}

// A Storage target is an actor id, typed (actorId, or the old name storageId for the same thing), with an optional expectation.
function parseStorageTarget(target) {
  // actorId is the typed name; storageId is the old name for the same thing. Both may be sent if they agree.
  const named = [["actorId", target.actorId], ["storageId", target.storageId]].filter(([, value]) => value !== undefined);
  if (named.length === 0) return fail("target.actorId (the old name storageId also works) must be a positive whole number.");
  const parsed = named.map(([name, value]) => [name, asId(value)]);
  const bad = parsed.find(([, value]) => value === null);
  if (bad) return fail(`target.${bad[0]} must be a positive whole number.`);
  if (new Set(parsed.map(([, value]) => value)).size > 1) return fail("target.actorId and target.storageId must be the same actor.");
  const actorId = String(parsed[0][1]);
  if (target.expect !== undefined && !STORAGE_KINDS.has(target.expect)) return fail("target.expect must be placeable or vehicle.");
  if (target.expectName !== undefined && (typeof target.expectName !== "string" || target.expectName.trim() === "" || target.expectName.length > 200)) return fail("target.expectName must be a name of 1-200 characters.");
  return { ok: true, ids: { storageId: actorId, actorId, expect: target.expect, expectName: target.expectName } };
}

// The player id as a string, or null: any 1-256 characters with a visible one and no control character (see PLAYER_ID).
const playerIdOf = (target) => {
  const rawId = typeof target.playerId === "number" ? (Number.isSafeInteger(target.playerId) && target.playerId > 0 ? String(target.playerId) : null) : target.playerId;
  return typeof rawId === "string" && PLAYER_ID.test(rawId) ? rawId : null;
};
const PLAYER_ID_MESSAGE = "target.playerId must be the player's id (1 to 256 characters, no control characters).";

function parsePlayerRequest(mode, target, items, body = {}) {
  if (mode !== "give") return fail("A player target takes give only; fill and add are for containers.");
  const rawId = playerIdOf(target);
  if (rawId === null) return fail(PLAYER_ID_MESSAGE);
  if (!Array.isArray(items) || items.length < 1) return fail("items must be a list with at least one item.");
  if (items.some((item) => !item || typeof item !== "object" || Array.isArray(item))) return fail("each item must be an object.");
  if (items.length > PLAYER_GIVE_MAX_ITEMS) return fail(`Give to a player takes 1-${PLAYER_GIVE_MAX_ITEMS} items.`);
  // The request's own phrase rules: none. A "confirmation" key inside an item is dropped so it can never travel on.
  const cleaned = items.map(({ confirmation: _confirmation, ...item }) => item);
  const history = parseHistoryFields(body);
  if (!history.ok) return history;
  // asList: a page that sends one item but reads the list route's answer (Give Multiple Items with a single entry) asks for the
  // list route's rules and answer. Without it, one item is a single give (queued or by id), as it always was.
  if (body.asList !== undefined && typeof body.asList !== "boolean") return fail("asList must be true or false.");
  const asList = cleaned.length > 1 || body.asList === true || history.fields.historyScope !== undefined;
  const playerRoute = asList ? "give-items" : (cleaned[0].itemId ? "give-item-id" : "give-item");
  const innerBody = asList ? { items: cleaned, ...history.fields } : cleaned[0];
  return { ok: true, mode: "give", targetType: "player", playerId: rawId, items: cleaned, playerRoute, innerBody, action: PLAYER_GIVE_ACTION, phrase: null, audit: `players.${playerRoute}` };
}

// Delete: each target and selection pair, and the old delete route it runs (D1 to D8 of the inventory in fork issue #1740). The
// action is what the pair narrows to, the phrase and the audit name are the old route's own, and a pair with no old route is not
// in the table: it is refused before anything runs. "one" with a count is D1 or D4; a Storage target's "one" is a list of one for
// remove-items, which has no single form.
const DELETE_PLAN = {
  baseContainer: {
    one: { action: "bases:delete-item", phrase: "DELETE ITEM", audit: "bases.container-item-delete" },
    several: { action: "bases:bulk-delete-items", phrase: "DELETE ITEMS", audit: "bases.container-items-delete" },
    all: { action: "bases:bulk-delete-items", phrase: "DELETE ALL ITEMS", audit: "bases.container-all-items-delete" }
  },
  vehicle: {
    one: { action: "vehicles:delete-item", phrase: "DELETE ITEM", audit: "vehicles.storage-item-delete" },
    several: { action: "vehicles:bulk-delete-items", phrase: "DELETE ITEMS", audit: "vehicles.storage-items-delete" },
    all: { action: "vehicles:bulk-delete-items", phrase: "DELETE ALL ITEMS", audit: "vehicles.storage-all-items-delete" }
  },
  storage: {
    one: { action: "storage:mutate", phrase: "REMOVE ITEMS FROM STORAGE", audit: "storage.remove-items" },
    several: { action: "storage:mutate", phrase: "REMOVE ITEMS FROM STORAGE", audit: "storage.remove-items" }
  },
  player: {
    one: { action: "players:delete-item", phrase: "DELETE ITEM", audit: "players.inventory-delete" }
  }
};
const DELETE_SELECTION_KEYS = new Set(["itemId", "itemIds", "all", "count"]);

function parseDeleteSelection(selection, targetType) {
  const wide = targetType === "baseContainer" || targetType === "vehicle";
  if (!selection || typeof selection !== "object" || Array.isArray(selection)) return fail("selection is required: { itemId }, { itemIds: [...] } or { all: true }.");
  if (Object.keys(selection).some((key) => !DELETE_SELECTION_KEYS.has(key))) return fail("selection takes only itemId, itemIds, all and count.");
  const given = ["itemId", "itemIds", "all"].filter((key) => selection[key] !== undefined);
  if (given.length !== 1) return fail("selection takes exactly one of itemId, itemIds or all.");
  const kind = given[0] === "itemId" ? "one" : given[0] === "itemIds" ? "several" : "all";
  if (selection.count !== undefined && kind !== "one") return fail("count is for one item (itemId).");
  if (targetType === "player" && kind !== "one") return fail("A player target deletes one item at a time: selection is { itemId }.");
  if (targetType === "storage" && kind === "all") return fail("A Storage target takes itemId or itemIds; clearing every item is for a base container or a vehicle.");
  if (selection.count !== undefined && (targetType === "storage" || targetType === "player")) return fail("count is for a base container or a vehicle.");
  if (kind === "one") {
    const itemId = asItemId(selection.itemId, wide);
    if (itemId === null) return fail("selection.itemId must be a positive whole number.");
    if (selection.count !== undefined && !(Number.isSafeInteger(selection.count) && selection.count > 0)) return fail("selection.count must be a positive whole number.");
    return { ok: true, kind, itemId, count: selection.count, rawId: selection.itemId };
  }
  if (kind === "several") {
    const list = selection.itemIds;
    if (!Array.isArray(list) || list.length < 1 || list.length > DELETE_MAX_ITEMS) return fail(`selection.itemIds must be a list of 1-${DELETE_MAX_ITEMS} item ids.`);
    if (list.some((id) => asItemId(id, wide) === null)) return fail("every itemIds entry must be a positive whole number.");
    return { ok: true, kind, itemIds: list };
  }
  if (selection.all !== true) return fail("selection.all must be true.");
  return { ok: true, kind };
}

function parseDeleteRequest(body) {
  const { target, selection } = body;
  if (body.items !== undefined) return fail("delete takes selection, not items.");
  if (body.asList !== undefined || body.historyScope !== undefined || body.historyFriendly !== undefined) return fail("asList and the history fields are for a player give.");
  if (!target || typeof target !== "object" || Array.isArray(target)) return fail("target is required: { type, ... }.");
  const type = target.type;
  if (type !== "baseContainer" && type !== "vehicle" && type !== "storage" && type !== "player") return fail("target.type must be baseContainer, vehicle, storage or player.");
  if (type !== "storage" && (target.expect !== undefined || target.expectName !== undefined)) return fail("expect and expectName are for a Storage target.");

  let ids;
  if (type === "baseContainer") {
    const baseId = asId(target.baseId);
    const placeableId = asId(target.containerId);
    if (baseId === null) return fail("target.baseId must be a positive whole number.");
    if (placeableId === null) return fail("target.containerId must be a positive whole number.");
    ids = { baseId, placeableId };
  } else if (type === "vehicle") {
    const vehicleId = asId(target.vehicleId);
    if (vehicleId === null) return fail("target.vehicleId must be a positive whole number.");
    ids = { vehicleId };
  } else if (type === "storage") {
    const storage = parseStorageTarget(target);
    if (!storage.ok) return storage;
    ids = storage.ids;
  } else {
    const playerId = playerIdOf(target);
    if (playerId === null) return fail(PLAYER_ID_MESSAGE);
    ids = { playerId };
  }

  const picked = parseDeleteSelection(selection, type);
  if (!picked.ok) return picked;
  const plan = DELETE_PLAN[type][picked.kind];
  const confirmation = body.confirmation === undefined ? {} : { confirmation: body.confirmation };
  // The body the old route would have read: its own keys, and the request's own phrase.
  let innerBody;
  if (type === "storage") innerBody = { itemIds: picked.kind === "one" ? [picked.rawId] : picked.itemIds, ...confirmation };
  else if (picked.kind === "several") innerBody = { itemIds: picked.itemIds, ...confirmation };
  else if (picked.kind === "one" && picked.count !== undefined) innerBody = { count: picked.count, ...confirmation };
  else innerBody = { ...confirmation };
  return { ok: true, mode: "delete", targetType: type, ...ids, selection: picked.kind, itemId: picked.itemId, innerBody, ...plan };
}

export function parseUnifiedGiveRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("The request body must be a JSON object.");
  const { mode, target, items } = body;
  if (mode !== "give" && mode !== "fill" && mode !== "add" && mode !== "delete") return fail("mode must be give, fill, add or delete.");
  if (mode === "delete") return parseDeleteRequest(body);
  if (body.selection !== undefined) return fail("selection is for delete.");
  if (!target || typeof target !== "object" || Array.isArray(target)) return fail("target is required: { type, ... }.");
  if (target.type !== "baseContainer" && target.type !== "storage" && target.type !== "player") return fail("target.type must be baseContainer, storage or player.");
  if (target.type !== "storage" && (target.expect !== undefined || target.expectName !== undefined)) return fail("expect and expectName are for a Storage target.");
  if (target.type !== "player" && (body.historyScope !== undefined || body.historyFriendly !== undefined)) return fail("historyScope and historyFriendly are for a player target.");
  if (target.type !== "player" && body.asList !== undefined) return fail("asList is for a player target.");
  if (target.type === "player") return parsePlayerRequest(mode, target, items, body);

  let ids;
  if (target.type === "baseContainer") {
    const baseId = asId(target.baseId);
    const placeableId = asId(target.containerId);
    if (baseId === null) return fail("target.baseId must be a positive whole number.");
    if (placeableId === null) return fail("target.containerId must be a positive whole number.");
    ids = { baseId, placeableId };
  } else {
    if (mode === "add") return fail("add is for base containers; a Storage target takes give and fill.");
    const storage = parseStorageTarget(target);
    if (!storage.ok) return storage;
    ids = storage.ids;
  }

  if (!Array.isArray(items) || items.length < 1) return fail("items must be a list with at least one item.");
  if (items.some((item) => !item || typeof item !== "object" || Array.isArray(item))) return fail("each item must be an object.");
  if (mode === "give" && target.type === "baseContainer" && items.length > GIVE_MAX_ITEMS) return fail(`Give takes 1-${GIVE_MAX_ITEMS} items.`);
  if (mode === "give" && target.type === "storage" && items.length !== 1) return fail("Storage give takes one item per call in this version.");
  if (mode !== "give" && items.length !== 1) return fail(`${mode} takes exactly one item.`);

  const plan = (target.type === "baseContainer" ? BASE_PLAN : STORAGE_PLAN)[mode];
  const confirmation = body.confirmation === undefined ? {} : { confirmation: body.confirmation };
  // The inner body is what the matching old route would have read: a batch for a base container give, one item otherwise. The
  // phrase is the request's own: a "confirmation" key inside an item is dropped, so it can never stand in for it.
  const { confirmation: _itemConfirmation, ...singleItem } = items[0];
  const innerBody = mode === "give" && target.type === "baseContainer"
    ? { items, ...confirmation }
    : { ...singleItem, ...confirmation };
  return { ok: true, mode, targetType: target.type, ...ids, items, innerBody, ...plan };
}

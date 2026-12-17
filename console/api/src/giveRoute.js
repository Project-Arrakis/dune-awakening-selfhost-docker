// POST /api/give: the one route to give, fill or add items to a base container or a Storage-tab container (fork issue #1702,
// part 2). This module only reads and checks the request body and says which action the request needs; server.js runs it
// through the same write functions, phrase checks, rate limits and audit entries as the old routes.
//
// Version 1, as approved in the design discussion: one route with the target in the body; no player target (the player
// give routes stay); give takes a list, fill and add take one item; no dry run.

// The gate action. A body-dependent route is gated on a fixed action first (handleApi cannot read the body), then on the
// action its mode and target need (requireAction in server.js), so this route can only narrow access. The name shares no
// prefix with bases:give-item, bases:fill-item or bases:add-item, so a "bases:give-item*" style wildcard in a hand-written
// policy does not grant it by accident; the shipped owner and admin policies grant it through "*" and "bases:*".
export const GIVE_ROUTE_ACTION = "bases:unified-give";

export const GIVE_MAX_ITEMS = 50;

const POSITIVE_ID = /^[1-9][0-9]{0,15}$/;
const asId = (value) => {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  // A long digit string can name a number the engine cannot hold exactly (it would round to a neighbour id), so it is refused.
  if (typeof value === "string" && POSITIVE_ID.test(value)) return Number.isSafeInteger(Number(value)) ? Number(value) : null;
  return null;
};

const fail = (error) => ({ ok: false, error });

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

export function parseUnifiedGiveRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("The request body must be a JSON object.");
  const { mode, target, items } = body;
  if (mode !== "give" && mode !== "fill" && mode !== "add") return fail("mode must be give, fill or add.");
  if (!target || typeof target !== "object" || Array.isArray(target)) return fail("target is required: { type, ... }.");
  if (target.type === "player") return fail("A player target is not part of this route; use the player give routes.");
  if (target.type !== "baseContainer" && target.type !== "storage") return fail("target.type must be baseContainer or storage.");

  let ids;
  if (target.type === "baseContainer") {
    const baseId = asId(target.baseId);
    const placeableId = asId(target.containerId);
    if (baseId === null) return fail("target.baseId must be a positive whole number.");
    if (placeableId === null) return fail("target.containerId must be a positive whole number.");
    ids = { baseId, placeableId };
  } else {
    if (mode === "add") return fail("add is for base containers; a Storage target takes give and fill.");
    const storageId = asId(target.storageId);
    if (storageId === null) return fail("target.storageId must be a positive whole number.");
    ids = { storageId: String(storageId) };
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

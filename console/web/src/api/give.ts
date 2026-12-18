import { post } from "./client";

// POST /api/give: the one route that gives, fills, adds or deletes items (fork issues #1702, #1734, #1738 and #1744). Every give
// and delete call of the Console's pages goes through it. The server runs the matching old route's own checks (phrase, rate limit,
// pending-delete and backup checks, audit entry) and answers with that route's answer (a player give adds `delivery`).
export type GiveTarget =
  | { type: "baseContainer"; baseId: string; containerId: string }
  | { type: "storage"; actorId: string; expect?: "placeable" | "vehicle"; expectName?: string }
  | { type: "player"; playerId: string };

// A delete also names a vehicle's cargo hold; a give to a vehicle goes through the Storage target.
export type DeleteTarget = GiveTarget | { type: "vehicle"; vehicleId: string };

// What a delete removes: one stack (or `count` of it; leave `count` out for the whole stack, never null), several whole stacks, or
// everything.
export type DeleteSelection = { itemId: string; count?: number } | { itemIds: string[] } | { all: true };

export type DeleteRequest = {
  mode: "delete";
  target: DeleteTarget;
  selection: DeleteSelection;
  // The phrase of the old route this request runs (see docs/console/give-route.md).
  confirmation: string;
};

export type GiveRequest = {
  mode: "give" | "fill" | "add";
  target: GiveTarget;
  items: Record<string, unknown>[];
  // The phrase of the old route this request runs (see docs/console/give-route.md); a player give needs none.
  confirmation?: string;
  // A player target only: one item that runs through the list route and answers in its shape.
  asList?: boolean;
  // A player target only: the Admin Tools history scope and label the list route records.
  historyScope?: "admin-tools";
  historyFriendly?: string;
};

export function giveRequest<T>(request: GiveRequest | DeleteRequest) {
  return post<T>("/api/give", request);
}

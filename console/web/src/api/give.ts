import { post } from "./client";

// POST /api/give: the one route that gives, fills or adds items (fork issues #1702, #1734 and #1738). Every give call of the
// Console's pages goes through it. The server runs the matching old route's own checks (phrase, rate limit, pending-delete and
// backup checks, audit entry) and answers with that route's answer (a player give adds `delivery`).
export type GiveTarget =
  | { type: "baseContainer"; baseId: string; containerId: string }
  | { type: "storage"; actorId: string; expect?: "placeable" | "vehicle"; expectName?: string }
  | { type: "player"; playerId: string };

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

export function giveRequest<T>(request: GiveRequest) {
  return post<T>("/api/give", request);
}

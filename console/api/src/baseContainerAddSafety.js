// Safety verdict of "Add Item to Container" (fork issue #1615, decision of 2026-12-15). Add used to refuse
// unless the owning map was verified stopped; it no longer does. The write goes straight to the database like
// Give, Fill and Delete: durably correct at once, and visible in game only after the map restarts. Only the
// Storage-group restriction remains (an active crafting or refining job can reference those inventories' rows).
// The map and partition from the liveness probe are still reported, for display only; a probe that is unknown or
// failed does not refuse the add.

export const BASE_CONTAINER_ADD_GROUP_REFUSAL =
  "Adding items is available only for Storage containers. Crafting and Refining contents are read-only to protect active jobs.";

// resolved: what resolveBaseContainerAddSafety returned in server.js:
//   { groupOk: false }, or { groupOk: true, known, writeSafeNow, map, partitionId, threw }.
export function addSafetyFromProbe(resolved) {
  if (!resolved?.groupOk) {
    return { safe: false, known: true, map: "", partitionId: 0, reason: BASE_CONTAINER_ADD_GROUP_REFUSAL };
  }
  const probeFailed = Boolean(resolved.threw);
  return {
    safe: true,
    known: Boolean(resolved.known),
    map: probeFailed ? "" : resolved.map || "",
    partitionId: probeFailed ? 0 : resolved.partitionId || 0,
    reason: ""
  };
}

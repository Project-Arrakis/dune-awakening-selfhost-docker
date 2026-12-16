// The capacity check a live grant makes (fork issue #1693, under #1702 part 1).
//
// A live grant is a game command that puts an item in a player's backpack; the game, not the Console, writes the row. The
// Console therefore cannot hold the backpack lock across the write, and the check below is best effort: the game can add or
// remove items between this read and the delivery. It is the same decision the database grant makes (checkPlayerGrantCapacity,
// which refuses with the same texts), so a full backpack is refused up front instead of being handed to the game.
//
// `check` is duneDb.checkPlayerGrantCapacity, passed in so a test can spy on it.

export async function checkLiveGrantCapacity({ check, db, mockMode, target, templateId, quantity }) {
  if (mockMode) return;
  const actorId = target?.actorId;
  // No backpack actor known (a player the database has not seen): nothing to read, so nothing to refuse.
  if (!actorId) return;
  const amount = Number(quantity);
  await check(db, actorId, [{ templateId, quantity: Number.isFinite(amount) && amount > 0 ? amount : 1 }]);
}

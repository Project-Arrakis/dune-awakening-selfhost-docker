// One capacity decision for every give, fill and add route (fork issue #1702, part 1).
//
// Every route that writes item rows into a backpack, a base container or a Storage-tab container used to work out its own
// free slots and free volume. This module is the one place that does it: the routes read the target's limits and
// contents under their own lock and pass plain numbers in; the answer is a plan (accept, or accept part of the
// quantity), or a refusal whose message carries the numbers (free slots, free volume, what the item needs).
// Nothing here touches the database, so each rule is testable on its own and the real-PostgreSQL tests only have to
// prove that every route calls it.
//
// The stack-planning and volume arithmetic below were moved here unchanged from duneDb.js (which re-exports them), so
// the golden snapshots of issue #1615 keep holding.

// Runaway backstop, NOT an operational limit (revised per explicit operator
// direction, 2026-08-20): a give/fill computes full stacks plus one final
// remainder stack and completes in ONE action, bounded only by the
// container's real capacity (slots/volume) -- stopping partway and telling
// the operator to rerun is bad UX. This backstop exists solely to protect
// the database from a pathological transaction (e.g. 1,000,000 units of a
// 1-per-stack item = a million-row insert); realistic operations never
// reach it (1,000 rows = 500,000 units of a 500-per-stack item).
export const MAX_STACK_ROWS_PER_OPERATION = 1000;

// Splits a total quantity into per-row stack sizes of at most maxStack each,
// bounded by the container's remaining slots (Infinity when uncapped) and
// MAX_STACK_ROWS_PER_OPERATION. maxStack <= 0 means "no catalogued stack
// data": a single row carrying the full quantity, the pre-existing behavior.
// clamped reports whether the plan's total fell short of the requested one.
// clampReason distinguishes WHY a plan fell short (L2 audit, Architect/UI
// hats): "slots" means the container's real remaining slot capacity bound
// it (final -- retrying cannot help), "stack-rows" means only the
// per-operation row cap did (the container has room -- repeating the action
// adds more). Callers fold their own pre-plan volume clamp in as "volume".
// rowCap exists so the batch path can pass its shared remaining budget.
export function planStackRows(totalQuantity, maxStack, slotsAvailable, rowCap = MAX_STACK_ROWS_PER_OPERATION) {
  if (!(maxStack > 0)) return { stacks: [totalQuantity], total: totalQuantity, clamped: false, clampReason: null };
  const slotBudget = Number.isFinite(slotsAvailable) ? Math.max(0, Math.trunc(slotsAvailable)) : Infinity;
  const rowBudget = Math.min(slotBudget, rowCap);
  const total = Math.min(totalQuantity, maxStack * rowBudget);
  const stacks = [];
  let remaining = total;
  while (remaining > 0) {
    const stack = Math.min(maxStack, remaining);
    stacks.push(stack);
    remaining -= stack;
  }
  const clamped = total < totalQuantity;
  return { stacks, total, clamped, clampReason: clamped ? (slotBudget < rowCap ? "slots" : "stack-rows") : null };
}

// Stack plan plus clamp-reason rule shared by the four single-item container
// give/fill paths and the batch give (issue #1615). Each stack row consumes its own slot, so the
// plan is bounded by the container's remaining slots (maxItemCount 0 means
// uncapped) as well as the per-operation row cap. volumeClamped is the
// caller's pre-plan volume clamp. toCapacity is false for Give and for Fill
// with a quantity: any plan clamp is reported. For Fill to capacity a plan
// bounded by the container's real slot capacity is "as much as fit", not a
// clamp; only the per-operation stack-row cap is reported (L2 audit, UI hat
// H-1). rowCap is the per-operation row budget still left; the batch passes its shared remaining budget,
// every other caller the default.
export function planContainerStacks(quantity, maxStack, { maxItemCount, currentCount, volumeClamped, toCapacity, rowCap = MAX_STACK_ROWS_PER_OPERATION }) {
  const slotsAvailable = maxItemCount > 0 ? maxItemCount - currentCount : Infinity;
  const plan = planStackRows(quantity, maxStack, slotsAvailable, rowCap);
  let clamped = volumeClamped;
  let clampReason = clamped ? "volume" : null;
  if (plan.clamped && (!toCapacity || plan.clampReason === "stack-rows")) {
    clamped = true;
    clampReason = plan.clampReason;
  }
  return { plan, clamped, clampReason };
}

// Volumes originate in PostgreSQL REAL columns, so a mathematically exact
// final unit can arrive as 0.999999999999 of a unit. Compare fixed micro-units
// to avoid rejecting that valid last item while still never exceeding capacity.
export function quantityThatFitsByVolume(maxVolume, currentVolume, unitVolume) {
  const scale = 1_000_000;
  const max = Math.round(maxVolume * scale);
  const current = Math.round(currentVolume * scale);
  const unit = Math.round(unitVolume * scale);
  if (unit <= 0) return Number.MAX_SAFE_INTEGER;
  return Math.max(0, Math.floor(Math.max(0, max - current) / unit));
}

// Volume clamp shared by Give (Storage and base container) and Fill with an
// explicit quantity (issue #1615): a quantity that exceeds the container's
// remaining volume is clamped to what fits; genuinely zero room is refused.
// Fill to capacity uses fillToCapacityQuantity below instead (different
// refusal text, no clamp).
export function clampQuantityToVolume(requestedQuantity, { maxVolume, currentVolume, unitVolume, templateId }) {
  const maxFit = quantityThatFitsByVolume(maxVolume, currentVolume, unitVolume);
  if (requestedQuantity > maxFit) {
    if (maxFit < 1) {
      throw new Error(`Storage is full by volume (${currentVolume.toFixed(1)}/${maxVolume.toFixed(1)} used, no room for even 1 unit of ${templateId})`);
    }
    return { quantity: maxFit, clamped: true };
  }
  return { quantity: requestedQuantity, clamped: false };
}

// Fill to capacity (quantity 0): as much as the remaining volume holds
// (the caller passes 1000000 when the container has no volume limit),
// capped at 1000000; no room at all is refused.
export function fillToCapacityQuantity(volumeRemaining) {
  const quantity = Math.min(volumeRemaining, 1000000);
  if (quantity < 1) throw new Error("Container is full (no volume remaining)");
  return quantity;
}


// ---- Base containers and Storage-tab containers ----

// A volume limit is tracked for one call when the container has a volume limit AND the item has a known per-unit
// volume; otherwise only the slots limit applies.
function volumeTracked(volume, unitVolume) {
  return Boolean(volume) && Number(volume.max) > 0 && Number(unitVolume) > 0;
}

// The container has no free slot at all: nothing can be given, whatever the quantity (a give always needs at least one new
// row). A route calls this as soon as it has counted the rows, before it reads the volume, so a full container is refused
// first; decideContainerGrant calls it again, which costs nothing.
export function checkContainerSlots(slots) {
  const maxSlots = Number(slots?.max) || 0;
  const usedSlots = Number(slots?.used) || 0;
  if (maxSlots > 0 && usedSlots >= maxSlots) {
    throw new Error(`Storage is full by item slot count (${usedSlots} of ${maxSlots} slots used).`);
  }
}

// One give or fill of ONE item into a container. `slots` is { max, used } (max 0 = no slot limit) and `volume` is
// { max, current } or null when the caller has no volume to check. `stackSize` is the item's maximum stack (0 = no
// catalogued stack: one row of the whole quantity), `quantity` the requested amount (ignored for toCapacity).
// Returns { quantity, plan, clamped, clampReason }. Refuses (throws) when the container has no room at all.
export function decideContainerGrant({ templateId, quantity, stackSize, unitVolume = 0, slots, volume = null, toCapacity = false, rowCap = MAX_STACK_ROWS_PER_OPERATION }) {
  checkContainerSlots(slots);
  const maxSlots = Number(slots?.max) || 0;
  const usedSlots = Number(slots?.used) || 0;
  const tracked = volumeTracked(volume, unitVolume);
  let granted = quantity;
  let volumeClamped = false;
  if (toCapacity) {
    // Fill to capacity: as much as the free volume holds, or the ceiling when no volume is tracked.
    const remaining = tracked ? quantityThatFitsByVolume(volume.max, volume.current, unitVolume) : 1000000;
    granted = fillToCapacityQuantity(remaining);
  } else if (tracked) {
    // An explicit quantity over the free volume is cut to what fits; no room for even one unit is refused.
    ({ quantity: granted, clamped: volumeClamped } = clampQuantityToVolume(granted, { maxVolume: volume.max, currentVolume: volume.current, unitVolume, templateId }));
  }
  const { plan, clamped, clampReason } = planContainerStacks(granted, stackSize, { maxItemCount: maxSlots, currentCount: usedSlots, volumeClamped, toCapacity, rowCap });
  return { quantity: granted, plan, clamped, clampReason };
}

// One entry of a Give Multiple batch: the batch never clamps, so an entry that does not fit whole is a refusal that
// names the reason ("rows", "slots" or "volume") and how many units would have fitted. `rowCap` is the row budget the
// batch has left. Returns { plan, refusal }; refusal is null when the entry fits whole.
export function decideBatchEntry({ stackSize, quantity, unitVolume = 0, slots, volume = null, rowCap }) {
  const maxSlots = Number(slots?.max) || 0;
  const usedSlots = Number(slots?.used) || 0;
  if (rowCap < 1) return { plan: null, refusal: { reason: "rows", fitted: 0 } };
  if (maxSlots > 0 && usedSlots >= maxSlots) return { plan: null, refusal: { reason: "slots", fitted: 0 } };
  let granted = quantity;
  let volumeClamped = false;
  if (volumeTracked(volume, unitVolume)) {
    const maxFit = quantityThatFitsByVolume(volume.max, volume.current, unitVolume);
    if (granted > maxFit) {
      granted = maxFit;
      volumeClamped = true;
    }
  }
  if (granted < 1) return { plan: null, refusal: { reason: "volume", fitted: 0 } };
  const { plan, clamped, clampReason } = planContainerStacks(granted, stackSize, { maxItemCount: maxSlots, currentCount: usedSlots, volumeClamped, toCapacity: false, rowCap });
  if (clamped) {
    return { plan, refusal: { reason: clampReason === "volume" ? "volume" : clampReason === "slots" ? "slots" : "rows", fitted: plan.total } };
  }
  return { plan, refusal: null };
}

// ---- Player backpacks ----

export const BACKPACK_DISPLAY_SLOTS = 40;
export const BACKPACK_DISPLAY_VOLUME = 225;

// The limits of a player's backpack, settled in one place. A backpack row whose stored limit is 0 (or negative) carries
// no limit the Console can read: the check does not enforce it (the game may size the pack by something the database does
// not hold, and inventing a limit would refuse grants the game accepts), while the screen shows 40 slots and 225 volume
// as its default figures. `slotsEnforced` and `volumeEnforced` say which kind a limit is.
export function effectiveBackpackLimits(row) {
  const slots = Number(row?.max_item_count);
  const volume = Number(row?.max_item_volume);
  const slotsEnforced = slots > 0;
  const volumeEnforced = volume > 0;
  return {
    maxSlots: slotsEnforced ? slots : 0,
    maxVolume: volumeEnforced ? volume : 0,
    slotsEnforced,
    volumeEnforced,
    displaySlots: slotsEnforced ? slots : BACKPACK_DISPLAY_SLOTS,
    displayVolume: volumeEnforced ? volume : BACKPACK_DISPLAY_VOLUME
  };
}

// A refusal because the target is full, as opposed to an error in reading it. The live grant refuses on the first kind and
// carries on past the second (liveGrantCapacity.js).
const capacityRefusal = (message) => Object.assign(new Error(message), { capacity: true });

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const amount = (value) => String(Number(Number(value).toFixed(2)));

// A grant creates new rows; it never tops up an existing stack. `items` are checked in order against the slots and
// volume the earlier items of the same grant already use. Refuses (throws) at the first item that does not fit whole, with
// the numbers; returns one stack plan per item otherwise.
export function decideBackpackGrant({ limits, usedSlots, usedVolume, items }) {
  const maxSlots = Number(limits?.maxSlots) || 0;
  const maxVolume = Number(limits?.maxVolume) || 0;
  let slots = maxSlots > 0 ? maxSlots - Number(usedSlots || 0) : Infinity;
  let slotsUsed = Number(usedSlots || 0);
  let volumeUsed = Number(usedVolume || 0);
  return items.map(({ templateId, quantity, stackSize, unitVolume }) => {
    const plan = planStackRows(quantity, stackSize, slots);
    if (plan.clampReason === "stack-rows") throw capacityRefusal("This grant exceeds the " + MAX_STACK_ROWS_PER_OPERATION + " stack limit. Try a smaller quantity.");
    if (slots < 1 || plan.clamped) {
      const needed = stackSize > 0 ? Math.ceil(quantity / stackSize) : 1;
      const free = Math.max(0, slots);
      throw capacityRefusal(`Not enough free backpack slots for ${templateId}: it needs ${plural(needed, "slot")} and ${free} ${free === 1 ? "is" : "are"} free (${slotsUsed} of ${maxSlots} used).`);
    }
    slots -= plan.stacks.length;
    slotsUsed += plan.stacks.length;
    const unit = Number(unitVolume);
    if (maxVolume > 0 && unit > 0) {
      if (quantity > quantityThatFitsByVolume(maxVolume, volumeUsed, unit)) {
        throw capacityRefusal(`Not enough backpack volume for ${templateId}: it needs ${amount(quantity * unit)} and ${amount(Math.max(0, maxVolume - volumeUsed))} is free (${amount(volumeUsed)} of ${amount(maxVolume)} used).`);
      }
      volumeUsed += quantity * unit;
    }
    return plan;
  });
}

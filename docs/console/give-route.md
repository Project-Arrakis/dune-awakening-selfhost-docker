# The unified give route and the shared capacity decision

Fork issue #1702 (part of the give refactor, #1615). Two separate changes ship together: one internal decision for "does this fit", and one new route, `POST /api/give`.

## One capacity decision

Every route that puts item rows into a backpack, a base container or a Storage-tab container now asks one module, `console/api/src/duneDb/capacityDecision.js`, whether the items fit. It takes plain numbers (the target's limits, what it holds, the item's stack size and volume) and answers with a plan or a refusal. The routes still read the target's limits and contents under their own row lock, so what changed is where the arithmetic lives, not when it runs.

Routes that use it: the player give (saved-row path), the live player grant, base container Give, Give Multiple, Fill and Add, and the Storage tab Give and Fill.

Refusals now carry numbers:

| Target | Refusal |
|---|---|
| Container, no free slot | `Storage is full by item slot count (3 of 3 slots used).` |
| Backpack, too few slots | `Not enough free backpack slots for ScrapMetal: it needs 3 slots and 2 are free (2 of 4 used).` |
| Backpack, too little volume | `Not enough backpack volume for ScrapMetal: it needs 15 and 10 is free (30 of 40 used).` |

The old texts were the same sentences without the numbers. A script that matched the full old text must match the start of it instead.

### Live grants (fork issue #1693)

A live grant is a game command; the game, not the Console, writes the item row. The Console cannot hold the backpack lock across that write, so the live check is best effort: it reads the backpack, applies the same decision and refuses with the same texts, but the game can change the backpack between the check and the delivery. Every caller of `grantPlayerItem` gets the check, including the add-on item rewards and the building and customization unlocks. The live check refuses only for a full backpack; an error in reading the backpack (no backpack row, a database error) is logged and the grant goes on, as it did before the check existed. The saved-row path still checks under the backpack row lock and fails on any error.

### A backpack whose stored limits are 0

Some backpack rows store 0 or -1 for slots and volume. The screen shows 40 slots and 225 volume for such a row. The check does not enforce a stored 0: the game may size the pack by something the database does not hold, and enforcing an invented 40 and 225 would refuse grants the game accepts. Both the screen and the check now read the row through one function (`effectiveBackpackLimits`), so they agree on what the stored value is; what they do with 0 is documented here and unchanged. One display change: a stored -1 used to show as -1 and now shows 40 and 225, like a stored 0.

## `POST /api/give`

One route, with the target in the body. Version 1:

- Targets: `baseContainer` (`baseId`, `containerId`) and `storage` (`storageId`). There is no player target; the player give routes stay.
- Modes: `give` takes a list of items, `fill` and `add` take exactly one. A Storage `give` takes one item per call in this version (the Storage tab has no batch write). `add` is for base containers.
- No dry run.

```json
{
  "mode": "give",
  "target": { "type": "baseContainer", "baseId": 12, "containerId": 345 },
  "items": [ { "itemId": "AzuriteOre", "quantity": 20 }, { "itemId": "PlantFiber", "quantity": 5 } ],
  "confirmation": "GIVE ITEMS TO STORAGE"
}
```

The route reads the body, then runs the matching old route's handler with the body that route would have read, so the write, the rate limit, the pending-delete and backup checks, the audit entry and the response are the old route's own:

| `mode` and `target.type` | Same as | Phrase | Action needed |
|---|---|---|---|
| `give`, `baseContainer` | `POST /api/bases/{baseId}/containers/{containerId}/give-items` (all or nothing, see below) | `GIVE ITEMS TO STORAGE` | `bases:give-item` |
| `fill`, `baseContainer` | `…/fill-item` | `FILL ITEM TO STORAGE` | `bases:fill-item` |
| `add`, `baseContainer` | `…/items` | `ADD ITEM TO CONTAINER` | `bases:add-item` |
| `give`, `storage` | `POST /api/storage/{storageId}/give-item` | `GIVE ITEM TO STORAGE` | `storage:mutate` |
| `fill`, `storage` | `POST /api/storage/{storageId}/fill-item` | `FILL ITEM TO STORAGE` | `storage:mutate` |

As with the old routes, items given or filled into storage appear in the game only after the owning map restarts.

**A base container `give` is always the batch.** It never clamps: a quantity that does not fit is refused as a whole, with nothing given. The old single-item `give-item` route clamps (it gives what fits and reports `clamped`). A caller that moves from `give-item` to `/api/give` and relied on the clamp gets a refusal instead; send a smaller quantity, or use `fill` for "as much as fits".

### Authorization

The route is gated on its own action, `bases:unified-give`, and then on the action in the last column. It can only narrow access: a principal needs both. The shipped owner and admin policies grant both through `*` and `bases:*`/`storage:*`. A policy that lists actions one by one (a saved `iam-policies.json` replaces the defaults) does not contain `bases:unified-give` and cannot use the new route until the operator adds it; the old routes keep working for that policy. The name shares no prefix with `bases:give-item`, `bases:fill-item` or `bases:add-item`, so a `bases:give-item*` wildcard does not grant it by accident.

## The old routes

The six routes below keep working unchanged and are deprecated:

`POST …/containers/{placeableId}/give-item`, `give-items`, `fill-item`, `POST …/containers/{placeableId}/items`, `POST /api/storage/{storageId}/give-item`, `POST /api/storage/{storageId}/fill-item`.

Each answers (for a caller who is signed in and allowed to use it) with the RFC 9745 `Deprecation` header (a date, the day this shipped) and `Link: </api/give>; rel="successor-version"`. There is no `Sunset` header: that promise needs a date the operator has not set.

They are removed only after two releases and 90 days with a call count of zero and the operator's word. The Console's own web pages still call the old routes, and the counter cannot tell a page from a script, so the count cannot reach zero until the web pages move to `/api/give` (fork follow-up issue).

### The call counter

Each call to an old route adds one to a counter. The counter holds, per route, the number of calls and the time of the first and last call. It never holds a request body, an item, a player, a base, a user or an address. It is kept in `runtime/generated/give-route-calls.json`, written in batches (every 30 seconds while calls come in, and when the Console stops), through the same atomic writer as the other Console stores.

- A missing file starts at zero. A file that cannot be read is moved aside as `give-route-calls.json.corrupt-<time>`, a warning is logged, and counting starts again from zero.
- A folder that cannot be written is a warning in the log (once per run of failures) and the counts stay in memory. A counter that fails never fails a give.
- `GET /api/give/route-calls` shows the counts, whether they are saved (`persisted`) and the last write error. It needs `server:read`.

## Known limits

- A live player grant is checked best effort and without a lock (see "Live grants" above): two live grants that arrive at the same moment, or the game changing the backpack between the check and the delivery, can still overfill a backpack. The saved-row path is locked.
- A backpack that stores 0 slots or 0 volume is not enforced. Whether to enforce the 40 slots and 225 volume the screen shows for such a row is a separate decision (fork follow-up issue, category api, priority 3).
- Storage give takes one item per call in this version.
- Two live give paths do not go through `grantPlayerItem` and so are not checked: the Care Package's live items and the add-on item grant API (`addonItemGrants.js`). They are listed in the fork follow-up issue for this work.
- The call counter is written every 30 seconds and when the Console stops; a crash can lose up to 30 seconds of counts.

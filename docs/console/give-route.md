# The unified give route and the shared capacity decision

Fork issue #1702 (part of the give refactor, #1615). Two separate changes ship together: one internal decision for "does this fit", and one new route, `POST /api/give`. Fork issue #1734 adds a player target, a typed Storage target and the vehicle cargo hold fix to the same route. Fork issue #1740 adds a delete mode.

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

One route, with the target in the body:

- Targets: `baseContainer` (`baseId`, `containerId`), `storage` (`actorId`, a placeable chest or a vehicle; `storageId` is the old name for the same thing) and `player` (`playerId`, give only).
- Modes: `give` takes a list of items, `fill` and `add` take exactly one, `delete` takes a selection (see "Delete mode" below). A Storage `give` takes one item per call in this version (the Storage tab has no batch write). `add` is for base containers. A player target takes `give` only (1 to 25 items); `fill` and `add` are refused with a 400.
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
| `give`, `player`, one item with an `itemId` | `POST /api/players/{playerId}/give-item-id` | none | `players:give-item` |
| `give`, `player`, one item with an `itemName` | `POST /api/players/{playerId}/give-item` | none | `players:give-item` |
| `give`, `player`, two or more items | `POST /api/players/{playerId}/give-items` | none | `players:give-item` |

As with the old routes, items given or filled into storage appear in the game only after the owning map restarts.

**A base container `give` is always the batch.** It never clamps: a quantity that does not fit is refused as a whole, with nothing given. The old single-item `give-item` route clamps (it gives what fits and reports `clamped`). A caller that moves from `give-item` to `/api/give` and relied on the clamp gets a refusal instead; send a smaller quantity, or use `fill` for "as much as fits".

### A Storage target says what it resolved (fork issue #1734)

A Storage target is an actor id. A bare number cannot be told from an inventory id by looking at it: on a live copy the same number was a chest's inventory id and the actor id of a loose Storage-tab box. So the write says what it resolved, in `result.target`: `{ actorId, kind, name, class }`, where `kind` is `placeable` or `vehicle`, `name` is the name the Storage tab lists, and `class` is the building type of a placeable or the class of a vehicle. A caller who meant another container sees the mismatch in the answer.

The request can say what it expects, and a mismatch is **refused with nothing written**:

- `expect`: `placeable` or `vehicle`. Another kind is refused (`Storage target 738 is a placeable, not a vehicle.`).
- `expectName`: the name the target must have. Case and runs of spaces are ignored. Another name is refused.

What is refused and what is only echoed:

| | Refused (nothing written) | Only echoed |
|---|---|---|
| An actor that is no Storage container at a base and no vehicle (a player's backpack, a refinery, a generator, an ownerless chest, a ghost) | yes, as before | |
| `expect` or `expectName` that do not match | yes | |
| `actorId` and `storageId` both sent and different | yes | |
| A vehicle with no cargo hold (`inventory_type` 0), or with more than one | yes | |
| An inventory id sent as if it were an actor id, when a Storage container happens to have that actor id | | yes: the write goes to that actor and the answer names it |

**A vehicle's cargo hold.** A vehicle's actor owns several inventories: the cargo hold is `inventory_type` 0, and the per-component holds are `inventory_type` NULL with no capacity. The Storage give and fill used to take the lowest inventory id of the actor, which could be a component hold. On a database with the column they now take only `inventory_type` 0 (a placeable that has no inventory of that type but exactly one inventory of any type keeps that one, as before; a vehicle never does). A placeable with two or more inventories and none of type 0 is refused with the separate-inventories text. A database without the column keeps the old pick for a placeable, and refuses a vehicle (its cargo hold cannot be told from a component hold there). Nothing already in a component hold is moved.

### A player target (fork issue #1734)

`give` to a player runs the old player routes' own code, and the route picks the delivery path with their rules. The answer says which one it used in `delivery`:

| `delivery` | Meaning |
|---|---|
| `database` | The Console wrote the item row in the player's backpack (all or nothing for a list). Graded items, ranked schematics and pre-augmented items take this path, and so does a plain item for an offline player in a list. Some of these need the player to log in again before the item shows. |
| `live` | The Console asked the game to give the item. Checked against the backpack first, best effort and without a lock (see "Live grants"). |
| `queued` | One plain item with no grade and no augments is queued as a game command and answered with `202` and a task, whatever the player's online state. |
| `mixed` | A list whose items took different paths. Each entry of `results` carries its own `delivery`. |

The old player routes ask for no confirmation phrase, so this target asks for none. A `confirmation` key is ignored. There is no player fill: a player has no container to fill, and `fill` and `add` return `400`. A list is checked as a whole before anything is written or sent: one bad item, or a set that does not fit the backpack, refuses all of it with `Nothing was granted.`

**All or nothing has a limit.** A list is all or nothing only when every item takes the `database` path: the rows are written in one transaction. When some or all items take the `live` path (the Console asks the game, one command per item), an item that fails after earlier ones were delivered does not undo them: the answer is `207`, `ok: false`, and each entry of `results` says which item was delivered and which failed. Read `delivery` and `results` before retrying a `207`; do not send the whole list again.

**One item and several items follow different rules** (the same as the old routes). One plain item (no grade, no augments, nothing that needs a database grant) checks that it fits the backpack and is then queued as a game command: the answer is `202` with a task and `delivery: queued`, and the game applies its own rules when it runs the command, so a refusal there shows in the task, not in the answer. Any other single item, and every item of a list of two or more, is planned first (stack sizes, volume, backpack slots, the set as a whole) and then written or sent, and the answer carries the result of each. A list with one item is a single item here. The Care Package and the add-on item grant API are not part of this route (they have their own routes, confirmation, rate limit and audit entry), but since #1739 they ask the same backpack capacity check before a live item (see "The Care Package and the add-on item grant API").

### The Console's own pages use this route (fork issue #1738)

Every page of the Console that gives, fills or adds items now calls `POST /api/give`: the base inventory tab (Give Item, Give Multiple Items, Fill, Add Item), the Storage tab (Give, Fill), the player pages (Give Items, Give Ice, Give Water) and Admin Tools (Hydrate All is the only give there). The request each page sends:

| Page action | Request |
|---|---|
| Base tab: Give Item (one) or several | `give`, target `baseContainer`, a list (one item is a list of one), phrase `GIVE ITEMS TO STORAGE` |
| Base tab: Fill | `fill`, target `baseContainer`, phrase `FILL ITEM TO STORAGE` |
| Base tab: Add Item | `add`, target `baseContainer`, phrase `ADD ITEM TO CONTAINER` |
| Storage tab: Give, Fill | `give` or `fill`, target `storage` with `expect` set to the row's kind (`placeable` or `vehicle`) when the row has one, phrase `GIVE ITEM TO STORAGE` or `FILL ITEM TO STORAGE` |
| Player pages: Give Items | `give`, target `player`, `asList: true` (one entry too), no phrase |
| Player pages: Give Ice, Give Water | `give`, target `player`, one item by id (queued, `202` with a task) |
| Admin Tools: Hydrate All | the Give Items request with `historyScope: "admin-tools"` and `historyFriendly` |

The delete pages follow (fork issue #1744), with the same phrase each page already asked for. A page's answer, error text and audit entry are the old route's, so nothing the operator reads changes:

| Page action | Request |
|---|---|
| Base tab: delete one stack, or part of one | `delete`, target `baseContainer`, `selection: { itemId }` (`count` only for part of a stack, never `null`), phrase `DELETE ITEM` |
| Base tab: delete selected stacks | `selection: { itemIds }`, phrase `DELETE ITEMS` |
| Base tab: delete everything | `selection: { all: true }`, phrase `DELETE ALL ITEMS` |
| Vehicle contents: the same three | target `vehicle` (`vehicleId`), the same three selections and phrases |
| Player pages: delete an inventory item | target `player`, `selection: { itemId }`, phrase `DELETE ITEM` |

A policy that lists the specific delete actions one by one keeps working on these pages with no change (see the next section). The Storage tab has no delete control, so the Storage target's delete is for scripts only.

Two request fields exist for these pages, both for a `player` target only (any other target refuses them with `400`):

- `asList: true` runs one item through the list route's rules and answers in the list's shape (`ok`, `results[]`, `delivery`). Without it, one plain item is queued as a single give, as before. The player pages' Give Multiple Items form always sends it, because it reads `results[]`.
- `historyScope: "admin-tools"` with an optional `historyFriendly` label (1 to 80 characters) makes the list route write the Admin Tools history row, as the old route did for Hydrate All. A scope forces the list route even for one item. A label alone is ignored for a single plain item (it has no history row to name) and is passed on for a list. Any other scope is refused.

Three visible differences, all because Give Item for one item on the base tab now runs as a list of one: (1) the old single `give-item` route clamped the amount to what fits; the list route refuses an item that does not fully fit and writes nothing, so the page shows the refusal (with the numbers) instead of a smaller amount. (2) A type-restricted container used to answer `200` with `skippedNotAccepted`, and the page showed "This container does not accept this item" with the list of what it takes; the list route refuses with an error (`Nothing was given. Item 1 is not allowed. <item> is not on the allowed-item list of <container>.`), which the page now shows as its error text, without the "accepts only" list. (3) A single give that needs more rows than the 1,000-row batch limit used to stop at the cap with "run Give again"; the list route refuses it whole and writes nothing. Nothing is written in cases (1) to (3). The rest of the page text is unchanged.

Audit and rate limit: a single base give through the list route is recorded as `bases.container-give-items` (it was `bases.container-give-item`), and single and several gives now share one rate-limit bucket, named after that audit action.

### Authorization

The action the mode and target need (the last column: `players:give-item` for a player target, `storage:mutate` for a Storage target, `bases:give-item`, `bases:fill-item` or `bases:add-item` for a base container) is always required. To get in at all, a principal holds either `bases:unified-give` or any one of those specific actions, so a saved policy that lists the specific actions one by one (a saved `iam-policies.json` replaces the defaults) works on the Console's pages with **no change** (fork issue #1738). The route can only narrow access: holding `bases:unified-give` alone, without the action the mode needs, is refused. An explicit `Deny` of `bases:unified-give` refuses a give, fill or add through the route even for a principal who holds a specific action (the old routes are not covered by that deny); the policy engine does support `Deny` statements. The delete mode has its own pair of rules (fork issue #1740): to get in, any one of `bases:unified-give`, the give actions, `bases:unified-delete` or the delete actions (`bases:delete-item`, `bases:bulk-delete-items`, `vehicles:delete-item`, `vehicles:bulk-delete-items`, `players:delete-item`; `storage:mutate` is shared); the delete action the target and selection need is always required; and an explicit `Deny` of `bases:unified-delete` refuses a delete (a give is not affected). Each Deny applies to its own mode only (fork issue #1744): a role that denies `bases:unified-give` to stop gives and lists the specific delete actions deletes through the route, and the other way round. A wildcard `Deny` such as `bases:*` matches both and refuses both. Holding `bases:unified-delete` alone grants nothing. Its name shares no prefix with the specific delete actions either. An API key needs the same: the scope for `bases:unified-give` or for one of the specific actions, and then the scope the mode needs. The name shares no prefix with `bases:give-item`, `bases:fill-item` or `bases:add-item`, so a `bases:give-item*` wildcard does not grant it by accident.

## Delete mode (fork issue #1740)

`mode: "delete"` deletes item rows. It takes `selection` instead of `items`, and exactly one of:

- `{ "itemId": 123, "count": 5 }`: one stack, or `count` of it (`count` is optional; without it the stack goes).
- `{ "itemIds": [123, 124] }`: several whole stacks (1 to 200).
- `{ "all": true }`: every item.

```json
{
  "mode": "delete",
  "target": { "type": "vehicle", "vehicleId": 9500 },
  "selection": { "itemIds": [4401, 4402] },
  "confirmation": "DELETE ITEMS"
}
```

Each pair of target and selection is one of the eight old delete routes, runs that route's own handler and gives its answer, so the phrase check, the rate limit, the pending-delete and backup checks, the audit entry and the errors are the old route's own. A pair no old route has is refused with a 400 before anything runs.

| `target.type` and `selection` | Same as | Phrase | Audit entry | Action needed |
|---|---|---|---|---|
| `baseContainer`, `itemId` (with or without `count`) | `DELETE /api/bases/{b}/containers/{p}/items/{itemId}` | `DELETE ITEM` | `bases.container-item-delete` | `bases:delete-item` |
| `baseContainer`, `itemIds` | `DELETE …/items` | `DELETE ITEMS` | `bases.container-items-delete` | `bases:bulk-delete-items` |
| `baseContainer`, `all` | `DELETE …/all-items` | `DELETE ALL ITEMS` | `bases.container-all-items-delete` | `bases:bulk-delete-items` |
| `vehicle` (`vehicleId`), `itemId` (with or without `count`) | `DELETE /api/vehicles/{v}/storage/items/{itemId}` | `DELETE ITEM` | `vehicles.storage-item-delete` | `vehicles:delete-item` |
| `vehicle`, `itemIds` | `DELETE …/storage/items` | `DELETE ITEMS` | `vehicles.storage-items-delete` | `vehicles:bulk-delete-items` |
| `vehicle`, `all` | `DELETE …/storage/all-items` | `DELETE ALL ITEMS` | `vehicles.storage-all-items-delete` | `vehicles:bulk-delete-items` |
| `storage` (`actorId`, optional `expect` and `expectName`), `itemId` or `itemIds` | `POST /api/storage/{id}/remove-items` | `REMOVE ITEMS FROM STORAGE` | `storage.remove-items` | `storage:mutate` |
| `player` (`playerId`), `itemId` | `DELETE /api/players/{id}/inventory/{itemId}` | `DELETE ITEM` | `players.inventory-delete` | `players:delete-item` |

Refused before anything runs: `count` with `itemIds` or `all`; `count` for a Storage or player target; `all` for a Storage target; `itemIds` or `all` for a player target (one item at a time); `items` with delete; `selection` with give, fill or add; a `vehicle` target for give, fill or add; `asList` or the history fields with delete. A vehicle's delete touches its cargo hold only, as the old vehicle routes do.

**Checks the Storage delete now makes.** Like the base container and vehicle deletes, a Storage delete refuses with a 409 when the chest's base has a delete queued, when its base was picked up into a backup, or when the vehicle has a delete queued, and deletes nothing (the check is in the remove route itself, so `POST /api/storage/{id}/remove-items` and the unified route agree). It used to skip these.

**What the delete reports for ids it does not find.** A Storage delete of an id that is not in the target (an unknown id, or one in another container) answers 200 with `removed: 0` and deletes nothing, as the old route did; the base container, vehicle and player deletes answer an error for it. Check `removed` when a script needs to know.

**Which checks name the target.** `expect` and `expectName` exist for a Storage target only. A base container, vehicle or player delete relies on the ownership checks inside its delete function (the item must be in that container, cargo hold or backpack), the same as the give mode: an id from another container is refused or found nothing, never deleted.

**What changes on the old Storage route.** `POST /api/storage/{id}/remove-items` used to take the lowest inventory id of the actor, which on a vehicle is a component hold, not the cargo hold (fork issue #1736): an item of the cargo hold was found in no inventory and nothing was deleted, and an item of a component hold could be deleted instead. It now takes the same target as Storage give and fill: a chest at a base (one inventory) or a vehicle's cargo hold, and refuses any other actor (a generator, a refinery, a player) or a chest with two separate storage inventories, with nothing deleted. The Console's pages do not call this route, so no page changes; a script that deleted from a component hold through it now gets a 400. It also refuses a vehicle that is travelling or in recovery, a hologram, a chest that is not claimed at a base and a chest with two storage inventories; the old "it may not have a storage module attached" text is replaced by the Storage give and fill text for a missing inventory.

Other places write item rows without being an item give, fill, add or delete, and are not part of this route and are unchanged: editing one item (`PATCH /api/players/{id}/inventory/{itemId}`), the repair tools, journey and contract completion, blueprint import and delete, server transfer, the add-on exchange jobs, the `dune admin grant-item` scripts and the base delete tool.

## The old routes

The seventeen routes below keep working unchanged and are deprecated: the nine give, fill and add routes since #1702 and #1734, and the eight delete routes since #1740.

Delete routes: `DELETE /api/bases/{baseId}/containers/{placeableId}/items/{itemId}`, `…/items`, `…/all-items`; `DELETE /api/vehicles/{vehicleId}/storage/items/{itemId}`, `…/storage/items`, `…/storage/all-items`; `POST /api/storage/{storageId}/remove-items`; `DELETE /api/players/{playerId}/inventory/{itemId}`.

The nine give, fill and add routes:

`POST …/containers/{placeableId}/give-item`, `give-items`, `fill-item`, `POST …/containers/{placeableId}/items`, `POST /api/storage/{storageId}/give-item`, `POST /api/storage/{storageId}/fill-item`, and (since #1734) `POST /api/players/{playerId}/give-item`, `give-item-id` and `give-items`.

A player target needs `players:give-item` (and, to get in, either that or `bases:unified-give`); the old player routes need only `players:give-item`.

Each answers (for a caller who is signed in and allowed to use it) with the RFC 9745 `Deprecation` header (a date, the day it was deprecated: 2026-12-15 for the give routes, 2026-12-17 for the delete routes) and `Link: </api/give>; rel="successor-version"`. A JSON answer that is an object also carries one added key, `deprecated`: `{ "message", "since", "successor" }`, for a caller that reads the body and not the headers; no other key of an answer changes (a script that compares a whole answer to a fixed object sees the new key). The log has one line per old route per run (the route and its successor, never a body, item, player or address). There is no `Sunset` header: that promise needs a date the operator has not set.

They are removed only after two releases and 90 days with a call count of zero and the operator's word. **After a downgrade to a release older than #1740 the delete counts restart at zero (that release keeps only the nine older keys): do not use them as removal evidence across a downgrade.** Count the days of zero from the last upgrade. The Console's own web pages call `/api/give` since #1738, so a call counted on an old route now comes from a script or an older browser tab, not from the pages. The counter still cannot tell those two apart.

### The call counter

Each call to an old route adds one to a counter. The counter holds, per route, the number of calls and the time of the first and last call. It never holds a request body, an item, a player, a base, a user or an address. It is kept in `runtime/generated/give-route-calls.json`, written in batches (every 30 seconds while calls come in, and when the Console stops), through the same atomic writer as the other Console stores.

- A counter file written by the release before #1734 has no entry for the three player routes, and one written before #1740 has none for the eight delete routes; they start at zero and the other counts are kept. A release that does not know the delete routes reads the file and keeps its own nine entries (a downgrade loses only the delete counts, at its next write).
- `GET /api/give/route-calls` also shows `deleteDeprecatedSince`.
- A missing file starts at zero. A file that cannot be read is moved aside as `give-route-calls.json.corrupt-<time>`, a warning is logged, and counting starts again from zero.
- A folder that cannot be written is a warning in the log (once per run of failures) and the counts stay in memory. A counter that fails never fails a give.
- `GET /api/give/route-calls` shows the counts, whether they are saved (`persisted`) and the last write error. It needs `server:read`.

## The Care Package and the add-on item grant API (fork issue #1739)

Both used to send a plain item to the game as a live command without asking whether the backpack had room, so they could send what every other give route refuses. They now ask the same capacity decision as the single give and the list give (slots, stack sizes, volume) before each live item, through the lenient check every live grant uses: only a real capacity refusal blocks. An error in READING the backpack (no backpack row, a database error, a missing column) or, for the add-on grant, a player the Console cannot resolve, is logged and the grant goes on exactly as it did before. Each keeps its own authorization, confirmation phrase, rate limit and audit entry.

| | Care Package | Add-on item grant (`admin.items.grant`) |
|---|---|---|
| Asked before | each plain (live) item of the kit; an item that needs a database grant keeps its own check inside the saved-row write | the one live item |
| Demand counted | the item together with the live items already delivered earlier in the same package (the game has not written them yet); an item whose command failed is not counted | the item |
| A refusal shows as | that item's own entry in the grant's results: `{ ok: false, item, error }` with the shared refusal text; the history summary names the item (`<name> x<n> failed: ...`); status `partial_failed` or `failed` | the call fails with HTTP 400 `{ ok: false, error }` with the shared refusal text, and the audit entry records the error |
| The rest | the other items of the package still run (partial results, not all or nothing); a failed package can be retried from history | nothing is sent and no receipt is written, so the add-on may retry the same `requestId` once there is room |
| Not checked | a player the Console has no database actor id for; mock mode | mock mode |

Behaviour that changes for an operator: a Care Package item or an add-on grant that used to overfill a backpack is now refused. Nothing else changes: an unknown player, an unreadable backpack or a player with no backpack row behaves as before.

## Known limits

- A live player grant is checked best effort and without a lock (see "Live grants" above): two live grants that arrive at the same moment, or the game changing the backpack between the check and the delivery, can still overfill a backpack. The saved-row path is locked.
- A backpack that stores 0 slots or 0 volume is not enforced. Whether to enforce the 40 slots and 225 volume the screen shows for such a row is a separate decision (fork follow-up issue, category api, priority 3).
- Storage give takes one item per call in this version.
- The Care Package's live items and the add-on item grant API check capacity like a live player grant: best effort, without a lock, against the database as it is when the check runs. See the previous section for what is not checked.
- Care Package, conservative counting: a live item is checked together with the live items delivered earlier in the same package, so if the game writes a row quickly the same item can be counted twice (it can refuse an item that would have fit). A database item of a package is checked on its own, without the live items delivered earlier in the same package.
- Care Package, history: a package with some refused or failed items is stored as `partial_failed` and counts as granted for the automatic rules, so an automatic grant is not retried; retrying the whole kit from history sends the items that were delivered a second time.
- Care Package, welcome message: the whisper that goes with a package is still sent when every item was refused.
- Care Package and add-on grant: a stackable item is counted as a new row (as in the other routes), so a backpack that could stack it into an existing row can be refused.
- A refused Care Package or add-on grant still counts against the route's rate limit.
- The call counter is written every 30 seconds and when the Console stops; a crash can lose up to 30 seconds of counts.

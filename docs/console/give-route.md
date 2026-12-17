# The unified give route and the shared capacity decision

Fork issue #1702 (part of the give refactor, #1615). Two separate changes ship together: one internal decision for "does this fit", and one new route, `POST /api/give`. Fork issue #1734 adds a player target, a typed Storage target and the vehicle cargo hold fix to the same route.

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
- Modes: `give` takes a list of items, `fill` and `add` take exactly one. A Storage `give` takes one item per call in this version (the Storage tab has no batch write). `add` is for base containers. A player target takes `give` only (1 to 25 items); `fill` and `add` are refused with a 400.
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

### Authorization

The route is gated on its own action, `bases:unified-give`, and then on the action in the last column (`players:give-item` for a player target). It can only narrow access: a principal needs both. The shipped owner and admin policies grant both through `*` and `bases:*`/`storage:*`. A policy that lists actions one by one (a saved `iam-policies.json` replaces the defaults) does not contain `bases:unified-give` and cannot use the new route until the operator adds it; the old routes keep working for that policy. The name shares no prefix with `bases:give-item`, `bases:fill-item` or `bases:add-item`, so a `bases:give-item*` wildcard does not grant it by accident.

## The old routes

The nine routes below keep working unchanged and are deprecated:

`POST …/containers/{placeableId}/give-item`, `give-items`, `fill-item`, `POST …/containers/{placeableId}/items`, `POST /api/storage/{storageId}/give-item`, `POST /api/storage/{storageId}/fill-item`, and (since #1734) `POST /api/players/{playerId}/give-item`, `give-item-id` and `give-items`.

A saved policy that lists actions one by one needs `players:give-item` and `bases:unified-give` to use a player target. The old player routes keep needing only `players:give-item`.

Each answers (for a caller who is signed in and allowed to use it) with the RFC 9745 `Deprecation` header (a date, the day this shipped) and `Link: </api/give>; rel="successor-version"`. There is no `Sunset` header: that promise needs a date the operator has not set.

They are removed only after two releases and 90 days with a call count of zero and the operator's word. The Console's own web pages still call the old routes, and the counter cannot tell a page from a script, so the count cannot reach zero until the web pages move to `/api/give` (fork follow-up issue).

### The call counter

Each call to an old route adds one to a counter. The counter holds, per route, the number of calls and the time of the first and last call. It never holds a request body, an item, a player, a base, a user or an address. It is kept in `runtime/generated/give-route-calls.json`, written in batches (every 30 seconds while calls come in, and when the Console stops), through the same atomic writer as the other Console stores.

- A counter file written by the release before #1734 has no entry for the three player routes; they start at zero and the other counts are kept.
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

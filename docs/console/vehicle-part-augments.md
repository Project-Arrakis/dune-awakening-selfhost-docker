# Vehicle part augments

Vehicle power supply units (PSUs) can carry augments. The Vehicles panel shows what a vehicle's PSU carries and lets an operator add, replace and remove augments, the same way the player Loadout does for an item.

## Which parts

Only the unique Polar Cap PSU of each vehicle has augment slots (two each): the Buggy, the three Ornithopters, the Sandbike, the Sandcrawler and the Treadwheel. Every other part, including the ordinary PSUs, has none and shows no Augments control. The list of PSUs and the augments that fit each comes from `runtime/data/augment-compatibility.json`, the same file the player Loadout uses, so a compatibility change there applies to both.

## What is read and written

A mounted part is a row in `dune.vehicle_modules`, not an item. Its augments are stored under the same key an item uses, `stats->'FAugmentedItemStats'`: a pair holding the applied augment names, their roll data and their grades. A part with none holds an empty pair. The edit writes only that key; the part's durability, water and customization stats are left exactly as they were.

Augments that stay on the part keep the roll and grade they already have, so adding or removing one never re-rolls the others. Newly added augments take the grade chosen in the dialog, raised to the augment's own minimum. Removing every augment writes the empty form the game uses.

No character's progression is written: the edit is made on the vehicle, so the Crafting keystones that open vehicle augment slots are not unlocked for anyone. A database from before the Blood and Ice update, which has no such keystones, is refused with nothing written.

The refusal applies to every edit, including removing all augments, and is checked before the backup is taken or a map is stopped. Every entry of the list must be an augment template id; an entry that is empty or not text is refused rather than read as a request to remove everything. Stopping a map disconnects every player on it until it is started again, and the Console has no reliable count of the players on a map, so the first dialog names the map, and the API refuses (HTTP 409, `code: "map_stop_required"`, `map`) until the request carries `acknowledgeMapStop` set to that map's name: the Console then asks a second, dangerous confirmation and sends it. A map that is not running is not stopped and needs no acknowledgement. After a good stop the map is read until its server has let go of the database (up to five reads, two seconds apart) before the write is tried. If a stop fails, the map is read again up to three times with a short pause: seen down, it is started again; still running, it is left running and no start is sent (it may still be shutting down, so the error says to check Server Control); unreadable, no start is sent (a start sent to a map that may be running is worse than none) and the error says the same. If a start fails, the error names the map and it has to be started from Server Control. The write checks inside its transaction that the map's server is not connected and refuses if it is ("still connected to the database ... Wait for it to finish stopping and try again"; nothing changes, and the map is started again), so a map started by something else after the check cannot overwrite the edit. The turn-taking and the in-flight guard live in the memory of the one API process, which is all a Console install runs; they would not hold across several API processes. Edits to vehicles on the same map, and vehicle decay repairs, take turns, and the map state is read again once an edit has its turn and the backup is done.

## Rules

| Rule | Why |
|---|---|
| The vehicle must be owned by the selected player's account | The edit is made on behalf of the owner. Co-owners and associates cannot be edited through someone else's vehicle. |
| Every character on the owning account must be offline | The game keeps a loaded vehicle's parts in memory, so a live session would overwrite the edit. |
| The vehicle must not be in transit, in Vehicle Backup or Stored for Recovery | Those states are owned by the game's own travel and recovery logic. |
| A full database backup is taken first | The edit changes saved vehicle state. |
| A running map holding the vehicle is stopped, then started again | Same reason as the offline rule, and the same procedure as Repair vehicle decay. Only a map stopped by this edit is started again. |
| A vehicle on a map the console cannot verify is refused before anything is backed up or stopped | An unverifiable running state is treated as unsafe. |
| A database that does not expose the vehicle lifecycle state is refused | Without it the console cannot tell a vehicle in transit from an idle one. |
| Only one edit per vehicle runs at a time, and the map state is read again after the backup | The backup can take minutes; the map may have started meanwhile. |
| Only a PSU with augment slots, and only augments that fit it | The gate is the compatibility data, not a guess from the part's name. |

## API

`POST /api/players/{playerId}/augment-vehicle-module`, permission `players:give-item` (the same action as augmenting an item), confirmation phrase `APPLY AUGMENTS`. Body: `vehicleId`, `moduleId`, `augments` (required: 0 to 2 template ids; an empty list removes all, a missing list is refused), `augmentQuality`, and `acknowledgeMapStop` (the name of the map, required only when the vehicle's map is running; without it the API answers 409 `map_stop_required` and stops nothing). The result reports `droppedStoredEntries`, the number of stored entries the rewrite removed beyond the edit itself, with `droppedRepeatedAugments` (a repeat of an augment that stays in the list) and `droppedUnnamedEntries`; the saved message names them. The request is audited as `players.augment-vehicle-module`. See the [API reference](API-REFERENCE.md).

`GET /api/vehicles` and `GET /api/players/{id}/vehicles` list each part with its `moduleId`, `augmentable`, `augmentSlots` and `augments`, and each vehicle with `ownerPlayerId`, one character of the owning account, which is the id the edit route takes. All four fields are additive.

# Market Bot seed plan: what it leaves out, and why

The bundled seed plan (`runtime/data/market-seed-plan.json`) is generated, not hand-written, and it lists
only some of the items in the catalog (`runtime/data/admin-items.json`). Until issue #440 nothing recorded
which items were left out or why, so a game build could add items that never reached the Exchange without
anyone noticing.

`runtime/data/market-seed-exclusions.json` is that record, and
`console/api/test/marketSeedCoverage.test.js` (run in CI with the rest of the API tests) enforces it.

## Runtime exclusions

The Market Bot applies the combined list to seeding, buyback, the picker, overrides and plan imports. Processed Ice and Solari are always blocked, even without the generated file. Glacial Ice remains available. A CSV import names skipped Exchange rows. A file with no eligible rows cannot replace the active plan. Clear an old blocked override with an empty patch.

The game list uses `Items.ExcludeFromExchange` and `Items.HideFromExchange`. The Console keeps the last valid list in memory if a reload fails. The market status field `exchangeExclusions` reports whether the list is current, degraded or unavailable. A cold start without the file can enforce only the built-in currencies and the independent plan restrictions.

After a catalog update, run `node scripts/market-exchange-exclusions.mjs --items /path/to/items.json --build BUILD` and repeat with `--check`. Review `runtime/data/market-exchange-exclusions.json`, preserve the Console additions and keep the raw game input private.

The bundled plan no longer seeds `Cine_Minotaur_Sword` or `Minotaur_Sword`. For build 1.6.0.1 the following 32 catalog IDs remain excluded by the existing plan even though the game tags do not exclude them. Any change to that decision needs a separate review.

- `BuggyBoost_7`
- `BuggyChassis_7`
- `BuggyEngine_7`
- `BuggyGenerator_PolarCap_6`
- `BuggyHullBackExtra_7`
- `BuggyHullBack_7`
- `BuggyHullFront_7`
- `BuggyInventory_7`
- `BuggyLocomotion_7`
- `BuggyMining_Polarcap_6`
- `ChoamStaticCompactorSchematic`
- `Combat_Heavy_B1C4_Unique_Top1`
- `Combat_Light_B1C4_Unique_Helmet1`
- `Combat_Light_B1C4_Unique_Top1`
- `Corpse`
- `HarkArEliteNPC`
- `Mouse_Corpse`
- `OrnithopterLightGenerator_PolarCap_6`
- `OrnithopterMediumGenerator_PolarCap_6`
- `OrnithopterTransportGenerator_PolarCap_6`
- `SandbikeBoost_7`
- `SandbikeChassis_7`
- `SandbikeEngine_7`
- `SandbikeGenerator_PolarCap_6`
- `SandbikeHull_7`
- `SandbikeInventory_7`
- `SandbikeLocomotion_7`
- `SandbikeScanner_7`
- `ScattergunEliteNPC`
- `SmugDmrParaNPC`
- `SmugShotEliteNPC`
- `TreadwheelGenerator_PolarCap_6`

## The rule

Every catalog item must be exactly one of:

1. **a row of the plan** (`rows[].template_id`), or
2. **covered by a whole-source rule** (`sources` in the exclusions file: Contracts, Customizations, Emotes), or
3. **listed under a reason** in `items`, grouped by a reason code defined in `reasons`.

A catalog item that is none of these fails the test and the failure names it. An exclusion entry that has
become a plan row, or no longer exists in the catalog, also fails, so the list cannot go stale and hide the
next regression of the same item. Every reason has a **decision**:

| Decision | Meaning |
|---|---|
| `excluded` | Left out for good, with the reason (tagged by the game, placeholder, no source, and so on). |
| `unverified` | Left out, but nobody has checked in game whether the exchange would list it. Searchable on purpose. |
| `candidate` | Probably belongs on the exchange; not added yet. |

## When the test fails after a game build

1. Update `admin-items.json` as usual.
2. For each item the test names: add it to the plan (regenerate the plan from the new build's data), **or**
   add its id to the right list under `items` in `market-seed-exclusions.json` (sorted, one id per line),
   or add a new reason code with a decision and a text.
3. Never list an item just to silence the test: pick the reason that is true. `legacy-unverified` is for
   "no reason was ever recorded", not for new items.

## The 17 items issue #440 named

| Items | Decision | Why |
|---|---|---|
| Ammunition Chest, Industrial Cooling System, Isotope Generator, Medical Storage Bin, Mineral Vault, Rapid Refinery, Salvage Locker, Sand Silo, Schematic Archive | `excluded` (`exchange-category`) | The 1.6.0.2 Exchange Consumables and Utility filters both exclude the native `Items.Consumables.BuildableSets` tag. The Exchange tree has no category for these patents. |
| Assault Ornithopter Water Storage Schematic, Scout Ornithopter Water Storage Schematic, Buggy Water Storage Schematic, Buggy Ice Cutteray Mk6 Schematic | `excluded` (`no-source`) | No source was found in 1.6.0.1. The 1.6.0.2 loot and crafting tables still contain no reference to these schematic templates. Re-check when a build adds a source. |
| Thermo-cap (`HeatConsumable`), Potent Thermo-cap (`B1C4_Unique_Consumable_T2`), Thermal Stabilizer (`B1C4_ThermalNeutralizer`) | Seeded | The 1.6.0.2 item and category tables place them under **Consumables → Utility**. The plan adds stock-grade stacks of 20 under the opt-in Polar Cap pack. Buyback stays below the verified Solari vendor price for Thermo-cap and Potent Thermo-cap. |
| Vial of Pestilent Mien (`Halloween_Consumable`) | `excluded` (`ended-event`) | Its known source was the Scourge vendor, who took Blood Marks. Blood and Ice removed the remaining event currency. [Funcom patch notes](https://duneawakening.com/news/dune-awakening-blood-and-ice-expansion-patch-notes/) |

Also recorded, from the same investigation: Glacial Ice and Processed Ice stay out on purpose
(`ice-buyback-loop`: their vendor prices would let buyback pay for a free refining loop); the placeholder-named
and NPC items are `placeholder`; every other item the game tags as not exchangeable is `game-excluded`.

The [Easy Dune Admin generator](https://github.com/n00bgames/eda-exchange-bot/blob/868ae5b6fbbdcc8cb148098162785481b5aeddd0/scripts/generate-seed-plan.py)
produced the three additional rows from the verified 1.6.0.2 item data. The plan retains its other listings.

## What the Exchange never carries (issue 1649)

One list, `runtime/data/market-exchange-exclusions.json`, is read at run time by every Exchange path: the Market Bot
seed and buyback, the new-item editor, the market item picker, CSV plans and the bot item rows. It has two parts, kept
apart on purpose:

- **`game`**: catalog items the game itself keeps off the Exchange (items tagged `Items.ExcludeFromExchange` or
  `Items.HideFromExchange`), so the bot mirrors the game. It is generated by `scripts/market-exchange-exclusions.mjs`
  from the game's private item table, never edited by hand, and regenerated after every game update (the file records
  the game build, the tags and the generator under `provenance`). Only plain ids are kept, and only ids that are in
  the item catalog; the game table itself is never committed. An item the game tags under a grant id that the
  catalog spells differently is listed under its catalog id in `game`, and the game's own id is kept in `gameGrantIds`
  (also honoured). The file is written atomically.
- **`consoleAdditions`**: ids the Console excludes on top of the game, each with a reason starting
  "Console addition:". Today: Processed Ice (a currency) and Solari (the main currency; the game already tags it, it is
  listed here too so the rule does not depend on the game data). **Glacial Ice is a farmed resource, not a currency,
  and is not excluded**; the shipped bot plan simply leaves it out (`ice-buyback-loop` above), and a person may add it.

The Console additions are also built into `console/api/src/services/marketItemOverrides.js`
(`CONSOLE_EXCHANGE_ADDITION_IDS`), so a missing or damaged file cannot let a currency in; a test fails if that list and
the file's `consoleAdditions` differ, if any id in the file is not a catalog id, or if an addition has no reason. The
plan's own `unsafe_template_ids` (mostly ids of NPC-only variants that are not catalog items) still apply as well. Since
issue 1655 the only catalog items on it that the game does not tag are four with a recorded reason (see "Aligned with
the game" below).

**If the file is damaged**, the Console fails closed as far as it can. A file that reads and has the right shape but
fails the count check (no game ids, no integer `provenance.gameCount`, or a different number of ids than it) is enforced
as listed, together with the list read last if there is one and any earlier file that failed the check (the union,
never less), also right after a restart; the status says `degraded`. The check needs the `provenance.gameCount` field,
so a hand-written file without it is degraded, not ok. A file that is missing, cannot be read, is not JSON or has invalid ids never replaces what was read
before in the same run (the last good list stays in force); after a restart there is nothing read yet, the status says
`unavailable`, and only the built-in Processed Ice and Solari rules and the plan's own unsafe list apply. The problem is
logged once per change and reported as `exchangeExclusions` (`state`, `problem`, a `version` that changes with the
list) in the market bot status API and as one line in the Market Bot panel. Processed Ice and Solari stay out even then, because they are built in.

**CSV plans.** A CSV row for an excluded item (for example from an export made before this list existed) is left out
and the import answers with a warning naming the ids; only an id in the plan's own unsafe list (without being
excluded) still refuses the whole file.

**Give is not an Exchange path.** Giving Processed Ice or Solari (the Give Ice button, give-item, Quick Rewards, the
Give catalog), fill, add and remove never read this list, and a test checks both that giving still works and that only
Exchange code reads the list. Player listings and the CHOAM terminals are not changed by this list.

### Aligned with the game (issue 1655)

Until issue 1655 the plan's own unsafe list kept 32 catalog items out that the game does not tag (it was stricter than
the game). Each was checked against the game data. 25 are made by a game recipe (Chromium Buggy and Sandbike parts, the
Polar PSU Mk6 parts, the Ice Cutteray Mk6 buggy part and three clothing pieces) and 7 have no recipe (the two corpse
items, one schematic and four elite NPC weapons). Now:

- **28 are allowed again** (off the plan's unsafe list). The bot excludes the game's list, the Console additions, and
  four items below, and nothing else among catalog items. The plan's list still holds ids that are not catalog items
  (NPC-only variants); of its 437 ids, 80 are catalog items: 76 the game tags, plus the four below.
- **4 stay excluded, with a recorded reason (`bot-only-exclusion`)**: three clothing pieces whose catalog name is the
  placeholder `XX_Cut` (no localised name) and `Corpse`, an unreleased resource. The plan's own generation notes exclude
  both kinds. This is the one reasoned departure from "exactly the game's list". A test fails if any other catalog item
  is on the plan's list without being game-tagged.
- **No item got a plan row.** The plan prices rows from the game's vendor prices. The six Polar PSU Mk6 parts show a
  base price in the game table, but no vendor sells those exact items (only their unique schematics are sold, for
  Processed Ice or House Scrip) and the game tags them as not buyable from vendors, so a Solari price is not shown by the
  data. The Chromium parts and the rest have no vendor price at all. These 24 are recorded as `no-price-source`
  candidates. The four elite NPC weapons have a base price but no catalog name, volume, stack size or tier, and the game
  gives them to no player (not sold, not in loot), so the bot would be their only source: recorded as `not-seeded`. They
  are not on the exclusion list, so an operator can still add one.
- **Counts.** The game table has 2150 ids tagged `Items.ExcludeFromExchange` (244 of them also `HideFromExchange`).
  660 of them are catalog ids and one more (the Desert Mechanic Set 2 patent) matches a catalog id through its grant id,
  so 660 + 1 = 661 catalog ids in `game` (the game's own spelling of the one grant id is in `gameGrantIds`); 1489 are
  not catalog items.
- **Existing listings.** Listings the bot already put on the market stay until a reseed. If no reseed schedule is on
  and an exchange has bot listings, the Market Bot panel shows a notice (remembered in the browser per exchange and per
  version of the exclusion list; dismissing it, or running a reseed of that exchange from the panel, clears it) that
  points at the Reseed tab. The notice says a reseed is needed only with a custom plan or items added by the operator:
the bundled plan has the same rows as before. Nothing runs by itself.

To refresh it after a game update (the item table path is private; the `--check` form reports a stale file):

```
node scripts/market-exchange-exclusions.mjs --items <game item table json> --build <game build>
```

Exit codes: 0 done (or current with `--check`), 1 stale (`--check` only), 2 usage error, 3 the input is not usable and
nothing was written (not the item table, no tagged items, a damaged previous output, or a list more than 10 percent
smaller than the previous one unless `--allow-shrink`; the shrink check is skipped when the previous output has no
game ids, and a missing output is a first run).

## What this does not do

* It does not decide that an `unverified` item is tradeable. Only a check in game does.
* It does not regenerate the plan. The generator lives outside this repository.

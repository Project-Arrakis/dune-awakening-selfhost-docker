# Changing a data file: who else reads it

Several files under `runtime/data/` are read by more than one layer of the Console. A change that is correct in one reader and unread by another is the usual way a data change ships a bug. Issue #1578 is the example: `runtime/data/augment-compatibility.json` gained alias rows (template id to item tags). The web picker read the alias table and offered augments for Hannivar's Insulated Stillsuit pieces; the API grant check never read it and rejected them. The change was tested in the picker only.

This page is the checklist for a change to any such file (the augment catalog, the item catalog, rule and recipe tables, anything a loader parses at start).

## For the author

1. **List every reader with a grep.** Search the whole repository for the file name, not only the layer you are editing:

   ```bash
   git grep -l "augment-compatibility" -- . ':!*.json'
   ```

   Paste the result into the PR under "Readers of every changed data file (grep result):", and say where each reader is tested. The PR template carries that line once the #1578 fix (PR 1584) is merged, because the template ships with it; until then, add the line to the description yourself.
2. **Open each reader.** For every file in the list, find the code path that uses the field you changed (or the new rows) and confirm it handles them. A loader that never reads a key is as much a reader as one that does.
3. **Test each reader against the new rows.** One test per layer is not enough. Walk every row of a changed table through every reader and compare their answers: the picker and the API check both run over every `itemAliases` row in `console/web/src/lib/augmentEligibility.test.ts` and `console/api/test/augmentAliasParity.test.js`, and each derives its expectation from the one table, so a row that either layer cannot resolve fails in that layer. Follow that pattern. Those two tests ship with the #1578 fix (PR 1584); until it is merged they exist only on that PR's branch, and on `main` the API loader still ignores `itemAliases`.
4. **Grant-path test for a new content family.** A PR that adds gear, weapon or augment rows includes one grant test through the API that applies a real augment to one item of each new family (a mock database is enough). Tags and display tests alone do not exercise the path an operator uses.

## For the reviewer

Ask, for every PR that changes a data file: **who else reads this file?** Do not accept the author's list as complete: run the grep yourself and open each reader. Reject a data change that names only one consumer, or that names a reader without saying where it is tested.

## Worked example: the augment catalog

The table and test list below describe the state once the #1578 fix (PR 1584) is merged. Before that, `duneDb.js` does not read `itemAliases` and `augmentAliasParity.test.js` does not exist; that gap is the bug.

`runtime/data/augment-compatibility.json` is read by:

| Reader | Uses |
|---|---|
| `console/api/src/duneDb.js` (`augmentCompatibilityCatalog`) | augment tags, equipment slots, display-name items and the `itemAliases` table, for the grant check |
| `console/web/src/lib/augmentEligibility.ts` | the same tables, for what the item pickers offer |
| `console/api/src/addonSeedJob.js` | per-augment roll counts only |
| `console/api/Dockerfile` | copies the file into the image |

Tests: `console/api/test/db.test.js`, `augmentAliasParity.test.js`, `adminCatalog.test.js`, `pre-augmented-gear-regression.test.js`, `addonSeedJob.test.js` and `console/web/src/lib/augmentEligibility.test.ts`. See also [PRE-AUGMENTED-GEAR.md](PRE-AUGMENTED-GEAR.md).

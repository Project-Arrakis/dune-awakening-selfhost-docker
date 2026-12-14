# Console actions that write: the inventory and the rules (#1581)

Every function in `console/web/src/api/*.ts` that sends a POST, PUT, PATCH or DELETE is listed in the inventory table with the
class of action it is and whether the panels that call it have been checked against the rule for that class. A test
(`console/web/src/api/mutationInventory.test.ts`) fails when a client function that writes is missing from the table, or
when the table lists one that no longer exists, so a new action cannot be added without deciding which class it is.

This is the first slice of #1581 (the audit of reset-on-success, keep-on-error and stale state). It is the inventory and
the guard. It is **not** the audit of the panels, and it does not add the shared form helper: every row is `unaudited`
until a panel has been read against its rule and marked `follows the rule` or `gap` (with a note and an issue).

## The rule per class

| Class | After success | After failure | When the selected player, base, vehicle or item changes |
|---|---|---|---|
| one-off (give, grant, add, fill, send, spawn, repair, unlock) | Reset every field to its default. | Keep every value so the user can retry or fix it. | Reset the dependent fields (quantity, grade, amount) and drop drafts that belong to the previous target. |
| settings (save, set, update, configure, enable) | Keep the saved values and show them as saved. | Keep the edits. | Drop drafts that belong to the previous target; warn on leaving with unsaved changes. |
| destructive (delete, remove, reset, restore, kick, ban, stop, clean) | Reset the form. | Keep the values. | Confirmation names the target and the count; ask again for an unusual quantity. |
| other (probes, previews, tests, exports, queries, checks) | Nothing to reset. | Show the error. | Not applicable. |

Every class: the action button is disabled while the request is pending (no double submit), the error says what failed,
and no success message is shown for a partial result without the details. Filters, search and view options are not
actions: they persist on purpose and are never sent with an action.

The class in the table is a first guess from the function name. Change it, with a note, when the real behaviour of the
action differs.

## How to add an action

1. Add the client function.
2. Add its row to `console/web/src/api/mutatingActions.inventory.md` (`module.function`, class, status `unaudited`, `follows the rule` or `gap`).
3. Run `npm test` in `console/web`: `mutationInventory.test.ts` names any function that is missing.

## Slices of #1581 already open

Admin Tools double send and Broadcast and Map Chat reset (#1594), the Care Package manual grant target (#1597) and the SQL
console one-query-at-a-time guard (#1598), on top of the give-form reset (#1580, #1593). Still to do under #1581: read the
panels against the rules above and mark each row, add the shared action-form hook, and the one-test-per-class suite.

## Inventory

The table is `console/web/src/api/mutatingActions.inventory.md` (one row per function: `module.function`, class, status). It sits next to the client code because the web test that checks it can only read files inside `console/web`.

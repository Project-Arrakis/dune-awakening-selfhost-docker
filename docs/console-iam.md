# Console IAM Architecture

**Status:** Current | **Last Updated:** December 2026

The Web Console applies an IAM action to every authenticated API route. Public authentication and health routes remain outside this gate, as do the public i18n read routes (`GET /api/i18n/languages` and `/translations`) and the signed peer-mesh i18n routes. Discord adapter routes continue to use their existing bearer-token and Discord capability checks.

## Authorization flow

1. `auth.js` verifies the opaque `asc_session={id}.{HMAC(id)}` cookie and loads the server-side session.
2. `actions.js` maps the request method and path to one action such as `players:read` or `server:restart`.
3. `policy.js` evaluates the session tier using explicit-deny precedence: Deny, then Allow, then default Deny.
4. An unmapped authenticated route is denied. `rbacParity.test.js` prevents new routes from being merged without a mapping.
5. A handler whose privilege depends on the request *body* runs a second check, `requireAction`, once the body is parsed. It re-runs both gates above against a narrower action, so it can only narrow access, never widen it.

## Content-conditional actions

`actionForRoute` sees a method and a path, never a body. A route that does two things at two different blast radii therefore resolves to the safer of the two, and the handler narrows it afterwards. These actions are listed in `CONTENT_CONDITIONAL_ACTIONS` in `actions.js` so `allKnownActions()` — the set the API key scope catalog and any policy-authoring tool read — still sees them.

| Action | Route | Reached when |
|---|---|---|
| `database:execute` | `POST /api/database/query` | the SQL is not read-only |

`POST /api/database/query` resolves to `database:query`, a read-shaped name, and accepts write SQL down the same route. Before the split that made the default admin policy's `Deny` on `database:mutate` and `database:write-config` decorative: the narrow structured cell-edit was denied while arbitrary `UPDATE`/`DELETE`/`DROP` stayed reachable through the raw-SQL path admin still held. The write half is now `database:execute`, denied to `admin` by default.

**The permission is not what enforces this.** `database:execute` is chosen by `isReadOnlySql`, which only asks whether the statement starts with a read keyword and avoids a blacklist — and every privileged mutation in this application is shaped `select dune.<fn>(...)`, which passes that test. `SELECT ... INTO` and `select 1; select fn()` pass it too. A keyword blacklist cannot be repaired to cover them (`delete` does not match `delete_actors`, and the schema ships hundreds of functions).

So the read path executes inside a `set transaction read only` transaction: **Postgres** refuses the write, whatever the classifier concluded. `database:execute` decides which path a statement takes and whether a pre-write backup is taken; the transaction is what makes the read path actually read-only (`databaseReadOnlyEnforcement.integration.test.js` covers this against a real database). The check runs before the mutation rate limiter and before the pre-write backup, so a refused caller triggers neither side effect.

Adding one: put the action in `CONTENT_CONDITIONAL_ACTIONS`, call `requireAction(req, res, action)` at the top of the handler, and decide its place in the default policies. `databaseQueryAuthz.test.js` is the pattern to copy for coverage.

## API key principals

An API key is the second principal type. It authenticates with `Authorization: Bearer <key>`
before `auth.js` runs, because a bearer request carries no CSRF token and `requireAuth` would
reject it. Its scope is a per-namespace Read/Read+write map of its own, evaluated by
`apiKeys.js` on top of the action this route resolved to.

Keys carry no configurable tier. The `owner` tier in the synthesized principal exists only so
`resolveSessionTier` recognises it — `owner` is `Allow *`, so the policy check is a no-op and
the key's scope map is the single thing deciding access. `settings:*`, `database:*`, `setup:*` and `community:*` are
denied to every key regardless of what its stored record says, which is what keeps key
management a browser-session operation. `updates:*` and `addons:*` are write-denied rather than
denied outright, so a key can poll for updates and list addons but never install either. See [console/api-keys.md](console/api-keys.md).

Session tier and identity are held in the server-side session store, not in the browser cookie. The store is persisted to `runtime/generated/sessions.json` with a MAC derived from the login password and session secret, so sessions survive a Console restart until they expire (12 hours) and are discarded if the password or secret changes or an entry fails verification.

## Policies

The default policies preserve full owner access and provide conservative defaults for admin, moderator and player sessions. Password logins and `ADMIN_AUTH_DISABLED=1` create owner sessions, so existing Console installations keep their current behavior.

**Saved policies and newer default Denies.** A saved `iam-policies.json` replaces the defaults wholesale, so a Deny added to the defaults later would not reach an install that had saved its policy. For the three system-backup actions (`backups:download-system`, `backups:import-system`, `backups:restore-system`) the console re-adds the shipped Deny to a saved `admin` tier on every load, unless that tier already denies them or lists one in an Allow by exact name. The Settings page shows a notice above the policy editor when it added a Deny (the tier now gets a 403 for those actions; save the policy to keep the change), and a warning when an exact-name Allow kept the Deny away, because those actions let a tier read every credential on the host through a system backup. Saving applies the same rule: the policy that is stored and enforced is the one with the shipped Deny added, and the page says what the save added, so removing an exact-name Allow takes effect at once instead of at the next restart. The same facts are logged at startup, and `GET /api/settings/iam/policies` returns them as `notices`. The reconcile covers the `admin` tier only; a saved `moderator` or `player` document that grants `backups:*` or `*` is the operator's own grant and is not changed. Policy statements have no `Condition` or `Resource`, so any matching Deny, including a narrow one, counts as already denying the action.

### The `player` tier is strict, and `observer` no longer exists

`player` is own-record-scoped and read-only: a player sees their own characters, the bases, vehicles and storage they **own** (permission rank 1; not ones they co-own or only have associate access to), the guild they belong to including its roster, and server health, and nothing else. The default `player` policy grants `players:read`, `guilds:read`, `server:read`, `bases:read`, `vehicles:read` and `storage:read`. The last four are tier-wide grants, not the scoping: only the exact routes in `console/api/src/playerOwnedScope.js` are reachable, and each is scoped to the caller in its own handler. `maps`, `blueprints`, `exchange` and `landsraad` reads are not granted, because none of them is scoped to the caller (there is no Live Map for players).

On top of the policy, a second gate (`console/api/src/playerTierGate.js`) applies to every player-tier session **whatever iam-policies.json says**: the session may only ever hold `players:read`, `guilds:read`, `server:read`, `bases:read`, `vehicles:read` and `storage:read`; `GET /api/players`, `/online` and `/search` return only the caller's linked characters; `GET /api/players/{id}` and its `inventory`, `vehicles`, `bases`, `currency` and `solaris-coin` sub-resources work only when `{id}` is one of the caller's own characters; `GET /api/guilds` lists only the caller's own guild and `GET /api/guilds/{id}/members` works only for it (names and ranks only). Every other path under `/api/players/` and `/api/guilds/`, and every non-GET method, answers 404 (that includes `GET /api/players/{id}/appearance`, the vehicle and base `appearance` leaves are likewise closed to the tier, and `/api/players/{id}/customizations` is the grant tool's route, not an own-record read). Outside those two prefixes a player reaches only `GET /api/server/status` (reduced to overall state, title, region, mode, population and per-map status: no addresses, ports, containers or raw output), and `GET /api/bases`, `/api/vehicles` and `/api/storage`. Those three lists are forced to the caller's own linked character at rank 1, ignore any client-supplied `playerId`/`access`, drop the names and ranks of other players on an asset, and replace an owner name with "You". Every other route that carries one of those actions (Live Map, base backups, readiness, host performance, restart history, ports, services, a chest's contents) answers 404. A vehicle counts as the player's only while they hold permission rank 1 on it; a vehicle their account originally owned whose rank 1 moved to someone else is not listed. A caller with no linked character sees nothing, and so does a failed lookup.

`observer` was the earlier name of this tier, with the same broad read grants. It is removed. For compatibility it is aliased, never honoured as its own tier: an old session or a signed Discord handoff that says `observer` becomes `player`, and a saved iam-policies.json that still contains an `observer` document loads with that key dropped (your other tiers are kept; a missing `player` is filled from the strict defaults). **Upgrade note:** people who signed in as `observer`/`player` and used to browse server-wide Bases, Storage, Vehicles or Maps now see only their own data (their own bases, vehicles and storage, and no Live Map); to give a tier more, grant it to `moderator`, not `player`. A saved `iam-policies.json` replaces the defaults wholesale, so an install whose saved `player` document predates this change has to add `server:read`, `bases:read`, `vehicles:read` and `storage:read` to it (or delete the `player` document to take the defaults) before players see Home and the owned-asset pages.

Policy documents use this shape:

```json
{
  "owner": {
    "version": 1,
    "tier": "owner",
    "statements": [
      { "Effect": "Allow", "Action": "*" }
    ]
  }
}
```

`Action` may be one string or an array. Exact actions, namespace wildcards such as `players:*`, and `*` are supported. Explicit Deny statements override Allow statements for every tier, including owner.

### Every action must exist

`PUT /api/settings/iam/policy` refuses a document naming an action that does not exist, listing the offenders. The test is *does this pattern match at least one action in the catalog*, so wildcards stay legal — `players:*` and `bases:delete-*` are fine, `player:*` and `players:reset-*` are refused because they match nothing.

This exists because the failure is asymmetric. A misspelled action in an **Allow** fails closed and grants nothing. The same string in a **Deny** withholds nothing while reading exactly like a restriction:

```json
{ "Effect": "Deny", "Action": ["players:reset-progression"] }
```

No route resolves to `players:reset-progression` — the route resolves to `players:reset` — so that statement denies nothing at all. It was this document's own example.

`GET /api/settings/iam/policies` returns an `actions` array alongside the policies: the full catalog, sorted. Policies are hand-authored JSON with no editor UI, so that response is the vocabulary to author against.

A file at `runtime/generated/iam-policies.json` that already names a dead action is **loaded, not discarded** — the Console logs one warning per pattern at startup and keeps the operator's policy in force. Rejecting the document would silently revert their whole policy to defaults, a bigger surprise than the dead pattern.

`POST /api/settings/iam/policy/test` returns `known` alongside `allowed`. A misspelled action answers `allowed: false`, which reads as "my Deny works" — `known: false` is what distinguishes a real denial from a typo.

The policy API is owner-only under the default policy:

- `GET /api/settings/iam/policies` returns the active policy store plus `actions`, the full catalog of valid action names.
- `PUT /api/settings/iam/policy` validates and atomically saves the complete policy store to `runtime/generated/iam-policies.json`. `GET /api/settings/iam/policies` returns a `revision` of the store; send it back as `If-Match` and a save is refused with `409` (current `policies`, `notices` and `revision` in the body, nothing written, audited as `iam.policy-conflict`) if the store changed since you read it. Without `If-Match` (or with a bare `*`) the save replaces the store unconditionally, as before; an empty `If-Match` is refused with `400`, and a quoted `"*"` or a list of tags is an ordinary tag that never matches. The policy is written to disk before it is enforced: if the write fails the save returns `500` and the policy in force is unchanged. At startup a saved file whose owner policy does not allow `settings:write` is not loaded (the built-in defaults are used and the log says why), so a hand edit cannot leave nobody able to open this editor. The Settings editor re-reads the store before saving: if the tier you are saving changed since the page showed it, it sends nothing and tells you (with a button to show the current policy); a change to a different tier does not stop the save. It sends the revision it just read, so only a save landing between that read and the write is refused with `409`; the editor keeps your text then. If the Console returned no revision (an older Console), the editor sends no `If-Match` and the save is unconditional.
- `POST /api/settings/iam/policy/test` evaluates an action for a tier without changing policy, and reports whether the action exists (`known`).

Updates that remove the owner's `settings:write` access are rejected so the local-password recovery path remains available.

## The split namespaces

`players:mutate` was one action covering all 41 mutating method+path pairs under `/api/players/` — kick, ban, wipe a character's progression, delete items from their inventory, mint currency, hand out max-level specializations. It is split by consequence:

| Action | Covers |
|---|---|
| `players:moderate` | kick, ban, unban |
| `players:configure-list` | change the inactive-player visibility threshold |
| `players:teleport` | teleport |
| `players:give-item` | give-item(s), give-item-id, augment-item, spawn-vehicle |
| `players:grant` | currency, XP, intel, faction reputation, faction, skill points/module, building & customization & recipe & research unlocks, specialization XP/grant-max/keystones, journey & tutorial completion |
| `players:reset` | reset-progression, clean-inventory, journey/tutorials/specializations/keystones resets |
| `players:delete-item` | delete one inventory row |
| `players:edit-item` | edit one inventory row in place |
| `players:repair` | gear, faction reputation, landsraad quests, login queue, vehicle decay, refuel, refill water |
| `players:recover` | character recovery |

**`players:mutate` is no longer in the catalog, but it still means what it meant.** See [Upgrading a policy that names a removed action](#upgrading-a-policy-that-names-a-removed-action) below. Shipped defaults are unchanged — `owner` (`*`) and `admin` (`players:*`) still reach everything, and `moderator`/`player` are untouched.

`guilds:mutate` was split for the same reason. `DELETE /api/guilds/{guildId}` is **disband** — it destroys the guild — and it shared one action with promoting a member, so a roster fix and a deletion were the same grant.

| Action | Covers |
|---|---|
| `guilds:disband` | delete the guild |
| `guilds:membership` | add a member, remove a member |
| `guilds:rank` | promote, demote |

Add and remove stay one action deliberately: two directions of the same roster knob. Both `DELETE` patterns are anchored regexes rather than prefix rules, because `/api/guilds/{id}` and `/api/guilds/{id}/members/{playerId}` share a prefix and the variable segment comes before the part that distinguishes them — the same reason `bases:delete` needs a real regex.

`bases:mutate` keeps the per-base knobs — refills (generator fuel and, since windtraps joined the generator refill, windtrap filters too), permissions, custodian, auto-refill enrollment, queue cancellations — and everything below was carved out of it for consequence or consent. Unlike the namespaces above, `bases:mutate` still exists and is still the bucket most base routes resolve to.

| Action | Covers |
|---|---|
| `bases:delete` | delete the base and everything on it |
| `bases:delete-item` | delete one stored item |
| `bases:bulk-delete-items` | delete several selected stacks, or clear a container |
| `bases:add-item` | create a new stored item |
| `bases:give-item` | give-item, give-items |
| `bases:fill-item` | fill an existing stack to its cap |
| `bases:unified-delete` | the delete mode of `POST /api/give` (fork issue #1740). One way in, with any one of `bases:delete-item`, `bases:bulk-delete-items`, `vehicles:delete-item`, `vehicles:bulk-delete-items`, `storage:mutate` or `players:delete-item`; the pair's own delete action is always needed too, so holding this alone grants nothing. An explicit Deny of this action refuses every delete through the route, and only a delete (the old delete routes are not covered by that deny) |
| `bases:unified-give` | one way into `POST /api/give` (holding any one of the specific actions below is the other); the mode and target always need `players:give-item` (a player target), `bases:give-item`, `bases:fill-item`, `bases:add-item` or `storage:mutate`. An explicit Deny of this action refuses a give, fill or add through the route, and only those: a delete is decided by `bases:unified-delete` (fork issue #1744). The old routes are not covered by that deny |
| `bases:write-config` | the auto-refill thresholds and scan intervals |
| `bases:export-backup` | download a base backup file: an existing backup, or a live base as a backup |
| `bases:import-backup` | import a base backup file as a new backup for a player |
| `bases:edit-backup` | reassign a picked-up base to another player, rename it, or move it to another map |
| `bases:delete-backup` | permanently delete a picked-up base and everything stored in it |

`bases:write-config` is the consent case rather than the blast-radius one: every other action here acts on one base and is reversible on that base, whereas the thresholds and intervals govern the automation for *every* enrolled base at once. An operator granted `bases:mutate` agreed to enroll bases, not to retune the policy behind all of them. It follows the per-feature settings convention (`exchange:write-config`, `maps:write-config`). Shipped defaults are unchanged: `owner` (`*`) and `admin` (`bases:*`) reach it, and `moderator` keeps `bases:read` only, so it can read the settings but not save them (`player` no longer holds `bases:read`).

`bases:import-backup` is a consent action: import creates a whole base (actors, pieces, stored items) for a player, so no `bases:read` or `bases:mutate` grant is read as consent to it; owner (`*`) and admin (`bases:*`) reach it, moderator/player/observer do not. `bases:edit-backup` is split out on the same grounds: reassigning hands a player a whole base. `bases:export-backup` is too: the file carries every item stored in the base and imports as a whole base on any server, so a `bases:read` grant is not consent to it. Listing base backups and the blueprint download stay under `bases:read`.

`blueprints:mutate` and `addons:mutate` were split on the same grounds.

| Action | Covers |
|---|---|
| `blueprints:export` | bulk export (`POST /api/blueprints/export`) |
| `blueprints:import` | import |
| `blueprints:delete` | delete one blueprint |
| `addons:remove` | uninstall an installed addon |
| `addons:toggle` | enable, disable |
| `addons:bridge` | the manifest-authorized action channel |
| `addons:testing` | Addon Testing: view its state, enable or disable it, upload, approve, preview, roll back or remove a test build, and its restricted preview bridge |

Bulk export is read-only in effect — it only reads each blueprint and zips the results, and `GET /api/blueprints/{id}/export` is already `blueprints:read`. It is deliberately **not** folded into `blueprints:read`: one call pulls up to 500 blueprints, so granting read access to the list is not consent to bulk extraction. No existing read grant widens.

`addons:bridge` is separate from lifecycle control because the bridge authorizes against the **installed addon's** declared permission rather than the caller — so "may enable an addon" must not imply "may run whatever that addon declared". API keys cannot reach any addon write regardless: `addons` is write-denied for keys, and the bridge refuses key principals outright.

`addons:testing` is not enough on its own: the handler also requires an owner or admin browser session and refuses API keys and `ADMIN_AUTH_DISABLED=1`, so granting it to a moderator policy reaches nothing. Its preview bridge accepts only typed reads and per-build test storage, never jobs, deliveries or SQL.

`players:unclassified` is a fail-closed sentinel, not something to grant. The three `POST`/`DELETE`/`PATCH /api/players/` prefix rules resolve to it so that a route nobody has classified yet cannot fall through to the method-agnostic `players:read` fallback and be authorized by a read-only grant. `actionSplits.test.js` asserts no route in `server.js` actually lands on it (and likewise for `guilds:`, `blueprints:` and `addons:`), so a new route fails CI until it is given a real action.

## Upgrading a policy that names a removed action

Splitting a coarse action is not a no-op for a policy that already named one. This document teaches the idiom

```json
{ "Effect": "Deny",  "Action": ["players:mutate"] },
{ "Effect": "Allow", "Action": ["players:*"] }
```

and simply deleting `players:mutate` turns that inside out: the `Deny` matches nothing, the surviving wildcard matches all ten successors, and the upgrade converts "no player mutations" into "every player mutation" — 22 actions gained and none lost, including `addons:bridge` and `guilds:disband`.

So the removed names are kept as **aliases**. `players:mutate`, `guilds:mutate`, `blueprints:mutate` and `addons:mutate` each resolve to exactly the actions the routes that used to resolve to them now resolve to:

| Removed | Now means |
|---|---|
| `players:mutate` | `moderate`, `teleport`, `give-item`, `grant`, `reset`, `delete-item`, `edit-item`, `repair`, `recover`, `unclassified` |
| `guilds:mutate` | `disband`, `membership`, `rank`, `unclassified` |
| `blueprints:mutate` | `export`, `import`, `delete`, `unclassified` |
| `addons:mutate` | `remove`, `toggle`, `bridge`, `unclassified` |

A `Deny` on a removed name still denies everything it used to; an `Allow` still grants everything it used to. `players:kick-all` is deliberately **not** in the list — it was already its own action before the split, so an alias must not hand it over.

The asymmetry is the point:

- **On load**, a stored policy naming a removed action is accepted and keeps its meaning. The Console logs one migration notice per name at startup, listing the successors.
- **On save**, `PUT /api/settings/iam/policy` refuses it, with an error naming the successors so the edit is mechanical.

That way an upgrade never silently re-interprets a policy and never refuses to start, while the next edit forces migration. Aliases are not in the catalog: they cannot be granted to an API key, and `GET /api/settings/iam/policies` does not offer them.

## Route maintenance

When adding an authenticated API route, add its method/path mapping to `actions.js` in the same change and run:

```bash
cd console/api
node --test test/rbacParity.test.js test/policy.test.js test/auth.test.js test/databaseQueryAuthz.test.js test/policyActionValidation.test.js test/actionSplits.test.js test/databaseReadOnlyEnforcement.integration.test.js
```

Parameterized routes use the method-aware and prefix mappings at the bottom of `actions.js`. Prefer exact mappings whenever the route has a fixed path.

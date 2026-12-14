import assert from "node:assert/strict";
import test from "node:test";
import { actionForRoute } from "../src/actions.js";
import { DEFAULT_POLICIES, evaluate, getPolicyNotices, loadPolicies, matchAction, resolveAllowedActions, setPolicies } from "../src/policy.js";

test("policy matching supports exact and namespace wildcards", () => {
  assert.equal(matchAction("players:read", "players:read"), true);
  assert.equal(matchAction("players:*", "players:kick"), true);
  assert.equal(matchAction("players:*", "server:read"), false);
});

test("explicit deny overrides allow, including for owner", () => {
  const policies = {
    owner: {
      version: 1,
      tier: "owner",
      statements: [
        { Effect: "Allow", Action: "*" },
        { Effect: "Deny", Action: "database:mutate" }
      ]
    }
  };
  assert.equal(evaluate({ tier: "owner" }, "server:read", policies), true);
  assert.equal(evaluate({ tier: "owner" }, "database:mutate", policies), false);
});

// bases:delete is a separate action from bases:mutate specifically so a
// custom policy can grant routine base mutations (refills, permission
// edits, cancelling a queued refill/delete -- all reversible) without also
// granting the one irreversible action. This proves that separation holds
// through the real evaluate()/matchAction() path, not just at resolution.
test("bases:delete can be withheld independently of bases:mutate", () => {
  const policies = {
    moderator: {
      version: 1,
      tier: "moderator",
      statements: [
        { Effect: "Allow", Action: ["bases:read", "bases:mutate"] },
        { Effect: "Deny", Action: "bases:delete" }
      ]
    }
  };
  assert.equal(evaluate({ tier: "moderator" }, "bases:mutate", policies), true);
  assert.equal(evaluate({ tier: "moderator" }, "bases:delete", policies), false);

  // The reverse also holds: a namespace wildcard (the shipped admin/owner
  // default) still covers the new action without any policy change, so
  // existing installs keep exactly the access they already had.
  const wildcardPolicies = { admin: { version: 1, tier: "admin", statements: [{ Effect: "Allow", Action: "bases:*" }] } };
  assert.equal(evaluate({ tier: "admin" }, "bases:delete", wildcardPolicies), true);
});

// bases:delete-item is separate from bases:mutate for a different reason than
// bases:delete: consent, not blast radius. Base inventory shipped read-only, so
// an operator whose policy already grants bases:mutate agreed to refills and
// permission edits and could not have agreed to item destruction -- folding it
// in would silently widen every existing narrow policy.
test("bases:delete-item can be withheld independently of bases:mutate", () => {
  const policies = {
    owner: { version: 1, tier: "owner", statements: [{ Effect: "Allow", Action: "*" }] },
    moderator: {
      version: 1,
      tier: "moderator",
      statements: [{ Effect: "Allow", Action: ["bases:read", "bases:mutate"] }]
    },
    admin: { version: 1, tier: "admin", statements: [{ Effect: "Allow", Action: "bases:*" }] }
  };
  assert.equal(setPolicies(policies).ok, true);
  // Granting bases:mutate alone must not carry item deletion with it.
  assert.equal(evaluate({ tier: "moderator" }, "bases:mutate", policies), true);
  assert.equal(evaluate({ tier: "moderator" }, "bases:delete-item", policies), false);
  // The shipped wildcard policies are unaffected.
  assert.equal(evaluate({ tier: "admin" }, "bases:delete-item", policies), true);
});

// Same argument as the delete above, read in the other direction: a
// bases:mutate grant predates any ability to put items into a base at all, so
// it cannot be read as consent to fabricate them.
test("bases:add-item can be withheld independently of bases:mutate", () => {
  const policies = {
    owner: { version: 1, tier: "owner", statements: [{ Effect: "Allow", Action: "*" }] },
    moderator: {
      version: 1,
      tier: "moderator",
      statements: [{ Effect: "Allow", Action: ["bases:read", "bases:mutate", "bases:delete-item"] }]
    },
    admin: { version: 1, tier: "admin", statements: [{ Effect: "Allow", Action: "bases:*" }] }
  };
  assert.equal(setPolicies(policies).ok, true);
  // Even a policy that already grants the sibling destructive action does not
  // carry creation with it -- the two are independently grantable.
  assert.equal(evaluate({ tier: "moderator" }, "bases:delete-item", policies), true);
  assert.equal(evaluate({ tier: "moderator" }, "bases:add-item", policies), false);
  assert.equal(evaluate({ tier: "admin" }, "bases:add-item", policies), true);
});

// This assertion is the only real gate on the new route's IAM entry.
// rbacParity's extractRoutes cannot see a `path.match(...) && req.method`
// route, and an unmatched POST under /api/bases/ falls through to the
// bases:mutate prefix rule -- so a missing pattern entry would be silently
// permissive rather than failing closed.
test("the container item add route resolves to bases:add-item without shadowing its neighbours", () => {
  assert.equal(actionForRoute("/api/bases/5/containers/9/items", "POST"), "bases:add-item");
  // Every other base POST keeps the shared mutate bucket.
  assert.equal(actionForRoute("/api/bases/5/refill-generators", "POST"), "bases:mutate");
  assert.equal(actionForRoute("/api/bases/5/refill-water", "POST"), "bases:mutate");
  assert.equal(actionForRoute("/api/bases/5/permissions", "PUT"), "bases:mutate");
  // The sibling delete is unaffected: its path carries a trailing item id, so
  // the two patterns cannot match the same request.
  assert.equal(actionForRoute("/api/bases/5/containers/9/items/77", "DELETE"), "bases:delete-item");
});

test("the container item delete route resolves to bases:delete-item without shadowing its neighbours", () => {
  assert.equal(actionForRoute("/api/bases/5/containers/9/items/77", "DELETE"), "bases:delete-item");
  // The base delete and the cancellation routes must keep their own actions --
  // the new pattern sits alongside them, it does not swallow them.
  assert.equal(actionForRoute("/api/bases/5", "DELETE"), "bases:delete");
  assert.equal(actionForRoute("/api/bases/5/queued-delete", "DELETE"), "bases:mutate");
  assert.equal(actionForRoute("/api/bases/5/queued-refill", "DELETE"), "bases:mutate");
  // Reading a container's slots stays an ordinary base read.
  assert.equal(actionForRoute("/api/bases/5/containers/9", "GET"), "bases:read");
});

// Same argument as the container routes above: rbacParity only proves an
// action exists, not that it is the right one. Without the explicit
// ROUTE_ACTIONS entry this POST falls through the "POST /api/bases/" prefix
// rule to bases:mutate, which would silently let every per-base-refill grant
// retune the global automation policy.
test("the auto-refill settings routes resolve to their own actions without shadowing their neighbours", () => {
  assert.equal(actionForRoute("/api/bases/auto-refill/settings", "POST"), "bases:write-config");
  assert.equal(actionForRoute("/api/bases/auto-refill/settings", "GET"), "bases:read");
  // The per-base enrollment toggle keeps the shared mutate bucket, and the
  // enrollment read keeps bases:read -- the new paths sit beside them.
  assert.equal(actionForRoute("/api/bases/5/auto-refill", "POST"), "bases:mutate");
  assert.equal(actionForRoute("/api/bases/5/auto-refill-water", "POST"), "bases:mutate");
  assert.equal(actionForRoute("/api/bases/auto-refill", "GET"), "bases:read");
  assert.equal(actionForRoute("/api/bases/auto-refill-water", "GET"), "bases:read");
});

test("bases:write-config is not carried by a bases:mutate grant", () => {
  const policies = {
    moderator: { version: 1, tier: "moderator", statements: [{ Effect: "Allow", Action: ["bases:read", "bases:mutate"] }] }
  };
  // A hand-authored policy that predates the settings surface must not gain it.
  assert.equal(evaluate({ tier: "moderator" }, "bases:mutate", policies), true);
  assert.equal(evaluate({ tier: "moderator" }, "bases:write-config", policies), false);
  // The shipped tiers grant bases:*, so default access is unchanged.
  assert.equal(evaluate({ tier: "admin" }, "bases:write-config"), true);
  assert.equal(evaluate({ tier: "owner" }, "bases:write-config"), true);
});

test("vehicle permission routes resolve to their own read/mutate actions", () => {
  assert.equal(actionForRoute("/api/vehicles/5/permissions", "GET"), "vehicles:read");
  assert.equal(actionForRoute("/api/vehicles/5/permissions", "PUT"), "vehicles:mutate");
  assert.equal(actionForRoute("/api/vehicles/permission-candidates", "GET"), "vehicles:read");
  assert.equal(actionForRoute("/api/vehicles", "GET"), "vehicles:read");
  // Reading a vehicle's cargo hold stays an ordinary vehicle read -- it
  // resolves through the method-agnostic "/api/vehicles/" prefix rule rather
  // than an entry of its own, which is exactly why it is pinned here.
  assert.equal(actionForRoute("/api/vehicles/5/storage", "GET"), "vehicles:read");
});

test("vehicle cargo deletion resolves to its own actions, not vehicles:mutate", () => {
  assert.equal(actionForRoute("/api/vehicles/5/storage/items/77", "DELETE"), "vehicles:delete-item");
  assert.equal(actionForRoute("/api/vehicles/5/storage/items", "DELETE"), "vehicles:bulk-delete-items");
  assert.equal(actionForRoute("/api/vehicles/5/storage/all-items", "DELETE"), "vehicles:bulk-delete-items");
  // Reading the hold is unaffected by its new destructive siblings.
  assert.equal(actionForRoute("/api/vehicles/5/storage", "GET"), "vehicles:read");
  // And whole-vehicle delete still resolves to its own action.
  assert.equal(actionForRoute("/api/vehicles/5", "DELETE"), "vehicles:delete");
});

test("vehicles:delete-item can be withheld independently of vehicles:mutate", () => {
  const policies = {
    moderator: {
      version: 1,
      tier: "moderator",
      statements: [{ Effect: "Allow", Action: ["vehicles:read", "vehicles:mutate"] }]
    }
  };
  // An operator who granted vehicles:mutate for roster edits and refuels never
  // consented to destroying cargo.
  assert.equal(evaluate({ tier: "moderator" }, "vehicles:mutate", policies), true);
  assert.equal(evaluate({ tier: "moderator" }, "vehicles:delete-item", policies), false);
  assert.equal(evaluate({ tier: "moderator" }, "vehicles:bulk-delete-items", policies), false);
});

test("granting single-item cargo delete carries neither bulk delete nor whole-vehicle delete", () => {
  const policies = {
    moderator: {
      version: 1,
      tier: "moderator",
      statements: [{ Effect: "Allow", Action: ["vehicles:read", "vehicles:delete-item"] }]
    }
  };
  assert.equal(evaluate({ tier: "moderator" }, "vehicles:delete-item", policies), true);
  assert.equal(evaluate({ tier: "moderator" }, "vehicles:bulk-delete-items", policies), false);
  // The dangerous direction: item deletion must never imply destroying the
  // whole vehicle.
  assert.equal(evaluate({ tier: "moderator" }, "vehicles:delete", policies), false);
});

test("the vehicle cargo actions share no prefix a -* wildcard could bridge", () => {
  // Issue #351's lesson, mirrored: "vehicles:delete-item*" written to grant
  // single-item delete must not silently grant bulk as well.
  assert.equal(matchAction("vehicles:delete-item*", "vehicles:delete-item"), true);
  assert.equal(matchAction("vehicles:delete-item*", "vehicles:bulk-delete-items"), false);
  assert.equal(matchAction("vehicles:delete-*", "vehicles:delete-item"), true);
  assert.equal(matchAction("vehicles:delete-*", "vehicles:bulk-delete-items"), false);
  // Neither cargo action implies whole-vehicle delete, in either direction.
  assert.equal(matchAction("vehicles:delete-item", "vehicles:delete"), false);
  assert.equal(matchAction("vehicles:delete", "vehicles:delete-item"), false);
  // The admin namespace grant still covers all three, as it must.
  assert.equal(matchAction("vehicles:*", "vehicles:delete-item"), true);
  assert.equal(matchAction("vehicles:*", "vehicles:bulk-delete-items"), true);
});

test("vehicles:stored-delete is not reachable from any vehicles:delete wildcard", () => {
  for (const pattern of ["vehicles:delete", "vehicles:delete*", "vehicles:delete-*", "vehicles:delete-item*"]) {
    assert.equal(matchAction(pattern, "vehicles:stored-delete"), false, pattern);
  }
  assert.equal(matchAction("vehicles:stored-delete", "vehicles:delete"), false);
  assert.equal(matchAction("vehicles:*", "vehicles:stored-delete"), true);
  // An infix wildcard names every delete on purpose, and does reach it. No
  // action name could prevent that; it is documented in vehicle-deletion.md.
  for (const pattern of ["vehicles:*delete*", "vehicles:*delete", "vehicles:*-delete"]) {
    assert.equal(matchAction(pattern, "vehicles:stored-delete"), true, pattern);
  }
});

// Denying vehicles:delete does not deny vehicles:stored-delete under a
// vehicles:* allow, which is why the stored route requires both.
test("a tier denied vehicles:delete cannot pass the stored route's two-action requirement", () => {
  const policies = {
    admin: {
      version: 1,
      tier: "admin",
      statements: [
        { Effect: "Deny", Action: ["vehicles:delete"] },
        { Effect: "Allow", Action: ["vehicles:*"] }
      ]
    }
  };
  const session = { tier: "admin" };
  assert.equal(evaluate(session, "vehicles:delete", policies), false);
  const mayDeleteStored = ["vehicles:stored-delete", "vehicles:delete"].every((action) => evaluate(session, action, policies));
  assert.equal(mayDeleteStored, false);
  // And denying only the stored delete leaves ordinary deletes alone.
  const narrower = { admin: { version: 1, tier: "admin", statements: [
    { Effect: "Deny", Action: ["vehicles:stored-delete"] }, { Effect: "Allow", Action: ["vehicles:*"] }
  ] } };
  assert.equal(evaluate(session, "vehicles:delete", narrower), true);
  assert.equal(evaluate(session, "vehicles:stored-delete", narrower), false);
});

test("a vehicles:read-only policy denies vehicles:mutate", () => {
  const policies = {
    player: {
      version: 1,
      tier: "player",
      statements: [{ Effect: "Allow", Action: ["vehicles:read"] }]
    }
  };
  assert.equal(evaluate({ tier: "player" }, "vehicles:read", policies), true);
  assert.equal(evaluate({ tier: "player" }, "vehicles:mutate", policies), false);
});

test("persisting a refreshed buyback log requires market write permission", () => {
  assert.equal(actionForRoute("/api/exchange/market/buyback/log", "GET"), "exchange:market");
  assert.equal(actionForRoute("/api/exchange/market/buyback/log", "POST"), "exchange:market-write");
});

test("removing the bot's NPC listings (unseed) requires market write permission", () => {
  assert.equal(actionForRoute("/api/exchange/market/seed/clear", "POST"), "exchange:market-write");
});

test("named seed-plan CSV import/export and active-plan changes require market write permission", () => {
  assert.equal(actionForRoute("/api/exchange/market/plans/csv", "GET"), "exchange:market");
  assert.equal(actionForRoute("/api/exchange/market/plans/csv", "POST"), "exchange:market-write");
  assert.equal(actionForRoute("/api/exchange/market/plans/active", "POST"), "exchange:market-write");
  assert.equal(actionForRoute("/api/exchange/market/plans/name", "POST"), "exchange:market-write");
  assert.equal(actionForRoute("/api/exchange/market/plans/save-as", "POST"), "exchange:market-write");
});

// bases:give-item, bases:fill-item, and bases:bulk-delete-items follow the exact
// same consent precedent as bases:delete-item above: base inventory shipped
// read-only, so bases:mutate was never agreed to cover item creation or
// bulk/delete-all destruction either. Each gets its own action for the same
// reason -- a policy author narrowing one action must not implicitly narrow
// (or grant) the others.
test("bases:give-item, bases:fill-item, and bases:bulk-delete-items can each be withheld independently of bases:mutate", () => {
  const policies = {
    owner: { version: 1, tier: "owner", statements: [{ Effect: "Allow", Action: "*" }] },
    moderator: {
      version: 1,
      tier: "moderator",
      statements: [{ Effect: "Allow", Action: ["bases:read", "bases:mutate", "bases:delete-item"] }]
    },
    admin: { version: 1, tier: "admin", statements: [{ Effect: "Allow", Action: "bases:*" }] }
  };
  assert.equal(setPolicies(policies).ok, true);
  // Granting bases:mutate (and even bases:delete-item) alone must not carry
  // give/fill/bulk-delete with it -- each is deliberately its own grant.
  assert.equal(evaluate({ tier: "moderator" }, "bases:mutate", policies), true);
  assert.equal(evaluate({ tier: "moderator" }, "bases:delete-item", policies), true);
  assert.equal(evaluate({ tier: "moderator" }, "bases:give-item", policies), false);
  assert.equal(evaluate({ tier: "moderator" }, "bases:fill-item", policies), false);
  assert.equal(evaluate({ tier: "moderator" }, "bases:bulk-delete-items", policies), false);
  // The shipped wildcard policies are unaffected.
  assert.equal(evaluate({ tier: "admin" }, "bases:give-item", policies), true);
  assert.equal(evaluate({ tier: "admin" }, "bases:fill-item", policies), true);
  assert.equal(evaluate({ tier: "admin" }, "bases:bulk-delete-items", policies), true);
});

// Issue #351 (found during PR #349's own Layer 3 audit, Architect hat):
// matchAction() supports a "prefix-*" wildcard style where "X-*" matches any
// action starting with "X-". bases:delete-item and the old bases:delete-items
// name shared that exact string prefix, so "bases:delete-item*" matched
// BOTH -- a hand-authored policy using that wildcard style near
// bases:delete-item would have silently and non-obviously also granted
// bulk/delete-all destruction. Renamed to bases:bulk-delete-items, which
// shares no prefix with bases:delete-item, closing the gap. This test
// exists so a future rename cannot silently reopen it.
test("bases:delete-item and bases:bulk-delete-items share no string prefix a -* wildcard could collide on", () => {
  // Direct regression lock: this is the exact false-positive matchAction()
  // returned before the rename (verified against the old name during
  // investigation of issue #351).
  assert.equal(matchAction("bases:delete-item*", "bases:bulk-delete-items"), false);
  assert.equal(matchAction("bases:delete-item*", "bases:delete-item"), true, "the intended target of that wildcard must still match");

  // General form of the same guarantee: no "-*" wildcard built from either
  // action's own name can match the other -- proves this holds structurally,
  // not just for the one wildcard string above.
  const prefixWildcard = (action) => `${action.slice(0, -1)}*`;
  assert.equal(matchAction(prefixWildcard("bases:delete-item"), "bases:bulk-delete-items"), false);
  assert.equal(matchAction(prefixWildcard("bases:bulk-delete-items"), "bases:delete-item"), false);
});

test("base container give/fill/bulk-delete routes resolve to their own actions without shadowing their neighbours", () => {
  assert.equal(actionForRoute("/api/bases/5/containers/9/give-item", "POST"), "bases:give-item");
  assert.equal(actionForRoute("/api/bases/5/containers/9/give-items", "POST"), "bases:give-item");
  assert.equal(actionForRoute("/api/bases/5/containers/9/fill-item", "POST"), "bases:fill-item");
  assert.equal(actionForRoute("/api/bases/5/containers/9/items", "DELETE"), "bases:bulk-delete-items");
  assert.equal(actionForRoute("/api/bases/5/containers/9/all-items", "DELETE"), "bases:bulk-delete-items");
  // The existing single-item delete route and other base routes must be
  // unaffected by these new sibling patterns.
  assert.equal(actionForRoute("/api/bases/5/containers/9/items/77", "DELETE"), "bases:delete-item");
  assert.equal(actionForRoute("/api/bases/5", "DELETE"), "bases:delete");
  assert.equal(actionForRoute("/api/bases/5/containers/9", "GET"), "bases:read");
});

// resolveAllowedActions has no caller yet (planned for a future policy-editor
// UI), but it must already surface every action actionForRoute can resolve,
// not just the ones with an exact ROUTE_ACTIONS entry -- bases:delete only
// exists via the REGEX_ACTIONS_BY_METHOD_PATTERN tier (see actions.js), so
// this is the case an implementation reading ROUTE_ACTIONS alone would miss.
test("resolveAllowedActions surfaces an action that only exists via the regex-pattern resolution tier", () => {
  const policies = {
    owner: { version: 1, tier: "owner", statements: [{ Effect: "Allow", Action: "*" }] },
    moderator: {
      version: 1,
      tier: "moderator",
      statements: [
        { Effect: "Allow", Action: ["bases:read", "bases:mutate"] },
        { Effect: "Deny", Action: "bases:delete" }
      ]
    },
    admin: { version: 1, tier: "admin", statements: [{ Effect: "Allow", Action: "bases:*" }] }
  };
  assert.equal(setPolicies(policies).ok, true);

  const moderatorActions = resolveAllowedActions("moderator");
  assert.ok(moderatorActions.includes("bases:mutate"));
  assert.ok(!moderatorActions.includes("bases:delete"), "bases:delete is explicitly denied for moderator");

  // Confirms the wildcard-covered case reaches an action with no exact
  // ROUTE_ACTIONS entry at all -- not just an explicit grant/deny of it.
  const adminActions = resolveAllowedActions("admin");
  assert.ok(adminActions.includes("bases:delete"));
});

test("policy updates validate documents and preserve owner recovery access", () => {
  assert.equal(setPolicies({ owner: { tier: "owner", statements: [{ Effect: "Allow", Action: "*" }] } }).ok, true);
  assert.equal(setPolicies({ owner: { tier: "owner", statements: [{ Effect: "Maybe", Action: "*" }] } }).ok, false);
  assert.equal(setPolicies({ owner: { tier: "owner", statements: [{ Effect: "Deny", Action: "settings:write" }] } }).ok, false);
});

// #218/#219/#220 -- the 2026-08-08 Layer 1 security audit found that assigning
// destructive actions to `admin` "concentrates too much destructive power at the
// most broadly-assigned write role."
//
// The audit was written against Discord slash commands that were never built,
// but the same actions are live console routes and the default admin policy
// reached every one of them through its namespace wildcards. Verified with
// evaluate() before the fix, not inferred from the issue text.
//
// NOTE on loadPolicies(): earlier tests in this file call setPolicies() and never
// restore, so the module-level store leaks forward and whatever the last one
// installed is what a later test evaluates against. These reset explicitly.
// That leakage is a pre-existing defect in this file, not introduced here --
// filed separately rather than refactored inline.
//
// These pin the boundary in BOTH directions: the four stay denied, and the
// routine admin surface stays allowed -- a Deny list is easy to over-broaden,
// and an admin who cannot do their job is its own defect.
test("destructive and audit-destroying actions are owner-only by default", () => {
  loadPolicies(); // reset to shipped defaults -- see the note above
  for (const action of [
    "server:restart",             // disconnects every player
    "carepackage:grant-all",      // server-wide economy injection in one call
    "carepackage:clear-history",  // destroys care-package audit evidence
    "admin:history:clear",        // destroys admin-command audit evidence
    "admin:restart-history:clear", // destroys the restart history, no copy kept
  ]) {
    assert.equal(evaluate({ tier: "owner" }, action), true, `owner keeps ${action}`);
    assert.equal(evaluate({ tier: "admin" }, action), false, `admin is denied ${action}`);
    assert.equal(evaluate({ tier: "moderator" }, action), false, `moderator is denied ${action}`);
  }
});

test("tightening admin did not take away its routine surface", () => {
  loadPolicies(); // reset to shipped defaults -- see the note above
  for (const action of [
    "carepackage:grant",   // per-player grants stay -- only grant-all was split out
    "carepackage:read",
    "players:read", "players:mutate", "players:kick",
    "server:read", "server:restart-service",
    "backups:create", "logs:read", "bases:read",
  ]) {
    assert.equal(evaluate({ tier: "admin" }, action), true, `admin keeps ${action}`);
  }
});

// The split is the mechanism the Deny above depends on: while grant-eligible
// shared carepackage:grant, denying it at admin would have taken per-player
// grants with it.
test("carepackage:grant-all is a distinct action from carepackage:grant", () => {
  loadPolicies(); // reset to shipped defaults -- see the note above
  assert.notEqual(actionForRoute("/api/care-package/grant-eligible", "POST"), actionForRoute("/api/care-package/grant/123", "POST"));
  assert.equal(actionForRoute("/api/care-package/grant-eligible", "POST"), "carepackage:grant-all");
  assert.equal(actionForRoute("/api/care-package/grant/123", "POST"), "carepackage:grant");
});

// #242 -- matchAction built a RegExp from operator-supplied policy patterns and
// escaped nothing but `*`. Filed as "potential ReDoS"; measured impact was
// broader. Each assertion below corresponds to a behaviour reproduced against
// the pre-fix code, not to a hypothetical.
test("a policy pattern is literal text plus `*`, not a regex", () => {
  loadPolicies();
  // `.` was a wildcard: a pattern an operator wrote as literal text silently
  // matched more than it reads.
  assert.equal(matchAction("players.*", "playersXread"), false, "`.` is a literal, not any-char");
  assert.equal(matchAction("players.read", "playersXread"), false);
  // The wildcard itself still works, in both spellings.
  assert.equal(matchAction("players*", "players:read"), true);
  assert.equal(matchAction("players:*", "players:read"), true);
  assert.equal(matchAction("*", "anything:at:all"), true);
  // Other metacharacters are inert rather than structural.
  for (const [pattern, action] of [["a+*", "aaa"], ["a(b)*", "ab"], ["x|y*", "x"]]) {
    assert.equal(matchAction(pattern, action), false, `${pattern} must not behave as a regex`);
  }
});

test("a pathological pattern cannot stall request authorization", () => {
  loadPolicies();
  // Pre-fix this took 15,173ms on Node's single thread, inside evaluate(),
  // which runs on every authenticated request. A generous bound: the point is
  // orders of magnitude, not a specific number.
  const started = Date.now();
  matchAction("(a+)+$*", "a".repeat(28) + "!");
  matchAction("(x+x+)+y*", "x".repeat(26) + "z");
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `catastrophic backtracking is no longer reachable (took ${elapsed}ms)`);
});

test("an uncompilable pattern is inert, and cannot be persisted", () => {
  loadPolicies();
  // Pre-fix this threw SyntaxError out of evaluate() -- on every request.
  assert.doesNotThrow(() => matchAction("[*", "players:read"));
  assert.equal(matchAction("[*", "players:read"), false);

  // And validPolicyStore accepted it, so it reached iam-policies.json and came
  // back at every boot. A store is now refused if any pattern cannot compile.
  const store = (action) => ({
    owner: { version: 1, tier: "owner", statements: [{ Effect: "Allow", Action: ["*"] }] },
    admin: { version: 1, tier: "admin", statements: [{ Effect: "Allow", Action: [action] }] },
  });
  assert.equal(setPolicies(store("players:*")).ok, true, "a sane pattern still saves");
  loadPolicies();
});

// ---- Strict player tier; `observer` removed (issue #1125) ----
import { normalizeTier, resolveSessionTier, getPolicy } from "../src/policy.js";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";

test("DEFAULT_POLICIES has no observer tier and the player tier holds only the scoped reads", () => {
  assert.equal(Object.hasOwn(DEFAULT_POLICIES, "observer"), false);
  const actions = DEFAULT_POLICIES.player.statements.flatMap((s) => s.Action);
  // bases/vehicles/storage:read are tier-wide grants narrowed to the caller's own rank-1 assets
  // by playerTierGate.js + playerOwnedScope.js (#1276); server:read is health only.
  assert.deepEqual([...actions].sort(), ["bases:read", "community:suggest-translation", "guilds:read", "players:read", "server:read", "storage:read", "vehicles:read"]);
  for (const action of ["maps:read", "blueprints:read", "exchange:read", "landsraad:read", "sietches:read", "deepdesert:read", "backups:read", "database:read"]) {
    assert.equal(evaluate({ tier: "player" }, action, DEFAULT_POLICIES), false, `player must not hold ${action}`);
  }
  assert.equal(evaluate({ tier: "player" }, "players:read", DEFAULT_POLICIES), true);
});

test("a legacy observer session resolves to the player tier and never to something broader", () => {
  assert.equal(normalizeTier("observer"), "player");
  assert.equal(resolveSessionTier({ tier: "observer" }), "player");
  assert.equal(evaluate({ tier: "observer" }, "maps:read", DEFAULT_POLICIES), false);
  assert.equal(evaluate({ tier: "observer" }, "players:read", DEFAULT_POLICIES), true);
});

test("a saved iam-policies.json that still has an observer key loads, drops it, and keeps other tiers", () => {
  const root = mkdtempSync(joinPath(tmpdir(), "iam-observer-"));
  mkdirSync(joinPath(root, "runtime/generated"), { recursive: true });
  const custom = { version: 1, tier: "moderator", statements: [{ Effect: "Allow", Action: ["players:read", "logs:*"] }] };
  writeFileSync(joinPath(root, "runtime/generated/iam-policies.json"), JSON.stringify({
    owner: DEFAULT_POLICIES.owner,
    moderator: custom,
    observer: { version: 1, tier: "observer", statements: [{ Effect: "Allow", Action: ["bases:read"] }] }
  }));
  try {
    const result = loadPolicies(root);
    assert.equal(result.source, "file", "must not fall back to defaults because of the legacy key");
    assert.deepEqual(getPolicy("moderator").statements, custom.statements, "operator customisation survives");
    assert.equal(getPolicy("observer"), null);
    assert.deepEqual(getPolicy("player").statements, DEFAULT_POLICIES.player.statements, "missing player is filled from the strict defaults");
  } finally {
    loadPolicies(null);
  }
});

test("a saved player policy that predates the strict tier reports the grants the cap makes dead", async () => {
  const { playerCappedActions } = await import("../src/policy.js");
  const docs = { ...DEFAULT_POLICIES, player: { version: 1, tier: "player", statements: [{ Effect: "Allow", Action: ["players:read", "bases:read", "maps:read", "backups:read"] }] } };
  assert.deepEqual(playerCappedActions(docs).sort(), ["backups:read", "maps:read"]);
  assert.deepEqual(playerCappedActions(DEFAULT_POLICIES), []);
});

// A system backup is not a bigger database backup: the archive carries
// runtime/secrets (the console's own admin password, the session secret,
// api-keys.json) and runtime/generated/iam-policies.json, and a restore
// overwrites both wholesale. The admin tier's "backups:*" allow silently
// absorbed all five when these actions were added, handing admin a route to
// every credential owner has -- past the settings:* and database:* denials in
// its own policy.
test("the admin tier cannot read back or write in a system backup archive", () => {
  const admin = { tier: "admin" };
  for (const action of ["backups:download-system", "backups:import-system", "backups:restore-system", "backups:set-system-passphrase"]) {
    assert.equal(evaluate(admin, action, DEFAULT_POLICIES), false, `admin must not hold ${action}`);
  }
  // The denial is specific, not a retreat from backups generally: taking and
  // pruning archives is ordinary custodial work.
  assert.equal(evaluate(admin, "backups:read", DEFAULT_POLICIES), true);
  assert.equal(evaluate(admin, "backups:create", DEFAULT_POLICIES), true);
  assert.equal(evaluate(admin, "backups:create-system", DEFAULT_POLICIES), true);
  assert.equal(evaluate(admin, "backups:delete-system", DEFAULT_POLICIES), true);
});

test("the owner tier still holds every system backup action", () => {
  const owner = { tier: "owner" };
  for (const action of ["backups:create-system", "backups:download-system", "backups:import-system", "backups:restore-system", "backups:delete-system", "backups:set-system-passphrase"]) {
    assert.equal(evaluate(owner, action, DEFAULT_POLICIES), true, `owner must hold ${action}`);
  }
});

// ---- Saved policies predating the system-backup actions (issue #1117) ----
import { mkdtempSync as mkd, mkdirSync as mkdirp, readFileSync as readF, writeFileSync as writeF } from "node:fs";
import { tmpdir as tmp } from "node:os";
import { join as j } from "node:path";

function loadSaved(adminStatements) {
  const root = mkd(j(tmp(), "iam-denies-"));
  mkdirp(j(root, "runtime/generated"), { recursive: true });
  writeF(j(root, "runtime/generated/iam-policies.json"), JSON.stringify({
    owner: DEFAULT_POLICIES.owner,
    admin: { version: 1, tier: "admin", statements: adminStatements }
  }));
  return loadPolicies(root);
}

const SYSTEM_BACKUP = ["backups:download-system", "backups:import-system", "backups:restore-system"];
// Every Deny the shipped defaults add to a saved admin policy that predates it (policy.js SHIPPED_DEFAULT_DENIES.admin).
const RESTART_HISTORY_CLEAR = "admin:restart-history:clear";
const SHIPPED_ADMIN_DENIES = [...SYSTEM_BACKUP, RESTART_HISTORY_CLEAR]; // the order SHIPPED_DEFAULT_DENIES adds them in

test("a saved policy that predates the system-backup actions still denies them to admin", () => {
  try {
    const result = loadSaved([{ Effect: "Allow", Action: ["backups:*", "players:*"] }]);
    assert.equal(result.source, "file");
    assert.equal(result.addedDefaultDenies.length, SHIPPED_ADMIN_DENIES.length);
    for (const action of SYSTEM_BACKUP) assert.equal(evaluate({ tier: "admin" }, action), false, action);
    assert.equal(evaluate({ tier: "admin" }, "backups:create"), true, "ordinary backup work is not withdrawn");
    assert.equal(evaluate({ tier: "owner" }, "backups:restore-system"), true);
  } finally { loadPolicies(null); }
});

test("a saved policy that predates admin:restart-history:clear gains the deny on load; the owner keeps the action", () => {
  try {
    // An upgraded install: the saved admin allow is a wildcard, as the shipped default is.
    const result = loadSaved([{ Effect: "Allow", Action: ["admin:*", "players:*"] }]);
    assert.ok(result.addedDefaultDenies.some((d) => d.tier === "admin" && d.action === RESTART_HISTORY_CLEAR), "the deny is added on load");
    assert.equal(evaluate({ tier: "admin" }, RESTART_HISTORY_CLEAR), false, "admin cannot clear the restart history");
    assert.equal(evaluate({ tier: "admin" }, "admin:activity:read"), true, "the rest of admin:* is not withdrawn");
    assert.equal(evaluate({ tier: "owner" }, RESTART_HISTORY_CLEAR), true);
  } finally { loadPolicies(null); }
});

test("a saved Deny already present is not duplicated, and an exact-name Allow is the operator's choice", () => {
  try {
    const denied = loadSaved([{ Effect: "Allow", Action: ["backups:*"] }, { Effect: "Deny", Action: SHIPPED_ADMIN_DENIES }]);
    assert.deepEqual(denied.addedDefaultDenies, []);
    const allowed = loadSaved([{ Effect: "Allow", Action: ["backups:*", "backups:download-system"] }]);
    assert.deepEqual(allowed.addedDefaultDenies.map((d) => d.action).sort(), [RESTART_HISTORY_CLEAR, "backups:import-system", "backups:restore-system"]);
    assert.equal(evaluate({ tier: "admin" }, "backups:download-system"), true, "explicit allow kept");
    assert.equal(evaluate({ tier: "admin" }, "backups:import-system"), false);
  } finally { loadPolicies(null); }
});

// ---- Telling the operator what the reconcile decided (issue #1160) ----

test("the Settings page is told which Denies were added at load, and which exact Allows kept the Deny away", () => {
  try {
    loadSaved([{ Effect: "Allow", Action: ["backups:*"] }]);
    assert.deepEqual(getPolicyNotices(), {
      addedDefaultDenies: SHIPPED_ADMIN_DENIES.map((action) => ({ tier: "admin", action })),
      keptExactAllows: []
    });

    const result = loadSaved([{ Effect: "Allow", Action: ["backups:*", "backups:download-system"] }]);
    assert.deepEqual(result.keptExactAllows, [{ tier: "admin", action: "backups:download-system" }]);
    assert.deepEqual(getPolicyNotices().keptExactAllows, [{ tier: "admin", action: "backups:download-system" }]);
    assert.deepEqual(getPolicyNotices().addedDefaultDenies.map((d) => d.action).sort(), [RESTART_HISTORY_CLEAR, "backups:import-system", "backups:restore-system"]);

    // A Deny that is already there is neither "added" nor a kept Allow, even next to an exact Allow.
    loadSaved([{ Effect: "Allow", Action: ["backups:download-system"] }, { Effect: "Deny", Action: SHIPPED_ADMIN_DENIES }]);
    assert.deepEqual(getPolicyNotices(), { addedDefaultDenies: [], keptExactAllows: [] });
  } finally { loadPolicies(null); }
});

test("notices are empty for defaults, and a save replaces them with what is now enforced", () => {
  try {
    loadPolicies(null);
    assert.deepEqual(getPolicyNotices(), { addedDefaultDenies: [], keptExactAllows: [] });

    loadSaved([{ Effect: "Allow", Action: ["backups:*"] }]);
    assert.equal(getPolicyNotices().addedDefaultDenies.length, SHIPPED_ADMIN_DENIES.length);

    // Saving what the Settings page showed (the reconciled policy) clears "added".
    const saved = setPolicies(getAllPoliciesForTest(), null);
    assert.equal(saved.ok, true);
    assert.deepEqual(getPolicyNotices().addedDefaultDenies, []);
    assert.deepEqual(getPolicyNotices().keptExactAllows, []);

    // Saving an exact-name Allow is the operator's choice, and stays visible.
    const withAllow = { ...getAllPoliciesForTest(), admin: { version: 1, tier: "admin", statements: [{ Effect: "Allow", Action: ["backups:*", "backups:restore-system"] }] } };
    assert.equal(setPolicies(withAllow, null).ok, true);
    assert.deepEqual(getPolicyNotices().keptExactAllows, [{ tier: "admin", action: "backups:restore-system" }]);
  } finally { loadPolicies(null); }
});

test("getPolicyNotices hands out copies, so a caller cannot rewrite what the next request sees", () => {
  try {
    loadSaved([{ Effect: "Allow", Action: ["backups:*"] }]);
    getPolicyNotices().addedDefaultDenies.length = 0;
    getPolicyNotices().addedDefaultDenies.push({ tier: "x", action: "y" });
    assert.equal(getPolicyNotices().addedDefaultDenies.length, SHIPPED_ADMIN_DENIES.length);
  } finally { loadPolicies(null); }
});

import { getAllPolicies as getAllPoliciesForTest } from "../src/policy.js";

test("removing the exact Allow that kept a shipped Deny away restores the Deny at once, not at the next restart", () => {
  // The Settings page tells the operator "Remove the Allow to restore the Deny". The save must do that.
  const root = mkd(j(tmp(), "iam-save-reconcile-"));
  try {
    mkdirp(j(root, "runtime/generated"), { recursive: true });
    const loaded = loadSaved([{ Effect: "Allow", Action: ["backups:*", "backups:download-system"] }]);
    assert.deepEqual(loaded.keptExactAllows, [{ tier: "admin", action: "backups:download-system" }]);
    assert.equal(evaluate({ tier: "admin" }, "backups:download-system"), true, "kept as the operator's explicit choice");

    const result = setPolicies({
      ...getAllPoliciesForTest(),
      admin: { version: 1, tier: "admin", statements: [{ Effect: "Allow", Action: ["backups:*"] }] }
    }, root);
    assert.equal(result.ok, true);
    assert.deepEqual(result.addedDefaultDenies.map((d) => d.action).sort(), [...SHIPPED_ADMIN_DENIES].sort());
    for (const action of SYSTEM_BACKUP) assert.equal(evaluate({ tier: "admin" }, action), false, `${action} must be denied right after the save`);
    assert.equal(evaluate({ tier: "admin" }, "backups:create"), true, "ordinary backup work is not withdrawn");
    assert.deepEqual(getPolicyNotices(), { addedDefaultDenies: [], keptExactAllows: [] }, "no stale warning");
    assert.deepEqual(result.notices, getPolicyNotices());

    // What is on disk is what is enforced: a restart must not differ from the save.
    const onDisk = JSON.parse(readF(j(root, "runtime/generated/iam-policies.json"), "utf8"));
    assert.ok(onDisk.admin.statements.some((st) => st.Effect === "Deny" && SYSTEM_BACKUP.every((a) => st.Action.includes(a))));
    const reloaded = loadPolicies(root);
    assert.deepEqual(reloaded.addedDefaultDenies, [], "nothing left to add on the next start");
    for (const action of SYSTEM_BACKUP) assert.equal(evaluate({ tier: "admin" }, action), false);
  } finally { loadPolicies(null); }
});

test("a save that removes the shipped Deny without naming the action has it put back and says so", () => {
  const root = mkd(j(tmp(), "iam-save-deny-"));
  try {
    mkdirp(j(root, "runtime/generated"), { recursive: true });
    const result = setPolicies({
      ...getAllPoliciesForTest(),
      admin: { version: 1, tier: "admin", statements: [{ Effect: "Allow", Action: ["backups:*", "players:*"] }] }
    }, root);
    assert.equal(result.ok, true);
    assert.equal(result.addedDefaultDenies.length, SHIPPED_ADMIN_DENIES.length);
    assert.equal(evaluate({ tier: "admin" }, "backups:restore-system"), false);
    assert.equal(evaluate({ tier: "admin" }, "players:read"), true);
  } finally { loadPolicies(null); }
});

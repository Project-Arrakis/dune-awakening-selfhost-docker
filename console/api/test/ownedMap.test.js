import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ownedMapPoints, ownedMapBody, ownedAccountHashFrom } from "../src/playerOwnedScope.js";
import { pawnForAccountHash } from "../src/duneDb.js";
import { ROUTE_ACTIONS } from "../src/actions.js";

// The public map's "sign in with Steam" layer: one verified account, its OWN bases and
// vehicles, positions only.

const sha = (id) => createHash("sha256").update(id).digest("hex");

test("ownedMapPoints copies position, name and map and nothing else", () => {
  const out = ownedMapPoints("base", [
    { base_id: 7, name: "Home", map: "HaggaBasin", x: 10.4, y: -20.6, z: 5, owner_name: "Alice", shared_with: [{ name: "Bob" }], piece_count: 200, steam_id: "x" },
    { base_id: 8, name: "Bad", x: "nope", y: 1 },
    { name: "NoId", x: 1, y: 2 },
  ]);
  assert.deepEqual(out, [{ kind: "base", id: "7", name: "Home", map: "HaggaBasin", x: 10, y: -21, z: 5 }]);
  assert.ok(!JSON.stringify(out).includes("Bob") && !JSON.stringify(out).includes("Alice"));
});

test("ownedMapPoints reads a vehicle's name from the custom name, then the type", () => {
  const [a, b] = ownedMapPoints("vehicle", [
    { id: 1, custom_name: "Bessie", type: "Buggy", map: "DeepDesert", x: 1, y: 2, z: 3 },
    { id: 2, type: "Sandbike", map: "DeepDesert", x: 1, y: 2 },
  ]);
  assert.equal(a.name, "Bessie");
  assert.equal(b.name, "Sandbike");
  assert.equal(b.z, 0);
});

test("pawnForAccountHash matches by SHA-256 of the SteamID64 and returns no raw id", async () => {
  const steam = "76561198000000001";
  const db = { query: async () => ({ rows: [
    { platform_id: "76561198000000009", player_controller_id: "1", player_pawn_id: "11" },
    { platform_id: steam, player_controller_id: "2", player_pawn_id: "22" },
  ] }) };
  assert.deepEqual(await pawnForAccountHash(db, sha(steam)), { player_controller_id: "2", player_pawn_id: "22" });
  assert.equal(await pawnForAccountHash(db, sha("76561198000000777")), null);
  for (const bad of ["", "abc", null, undefined, "z".repeat(64), steam]) assert.equal(await pawnForAccountHash(db, bad), null);
});

test("ownedMapBody pins the caller's pawn, owner access and rank 1, and drops everything else", async () => {
  const seen = [];
  const duneDb = {
    pawnForAccountHash: async () => ({ player_controller_id: "2", player_pawn_id: "22" }),
    listBases: async (_db, o) => { seen.push(["bases", o]); return { rows: [{ base_id: 1, name: "B", map: "HaggaBasin", x: 1, y: 2, z: 3, shared_with: [{ name: "Bob" }] }] }; },
    listVehicles: async (_db, o) => { seen.push(["vehicles", o]); return { rows: [{ id: 5, type: "Buggy", map: "HaggaBasin", x: 4, y: 5, z: 6 }] }; },
  };
  const body = await ownedMapBody({ duneDb, db: {}, accountHash: sha("76561198000000001") });
  assert.equal(body.found, true);
  assert.deepEqual(body.points.map((p) => p.kind), ["base", "vehicle"]);
  assert.ok(!JSON.stringify(body).includes("Bob"));
  for (const [, o] of seen) {
    assert.equal(o.playerId, 22);
    assert.equal(o.access, "owner");
    assert.equal(o.rankOneOnly, true);
  }
  assert.equal(seen.find(([k]) => k === "bases")[1].includeGenerators, false);
});

test("ownedMapBody says found:false the same way for an unknown hash and an unspawned character", async () => {
  const mk = (linked) => ({ pawnForAccountHash: async () => linked, listBases: async () => assert.fail("must not list"), listVehicles: async () => assert.fail("must not list") });
  const unknown = await ownedMapBody({ duneDb: mk(null), db: {}, accountHash: "a".repeat(64) });
  const unspawned = await ownedMapBody({ duneDb: mk({ player_controller_id: "2", player_pawn_id: "0" }), db: {}, accountHash: "a".repeat(64) });
  assert.deepEqual(unknown, { found: false, points: [] });
  assert.deepEqual(unspawned, unknown);
});

test("the route has its own action, so a key can hold it without maps:read or players:read, and the maps read level never grants it", () => {
  assert.equal(ROUTE_ACTIONS["GET /api/map/owned"], "ownedmap:read");
});

import { keyAllows } from "../src/apiKeys.js";
test("a key at the maps read level does not reach the owned-assets route; ownedmap:read does", () => {
  assert.equal(keyAllows({ scopes: { maps: "read" } }, "ownedmap:read"), false);
  assert.equal(keyAllows({ scopes: { maps: "write" } }, "ownedmap:read"), false);
  assert.equal(keyAllows({ scopes: { players: "read" } }, "ownedmap:read"), false);
  assert.equal(keyAllows({ scopes: { ownedmap: "read" } }, "ownedmap:read"), true);
  assert.equal(keyAllows({ scopes: { ownedmap: "read" } }, "maps:read"), false);
  assert.equal(keyAllows({ scopes: { ownedmap: "read" } }, "players:read"), false);
});

test("the account hash is read from the x-account-hash header only; a hash in the URL is refused", () => {
  const h = sha("76561198000000001");
  assert.deepEqual(ownedAccountHashFrom({ "x-account-hash": h }, new URLSearchParams()), { hash: h });
  assert.deepEqual(ownedAccountHashFrom({ "x-account-hash": h.toUpperCase() }, new URLSearchParams()), { hash: h }, "case does not matter");
  assert.match(ownedAccountHashFrom({ "x-account-hash": h }, new URLSearchParams({ accountHash: h })).error, /not the URL/);
  assert.match(ownedAccountHashFrom({}, new URLSearchParams()).error, /64 hex/);
  assert.match(ownedAccountHashFrom({ "x-account-hash": "short" }, new URLSearchParams()).error, /64 hex/);
  assert.match(ownedAccountHashFrom({}, new URLSearchParams({ accountHash: h })).error, /not the URL/, "a query-only client is refused, not served");
});

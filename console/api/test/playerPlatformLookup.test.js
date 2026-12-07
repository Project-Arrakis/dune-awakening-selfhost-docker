import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { platformLookupInputFrom, platformLookupResult } from "../src/playerPlatformLookup.js";
import { characterForPlatformId } from "../src/duneDb.js";
import { ROUTE_ACTIONS, actionForRoute } from "../src/actions.js";
import { keyAllows } from "../src/apiKeys.js";
import { evaluate } from "../src/policy.js";
import { classifyPlayerTierRequest, PLAYER_TIER_ACTIONS } from "../src/playerTierGate.js";
import { playerMayCall } from "../src/playerOwnedScope.js";

// GET /api/players/by-platform: one Steam id (request header) in, one character's actor id and
// name out. Narrower than the profile route a players:read key can already call.

const source = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
const STEAM = "76561198000000001";
const noParams = () => new URLSearchParams();

test("the platform id must be exactly 17 digits, from one header, for steam only", () => {
  assert.deepEqual(platformLookupInputFrom({ "x-platform-id": STEAM }, noParams()), { platform: "steam", id: STEAM });
  assert.deepEqual(platformLookupInputFrom({ "x-platform-id": STEAM }, new URLSearchParams({ platform: "Steam" })), { platform: "steam", id: STEAM });
  const bad = [
    undefined, "", "1234", STEAM.slice(1), `${STEAM}0`, ` ${STEAM}`, `${STEAM} `, `${STEAM}\n`, "7656119800000000a",
    "7656119800000000١", "７６５６１１９８０００００００１", "+7656119800000001", "7.656119800000001e16", "0x1234567890abcdef",
    `${STEAM},${STEAM}`, "'; drop table x;--",
  ];
  for (const value of bad) {
    const headers = value === undefined ? {} : { "x-platform-id": value };
    assert.match(platformLookupInputFrom(headers, noParams()).error, /17-digit/, JSON.stringify(value));
  }
  assert.match(platformLookupInputFrom({ "x-platform-id": [STEAM, STEAM] }, noParams()).error, /once/);
  assert.match(platformLookupInputFrom({ "x-platform-id": STEAM }, new URLSearchParams({ platform: "epic" })).error, /steam/);
  assert.match(platformLookupInputFrom({ "x-platform-id": STEAM }, new URLSearchParams("platform=steam&platform=steam")).error, /once/);
});

test("an id in the URL is refused, whatever the header says, so no client leaves ids in a log", () => {
  for (const name of ["platformId", "platform_id", "id", "steamId"]) {
    const result = platformLookupInputFrom({ "x-platform-id": STEAM }, new URLSearchParams({ [name]: STEAM }));
    assert.match(result.error, /not the URL/, name);
    assert.ok(!JSON.stringify(result).includes(STEAM));
  }
  assert.match(platformLookupInputFrom({}, new URLSearchParams({ platformId: STEAM })).error, /not the URL/);
});

test("no refusal text carries the id that was sent", () => {
  const eighteen = `${STEAM}9`;
  for (const [headers, params] of [
    [{ "x-platform-id": eighteen }, noParams()],
    [{ "x-platform-id": [eighteen, eighteen] }, noParams()],
    [{ "x-platform-id": eighteen }, new URLSearchParams({ platform: eighteen })],
    [{ "x-platform-id": eighteen }, new URLSearchParams({ platformId: eighteen })],
  ]) {
    const out = JSON.stringify(platformLookupInputFrom(headers, params));
    assert.ok(out.includes("error"));
    assert.ok(!out.includes(eighteen) && !out.includes(STEAM), out);
  }
});

function fakeDb(rows, seen = []) {
  return { query: async (sql, params) => { seen.push({ sql, params }); return { rows }; } };
}

test("characterForPlatformId runs one parameterized equality lookup and binds the id only as a parameter", async () => {
  const seen = [];
  const db = fakeDb([{ actor_id: "1234", character_name: "Alia", matches: "1" }], seen);
  assert.deepEqual(await characterForPlatformId(db, "steam", STEAM), { matches: 1, actor_id: "1234", character_name: "Alia" });
  assert.equal(seen.length, 1, "a single query, not a list plus a profile read per row");
  assert.deepEqual(seen[0].params, [STEAM]);
  assert.ok(!seen[0].sql.includes(STEAM), "the id is never spliced into the SQL text");
  assert.match(seen[0].sql, /ac\.platform_id = \$1/);
  assert.match(seen[0].sql, /count\(\*\) over \(\)/);
  assert.match(seen[0].sql, /limit 1/);
  assert.doesNotMatch(seen[0].sql, /transform|location|\.map\b/, "nothing positional is selected");
});

test("characterForPlatformId reports no match for an empty result and never queries for a malformed id or other platform", async () => {
  assert.deepEqual(await characterForPlatformId(fakeDb([]), "steam", STEAM), { matches: 0 });
  const seen = [];
  const db = fakeDb([{ actor_id: "1", character_name: "x", matches: 1 }], seen);
  for (const [platform, id] of [["steam", "123"], ["steam", `${STEAM}0`], ["steam", "7656119800000000a"], ["epic", STEAM], ["steam", null], ["steam", undefined]]) {
    assert.deepEqual(await characterForPlatformId(db, platform, id), { matches: 0 });
  }
  assert.equal(seen.length, 0);
});

test("one match answers 200 with the actor id and character name and nothing else", async () => {
  const duneDb = { characterForPlatformId: async () => ({ matches: 1, actor_id: 1234, character_name: "Alia", platform_id: STEAM, x: 1, map: "Hagga" }) };
  const out = await platformLookupResult({ duneDb, db: {}, platform: "steam", id: STEAM });
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { found: true, actor_id: "1234", character_name: "Alia" });
  assert.ok(!JSON.stringify(out).includes(STEAM));
});

test("no match answers 404 with a bare found:false", async () => {
  const duneDb = { characterForPlatformId: async () => ({ matches: 0 }) };
  assert.deepEqual(await platformLookupResult({ duneDb, db: {}, platform: "steam", id: STEAM }), { status: 404, body: { found: false } });
});

test("more than one match answers 409 ambiguous with the count only, no list, no name, no actor id", async () => {
  const duneDb = { characterForPlatformId: async () => ({ matches: 3, actor_id: "9", character_name: "Alia" }) };
  const out = await platformLookupResult({ duneDb, db: {}, platform: "steam", id: STEAM });
  assert.deepEqual(out, { status: 409, body: { found: false, ambiguous: true, matches: 3 } });
  assert.ok(!JSON.stringify(out).includes("Alia") && !JSON.stringify(out).includes('"9"'));
});

test("the route is players:read, the same scope as the profile route, with no new action", () => {
  assert.equal(ROUTE_ACTIONS["GET /api/players/by-platform"], "players:read");
  assert.equal(actionForRoute("/api/players/by-platform", "GET"), "players:read");
  assert.equal(actionForRoute("/api/players/by-platform", "GET"), actionForRoute("/api/players/42", "GET"));
  assert.ok(!Object.values(ROUTE_ACTIONS).includes("players:lookup"));
});

test("scope: a key needs players:read; maps, ownedmap, guilds, players-less and revoked-level keys are refused", () => {
  const action = actionForRoute("/api/players/by-platform", "GET");
  assert.equal(keyAllows({ scopes: { players: "read" } }, action), true);
  assert.equal(keyAllows({ scopes: { players: "write" } }, action), true);
  for (const scopes of [{ maps: "read" }, { ownedmap: "read" }, { guilds: "read" }, { bases: "read" }, { realtime: "read" }, {}]) {
    assert.equal(keyAllows({ scopes }, action), false, JSON.stringify(scopes));
  }
  assert.equal(keyAllows({ scopes: { players: "read" } }, "ownedmap:read"), false, "the reverse grant does not follow");
});

test("it can only be called with GET: write methods are not players:read, and the handler answers 405 to any other method", () => {
  for (const method of ["POST", "PATCH", "DELETE"]) {
    assert.notEqual(actionForRoute("/api/players/by-platform", method), "players:read", method);
  }
  // PUT and the rest fall to the method-agnostic /api/players/ prefix (players:read), as they do for
  // every other players route, so the handler's own method check is what refuses them (asserted below).
  const head = source.slice(source.indexOf("async function playerByPlatformRoute("));
  assert.ok(head.indexOf('if (req.method !== "GET") return json(res, 405') > 0);
  assert.ok(head.indexOf('if (req.method !== "GET") return json(res, 405') < head.indexOf("platformLookupInputFrom("), "the method check comes before anything else");
});

test("player-tier sessions never reach it: the tier gate denies the path for every method", () => {
  for (const method of ["GET", "POST", "DELETE"]) {
    assert.deepEqual(classifyPlayerTierRequest("/api/players/by-platform", method), { kind: "deny" }, method);
  }
  assert.deepEqual(classifyPlayerTierRequest(`/api/players/by-platform/${STEAM}`, "GET"), { kind: "deny" });
  assert.equal(playerMayCall("GET", "/api/players/by-platform"), false);
  // The default policy still lets the tier hold players:read, so the gate is what closes it.
  assert.equal(PLAYER_TIER_ACTIONS.has("players:read"), true);
  assert.equal(evaluate({ tier: "player" }, "players:read"), true);
});

// server.js starts a listener on import, so its handler is checked as text (the precedent is
// apiKeyAuthWiring.test.js).
function routeBody() {
  const start = source.indexOf("async function playerByPlatformRoute(");
  assert.ok(start >= 0, "playerByPlatformRoute not found");
  const end = source.indexOf("\nasync function ", start + 10);
  return source.slice(start, end);
}

test("the route sits above the /api/players/<id> profile route that would read by-platform as an id", () => {
  const route = source.indexOf('path === "/api/players/by-platform"');
  const profile = source.indexOf("path.match(/^\\/api\\/players\\/[^/]+$/)) return playerProfileRoute");
  assert.ok(route >= 0 && profile >= 0);
  assert.ok(route < profile);
});

test("the handler is GET only, validates before any lookup, and never audits, logs or caches the id", () => {
  const body = routeBody();
  assert.match(body, /req\.method !== "GET"\) return json\(res, 405/);
  assert.ok(body.indexOf("platformLookupInputFrom(") < body.indexOf("platformLookupResult("), "validation comes first");
  assert.doesNotMatch(body, /\baudit\(|console\.|logger|metric|recordAdminHistory/);
  assert.match(body, /"cache-control": "no-store"/);
  assert.match(body, /split\(asked\.id\)/, "an error text is scrubbed of the id");
});

test("nothing in the lookup path writes the id to a log, stdout, stderr or an error", async () => {
  const written = [];
  const patched = [];
  for (const [obj, name] of [[console, "log"], [console, "info"], [console, "warn"], [console, "error"], [console, "debug"], [process.stdout, "write"], [process.stderr, "write"]]) {
    const original = obj[name];
    patched.push([obj, name, original]);
    obj[name] = (...args) => { written.push(args.map(String).join(" ")); return true; };
  }
  try {
    const refused = platformLookupInputFrom({ "x-platform-id": `${STEAM}9` }, noParams());
    const accepted = platformLookupInputFrom({ "x-platform-id": STEAM }, noParams());
    const results = [];
    for (const found of [{ matches: 1, actor_id: "5", character_name: "A" }, { matches: 0 }, { matches: 2 }]) {
      results.push(await platformLookupResult({ duneDb: { characterForPlatformId: async () => found }, db: {}, platform: "steam", id: STEAM }));
    }
    await assert.rejects(platformLookupResult({ duneDb: { characterForPlatformId: async () => { throw new Error("db down"); } }, db: {}, platform: "steam", id: STEAM }), /db down/);
    await characterForPlatformId(fakeDb([]), "steam", STEAM);
    assert.ok(!JSON.stringify([refused, results]).includes(STEAM));
    assert.equal(accepted.id, STEAM);
  } finally {
    for (const [obj, name, original] of patched) obj[name] = original;
  }
  assert.equal(written.filter((line) => line.includes(STEAM)).length, 0);
});

test("the API reference documents the route, the header and the three answers", () => {
  const doc = readFileSync(new URL("../../../docs/console/API-REFERENCE.md", import.meta.url), "utf8");
  const row = doc.split("\n").find((line) => line.includes("/api/players/by-platform"));
  assert.ok(row, "row present");
  for (const needle of ["x-platform-id", "404", "409", "ambiguous", "players:read"]) assert.ok(row.includes(needle), needle);
});

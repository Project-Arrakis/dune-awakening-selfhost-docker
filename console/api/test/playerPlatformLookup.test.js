import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  platformLookupInputFrom, platformLookupResult, createPlatformLookupRoute, createPlatformLookupLimiter,
  PLATFORM_LOOKUP_LIMIT_PER_MINUTE, PLATFORM_LOOKUP_LIMITED_MESSAGE, PLATFORM_LOOKUP_AUDIT_ACTION
} from "../src/playerPlatformLookup.js";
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

// The route with fake dependencies. `audits` holds what would reach audit(): the request audit() is
// given (it writes method, url and remote address verbatim) and the action and detail.
function harness({ found, throwError, limit, limiter } = {}) {
  const sent = [];
  const audits = [];
  const route = createPlatformLookupRoute({
    duneDb: { characterForPlatformId: async () => { if (throwError) throw throwError; return found; } },
    getDb: () => ({}),
    audit: (auditReq, action, detail) => audits.push({ auditReq, action, detail }),
    send: (res, status, body, headers) => { sent.push({ status, body, headers }); },
    errorPayload: (error, status) => ({ status, body: { error: String(error.message) } }),
    limiter: limiter || createPlatformLookupLimiter(),
    ...(limit ? { limitPerMinute: limit } : {})
  });
  return { route, sent, audits };
}
function fakeReq({ method = "GET", id = STEAM, key = { id: "k1", name: "portal" }, url = "/api/players/by-platform" } = {}) {
  const headers = id === null ? {} : { "x-platform-id": id };
  return { method, headers, url, socket: { remoteAddress: "10.0.0.5" }, authApiKey: key, authSession: key ? { apiKeyId: key.id, tier: "owner" } : { id: "s1", tier: "owner" } };
}
const lookupUrl = (query = "") => new URL(`http://x/api/players/by-platform${query}`);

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

test("it can only be called with GET: write methods are not players:read, and the handler answers 405 to any other method", async () => {
  for (const method of ["POST", "PATCH", "DELETE"]) {
    assert.notEqual(actionForRoute("/api/players/by-platform", method), "players:read", method);
  }
  // PUT and the rest fall to the method-agnostic /api/players/ prefix (players:read), as they do for
  // every other players route, so the handler's own method check is what refuses them.
  const { route, sent, audits } = harness({ found: { matches: 1, actor_id: "1", character_name: "A" } });
  for (const method of ["PUT", "POST", "DELETE", "PATCH", "HEAD"]) {
    await route(fakeReq({ method }), {}, new URL("http://x/api/players/by-platform"));
  }
  assert.deepEqual(sent.map((r) => r.status), [405, 405, 405, 405, 405]);
  assert.equal(audits.length, 0);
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

test("the limit is per key: the default is 30 a minute, the 31st is 429 with a fixed message and Retry-After, and no output holds the id", async () => {
  assert.equal(PLATFORM_LOOKUP_LIMIT_PER_MINUTE, 30);
  const { route, sent, audits } = harness({ found: { matches: 0 } });
  const written = [];
  const patched = [];
  for (const [obj, name] of [[console, "log"], [console, "warn"], [console, "error"], [process.stdout, "write"], [process.stderr, "write"]]) {
    const original = obj[name];
    patched.push([obj, name, original]);
    obj[name] = (...args) => { written.push(args.map(String).join(" ")); return true; };
  }
  try {
    for (let i = 0; i < 31; i += 1) await route(fakeReq(), {}, lookupUrl());
  } finally {
    for (const [obj, name, original] of patched) obj[name] = original;
  }
  assert.deepEqual(sent.slice(0, 30).map((r) => r.status), Array(30).fill(404));
  const limited = sent[30];
  assert.equal(limited.status, 429);
  assert.deepEqual(limited.body, { error: PLATFORM_LOOKUP_LIMITED_MESSAGE });
  assert.match(limited.headers["retry-after"], /^[1-9][0-9]*$/);
  assert.equal(limited.headers["cache-control"], "no-store");
  for (const out of [JSON.stringify(sent), JSON.stringify(audits), written.join("\n")]) assert.ok(!out.includes(STEAM));
  assert.equal(audits.at(-1).detail.result, "limited");
});

test("a refused (429) lookup does not query the database", async () => {
  let queries = 0;
  const sent = [];
  const route = createPlatformLookupRoute({
    duneDb: { characterForPlatformId: async () => { queries += 1; return { matches: 0 }; } }, getDb: () => ({}), audit() {},
    send: (res, status, body) => sent.push(status), errorPayload: () => ({ status: 500, body: {} }), limitPerMinute: 2
  });
  for (let i = 0; i < 5; i += 1) await route(fakeReq(), {}, lookupUrl());
  assert.equal(queries, 2);
  assert.deepEqual(sent, [404, 404, 429, 429, 429]);
});

test("a key with a different id and name is limited separately, and a session is its own bucket", async () => {
  const { route, sent } = harness({ found: { matches: 0 }, limit: 3 });
  const a = { id: "keyA", name: "alpha" };
  const b = { id: "keyB", name: "beta" };
  for (let i = 0; i < 4; i += 1) await route(fakeReq({ key: a }), {}, lookupUrl());
  assert.deepEqual(sent.map((r) => r.status), [404, 404, 404, 429]);
  await route(fakeReq({ key: b }), {}, lookupUrl());
  await route(fakeReq({ key: null }), {}, lookupUrl());
  assert.deepEqual(sent.slice(4).map((r) => r.status), [404, 404]);
  await route(fakeReq({ key: a }), {}, lookupUrl());
  assert.equal(sent.at(-1).status, 429, "key A stays limited");
});

test("the window resets: after a minute the key may look up again", async () => {
  let now = 1_000_000;
  const limiter = createPlatformLookupLimiter({ now: () => now });
  const { route, sent } = harness({ found: { matches: 0 }, limit: 2, limiter });
  for (let i = 0; i < 3; i += 1) await route(fakeReq(), {}, lookupUrl());
  assert.equal(sent.at(-1).status, 429);
  now += 61_000;
  await route(fakeReq(), {}, lookupUrl());
  assert.equal(sent.at(-1).status, 404);
});

test("malformed requests are refused before the limiter or the database and write no audit row", async () => {
  const { route, sent, audits } = harness({ found: { matches: 1, actor_id: "1", character_name: "A" }, limit: 1 });
  for (let i = 0; i < 4; i += 1) await route(fakeReq({ id: "123" }), {}, lookupUrl());
  await route(fakeReq({ id: STEAM }), {}, lookupUrl(`?platformId=${STEAM}`));
  assert.deepEqual(sent.map((r) => r.status), [400, 400, 400, 400, 400]);
  assert.equal(audits.length, 0);
  await route(fakeReq(), {}, lookupUrl());
  assert.equal(sent.at(-1).status, 200, "the single allowed lookup was not spent by the refused ones");
});

test("one audit row per lookup names the key and the result class only", async () => {
  const cases = [
    [{ matches: 1, actor_id: "4242", character_name: "Alia" }, "found", 200],
    [{ matches: 0 }, "none", 404],
    [{ matches: 2, actor_id: "7", character_name: "Alia" }, "ambiguous", 409],
  ];
  for (const [found, result, status] of cases) {
    const { route, sent, audits } = harness({ found });
    await route(fakeReq({ key: { id: "k9", name: "portal-reader" } }), {}, lookupUrl("?platform=steam"));
    assert.equal(sent[0].status, status);
    assert.equal(audits.length, 1, result);
    const row = audits[0];
    assert.equal(row.action, PLATFORM_LOOKUP_AUDIT_ACTION);
    assert.deepEqual(row.detail, { result, keyName: "portal-reader" });
    assert.equal(row.auditReq.authSession.apiKeyId, "k9", "the principal audit() records is the key");
    // audit() writes method, url and remote address; no headers, and a path with no query
    assert.deepEqual(Object.keys(row.auditReq).sort(), ["authSession", "method", "socket", "url"]);
    assert.equal(row.auditReq.url, "/api/players/by-platform");
    const text = JSON.stringify(row);
    for (const secret of [STEAM, "4242", "Alia"]) assert.ok(!text.includes(secret), secret);
  }
});

test("a limited lookup is audited as limited, even when the client put the id in the URL, which is never written", async () => {
  const { route, audits } = harness({ found: { matches: 0 }, limit: 1 });
  const req = fakeReq({ url: `/api/players/by-platform?platformId=${STEAM}` });
  await route(req, {}, lookupUrl());
  await route(req, {}, lookupUrl());
  assert.deepEqual(audits.map((a) => a.detail.result), ["none", "limited"]);
  assert.ok(!JSON.stringify(audits).includes(STEAM));
});

test("the audit action is written by the real audit(): the row has the key id, name and result, and not the id or headers", async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { audit } = await import("../src/audit.js");
  const dir = mkdtempSync(join(tmpdir(), "platlk-audit-"));
  try {
    const config = { auditLog: join(dir, "audit.log") };
    const route = createPlatformLookupRoute({
      duneDb: { characterForPlatformId: async () => ({ matches: 1, actor_id: "4242", character_name: "Alia" }) }, getDb: () => ({}),
      audit: (auditReq, action, detail) => audit(config, auditReq, action, detail), send() {}, errorPayload: () => ({ status: 500, body: {} })
    });
    const req = fakeReq({ key: { id: "k9", name: "portal-reader" }, url: `/api/players/by-platform?platformId=${STEAM}` });
    await route(req, {}, lookupUrl());
    const line = readFileSync(config.auditLog, "utf8");
    const row = JSON.parse(line.trim());
    assert.equal(row.action, "players.platform-lookup");
    assert.equal(row.path, "/api/players/by-platform");
    assert.deepEqual(row.principal, { type: "api-key", id: "k9" });
    assert.deepEqual(row.detail, { result: "found", keyName: "portal-reader" });
    for (const secret of [STEAM, "4242", "Alia"]) assert.ok(!line.includes(secret), secret);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a database failure answers with the id scrubbed from the error text and writes no audit row", async () => {
  const { route, sent, audits } = harness({ throwError: new Error(`bad value ${STEAM} here`) });
  await route(fakeReq(), {}, lookupUrl());
  assert.equal(sent[0].status, 500);
  assert.ok(!JSON.stringify(sent).includes(STEAM));
  assert.ok(sent[0].body.error.includes("[id]"));
  assert.equal(audits.length, 0);
});

// server.js starts a listener on import, so its wiring is checked as text (the precedent is
// apiKeyAuthWiring.test.js).
test("the route sits above the /api/players/<id> profile route that would read by-platform as an id, and uses the shared route factory", () => {
  const route = source.indexOf('path === "/api/players/by-platform"');
  const profile = source.indexOf("path.match(/^\\/api\\/players\\/[^/]+$/)) return playerProfileRoute");
  assert.ok(route >= 0 && profile >= 0);
  assert.ok(route < profile);
  assert.match(source, /const playerByPlatformRoute = createPlatformLookupRoute\(/);
  assert.match(source, /audit: \(auditReq, action, detail\) => audit\(config, auditReq, action, detail\)/);
});

test("the lookup module never logs, and holds no console, metric or header-writing call", () => {
  const moduleSource = readFileSync(new URL("../src/playerPlatformLookup.js", import.meta.url), "utf8");
  assert.doesNotMatch(moduleSource, /console\.|logger\.|recordAdminHistory|\bmetrics?\(/);
});

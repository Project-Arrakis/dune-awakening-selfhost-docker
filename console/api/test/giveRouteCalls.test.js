import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIVE_ROUTE_DEPRECATION_DATE, OLD_GIVE_ROUTES, createGiveRouteCounter, deprecationHeaders, oldGiveRouteKey } from "../src/giveRouteCalls.js";

// Fork issue #1702, part 2: the old give, fill and add routes answer with a deprecation notice and are counted, so the
// operator can see when no one calls them any more. The count holds numbers only: no body, player, item or address.

const scratch = () => mkdtempSync(join(tmpdir(), "give-calls-"));
const KEY = "POST /api/bases/:baseId/containers/:containerId/give-item";
const warnings = () => { const lines = []; return { lines, warn: (line) => lines.push(String(line)) }; };
const counter = (file, extra = {}) => createGiveRouteCounter({ file, flushMs: 0, ...warnings(), ...extra });

test("the old routes are the nine the unified route replaces, recognised by method and path", () => {
  assert.deepEqual(OLD_GIVE_ROUTES.map((route) => route.key), [
    "POST /api/bases/:baseId/containers/:containerId/give-item",
    "POST /api/bases/:baseId/containers/:containerId/give-items",
    "POST /api/bases/:baseId/containers/:containerId/fill-item",
    "POST /api/bases/:baseId/containers/:containerId/items",
    "POST /api/storage/:storageId/give-item",
    "POST /api/storage/:storageId/fill-item",
    "POST /api/players/:playerId/give-item",
    "POST /api/players/:playerId/give-item-id",
    "POST /api/players/:playerId/give-items"
  ]);
  assert.equal(oldGiveRouteKey("POST", "/api/players/71001/give-item"), "POST /api/players/:playerId/give-item");
  assert.equal(oldGiveRouteKey("POST", "/api/players/71001/give-item-id"), "POST /api/players/:playerId/give-item-id");
  assert.equal(oldGiveRouteKey("POST", "/api/players/71001/give-items"), "POST /api/players/:playerId/give-items");
  assert.equal(oldGiveRouteKey("GET", "/api/players/71001/give-items"), null);
  assert.equal(oldGiveRouteKey("POST", "/api/players/71001/give-items/extra"), null);
  assert.equal(oldGiveRouteKey("POST", "/api/players/71001/repair-items"), null);
  assert.equal(oldGiveRouteKey("POST", "/api/bases/12/containers/345/give-item"), KEY);
  assert.equal(oldGiveRouteKey("POST", "/api/storage/9/fill-item"), "POST /api/storage/:storageId/fill-item");
  assert.equal(oldGiveRouteKey("POST", "/api/bases/12/containers/345/items"), "POST /api/bases/:baseId/containers/:containerId/items");
  for (const [method, path] of [
    ["DELETE", "/api/bases/12/containers/345/items"],
    ["GET", "/api/bases/12/containers/345/items"],
    ["POST", "/api/storage/9/remove-items"],
    ["POST", "/api/give"],
    ["POST", "/api/bases/12/containers/345/items/7"]
  ]) assert.equal(oldGiveRouteKey(method, path), null, `${method} ${path}`);
});

test("the notice is RFC 9745: a Deprecation date, a successor link, and no Sunset until there is a date", () => {
  const headers = deprecationHeaders();
  assert.match(headers.Deprecation, /^@\d+$/);
  assert.equal(headers.Deprecation, `@${Math.floor(Date.parse(GIVE_ROUTE_DEPRECATION_DATE) / 1000)}`);
  assert.equal(headers.Link, '</api/give>; rel="successor-version"');
  assert.equal(Object.keys(headers).some((name) => name.toLowerCase() === "sunset"), false);
});

test("a call is counted in memory and shows first and last call times and nothing else", () => {
  const dir = scratch();
  try {
    let tick = 0;
    const c = counter(join(dir, "calls.json"), { now: () => new Date(Date.UTC(2026, 11, 15, 8, 0, tick++)) });
    c.record(KEY);
    c.record(KEY);
    const snap = c.snapshot();
    assert.equal(snap.routes[KEY].calls, 2);
    assert.equal(snap.routes[KEY].firstCallAt, "2026-12-15T08:00:00.000Z");
    assert.equal(snap.routes[KEY].lastCallAt, "2026-12-15T08:00:01.000Z");
    assert.deepEqual(Object.keys(snap.routes[KEY]).sort(), ["calls", "firstCallAt", "lastCallAt"]);
    assert.equal(snap.routes["POST /api/storage/:storageId/give-item"].calls, 0, "every old route is listed, uncalled ones with zero");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a key that is not an old give route is not counted, so the table cannot grow", () => {
  const dir = scratch();
  try {
    const c = counter(join(dir, "calls.json"));
    c.record("POST /api/anything/else");
    c.record(undefined);
    assert.equal(Object.keys(c.snapshot().routes).length, OLD_GIVE_ROUTES.length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("counts are written in one batch, atomically, and survive a restart", async () => {
  const dir = scratch();
  try {
    const file = join(dir, "calls.json");
    const c = counter(file);
    for (let i = 0; i < 5; i += 1) c.record(KEY);
    assert.equal(readdirSync(dir).length, 0, "recording alone writes nothing");
    assert.equal(await c.flush(), true);
    assert.deepEqual(readdirSync(dir), ["calls.json"], "no temp file is left behind");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).routes[KEY].calls, 5);
    const again = counter(file);
    again.record(KEY);
    assert.equal(again.snapshot().routes[KEY].calls, 6, "the count carries on from the file");
    assert.equal(await counter(file).flush(), true, "nothing to write is not a failure");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a corrupt file is moved aside, a warning says so, and counting starts again from zero", async () => {
  const dir = scratch();
  try {
    const file = join(dir, "calls.json");
    writeFileSync(file, "{ this is not json");
    const { lines, warn } = warnings();
    const c = createGiveRouteCounter({ file, flushMs: 0, warn });
    assert.equal(c.snapshot().routes[KEY].calls, 0);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /moved aside/);
    const moved = readdirSync(dir).filter((name) => name.startsWith("calls.json.corrupt-"));
    assert.equal(moved.length, 1);
    assert.equal(readFileSync(join(dir, moved[0]), "utf8"), "{ this is not json", "the bad file is kept, not deleted");
    c.record(KEY);
    assert.equal(await c.flush(), true);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).routes[KEY].calls, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a file with the wrong shape counts as corrupt, and negative or fractional counts are not trusted", () => {
  const dir = scratch();
  try {
    const file = join(dir, "calls.json");
    writeFileSync(file, JSON.stringify({ routes: [] }));
    assert.equal(counter(file).snapshot().routes[KEY].calls, 0);
    assert.equal(readdirSync(dir).filter((name) => name.includes(".corrupt-")).length, 1);
    writeFileSync(file, JSON.stringify({ version: 1, routes: { [KEY]: { calls: -4, firstCallAt: "x", lastCallAt: "y" } } }));
    assert.equal(counter(file).snapshot().routes[KEY].calls, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a folder that cannot be written is a warning and the counts stay in memory, never an error for the give", async () => {
  const dir = scratch();
  try {
    const blocked = join(dir, "calls.json");
    const { lines, warn } = warnings();
    const c = createGiveRouteCounter({ file: blocked, flushMs: 0, warn });
    // A directory where the file must go, made after the counter has started (a directory found at start is moved aside as
    // corrupt): from here on the rename cannot succeed.
    mkdirSync(blocked);
    assert.doesNotThrow(() => c.record(KEY));
    assert.equal(await c.flush(), false, "a failed write reports false and does not throw");
    assert.equal(await c.flush(), false);
    assert.equal(lines.filter((line) => /could not be written/.test(line)).length, 1, "one warning per run of failures, not one per flush");
    const snap = c.snapshot();
    assert.equal(snap.routes[KEY].calls, 1, "the count is still there");
    assert.equal(snap.persisted, false);
    assert.match(snap.lastWriteError, /./);
    rmSync(blocked, { recursive: true });
    assert.equal(await c.flush(), true, "once the folder works the held count is written");
    assert.equal(c.snapshot().persisted, true);
    assert.equal(c.snapshot().lastWriteError, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the exit hook writes pending counts synchronously, and a failure there is only a warning", () => {
  const dir = scratch();
  try {
    const file = join(dir, "calls.json");
    const c = counter(file);
    c.record(KEY);
    assert.equal(c.flushSync(), true);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).routes[KEY].calls, 1);
    assert.equal(c.flushSync(), true, "nothing pending is not a failure");
    const { lines, warn } = warnings();
    const broken = createGiveRouteCounter({ file, flushMs: 0, warn, writeJsonSync: () => { throw new Error("disk gone"); } });
    broken.record(KEY);
    assert.equal(broken.flushSync(), false);
    assert.equal(lines.length, 1);
    assert.equal(broken.snapshot().routes[KEY].calls, 2, "the count read from the file plus this call");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a folder that does not exist yet is created by the first write", async () => {
  const dir = scratch();
  try {
    const file = join(dir, "later", "calls.json");
    const c = counter(file);
    c.record(KEY);
    assert.equal(await c.flush(), true);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).routes[KEY].calls, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a throwing logger and a throwing writer never make record() or flush() throw", async () => {
  const c = createGiveRouteCounter({ file: "unused", flushMs: 0, warn: () => { throw new Error("warn broke"); }, writeJson: async () => { throw new Error("disk gone"); } });
  assert.doesNotThrow(() => c.record(KEY));
  assert.equal(await c.flush(), false);
  assert.equal(c.snapshot().routes[KEY].calls, 1);
});

test("while a write is in flight the counts are not yet reported as saved", async () => {
  let release;
  const slow = createGiveRouteCounter({ file: "unused", flushMs: 0, warn: () => {}, writeJson: () => new Promise((resolve) => { release = resolve; }) });
  slow.record(KEY);
  const pending = slow.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(slow.snapshot().persisted, false);
  release();
  assert.equal(await pending, true);
  assert.equal(slow.snapshot().persisted, true);
});

test("with a flush interval, the first call schedules one write and further calls share it", async () => {
  const dir = scratch();
  try {
    const file = join(dir, "calls.json");
    const c = createGiveRouteCounter({ file, flushMs: 20, warn: () => {} });
    c.record(KEY); c.record(KEY); c.record(KEY);
    for (let waited = 0; waited < 5000 && !existsSync(file); waited += 25) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(JSON.parse(readFileSync(file, "utf8")).routes[KEY].calls, 3);
    c.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Excluded listings sweep (#1651), Tier 1, pure parts: exclusion set, fee maths and fee
// setting resolution, cancel code table, plan hash, the purge sentinel, RBAC.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CANCEL_COMPLETION_CODES_BY_WORLD_BUILD,
  EXCLUDED_LISTING_CURRENCY_IDS,
  NEVER_PURGE_EXPIRATION,
  SWEEP_CONFIRMATION_PHRASE,
  estimateListingFee,
  excludedListingGameListStatus,
  excludedListingTemplateIds,
  excludedListingsInternals,
  readFeeEntriesFromUsersettings,
  resolveFeeSetting,
  judgeGameState,
  ledgerActorFrom,
  verifiedCancelCode
} from "../src/services/excludedListings.js";
import { actionForRoute } from "../src/actions.js";
import { allKnownActions, evaluate } from "../src/policy.js";
import { readUnsafeTemplateIds } from "../src/services/marketItemOverrides.js";
import { isReadAction } from "../src/apiKeyScopes.js";
import { keyAllows } from "../src/apiKeys.js";

const here = dirname(fileURLToPath(import.meta.url));

function repoWith(files) {
  const root = mkdtempSync(join(tmpdir(), "excluded-set-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

test("the exclusion set is the game-excluded items plus Processed Ice and Solaris Coin, and never Glacial Ice", (t) => {
  // The shared Exchange exclusion reader: the game list, its grant ids and the Console additions.
  const root = repoWith({
    "runtime/data/market-exchange-exclusions.json": JSON.stringify({ game: ["ContractThing", "Other_Patent"], gameGrantIds: ["GrantTagged"], consoleAdditions: [{ id: "ProcessedIce", reason: "currency" }, { id: "ExtraCurrency", reason: "test" }], provenance: { gameCount: 2 } }),
    // The older seed-plan exclusions (NPC-only variants, ice loop ids) are NOT listing exclusions.
    "runtime/data/market-seed-exclusions.json": JSON.stringify({ items: { "game-excluded": ["OldSeedListOnly"], "ice-buyback-loop": ["GlacialIce", "ProcessedIce"], placeholder: ["NpcOnly"] } })
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ids = excludedListingTemplateIds(root);
  assert.deepEqual([...ids].sort(), ["ContractThing", "ExtraCurrency", "GrantTagged", "Other_Patent", "ProcessedIce", "SolarisCoin"]);
  assert.ok(!ids.includes("GlacialIce"), "Glacial Ice is a farmed resource, players may list it");
  assert.ok(!ids.includes("NpcOnly") && !ids.includes("OldSeedListOnly"), "only the Exchange exclusions file and the currencies count");
  assert.deepEqual([...EXCLUDED_LISTING_CURRENCY_IDS], ["ProcessedIce", "SolarisCoin"]);
});

test("an id that is only in the Market Bot's unsafe list is not swept; a game-tagged id and the two currencies are", (t) => {
  const root = repoWith({
    "runtime/data/market-exchange-exclusions.json": JSON.stringify({ game: ["GameTagged"], consoleAdditions: [], provenance: { gameCount: 1 } }),
    "runtime/data/market-seed-plan.json": JSON.stringify({ unsafe_template_ids: ["BotOnlyVariant"], rows: [] })
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.ok(readUnsafeTemplateIds(root).includes("BotOnlyVariant"), "the bot's own list does hold it (the check looks at the right place)");
  const ids = excludedListingTemplateIds(root);
  assert.ok(!ids.includes("BotOnlyVariant"), "a player may list it, so the sweep never cancels it");
  for (const id of ["GameTagged", "ProcessedIce", "SolarisCoin"]) assert.ok(ids.includes(id), id);
});

test("the game list status says when the list is unavailable, so the preview can say so", (t) => {
  const good = repoWith({ "runtime/data/market-exchange-exclusions.json": JSON.stringify({ game: ["GameTagged"], consoleAdditions: [], provenance: { gameBuild: "9.9.9.9", gameCount: 1 } }) });
  const missing = mkdtempSync(join(tmpdir(), "excluded-set-"));
  const damaged = repoWith({ "runtime/data/market-exchange-exclusions.json": "{ not json" });
  t.after(() => { for (const root of [good, missing, damaged]) rmSync(root, { recursive: true, force: true }); });
  assert.equal(excludedListingGameListStatus(good).state, "ok");
  assert.equal(excludedListingGameListStatus(good).note, "");
  for (const root of [missing, damaged]) {
    const status = excludedListingGameListStatus(root);
    assert.equal(status.state, "unavailable");
    assert.match(status.note, /game list unavailable/i);
    assert.match(status.note, /only Processed Ice and Solaris Coin/i);
  }
});

test("a missing or damaged exclusions file still leaves the currency ids", (t) => {
  const missing = mkdtempSync(join(tmpdir(), "excluded-set-"));
  const damaged = repoWith({ "runtime/data/market-exchange-exclusions.json": "{ not json" });
  t.after(() => { rmSync(missing, { recursive: true, force: true }); rmSync(damaged, { recursive: true, force: true }); });
  assert.deepEqual([...excludedListingTemplateIds(missing)].sort(), ["ProcessedIce", "SolarisCoin"]);
  assert.deepEqual([...excludedListingTemplateIds(damaged)].sort(), ["ProcessedIce", "SolarisCoin"]);
});

test("the real shipped exclusions file yields a set with the currencies and the game-excluded items", () => {
  const repoRoot = join(here, "..", "..", "..");
  const ids = excludedListingTemplateIds(repoRoot);
  assert.ok(ids.includes("ProcessedIce") && ids.includes("SolarisCoin"));
  assert.ok(!ids.includes("GlacialIce"));
  assert.ok(ids.length > 600, `expected the game-excluded items, got ${ids.length}`);
  const shipped = JSON.parse(readFileSync(join(repoRoot, "runtime/data/market-exchange-exclusions.json"), "utf8"));
  for (const id of shipped.game) assert.ok(ids.includes(id), `${id} is on the shipped game list`);
  for (const entry of shipped.consoleAdditions) assert.ok(ids.includes(entry.id), `${entry.id} is a shipped Console addition`);
  assert.ok(EXCLUDED_LISTING_CURRENCY_IDS.every((id) => ids.includes(id)));
});

test("fee estimate: round(price x initial stack x percent / 100) in exact integer maths", () => {
  assert.equal(estimateListingFee("50", "100", "2.0"), "100");
  assert.equal(estimateListingFee("30", "40", "2"), "24");
  assert.equal(estimateListingFee("5", "2", "2.0"), "0", "0.2 rounds down");
  assert.equal(estimateListingFee("25", "1", "2.0"), "1", "0.5 rounds up");
  assert.equal(estimateListingFee("1000", "10", "2.5"), "250");
  assert.equal(estimateListingFee("100", "1", "0"), "0");
  assert.equal(estimateListingFee("9007199254740993", "3", "2.0"), "540431955284460", "no float rounding on big prices");
  for (const bad of ["abc", "", "-1", "101", "NaN", "Infinity", null, undefined, "1e2"]) assert.equal(estimateListingFee("50", "100", bad), null, String(bad));
  for (const bad of ["abc", "-5", "", null]) assert.equal(estimateListingFee(bad, "100", "2.0"), null);
});

test("fee setting resolution: one consistent numeric value is known; anything else is unknown with a reason", () => {
  const one = resolveFeeSetting([{ label: "partition 1 of Survival_1", raw: "2.0" }, { label: "partition 2 of Survival_1", raw: "2.0" }]);
  assert.deepEqual([one.status, one.percent], ["known", "2.0"]);
  assert.match(one.source, /Survival_1/);
  assert.equal(resolveFeeSetting([{ label: "a", raw: "2.0" }, { label: "b", raw: "2" }]).status, "known", "2.0 and 2 are the same number");
  for (const [entries, pattern] of [
    [[{ label: "a", raw: "2.0" }, { label: "b", raw: "3.0" }], /differs/i],
    [[{ label: "a", raw: "abc" }], /number/i],
    [[{ label: "a", raw: "-1" }], /number|range/i],
    [[{ label: "a", raw: "150" }], /number|range/i],
    [[{ label: "a", raw: "" }], /number|empty/i],
    [[{ label: "a", error: "boom" }], /read/i],
    [[{ label: "a", raw: "2.0" }, { label: "b", error: "boom" }], /read/i],
    [[], /no/i]
  ]) {
    const result = resolveFeeSetting(entries);
    assert.equal(result.status, "unknown", JSON.stringify(entries));
    assert.equal(result.percent, null);
    assert.match(result.reason, pattern, JSON.stringify(entries));
  }
});

test("reading the fee through the Console's own usersettings commands, partition values per partition", async () => {
  const calls = [];
  const runDuneImpl = async (_config, args) => {
    calls.push(args);
    if (args[1] === "partition-values" && args[3] === "2") return { stdout: "sell_order_price_percentage_fee\t4.0\nother\tx\n" };
    if (args[1] === "partition-values") return { stdout: "x\ty\nsell_order_price_percentage_fee\t2.0\n" };
    throw new Error("unexpected " + args.join(" "));
  };
  const buildDuneArgs = (operation, payload) => ["usersettings", operation === "userSettingsPartitionValues" ? "partition-values" : "global-values", payload?.map, String(payload?.partitionId ?? "")];
  const entries = await readFeeEntriesFromUsersettings({}, [{ partition_id: "1", map: "Survival_1" }, { partition_id: "2", map: "DeepDesert_1" }], { runDuneImpl, buildDuneArgs });
  assert.equal(calls.length, 2);
  assert.deepEqual(entries.map((entry) => entry.raw), ["2.0", "4.0"]);
  assert.equal(resolveFeeSetting(entries).status, "unknown", "per-partition values differ");
  // no partitions known: falls back to the global values
  const globalOnly = await readFeeEntriesFromUsersettings({}, [], { runDuneImpl: async () => ({ stdout: "sell_order_price_percentage_fee\t2.0\n" }), buildDuneArgs });
  assert.deepEqual(globalOnly.map((entry) => entry.raw), ["2.0"]);
  // the command failing or the key being absent is reported, not defaulted
  const failing = await readFeeEntriesFromUsersettings({}, [{ partition_id: "1", map: "Survival_1" }], { runDuneImpl: async () => { throw new Error("timeout"); }, buildDuneArgs });
  assert.ok(failing[0].error);
  const absent = await readFeeEntriesFromUsersettings({}, [{ partition_id: "1", map: "Survival_1" }], { runDuneImpl: async () => ({ stdout: "x\ty\n" }), buildDuneArgs });
  assert.ok(absent[0].error);
});

test("the cancel completion code table ships EMPTY: no build is verified until a real in-game cancel fills it", () => {
  assert.deepEqual({ ...CANCEL_COMPLETION_CODES_BY_WORLD_BUILD }, {});
  assert.ok(Object.isFrozen(CANCEL_COMPLETION_CODES_BY_WORLD_BUILD));
  const root = repoWith({ "runtime/generated/image-tags.env": "DUNE_WORLD_IMAGE_TAG=2200000-3-shipping\n" });
  try {
    assert.deepEqual(verifiedCancelCode(root), { verified: false, build: 2200000, code: null });
    assert.deepEqual(verifiedCancelCode(root, { table: { 2200000: 9 } }), { verified: true, build: 2200000, code: 9 });
    assert.equal(verifiedCancelCode(root, { table: { 2199999: 9 } }).verified, false, "another build's code is never borrowed");
    assert.equal(verifiedCancelCode(root, { table: { 2200000: "x" } }).verified, false);
    assert.equal(verifiedCancelCode(root, { table: { 2200000: -1 } }).verified, false);
    assert.equal(verifiedCancelCode(root, { table: { 2200000: 1.5 } }).verified, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const none = mkdtempSync(join(tmpdir(), "no-build-"));
  try { assert.equal(verifiedCancelCode(none, { table: { 2200000: 9 } }).verified, false, "unknown installed build"); } finally { rmSync(none, { recursive: true, force: true }); }
});

test("the purge time is the never-purge sentinel and the source never passes anything else to the cancel", () => {
  assert.equal(NEVER_PURGE_EXPIRATION, 999999999);
  const source = readFileSync(join(here, "..", "src", "services", "excludedListings.js"), "utf8");
  const cancelCalls = source.match(/dune_exchange_cancel_order\([^)]*\)/g) || [];
  assert.equal(cancelCalls.length, 1, "exactly one place calls the game's cancel function");
  assert.match(cancelCalls[0], /dune_exchange_cancel_order\(\$1, \$2, \$3\)/);
  assert.match(source, /\[orderId, String\(NEVER_PURGE_EXPIRATION\), String\(code\)\]/);
  assert.ok(!/purge_completed/.test(source), "the sweep never calls the game's purge");
  assert.ok(!/DELETE FROM dune\./i.test(source), "the sweep never deletes game rows itself");
  assert.equal((source.match(/999999999/g) || []).length, 1, "the sentinel is written once, as the constant");
});

test("the ledger actor names the user, never the live login session id", () => {
  const session = { id: "SESSION-ID-SECRET-123", csrf: "CSRF-SECRET", tier: "admin", userId: "u-42", username: "operator" };
  const actor = ledgerActorFrom(session);
  assert.deepEqual(actor, { type: "session", userId: "u-42", username: "operator", tier: "admin" });
  assert.doesNotMatch(JSON.stringify(actor), /SESSION-ID-SECRET|CSRF-SECRET/);
  // auth switched off: the session is the anonymous owner, labelled as such
  assert.deepEqual(ledgerActorFrom({ id: "anon-session", tier: "owner", userId: "", username: "" }), { type: "console-owner", userId: "", username: "", tier: "owner" });
  assert.deepEqual(ledgerActorFrom(undefined), { type: "unknown", userId: "", username: "", tier: "" });
  assert.doesNotMatch(JSON.stringify(ledgerActorFrom({ id: "anon-session", tier: "owner" })), /anon-session/);
});

test("the apply route hands the sweep the user (id, name, tier), not the login session id", () => {
  const source = readFileSync(join(here, "..", "src", "server.js"), "utf8");
  const start = source.indexOf("async function excludedListingsApplyRoute");
  const end = source.indexOf("function marketItemsCatalogRoute");
  const route = source.slice(start, end);
  assert.match(route, /ledgerActorFrom\(req\.authSession\)/);
  assert.doesNotMatch(route, /authSession\??\.id/);
});

test("the fee read stops at its time budget: a slow settings command cannot hold the sweep for minutes", async () => {
  const { buildDuneArgs } = await import("../src/runner.js");
  const partitions = Array.from({ length: 20 }, (_, n) => ({ partition_id: String(n + 1), map: "Survival_1" }));
  let clock = 0;
  let calls = 0;
  const entries = await readFeeEntriesFromUsersettings({}, partitions, {
    buildDuneArgs,
    now: () => clock,
    budgetMs: 30000,
    runDuneImpl: async () => { calls += 1; clock += 8000; return { stdout: "sell_order_price_percentage_fee\t2.0\n" }; }
  });
  assert.ok(calls <= 4, `the read stopped after the budget (${calls} calls)`);
  assert.equal(entries.length >= 20 || entries.some((entry) => entry.error), true);
  assert.ok(entries.some((entry) => entry.error && /time|budget/i.test(entry.error)), "the skipped partitions are reported, so the fee is unknown");
  assert.equal(resolveFeeSetting(entries).status, "unknown");
});

test("game state: blocked and starting partitions refuse; offline and unassigned partitions do not block", () => {
  const row = (extra) => ({ server_id: "srv", alive: true, ready: true, blocked: false, ...extra });
  assert.equal(judgeGameState([row({})]).ready, true);
  assert.equal(judgeGameState([row({}), row({ blocked: true })]).ready, false);
  assert.equal(judgeGameState([row({}), row({ ready: false })]).ready, false, "alive but not ready = starting");
  assert.equal(judgeGameState([row({}), row({ alive: false, ready: false })]).ready, true, "an offline partition does not block");
  assert.equal(judgeGameState([row({}), row({ server_id: "" })]).ready, true, "an unassigned partition does not block");
  assert.equal(judgeGameState([row({ alive: false, ready: false })]).ready, false, "nothing running");
  assert.equal(judgeGameState(null).ready, false);
});

test("the listing check compares the order revision when the game has one", () => {
  const { snapshotDiffers } = excludedListingsInternals;
  const row = { templateId: "ProcessedIce", ownerId: "1", itemId: "5", itemPrice: "3", exchangeId: "77", expirationTime: "7", initialStack: "2", remainingStack: "2", revision: "4" };
  const snapshot = (revision) => ({
    order: { is_npc_order: "false", template_id: "ProcessedIce", owner_id: "1", item_id: "5", item_price: "3", exchange_id: "77", expiration_time: "7", revision },
    sell_order: { initial_stack_size: "2" }, item: { stack_size: "2" }, fulfilled: false
  });
  assert.equal(snapshotDiffers(snapshot("4"), row, ["ProcessedIce"]), "");
  assert.match(snapshotDiffers(snapshot("5"), row, ["ProcessedIce"]), /revision/);
  // a game without the column: nothing to compare
  assert.equal(snapshotDiffers(snapshot(undefined), { ...row, revision: "" }, ["ProcessedIce"]), "");
});

test("plan hash covers every row, the fee setting and the no-refund flag", () => {
  const { planHashOf } = excludedListingsInternals;
  const base = { rows: [{ orderId: "1", ownerId: "9", templateId: "ProcessedIce", itemId: "5", itemPrice: "3", initialStack: "2", remainingStack: "2", expirationTime: "7", exchangeId: "77", status: "ready", reason: "", fee: "0" }], feePercent: "2.0", feeStatus: "known", cancelWithoutFeeRefund: false, exchangeId: "" };
  const hash = planHashOf(base);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(planHashOf(structuredClone(base)), hash);
  for (const change of [
    (plan) => { plan.rows[0].remainingStack = "1"; },
    (plan) => { plan.rows[0].itemPrice = "4"; },
    (plan) => { plan.rows[0].expirationTime = "8"; },
    (plan) => { plan.rows.push({ ...plan.rows[0], orderId: "2" }); },
    (plan) => { plan.feePercent = "3.0"; },
    (plan) => { plan.cancelWithoutFeeRefund = true; },
    (plan) => { plan.exchangeId = "77"; }
  ]) {
    const changed = structuredClone(base);
    change(changed);
    assert.notEqual(planHashOf(changed), hash);
  }
});

test("RBAC: separate read and write actions, admin tiers only, never a key level, never interactive-free", () => {
  assert.equal(actionForRoute("/api/exchange/excluded-listings", "GET"), "exchange:sweep-read");
  assert.equal(actionForRoute("/api/exchange/excluded-listings/apply", "POST"), "exchange:sweep-write");
  assert.ok(allKnownActions().has("exchange:sweep-read"));
  assert.ok(allKnownActions().has("exchange:sweep-write"));
  // the write action is not mistaken for a read; the preview, being POST-free, is still classed write (fail closed)
  assert.equal(isReadAction("exchange:sweep-write"), false);
  assert.equal(isReadAction("exchange:sweep-read"), false);
  // an exchange read-only grant, a market-write grant and a whole-namespace API key level do not reach it
  assert.equal(keyAllows({ scopes: { exchange: "write" } }, "exchange:sweep-write"), false);
  assert.equal(keyAllows({ scopes: { exchange: "read" } }, "exchange:sweep-read"), false);
  assert.equal(keyAllows({ scopes: { exchange: ["exchange:market-write"] } }, "exchange:sweep-write"), false);
  assert.equal(keyAllows({ scopes: { exchange: ["exchange:sweep-write"] } }, "exchange:sweep-write"), false, "interactive only: no API key can run the sweep");
  assert.equal(evaluate({ tier: "owner" }, "exchange:sweep-write"), true);
  assert.equal(evaluate({ tier: "admin" }, "exchange:sweep-write"), true);
  assert.equal(evaluate({ tier: "moderator" }, "exchange:sweep-write"), false);
  assert.equal(evaluate({ tier: "moderator" }, "exchange:sweep-read"), false);
  assert.equal(evaluate({ tier: "player" }, "exchange:sweep-read"), false);
  assert.equal(SWEEP_CONFIRMATION_PHRASE, "CANCEL EXCLUDED LISTINGS");
});

test("F4: a connection that is not queryable any more is 'database unavailable' for every caller that classifies errors", async () => {
  const { isDatabaseUnavailable } = await import("../src/appearance.js");
  assert.equal(isDatabaseUnavailable(new Error("Client has encountered a connection error and is not queryable")), true);
  assert.equal(isDatabaseUnavailable(new Error("syntax error at or near x")), false);
});

test("F5: the plan hash covers the ready rows in full and only the ids of refused rows, and not the fee status", () => {
  const { planHashOf } = excludedListingsInternals;
  const ready = { orderId: "1", ownerId: "9", templateId: "ProcessedIce", itemId: "5", itemPrice: "3", initialStack: "2", remainingStack: "2", expirationTime: "7", exchangeId: "77", revision: "1", status: "ready", reason: "", fee: "1" };
  const refused = { ...ready, orderId: "2", itemId: "6", remainingStack: "1", status: "refused", reason: "Partly sold: the seller keeps what is left; the operator decides.", fee: "1" };
  const base = { rows: [ready, refused], feePercent: "2.0", feeStatus: "known", cancelWithoutFeeRefund: false, exchangeId: "" };
  const hash = planHashOf(base);
  const changed = (change) => { const plan = structuredClone(base); change(plan); return planHashOf(plan); };
  assert.equal(changed((plan) => { plan.rows[1].remainingStack = "0"; plan.rows[1].reason = "another reason"; plan.rows[1].itemPrice = "99"; plan.rows[1].fee = ""; }), hash, "a refused row's details are not part of the plan");
  assert.notEqual(changed((plan) => { plan.rows[1].orderId = "3"; }), hash, "which listings are refused is");
  assert.notEqual(changed((plan) => { plan.rows.push({ ...refused, orderId: "4" }); }), hash);
  assert.notEqual(changed((plan) => { plan.rows[0].itemPrice = "4"; }), hash, "a ready row is covered in full");
  assert.notEqual(changed((plan) => { plan.cancelWithoutFeeRefund = true; }), hash, "the mode alone, nothing else changed, is part of the hash");
  // F7: with every fee unknown (no fee field counts in either mode) the mode flag ALONE must still change the hash
  const unknownBase = structuredClone(base);
  unknownBase.feeStatus = "unknown"; unknownBase.feePercent = null; unknownBase.rows.forEach((row) => { row.fee = ""; });
  const flipped = structuredClone(unknownBase); flipped.cancelWithoutFeeRefund = true;
  assert.notEqual(planHashOf(flipped), planHashOf(unknownBase), "only cancelWithoutFeeRefund differs, and the hash differs");
  // without a refund the fee (and whether it could be read) is irrelevant
  const noRefund = { ...structuredClone(base), cancelWithoutFeeRefund: true };
  const noRefundHash = planHashOf(noRefund);
  const unreadable = structuredClone(noRefund);
  unreadable.feeStatus = "unknown"; unreadable.feePercent = null; unreadable.rows.forEach((row) => { row.fee = ""; });
  assert.equal(planHashOf(unreadable), noRefundHash);
});

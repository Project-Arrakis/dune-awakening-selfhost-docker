// Excluded listings sweep (#1651), Tier 1: real PostgreSQL, a scratch schema that
// mirrors the exchange tables and a stand-in for the game's own cancel and purge
// functions (their documented effects: cancel deletes the sell row, adds a
// fulfilled row and sets the order's expiration to the purge time; purge deletes
// completed orders whose expiration has passed, and the item with them).
// The stand-in logs every call so the tests can prove the purge argument is the
// never-purge sentinel. Cancel code 7 below is a TEST value, not a game code.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDuneArgs } from "../src/runner.js";
import {
  applyExcludedListings,
  createFileLedger,
  excludedListingsInternals,
  previewExcludedListings,
  NEVER_PURGE_EXPIRATION,
  SWEEP_CONFIRMATION_PHRASE
} from "../src/services/excludedListings.js";
import { pgTransactionalDb, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";

const TEST_BUILD = 2200000;
const TEST_CODE = 7;

const SCHEMA = `
  create schema dune;
  create table dune.actors (id bigint primary key, class text, partition_id bigint);
  create table dune.items (id bigint primary key, inventory_id bigint, stack_size bigint not null, template_id text, stats jsonb);
  create table dune.dune_exchange_accesspoints (id bigint primary key, exchange_id bigint not null);
  create table dune.dune_exchange_users (owner_id bigint primary key, solari_balance bigint not null default 0);
  create table dune.dune_exchange_orders (
    id bigint primary key, exchange_id bigint, access_point_id bigint, owner_id bigint not null,
    is_npc_order boolean, expiration_time bigint, template_id text not null, item_price bigint not null,
    quality_level bigint not null default 0, item_id bigint, revision bigint not null default 1);
  create table dune.dune_exchange_sell_orders (
    order_id bigint primary key references dune.dune_exchange_orders(id) on delete cascade,
    initial_stack_size bigint not null, wear_normalized_price bigint);
  create table dune.dune_exchange_fulfilled_orders (
    order_id bigint not null references dune.dune_exchange_orders(id) on delete cascade,
    completion_type integer not null, stack_size bigint, source_order_id bigint, original_order_id bigint);
  create table dune.world_partition (partition_id bigint primary key, map text, dimension_index int, label text, server_id text, blocked boolean default false);
  create table dune.farm_state (server_id text primary key, alive boolean, ready boolean);
  create table dune.exchange_call_log (n serial primary key, fn text, order_id bigint, purge_time bigint, completion_type integer);

  create function dune.dune_exchange_cancel_order(in_order_id bigint, in_purge_time bigint, in_completion_type integer)
  returns void language plpgsql as $$
  begin
    insert into dune.exchange_call_log (fn, order_id, purge_time, completion_type) values ('cancel', in_order_id, in_purge_time, in_completion_type);
    delete from dune.dune_exchange_sell_orders where order_id = in_order_id;
    insert into dune.dune_exchange_fulfilled_orders (order_id, completion_type, stack_size)
      select o.id, in_completion_type, (select stack_size from dune.items where id = o.item_id) from dune.dune_exchange_orders o where o.id = in_order_id;
    update dune.dune_exchange_orders set expiration_time = in_purge_time where id = in_order_id;
  end $$;

  create function dune.dune_exchange_purge_completed_orders(in_clock bigint)
  returns void language plpgsql as $$
  begin
    delete from dune.items where id in (select o.item_id from dune.dune_exchange_orders o
      join dune.dune_exchange_fulfilled_orders f on f.order_id = o.id where o.expiration_time <= in_clock);
    delete from dune.dune_exchange_orders where id in (select o.id from dune.dune_exchange_orders o
      join dune.dune_exchange_fulfilled_orders f on f.order_id = o.id where o.expiration_time <= in_clock);
  end $$;
`;

// Orders 11, 12, 13 are the sweepable ones. Everything else must stay untouched.
const DATA = `
  insert into dune.actors values (100, 'Player', 1), (200, 'Player', 1), (300, 'Revy', 1);
  insert into dune.dune_exchange_users values (100, 1000), (200, 5000), (300, 9000000000000);
  insert into dune.dune_exchange_accesspoints values (1, 77);
  insert into dune.world_partition values (1, 'Survival_1', 0, 'one', 'srv1', false);
  insert into dune.farm_state values ('srv1', true, true);

  insert into dune.items values
    (1001, 5, 100, 'ProcessedIce', '{}'), (1002, 5, 40, 'ProcessedIce', '{}'), (1003, 5, 10, 'SolarisCoin', '{}'),
    (1004, 5, 5, 'WaterBottle', '{}'), (1005, 5, 500, 'ProcessedIce', '{}'), (1006, 5, 9, 'GlacialIce', '{}'),
    (1007, 5, 3, 'ProcessedIce', '{}'), (1008, 5, 4, 'ProcessedIce', '{}');

  insert into dune.dune_exchange_orders (id, exchange_id, access_point_id, owner_id, is_npc_order, expiration_time, template_id, item_price, item_id) values
    (11, 77, 1, 100, false, 5000, 'ProcessedIce', 50, 1001),
    (12, 77, 1, 200, false, 5000, 'ProcessedIce', 30, 1002),
    (13, 77, 1, 200, false, 5000, 'SolarisCoin', 1000, 1003),
    (14, 77, 1, 100, false, 5000, 'WaterBottle', 70, 1004),
    (15, 77, 1, 300, true,  5000, 'ProcessedIce', 10, 1005),
    (16, 77, 1, 100, false, 5000, 'GlacialIce', 20, 1006),
    (17, 77, 1, 100, false, 999999999, 'ProcessedIce', 5, 1007),
    (18, 77, 1, 100, false, 5000, 'ProcessedIce', 8, 1008);
  insert into dune.dune_exchange_sell_orders values (11, 100, 50), (12, 40, 30), (13, 10, 1000), (14, 5, 70), (15, 500, 10), (16, 9, 20), (18, 4, 8);
  insert into dune.dune_exchange_fulfilled_orders (order_id, completion_type, stack_size) values (18, 4, 4);
`;

function tempRepo() {
  const root = mkdtempSync(join(tmpdir(), "excluded-listings-"));
  mkdirSync(join(root, "runtime/data"), { recursive: true });
  mkdirSync(join(root, "runtime/generated"), { recursive: true });
  writeFileSync(join(root, "runtime/data/market-exchange-exclusions.json"), JSON.stringify({ game: ["ContractThing"], consoleAdditions: [{ id: "ProcessedIce", reason: "test" }] }));
  writeFileSync(join(root, "runtime/generated/image-tags.env"), `DUNE_WORLD_IMAGE_TAG=${TEST_BUILD}-1-shipping\n`);
  return root;
}

// Everything the tests compare before and after a call that must not write.
async function snapshot(pool) {
  const out = {};
  for (const table of ["items", "dune_exchange_users", "dune_exchange_orders", "dune_exchange_sell_orders", "dune_exchange_fulfilled_orders"]) {
    out[table] = (await pool.query(`select * from dune.${table} order by 1, 2`)).rows;
  }
  return out;
}

async function withSweepDb(t, run, { data = DATA } = {}) {
  const root = tempRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return withIsolatedDatabase(t, {
    namePrefix: "dune_excluded_listings",
    unavailableLabel: "the excluded listings sweep test"
  }, async (pool) => {
    await pool.query(SCHEMA);
    await pool.query(data);
    const db = pgTransactionalDb(pool);
    const events = [];
    const config = { repoRoot: root, mockMode: false };
    const ctx = {
      config,
      db,
      deps: {
        cancelCodeTable: { [TEST_BUILD]: TEST_CODE },
        readFeeEntries: async () => [{ label: "map Survival_1", raw: "2.0" }],
        buildDuneArgs,
        runDuneImpl: async (_config, args, options) => {
          const fulfilled = (await pool.query("select count(*)::int as n from dune.dune_exchange_fulfilled_orders")).rows[0].n;
          events.push({ kind: "backup", args, env: options?.env, fulfilledAtBackup: fulfilled });
          return { stdout: "Backup created: exchange-sweep-test.backup\n", stderr: "", code: 0 };
        },
        scheduler: { isRunning: () => false, runExclusive: async (_label, fn) => fn() },
        now: () => Date.parse("2026-12-14T21:00:00Z")
      }
    };
    return run({ pool, ctx, config, root, events });
  });
}

const body = (plan, extra = {}) => ({ confirmation: SWEEP_CONFIRMATION_PHRASE, planHash: plan.planHash, ...extra });
const apply = (ctx, plan, extra = {}, actor = { id: "owner" }) => applyExcludedListings(ctx, body(plan, extra), { actor });
const callLog = async (pool) => (await pool.query("select fn, order_id::text, purge_time::text, completion_type from dune.exchange_call_log order by n")).rows;

test("preview selects only player listings of excluded items, shows hashed owners and writes nothing", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const before = await snapshot(pool);
    const plan = await previewExcludedListings(ctx, {});
    assert.deepEqual(await snapshot(pool), before, "preview is a dry run");
    assert.equal(plan.supported, true);
    assert.deepEqual(plan.rows.map((row) => row.orderNumber), ["11", "12", "13"], "the order number is shown as it is in the game");
    assert.deepEqual(plan.rows.map((row) => [row.templateId, row.status]), [
      ["ProcessedIce", "ready"], ["ProcessedIce", "ready"], ["SolarisCoin", "ready"]
    ], "NPC row, Glacial Ice, water, the payment entry and the already-fulfilled row are not listed");
    assert.deepEqual(plan.rows.map((row) => row.estimatedFee), ["100", "24", "200"]);
    assert.deepEqual(plan.rows.map((row) => [row.unitsListed, row.unitsRemaining, row.pricePerUnit]), [["100", "100", "50"], ["40", "40", "30"], ["10", "10", "1000"]]);
    assert.deepEqual(plan.totals, { ready: 3, refused: 0, unitsListed: "150", unitsRemaining: "150", estimatedFee: "324" });
    // no seller identifier of any kind in the preview: a short hash of a small integer id is reversible
    assert.ok(plan.rows.every((row) => !("ownerRef" in row) && !("orderRef" in row) && !("ownerId" in row)));
    assert.doesNotMatch(JSON.stringify(plan), /ownerRef|owner:/);
    assert.equal(plan.fee.status, "known");
    assert.equal(plan.fee.percent, "2.0");
    assert.match(plan.fee.source, /Survival_1/);
    assert.equal(plan.exclusionSet.state, "ok");
    assert.equal(plan.exclusionSet.note, "");
    const text = JSON.stringify(plan);
    assert.doesNotMatch(text, /owner_?id/i, "the preview carries no raw owner id field");
    assert.equal(plan.cancelCode.verified, true);
    assert.equal(plan.gameState.ready, true);
    assert.match(plan.planHash, /^[0-9a-f]{64}$/);
  });
});

test("preview says the game list is unavailable and still selects the two currencies when the list file is gone", async (t) => {
  await withSweepDb(t, async ({ pool, ctx, root }) => {
    rmSync(join(root, "runtime/data/market-exchange-exclusions.json"));
    const before = await snapshot(pool);
    const plan = await previewExcludedListings(ctx, {});
    assert.deepEqual(await snapshot(pool), before);
    assert.equal(plan.exclusionSet.state, "unavailable");
    assert.match(plan.exclusionSet.note, /game list unavailable/i);
    assert.deepEqual([...new Set(plan.rows.map((row) => row.templateId))].sort(), ["ProcessedIce", "SolarisCoin"]);
  });
});

test("preview refuses and lists partly sold, missing item, no expiry, unknown exchange and no wallet", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    await pool.query(`
      update dune.items set stack_size = 60 where id = 1001;           -- order 11: partly sold
      update dune.dune_exchange_orders set item_id = 9999 where id = 12; -- order 12: item row missing
      update dune.dune_exchange_orders set expiration_time = null where id = 13; -- order 13: no expiry
      insert into dune.items values (1010, 5, 2, 'ProcessedIce', '{}');
      insert into dune.dune_exchange_orders (id, exchange_id, access_point_id, owner_id, is_npc_order, expiration_time, template_id, item_price, item_id)
        values (20, 88, 1, 100, false, 5000, 'ProcessedIce', 5, 1010);   -- exchange 88 has no access point
      insert into dune.dune_exchange_sell_orders values (20, 2, 5);
      insert into dune.actors values (400, 'Player', 1);
      insert into dune.items values (1011, 5, 2, 'ProcessedIce', '{}');
      insert into dune.dune_exchange_orders (id, exchange_id, access_point_id, owner_id, is_npc_order, expiration_time, template_id, item_price, item_id)
        values (21, 77, 1, 400, false, 5000, 'ProcessedIce', 500, 1011);   -- seller has no exchange wallet row
      insert into dune.dune_exchange_sell_orders values (21, 2, 5);`);
    const before = await snapshot(pool);
    const plan = await previewExcludedListings(ctx, {});
    const reasons = plan.rows.map((row) => [row.status, row.reason]);
    assert.equal(plan.rows.length, 5);
    assert.ok(reasons.every(([status]) => status === "refused"));
    assert.match(reasons[0][1], /partly sold/i);
    assert.match(reasons[1][1], /item row missing/i);
    assert.match(reasons[2][1], /no expiry|expiry/i);
    assert.match(reasons[3][1], /unknown exchange/i);
    assert.match(reasons[4][1], /wallet/i);
    assert.deepEqual(plan.totals.ready, 0);
    assert.equal(plan.totals.refused, 5);
    assert.deepEqual(await snapshot(pool), before);

    const result = await apply(ctx, plan);
    assert.equal(result.status, "nothing", "nothing is ready, so nothing is written and no backup is taken");
    assert.deepEqual(await snapshot(pool), before);
  });
});

test("apply cancels through the game function with the never-purge sentinel, credits the fee, keeps the item and writes the ledger", async (t) => {
  await withSweepDb(t, async ({ pool, ctx, config, events }) => {
    const plan = await previewExcludedListings(ctx, {});
    const result = await apply(ctx, plan);
    assert.equal(result.status, "done");
    assert.deepEqual([result.done, result.skipped, result.failed, result.notAttempted], [3, 0, 0, 0]);
    assert.equal(result.creditedSolari, "324");
    assert.equal(result.backup.taken, true);
    assert.match(result.message, /Collected/);
    assert.match(result.message, /Take Solari/);

    // backup first, tagged for the sweep, before any order was cancelled
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].args, ["db", "backup"]);
    assert.deepEqual(events[0].env, { DB_BACKUP_ORIGIN: "exchange-sweep" });
    assert.equal(events[0].fulfilledAtBackup, 1, "only the pre-existing fulfilled row existed when the backup ran");

    // the game's own function, with purge_time 999999999 and the table's code, every time
    const calls = await callLog(pool);
    assert.deepEqual(calls.map((call) => call.order_id), ["11", "12", "13"]);
    assert.ok(calls.every((call) => call.fn === "cancel" && call.purge_time === "999999999" && call.completion_type === TEST_CODE));
    assert.equal(NEVER_PURGE_EXPIRATION, 999999999);

    // orders are completed, items still exist, fees are credited to the seller's wallet only
    const fulfilled = (await pool.query("select order_id::text from dune.dune_exchange_fulfilled_orders where completion_type = $1 order by 1", [TEST_CODE])).rows;
    assert.deepEqual(fulfilled.map((row) => row.order_id), ["11", "12", "13"]);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id in (11,12,13)")).rows[0].n, 0);
    assert.deepEqual((await pool.query("select id::text from dune.items where id in (1001,1002,1003) order by id")).rows.map((row) => row.id), ["1001", "1002", "1003"]);
    const balances = (await pool.query("select owner_id::text, solari_balance::text from dune.dune_exchange_users order by owner_id")).rows;
    assert.deepEqual(balances, [
      { owner_id: "100", solari_balance: "1100" },
      { owner_id: "200", solari_balance: "5224" },
      { owner_id: "300", solari_balance: "9000000000000" }
    ]);

    // the game's purge, run far in the future, still leaves the swept items alone
    await pool.query("select dune.dune_exchange_purge_completed_orders(500000000)");
    assert.equal((await pool.query("select count(*)::int as n from dune.items where id in (1001,1002,1003)")).rows[0].n, 3);

    // untouched rows
    const untouched = (await pool.query("select id::text, template_id, expiration_time::text, is_npc_order from dune.dune_exchange_orders where id in (14,15,16,17) order by id")).rows;
    assert.deepEqual(untouched.map((row) => row.expiration_time), ["5000", "5000", "5000", "999999999"]);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id in (14,15,16)")).rows[0].n, 3);

    // ledger: raw ids, before and after rows, mode-restricted file next to the market-bot files
    assert.match(result.ledgerFile, /runtime\/generated\/market-bot\/excluded-listings-.*\.jsonl$/);
    const lines = readFileSync(join(config.repoRoot, result.ledgerFile), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const prepared = lines.filter((line) => line.kind === "order" && line.phase === "prepared");
    const committed = lines.filter((line) => line.kind === "order" && line.phase === "committed");
    assert.equal(prepared.length, 3);
    assert.equal(committed.length, 3);
    assert.equal(prepared[0].orderId, "11");
    assert.equal(prepared[0].ownerId, "100");
    assert.equal(prepared[0].fee, "100");
    assert.equal(prepared[0].balanceBefore, "1000");
    assert.equal(prepared[0].before.order.expiration_time, "5000", "ledger rows are exact text, never JSON numbers");
    assert.equal(prepared[0].before.order.revision, "1");
    assert.equal(prepared[0].before.sellOrder.wear_normalized_price, "50");
    assert.equal(prepared[0].before.item.stack_size, "100");
    assert.equal(prepared[0].after, undefined, "the prepared line is written BEFORE the cancel, so it carries only the before state");
    const applied = lines.filter((line) => line.kind === "order" && line.phase === "applied");
    assert.equal(applied.length, 3);
    assert.equal(applied[0].balanceAfter, "1100");
    assert.equal(applied[0].after.order.expiration_time, "999999999");
    assert.equal(applied[0].after.fulfilled.completion_type, String(TEST_CODE));
    assert.equal(lines[0].kind, "run-start");
    assert.equal(lines.at(-1).kind, "run-end");
  });
});

test("apply twice: the second run finds nothing, takes no backup and credits nothing again", async (t) => {
  await withSweepDb(t, async ({ pool, ctx, events }) => {
    const first = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.equal(first.done, 3);
    const balances = (await pool.query("select solari_balance::text from dune.dune_exchange_users order by owner_id")).rows;
    const second = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.equal(second.status, "nothing");
    assert.equal(events.length, 1, "no second backup");
    assert.deepEqual((await pool.query("select solari_balance::text from dune.dune_exchange_users order by owner_id")).rows, balances);
    assert.equal((await callLog(pool)).length, 3);
  });
});

test("refusals write nothing and take no backup: phrase, stale plan, unverified cancel code, mock mode, job running, game not ready", async (t) => {
  await withSweepDb(t, async ({ pool, ctx, events }) => {
    const plan = await previewExcludedListings(ctx, {});
    const before = await snapshot(pool);
    const refuses = async (label, run, pattern, code) => {
      await assert.rejects(run, (error) => {
        assert.match(error.message, pattern, label);
        if (code) assert.equal(error.code, code, label);
        if (code) assert.ok([400, 409, 503].includes(error.statusCode), `${label}: refusal has an HTTP status`);
        return true;
      }, label);
      assert.deepEqual(await snapshot(pool), before, `${label}: nothing written`);
      assert.equal(events.length, 0, `${label}: no backup`);
    };

    await refuses("wrong phrase", () => applyExcludedListings(ctx, { confirmation: "cancel excluded listings", planHash: plan.planHash }, { actor: {} }), /confirmation/i, "bad-confirmation");
    await refuses("no plan hash", () => applyExcludedListings(ctx, { confirmation: SWEEP_CONFIRMATION_PHRASE }, { actor: {} }), /preview/i, "plan-changed");
    await refuses("wrong plan hash", () => apply(ctx, { planHash: "0".repeat(64) }), /changed|preview/i, "plan-changed");

    await refuses("cancel code unverified", () => apply({ ...ctx, deps: { ...ctx.deps, cancelCodeTable: {} } }, plan),
      /cancel code not verified for this game build/, "cancel-code-unverified");
    await refuses("mock mode", () => apply({ ...ctx, config: { ...ctx.config, mockMode: true } }, plan), /mock/i, "mock-mode");
    await refuses("job running", () => apply({ ...ctx, deps: { ...ctx.deps, scheduler: { isRunning: () => true, runExclusive: async () => { throw new Error("An exchange scheduled job is already in progress."); } } } }, plan),
      /already in progress/i);

    await pool.query("update dune.farm_state set ready = false"); // alive but not ready: starting
    const starting = await previewExcludedListings(ctx, {});
    assert.equal(starting.gameState.ready, false);
    await refuses("partition starting", () => apply(ctx, starting), /not ready|starting/i, "game-not-ready");
    await pool.query("update dune.farm_state set ready = true; update dune.world_partition set blocked = true");
    await refuses("partition blocked", async () => apply(ctx, await previewExcludedListings(ctx, {})), /blocked|not ready/i, "game-not-ready");
  });
});

test("a plan that changed after the preview is refused and nothing is written", async (t) => {
  await withSweepDb(t, async ({ pool, ctx, events }) => {
    const plan = await previewExcludedListings(ctx, {});
    await pool.query(`insert into dune.items values (1020, 5, 1, 'ProcessedIce', '{}');
      insert into dune.dune_exchange_orders (id, exchange_id, access_point_id, owner_id, is_npc_order, expiration_time, template_id, item_price, item_id)
        values (30, 77, 1, 100, false, 5000, 'ProcessedIce', 9, 1020);
      insert into dune.dune_exchange_sell_orders values (30, 1, 9);`);
    const before = await snapshot(pool);
    await assert.rejects(apply(ctx, plan), (error) => error.code === "plan-changed");
    assert.deepEqual(await snapshot(pool), before);
    assert.equal(events.length, 0);
  });
});

test("backup failure refuses before any write", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const plan = await previewExcludedListings(ctx, {});
    const before = await snapshot(pool);
    const failing = { ...ctx, deps: { ...ctx.deps, runDuneImpl: async () => { throw new Error("pg_dump exited 1"); } } };
    await assert.rejects(apply(failing, plan), (error) => error.code === "backup-failed" && /backup/i.test(error.message));
    assert.deepEqual(await snapshot(pool), before);
    assert.equal((await callLog(pool)).length, 0);
  });
});

test("the order count cap: above it the count must be typed again; a hard ceiling refuses outright", async (t) => {
  await withSweepDb(t, async ({ pool, ctx, events }) => {
    const low = { ...ctx, deps: { ...ctx.deps, maxOrders: 2 } };
    const plan = await previewExcludedListings(low, {});
    const before = await snapshot(pool);
    await assert.rejects(apply(low, plan), (error) => error.code === "count-not-typed" && /3/.test(error.message));
    await assert.rejects(apply(low, plan, { typedCount: "2" }), (error) => error.code === "count-not-typed");
    assert.deepEqual(await snapshot(pool), before);
    assert.equal(events.length, 0);
    const done = await apply(low, plan, { typedCount: "3" });
    assert.equal(done.done, 3);

    const tiny = { ...ctx, deps: { ...ctx.deps, maxOrders: 1, hardMaxOrders: 2 } };
    await pool.query(`insert into dune.items values (1030, 5, 1, 'ProcessedIce', '{}'), (1031, 5, 1, 'ProcessedIce', '{}'), (1032, 5, 1, 'ProcessedIce', '{}');
      insert into dune.dune_exchange_orders (id, exchange_id, access_point_id, owner_id, is_npc_order, expiration_time, template_id, item_price, item_id) values
        (31, 77, 1, 100, false, 5000, 'ProcessedIce', 9, 1030), (32, 77, 1, 100, false, 5000, 'ProcessedIce', 9, 1031), (33, 77, 1, 100, false, 5000, 'ProcessedIce', 9, 1032);
      insert into dune.dune_exchange_sell_orders values (31, 1, 9), (32, 1, 9), (33, 1, 9);`);
    const big = await previewExcludedListings(tiny, {});
    await assert.rejects(apply(tiny, big, { typedCount: "3" }), (error) => error.code === "too-many");
  });
});

test("fee unknown: apply is refused unless the operator cancels without a refund, then no solari is credited", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    for (const entries of [
      [{ label: "map Survival_1", raw: "2.0" }, { label: "map DeepDesert_1", raw: "5.0" }],
      [{ label: "map Survival_1", raw: "abc" }],
      [{ label: "map Survival_1", error: "usersettings failed" }],
      []
    ]) {
      const unknown = { ...ctx, deps: { ...ctx.deps, readFeeEntries: async () => entries } };
      const plan = await previewExcludedListings(unknown, {});
      assert.equal(plan.fee.status, "unknown", JSON.stringify(entries));
      assert.ok(plan.rows.every((row) => row.estimatedFee === null));
      const before = await snapshot(pool);
      await assert.rejects(apply(unknown, plan), (error) => error.code === "fee-unknown" && /refund/i.test(error.message));
      assert.deepEqual(await snapshot(pool), before);
    }
    const unknown = { ...ctx, deps: { ...ctx.deps, readFeeEntries: async () => [{ label: "map Survival_1", raw: "nope" }] } };
    const plan = await previewExcludedListings(unknown, { cancelWithoutFeeRefund: true });
    assert.ok(plan.rows.every((row) => row.status === "ready"));
    const result = await apply(unknown, plan, { cancelWithoutFeeRefund: true });
    assert.equal(result.done, 3);
    assert.equal(result.creditedSolari, "0");
    assert.deepEqual((await pool.query("select solari_balance::text from dune.dune_exchange_users order by owner_id")).rows.map((row) => row.solari_balance), ["1000", "5000", "9000000000000"]);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_fulfilled_orders where completion_type = $1", [TEST_CODE])).rows[0].n, 3);
  });
});

test("failure after the cancel (credit fails): that order is rolled back completely and the run stops", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    await pool.query(`create function dune.fail_credit() returns trigger language plpgsql as $$ begin raise exception 'credit refused'; end $$;
      create trigger fail_credit before update on dune.dune_exchange_users for each row when (old.owner_id = 100) execute function dune.fail_credit();`);
    const result = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.equal(result.status, "aborted");
    assert.deepEqual([result.done, result.failed, result.notAttempted], [0, 1, 2]);
    assert.match(result.rows[0].reason, /credit refused/);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_fulfilled_orders where completion_type = $1", [TEST_CODE])).rows[0].n, 0);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id in (11,12,13)")).rows[0].n, 3);
    assert.equal((await pool.query("select expiration_time::text as e from dune.dune_exchange_orders where id = 11")).rows[0].e, "5000");
    assert.equal((await pool.query("select solari_balance::text as b from dune.dune_exchange_users where owner_id = 100")).rows[0].b, "1000");
    assert.equal((await callLog(pool)).length, 0, "the cancel call was rolled back with the transaction");
  });
});

test("injected failure after the cancel, after the credit and just before commit: each rolls the order back; earlier orders stay done", async (t) => {
  for (const step of ["afterCancel", "afterCredit", "beforeCommit"]) {
    await withSweepDb(t, async ({ pool, ctx }) => {
      const faulty = { ...ctx, deps: { ...ctx.deps, faultInjection: async (name, info) => { if (name === step && info.orderId === "12") throw new Error(`injected ${step}`); } } };
      const result = await apply(faulty, await previewExcludedListings(faulty, {}));
      assert.equal(result.status, "aborted", step);
      assert.deepEqual([result.done, result.failed, result.notAttempted], [1, 1, 1], step);
      assert.match(result.rows[1].reason, new RegExp(`injected ${step}`));
      assert.deepEqual((await pool.query("select order_id::text from dune.dune_exchange_fulfilled_orders where completion_type = $1", [TEST_CODE])).rows.map((row) => row.order_id), ["11"], step);
      assert.equal((await pool.query("select solari_balance::text as b from dune.dune_exchange_users where owner_id = 200")).rows[0].b, "5000", step);
      assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id in (12, 13)")).rows[0].n, 2, step);
      // a re-run picks up exactly the rest
      const rerun = await apply(ctx, await previewExcludedListings(ctx, {}));
      assert.equal(rerun.done, 2, step);
      assert.equal((await pool.query("select solari_balance::text as b from dune.dune_exchange_users where owner_id = 200")).rows[0].b, "5224", step);
    });
  }
});

test("ledger write fails: the order is rolled back, the run stops, and nothing is credited", async (t) => {
  await withSweepDb(t, async ({ pool, ctx, config }) => {
    const brokenLedger = (cfg, now) => {
      const real = createFileLedger(cfg, now);
      return { ...real, append(entry) { if (entry.kind === "order" && entry.phase === "prepared") throw new Error("disk full"); return real.append(entry); } };
    };
    const broken = { ...ctx, deps: { ...ctx.deps, openLedger: brokenLedger } };
    const result = await apply(broken, await previewExcludedListings(broken, {}));
    assert.equal(result.status, "aborted");
    assert.deepEqual([result.done, result.failed, result.notAttempted], [0, 1, 2]);
    assert.match(result.rows[0].reason, /disk full|ledger/i);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_fulfilled_orders where completion_type = $1", [TEST_CODE])).rows[0].n, 0);
    assert.equal((await pool.query("select solari_balance::text as b from dune.dune_exchange_users where owner_id = 100")).rows[0].b, "1000");
    assert.ok(existsSync(join(config.repoRoot, "runtime/generated/market-bot")));
  });
});

test("a ledger that cannot be created refuses before the backup and any write", async (t) => {
  await withSweepDb(t, async ({ pool, ctx, events }) => {
    const plan = await previewExcludedListings(ctx, {});
    const before = await snapshot(pool);
    const noLedger = { ...ctx, deps: { ...ctx.deps, openLedger: () => { throw new Error("read-only file system"); } } };
    await assert.rejects(apply(noLedger, plan), (error) => error.code === "ledger-unavailable");
    assert.deepEqual(await snapshot(pool), before);
    assert.equal(events.length, 0);
  });
});

test("a concurrent buyer holding the order lock: that order is skipped untouched, the rest are done, and a re-run finishes it", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const plan = await previewExcludedListings(ctx, {});
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select id from dune.dune_exchange_orders where id = 12 for update");
      const result = await apply(ctx, plan);
      assert.equal(result.status, "partial");
      assert.deepEqual([result.done, result.skipped, result.failed], [2, 1, 0]);
      assert.match(result.rows[1].reason, /locked|busy|another/i);
      assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id = 12")).rows[0].n, 1);
      assert.equal((await pool.query("select solari_balance::text as b from dune.dune_exchange_users where owner_id = 200")).rows[0].b, "5200", "only the solari coin order's fee was credited");
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    const rerun = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.equal(rerun.done, 1);
    assert.equal((await pool.query("select solari_balance::text as b from dune.dune_exchange_users where owner_id = 200")).rows[0].b, "5224");
  });
});

test("an order that changed between the preview and the lock (partly sold) is skipped with nothing written for it", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const sold = { ...ctx, deps: { ...ctx.deps, faultInjection: async (name, info) => {
      if (name === "beforeLock" && info.orderId === "11") await pool.query("update dune.items set stack_size = 90 where id = 1001");
    } } };
    const result = await apply(sold, await previewExcludedListings(sold, {}));
    assert.equal(result.status, "partial");
    assert.deepEqual([result.done, result.skipped], [2, 1]);
    assert.match(result.rows[0].reason, /changed/i);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id = 11")).rows[0].n, 1);
    assert.equal((await pool.query("select solari_balance::text as b from dune.dune_exchange_users where owner_id = 100")).rows[0].b, "1000");
  });
});

test("NPC rows and other templates can never be swept: rows that differ from a valid plan row ONLY in is_npc_order or template", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const { sweepOneOrder } = excludedListingsInternals;
    const before = await snapshot(pool);
    const run = (row) => sweepOneOrder(ctx, row, { code: TEST_CODE, refund: false, templateIds: ["ProcessedIce", "SolarisCoin"], ledger: { append() {} } });
    // every other field equals the stored row, so only the NPC flag (order 15) or the template (14: water, 16: Glacial Ice) can stop it
    const npc = await run({ orderId: "15", ownerId: "300", templateId: "ProcessedIce", itemId: "1005", itemPrice: "10", initialStack: "500", remainingStack: "500", expirationTime: "5000", exchangeId: "77", fee: "0", revision: "1" });
    assert.equal(npc.outcome, "skipped");
    assert.match(npc.reason, /not a player listing/);
    for (const [orderId, ownerId, templateId, itemId, price, stack] of [["14", "100", "WaterBottle", "1004", "70", "5"], ["16", "100", "GlacialIce", "1006", "20", "9"]]) {
      const other = await run({ orderId, ownerId, templateId, itemId, itemPrice: price, initialStack: stack, remainingStack: stack, expirationTime: "5000", exchangeId: "77", fee: "0", revision: "1" });
      assert.equal(other.outcome, "skipped", templateId);
      assert.match(other.reason, /not on the exclusion list/, templateId);
    }
    for (const orderId of ["17", "18", "999"]) {
      const gone = await run({ orderId, ownerId: "100", templateId: "ProcessedIce", itemId: "1005", itemPrice: "10", initialStack: "500", remainingStack: "500", expirationTime: "5000", exchangeId: "77", fee: "0", revision: "1" });
      assert.equal(gone.outcome, "skipped", `order ${orderId}`);
    }
    assert.deepEqual(await snapshot(pool), before);
    assert.equal((await callLog(pool)).length, 0, "the game's cancel was never called for any of them");
  });
});

test("a seller payment entry (no sell order row) for an excluded item is never selected", async (t) => {
  await withSweepDb(t, async ({ ctx }) => {
    const plan = await previewExcludedListings(ctx, {});
    assert.equal(plan.rows.length, 3, "orders 11, 12 and 13 only: the payment entry (17) has no sell order row");
  });
});

test("the ledger folder is created restricted and holds only ledger files", async (t) => {
  await withSweepDb(t, async ({ ctx, config }) => {
    const result = await apply(ctx, await previewExcludedListings(ctx, {}));
    const folder = join(config.repoRoot, "runtime/generated/market-bot");
    assert.deepEqual(readdirSync(folder).filter((name) => name.startsWith("excluded-listings-")).length, 1);
    assert.ok(result.ledgerFile.endsWith(".jsonl"));
    if (process.platform !== "win32") {
      assert.equal(statSync(folder).mode & 0o777, 0o700, "the folder is private to the Console user");
      assert.equal(statSync(join(config.repoRoot, result.ledgerFile)).mode & 0o777, 0o600, "the ledger file is private to the Console user");
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Review round 1 (independent review of the first head): the game's own locking is NOT known, so
// the Console locks the whole listing itself and checks the game's result against what it saw
// before, and does not trust a stand-in that happens to agree with its own assumptions.
// ---------------------------------------------------------------------------------------------

const within = (ms, promise, label) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${label}: still waiting after ${ms} ms`)), ms))]);

async function replaceCancel(pool, body) {
  await pool.query(`create or replace function dune.dune_exchange_cancel_order(in_order_id bigint, in_purge_time bigint, in_completion_type integer)
    returns void language plpgsql as $$ begin ${body} end $$;`);
}

const STANDARD_CANCEL = `
  insert into dune.exchange_call_log (fn, order_id, purge_time, completion_type) values ('cancel', in_order_id, in_purge_time, in_completion_type);
  delete from dune.dune_exchange_sell_orders where order_id = in_order_id;
  insert into dune.dune_exchange_fulfilled_orders (order_id, completion_type, stack_size)
    select o.id, in_completion_type, (select stack_size from dune.items where id = o.item_id) from dune.dune_exchange_orders o where o.id = in_order_id;
  update dune.dune_exchange_orders set expiration_time = in_purge_time where id = in_order_id;`;

test("a game cancel that leaves TWO fulfilled rows for the order is rolled back (the stand-in does not agree with the Console's assumption)", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, `${STANDARD_CANCEL}
      insert into dune.dune_exchange_fulfilled_orders (order_id, completion_type, stack_size) values (in_order_id, in_completion_type, 1);`);
    const result = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.equal(result.status, "aborted");
    assert.deepEqual([result.done, result.failed, result.notAttempted], [0, 1, 2]);
    assert.match(result.rows[0].reason, /exactly one|fulfilled/i);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_fulfilled_orders where completion_type = $1", [TEST_CODE])).rows[0].n, 0);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id = 11")).rows[0].n, 1);
    assert.equal((await pool.query("select solari_balance::text as b from dune.dune_exchange_users where owner_id = 100")).rows[0].b, "1000");
  });
});

test("a game cancel that changes the item stack is rolled back", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, `${STANDARD_CANCEL}
      update dune.items set stack_size = stack_size - 1 where id = (select item_id from dune.dune_exchange_orders where id = in_order_id);`);
    const result = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.equal(result.status, "aborted");
    assert.deepEqual([result.done, result.failed], [0, 1]);
    assert.match(result.rows[0].reason, /stack/i);
    assert.equal((await pool.query("select stack_size::text as s from dune.items where id = 1001")).rows[0].s, "100");
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_fulfilled_orders where completion_type = $1", [TEST_CODE])).rows[0].n, 0);
  });
});

test("the whole listing is locked, not only the order row: a lock on the item or on the sell order row makes the order busy and skipped", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const plan = await previewExcludedListings(ctx, {});
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select id from dune.items where id = 1002 for update");            // order 12's item
      await holder.query("select order_id from dune.dune_exchange_sell_orders where order_id = 13 for update"); // order 13's sell row
      const result = await within(8000, apply(ctx, plan), "apply with the item and sell order rows locked");
      assert.deepEqual([result.done, result.skipped, result.failed], [1, 2, 0]);
      assert.deepEqual(result.rows.map((row) => row.outcome), ["done", "skipped", "skipped"]);
      assert.match(result.rows[1].reason, /busy|locked|another/i);
      assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id in (12, 13)")).rows[0].n, 2);
      assert.equal((await pool.query("select solari_balance::text as b from dune.dune_exchange_users where owner_id = 200")).rows[0].b, "5000");
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });
});

test("the order revision changed after the preview: that order is skipped", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const bumped = { ...ctx, deps: { ...ctx.deps, faultInjection: async (name, info) => {
      if (name === "beforeLock" && info.orderId === "11") await pool.query("update dune.dune_exchange_orders set revision = revision + 1 where id = 11");
    } } };
    const result = await apply(bumped, await previewExcludedListings(bumped, {}));
    assert.deepEqual([result.done, result.skipped], [2, 1]);
    assert.match(result.rows[0].reason, /revision|changed/i);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id = 11")).rows[0].n, 1);
  });
});

test("a lock the sweep cannot get in time (a wallet held by another transaction) skips that order and continues; it never waits forever", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const plan = await previewExcludedListings(ctx, {});
    const quick = { ...ctx, deps: { ...ctx.deps, lockTimeoutMs: 300 } };
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select owner_id from dune.dune_exchange_users where owner_id = 200 for update");
      const startedAt = Date.now();
      const result = await within(8000, apply(quick, plan), "apply with a wallet held");
      assert.ok(Date.now() - startedAt < 7000);
      assert.deepEqual(result.rows.map((row) => row.outcome), ["done", "skipped", "skipped"], "orders 12 and 13 share the held wallet");
      assert.match(result.rows[1].reason, /time|lock/i);
      assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_fulfilled_orders where completion_type = $1", [TEST_CODE])).rows[0].n, 1, "the timed-out orders were rolled back whole");
      assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id in (12, 13)")).rows[0].n, 2);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });
});

test("a second sweep is refused while one runs, even when it does not share this process's lock (a second Console or a CLI)", async (t) => {
  await withSweepDb(t, async ({ pool, ctx, events }) => {
    const plan = await previewExcludedListings(ctx, {});
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let entered;
    const inBackup = new Promise((resolve) => { entered = resolve; });
    const slow = { ...ctx, deps: { ...ctx.deps, runDuneImpl: async (_c, args, options) => { entered(); await gate; events.push({ kind: "backup", args, env: options?.env }); return { stdout: "Backup created: slow.backup\n" }; } } };
    const first = apply(slow, plan);
    await inBackup;
    const second = { ...ctx, deps: { ...ctx.deps, scheduler: { isRunning: () => false, runExclusive: async (_label, fn) => fn() } } };
    await assert.rejects(apply(second, plan), (error) => error.code === "sweep-running" && error.statusCode === 409 && /already running|another/i.test(error.message));
    assert.equal(events.length, 0, "the refused sweep took no backup");
    release();
    const result = await first;
    assert.equal(result.done, 3);
    // once the first is finished the guard is gone
    const again = await apply(second, await previewExcludedListings(second, {}));
    assert.equal(again.status, "nothing");
  });
});

test("a failure while committing is recorded as UNKNOWN (the commit may or may not have happened), never as failed", async (t) => {
  await withSweepDb(t, async ({ pool, ctx, config }) => {
    await pool.query(`create function dune.fail_at_commit() returns trigger language plpgsql as $$ begin raise exception 'commit refused'; end $$;
      create constraint trigger fail_at_commit after insert on dune.dune_exchange_fulfilled_orders deferrable initially deferred
        for each row when (new.order_id = 12) execute function dune.fail_at_commit();`);
    const result = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.equal(result.status, "aborted");
    assert.equal(result.rows[1].outcome, "unknown");
    assert.match(result.rows[1].reason, /check|unknown|may/i);
    assert.equal(result.unknown, 1);
    assert.equal(result.notAttempted, 1);
    const lines = readFileSync(join(config.repoRoot, result.ledgerFile), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const phases = lines.filter((line) => line.kind === "order" && line.orderId === "12").map((line) => line.phase);
    assert.ok(phases.includes("prepared"));
    assert.ok(phases.includes("unknown"), JSON.stringify(phases));
    assert.ok(!phases.includes("failed"), "a commit-time error is never written as failed");
    assert.equal(lines.at(-1).kind, "run-end");
  });
});

test("the prepared ledger line is written, and flushed to disk, BEFORE the game's cancel runs", async (t) => {
  await withSweepDb(t, async ({ ctx }) => {
    const sequence = [];
    const flushes = [];
    const watching = (cfg, now) => {
      const real = createFileLedger(cfg, now, { fsyncImpl: (fd) => { flushes.push(fd); sequence.push("flush"); } });
      return { ...real, append(entry) {
        if (entry.kind === "order") sequence.push(entry.phase);
        return real.append(entry);
      } };
    };
    const watched = { ...ctx, deps: { ...ctx.deps, openLedger: watching, faultInjection: async (name, info) => { if (info.orderId === "11") sequence.push(name); } } };
    await apply(watched, await previewExcludedListings(watched, {}));
    const from = sequence.indexOf("prepared");
    assert.ok(from >= 0, "a prepared line was written");
    assert.deepEqual(sequence.slice(from, from + 4), ["prepared", "flush", "beforeCancel", "afterCancel"], "prepared, flushed to disk, then the cancel");
    assert.ok(flushes.length >= 3, "the order lines are flushed");
    // the file ledger really calls its flush function once per append
    const dir = mkdtempSync(join(tmpdir(), "ledger-flush-"));
    try {
      const flushed = [];
      const ledger = createFileLedger({ repoRoot: dir }, () => 1, { fsyncImpl: (fd) => flushed.push(fd) });
      ledger.append({ kind: "x" });
      ledger.append({ kind: "y" });
      ledger.close();
      assert.equal(flushed.length, 2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

test("the ledger records who ran the sweep (user id, name, tier) and never the login session id", async (t) => {
  await withSweepDb(t, async ({ ctx, config }) => {
    const plan = await previewExcludedListings(ctx, {});
    const actor = { type: "session", userId: "u-42", username: "operator", tier: "admin", id: "SESSION-ID-SECRET-123", sessionId: "SESSION-ID-SECRET-123", csrf: "CSRF-SECRET" };
    const result = await applyExcludedListings(ctx, body(plan), { actor });
    const text = readFileSync(join(config.repoRoot, result.ledgerFile), "utf8");
    assert.doesNotMatch(text, /SESSION-ID-SECRET|CSRF-SECRET/);
    const start = JSON.parse(text.split("\n")[0]);
    assert.deepEqual(start.actor, { type: "session", userId: "u-42", username: "operator", tier: "admin" });
  });
});

test("an apply that cannot start (ledger, backup) never leaves the run lock or the guard held", async (t) => {
  await withSweepDb(t, async ({ ctx }) => {
    const plan = await previewExcludedListings(ctx, {});
    const failing = { ...ctx, deps: { ...ctx.deps, runDuneImpl: async () => { throw new Error("pg_dump exited 1"); } } };
    await assert.rejects(apply(failing, plan), (error) => error.code === "backup-failed");
    const ok = await apply(ctx, plan);
    assert.equal(ok.done, 3, "the guard from the refused run was released");
  });
});

test("the 'too many' refusal does not point at an exchange picker the screen does not have", async (t) => {
  await withSweepDb(t, async ({ ctx }) => {
    const tiny = { ...ctx, deps: { ...ctx.deps, maxOrders: 1, hardMaxOrders: 2 } };
    const plan = await previewExcludedListings(tiny, {});
    await assert.rejects(apply(tiny, plan, { typedCount: "3" }), (error) => error.code === "too-many" && !/narrow it to one exchange/i.test(error.message) && /nothing was changed/i.test(error.message));
  });
});

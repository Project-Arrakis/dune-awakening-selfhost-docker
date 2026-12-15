// Excluded listings sweep (#1651), third round: what else the game's cancel may write (M3), a wallet with no
// balance (L1), the preview's fee cache and Refresh (L2), and why a guard was lost (L9). Real PostgreSQL, the stand-in
// game functions of the shared fixture.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { previewExcludedListings } from "../src/services/excludedListings.js";
import { STANDARD_CANCEL, TEST_CODE, apply, replaceCancel, withSweepDb } from "../test-support/excludedListingsFixture.js";

const RUN_GUARD_KEY = 1651102401;
const fulfilledCount = async (pool) => (await pool.query("select count(*)::int as n from dune.dune_exchange_fulfilled_orders where completion_type = $1", [TEST_CODE])).rows[0].n;
const balanceOf = async (pool, owner) => (await pool.query("select solari_balance::text as b from dune.dune_exchange_users where owner_id = $1", [owner])).rows[0]?.b;

// ---------------------------------------------------------------------------------------------
// M3: a cancel may write nothing in the exchange tables beyond the order's own completion
// ---------------------------------------------------------------------------------------------

test("M3: a cancel that pays the seller through a NEW order row and a completed row pointing back at the order is rolled back (a second credit)", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, `${STANDARD_CANCEL}
      insert into dune.dune_exchange_orders (id, exchange_id, access_point_id, owner_id, is_npc_order, expiration_time, template_id, item_price, item_id)
        select in_order_id + 1000, o.exchange_id, o.access_point_id, o.owner_id, false, 999999999, 'Solari', 5, null from dune.dune_exchange_orders o where o.id = in_order_id;
      insert into dune.dune_exchange_fulfilled_orders (order_id, completion_type, stack_size, source_order_id, original_order_id) values (in_order_id + 1000, 1, 5, in_order_id, in_order_id);`);
    const result = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.equal(result.status, "aborted");
    assert.deepEqual([result.done, result.failed, result.notAttempted], [0, 1, 2]);
    assert.match(result.rows[0].reason, /dune_exchange_orders|other rows|beyond/i);
    assert.equal(await balanceOf(pool, 100), "1000");
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_orders where id > 1000")).rows[0].n, 0, "the payment row was rolled back");
    assert.equal(await fulfilledCount(pool), 0);
  });
});

test("M3: a cancel that writes another item row, or any other exchange table, is rolled back; the order's own item may be written", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, `${STANDARD_CANCEL}
      update dune.items set inventory_id = 9 where id = (select item_id from dune.dune_exchange_orders where id = in_order_id);`);
    const own = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.equal(own.done, 3, "moving the order's own item is allowed");
  });
  await withSweepDb(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, `${STANDARD_CANCEL}
      update dune.items set inventory_id = 9 where id = 1004;`);
    const other = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.deepEqual([other.done, other.failed], [0, 1]);
    assert.match(other.rows[0].reason, /items|other rows|beyond/i);
    assert.equal((await pool.query("select inventory_id::text as i from dune.items where id = 1004")).rows[0].i, "5");
  });
  await withSweepDb(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, `${STANDARD_CANCEL}
      update dune.dune_exchange_orders set item_price = item_price + 1 where id = 14;`);
    const result = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.deepEqual([result.done, result.failed], [0, 1]);
    assert.match(result.rows[0].reason, /dune_exchange_orders|other rows|beyond/i);
    assert.equal((await pool.query("select item_price::text as p from dune.dune_exchange_orders where id = 14")).rows[0].p, "70", "the seller's other listing is as it was");
  });
});

test("M3: a change to ANOTHER seller's listing by someone else while the sweep runs is not the cancel's doing (only the seller's own rows are compared)", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const busy = { ...ctx, deps: { ...ctx.deps, faultInjection: async (name, info) => {
      if (name === "afterCancel" && info.orderId === "11") await pool.query("update dune.dune_exchange_orders set item_price = item_price + 1 where id = 15");
    } } };
    const result = await apply(busy, await previewExcludedListings(busy, {}));
    assert.equal(result.done, 3);
  });
});

test("F1 (round four): inserts, a purge and a purchase by OTHER transactions in the middle of a cancel are not the cancel's doing: the order still succeeds", async (t) => {
  const extra = `
    insert into dune.dune_exchange_orders (id, exchange_id, access_point_id, owner_id, is_npc_order, expiration_time, template_id, item_price, item_id) values
      (30, 77, 1, 300, false, 1, 'WaterBottle', 5, null), (31, 77, 1, 300, false, 5000, 'WaterBottle', 6, null);
    insert into dune.dune_exchange_sell_orders values (31, 3, 6);`;
  await withSweepDb(t, async ({ pool, ctx }) => {
    const busy = { ...ctx, deps: { ...ctx.deps, faultInjection: async (name, info) => {
      if (name !== "afterCancel" || info.orderId !== "11") return;
      // each statement commits on its own connection while the order's transaction is open
      await pool.query("insert into dune.dune_exchange_orders (id, exchange_id, access_point_id, owner_id, is_npc_order, expiration_time, template_id, item_price) values (40, 77, 1, 400, false, 9000, 'WaterBottle', 7)");
      await pool.query("delete from dune.dune_exchange_orders where id = 30");
      await pool.query("delete from dune.dune_exchange_sell_orders where order_id = 31; insert into dune.dune_exchange_fulfilled_orders (order_id, completion_type, stack_size) values (31, 1, 3); update dune.dune_exchange_users set solari_balance = solari_balance + 18 where owner_id = 300");
    } } };
    const result = await apply(busy, await previewExcludedListings(busy, {}));
    assert.deepEqual(result.rows.map((row) => row.outcome), ["done", "done", "done"], JSON.stringify(result.rows.map((row) => row.reason)));
  }, { extra });
});

test("F1 (round four): a cancel that pays ANOTHER wallet, or writes a completed row for another order, is rolled back", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, `${STANDARD_CANCEL}
      update dune.dune_exchange_users set solari_balance = solari_balance + 1 where owner_id = 300;`);
    const result = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.deepEqual([result.done, result.failed], [0, 1]);
    assert.match(result.rows[0].reason, /dune_exchange_users|other rows|beyond/i);
    assert.equal(await balanceOf(pool, 300), "9000000000000");
  });
  await withSweepDb(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, `${STANDARD_CANCEL}
      insert into dune.dune_exchange_fulfilled_orders (order_id, completion_type, stack_size, source_order_id) values (14, 1, 1, in_order_id);`);
    const result = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.deepEqual([result.done, result.failed], [0, 1]);
    assert.match(result.rows[0].reason, /dune_exchange_fulfilled_orders|other rows|beyond/i);
  });
});

// ---------------------------------------------------------------------------------------------
// L1: a wallet with no balance value
// ---------------------------------------------------------------------------------------------

test("L1: a seller whose wallet balance is NULL is skipped when a fee would be credited (NULL + fee stays NULL and would report done)", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    await pool.query("alter table dune.dune_exchange_users alter column solari_balance drop not null");
    await pool.query("update dune.dune_exchange_users set solari_balance = null where owner_id = 100");
    const result = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.equal(result.rows[0].outcome, "skipped");
    assert.match(result.rows[0].reason, /balance/i);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id = 11")).rows[0].n, 1, "nothing was written for it");
    assert.deepEqual(result.rows.slice(1).map((row) => row.outcome), ["done", "done"]);
  });
});

// ---------------------------------------------------------------------------------------------
// L2: the fee cache and Refresh
// ---------------------------------------------------------------------------------------------

test("L2: an explicit Refresh bypasses and clears the fee cache, and the cache is keyed on the partition set too", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    let reads = 0;
    const counted = { ...ctx, deps: { ...ctx.deps, feeCache: new Map(), readFeeEntries: async () => { reads += 1; return [{ label: "map Survival_1", raw: "2.0" }]; } } };
    await previewExcludedListings(counted, { cacheFee: true });
    await previewExcludedListings(counted, { cacheFee: true });
    assert.equal(reads, 1);
    await previewExcludedListings(counted, { cacheFee: true, refresh: true });
    assert.equal(reads, 2, "Refresh reads the fee again");
    await previewExcludedListings(counted, { cacheFee: true });
    assert.equal(reads, 2, "and the fresh read is the one kept");
    await pool.query("insert into dune.world_partition values (2, 'Survival_1', 1, 'two', 'srv2', false); insert into dune.farm_state values ('srv2', true, true)");
    await previewExcludedListings(counted, { cacheFee: true });
    assert.equal(reads, 3, "a changed set of partitions is another cache entry");
  });
});

// ---------------------------------------------------------------------------------------------
// L9: why the guard was lost
// ---------------------------------------------------------------------------------------------

test("L9: the ledger line and the warning say why the guard was lost", async (t) => {
  await withSweepDb(t, async ({ pool, ctx, config }) => {
    const hooked = { ...ctx, deps: { ...ctx.deps, faultInjection: async (name, info) => {
      if (name !== "beforeLock" || info.orderId !== "11") return;
      const found = await pool.query("select pid from pg_locks where locktype = 'advisory' and objid = $1 and granted and database = (select oid from pg_database where datname = current_database())", [RUN_GUARD_KEY]);
      await pool.query("select pg_terminate_backend($1)", [found.rows[0].pid]);
    } } };
    const result = await apply(hooked, await previewExcludedListings(hooked, {}));
    const warning = result.warnings.find((text) => /guard lost/i.test(text));
    assert.match(warning, /Reason: .{5,}/, "the warning carries the reason");
    const lines = readFileSync(join(config.repoRoot, result.ledgerFile), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const lost = lines.find((line) => line.kind === "guard");
    assert.equal(lost.status, "lost");
    assert.match(lost.reason, /.{5,}/, "the ledger line carries the reason");
  });
});

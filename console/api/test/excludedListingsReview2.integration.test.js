// Excluded listings sweep (#1651), second review round: the seller's wallet around the game's cancel (F1),
// the run guard that must not discard a finished run (F2), a timeout that is not a failure (F3), a plan hash
// that does not break on unrelated changes (F5) and the preview's cost (F8). Real PostgreSQL, the stand-in
// game functions of the shared fixture.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { previewExcludedListings } from "../src/services/excludedListings.js";
import { STANDARD_CANCEL, TEST_CODE, apply, body, replaceCancel, withSweepDb } from "../test-support/excludedListingsFixture.js";

const RUN_GUARD_KEY = 1651102401;
const fulfilledCount = async (pool) => (await pool.query("select count(*)::int as n from dune.dune_exchange_fulfilled_orders where completion_type = $1", [TEST_CODE])).rows[0].n;
const balanceOf = async (pool, owner) => (await pool.query("select solari_balance::text as b from dune.dune_exchange_users where owner_id = $1", [owner])).rows[0]?.b;

// A seller with no exchange wallet at all, and a partly sold listing of Processed Ice.
const EXTRA = `
  insert into dune.items values (1009, 5, 6, 'ProcessedIce', '{}'), (1010, 5, 2, 'ProcessedIce', '{}');
  insert into dune.dune_exchange_orders (id, exchange_id, access_point_id, owner_id, is_npc_order, expiration_time, template_id, item_price, item_id) values
    (19, 77, 1, 400, false, 5000, 'ProcessedIce', 10, 1009),
    (20, 77, 1, 100, false, 5000, 'ProcessedIce', 10, 1010);
  insert into dune.dune_exchange_sell_orders values (19, 6, 10), (20, 4, 10);
`;
const withExtra = (t, run) => withSweepDb(t, run, { extra: EXTRA });

// ---------------------------------------------------------------------------------------------
// F1: the seller's wallet is locked and compared around the cancel, in both modes
// ---------------------------------------------------------------------------------------------

test("F1: a game cancel that CREDITS the seller's wallet is rolled back (the Console would credit the fee on top)", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, `${STANDARD_CANCEL}
      update dune.dune_exchange_users set solari_balance = solari_balance + 5 where owner_id = (select owner_id from dune.dune_exchange_orders where id = in_order_id);`);
    const result = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.equal(result.status, "aborted");
    assert.deepEqual([result.done, result.failed, result.notAttempted], [0, 1, 2]);
    assert.match(result.rows[0].reason, /wallet changed by the cancel/i);
    assert.equal(await balanceOf(pool, 100), "1000", "the credit and the fee were rolled back");
    assert.equal(await fulfilledCount(pool), 0);
  });
});

test("F1: a game cancel that DEBITS the seller's wallet is rolled back", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, `${STANDARD_CANCEL}
      update dune.dune_exchange_users set solari_balance = solari_balance - 1 where owner_id = (select owner_id from dune.dune_exchange_orders where id = in_order_id);`);
    const result = await apply(ctx, await previewExcludedListings(ctx, {}));
    assert.deepEqual([result.done, result.failed], [0, 1]);
    assert.match(result.rows[0].reason, /wallet changed by the cancel/i);
    assert.equal(await balanceOf(pool, 100), "1000");
  });
});

test("F1: with 'cancel without fee refund' the wallet is still compared: a credit by the cancel is rolled back", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, `${STANDARD_CANCEL}
      update dune.dune_exchange_users set solari_balance = solari_balance + 5 where owner_id = (select owner_id from dune.dune_exchange_orders where id = in_order_id);`);
    const plan = await previewExcludedListings(ctx, { cancelWithoutFeeRefund: true });
    const result = await apply(ctx, plan, { cancelWithoutFeeRefund: true });
    assert.deepEqual([result.done, result.failed], [0, 1]);
    assert.match(result.rows[0].reason, /wallet changed by the cancel/i);
    assert.equal(await balanceOf(pool, 100), "1000");
    assert.equal(await fulfilledCount(pool), 0);
  });
});

test("F1: with 'cancel without fee refund' a wallet the cancel brings into being (the seller had none) is rolled back", async (t) => {
  await withExtra(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, `${STANDARD_CANCEL}
      insert into dune.dune_exchange_users (owner_id, solari_balance) select owner_id, 5 from dune.dune_exchange_orders where id = in_order_id and owner_id = 400 on conflict do nothing;`);
    const plan = await previewExcludedListings(ctx, { cancelWithoutFeeRefund: true });
    const result = await apply(ctx, plan, { cancelWithoutFeeRefund: true });
    const row = result.rows.find((entry) => entry.orderNumber === "19");
    assert.equal(row.outcome, "failed");
    assert.match(row.reason, /wallet changed by the cancel/i);
    assert.equal(await balanceOf(pool, 400), undefined, "no wallet was left behind");
  });
});

test("F1: with 'cancel without fee refund' the seller's wallet row is locked too: a wallet held elsewhere skips the order", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const plan = await previewExcludedListings(ctx, { cancelWithoutFeeRefund: true });
    const quick = { ...ctx, deps: { ...ctx.deps, lockTimeoutMs: 300 } };
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select owner_id from dune.dune_exchange_users where owner_id = 200 for update");
      const result = await apply(quick, plan, { cancelWithoutFeeRefund: true });
      assert.deepEqual(result.rows.map((row) => row.outcome), ["done", "skipped", "skipped"], "orders 12 and 13 belong to the held wallet");
      assert.match(result.rows[1].reason, /time|lock/i);
      assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id in (12, 13)")).rows[0].n, 2);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });
});

test("F1: the ledger's prepared line carries the wallet balance in both modes", async (t) => {
  await withSweepDb(t, async ({ ctx, config }) => {
    const result = await apply(ctx, await previewExcludedListings(ctx, { cancelWithoutFeeRefund: true }), { cancelWithoutFeeRefund: true });
    const lines = readFileSync(join(config.repoRoot, result.ledgerFile), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const prepared = lines.find((line) => line.kind === "order" && line.phase === "prepared" && line.orderId === "11");
    assert.equal(prepared.balanceBefore, "1000", "read under the wallet lock even when no fee is refunded");
  });
});

// ---------------------------------------------------------------------------------------------
// F2: the run guard
// ---------------------------------------------------------------------------------------------

async function terminateGuard(pool) {
  const found = await pool.query("select pid from pg_locks where locktype = 'advisory' and objid = $1 and granted and database = (select oid from pg_database where datname = current_database())", [RUN_GUARD_KEY]);
  assert.equal(found.rows.length, 1, "the run guard is held by one backend");
  await pool.query("select pg_terminate_backend($1)", [found.rows[0].pid]);
}

test("F2: the guard's backend dies in the middle of the run: the run stops before the next order and its result is NOT thrown away", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const hooked = { ...ctx, deps: { ...ctx.deps, faultInjection: async (name, info) => { if (name === "beforeLock" && info.orderId === "11") await terminateGuard(pool); } } };
    const result = await apply(hooked, await previewExcludedListings(hooked, {}));
    assert.equal(result.done, 1, "the order in flight finished on its own connection");
    assert.deepEqual(result.rows.map((row) => row.outcome), ["done", "not-attempted", "not-attempted"]);
    assert.match(result.rows[1].reason, /guard/i);
    assert.equal(result.status, "aborted");
    assert.ok(result.warnings.some((text) => /guard lost during the run; a second sweep could have started/i.test(text)), JSON.stringify(result.warnings));
    assert.equal(await fulfilledCount(pool), 1);
  });
});

test("F2: the guard dies on the last order: all orders are done and reported, the lost guard is only a warning", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const hooked = { ...ctx, deps: { ...ctx.deps, faultInjection: async (name, info) => { if (name === "beforeCommit" && info.orderId === "13") await terminateGuard(pool); } } };
    const result = await apply(hooked, await previewExcludedListings(hooked, {}));
    assert.equal(result.done, 3);
    assert.equal(result.status, "done");
    assert.ok(result.warnings.some((text) => /guard lost/i.test(text)), JSON.stringify(result.warnings));
    assert.equal(await fulfilledCount(pool), 3);
  });
});

test("F2: a guard lost during the backup stops the run before the first order", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const hooked = { ...ctx, deps: { ...ctx.deps, runDuneImpl: async () => { await terminateGuard(pool); return { stdout: "Backup created: guard-test.backup\n" }; } } };
    const result = await apply(hooked, await previewExcludedListings(hooked, {}));
    assert.equal(result.done, 0);
    assert.deepEqual(result.rows.map((row) => row.outcome), ["not-attempted", "not-attempted", "not-attempted"]);
    assert.match(result.rows[0].reason, /guard/i);
    assert.equal(result.backup.taken, true);
    assert.equal(await fulfilledCount(pool), 0);
  });
});

// ---------------------------------------------------------------------------------------------
// F3: a client-side query timeout is a timeout, not a failure
// ---------------------------------------------------------------------------------------------

test("F3: a 'Query read timeout' during an order rolls that order back whole and skips it, like the server-side timeouts", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const hooked = { ...ctx, deps: { ...ctx.deps, faultInjection: async (name, info) => { if (name === "afterCancel" && info.orderId === "12") throw new Error("Query read timeout"); } } };
    const result = await apply(hooked, await previewExcludedListings(hooked, {}));
    assert.deepEqual(result.rows.map((row) => row.outcome), ["done", "skipped", "done"]);
    assert.match(result.rows[1].reason, /timed out/i);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id = 12")).rows[0].n, 1, "order 12 was rolled back whole");
    assert.equal(await balanceOf(pool, 200), "5200", "only order 13's refund (200) was credited; order 12 left no trace");
  });
});

// ---------------------------------------------------------------------------------------------
// F5: the plan hash covers the ready rows in full and only the ids of refused rows
// ---------------------------------------------------------------------------------------------

test("F5: a refused listing that changes after the preview (a partly sold row sells one more unit) does not invalidate the plan", async (t) => {
  await withExtra(t, async ({ pool, ctx }) => {
    const plan = await previewExcludedListings(ctx, {});
    assert.equal(plan.rows.find((row) => row.orderNumber === "20").status, "refused");
    await pool.query("update dune.items set stack_size = 1 where id = 1010");
    const result = await apply(ctx, plan);
    assert.equal(result.done, 3, "orders 11, 12 and 13 are done (19 has no wallet, 20 is partly sold: both refused)");
    assert.equal(await fulfilledCount(pool), 3);
  });
});

test("F5: a ready listing that changes after the preview still invalidates the plan", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const plan = await previewExcludedListings(ctx, {});
    await pool.query("update dune.dune_exchange_orders set item_price = 51 where id = 11");
    await assert.rejects(apply(ctx, plan), (error) => error.code === "plan-changed");
    assert.equal(await fulfilledCount(pool), 0);
  });
});

test("F5: a fee that cannot be read at apply time is refused as 'fee unknown', not as a changed plan", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const plan = await previewExcludedListings(ctx, {});
    const flaky = { ...ctx, deps: { ...ctx.deps, readFeeEntries: async () => [{ label: "map Survival_1", error: "the settings read ran out of its time budget" }] } };
    await assert.rejects(apply(flaky, plan), (error) => error.code === "fee-unknown" && /fee/i.test(error.message));
    assert.equal(await fulfilledCount(pool), 0);
  });
});

test("F5: without a fee refund the fee read is irrelevant: the same plan applies although the settings read fails", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    const plan = await previewExcludedListings(ctx, { cancelWithoutFeeRefund: true });
    const flaky = { ...ctx, deps: { ...ctx.deps, readFeeEntries: async () => [{ label: "map Survival_1", error: "unreadable" }] } };
    const result = await apply(flaky, plan, { cancelWithoutFeeRefund: true });
    assert.equal(result.done, 3);
    assert.equal(await fulfilledCount(pool), 3);
  });
});

// ---------------------------------------------------------------------------------------------
// F8: the preview's cost
// ---------------------------------------------------------------------------------------------

test("F8: the preview caches the fee read for a minute; apply always reads it again; an unreadable fee is not cached", async (t) => {
  await withSweepDb(t, async ({ pool, ctx }) => {
    let reads = 0;
    let broken = false;
    let clock = Date.parse("2026-12-14T21:00:00Z");
    const counted = { ...ctx, deps: { ...ctx.deps, feeCache: new Map(), now: () => clock, readFeeEntries: async () => { reads += 1; return broken ? [{ label: "p", error: "unreadable" }] : [{ label: "map Survival_1", raw: "2.0" }]; } } };
    await previewExcludedListings(counted, { cacheFee: true });
    await previewExcludedListings(counted, { cacheFee: true });
    await previewExcludedListings(counted, { cacheFee: true, cancelWithoutFeeRefund: true });
    assert.equal(reads, 1, "three previews inside a minute read the fee once");
    clock += 61_000;
    await previewExcludedListings(counted, { cacheFee: true });
    assert.equal(reads, 2, "after a minute it is read again");
    const plan = await previewExcludedListings(counted, { cacheFee: true });
    assert.equal(reads, 2);
    await apply(counted, plan);
    assert.equal(reads, 3, "apply re-reads the fee");
    assert.equal(await fulfilledCount(pool), 3);
    broken = true;
    clock += 61_000;
    assert.equal((await previewExcludedListings(counted, { cacheFee: true })).fee.status, "unknown");
    broken = false;
    assert.equal((await previewExcludedListings(counted, { cacheFee: true })).fee.status, "known", "the failed read was not cached");
  });
});

test("F8: one preview carries both plans (with and without refund), so the refund tick needs no new request", async (t) => {
  await withExtra(t, async ({ ctx }) => {
    const refund = await previewExcludedListings(ctx, {});
    const without = await previewExcludedListings(ctx, { cancelWithoutFeeRefund: true });
    assert.equal(refund.planHashes.refund, refund.planHash);
    assert.equal(refund.planHashes.withoutRefund, without.planHash, "the hash of the other mode equals what that mode's own preview gives");
    assert.equal(without.planHashes.refund, refund.planHash);
    assert.equal(without.planHashes.withoutRefund, without.planHash);
    const wallet = refund.rows.find((row) => row.orderNumber === "19");
    assert.equal(wallet.status, "refused", "no wallet: refused when a fee is refunded");
    assert.equal(wallet.readyWithoutRefund, true, "and ready when it is not");
    assert.equal(refund.rows.find((row) => row.orderNumber === "11").readyWithoutRefund, true);
    assert.equal(refund.rows.find((row) => row.orderNumber === "20").readyWithoutRefund, false);
  });
});

// Excluded listings sweep (#1651): the sweep through the PRODUCTION database object (createDb), not the test
// helper. The production pool has a client-side query timeout (15 s by default) and checked-out connections
// whose errors nobody listens to; the helper has neither, which is how these two went unnoticed. Here the
// query timeout is cut to 1.5 s so a slow game cancel (3 s) meets it.
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { buildDuneArgs } from "../src/runner.js";
import { createDb } from "../src/db.js";
import { previewExcludedListings, applyExcludedListings, SWEEP_CONFIRMATION_PHRASE } from "../src/services/excludedListings.js";
import { DATA, SCHEMA, STANDARD_CANCEL, TEST_BUILD, TEST_CODE, replaceCancel, tempRepo } from "../test-support/excludedListingsFixture.js";
import { withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";

const RUN_GUARD_KEY = 1651102401;

async function withProductionDb(t, run) {
  const root = tempRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return withIsolatedDatabase(t, { namePrefix: "dune_excluded_prod_db", unavailableLabel: "the excluded listings production database test" }, async (pool, database) => {
    await pool.query(SCHEMA);
    await pool.query(DATA);
    const keys = ["DUNE_DB_NAME", "ADMIN_DATABASE_URL", "ADMIN_DB_QUERY_TIMEOUT_MS", "ADMIN_DB_STATEMENT_TIMEOUT_MS"];
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    process.env.DUNE_DB_NAME = database;
    if (process.env.ADMIN_DATABASE_URL) {
      const url = new URL(process.env.ADMIN_DATABASE_URL);
      url.pathname = `/${database}`;
      process.env.ADMIN_DATABASE_URL = url.toString();
    }
    process.env.ADMIN_DB_QUERY_TIMEOUT_MS = "1500";
    process.env.ADMIN_DB_STATEMENT_TIMEOUT_MS = "15000";
    const db = createDb({ repoRoot: root });
    const ctx = {
      config: { repoRoot: root, mockMode: false },
      db,
      deps: {
        cancelCodeTable: { [TEST_BUILD]: TEST_CODE },
        readFeeEntries: async () => [{ label: "map Survival_1", raw: "2.0" }],
        buildDuneArgs,
        runDuneImpl: async () => ({ stdout: "Backup created: exchange-sweep-test.backup\n", stderr: "", code: 0 }),
        scheduler: { isRunning: () => false, runExclusive: async (_label, fn) => fn() },
        now: () => Date.parse("2026-12-14T21:00:00Z")
      }
    };
    try {
      return await run({ pool, db, ctx });
    } finally {
      await db.close();
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });
}

const SLOW_ORDER_12 = `${STANDARD_CANCEL}
  if in_order_id = 12 then perform pg_sleep(3); end if;`;
const plan = (ctx) => previewExcludedListings(ctx, {});
const run = (ctx, p, extra = {}) => applyExcludedListings(ctx, { confirmation: SWEEP_CONFIRMATION_PHRASE, planHash: p.planHash, ...extra }, { actor: { type: "session", userId: "u", username: "op", tier: "admin" } });

test("F3: a game cancel slower than the pool's 15 s query timeout (here 1.5 s) is not cut off by it: the sweep sets its own bound", async (t) => {
  await withProductionDb(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, SLOW_ORDER_12);
    const result = await run(ctx, await plan(ctx));
    assert.deepEqual(result.rows.map((row) => row.outcome), ["done", "done", "done"], JSON.stringify(result.rows.map((row) => row.reason)));
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_fulfilled_orders where completion_type = $1", [TEST_CODE])).rows[0].n, 3);
  });
});

test("F3: the sweep's own statement limit still skips and rolls back a slow order, whole, and the run goes on", async (t) => {
  await withProductionDb(t, async ({ pool, ctx }) => {
    await replaceCancel(pool, SLOW_ORDER_12);
    const quick = { ...ctx, deps: { ...ctx.deps, statementTimeoutMs: 700 } };
    const result = await run(quick, await plan(quick));
    assert.deepEqual(result.rows.map((row) => row.outcome), ["done", "skipped", "done"], JSON.stringify(result.rows.map((row) => row.reason)));
    assert.match(result.rows[1].reason, /timed out/i);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id = 12")).rows[0].n, 1);
    assert.equal((await pool.query("select solari_balance::text as b from dune.dune_exchange_users where owner_id = 200")).rows[0].b, "5200");
  });
});

test("F2: the guard connection dies in the middle of a run: the Console does not crash and the finished run is reported", async (t) => {
  await withProductionDb(t, async ({ pool, ctx }) => {
    const hooked = { ...ctx, deps: { ...ctx.deps, faultInjection: async (name, info) => {
      if (name !== "beforeLock" || info.orderId !== "11") return;
      const found = await pool.query("select pid from pg_locks where locktype = 'advisory' and objid = $1 and granted and database = (select oid from pg_database where datname = current_database())", [RUN_GUARD_KEY]);
      await pool.query("select pg_terminate_backend($1)", [found.rows[0].pid]);
    } } };
    const result = await run(hooked, await plan(hooked));
    assert.equal(result.done, 1);
    assert.deepEqual(result.rows.map((row) => row.outcome), ["done", "not-attempted", "not-attempted"]);
    assert.ok(result.warnings.some((text) => /guard lost/i.test(text)));
  });
});

// ---------------------------------------------------------------------------------------------
// M1: an ORDER's connection dies in the middle of its transaction
// ---------------------------------------------------------------------------------------------

// The backend of the order's transaction: idle in transaction while the test hook runs, and not the run guard's.
async function killOrderBackend(pool) {
  const found = await pool.query(
    `select pid from pg_stat_activity
      where datname = current_database() and state like 'idle in transaction%' and pid <> pg_backend_pid()
        and pid not in (select pid from pg_locks where locktype = 'advisory' and objid = $1 and granted)`, [RUN_GUARD_KEY]);
  assert.equal(found.rows.length, 1, "exactly one order transaction is open");
  await pool.query("select pg_terminate_backend($1)", [found.rows[0].pid]);
  // The server's FATAL message reaches the client as an 'error' event; give it the moment it needs.
  await new Promise((resolve) => setTimeout(resolve, 200));
}

test("M1: the connection of an order's transaction is terminated after the cancel: the process survives, the order is rolled back and reported failed, the run stops", async (t) => {
  await withProductionDb(t, async ({ pool, ctx }) => {
    const hooked = { ...ctx, deps: { ...ctx.deps, faultInjection: async (name, info) => {
      if (name === "afterCancel" && info.orderId === "11") await killOrderBackend(pool);
    } } };
    const result = await run(hooked, await plan(hooked));
    assert.deepEqual(result.rows.map((row) => row.outcome), ["failed", "not-attempted", "not-attempted"], JSON.stringify(result.rows.map((row) => row.reason)));
    assert.equal(result.status, "aborted");
    // F4: the reason names what happened to the connection, not pg's follow-up "not queryable"
    assert.match(result.rows[0].reason, /terminating connection|connection terminated|administrator command/i);
    assert.doesNotMatch(result.rows[0].reason, /not queryable/i);
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_fulfilled_orders where completion_type = $1", [TEST_CODE])).rows[0].n, 0, "nothing of order 11 was committed");
    assert.equal((await pool.query("select solari_balance::text as b from dune.dune_exchange_users where owner_id = 100")).rows[0].b, "1000");
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id = 11")).rows[0].n, 1);
  });
});

test("M1: the connection dies just before the commit: the order is reported unknown (the commit may or may not have happened) and the run stops", async (t) => {
  await withProductionDb(t, async ({ pool, ctx }) => {
    const hooked = { ...ctx, deps: { ...ctx.deps, faultInjection: async (name, info) => {
      if (name === "beforeCommit" && info.orderId === "11") await killOrderBackend(pool);
    } } };
    const result = await run(hooked, await plan(hooked));
    assert.deepEqual(result.rows.map((row) => row.outcome), ["unknown", "not-attempted", "not-attempted"], JSON.stringify(result.rows.map((row) => row.reason)));
    assert.equal((await pool.query("select count(*)::int as n from dune.dune_exchange_sell_orders where order_id = 11")).rows[0].n, 1, "the server rolled the dead connection's work back");
  });
});

// ---------------------------------------------------------------------------------------------
// M2: a connection that timed out client-side is destroyed, never handed to the next caller with work still open on it
// ---------------------------------------------------------------------------------------------

test("M2: after a client-side query timeout (and a rollback that cannot get through) the connection is destroyed: the next caller does not commit the earlier transaction's writes", async (t) => {
  await withProductionDb(t, async ({ pool, db }) => {
    await pool.query("create table dune.m2_probe (n int)");
    // Another session holds an advisory lock, so the stalled statement waits until the test lets go.
    const blocker = await pool.connect();
    try {
      await blocker.query("begin");
      await blocker.query("select pg_advisory_xact_lock(1651777)");
      await assert.rejects(db.transaction(async (tx) => {
        await tx.query("insert into dune.m2_probe values (1)");
        await tx.query("select pg_advisory_xact_lock(1651777)");
      }, { queryTimeoutMs: 400 }), /query read timeout/i);
      await blocker.query("commit");
    } finally {
      blocker.release();
    }
    // The next caller: with the stalled connection back in the pool, its commit would commit the insert above.
    await db.transaction(async (tx) => { await tx.query("select 1"); });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await pool.query("select count(*)::int as n from dune.m2_probe")).rows[0].n, 0, "the timed-out transaction's insert was never committed");
    const open = await pool.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and state like 'idle in transaction%' and pid <> pg_backend_pid()");
    assert.equal(open.rows[0].n, 0, "no transaction is left open on a pooled connection");
  });
});

// Note: this one passes without the M2 fix too (pg-pool itself drops a client that errored); it guards the process survival and
// the reuse of the pool after a dead connection, the destroy-on-timeout half is the test above.
test("M2: a connection error during a transaction does not end the process and the dead connection is not reused", async (t) => {
  await withProductionDb(t, async ({ pool, db }) => {
    await assert.rejects(db.transaction(async (tx) => {
      await tx.query("select 1");
      const found = await pool.query("select pid from pg_stat_activity where datname = current_database() and state like 'idle in transaction%' and pid <> pg_backend_pid()");
      await pool.query("select pg_terminate_backend($1)", [found.rows[0].pid]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tx.query("select 2");
    }));
    const next = await db.transaction(async (tx) => (await tx.query("select 41 + 1 as n")).rows[0].n);
    assert.equal(next, 42, "the next transaction runs on a healthy connection");
  });
});

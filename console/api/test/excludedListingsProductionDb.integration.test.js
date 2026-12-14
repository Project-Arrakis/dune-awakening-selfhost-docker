// Excluded listings sweep (#1651): the sweep through the PRODUCTION database object (createDb), not the test
// helper. The production pool has a client-side query timeout (15 s by default) and checked-out connections
// whose errors nobody listens to; the helper has neither, which is how these two went unnoticed. Here the
// query timeout is cut to 500 ms so a slow game cancel meets it.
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
    process.env.ADMIN_DB_QUERY_TIMEOUT_MS = "500";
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
  if in_order_id = 12 then perform pg_sleep(1.2); end if;`;
const plan = (ctx) => previewExcludedListings(ctx, {});
const run = (ctx, p, extra = {}) => applyExcludedListings(ctx, { confirmation: SWEEP_CONFIRMATION_PHRASE, planHash: p.planHash, ...extra }, { actor: { type: "session", userId: "u", username: "op", tier: "admin" } });

test("F3: a game cancel slower than the pool's 15 s query timeout (here 0.5 s) is not cut off by it: the sweep sets its own bound", async (t) => {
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
    const quick = { ...ctx, deps: { ...ctx.deps, statementTimeoutMs: 300 } };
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
      const found = await pool.query("select pid from pg_locks where locktype = 'advisory' and objid = $1 and granted", [RUN_GUARD_KEY]);
      await pool.query("select pg_terminate_backend($1)", [found.rows[0].pid]);
    } } };
    const result = await run(hooked, await plan(hooked));
    assert.equal(result.done, 1);
    assert.deepEqual(result.rows.map((row) => row.outcome), ["done", "not-attempted", "not-attempted"]);
    assert.ok(result.warnings.some((text) => /guard lost/i.test(text)));
  });
});

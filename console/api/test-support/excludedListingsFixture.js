// Shared fixture of the excluded listings sweep tests (#1651): the scratch schema that mirrors the
// exchange tables, the stand-in for the game's cancel and purge functions, the data, and a temporary
// repo folder. Cancel code 7 on build 2200000 is a TEST value, not a game code.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDuneArgs } from "../src/runner.js";
import { SWEEP_CONFIRMATION_PHRASE, applyExcludedListings } from "../src/services/excludedListings.js";
import { pgTransactionalDb, withIsolatedDatabase } from "./pgIntegrationDb.js";

export const TEST_BUILD = 2200000;
export const TEST_CODE = 7;

export const SCHEMA = `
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
export const DATA = `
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

export function tempRepo() {
  const root = mkdtempSync(join(tmpdir(), "excluded-listings-"));
  mkdirSync(join(root, "runtime/data"), { recursive: true });
  mkdirSync(join(root, "runtime/generated"), { recursive: true });
  writeFileSync(join(root, "runtime/data/market-exchange-exclusions.json"), JSON.stringify({ game: ["ContractThing"], consoleAdditions: [{ id: "ProcessedIce", reason: "test" }], provenance: { gameCount: 1 } }));
  writeFileSync(join(root, "runtime/generated/image-tags.env"), `DUNE_WORLD_IMAGE_TAG=${TEST_BUILD}-1-shipping\n`);
  return root;
}

// Everything the tests compare before and after a call that must not write.
export async function snapshot(pool) {
  const out = {};
  for (const table of ["items", "dune_exchange_users", "dune_exchange_orders", "dune_exchange_sell_orders", "dune_exchange_fulfilled_orders"]) {
    out[table] = (await pool.query(`select * from dune.${table} order by 1, 2`)).rows;
  }
  return out;
}

export async function withSweepDb(t, run, { data = DATA, extra = "" } = {}) {
  const root = tempRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return withIsolatedDatabase(t, {
    namePrefix: "dune_excluded_listings",
    unavailableLabel: "the excluded listings sweep test"
  }, async (pool) => {
    await pool.query(SCHEMA);
    await pool.query(data);
    if (extra) await pool.query(extra);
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

export const body = (plan, extra = {}) => ({ confirmation: SWEEP_CONFIRMATION_PHRASE, planHash: plan.planHash, ...extra });
export const apply = (ctx, plan, extra = {}, actor = { id: "owner" }) => applyExcludedListings(ctx, body(plan, extra), { actor });
export const callLog = async (pool) => (await pool.query("select fn, order_id::text, purge_time::text, completion_type from dune.exchange_call_log order by n")).rows;

export const within = (ms, promise, label) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${label}: still waiting after ${ms} ms`)), ms))]);

export async function replaceCancel(pool, body) {
  await pool.query(`create or replace function dune.dune_exchange_cancel_order(in_order_id bigint, in_purge_time bigint, in_completion_type integer)
    returns void language plpgsql as $$ begin ${body} end $$;`);
}

export const STANDARD_CANCEL = `
  insert into dune.exchange_call_log (fn, order_id, purge_time, completion_type) values ('cancel', in_order_id, in_purge_time, in_completion_type);
  delete from dune.dune_exchange_sell_orders where order_id = in_order_id;
  insert into dune.dune_exchange_fulfilled_orders (order_id, completion_type, stack_size)
    select o.id, in_completion_type, (select stack_size from dune.items where id = o.item_id) from dune.dune_exchange_orders o where o.id = in_order_id;
  update dune.dune_exchange_orders set expiration_time = in_purge_time where id = in_order_id;`;

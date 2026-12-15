import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { pgTransactionalDb } from "./pgIntegrationDb.js";
import { SCHEMA, SEED } from "./baseContainerFixture.js";

// Fork issue #1615 (one shared give core): golden ("characterization") snapshots of what the seven
// item-write functions return and store today, so a later pure refactor can be proved to change
// nothing. Each scenario's snapshot is { result, rows }:
//   result: the whole object the function returned, or { error: message } when it threw. Row ids
//           ("itemId", and "id" on an item row) become "<id>", an undefined value becomes "<undefined>" so a
//           key that is present but undefined is still pinned, and long runs of rows that differ only
//           in their slot are folded (see foldRuns). Every other key and every message is verbatim.
//   rows:   every dune.items row in the database (not only the target's), so "nothing was written
//           anywhere" is part of every snapshot.
// The golden values live in test/fixtures/giveCoreGolden.json. A scenario missing from that file, or
// one that differs from it, makes the suite's summary test fail and print the actual snapshots as one
// gzip+base64 blob on "not ok GOLDALL <prefix> <chunk> <data>" lines (the shared test runner shows only
// the failure lines of its output); decode the chunks in order to regenerate or inspect the file.

export const GOLDEN_PATH = fileURLToPath(new URL("../test/fixtures/giveCoreGolden.json", import.meta.url));

export function loadGolden() {
  return JSON.parse(readFileSync(GOLDEN_PATH, "utf8"));
}

const POSITION_KEYS = ["position_index", "positionIndex"];

function positionKeyOf(item) {
  return POSITION_KEYS.find((key) => Object.hasOwn(item, key));
}

function withoutPosition(item, key) {
  const copy = { ...item };
  delete copy[key];
  return JSON.stringify(copy);
}

// Folds a run of three or more consecutive objects that are equal apart from their slot, the slot
// moving by +1 or -1 each time, into { "<run>": n, "<step>": +-1, ...first }. Lossless for such runs,
// and it keeps a 1000-row fill readable in the golden file.
export function foldRuns(array) {
  if (array.length < 3 || !array.every((item) => item && typeof item === "object" && !Array.isArray(item))) return array;
  const out = [];
  let index = 0;
  while (index < array.length) {
    const first = array[index];
    const key = positionKeyOf(first);
    let end = index + 1;
    if (key && index + 1 < array.length && positionKeyOf(array[index + 1]) === key) {
      const step = Number(array[index + 1][key]) - Number(first[key]);
      const shape = withoutPosition(first, key);
      if (step === 1 || step === -1) {
        while (end < array.length
          && positionKeyOf(array[end]) === key
          && Number(array[end][key]) - Number(array[end - 1][key]) === step
          && withoutPosition(array[end], key) === shape) end += 1;
        if (end - index >= 3) {
          out.push({ "<run>": end - index, "<step>": step, ...first });
          index = end;
          continue;
        }
      }
    }
    out.push(first);
    index += 1;
  }
  return out;
}

// A row id is volatile: "itemId" anywhere, and "id" on an item row (an object that also carries
// template_id). Inventory, placeable and actor ids are fixture constants and stay verbatim.
function isRowIdKey(key, owner) {
  if (key === "itemId") return true;
  return key === "id" && Object.hasOwn(owner, "template_id");
}

export function normalize(value) {
  if (value === undefined) return "<undefined>";
  if (value === null) return null;
  if (typeof value === "bigint") return String(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : `<${value}>`;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return foldRuns(value.map((item) => normalize(item)));
  const out = {};
  for (const [childKey, childValue] of Object.entries(value)) {
    out[childKey] = isRowIdKey(childKey, value) && childValue !== null && childValue !== undefined ? "<id>" : normalize(childValue);
  }
  return out;
}

export async function snapshotRows(pool) {
  // Ordered by the numeric columns (i.*), not by the text aliases of the select list.
  const { rows } = await pool.query(`
    select i.inventory_id::text as inventory_id, i.template_id, i.stack_size::text as stack_size,
           i.quality_level::text as quality_level, i.position_index::text as position_index,
           i.stats, i.volume_override
      from dune.items i
     order by i.inventory_id, i.position_index, i.id`);
  return foldRuns(rows.map((row) => ({
    inventory_id: Number(row.inventory_id),
    template_id: row.template_id,
    stack_size: Number(row.stack_size),
    quality_level: Number(row.quality_level),
    position_index: Number(row.position_index),
    stats: row.stats,
    volume_override: row.volume_override === null ? null : Number(row.volume_override)
  })));
}

// Runs one call against real PostgreSQL and returns its snapshot. A call that throws must leave
// every row as it was; that is asserted here for every scenario, golden file or not.
export async function captureSnapshot(pool, run) {
  const before = await snapshotRows(pool);
  let result;
  try {
    result = normalize(await run(pgTransactionalDb(pool)));
  } catch (error) {
    result = { error: String(error?.message ?? error) };
  }
  const rows = await snapshotRows(pool);
  if (Object.hasOwn(result, "error") && Object.keys(result).length === 1) {
    assert.deepEqual(rows, before, "a call that threw must not have written anything");
  }
  // Round-trip through JSON: the compared value is exactly what the golden file can hold.
  return JSON.parse(JSON.stringify({ result, rows }));
}

function short(value) {
  const text = JSON.stringify(value);
  return text === undefined ? "undefined" : text.length > 160 ? `${text.slice(0, 160)}...` : text;
}

export function firstDifference(expected, actual, path = "$") {
  if (expected === actual) return null;
  const kind = (value) => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
  if (kind(expected) !== kind(actual)) return `${path}: expected ${short(expected)}, got ${short(actual)}`;
  if (kind(expected) === "array") {
    for (let index = 0; index < Math.max(expected.length, actual.length); index += 1) {
      if (index >= expected.length) return `${path}[${index}]: unexpected extra ${short(actual[index])}`;
      if (index >= actual.length) return `${path}[${index}]: missing ${short(expected[index])}`;
      const diff = firstDifference(expected[index], actual[index], `${path}[${index}]`);
      if (diff) return diff;
    }
    return null;
  }
  if (kind(expected) === "object") {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      if (!Object.hasOwn(actual, key)) return `${path}.${key}: missing (expected ${short(expected[key])})`;
      if (!Object.hasOwn(expected, key)) return `${path}.${key}: unexpected key (got ${short(actual[key])})`;
      const diff = firstDifference(expected[key], actual[key], `${path}.${key}`);
      if (diff) return diff;
    }
    return null;
  }
  return `${path}: expected ${short(expected)}, got ${short(actual)}`;
}

function quietError(message) {
  const error = new Error(message);
  error.stack = message.split("\n")[0];
  return error;
}

// One golden suite per test file. prefix namespaces its keys in the shared golden file.
export function goldenSuite(prefix) {
  const golden = loadGolden();
  const pending = {};
  const seen = new Set();
  return {
    check(name, snapshot) {
      const key = `${prefix}/${name}`;
      assert.ok(!seen.has(key), `duplicate scenario name ${key}`);
      seen.add(key);
      const printed = () => console.log(`GOLD\t${key}\t${Buffer.from(JSON.stringify(snapshot)).toString("base64")}`);
      if (!Object.hasOwn(golden, key)) {
        // Reported by the summary test, so a missing entry still fails the suite.
        pending[key] = snapshot;
        printed();
        return;
      }
      const diff = firstDifference(golden[key], snapshot);
      if (diff) {
        pending[key] = snapshot;
        printed();
        throw quietError(`${key} differs from the golden snapshot at ${diff}`);
      }
    },
    async summary() {
      const stale = Object.keys(golden).filter((key) => key.startsWith(`${prefix}/`) && !seen.has(key));
      const names = Object.keys(pending);
      if (names.length === 0 && stale.length === 0) return;
      const blob = gzipSync(JSON.stringify(pending)).toString("base64");
      const lines = [`${names.length} scenario(s) missing from or different to the golden file, ${stale.length} stale golden entries${stale.length ? `: ${stale.join(", ")}` : ""}`];
      const size = 8000;
      for (let offset = 0, chunk = 0; offset < blob.length; offset += size, chunk += 1) {
        lines.push(`not ok GOLDALL ${prefix} ${chunk} ${blob.slice(offset, offset + size)}`);
      }
      throw quietError(lines.join("\n"));
    }
  };
}

// The shared base-container fixture (see baseContainerFixture.js), rebuilt from nothing for every
// scenario, with the volume columns the give paths need. Ids come from a fresh sequence each time.
export async function resetBaseFixture(pool) {
  await pool.query("drop schema if exists dune cascade");
  await pool.query(SCHEMA);
  await pool.query(SEED);
  await pool.query("alter table dune.items add column volume_override real");
  await pool.query("alter table dune.inventories add column max_item_volume real");
}

// The player fixture of givePlayerParity.integration.test.js, plus two resident backpack rows with a
// free slot between them, so the lowest-free-slot rule is visible.
export const PLAYER_ACTOR = 123;
export const BACKPACK = 9001;

export async function resetPlayerFixture(pool) {
  await pool.query("drop schema if exists dune cascade");
  await pool.query(`
    create schema dune;
    create table dune.actors(id bigint primary key, class text, owner_account_id bigint, properties jsonb);
    create table dune.player_state(id bigint, player_pawn_id bigint, account_id bigint, player_controller_id bigint, online_status text);
    create table dune.inventories (
      id bigint primary key,
      actor_id bigint not null,
      inventory_type integer not null default 0,
      max_item_count integer not null,
      max_item_volume real not null default 0
    );
    create table dune.items (
      id bigint generated always as identity primary key,
      inventory_id bigint not null references dune.inventories(id) on delete cascade,
      template_id text not null,
      stack_size bigint not null check (stack_size > 0),
      quality_level bigint not null default 0,
      position_index bigint not null check (position_index >= 0),
      stats jsonb not null,
      volume_override real
    );
    insert into dune.actors values (${PLAYER_ACTOR}, 'PlayerCharacter', 44, '{}'::jsonb);
    insert into dune.player_state values (5, ${PLAYER_ACTOR}, 44, 55, 'Offline');
    insert into dune.inventories (id, actor_id, inventory_type, max_item_count) values (${BACKPACK}, ${PLAYER_ACTOR}, 0, 40);
    insert into dune.items (inventory_id, template_id, stack_size, position_index, stats) values
      (${BACKPACK}, 'ScrapMetal', 100, 0, '{}'::jsonb),
      (${BACKPACK}, 'MagnetiteOre', 50, 2, '{}'::jsonb);
  `);
}

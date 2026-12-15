// Excluded listings sweep (#1651), phase 1: a manual, previewed, backed-up clean-up of player
// listings of items the Exchange should never carry (the game-excluded items, Processed Ice and
// Solaris Coin). The game lets a player list them anyway; this cancels those listings through the
// game's own cancel function and refunds the listing fee.
//
// What it does, per order, in ONE transaction: lock the WHOLE listing (the order, its sell order and its
// item row, FOR UPDATE SKIP LOCKED, so a listing something else holds is left alone), check it again,
// write and flush the ledger line, call the game's own cancel function with the never-purge time and
// the verified cancel code, check the game's result against what was seen before (exactly one
// fulfilled row, item stack unchanged), credit the fee to the seller's exchange wallet and append the
// result before the commit. How the game itself locks an order while a buyer completes it is NOT
// verified: the Console does not rely on it. The item is never moved: after the cancel it sits in the
// exchange inventory and the seller collects it in the Exchange screen ("Collected"); the fee refund
// is under "Take Solari".
//
// Console policy, not game behaviour (see docs/console/excluded-listings.md): the exclusion set,
// the order cap, the partition-ready rule, the mandatory backup, the ledger.
//
// Never touched: NPC rows, other items, orders that are already completed, seller payment entries
// (they have no sell order row). Nothing here deletes a game row: the cancel keeps the item
// because purge_time is always the never-purge sentinel.

import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, writeSync } from "node:fs";
import { relative, resolve } from "node:path";
import { buildDuneArgs as realBuildDuneArgs, runDune as realRunDune } from "../runner.js";
import { tableExists } from "../duneDb.js";
import { redact } from "../redact.js";
import { installedWorldBuild } from "./installedGameBuild.js";
import { listExchangeExcludedTemplateIds, readExchangeExclusionStatus } from "./marketItemOverrides.js";
import { resolveRuntimeStatus } from "./mapCombatState.js";

export const SWEEP_CONFIRMATION_PHRASE = "CANCEL EXCLUDED LISTINGS";

// The Console's own "never purge" expiry (seller payment entries use it too). A normal purge time
// would let the game's purge delete the order row and the item with it.
export const NEVER_PURGE_EXPIRATION = 999999999;

// The game currencies a player can list although they never should be on the Exchange. Glacial Ice
// is deliberately not here: it is a farmed resource.
export const EXCLUDED_LISTING_CURRENCY_IDS = Object.freeze(["ProcessedIce", "SolarisCoin"]);

// Verified cancel completion code per game world image build. EMPTY on purpose: the code is a
// compiled game enum with no name table in the database, and it must come from a real in-game
// cancel on that build. While the installed build has no entry, apply is refused; preview and every
// refusal keep working. Never fill this from guesses or from codes seen in other tables.
export const CANCEL_COMPLETION_CODES_BY_WORLD_BUILD = Object.freeze({});

export const DEFAULT_MAX_ORDERS = 50;
export const HARD_MAX_ORDERS = 1000;
export const LEDGER_DIRECTORY = "runtime/generated/market-bot";
export const FEE_SETTING_KEY = "sell_order_price_percentage_fee";
export const SWEEP_BACKUP_ORIGIN = "exchange-sweep";

const MAX_FEE_PARTITIONS = 64;
// All the settings reads of one preview together may take this long; what is not read in time is reported as unreadable, so the fee is unknown.
const FEE_READ_BUDGET_MS = 30000;
const FEE_READ_ONE_MS = 8000;
// Waiting limits of one order's transaction: a lock held by the game or a slow statement skips that order instead of blocking the run.
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 30000;
// Database-wide guard (a transaction-level advisory lock): a second sweep, from another Console process or a command, is refused.
const RUN_GUARD_KEY = "1651102401";
// The pool's client-side query timeout (15 s) is shorter than the sweep's own statement limit. Each order's transaction asks for
// a client-side bound this much longer than the server-side statement limit, so the server's limit (a clean rollback) always fires first.
const QUERY_TIMEOUT_MARGIN_MS = 5000;
// The preview's fee read (one settings process per partition, up to 64) is kept this long per exchange; apply never uses it.
const FEE_CACHE_MS = 60000;
const FEE_CACHE_MAX_KEYS = 50;
const defaultFeeCache = new Map();

export const SELLER_MESSAGE = "Each seller finds the item under Collected in the Exchange screen and the fee refund under Take Solari; nothing is delivered to a backpack. Open exchange windows may need to be reopened.";

export class ExcludedListingsRefusal extends Error {
  constructor(code, message, statusCode = 409) {
    super(message);
    this.name = "ExcludedListingsRefusal";
    this.code = code;
    this.statusCode = statusCode;
  }
}

// ---------------------------------------------------------------------------------------------
// The exclusion set: one function, one list.
// ---------------------------------------------------------------------------------------------

// The templates whose player listings the sweep may cancel: the shared Exchange exclusion set (the items the game keeps
// off the Exchange, and the Console additions) plus the currencies above, which are also built into that set. It is
// deliberately NOT the Market Bot's wider "unsafe template" list (NPC-only variants and the like): a player may list
// those. If the game list is missing or damaged the set shrinks to the two currencies, never to nothing.
export function excludedListingTemplateIds(repoRoot) {
  return [...new Set([...EXCLUDED_LISTING_CURRENCY_IDS, ...listExchangeExcludedTemplateIds(repoRoot)])].sort();
}

// Whether the game's list is in force, for the preview.
export function excludedListingGameListStatus(repoRoot) {
  const status = readExchangeExclusionStatus(repoRoot);
  let note = "";
  if (status.state === "unavailable") note = "Game list unavailable: only Processed Ice and Solaris Coin are selected until the list is back.";
  else if (status.state === "degraded") note = "The game list file is damaged, so the last good list is in use.";
  return { state: status.state, gameBuild: status.gameBuild, gameCount: status.gameCount, note };
}

// ---------------------------------------------------------------------------------------------
// Fee
// ---------------------------------------------------------------------------------------------

const FEE_SCALE = 1000000n; // percent is held in millionths

function parsePercent(text) {
  if (typeof text !== "string" && typeof text !== "number") return null;
  const raw = String(text).trim();
  const match = /^([0-9]{1,3})(?:\.([0-9]{1,6}))?$/.exec(raw);
  if (!match) return null;
  const scaled = BigInt(match[1]) * FEE_SCALE + BigInt((match[2] || "").padEnd(6, "0"));
  return scaled <= 100n * FEE_SCALE ? scaled : null;
}

// round(item_price x initial_stack_size x percent / 100), exact integer maths, half rounds up. An
// ESTIMATE: the fee is not stored anywhere, and the game's own rounding is not verified in game.
export function estimateListingFee(itemPrice, initialStack, percentText) {
  const scaled = parsePercent(percentText);
  if (scaled === null || !/^[0-9]+$/.test(String(itemPrice ?? "")) || !/^[0-9]+$/.test(String(initialStack ?? ""))) return null;
  const product = BigInt(itemPrice) * BigInt(initialStack) * scaled;
  const divisor = 100n * FEE_SCALE;
  return ((product + divisor / 2n) / divisor).toString();
}

// Folds what the usersettings commands returned (one entry per partition) into one answer. Unknown
// on any unreadable, non-numeric, out of range or differing value: the Console does not guess.
export function resolveFeeSetting(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const unknown = (reason) => ({ status: "unknown", percent: null, source: "", reason });
  if (list.length === 0) return unknown("No fee setting could be read: no map or partition was reported.");
  const failed = list.filter((entry) => entry?.error || entry?.raw === undefined || entry?.raw === null);
  if (failed.length > 0) return unknown(`The fee setting could not be read for ${failed.map((entry) => entry?.label || "a scope").slice(0, 3).join(", ")}${failed[0]?.error ? ` (${redact(String(failed[0].error)).slice(0, 120)})` : ""}.`);
  const parsed = list.map((entry) => ({ entry, scaled: parsePercent(entry.raw) }));
  const bad = parsed.find((item) => item.scaled === null);
  if (bad) return unknown(`The fee setting for ${bad.entry.label || "a scope"} is not a number from 0 to 100 (${String(bad.entry.raw).trim().slice(0, 20) || "empty"}).`);
  const first = parsed[0].scaled;
  const differing = parsed.find((item) => item.scaled !== first);
  if (differing) return unknown(`The fee setting differs between ${parsed[0].entry.label || "a scope"} and ${differing.entry.label || "another scope"}.`);
  const labels = [...new Set(list.map((entry) => entry.label || "scope"))];
  const shown = labels.slice(0, 6).join(", ");
  return {
    status: "known",
    percent: String(parsed[0].entry.raw).trim(),
    source: `UserGame.ini via the Console settings reader: ${shown}${labels.length > 6 ? ` and ${labels.length - 6} more` : ""}`,
    reason: ""
  };
}

function parseSettingValue(stdout) {
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const [key, ...rest] = line.split("\t");
    if (key.trim() === FEE_SETTING_KEY) return rest.join("\t").trim();
  }
  return null;
}

// The Console's own settings reader: UserGame.ini through the usersettings commands (the same
// ones behind /api/maps/usergame). The partition values already carry Global -> Map -> Partition
// precedence, so each partition's value is its effective one; the exchange's own partition is not
// recorded anywhere, so every partition is read and they must agree.
export async function readFeeEntriesFromUsersettings(config, partitionRows, { runDuneImpl = realRunDune, buildDuneArgs = realBuildDuneArgs, now = () => Date.now(), budgetMs = FEE_READ_BUDGET_MS } = {}) {
  const partitions = Array.isArray(partitionRows) ? partitionRows : [];
  const targets = partitions.length === 0
    ? [{ label: "global values", args: () => buildDuneArgs("userSettingsGlobalValues", {}) }]
    : partitions.slice(0, MAX_FEE_PARTITIONS).map((row) => ({
      label: `partition ${row.partition_id} of ${row.map}`,
      args: () => buildDuneArgs("userSettingsPartitionValues", { map: row.map, partitionId: String(row.partition_id) })
    }));
  const entries = [];
  const startedAt = now();
  for (const target of targets) {
    const left = budgetMs - (now() - startedAt);
    if (left <= 0) {
      entries.push({ label: target.label, error: "the settings read ran out of its time budget" });
      continue;
    }
    try {
      const result = await runDuneImpl(config, target.args(), { timeoutMs: Math.min(FEE_READ_ONE_MS, left) });
      const raw = parseSettingValue(result?.stdout);
      entries.push(raw === null ? { label: target.label, error: "the setting is not in the settings output" } : { label: target.label, raw });
    } catch (error) {
      entries.push({ label: target.label, error: String(error?.message || "read failed") });
    }
  }
  if (partitions.length > MAX_FEE_PARTITIONS) entries.push({ label: "further partitions", error: `more than ${MAX_FEE_PARTITIONS} partitions` });
  return entries;
}

// ---------------------------------------------------------------------------------------------
// Cancel code, hashes
// ---------------------------------------------------------------------------------------------

export function verifiedCancelCode(repoRoot, { table = CANCEL_COMPLETION_CODES_BY_WORLD_BUILD } = {}) {
  const build = installedWorldBuild(repoRoot);
  const code = build === null || build === undefined ? undefined : table?.[String(build)];
  const valid = Number.isSafeInteger(code) && code >= 0 && code <= 32767;
  return { verified: valid, build: build ?? null, code: valid ? code : null };
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// Who ran the sweep, for the ledger: the user's id, name and tier. NEVER the session id (half of a live
// login credential), the CSRF token or anything else of the session. With the sign-in switched off the
// session has no user, and the record says so.
export function ledgerActorFrom(session) {
  if (!session || typeof session !== "object") return { type: "unknown", userId: "", username: "", tier: "" };
  const userId = session.userId ? String(session.userId) : "";
  const username = session.username ? String(session.username) : "";
  const tier = typeof session.tier === "string" ? session.tier : "";
  return { type: userId || username ? "session" : "console-owner", userId, username, tier };
}

function ledgerActorRecord(actor) {
  const text = (value) => (typeof value === "string" ? value : value === undefined || value === null ? "" : String(value));
  return { type: text(actor?.type) || "unknown", userId: text(actor?.userId), username: text(actor?.username), tier: text(actor?.tier) };
}

// What the operator approved: every READY listing in full, and only the ids of the refused ones (a refused listing is never
// touched, so a change in it, a partly sold row selling one more unit, must not void the plan). The fee enters only when it
// is refunded and was read; whether the read worked is not part of it (apply refuses an unreadable fee as its own case).
function planHashOf(plan) {
  const all = plan.rows || [];
  const refund = plan.cancelWithoutFeeRefund !== true;
  const feeCounts = refund && plan.feeStatus === "known";
  const ready = all.filter((row) => row.status === "ready").map((row) => [row.orderId, row.ownerId, row.templateId, row.itemId, row.itemPrice, row.initialStack, row.remainingStack, row.expirationTime, row.exchangeId, row.revision, feeCounts ? row.fee : ""]);
  const refusedIds = all.filter((row) => row.status !== "ready").map((row) => row.orderId);
  return sha256(JSON.stringify({ v: 2, exchangeId: plan.exchangeId || "", feePercent: feeCounts ? plan.feePercent : "", cancelWithoutFeeRefund: !refund, ready, refusedIds }));
}

// ---------------------------------------------------------------------------------------------
// Ledger: JSON lines, mode 600, next to the market-bot files. Raw ids live only here. The folder is created 700 when it is
// new; an existing folder keeps its mode (the market-bot files in it are read by others), so the file's own mode 600 is the
// protection. Every line is flushed to disk, the folder entry of the file is flushed once at creation, a line that failed
// half-way is cut off by a newline before the next one, and a short write is repeated until the line is whole.
// ---------------------------------------------------------------------------------------------

export function createFileLedger(config, now = () => Date.now(), { fsyncImpl = fsyncSync, writeImpl = writeSync } = {}) {
  const directory = resolve(config.repoRoot, LEDGER_DIRECTORY);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
  let path = resolve(directory, `excluded-listings-${stamp}.jsonl`);
  for (let n = 2; existsSync(path); n += 1) path = resolve(directory, `excluded-listings-${stamp}-${n}.jsonl`);
  const fd = openSync(path, "wx", 0o600);
  try { chmodSync(path, 0o600); } catch { /* not supported on every file system */ }
  // The file's entry in its folder is part of the record: without this flush a power cut can lose the whole file.
  try {
    const dirFd = openSync(directory, "r");
    try { fsyncImpl(dirFd); } finally { closeSync(dirFd); }
  } catch { /* a folder cannot be opened for flushing on every platform (Windows) */ }
  let broken = false;
  return {
    file: relative(config.repoRoot, path).split("\\").join("/"),
    append(entry) {
      const bytes = Buffer.from(`${broken ? "\n" : ""}${JSON.stringify({ at: new Date(now()).toISOString(), ...entry })}\n`, "utf8");
      try {
        let written = 0;
        while (written < bytes.length) {
          const count = writeImpl(fd, bytes, written, bytes.length - written);
          if (!(count > 0)) throw new Error("the ledger write made no progress");
          written += count;
        }
      } catch (error) {
        // A fragment of this line may be in the file: the next line starts on a new line of its own.
        broken = true;
        throw error;
      }
      broken = false;
      // On disk before the caller goes on: a line that only sits in the operating system's cache is no record.
      fsyncImpl(fd);
    },
    close() {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Reading the state
// ---------------------------------------------------------------------------------------------

const REQUIRED_TABLES = ["dune_exchange_orders", "dune_exchange_sell_orders", "dune_exchange_fulfilled_orders", "dune_exchange_users", "dune_exchange_accesspoints", "items"];

async function sweepSupport(db) {
  const missing = [];
  for (const table of REQUIRED_TABLES) if (!(await tableExists(db, table))) missing.push(`dune.${table}`);
  if (missing.length > 0) return { supported: false, reason: `Unsupported by the detected schema. Missing: ${missing.join(", ")}.` };
  const fn = await db.query(`select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'dune' and p.proname = 'dune_exchange_cancel_order'`);
  if (!fn.rows[0]?.n) return { supported: false, reason: "The game's dune.dune_exchange_cancel_order function was not found." };
  return { supported: true, reason: "" };
}

async function readPartitionRows(db) {
  if (!(await tableExists(db, "world_partition"))) return null;
  const hasFarm = await tableExists(db, "farm_state");
  const result = await db.query(`
    select wp.partition_id::text as partition_id, coalesce(wp.map, '') as map, coalesce(wp.server_id, '') as server_id,
           coalesce(wp.blocked, false) as blocked,
           ${hasFarm ? "coalesce(fs.alive, false)" : "false"} as alive,
           ${hasFarm ? "coalesce(fs.ready, false)" : "false"} as ready
    from dune.world_partition wp
    ${hasFarm ? "left join dune.farm_state fs on fs.server_id = wp.server_id" : ""}
    order by wp.dimension_index, wp.partition_id`);
  return result.rows;
}

// The game must be in a settled state: no partition blocked or still starting, at least one running.
export function judgeGameState(partitionRows) {
  if (partitionRows === null) return { ready: false, reason: "The partition table could not be read, so the game state is unknown.", running: 0 };
  const states = partitionRows.map((row) => resolveRuntimeStatus({ serverId: row.server_id, ready: row.ready, alive: row.alive, blocked: row.blocked }));
  const count = (name) => states.filter((state) => state === name).length;
  if (count("STOPPED") > 0) return { ready: false, reason: `${count("STOPPED")} partition(s) are blocked: wait until they are open again.`, running: count("RUNNING") };
  if (count("STARTING") > 0) return { ready: false, reason: `${count("STARTING")} partition(s) are not ready yet (starting): wait until they are ready.`, running: count("RUNNING") };
  if (count("RUNNING") === 0) return { ready: false, reason: "No partition is running and ready, so the game is not up.", running: 0 };
  return { ready: true, reason: "", running: count("RUNNING") };
}

const SELECT_LISTINGS = `
  select o.id::text as order_id, o.exchange_id::text as exchange_id, o.owner_id::text as owner_id, o.template_id,
         o.item_id::text as item_id, o.item_price::text as item_price, o.expiration_time::text as expiration_time,
         s.initial_stack_size::text as initial_stack, i.stack_size::text as remaining_stack, (to_jsonb(o) ->> 'revision') as revision,
         (i.id is not null) as has_item, (u.owner_id is not null) as has_wallet,
         exists (select 1 from dune.dune_exchange_accesspoints a where a.exchange_id = o.exchange_id) as exchange_known
  from dune.dune_exchange_orders o
  join dune.dune_exchange_sell_orders s on s.order_id = o.id
  left join dune.items i on i.id = o.item_id
  left join dune.dune_exchange_users u on u.owner_id = o.owner_id
  where o.is_npc_order is false
    and o.template_id = any($1::text[])
    and not exists (select 1 from dune.dune_exchange_fulfilled_orders f where f.order_id = o.id)
    ${"%EXCHANGE%"}
  order by o.id`;

function normalizeExchangeId(value) {
  const raw = String(value ?? "").trim();
  if (raw === "") return "";
  if (!/^[1-9][0-9]{0,18}$/.test(raw) || BigInt(raw) > 9223372036854775807n) throw new ExcludedListingsRefusal("bad-exchange", "The exchange id must be a positive whole number.", 400);
  return raw;
}

function judgeRow(row, { feePercent, refund }) {
  const text = (value) => (value === null || value === undefined ? "" : String(value));
  const base = {
    orderId: row.order_id, ownerId: row.owner_id, templateId: row.template_id, itemId: text(row.item_id), exchangeId: text(row.exchange_id),
    itemPrice: text(row.item_price), initialStack: text(row.initial_stack), remainingStack: row.remaining_stack === null || row.remaining_stack === undefined ? "" : String(row.remaining_stack),
    expirationTime: text(row.expiration_time),
    revision: text(row.revision)
  };
  const fee = feePercent === null ? null : estimateListingFee(base.itemPrice, base.initialStack, feePercent);
  base.fee = fee === null ? "" : fee;
  const refuse = (reason) => ({ ...base, status: "refused", reason });
  if (!row.exchange_known || !base.exchangeId) return refuse("Unknown exchange: no access point for it.");
  if (!base.itemId || !row.has_item) return refuse("Item row missing: nothing to return to the seller.");
  if (base.expirationTime === "") return refuse("The listing has no expiry time.");
  if (!/^[0-9]+$/.test(base.itemPrice) || !/^[0-9]+$/.test(base.initialStack) || base.initialStack === "0") return refuse("The listing has no valid price or stack size.");
  if (BigInt(base.remainingStack || 0) < BigInt(base.initialStack)) return refuse("Partly sold: the seller keeps what is left; the operator decides.");
  if (BigInt(base.remainingStack) > BigInt(base.initialStack)) return refuse("The item stack is larger than the listing: the data is inconsistent.");
  if (refund && fee !== null && fee !== "0" && !row.has_wallet) return refuse("The seller has no exchange wallet, so the fee cannot be refunded.");
  return { ...base, status: "ready", reason: "" };
}

// What the screen and the HTTP answer carry about a listing. No seller identifier of any kind: a short hash of a
// small whole-number id can be reversed by trying every number, so it would only look anonymous. The raw ids live
// in the ledger file (mode 600) and nowhere else.
function publicRow(row, rowWithoutRefund) {
  return {
    ...(rowWithoutRefund ? { readyWithoutRefund: rowWithoutRefund.status === "ready" } : {}),
    orderNumber: row.orderId,
    templateId: row.templateId,
    exchangeId: row.exchangeId,
    unitsListed: row.initialStack,
    unitsRemaining: row.remainingStack,
    pricePerUnit: row.itemPrice,
    estimatedFee: row.fee === "" ? null : row.fee,
    status: row.status,
    reason: row.reason
  };
}

function sumBig(values) {
  return values.reduce((total, value) => total + (/^[0-9]+$/.test(String(value)) ? BigInt(value) : 0n), 0n).toString();
}

function withDefaults(deps = {}) {
  return {
    cancelCodeTable: CANCEL_COMPLETION_CODES_BY_WORLD_BUILD,
    maxOrders: DEFAULT_MAX_ORDERS,
    hardMaxOrders: HARD_MAX_ORDERS,
    runDuneImpl: realRunDune,
    buildDuneArgs: realBuildDuneArgs,
    now: () => Date.now(),
    faultInjection: async () => {},
    openLedger: createFileLedger,
    lockTimeoutMs: DEFAULT_LOCK_TIMEOUT_MS,
    statementTimeoutMs: DEFAULT_STATEMENT_TIMEOUT_MS,
    feeBudgetMs: FEE_READ_BUDGET_MS,
    scheduler: null,
    feeCache: defaultFeeCache,
    ...deps
  };
}

async function loadFeeEntries(ctx, deps, partitionRows) {
  if (deps.readFeeEntries) return deps.readFeeEntries(partitionRows);
  return readFeeEntriesFromUsersettings(ctx.config, partitionRows, { runDuneImpl: deps.runDuneImpl, buildDuneArgs: deps.buildDuneArgs, now: deps.now, budgetMs: deps.feeBudgetMs });
}

// The fee setting. The preview (the screen, Refresh) may use a read from the last minute; apply never does. A fee that could not
// be read is never kept, so the next look tries again.
async function readFeeSetting(ctx, deps, partitionRows, { exchangeId, useCache, refresh = false }) {
  // One entry per exchange and per set of partitions: a fee read for other partitions is not this one's.
  const key = `${exchangeId || "all"}|${(partitionRows || []).map((p) => `${p.partition_id}:${p.map}:${p.server_id}`).join(",")}`;
  const at = Number(deps.now());
  if (refresh) deps.feeCache.delete(key);
  if (useCache && !refresh) {
    const hit = deps.feeCache.get(key);
    if (hit && at - hit.at >= 0 && at - hit.at < FEE_CACHE_MS) return hit.fee;
  }
  const fee = resolveFeeSetting(await loadFeeEntries(ctx, deps, partitionRows));
  if (useCache && fee.status === "known") {
    if (deps.feeCache.size >= FEE_CACHE_MAX_KEYS) deps.feeCache.clear();
    deps.feeCache.set(key, { at, fee });
  }
  return fee;
}

// ---------------------------------------------------------------------------------------------
// Preview (dry run: reads only)
// ---------------------------------------------------------------------------------------------

export async function previewExcludedListings(ctx, options = {}) {
  const { config, db } = ctx;
  const deps = withDefaults(ctx.deps);
  const exchangeId = normalizeExchangeId(options.exchangeId);
  const cancelWithoutFeeRefund = options.cancelWithoutFeeRefund === true;
  const empty = (reason) => ({ supported: false, reason, rows: [], totals: { ready: 0, refused: 0, unitsListed: "0", unitsRemaining: "0", estimatedFee: "0" }, planHash: "" });
  if (config.mockMode) return empty("Mock mode: there is no game database to read.");
  const support = await sweepSupport(db);
  if (!support.supported) return empty(support.reason);

  const templateIds = excludedListingTemplateIds(config.repoRoot);
  const partitionRows = await readPartitionRows(db);
  const gameState = judgeGameState(partitionRows);
  const fee = await readFeeSetting(ctx, deps, partitionRows || [], { exchangeId, useCache: options.cacheFee === true, refresh: options.refresh === true });
  const cancelCode = verifiedCancelCode(config.repoRoot, { table: deps.cancelCodeTable });
  const query = SELECT_LISTINGS.replace("%EXCHANGE%", exchangeId ? "and o.exchange_id = $2::bigint" : "");
  const result = await db.query(query, exchangeId ? [templateIds, exchangeId] : [templateIds]);
  const refund = !cancelWithoutFeeRefund;
  // Both modes are judged: a listing whose seller has no wallet is refused when a fee is refunded and ready when it is not. The
  // screen shows either mode from this one answer, so the refund tick needs no new request (and no new fee read).
  const judged = (mode) => result.rows.map((row) => judgeRow(row, { feePercent: fee.status === "known" ? fee.percent : null, refund: mode }));
  const rows = judged(refund);
  const otherRows = judged(!refund);
  const planOf = (mode, modeRows) => ({ exchangeId, feeStatus: fee.status, feePercent: fee.percent, cancelWithoutFeeRefund: !mode, rows: modeRows });
  const planHashes = { refund: planHashOf(planOf(true, refund ? rows : otherRows)), withoutRefund: planHashOf(planOf(false, refund ? otherRows : rows)) };
  const planHash = refund ? planHashes.refund : planHashes.withoutRefund;
  const ready = rows.filter((row) => row.status === "ready");
  const plan = planOf(refund, rows);
  const preview = {
    supported: true,
    reason: "",
    exchangeId,
    templateIds,
    exclusionSet: excludedListingGameListStatus(config.repoRoot),
    fee: { ...fee, refundEnabled: refund, note: "The fee is not stored by the game: the refund is recomputed from the setting, so it is an estimate. Only the current listing's fee can be refunded; fees of earlier relists are not recorded anywhere." },
    cancelCode: { verified: cancelCode.verified, build: cancelCode.build },
    gameState: { ready: gameState.ready, reason: gameState.reason },
    jobRunning: Boolean(deps.scheduler?.isRunning?.()),
    limits: { maxOrders: deps.maxOrders, hardMaxOrders: deps.hardMaxOrders },
    rows: rows.map((row, index) => publicRow(row, refund ? otherRows[index] : row)),
    totals: {
      ready: ready.length,
      refused: rows.length - ready.length,
      unitsListed: sumBig(ready.map((row) => row.initialStack)),
      unitsRemaining: sumBig(ready.map((row) => row.remainingStack)),
      estimatedFee: refund && fee.status === "known" ? sumBig(ready.map((row) => row.fee)) : "0"
    },
    confirmationPhrase: SWEEP_CONFIRMATION_PHRASE,
    planHash,
    planHashes
  };
  // For the apply step only: not enumerable, so it never reaches JSON (raw owner ids).
  Object.defineProperty(preview, "internal", { value: { rows, plan }, enumerable: false });
  return preview;
}

// ---------------------------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------------------------

// Every column of a row as exact text (a 64-bit id must never go through a JSON number).
const textRow = (alias) => `(select jsonb_object_agg(e.key, e.value #>> '{}') from jsonb_each(to_jsonb(${alias})) e)`;
// The WHOLE listing: the order, its sell order and its item row. A row something else holds (the game while a buyer
// completes the order, the seller, another job) makes the join return nothing, and the order is left alone.
const LOCK_LISTING = `
  select o.id::text as id
  from dune.dune_exchange_orders o
  join dune.dune_exchange_sell_orders s on s.order_id = o.id
  join dune.items i on i.id = o.item_id
  where o.id = $1::bigint
  for update of o, s, i skip locked`;
const ORDER_SNAPSHOT = `
  select ${textRow("o")} as "order", ${textRow("s")} as sell_order, ${textRow("i")} as item,
         exists (select 1 from dune.dune_exchange_fulfilled_orders f where f.order_id = o.id) as fulfilled
  from dune.dune_exchange_orders o
  left join dune.dune_exchange_sell_orders s on s.order_id = o.id
  left join dune.items i on i.id = o.item_id
  where o.id = $1::bigint`;

// What the game's cancel may write: the order's own rows (checked one by one below) and nothing else in the exchange tables.
// Two checks, neither of which counts whole tables (the game is live, so players list, buy and expire orders all the time and
// a table-wide count would blame the cancel for them):
//  - WRITTEN BY THIS TRANSACTION: a row version made by this transaction carries its transaction id in xmin, so after the cancel
//    the exchange tables are asked for rows with that xmin. Allowed: the order's own row (updated) and its own completed row;
//    anything else (another order, a sell row, another completed row, any wallet) is the cancel writing where it must not.
//    The id is txid_current() cut to 32 bits, which works on every supported Postgres (pg_current_xact_id()::xid needs 13).
//    Limit: rows written inside a subtransaction (a plpgsql block with EXCEPTION) carry the subtransaction's id and are not seen
//    here; the seller digests below still are. The scans are sequential (xmin has no index) over the small exchange tables only,
//    never the items table.
//  - DELETED OR CHANGED BY ANYONE: a digest of the seller's OTHER listings, their sell rows and their items before and after.
//    A write by someone else's transaction to those rows in the same moment looks like the cancel's doing: the order is then
//    rolled back and reported, never guessed at.
const FOOTPRINT_DIGEST = `
  select (select coalesce(md5(string_agg(to_jsonb(o)::text, '|' order by o.id)), '') from dune.dune_exchange_orders o
           where o.owner_id = $2::bigint and o.id <> $1::bigint) as seller_orders,
         (select coalesce(md5(string_agg(to_jsonb(s)::text, '|' order by s.order_id)), '') from dune.dune_exchange_sell_orders s
           join dune.dune_exchange_orders o on o.id = s.order_id where o.owner_id = $2::bigint and o.id <> $1::bigint) as seller_sells,
         (select coalesce(md5(string_agg(to_jsonb(i)::text, '|' order by i.id)), '') from dune.items i
           join dune.dune_exchange_orders o on o.item_id = i.id where o.owner_id = $2::bigint and o.id <> $1::bigint) as seller_items`;
const OWN_XID = `select (txid_current() & 4294967295)::text as xid`;
const WRITTEN_BY_THIS_TRANSACTION = `
  select (select count(*)::int from dune.dune_exchange_orders t where t.xmin = $2::xid and t.id <> $1::bigint) as orders,
         (select count(*)::int from dune.dune_exchange_sell_orders t where t.xmin = $2::xid) as sells,
         (select count(*)::int from dune.dune_exchange_fulfilled_orders t where t.xmin = $2::xid and t.order_id <> $1::bigint) as fulfilled,
         (select count(*)::int from dune.dune_exchange_users t where t.xmin = $2::xid) as users`;

function footprintDiffers(before, after, written) {
  if (written.orders > 0) return "dune_exchange_orders (rows other than the order's own)";
  if (written.sells > 0) return "dune_exchange_sell_orders (a sell row written)";
  if (written.fulfilled > 0) return "dune_exchange_fulfilled_orders (a completed row of another order)";
  if (written.users > 0) return "dune_exchange_users (a wallet written before the Console's own credit)";
  if (after.seller_orders !== before.seller_orders) return "dune_exchange_orders (the seller's other listings)";
  if (after.seller_sells !== before.seller_sells) return "dune_exchange_sell_orders (the seller's other listings)";
  if (after.seller_items !== before.seller_items) return "items (the seller's other listed items)";
  return "";
}

function snapshotDiffers(snapshot, row, templateIds) {
  const order = snapshot.order;
  const sell = snapshot.sell_order;
  const item = snapshot.item;
  if (!order || !sell || !item) return "the order or its item is gone";
  if (snapshot.fulfilled) return "the order is already completed";
  if (order.is_npc_order !== "false") return "the order is not a player listing";
  if (!templateIds.includes(order.template_id) || order.template_id !== row.templateId) return "the item is not on the exclusion list";
  if (String(order.owner_id) !== row.ownerId || String(order.item_id) !== row.itemId || String(order.item_price) !== row.itemPrice) return "the seller, item or price differs";
  if (String(order.exchange_id) !== row.exchangeId) return "the exchange differs";
  if (order.expiration_time === null || String(order.expiration_time) !== row.expirationTime) return "the expiry differs";
  if (String(sell.initial_stack_size) !== row.initialStack || String(item.stack_size) !== row.remainingStack) return "the stack differs (partly sold)";
  // The game's own change counter on the order, when the game has one.
  if (row.revision && order.revision !== undefined && order.revision !== null && String(order.revision) !== row.revision) return "the order revision changed";
  return "";
}

// The server's own limits (lock_timeout, statement_timeout) and the pool's client-side query timeout all end the order's
// transaction, which is then rolled back whole: a timeout, not a failure.
const isWaitTimeout = (error) => /lock timeout|statement timeout|query read timeout/i.test(String(error?.message || ""));

// One order, one transaction. Returns { outcome: "done" | "skipped", reason, ... } or throws (the
// transaction is rolled back and the caller reports "failed"; an error with commitUnknown set came
// when the commit itself was under way and is reported as "unknown", never as "failed").
async function sweepOneOrder(ctx, row, { code, refund, templateIds, ledger }) {
  const deps = withDefaults(ctx.deps);
  const orderId = String(row.orderId);
  if (!/^[0-9]+$/.test(orderId)) return { outcome: "skipped", reason: "The order id is not valid." };
  await deps.faultInjection("beforeLock", { orderId });
  let reachedCommit = false;
  const lockMs = Math.max(1, Math.trunc(Number(deps.lockTimeoutMs) || DEFAULT_LOCK_TIMEOUT_MS));
  const statementMs = Math.max(1, Math.trunc(Number(deps.statementTimeoutMs) || DEFAULT_STATEMENT_TIMEOUT_MS));
  try {
    return await ctx.db.transaction(async (tx) => {
      // Nothing here waits for long: a lock the game or someone else holds, or a slow statement, ends this order's
      // transaction (rolled back whole) instead of holding the run, the job lock and the order lock for ever.
      await tx.query("select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)", [`${lockMs}ms`, `${statementMs}ms`]);
      const locked = await tx.query(LOCK_LISTING, [orderId]);
      const snapshot = (await tx.query(ORDER_SNAPSHOT, [orderId])).rows[0] || {};
      const changed = snapshotDiffers(snapshot, row, templateIds);
      if (changed) return { outcome: "skipped", reason: `The listing changed since the preview: ${changed}.` };
      if (locked.rows.length === 0) return { outcome: "skipped", reason: "The listing is busy: the order, its sell order or its item is locked by the game, the seller or another job. It was left alone; run the sweep again." };

      const fee = refund && row.fee && row.fee !== "0" ? row.fee : "0";
      // The seller's wallet is locked and read in BOTH modes: with a refund the Console credits it, without one it must come out
      // of the game's cancel exactly as it went in (a cancel that touched it would make the Console's own credit a double one).
      const wallet = await tx.query(`select solari_balance::text as balance from dune.dune_exchange_users where owner_id = $1::bigint for update`, [row.ownerId]);
      if (fee !== "0" && wallet.rows.length === 0) return { outcome: "skipped", reason: "The seller has no exchange wallet, so the fee cannot be refunded." };
      if (wallet.rows.length > 0 && wallet.rows[0].balance === null) return { outcome: "skipped", reason: "The seller's exchange wallet has no balance value (NULL), so it cannot be checked or credited. Nothing was written." };
      const balanceBefore = wallet.rows.length > 0 ? wallet.rows[0].balance : "";
      const ownXid = (await tx.query(OWN_XID)).rows[0].xid;
      const footprintBefore = (await tx.query(FOOTPRINT_DIGEST, [orderId, row.ownerId])).rows[0];

      // The ledger line goes in, and is flushed to disk, BEFORE the game's cancel runs: if it cannot be written, nothing is changed.
      try {
        ledger.append({
          kind: "order", phase: "prepared", orderId, ownerId: row.ownerId, exchangeId: row.exchangeId, templateId: row.templateId, itemId: row.itemId,
          fee, refund, balanceBefore, completionType: code, purgeTime: NEVER_PURGE_EXPIRATION,
          before: { order: snapshot.order, sellOrder: snapshot.sell_order, item: snapshot.item }
        });
      } catch (error) {
        throw new Error(`The ledger could not be written (${String(error?.message || "write failed")}): nothing was changed for this order.`);
      }
      await deps.faultInjection("beforeCancel", { orderId });

      // The game's own cancel: it keeps the item for the seller because the purge time is the sentinel.
      await tx.query(`select dune.dune_exchange_cancel_order($1, $2, $3)`, [orderId, String(NEVER_PURGE_EXPIRATION), String(code)]);
      await deps.faultInjection("afterCancel", { orderId });

      // What the game did must be exactly what the Console saw before and expects: anything else rolls the order back.
      const afterOrder = (await tx.query(`select ${textRow("o")} as "order" from dune.dune_exchange_orders o where o.id = $1::bigint`, [orderId])).rows[0];
      const fulfilledRows = (await tx.query(`select ${textRow("f")} as fulfilled from dune.dune_exchange_fulfilled_orders f where f.order_id = $1::bigint`, [orderId])).rows;
      const afterItem = (await tx.query(`select ${textRow("i")} as item from dune.items i where i.id = $1::bigint`, [snapshot.item.id])).rows[0];
      const sellRowsLeft = (await tx.query(`select count(*)::int as n from dune.dune_exchange_sell_orders s where s.order_id = $1::bigint`, [orderId])).rows[0].n;
      if (!afterOrder?.order || afterOrder.order.expiration_time !== String(NEVER_PURGE_EXPIRATION)) throw new Error("The game's cancel did not set the never-purge time on the order: rolled back.");
      if (fulfilledRows.length !== 1) throw new Error(`The game's cancel left ${fulfilledRows.length} completed rows for the order, expected exactly one: rolled back.`);
      if (fulfilledRows[0].fulfilled.completion_type !== String(code)) throw new Error("The game's cancel recorded another completion code than the verified one: rolled back.");
      if (sellRowsLeft !== 0) throw new Error("The game's cancel left the sell order row in place: rolled back.");
      if (!afterItem?.item) throw new Error("The game's cancel removed the item: rolled back.");
      if (afterItem.item.stack_size !== snapshot.item.stack_size || afterItem.item.template_id !== snapshot.item.template_id) throw new Error("The game's cancel changed the item stack or template: rolled back.");
      const walletAfter = (await tx.query(`select solari_balance::text as balance from dune.dune_exchange_users where owner_id = $1::bigint`, [row.ownerId])).rows;
      if ((walletAfter.length > 0 ? walletAfter[0].balance : "") !== balanceBefore) throw new Error("The seller's wallet changed by the cancel (the game's cancel must not touch it, the Console credits the fee itself): rolled back.");
      const footprintAfter = (await tx.query(FOOTPRINT_DIGEST, [orderId, row.ownerId])).rows[0];
      const writtenHere = (await tx.query(WRITTEN_BY_THIS_TRANSACTION, [orderId, ownXid])).rows[0];
      const wrote = footprintDiffers(footprintBefore, footprintAfter, writtenHere);
      if (wrote) throw new Error(`The game's cancel wrote other rows beyond the order's own completion (${wrote}): rolled back.`);

      let balanceAfter = balanceBefore;
      if (fee !== "0") {
        const credited = await tx.query(`update dune.dune_exchange_users set solari_balance = solari_balance + $2::bigint where owner_id = $1::bigint returning solari_balance::text as balance`, [row.ownerId, fee]);
        if (credited.rowCount !== 1) throw new Error("The fee refund did not update exactly one wallet: rolled back.");
        balanceAfter = credited.rows[0].balance;
      }
      await deps.faultInjection("afterCredit", { orderId });

      try {
        ledger.append({ kind: "order", phase: "applied", orderId, balanceAfter, after: { order: afterOrder.order, fulfilled: fulfilledRows[0].fulfilled } });
      } catch (error) {
        throw new Error(`The ledger could not be written (${String(error?.message || "write failed")}): rolled back.`);
      }
      await deps.faultInjection("beforeCommit", { orderId });
      reachedCommit = true;
      return { outcome: "done", reason: "", fee, balanceBefore, balanceAfter };
    }, { queryTimeoutMs: statementMs + QUERY_TIMEOUT_MARGIN_MS });
  } catch (error) {
    // From the commit on, an error does not say whether the commit happened (a dropped connection can hide a success).
    if (reachedCommit) throw Object.assign(new Error(`The commit ended with an error (${redact(String(error?.message || "error")).slice(0, 160)}); it may or may not have happened`), { commitUnknown: true });
    if (isWaitTimeout(error)) return { outcome: "skipped", reason: "Timed out waiting for the database (a lock held by the game or another job, or a slow statement). Nothing was written for this order." };
    throw error;
  }
}

function backupNameFrom(stdout) {
  const match = /[A-Za-z0-9._-]+\.backup\b/.exec(String(stdout || ""));
  return match ? match[0] : "";
}

function assertConfirmation(body) {
  if (String(body?.confirmation ?? "") !== SWEEP_CONFIRMATION_PHRASE) {
    throw new ExcludedListingsRefusal("bad-confirmation", `Type the confirmation phrase exactly: ${SWEEP_CONFIRMATION_PHRASE}`, 400);
  }
}

export async function applyExcludedListings(ctx, body = {}, { actor } = {}) {
  assertConfirmation(body);
  const { config } = ctx;
  const deps = withDefaults(ctx.deps);
  if (config.mockMode) throw new ExcludedListingsRefusal("mock-mode", "Mock mode has no game database: nothing can be cancelled.", 409);
  const cancelCode = verifiedCancelCode(config.repoRoot, { table: deps.cancelCodeTable });
  if (!cancelCode.verified) {
    throw new ExcludedListingsRefusal("cancel-code-unverified", "Refused: cancel code not verified for this game build, so the sweep cannot run yet. The preview still works.", 409);
  }
  if (typeof ctx.db?.transaction !== "function") throw new ExcludedListingsRefusal("unsupported", "The sweep needs database transaction support.", 409);
  // Two guards: this process's one job lock (the Market Bot's seed, buyback and unseed share it) and a database-wide
  // advisory lock, so a second Console process is refused as well.
  const run = () => withRunGuard(ctx.db, (guard) => applyLocked(ctx, deps, body, cancelCode.code, actor, guard));
  return deps.scheduler?.runExclusive ? deps.scheduler.runExclusive("excluded-listings-sweep", run) : run();
}

// Holds a transaction-level advisory lock for the whole run. The run's own transactions use other connections, so
// they do not collide with it; a second sweep anywhere in the same database does, and is refused before it reads
// or writes anything. The lock goes with the transaction, so a crashed Console cannot leave it behind.
//
// The guard's connection sits idle for the whole run, so it can die while orders are still being cancelled on their own
// connections (a terminated backend, an idle-in-transaction limit, a pooler, the network). That must neither crash the
// Console nor throw away the result of orders that did commit: the work asks `guard.alive()` before every order and stops
// when the guard is gone, and a guard that is lost, or whose final commit fails, only adds a warning to the result.
async function withRunGuard(db, work) {
  let value;
  let captured = null;
  let finished = false;
  let lost = "";
  const outcome = await (async () => {
    try {
      return await db.transaction(async (tx) => {
        const got = await tx.query("select pg_try_advisory_xact_lock($1::bigint) as ok", [RUN_GUARD_KEY]);
        if (got.rows[0]?.ok !== true) return "busy";
        const guard = {
          alive: async () => {
            if (lost) return false;
            try { await tx.query("select 1"); return true; } catch (error) { lost = String(error?.message || "the guard connection failed"); return false; }
          },
          reason: () => redact(lost).slice(0, 160)
        };
        try { value = await work(guard); } catch (error) { captured = error; }
        finished = true;
        return "ran";
      }, { onClientError: (error) => { lost = lost || String(error?.message || "the guard connection reported an error"); } });
    } catch (error) {
      // The guard's own commit or close failed after the run: the run happened and its result must reach the operator.
      if (!finished) throw error;
      lost = lost || String(error?.message || "the guard could not be closed");
      return "ran";
    }
  })();
  if (outcome === "busy") throw new ExcludedListingsRefusal("sweep-running", "Another excluded-listings sweep is already running (from another Console process). Wait until it has finished.", 409);
  if (captured) throw captured;
  if (lost && value && typeof value === "object") {
    value.warnings = [...(Array.isArray(value.warnings) ? value.warnings : []), `Guard lost during the run; a second sweep could have started. Check that no other sweep ran at the same time before running again. Reason: ${redact(lost).slice(0, 160)}.`];
  }
  return value;
}

async function applyLocked(ctx, deps, body, code, actor, guard) {
  const { config } = ctx;
  const cancelWithoutFeeRefund = body.cancelWithoutFeeRefund === true;
  // Apply reads the fee setting itself, never from the preview's one-minute cache.
  const plan = await previewExcludedListings(ctx, { exchangeId: body.exchangeId, cancelWithoutFeeRefund });
  if (!plan.supported) throw new ExcludedListingsRefusal("unsupported", plan.reason, 409);
  // An unreadable fee is its own refusal (before the plan comparison, which would only say "changed").
  if (plan.fee.status !== "known" && !cancelWithoutFeeRefund) {
    throw new ExcludedListingsRefusal("fee-unknown", `The listing fee could not be read right now (${plan.fee.reason}) so no refund can be computed. Try again, tick "cancel without fee refund" to cancel anyway, or fix the setting first.`, 409);
  }
  if (typeof body.planHash !== "string" || body.planHash !== plan.planHash) {
    throw new ExcludedListingsRefusal("plan-changed", "The list changed since the preview (or the preview is missing). Run the preview again and check it.", 409);
  }
  if (!plan.gameState.ready) throw new ExcludedListingsRefusal("game-not-ready", `The game is not ready: ${plan.gameState.reason}`, 409);
  const readyRows = plan.internal.rows.filter((row) => row.status === "ready");
  if (readyRows.length === 0) {
    return { status: "nothing", done: 0, skipped: 0, failed: 0, unknown: 0, notAttempted: 0, creditedSolari: "0", backup: { taken: false, name: "" }, ledgerFile: "", planHash: plan.planHash, rows: [], refused: plan.totals.refused, message: SELLER_MESSAGE };
  }
  if (readyRows.length > deps.hardMaxOrders) {
    throw new ExcludedListingsRefusal("too-many", `${readyRows.length} listings is more than one run handles (${deps.hardMaxOrders}). Nothing was changed, and this screen cannot split a run: ask a maintainer to raise the ceiling.`, 409);
  }
  if (readyRows.length > deps.maxOrders && String(body.typedCount ?? "").trim() !== String(readyRows.length)) {
    throw new ExcludedListingsRefusal("count-not-typed", `This would cancel ${readyRows.length} listings, more than ${deps.maxOrders}. Type the number ${readyRows.length} to confirm.`, 409);
  }

  // Ledger first (a run that cannot be recorded does not start), then the mandatory backup.
  let ledger;
  try {
    ledger = deps.openLedger(config, deps.now);
  } catch (error) {
    throw new ExcludedListingsRefusal("ledger-unavailable", `The ledger file could not be created (${redact(String(error?.message || "error")).slice(0, 120)}), so nothing was changed.`, 409);
  }
  const closeLedger = () => { try { ledger.close?.(); } catch { /* best effort */ } };
  const startedAt = new Date(deps.now()).toISOString();
  try {
    ledger.append({ kind: "run-start", planHash: plan.planHash, startedAt, actor: ledgerActorRecord(actor), orders: readyRows.length, feePercent: plan.fee.percent, feeStatus: plan.fee.status, feeSource: plan.fee.source, cancelWithoutFeeRefund, completionType: code, purgeTime: NEVER_PURGE_EXPIRATION, exchangeId: plan.exchangeId });
  } catch (error) {
    closeLedger();
    throw new ExcludedListingsRefusal("ledger-unavailable", `The ledger file could not be written (${redact(String(error?.message || "error")).slice(0, 120)}), so nothing was changed.`, 409);
  }

  let backupName = "";
  try {
    const backup = await deps.runDuneImpl(config, deps.buildDuneArgs("backupCreate"), { env: { DB_BACKUP_ORIGIN: SWEEP_BACKUP_ORIGIN } });
    backupName = backupNameFrom(backup?.stdout);
    ledger.append({ kind: "backup", name: backupName });
  } catch (error) {
    try { ledger.append({ kind: "run-end", status: "refused", reason: "backup failed" }); } catch { /* best effort */ }
    closeLedger();
    throw new ExcludedListingsRefusal("backup-failed", `The safety backup failed, so nothing was changed: ${redact(String(error?.message || "backup failed")).slice(0, 200)}`, 409);
  }

  const refund = !cancelWithoutFeeRefund;
  const results = [];
  let credited = 0n;
  let stopped = false;
  let guardLost = false;
  for (const row of readyRows) {
    // Before every order: is the guard still ours? If not, nothing else is started.
    if (!stopped && guard && !(await guard.alive())) {
      stopped = true;
      guardLost = true;
      try { ledger.append({ kind: "guard", status: "lost", reason: guard.reason() }); } catch { /* best effort */ }
    }
    if (stopped) {
      results.push({ ...publicRow(row), outcome: "not-attempted", reason: guardLost ? "The run guard was lost (guard lost), so no further order was started. Check that no other sweep is running, then run it again." : "An earlier order failed, so the run stopped. Fix the cause and run it again." });
      continue;
    }
    try {
      const outcome = await sweepOneOrder(ctx, row, { code, refund, templateIds: plan.templateIds, ledger });
      if (outcome.outcome === "done") {
        try { ledger.append({ kind: "order", phase: "committed", orderId: row.orderId }); } catch { /* the DB is committed; the prepared and applied lines already say what was done */ }
        credited += BigInt(outcome.fee || "0");
      } else {
        // Nothing was written to the game for this order, whatever an earlier ledger line of it says.
        try { ledger.append({ kind: "order", phase: "skipped", orderId: row.orderId, reason: outcome.reason }); } catch { /* best effort */ }
      }
      results.push({ ...publicRow(row), outcome: outcome.outcome, reason: outcome.reason, fee: outcome.fee ?? "0" });
    } catch (error) {
      stopped = true;
      const reason = redact(String(error?.message || "failed")).slice(0, 300);
      if (error?.commitUnknown) {
        const unknownReason = `${reason}. Check this order in the game (the Collected tab) and in the ledger before running again: a "prepared" line with no "committed" line means look at the fulfilled orders table.`;
        results.push({ ...publicRow(row), outcome: "unknown", reason: unknownReason });
        try { ledger.append({ kind: "order", phase: "unknown", orderId: row.orderId, reason }); } catch { /* best effort */ }
      } else {
        results.push({ ...publicRow(row), outcome: "failed", reason });
        try { ledger.append({ kind: "order", phase: "failed", orderId: row.orderId, reason }); } catch { /* best effort */ }
      }
    }
  }
  const count = (name) => results.filter((result) => result.outcome === name).length;
  const done = count("done");
  const skipped = count("skipped");
  const failed = count("failed");
  const unknown = count("unknown");
  const notAttempted = count("not-attempted");
  const status = failed > 0 || unknown > 0 || notAttempted > 0 ? "aborted" : skipped > 0 ? "partial" : "done";
  try { ledger.append({ kind: "run-end", status, done, skipped, failed, unknown, notAttempted, creditedSolari: credited.toString() }); } catch { /* best effort */ }
  const ledgerFile = ledger.file || "";
  closeLedger();
  return {
    status, done, skipped, failed, unknown, notAttempted,
    creditedSolari: credited.toString(),
    backup: { taken: true, name: backupName },
    ledgerFile,
    planHash: plan.planHash,
    refused: plan.totals.refused,
    cancelWithoutFeeRefund,
    rows: results,
    message: SELLER_MESSAGE
  };
}

export const excludedListingsInternals = { sweepOneOrder, planHashOf, judgeRow, snapshotDiffers };

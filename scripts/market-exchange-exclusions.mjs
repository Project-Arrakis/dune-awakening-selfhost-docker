#!/usr/bin/env node
// Regenerates runtime/data/market-exchange-exclusions.json, the list of catalog items the game itself keeps off the
// Exchange. Run it after every game update, once the item catalog (runtime/data/admin-items.json) is updated:
//
//   node scripts/market-exchange-exclusions.mjs --items <path to the private game item table, items.json> --build 1.6.0.1
//   node scripts/market-exchange-exclusions.mjs --items <path> --build 1.6.0.1 --check     (exit 1 if the file is stale, 3 if the table is not usable)
//
// Optional: --catalog <path> and --out <path> replace the catalog and output files (used by the tests). --allow-shrink
// accepts a list more than 10 percent smaller than the previous one (otherwise refused). The output is written to a
// temporary file and renamed, so a reader never sees a half-written list.
//
// The game item table is private and is never committed. Only plain item ids are written, restricted to ids that
// exist in the catalog (matched by catalog id or by the catalog's grantId). The "consoleAdditions" list is kept by
// hand and is preserved as it is.
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const GAME_TAGS = ["Items.ExcludeFromExchange", "Items.HideFromExchange"];
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The value after a flag, or "" when there is none. Another flag is never a value (--items --build is a usage error).
function argValue(name) {
  const index = process.argv.indexOf(name);
  const value = index > 0 ? process.argv[index + 1] : "";
  return typeof value === "string" && !value.startsWith("--") ? value : "";
}

const outFile = argValue("--out") ? resolve(argValue("--out")) : resolve(root, "runtime/data/market-exchange-exclusions.json");
const catalogFile = argValue("--catalog") ? resolve(argValue("--catalog")) : resolve(root, "runtime/data/admin-items.json");
const itemsPath = argValue("--items");
const build = argValue("--build");
const check = process.argv.includes("--check");
const allowShrink = process.argv.includes("--allow-shrink");
if (!itemsPath || !build) {
  console.error("Usage: market-exchange-exclusions.mjs --items <game items.json> --build <game build> [--check]");
  process.exit(2);
}

// Exit codes: 0 done or current, 1 stale (--check) or a refused write, 2 usage, 3 the input is not usable (wrong table, 0 ids,
// damaged previous output, a shrink): in --check mode this separates "regenerate it" (1) from "look at the table" (3).
function refuse(message) {
  console.error(`market-exchange-exclusions.mjs: ${message}`);
  process.exit(3);
}

const gameItems = JSON.parse(readFileSync(itemsPath, "utf8"));
const gameRows = Array.isArray(gameItems) ? gameItems : Object.values(gameItems);
// A table with no tags at all is not the item table (or an export that dropped them): writing from it would empty the list.
if (!gameRows.some((item) => Array.isArray(item?.tags))) refuse("the game table has no tags field on any item, so it is not the item table; nothing written");
const taggedGameIds = new Set(gameRows
  .filter((item) => (item.tags || []).some((tag) => GAME_TAGS.includes(tag)))
  .map((item) => String(item.id)));
const catalog = JSON.parse(readFileSync(catalogFile, "utf8"));
const catalogItems = Array.isArray(catalog) ? catalog : (catalog.items || Object.values(catalog));
const game = [];
const gameGrantIds = new Set();
for (const item of catalogItems) {
  const id = String(item.id);
  if (taggedGameIds.has(id)) {
    game.push(id);
  } else if (item.grantId && taggedGameIds.has(String(item.grantId))) {
    // The game tags the grant id; the catalog id is a different spelling of the same item. Both are kept.
    game.push(id);
    gameGrantIds.add(String(item.grantId));
  }
}
game.sort();
if (!game.length) refuse("0 game ids: no catalog item carries a game exclusion tag, so the list would be empty; check the items table and the catalog; nothing written");

// A missing output is a first run. An output that exists but cannot be read, or parses to something that is not an object
// with a consoleAdditions list, is never replaced: its Console additions would be lost.
let firstRun = false;
let previous = {};
let previousProblem = "";
try {
  previous = JSON.parse(readFileSync(outFile, "utf8"));
} catch (error) {
  if (error?.code === "ENOENT") firstRun = true;
  else previousProblem = "is not readable JSON";
}
if (!firstRun && !previousProblem && (previous === null || typeof previous !== "object" || Array.isArray(previous) || !Array.isArray(previous.consoleAdditions))) {
  previousProblem = "has no consoleAdditions list";
}
if (firstRun || previousProblem) previous = {};
const next = {
  comment: "Catalog items the game keeps off the Exchange, plus the Console's own additions. The Console treats every id here as unsafe on every Exchange path (Market Bot seed and buyback, new items, the item picker, CSV plans). Give, fill and add are not affected. Generated by scripts/market-exchange-exclusions.mjs; see docs/console/market-seed-coverage.md.",
  provenance: {
    gameBuild: build,
    gameTags: GAME_TAGS,
    restrictedTo: "ids in runtime/data/admin-items.json (matched by id or grantId; grantIds lists the game ids that matched through a grantId)",
    generator: "scripts/market-exchange-exclusions.mjs",
    input: "the game's item table (private, not in this repository); only the ids are kept",
    gameCount: game.length
  },
  consoleAdditions: previous.consoleAdditions || [],
  game,
  gameGrantIds: [...gameGrantIds].sort()
};
const text = `${JSON.stringify(next, null, 2)}\n`;
if (check) {
  const same = readFileSync(outFile, "utf8").replace(/\r\n/g, "\n") === text;
  console.log(same ? "market-exchange-exclusions.json is current" : "market-exchange-exclusions.json is STALE: regenerate it");
  process.exit(same ? 0 : 1);
}
if (previousProblem) refuse(`the existing output is damaged (it ${previousProblem}), so its consoleAdditions would be lost; repair or remove it first; nothing written`);
// A list far smaller than the last one usually means the wrong table or a catalog that lost items, not a game change.
const previousCount = Array.isArray(previous.game) ? previous.game.length : 0;
if (!allowShrink && previousCount > 0 && game.length < previousCount * 0.9) {
  refuse(`the new list has ${game.length} game ids, the previous one ${previousCount} (a shrink of more than 10 percent); check the items table and the catalog, or pass --allow-shrink; nothing written`);
}
const temporary = `${outFile}.tmp-${process.pid}`;
try {
  writeFileSync(temporary, text);
  renameSync(temporary, outFile);
} catch (error) {
  // For example EPERM on Windows while a reader has the file open: leave no temporary file behind.
  try { unlinkSync(temporary); } catch { /* it was never written */ }
  refuse(`could not write the list (${error?.code || "error"}); nothing written`);
}
console.log(`wrote ${outFile}: ${game.length} game-excluded catalog ids (build ${build}), ${next.consoleAdditions.length} Console additions`);

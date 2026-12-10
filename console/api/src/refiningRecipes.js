import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

// Read-only refining data: the shipped file runtime/data/refining-recipes.json,
// served by GET /api/admin/items/refining. The file lists every game recipe whose
// only station is a refinery and the items those recipes produce. It is shipped
// with the release, never read from a database, and checked here on every load so
// a bad edit fails loudly instead of serving a half-valid answer.

const ID = /^[A-Za-z0-9_./:&-]{1,240}$/;
const FILE = "runtime/data/refining-recipes.json";
const cache = new Map();

function fail(message) {
  throw new Error(`${FILE}: ${message}`);
}

function isId(value) {
  return typeof value === "string" && ID.test(value);
}

function wholeCounts(value, where, { allowEmpty = false } = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${where} must be an object`);
  const entries = Object.entries(value);
  if (!entries.length && !allowEmpty) fail(`${where} must not be empty`);
  for (const [id, count] of entries) {
    if (!isId(id)) fail(`${where} has an invalid item id`);
    if (!Number.isInteger(count) || count < 1) fail(`${where}.${id} must be a whole number of at least 1`);
  }
  return Object.fromEntries(entries);
}

export function validateRefiningRecipes(file) {
  if (!file || typeof file !== "object" || Array.isArray(file)) fail("must be an object");
  if (!Array.isArray(file.refined) || !file.refined.length) fail("refined must be a non-empty list");
  const refined = file.refined.map((id) => {
    if (!isId(id)) fail("refined has an invalid item id");
    return id;
  });
  if (new Set(refined).size !== refined.length) fail("refined has a duplicate");
  if (!Array.isArray(file.recipes) || !file.recipes.length) fail("recipes must be a non-empty list");
  const seen = new Set();
  const produced = new Set();
  const recipes = file.recipes.map((row, index) => {
    const where = `recipes[${index}]`;
    if (!row || typeof row !== "object" || Array.isArray(row)) fail(`${where} must be an object`);
    if (!isId(row.recipe)) fail(`${where}.recipe is invalid`);
    if (seen.has(row.recipe)) fail(`${where}.recipe ${row.recipe} is a duplicate`);
    seen.add(row.recipe);
    if (!isId(row.station)) fail(`${where}.station is invalid`);
    if (typeof row.seconds !== "number" || !Number.isFinite(row.seconds) || row.seconds < 0) fail(`${where}.seconds must be a number of 0 or more`);
    if (!Number.isInteger(row.water) || row.water < 0) fail(`${where}.water must be a whole number of 0 or more`);
    if (row.waterOut !== undefined && (!Number.isInteger(row.waterOut) || row.waterOut < 1)) fail(`${where}.waterOut must be a whole number of at least 1`);
    // A recipe may produce no item at all when it returns water (the ice refinery's water recipe).
    const outputs = wholeCounts(row.outputs, `${where}.outputs`, { allowEmpty: row.waterOut !== undefined });
    for (const id of Object.keys(outputs)) produced.add(id);
    const out = {
      recipe: row.recipe,
      station: row.station,
      seconds: row.seconds,
      water: row.water,
      inputs: wholeCounts(row.inputs, `${where}.inputs`),
      outputs
    };
    if (row.waterOut !== undefined) out.waterOut = row.waterOut;
    return out;
  });
  // The refined list is exactly the items the recipes produce, so the two can never drift apart.
  for (const id of produced) if (!refined.includes(id)) fail(`${id} is produced by a recipe but is not in refined`);
  for (const id of refined) if (!produced.has(id)) fail(`${id} is in refined but no recipe produces it`);
  const source = typeof file.source === "string" ? file.source.slice(0, 200) : "";
  return { source, refined, recipes };
}

export function loadRefiningRecipes(repoRoot) {
  const file = resolve(repoRoot, FILE);
  const stat = statSync(file, { bigint: true });
  const stamp = `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
  const cached = cache.get(file);
  if (cached && cached.stamp === stamp) return cached.answer;
  const answer = validateRefiningRecipes(JSON.parse(readFileSync(file, "utf8")));
  if (cache.size > 16) cache.clear();
  cache.set(file, { stamp, answer });
  return answer;
}

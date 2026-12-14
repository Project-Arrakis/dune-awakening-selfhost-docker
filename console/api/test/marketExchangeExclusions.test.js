// What the Exchange must never carry (issue 1649): everything the game keeps off the Exchange (items tagged
// Items.ExcludeFromExchange or Items.HideFromExchange, as a generated id list) plus the Console's own additions
// (Processed Ice, Solari). One runtime source, honoured by every Exchange path: Market Bot seed and buyback, new items,
// the market item picker, CSV plans and the bot item rows. Give, fill and add are not Exchange paths and must not change.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as overrides from "../src/services/marketItemOverrides.js";
import { csvToPlanRows, importMarketSeedPlanFromCsv } from "../src/services/marketSeedPlans.js";
import { listCatalogItems, resolveCatalogItem } from "../src/adminCatalog.js";
import { planPlayerItemGrant } from "../src/giveItemsSet.js";
import { loadMarketSeedPlan } from "../src/addonSeedJob.js";

const {
  saveMarketItemOverrides,
  readUnsafeTemplateIds,
  readExcludedTemplateIds,
  readMarketItemOverrides,
  listBotItemCatalogPickerItems,
  mergeMarketSeedPlanWithOverrides,
  mergeBuybackSeedPlanWithOverrides
} = overrides;

const REAL_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SRC = join(REAL_ROOT, "console/api/src");
const EXCLUSIONS = "runtime/data/market-exchange-exclusions.json";
const GAME_SAMPLE = "GameTaggedThing"; // stands in for an item the game tags as not exchangeable

function withRepo(run, { exclusions = true, plan = true } = {}) {
  const repo = mkdtempSync(join(tmpdir(), "market-exclusions-"));
  try {
    mkdirSync(join(repo, "runtime/data"), { recursive: true });
    if (plan) {
      writeFileSync(join(repo, "runtime/data/market-seed-plan.json"), JSON.stringify({
        price_multiplier: 1,
        rows: [{ template_id: "Existing1", price: 10, quality_level: 0 }],
        unsafe_template_ids: []
      }));
    }
    if (exclusions) {
      writeFileSync(join(repo, EXCLUSIONS), JSON.stringify({
        consoleAdditions: [{ id: "ProcessedIce", reason: "Console addition: currency" }],
        game: [GAME_SAMPLE]
      }));
    }
    writeFileSync(join(repo, "runtime/data/admin-items.json"), JSON.stringify([
      { id: "GoodWeapon", name: "Good Weapon", category: "weapons", source: "Weapons" },
      { id: "ProcessedIce", name: "Processed Ice", category: "resources", source: "Resources" },
      { id: "GlacialIce", name: "Glacial Ice", category: "resources", source: "Resources" },
      { id: GAME_SAMPLE, name: "Game Tagged Thing", category: "weapons", source: "Weapons" }
    ]));
    return run(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function writeOverridesFile(repo, state) {
  mkdirSync(join(repo, "runtime/generated/market-bot"), { recursive: true });
  writeFileSync(join(repo, "runtime/generated/market-bot/items.json"), JSON.stringify(state));
}

const planRow = (templateId) => ({ templateId, displayName: templateId, price: 10, listings: 1, stackSize: 1, categoryMask: 0, categoryDepth: 0, qualityLevel: 0, kind: "commodity" });
const addedItem = (name) => ({ name, price: 5, listings: 1, stackSize: 1, categoryMask: 0, categoryDepth: 0, qualityLevel: 1, kind: "commodity", enabled: true, durabilityCur: 100, durabilityMax: 100 });

// ---- The Console's own additions: built in, fail closed ----

test("the Console additions are Processed Ice and Solari, and not Glacial Ice", () => {
  assert.deepEqual([...(overrides.CONSOLE_EXCHANGE_ADDITION_IDS || [])].sort(), ["ProcessedIce", "SolarisCoin"]);
});

test("Processed Ice is always unsafe, with or without a plan or an exclusions file, and Glacial Ice never is", () => {
  for (const options of [{}, { plan: false }, { exclusions: false }, { plan: false, exclusions: false }]) {
    withRepo((repo) => {
      const ids = readUnsafeTemplateIds(repo);
      for (const id of ["ProcessedIce", "SolarisCoin"]) assert.ok(ids.includes(id), `${id} ${JSON.stringify(options)}`);
      assert.equal(ids.includes("GlacialIce"), false, `GlacialIce is a farmed resource ${JSON.stringify(options)}`);
    }, options);
  }
});

// ---- The game's list and the file ----

test("the generated file is read at run time: its game ids and any Console addition in it are unsafe", () => {
  withRepo((repo) => {
    const ids = readUnsafeTemplateIds(repo);
    assert.ok(ids.includes(GAME_SAMPLE), "a game-tagged item is unsafe");
    writeFileSync(join(repo, EXCLUSIONS), JSON.stringify({ consoleAdditions: [{ id: "FutureCurrency", reason: "Console addition: x" }], game: ["AnotherTagged"] }));
    const next = readUnsafeTemplateIds(repo);
    assert.ok(next.includes("FutureCurrency") && next.includes("AnotherTagged"), "an edit to the file takes effect");
    assert.equal(next.includes(GAME_SAMPLE), false);
  });
});

test("a damaged exclusions file cannot remove the built-in additions", () => {
  withRepo((repo) => {
    writeFileSync(join(repo, EXCLUSIONS), "{ not json");
    const ids = readUnsafeTemplateIds(repo);
    for (const id of ["ProcessedIce", "SolarisCoin"]) assert.ok(ids.includes(id), id);
  });
});

// ---- Every Exchange path ----

test("the new-item editor refuses Processed Ice and a game-tagged item with a clear message, and still accepts Glacial Ice and ordinary items", () => {
  withRepo((repo) => {
    assert.throws(() => saveMarketItemOverrides(repo, { newItems: { ProcessedIce: { price: 10, listings: 1 } } }), /currency.*never sells/i);
    assert.throws(() => saveMarketItemOverrides(repo, { newItems: { [GAME_SAMPLE]: { price: 10, listings: 1 } } }), /game keeps off the Exchange/i);
    assert.throws(() => saveMarketItemOverrides(repo, { overrides: { ProcessedIce: { 0: { price: 10 } } } }), /cannot be edited/i);
    assert.deepEqual(readMarketItemOverrides(repo), { overrides: {}, newItems: {} }, "nothing was written");
    const saved = saveMarketItemOverrides(repo, { newItems: { GoodWeapon: { price: 250, listings: 1 }, GlacialIce: { price: 30, listings: 2 } } });
    assert.ok(saved.newItems.GoodWeapon && saved.newItems.GlacialIce, "ordinary items and Glacial Ice still save");
  });
});

test("the market item picker hides Processed Ice and game-tagged items but lists Glacial Ice", () => {
  withRepo((repo) => {
    const ids = listBotItemCatalogPickerItems(repo, {}).map((row) => row.itemId).sort();
    assert.deepEqual(ids, ["GlacialIce", "GoodWeapon"]);
  });
});

test("a CSV plan with a Processed Ice or game-tagged row is rejected, through the parser and the real import; a Glacial Ice row is not", () => {
  withRepo((repo) => {
    const unsafe = readUnsafeTemplateIds(repo);
    for (const id of ["ProcessedIce", GAME_SAMPLE]) {
      const csv = `template_id,quality_level,price\nExisting1,0,10\n${id},0,5\n`;
      assert.throws(() => csvToPlanRows(csv, { rows: [] }, unsafe), new RegExp(`unsafe template id.*${id}`), id);
      assert.throws(() => importMarketSeedPlanFromCsv({ repoRoot: repo }, { csvText: csv, name: "Plan", fileName: "plan.csv" }), new RegExp(`unsafe template id.*${id}`), id);
    }
    assert.equal(csvToPlanRows("template_id,price\nGlacialIce,5\n", { rows: [] }, unsafe).length, 1, "Glacial Ice is allowed");
  });
  // The CSV parser applies the built-in additions itself, even when a caller passes an empty list.
  assert.throws(() => csvToPlanRows("template_id,price\nProcessedIce,5\n", { rows: [] }, []), /unsafe template id.*ProcessedIce/);
});

test("seed and buyback merges drop Processed Ice from plan rows and added items even with no unsafe list passed, and keep Glacial Ice", () => {
  const plan = { sourceMultiplier: 1, rows: [planRow("Existing1"), planRow("ProcessedIce"), planRow("GlacialIce")] };
  const state = { overrides: {}, newItems: { ProcessedIce: addedItem("Processed Ice"), Fine: addedItem("Fine") } };
  for (const merge of [mergeMarketSeedPlanWithOverrides, mergeBuybackSeedPlanWithOverrides]) {
    assert.deepEqual(merge(plan, state, []).rows.map((r) => r.templateId).sort(), ["Existing1", "Fine", "GlacialIce"], merge.name);
  }
});

test("a hand-edited overrides file and plan holding Processed Ice and a game-tagged item still seed and buy back without them", () => {
  withRepo((repo) => {
    writeFileSync(join(repo, "runtime/data/market-seed-plan.json"), JSON.stringify({
      price_multiplier: 1,
      rows: [{ template_id: "Existing1", price: 10, quality_level: 0 }, { template_id: "ProcessedIce", price: 3, quality_level: 0 }, { template_id: GAME_SAMPLE, price: 3, quality_level: 0 }],
      unsafe_template_ids: []
    }));
    writeOverridesFile(repo, {
      overrides: { ProcessedIce: { 0: { price: 50 } } },
      newItems: { [GAME_SAMPLE]: addedItem("Game Tagged"), GlacialIce: addedItem("Glacial Ice") }
    });
    const config = { repoRoot: repo };
    const excluded = readExcludedTemplateIds(config);
    for (const id of ["ProcessedIce", GAME_SAMPLE]) assert.ok(excluded.includes(id), `${id} is excluded from seed and buyback`);
    const plan = { sourceMultiplier: 1, rows: [planRow("Existing1"), planRow("ProcessedIce"), planRow(GAME_SAMPLE)] };
    const state = readMarketItemOverrides(repo);
    assert.deepEqual(mergeMarketSeedPlanWithOverrides(plan, state, excluded).rows.map((r) => r.templateId).sort(), ["Existing1", "GlacialIce"]);
    assert.deepEqual(mergeBuybackSeedPlanWithOverrides(plan, state, excluded).rows.map((r) => r.templateId).sort(), ["Existing1", "GlacialIce"]);
  });
});

test("an operator who already saved Processed Ice, Solari or a game-tagged item keeps a working Market Bot: nothing throws, other edits still save, the file is left as it was", () => {
  withRepo((repo) => {
    const saved = { overrides: { ProcessedIce: { 0: { price: 50 } }, SolarisCoin: { 0: { price: 1 } } }, newItems: { [GAME_SAMPLE]: addedItem("Game Tagged"), GoodWeapon: addedItem("Good Weapon") } };
    writeOverridesFile(repo, saved);
    assert.deepEqual(readMarketItemOverrides(repo), saved, "an existing file reads back unchanged");
    // A later, unrelated save still works and does not rewrite or reject the old entries.
    const after = saveMarketItemOverrides(repo, { newItems: { GlacialIce: { price: 30, listings: 1 } } });
    assert.ok(after.newItems.GlacialIce && after.newItems.GoodWeapon);
    assert.ok(after.overrides.ProcessedIce && after.newItems[GAME_SAMPLE], "old entries are not silently deleted from the file");
    // The seed and buyback plans leave them out without an error.
    const excluded = readExcludedTemplateIds({ repoRoot: repo });
    const plan = { sourceMultiplier: 1, rows: [planRow("Existing1"), planRow("ProcessedIce"), planRow("SolarisCoin")] };
    for (const merge of [mergeMarketSeedPlanWithOverrides, mergeBuybackSeedPlanWithOverrides]) {
      assert.deepEqual(merge(plan, readMarketItemOverrides(repo), excluded).rows.map((r) => r.templateId).sort(), ["Existing1", "GlacialIce", "GoodWeapon"], merge.name);
    }
  });
});

// ---- The real files: they agree, and the shipped plan no longer reaches the Exchange with an excluded item ----

const realFile = () => JSON.parse(readFileSync(join(REAL_ROOT, EXCLUSIONS), "utf8"));
const realCatalogIds = () => {
  const catalog = JSON.parse(readFileSync(join(REAL_ROOT, "runtime/data/admin-items.json"), "utf8"));
  return new Set((Array.isArray(catalog) ? catalog : (catalog.items || Object.values(catalog))).map((item) => item.id));
};

test("the real exclusions file is well formed: provenance, catalog ids only, Console additions labelled and separate", () => {
  const file = realFile();
  assert.match(file.provenance.gameBuild, /^\d+\.\d+\.\d+/);
  assert.deepEqual(file.provenance.gameTags, ["Items.ExcludeFromExchange", "Items.HideFromExchange"]);
  assert.equal(file.provenance.generator, "scripts/market-exchange-exclusions.mjs");
  assert.equal(file.provenance.gameCount, file.game.length);
  const catalog = realCatalogIds();
  assert.deepEqual(file.game.filter((id) => !catalog.has(id)), [], "every game id is a catalog id");
  assert.deepEqual(file.consoleAdditions.map((entry) => entry.id).filter((id) => !catalog.has(id)), [], "every Console addition is a catalog id");
  for (const entry of file.consoleAdditions) assert.match(entry.reason, /^Console addition: .{10,}/, entry.id);
  assert.deepEqual([...file.game].sort(), file.game, "sorted, so a regeneration diff is readable");
  assert.equal(new Set(file.game).size, file.game.length, "no duplicates");
});

test("the built-in Console additions and the file's consoleAdditions are the same set (they cannot drift)", () => {
  const inFile = realFile().consoleAdditions.map((entry) => entry.id).sort();
  assert.deepEqual([...(overrides.CONSOLE_EXCHANGE_ADDITION_IDS || [])].sort(), inFile);
});

test("Processed Ice is excluded and Glacial Ice is not, in the real list; a game-tagged item is", () => {
  const unsafe = new Set(readUnsafeTemplateIds(REAL_ROOT));
  assert.ok(unsafe.has("ProcessedIce"));
  assert.ok(unsafe.has("SolarisCoin"));
  assert.equal(unsafe.has("GlacialIce"), false);
  const file = realFile();
  assert.ok(file.game.length > 100 && file.game.every((id) => unsafe.has(id)), "every game-tagged catalog id is unsafe");
});

test("the market-seed-exclusions record agrees: its game-excluded items are in the generated game list", () => {
  const record = JSON.parse(readFileSync(join(REAL_ROOT, "runtime/data/market-seed-exclusions.json"), "utf8"));
  const game = new Set(realFile().game);
  assert.deepEqual(record.items["game-excluded"].filter((id) => !game.has(id)), []);
  // Glacial Ice stays out of the bot plan (a previous decision) but is not an Exchange-wide exclusion.
  assert.ok(record.items["ice-buyback-loop"].includes("GlacialIce"));
});

test("the shipped Market Bot plan, as the seed job builds it, lists no excluded item", () => {
  const unsafe = readUnsafeTemplateIds(REAL_ROOT);
  const seeded = mergeMarketSeedPlanWithOverrides(loadMarketSeedPlan({ repoRoot: REAL_ROOT }), { overrides: {}, newItems: {} }, unsafe).rows;
  const unsafeSet = new Set(unsafe);
  assert.deepEqual(seeded.filter((row) => unsafeSet.has(row.templateId)).map((row) => row.templateId), []);
  assert.ok(seeded.length > 1000, "the plan itself is intact");
});

// ---- Give is not an Exchange path and stays as it was ----

test("giving Processed Ice and Solari still works: the give catalog lists them and a give plan accepts them", () => {
  for (const [query, id] of [["Processed Ice", "ProcessedIce"], ["Solari", "SolarisCoin"]]) {
    assert.ok(listCatalogItems(REAL_ROOT, { q: query, limit: 3000 }).some((item) => item.id === id), `${id} is in the give catalog`);
    assert.equal(resolveCatalogItem(REAL_ROOT, { itemId: id }).itemId, id);
    for (const online of [true, false]) {
      const plan = planPlayerItemGrant({ repoRoot: REAL_ROOT, mockMode: false }, "7001", { itemId: id, quantity: 5 }, { online, actorId: 7001, actionId: "7001" });
      assert.equal(plan.payload.itemId, id);
      assert.equal(plan.payload.quantity, 5);
    }
  }
});

test("only Exchange code reads the exclusion list: give, fill, add, remove, Storage and the admin catalog do not", () => {
  const files = readdirSync(SRC, { recursive: true }).filter((name) => String(name).endsWith(".js")).map(String);
  const reading = files.filter((name) => /market-exchange-exclusions|CONSOLE_EXCHANGE_|readUnsafeTemplateIds|readExcludedTemplateIds/.test(readFileSync(join(SRC, name), "utf8"))).sort();
  // The list itself, the Exchange plan code, the bot jobs and the market routes in server.js.
  assert.deepEqual(reading.map((name) => name.replaceAll("\\", "/")), [
    "addonJobs.js",
    "addonSeedJob.js",
    "server.js",
    "services/marketItemOverrides.js",
    "services/marketSeedPlans.js"
  ]);
  const server = readFileSync(join(SRC, "server.js"), "utf8");
  const uses = [...server.matchAll(/readUnsafeTemplateIds\(config\.repoRoot\)/g)].length;
  assert.equal(uses, 1, "server.js reads it once, for the market bot item list");
});

// Processed Ice is a currency and Glacial Ice is held back with it (a vendor price for either would let buyback
// pay for a free refining loop). The shipped seed plan leaves them out, but the Console must not let them back in
// through the item editor, a CSV plan, a hand-edited overrides file or buyback (issue 1649).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as overrides from "../src/services/marketItemOverrides.js";
import { csvToPlanRows, importMarketSeedPlanFromCsv } from "../src/services/marketSeedPlans.js";

const {
  saveMarketItemOverrides,
  readUnsafeTemplateIds,
  readExcludedTemplateIds,
  readMarketItemOverrides,
  listBotItemCatalogPickerItems,
  mergeMarketSeedPlanWithOverrides,
  mergeBuybackSeedPlanWithOverrides
} = overrides;

const ICE = ["GlacialIce", "ProcessedIce"];
const REAL_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function withRepo(run, { plan = true } = {}) {
  const repo = mkdtempSync(join(tmpdir(), "market-ice-deny-"));
  try {
    mkdirSync(join(repo, "runtime/data"), { recursive: true });
    if (plan) {
      writeFileSync(join(repo, "runtime/data/market-seed-plan.json"), JSON.stringify({
        price_multiplier: 1,
        rows: [{ template_id: "Existing1", price: 10, quality_level: 0 }],
        unsafe_template_ids: []
      }));
    }
    writeFileSync(join(repo, "runtime/data/admin-items.json"), JSON.stringify([
      { id: "GoodWeapon", name: "Good Weapon", category: "weapons", source: "Weapons" },
      { id: "ProcessedIce", name: "Processed Ice", category: "resources", source: "Resources" },
      { id: "GlacialIce", name: "Glacial Ice", category: "resources", source: "Resources" }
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

test("the built-in deny list names Processed Ice and Glacial Ice", () => {
  assert.deepEqual([...(overrides.HARD_DENIED_MARKET_TEMPLATE_IDS || [])].sort(), ICE);
});

test("both ice items are always in the unsafe set, with or without a seed plan or an exclusions file", () => {
  withRepo((repo) => {
    for (const id of ICE) assert.ok(readUnsafeTemplateIds(repo).includes(id), `${id} with a plan`);
  });
  withRepo((repo) => {
    for (const id of ICE) assert.ok(readUnsafeTemplateIds(repo).includes(id), `${id} with no plan`);
  }, { plan: false });
});

test("the exclusions file's ice-buyback-loop list is read too, and a damaged file cannot open the hole", () => {
  withRepo((repo) => {
    writeFileSync(join(repo, "runtime/data/market-seed-exclusions.json"),
      JSON.stringify({ items: { "ice-buyback-loop": ["GlacialIce", "ProcessedIce", "FutureIce"] } }));
    const ids = readUnsafeTemplateIds(repo);
    assert.ok(ids.includes("FutureIce"), "a new ice item added to the file takes effect at runtime");
    for (const id of ICE) assert.ok(ids.includes(id));
    writeFileSync(join(repo, "runtime/data/market-seed-exclusions.json"), "{ not json");
    const damaged = readUnsafeTemplateIds(repo);
    for (const id of ICE) assert.ok(damaged.includes(id), `${id} after the file is damaged`);
  });
});

test("the new-item editor refuses both ice items with a clear message, even when the plan lists nothing unsafe", () => {
  withRepo((repo) => {
    for (const id of ICE) {
      assert.throws(() => saveMarketItemOverrides(repo, { newItems: { [id]: { price: 10, listings: 1 } } }),
        /currency|never be sold|cannot be added/i, id);
      assert.throws(() => saveMarketItemOverrides(repo, { overrides: { [id]: { 0: { price: 10 } } } }), /unsafe|currency|cannot be/i, id);
    }
    assert.deepEqual(readMarketItemOverrides(repo), { overrides: {}, newItems: {} }, "nothing was written");
    const saved = saveMarketItemOverrides(repo, { newItems: { GoodWeapon: { price: 250, listings: 1 } } });
    assert.ok(saved.newItems.GoodWeapon, "an ordinary item still saves");
  });
});

test("the catalog picker does not list either ice item", () => {
  withRepo((repo) => {
    const ids = listBotItemCatalogPickerItems(repo, {}).map((row) => row.itemId).sort();
    assert.deepEqual(ids, ["GoodWeapon"]);
  });
});

test("a CSV plan with an ice row is rejected, through the CSV parser and through the real import", () => {
  const csv = "template_id,quality_level,price\nExisting1,0,10\nProcessedIce,0,5\n";
  assert.throws(() => csvToPlanRows(csv, { rows: [] }, []), /unsafe template id.*ProcessedIce/);
  assert.throws(() => csvToPlanRows("template_id,price\nGlacialIce,5\n", { rows: [] }, []), /unsafe template id.*GlacialIce/);
  withRepo((repo) => {
    assert.throws(() => importMarketSeedPlanFromCsv({ repoRoot: repo }, { csvText: csv, name: "Ice plan", fileName: "ice.csv" }),
      /unsafe template id.*ProcessedIce/);
  });
});

test("seed and buyback merges drop both ice items, from plan rows and from added items, even with no unsafe ids passed", () => {
  const row = (templateId) => ({ templateId, displayName: templateId, price: 10, listings: 1, stackSize: 1, categoryMask: 0, categoryDepth: 0, qualityLevel: 0, kind: "commodity" });
  const plan = { sourceMultiplier: 1, rows: [row("Existing1"), row("ProcessedIce"), row("GlacialIce")] };
  const added = (name) => ({ name, price: 5, listings: 1, stackSize: 1, categoryMask: 0, categoryDepth: 0, qualityLevel: 1, kind: "commodity", enabled: true, durabilityCur: 100, durabilityMax: 100 });
  const state = { overrides: {}, newItems: { ProcessedIce: added("Processed Ice"), GlacialIce: added("Glacial Ice"), Fine: added("Fine") } };
  for (const merge of [mergeMarketSeedPlanWithOverrides, mergeBuybackSeedPlanWithOverrides]) {
    const ids = merge(plan, state, []).rows.map((r) => r.templateId).sort();
    assert.deepEqual(ids, ["Existing1", "Fine"], merge.name);
  }
});

test("a hand-edited overrides file and plan with ice in them still seed and buy back without it", () => {
  withRepo((repo) => {
    writeFileSync(join(repo, "runtime/data/market-seed-plan.json"), JSON.stringify({
      price_multiplier: 1,
      rows: [{ template_id: "Existing1", price: 10, quality_level: 0 }, { template_id: "ProcessedIce", price: 3, quality_level: 0 }],
      unsafe_template_ids: []
    }));
    writeOverridesFile(repo, {
      overrides: { ProcessedIce: { 0: { price: 50 } } },
      newItems: { GlacialIce: { name: "Glacial Ice", category: "resources", qualityLevel: 0, kind: "commodity", stackSize: 1, price: 4, listings: 1, enabled: true, durabilityCur: 100, durabilityMax: 100 } }
    });
    const config = { repoRoot: repo };
    const excluded = readExcludedTemplateIds(config);
    for (const id of ICE) assert.ok(excluded.includes(id), `${id} is excluded from seed and buyback`);
    const plan = { sourceMultiplier: 1, rows: [
      { templateId: "Existing1", displayName: "Existing1", price: 10, listings: 1, stackSize: 1, categoryMask: 0, categoryDepth: 0, qualityLevel: 0, kind: "commodity" },
      { templateId: "ProcessedIce", displayName: "Processed Ice", price: 3, listings: 1, stackSize: 1, categoryMask: 0, categoryDepth: 0, qualityLevel: 0, kind: "commodity" }
    ] };
    const state = readMarketItemOverrides(repo);
    assert.deepEqual(mergeMarketSeedPlanWithOverrides(plan, state, excluded).rows.map((r) => r.templateId), ["Existing1"]);
    assert.deepEqual(mergeBuybackSeedPlanWithOverrides(plan, state, excluded).rows.map((r) => r.templateId), ["Existing1"]);
  });
});

test("the built-in deny list and the exclusions file's ice-buyback-loop list are the same set (they cannot drift)", () => {
  const file = JSON.parse(readFileSync(join(REAL_ROOT, "runtime/data/market-seed-exclusions.json"), "utf8"));
  const inFile = [...file.items["ice-buyback-loop"]].sort();
  assert.deepEqual([...(overrides.HARD_DENIED_MARKET_TEMPLATE_IDS || [])].sort(), inFile);
  // The shipped plan keeps them out too, so the three agree: plan, exclusions file, runtime deny list.
  const plan = JSON.parse(readFileSync(join(REAL_ROOT, "runtime/data/market-seed-plan.json"), "utf8"));
  const planIds = new Set((plan.rows || []).map((r) => r.template_id));
  for (const id of inFile) assert.equal(planIds.has(id), false, `${id} must not be a shipped plan row`);
});

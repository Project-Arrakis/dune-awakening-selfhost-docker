// The Market Bot mirrors the game (#1655): it excludes what the game tags as not exchangeable plus the Console additions
// (Processed Ice, Solari). Of the 32 catalog items that only the bot's own unsafe list excluded, 28 are allowed again and
// 4 stay excluded with a recorded reason (the placeholder rule). None of the 32 got a seed row: none has a price from a
// vendor that sells that exact item, and the four elite NPC weapons are recorded as not seeded.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readUnsafeTemplateIds, readExcludedTemplateIds, mergeMarketSeedPlanWithOverrides } from "../src/services/marketItemOverrides.js";
import { loadMarketSeedPlan } from "../src/addonSeedJob.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const json = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
const plan = () => json("runtime/data/market-seed-plan.json");
const exclusions = () => json("runtime/data/market-exchange-exclusions.json");
const record = () => json("runtime/data/market-seed-exclusions.json");
const catalogIds = () => {
  const catalog = json("runtime/data/admin-items.json");
  return new Set((Array.isArray(catalog) ? catalog : (catalog.items || Object.values(catalog))).map((item) => item.id));
};

const NPC_NOT_SEEDED = ["HarkArEliteNPC", "ScattergunEliteNPC", "SmugDmrParaNPC", "SmugShotEliteNPC"];
// The one reasoned departure from "exactly the game's list": three items whose catalog name is the placeholder XX_Cut,
// and the unreleased Corpse resource (the plan's own generation notes exclude both kinds).
const KEPT_EXCLUDED = ["Combat_Heavy_B1C4_Unique_Top1", "Combat_Light_B1C4_Unique_Helmet1", "Combat_Light_B1C4_Unique_Top1", "Corpse"];
const NO_PRICE_SOURCE = [
  "OrnithopterMediumGenerator_PolarCap_6", "BuggyMining_Polarcap_6", "BuggyGenerator_PolarCap_6", "OrnithopterTransportGenerator_PolarCap_6",
  "BuggyBoost_7", "BuggyChassis_7", "BuggyEngine_7", "BuggyHullFront_7", "BuggyHullBack_7", "BuggyInventory_7", "BuggyLocomotion_7", "BuggyHullBackExtra_7",
  "SandbikeBoost_7", "SandbikeChassis_7", "SandbikeEngine_7", "SandbikeHull_7", "SandbikeScanner_7", "SandbikeInventory_7", "SandbikeLocomotion_7",
  "SandbikeGenerator_PolarCap_6", "OrnithopterLightGenerator_PolarCap_6", "TreadwheelGenerator_PolarCap_6", "Mouse_Corpse", "ChoamStaticCompactorSchematic"
];
const BOT_ONLY_EXCLUDED = [...KEPT_EXCLUDED, ...NPC_NOT_SEEDED, ...NO_PRICE_SOURCE];

test("the 32 bot-only items are accounted for: 4 kept excluded, 4 not seeded, 24 without a price source", () => {
  assert.equal(BOT_ONLY_EXCLUDED.length, 32);
  assert.equal(new Set(BOT_ONLY_EXCLUDED).size, 32);
});

test("the bot's own unsafe list holds no catalog item that the game does not exclude, except the four with a recorded reason", () => {
  const file = exclusions();
  const allowed = new Set([...file.game, ...(file.gameGrantIds || []), ...file.consoleAdditions.map((entry) => entry.id)]);
  const recorded = new Set(record().items["bot-only-exclusion"] || []);
  const catalog = catalogIds();
  const offenders = plan().unsafe_template_ids.filter((id) => catalog.has(id) && !allowed.has(id) && !recorded.has(id));
  assert.deepEqual(offenders, []);
  assert.deepEqual([...recorded].sort(), [...KEPT_EXCLUDED].sort(), "exactly the four are recorded");
  const reason = record().reasons["bot-only-exclusion"];
  assert.ok(reason && reason.decision === "excluded" && /localised name|placeholder/i.test(reason.text), "the record gives the placeholder-rule reason");
  for (const id of recorded) assert.ok(plan().unsafe_template_ids.includes(id), `${id} is on the plan's unsafe list`);
});

test("the 28 other bot-only items are not excluded any more; the four kept ones and Processed Ice and Solari are", () => {
  const unsafePlan = new Set(plan().unsafe_template_ids);
  const runtime = new Set(readUnsafeTemplateIds(ROOT));
  const allowedAgain = BOT_ONLY_EXCLUDED.filter((id) => !KEPT_EXCLUDED.includes(id));
  assert.equal(allowedAgain.length, 28);
  assert.deepEqual(allowedAgain.filter((id) => unsafePlan.has(id)), []);
  assert.deepEqual(allowedAgain.filter((id) => runtime.has(id)), []);
  for (const id of [...KEPT_EXCLUDED, "ProcessedIce", "SolarisCoin"]) assert.ok(runtime.has(id), `${id} stays excluded`);
});

test("none of the 32 has a plan row (no price was invented), and every item is recorded once with its reason", () => {
  const rows = new Set(plan().rows.map((row) => row.template_id));
  assert.deepEqual(BOT_ONLY_EXCLUDED.filter((id) => rows.has(id)), []);
  const groups = { "bot-only-exclusion": KEPT_EXCLUDED, "not-seeded": NPC_NOT_SEEDED, "no-price-source": NO_PRICE_SOURCE };
  for (const [code, ids] of Object.entries(groups)) {
    assert.deepEqual([...(record().items[code] || [])].sort(), [...ids].sort(), `${code} lists exactly its items`);
    assert.ok(record().reasons[code]?.text, `${code} has a reason`);
  }
  assert.equal(record().reasons["not-seeded"].decision, "excluded");
  assert.match(record().reasons["not-seeded"].text, /NPC/);
  assert.equal(record().reasons["no-price-source"].decision, "candidate");
  assert.doesNotMatch(record().reasons["no-price-source"].text, /hand-edited/i, "no claim about how the plan is regenerated that this change does not keep");
});

test("a Polar Cap row always carries its content pack, so a default server does not list it", () => {
  const missing = plan().rows.filter((row) => /PolarCap/i.test(row.template_id) && !row.content).map((row) => row.template_id);
  assert.deepEqual(missing, []);
});

test("the seed job's own plan, with the exclusions the seed job really uses, lists no excluded item and none of the 32", () => {
  const config = { repoRoot: ROOT };
  const excluded = new Set(readExcludedTemplateIds(config));
  const seedPlan = loadMarketSeedPlan(config);
  const seeded = mergeMarketSeedPlanWithOverrides(seedPlan, { overrides: {}, newItems: {} }, [...excluded]).rows.map((row) => row.templateId);
  assert.ok(seeded.length > 1000);
  assert.deepEqual(seeded.filter((id) => excluded.has(id)), []);
  assert.deepEqual(seeded.filter((id) => BOT_ONLY_EXCLUDED.includes(id)), []);
  assert.equal(seeded.includes("ProcessedIce"), false);
});

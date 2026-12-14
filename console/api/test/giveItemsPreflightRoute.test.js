import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// server.js is an entrypoint, so this reads its source (same technique as vehicleRouteStatus.test.js).
// Issue 1578: Give Multiple Items grants one item at a time, so an augment the grant check rejects on a later item
// used to leave the earlier items already granted (a half set). The whole request must be checked first.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const serverSource = readFileSync(resolve(repoRoot, "console/api/src/server.js"), "utf8");

function routeBody(name) {
  const start = serverSource.indexOf(`async function ${name}(`);
  assert.notEqual(start, -1, `${name} not found in server.js`);
  const end = serverSource.indexOf("\n}\n", start);
  assert.notEqual(end, -1, `could not find the end of ${name}`);
  return serverSource.slice(start, end);
}

test("give-items checks every item's augments before it grants the first item", () => {
  const body = routeBody("giveItemsRoute");
  const preflight = body.indexOf("duneDb.preflightItemAugments(");
  const firstGrant = body.indexOf("grantPlayerItem(");
  assert.notEqual(preflight, -1, "giveItemsRoute must call duneDb.preflightItemAugments");
  assert.notEqual(firstGrant, -1);
  assert.ok(preflight < firstGrant, "the preflight must run before the first grantPlayerItem call");
});

test("give-items hands the preflight each item's grades as well as its augments, for items without augments too", () => {
  const body = routeBody("giveItemsRoute");
  const start = body.indexOf("duneDb.preflightItemAugments(");
  const before = body.slice(0, start);
  assert.match(before, /augmentQuality:\s*item\??\.augmentQuality/);
  assert.match(before, /quality:\s*item\??\.quality \?\? item\??\.grade/);
  assert.doesNotMatch(before, /if \(!Array\.isArray\(item\?\.augments\) \|\| item\.augments\.length === 0\) continue;/, "items without augments must still reach the preflight");
});

test("give-items answers a refused set with 400, an error naming the item, and no per-item results", () => {
  const body = routeBody("giveItemsRoute");
  const start = body.indexOf("duneDb.preflightItemAugments(");
  const refusal = body.slice(start, body.indexOf("grantPlayerItem(", start));
  assert.match(refusal, /catch\s*\(error\)/);
  assert.match(refusal, /json\(res, 400,/);
  assert.match(refusal, /failedIndex/);
  assert.match(refusal, /results:\s*\[\]/);
  assert.match(refusal, /return/);
});

test("give-items skips the preflight check for an item the catalog cannot resolve, leaving that to the per-item path", () => {
  const body = routeBody("giveItemsRoute");
  const start = body.indexOf("duneDb.preflightItemAugments(");
  const before = body.slice(0, start);
  assert.match(before, /resolveCatalogItem\(/);
});

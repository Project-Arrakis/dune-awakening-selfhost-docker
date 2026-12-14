import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// server.js is an entrypoint, so this only checks the wiring (same technique as vehicleRouteStatus.test.js). What the
// set does on a refusal is tested by running it with a spy in giveItemsSet.test.js: that is where "nothing was
// granted" is proved. Issue 1578.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const serverSource = readFileSync(resolve(repoRoot, "console/api/src/server.js"), "utf8");

function routeBody(name) {
  const start = serverSource.indexOf(`async function ${name}(`);
  assert.notEqual(start, -1, `${name} not found in server.js`);
  const end = serverSource.indexOf("\n}\n", start);
  assert.notEqual(end, -1, `could not find the end of ${name}`);
  return serverSource.slice(start, end);
}

test("give-items hands the whole set to runGiveItemsSet with the real grant, and answers what it returns", () => {
  const body = routeBody("giveItemsRoute");
  assert.match(body, /runGiveItemsSet\(\{[^}]*items: body\.items[^}]*grant: grantPlayerItem/);
  assert.match(body, /json\(res, outcome\.status, outcome\.body\)/);
  assert.doesNotMatch(body, /grantPlayerItem\(playerId, item/, "the route must not grant items itself");
});

test("the single-item grant plans through the same function as the set", () => {
  assert.match(serverSource, /async function grantPlayerItem\(playerId, item, target, plan = planPlayerItemGrant\(grantContext\(\), playerId, item, target\)\)/);
});

test("a refused set is recorded in the admin history for the Admin Tools page, as a failed row", () => {
  const body = routeBody("giveItemsRoute");
  const refusal = body.slice(body.indexOf("if (outcome.refused)"), body.indexOf("audit(config, req, \"players.give-items\", { playerId, count: body.items.length, ok: outcome.ok"));
  assert.match(refusal, /recordAdminHistory\([^)]*result: "failed"/);
});

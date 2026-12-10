import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createApiKeyStore } from "../src/apiKeys.js";
import { withConsole } from "../test-support/appearanceConsole.js";

// The refining route over real HTTP: the shipped data, the items read scope, GET only.

test("real HTTP, authentication off: GET answers the shipped refining data", { timeout: 90000 }, async (t) => {
  await withConsole(t, {}, async ({ call, logs }) => {
    const response = await call("GET", "/api/admin/items/refining");
    assert.equal(response.status, 200, `${response.text}\n${logs()}`);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(Object.keys(response.body), ["source", "refined", "recipes"]);
    assert.ok(response.body.refined.includes("CopperBar"));
    const copper = response.body.recipes.find((row) => row.recipe === "LargeCopperBar_Recipe");
    assert.deepEqual(copper, { recipe: "LargeCopperBar_Recipe", station: "LargeOreRefinery", seconds: 3, water: 0, inputs: { AzuriteOre: 2 }, outputs: { CopperBar: 1 } });
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const refused = await call(method, "/api/admin/items/refining");
      assert.ok(refused.status >= 400 && refused.status < 500, `${method} answered ${refused.status}`);
    }
  });
});

test("real HTTP with authentication on: no credentials 401, a key without the items scope 403, an admin read key 200", { timeout: 120000 }, async (t) => {
  const keys = {};
  await withConsole(t, {
    env: { ADMIN_AUTH_DISABLED: "0", ADMIN_PASSWORD: "Fixture-Refining-Password-123", ADMIN_ALLOWED_IPS: "", DUNE_CONFIGURED_ADMIN_ALLOWED_IPS: "", ADMIN_SECURE_COOKIES: "0" },
    beforeStart: async ({ root }) => {
      mkdirSync(join(root, "runtime/secrets"), { recursive: true });
      const store = createApiKeyStore({ file: join(root, "runtime/secrets/api-keys.json") });
      keys.read = (await store.create({ name: "admin read", scopes: { admin: "read" } })).secret;
      keys.playersOnly = (await store.create({ name: "players only", scopes: { players: "read" } })).secret;
    }
  }, async ({ call, logs }) => {
    const as = (key) => ({ headers: { authorization: `Bearer ${key}` } });
    const path = "/api/admin/items/refining";
    assert.equal((await call("GET", path)).status, 401, `no credentials\n${logs()}`);
    const ok = await call("GET", path, as(keys.read));
    assert.equal(ok.status, 200, `${ok.text}\n${logs()}`);
    assert.ok(ok.body.recipes.length > 0);
    assert.equal((await call("GET", path, as(keys.playersOnly))).status, 403);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const refused = await call(method, path, as(keys.read));
      assert.ok([403, 404, 405].includes(refused.status), `${method} with a read key answered ${refused.status}`);
    }
  });
});

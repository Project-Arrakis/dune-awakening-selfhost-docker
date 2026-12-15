// Excluded listings sweep (#1651): the two routes over real HTTP through the real server.js, with
// authentication ON: status codes, CSRF, API keys refused, audit rows, the rate limit and the
// shipped refusal (the cancel code table is empty, so apply is refused on every build).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestConsole } from "../test-support/consoleHttp.js";
import { pgConnectionConfig, withIsolatedDatabase } from "../test-support/pgIntegrationDb.js";

const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(API_ROOT, "../..");
const PASSWORD = "route-test-password-123";
const PHRASE = "CANCEL EXCLUDED LISTINGS";

function makeRepoRoot() {
  const repoRoot = mkdtempSync(join(tmpdir(), "dune-excluded-routes-"));
  mkdirSync(join(repoRoot, "runtime/generated"), { recursive: true });
  mkdirSync(join(repoRoot, "console/web/dist"), { recursive: true });
  symlinkSync(resolve(REPO_ROOT, "runtime/data"), join(repoRoot, "runtime/data"));
  writeFileSync(join(repoRoot, "VERSION"), "test\n");
  return repoRoot;
}

function pgEnv(database) {
  const cfg = pgConnectionConfig(database);
  if (cfg.connectionString) {
    const url = new URL(cfg.connectionString);
    url.pathname = `/${database}`;
    return { ADMIN_DATABASE_URL: url.toString() };
  }
  return { DUNE_DB_HOST: cfg.host, DUNE_DB_PORT: String(cfg.port), DUNE_DB_NAME: database, DUNE_DB_USER: cfg.user, DUNE_DB_PASSWORD: cfg.password };
}

async function withConsole(t, run) {
  return withIsolatedDatabase(t, { namePrefix: "dune_excluded_routes", unavailableLabel: "the excluded listings route test" }, async (pool, database) => {
    const repoRoot = makeRepoRoot();
    const { ready, stop, getOutput } = startTestConsole({
      DUNE_DOCKER_DIR: repoRoot, ADMIN_PASSWORD: PASSWORD, ADMIN_SECURE_COOKIES: "0",
      ADMIN_STATIC_DIR: join(repoRoot, "console/web/dist"), ...pgEnv(database)
    });
    try {
      const base = await ready;
      const call = async (method, path, { cookie, csrf, body, bearer } = {}) => {
        const headers = { "content-type": "application/json" };
        if (cookie) headers.cookie = `asc_session=${cookie}`;
        if (csrf) headers["x-csrf-token"] = csrf;
        if (bearer) headers.authorization = `Bearer ${bearer}`;
        const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        let json = null;
        try { json = await response.json(); } catch { /* no body */ }
        return { status: response.status, body: json };
      };
      const loginResponse = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) });
      const login = await loginResponse.json();
      const cookie = (loginResponse.headers.getSetCookie() || []).map((entry) => entry.split(";")[0]).find((entry) => entry.startsWith("asc_session="))?.slice("asc_session=".length);
      assert.ok(cookie && login.csrfToken, `login worked: ${getOutput().slice(-500)}`);
      const audit = () => {
        const path = join(repoRoot, "runtime/generated/web-admin-audit.jsonl");
        return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
      };
      await run({ call, cookie, csrf: login.csrfToken, audit, repoRoot });
    } finally {
      await stop();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
}

test("both routes need a signed-in session; a state change needs the CSRF token", async (t) => {
  await withConsole(t, async ({ call, cookie, csrf }) => {
    assert.equal((await call("GET", "/api/exchange/excluded-listings")).status, 401);
    assert.equal((await call("POST", "/api/exchange/excluded-listings/apply", { body: { confirmation: PHRASE } })).status, 401);
    const noCsrf = await call("POST", "/api/exchange/excluded-listings/apply", { cookie, body: { confirmation: PHRASE } });
    assert.equal(noCsrf.status, 403, "no CSRF token, no apply");
    const preview = await call("GET", "/api/exchange/excluded-listings", { cookie });
    assert.equal(preview.status, 200);
    assert.equal(typeof preview.body.supported, "boolean");
    assert.ok(csrf);
  });
});

test("apply refusals map to their HTTP status and code, and every call is audited without the session id", async (t) => {
  await withConsole(t, async ({ call, cookie, csrf, audit }) => {
    const wrongPhrase = await call("POST", "/api/exchange/excluded-listings/apply", { cookie, csrf, body: { confirmation: "cancel", planHash: "x" } });
    assert.equal(wrongPhrase.status, 400);
    assert.equal(wrongPhrase.body.code, "bad-confirmation");
    // the shipped table is empty: the right phrase is still refused on every game build
    const unverified = await call("POST", "/api/exchange/excluded-listings/apply", { cookie, csrf, body: { confirmation: PHRASE, planHash: "x" } });
    assert.equal(unverified.status, 409);
    assert.equal(unverified.body.code, "cancel-code-unverified");
    assert.match(unverified.body.error, /cancel code not verified/);

    const rows = audit().filter((row) => row.action === "exchange.sweep");
    assert.ok(rows.length >= 2, JSON.stringify(rows));
    const applyRows = rows.filter((row) => row.detail?.op === "apply");
    assert.equal(applyRows.length, 2);
    assert.ok(applyRows.every((row) => row.detail.ok === false));
    assert.deepEqual(applyRows.map((row) => row.detail.code), ["bad-confirmation", "cancel-code-unverified"]);
    assert.ok(applyRows.every((row) => row.principal?.type === "session"));
    assert.doesNotMatch(JSON.stringify(rows), new RegExp(cookie.slice(0, 16)), "the session id is not in the audit rows");
  });
});

test("an API key can never preview or run the sweep, whatever its exchange scope", async (t) => {
  await withConsole(t, async ({ call, cookie, csrf }) => {
    const created = await call("POST", "/api/settings/api-keys", { cookie, csrf, body: { name: "sweep test", scopes: { exchange: "write" } } });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const secret = created.body.secret;
    assert.ok(secret);
    assert.equal((await call("GET", "/api/exchange/excluded-listings", { bearer: secret })).status, 403);
    assert.equal((await call("POST", "/api/exchange/excluded-listings/apply", { bearer: secret, body: { confirmation: PHRASE, planHash: "x" } })).status, 403);
  });
});

test("the apply route is rate limited like every other admin change", async (t) => {
  await withConsole(t, async ({ call, cookie, csrf }) => {
    const statuses = [];
    for (let n = 0; n < 30; n += 1) {
      statuses.push((await call("POST", "/api/exchange/excluded-listings/apply", { cookie, csrf, body: { confirmation: "no", planHash: "x" } })).status);
    }
    assert.ok(statuses.includes(429), `a 429 appears: ${statuses.join(",")}`);
    assert.equal(statuses[0], 400);
  });
});

test("F8: the preview is rate limited too (each one reads the fee settings of every partition), separately from apply", async (t) => {
  await withConsole(t, async ({ call, cookie }) => {
    const statuses = [];
    let limited = null;
    for (let n = 0; n < 30; n += 1) {
      const answer = await call("GET", "/api/exchange/excluded-listings", { cookie });
      statuses.push(answer.status);
      if (answer.status === 429 && !limited) limited = answer;
    }
    assert.equal(statuses[0], 200);
    assert.ok(statuses.includes(429), `a 429 appears: ${statuses.join(",")}`);
    // L6: a read is not an "admin change": its refusal has its own words.
    assert.match(JSON.stringify(limited.body ?? limited.json ?? limited.text ?? ""), /Too many previews/);
    assert.doesNotMatch(JSON.stringify(limited.body ?? limited.json ?? limited.text ?? ""), /admin changes/);
  });
});

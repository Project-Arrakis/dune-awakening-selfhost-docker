import nodeTest from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuth } from "../src/auth.js";
import { createKynesMapProxy, isKynesMapPath, kynesMapEnabled, kynesMapPort, kynesUpstreamPath } from "../src/services/kynesMapProxy.js";
import { api, getFreePort, listenOn, login, startConsole, stopProcess, test, waitForHealth } from "../test-support/consoleHarness.js";

// The proxy to the Kynes map (issue #1870). One test per security requirement of the design review: every one of them runs
// over real sockets, with a stand-in map that records what reached it.

const FRAMING = "default-src 'none'; script-src 'self'; frame-ancestors 'self'";
const MAP_HEADERS = { "content-security-policy": FRAMING, "x-frame-options": "SAMEORIGIN", "content-type": "text/html; charset=utf-8" };

function request(port, path, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    // node:http sends the path as it is given: fetch would tidy "/../" away before the proxy ever saw it.
    const req = http.request({ host: "127.0.0.1", port, path, method, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

// A stream whose first bytes have arrived. `closed` settles when the proxy ends it.
function openStream(port, headers, path = "/kynes/api/map/stream?map=HaggaBasin") {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, headers, agent: false }, (res) => {
      const closed = new Promise((done) => { res.on("close", done); res.on("error", done); });
      res.once("data", (chunk) => resolve({ status: res.statusCode, first: String(chunk), closed, abort: () => req.destroy() }));
      if (res.statusCode !== 200) res.on("end", () => resolve({ status: res.statusCode, first: "", closed, abort: () => {} }));
    });
    req.on("error", reject);
  });
}

const close = (server) => new Promise((done) => { server.close(done); server.closeAllConnections(); });

// A stand-in map and a front door that does nothing but call the proxy.
async function setup(t, { answer, enabled = true, evaluate = (session, action) => action === "maps:read" && ["owner", "admin", "moderator", "player"].includes(session?.tier), clientAddress, ...options } = {}) {
  const seen = [];
  const streams = new Set();
  const map = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    if (answer) return answer(req, res);
    if (req.url.startsWith("/kynes/api/map/stream")) {
      res.writeHead(200, { ...MAP_HEADERS, "content-type": "text/event-stream" });
      res.write("event: snap\ndata: {}\n\n");
      streams.add(res);
      res.on("close", () => streams.delete(res));
      return undefined;
    }
    res.writeHead(200, MAP_HEADERS);
    return res.end(req.method === "HEAD" ? undefined : "map page");
  });
  const mapPort = await getFreePort();
  await listenOn(map, mapPort);
  const auth = createAuth({ sessionSecret: randomBytes(32).toString("base64url"), adminPassword: "x", authDisabled: false });
  const proxy = createKynesMapProxy({ enabled, port: mapPort, peekSession: auth.peekSession, evaluate, clientAddress: clientAddress || (() => "198.51.100.7"), ...options });
  const front = http.createServer((req, res) => (proxy.handles(req) ? proxy.handle(req, res) : res.writeHead(299).end("not the map")));
  const port = await getFreePort();
  await listenOn(front, port);
  t.after(async () => { await close(front); await close(map); });
  const as = (tier, extra = {}) => {
    const session = auth.makeSession({ tier, ...extra });
    return { session, headers: { cookie: `asc_session=${encodeURIComponent(session.cookie)}` } };
  };
  return { port, mapPort, seen, streams, auth, proxy, as };
}

test("off by default: the map is not reached, signed in or not", async (t) => {
  assert.equal(kynesMapEnabled({}), false);
  assert.equal(kynesMapEnabled({ DUNE_KYNES_MAP: "0" }), false);
  assert.equal(kynesMapEnabled({ DUNE_KYNES_MAP: "yes" }), false);
  assert.equal(kynesMapEnabled({ DUNE_KYNES_MAP: "1" }), true);
  const s = await setup(t, { enabled: false });
  assert.equal((await request(s.port, "/kynes/", s.as("owner"))).status, 404);
  assert.equal(s.seen.length, 0);
});

test("no session: the page, a script, a picture and the stream are all refused before the map is asked", async (t) => {
  const s = await setup(t);
  for (const path of ["/kynes", "/kynes/", "/kynes/js/main.js", "/kynes/assets/hagga-basin.webp", "/kynes/api/map/config", "/kynes/api/map/stream?map=HaggaBasin", "/kynes/healthz"]) {
    assert.equal((await request(s.port, path)).status, 401, path);
    assert.equal((await request(s.port, path, { headers: { cookie: "asc_session=forged.forged" } })).status, 401, path);
    // An API key is not a browser session: the map has its own.
    assert.equal((await request(s.port, path, { headers: { authorization: "Bearer dak_0123456789" } })).status, 401, path);
  }
  assert.equal(s.seen.length, 0);
});

test("a signed-in session with maps:read gets the page", async (t) => {
  const s = await setup(t);
  for (const tier of ["owner", "admin", "moderator"]) {
    const res = await request(s.port, "/kynes/", s.as(tier));
    assert.equal(res.status, 200, tier);
    assert.equal(res.body, "map page");
  }
});

test("a session without maps:read is refused on every path", async (t) => {
  const s = await setup(t, { evaluate: () => false });
  for (const path of ["/kynes/", "/kynes/js/main.js", "/kynes/api/map/stream?map=HaggaBasin"]) {
    assert.equal((await request(s.port, path, s.as("admin"))).status, 403, path);
  }
  assert.equal(s.seen.length, 0);
});

test("the player tier is refused even when a saved policy grants it maps:read", async (t) => {
  const s = await setup(t, { evaluate: () => true });
  for (const tier of ["player", "observer", "enroll", "anything-new"]) {
    assert.equal((await request(s.port, "/kynes/", s.as(tier))).status, 403, tier);
  }
  // A session that is still setting up its second factor, whatever tier it carries.
  assert.equal((await request(s.port, "/kynes/", s.as("owner", { scope: "enroll" }))).status, 403);
  assert.equal(s.seen.length, 0);
});

test("GET and HEAD only", async (t) => {
  const s = await setup(t);
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    const res = await request(s.port, "/kynes/auth/logout", { method, ...s.as("owner") });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.allow, "GET, HEAD");
  }
  assert.equal(s.seen.length, 0);
  const head = await request(s.port, "/kynes/", { method: "HEAD", ...s.as("owner") });
  assert.equal(head.status, 200);
  assert.equal(s.seen[0].method, "HEAD");
});

test("path traversal, encoded or not, never reaches the map", async (t) => {
  const s = await setup(t);
  const bad = [
    "/kynes/../api/database/tables", "/kynes/..", "/kynes/./x", "/kynes/js/../../x", "/kynes/%2e%2e/x", "/kynes/%2E%2E%2Fx", "/kynes/..%2fx",
    "/kynes/js%2fmain.js", "/kynes/%252e%252e/x", "/kynes/..\\x", "/kynes/%5c..%5cx", "/kynes//evil.example/x", "/kynes/a;b", "/kynes/x%00", "/kynes/@evil.example",
    `/kynes/${"a".repeat(600)}`, `/kynes/api/map/data?map=${"a".repeat(2000)}`, "/kynes/api/map/data?map=%0d%0aSet-Cookie:x"
  ];
  for (const path of bad) assert.equal((await request(s.port, path, s.as("owner"))).status, 404, path);
  assert.equal(s.seen.length, 0);
});

nodeTest("only the map's own path belongs to the proxy, and the query goes on unchanged", () => {
  for (const url of ["/kynes", "/kynes/", "/kynes?x=1", "/kynes/js/main.js"]) assert.equal(isKynesMapPath(url), true, url);
  for (const url of ["/", "/kynesx", "/api/kynes/", "/KYNES/", "http://evil.example/kynes/", undefined]) assert.equal(isKynesMapPath(url), false, String(url));
  assert.equal(kynesUpstreamPath("/kynes/api/map/data?map=HaggaBasin-37&nodes=apart"), "/kynes/api/map/data?map=HaggaBasin-37&nodes=apart");
  assert.equal(kynesUpstreamPath("/kynes"), null);
});

test("one fixed upstream: the request cannot choose the host, and the port setting cannot name one", async (t) => {
  assert.equal(kynesMapPort({}), 3102);
  assert.equal(kynesMapPort({ DUNE_KYNES_MAP_PORT: "3199" }), 3199);
  for (const bad of ["evil.example", "3102@evil.example", "0", "65536", "31 02", "-1", "3102/x"]) assert.equal(kynesMapPort({ DUNE_KYNES_MAP_PORT: bad }), null, bad);
  const s = await setup(t);
  const { headers } = s.as("owner");
  await request(s.port, "/kynes/", { headers: { ...headers, host: "evil.example", "x-forwarded-host": "evil.example" } });
  assert.equal(s.seen.length, 1);
  assert.equal(s.seen[0].headers.host, `127.0.0.1:${s.mapPort}`);
  assert.equal(s.seen[0].headers["x-forwarded-host"], undefined);
});

test("a bad port setting answers 503 instead of guessing", async (t) => {
  const s = await setup(t, { port: null });
  assert.equal((await request(s.port, "/kynes/", s.as("owner"))).status, 503);
});

test("the Console's cookie, Authorization and CSRF header are not sent on, nor anything else but the listed headers", async (t) => {
  const s = await setup(t);
  const { headers, session } = s.as("owner");
  await request(s.port, "/kynes/", { headers: {
    ...headers, authorization: "Bearer dak_secret", "x-csrf-token": session.csrf, "proxy-authorization": "Basic eA==", "x-dune-tls-signature": "a", referer: "http://console/secret",
    accept: "text/html", "accept-encoding": "gzip", "if-none-match": '"x"', "last-event-id": "4"
  } });
  const got = s.seen[0].headers;
  assert.deepEqual(Object.keys(got).sort(), ["accept", "accept-encoding", "connection", "host", "if-none-match", "last-event-id", "x-dune-map-client"]);
  assert.equal(JSON.stringify(s.seen).includes(session.id), false);
});

test("the visitor's address goes in the header the map trusts, and a value of the visitor's own does not", async (t) => {
  const s = await setup(t, { clientAddress: () => "::ffff:203.0.113.9" });
  const { headers } = s.as("owner");
  await request(s.port, "/kynes/", { headers: { ...headers, "x-dune-map-client": "192.0.2.1", "x-forwarded-for": "192.0.2.1" } });
  assert.equal(s.seen[0].headers["x-dune-map-client"], "203.0.113.9");
  assert.equal(s.seen[0].headers["x-forwarded-for"], undefined);
  // The map trusts the same name in the Compose file.
  assert.match(readFileSync(new URL("../../../docker-compose.kynes-map.yml", import.meta.url), "utf8"), /KYNES_CLIENT_IP_HEADER: x-dune-map-client\n\s+KYNES_CLIENT_IP_HEADER_OVERWRITTEN: "1"/);
});

test("an address that is not one is left out", async (t) => {
  const s = await setup(t, { clientAddress: () => "not an address" });
  await request(s.port, "/kynes/", s.as("owner"));
  assert.equal(s.seen[0].headers["x-dune-map-client"], undefined);
});

test("Set-Cookie from the map is dropped, with every header that is not listed", async (t) => {
  const s = await setup(t, { answer: (_req, res) => { res.writeHead(200, { ...MAP_HEADERS, "set-cookie": ["asc_session=evil; Path=/", "b=2"], "clear-site-data": "*", "x-powered-by": "x", "service-worker-allowed": "/", "access-control-allow-origin": "*" }); res.end("ok"); } });
  const res = await request(s.port, "/kynes/", s.as("owner"));
  assert.equal(res.status, 200);
  for (const name of ["set-cookie", "clear-site-data", "x-powered-by", "service-worker-allowed", "access-control-allow-origin"]) assert.equal(res.headers[name], undefined, name);
});

test("the map's own framing headers are kept", async (t) => {
  const s = await setup(t);
  const res = await request(s.port, "/kynes/", s.as("owner"));
  assert.equal(res.headers["content-security-policy"], FRAMING);
  assert.equal(res.headers["x-frame-options"], "SAMEORIGIN");
});

test("an answer without framing headers gets the Console's, which refuse a frame", async (t) => {
  const s = await setup(t, { answer: (_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("bare"); } });
  const res = await request(s.port, "/kynes/", s.as("owner"));
  assert.match(res.headers["content-security-policy"], /frame-ancestors 'none'/);
  assert.equal(res.headers["x-frame-options"], "DENY");
});

test("a shared cache may not keep what sits behind the login", async (t) => {
  let cacheControl = "public, max-age=86400";
  const s = await setup(t, { answer: (_req, res) => { res.writeHead(200, { ...MAP_HEADERS, ...(cacheControl ? { "cache-control": cacheControl } : {}) }); res.end("x"); } });
  assert.equal((await request(s.port, "/kynes/assets/a.webp", s.as("owner"))).headers["cache-control"], "private, max-age=86400");
  cacheControl = "no-cache";
  assert.equal((await request(s.port, "/kynes/", s.as("owner"))).headers["cache-control"], "private, no-cache");
  cacheControl = "";
  assert.equal((await request(s.port, "/kynes/", s.as("owner"))).headers["cache-control"], "no-store");
});

test("a redirect from the map is not passed on, 304 is", async (t) => {
  let status = 302;
  const s = await setup(t, { answer: (_req, res) => { res.writeHead(status, { ...MAP_HEADERS, location: "https://evil.example/" }); res.end(); } });
  const res = await request(s.port, "/kynes/x", s.as("owner"));
  assert.equal(res.status, 502);
  assert.equal(res.headers.location, undefined);
  status = 304;
  assert.equal((await request(s.port, "/kynes/x", s.as("owner"))).status, 304);
});

test("sign-out ends an open stream", async (t) => {
  const s = await setup(t, { recheckMs: 25 });
  const { headers, session } = s.as("owner");
  const stream = await openStream(s.port, headers);
  assert.match(stream.first, /event: snap/);
  assert.equal(s.streams.size, 1);
  s.auth.invalidateSession(session.id);
  await stream.closed;
  assert.equal((await openStream(s.port, headers)).status, 401);
  assert.equal(s.proxy.open(), 0);
});

test("a permission taken away ends an open stream", async (t) => {
  let allowed = true;
  const s = await setup(t, { recheckMs: 25, evaluate: () => allowed });
  const stream = await openStream(s.port, s.as("moderator").headers);
  allowed = false;
  await stream.closed;
  assert.equal(s.proxy.open(), 0);
});

test("an open stream does not renew the login", async (t) => {
  const s = await setup(t, { recheckMs: 10 });
  const { headers, session } = s.as("owner");
  const before = s.auth.peekSessionById(session.id).expiresAt;
  const stream = await openStream(s.port, headers);
  await new Promise((done) => setTimeout(done, 80));
  assert.equal(s.auth.peekSessionById(session.id).expiresAt, before);
  stream.abort();
  await stream.closed;
});

test("a visitor who leaves closes the map's side too", async (t) => {
  const s = await setup(t);
  const stream = await openStream(s.port, s.as("owner").headers);
  stream.abort();
  for (let i = 0; i < 100 && (s.streams.size || s.proxy.open()); i += 1) await new Promise((done) => setTimeout(done, 20));
  assert.equal(s.streams.size, 0);
  assert.equal(s.proxy.open(), 0);
});

test("open requests are limited per session, and the place is given back", async (t) => {
  const s = await setup(t, { maxOpenPerSession: 2 });
  const { headers } = s.as("owner");
  const first = await openStream(s.port, headers);
  await openStream(s.port, headers);
  const third = await request(s.port, "/kynes/", { headers });
  assert.equal(third.status, 429);
  assert.equal(third.headers["retry-after"], "5");
  assert.equal((await request(s.port, "/kynes/", s.as("owner"))).status, 200, "another session is not affected");
  first.abort();
  for (let i = 0; i < 100 && s.proxy.open() > 1; i += 1) await new Promise((done) => setTimeout(done, 20));
  assert.equal((await request(s.port, "/kynes/", { headers })).status, 200);
});

test("a map that is down, or never answers, is a plain error that names no address", async (t) => {
  const s = await setup(t, { port: await getFreePort() });
  const down = await request(s.port, "/kynes/", s.as("owner"));
  assert.equal(down.status, 503);
  assert.doesNotMatch(down.body, /127\.0\.0\.1|ECONNREFUSED/);
  const slow = await setup(t, { answer: () => {}, headersTimeoutMs: 50 });
  assert.equal((await request(slow.port, "/kynes/", slow.as("owner"))).status, 503);
  assert.equal(slow.proxy.open(), 0);
});

test("the real Console: off it answers 404 and says so; on it asks for a login, then shows the map", async () => {
  const asked = [];
  const map = http.createServer((req, res) => { asked.push(req.url); res.writeHead(200, MAP_HEADERS); res.end("map page"); });
  const mapPort = await getFreePort();
  await listenOn(map, mapPort);
  const children = [];
  const boot = async (env) => {
    const port = await getFreePort();
    const { child } = startConsole(port, mkdtempSync(join(tmpdir(), "kynes-map-")), { ADMIN_PASSWORD: "correct-horse", DUNE_KYNES_MAP_PORT: String(mapPort), ...env });
    children.push(child);
    await waitForHealth(port);
    return port;
  };
  const flag = async (port) => (await (await api(port, "/api/auth/state", { method: "GET" })).json()).config.kynesMap;
  try {
    const off = await boot({ DUNE_KYNES_MAP: "" });
    assert.equal(await flag(off), false);
    const offLogin = await login(off, { password: "correct-horse" });
    assert.equal((await request(off, "/kynes/", { headers: { cookie: `asc_session=${offLogin.cookie}` } })).status, 404);

    const on = await boot({ DUNE_KYNES_MAP: "1" });
    assert.equal(await flag(on), true);
    assert.equal((await request(on, "/kynes/")).status, 401);
    const signedIn = await login(on, { password: "correct-horse" });
    const headers = { cookie: `asc_session=${signedIn.cookie}` };
    const page = await request(on, "/kynes/", { headers });
    assert.equal(page.status, 200);
    assert.equal(page.body, "map page");
    assert.deepEqual(asked, ["/kynes/"]);
    assert.equal(page.headers["x-frame-options"], "SAMEORIGIN");
    // The Console's own page still refuses to be framed.
    assert.match((await request(on, "/", { headers })).headers["content-security-policy"], /frame-ancestors 'none'/);
  } finally {
    for (const child of children) await stopProcess(child);
    await close(map);
  }
});

nodeTest("the settings reach the container and are off as shipped", () => {
  const read = (name) => readFileSync(new URL(`../../../${name}`, import.meta.url), "utf8");
  assert.match(read("docker-compose.web.yml"), /^\s+DUNE_KYNES_MAP: "\$\{DUNE_KYNES_MAP:-0\}"$/m);
  assert.match(read("docker-compose.web.yml"), /^\s+DUNE_KYNES_MAP_PORT: "\$\{DUNE_KYNES_MAP_PORT:-\}"$/m);
  assert.match(read(".env.example"), /^DUNE_KYNES_MAP=0$/m);
});

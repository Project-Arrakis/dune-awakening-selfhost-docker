import nodeTest from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuth } from "../src/auth.js";
import { getAllPolicies } from "../src/policy.js";
import { createKynesMapLocator } from "../src/services/kynesMapContainer.js";
import { createKynesMapProxy, isKynesMapPath, kynesMapEnabled, kynesUpstreamPath } from "../src/services/kynesMapProxy.js";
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
  const proxy = createKynesMapProxy({ enabled, locate: async () => ({ host: "127.0.0.1", port: mapPort }), peekSession: auth.peekSession, evaluate, clientAddress: clientAddress || (() => "198.51.100.7"), ...options });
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
  const half = s.as("owner");
  s.auth.peekSessionById(half.session.id).scope = "enroll"; // this release has no such session; a later one may
  assert.equal((await request(s.port, "/kynes/", half)).status, 403);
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

test("one fixed upstream: the request cannot choose the host", async (t) => {
  const s = await setup(t);
  const { headers } = s.as("owner");
  await request(s.port, "/kynes/", { headers: { ...headers, host: "evil.example", "x-forwarded-host": "evil.example" } });
  assert.equal(s.seen.length, 1);
  assert.equal(s.seen[0].headers.host, `127.0.0.1:${s.mapPort}`);
  assert.equal(s.seen[0].headers["x-forwarded-host"], undefined);
});

test("no request goes out while the map container cannot be proven, and the page is told so", async (t) => {
  for (const locate of [async () => null, async () => { throw new Error("socket /var/run/docker.sock"); }]) {
    const s = await setup(t, { locate });
    const res = await request(s.port, "/kynes/", s.as("owner"));
    assert.equal(res.status, 503);
    assert.match(res.body, /container/);
    assert.doesNotMatch(res.body, /docker\.sock/);
    assert.equal(s.seen.length, 0);
    assert.equal(s.proxy.open(), 0);
  }
});

const DIGEST = "ab".repeat(32);
const INSPECTED = { running: true, image: `registry.example/kynes@sha256:${DIGEST}`, networks: { "dune-kynes-map": { IPAddress: "172.30.0.2" } } };
const locatorFor = (answer) => createKynesMapLocator({ image: "registry.example/kynes", sha256: DIGEST, run: async () => (typeof answer === "string" ? answer : JSON.stringify(answer)) });

nodeTest("the map is only the running container of the configured digest, at its own address", async () => {
  assert.deepEqual(await locatorFor(INSPECTED).locate(), { host: "172.30.0.2", port: 3102 });
  const refused = {
    stopped: { ...INSPECTED, running: false },
    "another digest": { ...INSPECTED, image: `registry.example/kynes@sha256:${"cd".repeat(32)}` },
    "a tag": { ...INSPECTED, image: "registry.example/kynes:latest" },
    "another image name": { ...INSPECTED, image: `evil.example/kynes@sha256:${DIGEST}` },
    "another network": { ...INSPECTED, networks: { bridge: { IPAddress: "172.17.0.2" } } },
    "no address": { ...INSPECTED, networks: { "dune-kynes-map": { IPAddress: "" } } },
    "not an address": { ...INSPECTED, networks: { "dune-kynes-map": { IPAddress: "evil.example" } } },
    "not JSON": "Error"
  };
  for (const [name, answer] of Object.entries(refused)) assert.equal(await locatorFor(answer).locate(), null, name);
  assert.equal(await createKynesMapLocator({ image: "x", sha256: DIGEST, run: async () => { throw new Error("no such container"); } }).locate(), null);
  for (const [image, sha256] of [["", DIGEST], ["registry.example/kynes", ""], ["registry.example/kynes", "latest"]]) {
    assert.equal(await createKynesMapLocator({ image, sha256, run: async () => assert.fail("Docker is not asked without a pinned image") }).locate(), null);
  }
});

nodeTest("Docker is asked once for many requests, again after a while, and again after a failed connection", async () => {
  let asked = 0, now = 0, answer = INSPECTED;
  const locator = createKynesMapLocator({ image: "registry.example/kynes", sha256: DIGEST, ttlMs: 1000, now: () => now, run: async (file, args) => {
    asked += 1;
    assert.equal(file, "docker");
    assert.equal(args[0], "inspect");
    assert.equal(args.join(" ").includes(".Env"), false, "the container's settings are not read");
    return JSON.stringify(answer);
  } });
  await Promise.all(Array.from({ length: 50 }, () => locator.locate()));
  assert.equal(asked, 1);
  answer = { ...INSPECTED, running: false };
  now = 1001;
  assert.equal(await locator.locate(), null);
  assert.equal(asked, 2);
  answer = INSPECTED;
  locator.forget();
  assert.notEqual(await locator.locate(), null);
  assert.equal(asked, 3);
});

nodeTest("failed connections do not start a Docker question each", async () => {
  let asked = 0, now = 5000;
  const answers = [];
  const locator = createKynesMapLocator({ image: "registry.example/kynes", sha256: DIGEST, now: () => now, run: () => {
    asked += 1;
    return new Promise((done) => answers.push(() => done(JSON.stringify(INSPECTED))));
  } });
  // While a question is open, a failure of an older request does not start another.
  const waiting = [locator.locate()];
  for (let i = 0; i < 50; i += 1) { locator.forget(); waiting.push(locator.locate()); }
  assert.equal(asked, 1);
  answers.shift()();
  for (const place of await Promise.all(waiting)) assert.notEqual(place, null);
  // Answered: the first failure asks again, the others of the same second do not.
  const failOnce = async () => { locator.forget(); const place = locator.locate(); answers.shift()?.(); await place; };
  for (let i = 0; i < 50; i += 1) await failOnce();
  assert.equal(asked, 2);
  now += 1000;
  await failOnce();
  assert.equal(asked, 3);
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
  const { headers } = s.as("owner");
  const stream = await openStream(s.port, headers);
  assert.match(stream.first, /event: snap/);
  assert.equal(s.streams.size, 1);
  s.auth.revokeSession({ headers });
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

test("a first load over HTTP/2 fits: 120 requests of one session at once, beside its stream", async (t) => {
  const waiting = [];
  const s = await setup(t, { answer: (req, res) => {
    if (req.url.startsWith("/kynes/api/map/stream")) { res.writeHead(200, MAP_HEADERS); return res.write("data: {}\n\n"); }
    // Nothing is answered before all are here, so all 120 are open at the same time.
    waiting.push(res);
    if (waiting.length === 120) for (const one of waiting) { one.writeHead(200, MAP_HEADERS); one.end("x"); }
    return undefined;
  }, headersTimeoutMs: 5000 });
  const { headers } = s.as("owner");
  const stream = await openStream(s.port, headers);
  const all = await Promise.all(Array.from({ length: 120 }, (_, i) => request(s.port, `/kynes/js/${i}.js`, { headers })));
  assert.deepEqual([...new Set(all.map((res) => res.status))], [200]);
  stream.abort();
});

test("short requests are limited too, per session and in all", async (t) => {
  const s = await setup(t, { answer: () => {}, maxOpenPerSession: 1, maxOpen: 2 });
  const hang = async (headers, open) => {
    request(s.port, "/kynes/js/a.js", { headers }).catch(() => null);
    for (let i = 0; i < 200 && s.proxy.open() < open; i += 1) await new Promise((done) => setTimeout(done, 10));
  };
  const { headers } = s.as("owner");
  await hang(headers, 1);
  assert.equal((await request(s.port, "/kynes/js/b.js", { headers })).status, 429);
  await hang(s.as("owner").headers, 2);
  assert.equal((await request(s.port, "/kynes/js/c.js", s.as("owner"))).status, 429, "the total");
});

test("streams have a total limit of their own, and leave the places of short requests alone", async (t) => {
  const s = await setup(t, { maxStreams: 2, maxOpen: 1 });
  const { headers } = s.as("owner");
  await openStream(s.port, headers);
  await openStream(s.port, s.as("owner").headers);
  assert.equal((await openStream(s.port, s.as("owner").headers)).status, 429);
  assert.equal((await request(s.port, "/kynes/", { headers })).status, 200);
});

test("a stream counts as one however its address is written", async (t) => {
  const s = await setup(t, { maxStreams: 0 });
  const { headers } = s.as("owner");
  for (const path of ["/kynes/api/map/stream", "/kynes/api/map/stream/", "/kynes/api/map/Stream?map=x", "/kynes/API/Map/STREAM/?map=x"]) {
    assert.equal((await request(s.port, path, { headers })).status, 429, path);
  }
  assert.equal((await request(s.port, "/kynes/api/map/config", { headers })).status, 200);
});

test("a stream that goes quiet is ended", async (t) => {
  const s = await setup(t, { idleTimeoutMs: 60 });
  const stream = await openStream(s.port, s.as("owner").headers);
  await stream.closed;
  assert.equal(s.proxy.open(), 0);
});

test("open streams are limited per session, and the place is given back", async (t) => {
  const s = await setup(t, { maxStreamsPerSession: 2 });
  const { headers } = s.as("owner");
  const first = await openStream(s.port, headers);
  await openStream(s.port, headers);
  const third = await request(s.port, "/kynes/api/map/stream?map=HaggaBasin", { headers });
  assert.equal(third.status, 429);
  assert.equal(third.headers["retry-after"], "5");
  assert.equal((await openStream(s.port, s.as("owner").headers)).status, 200, "another session is not affected");
  first.abort();
  for (let i = 0; i < 100 && s.proxy.open() > 2; i += 1) await new Promise((done) => setTimeout(done, 20));
  assert.equal((await openStream(s.port, headers)).status, 200);
});

test("a map that is down, or never answers, is a plain error that names no address", async (t) => {
  let forgotten = 0;
  const deadPort = await getFreePort();
  const s = await setup(t, { locate: async () => ({ host: "127.0.0.1", port: deadPort }), forget: () => { forgotten += 1; } });
  const down = await request(s.port, "/kynes/", s.as("owner"));
  assert.equal(down.status, 503);
  assert.equal(forgotten, 1, "the address is looked up again");
  assert.doesNotMatch(down.body, /127\.0\.0\.1|ECONNREFUSED/);
  const slow = await setup(t, { answer: () => {}, headersTimeoutMs: 50 });
  assert.equal((await request(slow.port, "/kynes/", slow.as("owner"))).status, 503);
  assert.equal(slow.proxy.open(), 0);
});

// The real Console with a stand-in `docker` command and a stand-in map at the address that command gives. Port 3102 is the
// map's own and fixed, so every run takes a loopback address of its own.
async function realConsole(t) {
  const part = () => 2 + Math.floor(Math.random() * 250);
  const host = `127.${part()}.${part()}.${part()}`;
  const seen = [];
  const map = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    res.writeHead(200, MAP_HEADERS);
    if (req.url.startsWith("/kynes/api/map/stream")) res.write("data: {}\n\n");
    else res.end("map page");
  });
  await new Promise((done, failed) => { map.once("error", failed); map.listen(3102, host, done); });
  t.after(() => close(map));
  const dir = mkdtempSync(join(tmpdir(), "kynes-map-"));
  for (const name of ["bin", "runtime/generated", "runtime/secrets"]) mkdirSync(join(dir, name), { recursive: true });
  const inspect = (more = {}) => writeFileSync(join(dir, "inspect.json"), JSON.stringify({ ...INSPECTED, networks: { "dune-kynes-map": { IPAddress: host } }, ...more }));
  inspect();
  writeFileSync(join(dir, "bin/docker"), `#!/bin/sh\ncase "$*" in "inspect "*dune-kynes-map) cat "${join(dir, "inspect.json")}" ;; *) exit 1 ;; esac\n`);
  chmodSync(join(dir, "bin/docker"), 0o755);
  // Sessions the Console finds on disk when it starts, as after a restart.
  const sessionSecret = randomBytes(48).toString("base64url");
  writeFileSync(join(dir, "runtime/secrets/admin-web-session-secret.txt"), sessionSecret, { mode: 0o600 });
  const auth = createAuth({ sessionSecret, adminPassword: "correct-horse", adminPasswordEnvManaged: true, authDisabled: false, sessionStoreFile: join(dir, "runtime/generated/sessions.json") });
  const as = (tier) => ({ headers: { cookie: `asc_session=${encodeURIComponent(auth.makeSession({ tier, userId: "1" }).cookie)}` } });
  const boot = async (env) => {
    const port = await getFreePort();
    const { child } = startConsole(port, dir, { ADMIN_PASSWORD: "correct-horse", PATH: `${join(dir, "bin")}:${process.env.PATH}`, DUNE_KYNES_IMAGE: "registry.example/kynes", DUNE_KYNES_IMAGE_SHA256: DIGEST, ...env });
    t.after(() => stopProcess(child));
    await waitForHealth(port);
    return port;
  };
  return { dir, seen, inspect, as, boot };
}
const linux = { skip: process.platform === "linux" ? false : "needs all of 127.0.0.0/8" };
const stateFlag = async (port, headers = {}) => JSON.parse((await request(port, "/api/auth/state", { headers })).body).config.kynesMap;

test("the real Console, off: 404, and the state says so", linux, async (t) => {
  const c = await realConsole(t);
  const owner = c.as("owner");
  const port = await c.boot({ DUNE_KYNES_MAP: "" });
  assert.equal(await stateFlag(port, owner.headers), false);
  assert.equal((await request(port, "/kynes/", owner)).status, 404);
  assert.equal(c.seen.length, 0);
});

test("the real Console, on: asks for a login, shows the map, and signing out ends the stream", linux, async (t) => {
  const c = await realConsole(t);
  const port = await c.boot({ DUNE_KYNES_MAP: "1" });
  assert.equal(await stateFlag(port), undefined, "not told before the login");
  assert.equal((await request(port, "/kynes/")).status, 401);
  const { cookie, csrf, body } = await login(port, { password: "correct-horse" });
  assert.equal(body.config.kynesMap, true, "the page takes it from the login's answer");
  const headers = { cookie: `asc_session=${cookie}` };
  assert.equal(await stateFlag(port, headers), true);
  const page = await request(port, "/kynes/", { headers });
  assert.equal(page.status, 200);
  assert.equal(page.body, "map page");
  assert.equal(page.headers["x-frame-options"], "SAMEORIGIN");
  assert.equal(c.seen[0].headers["x-dune-map-client"], "127.0.0.1");
  assert.equal(c.seen[0].headers.cookie, undefined);
  // The Console's own page still refuses to be framed.
  assert.match((await request(port, "/", { headers })).headers["content-security-policy"], /frame-ancestors 'none'/);
  const stream = await openStream(port, headers);
  assert.equal(stream.status, 200);
  assert.equal((await api(port, "/api/auth/logout", { cookie, csrf, body: {} })).status, 200);
  await stream.closed;
  assert.equal((await request(port, "/kynes/", { headers })).status, 401);
});

test("the real Console, on: another image in the map's place is not shown", linux, async (t) => {
  const c = await realConsole(t);
  c.inspect({ image: `registry.example/kynes@sha256:${"cd".repeat(32)}` });
  const owner = c.as("owner");
  const port = await c.boot({ DUNE_KYNES_MAP: "1" });
  assert.equal((await request(port, "/kynes/", owner)).status, 503);
  assert.equal(c.seen.length, 0);
});

test("the real Console asks the saved policy: a moderator without maps:read is refused, and so is a player", linux, async (t) => {
  const c = await realConsole(t);
  const moderator = c.as("moderator"), player = c.as("player");
  const before = await c.boot({ DUNE_KYNES_MAP: "1" });
  assert.equal((await request(before, "/kynes/", moderator)).status, 200);
  assert.equal((await request(before, "/kynes/", player)).status, 403);
  const policies = structuredClone(getAllPolicies());
  policies.moderator.statements.push({ Effect: "Deny", Action: ["maps:read"] });
  writeFileSync(join(c.dir, "runtime/generated/iam-policies.json"), JSON.stringify(policies));
  const after = await c.boot({ DUNE_KYNES_MAP: "1" });
  assert.equal((await request(after, "/kynes/", moderator)).status, 403);
});

test("an upgrade is not passed on, and an absolute-form address does not open the map", async (t) => {
  const s = await setup(t);
  const { headers } = s.as("owner");
  const raw = (text) => new Promise((resolve, reject) => {
    let got = "";
    const socket = net.connect(s.port, "127.0.0.1", () => socket.write(text));
    socket.on("data", (chunk) => { got += chunk; });
    socket.on("close", () => resolve(got));
    socket.on("error", reject);
  });
  const upgraded = await raw(`GET /kynes/ HTTP/1.1\r\nHost: x\r\nCookie: ${headers.cookie}\r\nConnection: Upgrade, close\r\nUpgrade: websocket\r\nSec-WebSocket-Key: eA==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  assert.doesNotMatch(upgraded, /^HTTP\/1\.1 101/);
  for (const one of s.seen) assert.equal(one.headers.upgrade, undefined);
  const before = s.seen.length;
  const absolute = await raw(`GET http://evil.example/kynes/ HTTP/1.1\r\nHost: evil.example\r\nCookie: ${headers.cookie}\r\nConnection: close\r\n\r\n`);
  assert.match(absolute, /^HTTP\/1\.1 299/, "not taken as a path of the map");
  assert.equal(s.seen.length, before);
});

nodeTest("the settings reach the container and are off as shipped", () => {
  const read = (name) => readFileSync(new URL(`../../../${name}`, import.meta.url), "utf8");
  assert.match(read("docker-compose.web.yml"), /^\s+DUNE_KYNES_MAP: "\$\{DUNE_KYNES_MAP:-0\}"$/m);
  for (const name of ["DUNE_KYNES_IMAGE", "DUNE_KYNES_IMAGE_SHA256"]) assert.ok(read("docker-compose.web.yml").includes(`      ${name}: "\${${name}:-}"`), name);
  assert.match(read(".env.example"), /^DUNE_KYNES_MAP=0$/m);
});

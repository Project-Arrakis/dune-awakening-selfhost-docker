import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The optional Kynes map container (issue #1870): it runs only from an exact digest, and with nothing it does not need.

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const compose = readFileSync(join(repoRoot, "docker-compose.kynes-map.yml"), "utf8");
const feedFile = "docker-compose.kynes-map-feed.yml";
const FEED_TOKEN = "invented-feed-token-0123456789";
const DIGEST = "ab".repeat(32);
const posix = process.platform !== "win32";

test("the image is always name@sha256:digest, and neither has a default", () => {
  assert.match(compose, /^\s+image: "\$\{DUNE_KYNES_IMAGE:\?[^}]+\}@sha256:\$\{DUNE_KYNES_IMAGE_SHA256:\?[^}]+\}"$/m);
  assert.doesNotMatch(compose, /^\s+build:/m);
});

test("the container is on a network of its own with no published port, read-only and unprivileged, and cannot reach the Docker socket", () => {
  assert.doesNotMatch(compose, /^\s+ports:/m);
  assert.match(compose, /networks:\n\s+default:\n\s+name: dune-kynes-map$/m);
  assert.match(compose, /^\s+read_only: true$/m);
  assert.match(compose, /cap_drop:\n\s+- ALL/);
  assert.match(compose, /no-new-privileges:true/);
  assert.doesNotMatch(compose, /network_mode|privileged|docker\.sock|pid:/);
  for (const line of ["KYNES_BASE_PATH: /kynes", 'KYNES_FRAME_SELF: "1"', 'KYNES_HOST_LAYERS: "1"']) assert.ok(compose.includes(line), line);
});

function sandbox(t, { env = "", key = "dak_test", places = null, feedToken = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kynes-script-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "runtime/scripts"), { recursive: true });
  mkdirSync(join(dir, "runtime/secrets"), { recursive: true });
  mkdirSync(join(dir, "bin"));
  copyFileSync(join(repoRoot, "runtime/scripts/kynes-map.sh"), join(dir, "runtime/scripts/kynes-map.sh"));
  copyFileSync(join(repoRoot, "docker-compose.kynes-map.yml"), join(dir, "docker-compose.kynes-map.yml"));
  if (existsSync(join(repoRoot, feedFile))) copyFileSync(join(repoRoot, feedFile), join(dir, feedFile));
  writeFileSync(join(dir, ".env"), env);
  if (feedToken !== null) writeFileSync(join(dir, "runtime/secrets/kynes-map-feed-token.txt"), feedToken, { mode: 0o600 });
  if (places !== null) {
    mkdirSync(join(dir, "runtime/generated/kynes-map"), { recursive: true });
    writeFileSync(join(dir, "runtime/generated/kynes-map/places.json"), places);
  }
  if (key !== null) writeFileSync(join(dir, "runtime/secrets/kynes-map-api-key.txt"), key, { mode: 0o600 });
  writeFileSync(join(dir, "bin/docker"), `#!/bin/sh
echo "docker $* image=$DUNE_KYNES_IMAGE sha=$DUNE_KYNES_IMAGE_SHA256 user=$DUNE_KYNES_USER address=$DUNE_KYNES_CONSOLE_ADDRESS feed=$DUNE_KYNES_FEED_URL places=$DUNE_KYNES_PLACES" >>"$MOCK_CALLS"
case "$1" in
  inspect)
    case "$*" in
      *.Id*) cat "$MOCK_ID" ;;
      *IPAddress*) echo 172.30.0.2 ;;
      *) echo "\${MOCK_HEALTH:-healthy}" ;;
    esac ;;
  compose) [ -n "\${MOCK_RECREATED-1}" ] && echo new >"$MOCK_ID"; exit "\${MOCK_UP:-0}" ;;
  ps) echo dune-kynes-map ;;
  # With a Console to ask, what the script runs in the container is run for real.
  exec) [ -n "\${KYNES_CONSOLE_URL:-}" ] || exit "\${MOCK_REACH:-0}"; shift 2; exec "$@" ;;
esac
`);
  writeFileSync(join(dir, "id"), "old\n");
  // What tls-front-config.py answers for ADMIN_BIND_HOST=auto.
  writeFileSync(join(dir, "bin/python3"), '#!/bin/sh\necho "http://${MOCK_AUTO:-192.0.2.10}:8088"\n');
  // The key's owner decides the container's user; the test may itself run as root.
  writeFileSync(join(dir, "bin/stat"), '#!/bin/sh\ncase "$*" in *api-key*) echo "${MOCK_OWNER:-1000}" ;; *feed-token*) echo "${MOCK_FEED_OWNER:-${MOCK_OWNER:-1000}}" ;; *) echo "${MOCK_DIR_OWNER:-1000}" ;; esac\n');
  for (const name of ["docker", "stat", "python3"]) chmodSync(join(dir, "bin", name), 0o755);
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  const args = (command) => [join(dir, "runtime/scripts/kynes-map.sh"), command];
  const env2 = (extra) => ({ PATH: `${join(dir, "bin")}:${process.env.PATH}`, MOCK_CALLS: calls, MOCK_ID: join(dir, "id"), DUNE_KYNES_MAP_WAIT_SECONDS: "1", ...extra });
  const run = (command, extra = {}) => spawnSync("bash", args(command), { encoding: "utf8", env: env2(extra) });
  // Beside this process, so that a stand-in Console in it can answer.
  const enableBeside = (url, extra = {}) => new Promise((resolve) => {
    let output = "";
    const child = spawn("bash", args("enable"), { env: env2({ KYNES_CONSOLE_URL: url, KYNES_API_KEY_FILE: join(dir, "runtime/secrets/kynes-map-api-key.txt"), ...extra }) });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
    child.on("close", (status) => resolve({ status, output }));
  });
  return { dir, run, enableBeside, calls: () => readFileSync(calls, "utf8") };
}

const good = `DUNE_KYNES_IMAGE=registry.example/kynes\nDUNE_KYNES_IMAGE_SHA256=${DIGEST}\n`;

test("enable starts the pinned image as the key's owner", { skip: !posix }, (t) => {
  const s = sandbox(t, { env: good });
  const result = s.run("enable");
  assert.equal(result.status, 0, result.stderr);
  assert.match(s.calls(), new RegExp(`docker compose -p dune-kynes-map .*docker-compose\\.kynes-map\\.yml up -d.* image=registry\\.example/kynes sha=${DIGEST} user=1000:1000`));
});

test("enable refuses anything but an exact digest, and starts nothing", { skip: !posix }, (t) => {
  for (const env of ["", "DUNE_KYNES_IMAGE=registry.example/kynes\n", `DUNE_KYNES_IMAGE_SHA256=${DIGEST}\n`,
    "DUNE_KYNES_IMAGE=registry.example/kynes\nDUNE_KYNES_IMAGE_SHA256=latest\n",
    `DUNE_KYNES_IMAGE=registry.example/kynes\nDUNE_KYNES_IMAGE_SHA256=${DIGEST.slice(1)}\n`,
    `DUNE_KYNES_IMAGE=registry.example/kynes@sha256:${DIGEST}\nDUNE_KYNES_IMAGE_SHA256=${DIGEST}\n`]) {
    const s = sandbox(t, { env });
    const result = s.run("enable");
    assert.notEqual(result.status, 0, env);
    assert.doesNotMatch(s.calls(), /compose/, env);
  }
});

test("enable refuses a missing or empty key and a key owned by root", { skip: !posix }, (t) => {
  for (const [key, extra] of [[null, {}], ["", {}], ["dak_test", { MOCK_OWNER: "0" }]]) {
    const s = sandbox(t, { env: good, key });
    const result = s.run("enable", extra);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(s.calls(), /compose/);
    assert.doesNotMatch(result.stdout + result.stderr, /dak_test/);
  }
});

test("disable needs no image settings", { skip: !posix }, (t) => {
  const s = sandbox(t);
  const result = s.run("disable");
  assert.equal(result.status, 0, result.stderr);
  assert.match(s.calls(), /docker rm -f dune-kynes-map/);
});

test("the project name of the game stack in .env does not take over the map's", { skip: !posix }, (t) => {
  const s = sandbox(t, { env: `${good}COMPOSE_PROJECT_NAME=dune-game\n` });
  assert.equal(s.run("enable", { COMPOSE_PROJECT_NAME: "dune-game" }).status, 0);
  assert.match(s.calls(), /docker compose -p dune-kynes-map /);
});

test("the map is given the address the Console listens on", { skip: !posix }, (t) => {
  for (const [line, address] of [["ADMIN_BIND_HOST=auto\n", "192.0.2.10"], ["ADMIN_BIND_HOST=198.51.100.4\n", "198.51.100.4"], ["ADMIN_BIND_HOST=0.0.0.0\n", "host-gateway"], ["", "host-gateway"]]) {
    const s = sandbox(t, { env: good + line });
    const result = s.run("enable");
    assert.equal(result.status, 0, result.stderr);
    assert.match(s.calls(), new RegExp(`up -d.* address=${address} `), line);
  }
});

test("a Console the map cannot reach by design is refused before anything starts", { skip: !posix }, (t) => {
  for (const [line, extra] of [["ADMIN_BIND_HOST=127.0.0.1\n", {}], ["ADMIN_BIND_HOST=localhost\n", {}], ["ADMIN_BIND_HOST=auto\n", { MOCK_AUTO: "127.0.0.1" }], ["ADMIN_BIND_HOST=console.example\n", {}]]) {
    const s = sandbox(t, { env: good + line });
    const result = s.run("enable", extra);
    assert.notEqual(result.status, 0, line);
    assert.match(result.stderr, /ADMIN_BIND_HOST/);
    assert.doesNotMatch(s.calls(), /compose/);
  }
  const own = sandbox(t, { env: `${good}ADMIN_BIND_HOST=127.0.0.1\nDUNE_KYNES_CONSOLE_URL=https://console.example\n` });
  assert.equal(own.run("enable").status, 0, "an address of the operator's own is used as it is");
});

test("a failed enable says why and leaves no container behind", { skip: !posix }, (t) => {
  for (const [extra, message] of [[{ MOCK_HEALTH: "starting" }, /healthy/], [{ MOCK_REACH: "3" }, /ADMIN_ALLOWED_IPS/], [{ MOCK_REACH: "2" }, /could not reach the Console/]]) {
    const s = sandbox(t, { env: good });
    const result = s.run("enable", extra);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.match(s.calls().trim().split("\n").filter((line) => / rm -f /.test(line)).at(-1) || "", /docker rm -f dune-kynes-map/);
  }
});

test("a key the system backup could not read is refused", { skip: !posix }, (t) => {
  const other = sandbox(t, { env: good });
  const result = other.run("enable", { MOCK_OWNER: "10001", MOCK_DIR_OWNER: "1000" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /backup/);
  assert.doesNotMatch(other.calls(), /compose/);
  // Root reads every key, so on an installation of root's any other owner is fine.
  assert.equal(sandbox(t, { env: good }).run("enable", { MOCK_OWNER: "10001", MOCK_DIR_OWNER: "0" }).status, 0);
});

test("enable asks the Console with the map's own key, and never shows it", { skip: !posix }, async (t) => {
  let health = 200, partitions = 200;
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push([req.url, req.headers.authorization]);
    res.writeHead(req.url === "/api/health" ? health : partitions);
    res.end("{}");
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/`;
  const cases = [[200, 200, null], [200, 401, /key/], [200, 403, /maps:read/], [200, 500, /expected/], [403, 200, /ADMIN_ALLOWED_IPS/]];
  for (const [h, p, message] of cases) {
    [health, partitions] = [h, p];
    const s = sandbox(t, { env: good, key: "dak_test_secret\n" });
    const { status, output } = await s.enableBeside(url);
    if (message) { assert.notEqual(status, 0, `${h} ${p}`); assert.match(output, message); } else assert.equal(status, 0, output);
    assert.doesNotMatch(output + s.calls(), /dak_test_secret/);
  }
  assert.deepEqual(seen.slice(0, 2), [["/api/health", undefined], ["/api/map/partitions", "Bearer dak_test_secret"]]);
});

test("a start that fails before the old container is replaced leaves it running", { skip: !posix }, (t) => {
  const kept = sandbox(t, { env: good });
  const result = kept.run("enable", { MOCK_UP: "1", MOCK_RECREATED: "" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /could not be started/);
  assert.doesNotMatch(kept.calls(), / rm -f /);
  // A new one that was made and did not start is this run's own.
  const made = sandbox(t, { env: good });
  assert.notEqual(made.run("enable", { MOCK_UP: "1" }).status, 0);
  assert.match(made.calls(), /docker rm -f dune-kynes-map/);
});

test("a refused address is named before the container is gone", { skip: !posix }, (t) => {
  const s = sandbox(t, { env: good });
  const result = s.run("enable", { MOCK_REACH: "3" });
  assert.match(result.stderr, /ADMIN_ALLOWED_IPS[^]*172\.30\.0\.2|172\.30\.0\.2[^]*ADMIN_ALLOWED_IPS/);
  // The network stays, so the next try gets an address of the same range.
  assert.doesNotMatch(s.calls(), /network rm/);
});

test("the operator's places file reaches the map only when there is one", { skip: !posix }, (t) => {
  assert.match(compose, /^\s+KYNES_PLACES_FILE: "\$\{DUNE_KYNES_PLACES:-\}"$/m);
  assert.match(compose, /^\s+- \.\/runtime\/generated\/kynes-map:\/data:ro,z$/m);
  const without = sandbox(t, { env: `${good}DUNE_KYNES_PLACES=/etc/passwd\n` });
  assert.equal(without.run("enable").status, 0);
  assert.match(without.calls(), /up -d.* places=\n/, "a file that is not there would be logged on every read");
  assert.ok(existsSync(join(without.dir, "runtime/generated/kynes-map")), "made here, or Docker makes it as root");
  const withFile = sandbox(t, { env: good, places: "{}" });
  assert.equal(withFile.run("enable").status, 0);
  assert.match(withFile.calls(), /up -d.* places=\/data\/places\.json\n/);
});

test("enable says so when the map cannot use the places file, and leaves the map running", { skip: !posix }, async (t) => {
  const server = http.createServer((req, res) => res.end("{}")).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const file = (s) => join(s.dir, "runtime/generated/kynes-map/places.json");
  const cases = [
    ["{}", null, null],
    ['{"HaggaBasin": [', null, /is not valid JSON/],
    ["[]", null, /is not a list of places/],
    ["{}", (s) => truncateSync(file(s), 16_000_001), /larger than 16 MB/],
    ["{}", (s) => { rmSync(file(s)); symlinkSync("/nowhere/places.json", file(s)); }, /cannot be read/],
    ["{}", (s) => { rmSync(file(s)); mkdirSync(file(s)); }, /cannot be read/]
  ];
  for (const [places, change, message] of cases) {
    const s = sandbox(t, { env: good, places });
    change?.(s);
    const { status, output } = await s.enableBeside(url, { KYNES_PLACES_FILE: file(s) });
    assert.equal(status, 0, output);
    assert.doesNotMatch(s.calls(), / rm -f /);
    if (message) { assert.match(output, /Warning: /); assert.match(output, message); } else assert.doesNotMatch(output, /Warning/);
  }
});

test("without a places file nothing is asked about it", { skip: !posix }, (t) => {
  const s = sandbox(t, { env: good });
  assert.equal(s.run("enable").status, 0);
  assert.doesNotMatch(s.calls(), /KYNES_PLACES_FILE/);
});

// ---- the feed reader (issue #1885) ----

const withFeed = (url) => `${good}DUNE_KYNES_FEED_URL=${url}\n`;
const FEED_URL = "http://172.17.0.1:18088";

test("the feed settings are in a file of their own, with the token as a file, no port, and the sietches kept apart", () => {
  const feed = readFileSync(join(repoRoot, feedFile), "utf8");
  assert.match(feed, /KYNES_FEED_URL: "\$\{DUNE_KYNES_FEED_URL:\?[^}]+\}"/);
  assert.match(feed, /KYNES_FEED_TOKEN_FILE: \/run\/secrets\/kynes_feed_token/);
  assert.match(feed, /KYNES_FEED_SPLIT: "1"/);
  assert.match(feed, /- \.\/runtime\/secrets\/kynes-map-feed-token\.txt:\/run\/secrets\/kynes_feed_token:ro,z/);
  assert.doesNotMatch(feed, /ports:|network|privileged|cap_add|extra_hosts/);
  assert.doesNotMatch(compose, /FEED|feed/, "without the settings the container is made from the same file as before");
});

test("without a feed address nothing changes, also with a token file lying there", { skip: !posix }, (t) => {
  for (const s of [sandbox(t, { env: good }), sandbox(t, { env: good, feedToken: FEED_TOKEN }), sandbox(t, { env: withFeed("") })]) {
    const result = s.run("enable");
    assert.equal(result.status, 0, result.stderr);
    assert.match(s.calls(), /docker compose -p dune-kynes-map -f docker-compose\.kynes-map\.yml up -d --force-recreate /);
    assert.doesNotMatch(s.calls(), /kynes-map-feed|KYNES_FEED_URL/);
    assert.doesNotMatch(result.stdout + result.stderr, /feed/i);
  }
});

test("with an address and a token file the map is started with the feed's file too", { skip: !posix }, (t) => {
  const s = sandbox(t, { env: withFeed(`${FEED_URL}/`), feedToken: `${FEED_TOKEN}\n` });
  const result = s.run("enable");
  assert.equal(result.status, 0, result.stderr);
  assert.match(s.calls(), /docker compose -p dune-kynes-map -f docker-compose\.kynes-map\.yml -f docker-compose\.kynes-map-feed\.yml up -d .* feed=http:\/\/172\.17\.0\.1:18088 places=\n/);
  assert.doesNotMatch(s.calls() + result.stdout + result.stderr, new RegExp(FEED_TOKEN));
});

test("enable refuses a feed address the map could not use, starts nothing, and does not repeat it", { skip: !posix }, (t) => {
  for (const [url, message] of [
    ["http://127.0.0.1:18088", /loopback/], ["http://localhost:18088", /loopback/], ["https://127.0.0.1:18088", /loopback/],
    ["http://203.0.113.5:18088", /private/], ["http://feed.example:18088", /private/], ["http://172.32.0.1:18088", /private/],
    ["http://someone:hidden-word@192.168.1.2:18088", /such as/], ["http://192.168.1.2:18088/feed?token=hidden-word", /such as/],
    ["ftp://192.168.1.2", /such as/], ["192.168.1.2:18088", /such as/]
  ]) {
    const s = sandbox(t, { env: withFeed(url), feedToken: FEED_TOKEN });
    const result = s.run("enable");
    assert.notEqual(result.status, 0, url);
    assert.match(result.stderr, message, url);
    assert.match(result.stderr, /DUNE_KYNES_FEED_URL/);
    assert.doesNotMatch(s.calls(), /compose/, url);
    assert.doesNotMatch(result.stdout + result.stderr, /hidden-word/);
  }
});

test("enable refuses a missing, empty, malformed or foreign token file, starts nothing, and never prints the token", { skip: !posix }, (t) => {
  for (const [feedToken, extra, message] of [
    [null, {}, /missing or empty/], ["", {}, /missing or empty/], ["short", {}, /16 to 256/],
    [`${FEED_TOKEN} two words`, {}, /16 to 256/], [`${FEED_TOKEN}\n${FEED_TOKEN}\n`, {}, /16 to 256/],
    [FEED_TOKEN, { MOCK_FEED_OWNER: "1001" }, /same owner/]
  ]) {
    const s = sandbox(t, { env: withFeed(FEED_URL), feedToken });
    const result = s.run("enable", extra);
    assert.notEqual(result.status, 0, String(feedToken));
    assert.match(result.stderr, message);
    assert.doesNotMatch(s.calls(), /compose/);
    assert.doesNotMatch(result.stdout + result.stderr + s.calls(), new RegExp(FEED_TOKEN));
  }
});

test("enable says plainly what is wrong with the reader, keeps the map, and never prints the token", { skip: !posix }, async (t) => {
  let answer = [200, "text/event-stream"];
  const asked = [];
  const server = http.createServer((req, res) => {
    if (!req.url.startsWith("/feed/")) return res.end("{}"); // the Console
    asked.push([req.url, req.headers.authorization]);
    const [status, type] = answer;
    res.writeHead(status, { "content-type": type });
    // A stream stays open: the question must not wait for its end.
    if (status === 200) res.write("retry: 3000\n\n"); else res.end("x");
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const ask = async (feed) => {
    const s = sandbox(t, { env: withFeed(FEED_URL), feedToken: `${FEED_TOKEN}\n` });
    const { status, output } = await s.enableBeside(url, { KYNES_FEED_URL: feed, KYNES_FEED_TOKEN_FILE: join(s.dir, "runtime/secrets/kynes-map-feed-token.txt") });
    assert.equal(status, 0, output);
    assert.doesNotMatch(s.calls(), / rm -f /);
    assert.doesNotMatch(output + s.calls(), new RegExp(FEED_TOKEN));
    return output;
  };
  const good = await ask(url);
  assert.match(good, /The feed reader answers/);
  assert.doesNotMatch(good, /Warning/);
  assert.deepEqual(asked, [["/feed/v1/stream?split=partition", `Bearer ${FEED_TOKEN}`]]);
  for (const [next, message] of [
    [[401, "text/plain"], /refused the token/], [[503, "text/plain"], /no fresh data/], [[429, "text/plain"], /as many readers as it takes/],
    [[404, "text/plain"], /not a feed reader/], [[200, "text/html"], /not a feed reader/], [[302, "text/plain"], /not a feed reader/]
  ]) {
    answer = next;
    const output = await ask(url);
    assert.match(output, /Warning: /, String(next));
    assert.match(output, message, String(next));
  }
  assert.match(await ask("http://127.0.0.1:9"), /Warning: [^]*could not be reached/);
});

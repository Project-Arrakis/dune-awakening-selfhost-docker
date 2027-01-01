import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The optional Kynes map container (issue #1870): it runs only from an exact digest, and with nothing it does not need.

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const compose = readFileSync(join(repoRoot, "docker-compose.kynes-map.yml"), "utf8");
const feedFile = "docker-compose.kynes-map-feed.yml";
const FEED_TOKEN = "invented-feed-token-0123456789";
// What Kynes v0.8.1 refuses at its start (parseServiceUrl, readFeedToken): it exits, so the container never becomes healthy.
const KYNES_START = `
const fs = require("node:fs"); const u = new URL(process.argv[1]);
const priv = /^(10|127|192\\.168|172\\.(1[6-9]|2\\d|3[01]))\\./.test(u.hostname) || !u.hostname.includes(".");
if (u.username || u.password || u.search || u.hash || u.pathname !== "/" || !/^https?:$/.test(u.protocol) || (u.protocol === "http:" && !priv)) process.exit(2);
if (!/^[A-Za-z0-9._~+/=-]{16,256}$/.test(fs.readFileSync("runtime/secrets/kynes-map-feed-token.txt", "utf8").trim())) process.exit(2);
`;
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
      *Config.Env*) cat "$MOCK_ID.env" 2>/dev/null ;;
      "inspect dune-kynes-map --format {{.Config.Image}}") echo "registry.example/kynes-before@sha256:${"cd".repeat(32)}" ;;
      *State.Running*) cat "$MOCK_ID.state" 2>/dev/null || echo "true false" ;;
      *State.Status*) echo "State: running, image registry.example/kynes" ;;
      *IPAddress*) echo 172.30.0.2 ;;
      *) if [ -e "$MOCK_ID.sick" ]; then echo starting; else echo "\${MOCK_HEALTH:-healthy}"; fi ;;
    esac ;;
  compose)
    [ -n "\${MOCK_RECREATED-1}" ] && echo new >"$MOCK_ID"
    [ -n "\${MOCK_RECREATED-1}" ] && rm -f "$MOCK_ID.state"
    [ -n "\${MOCK_GONE:-}" ] && : >"$MOCK_ID"
    rm -f "$MOCK_ID.sick" "$MOCK_ID.env"
    case "$*" in *map-feed.yml*)
      echo "KYNES_FEED_URL=$DUNE_KYNES_FEED_URL" >"$MOCK_ID.env"
      { [ -z "\${MOCK_FEED_SICK:-}" ] && node "$(dirname "$0")/kynes-start.js" "$DUNE_KYNES_FEED_URL" 2>/dev/null; } || : >"$MOCK_ID.sick" ;;
    esac
    exit "\${MOCK_UP:-0}" ;;
  image) exit "\${MOCK_IMAGE_HERE:-0}" ;;
  pull) exit "\${MOCK_PULL:-0}" ;;
  ps) echo dune-kynes-map ;;
  # With a Console to ask, what the script runs in the container is run for real.
  exec) [ -z "\${MOCK_DIES:-}" ] || { echo "$MOCK_DIES" >"$MOCK_ID.state"; exit 1; }; [ -n "\${KYNES_CONSOLE_URL:-}" ] || exit "\${MOCK_REACH:-0}"; shift 2; exec "$@" ;;
esac
`);
  writeFileSync(join(dir, "id"), "old\n");
  writeFileSync(join(dir, "bin/kynes-start.js"), KYNES_START.replace("argv[1]", "argv[2]"));
  writeFileSync(join(dir, "bin/hostname"), '#!/bin/sh\necho "${MOCK_ADDRESSES-192.0.2.10 172.17.0.1 10.0.0.255}"\n');
  // What tls-front-config.py answers for ADMIN_BIND_HOST=auto.
  writeFileSync(join(dir, "bin/python3"), '#!/bin/sh\necho "http://${MOCK_AUTO:-192.0.2.10}:8088"\n');
  // The key's owner decides the container's user; the test may itself run as root.
  writeFileSync(join(dir, "bin/stat"), '#!/bin/sh\ncase "$*" in *api-key*) echo "${MOCK_OWNER:-1000}" ;; *feed-token*) echo "${MOCK_FEED_OWNER:-${MOCK_OWNER:-1000}}" ;; *) echo "${MOCK_DIR_OWNER:-1000}" ;; esac\n');
  for (const name of ["docker", "stat", "python3", "hostname"]) chmodSync(join(dir, "bin", name), 0o755);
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
  for (const [extra, message] of [[{ MOCK_HEALTH: "starting" }, /healthy/], [{ MOCK_REACH: "3" }, /ADMIN_ALLOWED_IPS/]]) {
    const s = sandbox(t, { env: good });
    const result = s.run("enable", extra);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.match(s.calls().trim().split("\n").filter((line) => / rm -f /.test(line)).at(-1) || "", /docker rm -f dune-kynes-map/);
  }
});

test("a failure that leaves no map says so, what ran before, and what to do", { skip: !posix }, (t) => {
  const result = sandbox(t, { env: good }).run("enable", { MOCK_HEALTH: "starting" });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, new RegExp(`The map that runs now: registry\\.example/kynes-before@sha256:${"cd".repeat(32)}`), "said before it is replaced");
  assert.match(result.stderr, /No map runs now\. Put back what was changed in \.env[^\n]*run enable again[^\n]*Console's own map still works/);
  // The first try of all has nothing to put back.
  const first = sandbox(t, { env: good });
  writeFileSync(join(first.dir, "id"), "");
  const none = first.run("enable", { MOCK_HEALTH: "starting" });
  assert.match(none.stderr, /No map runs now/);
  assert.doesNotMatch(none.stdout + none.stderr, /The map that runs now|Put back/);
});

test("a Console that cannot be reached for a moment does not cost a map that ran before", { skip: !posix }, (t) => {
  const before = sandbox(t, { env: good });
  const result = before.run("enable", { MOCK_REACH: "2" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /could not reach the Console[^\n]*left running/);
  assert.doesNotMatch(before.calls(), / rm -f /);
  const first = sandbox(t, { env: good });
  writeFileSync(join(first.dir, "id"), "");
  assert.match(first.run("enable", { MOCK_REACH: "2" }).stderr, /could not reach the Console[^]*removed/);
  assert.match(first.calls(), / rm -f dune-kynes-map/);
});

test("a container from before that does not run is no map to keep", { skip: !posix }, (t) => {
  for (const state of ["false false", "true true"]) { // stopped, and one that Docker starts again and again
    const s = sandbox(t, { env: good });
    writeFileSync(join(s.dir, "id.state"), `${state}\n`);
    const result = s.run("enable", { MOCK_REACH: "2" });
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout + result.stderr, /The map that runs now|left running/, state);
    assert.match(result.stdout, /The container from before, which does not run: registry\.example\/kynes-before@sha256:/);
    assert.match(result.stderr, /could not reach the Console[^]*The new container was removed\. No map runs now\. Put back/, state);
  }
});

test("a new container that stops while it asks the Console is not called running", { skip: !posix }, (t) => {
  for (const state of ["false false", "true true"]) {
    const s = sandbox(t, { env: good });
    const result = s.run("enable", { MOCK_DIES: state });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /The map stopped after its start[^]*The new container was removed\. No map runs now\. Put back/, state);
    assert.doesNotMatch(result.stderr, /left running|did not answer/, state);
    assert.match(s.calls(), /docker logs --tail 20 dune-kynes-map/);
  }
});

test("a start that leaves no container at all says what to put back", { skip: !posix }, (t) => {
  const result = sandbox(t, { env: good }).run("enable", { MOCK_UP: "1", MOCK_GONE: "1" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /could not be started\. No map runs now\. Put back what was changed in \.env/);
});

test("an image that is not here and cannot be pulled changes nothing", { skip: !posix }, (t) => {
  for (const env of [good, `${good}DUNE_KYNES_FEED_URL=http://172.17.0.1:18088\n`]) {
    const s = sandbox(t, { env, feedToken: FEED_TOKEN });
    const result = s.run("enable", { MOCK_IMAGE_HERE: "1", MOCK_PULL: "1" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /image could not be pulled[^\n]*Nothing was changed/);
    assert.equal(s.calls().split("\n").filter((line) => line.startsWith("docker pull ")).length, 1);
    assert.doesNotMatch(s.calls(), /compose| rm -f /);
  }
  // One that is here is not asked of the registry: it may have been loaded from a file.
  const here = sandbox(t, { env: good });
  assert.equal(here.run("enable", { MOCK_PULL: "1" }).status, 0);
  assert.match(here.calls(), new RegExp(`docker image inspect registry\\.example/kynes@sha256:${DIGEST}`));
  assert.doesNotMatch(here.calls(), /docker pull/);
});

test("a folder in the place of the key or the token is named, before anything is touched", { skip: !posix }, (t) => {
  for (const name of ["kynes-map-api-key.txt", "kynes-map-feed-token.txt"]) {
    const s = sandbox(t, { env: `${good}DUNE_KYNES_FEED_URL=http://172.17.0.1:18088\n`, ...(name.includes("api") ? { key: null, feedToken: FEED_TOKEN } : {}) });
    mkdirSync(join(s.dir, "runtime/secrets", name));
    const result = s.run("enable");
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, new RegExp(`${name} is a folder[^\\n]*sudo rmdir`));
    assert.doesNotMatch(s.calls(), /compose|docker pull/);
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
  // The last says whether the map is left running: the Console may only be restarting, and a map that ran before was good.
  const cases = [[200, 200, null, true], [200, 401, /key/, false], [200, 403, /maps:read/, false], [200, 500, /expected/, true], [403, 200, /ADMIN_ALLOWED_IPS/, false]];
  for (const [h, p, message, left] of cases) {
    [health, partitions] = [h, p];
    const s = sandbox(t, { env: good, key: "dak_test_secret\n" });
    const { status, output } = await s.enableBeside(url);
    if (message) { assert.notEqual(status, 0, `${h} ${p}`); assert.match(output, message); } else assert.equal(status, 0, output);
    assert.equal(/ rm -f /.test(s.calls()), !left, `${h} ${p}`);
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
  // The short form, because Compose carries its z (the SELinux label) out; enable makes sure that the file is there.
  assert.match(feed, /- \.\/runtime\/secrets\/kynes-map-feed-token\.txt:\/run\/secrets\/kynes_feed_token:ro,z/);
  assert.match(compose, /- \.\/runtime\/secrets\/kynes-map-api-key\.txt:\/run\/secrets\/kynes_api_key:ro,z/);
  assert.doesNotMatch(feed, /ports:|network|privileged|cap_add|extra_hosts/);
  assert.doesNotMatch(compose, /FEED|feed/, "without the settings the container is made from the same file as before");
});

test("without a feed address nothing changes, also with a token file lying there", { skip: !posix }, (t) => {
  for (const s of [sandbox(t, { env: good }), sandbox(t, { env: good, feedToken: FEED_TOKEN }), sandbox(t, { env: withFeed("") })]) {
    const result = s.run("enable");
    assert.equal(result.status, 0, result.stderr);
    assert.match(s.calls(), /docker compose -p dune-kynes-map -f docker-compose\.kynes-map\.yml up -d --force-recreate /);
    assert.doesNotMatch(s.calls(), /kynes-map-feed|KYNES_FEED_URL/);
    assert.match(result.stdout, /^Feed reader: not set$/m);
    assert.doesNotMatch(result.stderr, /feed/i);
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
    ["http://10.0.0.999:18088", /0 to 255/], ["http://10.08.0.1:18088", /0 to 255/], ["http://10.0.0.01:18088", /0 to 255/], ["http://10.1.2:18088", /such as|0 to 255/],
    ["http://192.168.1.2:99999", /1 to 65535/], ["http://192.168.1.2:0", /1 to 65535/], ["http://192.168.1.2:08088", /1 to 65535/], ["https://feed.example:65536", /1 to 65535/],
    ["https://300.1.1.1", /0 to 255/], ["https://1.2.3", /0 to 255/], ["https://0.0.0.0", /0\.0\.0\.0 is where a program listens/], ["http://0.0.0.0:18088", /0\.0\.0\.0 is where a program listens/], ["http://[fd00::1]:18088", /such as/], ["http://feed.internal:18088", /private IPv4/], ["https://LOCALHOST", /loopback/],
    ["https://feed..example", /such as/], ["https://-feed.example", /such as/], ["https://feed.example.", /such as/], [`https://${"a".repeat(64)}.example`, /such as/],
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

test("enable takes the addresses the map can use", { skip: !posix }, (t) => {
  for (const url of ["http://10.0.0.255:65535", "http://172.17.0.1", "https://feed.example", "https://Feed-1.example:8443/", "https://198.51.100.4"]) {
    const s = sandbox(t, { env: withFeed(url), feedToken: FEED_TOKEN });
    const result = s.run("enable");
    assert.equal(result.status, 0, result.stderr);
    assert.match(s.calls(), /map-feed\.yml up -d/, url);
    assert.doesNotMatch(result.stderr, /without the feed reader/, url);
  }
});

test("a token file that is a link is refused, and one this user may not read is named", { skip: !posix }, (t) => {
  const link = sandbox(t, { env: withFeed(FEED_URL) });
  writeFileSync(join(link.dir, "elsewhere"), FEED_TOKEN);
  symlinkSync(join(link.dir, "elsewhere"), join(link.dir, "runtime/secrets/kynes-map-feed-token.txt"));
  const refused = link.run("enable");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /not a link/);
  assert.doesNotMatch(link.calls(), /compose/);
  if (process.getuid() === 0) return; // root reads everything
  const closed = sandbox(t, { env: withFeed(FEED_URL), feedToken: FEED_TOKEN });
  chmodSync(join(closed.dir, "runtime/secrets/kynes-map-feed-token.txt"), 0o000);
  const result = closed.run("enable");
  assert.match(result.stderr, /may not read [^]*kynes-map-feed-token\.txt/);
});

test("a feed reader the map does not start with never leaves the operator without a map", { skip: !posix }, (t) => {
  const s = sandbox(t, { env: withFeed(FEED_URL), feedToken: FEED_TOKEN });
  const result = s.run("enable", { MOCK_FEED_SICK: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /The map did not start\. Trying once without the feed reader\.[^]*Warning: the map did not start with the feed reader, and runs without it/);
  const starts = s.calls().split("\n").filter((line) => / up -d /.test(line));
  assert.equal(starts.length, 2);
  assert.match(starts[0], /map-feed\.yml/);
  assert.doesNotMatch(starts[1], /map-feed\.yml/);
  assert.doesNotMatch(s.calls(), / rm -f |docker exec [^]*FEED/);
  assert.match(result.stdout, /Feed reader: set in \.env, but the running map does not use it/);
  // A map that does not start either way is this run's own, and goes.
  const broken = sandbox(t, { env: withFeed(FEED_URL), feedToken: FEED_TOKEN });
  const failed = broken.run("enable", { MOCK_HEALTH: "starting" });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /did not become healthy/);
  assert.doesNotMatch(failed.stderr, /Warning: the map did not start with the feed reader/, "the reader is not blamed for what fails without it too");
  assert.match(broken.calls(), / rm -f dune-kynes-map/);
  // When the old container was never replaced, it is left alone.
  const kept = sandbox(t, { env: withFeed(FEED_URL), feedToken: FEED_TOKEN });
  const same = kept.run("enable", { MOCK_UP: "1", MOCK_RECREATED: "" });
  assert.notEqual(same.status, 0);
  assert.match(same.stderr, /left as it is/);
  assert.equal(kept.calls().split("\n").filter((line) => / up -d /.test(line)).length, 1);
});

test("plain http to another computer is warned about: the token can be read on the way", { skip: !posix }, (t) => {
  for (const [url, warned] of [[FEED_URL, false], ["http://192.168.1.2:18088", true], ["https://feed.example", false]]) {
    const result = sandbox(t, { env: withFeed(url), feedToken: FEED_TOKEN }).run("enable");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(/Warning: [^\n]*not an address of this host[^\n]*unencrypted/.test(result.stderr), warned, url);
  }
  // A host that does not tell its addresses is not guessed about.
  assert.doesNotMatch(sandbox(t, { env: withFeed("http://192.168.1.2:18088"), feedToken: FEED_TOKEN }).run("enable", { MOCK_ADDRESSES: "" }).stderr, /not an address of this host/);
});

test("status says whether a feed reader is set and whether the running map uses it, never where it is", { skip: !posix }, (t) => {
  const status = (env, running) => {
    const s = sandbox(t, { env, feedToken: FEED_TOKEN });
    writeFileSync(join(s.dir, "id.env"), `KYNES_BASE_PATH=/kynes\n${running ? `KYNES_FEED_URL=${running}\n` : ""}`);
    const result = s.run("status");
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /172\.17|10\.0/);
    return result.stdout;
  };
  assert.match(status(good, ""), /Feed reader: not set/);
  assert.match(status(withFeed(`${FEED_URL}/`), FEED_URL), /Feed reader: set, and the running map uses it/);
  assert.match(status(withFeed(FEED_URL), ""), /set in \.env, but the running map does not use it[^\n]*enable/);
  assert.match(status(withFeed(FEED_URL), "http://10.0.0.1:1"), /the running map uses another address[^\n]*enable/);
  assert.match(status(good, FEED_URL), /cleared in \.env, but the running map still uses it[^\n]*enable/);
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

// A stand-in for everything the question meets: the Console, the map's own status, and the feed reader.
async function feedStage(t) {
  const stage = { answer: [200, { "content-type": "text/event-stream" }], own: undefined, asked: [] };
  const server = http.createServer((req, res) => {
    if (req.url === "/kynes/api/map/status") return stage.own ? res.end(JSON.stringify({ feed: Array.isArray(stage.own) ? stage.own.length > 1 ? stage.own.shift() : stage.own[0] : stage.own })) : res.writeHead(404).end();
    if (!req.url.startsWith("/feed/")) return res.end("{}"); // the Console
    stage.asked.push([req.url, req.headers.authorization]);
    const [status, headers] = stage.answer;
    res.writeHead(status, headers);
    // A stream stays open: the question must not wait for its end.
    if (status === 200) res.write("retry: 3000\n\n"); else res.end("x");
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  stage.url = `http://127.0.0.1:${server.address().port}`;
  stage.ask = async (feed = stage.url, extra = {}) => {
    const s = sandbox(t, { env: withFeed(FEED_URL), feedToken: `${FEED_TOKEN}\n` });
    const { status, output } = await s.enableBeside(stage.url, { KYNES_FEED_URL: feed, KYNES_FEED_TOKEN_FILE: join(s.dir, "runtime/secrets/kynes-map-feed-token.txt"), KYNES_BASE_PATH: "/kynes", KYNES_PORT: String(server.address().port), ...extra });
    assert.equal(status, 0, output);
    assert.doesNotMatch(s.calls(), / rm -f /);
    assert.doesNotMatch(output + s.calls(), new RegExp(FEED_TOKEN));
    return output;
  };
  return stage;
}

test("the map's own word comes first: a reader with every place taken by this very map is not called full", { skip: !posix }, async (t) => {
  const stage = await feedStage(t);
  stage.own = { enabled: true, connected: true, reason: "ok" };
  stage.answer = [429, {}];
  const output = await stage.ask();
  assert.match(output, /The map is connected to the feed reader/);
  assert.doesNotMatch(output, /Warning/);
  assert.deepEqual(stage.asked, [], "no second stream");
  // The map tries again by itself after a failure, up to a minute later.
  stage.own = { enabled: true, connected: false, reason: "agent-down" };
  stage.answer = [200, { "content-type": "text/event-stream" }];
  assert.match(await stage.ask(), /The feed reader answers\. The map connects to it within a minute/);
  stage.answer = [429, {}];
  assert.match(await stage.ask(), /Warning: [^]*as many readers as it takes[^]*HTTP 429/);
  // A map that does not say: it may be one of them itself.
  stage.own = undefined;
  assert.match(await stage.ask(), /as many readers as it takes[^]*may be one of them/);
});

test("a map that is still connecting is waited for, and the reader is not asked beside it", { skip: !posix }, async (t) => {
  const stage = await feedStage(t);
  const starting = { enabled: true, connected: false, reason: "starting" };
  stage.own = [starting, starting, { enabled: true, connected: true, reason: "ok" }];
  assert.match(await stage.ask(), /The map is connected to the feed reader/);
  assert.equal(stage.own.length, 1, "asked three times");
  assert.deepEqual(stage.asked, []);
  // Not for ever: after 5 seconds the reader is asked for the reason.
  stage.own = starting;
  stage.answer = [401, {}];
  assert.match(await stage.ask(), /refused the token/);
});

test("enable says plainly what is wrong with the reader, keeps the map, and never prints the token", { skip: !posix }, async (t) => {
  const stage = await feedStage(t);
  const fine = await stage.ask();
  assert.match(fine, /The feed reader answers/);
  assert.doesNotMatch(fine, /Warning/);
  assert.deepEqual(stage.asked, [["/feed/v1/stream?split=partition", `Bearer ${FEED_TOKEN}`]]);
  for (const [status, headers, message] of [
    [401, {}, /refused the token[^]*HTTP 401/], [403, {}, /refused the token[^]*HTTP 403/], [503, {}, /no fresh data/], [500, {}, /an error \(HTTP 500\)/],
    [404, {}, /not a feed reader \(HTTP 404\)/], [200, { "content-type": "text/html" }, /not a feed reader \(HTTP 200/]
  ]) {
    stage.answer = [status, headers];
    const output = await stage.ask();
    assert.match(output, /Warning: /, String(status));
    assert.match(output, message, String(status));
  }
  assert.match(await stage.ask("http://127.0.0.1:9"), /Warning: [^]*could not be reached/);
  assert.match(await stage.ask(stage.url, { KYNES_FEED_TOKEN_FILE: "/nowhere/token" }), /Warning: [^]*the map may not read its token file/);
});

test("a redirect is not followed, so the token goes nowhere else", { skip: !posix }, async (t) => {
  const stage = await feedStage(t);
  stage.answer = [302, { location: `${stage.url}/feed/elsewhere` }];
  assert.match(await stage.ask(), /not a feed reader \(HTTP 302\)/);
  assert.deepEqual(stage.asked.map(([url]) => url), ["/feed/v1/stream?split=partition"]);
});

test("a reader that takes the call and never answers is given up after 5 seconds", { skip: !posix }, async (t) => {
  const stage = await feedStage(t);
  const silent = net.createServer(() => {}).listen(0, "127.0.0.1");
  await new Promise((resolve) => silent.once("listening", resolve));
  t.after(() => silent.close());
  const from = Date.now();
  assert.match(await stage.ask(`http://127.0.0.1:${silent.address().port}`), /did not answer within 5 seconds/);
  assert.ok(Date.now() - from >= 4900 && Date.now() - from < 15_000, `${Date.now() - from} ms`);
});

test("a certificate or a name that is wrong is named, each with its own next step", { skip: !posix }, async (t) => {
  const stage = await feedStage(t);
  // What Node reports for each, put in the place of the one call to the reader.
  const stub = join(mkdtempSync(join(tmpdir(), "kynes-fetch-")), "fetch.cjs");
  t.after(() => rmSync(join(stub, ".."), { recursive: true, force: true }));
  writeFileSync(stub, 'const real = globalThis.fetch; globalThis.fetch = (url, options) => (String(url).includes("/feed/") ? Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: process.env.MOCK_CODE } })) : real(url, options));');
  for (const [code, message] of [
    ["CERT_HAS_EXPIRED", /has expired[^]*Renew/], ["ERR_TLS_CERT_ALTNAME_INVALID", /for another name/], ["DEPTH_ZERO_SELF_SIGNED_CERT", /not trusted/],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", /not trusted/], ["ENOTFOUND", /name in DUNE_KYNES_FEED_URL is not known/], ["ERR_SSL_WRONG_VERSION_NUMBER", /no https/], ["EHOSTUNREACH", /could not be reached \(EHOSTUNREACH\)/]
  ]) {
    const output = await stage.ask("https://feed.example", { NODE_OPTIONS: `--require=${stub}`, MOCK_CODE: code });
    assert.match(output, /Warning: /, code);
    assert.match(output, message, code);
  }
});

const openssl = posix && spawnSync("openssl", ["version"]).status === 0;
test("a self-signed certificate is refused for real", { skip: !openssl }, async (t) => {
  const stage = await feedStage(t);
  const dir = mkdtempSync(join(tmpdir(), "kynes-cert-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", join(dir, "k"), "-out", join(dir, "c")], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  const asked = [];
  const server = https.createServer({ key: readFileSync(join(dir, "k")), cert: readFileSync(join(dir, "c")) }, (req, res) => { asked.push(req.url); res.end(); }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  assert.match(await stage.ask(`https://127.0.0.1:${server.address().port}`), /certificate of the feed reader is not trusted/);
  assert.deepEqual(asked, [], "the token was not sent");
});

test("a question that could not be asked is not called a wrong reader", { skip: !posix }, (t) => {
  const result = sandbox(t, { env: withFeed(FEED_URL), feedToken: FEED_TOKEN }).run("enable");
  assert.match(result.stderr, /Warning: [^]*could not be checked/);
  assert.doesNotMatch(result.stderr, /not a feed reader/);
});

const composeThere = posix && spawnSync("docker", ["compose", "version"]).status === 0;
test("Docker Compose takes both files together", { skip: !composeThere && "docker compose is not here" }, () => {
  const config = spawnSync("docker", ["compose", "--env-file", "/dev/null", "-f", "docker-compose.kynes-map.yml", "-f", feedFile, "config", "--format", "json"], {
    cwd: repoRoot, encoding: "utf8", env: { ...process.env, DUNE_KYNES_IMAGE: "registry.example/kynes", DUNE_KYNES_IMAGE_SHA256: DIGEST, DUNE_KYNES_FEED_URL: FEED_URL }
  });
  assert.equal(config.status, 0, config.stderr);
  const service = JSON.parse(config.stdout).services["dune-kynes-map"];
  assert.equal(service.environment.KYNES_FEED_URL, FEED_URL);
  assert.equal(service.environment.KYNES_BASE_PATH, "/kynes");
  for (const target of ["/run/secrets/kynes_api_key", "/run/secrets/kynes_feed_token"]) {
    const mount = service.volumes.find((volume) => volume.target === target);
    assert.equal(mount?.read_only, true, target);
    assert.equal(mount.bind?.selinux, "z", target);
  }
  assert.equal(service.ports, undefined);
});

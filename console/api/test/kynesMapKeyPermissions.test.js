import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The permission repair runs at every server start. On an installation of root's, the Kynes map's key belongs to another
// user on purpose (the map does not run as root), and the repair must leave that one file, and the feed reader's token beside it, as they are.

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const posix = process.platform !== "win32";
// Only root can give a file away. CI may become root for this; elsewhere the test runs when the suite does as root.
const root = !posix ? null : process.getuid() === 0 ? [] : process.env.CI && spawnSync("sudo", ["-n", "true"]).status === 0 ? ["sudo", "-n"] : null;
const KEY = "runtime/secrets/kynes-map-api-key.txt";
const FEED = "runtime/secrets/kynes-map-feed-token.txt";
const OTHER = "runtime/secrets/other.txt";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "kynes-key-"));
  t.after(() => execFileSync((root || [])[0] || "rm", root?.length ? ["-n", "rm", "-rf", dir] : ["-rf", dir]));
  for (const folder of ["runtime/scripts", "runtime/secrets", "runtime/generated", "runtime/logs", "runtime/text-router", "bin"]) mkdirSync(join(dir, folder), { recursive: true });
  for (const file of ["repair-host-runtime-permissions.sh", "host-paths.sh"]) copyFileSync(join(repoRoot, "runtime/scripts", file), join(dir, "runtime/scripts", file));
  chmodSync(dir, 0o755); // readable here after it is given to root
  // Runs what the helper container would run, on the same folder.
  writeFileSync(join(dir, "bin/docker"), `#!/usr/bin/env bash
set -euo pipefail
[ "$1 $2" = "run --rm" ] || exit 0
envs=(); script=""; shift 2
while [ "$#" -gt 0 ]; do
  case "$1" in
    -e) envs+=("$2"); shift 2 ;;
    -lc) script="$2"; shift 2 ;;
    *) shift ;;
  esac
done
env "\${envs[@]}" bash -c "$script"
`);
  chmodSync(join(dir, "bin/docker"), 0o755);
  writeFileSync(join(dir, KEY), "dak_test", { mode: 0o600 });
  writeFileSync(join(dir, FEED), "invented-feed-token", { mode: 0o600 });
  writeFileSync(join(dir, OTHER), "other", { mode: 0o600 });
  const repair = (owner, before = "true") => spawnSync(...command(["bash", "-c", `cd "$1" && ${before} && PATH="$1/bin:$PATH" DUNE_HOST_UID=${owner} DUNE_HOST_GID=${owner} DUNE_RUNTIME_HOST_REPO_ROOT="$1" bash runtime/scripts/repair-host-runtime-permissions.sh`, "repair", dir]), { encoding: "utf8" });
  const owner = (file) => execFileSync("stat", ["-c", "%u:%g", join(dir, file)], { encoding: "utf8" }).trim();
  return { dir, repair, owner };
}
const command = (args) => { const all = [...(root || []), ...args]; return [all[0], all.slice(1)]; };

test("on an installation of root's the map's key keeps its owner and mode, and the file beside it is repaired", { skip: !root }, (t) => {
  const s = fixture(t);
  const result = s.repair(0, `chown -R 0:0 . && chown 10001:10001 ${KEY} ${FEED} && chown 4242:4242 ${OTHER} && chmod 400 ${KEY} ${FEED} ${OTHER}`);
  assert.equal(result.status, 0, result.stderr);
  for (const file of [KEY, FEED]) {
    assert.equal(s.owner(file), "10001:10001", file);
    assert.equal(statSync(join(s.dir, file)).mode & 0o777, 0o400, file);
  }
  assert.equal(s.owner(OTHER), "0:0");
  assert.equal(statSync(join(s.dir, OTHER)).mode & 0o777, 0o600);
});

test("a link in the key's or the token's place, and a file of that name elsewhere, are repaired", { skip: !root }, (t) => {
  for (const file of [KEY, FEED]) {
    const s = fixture(t);
    const result = s.repair(0, `chown -R 0:0 . && rm ${file} && ln -s other.txt ${file} && mkdir -p runtime/secrets/runtime/secrets && echo x > runtime/secrets/${file} && chown -h 10001:10001 ${file} runtime/secrets/${file}`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(s.owner(file), "0:0", file);
    assert.equal(s.owner(`runtime/secrets/${file}`), "0:0", file);
  }
});

test("on any other installation the key is given to the owner, as before: the map runs as that user and the backup reads it", { skip: !root }, (t) => {
  const s = fixture(t);
  const result = s.repair(1234, `chown -R 1234:1234 . && chown 0:0 ${KEY} ${FEED}`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(s.owner(KEY), "1234:1234");
  assert.equal(s.owner(FEED), "1234:1234");
});

test("the key is left out by its exact path, for a repair to root only", { skip: !posix }, (t) => {
  // Without root the repair cannot give files away: what it asks for is written down instead.
  const s = fixture(t);
  writeFileSync(join(s.dir, "bin/chown"), `#!/bin/sh\nprintf '%s\\n' "$@" >>"${join(s.dir, "asked")}"\n`);
  chmodSync(join(s.dir, "bin/chown"), 0o755);
  const me = posix && process.getuid();
  for (const [target, left] of [[0, true], [me + 1, false]]) {
    writeFileSync(join(s.dir, "asked"), "");
    spawnSync("bash", ["-c", 'cd "$1" && PATH="$1/bin:$PATH" DUNE_HOST_UID="$2" DUNE_HOST_GID="$2" DUNE_RUNTIME_HOST_REPO_ROOT="$1" bash runtime/scripts/repair-host-runtime-permissions.sh', "repair", s.dir, String(target)], { encoding: "utf8" });
    const asked = readFileSync(join(s.dir, "asked"), "utf8").split("\n");
    if (me === 0 && target === 0) continue; // nothing to give away: the tests above cover root
    assert.ok(asked.includes(OTHER), `target ${target}`);
    for (const file of [KEY, FEED]) assert.equal(asked.includes(file), !left, `target ${target}, ${file}`);
  }
});

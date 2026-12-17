import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The Console image is built from inputs that cannot move under us: every base image is pinned by
// digest, the Go toolchain image names its patch release, and the Docker CLI download is checked against a
// sha256 per architecture. These tests read the Dockerfile; the image scan in CI is what judges the versions.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
// Normalised to LF so a CRLF checkout cannot fail the multi-line patterns below.
const dockerfile = readFileSync(resolve(root, "console/api/Dockerfile"), "utf8").replace(/\r\n/g, "\n");
const lines = dockerfile.split("\n");
const code = lines.filter((line) => !/^\s*#/.test(line)).join("\n");

test("every FROM line is pinned by a sha256 digest", () => {
  const from = lines.filter((line) => /^FROM\s/.test(line));
  assert.ok(from.length >= 3, "expected the web-build, compose-build and runtime stages");
  for (const line of from) assert.match(line, /@sha256:[0-9a-f]{64}(\s|$)/, `not pinned by digest: ${line}`);
});

test("the node and Go base images name their patch release, so the level can be read from the file", () => {
  for (const line of lines.filter((l) => /^FROM\s.*\bnode:/.test(l))) assert.match(line, /node:\d+\.\d+\.\d+-trixie-slim@/, line);
  const go = lines.find((l) => /^FROM\s.*golang:/.test(l));
  assert.match(go, /golang:\d+\.\d+\.\d+-alpine\d+\.\d+@sha256:/);
});

test("the Docker CLI download is checked against a 64-hex sha256 per architecture, fetched over https only", () => {
  const hashes = [...dockerfile.matchAll(/docker_sha="([0-9a-f]+)"/g)].map((m) => m[1]);
  assert.equal(hashes.length, 2, "one hash for amd64 and one for arm64");
  for (const hash of hashes) assert.equal(hash.length, 64);
  assert.notEqual(hashes[0], hashes[1]);
  assert.match(dockerfile, /curl -fsSL --proto '=https' --proto-redir '=https' "https:\/\/download\.docker\.com\/linux\/static\/stable\/\$\{docker_arch\}\/docker-\d+\.\d+\.\d+\.tgz"/);
  assert.match(dockerfile, /sha256sum -c \/tmp\/docker\.sha256/);
});

test("the Compose plugin is built from a tag checked against its commit id, with a raised golang.org/x/net", () => {
  assert.match(dockerfile, /^ARG COMPOSE_COMMIT=[0-9a-f]{40}$/m);
  assert.match(dockerfile, /test "\$\(git rev-parse HEAD\)" = "\$\{COMPOSE_COMMIT\}"/);
  const net = dockerfile.match(/^ARG X_NET_VERSION=v(\d+)\.(\d+)\.(\d+)$/m);
  assert.ok(net, "X_NET_VERSION must be a plain version");
  // v0.64.0 is the first release with the current network-library fixes; never go back below it.
  assert.ok(Number(net[1]) > 0 || Number(net[2]) >= 64, `golang.org/x/net ${net.slice(1).join(".")} is below v0.64.0`);
});

test("the runtime stage upgrades the shadow packages in place, as the other fixed base-image packages", () => {
  const upgrade = dockerfile.match(/--only-upgrade \\\n([\s\S]*?)&& apt-get install -y --no-install-recommends \\\n/);
  assert.ok(upgrade, "the targeted --only-upgrade list must still be there");
  const packages = upgrade[1].split(/\\\n/).map((s) => s.trim()).filter(Boolean);
  for (const name of ["login.defs", "passwd", "libc6", "libssl3t64", "zlib1g"]) assert.ok(packages.includes(name), `${name} is missing from the targeted upgrade list`);
  assert.doesNotMatch(code, /apt-get\s+(dist-)?upgrade/, "no blanket upgrade (hadolint DL3005)");
});

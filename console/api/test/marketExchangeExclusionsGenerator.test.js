// The generator that writes runtime/data/market-exchange-exclusions.json from the game's private item table (#1649).
// It runs as a command, so these tests run it as one, with temporary input and output files.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../../scripts/market-exchange-exclusions.mjs", import.meta.url));

function withFiles(run) {
  const dir = mkdtempSync(join(tmpdir(), "market-exclusions-gen-"));
  try {
    const game = [
      { id: "Tagged_01", tags: ["Items.ExcludeFromExchange"] },
      { id: "GrantX_02", tags: ["Items.HideFromExchange", "Other"] },
      { id: "Plain", tags: ["Items.Something"] },
      { id: "GameOnly", tags: ["Items.ExcludeFromExchange"] }
    ];
    const catalog = [{ id: "Tagged_01" }, { id: "GrantX2", grantId: "GrantX_02" }, { id: "Plain" }, { id: "NotInGame" }];
    writeFileSync(join(dir, "game.json"), JSON.stringify(game));
    writeFileSync(join(dir, "catalog.json"), JSON.stringify(catalog));
    writeFileSync(join(dir, "out.json"), JSON.stringify({ consoleAdditions: [{ id: "ProcessedIce", reason: "Console addition: currency" }] }));
    const generate = (...extra) => spawnSync(process.execPath, [SCRIPT, "--items", join(dir, "game.json"), "--catalog", join(dir, "catalog.json"), "--out", join(dir, "out.json"), "--build", "9.9.9", ...extra], { encoding: "utf8" });
    return run({ dir, generate, read: () => JSON.parse(readFileSync(join(dir, "out.json"), "utf8")) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the generator keeps catalog ids only, records the grant id of an item it matched through one, and keeps the Console additions", () => {
  withFiles(({ generate, read }) => {
    const run = generate();
    assert.equal(run.status, 0, run.stderr);
    const out = read();
    assert.deepEqual(out.game, ["GrantX2", "Tagged_01"], "catalog ids, sorted; the game-only id is not a catalog id");
    assert.deepEqual(out.gameGrantIds, ["GrantX_02"], "the game id that matched through a grant id is recorded separately");
    assert.equal(out.provenance.gameBuild, "9.9.9");
    assert.equal(out.provenance.gameCount, 2);
    assert.deepEqual(out.consoleAdditions.map((entry) => entry.id), ["ProcessedIce"]);
  });
});

test("the generator refuses to write a list with no game ids, or from a table with no tags, and leaves the old file alone", () => {
  withFiles(({ dir, generate }) => {
    const before = readFileSync(join(dir, "out.json"), "utf8");
    writeFileSync(join(dir, "game.json"), JSON.stringify([{ id: "Tagged_01", tags: [] }, { id: "Plain", tags: ["Items.Something"] }]));
    const none = generate();
    assert.notEqual(none.status, 0, "nothing tagged: refuse");
    assert.match(none.stderr, /no .*tagged|0 game ids/i);
    writeFileSync(join(dir, "game.json"), JSON.stringify([{ id: "Tagged_01" }, { id: "Plain" }]));
    const noTags = generate();
    assert.notEqual(noTags.status, 0, "rows with no tags field: refuse");
    assert.match(noTags.stderr, /tags/i);
    assert.equal(readFileSync(join(dir, "out.json"), "utf8"), before, "the old file is untouched");
  });
});

test("the generator refuses to rewrite when the previous output is damaged, and never takes a flag as another flag's value", () => {
  withFiles(({ dir, generate }) => {
    writeFileSync(join(dir, "out.json"), "{ not json");
    const damaged = generate();
    assert.notEqual(damaged.status, 0, "do not silently drop the Console additions");
    assert.match(damaged.stderr, /damaged|not readable|additions/i);
    assert.equal(readFileSync(join(dir, "out.json"), "utf8"), "{ not json");
  });
  const flag = spawnSync(process.execPath, [SCRIPT, "--items", "--build", "--check"], { encoding: "utf8" });
  assert.equal(flag.status, 2, "a missing value is a usage error");
});

test("the generator refuses a previous output that parses but is not an object with a consoleAdditions list", () => {
  for (const damaged of ["null", "[]", "{}", '{"consoleAdditions": "x"}']) {
    withFiles(({ dir, generate }) => {
      writeFileSync(join(dir, "out.json"), damaged);
      const run = generate();
      assert.notEqual(run.status, 0, `previous output ${damaged}`);
      assert.match(run.stderr, /consoleAdditions/);
      assert.equal(readFileSync(join(dir, "out.json"), "utf8"), damaged);
    });
  }
});

test("the shrink guard allows exactly 10 percent and refuses more; a previous output without game skips the guard", () => {
  const run = (previousCount, newCount) => withFiles(({ dir, generate }) => {
    const ids = Array.from({ length: newCount }, (_, index) => `New_${index}`);
    writeFileSync(join(dir, "game.json"), JSON.stringify(ids.map((id) => ({ id, tags: ["Items.ExcludeFromExchange"] }))));
    writeFileSync(join(dir, "catalog.json"), JSON.stringify(ids.map((id) => ({ id }))));
    writeFileSync(join(dir, "out.json"), JSON.stringify({ consoleAdditions: [], game: Array.from({ length: previousCount }, (_, index) => `Old_${index}`) }));
    return generate().status;
  });
  assert.equal(run(20, 18), 0, "20 to 18 is exactly 10 percent: allowed");
  assert.equal(run(20, 17), 3, "20 to 17 is more than 10 percent: refused");
  assert.equal(run(0, 2), 0, "a previous output without game ids has nothing to compare with");
});

test("the generator refuses a list much smaller than the previous one unless --allow-shrink is given", () => {
  withFiles(({ dir, generate, read }) => {
    const previousGame = Array.from({ length: 20 }, (_, index) => `Old_${index}`);
    writeFileSync(join(dir, "out.json"), JSON.stringify({ consoleAdditions: [{ id: "ProcessedIce", reason: "Console addition: currency" }], game: previousGame }));
    const refused = generate();
    assert.equal(refused.status, 3, "2 ids after 20 is a shrink of 90 percent");
    assert.match(refused.stderr, /allow-shrink/);
    assert.deepEqual(read().game, previousGame, "the old file is untouched");
    const allowed = generate("--allow-shrink");
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.deepEqual(read().game, ["GrantX2", "Tagged_01"]);
  });
  withFiles(({ dir, generate }) => {
    writeFileSync(join(dir, "out.json"), JSON.stringify({ consoleAdditions: [], game: ["Old_1", "Old_2"] }));
    assert.equal(generate().status, 0, "a same-size list is not a shrink");
  });
});

test("the generator writes atomically and --check reports a stale or a current file", () => {
  withFiles(({ dir, generate }) => {
    assert.equal(generate("--check").status, 1, "a file that was never generated is stale");
    assert.equal(generate().status, 0);
    assert.deepEqual(readdirSync(dir).sort(), ["catalog.json", "game.json", "out.json"], "no temporary file is left behind");
    assert.equal(generate("--check").status, 0);
    writeFileSync(join(dir, "game.json"), JSON.stringify([{ id: "Tagged_01", tags: ["Items.ExcludeFromExchange"] }]));
    assert.equal(generate("--check").status, 1, "a changed game table makes the file stale");
    writeFileSync(join(dir, "game.json"), JSON.stringify([{ id: "Tagged_01", tags: [] }]));
    assert.equal(generate("--check").status, 3, "a table with no tagged item is the wrong table, not a stale file");
    writeFileSync(join(dir, "game.json"), JSON.stringify([{ id: "Tagged_01" }]));
    assert.equal(generate("--check").status, 3, "so is one with no tags field");
  });
});

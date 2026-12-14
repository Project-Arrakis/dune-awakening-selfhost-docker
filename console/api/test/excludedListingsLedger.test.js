// Excluded listings sweep (#1651): the ledger file's own durability and shape (second review round, F6).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEDGER_DIRECTORY, createFileLedger } from "../src/services/excludedListings.js";

const posix = process.platform !== "win32";

function withRepo(fn) {
  const root = mkdtempSync(join(tmpdir(), "ledger-"));
  try { return fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
const linesOf = (root, ledger) => readFileSync(join(root, ledger.file), "utf8");

test("F6: the folder entry of a new ledger file is flushed to disk (a flushed file that is not in its folder is lost)", { skip: !posix }, () => {
  withRepo((root) => {
    const flushed = [];
    const ledger = createFileLedger({ repoRoot: root }, () => 1, { fsyncImpl: (fd) => flushed.push(fd) });
    assert.equal(flushed.length, 1, "the folder is flushed once when the file is created, before any line");
    ledger.append({ kind: "x" });
    assert.equal(flushed.length, 2, "then every line is flushed");
    ledger.close();
  });
});

test("F6: a line that failed half-way leaves a broken fragment; the next line starts on a new line so the file stays parseable line by line", () => {
  withRepo((root) => {
    let calls = 0;
    const writeImpl = (fd, buffer, offset, length) => {
      calls += 1;
      if (calls === 1) { writeSync(fd, buffer, offset, 10); throw new Error("disk full"); }
      return writeSync(fd, buffer, offset, length);
    };
    const ledger = createFileLedger({ repoRoot: root }, () => 1, { fsyncImpl: () => {}, writeImpl });
    assert.throws(() => ledger.append({ kind: "first", big: "x".repeat(50) }), /disk full/);
    ledger.append({ kind: "second" });
    ledger.append({ kind: "third" });
    ledger.close();
    const lines = linesOf(root, ledger).split("\n").filter(Boolean);
    assert.equal(lines.length, 3, "fragment, second, third");
    assert.throws(() => JSON.parse(lines[0]), "the fragment is its own broken line");
    assert.equal(JSON.parse(lines[1]).kind, "second");
    assert.equal(JSON.parse(lines[2]).kind, "third");
  });
});

test("F6: a write that takes only part of a line is repeated until the whole line is in the file", () => {
  withRepo((root) => {
    const sizes = [];
    const writeImpl = (fd, buffer, offset, length) => {
      const part = Math.min(length, 7);
      sizes.push(part);
      return writeSync(fd, buffer, offset, part);
    };
    const ledger = createFileLedger({ repoRoot: root }, () => 1, { fsyncImpl: () => {}, writeImpl });
    ledger.append({ kind: "long", text: "y".repeat(100) });
    ledger.close();
    assert.ok(sizes.length > 10, "many short writes");
    const lines = linesOf(root, ledger).split("\n").filter(Boolean);
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).text.length, 100);
  });
});

test("F6: an existing ledger folder keeps its mode (the market-bot files in it are read by others); the file is 600, a new folder 700", { skip: !posix }, () => {
  withRepo((root) => {
    mkdirSync(join(root, LEDGER_DIRECTORY), { recursive: true, mode: 0o755 });
    const existing = createFileLedger({ repoRoot: root }, () => 1, { fsyncImpl: () => {} });
    existing.close();
    assert.equal(statSync(join(root, LEDGER_DIRECTORY)).mode & 0o777 & ~0o022, 0o755 & ~0o022, "the folder mode is left alone");
    assert.equal(statSync(join(root, existing.file)).mode & 0o777, 0o600);
  });
  withRepo((root) => {
    const fresh = createFileLedger({ repoRoot: root }, () => 1, { fsyncImpl: () => {} });
    fresh.close();
    assert.equal(statSync(join(root, LEDGER_DIRECTORY)).mode & 0o777, 0o700);
  });
});

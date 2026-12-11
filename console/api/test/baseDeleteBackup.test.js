import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { baseBackupDir, parseJsonBackupMode, saveBaseBackupJson } from "../src/services/baseDeleteBackup.js";

test("jsonBackup defaults to a server-side file, allows an explicit none, and rejects unknown modes", () => {
  assert.equal(parseJsonBackupMode(undefined), "server");
  assert.equal(parseJsonBackupMode(null), "server");
  assert.equal(parseJsonBackupMode(""), "server");
  assert.equal(parseJsonBackupMode("none"), "none");
  assert.equal(parseJsonBackupMode("server"), "server");
  assert.equal(parseJsonBackupMode("client"), "client");
  assert.throws(() => parseJsonBackupMode("everywhere"), (error) => error.statusCode === 400 && /jsonBackup must be one of/.test(error.message));
  assert.throws(() => parseJsonBackupMode(5), (error) => error.statusCode === 400);
  assert.throws(() => parseJsonBackupMode({ mode: "server" }), (error) => error.statusCode === 400);
});

test("the backup folder is runtime/backups/bases unless CONSOLE_BASE_BACKUP_DIR says otherwise", () => {
  const config = { repoRoot: resolve("/srv/dune") };
  assert.equal(baseBackupDir(config, {}), resolve("/srv/dune/runtime/backups/bases"));
  assert.equal(baseBackupDir(config, { CONSOLE_BASE_BACKUP_DIR: "runtime/other" }), resolve("/srv/dune/runtime/other"));
  assert.equal(baseBackupDir(config, { CONSOLE_BASE_BACKUP_DIR: resolve("/mnt/archive/bases") }), resolve("/mnt/archive/bases"));
});

test("saveBaseBackupJson writes a checked, private file and never overwrites", () => {
  const dir = mkdtempSync(join(tmpdir(), "base-backup-"));
  try {
    const text = JSON.stringify({ format: "base-backup", entries: [1, 2, 3] });
    const now = new Date("2026-12-08T17:30:05.123Z");
    const saved = saveBaseBackupJson({ dir: join(dir, "bases"), baseId: 42, text, summary: { ownerName: "Some Owner", name: "My/Base:1" }, now });
    assert.equal(saved.file, "20261208T173005Z_base-42_Some_Owner_My_Base_1.json");
    assert.equal(saved.bytes, Buffer.byteLength(text));
    assert.equal(readFileSync(saved.path, "utf8"), text);
    assert.match(saved.sha256, /^[0-9a-f]{64}$/);
    if (process.platform !== "win32") assert.equal(statSync(saved.path).mode & 0o777, 0o600);
    // A second save into the same second and name is refused, and the first file is left exactly as it was.
    assert.throws(() => saveBaseBackupJson({ dir: join(dir, "bases"), baseId: 42, text: JSON.stringify({ other: true }), summary: { ownerName: "Some Owner", name: "My/Base:1" }, now }), /already exists/);
    assert.equal(readFileSync(saved.path, "utf8"), text);
    assert.deepEqual(readdirSync(join(dir, "bases")), [saved.file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveBaseBackupJson turns a filesystem failure into a message without paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "base-backup-"));
  try {
    // A file where the folder should be: mkdir fails.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "x");
    assert.throws(() => saveBaseBackupJson({ dir: join(blocker, "bases"), baseId: 7, text: "{}" }), (error) => /Could not write the base backup file \(\w+\); the base was not deleted\./.test(error.message) && !error.message.includes(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveBaseBackupJson refuses an empty or non-JSON export and leaves nothing behind that looks complete", () => {
  const dir = mkdtempSync(join(tmpdir(), "base-backup-"));
  try {
    assert.throws(() => saveBaseBackupJson({ dir, baseId: 1, text: "" }), /came back empty/);
    assert.throws(() => saveBaseBackupJson({ dir, baseId: 1, text: "not json {" }), /not valid JSON/);
    // Nothing is left in the folder after either refusal (an invalid file is removed again, an empty export never creates one).
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

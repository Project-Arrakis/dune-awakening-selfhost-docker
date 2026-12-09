// A base backup file (JSON) written next to the delete, so an operator keeps the base even though
// the delete is permanent. Three modes, chosen by the operator for each delete:
//   "none"   - no JSON file (the automatic database backup still runs, as before)
//   "client" - the browser downloads the file before it asks for the delete; the server only records the choice
//   "server" - the server exports the live base and writes the file to the base backup folder
//              (runtime/backups/bases, or CONSOLE_BASE_BACKUP_DIR) BEFORE any delete SQL runs
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { relative, resolve, sep } from "node:path";

export const JSON_BACKUP_MODES = ["none", "client", "server"];

export function parseJsonBackupMode(value) {
  if (value === undefined || value === null || value === "") return "none";
  const mode = String(value);
  if (!JSON_BACKUP_MODES.includes(mode)) {
    const error = new Error(`jsonBackup must be one of: ${JSON_BACKUP_MODES.join(", ")}.`);
    error.statusCode = 400;
    throw error;
  }
  return mode;
}

// Where "server" mode writes. A relative CONSOLE_BASE_BACKUP_DIR is relative to the repo root; any other folder has to be
// mounted into the console container by the operator.
export function baseBackupDir(config, env = process.env) {
  const configured = String(env.CONSOLE_BASE_BACKUP_DIR || "").trim();
  return resolve(config.repoRoot, configured || "runtime/backups/bases");
}

function stem(value) {
  return String(value || "").replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
}

function stamp(now) {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

// Writes `text` (the export of one live base) and reads it back: the file has to parse as JSON and match the bytes that were
// written, otherwise the caller must not delete the base. Never overwrites an existing file.
export function saveBaseBackupJson({ dir, baseId, text, summary = {}, now = new Date() }) {
  if (!text || typeof text !== "string") throw new Error("The base export came back empty; the base was not deleted.");
  const data = Buffer.from(text, "utf8");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = [stamp(now), `base-${Number(baseId)}`, stem(summary.ownerName), stem(summary.name)].filter(Boolean).join("_") + ".json";
  const path = resolve(dir, name);
  if (relative(dir, path).startsWith("..") || relative(dir, path).includes(sep)) throw new Error("Invalid base backup file name.");
  if (existsSync(path)) throw new Error(`The base backup file ${name} already exists; the base was not deleted.`);
  writeFileSync(path, data, { mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
  const back = readFileSync(path);
  if (back.length !== data.length || statSync(path).size !== data.length) throw new Error("The base backup file was not written completely; the base was not deleted.");
  try { JSON.parse(back.toString("utf8")); } catch { throw new Error("The base backup file is not valid JSON; the base was not deleted."); }
  return { file: name, path, bytes: data.length, sha256: createHash("sha256").update(back).digest("hex") };
}

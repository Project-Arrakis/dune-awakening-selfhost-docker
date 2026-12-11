// A base backup file (JSON) written next to the delete, so an operator keeps the base even though
// the delete is permanent. Three modes. A caller that says nothing (a direct API call) gets "server": the Console makes the
// file itself before it deletes. The Console UI sends "client" or "server"; "none" is an explicit opt-out for API callers.
//   "none"   - no JSON file (the automatic database backup still runs, as before)
//   "client" - the browser downloads the file before it asks for the delete; the server only records the choice
//   "server" - the server exports the live base and writes the file to the base backup folder
//              (runtime/backups/bases, or CONSOLE_BASE_BACKUP_DIR) BEFORE any delete SQL runs
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { relative, resolve, sep } from "node:path";

export const JSON_BACKUP_MODES = ["none", "client", "server"];

export function parseJsonBackupMode(value) {
  if (value === undefined || value === null || value === "") return "server";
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

// Makes the new directory entry durable too. Not possible on every platform (Windows cannot open a directory), so best effort.
function fsyncDirectory(dir) {
  let fd;
  try { fd = openSync(dir, "r"); fsyncSync(fd); } catch { /* best effort */ } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* best effort */ } } }
}

// Writes `text` (the export of one live base) and reads it back: the file has to parse as JSON and match the bytes that were
// written, otherwise the caller must not delete the base. Never overwrites an existing file.
export function saveBaseBackupJson({ dir, baseId, text, summary = {}, now = new Date() }) {
  if (!text || typeof text !== "string") throw new Error("The base export came back empty; the base was not deleted.");
  const data = Buffer.from(text, "utf8");
  const name = [stamp(now), `base-${Number(baseId)}`, stem(summary.ownerName), stem(summary.name)].filter(Boolean).join("_") + ".json";
  const path = resolve(dir, name);
  if (relative(dir, path).startsWith("..") || relative(dir, path).includes(sep)) throw new Error("Invalid base backup file name.");
  const tmp = `${path}.partial`;
  let created = false; // this call created the temporary file, so this call removes it
  let back;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (existsSync(path)) throw new Error(`The base backup file ${name} already exists; the base was not deleted.`);
    // The data goes to a temporary name first and only gets its final name once it is complete and verified, so a disk-full error,
    // a crash or a kill halfway through never leaves a truncated file under a name that looks like a backup. "wx" never opens an
    // existing file, so once openSync returns this call created the temporary file and owns removing it.
    const fd = openSync(tmp, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, data);
      fsyncSync(fd); // the read-back below comes from the page cache; the data has to be on disk before the delete runs
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, 0o600);
    back = readFileSync(tmp);
    if (back.length !== data.length || statSync(tmp).size !== data.length) throw new Error("The base backup file was not written completely; the base was not deleted.");
    try { JSON.parse(back.toString("utf8")); } catch { throw new Error("The base backup file is not valid JSON; the base was not deleted."); }
    // A hard link refuses to replace an existing file (rename would not), then the temporary name goes away.
    linkSync(tmp, path);
    unlinkSync(tmp);
    created = false;
    fsyncDirectory(dir);
  } catch (error) {
    // A partial or invalid temporary file is removed so nothing is left behind.
    if (created) { try { unlinkSync(tmp); } catch { /* best effort */ } }
    if (/not deleted/.test(String(error?.message))) throw error;
    // Raw fs errors would expose container paths; the code is enough to act on.
    throw new Error(`Could not write the base backup file (${error?.code || "error"}); the base was not deleted.`);
  }
  return { file: name, path, bytes: data.length, sha256: createHash("sha256").update(back).digest("hex") };
}

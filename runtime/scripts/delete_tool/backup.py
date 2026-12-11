"""Raw backup of what a delete would remove (public spec 5.2, 5.3).

Everything comes from one read-only snapshot (db.Snapshot): the foreign-key closure, then
every row of it as the database's own JSON text (to_jsonb of the whole row, kept as text and
never parsed on the way, so numbers and nulls inside jsonb cannot change). Rows that only lose
a reference (SET NULL) are saved whole too.

Files (format 2): rows.jsonl has one `table<TAB>json` line per deleted row, nulled.jsonl one
`table<TAB>columns<TAB>json` line per row that only loses a reference, manifest.json holds counts,
hashes, the layout fingerprint of EVERY table in the backup and its column names. Files are
0600, the directory 0700; the backup holds real player data.
"""

import hashlib
import json
import os
from datetime import datetime, timezone

from . import closure, schema

FORMAT = 2


def _dump_rows(snap, table, keys):
    out = []
    for part in closure._chunks(sorted(keys)):
        out.extend(r[0] for r in snap.query(
            'select to_jsonb(t)::text from dune."%s" t where ctid = any(%s)' % (table, closure._tids(part))))
    out.sort()
    return out


def fsync_dir(path):
    """Make a directory entry durable (not possible on Windows, where the call is skipped)."""
    if os.name == "nt":
        return
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _write(path, lines):
    h = hashlib.sha256()
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
        for line in lines:
            data = line + "\n"
            f.write(data)
            h.update(data.encode("utf-8"))
        f.flush()
        os.fsync(f.fileno())                 # the data is on disk before anything is deleted
    return h.hexdigest()


def closure_lines(snap, res):
    """The backup's lines for a collected closure: (rows, counts, nulled lines, nulled counts).
    The delete re-runs this inside its own transaction and compares the digests."""
    rows, counts = [], {}
    for table in sorted(res["deleted"]):
        keys = res["deleted"][table]
        if not keys:
            continue
        dumped = _dump_rows(snap, table, keys)
        if len(dumped) != len(keys):
            raise closure.ClosureError("table %s: dumped %d rows but the closure has %d"
                                       % (table, len(dumped), len(keys)))
        counts[table] = len(dumped)
        rows.extend("%s\t%s" % (table, x) for x in dumped)
    nulled_lines, nulled_counts = [], {}
    for (table, cols), keys in sorted(res["nulled"].items()):
        dumped = _dump_rows(snap, table, keys)
        nulled_counts["%s(%s)" % (table, ",".join(cols))] = len(dumped)
        nulled_lines.extend("%s\t%s\t%s" % (table, ",".join(cols), x) for x in dumped)
    return rows, counts, nulled_lines, nulled_counts


def digest(lines):
    """sha256 of lines exactly as _write stores them."""
    h = hashlib.sha256()
    for line in lines:
        h.update((line + "\n").encode("utf-8"))
    return h.hexdigest()


# The tables a backup may start from, with their key column. A manifest naming any other root is
# refused, so a forged manifest cannot widen what a restore or delete is allowed to touch.
ROOT_TABLES = {"actors": "id", "encrypted_player_state": "id", "encrypted_accounts": "id", "guilds": "guild_id"}


def manifest_roots(manifest):
    """[(table, key column, ids)] a backup started from. A base backup records only its actors."""
    named = manifest.get("roots")
    if named is None:
        return [("actors", "id", [int(i) for i in manifest["root_actors"]])]
    out = []
    for r in named:
        if ROOT_TABLES.get(r.get("table")) != r.get("column"):
            raise ValueError("the manifest names a root table that is not allowed: %r" % (r.get("table"),))
        out.append((r["table"], r["column"], [int(i) for i in r["ids"]]))
    if not out:
        raise ValueError("the manifest names no root")
    return out


def write_backup(snap, root_actor_ids, directory, description, extra=None, roots=None):
    """Back up the closure of `root_actor_ids` (a base), or of `roots` ([(table, column, ids)], a
    player), into a new directory; return the manifest dict."""
    os.makedirs(directory, mode=0o700)
    if roots is None:
        roots = [("actors", "id", root_actor_ids)]
        res = closure.collect(snap, root_actor_ids)
    else:
        for table, column, _ids in roots:
            if ROOT_TABLES.get(table) != column:
                raise ValueError("not a root table: %r" % (table,))
        res = closure.collect_roots(snap, roots)
    rows, counts, nulled_lines, nulled_counts = closure_lines(snap, res)
    involved = sorted(set(counts) | {t for (t, _c) in res["nulled"]})
    manifest = {
        "format": FORMAT,
        "created": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "description": description,
        "root_actors": sorted({int(i) for t, _c, ids in roots if t == "actors" for i in ids}),
        "roots": [{"table": t, "column": c, "ids": sorted({int(i) for i in ids})} for t, c, ids in roots],
        "deleted_rows": counts,
        "nulled_rows": nulled_counts,
        "rows_sha256": _write(os.path.join(directory, "rows.jsonl"), rows),
        "nulled_sha256": _write(os.path.join(directory, "nulled.jsonl"), nulled_lines),
        "schema": schema.table_fingerprints(involved),
        "columns": schema.column_names(involved),
    }
    manifest.update(extra or {})
    mp = os.path.join(directory, "manifest.json")
    fd = os.open(mp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
        json.dump(manifest, f, indent=1, sort_keys=True)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    fsync_dir(directory)
    fsync_dir(os.path.dirname(os.path.abspath(directory)))
    return manifest


def read_rows(directory):
    """{table: [raw json text, ...]} from rows.jsonl (text kept exactly as stored)."""
    by_table = {}
    with open(os.path.join(directory, "rows.jsonl"), encoding="utf-8") as f:
        for line in f:
            table, _, raw = line.rstrip("\n").partition("\t")
            by_table.setdefault(table, []).append(raw)
    return by_table


def read_nulled(directory):
    """[(table, [columns], raw json text)] from nulled.jsonl."""
    out = []
    with open(os.path.join(directory, "nulled.jsonl"), encoding="utf-8") as f:
        for line in f:
            table, cols, raw = line.rstrip("\n").split("\t", 2)
            out.append((table, cols.split(","), raw))
    return out


def verify_backup(directory):
    """Re-read a backup from disk; return a list of problems (empty = intact)."""
    problems = []
    try:
        with open(os.path.join(directory, "manifest.json"), encoding="utf-8") as f:
            m = json.load(f)
    except (OSError, ValueError) as exc:
        return ["manifest unreadable: %s" % exc]
    if m.get("format") != FORMAT:
        problems.append("unknown backup format %r" % m.get("format"))
    for name, key in (("rows.jsonl", "rows_sha256"), ("nulled.jsonl", "nulled_sha256")):
        path = os.path.join(directory, name)
        try:
            with open(path, "rb") as f:
                data = f.read()
        except OSError as exc:
            problems.append("%s unreadable: %s" % (name, exc))
            continue
        if hashlib.sha256(data).hexdigest() != m.get(key):
            problems.append("%s does not match its recorded hash" % name)
    try:
        seen = {t: len(v) for t, v in read_rows(directory).items()}
        if seen != m.get("deleted_rows"):
            problems.append("row counts in rows.jsonl differ from the manifest")
        nseen = {}
        for table, cols, _raw in read_nulled(directory):
            k = "%s(%s)" % (table, ",".join(cols))
            nseen[k] = nseen.get(k, 0) + 1
        if nseen != m.get("nulled_rows"):
            problems.append("row counts in nulled.jsonl differ from the manifest")
    except (OSError, ValueError) as exc:
        problems.append("backup rows cannot be parsed: %s" % exc)
    return problems

"""Raw backup of what a delete would remove (public spec 5.2, 5.3).

Everything comes from one read-only snapshot (db.Snapshot): the foreign-key closure, then
every row of it as JSON (to_jsonb of the whole row, so a restore can rebuild it with
jsonb_populate_record). Rows that only lose a reference (SET NULL) are saved whole too.
The directory holds rows.jsonl, nulled.jsonl and manifest.json (counts, hashes, schema
fingerprint). Files are 0600, the directory 0700; the backup holds real player data.
"""

import hashlib
import json
import os
from datetime import datetime, timezone

from . import closure, schema

FORMAT = 1


def _dump_rows(snap, table, keys):
    out = []
    ks = sorted(keys)
    for part in closure._chunks(ks):
        out.extend(r[0] for r in snap.query(
            "select to_jsonb(t)::text from dune.%s t where ctid = any(%s)" % (
                table, closure._tids(part))))
    out.sort()
    return out


def _write(path, lines):
    h = hashlib.sha256()
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
        for line in lines:
            data = line + "\n"
            f.write(data)
            h.update(data.encode("utf-8"))
    return h.hexdigest()


def write_backup(snap, root_actor_ids, directory, description):
    """Back up the closure of `root_actor_ids` into a new directory; return the manifest dict."""
    os.makedirs(directory, mode=0o700)
    res = closure.collect(snap, root_actor_ids)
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
        rows.extend(json.dumps({"t": table, "r": json.loads(x)}, sort_keys=True) for x in dumped)
    nulled_lines, nulled_counts = [], {}
    for (table, cols), keys in sorted(res["nulled"].items()):
        dumped = _dump_rows(snap, table, keys)
        nulled_counts["%s(%s)" % (table, ",".join(cols))] = len(dumped)
        nulled_lines.extend(json.dumps({"t": table, "cols": list(cols), "r": json.loads(x)}, sort_keys=True)
                            for x in dumped)
    manifest = {
        "format": FORMAT,
        "created": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "description": description,
        "root_actors": sorted({int(i) for i in root_actor_ids}),
        "deleted_rows": counts,
        "nulled_rows": nulled_counts,
        "rows_sha256": _write(os.path.join(directory, "rows.jsonl"), rows),
        "nulled_sha256": _write(os.path.join(directory, "nulled.jsonl"), nulled_lines),
        "schema": {t: v["sha256"] for t, v in schema.snapshot().items()},
    }
    mp = os.path.join(directory, "manifest.json")
    fd = os.open(mp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
        json.dump(manifest, f, indent=1, sort_keys=True)
        f.write("\n")
    return manifest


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
        with open(os.path.join(directory, "rows.jsonl"), encoding="utf-8") as f:
            seen = {}
            for line in f:
                t = json.loads(line)["t"]
                seen[t] = seen.get(t, 0) + 1
        if seen != m.get("deleted_rows"):
            problems.append("row counts in rows.jsonl differ from the manifest")
    except (OSError, ValueError, KeyError) as exc:
        problems.append("rows.jsonl cannot be parsed: %s" % exc)
    return problems

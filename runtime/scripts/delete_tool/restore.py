"""Restore a base backup into the database (public spec 6).

The only write path of this slice. One transaction:
  1. the backup is verified (hashes, counts) and its table layout must equal the live one;
  2. nothing from the backup may already exist (the root actors are absent);
  3. every partition the base lives on must be DOWN (partition.py); checked again right
     before the first write and again right before the commit; a server that came up
     in between aborts and rolls back, there is no override;
  4. rows go in per table from JSON; foreign keys are checked afterwards (their triggers are off
     for the transaction because the keys form cycles), and the closure of the restored actors
     must have exactly the row counts the manifest records;
  5. rows that only lost a reference are put back;
  6. commit. Any failure rolls the whole transaction back.
"""

import json
import os

from . import backup, closure, db, partition, schema
from .db import WriteTransaction


class RestoreError(Exception):
    pass


def _load_rows(directory):
    by_table = {}
    with open(os.path.join(directory, "rows.jsonl"), encoding="utf-8") as f:
        for line in f:
            rec = json.loads(line)
            by_table.setdefault(rec["t"], []).append(json.dumps(rec["r"], sort_keys=True))
    return by_table


def _load_nulled(directory):
    out = []
    with open(os.path.join(directory, "nulled.jsonl"), encoding="utf-8") as f:
        for line in f:
            out.append(json.loads(line))
    return out


def _partitions_of(tx, by_table):
    """Partitions that could be running these actors: their own partition ids, and for actors
    without one every partition of their dimension (none at all for a dimension nobody serves)."""
    ids, dims = set(), set()
    actors = [json.loads(raw) for raw in by_table.get("actors", [])]
    if not actors:
        raise RestoreError("the backup has no actors")
    for row in actors:
        if row.get("partition_id") is not None:
            ids.add(int(row["partition_id"]))
        elif row.get("dimension_index") is not None:
            dims.add(int(row["dimension_index"]))
        else:
            raise RestoreError("an actor has neither a partition nor a dimension: cannot tell where it runs")
    if dims:
        ids.update(int(r[0]) for r in tx.query(
            "select partition_id from dune.world_partition where dimension_index in (%s)"
            % ",".join(str(d) for d in sorted(dims))))
    return ids


def _check_partitions(ids, checker):
    if not ids:
        return                    # a dimension no partition serves: nothing can be running it
    ok, results = checker(ids)
    if not ok:
        raise RestoreError("partition not down: " + "; ".join(
            "partition %s %s (%s)" % (p, state, why) for p, state, why in results if state != partition.DOWN))


def restore(directory, partition_checker=None, fk_edges=None):
    """Restore the backup in `directory`. Returns {table: rows inserted}."""
    checker = partition_checker or partition.check_partitions
    problems = backup.verify_backup(directory)
    if problems:
        raise RestoreError("backup is not intact: " + "; ".join(problems))
    with open(os.path.join(directory, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    live = {t: v["sha256"] for t, v in schema.snapshot().items()}
    for t, h in manifest["schema"].items():
        if live.get(t) != h:
            raise RestoreError("table %s differs from the layout the backup was taken with" % t)
    by_table = _load_rows(directory)
    nulled = _load_nulled(directory)
    roots = manifest["root_actors"]
    fks = fk_edges if fk_edges is not None else closure.read_fks()

    tx = WriteTransaction()
    try:
        partitions = _partitions_of(tx, by_table)
        present = tx.query("select count(*) from dune.actors where id in (%s)" % ",".join(
            str(int(i)) for i in roots))[0][0]
        if int(present) != 0:
            raise RestoreError("%s of the backup's actors already exist: nothing restored" % present)
        _check_partitions(partitions, checker)          # first write is next
        inserted = {}
        for table in sorted(by_table):
            keys = []
            rows = by_table[table]
            for i in range(0, len(rows), 200):
                keys.extend(tx.execute_insert(table, rows[i:i + 200]))
            if len(keys) != len(rows):
                raise RestoreError("table %s: inserted %d of %d rows" % (table, len(keys), len(rows)))
            inserted[table] = keys
        _check_foreign_keys(tx, fks, inserted)
        _put_back_nulled(tx, nulled)
        res = closure.collect(tx, roots, fks)
        counts = {t: len(k) for t, k in res["deleted"].items() if k}
        if counts != manifest["deleted_rows"]:
            raise RestoreError("restored closure differs from the backup: %s vs %s"
                               % (counts, manifest["deleted_rows"]))
        _check_partitions(partitions, checker)          # again, right before the commit
        tx.commit()
        return {t: len(k) for t, k in inserted.items()}
    except Exception:
        try:
            tx.rollback()
        except Exception:
            pass
        raise
    finally:
        tx.close()


def _check_foreign_keys(tx, fks, inserted):
    for child, ccols, parent, pcols, action in fks:
        keys = inserted.get(child)
        if not keys:
            continue
        for part in closure._chunks([(k,) for k in keys]):
            cond = " and ".join("c.%s is not null" % c for c in ccols)
            match = " and ".join("p.%s = c.%s" % (pc, cc) for cc, pc in zip(ccols, pcols))
            bad = tx.query(
                "select count(*) from dune.%s c where c.ctid = any(%s) and %s "
                "and not exists (select 1 from dune.%s p where %s)"
                % (child, closure._tids(part), cond, parent, match))[0][0]
            if int(bad) != 0:
                raise RestoreError("%s row(s) of %s point at %s rows that do not exist"
                                   % (bad, child, parent))


def _put_back_nulled(tx, nulled):
    for rec in nulled:
        table, cols, row = rec["t"], rec["cols"], rec["r"]
        sets = ", ".join("%s = %s" % (c, closure._lit(row[c]) if row[c] is not None else "null") for c in cols)
        rest = {k: v for k, v in row.items() if k not in cols}
        out = tx.execute_update(
            "update dune.%s t set %s where (to_jsonb(t) - array[%s]) = %s::jsonb and %s returning 1"
            % (table, sets, ",".join(closure._lit(c) for c in cols), closure._lit(json.dumps(rest, sort_keys=True)),
               " and ".join("t.%s is null" % c for c in cols)))
        if [x for x in out if x.strip() == "1"].__len__() != 1:
            raise RestoreError("could not put back a reference in %s (rows matched: %d)"
                               % (table, len([x for x in out if x.strip() == "1"])))

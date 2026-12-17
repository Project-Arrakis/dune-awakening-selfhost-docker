"""Restore a base backup into the database (public spec 6).

The only write path of this slice. One transaction:
  1. the backup is verified (hashes, counts); every table in it must be a table the live
     foreign-key closure can reach (a hand-edited backup cannot write elsewhere); the layout
     fingerprint of every one of those tables must equal the backup's, and every row must carry
     exactly the live columns;
  2. nothing from the backup may already exist (the root actors are absent);
  3. every partition the base lives on must be DOWN (partition.py); checked again right before
     the first write and right before the commit; a server that came up in between aborts and
     rolls back, there is no override;
  4. rows go in per table from the stored JSON text; foreign keys are checked afterwards (their
     triggers are off for the transaction because the keys form cycles);
  5. rows that only lost a reference are put back (and checked the same way);
  6. the closure of the restored actors must have exactly the row counts the manifest records,
     for deleted and for put-back rows;
  7. commit. Any failure rolls the whole transaction back.

Not part of this slice (they belong to the apply flow): the fresh full database backup taken
before a restore, and the land-claim overlap check (spec 6).
"""

import json
import os
import re

from . import backup, closure, db, handover, partition, schema, triggers
from .db import WriteTransaction


class RestoreError(Exception):
    pass


_NAME = re.compile(r"[a-z_][a-z0-9_]*")


def partitions_of_roots(root_actor_ids):
    """The same partition set for actors that are still in the database (used before a backup)."""
    ids = ",".join(str(int(i)) for i in root_actor_ids)
    rows = db.query_rows("select partition_id, dimension_index from dune.actors where id in (%s)" % ids)
    actors = [{"partition_id": None if p in ("", None) else p, "dimension_index": None if d in ("", None) else d}
              for p, d in rows]
    return _partitions_from(db.query_rows, actors)


def _partitions_of(tx, rows_by_table):
    """Partitions that could be running these actors: their own partition ids, and for actors
    without one every partition of their dimension (none at all for a dimension nobody serves)."""
    return _partitions_from(tx.query, [json.loads(raw) for raw in rows_by_table.get("actors", [])])


def _partitions_from(query, actors):
    ids, dims = set(), set()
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
        ids.update(int(r[0]) for r in query(
            "select partition_id from dune.world_partition where dimension_index in (%s)"
            % ",".join(str(d) for d in sorted(dims))))
    return ids


def handover_partitions(query, entries):
    """Partitions that could be running the surviving bases a hand-over changes (spec 4.6.1): the
    restore changes their rosters, so the stopped-partition rule covers them too. A base that no longer
    exists adds nothing."""
    if not entries:
        return set()
    rows = query("select partition_id, dimension_index from dune.actors where id in (%s)"
                 % ",".join(str(int(e["actor"])) for e in entries))
    if not rows:
        return set()
    return _partitions_from(query, [{"partition_id": None if p in ("", None) else p,
                                     "dimension_index": None if d in ("", None) else d} for p, d in rows])


def _check_partitions(ids, checker):
    if not ids:
        return                    # a dimension no partition serves: nothing can be running it
    ok, results = checker(ids)
    if not ok:
        raise RestoreError("partition not down: " + "; ".join(
            "partition %s %s (%s)" % (p, state, why) for p, state, why in results if state != partition.DOWN))


def reach_tables(fks, roots=("actors",)):
    """Every table a delete of these root tables' rows can delete from or clear a reference in."""
    tables, nulled_edges, _ = closure.reach(fks, list(roots))
    return set(tables) | {c for c, _cc, _p, _pc in nulled_edges}


def _validate_layout(manifest, rows_by_table, nulled, fks):
    """Raises RestoreError on any difference; returns the set of tables the closure can touch."""
    tables, nulled_edges, _ = closure.reach(fks, [r[0] for r in backup.manifest_roots(manifest)])
    allowed = set(tables) | {c for c, _cc, _p, _pc in nulled_edges}
    named = set(rows_by_table) | {t for t, _c, _r in nulled}
    for t in named:
        if not _NAME.fullmatch(t) or t not in allowed:
            raise RestoreError("the backup names a table the restore may not write: %r" % t)
    if set(manifest["schema"]) != named:
        raise RestoreError("the manifest's table list differs from the backup's rows")
    live = schema.table_fingerprints(named)
    for t in sorted(named):
        if live[t] != manifest["schema"][t]:
            raise RestoreError("table %s differs from the layout the backup was taken with" % t)
    cols = schema.column_names(named)
    for t in sorted(named):
        if cols[t] != manifest["columns"].get(t):
            raise RestoreError("table %s: column list differs from the backup's" % t)
        want = set(cols[t])
        for raw in rows_by_table.get(t, []):
            if set(json.loads(raw)) != want:
                raise RestoreError("table %s: a backed-up row does not carry exactly the live columns" % t)
        for nt, _c, raw in nulled:
            if nt == t and set(json.loads(raw)) != want:
                raise RestoreError("table %s: a put-back row does not carry exactly the live columns" % t)
    return allowed


# Leaf tables whose outside parent the game itself removes in normal play (a Landsraad term ends,
# the map's markers are cleared): rows of these whose parent is gone are skipped and reported, never
# a reason to refuse the whole restore. Guild rows are NOT here: a guild is restored first.
SKIPPABLE = frozenset({"player_markers", "landsraad_task_player_contributions",
                       "landsraad_task_progress_player", "dungeon_completion_players",
                       "permission_actor_rank"})        # a base removed since the delete takes its rank rows


_KEY_TEXT = re.compile(r"[A-Za-z0-9_.:\- ]{0,100}")


def _key_of(parsed_row, cols):
    """The text of a foreign key's value, or None when it cannot be compared safely (a null part means
    the key is not enforced; an unusual value means we do not guess)."""
    out = []
    for c in cols:
        v = parsed_row.get(c)
        if isinstance(v, bool) or not isinstance(v, (int, str)) or not _KEY_TEXT.fullmatch(str(v)):
            return None
        out.append(str(v))
    return tuple(out)


def _drop_rows_of_vanished_parents(tx, fks, rows_by_table):
    """Returns {table: rows dropped}; `rows_by_table` is changed in place. Only leaf tables in
    SKIPPABLE. A parent counts as present when its row is in the backup or in the database; a key that
    cannot be compared safely counts as present (the foreign-key check then decides)."""
    skipped = {}
    for table in sorted(SKIPPABLE & set(rows_by_table)):
        if any(p == table for _c, _cc, p, _pc, _a in fks):
            continue                                    # something hangs from these rows: all or nothing
        parsed = [json.loads(r) for r in rows_by_table[table]]
        dead = set()
        for child, ccols, parent, pcols, _a in fks:
            if child != table:
                continue
            keys = {i: _key_of(p, ccols) for i, p in enumerate(parsed)}
            have = {_key_of(json.loads(r), pcols) for r in rows_by_table.get(parent, [])}
            need = sorted({k for k in keys.values() if k is not None and k not in have})
            live = set()
            for i in range(0, len(need), 300):
                lits = ",".join("(" + ",".join("'%s'" % v for v in k) + ")" for k in need[i:i + 300])
                got = tx.query('select %s from dune."%s" where (%s) in (%s)' % (
                    ",".join('"%s"::text' % c for c in pcols), parent,
                    ",".join('"%s"::text' % c for c in pcols), lits))
                live |= {tuple(r) for r in got}
            gone = set(need) - live
            dead |= {i for i, k in keys.items() if k in gone}
        if dead:
            rows_by_table[table] = [r for i, r in enumerate(rows_by_table[table]) if i not in dead]
            skipped[table] = len(dead)
    return skipped


def restore(directory, partition_checker=None, fk_edges=None, report=None):
    """Restore the backup in `directory`. Returns {table: rows inserted}.

    `report`, if given, is a list that receives one line per reviewed trigger that does not fire
    during the restore (the transaction runs in replica mode)."""
    checker = partition_checker or partition.check_partitions
    problems = backup.verify_backup(directory)
    if problems:
        raise RestoreError("backup is not intact: " + "; ".join(problems))
    with open(os.path.join(directory, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    rows_by_table = backup.read_rows(directory)
    nulled = backup.read_nulled(directory)
    fks = fk_edges if fk_edges is not None else closure.read_fks()
    allowed = _validate_layout(manifest, rows_by_table, nulled, fks)
    roots = backup.manifest_roots(manifest)

    tx = WriteTransaction()
    try:
        # Inside the write transaction, so the checks and the writes see the same catalog.
        closure.check_foreign_schemas(allowed, tx.query)
        skipped = triggers.check(allowed, query=tx.query)    # refuses on any unreviewed trigger or rule
        if report is not None:
            report.extend("trigger not fired during restore: " + line for line in skipped)
        if "guild" in manifest:         # a guild has no actors of its own: its members' partitions must be down
            members = [int(m) for m in manifest["guild"]["members"]]
            taken = tx.query("select player_id from dune.guild_members where player_id in (%s)" % ",".join(
                str(m) for m in members)) if members else []
            if taken:
                raise RestoreError("%d member(s) of this guild belong to a guild now: the old guild is not restored "
                                   "over a newer membership" % len(taken))
            actors = [int(r[0]) for r in tx.query("select id from dune.actors where id in (%s)" % ",".join(
                str(m) for m in members))] if members else []
            partitions = partitions_of_roots(actors) if actors else set()
        else:
            partitions = _partitions_of(tx, rows_by_table)
        shared = manifest.get("player", {}).get("handovers") if isinstance(manifest.get("player"), dict) else None
        partitions = set(partitions) | handover_partitions(tx.query, shared)
        for table, column, ids in roots:
            present = tx.query("select count(*) from dune.%s where %s in (%s)" % (
                table, column, ",".join(str(int(i)) for i in ids)))[0][0]
            if int(present) != 0:
                raise RestoreError("%s of the backup's %s rows already exist: nothing restored" % (present, table))
        if any(t == "encrypted_accounts" for t, _c, _i in roots):
            user = json.loads(rows_by_table["encrypted_accounts"][0]).get("user")
            if isinstance(user, str) and re.fullmatch(r"[A-Za-z0-9]{1,64}", user):
                again = tx.query("select id from dune.encrypted_accounts where \"user\" = '%s'" % user)
                if again:
                    raise RestoreError("this player has logged in again (account %s exists for the same "
                                       "identity): delete that account first, then restore" % again[0][0])
        _check_partitions(partitions, checker)          # first write is next
        if shared:
            handover.lock(tx, shared)                   # the Console's roster lock, held to the commit
        dropped = _drop_rows_of_vanished_parents(tx, fks, rows_by_table)
        if dropped and report is not None:
            report.extend("skipped %d row(s) of %s: the row they belong to no longer exists" % (n, t)
                          for t, n in sorted(dropped.items()))
        inserted = {}
        for table in sorted(rows_by_table):
            keys, rows = [], rows_by_table[table]
            for i in range(0, len(rows), 200):
                keys.extend(tx.execute_insert(table, rows[i:i + 200]))
            if len(keys) != len(rows):
                raise RestoreError("table %s: inserted %d of %d rows" % (table, len(keys), len(rows)))
            inserted[table] = keys
        _check_foreign_keys(tx, fks, inserted)
        touched = _put_back_nulled(tx, nulled)
        _check_foreign_keys(tx, fks, touched)
        res = closure.collect_roots(tx, roots, fks)
        counts = {t: len(k) for t, k in res["deleted"].items() if k}
        ncounts = {"%s(%s)" % (t, ",".join(c)): len(k) for (t, c), k in res["nulled"].items()}
        want = dict(manifest["deleted_rows"])
        for t, n in dropped.items():
            want[t] -= n
            if want[t] == 0:
                del want[t]
        if counts != want or ncounts != manifest["nulled_rows"]:
            raise RestoreError("restored closure differs from the backup: %s %s vs %s %s"
                               % (counts, ncounts, want, manifest["nulled_rows"]))
        if shared:                                      # spec 4.6.1 rule 5: the rosters go back as they were
            try:
                notes = handover.reverse(tx, shared)
            except handover.HandoverError as exc:
                raise RestoreError(str(exc))
            if report is not None:
                report.extend(notes)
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
    for child, ccols, parent, pcols, _action in fks:
        keys = inserted.get(child)
        if not keys:
            continue
        for part in closure._chunks([(k,) for k in keys]):
            cond = " and ".join('c."%s" is not null' % c for c in ccols)
            match = " and ".join('p."%s" = c."%s"' % (pc, cc) for cc, pc in zip(ccols, pcols))
            bad = tx.query(
                'select count(*) from dune."%s" c where c.ctid = any(%s) and %s '
                'and not exists (select 1 from dune."%s" p where %s)'
                % (child, closure._tids(part), cond, parent, match))[0][0]
            if int(bad) != 0:
                hint = (": restore the guild first (see RESTORE-ORDER.txt in the run directory)"
                        if parent == "guilds" else
                        ": restore the players first (see RESTORE-ORDER.txt in the run directory)"
                        if child == "guild_members" and parent == "actors" else "")
                raise RestoreError("%s row(s) of %s point at %s rows that do not exist%s"
                                   % (bad, child, parent, hint))


def _put_back_nulled(tx, nulled):
    """Give surviving rows back the references the delete had cleared. Records of one row are
    merged (a row can lose several references); identical rows are expected as often as saved."""
    groups = {}
    for table, cols, raw in nulled:
        g = groups.setdefault((table, raw), {"cols": [], "n": 0})
        g["n"] += 1
        for c in cols:
            if c not in g["cols"]:
                g["cols"].append(c)
    touched = {}
    for (table, raw), g in sorted(groups.items()):
        cols = g["cols"]
        if not _NAME.fullmatch(table) or not all(_NAME.fullmatch(c) for c in cols):
            raise RestoreError("bad name in the backup's put-back rows")
        lit = db.json_literal(raw)
        arr = "array[%s]" % ",".join("'%s'" % c for c in cols)
        sets = ", ".join('"%s" = r."%s"' % (c, c) for c in cols)
        isnull = " and ".join('t."%s" is null' % c for c in cols)
        out = tx.execute_update(
            'update dune."%s" t set %s from jsonb_populate_record(null::dune."%s", %s) r '
            "where (to_jsonb(t) - %s) = (%s - %s) and %s returning t.ctid::text"
            % (table, sets, table, lit, arr, lit, arr, isnull))
        hits = [x for x in out if x and not x.startswith("UPDATE ")]
        if len(hits) != g["n"]:
            raise RestoreError("could not put back a reference in %s (matched %d rows, expected %d)"
                               % (table, len(hits), g["n"]))
        touched.setdefault(table, []).extend(hits)
    return touched

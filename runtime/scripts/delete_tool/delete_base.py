"""Delete a base, only with a verified backup (public spec 4.1, 7).

One transaction, with the database's own foreign keys and triggers ON (the cascades and the
entity-row trigger are what delete the dependent rows). Before it commits:
  - the partition check passes (run right before the delete and again right before commit);
  - every root actor is gone and the closure of the roots is empty;
  - no placeable or building piece anywhere was left without an owner because of this delete
    (the count of rows with an empty owner_entity_id is not higher than before).
Any failed check rolls everything back.
"""

import json
import os

from . import backup, closure, partition, plan_base, triggers
from .db import WriteTransaction
from .restore import RestoreError, _check_partitions, _partitions_of, reach_tables


class DeleteError(Exception):
    pass


class PreflightRefused(DeleteError):
    """The delete was refused before anything was written (base changed, partition running)."""


class BackupInvalid(DeleteError):
    """The backup is missing or not intact; nothing was deleted."""


class DeleteTransaction(WriteTransaction):
    """Same single write transaction, but triggers and foreign keys stay on."""
    begin = ("begin isolation level repeatable read read write; set local extra_float_digits = 1; "
             "set local lock_timeout = '15s'; "
             "set local session_replication_role = origin; set local search_path = dune, public;")


# Tables the reviewed delete-time triggers may insert into (log_item_audit writes it for two special
# inventories only; a base never owns them).
MAY_INSERT = {"item_audit_log"}


_COUNTERS = ("select s.schemaname, s.relname, s.n_tup_ins, s.n_tup_upd, s.n_tup_del, "
             "coalesce((select o.relname from pg_class o join pg_namespace n on n.oid = o.relnamespace "
             "          where o.reltoastrelid = s.relid and n.nspname = 'dune'), '') "
             "from pg_stat_xact_all_tables s where s.n_tup_ins + s.n_tup_upd + s.n_tup_del > 0")


def read_counters(tx):
    """The transaction's own row counters so far: {(schema, table): (ins, upd, del, owner of toast)}."""
    return {(r[0], r[1]): (int(r[2]), int(r[3]), int(r[4]), r[5]) for r in tx.query(_COUNTERS)}


def _since(now, baseline):
    """Counters minus a baseline taken earlier in the same transaction (zero rows dropped)."""
    out = {}
    for key, (ins, upd, dele, owner) in now.items():
        b = baseline.get(key, (0, 0, 0, owner))
        d = (ins - b[0], upd - b[1], dele - b[2], owner)
        if d[0] or d[1] or d[2]:
            out[key] = d
    return out


# What a shared-base hand-over may change besides the rank rows: the game's own base-marker upsert.
HANDOVER_MAY_CHANGE = {"markers", "player_markers"}


def measure_handover(tx, entries, baseline):
    """The hand-over (spec 4.6.1) changed exactly the rank rows it should and, besides, only the
    base markers the game's function writes."""
    want_ins = sum(1 for e in entries if e["server_rank"] is None)
    want_upd = len(entries) + sum(1 for e in entries if e["server_rank"] is not None)
    problems, seen = [], {}
    for (schema_name, table), (ins, upd, dele, owner) in _since(read_counters(tx), baseline).items():
        if owner:                              # out-of-line storage of a dune table
            if owner not in HANDOVER_MAY_CHANGE | {"permission_actor_rank"}:
                problems.append("storage of dune.%s changed" % owner)
        elif schema_name != "dune":
            problems.append("%s.%s changed" % (schema_name, table))
        elif table == "permission_actor_rank":
            seen = {"ins": ins, "upd": upd, "del": dele}
        elif table not in HANDOVER_MAY_CHANGE or dele:
            problems.append("dune.%s changed (ins %d upd %d del %d)" % (table, ins, upd, dele))
    if seen != {"ins": want_ins, "upd": want_upd, "del": 0}:
        problems.append("rank rows changed %s, expected inserts %d updates %d" % (seen, want_ins, want_upd))
    if problems:
        raise DeleteError("the hand-over did not do what the plan says: " + "; ".join(problems))


def measure_delete(tx, manifest, baseline=None):
    """Compare what the DELETE statement really did (the transaction's own row counters) with the backup.

    The closure walk is a prediction; this is the measurement. Rows deleted per table must equal the
    manifest, rows updated only in tables where the manifest records a cleared reference, inserts
    only where a reviewed trigger writes, and nothing at all outside schema dune."""
    want_del = dict(manifest["deleted_rows"])
    want_upd = {}
    for key, n in manifest["nulled_rows"].items():
        t = key.split("(")[0]
        want_upd[t] = want_upd.get(t, 0) + n
    problems = []
    seen_del, seen_upd = {}, {}
    counters = read_counters(tx)
    if baseline is not None:
        counters = _since(counters, baseline)
    for (schema_name, table), (ins, upd, dele, owner) in counters.items():
        if owner:
            # The out-of-line storage of a dune table (long values): its chunks go with the rows of
            # the table that owns it, so they are allowed exactly where that table's rows change.
            if (dele and owner not in want_del and owner not in want_upd) or \
                    ((ins or upd) and owner not in want_upd):
                problems.append("storage of dune.%s changed (ins %d upd %d del %d) without a matching row change"
                                % (owner, ins, upd, dele))
            continue
        if schema_name != "dune":
            problems.append("%s.%s changed (ins %d upd %d del %d)" % (schema_name, table, ins, upd, dele))
            continue
        if dele:
            seen_del[table] = dele
        if upd:
            seen_upd[table] = upd
        if ins and table not in MAY_INSERT:
            problems.append("dune.%s received %d inserted rows" % (table, ins))
    if seen_del != want_del:
        diff = sorted(t for t in set(seen_del) | set(want_del) if seen_del.get(t, 0) != want_del.get(t, 0))
        problems.append("rows deleted differ from the backup in: " + ", ".join(
            "%s (%d vs %d)" % (t, seen_del.get(t, 0), want_del.get(t, 0)) for t in diff))
    if seen_upd != want_upd:
        diff = sorted(t for t in set(seen_upd) | set(want_upd) if seen_upd.get(t, 0) != want_upd.get(t, 0))
        problems.append("rows updated differ from the backup in: " + ", ".join(
            "%s (%d vs %d)" % (t, seen_upd.get(t, 0), want_upd.get(t, 0)) for t in diff))
    if problems:
        raise DeleteError("the delete did not do what the backup says: " + "; ".join(problems))


def _ownerless(tx):
    return tuple(int(tx.query("select count(*) from dune.%s where owner_entity_id is null" % t)[0][0])
                 for t in ("placeables", "building_instances"))


def delete_base(backup_dir, partition_checker=None, report=None, progress=None):
    """Delete the actors recorded in `backup_dir` (a backup taken in this run). Returns rows deleted.

    `report`, if given, is a list that receives one line per reviewed trigger that fires.
    `progress`, if given, is a dict whose "phase" says how far the transaction got, so a caller that
    sees an exception (or an interrupt) knows what the database can look like: "before" (nothing
    sent that changes data), "deleting" (the DELETE was sent, the commit was not), "commit" (the
    commit was sent: the outcome must be read from the database), "done"."""
    progress = progress if progress is not None else {}
    progress["phase"] = "before"
    checker = partition_checker or partition.check_partitions
    problems = backup.verify_backup(backup_dir)
    if problems:
        raise BackupInvalid("no verified backup: " + "; ".join(problems))
    with open(os.path.join(backup_dir, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    if manifest.get("player") is not None or [r[0] for r in backup.manifest_roots(manifest)] != ["actors"]:
        raise BackupInvalid("this backup was not taken for a base delete")
    roots = manifest["root_actors"]
    by_table = backup.read_rows(backup_dir)
    tx = DeleteTransaction()
    try:
        fks = closure.read_fks(tx.query)                      # read inside the delete's own transaction
        allowed = reach_tables(fks)
        role = tx.query("select current_setting('session_replication_role')")[0][0]
        if role != "origin":
            raise DeleteError("session_replication_role is %r: cascades would not fire" % role)
        # Inside the delete transaction, so the checks and the delete see the same catalog.
        closure.check_foreign_schemas(allowed, tx.query)
        fired = triggers.check(allowed, query=tx.query)      # refuses on any unreviewed trigger or rule
        if report is not None:
            report.extend("trigger fires during delete: " + line for line in fired)
        partitions = _partitions_of(tx, by_table)
        ids = ",".join(str(int(i)) for i in roots)
        have = int(tx.query("select count(*) from dune.actors where id in (%s)" % ids)[0][0])
        if have != manifest["deleted_rows"]["actors"]:
            raise PreflightRefused("the base changed since the backup: %d of %d actors present"
                              % (have, manifest["deleted_rows"]["actors"]))
        before = closure.collect(tx, roots, fks)
        counts = {t: len(k) for t, k in before["deleted"].items() if k}
        ncounts = {"%s(%s)" % (t, ",".join(c)): len(k) for (t, c), k in before["nulled"].items()}
        if counts != manifest["deleted_rows"] or ncounts != manifest["nulled_rows"]:
            raise PreflightRefused("the base changed since the backup: its rows no longer match the backup")
        rows, _c, nulled_lines, _n = backup.closure_lines(tx, before)
        if (backup.digest(rows) != manifest["rows_sha256"]
                or backup.digest(nulled_lines) != manifest["nulled_sha256"]):
            raise PreflightRefused("the base changed since the backup: row contents differ from the backup")
        if any(k.split("(")[0] in ("placeables", "building_instances") for k in manifest["nulled_rows"]):
            raise PreflightRefused("another base's pieces or placeables point at this base: not deleted")
        totem = manifest.get("base_totem")
        if totem is not None:
            state = tx.query("select coalesce(state::text, '') from dune.actors where id = %d" % int(totem))
            if state and state[0][0] == "BaseBackup":
                raise PreflightRefused("the base was picked up with the base tool since the plan: not deleted")
            if plan_base.base_roots(totem, tx.query) != sorted(roots):
                raise PreflightRefused("the base changed since the backup: its building actors differ")
            if plan_base.foreign_pieces(totem, roots, tx.query):
                raise PreflightRefused("a building of this base holds pieces of another owner or of nobody")
        ownerless_before = _ownerless(tx)
        try:
            _check_partitions(partitions, checker)           # first write is next
        except RestoreError as exc:
            raise PreflightRefused(str(exc))
        progress["phase"] = "deleting"
        tx.execute_update("delete from dune.actors where id in (%s)" % ids)
        measure_delete(tx, manifest)                         # what the DELETE really did, per table
        left = int(tx.query("select count(*) from dune.actors where id in (%s)" % ids)[0][0])
        if left:
            raise DeleteError("%d actors are still there after the delete" % left)
        still = closure.count_present(tx, before["deleted"])  # equal counts and none of the backed-up rows left
        if still:
            raise DeleteError("backed-up rows are still present after the delete: " + ", ".join(
                "%s (%d)" % kv for kv in sorted(still.items())))
        if _ownerless(tx) != ownerless_before:
            raise DeleteError("the delete left placeables or pieces without an owner")
        _check_partitions(partitions, checker)               # again, right before the commit
        progress["phase"] = "commit"
        tx.commit()
        progress["phase"] = "done"
        return counts
    except (RestoreError, DeleteError):
        _safe_rollback(tx)
        raise
    except Exception:
        _safe_rollback(tx)
        raise
    finally:
        tx.close()


def _safe_rollback(tx):
    try:
        tx.rollback()
    except Exception:
        pass

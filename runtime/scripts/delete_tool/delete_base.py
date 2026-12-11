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

from . import backup, closure, partition, triggers
from .db import WriteTransaction
from .restore import RestoreError, _check_partitions, _partitions_of, reach_tables


class DeleteError(Exception):
    pass


class DeleteTransaction(WriteTransaction):
    """Same single write transaction, but triggers and foreign keys stay on."""
    begin = "begin isolation level repeatable read read write; set local search_path = dune, public;"


def _ownerless(tx):
    return tuple(int(tx.query("select count(*) from dune.%s where owner_entity_id is null" % t)[0][0])
                 for t in ("placeables", "building_instances"))


def delete_base(backup_dir, partition_checker=None, report=None):
    """Delete the actors recorded in `backup_dir` (a backup taken in this run). Returns rows deleted.

    `report`, if given, is a list that receives one line per reviewed trigger that fires."""
    checker = partition_checker or partition.check_partitions
    problems = backup.verify_backup(backup_dir)
    if problems:
        raise DeleteError("no verified backup: " + "; ".join(problems))
    with open(os.path.join(backup_dir, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    roots = manifest["root_actors"]
    by_table = backup.read_rows(backup_dir)
    fired = triggers.check(reach_tables(closure.read_fks()))     # refuses on any unreviewed trigger or rule
    if report is not None:
        report.extend("trigger fires during delete: " + line for line in fired)
    tx = DeleteTransaction()
    try:
        partitions = _partitions_of(tx, by_table)
        ids = ",".join(str(int(i)) for i in roots)
        have = int(tx.query("select count(*) from dune.actors where id in (%s)" % ids)[0][0])
        if have != manifest["deleted_rows"]["actors"]:
            raise DeleteError("the base changed since the backup: %d of %d actors present"
                              % (have, manifest["deleted_rows"]["actors"]))
        before = closure.collect(tx, roots)
        counts = {t: len(k) for t, k in before["deleted"].items() if k}
        ncounts = {"%s(%s)" % (t, ",".join(c)): len(k) for (t, c), k in before["nulled"].items()}
        if counts != manifest["deleted_rows"] or ncounts != manifest["nulled_rows"]:
            raise DeleteError("the base changed since the backup: its rows no longer match the backup")
        ownerless_before = _ownerless(tx)
        _check_partitions(partitions, checker)               # first write is next
        tx.execute_update("delete from dune.actors where id in (%s)" % ids)
        left = int(tx.query("select count(*) from dune.actors where id in (%s)" % ids)[0][0])
        if left:
            raise DeleteError("%d actors are still there after the delete" % left)
        after = closure.collect(tx, roots)
        if any(after["deleted"].values()):
            raise DeleteError("rows of the base are still there after the delete")
        if _ownerless(tx) != ownerless_before:
            raise DeleteError("the delete left placeables or pieces without an owner")
        _check_partitions(partitions, checker)               # again, right before the commit
        tx.commit()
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

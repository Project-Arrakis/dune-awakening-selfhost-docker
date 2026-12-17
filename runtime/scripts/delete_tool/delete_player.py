"""Delete a player, only with a verified backup (public spec 4.2, 4.5, 7).

The same shape as delete_base: one transaction with the database's own foreign keys and
triggers ON, the closure re-dumped and compared with the backup, the DELETE measured against the
manifest, the partition rule checked before the first write and again before the commit. What is
different is where it starts. A player's rows hang from three tables (the actors of the character
and of everything it owned, the character rows, the account), so the backup names several roots
and the delete runs two statements: the account first (its cascade deletes the character rows
and everything stored for them, so no cleared reference is ever written to a row that is going
anyway), then the actors.

Two things only a player delete needs:
  - the account row is locked first, with the lock the game's own login and undelete functions
    take (dune.login_account, dune.admin_undelete_character), and the plan is read again under
    that lock: an undelete or login that raced the plan changes the plan and the delete refuses;
  - the sweep of spec 4.5: after the deletes, every tie the plan used is read again and must come
    back empty, or nothing commits.
"""

import json
import os

from . import backup, closure, handover, partition, plan_player, triggers
from .db import WriteTransaction  # noqa: F401  (kept for symmetry with delete_base)
from .db import query_rows
from .delete_base import (BackupInvalid, DeleteError, DeleteTransaction, PreflightRefused,  # noqa: F401
                          _ownerless, _safe_rollback, measure_delete, measure_handover, read_counters)
from .restore import RestoreError, _check_partitions, _partitions_of, handover_partitions, reach_tables


def _read_manifest(backup_dir):
    problems = backup.verify_backup(backup_dir)
    if problems:
        raise BackupInvalid("no verified backup: " + "; ".join(problems))
    with open(os.path.join(backup_dir, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    info = manifest.get("player")
    if not isinstance(info, dict):
        raise BackupInvalid("this backup was not taken for a player delete")
    try:
        roots = backup.manifest_roots(manifest)
    except ValueError as exc:
        raise BackupInvalid(str(exc))
    return manifest, info, roots


def _stored_orphans(tx):
    """Stored things without their store row, and the other way round (spec 4.4 rule 4): the same
    four counts before and after the delete."""
    return tuple(int(tx.query(sql)[0][0]) for sql in (
        "select count(*) from dune.actors a where a.state::text = 'VehicleBackup' and not exists "
        "(select 1 from dune.backup_vehicles v where v.vehicle_id = a.id)",
        "select count(*) from dune.actors a where a.state::text = 'VehicleRecovery' and not exists "
        "(select 1 from dune.recovered_vehicles v where v.vehicle_id = a.id)",
        "select count(*) from dune.actors a where a.state::text = 'BaseBackup' and not exists "
        "(select 1 from dune.base_backup_linked_actors l where l.actor_id = a.id)",
        "select count(*) from dune.base_backups b where not exists "
        "(select 1 from dune.base_backup_linked_actors l where l.id = b.id)"))


def _account_rows(query, account):
    """The account row and its character rows with their row versions: any commit that touched them
    (a login, an undelete, a state change) changes this."""
    return (query("select xmin::text from dune.encrypted_accounts where id = %d" % account),
            query("select id, character_state::text, xmin::text from dune.encrypted_player_state "
                  "where account_id = %d order by id" % account))


def delete_player(backup_dir, partition_checker=None, report=None, progress=None):
    """Delete what `backup_dir` (taken in this run by the player command) records. Returns rows deleted.

    `progress`: see delete_base.delete_base."""
    progress = progress if progress is not None else {}
    progress["phase"] = "before"
    checker = partition_checker or partition.check_partitions
    manifest, info, roots = _read_manifest(backup_dir)
    by_table = backup.read_rows(backup_dir)
    account = int(info["account"])
    actor_ids = sorted({int(i) for t, _c, ids in roots if t == "actors" for i in ids})
    tx = DeleteTransaction()
    try:
        fks = closure.read_fks(tx.query)
        allowed = reach_tables(fks, [r[0] for r in roots])
        role = tx.query("select current_setting('session_replication_role')")[0][0]
        if role != "origin":
            raise DeleteError("session_replication_role is %r: cascades would not fire" % role)
        closure.check_foreign_schemas(allowed, tx.query)
        fired = triggers.check(allowed, query=tx.query)
        if report is not None:
            report.extend("trigger fires during delete: " + line for line in fired)
        # The account-row lock of the game's login and undelete functions, then the plan again under it.
        tx.execute_update("select 1 from dune.encrypted_accounts where id = %d for update" % account)
        # The transaction's snapshot predates the lock. An undelete or login that committed in between
        # is invisible to tx.query: read the rows again from a fresh session and refuse on any change.
        if _account_rows(query_rows, account) != _account_rows(tx.query, account):
            raise PreflightRefused("the account or one of its characters changed while the delete was "
                                   "starting (a login or undelete): run it again")
        plan = plan_player.plan_player(_character_ident(info), tx.query)
        now = plan_player.delete_roots(plan, tx.query, raw_only=True, partition_checker=checker)
        if now["blocks"]:
            raise PreflightRefused("the player is not deletable now: " + "; ".join(now["blocks"]))
        if now["guild_disbands"]:
            raise PreflightRefused("a guild of this player still exists: it is disbanded first, in its own step")
        if (now["actors"] != actor_ids or sorted(now["characters"]) != sorted(info["characters"])
                or now["account"] != account):
            raise PreflightRefused("the player changed since the backup: what a delete removes is different now")
        if now["handovers"] != info.get("handovers", []):
            raise PreflightRefused("the player changed since the backup: the shared bases that go to the server "
                                   "or their rosters are different now")
        before = closure.collect_roots(tx, roots, fks)
        counts = {t: len(k) for t, k in before["deleted"].items() if k}
        ncounts = {"%s(%s)" % (t, ",".join(c)): len(k) for (t, c), k in before["nulled"].items()}
        if counts != manifest["deleted_rows"] or ncounts != manifest["nulled_rows"]:
            raise PreflightRefused("the player changed since the backup: its rows no longer match the backup")
        rows, _c, nulled_lines, _n = backup.closure_lines(tx, before)
        if (backup.digest(rows) != manifest["rows_sha256"]
                or backup.digest(nulled_lines) != manifest["nulled_sha256"]):
            raise PreflightRefused("the player changed since the backup: row contents differ from the backup")
        if any(k.split("(")[0] in ("placeables", "building_instances") for k in manifest["nulled_rows"]):
            raise PreflightRefused("another base's pieces or placeables point at this player's things: not deleted")
        ownerless_before, orphans_before = _ownerless(tx), _stored_orphans(tx)
        partitions = _partitions_of(tx, by_table) | handover_partitions(tx.query, now["handovers"])
        try:
            _check_partitions(partitions, checker)           # first write is next
        except RestoreError as exc:
            raise PreflightRefused(str(exc))
        progress["phase"] = "deleting"
        baseline = None
        if now["handovers"]:
            # Spec 4.6.1 rule 1: before anything of the player is deleted, in this transaction.
            before_handover = read_counters(tx)
            try:
                handover.apply(tx, now["handovers"])
            except handover.HandoverError as exc:
                raise PreflightRefused(str(exc))
            measure_handover(tx, now["handovers"], before_handover)
            baseline = read_counters(tx)
        tx.execute_update("delete from dune.encrypted_accounts where id = %d" % account)
        tx.execute_update("delete from dune.actors where id in (%s)" % ",".join(str(i) for i in actor_ids))
        measure_delete(tx, manifest, baseline)
        still = closure.count_present(tx, before["deleted"])
        if still:
            raise DeleteError("backed-up rows are still present after the delete: " + ", ".join(
                "%s (%d)" % kv for kv in sorted(still.items())))
        left = plan_player.sweep(now, info["controllers"], tx.query)
        if left:
            raise DeleteError("the sweep after the delete found: " + "; ".join(left))
        if _ownerless(tx) != ownerless_before:
            raise DeleteError("the delete left placeables or pieces without an owner")
        if _stored_orphans(tx) != orphans_before:
            raise DeleteError("the delete left stored vehicles or backed-up bases without their store rows")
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


def _character_ident(info):
    """The plan is read by character id: one of the account's characters resolves the account."""
    return "char:%d" % int(info["characters"][0])

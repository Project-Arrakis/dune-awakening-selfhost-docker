"""Disband a guild through the game's own function, only with a verified backup (public spec 4.6).

Used by a run that deletes every member of a guild: the guild is disbanded first (its own
transaction, its own backup), so the members' backups never hold a membership row. The disband goes
through dune.disband_guild, not a raw DELETE, so the running servers get the guild_notify_channel
notification; the function bodies it runs are pinned (functions.py). The DELETE it does is measured
against the backup like every other delete. Restore order is members first, the guild last."""

import json
import os

from . import backup, closure, functions, partition, triggers
from .delete_base import (BackupInvalid, DeleteError, DeleteTransaction, PreflightRefused,  # noqa: F401
                          _safe_rollback, measure_delete)
from .restore import RestoreError, _check_partitions, partitions_of_roots, reach_tables


def _read_manifest(backup_dir):
    problems = backup.verify_backup(backup_dir)
    if problems:
        raise BackupInvalid("no verified backup: " + "; ".join(problems))
    with open(os.path.join(backup_dir, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    info = manifest.get("guild")
    if not isinstance(info, dict):
        raise BackupInvalid("this backup was not taken for a guild disband")
    try:
        roots = backup.manifest_roots(manifest)
    except ValueError as exc:
        raise BackupInvalid(str(exc))
    if [r[0] for r in roots] != ["guilds"]:
        raise BackupInvalid("a guild backup names only the guilds table")
    return manifest, info, roots


def _check_batch(info, members):
    if not set(members) <= {int(b) for b in info.get("batch") or []}:
        raise PreflightRefused("a member of the guild is not in the run that disbands it")


def delete_guild(backup_dir, partition_checker=None, report=None, progress=None):
    """Disband the guild `backup_dir` records. Returns rows deleted. `progress`: see delete_base."""
    progress = progress if progress is not None else {}
    progress["phase"] = "before"
    checker = partition_checker or partition.check_partitions
    manifest, info, roots = _read_manifest(backup_dir)
    guild = int(info["guild"])
    members = sorted(int(m) for m in info["members"])
    tx = DeleteTransaction()
    try:
        fks = closure.read_fks(tx.query)
        allowed = reach_tables(fks, ["guilds"])
        role = tx.query("select current_setting('session_replication_role')")[0][0]
        if role != "origin":
            raise DeleteError("session_replication_role is %r: cascades would not fire" % role)
        closure.check_foreign_schemas(allowed, tx.query)
        fired = triggers.check(allowed, query=tx.query)
        if report is not None:
            report.extend("trigger fires during delete: " + line for line in fired)
        try:
            functions.check(functions.GUILD_DISBAND, query=tx.query)
        except functions.FunctionError as exc:
            raise PreflightRefused(str(exc))
        now = sorted(int(r[0]) for r in tx.query(
            "select player_id from dune.guild_members where guild_id = %d" % guild))
        if now != members:
            raise PreflightRefused("the guild's members changed since the backup")
        _check_batch(info, now)
        before = closure.collect_roots(tx, roots, fks)
        counts = {t: len(k) for t, k in before["deleted"].items() if k}
        ncounts = {"%s(%s)" % (t, ",".join(c)): len(k) for (t, c), k in before["nulled"].items()}
        if counts != manifest["deleted_rows"] or ncounts != manifest["nulled_rows"]:
            raise PreflightRefused("the guild changed since the backup: its rows no longer match the backup")
        rows, _c, nulled_lines, _n = backup.closure_lines(tx, before)
        if (backup.digest(rows) != manifest["rows_sha256"]
                or backup.digest(nulled_lines) != manifest["nulled_sha256"]):
            raise PreflightRefused("the guild changed since the backup: row contents differ from the backup")
        actors = [int(r[0]) for r in tx.query(
            "select id from dune.actors where id in (%s)" % ",".join(str(m) for m in members))] if members else []
        try:
            _check_partitions(partitions_of_roots(actors) if actors else set(), checker)   # first write is next
        except RestoreError as exc:
            raise PreflightRefused(str(exc))
        progress["phase"] = "deleting"
        tx.execute_update("select dune.disband_guild(%d)" % guild)
        measure_delete(tx, manifest)
        still = closure.count_present(tx, before["deleted"])
        if still:
            raise DeleteError("backed-up rows are still present after the delete: " + ", ".join(
                "%s (%d)" % kv for kv in sorted(still.items())))
        try:
            _check_partitions(partitions_of_roots(actors) if actors else set(), checker)    # right before the commit
        except RestoreError as exc:
            raise DeleteError(str(exc))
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

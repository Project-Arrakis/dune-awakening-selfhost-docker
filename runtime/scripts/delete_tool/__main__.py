"""dune delete: plan, backup, verify, restore, and the interim base delete."""

import argparse
import json
import os
import shutil
import subprocess
import sys
import time

from . import backup, closure, db, delete_base, lock, partition, plan_base, plan_player, restore, schema, triggers
from .db import QueryRefused


def main(argv=None, partition_checker=None, full_backup=None):
    ap = argparse.ArgumentParser(prog="dune delete",
                                 description="Backup-first deletion of players and bases.")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("plan", help="print what a target is made of; changes nothing")
    p.add_argument("--base", action="append", default=[], metavar="ID",
                   help="totem actor id or Console base id; repeatable")
    p.add_argument("--player", action="append", default=[], metavar="ID",
                   help="character row id or controller id; repeatable (SteamID64 lookup comes later)")
    p.add_argument("--json", action="store_true", help="print the plan as JSON")
    p.add_argument("--skip-schema-check", action="store_true",
                   help=argparse.SUPPRESS)

    b = sub.add_parser("backup", help="write the raw backup of a base (reads the database, writes files only)")
    b.add_argument("--base", required=True, metavar="ID", help="totem actor id or Console base id")
    b.add_argument("--out", required=True, metavar="DIR", help="directory to create for the backup")
    b.add_argument("--break-lock", action="store_true")

    d = sub.add_parser("base", help="back up and DELETE one base (WRITES the database; slice 3 interim form)")
    d.add_argument("--base", required=True, metavar="ID", help="totem actor id or Console base id")
    d.add_argument("--out", required=True, metavar="DIR", help="directory to create for the backup")
    d.add_argument("--confirm", metavar="WORD", help="type: delete")
    d.add_argument("--break-lock", action="store_true")

    r = sub.add_parser("restore", help="put a backed-up base back (WRITES the database)")
    r.add_argument("directory")
    r.add_argument("--confirm", metavar="WORD", help="type: restore")
    r.add_argument("--break-lock", action="store_true")

    v = sub.add_parser("verify", help="check a backup directory against its manifest")
    v.add_argument("directory")

    s = sub.add_parser("schema", help="compare or regenerate the tested table layout")
    s.add_argument("action", choices=("check", "write"))
    s.add_argument("--file", default=schema.COMPAT_FILE)

    t = sub.add_parser("triggers", help="check or regenerate the pinned list of reviewed triggers")
    t.add_argument("action", choices=("check", "write"))
    t.add_argument("--file", default=triggers.ALLOWLIST_FILE)

    args = ap.parse_args(argv)
    for attr in ("directory", "out", "file"):
        if getattr(args, attr, None):
            setattr(args, attr, _abs(getattr(args, attr)))
    if args.cmd in ("base", "restore") and os.environ.get("DUNE_DELETE_PSQL") and os.environ.get("DUNE_DELETE_TEST") != "1":
        # The full database backup always dumps the stack's own database; a stray override would point the
        # delete at one database and the safety copy at another.
        _say("refused, nothing changed: DUNE_DELETE_PSQL is set. It is for tests; unset it to delete or restore.")
        return 3
    try:
        if args.cmd == "triggers":
            tables, nulled_edges, _ = closure.reach(closure.read_fks())
            reach = set(tables) | {c for c, _cc, _p, _pc in nulled_edges}
            if args.action == "write":
                data = triggers.write_allowlist(reach, args.file)
                print("wrote %d triggers to %s" % (len(data["triggers"]), args.file))
                return 0
            for line in triggers.check(reach, args.file):
                print("reviewed: " + line)
            print("triggers ok")
            return 0

        if args.cmd == "schema":
            if args.action == "write":
                data = schema.write_tested(args.file)
                print("wrote %d tables to %s" % (len(data["tables"]), args.file))
                return 0
            problems = schema.check(args.file)
            for line in problems:
                print("SCHEMA MISMATCH: " + line)
            print("schema ok" if not problems else "schema check failed")
            return 0 if not problems else 3

        if args.cmd == "verify":
            problems = backup.verify_backup(args.directory)
            for line in problems:
                print("PROBLEM: " + line)
            print("backup intact" if not problems else "backup NOT intact")
            return 0 if not problems else 4

        if args.cmd == "base":
            return _delete_one_base(args, partition_checker, full_backup or _run_db_backup)

        if args.cmd == "restore":
            if args.confirm != "restore":
                print("restore changes the database: add --confirm restore after reading the plan "
                      "(dune delete verify <dir> shows what the backup holds)", file=sys.stderr)
                return 2
            problems = schema.check()
            if problems:
                for line in problems:
                    print("SCHEMA MISMATCH: " + line, file=sys.stderr)
                return 3
            parent = os.path.dirname(os.path.abspath(args.directory))
            lock.acquire(parent, break_lock=args.break_lock)
            try:
                counts = restore.restore(args.directory)
            finally:
                lock.release(parent)
            print("restored %d rows in %d tables; restart the partition the base belongs to so it loads"
                  % (sum(counts.values()), len(counts)))
            return 0

        if args.cmd == "backup":
            problems = schema.check()
            if problems:
                for line in problems:
                    print("SCHEMA MISMATCH: " + line, file=sys.stderr)
                return 3
            totem = plan_base.resolve_totem(args.base)
            if totem is None:
                print("no base with that id", file=sys.stderr)
                return 2
            parent = os.path.dirname(os.path.abspath(args.out))
            lock.acquire(parent, break_lock=args.break_lock)
            try:
                with db.Snapshot() as snap:
                    m = backup.write_backup(snap, plan_base.base_roots(totem), args.out,
                                            "base totem %d" % totem)
            finally:
                lock.release(parent)
            print("backup written to %s: %d tables, %d rows" % (
                args.out, len(m["deleted_rows"]), sum(m["deleted_rows"].values())))
            return 0

        if not args.base and not args.player:
            print("nothing to plan: give --base ID and/or --player ID", file=sys.stderr)
            return 2
        if not args.skip_schema_check:
            problems = schema.check()
            if problems:
                for line in problems:
                    print("SCHEMA MISMATCH: " + line, file=sys.stderr)
                print("refusing: the database differs from the tested layout (exit 3)", file=sys.stderr)
                return 3
        plans = ([("base", plan_base.plan_base(b)) for b in args.base]
                 + [("player", plan_player.plan_player(x)) for x in args.player])
        if args.json:
            print(json.dumps([p for _, p in plans], indent=1))
        else:
            fmt = {"base": plan_base.format_plan, "player": plan_player.format_plan}
            print("\n\n".join(fmt[k](p) for k, p in plans))
        return 0
    except lock.LockHeld as exc:
        print("refused, nothing changed: %s" % exc, file=sys.stderr)
        return 3
    except (ValueError, QueryRefused, closure.ClosureError, restore.RestoreError, triggers.TriggerError, RuntimeError) as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 2


DISK_MARGIN = 256 * 1024 * 1024        # free space kept on top of the size of the database


def _abs(path):
    """delete.sh changes to the repository root; a relative path means relative to where it was called."""
    if os.path.isabs(path):
        return os.path.normpath(path)
    return os.path.normpath(os.path.join(os.environ.get("DUNE_DELETE_CWD") or os.getcwd(), path))


def _say(text, err=True):
    """print() that a closed pipe cannot turn into a traceback after the work is done."""
    try:
        print(text, file=sys.stderr if err else sys.stdout)
    except OSError:
        pass


def _fsync_tree(path):
    """Flush a finished directory tree to disk (the repository's own backup does not)."""
    if os.name == "nt":
        return
    for root, _dirs, files in os.walk(path):
        for name in files:
            fd = os.open(os.path.join(root, name), os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        fd = os.open(root, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def _outcome_after_commit(totem, out, exc, args_base):
    """The commit was sent and then something failed: say what the database shows, but only once
    no write session still holds the lock (a commit still finishing would make the base look present)."""
    try:
        free = False
        for _ in range(30):
            if db.lock_is_free():
                free = True
                break
            time.sleep(1)
        still_there = plan_base.resolve_totem(str(totem)) is not None if free else None
    except Exception:
        still_there = None
    if still_there:
        _say("delete failed and was rolled back, the base is unchanged: %s" % exc)
        return 6
    _say("THE OUTCOME IS %s after: %s. Do not rerun; check `dune delete plan --base %s` and the "
         "backup in %s" % ("UNKNOWN" if still_there is None else "A COMPLETED DELETE", exc, args_base, out))
    return 7


def _run_db_backup(dest):
    """The repository's own full database backup (spec 5.1: no switch to skip it)."""
    script = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "dune")
    os.makedirs(dest, mode=0o700, exist_ok=False)
    done = subprocess.run([script, "db", "backup", dest], stdin=subprocess.DEVNULL,
                          capture_output=True, text=True)
    if done.returncode != 0:
        raise RuntimeError("full database backup failed: %s" % (done.stderr or done.stdout)[-300:])
    if not os.listdir(dest):
        raise RuntimeError("full database backup wrote nothing into %s" % dest)


def _disk_free_ok(directory):
    size = int(db.query_rows("select pg_database_size(current_database())")[0][0])
    free = shutil.disk_usage(directory).free
    return free >= size + DISK_MARGIN, size, free


def _delete_one_base(args, partition_checker, full_backup):
    """Interim slice 3 form: full database backup, base backup, verify, delete, verify. Replaced by
    plan/apply in slice 7. Exit codes follow the spec: 2 usage/confirmation, 3 preflight (nothing
    changed), 4 backup failed (nothing deleted), 6 delete failed and rolled back, 7 the base is gone
    but the outcome could not be confirmed or verification found a mismatch (do not rerun)."""
    if (args.confirm or "").lower() != "delete":
        print("this deletes a base: read `dune delete plan --base %s`, then add --confirm delete" % args.base,
              file=sys.stderr)
        return 2
    out = _abs(args.out)
    problems = schema.check()
    if problems:
        for line in problems:
            print("SCHEMA MISMATCH: " + line, file=sys.stderr)
        return 3
    totem = plan_base.resolve_totem(args.base)
    if totem is None:
        print("no base with that id; nothing changed", file=sys.stderr)
        return 3
    plan = plan_base.plan_base(totem)
    print(plan_base.format_plan(plan))
    if plan["backed_up"]:
        print("refused, nothing changed: this base was picked up with the base tool (state BaseBackup); "
              "its owner may be online anywhere. The player slice brings the online check.", file=sys.stderr)
        return 3
    if plan["owner"] is None and not plan["owned_by_server"]:
        print("refused, nothing changed: the base has no single rank-1 owner", file=sys.stderr)
        return 3
    roots = plan_base.base_roots(totem)
    if plan_base.foreign_pieces(totem, roots):
        print("refused, nothing changed: a building of this base holds pieces of another owner or of nobody",
              file=sys.stderr)
        return 3
    parent = os.path.dirname(out)
    try:
        # Before anything is written: the partitions must already be down, and the disk must hold the backups.
        restore._check_partitions(restore.partitions_of_roots(roots),
                                  partition_checker or partition.check_partitions)
        os.makedirs(parent, exist_ok=True)
        ok, size, free = _disk_free_ok(parent)
        if not ok:
            print("refused, nothing changed: %d MB free in %s, the database is %d MB (plus margin)"
                  % (free // 2**20, parent, size // 2**20), file=sys.stderr)
            return 3
        lock.acquire(parent, break_lock=args.break_lock)
    except (restore.RestoreError, lock.LockHeld) as exc:
        print("refused, nothing changed: %s" % exc, file=sys.stderr)
        return 3
    try:
        try:
            full_backup(out + ".full-db")
            with db.Snapshot() as snap:
                backup.write_backup(snap, roots, out, "base totem %d" % totem,
                                    extra={"base_totem": totem})
            bad = backup.verify_backup(out)
            if bad:
                raise RuntimeError("backup not intact: " + "; ".join(bad))
            _fsync_tree(out + ".full-db")
            with open(os.path.join(out, "full-db-backup.txt"), "w", encoding="utf-8") as f:
                f.write(os.path.basename(out) + ".full-db\n")
                f.flush()
                os.fsync(f.fileno())
        except BaseException as exc:           # an interrupt in the backup phase is also "nothing deleted"
            _say("backup failed, nothing deleted: %s (the partial backup stays in %s)" % (exc or type(exc).__name__, out))
            return 4
        report = []
        progress = {"phase": "before"}
        try:
            counts = delete_base.delete_base(out, partition_checker=partition_checker, report=report,
                                             progress=progress)
        except delete_base.BackupInvalid as exc:
            _say("backup failed, nothing deleted: %s" % exc)
            return 4
        except BaseException as exc:
            # The phase says what the database can look like. Nothing here guesses from a probe
            # unless the commit was already sent.
            what = exc or type(exc).__name__
            phase = progress.get("phase")
            if phase == "before":
                _say("refused, nothing changed: %s" % what)
                return 3
            if phase == "deleting":
                _say("delete failed before the commit and was rolled back, the base is unchanged: %s" % what)
                return 6
            return _outcome_after_commit(totem, out, what, args.base)
    finally:
        try:
            lock.release(parent)
        except Exception:
            pass
    for line in report:
        _say(line, err=False)
    try:
        mismatch = plan_base.resolve_totem(str(totem)) is not None or bool(backup.verify_backup(out))
    except Exception as exc:
        _say("deleted, but verification could not run (%s): do not rerun; investigate" % exc)
        return 7
    if mismatch:
        _say("DELETED, BUT VERIFICATION FOUND A MISMATCH: do not rerun; investigate")
        return 7
    _say("deleted %d rows in %d tables; backup in %s (restore with: dune delete restore %s --confirm restore)"
         % (sum(counts.values()), len(counts), out, out), err=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())

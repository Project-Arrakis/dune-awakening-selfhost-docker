"""dune delete, slice 1: read-only plan and schema check."""

import argparse
import json
import sys

import os

from . import backup, closure, db, delete_base, lock, plan_base, plan_player, restore, schema, triggers
from .db import QueryRefused


def main(argv=None, partition_checker=None):
    ap = argparse.ArgumentParser(prog="dune delete",
                                 description="Backup-first deletion of players and bases (read-only slice).")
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

    v = sub.add_parser("verify", help="check a backup directory against its manifest")
    v.add_argument("directory")

    s = sub.add_parser("schema", help="compare or regenerate the tested table layout")
    s.add_argument("action", choices=("check", "write"))
    s.add_argument("--file", default=schema.COMPAT_FILE)

    t = sub.add_parser("triggers", help="check or regenerate the pinned list of reviewed triggers")
    t.add_argument("action", choices=("check", "write"))
    t.add_argument("--file", default=triggers.ALLOWLIST_FILE)

    args = ap.parse_args(argv)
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
            return _delete_one_base(args, partition_checker)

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
            lock.acquire(parent)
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
    except (ValueError, QueryRefused, lock.LockHeld, closure.ClosureError, restore.RestoreError, triggers.TriggerError, RuntimeError) as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 2


def _delete_one_base(args, partition_checker):
    """Interim slice 3 form: backup, verify, delete, verify. Replaced by plan/apply in slice 7.
    Exit codes follow the spec: 2 usage/confirmation, 3 preflight (nothing changed), 4 backup failed,
    6 delete failed and rolled back, 7 deleted but verification found a mismatch."""
    if (args.confirm or "").lower() != "delete":
        print("this deletes a base: read `dune delete plan --base %s`, then add --confirm delete" % args.base,
              file=sys.stderr)
        return 2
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
    parent = os.path.dirname(os.path.abspath(args.out))
    lock.acquire(parent, break_lock=args.break_lock)
    try:
        try:
            with db.Snapshot() as snap:
                m = backup.write_backup(snap, plan_base.base_roots(totem), args.out, "base totem %d" % totem)
            bad = backup.verify_backup(args.out)
            if bad:
                raise RuntimeError("backup not intact: " + "; ".join(bad))
        except Exception as exc:
            print("backup failed, nothing deleted: %s" % exc, file=sys.stderr)
            return 4
        report = []
        try:
            counts = delete_base.delete_base(args.out, partition_checker=partition_checker, report=report)
        except triggers.TriggerError as exc:
            print("refused, nothing changed: %s" % exc, file=sys.stderr)
            return 3
        except (restore.RestoreError, delete_base.DeleteError, RuntimeError) as exc:
            text = str(exc)
            if text.startswith("partition not down") or "changed since the backup" in text:
                print("refused, nothing changed: %s" % text, file=sys.stderr)
                return 3
            print("delete failed and was rolled back: %s" % text, file=sys.stderr)
            return 6
    finally:
        lock.release(parent)
    for line in report:
        print(line)
    if plan_base.resolve_totem(str(totem)) is not None or backup.verify_backup(args.out):
        print("DELETED, BUT VERIFICATION FOUND A MISMATCH: do not rerun; investigate", file=sys.stderr)
        return 7
    print("deleted %d rows in %d tables; backup in %s (restore with: dune delete restore %s --confirm restore)"
          % (sum(counts.values()), len(counts), args.out, args.out))
    return 0


if __name__ == "__main__":
    sys.exit(main())

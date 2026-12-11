"""dune delete, slice 1: read-only plan and schema check."""

import argparse
import json
import sys

from . import plan_base, plan_player, schema
from .db import QueryRefused


def main(argv=None):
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

    s = sub.add_parser("schema", help="compare or regenerate the tested table layout")
    s.add_argument("action", choices=("check", "write"))
    s.add_argument("--file", default=schema.COMPAT_FILE)

    args = ap.parse_args(argv)
    try:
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
    except (ValueError, QueryRefused) as exc:
        print("error: %s" % exc, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

"""dune delete: plan, backup, verify, restore, and the interim base delete."""

import argparse
import json
import os
import shutil
import subprocess
import sys
import time

from . import (backup, closure, db, delete_base, delete_guild, delete_player, picks, lock, partition, plan_base, plan_player, plan_view,
               restore, schema, triggers)
from .db import QueryRefused


def main(argv=None, partition_checker=None, full_backup=None, prompt=None, interactive=None):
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

    pl = sub.add_parser("player", help="back up and DELETE one player with everything of the player "
                                       "(WRITES the database; slice 4 interim form)")
    pl.add_argument("--player", action="append", default=[], metavar="ID",
                    help="SteamID64, char:N (character row id) or ctl:N (controller id); repeatable")
    pl.add_argument("--players-file", metavar="FILE",
                    help="one SteamID64, char:N or ctl:N per line (# starts a comment)")
    pl.add_argument("--guild", action="append", default=[], metavar="ID",
                    help="every player of this guild (read-only selection; repeatable)")
    pl.add_argument("--inactive-since", metavar="YYYY-MM-DD",
                    help="every account whose newest login is before this date (none Active and online)")
    pl.add_argument("--include-never-logged-in", action="store_true",
                    help="with --inactive-since: also accounts that never logged in")
    pl.add_argument("--banned", nargs="?", const=picks.DEFAULT_BAN_FILE, metavar="FILE",
                    help="every account on the Console's ban list (default: the Console's own file)")
    pl.add_argument("--out", required=True, metavar="DIR",
                    help="run directory to create: plan.txt, run.json, full-db/, players/NNN-*/, RESTORE-ORDER.txt")
    pl.add_argument("--confirm", metavar="WORD", help="type: delete")
    pl.add_argument("--confirm-count", metavar="N",
                    help="the number of players in the plan (required when an Active player is in it)")
    pl.add_argument("--plan-hash", metavar="H",
                    help="the plan hash printed in the plan summary (required when an Active player is in "
                         "it): the apply refuses if the plan changed since it was listed")
    pl.add_argument("--plan-only", action="store_true", help="print the plan and stop; changes nothing")
    pl.add_argument("--raw-only", action="store_true",
                    help="the player's backed-up bases get the raw SQL backup only (no Console JSON)")
    pl.add_argument("--break-lock", action="store_true")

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
    for attr in ("directory", "out", "file", "players_file", "banned"):
        if getattr(args, attr, None):
            setattr(args, attr, _abs(getattr(args, attr)))
    if args.cmd in ("base", "player", "restore") and os.environ.get("DUNE_DELETE_PSQL") and os.environ.get("DUNE_DELETE_TEST") != "1":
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

        if args.cmd == "player":
            return _delete_one_player(args, partition_checker, full_backup or _run_db_backup,
                                      prompt or input,
                                      sys.stdin.isatty() if interactive is None else interactive)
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
                notes = []
                counts = restore.restore(args.directory, report=notes)
            finally:
                lock.release(parent)
            for line in notes:
                if line.startswith("skipped"):
                    _say(line)
            with open(os.path.join(args.directory, "manifest.json"), encoding="utf-8") as f:
                what = ("the partitions the player was on" if "player" in json.load(f)
                        else "the partition the base belongs to")
            print("restored %d rows in %d tables; restart %s so it loads"
                  % (sum(counts.values()), len(counts), what))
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
                 + [("player", plan_player.plan_player(_ident(x))) for x in args.player])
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


def _ident(text):
    """A --player value: a SteamID64, char:N or ctl:N. A bare number is refused (it could be a
    character row or a controller)."""
    text = str(text).strip()
    if plan_player.is_steam_id(text) or text.startswith(("char:", "ctl:")):
        return text
    raise ValueError("--player must be a SteamID64, char:N (character row id) or ctl:N (controller id)")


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


def _outcome_after_commit(present, out, exc, check_cmd, noun):
    """The commit was sent and then something failed: say what the database shows, but only once
    no write session still holds the lock (a commit still finishing would make the target look present)."""
    try:
        free = False
        for _ in range(30):
            if db.lock_is_free():
                free = True
                break
            time.sleep(1)
        still_there = present() if free else None
    except Exception:
        still_there = None
    if still_there:
        _say("delete failed and was rolled back, the %s is unchanged: %s" % (noun, exc))
        return 6
    _say("THE OUTCOME IS %s after: %s. Do not rerun; check `%s` and the backup in %s"
         % ("UNKNOWN" if still_there is None else "A COMPLETED DELETE", exc, check_cmd, out))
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
    return _guarded_delete(
        out, args.break_lock, partition_checker, full_backup, noun="base",
        partitions=lambda: restore.partitions_of_roots(roots),
        write=lambda snap: backup.write_backup(snap, roots, out, "base totem %d" % totem,
                                               extra={"base_totem": totem}),
        delete=delete_base.delete_base,
        present=lambda: plan_base.resolve_totem(str(totem)) is not None,
        check_cmd="dune delete plan --base %s" % args.base)


def _idents(args):
    """Every --player value and every line of --players-file, as char:N / ctl:N / SteamID64 strings."""
    found = [_ident(x) for x in args.player]
    if args.players_file is not None:
        try:
            with open(args.players_file, encoding="utf-8") as f:
                lines = f.read().splitlines()
        except (OSError, ValueError):
            raise ValueError("the players file cannot be read")
        for n, line in enumerate(lines, 1):
            text = line.split("#", 1)[0].strip()
            if not text:
                continue
            try:
                found.append(_ident(text))
            except ValueError:
                raise ValueError("line %d of the players file is not a SteamID64, char:N or ctl:N" % n)
    for flag, value in (("--inactive-since", args.inactive_since), ("--banned", args.banned)):
        if value is not None and not str(value).strip():
            raise ValueError("%s has an empty value (an unset shell variable?)" % flag)
    if any(not str(g).strip() for g in args.guild):
        raise ValueError("--guild has an empty value (an unset shell variable?)")
    selection = []
    if args.guild:
        more, lines = picks.by_guild(args.guild)
        found += more
        selection += lines
    if args.inactive_since:
        more, lines = picks.inactive_since(args.inactive_since, args.include_never_logged_in)
        found += more
        selection += lines
    if args.banned:
        more, lines = picks.banned(args.banned)
        found += more
        selection += lines
    if not found:
        raise ValueError("no player selected: name players with --player, --players-file, --guild, "
                         "--inactive-since or --banned")
    kinds = sum(1 for x in (args.player or args.players_file is not None, args.guild, args.inactive_since,
                            args.banned) if x)
    if kinds > 1:
        selection.append("the selectors are combined as a UNION: %d player(s) in all, before duplicates" % len(found))
    return found, selection


def _write_text_atomic(path, text):
    """Owner-only, fsynced, replaced in one step: a crash leaves the old file or the new one."""
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def _write_json_atomic(path, data):
    _write_text_atomic(path, json.dumps(data, indent=1, sort_keys=True))


def _delete_one_player(args, partition_checker, full_backup, prompt, interactive):
    """One or many players in one run directory: the listing, the confirmation, any hard block refuses
    the whole run, then ONE full database backup and, player by player, its own verified backup and its
    own transaction. The first failure stops the run; the players after it are untouched. Exit codes as
    for a base; 2 is a confirmation that was missing or wrong (nothing written)."""
    run = _abs(args.out)
    problems = schema.check()
    if problems:
        for line in problems:
            print("SCHEMA MISMATCH: " + line, file=sys.stderr)
        return 3
    views, seen = [], set()
    idents, selection = _idents(args)
    for line in selection:
        print("SELECTION " + line)
    for v in plan_view.collect(idents, partition_checker, raw_only=args.raw_only):
        account = v["entry"]["account"]
        if account is not None and account in seen:
            continue                        # the same account named twice (a SteamID and a char:N)
        seen.add(account)
        views.append(v)
    entries = [v["entry"] for v in views]
    detail = [plan_player.format_plan(v["plan"]) for v in views]
    if len(views) <= 3:
        for text, v in zip(detail, views):
            print(text)
            if v["roots"]["actors"]:
                print("delete removes: " + ", ".join("%d %s" % (n, k) for k, n in v["roots"]["kinds"].items()))
    listing = plan_view.render(entries, selection)
    for line in listing:                    # the summary is the last line; nothing follows it but the prompt
        print(line)
    blocked = sum(len(v["roots"]["blocks"]) for v in views)
    if blocked:
        print("refused, nothing changed: %d hard block(s); the run is refused as a whole" % blocked, file=sys.stderr)
        return 3
    if args.plan_only:
        return 0
    asked = interactive and not args.confirm
    if not asked and not args.confirm:
        print("this deletes players and everything of them: add --confirm delete (and for Active "
              "players --confirm-count N --plan-hash H, both in the summary above)", file=sys.stderr)
        return 2
    ok, why = plan_view.confirm(entries, args.confirm, args.confirm_count, args.plan_hash, asked, prompt,
                                require_hash=bool(args.guild or args.inactive_since or args.banned))
    if not ok:
        print("not confirmed, nothing changed: " + why, file=sys.stderr)
        return 2
    if os.path.exists(run):
        print("refused, nothing changed: %s already exists: a run needs a new directory" % run, file=sys.stderr)
        return 3
    players_dir = os.path.join(run, "players")
    parent = os.path.dirname(run)
    all_actors = sorted({a for v in views for a in v["roots"]["actors"]}
                        | {h["actor"] for v in views for h in v["roots"].get("handovers", [])})
    batch = {c["controller"] for v in views for c in v["plan"]["characters"]}
    plan_members = {}
    for v in views:
        plan_members.update(v["roots"]["guild_members"])
    try:
        restore._check_partitions(restore.partitions_of_roots(all_actors),
                                  partition_checker or partition.check_partitions)
        os.makedirs(parent, exist_ok=True)
        ok, size, free = _disk_free_ok(parent)
        if not ok:
            print("refused, nothing changed: %d MB free in %s, the database is %d MB (plus margin)"
                  % (free // 2**20, parent, size // 2**20), file=sys.stderr)
            return 3
        lock.acquire(parent, break_lock=args.break_lock)      # the same lock a base delete or a restore takes
    except (restore.RestoreError, lock.LockHeld) as exc:
        print("refused, nothing changed: %s" % exc, file=sys.stderr)
        return 3
    state = {"status": "running", "full_backup": "full-db",
             "plan_hash": plan_view.plan_hash(entries),
             "players": [{"label": e["label"], "account": e["account"], "status": "pending"} for e in entries]}
    guilds = sorted({g for v in views for g in v["roots"]["guild_disbands"]})
    state["guilds"] = [{"guild": g, "status": "pending"} for g in guilds]
    done_order = []

    def save():
        _write_json_atomic(os.path.join(run, "run.json"), state)

    def restore_order():
        _write_text_atomic(os.path.join(run, "RESTORE-ORDER.txt"),
                           "restore in this order (last deleted first; guilds last), each with "
                           "`dune delete restore DIR --confirm restore`.\n"
                           "A guild can only be restored once all its members exist: restore the players first.\n"
                           + "".join(d + "\n" for d in reversed(done_order)))

    def stopped(code, what, step_dir=None):
        """Mark the run stopped and say, in the run's own terms, what is left behind."""
        if code == 7 and step_dir:         # the delete happened or may have: it must be in the restore guide
            done_order.append(step_dir + "    # OUTCOME UNKNOWN: check the database before restoring")
        if done_order:
            restore_order()
        state["status"] = "stopped"
        save()
        if done_order:
            _say("RUN STOPPED AFTER PARTIAL WORK at %s: %d step(s) were already deleted (guilds first, then "
                 "players); RESTORE-ORDER.txt in %s lists them" % (what, len(done_order), run))
        else:
            _say("run stopped at %s; nothing was deleted" % what)
        return code

    try:
        try:
            os.makedirs(players_dir, mode=0o700)
            os.chmod(run, 0o700)
            _write_text_atomic(os.path.join(run, "plan.txt"), "\n".join(detail + listing) + "\n")  # what was confirmed
            save()
            full_backup(os.path.join(run, "full-db"))
            _fsync_tree(os.path.join(run, "full-db"))
        except BaseException as exc:
            state["status"] = "failed-backup"
            try:
                save()
            except Exception:
                pass
            _say("backup failed, nothing deleted: %s (the partial run stays in %s)" % (exc or type(exc).__name__, run))
            return 4
        code = 0
        try:
            for gi, g in enumerate(guilds):         # a guild whose members are all in the run goes first
                gdir = os.path.join(run, "guilds", "%03d-guild-%d" % (gi + 1, g))
                rel = os.path.relpath(gdir, run)
                os.makedirs(os.path.dirname(gdir), exist_ok=True)
                state["guilds"][gi].update(status="running", dir=rel)
                save()
                members = sorted(int(r[0]) for r in db.query_rows(
                    "select player_id from dune.guild_members where guild_id = %d" % g))
                if members != plan_members.get(g) or not set(members) <= batch:
                    state["guilds"][gi].update(status="refused", code=3)
                    print("refused, nothing changed for this guild: its members are not the ones in the plan "
                          "(or one is outside this run)", file=sys.stderr)
                    return stopped(3, "guild %d" % g)

                def gpresent(g=g):
                    return bool(int(db.query_rows("select count(*) from dune.guilds where guild_id = %d" % g)[0][0]))

                def gwrite(snap, g=g, members=members, gdir=gdir):
                    return backup.write_backup(snap, [], gdir, "guild %d" % g, roots=[("guilds", "guild_id", [g])],
                                               extra={"guild": {"guild": g, "members": members,
                                                                "batch": sorted(batch)}})
                code = _backup_and_delete(gdir, partition_checker, "guild", gwrite, delete_guild.delete_guild,
                                          gpresent, "the guild %d" % g, "../../full-db")
                state["guilds"][gi].update(status="done" if code == 0 else
                                           "deleted-unverified" if code == 7 else "failed", code=code)
                if code == 0:
                    done_order.append(rel)
                    restore_order()
                    save()
                else:
                    return stopped(code, "guild %d" % g, rel)
            for i, v in enumerate(views):
                roots, plan = v["roots"], v["plan"]
                label = entries[i]["label"]
                pdir = os.path.join(players_dir, "%03d-%s" % (i + 1, label.replace(":", "-")))
                rel = os.path.relpath(pdir, run)
                state["players"][i].update(status="running", dir=rel)
                save()
                try:        # the player is checked again right before the backup: nothing may differ from the plan
                    fresh_plan = plan_player.plan_player(v["ident"])
                    fresh = plan_player.delete_roots(fresh_plan, None, raw_only=args.raw_only,
                                                     partition_checker=partition_checker, batch_controllers=batch)
                    same = plan_view.step_digest(fresh_plan, fresh) == plan_view.step_digest(plan, roots)
                except (ValueError, RuntimeError, QueryRefused, closure.ClosureError, restore.RestoreError):
                    same = False
                if not same:
                    state["players"][i].update(status="refused", code=3)
                    print("refused, nothing changed for this player: it differs from the plan that was "
                          "confirmed (a login, an undelete, a new base or a block): plan the run again",
                          file=sys.stderr)
                    return stopped(3, "player %d of %d (%s)" % (i + 1, len(views), label))
                info = {"account": roots["account"], "characters": sorted(roots["characters"]),
                        "controllers": sorted(c["controller"] for c in plan["characters"])}
                if roots.get("handovers"):
                    info["handovers"] = roots["handovers"]      # restore puts these rosters back (spec 4.6.1)
                spec = [("actors", "id", roots["actors"]),
                        ("encrypted_player_state", "id", roots["characters"]),
                        ("encrypted_accounts", "id", [roots["account"]])]

                def present(roots=roots):
                    return bool(int(db.query_rows(
                        "select (select count(*) from dune.encrypted_accounts where id = %d) + "
                        "(select count(*) from dune.actors where id in (%s))" % (
                            roots["account"], ",".join(str(x) for x in roots["actors"])))[0][0]))

                def write(snap, roots=roots, info=info, spec=spec, pdir=pdir):
                    return backup.write_backup(snap, [], pdir, "player account %d" % roots["account"],
                                               extra={"player": info}, roots=spec)
                code = _backup_and_delete(pdir, partition_checker, "player", write, delete_player.delete_player,
                                          present, "dune delete plan --player %s" % label, "../../full-db")
                state["players"][i].update(status="done" if code == 0 else
                                           "deleted-unverified" if code == 7 else "failed", code=code)
                if code == 0:
                    if info.get("handovers"):
                        state["players"][i]["handed_to_server"] = [h["actor"] for h in info["handovers"]]
                        _say("%d shared base(s) of %s now belong to the Server identity: %s (the roster before is in "
                             "the backup's manifest; a restore of the player puts it back)" % (
                                 len(info["handovers"]), label, ", ".join(str(h["actor"]) for h in info["handovers"])),
                             err=False)
                    done_order.append(rel)
                    restore_order()
                    save()
                else:
                    left = len(views) - i - 1
                    _say("%d player(s) after it were not touched" % left)
                    return stopped(code, "player %d of %d (%s)" % (i + 1, len(views), label), rel)
        except BaseException as exc:                # bookkeeping failed or the run was interrupted between steps
            state["status"] = "interrupted"
            try:
                if done_order:
                    restore_order()
                save()
            except Exception:
                pass
            _say("RUN INTERRUPTED (%s): %d step(s) were already deleted; check run.json and RESTORE-ORDER.txt in "
                 "%s before doing anything else. Do not rerun." % (exc or type(exc).__name__, len(done_order), run))
            return 7
        state["status"] = "done"
        save()
        _say("run done: %d player(s) and %d guild(s) deleted; everything is in %s" % (len(views), len(guilds), run),
             err=False)
        return 0
    finally:
        try:
            lock.release(parent)
        except Exception:
            pass


def _guarded_delete(out, break_lock, partition_checker, full_backup, noun, partitions, write, delete,
                    present, check_cmd):
    """Everything after the plan for `base`: partitions down and disk space (nothing written yet), the
    run lock, the full database backup, the target's backup and its verification, then the delete with
    the exit code taken from the phase it reached."""
    parent = os.path.dirname(out)
    try:
        # Before anything is written: the partitions must already be down, and the disk must hold the backups.
        restore._check_partitions(partitions(), partition_checker or partition.check_partitions)
        os.makedirs(parent, exist_ok=True)
        ok, size, free = _disk_free_ok(parent)
        if not ok:
            print("refused, nothing changed: %d MB free in %s, the database is %d MB (plus margin)"
                  % (free // 2**20, parent, size // 2**20), file=sys.stderr)
            return 3
        lock.acquire(parent, break_lock=break_lock)
    except (restore.RestoreError, lock.LockHeld) as exc:
        print("refused, nothing changed: %s" % exc, file=sys.stderr)
        return 3
    try:
        try:
            full_backup(out + ".full-db")
            _fsync_tree(out + ".full-db")
        except BaseException as exc:           # an interrupt in the backup phase is also "nothing deleted"
            _say("backup failed, nothing deleted: %s (the partial backup stays in %s)" % (exc or type(exc).__name__, out))
            return 4
        return _backup_and_delete(out, partition_checker, noun, write, delete, present, check_cmd,
                                  os.path.basename(out) + ".full-db")
    finally:
        try:
            lock.release(parent)
        except Exception:
            pass


def _backup_and_delete(out, partition_checker, noun, write, delete, present, check_cmd, full_note):
    """The target's own backup and verification, then the delete with the exit code taken from the
    phase it reached, then the check afterwards. The run lock and the full database backup are the
    caller's."""
    try:
        with db.Snapshot() as snap:
            write(snap)
        bad = backup.verify_backup(out)
        if bad:
            raise RuntimeError("backup not intact: " + "; ".join(bad))
        with open(os.path.join(out, "full-db-backup.txt"), "w", encoding="utf-8") as f:
            f.write(full_note + "\n")
            f.flush()
            os.fsync(f.fileno())
    except BaseException as exc:               # an interrupt in the backup phase is also "nothing deleted"
        _say("backup failed, nothing deleted: %s (the partial backup stays in %s)" % (exc or type(exc).__name__, out))
        return 4
    report = []
    progress = {"phase": "before"}
    try:
        counts = delete(out, partition_checker=partition_checker, report=report, progress=progress)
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
            _say("delete failed before the commit and was rolled back, the %s is unchanged: %s" % (noun, what))
            return 6
        return _outcome_after_commit(present, out, what, check_cmd, noun)
    for line in report:
        _say(line, err=False)
    try:
        mismatch = present() or bool(backup.verify_backup(out))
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

"""Tests for deleting a player (slice 4). Throw-away database copy only: its name must start dune_w.

  DUNE_DELETE_PSQL        read connection (any copy)        e.g. "psql -h SOCK -U postgres -d dune_w1"
  DUNE_DELETE_WRITE_PSQL  write connection to dune_w*       (same string is fine)
"""

import contextlib
import io
import json
import os
import shlex
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))

os.environ["DUNE_DELETE_TEST"] = "1"
from delete_tool import __main__ as cli   # noqa: E402
from delete_tool import backup, db, delete_base, delete_player, plan_player, plan_view, restore   # noqa: E402

WRITE = os.environ.get("DUNE_DELETE_WRITE_PSQL", "")


def _helper_env():
    env = os.environ.copy()
    env.pop("PGOPTIONS", None)
    return env


@unittest.skipUnless(WRITE and " dune_w" in WRITE,
                     "needs DUNE_DELETE_WRITE_PSQL pointing at a throw-away copy named dune_w*")
class DeletePlayerOnThrowAwayCopy(unittest.TestCase):
    OK = staticmethod(lambda ids: (True, [(i, "down", "test") for i in ids]))

    def setUp(self):
        self._saved = os.environ.get("DUNE_DELETE_PSQL")
        if os.environ.get("DUNE_DELETE_TRANSPORT_TEST"):
            os.environ.pop("DUNE_DELETE_PSQL", None)
        else:
            os.environ["DUNE_DELETE_PSQL"] = WRITE
        name = db.query_rows("select current_database()")[0][0]
        if not name.startswith("dune_w"):
            raise AssertionError("refusing to run write tests: the connection reaches database %r" % name)
        self.tmp = tempfile.TemporaryDirectory()
        self.player, self.roots, self.plan = self._pick_player()

    def tearDown(self):
        if self._saved is None:
            os.environ.pop("DUNE_DELETE_PSQL", None)
        else:
            os.environ["DUNE_DELETE_PSQL"] = self._saved
        self.tmp.cleanup()

    def _helper(self, sql):
        done = subprocess.run(shlex.split(WRITE) + ["-X", "-At", "-v", "ON_ERROR_STOP=1", "-c", sql],
                              capture_output=True, text=True, stdin=subprocess.DEVNULL, env=_helper_env())
        if done.returncode != 0:
            raise AssertionError(done.stderr[:300])
        return done.stdout

    def _pick_player(self, largest=False):
        """The smallest (or largest) deletable player: no hard block, something of its own to delete."""
        best = None
        rows = db.query_rows(
            "select id from dune.encrypted_player_state where character_state::text = 'Active' "
            "and player_controller_id is not null order by id")
        for (cid,) in rows[:60]:
            plan = plan_player.plan_player(int(cid))
            roots = plan_player.delete_roots(plan, raw_only=True, partition_checker=self.OK)
            if roots["blocks"] or not roots["actors"] or roots["guild_disbands"]:
                continue                  # a player in a guild is deleted through a run (guild first)
            if best is None or (len(roots["actors"]) > len(best[1]["actors"])) == largest \
                    and len(roots["actors"]) != len(best[1]["actors"]):
                best = (int(cid), roots, plan)
        self.assertIsNotNone(best, "the scratch copy has no deletable player")
        return best

    def _present(self):
        return bool(int(db.query_rows(
            "select (select count(*) from dune.encrypted_accounts where id = %d) + "
            "(select count(*) from dune.actors where id in (%s))"
            % (self.roots["account"], ",".join(str(i) for i in self.roots["actors"])))[0][0]))

    def _spec(self):
        return [("actors", "id", self.roots["actors"]),
                ("encrypted_player_state", "id", self.roots["characters"]),
                ("encrypted_accounts", "id", [self.roots["account"]])]

    def _info(self):
        info = {"account": self.roots["account"], "characters": sorted(self.roots["characters"]),
                "controllers": sorted(c["controller"] for c in self.plan["characters"])}
        if self.roots.get("handovers"):
            info["handovers"] = self.roots["handovers"]
        return info

    def _backup(self, name):
        out = os.path.join(self.tmp.name, name)
        with db.Snapshot() as snap:
            return out, backup.write_backup(snap, [], out, "test", extra={"player": self._info()},
                                            roots=self._spec())

    def _stub_full_backup(self, dest):
        os.makedirs(dest, mode=0o700)
        with open(os.path.join(dest, "stub.sql"), "w") as f:
            f.write("-- test\n")
        self.full_backups.append(dest)

    def _cli(self, *argv, checker=None, prompt=None, interactive=False):
        out, err = io.StringIO(), io.StringIO()
        self.full_backups = []
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(list(argv), partition_checker=checker or self.OK, full_backup=self._stub_full_backup,
                            prompt=prompt, interactive=interactive)
        return code, out.getvalue(), err.getvalue()

    def _run(self, name, *extra, **kw):
        out = os.path.join(self.tmp.name, name)
        extra = list(extra)
        if "--confirm" in extra and "--confirm-count" not in extra and not kw.pop("bare", False):
            extra += self._typed()
        code, stdout, err = self._cli("player", "--player", "char:%d" % self.player, "--out", out,
                                      "--raw-only", *extra, **kw)
        return self._pdir(out), code, stdout, err

    @staticmethod
    def _pdir(run):
        """The first player's backup directory of a run (the run directory itself when there is none)."""
        import glob
        found = sorted(glob.glob(os.path.join(run, "players", "*")))
        return found[0] if found else run

    def _view(self):
        return plan_view.collect(["char:%d" % self.player], self.OK, raw_only=True)

    def _typed(self):
        """The count and hash an operator reads off the plan summary (only when a player is Active)."""
        entries = [v["entry"] for v in self._view()]
        if not any(e["active"] for e in entries):
            return []
        return ["--confirm-count", str(len(entries)), "--plan-hash", plan_view.plan_hash(entries)]

    COUNT_ALL = ("select table_name, (xpath('/row/c/text()', query_to_xml(format("
                 "'select count(*) as c from dune.%I', table_name), false, true, '')))[1]::text::bigint "
                 "from information_schema.tables where table_schema = 'dune' and table_type = 'BASE TABLE' "
                 "order by 1")

    def test_the_backup_names_the_three_root_tables(self):
        out, m = self._backup("a")
        self.assertEqual([r["table"] for r in m["roots"]],
                         ["actors", "encrypted_player_state", "encrypted_accounts"])
        self.assertEqual(m["deleted_rows"]["encrypted_accounts"], 1)
        self.assertEqual(m["deleted_rows"]["encrypted_player_state"], len(self.roots["characters"]))

    def _active_run(self, name, *extra, **kw):
        out = os.path.join(self.tmp.name, name)
        code, stdout, err = self._cli("player", "--player", "char:%d" % self.player, "--out", out,
                                      "--raw-only", *extra, **kw)
        return out, code, stdout, err

    def test_an_active_player_is_deletable_with_the_typed_count_and_hash(self):
        view = self._view()
        self.assertTrue(view[0]["entry"]["active"])
        before = dict(db.query_rows(self.COUNT_ALL))
        out, code, stdout, err = self._active_run("typed", "--confirm", "delete", *self._typed())
        self.assertEqual(code, 0, err)
        self.assertFalse(self._present())
        self.assertTrue(os.path.exists(os.path.join(out, "plan.txt")))
        restore.restore(self._pdir(out), partition_checker=self.OK)
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)

    def test_an_active_player_without_the_count_wrong_count_or_stale_hash_changes_nothing(self):
        before = dict(db.query_rows(self.COUNT_ALL))
        h = plan_view.plan_hash([v["entry"] for v in self._view()])
        for name, extra, needle in (
                ("nocount", ["--confirm", "delete"], "--confirm-count"),
                ("wrongcount", ["--confirm", "delete", "--confirm-count", "2", "--plan-hash", h], "does not match"),
                ("nohash", ["--confirm", "delete", "--confirm-count", "1"], "--plan-hash"),
                ("stale", ["--confirm", "delete", "--confirm-count", "1", "--plan-hash", "deadbeef"], "changed")):
            out, code, stdout, err = self._active_run(name, *extra)
            self.assertEqual(code, 2, (name, err))
            self.assertIn(needle, err)
            self.assertEqual(self.full_backups, [])
            self.assertFalse(os.path.exists(out))
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)
        self.assertTrue(self._present())

    def test_the_plan_summary_is_the_last_line_and_names_the_active_players(self):
        out, code, stdout, err = self._active_run("only", "--plan-only")
        self.assertEqual(code, 0, err)
        lines = stdout.rstrip("\n").split("\n")
        self.assertTrue(lines[-1].startswith("PLAN SUMMARY: 1 players (1 Active, 0 Deleted)"), lines[-1])
        self.assertIn("1 ACTIVE player(s) will be deleted:", stdout)
        self.assertTrue(self._present())
        self.assertEqual(self.full_backups, [])

    def test_the_interactive_prompt_asks_the_word_then_the_one_count(self):
        asked = []

        def answers(*given):
            it = iter(given)
            return lambda text: (asked.append(text), next(it))[1]
        before = dict(db.query_rows(self.COUNT_ALL))
        for name, given in (("w", ["nope"]), ("c", ["delete", "2"])):
            code, _o, err = self._cli("player", "--player", "char:%d" % self.player, "--out",
                                      os.path.join(self.tmp.name, name), "--raw-only",
                                      prompt=answers(*given), interactive=True)
            self.assertEqual(code, 2, err)
        self.assertEqual(asked[-1], "Type 1 to delete 1 players: ")
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)
        out = os.path.join(self.tmp.name, "yes")
        code, _o, err = self._cli("player", "--player", "char:%d" % self.player, "--out", out,
                                  "--raw-only", prompt=answers("delete", "1"), interactive=True)
        self.assertEqual(code, 0, err)
        self.assertFalse(self._present())
        restore.restore(self._pdir(out), partition_checker=self.OK)

    def test_reserved_identities_are_never_deletable(self):
        for ident in ("ctl:900000201", "ctl:900000301"):
            plan = plan_player.plan_player(ident)
            if not plan["found"]:
                continue
            roots = plan_player.delete_roots(plan, raw_only=True, partition_checker=self.OK)
            self.assertTrue(any("reserved" in b for b in roots["blocks"]), roots["blocks"])
            out = os.path.join(self.tmp.name, "res" + ident[-3:])
            code, so, err = self._cli("player", "--player", ident, "--out", out, "--raw-only",
                                      "--confirm", "delete", "--confirm-count", "1", "--plan-hash", "00000000")
            self.assertEqual(code, 3, err)
            self.assertEqual(self.full_backups, [])
            self.assertIn("reserved", so)

    def test_a_bare_number_is_not_a_player(self):
        out = os.path.join(self.tmp.name, "bare")
        code, _o, err = self._cli("player", "--player", str(self.player), "--out", out, "--raw-only",
                                  "--confirm", "delete")
        self.assertEqual(code, 2, err)
        self.assertIn("char:N", err)
        self.assertEqual(self.full_backups, [])
        self.assertFalse(os.path.exists(out))

    def test_char_and_ctl_forms_resolve_the_same_account(self):
        ctl = self.plan["characters"][0]["controller"]
        a = plan_player.plan_player("char:%d" % self.plan["characters"][0]["character_id"])
        b = plan_player.plan_player("ctl:%d" % ctl)
        self.assertEqual(a["account"], b["account"])
        self.assertFalse(plan_player.plan_player("char:999999999999")["found"])

    def test_a_character_without_a_controller_fails_closed(self):
        with self.assertRaises(plan_player.NoController):
            plan_player._characters_of_account(5, lambda sql: [["7", "", "Active", "Offline", ""]])

    def test_a_stored_vehicle_with_a_roster_goes_with_its_owner(self):
        import unittest.mock as mock
        from delete_tool import online

        def q(sql):
            if "player_pawn_id" in sql:
                return [["100", "101", "102"]]
            if "RedBlink Console" in sql or sql.startswith("select count(*)"):
                return [["0"]]
            if "from dune.actors where id in" in sql:
                return [["100"], ["101"], ["102"]]
            return []
        char = {"character_id": 5, "controller": 100, "state": "Deleted", "online": "Offline",
                "owned": [{"actor": 77, "kind": "vehicle", "name": "", "shared_with": [9]}],
                "stored_vehicles": [{"vehicle": 77, "store": "recovery"}], "backed_up_bases": [],
                "loose_placeables": [], "guilds": [], "party_with_others": 0, "loose_foreign_owner": []}
        plan = {"found": True, "account": 4, "characters": [char]}
        with mock.patch.object(online, "evaluate", lambda cid, chk: {"refusals": [], "notices": []}):
            roots = plan_player.delete_roots(plan, q, raw_only=True, partition_checker=self.OK)
        self.assertEqual(roots["blocks"], [])
        self.assertIn(77, roots["actors"])
        char["owned"][0]["kind"] = "vehicle"
        char["stored_vehicles"] = []
        with mock.patch.object(online, "evaluate", lambda cid, chk: {"refusals": [], "notices": []}):
            roots = plan_player.delete_roots(plan, q, raw_only=True, partition_checker=self.OK)
        self.assertTrue(any("used by other active players" in b for b in roots["blocks"]))

    def test_a_building_holding_foreign_pieces_blocks_a_player_delete(self):
        import unittest.mock as mock
        from delete_tool import online, plan_base

        def q(sql):
            if "player_pawn_id" in sql:
                return [["100", "101", "102"]]
            if "RedBlink Console" in sql or sql.startswith("select count(*)"):
                return [["0"]]
            return [["100"], ["101"], ["102"]] if "from dune.actors where id in" in sql else []
        char = {"character_id": 5, "controller": 100, "state": "Deleted", "online": "Offline",
                "owned": [{"actor": 300, "kind": "base", "name": "", "shared_with": []}],
                "stored_vehicles": [], "backed_up_bases": [], "loose_placeables": [], "guilds": [],
                "party_with_others": 0, "loose_foreign_owner": []}
        plan = {"found": True, "account": 4, "characters": [char]}
        with mock.patch.object(online, "evaluate", lambda cid, chk: {"refusals": [], "notices": []}), \
                mock.patch.object(plan_base, "base_roots", lambda t, query=None: [300, 301]), \
                mock.patch.object(plan_base, "foreign_pieces", lambda t, r, query=None: 2):
            roots = plan_player.delete_roots(plan, q, raw_only=True, partition_checker=self.OK)
        self.assertTrue(any("holds pieces of another owner" in b for b in roots["blocks"]), roots["blocks"])

    def test_a_login_or_undelete_between_snapshot_and_lock_refuses(self):
        import unittest.mock as mock
        from delete_tool import closure
        out, _ = self._backup("race")
        real = closure.read_fks
        cid = self.plan["characters"][0]["character_id"]

        def late(query=None):
            fks = real(query)
            # another session commits a change to the account's character after the snapshot was taken
            self._helper("update dune.encrypted_player_state set online_status = online_status where id = %d" % cid)
            return fks
        progress = {}
        with mock.patch.object(closure, "read_fks", late):
            with self.assertRaises(delete_player.PreflightRefused) as ctx:
                delete_player.delete_player(out, partition_checker=self.OK, progress=progress)
        self.assertIn("changed while the delete was starting", str(ctx.exception))
        self.assertEqual(progress["phase"], "before")
        self.assertTrue(self._present())

    def test_the_stored_orphan_counts_are_readable_and_the_stores_have_no_orphan_actors(self):
        tx = delete_player.DeleteTransaction()
        try:
            got = delete_player._stored_orphans(tx)          # 4th: base_backups already without rows
            self.assertEqual(got[:3], (0, 0, 0))
            self.assertEqual(len(got), 4)
        finally:
            tx.close()

    def test_leftovers_a_raw_delete_does_not_clean_are_announced(self):
        import unittest.mock as mock
        from delete_tool import online

        def q(sql):
            if "from dune.player_respawn_locations" in sql:
                return [["900"], ["901"]]
            if "from dune.placeables where last_placed_by_player_id" in sql:
                return [["950"]]
            if "from dune.dune_exchange_orders" in sql:
                return [["3"]]
            if "from dune.markers" in sql:
                return [["2"]]
            if "player_pawn_id" in sql:
                return [["100", "101", "102"]]
            if "RedBlink Console" in sql:
                return [["0"]]
            return [["100"], ["101"], ["102"]] if "from dune.actors where id in" in sql else []
        char = {"character_id": 5, "controller": 100, "state": "Deleted", "online": "Offline",
                "owned": [], "stored_vehicles": [], "backed_up_bases": [], "loose_placeables": [],
                "guilds": [], "party_with_others": 0, "loose_foreign_owner": []}
        plan = {"found": True, "account": 4, "characters": [char]}
        with mock.patch.object(online, "evaluate", lambda cid, chk: {"refusals": [], "notices": []}):
            roots = plan_player.delete_roots(plan, q, raw_only=True, partition_checker=self.OK)
        text = "\n".join(roots["notices"])
        self.assertIn("2 actor(s) tied to it only by a respawn point", text)
        self.assertIn("1 totem(s) it last placed", text)
        self.assertIn("3 exchange order(s) go", text)
        self.assertEqual(roots["blocks"], [])

    def _delete_and_keep(self, name):
        out, _ = self._backup(name)
        delete_player.delete_player(out, partition_checker=self.OK)
        return out

    def test_a_restore_skips_rows_whose_outside_parent_is_gone(self):
        from delete_tool import closure
        self.player, self.roots, self.plan = self._pick_player(largest=True)
        before = dict(db.query_rows(self.COUNT_ALL))
        out = self._delete_and_keep("skip")
        rows = backup.read_rows(out).get("player_markers", [])
        if not rows:
            self.skipTest("the largest deletable player has no map markers on this copy")
        import json
        fk = [f for f in closure.read_fks() if f[0] == "player_markers" and f[2] == "markers"][0]
        gone = [json.loads(rows[0])[c] for c in fk[1]]
        cond = " and ".join("\"%s\"::text = '%s'" % (pc, g) for pc, g in zip(fk[3], gone))
        self._helper("delete from dune.markers where " + cond)
        notes = []
        counts = restore.restore(out, partition_checker=self.OK, report=notes)
        self.assertTrue(any(l.startswith("skipped") and "player_markers" in l for l in notes), notes)
        self.assertEqual(counts["player_markers"], len(rows) - sum(
            1 for r in rows if [json.loads(r)[c] for c in fk[1]] == gone))
        after = dict(db.query_rows(self.COUNT_ALL))
        self.assertEqual(int(after["markers"]), int(before["markers"]) - 1)
        self.assertEqual(after["encrypted_accounts"], before["encrypted_accounts"])

    def test_a_restore_after_the_player_logged_in_again_says_so_and_changes_nothing(self):
        import json
        out = self._delete_and_keep("relog")
        user = json.loads(backup.read_rows(out)["encrypted_accounts"][0])["user"]
        self._helper("insert into dune.encrypted_accounts (id, \"user\", platform_name) "
                     "values (999999991, '%s', 'Steam')" % user)
        before = dict(db.query_rows(self.COUNT_ALL))
        with self.assertRaises(restore.RestoreError) as ctx:
            restore.restore(out, partition_checker=self.OK)
        self.assertIn("logged in again", str(ctx.exception))
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)
        self._helper("delete from dune.encrypted_accounts where id = 999999991")
        restore.restore(out, partition_checker=self.OK)       # with the new account gone it comes back
        self.assertTrue(self._present())

    def test_a_missing_guild_says_restore_the_guild_first(self):
        class FakeTx:
            def query(self, sql):
                return [["1"]]
        fks = [("guild_members", ["guild_id"], "guilds", ["guild_id"], "c")]
        with self.assertRaises(restore.RestoreError) as ctx:
            restore._check_foreign_keys(FakeTx(), fks, {"guild_members": ["(0,1)"]})
        self.assertIn("restore the guild first", str(ctx.exception))

    def test_grace_times_are_read_as_utc(self):
        cid = self.plan["characters"][0]["character_id"]
        from delete_tool import online
        try:
            for delta, expect in (("+ interval '10 minutes'", True), ("- interval '10 minutes'", False)):
                self._helper("update dune.encrypted_player_state set reconnect_grace_period_end = "
                             "(now() at time zone 'utc') %s where id = %d" % (delta, cid))
                self.assertEqual(online.read_character(cid)["grace_future"], expect, delta)
        finally:
            self._helper("update dune.encrypted_player_state set reconnect_grace_period_end = null "
                         "where id = %d" % cid)

    def test_a_plan_hash_changes_when_what_a_delete_removes_changes(self):
        e = self._view()[0]["entry"]
        other = dict(e, actors_sha="0" * 64)
        self.assertNotEqual(plan_view.plan_hash([e]), plan_view.plan_hash([other]))
        self.assertEqual(plan_view.plan_hash([e]), plan_view.plan_hash([dict(e)]))

    def test_a_150_player_listing_ends_with_the_summary_and_the_prompt_follows(self):
        base = self._view()[0]["entry"]
        entries = []
        for i in range(150):
            e = dict(base, label="steam:%010d" % i, account=1000 + i, active=(i % 4 != 0),
                     characters=[[i, "Active" if i % 4 else "Deleted"]], notices=["synthetic notice"] if i == 3 else [])
            entries.append(e)
        lines = plan_view.render(entries)
        self.assertTrue(lines[-1].startswith("PLAN SUMMARY: 150 players (112 Active, 38 Deleted)"), lines[-1])
        self.assertEqual(sum(1 for l in lines if l.startswith("PLAN SUMMARY")), 1)
        self.assertGreater(len(lines), 150)
        seen = []
        ok, why = plan_view.confirm(entries, None, None, None, True,
                                    lambda text: (seen.append(text), "delete" if len(seen) == 1 else "150")[1])
        self.assertTrue(ok, why)
        self.assertEqual(seen, ["Type delete to continue: ", "Type 150 to delete 150 players: "])
        self.assertFalse(plan_view.confirm(entries, "delete", "149", plan_view.plan_hash(entries), False, None)[0])
        self.assertFalse(plan_view.confirm(entries, "delete", None, plan_view.plan_hash(entries), False, None)[0])
        self.assertTrue(plan_view.confirm(entries, "delete", "150", plan_view.plan_hash(entries), False, None)[0])

    def _deletable(self, n):
        rows = db.query_rows("select id from dune.encrypted_player_state where player_controller_id is not null "
                             "order by id")
        found = {}
        for (cid,) in rows:
            plan = plan_player.plan_player(int(cid))
            roots = plan_player.delete_roots(plan, raw_only=True, partition_checker=self.OK)
            if (not roots["blocks"] and roots["actors"] and not roots["guild_disbands"]
                    and roots["account"] not in found):
                found[roots["account"]] = (int(cid), len(roots["actors"]))
        picked = sorted(found.values(), key=lambda x: x[1])[:n]
        self.assertEqual(len(picked), n, "the scratch copy has too few deletable players")
        return [c for c, _n in picked]

    def _batch_args(self, cids, run, *extra):
        entries = [v["entry"] for v in plan_view.collect(["char:%d" % c for c in cids], self.OK, raw_only=True)]
        flags = ["--confirm", "delete", "--confirm-count", str(len(entries)),
                 "--plan-hash", plan_view.plan_hash(entries)]
        argv = ["player"]
        for c in cids:
            argv += ["--player", "char:%d" % c]
        return argv + ["--out", run, "--raw-only"] + flags + list(extra)

    def test_a_batch_deletes_each_player_in_its_own_transaction_with_one_full_backup(self):
        import json
        cids = self._deletable(2)
        before = dict(db.query_rows(self.COUNT_ALL))
        run = os.path.join(self.tmp.name, "batch")
        code, stdout, err = self._cli(*self._batch_args(cids, run))
        self.assertEqual(code, 0, err)
        self.assertEqual(len(self.full_backups), 1)
        state = json.load(open(os.path.join(run, "run.json")))
        self.assertEqual(state["status"], "done")
        self.assertEqual([p["status"] for p in state["players"]], ["done", "done"])
        self.assertTrue(os.path.exists(os.path.join(run, "plan.txt")))
        dirs = sorted(os.listdir(os.path.join(run, "players")))
        self.assertEqual(len(dirs), 2)
        order = open(os.path.join(run, "RESTORE-ORDER.txt")).read().splitlines()[2:]
        self.assertEqual(order, ["players/" + d for d in reversed(dirs)])
        self.assertNotRegex(stdout + err + open(os.path.join(run, "run.json")).read(), r"7656119[0-9]{10}")
        for d in order:
            restore.restore(os.path.join(run, d), partition_checker=self.OK)
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)

    def test_a_batch_stops_at_the_first_failure_and_leaves_the_rest_untouched(self):
        import json
        import unittest.mock as mock
        cids = self._deletable(3)
        calls = []
        real = delete_player.delete_player

        def second_fails(*a, **k):
            calls.append(1)
            if len(calls) == 2:
                raise delete_player.PreflightRefused("test: the second player cannot be deleted")
            return real(*a, **k)
        run = os.path.join(self.tmp.name, "stop")
        with mock.patch.object(delete_player, "delete_player", second_fails):
            code, stdout, err = self._cli(*self._batch_args(cids, run))
        self.assertEqual(code, 3, err)
        self.assertIn("RUN STOPPED AFTER PARTIAL WORK at player 2 of 3", err)
        self.assertIn("1 player(s) after it were not touched", err)
        state = json.load(open(os.path.join(run, "run.json")))
        self.assertEqual([p["status"] for p in state["players"]], ["done", "failed", "pending"])
        self.assertEqual(state["status"], "stopped")
        self.assertEqual(len(calls), 2)
        for cid, gone in zip(cids, (True, False, False)):
            acct = plan_player.plan_player("char:%d" % cid)
            self.assertEqual(not acct["found"], gone)
        restore.restore(self._pdir(run), partition_checker=self.OK)

    def test_a_players_file_and_a_repeated_account_count_once(self):
        a, b = self._deletable(2)
        path = os.path.join(self.tmp.name, "players.txt")
        with open(path, "w") as f:
            f.write("# two players\nchar:%d\n\nchar:%d  # again\nchar:%d\n" % (a, b, a))
        run = os.path.join(self.tmp.name, "file")
        code, stdout, err = self._cli("player", "--players-file", path, "--out", run, "--raw-only", "--plan-only")
        self.assertEqual(code, 0, err)
        self.assertIn("PLAN SUMMARY: 2 players", stdout.splitlines()[-1])
        with open(path, "w") as f:
            f.write("char:%d\n7656119000000bad\n" % a)
        code, stdout, err = self._cli("player", "--players-file", path, "--out", run, "--raw-only", "--plan-only")
        self.assertEqual(code, 2)
        self.assertIn("line 2 of the players file", err)
        self.assertNotIn("7656119000000bad", err)
        self.assertFalse(os.path.exists(run))

    def test_a_run_directory_that_exists_is_refused(self):
        run = os.path.join(self.tmp.name, "exists")
        os.makedirs(run)
        code, stdout, err = self._cli("player", "--player", "char:%d" % self.player, "--out", run,
                                      "--raw-only", "--confirm", "delete", *self._typed())
        self.assertEqual(code, 3, err)
        self.assertTrue(self._present())
        self.assertEqual(self.full_backups, [])

    def _guild_backup(self, guild, name):
        members = sorted(int(r[0]) for r in db.query_rows(
            "select player_id from dune.guild_members where guild_id = %d" % guild))
        out = os.path.join(self.tmp.name, name)
        with db.Snapshot() as snap:
            backup.write_backup(snap, [], out, "guild %d" % guild,
                                extra={"guild": {"guild": guild, "members": members, "batch": members}},
                                roots=[("guilds", "guild_id", [guild])])
        return out

    def test_a_sole_member_guild_is_disbanded_first_and_a_guild_with_outsiders_blocks_its_leader(self):
        alone = plan_view.collect(["char:105"], self.OK, raw_only=True)[0]["roots"]
        self.assertEqual(alone["guild_disbands"], [16])
        self.assertFalse(any("guild" in b for b in alone["blocks"]), alone["blocks"])
        leader = plan_view.collect(["char:21"], self.OK, raw_only=True)[0]["roots"]
        self.assertTrue(any("leads guild 4" in b and "outside this run" in b for b in leader["blocks"]),
                        leader["blocks"])
        both = plan_view.collect(["char:21", "char:20"], self.OK, raw_only=True)
        self.assertTrue(all(4 in v["roots"]["guild_disbands"] for v in both))
        self.assertFalse(any("leads guild" in b for v in both for b in v["roots"]["blocks"]))

    def test_a_guild_disband_goes_through_the_game_function_and_restores(self):
        from delete_tool import delete_guild
        before = dict(db.query_rows(self.COUNT_ALL))
        out = self._guild_backup(16, "g16")
        delete_guild.delete_guild(out, partition_checker=self.OK)
        self.assertEqual(db.query_rows("select count(*) from dune.guilds where guild_id = 16")[0][0], "0")
        restore.restore(out, partition_checker=self.OK)
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)

    def test_a_changed_game_function_refuses_the_disband(self):
        import unittest.mock as mock
        from delete_tool import delete_guild, functions
        out = self._guild_backup(16, "g16b")
        with mock.patch.object(functions, "read", lambda sigs, query=None: {x: "0" * 64 for x in sigs}):
            with self.assertRaises(delete_guild.PreflightRefused) as ctx:
                delete_guild.delete_guild(out, partition_checker=self.OK)
        self.assertIn("changed since they were reviewed", str(ctx.exception))
        self.assertEqual(db.query_rows("select count(*) from dune.guilds where guild_id = 16")[0][0], "1")

    def test_the_function_pin_covers_the_whole_body_not_its_first_line(self):
        import hashlib
        import json
        from delete_tool import delete_guild, functions
        sig = "dune.disband_guild(bigint)"
        first = db.query_rows("select pg_get_functiondef(to_regprocedure('%s'))" % sig)[0][0]
        pinned = json.load(open(functions.ALLOWLIST_FILE))["functions"][sig]
        self.assertNotEqual(pinned, hashlib.sha256(first.encode("utf-8")).hexdigest())
        functions.check(functions.GUILD_DISBAND)
        out = self._guild_backup(16, "g16d")
        self._helper("alter function %s set application_name = 'tampered'" % sig)    # a body-level change
        try:
            with self.assertRaises(delete_guild.PreflightRefused):
                delete_guild.delete_guild(out, partition_checker=self.OK)
        finally:
            self._helper("alter function %s reset application_name" % sig)
        functions.check(functions.GUILD_DISBAND)
        self.assertEqual(db.query_rows("select count(*) from dune.guilds where guild_id = 16")[0][0], "1")

    def test_a_guild_with_a_member_outside_the_run_is_not_disbanded_by_the_guild_step(self):
        from delete_tool import delete_guild
        out = self._guild_backup(16, "g16e")
        info = json.load(open(os.path.join(out, "manifest.json")))["guild"]
        self.assertEqual(info["batch"], info["members"])
        # the same backup, but the run it belongs to did not include one of the members
        manifest = json.load(open(os.path.join(out, "manifest.json")))
        self._helper("insert into dune.guild_members (guild_id, player_id, role_id) values (16, 15452, 1)")
        try:
            out2 = self._guild_backup(16, "g16f")
            m2 = json.load(open(os.path.join(out2, "manifest.json")))
            self.assertEqual(sorted(m2["guild"]["members"]), [15452, 40328])
            # a manifest whose batch lacks a member (what a run that planned a sole-member guild writes)
            m2["guild"]["batch"] = [40328]
            with self.assertRaises(delete_guild.PreflightRefused) as ctx:
                delete_guild._check_batch(m2["guild"], [15452, 40328])
            self.assertIn("not in the run", str(ctx.exception))
        finally:
            self._helper("delete from dune.guild_members where guild_id = 16 and player_id = 15452")
        self.assertTrue(manifest)

    def test_a_player_who_logged_in_after_the_plan_is_refused_at_their_step(self):
        import unittest.mock as mock
        cid = self.player
        orig = db.query_rows("select last_login_time::text from dune.encrypted_player_state where id = %d" % cid)[0][0]

        def touch(dest):
            self._stub_full_backup(dest)
            self._helper("update dune.encrypted_player_state set last_login_time = now() where id = %d" % cid)
        run = os.path.join(self.tmp.name, "late")
        self.full_backups = []
        args = self._batch_args([cid], run)
        out, err = io.StringIO(), io.StringIO()
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = cli.main(args, partition_checker=self.OK, full_backup=touch)
        finally:
            self._helper("update dune.encrypted_player_state set last_login_time = '%s' where id = %d" % (orig, cid))
        self.assertEqual(code, 3, err.getvalue())
        self.assertIn("differs from the plan that was confirmed", err.getvalue())
        self.assertTrue(self._present())

    def test_an_unknown_outcome_step_is_in_the_restore_guide(self):
        import json
        import unittest.mock as mock
        real = cli._backup_and_delete
        cids = self._deletable(2)

        def says_unknown(*a, **k):
            real(*a, **k)
            return 7
        run = os.path.join(self.tmp.name, "unknown")
        with mock.patch.object(cli, "_backup_and_delete", says_unknown):
            code, stdout, err = self._cli(*self._batch_args(cids, run))
        self.assertEqual(code, 7, err)
        state = json.load(open(os.path.join(run, "run.json")))
        self.assertEqual([p["status"] for p in state["players"]], ["deleted-unverified", "pending"])
        guide = open(os.path.join(run, "RESTORE-ORDER.txt")).read()
        self.assertIn("OUTCOME UNKNOWN", guide)
        self.assertIn("players/001-", guide)
        self.assertIn("RUN STOPPED AFTER PARTIAL WORK", err)
        restore.restore(self._pdir(run), partition_checker=self.OK)

    def test_an_interrupt_between_steps_is_written_down(self):
        import json
        import unittest.mock as mock
        cids = self._deletable(2)
        real = plan_player.plan_player
        calls = []

        def second_step_interrupted(ident, *a, **k):
            calls.append(ident)
            if len(calls) > 4:                      # collect() twice (plan + batch args), step 1, then step 2
                raise KeyboardInterrupt()
            return real(ident, *a, **k)
        run = os.path.join(self.tmp.name, "intr")
        args = self._batch_args(cids, run)
        calls.clear()
        with mock.patch.object(plan_player, "plan_player", second_step_interrupted):
            code, stdout, err = self._cli(*args)
        self.assertEqual(code, 7, err)
        self.assertIn("RUN INTERRUPTED", err)
        state = json.load(open(os.path.join(run, "run.json")))
        self.assertEqual(state["status"], "interrupted")
        self.assertIn("players/001-", open(os.path.join(run, "RESTORE-ORDER.txt")).read())
        restore.restore(self._pdir(run), partition_checker=self.OK)

    def test_a_second_run_in_the_same_parent_is_refused_and_the_run_is_owner_only(self):
        import stat
        from delete_tool import lock
        run = os.path.join(self.tmp.name, "owner")
        lock.acquire(self.tmp.name)
        try:
            code, stdout, err = self._cli(*self._batch_args([self.player], run))
        finally:
            lock.release(self.tmp.name)
        self.assertEqual(code, 3, err)
        self.assertFalse(os.path.exists(run))
        code, stdout, err = self._cli(*self._batch_args([self.player], run))
        self.assertEqual(code, 0, err)
        self.assertEqual(stat.S_IMODE(os.stat(run).st_mode), 0o700)
        for name in ("plan.txt", "run.json", "RESTORE-ORDER.txt"):
            self.assertEqual(stat.S_IMODE(os.stat(os.path.join(run, name)).st_mode), 0o600, name)
        restore.restore(self._pdir(run), partition_checker=self.OK)

    def test_the_hash_is_checked_whenever_given_and_required_for_selectors(self):
        entries = [v["entry"] for v in self._view()]
        h = plan_view.plan_hash(entries)
        stale = "0" * 8 if h != "0" * 8 else "1" * 8
        self.assertFalse(plan_view.confirm(entries, None, None, stale, True, lambda _p: "delete")[0])
        deleted_only = [dict(e, active=False) for e in entries]
        ok, why = plan_view.confirm(deleted_only, "delete", None, None, False, None, require_hash=True)
        self.assertFalse(ok)
        self.assertIn("--plan-hash", why)
        self.assertTrue(plan_view.confirm(deleted_only, "delete", None, None, False, None)[0])

    def test_empty_selector_values_and_a_missing_players_file_are_errors(self):
        run = os.path.join(self.tmp.name, "empty")
        for argv in (("--guild", ""), ("--inactive-since", ""), ("--banned", ""),
                     ("--players-file", "nonexistent-players.txt")):
            code, stdout, err = self._cli("player", *argv, "--out", run, "--raw-only", "--plan-only")
            self.assertEqual(code, 2, (argv, err))
            self.assertNotIn("Traceback", err)

    def test_inactive_since_cuts_at_midnight_utc_whatever_the_session_zone(self):
        from delete_tool import picks
        acct = db.query_rows("select account_id from dune.encrypted_player_state where id = 105")[0][0]
        saved = db.query_rows("select id, last_login_time::text from dune.encrypted_player_state where account_id = %s" % acct)
        first = min(int(r[0]) for r in saved)
        old_tz = os.environ.get("PGTZ")
        try:
            for tz in ("Pacific/Auckland", "America/Los_Angeles", "UTC"):
                os.environ["PGTZ"] = tz
                self._helper("update dune.encrypted_player_state set last_login_time = timestamptz '2020-01-01 03:00+00' "
                             "where account_id = %s" % acct)
                got, _l = picks.inactive_since("2020-01-01")
                self.assertNotIn("char:%d" % first, got, tz)         # 03:00 UTC on the cut-off day is NOT before it
                self._helper("update dune.encrypted_player_state set last_login_time = timestamptz '2019-12-31 23:00+00' "
                             "where account_id = %s" % acct)
                got, _l = picks.inactive_since("2020-01-01")
                self.assertIn("char:%d" % first, got, tz)
        finally:
            if old_tz is None:
                os.environ.pop("PGTZ", None)
            else:
                os.environ["PGTZ"] = old_tz
            for cid, ts in saved:
                self._helper("update dune.encrypted_player_state set last_login_time = %s where id = %s"
                             % ("'%s'" % ts if ts else "null", cid))

    def test_a_guild_restore_over_a_newer_membership_is_refused(self):
        from delete_tool import delete_guild
        out = self._guild_backup(16, "g16g")
        delete_guild.delete_guild(out, partition_checker=self.OK)
        self._helper("insert into dune.guild_members (guild_id, player_id, role_id) values (17, 40328, 1)")
        try:
            with self.assertRaises(restore.RestoreError) as ctx:
                restore.restore(out, partition_checker=self.OK)
            self.assertIn("belong to a guild now", str(ctx.exception))
        finally:
            self._helper("delete from dune.guild_members where guild_id = 17 and player_id = 40328")
        restore.restore(out, partition_checker=self.OK)
        self.assertEqual(db.query_rows("select count(*) from dune.guilds where guild_id = 16")[0][0], "1")

    def test_a_guild_whose_members_changed_since_the_backup_is_not_disbanded(self):
        from delete_tool import delete_guild
        out = self._guild_backup(16, "g16c")
        self._helper("create table public.gm_keep as select * from dune.guild_members where guild_id = 16; "
                     "delete from dune.guild_members where guild_id = 16")
        try:
            with self.assertRaises(delete_guild.PreflightRefused):
                delete_guild.delete_guild(out, partition_checker=self.OK)
        finally:
            self._helper("insert into dune.guild_members select * from public.gm_keep; drop table public.gm_keep")
        self.assertEqual(db.query_rows("select count(*) from dune.guilds where guild_id = 16")[0][0], "1")

    def test_a_run_that_deletes_the_only_members_disbands_their_guilds_first_and_restores_last(self):
        import json
        before = dict(db.query_rows(self.COUNT_ALL))
        run = os.path.join(self.tmp.name, "guildrun")
        entries = [v["entry"] for v in plan_view.collect(["char:105", "char:113"], self.OK, raw_only=True)]
        code, stdout, err = self._cli("player", "--player", "char:105", "--player", "char:113", "--out", run,
                                      "--raw-only", "--confirm", "delete", "--confirm-count", "2",
                                      "--plan-hash", plan_view.plan_hash(entries))
        self.assertEqual(code, 0, err)
        self.assertTrue(any(l.startswith("PLAN SUMMARY") and "2 guilds disbanded" in l for l in stdout.splitlines()))
        state = json.load(open(os.path.join(run, "run.json")))
        self.assertEqual([g["status"] for g in state["guilds"]], ["done", "done"])
        order = open(os.path.join(run, "RESTORE-ORDER.txt")).read().splitlines()[2:]
        self.assertEqual([d.split("/")[0] for d in order], ["players", "players", "guilds", "guilds"])
        for d in order:
            restore.restore(os.path.join(run, d), partition_checker=self.OK)
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)

    def test_selection_by_guild_by_inactivity_and_by_ban_list(self):
        import json
        from delete_tool import picks
        ids, lines = picks.by_guild(["4"])
        self.assertEqual(len(ids), 2, lines)
        with self.assertRaises(ValueError):
            picks.by_guild(["999999"])
        later, lines = picks.inactive_since("2999-01-01")
        self.assertGreater(len(later), 5)
        self.assertIn("excluded", lines[0])
        none, lines = picks.inactive_since("1970-01-01")
        self.assertEqual(none, [])
        self.assertGreaterEqual(int(lines[0].split(";")[1].split()[0]), 1)
        with self.assertRaises(ValueError):
            picks.inactive_since("yesterday")
        user = db.query_rows("select \"user\" from dune.encrypted_accounts a where "
                             "coalesce(platform_name, '') <> 'RedBlink Console' order by id limit 1")[0][0]
        path = os.path.join(self.tmp.name, "bans.json")
        with open(path, "w") as f:
            json.dump({"schemaVersion": 1, "bans": {user.upper(): {"flsId": user.upper(), "reason": "x"}}}, f)
        got, lines = picks.banned(path)
        self.assertEqual(len(got), 1)
        self.assertNotIn(user, " ".join(lines))
        for bad, word in ((os.path.join(self.tmp.name, "missing.json"), "does not exist"), (None, "cannot be read")):
            if bad is None:
                bad = os.path.join(self.tmp.name, "bad.json")
                open(bad, "w").write("{not json")
            with self.assertRaises(ValueError) as ctx:
                picks.banned(bad)
            self.assertIn(word, str(ctx.exception))
            self.assertNotIn(user, str(ctx.exception))

    def test_the_cli_lists_a_guild_selection_and_the_summary_repeats_it(self):
        run = os.path.join(self.tmp.name, "sel")
        code, stdout, err = self._cli("player", "--guild", "16", "--out", run, "--raw-only", "--plan-only")
        self.assertEqual(code, 0, err)
        self.assertIn("SELECTION guild 16: 1 player(s)", stdout)
        last = stdout.rstrip("\n").split("\n")[-1]
        self.assertTrue(last.startswith("PLAN SUMMARY: 1 players") and "guild 16: 1 player(s)" in last, last)
        self.assertFalse(os.path.exists(run))

    def test_without_the_word_nothing_happens(self):
        out, code, _, err = self._run("n1")
        self.assertEqual(code, 2, err)
        self.assertTrue(self._present())

    def test_cli_deletes_everything_of_the_player_and_restore_brings_it_back(self):
        before = dict(db.query_rows(self.COUNT_ALL))
        out, code, stdout, err = self._run("p1", "--confirm", "delete")
        self.assertEqual(code, 0, err)
        self.assertFalse(self._present())
        self.assertEqual(len(self.full_backups), 1)
        self.assertNotRegex(stdout + err, r"7656119[0-9]{10}")      # a SteamID only ever as steam:<hash>
        rows = backup.read_rows(out)
        self.assertGreater(len(rows["actors"]), 0)
        restore.restore(out, partition_checker=self.OK)
        self.assertTrue(self._present())
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)

    def test_the_player_with_the_most_things_deletes_and_restores_too(self):
        self.player, self.roots, self.plan = self._pick_player(largest=True)
        kinds = self.roots["kinds"]
        before = dict(db.query_rows(self.COUNT_ALL))
        out, code, stdout, err = self._run("big", "--confirm", "delete")
        self.assertEqual(code, 0, err)
        self.assertFalse(self._present())
        restore.restore(out, partition_checker=self.OK)
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)
        self.assertIn("character actors", kinds)

    def test_an_account_with_only_soft_deleted_characters_deletes_with_a_notice_for_a_stale_online_flag(self):
        rows = db.query_rows(
            "select s.id from dune.encrypted_player_state s where s.character_state::text = 'Deleted' "
            "and s.online_status::text = 'Online' and s.player_controller_id is not null "
            "and not exists (select 1 from dune.encrypted_player_state a where a.account_id = s.account_id "
            "and a.character_state::text = 'Active') order by s.id")
        picked = None
        for (cid,) in rows[:40]:
            plan = plan_player.plan_player(int(cid))
            roots = plan_player.delete_roots(plan, raw_only=True, partition_checker=self.OK)
            if not roots["blocks"]:
                picked = (int(cid), roots, plan)
                break
        if picked is None:
            self.skipTest("the scratch copy has no such account without a block")
        self.player, self.roots, self.plan = picked
        self.assertTrue(any("stale" in n for n in self.roots["notices"]), self.roots["notices"])
        before = dict(db.query_rows(self.COUNT_ALL))
        out, code, stdout, err = self._run("soft", "--confirm", "delete")
        self.assertEqual(code, 0, err)
        self.assertIn("NOTICE", stdout)
        self.assertFalse(self._present())
        restore.restore(out, partition_checker=self.OK)
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)

    def test_a_running_partition_deletes_nothing(self):
        before = dict(db.query_rows(self.COUNT_ALL))
        up = lambda ids: (False, [(i, "running", "test") for i in ids])
        out, code, _, err = self._run("p2", "--confirm", "delete", checker=up)
        self.assertEqual(code, 3, err)
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)
        self.assertEqual(self.full_backups, [])

    def test_a_base_delete_refuses_a_player_backup_and_the_other_way_round(self):
        out, _ = self._backup("x")
        with self.assertRaises(delete_base.BackupInvalid):
            delete_base.delete_base(out, partition_checker=self.OK)
        self.assertTrue(self._present())

    def test_a_player_delete_refuses_a_backup_that_was_not_taken_for_a_player(self):
        out = os.path.join(self.tmp.name, "b")
        with db.Snapshot() as snap:
            backup.write_backup(snap, self.roots["actors"], out, "test")
        with self.assertRaises(delete_player.BackupInvalid):
            delete_player.delete_player(out, partition_checker=self.OK)
        self.assertTrue(self._present())

    def test_the_plan_changing_under_the_account_lock_refuses(self):
        import unittest.mock as mock
        out, _ = self._backup("c")
        real = plan_player.delete_roots
        def other(*a, **k):
            r = real(*a, **k)
            r["actors"] = r["actors"][:-1]
            return r
        with mock.patch.object(plan_player, "delete_roots", other):
            with self.assertRaises(delete_player.PreflightRefused):
                delete_player.delete_player(out, partition_checker=self.OK)
        self.assertTrue(self._present())

    def test_a_sweep_that_finds_something_rolls_everything_back(self):
        import unittest.mock as mock
        before = dict(db.query_rows(self.COUNT_ALL))
        out, _ = self._backup("d")
        with mock.patch.object(plan_player, "sweep", return_value=["1 actors"]):
            with self.assertRaises(delete_player.DeleteError):
                delete_player.delete_player(out, partition_checker=self.OK)
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)

    def test_a_character_that_comes_back_online_blocks_the_delete(self):
        before = dict(db.query_rows(self.COUNT_ALL))
        out, _ = self._backup("e")
        cid = self.player          # the Active character (a Deleted one with a stale Online is allowed)
        self._helper("update dune.encrypted_player_state set online_status = 'Online' where id = %d" % cid)
        try:
            with self.assertRaises(delete_player.PreflightRefused) as ctx:
                delete_player.delete_player(out, partition_checker=self.OK)
            self.assertIn("not deletable", str(ctx.exception))
        finally:
            self._helper("update dune.encrypted_player_state set online_status = 'Offline' where id = %d" % cid)
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)

    def test_an_account_row_locked_by_another_session_refuses_at_the_lock_timeout(self):
        import subprocess as sp
        import time
        holder = sp.Popen(shlex.split(WRITE) + ["-X", "-At", "-c",
                          "begin; select 1 from dune.encrypted_accounts where id = %d for update; "
                          "select pg_sleep(60)" % self.roots["account"]],
                          stdout=sp.DEVNULL, stderr=sp.DEVNULL, stdin=sp.DEVNULL, env=_helper_env())
        try:
            time.sleep(1.5)
            started = time.time()
            out, code, _, err = self._run("f", "--confirm", "delete")
            self.assertEqual(code, 3, err)
            self.assertLess(time.time() - started, 45)
            self.assertTrue(self._present())
        finally:
            holder.kill()
            holder.wait()
            self._helper("select pg_terminate_backend(pid) from pg_stat_activity where query like "
                         "'begin; select 1 from dune.encrypted_accounts%' and pid <> pg_backend_pid()")

    # ---- slice 5: a shared base goes to the Server identity (spec 4.6.1) ----

    def _shared_base(self):
        """Give another Active player rank 2 on a standing base of a deletable player; point the test at that
        player. Returns {"actor", "owner", "other", "map"}; the caller removes the extra row in `finally`."""
        server = self._helper("select player_controller_id from dune.encrypted_player_state "
                              "where account_id = 9000002 and player_controller_id = 900000201").strip()
        if not server:
            self.skipTest("this copy has no Server identity")
        rows = db.query_rows(
            "select r.player_id, r.permission_actor_id, coalesce(mn.map_name_id, 0) from dune.permission_actor_rank r "
            "join dune.placeables p on p.id = r.permission_actor_id and p.building_type ilike '%Totem%' "
            "join dune.permission_actor pa on pa.actor_id = r.permission_actor_id "
            "join dune.actors a on a.id = r.permission_actor_id "
            "left join dune.map_names mn on mn.map_name = a.map "
            "join dune.encrypted_player_state s on s.player_controller_id = r.player_id "
            "where r.rank = 1 and s.character_state::text = 'Active' and mn.map_name_id is not null "
            "order by r.permission_actor_id limit 60")
        others = [int(r[0]) for r in db.query_rows(
            "select player_controller_id from dune.encrypted_player_state where character_state::text = 'Active' "
            "and player_controller_id not in (900000101, 900000201, 900000301) order by id limit 40")]
        for owner, actor, map_id in rows:
            owner, actor = int(owner), int(actor)
            other = next((o for o in others if o != owner and not db.query_rows(
                "select 1 from dune.permission_actor_rank where permission_actor_id = %d and player_id = %d"
                % (actor, o))), None)
            if other is None:
                continue
            self._helper("set search_path to dune, public; select dune.permission_set_player_rank(%d, %d, 2::smallint, '%s')" % (actor, other, map_id))
            cid = int(db.query_rows("select id from dune.encrypted_player_state where player_controller_id = %d"
                                    % owner)[0][0])
            plan = plan_player.plan_player(cid)
            roots = plan_player.delete_roots(plan, raw_only=True, partition_checker=self.OK)
            if roots["blocks"] or not roots["handovers"] or roots["guild_disbands"]:
                self._helper("set search_path to dune, public; select dune.permission_remove_player_rank(%d, %d)" % (actor, other))
                continue
            self.player, self.roots, self.plan = cid, roots, plan
            return {"actor": actor, "owner": owner, "other": other, "map": int(map_id)}
        self.skipTest("this copy has no deletable player with a standing base")

    def _roster(self, actor):
        return [(int(p), int(r)) for p, r in db.query_rows(
            "select player_id, rank from dune.permission_actor_rank where permission_actor_id = %d order by player_id"
            % actor)]

    def test_a_shared_base_stays_with_the_server_as_owner_and_a_restore_puts_the_roster_back(self):
        fx = self._shared_base()
        actor, owner, other = fx["actor"], fx["owner"], fx["other"]
        server = 900000201
        try:
            before = self._roster(actor)
            self.assertIn((owner, 1), before)
            self.assertIn((other, 2), before)
            self.assertNotIn(actor, self.roots["actors"])
            out, code, stdout, err = self._run("sh1", "--confirm", "delete")
            self.assertEqual(code, 0, err)
            self.assertIn("TO SERVER", stdout)
            self.assertFalse(self._present())
            self.assertEqual(int(db.query_rows("select count(*) from dune.actors where id = %d" % actor)[0][0]), 1)
            after = self._roster(actor)
            self.assertEqual([p for p, r in after if r == 1], [server])
            self.assertIn((other, 2), after)                      # every other player's rank is unchanged
            self.assertNotIn(owner, [p for p, r in after])        # the deleted player has no row left
            with open(os.path.join(out, "manifest.json"), encoding="utf-8") as mf:
                manifest = json.load(mf)
            self.assertIn(actor, [h["actor"] for h in manifest["player"]["handovers"]])
            self.assertNotIn(actor, {int(json.loads(r)["id"]) for r in backup.read_rows(out)["actors"]})
            notes = []
            restore.restore(out, partition_checker=self.OK, report=notes)
            self.assertTrue(self._present())
            self.assertEqual(self._roster(actor), before)
            self.assertTrue(any("former owner back at rank 1" in n for n in notes), notes)
        finally:
            self._helper("set search_path to dune, public; select dune.permission_remove_player_rank(%d, %d)" % (actor, other))

    def test_a_server_row_that_existed_before_is_restored_to_its_rank(self):
        fx = self._shared_base()
        actor, owner, other = fx["actor"], fx["owner"], fx["other"]
        server = 900000201
        self._helper("set search_path to dune, public; select dune.permission_set_player_rank(%d, %d, 3::smallint, '%d')" % (actor, server, fx["map"]))
        try:
            plan = plan_player.plan_player(self.player)
            roots = plan_player.delete_roots(plan, raw_only=True, partition_checker=self.OK)
            self.assertEqual(roots["handovers"][0]["server_rank"], 3)
            self.roots, self.plan = roots, plan
            before = self._roster(actor)
            out, code, _, err = self._run("sh2", "--confirm", "delete")
            self.assertEqual(code, 0, err)
            self.assertEqual([p for p, r in self._roster(actor) if r == 1], [server])
            restore.restore(out, partition_checker=self.OK)
            self.assertEqual(self._roster(actor), before)
        finally:
            self._helper("set search_path to dune, public; select dune.permission_remove_player_rank(%d, %d); "
                         "select dune.permission_remove_player_rank(%d, %d)" % (actor, other, actor, server))

    def test_a_roster_that_changed_after_the_backup_refuses_the_delete_and_changes_nothing(self):
        fx = self._shared_base()
        actor, other = fx["actor"], fx["other"]
        try:
            out, _ = self._backup("sh3")
            third = next(int(r[0]) for r in db.query_rows(
                "select player_controller_id from dune.encrypted_player_state where character_state::text = 'Active' "
                "and player_controller_id not in (%d, %d, 900000101, 900000201, 900000301) order by id limit 1"
                % (fx["owner"], other)))
            self._helper("set search_path to dune, public; select dune.permission_set_player_rank(%d, %d, 2::smallint, '%d')" % (actor, third, fx["map"]))
            before = dict(db.query_rows(self.COUNT_ALL))
            with self.assertRaises(delete_player.PreflightRefused):
                delete_player.delete_player(out, partition_checker=self.OK)
            self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)
            self.assertTrue(self._present())
        finally:
            self._helper("set search_path to dune, public; select dune.permission_remove_player_rank(%d, %d); "
                         "select dune.permission_remove_player_rank(%d, %d)" % (actor, other, actor, third))

    def test_a_restore_refuses_a_base_that_was_handed_on_since(self):
        fx = self._shared_base()
        actor, other = fx["actor"], fx["other"]
        try:
            out, code, _, err = self._run("sh4", "--confirm", "delete")
            self.assertEqual(code, 0, err)
            # the operator handed the base to the other player in the meantime
            self._helper("set search_path to dune, public; select dune.permission_set_player_rank(%d, 900000201, 2::smallint, '%d'); "
                         "select dune.permission_set_player_rank(%d, %d, 1::smallint, '%d')"
                         % (actor, fx["map"], actor, other, fx["map"]))
            with self.assertRaises(restore.RestoreError) as cm:
                restore.restore(out, partition_checker=self.OK)
            self.assertIn("not as the hand-over left it", str(cm.exception))
            self.assertFalse(self._present())                       # the whole restore rolled back
        finally:
            self._helper("set search_path to dune, public; select dune.permission_remove_player_rank(%d, %d); "
                         "select dune.permission_remove_player_rank(%d, 900000201)" % (actor, other, actor))

    def test_a_shared_base_without_a_server_identity_blocks_the_player(self):
        fx = self._shared_base()
        actor, other = fx["actor"], fx["other"]
        import unittest.mock as mock
        from delete_tool import handover
        try:
            with mock.patch.object(handover, "server_identity", lambda q=None: (None, "this database has no Server identity")):
                plan = plan_player.plan_player(self.player)
                roots = plan_player.delete_roots(plan, raw_only=True, partition_checker=self.OK)
            self.assertTrue(any("no Server identity" in b for b in roots["blocks"]), roots["blocks"])
            self.assertEqual(roots["handovers"], [])
        finally:
            self._helper("set search_path to dune, public; select dune.permission_remove_player_rank(%d, %d)" % (actor, other))

    def test_a_roster_edit_committed_after_the_snapshot_is_found_under_the_lock(self):
        from delete_tool import handover
        from delete_tool.delete_base import DeleteTransaction
        fx = self._shared_base()
        actor, other = fx["actor"], fx["other"]
        third = next(int(r[0]) for r in db.query_rows(
            "select player_controller_id from dune.encrypted_player_state where character_state::text = 'Active' "
            "and player_controller_id not in (%d, %d, 900000101, 900000201, 900000301) order by id limit 1"
            % (fx["owner"], other)))
        tx = DeleteTransaction()
        try:
            tx.query("select count(*) from dune.permission_actor_rank")          # the snapshot is taken here
            self._helper("set search_path to dune, public; select dune.permission_set_player_rank(%d, %d, 2::smallint, '%d')"
                         % (actor, third, fx["map"]))                             # a Console edit commits
            self.assertNotIn(third, [p for p, r in handover.read_roster(actor, tx.query)])
            with self.assertRaises(handover.HandoverError):
                handover.apply(tx, self.roots["handovers"])
            self.assertEqual([p for p, r in self._roster(actor) if r == 1], [fx["owner"]])
        finally:
            tx.close()
            self._helper("set search_path to dune, public; select dune.permission_remove_player_rank(%d, %d); "
                         "select dune.permission_remove_player_rank(%d, %d)" % (actor, other, actor, third))

    def test_a_restore_after_the_shared_base_was_removed_still_restores_the_player(self):
        fx = self._shared_base()
        actor, other = fx["actor"], fx["other"]
        self._helper("create table public.pa_keep as select * from dune.permission_actor where actor_id = %d; "
                     "create table public.par_keep as select * from dune.permission_actor_rank "
                     "where permission_actor_id = %d" % (actor, actor))
        try:
            out, code, _, err = self._run("sh5", "--confirm", "delete")
            self.assertEqual(code, 0, err)
            self._helper("delete from dune.permission_actor where actor_id = %d" % actor)   # the base is removed
            notes = []
            restore.restore(out, partition_checker=self.OK, report=notes)
            self.assertTrue(self._present())
            self.assertEqual(self._roster(actor), [])
            self.assertTrue(any("nothing to put back" in n or "row(s) of" in n for n in notes), notes)
        finally:
            self._helper("insert into dune.permission_actor select * from public.pa_keep; "
                         "insert into dune.permission_actor_rank select * from public.par_keep "
                         "on conflict do nothing; drop table public.pa_keep; drop table public.par_keep; "
                         "set search_path to dune, public; select dune.permission_remove_player_rank(%d, %d); "
                         "select dune.permission_remove_player_rank(%d, 900000201)" % (actor, other, actor))

    def test_the_partition_of_a_handed_over_base_must_be_down_for_the_delete_and_the_restore(self):
        fx = self._shared_base()
        actor, other = fx["actor"], fx["other"]
        row = db.query_rows("select coalesce(partition_id::text, 'null') from dune.actors where id = %d" % actor)[0][0]
        # Move the base to a partition none of the player's own actors is on, so only a check that
        # includes the surviving base can notice it.
        own = restore.partitions_of_roots(self.roots["actors"])
        free = db.query_rows("select partition_id from dune.world_partition where partition_id not in (%s) "
                             "order by partition_id limit 1" % ",".join(str(i) for i in sorted(own) or [0]))
        if not free:
            self.skipTest("every partition of this copy holds an actor of the player")
        pid = int(free[0][0])
        self._helper("update dune.actors set partition_id = %d where id = %d" % (pid, actor))
        seen = []

        def checker(ids):
            seen.append(set(ids))
            bad = [(p, "running", "test") for p in ids if p == pid]
            return (False, bad) if bad else (True, [(p, "down", "test") for p in ids])
        try:
            self.assertNotIn(pid, restore.partitions_of_roots(self.roots["actors"]))
            out, _ = self._backup("sh6")
            before = dict(db.query_rows(self.COUNT_ALL))
            with self.assertRaises(delete_player.PreflightRefused) as cm:
                delete_player.delete_player(out, partition_checker=checker)
            self.assertIn("partition %d" % pid, str(cm.exception))
            self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)       # nothing changed
            delete_player.delete_player(out, partition_checker=self.OK)
            with self.assertRaises(restore.RestoreError) as cm:
                restore.restore(out, partition_checker=checker)
            self.assertIn("partition %d" % pid, str(cm.exception))
            self.assertFalse(self._present())
            restore.restore(out, partition_checker=self.OK)
        finally:
            self._helper("update dune.actors set partition_id = %s where id = %d" % (row, actor))
            self._helper("set search_path to dune, public; select dune.permission_remove_player_rank(%d, %d); "
                         "select dune.permission_remove_player_rank(%d, 900000201)" % (actor, other, actor))

if __name__ == "__main__":
    unittest.main()

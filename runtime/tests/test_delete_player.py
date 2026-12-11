"""Tests for deleting a player (slice 4). Throw-away database copy only: its name must start dune_w.

  DUNE_DELETE_PSQL        read connection (any copy)        e.g. "psql -h SOCK -U postgres -d dune_w1"
  DUNE_DELETE_WRITE_PSQL  write connection to dune_w*       (same string is fine)
"""

import contextlib
import io
import os
import shlex
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))

os.environ["DUNE_DELETE_TEST"] = "1"
from delete_tool import __main__ as cli   # noqa: E402
from delete_tool import backup, db, delete_base, delete_player, plan_player, restore   # noqa: E402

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
        self.soft = False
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
            roots = plan_player.delete_roots(plan, raw_only=True, partition_checker=self.OK, include_active=True)
            if roots["blocks"] or not roots["actors"]:
                continue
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
        return {"account": self.roots["account"], "characters": sorted(self.roots["characters"]),
                "controllers": sorted(c["controller"] for c in self.plan["characters"]),
                "include_active": True}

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

    def _cli(self, *argv, checker=None):
        out, err = io.StringIO(), io.StringIO()
        self.full_backups = []
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(list(argv), partition_checker=checker or self.OK, full_backup=self._stub_full_backup)
        return code, out.getvalue(), err.getvalue()

    def _run(self, name, *extra, **kw):
        out = os.path.join(self.tmp.name, name)
        flags = [] if self.soft else ["--include-active"]
        code, stdout, err = self._cli("player", "--player", str(self.player), "--out", out,
                                      "--raw-only", *flags, *extra, **kw)
        return out, code, stdout, err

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

    def test_an_active_player_is_refused_unless_include_active_is_named(self):
        before = dict(db.query_rows(self.COUNT_ALL))
        out = os.path.join(self.tmp.name, "act")
        code, stdout, err = self._cli("player", "--player", str(self.player), "--out", out,
                                      "--raw-only", "--confirm", "delete")
        self.assertEqual(code, 3, err)
        self.assertIn("is Active", err)
        self.assertIn("--include-active", err)
        self.assertEqual(self.full_backups, [])
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)

    def test_the_delete_itself_re_checks_the_active_rule_under_the_lock(self):
        import unittest.mock as mock
        out, _ = self._backup("act2")           # the backup says include_active; the plan under the lock does not
        real = plan_player.delete_roots
        def strict(plan, query=None, raw_only=False, partition_checker=None, include_active=False):
            return real(plan, query, raw_only, partition_checker, include_active=False)
        with mock.patch.object(plan_player, "delete_roots", strict):
            with self.assertRaises(delete_player.PreflightRefused):
                delete_player.delete_player(out, partition_checker=self.OK)
        self.assertTrue(self._present())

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
        self.assertNotIn("steam:", stdout + err)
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
        self.soft = True              # no --include-active: every character of the account is Deleted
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
        cid = self.roots["characters"][0]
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


if __name__ == "__main__":
    unittest.main()

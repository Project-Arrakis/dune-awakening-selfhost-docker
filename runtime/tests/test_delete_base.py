"""Tests for deleting a base (slice 3). Throw-away database copy only: its name must start dune_w.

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

from delete_tool import __main__ as cli   # noqa: E402
from delete_tool import backup, closure, db, delete_base, plan_base, restore, triggers   # noqa: E402

os.environ["DUNE_DELETE_TEST"] = "1"     # the CLI refuses a stray DUNE_DELETE_PSQL unless this is set


def _require_throw_away_database(case):
    """Before anything can write: the connection the code under test will use must reach a database
    whose name starts with dune_w. With DUNE_DELETE_TRANSPORT_TEST set the code uses the repository's
    own transport, which on a real host reaches the real database."""
    name = db.query_rows("select current_database()")[0][0]
    if not name.startswith("dune_w"):
        raise AssertionError("refusing to run write tests: the connection reaches database %r, not a dune_w* copy" % name)


def _helper_env():
    """Environment for the test helpers that run psql directly: without the hostile PGOPTIONS that the
    transport runs put in the environment for the code under test."""
    env = os.environ.copy()
    env.pop("PGOPTIONS", None)
    return env


WRITE = os.environ.get("DUNE_DELETE_WRITE_PSQL", "")


class ThrowAwayGuard(unittest.TestCase):
    def test_a_connection_to_the_real_database_stops_the_write_tests(self):
        import unittest.mock as mock
        with mock.patch.object(db, "query_rows", return_value=[["dune"]]):
            with self.assertRaises(AssertionError):
                _require_throw_away_database(self)
        with mock.patch.object(db, "query_rows", return_value=[["dune_w7"]]):
            _require_throw_away_database(self)


@unittest.skipUnless(WRITE and " dune_w" in WRITE,
                     "needs DUNE_DELETE_WRITE_PSQL pointing at a throw-away copy named dune_w*")
class DeleteBaseOnThrowAwayCopy(unittest.TestCase):
    OK = staticmethod(lambda ids: (True, [(i, "down", "test") for i in ids]))

    def setUp(self):
        self._saved = os.environ.get("DUNE_DELETE_PSQL")
        if os.environ.get("DUNE_DELETE_TRANSPORT_TEST"):
            os.environ.pop("DUNE_DELETE_PSQL", None)      # use the repository's real tcp / exec transport
        else:
            os.environ["DUNE_DELETE_PSQL"] = WRITE
        _require_throw_away_database(self)
        self.tmp = tempfile.TemporaryDirectory()
        self.totem = int(db.query_rows(
            "select t.id from dune.placeables t join dune.actors a on a.id = t.id "
            "join dune.actor_fgl_entities e on e.actor_id = t.id and e.slot_name = 'Actor' "
            "join dune.building_instances bi on bi.owner_entity_id = e.entity_id "
            "where t.building_type ilike '%Totem%' and a.partition_id is not null "
            "group by t.id order by count(*) desc limit 1")[0][0])
        self.roots = plan_base.base_roots(self.totem)

    def tearDown(self):
        if self._saved is None:
            os.environ.pop("DUNE_DELETE_PSQL", None)
        else:
            os.environ["DUNE_DELETE_PSQL"] = self._saved
        self.tmp.cleanup()

    def _backup(self, name):
        out = os.path.join(self.tmp.name, name)
        with db.Snapshot() as snap:
            return out, backup.write_backup(snap, self.roots, out, "test")

    def _totals(self):
        return [int(db.query_rows("select count(*) from dune.%s" % t)[0][0])
                for t in ("actors", "placeables", "building_instances", "items", "inventories",
                          "permission_actor_rank", "actor_fgl_entities", "fgl_entities")]

    def test_delete_removes_exactly_the_backed_up_rows(self):
        out, m = self._backup("a")
        before = self._totals()
        counts = delete_base.delete_base(out, partition_checker=self.OK)
        self.assertEqual(counts, m["deleted_rows"])
        after = self._totals()
        d = m["deleted_rows"]
        expect = [d["actors"], d["placeables"], d["building_instances"], d["items"], d["inventories"],
                  d.get("permission_actor_rank", 0), d["actor_fgl_entities"], d["fgl_entities"]]
        self.assertEqual([b - a for b, a in zip(before, after)], expect)
        self.assertIsNone(plan_base.resolve_totem(self.totem))

    def test_delete_then_restore_gives_identical_rows(self):
        out, m = self._backup("a")
        delete_base.delete_base(out, partition_checker=self.OK)
        restore.restore(out, partition_checker=self.OK)
        _, m2 = self._backup("b")
        self.assertEqual(m["rows_sha256"], m2["rows_sha256"])

    def test_running_partition_deletes_nothing(self):
        out, _ = self._backup("a")
        before = self._totals()
        busy = lambda ids: (False, [(i, "running", "up") for i in ids])
        with self.assertRaises(delete_base.PreflightRefused):
            delete_base.delete_base(out, partition_checker=busy)
        self.assertEqual(self._totals(), before)

    def test_server_up_before_commit_rolls_the_delete_back(self):
        out, _ = self._backup("a")
        before = self._totals()
        calls = []
        def flips(ids):
            calls.append(1)
            return (True, []) if len(calls) == 1 else (False, [(i, "running", "came up") for i in ids])
        with self.assertRaises(restore.RestoreError):
            delete_base.delete_base(out, partition_checker=flips)
        self.assertEqual(len(calls), 2)
        self.assertEqual(self._totals(), before)

    def test_base_changed_since_the_backup_is_refused(self):
        out, _ = self._backup("a")
        sql = ("delete from dune.items where inventory_id in (select i.id from dune.inventories i "
               "where i.actor_id in (%s)) and id in (select id from dune.items where inventory_id in "
               "(select i.id from dune.inventories i where i.actor_id in (%s)) limit 1)"
               % (",".join(map(str, self.roots)), ",".join(map(str, self.roots))))
        done = subprocess.run(shlex.split(WRITE) + ["-X", "-v", "ON_ERROR_STOP=1", "-c", sql],
                              capture_output=True, text=True, stdin=subprocess.DEVNULL, env=_helper_env())
        self.assertEqual(done.returncode, 0, done.stderr[:200])
        with self.assertRaises(delete_base.DeleteError):
            delete_base.delete_base(out, partition_checker=self.OK)

    def test_tampered_backup_blocks_the_delete(self):
        out, _ = self._backup("a")
        with open(os.path.join(out, "rows.jsonl"), "ab") as fh:
            fh.write(b"\n")
        before = self._totals()
        with self.assertRaises(delete_base.DeleteError):
            delete_base.delete_base(out, partition_checker=self.OK)
        self.assertEqual(self._totals(), before)


    def _stub_full_backup(self, dest):
        os.makedirs(dest)
        with open(os.path.join(dest, "full.dump"), "w") as f:
            f.write("stub")
        self.full_backups.append(dest)

    def _cli(self, *argv, checker=None, full_backup=None):
        out, err = io.StringIO(), io.StringIO()
        self.full_backups = getattr(self, "full_backups", [])
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(list(argv), partition_checker=checker or self.OK,
                            full_backup=full_backup or self._stub_full_backup)
        return code, out.getvalue(), err.getvalue()

    def _present(self):
        return plan_base.resolve_totem(str(self.totem)) is not None

    def test_cli_without_the_confirmation_word_changes_nothing(self):
        out = os.path.join(self.tmp.name, "cli0")
        code, _, err = self._cli("base", "--base", str(self.totem), "--out", out)
        self.assertEqual(code, 2)
        self.assertTrue(self._present())
        self.assertFalse(os.path.exists(out))

    def test_cli_refuses_a_base_that_was_picked_up(self):
        picked = [t for t in (int(r[0]) for r in db.query_rows(
            "select id from dune.placeables where building_type ilike '%Totem%' order by id"))
            if plan_base.plan_base(t)["backed_up"]]
        self.assertTrue(picked, "the scratch copy has no picked-up base to test with")
        out = os.path.join(self.tmp.name, "cliB")
        code, _, err = self._cli("base", "--base", str(picked[0]), "--out", out, "--confirm", "delete")
        self.assertEqual(code, 3, err)
        self.assertIn("picked up", err)
        self.assertIsNotNone(plan_base.resolve_totem(str(picked[0])))
        self.assertFalse(os.path.exists(out))

    def test_cli_unknown_base_is_a_preflight_failure(self):
        code, _, _ = self._cli("base", "--base", "999999999999", "--out",
                               os.path.join(self.tmp.name, "cli1"), "--confirm", "delete")
        self.assertEqual(code, 3)

    def test_cli_running_partition_refuses_with_exit_3_and_keeps_the_base(self):
        up = lambda ids: (False, [(i, "running", "test") for i in ids])
        out = os.path.join(self.tmp.name, "cli2")
        code, _, err = self._cli("base", "--base", str(self.totem), "--out", out, "--confirm", "delete", checker=up)
        self.assertEqual(code, 3, err)
        self.assertTrue(self._present())

    def test_cli_deletes_verifies_and_the_backup_restores(self):
        out = os.path.join(self.tmp.name, "cli3")
        before = plan_base.plan_base(self.totem)["pieces"]
        code, stdout, err = self._cli("base", "--base", str(self.totem), "--out", out, "--confirm", "DELETE")
        self.assertEqual(code, 0, err)
        self.assertFalse(self._present())
        self.assertIn("trigger fires during delete: actor_fgl_entities.actor_fgl_entities_cleanup", stdout)
        self.assertEqual(backup.verify_backup(out), [])
        restore.restore(out, partition_checker=self.OK)
        self.assertEqual(plan_base.plan_base(self.totem)["pieces"], before)


    COUNT_ALL = ("select table_name, (xpath('/row/c/text()', query_to_xml(format("
                 "'select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text "
                 "from information_schema.tables where table_schema = 'dune' and table_type = 'BASE TABLE' "
                 "order by 1")

    def _helper(self, sql):
        done = subprocess.run(shlex.split(WRITE) + ["-X", "-At", "-v", "ON_ERROR_STOP=1", "-c", sql],
                              capture_output=True, text=True, stdin=subprocess.DEVNULL, env=_helper_env())
        self.assertEqual(done.returncode, 0, done.stderr[:200])
        return done.stdout

    def test_every_table_of_the_database_changes_exactly_as_the_backup_says(self):
        before = dict(db.query_rows(self.COUNT_ALL))
        out, m = self._backup("a")
        delete_base.delete_base(out, partition_checker=self.OK)
        after = dict(db.query_rows(self.COUNT_ALL))
        changed = {t: int(before[t]) - int(after[t]) for t in before if before[t] != after[t]}
        self.assertEqual(changed, m["deleted_rows"])

    def test_disabled_cascades_are_refused_before_the_delete(self):
        out, _ = self._backup("a")
        before = dict(db.query_rows(self.COUNT_ALL))
        self._helper("alter table dune.actors disable trigger all")
        try:
            with self.assertRaises(triggers.TriggerError) as ctx:
                delete_base.delete_base(out, partition_checker=self.OK)
            self.assertIn("is disabled", str(ctx.exception))
        finally:
            self._helper("alter table dune.actors enable trigger all")
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)

    def test_a_changed_trigger_function_setting_is_refused(self):
        out, _ = self._backup("a")
        before = dict(db.query_rows(self.COUNT_ALL))
        self._helper("alter function dune.cleanup_orphaned_entities() set search_path = public")
        try:
            with self.assertRaises(triggers.TriggerError) as ctx:
                delete_base.delete_base(out, partition_checker=self.OK)
            self.assertIn("changed since it was reviewed", str(ctx.exception))
        finally:
            self._helper("alter function dune.cleanup_orphaned_entities() reset search_path")
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)

    def test_a_cascade_from_another_schema_is_caught(self):
        out, m = self._backup("a")
        before = dict(db.query_rows(self.COUNT_ALL))
        root = m["root_actors"][0]
        self._helper("create table public.zz_child (a bigint references dune.actors(id) on delete cascade); "
                     "insert into public.zz_child values (%d)" % root)
        try:
            with self.assertRaises(closure.ClosureError) as ctx:
                delete_base.delete_base(out, partition_checker=self.OK)
            self.assertIn("zz_child", str(ctx.exception))
        finally:
            self._helper("drop table public.zz_child")
        self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)


    def _run(self, name, **kw):
        out = os.path.join(self.tmp.name, name)
        code, stdout, err = self._cli("base", "--base", str(self.totem), "--out", out, "--confirm", "delete", **kw)
        return out, code, stdout, err

    def test_cli_partition_up_before_the_backup_writes_nothing_at_all(self):
        up = lambda ids: (False, [(i, "running", "test") for i in ids])
        out, code, _, err = self._run("p1", checker=up)
        self.assertEqual(code, 3, err)
        self.assertTrue(self._present())
        self.assertFalse(os.path.exists(out))
        self.assertEqual(self.full_backups, [])

    def test_cli_a_failing_full_database_backup_stops_before_anything_is_deleted(self):
        def broken(dest):
            raise RuntimeError("no space")
        out, code, _, err = self._run("p2", full_backup=broken)
        self.assertEqual(code, 4, err)
        self.assertTrue(self._present())

    def test_cli_not_enough_disk_refuses_with_3(self):
        import unittest.mock as mock
        low = mock.Mock(free=1024)
        with mock.patch.object(cli.shutil, "disk_usage", return_value=low):
            out, code, _, err = self._run("p3")
        self.assertEqual(code, 3, err)
        self.assertTrue(self._present())
        self.assertEqual(self.full_backups, [])

    def test_cli_a_stale_lock_refuses_with_3_until_break_lock(self):
        import socket
        parent = self.tmp.name
        with open(os.path.join(parent, ".delete.lock"), "w") as f:
            f.write('{"pid": 2147483646, "host": "%s", "since": "x"}' % socket.gethostname())
        out, code, _, err = self._run("p4")
        self.assertEqual(code, 3, err)
        self.assertIn("--break-lock", err)
        self.assertTrue(self._present())

    def test_cli_the_same_base_twice_is_refused_the_second_time(self):
        out, code, _, err = self._run("p5")
        self.assertEqual(code, 0, err)
        out2, code2, _, err2 = self._run("p5b")
        self.assertEqual(code2, 3, err2)
        restore.restore(out, partition_checker=self.OK)

    def test_cli_fsyncs_the_backup_before_the_delete_starts(self):
        import unittest.mock as mock
        seen = []
        real = delete_base.delete_base
        def spy(*a, **k):
            seen.append(fs.call_count)
            raise delete_base.PreflightRefused("stop here")
        with mock.patch.object(backup.os, "fsync") as fs, mock.patch.object(cli.delete_base, "delete_base", spy):
            out, code, _, err = self._run("p6")
        self.assertEqual(code, 3, err)
        self.assertGreaterEqual(seen[0], 3)           # rows, nulled, manifest (and the directories where supported)

    def test_cli_a_session_that_dies_after_the_commit_is_reported_as_7_not_as_a_failure(self):
        import unittest.mock as mock
        real = db.WriteTransaction.commit
        def commit_then_die(tx):
            real(tx)
            raise RuntimeError("database session ended unexpectedly")
        with mock.patch.object(db.WriteTransaction, "commit", commit_then_die):
            out, code, _, err = self._run("p7")
        self.assertEqual(code, 7, err)
        self.assertFalse(self._present())
        self.assertIn("Do not rerun", err)
        restore.restore(out, partition_checker=self.OK)

    def test_cli_a_commit_that_fails_leaves_the_base_and_reports_6(self):
        import unittest.mock as mock
        def commit_fails(tx):
            raise RuntimeError("database session ended unexpectedly")
        with mock.patch.object(db.WriteTransaction, "commit", commit_fails):
            out, code, _, err = self._run("p8")
        self.assertEqual(code, 6, err)
        self.assertTrue(self._present())

    def test_cli_a_failing_verification_after_the_delete_is_reported_as_7(self):
        import unittest.mock as mock
        calls = []
        real = backup.verify_backup
        def third_fails(d):
            calls.append(d)
            if len(calls) >= 3:
                raise OSError("disk went away")
            return real(d)
        with mock.patch.object(backup, "verify_backup", third_fails):
            out, code, _, err = self._run("p9")
        self.assertEqual(code, 7, err)
        self.assertFalse(self._present())
        restore.restore(out, partition_checker=self.OK)


    def test_a_change_with_equal_counts_between_backup_and_delete_is_refused(self):
        out, _ = self._backup("a")
        ids = ",".join(str(i) for i in self.roots)
        item = self._helper("select id from dune.items where inventory_id in (select id from dune.inventories "
                            "where actor_id in (%s)) order by id limit 1" % ids).strip()
        self._helper("update dune.items set stack_size = stack_size + 1 where id = %s" % item)
        try:
            before = dict(db.query_rows(self.COUNT_ALL))
            with self.assertRaises(delete_base.PreflightRefused) as ctx:
                delete_base.delete_base(out, partition_checker=self.OK)
            self.assertIn("row contents differ", str(ctx.exception))
            self.assertEqual(dict(db.query_rows(self.COUNT_ALL)), before)
        finally:
            self._helper("update dune.items set stack_size = stack_size - 1 where id = %s" % item)

    def test_a_second_writer_is_refused_at_once_instead_of_waiting(self):
        import subprocess as sp
        holder = sp.Popen(shlex.split(WRITE) + ["-X", "-At", "-c",
                          "select pg_advisory_lock(%d); select pg_sleep(20)" % db.LOCK_KEY],
                          stdout=sp.DEVNULL, stderr=sp.DEVNULL, stdin=sp.DEVNULL, env=_helper_env())
        try:
            import time
            for _ in range(50):
                if self._helper("select count(*) from pg_locks where locktype = 'advisory' "
                                "and objid = %d" % db.LOCK_KEY).strip() != "0":
                    break
                time.sleep(0.2)
            with self.assertRaises(db.LockBusy) as ctx:
                db.WriteTransaction()
            self.assertIn("holds the database lock", str(ctx.exception))
        finally:
            self._helper("select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' "
                         "and objid = %d and pid <> pg_backend_pid()" % db.LOCK_KEY)
            holder.kill()
            holder.wait()

    def test_cli_ctrl_c_during_the_commit_is_reported_as_7_do_not_rerun(self):
        import unittest.mock as mock
        real = db.WriteTransaction.commit
        def commit_then_interrupt(tx):
            real(tx)
            raise KeyboardInterrupt()
        with mock.patch.object(db.WriteTransaction, "commit", commit_then_interrupt):
            out, code, _, err = self._run("c1")
        self.assertEqual(code, 7, err)
        self.assertFalse(self._present())
        self.assertIn("Do not rerun", err)
        restore.restore(out, partition_checker=self.OK)

    def test_cli_a_failure_before_the_delete_is_3_never_7(self):
        import unittest.mock as mock
        def cannot_connect(*a, **k):
            raise RuntimeError("could not connect to the database")
        with mock.patch.object(delete_base, "DeleteTransaction", cannot_connect):
            out, code, _, err = self._run("c2")
        self.assertEqual(code, 3, err)
        self.assertTrue(self._present())
        self.assertNotIn("OUTCOME", err)
        with mock.patch.object(closure, "check_foreign_schemas", side_effect=closure.ClosureError("x")):
            out, code, _, err = self._run("c3")
        self.assertEqual(code, 3, err)
        self.assertTrue(self._present())

    def test_cli_a_row_locked_by_another_session_times_out_and_rolls_back_with_6(self):
        import subprocess as sp
        import time
        item = self._helper("select id from dune.items where inventory_id in (select i.id from dune.inventories i "
                            "where i.actor_id in (%s)) limit 1" % ",".join(map(str, self.roots))).strip()
        holder = sp.Popen(shlex.split(WRITE) + ["-X", "-At", "-c",
                          "begin; select id from dune.items where id = %s for update; select pg_sleep(60)" % item],
                          stdout=sp.DEVNULL, stderr=sp.DEVNULL, stdin=sp.DEVNULL, env=_helper_env())
        try:
            time.sleep(1.5)
            started = time.time()
            out, code, _, err = self._run("c4")
            self.assertEqual(code, 6, err)
            self.assertLess(time.time() - started, 45)
            self.assertTrue(self._present())
        finally:
            holder.kill()
            holder.wait()
            self._helper("select pg_terminate_backend(pid) from pg_stat_activity where query like "
                         "'begin; select id from dune.items%' and pid <> pg_backend_pid()")

    def test_a_base_whose_actors_have_long_out_of_line_values_deletes_and_restores(self):
        self._helper("update dune.actors set properties = jsonb_build_object('pad', (select string_agg(md5(i::text || "
                     "random()::text), '') from generate_series(1, 700) i)) where id = %d" % self.totem)
        # long enough to be stored out of line (the threshold is about 2 kB)
        self.assertGreater(int(self._helper("select pg_column_size(properties) from dune.actors where id = %d"
                                            % self.totem).strip()), 4000)
        out, code, _, err = self._run("c5")
        self.assertEqual(code, 0, err)
        self.assertFalse(self._present())
        restore.restore(out, partition_checker=self.OK)
        self.assertTrue(self._present())

    def test_a_server_notice_before_the_first_result_does_not_read_as_a_busy_lock(self):
        import unittest.mock as mock
        wrapper = "sh -c 'echo \"WARNING: collation version mismatch\"; exec \"$@\"' sh " + WRITE
        with mock.patch.dict(os.environ, {"DUNE_DELETE_PSQL": wrapper}):
            tx = db.WriteTransaction()
            try:
                self.assertEqual(tx.query("select 1"), [["1"]])
            finally:
                tx.close()

    def test_a_building_with_a_piece_of_another_owner_is_refused(self):
        ent = self._helper("select entity_id from dune.actor_fgl_entities where actor_id = %d "
                           "and slot_name = 'Actor' limit 1" % self.totem).strip()
        other = self._helper("select entity_id from dune.fgl_entities where entity_id <> %s limit 1" % ent).strip()
        ids = ",".join(str(i) for i in self.roots)
        self.assertEqual(self._helper("select count(*) from dune.building_instances where owner_entity_id = %s "
                                      "and building_id in (%s)" % (other, ids)).strip(), "0")
        piece = self._helper("select ctid from dune.building_instances where owner_entity_id = %s "
                             "and building_id in (%s) limit 1" % (ent, ids)).strip()
        self._helper("update dune.building_instances set owner_entity_id = %s where ctid = '%s'" % (other, piece))
        try:
            out = os.path.join(self.tmp.name, "mixed")
            code, _, err = self._cli("base", "--base", str(self.totem), "--out", out, "--confirm", "delete")
            self.assertEqual(code, 3, err)
            self.assertIn("another owner", err)
            self.assertTrue(self._present())
        finally:
            self._helper("update dune.building_instances set owner_entity_id = %s "
                         "where owner_entity_id = %s and building_id in (%s)" % (ent, other, ids))


if __name__ == "__main__":
    unittest.main()

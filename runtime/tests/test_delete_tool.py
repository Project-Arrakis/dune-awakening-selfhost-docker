"""Tests for `dune delete` slice 1 (read-only).

Run: python3 -m unittest runtime/tests/test_delete_tool.py   (from the repo root)

The lock and query-guard tests need nothing. The database tests run only when
DUNE_DELETE_PSQL names a psql command for a scratch copy of the game database
(never a live one), for example:
  DUNE_DELETE_PSQL="psql -h /path/to/sock -U postgres -d scratch"
"""

import os
import socket
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))

from delete_tool import db, lock, plan_base, schema   # noqa: E402

SCRATCH = bool(os.environ.get("DUNE_DELETE_PSQL"))


class QueryGuard(unittest.TestCase):
    def test_refuses_writes_and_multiple_statements(self):
        for sql in ("delete from dune.actors", "insert into x values (1)",
                    "select 1; select 2", "update x set a = 1", "drop table x"):
            with self.assertRaises(db.QueryRefused, msg=sql):
                db.query_rows(sql)

    def test_ids_are_validated(self):
        for bad in ("1; drop table x", "-5", "1.5", "", "abc"):
            with self.assertRaises(ValueError, msg=bad):
                db.int_id(bad)
        self.assertEqual(db.int_id(" 42 "), 42)


class Lock(unittest.TestCase):
    def test_second_run_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            lock.acquire(d)
            with self.assertRaises(lock.LockHeld):
                lock.acquire(d)
            lock.release(d)
            lock.acquire(d)          # free again after release

    def test_stale_lock_needs_break_lock(self):
        with tempfile.TemporaryDirectory() as d:
            with open(lock.lock_path(d), "w", encoding="utf-8") as f:
                f.write('{"pid": 2147483646, "host": "%s", "since": "x"}' % socket.gethostname())
            with self.assertRaises(lock.LockHeld) as ctx:
                lock.acquire(d)
            self.assertIn("--break-lock", str(ctx.exception))
            lock.acquire(d, break_lock=True)

    def test_lock_of_another_host_is_never_called_stale(self):
        with tempfile.TemporaryDirectory() as d:
            with open(lock.lock_path(d), "w", encoding="utf-8") as f:
                f.write('{"pid": 2147483646, "host": "some-other-host", "since": "x"}')
            with self.assertRaises(lock.LockHeld):
                lock.acquire(d, break_lock=True)


class SchemaCompare(unittest.TestCase):
    def test_mismatch_names_table_and_columns(self):
        tested = {"actors": {"columns": ["id bigint", "state text"]}}
        now = {"actors": {"columns": ["id bigint", "state text", "extra text"]}}
        problems = schema.compare(now, tested)
        self.assertEqual(len(problems), 1)
        self.assertIn("actors", problems[0])
        self.assertIn("extra text", problems[0])

    def test_renamed_column_and_missing_table(self):
        tested = {"a": {"columns": ["x int"]}, "b": {"columns": ["y int"]}}
        now = {"a": {"columns": ["z int"]}}
        problems = schema.compare(now, tested)
        self.assertEqual(len(problems), 2)
        self.assertTrue(any("table b is missing" in p for p in problems))

    def test_identical_layout_is_clean(self):
        t = {"a": {"columns": ["x int"]}}
        self.assertEqual(schema.compare(t, t), [])


@unittest.skipUnless(SCRATCH, "needs DUNE_DELETE_PSQL pointing at a scratch database")
class OnScratchDatabase(unittest.TestCase):
    def test_schema_roundtrip_matches_itself(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "compat.json")
            schema.write_tested(path)
            self.assertEqual(schema.check(path), [])

    def test_plan_changes_nothing(self):
        tables = ("actors", "placeables", "building_instances", "items", "permission_actor_rank")
        def counts():
            return [db.query_rows("select count(*) from dune.%s" % t)[0][0] for t in tables]
        before = counts()
        totem = db.query_rows(
            "select owner_entity_id from dune.placeables where owner_entity_id is not null limit 1")
        self.assertTrue(totem)
        any_totem = db.query_rows(
            "select a.id from dune.actors a join dune.placeables p on p.id = a.id "
            "where p.building_type ilike '%Totem%' order by a.id limit 1")[0][0]
        plan_base.plan_base(any_totem)
        self.assertEqual(before, counts())

    def test_plan_matches_an_independent_count(self):
        row = db.query_rows(
            "select t.id, count(bi.instance_id) c from dune.placeables t "
            "join dune.actor_fgl_entities e on e.actor_id = t.id and e.slot_name = 'Actor' "
            "join dune.building_instances bi on bi.owner_entity_id = e.entity_id "
            "where t.building_type ilike '%Totem%' group by t.id order by c desc limit 1")
        self.assertTrue(row, "scratch database has no base with pieces")
        totem, expected = int(row[0][0]), int(row[0][1])
        plan = plan_base.plan_base(totem)
        self.assertTrue(plan["found"])
        self.assertEqual(plan["pieces"], expected)

    def test_console_base_id_resolves_to_same_totem(self):
        row = db.query_rows(
            "select bi.building_id, a.id from dune.building_instances bi "
            "join dune.actor_fgl_entities afe on afe.entity_id = bi.owner_entity_id "
            "join dune.actors a on a.id = afe.actor_id "
            "join dune.placeables p on p.id = a.id and p.building_type ilike '%Totem%' "
            "group by bi.building_id, a.id having count(*) > 50 limit 1")
        self.assertTrue(row)
        by_building = plan_base.plan_base(row[0][0])
        by_totem = plan_base.plan_base(row[0][1])
        self.assertEqual(by_building["totem_actor"], by_totem["totem_actor"])

    def test_unknown_id_is_reported_not_raised(self):
        plan = plan_base.plan_base(999999999999)
        self.assertFalse(plan["found"])


if __name__ == "__main__":
    unittest.main()

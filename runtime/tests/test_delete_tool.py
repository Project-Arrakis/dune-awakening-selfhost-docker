"""Tests for `dune delete` slice 1 (read-only).

Run: python3 -m unittest runtime/tests/test_delete_tool.py   (from the repo root)

The lock and query-guard tests need nothing. The database tests run only when
DUNE_DELETE_PSQL names a psql command for a scratch copy of the game database
(never a live one), for example:
  DUNE_DELETE_PSQL="psql -h /path/to/sock -U postgres -d scratch"
"""

import os
import json
import shlex
import subprocess
import socket
import stat
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))

from delete_tool import backup, closure, db, lock, online, partition, plan_base, plan_player, restore, schema, triggers   # noqa: E402

SCRATCH = bool(os.environ.get("DUNE_DELETE_PSQL"))


class QueryGuard(unittest.TestCase):
    def test_refuses_select_into_and_side_effect_functions(self):
        for sql in ("select * into newtable from dune.actors", "select setval('s', 1)",
                    "select nextval('s')", "select lo_unlink(1)", "select pg_terminate_backend(1)",
                    "with x as (delete from dune.actors returning 1) select * from x",
                    "select pg_advisory_lock(1)"):
            with self.assertRaises(db.QueryRefused, msg=sql):
                db.query_rows(sql)

    def test_words_inside_quoted_text_do_not_trip_the_guard(self):
        db._check("select 'update delete into' as x")

    def test_environment_is_never_changed(self):
        before = dict(os.environ)
        try:
            db.query_rows("select 1")
        except Exception:
            pass                       # no database here; only the environment matters
        self.assertEqual(dict(os.environ), before)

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

    def test_an_unreadable_lock_is_held_while_fresh_and_stale_when_old(self):
        import time
        with tempfile.TemporaryDirectory() as d:
            path = lock.lock_path(d)
            open(path, "w").close()                                   # empty file: a run died while writing it
            with self.assertRaises(lock.LockHeld) as fresh:
                lock.acquire(d)
            self.assertIn("another run", str(fresh.exception))
            old = time.time() - 3600
            os.utime(path, (old, old))
            with self.assertRaises(lock.LockHeld) as stale:
                lock.acquire(d)
            self.assertIn("--break-lock", str(stale.exception))
            lock.acquire(d, break_lock=True)

    def test_lock_of_another_host_is_never_called_stale(self):
        with tempfile.TemporaryDirectory() as d:
            with open(lock.lock_path(d), "w", encoding="utf-8") as f:
                f.write('{"pid": 2147483646, "host": "some-other-host", "since": "x"}')
            with self.assertRaises(lock.LockHeld):
                lock.acquire(d, break_lock=True)


class LockHandling(unittest.TestCase):
    def test_an_unreadable_lock_file_is_held_even_with_break_lock(self):
        import unittest.mock as mock
        with tempfile.TemporaryDirectory() as d:
            with open(lock.lock_path(d), "w") as f:
                f.write("{}")
            real_open = open
            def deny(path, *a, **k):
                if str(path).endswith(".delete.lock"):
                    raise PermissionError("denied")
                return real_open(path, *a, **k)
            old = time.time() - 3600
            os.utime(lock.lock_path(d), (old, old))
            with mock.patch("builtins.open", deny):
                with self.assertRaises(lock.LockHeld) as ctx:
                    lock.acquire(d, break_lock=True)
            self.assertIn("cannot be read", str(ctx.exception))
            self.assertTrue(os.path.exists(lock.lock_path(d)))

    def test_breaking_a_stale_lock_renames_it_away_and_a_fresh_one_is_not_taken(self):
        with tempfile.TemporaryDirectory() as d:
            stale = {"pid": 2147483646, "host": socket.gethostname(), "since": "x"}
            with open(lock.lock_path(d), "w") as f:
                json.dump(stale, f)
            lock.acquire(d, break_lock=True)
            self.assertEqual(json.load(open(lock.lock_path(d)))["pid"], os.getpid())
            self.assertEqual([n for n in os.listdir(d) if ".broken." in n], [])
            # a lock that is not the stale one any more when it is renamed is put back, not removed
            other = {"pid": 1, "host": "elsewhere", "since": "y"}
            with open(lock.lock_path(d), "w") as f:
                json.dump(other, f)
            with self.assertRaises(lock.LockHeld):
                lock._break(lock.lock_path(d), stale)
            self.assertEqual(json.load(open(lock.lock_path(d))), other)

    def test_alive_never_kills_the_process_it_asks_about(self):
        self.assertTrue(lock._alive(os.getpid()))
        self.assertFalse(lock._alive(2147483646))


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


class ClosureRules(unittest.TestCase):
    """Table-level reach on fixture foreign keys; no database needed."""

    def test_cascade_chain_cycle_and_set_null(self):
        fks = [("a", ("id",), "actors", ("id",), "c"),
               ("b", ("a_id",), "a", ("id",), "c"),
               ("a", ("b_id",), "b", ("id",), "c"),          # a cycle: a <-> b
               ("keep", ("actor_id",), "actors", ("id",), "n"),
               ("other", ("x",), "unrelated", ("id",), "c")]
        deleted, nulled, cascade = closure.reach(fks)
        self.assertEqual(deleted, {"actors", "a", "b"})
        self.assertEqual([n[0] for n in nulled], ["keep"])
        self.assertNotIn("other", deleted)

    def test_entity_rows_follow_actor_entity_rows(self):
        fks = [("actor_fgl_entities", ("actor_id",), "actors", ("id",), "c"),
               ("actor_fgl_entities", ("entity_id",), "fgl_entities", ("entity_id",), "a")]
        deleted, _, _ = closure.reach(fks)
        self.assertIn("fgl_entities", deleted)

    def test_no_action_edge_that_would_block_is_refused(self):
        fks = [("a", ("id",), "actors", ("id",), "c"),
               ("blocker", ("a_id",), "a", ("id",), "a")]
        with self.assertRaises(closure.ClosureError):
            closure.reach(fks)

    def test_unknown_action_is_refused(self):
        with self.assertRaises(closure.ClosureError):
            closure.reach([("a", ("id",), "actors", ("id",), "d")])

    def test_several_roots_are_unioned_and_a_set_null_edge_to_a_root_is_not_a_put_back_table(self):
        fks = [("pawn", ("actor_id",), "actors", ("id",), "c"),
               ("chars", ("controller",), "actors", ("id",), "n"),       # actors only null the character
               ("wallet", ("char_id",), "chars", ("id",), "c"),
               ("unrelated", ("x",), "other", ("id",), "c")]
        deleted, nulled, cascade = closure.reach(fks, ["actors", "chars"])
        self.assertEqual(deleted, {"actors", "chars", "pawn", "wallet"})
        # the edge is still listed (table level); the row-level walk drops rows that are deleted anyway
        self.assertEqual([n[0] for n in nulled], ["chars"])
        self.assertEqual(sorted(c[0] for c in cascade), ["pawn", "wallet"])
        self.assertEqual(closure.reach(fks, "actors")[0], {"actors", "pawn"})

    def test_a_blocking_edge_into_any_root_is_refused(self):
        fks = [("blocker", ("c",), "chars", ("id",), "a")]
        with self.assertRaises(closure.ClosureError):
            closure.reach(fks, ["actors", "chars"])
        closure.reach(fks, ["actors"])          # not reached from actors alone

    def test_no_root_table_is_refused(self):
        with self.assertRaises(closure.ClosureError):
            closure.reach([], [])


class OnlineRule(unittest.TestCase):
    """The online rule on fixtures (public spec 4.3); no database needed."""
    BASE = {"state": "Active", "online": "Offline", "grace_future": False,
            "logoff_future": False, "login_after_delete": False}

    def verdict(self, ok=True, problems=(), known=True, **kw):
        return online.decide(dict(self.BASE, **kw), ok, list(problems), known)

    def test_active_offline_with_everything_down_is_allowed(self):
        v = self.verdict()
        self.assertTrue(v["allowed"])
        self.assertEqual(v["notices"], [])

    def test_stale_online_on_a_deleted_character_is_allowed_with_a_notice(self):
        v = self.verdict(state="Deleted", online="Online")
        self.assertTrue(v["allowed"])
        self.assertEqual(len(v["notices"]), 1)
        self.assertIn("stale", v["notices"][0])
        self.assertTrue(self.verdict(state="Deleted", online="LoggingOut")["allowed"])

    def test_active_online_is_refused_even_when_partitions_look_down(self):
        for status in ("Online", "LoggingOut"):
            v = self.verdict(online=status)
            self.assertFalse(v["allowed"])
            self.assertIn("Active and not Offline", v["refusals"][0])

    def test_a_grace_time_in_the_future_refuses_in_every_state(self):
        for state in ("Active", "Deleted"):
            self.assertFalse(self.verdict(state=state, grace_future=True)["allowed"])
            self.assertFalse(self.verdict(state=state, logoff_future=True)["allowed"])

    def test_a_partition_that_is_not_down_or_unknown_refuses(self):
        v = self.verdict(state="Deleted", online="Online", ok=False,
                         problems=[(3, "running", "its game container is up")])
        self.assertFalse(v["allowed"])
        self.assertIn("partition 3 running", v["refusals"][0])
        self.assertFalse(self.verdict(ok=False)["allowed"])      # not shown to be down, no detail

    def test_an_actor_with_no_partition_and_no_dimension_refuses(self):
        v = self.verdict(state="Deleted", known=False)
        self.assertFalse(v["allowed"])
        self.assertIn("neither a partition nor a dimension", v["refusals"][0])

    def test_a_deleted_character_that_logged_in_after_its_deletion_refuses(self):
        v = self.verdict(state="Deleted", online="Online", login_after_delete=True)
        self.assertFalse(v["allowed"])

    def test_other_states_refuse(self):
        self.assertFalse(self.verdict(state="Transferring")["allowed"])


class PartitionDecision(unittest.TestCase):
    """Fixtures for the partition-down rules; no database or docker needed."""
    UP = {"mapping_known": True, "state": "running", "down_seconds": None}

    def gone(self, secs):
        return {"mapping_known": True, "state": "exited", "down_seconds": secs}

    def test_running_container_is_running_even_if_database_says_down(self):
        self.assertEqual(partition.decide("", False, self.UP)[0], partition.RUNNING)

    def test_alive_row_is_running_even_if_container_is_gone(self):
        self.assertEqual(partition.decide("s1", True, self.gone(500))[0], partition.RUNNING)

    def test_killed_less_than_grace_ago_is_refused(self):
        state, why = partition.decide("s1", True, self.gone(2))
        self.assertEqual(state, partition.RUNNING)          # database still says alive
        state, why = partition.decide("", False, self.gone(5))
        self.assertEqual(state, partition.REFUSE)
        self.assertIn("lag", why)

    def test_down_only_after_grace_with_both_signs_down(self):
        self.assertEqual(partition.decide("", False, self.gone(30))[0], partition.DOWN)
        self.assertEqual(partition.decide("", False, self.gone(29.9))[0], partition.REFUSE)

    def test_partition_with_no_server_and_no_container_is_down_when_mapping_known(self):
        c = {"mapping_known": True, "state": "missing", "down_seconds": None}
        self.assertEqual(partition.decide("", False, c)[0], partition.DOWN)

    def test_unknown_mapping_or_unreadable_docker_refuses(self):
        self.assertEqual(partition.decide("", False, {"mapping_known": False})[0], partition.REFUSE)
        self.assertEqual(partition.decide("", False, None)[0], partition.REFUSE)

    def test_paused_restarting_or_removed_containers_are_never_down(self):
        c = {"mapping_known": True, "state": "other", "down_seconds": None}
        self.assertEqual(partition.decide("", False, c)[0], partition.REFUSE)

    def test_a_partition_still_linked_to_a_server_is_never_down(self):
        self.assertEqual(partition.decide("s1", False, self.gone(500))[0], partition.REFUSE)
        c = {"mapping_known": True, "state": "missing", "down_seconds": None}
        self.assertEqual(partition.decide("s1", False, c)[0], partition.REFUSE)

    def test_docker_status_mapping(self):
        import unittest.mock as mock
        def fake(status):
            r = mock.Mock(returncode=0, stdout=status + "|2026-12-10T10:00:00.123456789Z\n", stderr="")
            return mock.patch("delete_tool.partition.subprocess.run", return_value=r)
        for status, expect in (("running", "running"), ("exited", "exited"), ("dead", "exited"),
                               ("created", "exited"), ("paused", "other"), ("restarting", "other"),
                               ("removing", "other")):
            with fake(status):
                self.assertEqual(partition._docker_state("x")["state"], expect, status)

    def test_unknown_down_time_refuses(self):
        self.assertEqual(partition.decide("", False, self.gone(None))[0], partition.REFUSE)

    def test_container_names_follow_the_stack(self):
        self.assertEqual(partition.container_name("Survival_1", 1), "dune-server-survival-1")
        self.assertEqual(partition.container_name("Overmap", 2), "dune-server-overmap")
        self.assertEqual(partition.container_name("DeepDesert_1", 8), "dune-server-deepdesert-1-8")
        self.assertIsNone(partition.container_name("Overmap", 99))
        self.assertIsNone(partition.container_name("", 3))


@unittest.skipUnless(SCRATCH, "needs DUNE_DELETE_PSQL pointing at a scratch database")
class OnScratchDatabase(unittest.TestCase):
    def test_a_server_notice_before_the_first_result_does_not_break_a_session(self):
        import unittest.mock as mock
        wrapper = "sh -c 'echo \"WARNING: collation version mismatch\"; exec \"$@\"' sh " + os.environ["DUNE_DELETE_PSQL"]
        with mock.patch.dict(os.environ, {"DUNE_DELETE_PSQL": wrapper}):
            self.assertEqual(db.query_rows("select 41 + 1"), [["42"]])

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

    def test_player_plan_by_character_id_and_controller_id_agree(self):
        row = db.query_rows(
            "select s.id, s.player_controller_id from dune.encrypted_player_state s "
            "join dune.permission_actor_rank r on r.player_id = s.player_controller_id and r.rank = 1 "
            "limit 1")
        self.assertTrue(row, "scratch database has no character that owns anything")
        by_char = plan_player.plan_player(row[0][0])
        by_ctrl = plan_player.plan_player(row[0][1])
        self.assertTrue(by_char["found"])
        self.assertEqual(by_char["account"], by_ctrl["account"])

    def test_player_plan_counts_owned_things_like_an_independent_query(self):
        row = db.query_rows(
            "select player_id, count(*) c from dune.permission_actor_rank "
            "where rank = 1 and player_id in (select player_controller_id from dune.encrypted_player_state) "
            "group by player_id order by c desc limit 1")
        self.assertTrue(row)
        controller, expected = int(row[0][0]), int(row[0][1])
        plan = plan_player.plan_player(controller)
        mine = [c for c in plan["characters"] if c["controller"] == controller][0]
        self.assertEqual(len(mine["owned"]), expected)

    def test_player_plan_lists_deleted_characters_of_the_account(self):
        row = db.query_rows(
            "select account_id from dune.encrypted_player_state "
            "group by account_id having bool_or(character_state::text = 'Deleted') limit 1")
        if not row:
            self.skipTest("no account with a soft-deleted character on this copy")
        some = db.query_rows(
            "select id from dune.encrypted_player_state where account_id = %d limit 1" % int(row[0][0]))
        plan = plan_player.plan_player(some[0][0])
        self.assertIn("Deleted", [c["state"] for c in plan["characters"]])

    def test_player_plan_changes_nothing(self):
        tables = ("encrypted_player_state", "permission_actor_rank", "base_backups", "guild_members")
        def counts():
            return [db.query_rows("select count(*) from dune.%s" % t)[0][0] for t in tables]
        before = counts()
        some = db.query_rows("select id from dune.encrypted_player_state limit 1")[0][0]
        plan_player.plan_player(some)
        self.assertEqual(before, counts())

    def test_steam_id_resolves_to_the_same_account_as_a_row_id(self):
        row = db.query_rows(
            "select a.platform_id, s.id from dune.accounts a "
            "join dune.encrypted_player_state s on s.account_id = a.id "
            "where lower(a.platform_name) = 'steam' and a.platform_id ~ '^7656119[0-9]{10}$' limit 1")
        if not row:
            self.skipTest("no steam account with a character on this copy")
        by_steam = plan_player.plan_player(row[0][0])
        by_row = plan_player.plan_player(row[0][1])
        self.assertTrue(by_steam["found"])
        self.assertEqual(by_steam["account"], by_row["account"])
        self.assertNotIn(row[0][0], str(by_steam))      # the id is never echoed in clear

    def test_steam_id_helpers_use_synthetic_ids_only(self):
        fake = "76561190000000001"
        self.assertTrue(plan_player.is_steam_id(fake))
        self.assertFalse(plan_player.is_steam_id("12345"))
        self.assertNotIn(fake, plan_player.shown(fake))
        self.assertEqual(plan_player.shown("57"), "57")

    def test_unknown_player_is_reported_not_raised(self):
        self.assertFalse(plan_player.plan_player(999999999999)["found"])

    def test_player_roots_delete_the_character_row_and_put_nothing_back_for_it(self):
        row = db.query_rows(
            "select s.id, s.player_controller_id, s.player_pawn_id, s.player_state_id, s.account_id "
            "from dune.encrypted_player_state s where s.character_state::text = 'Active' "
            "and s.player_controller_id is not null order by s.id limit 1")
        cid, ctl, pawn, state, acct = [None if v == "" else int(v) for v in row[0]]
        actors = [i for i in (ctl, pawn, state) if i]
        with db.Snapshot() as snap:
            only_actors = closure.collect_roots(snap, [("actors", "id", actors)])
            both = closure.collect_roots(snap, [("actors", "id", actors),
                                                ("encrypted_player_state", "id", [cid])])
        # from the actors alone the character row survives and loses its three references
        self.assertEqual(only_actors["deleted"].get("encrypted_player_state", set()), set())
        self.assertEqual(len(only_actors["nulled"][("encrypted_player_state", ("player_controller_id",))]), 1)
        # with the character as a root it is deleted, nothing is put back for it, its own tables go
        self.assertEqual(len(both["deleted"]["encrypted_player_state"]), 1)
        self.assertNotIn("encrypted_player_state", {t for t, _ in both["nulled"]})
        for t in ("player_respawn_locations", "building_progression"):
            self.assertGreaterEqual(len(both["deleted"][t]), len(only_actors["deleted"].get(t, set())))
        # a root that is not there is refused unless the caller opted out
        with db.Snapshot() as snap:
            with self.assertRaises(closure.ClosureError):
                closure.collect_roots(snap, [("encrypted_player_state", "id", [cid, 2 ** 40])])
            with self.assertRaises(closure.ClosureError):
                closure.collect_roots(snap, [("actors; drop table x", "id", [1])])
            closure.collect_roots(snap, [("encrypted_player_state", "id", [cid, 2 ** 40])], strict=False)

    def test_delete_roots_of_a_player_match_the_closure(self):
        down = lambda ids: (True, [(i, partition.DOWN, "fixture") for i in sorted(ids)])
        row = db.query_rows(
            "select s.id from dune.encrypted_player_state s where s.character_state::text = 'Active' "
            "and s.player_controller_id is not null and exists (select 1 from dune.permission_actor_rank r "
            "where r.player_id = s.player_controller_id and r.rank = 1) order by s.id limit 1")
        plan = plan_player.plan_player(int(row[0][0]))
        roots = plan_player.delete_roots(plan, raw_only=True, partition_checker=down)
        self.assertTrue(roots["actors"] and roots["characters"] and roots["account"])
        self.assertEqual(roots["actors"], sorted(set(roots["actors"])))
        # every character row of the account is listed, soft-deleted ones included
        self.assertEqual(set(roots["characters"]), {c["character_id"] for c in plan["characters"]})
        with db.Snapshot() as snap:
            res = closure.collect_roots(snap, [("actors", "id", roots["actors"]),
                                               ("encrypted_player_state", "id", roots["characters"]),
                                               ("encrypted_accounts", "id", [roots["account"]])])
        self.assertEqual(len(res["deleted"]["encrypted_accounts"]), 1)
        self.assertEqual(len(res["deleted"]["encrypted_player_state"]), len(roots["characters"]))
        self.assertEqual(len(res["deleted"]["actors"]) >= len(roots["actors"]), True)
        # the plan names a guild leader or a shared thing as a block, never as something it deletes
        for b in roots["blocks"]:
            self.assertIsInstance(b, str)

    def test_a_missing_player_is_a_block(self):
        roots = plan_player.delete_roots(plan_player.plan_player(999999999999))
        self.assertEqual(roots["blocks"], ["player not found"])
        self.assertEqual(roots["actors"], [])

    def test_online_rule_on_real_character_rows(self):
        down = lambda ids: (True, [(i, partition.DOWN, "fixture") for i in sorted(ids)])
        up = lambda ids: (False, [(i, partition.RUNNING, "fixture") for i in sorted(ids)])
        stale = db.query_rows(
            "select id from dune.encrypted_player_state where character_state::text = 'Deleted' "
            "and online_status::text = 'Online' order by id limit 1")
        active = db.query_rows(
            "select id from dune.encrypted_player_state where character_state::text = 'Active' "
            "and online_status::text = 'Offline' and coalesce(reconnect_grace_period_end < localtimestamp, true) "
            "and coalesce(logoff_persistence_end_time < localtimestamp, true) order by id limit 1")
        self.assertTrue(stale and active, "the scratch copy has no stale-Online or Active-Offline character")
        v = online.evaluate(int(stale[0][0]), down)
        self.assertTrue(v["allowed"], v)
        self.assertEqual(len(v["notices"]), 1)
        v = online.evaluate(int(stale[0][0]), up)
        self.assertFalse(v["allowed"])
        self.assertTrue(online.evaluate(int(active[0][0]), down)["allowed"])
        self.assertIsNone(online.evaluate(2 ** 40, down))

    def test_closure_counts_equal_the_plan_for_a_base(self):
        row = db.query_rows(
            "select t.id from dune.placeables t "
            "join dune.actor_fgl_entities e on e.actor_id = t.id and e.slot_name = 'Actor' "
            "join dune.building_instances bi on bi.owner_entity_id = e.entity_id "
            "where t.building_type ilike '%Totem%' group by t.id order by count(*) desc limit 1")
        totem = int(row[0][0])
        plan = plan_base.plan_base(totem)
        ent = plan_base.ENTITY.format(actor=totem)
        roots = [totem] + [int(r[0]) for r in db.query_rows(
            "select id from dune.placeables where owner_entity_id = %s" % ent)] + [int(r[0]) for r in db.query_rows(
            "select distinct building_id from dune.building_instances where owner_entity_id = %s" % ent)]
        with db.Snapshot() as snap:
            res = closure.collect(snap, roots)
        d = res["deleted"]
        self.assertEqual(len(d["building_instances"]), plan["pieces"])
        self.assertEqual(len(d["placeables"]), plan["placeables"])
        self.assertEqual(len(d["items"]), plan["stored_items"])
        self.assertEqual(len(d["fgl_entities"]), len(d["actor_fgl_entities"]))

    def _biggest_totem(self):
        return int(db.query_rows(
            "select t.id from dune.placeables t "
            "join dune.actor_fgl_entities e on e.actor_id = t.id and e.slot_name = 'Actor' "
            "join dune.building_instances bi on bi.owner_entity_id = e.entity_id "
            "where t.building_type ilike '%Totem%' group by t.id order by count(*) desc limit 1")[0][0])

    def test_backup_roundtrip_counts_hashes_and_modes(self):
        totem = self._biggest_totem()
        plan = plan_base.plan_base(totem)
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "b1")
            with db.Snapshot() as snap:
                m = backup.write_backup(snap, plan_base.base_roots(totem), out, "test")
            self.assertEqual(backup.verify_backup(out), [])
            self.assertEqual(m["deleted_rows"]["building_instances"], plan["pieces"])
            self.assertEqual(m["deleted_rows"]["placeables"], plan["placeables"])
            self.assertEqual(m["deleted_rows"]["items"], plan["stored_items"])
            for name in ("rows.jsonl", "nulled.jsonl", "manifest.json"):
                self.assertEqual(stat.S_IMODE(os.stat(os.path.join(out, name)).st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(os.stat(out).st_mode), 0o700)
            with open(os.path.join(out, "rows.jsonl"), encoding="utf-8") as fh:
                table, _, raw = fh.readline().rstrip("\n").partition("\t")
            self.assertIn(table, m["deleted_rows"])
            self.assertIn("id", json.loads(raw) if table == "actors" else {"id": 0})
            self.assertEqual(set(m["schema"]), set(m["deleted_rows"]))
            self.assertEqual(set(m["columns"]), set(m["deleted_rows"]))

    def test_backup_detects_tampering_and_truncation(self):
        totem = self._biggest_totem()
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "b2")
            with db.Snapshot() as snap:
                backup.write_backup(snap, plan_base.base_roots(totem), out, "test")
            path = os.path.join(out, "rows.jsonl")
            with open(path, "rb") as fh:
                data = fh.read()
            with open(path, "wb") as fh:
                fh.write(data[:-40])
            self.assertTrue(backup.verify_backup(out))

    def test_backup_twice_gives_identical_rows(self):
        totem = self._biggest_totem()
        with tempfile.TemporaryDirectory() as d:
            ms = []
            for n in ("x", "y"):
                with db.Snapshot() as snap:
                    ms.append(backup.write_backup(snap, plan_base.base_roots(totem), os.path.join(d, n), "t"))
            self.assertEqual(ms[0]["rows_sha256"], ms[1]["rows_sha256"])

    def test_snapshot_refuses_writes(self):
        with db.Snapshot() as snap:
            with self.assertRaises(db.QueryRefused):
                snap.query("delete from dune.actors")

    def test_unknown_id_is_reported_not_raised(self):
        plan = plan_base.plan_base(999999999999)
        self.assertFalse(plan["found"])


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


class MeasureDelete(unittest.TestCase):
    """delete_base.measure_delete compares the transaction's own row counters with the manifest."""

    MANIFEST = {"deleted_rows": {"actors": 2, "items": 5}, "nulled_rows": {"placeables(owner_entity_id)": 1}}

    class Tx:
        def __init__(self, rows):
            self.rows = rows

        def query(self, sql):
            return [r if len(r) == 6 else list(r) + [""] for r in self.rows]

    def run_measure(self, rows):
        from delete_tool import delete_base
        delete_base.measure_delete(self.Tx(rows), self.MANIFEST)

    GOOD = [["dune", "actors", "0", "0", "2"], ["dune", "items", "0", "0", "5"],
            ["dune", "placeables", "0", "1", "0"], ["dune", "item_audit_log", "3", "0", "0"]]

    def test_the_expected_counters_pass(self):
        self.run_measure(self.GOOD)

    def test_a_missing_cascade_a_surplus_delete_or_a_foreign_schema_is_refused(self):
        from delete_tool import delete_base
        bad = {
            "missing": [r for r in self.GOOD if r[1] != "items"],
            "surplus": self.GOOD + [["dune", "inventories", "0", "0", "1"]],
            "more": [["dune", "items", "0", "0", "6"] if r[1] == "items" else r for r in self.GOOD],
            "update": self.GOOD + [["dune", "buildings", "0", "4", "0"]],
            "insert": self.GOOD + [["dune", "actors2", "1", "0", "0"]],
            "other schema": self.GOOD + [["public", "zz", "0", "0", "1"]],
        }
        for name, rows in bad.items():
            with self.assertRaises(delete_base.DeleteError, msg=name):
                self.run_measure(rows)


    def test_storage_of_a_table_that_loses_rows_is_allowed_only_where_its_owner_changes(self):
        toast = ["pg_toast", "pg_toast_2619", "0", "0", "9", "actors"]
        self.run_measure(self.GOOD + [toast])                 # actors' long values go with actors' rows
        # storage of a table the manifest does not delete from or update: refused
        with self.assertRaises(delete_base_mod().DeleteError):
            self.run_measure(self.GOOD + [["pg_toast", "pg_toast_1", "0", "0", "2", "inventories"]])
        # storage that receives chunks without its owner's rows being updated: refused
        with self.assertRaises(delete_base_mod().DeleteError):
            self.run_measure(self.GOOD + [["pg_toast", "pg_toast_2619", "4", "0", "0", "actors"]])
        # storage of a table of another schema is not a dune table's storage
        with self.assertRaises(delete_base_mod().DeleteError):
            self.run_measure(self.GOOD + [["pg_toast", "pg_toast_7", "0", "0", "1", ""]])


def delete_base_mod():
    from delete_tool import delete_base
    return delete_base


class CountPresent(unittest.TestCase):
    def test_counts_rows_still_visible_per_table(self):
        class Snap:
            def query(self, sql):
                return [["0"]] if "dune.items" in sql else [["2"]]
        self.assertEqual(closure.count_present(Snap(), {"items": {("(0,1)",)}, "actors": {("(0,2)",), ("(0,3)",)}}),
                         {"actors": 2})


class SessionArgv(unittest.TestCase):
    def test_both_transports_keep_the_argv_the_tool_always_used(self):
        import unittest.mock as mock
        import dune_psql
        with mock.patch.object(dune_psql, "_resolve", return_value=("tcp", "15432")):
            argv, env = dune_psql.session_argv()
        self.assertEqual(argv, ["psql", "-h", "127.0.0.1", "-p", "15432", "-U", "postgres", "-d", "dune",
                                "-X", "-At", "-F", "\t"])
        self.assertEqual(env, {"PGPASSWORD": "postgres"})
        with mock.patch.object(dune_psql, "_resolve", return_value=("exec", None)):
            argv, env = dune_psql.session_argv()
        self.assertEqual(argv, ["docker", "exec", "-i", "dune-postgres", "psql", "-U", "postgres", "-d", "dune",
                                "-X", "-At", "-F", "\t"])
        self.assertEqual(env, {})


class TriggerAllowlist(unittest.TestCase):
    """The pinned trigger list: any new, changed, disabled or missing trigger, or any rule, refuses."""

    PIN = [{"table": "items", "name": "t_a", "enabled": "O", "def_sha": "d1", "func_sha": "f1", "note": "n"}]

    def run_check(self, live, rules=(), disabled=()):
        import unittest.mock as mock
        with mock.patch.object(triggers, "load_allowlist", return_value=self.PIN), \
                mock.patch.object(triggers, "read_triggers", return_value=live), \
                mock.patch.object(triggers, "read_rules", return_value=list(rules)), \
                mock.patch.object(triggers, "read_disabled_constraint_triggers", return_value=list(disabled)):
            return triggers.check({"items", "actors"})

    def test_the_reviewed_trigger_passes_and_is_reported(self):
        out = self.run_check([dict(self.PIN[0])])
        self.assertEqual(out, ["items.t_a: n"])

    def test_a_new_trigger_is_refused(self):
        with self.assertRaises(triggers.TriggerError) as ctx:
            self.run_check([dict(self.PIN[0]), dict(self.PIN[0], name="t_new")])
        self.assertIn("unreviewed trigger items.t_new", str(ctx.exception))

    def test_a_changed_definition_or_function_is_refused(self):
        for key in ("def_sha", "func_sha"):
            with self.assertRaises(triggers.TriggerError, msg=key):
                self.run_check([dict(self.PIN[0], **{key: "other"})])

    def test_a_disabled_or_always_firing_trigger_is_refused(self):
        for state in ("D", "A", "R"):
            with self.assertRaises(triggers.TriggerError, msg=state):
                self.run_check([dict(self.PIN[0], enabled=state)])

    def test_a_missing_trigger_is_refused(self):
        with self.assertRaises(triggers.TriggerError):
            self.run_check([])

    def test_a_disabled_foreign_key_trigger_is_refused(self):
        with self.assertRaises(triggers.TriggerError) as ctx:
            self.run_check([dict(self.PIN[0])], disabled=[("actors", "RI_ConstraintTrigger_a_1")])
        self.assertIn("is disabled", str(ctx.exception))

    def test_a_rule_is_refused(self):
        with self.assertRaises(triggers.TriggerError):
            self.run_check([dict(self.PIN[0])], rules=[("items", "r1")])

    def test_names_are_validated_before_they_reach_sql(self):
        with self.assertRaises(ValueError):
            triggers.read_triggers(["items'; drop table x; --"])

    @unittest.skipUnless(SCRATCH, "needs DUNE_DELETE_PSQL pointing at a scratch database")
    def test_the_shipped_list_matches_the_scratch_copy(self):
        tables, nulled_edges, _ = closure.reach(closure.read_fks())
        lines = triggers.check(set(tables) | {c for c, _cc, _p, _pc in nulled_edges})
        self.assertEqual(len(lines), 5)


@unittest.skipUnless(WRITE and " dune_w" in WRITE,
                     "needs DUNE_DELETE_WRITE_PSQL pointing at a throw-away copy named dune_w*")
class RestoreOnThrowAwayCopy(unittest.TestCase):
    """The write path, only ever against a database whose name starts with dune_w."""

    def setUp(self):
        self._saved = os.environ.get("DUNE_DELETE_PSQL")
        if os.environ.get("DUNE_DELETE_TRANSPORT_TEST"):
            os.environ.pop("DUNE_DELETE_PSQL", None)      # use the repository's real tcp / exec transport
        else:
            os.environ["DUNE_DELETE_PSQL"] = WRITE
        _require_throw_away_database(self)
        self.tmp = tempfile.TemporaryDirectory()
        self.totem = self.pick(True)
        self.roots = plan_base.base_roots(self.totem)
        self.plan = plan_base.plan_base(self.totem)

    @staticmethod
    def pick(with_partition):
        """The largest base that does (or does not) have a partition id on its actors."""
        return int(db.query_rows(
            "select t.id from dune.placeables t join dune.actors a on a.id = t.id "
            "join dune.actor_fgl_entities e on e.actor_id = t.id and e.slot_name = 'Actor' "
            "join dune.building_instances bi on bi.owner_entity_id = e.entity_id "
            "where t.building_type ilike '%%Totem%%' and a.partition_id is %s null %s "
            "group by t.id order by count(*) desc limit 1" % (
                "not" if with_partition else "",
                "" if with_partition else
                "and a.dimension_index not in (select dimension_index from dune.world_partition)"))[0][0])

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

    def _delete_base(self):
        """Test helper: what a delete does, done by hand on the throw-away copy."""
        sql = "delete from dune.actors where id in (%s)" % ",".join(str(i) for i in self.roots)
        done = subprocess.run(shlex.split(WRITE) + ["-X", "-v", "ON_ERROR_STOP=1", "-c",
                                                     "set search_path = dune, public", "-c", sql],
                              capture_output=True, text=True, stdin=subprocess.DEVNULL, env=_helper_env())
        self.assertEqual(done.returncode, 0, done.stderr[:300])
        self.assertIsNone(plan_base.resolve_totem(self.totem))

    OK = staticmethod(lambda ids: (True, [(i, "down", "test") for i in ids]))

    def test_backup_delete_restore_backup_is_identical(self):
        out_a, a = self._backup("a")
        self._delete_base()
        counts = restore.restore(out_a, partition_checker=self.OK)
        self.assertEqual(counts, a["deleted_rows"])
        self.assertEqual(plan_base.plan_base(self.totem)["pieces"], self.plan["pieces"])
        out_b, b = self._backup("b")
        self.assertEqual(a["rows_sha256"], b["rows_sha256"])
        self.assertEqual(backup.verify_backup(out_b), [])

    def test_base_in_a_dimension_nobody_serves_restores_without_a_partition_check(self):
        self.totem = self.pick(False)
        self.roots = plan_base.base_roots(self.totem)
        out_a, a = self._backup("a")
        self._delete_base()
        never = lambda ids: self.fail("no partition runs this base; the checker must not be asked")
        self.assertEqual(restore.restore(out_a, partition_checker=never), a["deleted_rows"])

    def _rewrite_backup(self, out, change):
        """Change rows.jsonl of a backup and keep its hashes valid (as a careful forger would)."""
        import hashlib
        path = os.path.join(out, "rows.jsonl")
        with open(path, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
        lines = change(lines)
        data = ("\n".join(lines) + "\n").encode("utf-8")
        with open(path, "wb") as fh:
            fh.write(data)
        mp = os.path.join(out, "manifest.json")
        with open(mp, encoding="utf-8") as fh:
            m = json.load(fh)
        m["rows_sha256"] = hashlib.sha256(data).hexdigest()
        m["nulled_tables"] = {k.split("(")[0] for k in m["nulled_rows"]}
        counts = {}
        for ln in lines:
            counts[ln.split("\t", 1)[0]] = counts.get(ln.split("\t", 1)[0], 0) + 1
        m["deleted_rows"] = counts
        for key in ("schema", "columns"):
            m[key] = {k: v for k, v in m[key].items() if k in counts or k in m["nulled_tables"]}
        del m["nulled_tables"]
        with open(mp, "w", encoding="utf-8") as fh:
            json.dump(m, fh)

    @staticmethod
    def _move_one_actor_to_partition_2(lines):
        """Make the closure span two partitions: one actor of the base now lives on partition 2."""
        idx = [n for n, ln in enumerate(lines) if ln.startswith("actors\t")]
        for n in idx:
            table, raw = lines[n].split("\t", 1)
            row = json.loads(raw)
            row["partition_id"] = 2 if n == idx[-1] else 1
            lines[n] = table + "\t" + json.dumps(row)
        return lines

    def test_a_closure_spanning_two_partitions_needs_both_down(self):
        out_a, _ = self._backup("a")
        self._delete_base()
        self._rewrite_backup(out_a, self._move_one_actor_to_partition_2)
        seen = []
        def one_is_up(ids):
            seen.append(set(ids))
            return (2 not in ids, [(i, "running" if i == 2 else "down", "x") for i in ids])
        with self.assertRaises(restore.RestoreError) as ctx:
            restore.restore(out_a, partition_checker=one_is_up)
        self.assertEqual(seen[0], {1, 2})
        self.assertIn("partition 2 running", str(ctx.exception))
        self.assertIsNone(plan_base.resolve_totem(self.totem))

    def _psql_helper(self, sql):
        done = subprocess.run(shlex.split(WRITE) + ["-X", "-At", "-v", "ON_ERROR_STOP=1", "-c", sql],
                              capture_output=True, text=True, stdin=subprocess.DEVNULL, env=_helper_env())
        self.assertEqual(done.returncode, 0, done.stderr[:200])
        return done.stdout

    def test_every_transaction_pins_float_output_and_must_confirm_its_begin(self):
        with db.Snapshot() as snap:
            self.assertEqual(snap.query("select current_setting('extra_float_digits')")[0][0], "1")
        with db.WriteTransaction() as tx:
            self.assertEqual(tx.query("select current_setting('extra_float_digits')")[0][0], "1")
            tx.rollback()

    def test_the_trigger_pin_does_not_depend_on_the_session_search_path(self):
        tables = {"actor_fgl_entities", "items", "dune_exchange_fulfilled_orders"}
        plain = triggers.read_triggers(tables)
        with db.WriteTransaction() as tx:            # this session runs with search_path = dune, public
            inside = triggers.read_triggers(tables, query=tx.query)
            tx.rollback()
        self.assertEqual(plain, inside)
        self.assertGreaterEqual(len(plain), 3)

    def test_an_unreviewed_trigger_refuses_restore_and_nothing_is_written(self):
        out_a, _ = self._backup("a")
        self._delete_base()
        self._psql_helper("create function dune.zz_noop() returns trigger language plpgsql as "
                          "$f$ begin return new; end $f$; "
                          "create trigger zz_new_trigger after insert on dune.placeables "
                          "for each row execute function dune.zz_noop()")
        try:
            with self.assertRaises(triggers.TriggerError):
                restore.restore(out_a, partition_checker=self.OK)
            self.assertIsNone(plan_base.resolve_totem(self.totem))
        finally:
            self._psql_helper("drop trigger zz_new_trigger on dune.placeables; drop function dune.zz_noop()")

    def test_restore_reports_the_triggers_it_does_not_fire(self):
        out_a, _ = self._backup("a")
        self._delete_base()
        report = []
        restore.restore(out_a, partition_checker=self.OK, report=report)
        self.assertTrue(any("actor_fgl_entities_cleanup_orphaned_entities" in r for r in report), report)
        self.assertTrue(all(r.startswith("trigger not fired during restore: ") for r in report))

    def _content_hashes(self, roots):
        """Per table: the sorted per-row md5 of the database's own JSON text, computed SQL-side.
        (Row ids differ after a restore, so the comparison is on content, not on chunks of ids.)"""
        out = {}
        with db.Snapshot() as snap:
            res = closure.collect(snap, roots)
            for table, keys in sorted(res["deleted"].items()):
                if not keys:
                    continue
                hashes = []
                for part in closure._chunks(sorted(keys)):
                    hashes.extend(r[0] for r in snap.query(
                        'select md5(to_jsonb(t)::text) from dune."%s" t where ctid = any(%s)'
                        % (table, closure._tids(part))))
                out[table] = sorted(hashes)
        return out

    def test_every_table_has_the_same_content_hash_after_the_round_trip(self):
        before = self._content_hashes(self.roots)
        out_a, _ = self._backup("a")
        self._delete_base()
        restore.restore(out_a, partition_checker=self.OK)
        after = self._content_hashes(self.roots)
        self.assertEqual({t for t in after if after[t] != before.get(t)}, set())
        self.assertGreater(len(before), 5)

    def test_rows_whose_parents_are_missing_are_refused_by_the_foreign_key_recheck(self):
        out_a, _ = self._backup("a")
        self._delete_base()
        self._rewrite_backup(out_a, lambda ls: [ln for ln in ls if not ln.startswith("inventories\t")])
        with self.assertRaises(restore.RestoreError) as ctx:
            restore.restore(out_a, partition_checker=self.OK)
        self.assertIn("do not exist", str(ctx.exception))
        self.assertIsNone(plan_base.resolve_totem(self.totem))

    def test_a_stray_row_that_joins_the_closure_makes_the_count_check_refuse(self):
        out_a, _ = self._backup("a")
        self._delete_base()
        with open(os.path.join(out_a, "rows.jsonl"), encoding="utf-8") as fh:
            raw = next(ln.split("\t", 1)[1] for ln in fh if ln.startswith("permission_actor_rank\t")).strip()
        row = json.loads(raw)
        row["player_id"] = int(row["player_id"]) + 7919          # a different player: no unique key is hit
        raw = json.dumps(row)
        out = self._psql_helper("set session_replication_role = replica; "
                                "insert into dune.permission_actor_rank select * from "
                                "jsonb_populate_record(null::dune.permission_actor_rank, $zz$%s$zz$::jsonb) "
                                "returning ctid" % raw)
        stray = [ln for ln in out.splitlines() if ln.startswith("(")][0]
        try:
            with self.assertRaises(restore.RestoreError) as ctx:
                restore.restore(out_a, partition_checker=self.OK)
        finally:
            self._psql_helper("delete from dune.permission_actor_rank where ctid = '%s'" % stray)
        self.assertIn("restored closure differs", str(ctx.exception))
        self.assertIsNone(plan_base.resolve_totem(self.totem))

    def test_the_foreign_key_check_runs_on_every_child_table_of_the_closure(self):
        fks = closure.read_fks()
        reach = restore.reach_tables(fks)
        checked = set()
        with db.WriteTransaction() as tx:
            for child, ccols, parent, pcols, action in fks:
                if child not in reach:
                    continue
                keys = [r[0] for r in tx.query('select ctid::text from dune."%s" limit 3' % child)]
                if not keys:
                    continue
                restore._check_foreign_keys(tx, [(child, ccols, parent, pcols, action)], {child: keys})
                checked.add(child)
            tx.rollback()
        self.assertGreater(len(checked), 20)

    def test_a_forged_backup_naming_another_table_is_refused(self):
        out_a, _ = self._backup("a")
        self._delete_base()
        self._rewrite_backup(out_a, lambda ls: ls + ['accounts\t{"id": 1}'])
        with self.assertRaises(restore.RestoreError):
            restore.restore(out_a, partition_checker=self.OK)
        self.assertIsNone(plan_base.resolve_totem(self.totem))

    def test_a_row_with_a_missing_or_extra_column_is_refused(self):
        out_a, _ = self._backup("a")
        self._delete_base()
        def drop_a_key(lines):
            i = next(n for n, ln in enumerate(lines) if ln.startswith("placeables\t"))
            table, raw = lines[i].split("\t", 1)
            row = json.loads(raw)
            row.pop(next(iter(row)))
            lines[i] = table + "\t" + json.dumps(row)
            return lines
        self._rewrite_backup(out_a, drop_a_key)
        with self.assertRaises(restore.RestoreError):
            restore.restore(out_a, partition_checker=self.OK)
        self.assertIsNone(plan_base.resolve_totem(self.totem))

    def test_a_surviving_row_that_loses_a_reference_is_put_back(self):
        """A placeable of ANOTHER base that points at this base's entity: SET NULL on delete."""
        ent = db.query_rows("select entity_id from dune.actor_fgl_entities where actor_id = %d "
                            "and slot_name = 'Actor' limit 1" % self.totem)[0][0]
        other = db.query_rows("select id from dune.placeables where owner_entity_id is not null "
                              "and id not in (%s) order by id limit 1" % ",".join(map(str, self.roots)))[0][0]
        before = db.query_rows("select owner_entity_id from dune.placeables where id = %s" % other)[0][0]
        done = subprocess.run(shlex.split(WRITE) + ["-X", "-v", "ON_ERROR_STOP=1", "-c",
                              "update dune.placeables set owner_entity_id = %s where id = %s" % (ent, other)],
                              capture_output=True, text=True, stdin=subprocess.DEVNULL, env=_helper_env())
        self.assertEqual(done.returncode, 0, done.stderr[:200])
        out_a, a = self._backup("a")
        self.assertEqual(a["nulled_rows"].get("placeables(owner_entity_id)"), 1)
        self._delete_base()
        self.assertEqual(db.query_rows("select count(*) from dune.placeables where id = %s "
                                       "and owner_entity_id is null" % other)[0][0], "1")
        restore.restore(out_a, partition_checker=self.OK)
        self.assertEqual(db.query_rows("select owner_entity_id from dune.placeables where id = %s" % other)[0][0], ent)
        out_b, b = self._backup("b")
        self.assertEqual(a["rows_sha256"], b["rows_sha256"])
        self.assertEqual(a["nulled_sha256"], b["nulled_sha256"])

    def test_hostile_pgoptions_in_the_environment_cannot_make_the_write_read_only(self):
        out_a, a = self._backup("a")
        self._delete_base()
        os.environ["PGOPTIONS"] = "-c default_transaction_read_only=on"
        try:
            self.assertEqual(restore.restore(out_a, partition_checker=self.OK), a["deleted_rows"])
        finally:
            os.environ.pop("PGOPTIONS", None)

    def test_payload_with_dollar_quotes_and_terminators_is_inserted_verbatim(self):
        evil = 'x $$ y $j$ z $tag$ ]$j1x$ end'
        with db.WriteTransaction() as tx:
            tx.execute_update("create table dune.zz_probe (id int, t text)")
            keys = tx.execute_insert("zz_probe", [json.dumps({"id": 1, "t": evil}),
                                                  json.dumps({"id": 2, "t": "$"})])
            self.assertEqual(len(keys), 2)
            got = tx.query("select t from dune.zz_probe order by id")
            self.assertEqual(got[0][0], evil)
            tx.rollback()
        self.assertEqual(db.query_rows("select count(*) from pg_tables where tablename = 'zz_probe'")[0][0], "0")

    def test_refuses_when_the_base_already_exists(self):
        out_a, _ = self._backup("a")
        with self.assertRaises(restore.RestoreError):
            restore.restore(out_a, partition_checker=self.OK)

    def test_running_partition_refuses_and_changes_nothing(self):
        out_a, _ = self._backup("a")
        self._delete_base()
        busy = lambda ids: (False, [(i, "running", "container up") for i in ids])
        with self.assertRaises(restore.RestoreError):
            restore.restore(out_a, partition_checker=busy)
        self.assertIsNone(plan_base.resolve_totem(self.totem))

    def test_server_that_comes_up_before_commit_rolls_everything_back(self):
        out_a, _ = self._backup("a")
        self._delete_base()
        calls = []
        def flips(ids):
            calls.append(1)
            return (True, []) if len(calls) == 1 else (False, [(i, "running", "came up") for i in ids])
        with self.assertRaises(restore.RestoreError):
            restore.restore(out_a, partition_checker=flips)
        self.assertEqual(len(calls), 2)
        self.assertIsNone(plan_base.resolve_totem(self.totem))
        self.assertEqual(int(db.query_rows("select count(*) from dune.actors where id in (%s)" % ",".join(
            str(i) for i in self.roots))[0][0]), 0)

    def test_tampered_backup_is_refused(self):
        out_a, _ = self._backup("a")
        self._delete_base()
        with open(os.path.join(out_a, "rows.jsonl"), "ab") as fh:
            fh.write(b"\n")
        with self.assertRaises(restore.RestoreError):
            restore.restore(out_a, partition_checker=self.OK)
        self.assertIsNone(plan_base.resolve_totem(self.totem))

    def test_restored_rows_have_all_foreign_keys_satisfied(self):
        out_a, _ = self._backup("a")
        self._delete_base()
        restore.restore(out_a, partition_checker=self.OK)
        for child, ccols, parent, pcols, action in closure.read_fks():
            if child not in ("items", "inventories", "placeables", "building_instances", "actor_fgl_entities"):
                continue
            nn = " and ".join("c.%s is not null" % c for c in ccols)
            on = " and ".join("p.%s = c.%s" % (pc, cc) for cc, pc in zip(ccols, pcols))
            bad = db.query_rows("select count(*) from dune.%s c where %s and not exists "
                                "(select 1 from dune.%s p where %s)" % (child, nn, parent, on))[0][0]
            self.assertEqual(int(bad), 0, "%s -> %s" % (child, parent))


if __name__ == "__main__":
    unittest.main()

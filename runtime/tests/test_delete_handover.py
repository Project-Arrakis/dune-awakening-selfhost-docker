"""Shared base -> Server hand-over (public spec 4.6.1): the parts that need no database.

The same behaviour on a throw-away database copy is in test_delete_player.py (DeletePlayerOnThrowAwayCopy).
"""

import os
import sys
import unittest
import unittest.mock as mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))

os.environ["DUNE_DELETE_TEST"] = "1"
from delete_tool import delete_base, functions, handover, plan_player, plan_view   # noqa: E402

OWNER, MEMBER, SERVER, BASE, MAP = 100, 200, handover.SERVER_CONTROLLER, 300, 7


def fake(roster, *, identity=1, actor_row=True, claimed=True, map_id=MAP):
    """A query function over one base: `roster` is [(player, rank)]."""
    calls = []

    def q(sql):
        calls.append(sql)
        if "from dune.encrypted_player_state" in sql and "player_state_id" in sql:
            return [[str(SERVER)]] * identity
        if sql.startswith("select 1 from dune.actors where id"):
            return [["1"]] if actor_row else []
        if "from dune.permission_actor where actor_id" in sql:
            return [["1"]] if claimed else []
        if "dune.map_names" in sql:
            return [[str(map_id)]]
        if "from dune.permission_actor_rank" in sql:
            return [[str(p), str(r)] for p, r in sorted(roster)]
        return []
    q.calls = calls
    return q


THING = {"actor": BASE, "kind": "base", "shared_with": [MEMBER]}


class PlanOne(unittest.TestCase):
    def test_a_shared_base_gets_an_entry_with_the_roster_before(self):
        entry, why = handover.plan_one(THING, OWNER, fake([(OWNER, 1), (MEMBER, 2)]))
        self.assertIsNone(why)
        self.assertEqual(entry["actor"], BASE)
        self.assertEqual(entry["owner"], OWNER)
        self.assertEqual(entry["server"], SERVER)
        self.assertIsNone(entry["server_rank"])
        self.assertEqual(entry["map_name_id"], MAP)
        self.assertEqual(entry["roster"], [[OWNER, 1], [MEMBER, 2]])

    def test_a_server_row_that_already_exists_is_remembered(self):
        entry, why = handover.plan_one(THING, OWNER, fake([(OWNER, 1), (MEMBER, 2), (SERVER, 3)]))
        self.assertIsNone(why)
        self.assertEqual(entry["server_rank"], 3)

    def test_no_server_identity_is_a_hard_block_never_a_fallback(self):
        entry, why = handover.plan_one(THING, OWNER, fake([(OWNER, 1), (MEMBER, 2)], identity=0))
        self.assertIsNone(entry)
        self.assertIn("no Server identity", why)

    def test_two_server_identities_are_ambiguous(self):
        entry, why = handover.plan_one(THING, OWNER, fake([(OWNER, 1), (MEMBER, 2)], identity=2))
        self.assertIsNone(entry)
        self.assertIn("ambiguous", why)

    def test_an_unclaimed_base_or_a_missing_map_entry_blocks(self):
        for kw, word in (({"claimed": False}, "unclaimed"), ({"map_id": 0}, "map_names")):
            entry, why = handover.plan_one(THING, OWNER, fake([(OWNER, 1), (MEMBER, 2)], **kw))
            self.assertIsNone(entry)
            self.assertIn(word, why)

    def test_another_rank_one_holder_blocks(self):
        entry, why = handover.plan_one(THING, OWNER, fake([(OWNER, 1), (MEMBER, 1)]))
        self.assertIsNone(entry)
        self.assertIn("only rank-1 owner", why)

    def test_the_permission_limit_blocks_and_a_full_roster_with_a_server_row_does_not(self):
        full = [(OWNER, 1)] + [(1000 + i, 2) for i in range(31)]       # 32 rows, no Server row: +1 = 33
        entry, why = handover.plan_one(THING, OWNER, fake(full))
        self.assertIsNone(entry)
        self.assertIn("limit of 32", why)
        entry, why = handover.plan_one(THING, OWNER, fake(full[:-1] + [(SERVER, 2)]))
        self.assertIsNone(why)                                           # 32 rows, the Server row already there

    def test_the_expected_roster_after_has_one_owner_the_server(self):
        entry, _ = handover.plan_one(THING, OWNER, fake([(OWNER, 1), (MEMBER, 2)]))
        self.assertEqual(handover.expected_after(entry), sorted([(OWNER, 2), (MEMBER, 2), (SERVER, 1)]))


class FakeTx:
    """A write transaction over an in-memory roster that behaves like the game's two functions."""

    def __init__(self, roster):
        self.rows = dict(roster)
        self.updates = []

    def query(self, sql):
        if "from dune.permission_actor_rank" in sql:
            return [[str(p), str(r)] for p, r in sorted(self.rows.items())]
        if "from dune.permission_actor where actor_id" in sql:
            return [["1"]]
        return []

    def execute_update(self, sql):
        self.updates.append(sql)
        if "permission_set_player_rank" in sql:
            args = sql[sql.index("(") + 1:sql.rindex(")")].split(",")
            self.rows[int(args[1])] = int(args[2].split("::")[0])
        elif "permission_remove_player_rank" in sql:
            args = sql[sql.index("(") + 1:sql.rindex(")")].split(",")
            self.rows.pop(int(args[1]), None)
        return []


class ApplyAndReverse(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(functions, "check", lambda sigs, query=None: None)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.entry, _ = handover.plan_one(THING, OWNER, fake([(OWNER, 1), (MEMBER, 2)]))

    def test_the_leaving_owner_is_demoted_first_and_the_server_promoted_last(self):
        tx = FakeTx({OWNER: 1, MEMBER: 2})
        handover.apply(tx, [self.entry], fresh=tx.query)
        sets = [u for u in tx.updates if "permission_set_player_rank" in u]
        self.assertEqual(len(sets), 2)
        self.assertIn("(%d, %d, 2::smallint" % (BASE, OWNER), sets[0])
        self.assertIn("(%d, %d, 1::smallint" % (BASE, SERVER), sets[1])
        self.assertEqual(tx.rows, {OWNER: 2, MEMBER: 2, SERVER: 1})
        self.assertTrue(any("for update" in u for u in tx.updates))     # the base's actor row is locked first
        self.assertLess([i for i, u in enumerate(tx.updates) if "for update" in u][0],
                        [i for i, u in enumerate(tx.updates) if "permission_set" in u][0])

    def test_a_roster_that_changed_since_the_plan_refuses_and_writes_nothing(self):
        tx = FakeTx({OWNER: 1, MEMBER: 2, 999: 3})
        with self.assertRaises(handover.HandoverError):
            handover.apply(tx, [self.entry], fresh=tx.query)
        self.assertFalse([u for u in tx.updates if "permission_set" in u])

    def test_an_edit_the_transaction_snapshot_cannot_see_is_found_by_the_fresh_read(self):
        # The transaction (REPEATABLE READ) still shows the planned roster; a Console edit committed since
        # is only visible to a fresh session.
        tx = FakeTx({OWNER: 1, MEMBER: 2})
        committed = FakeTx({OWNER: 1, MEMBER: 2, 999: 3})
        with self.assertRaises(handover.HandoverError) as cm:
            handover.apply(tx, [self.entry], fresh=committed.query)
        self.assertIn("changed since the plan", str(cm.exception))
        self.assertFalse([u for u in tx.updates if "permission_set" in u])
        self.assertTrue(any("for update" in u for u in tx.updates))

    def test_a_changed_game_function_refuses_before_anything_is_written(self):
        tx = FakeTx({OWNER: 1, MEMBER: 2})
        with mock.patch.object(functions, "check", side_effect=functions.FunctionError("changed")):
            with self.assertRaises(handover.HandoverError):
                handover.apply(tx, [self.entry], fresh=tx.query)
        self.assertEqual(tx.updates, [])

    def test_reverse_puts_the_owner_and_the_server_row_back(self):
        # the restore inserted the owner row at rank 1 in its transaction; a fresh session sees only the Server
        committed = FakeTx({MEMBER: 2, SERVER: 1})
        tx = FakeTx({OWNER: 1, MEMBER: 2, SERVER: 1})
        notes = handover.reverse(tx, [self.entry], fresh=committed.query)
        self.assertEqual(tx.rows, {OWNER: 1, MEMBER: 2})
        self.assertIn("removed", notes[0])
        self.assertTrue(any("for update" in u for u in tx.updates))     # same lock the Console edits take
        keep = dict(self.entry, server_rank=3)
        tx = FakeTx({OWNER: 1, MEMBER: 2, SERVER: 1})
        handover.reverse(tx, [keep], fresh=committed.query)
        self.assertEqual(tx.rows, {OWNER: 1, MEMBER: 2, SERVER: 3})

    def test_reverse_refuses_a_base_that_was_handed_on_since(self):
        committed = FakeTx({MEMBER: 1})                     # someone else owns it now, the Server is gone
        tx = FakeTx({OWNER: 1, MEMBER: 1})
        with self.assertRaises(handover.HandoverError):
            handover.reverse(tx, [self.entry], fresh=committed.query)
        self.assertFalse([u for u in tx.updates if "permission_set" in u or "permission_remove" in u])

    def test_reverse_skips_a_base_that_no_longer_exists(self):
        gone = mock.Mock(return_value=[])
        notes = handover.reverse(FakeTx({}), [self.entry], fresh=gone)
        self.assertIn("nothing to put back", notes[0])


class Counters(unittest.TestCase):
    def tx(self, rows):
        t = mock.Mock()
        t.query = lambda sql: rows
        return t

    def test_measure_handover_accepts_rank_rows_and_markers_only(self):
        entries = [{"server_rank": None}, {"server_rank": 3}]
        rows = [["dune", "permission_actor_rank", "1", "3", "0", ""], ["dune", "markers", "1", "0", "0", ""],
                ["dune", "player_markers", "2", "0", "0", ""]]
        delete_base.measure_handover(self.tx(rows), entries, {})
        rows.append(["dune", "items", "0", "1", "0", ""])
        with self.assertRaises(delete_base.DeleteError):
            delete_base.measure_handover(self.tx(rows), entries, {})

    def test_measure_handover_refuses_wrong_rank_counts(self):
        rows = [["dune", "permission_actor_rank", "0", "1", "0", ""]]
        with self.assertRaises(delete_base.DeleteError):
            delete_base.measure_handover(self.tx(rows), [{"server_rank": None}], {})

    def test_the_baseline_is_subtracted_so_the_delete_sees_only_its_own_changes(self):
        base = {("dune", "permission_actor_rank"): (1, 2, 0, "")}
        now = {("dune", "permission_actor_rank"): (1, 2, 0, ""), ("dune", "actors"): (0, 0, 3, "")}
        self.assertEqual(delete_base._since(now, base), {("dune", "actors"): (0, 0, 3, "")})


class PlanAndHash(unittest.TestCase):
    OK = staticmethod(lambda ids: (True, [(i, "down", "test") for i in ids]))

    def _roots(self, extra=None):
        from delete_tool import online

        def q(sql):
            if "player_pawn_id" in sql and "from dune.encrypted_player_state where id" in sql:
                return [["100", "101", "102"]]
            if "RedBlink Console" in sql or sql.startswith("select count(*)"):
                return [["0"]]
            if "from dune.actors where id in" in sql:
                return [["100"], ["101"], ["102"]]
            return (extra or fake([(100, 1), (MEMBER, 2)]))(sql)
        char = {"character_id": 5, "controller": 100, "state": "Deleted", "online": "Offline", "last_login": "",
                "owned": [{"actor": BASE, "kind": "base", "name": "", "shared_with": [MEMBER]}],
                "stored_vehicles": [], "backed_up_bases": [], "loose_placeables": [], "guilds": [],
                "party_with_others": 0, "loose_foreign_owner": []}
        plan = {"found": True, "account": 4, "characters": [char]}
        with mock.patch.object(online, "evaluate", lambda cid, chk: {"refusals": [], "notices": []}):
            return plan, plan_player.delete_roots(plan, q, raw_only=True, partition_checker=self.OK), q

    def test_a_shared_base_is_a_hand_over_not_a_block_and_not_a_deleted_actor(self):
        _plan, roots, _q = self._roots()
        self.assertEqual(roots["blocks"], [])
        self.assertEqual(len(roots["handovers"]), 1)
        self.assertNotIn(BASE, roots["actors"])
        self.assertEqual(roots["counts"]["bases"], 0)
        self.assertEqual(roots["counts"]["handover"], 1)
        self.assertEqual(roots["handovers"][0]["with"], [MEMBER])

    def test_without_a_server_identity_the_player_is_blocked(self):
        _plan, roots, _q = self._roots(fake([(100, 1), (MEMBER, 2)], identity=0))
        self.assertTrue(any("no Server identity" in b for b in roots["blocks"]))
        self.assertEqual(roots["handovers"], [])

    def test_the_plan_view_names_the_hand_over_and_the_hash_covers_the_roster(self):
        plan, roots, _q = self._roots()
        e = plan_view.entry(plan, roots, lambda sql: [["Steam", "x"]] if "dune.accounts" in sql else [])
        self.assertEqual(len(e["handovers"]), 1)
        lines = plan_view.render([e])
        self.assertTrue(any(l.startswith("TO SERVER") for l in lines), lines)
        self.assertIn("1 shared base(s) to the server", lines[-1])
        h1 = plan_view.plan_hash([e])
        e2 = dict(e, handovers=[dict(e["handovers"][0], roster=e["handovers"][0]["roster"] + [[999, 3]])])
        self.assertNotEqual(h1, plan_view.plan_hash([e2]))

    def test_a_plan_without_a_hand_over_keeps_the_old_summary_text(self):
        e = {"label": "steam:abc", "account": 4, "active": False, "last_login": "", "counts": {}, "guilds": [],
             "characters": [[5, "Deleted"]], "actors_sha": "x", "blocks": [], "notices": [], "guild_disbands": []}
        self.assertNotIn("shared base", plan_view.render([e])[-1])


if __name__ == "__main__":
    unittest.main()

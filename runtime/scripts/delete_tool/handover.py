"""A shared base goes to the server instead of being deleted (public spec 4.6.1).

A base is shared when another active player holds a rank on it. Deleting its owner would strip
those players: the game's owner cleanup removes every rank row on a thing the deleted player owns at
rank 1. So the base stays and the reserved Server identity becomes its owner, the same change the
Console's "transfer to system custodian" action makes (console/api/src/duneDb.js,
transferBaseToSystemCustodian): the leaving owner goes from rank 1 to rank 2, the Server identity
gets rank 1, every other row is left alone. Both changes go through the game's own functions, the
leaving owner first and the rank-1 change last: the set function is a plain upsert, so any other
order can leave two owners.

What this module does NOT do: delete or back up anything of the base. Nothing of a handed-over base
is in the backup, and the base is not counted among the deleted bases. The roster before the change
is written into the plan and into the backup's manifest, so a restore of the player can put the
former owner back to rank 1 and the Server identity back to the rank it had (or take it away).
"""

from . import functions
from .db import int_id, query_rows

# The reserved Server identity, found by its fixed ids and never by name (console/api/src/systemPersonas.js,
# CARE_PACKAGE_SERVER_PERSONA).
SERVER_ACCOUNT = 9000002
SERVER_CONTROLLER = 900000201
SERVER_STATE = 900000202
SERVER_PAWN = 900000203

OWNER_RANK = 1
MEMBER_RANK = 2
MAX_PERMISSIONS = 32          # the Console's default per-actor limit (DEFAULT_MAX_PERMISSIONS_PER_ACTOR)

SET_RANK = "dune.permission_set_player_rank(bigint,bigint,smallint,text)"
REMOVE_RANK = "dune.permission_remove_player_rank(bigint,bigint)"
BASE_MARKER = "dune.permission_actor_create_or_update_base_marker(bigint,bigint,smallint)"
FUNCTIONS = (SET_RANK, REMOVE_RANK, BASE_MARKER)


class HandoverError(Exception):
    pass


def server_identity(query=None):
    """(controller id, "") when exactly one canonical Server identity exists, else (None, reason)."""
    q = query or query_rows
    rows = q("select player_controller_id from dune.encrypted_player_state "
             "where account_id = %d and player_controller_id = %d and player_state_id = %d "
             "and player_pawn_id = %d" % (SERVER_ACCOUNT, SERVER_CONTROLLER, SERVER_STATE, SERVER_PAWN))
    if not rows:
        return None, "this database has no Server identity (account %d)" % SERVER_ACCOUNT
    if len(rows) > 1:
        return None, "more than one Server identity matches: refusing an ambiguous hand-over"
    if not q("select 1 from dune.actors where id = %d" % SERVER_CONTROLLER):
        return None, "the Server identity has no controller actor"
    return SERVER_CONTROLLER, ""


def read_roster(actor, query=None):
    """[(player id, rank)] of a permission actor, ordered by player id."""
    q = query or query_rows
    return [(int(r[0]), int(r[1])) for r in q(
        "select player_id, rank from dune.permission_actor_rank where permission_actor_id = %d "
        "order by player_id" % int_id(actor))]


def plan_one(thing, owner, query=None, max_permissions=MAX_PERMISSIONS):
    """The hand-over of one shared base owned (rank 1) by controller `owner`.

    Returns (entry, None) or (None, reason): a reason is a hard block for that player. The entry is
    plain JSON-able data: it goes into the plan hash and the backup manifest."""
    q = query or query_rows
    actor = int_id(thing["actor"])
    server, why = server_identity(q)
    if server is None:
        return None, "base %d is shared: %s" % (actor, why)
    if not q("select 1 from dune.permission_actor where actor_id = %d" % actor):
        return None, "base %d is shared but has no permission_actor row (unclaimed): cannot hand it over" % actor
    mp = q("select coalesce(mn.map_name_id, 0) from dune.actors a "
           "left join dune.map_names mn on mn.map_name = a.map where a.id = %d" % actor)
    map_id = int(mp[0][0]) if mp and mp[0] and mp[0][0] != "" else 0
    if map_id <= 0:
        return None, ("base %d is shared but its map has no map_names entry: the game cannot be notified "
                      "of the change" % actor)
    roster = read_roster(actor, q)
    owners = [p for p, r in roster if r == OWNER_RANK]
    if owners != [int(owner)]:
        return None, "base %d does not have exactly this player as its only rank-1 owner: %s" % (actor, owners)
    server_rank = next((r for p, r in roster if p == server), None)
    after = len(roster) + (0 if server_rank is not None else 1)
    if after > max_permissions:
        return None, ("base %d would hold %d permissions after the hand-over, above the limit of %d"
                      % (actor, after, max_permissions))
    return {"actor": actor, "kind": thing.get("kind", "base"), "owner": int(owner), "server": server,
            "map_name_id": map_id, "server_rank": server_rank,
            "roster": [[p, r] for p, r in roster]}, None


def expected_after(entry):
    """The roster a hand-over leaves: owner at 2, Server at 1, every other row as it was."""
    rows = {p: r for p, r in entry["roster"]}
    rows[entry["owner"]] = MEMBER_RANK
    rows[entry["server"]] = OWNER_RANK
    return sorted(rows.items())


def lock(tx, entries):
    """Take the lock the Console's roster edits take (the base's actor row), in actor order so two
    runs cannot deadlock. A concurrent edit then waits for this transaction, and a roster read from a
    fresh session under the lock stays true until the commit."""
    for actor in sorted({int_id(e["actor"]) for e in entries}):
        tx.execute_update("select id from dune.actors where id = %d for update" % actor)


def apply(tx, entries, fresh=None):
    """Hand every entry over inside the caller's write transaction. Refuses (HandoverError) when a
    roster is not what the plan recorded, and checks the result inside the same transaction.

    Counters of the transaction before and after tell the caller what this changed (see
    delete_base.measure_handover)."""
    if not entries:
        return
    try:
        functions.check(FUNCTIONS, query=tx.query)
    except functions.FunctionError as exc:
        raise HandoverError(str(exc))
    fq = fresh or query_rows
    lock(tx, entries)
    for e in sorted(entries, key=lambda x: x["actor"]):
        actor = int_id(e["actor"])
        if not fq("select 1 from dune.permission_actor where actor_id = %d" % actor):
            raise HandoverError("base %d is no longer claimed" % actor)
        # A fresh session, under the lock: the transaction is REPEATABLE READ, so its own reads would
        # still show the roster as of its first statement and miss a Console edit committed since.
        now = [[p, r] for p, r in read_roster(actor, fq)]
        if now != e["roster"]:
            raise HandoverError("the roster of base %d changed since the plan: %s now, %s planned"
                                % (actor, now, e["roster"]))
        tx.execute_update("select dune.permission_set_player_rank(%d, %d, %d::smallint, '%d')"
                          % (actor, e["owner"], MEMBER_RANK, int(e["map_name_id"])))
        tx.execute_update("select dune.permission_set_player_rank(%d, %d, %d::smallint, '%d')"
                          % (actor, e["server"], OWNER_RANK, int(e["map_name_id"])))
        after = read_roster(actor, tx.query)
        if after != expected_after(e):
            raise HandoverError("base %d after the hand-over holds %s, expected %s"
                                % (actor, after, expected_after(e)))
        if [p for p, r in after if r == OWNER_RANK] != [e["server"]]:
            raise HandoverError("base %d does not have exactly one owner, the Server identity" % actor)


def reverse(tx, entries, fresh=None):
    """Put the rosters back after a restore of the player (spec 4.6.1 rule 5).

    Runs inside the restore transaction, after the backup's rows are inserted: the former owner is
    back at rank 1 (from the backup) and the Server identity is still at rank 1, so the Server
    identity goes back to the rank it had, or is removed. Returns notes. Refuses (HandoverError)
    when the base is not as the hand-over left it, so a base that was handed on or edited since is
    never overwritten."""
    notes = []
    if not entries:
        return notes
    try:
        functions.check(FUNCTIONS, query=tx.query)
    except functions.FunctionError as exc:
        raise HandoverError(str(exc))
    fq = fresh or query_rows
    lock(tx, entries)                      # idempotent: restore takes it before its first write too
    for e in entries:
        actor = int_id(e["actor"])
        if not fq("select 1 from dune.permission_actor where actor_id = %d" % actor):
            notes.append("base %d no longer exists or is unclaimed: nothing to put back" % actor)
            continue
        # Committed state from a fresh session, under the lock (the transaction's own snapshot may be old).
        # The former owner's row is only in this transaction, so the Server identity must still be the
        # only owner.
        owners = sorted(p for p, r in read_roster(actor, fq) if r == OWNER_RANK)
        if owners != [e["server"]]:
            raise HandoverError(
                "base %d is not as the hand-over left it (rank-1 holders now %s): hand it back by hand in the "
                "Console, then restore" % (actor, owners))
        if e["server_rank"] is None:
            tx.execute_update("select dune.permission_remove_player_rank(%d, %d)" % (actor, e["server"]))
        else:
            tx.execute_update("select dune.permission_set_player_rank(%d, %d, %d::smallint, '%d')"
                     % (actor, e["server"], int(e["server_rank"]), int(e["map_name_id"])))
        after = read_roster(actor, tx.query)
        if [p for p, r in after if r == OWNER_RANK] != [e["owner"]]:
            raise HandoverError("base %d does not have exactly the former owner at rank 1 after the "
                                "roster was put back" % actor)
        notes.append("base %d: former owner back at rank 1, Server identity %s" % (
            actor, "removed" if e["server_rank"] is None else "back at rank %d" % e["server_rank"]))
    return notes

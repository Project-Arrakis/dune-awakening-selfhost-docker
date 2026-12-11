"""May this character be deleted now? The online rule (public spec 4.3, hard block).

The rule has two independent legs and the delete needs both:

1. Partitions. Every partition that could be running one of the character's actors
   (controller, pawn, state, the partition it came from) must be DOWN by the same strict
   rule the base delete uses (partition.py). A character whose actors have neither a
   partition nor a dimension, or whose partition cannot be read, is refused.
2. The character row. online_status, reconnect_grace_period_end and
   logoff_persistence_end_time:
   - a grace time in the future refuses, whatever the state: the world may still be holding
     the character's body;
   - an Active character must be Offline;
   - a Deleted character may carry a stale Online or LoggingOut flag. That is allowed with a
     notice, because the flag is only left behind by a server that stopped, and nothing can log
     in to a Deleted character. Evidence, read from the game's own database objects:
       * dune.login_account joins encrypted_player_state only on character_state = 'Active';
         with no Active row it creates a NEW character, it never reuses a Deleted one;
       * dune.admin_undelete_character is the only way back to Active; it locks the account row
         (the lock login_account takes) and refuses when the account already has an Active
         character. The delete therefore takes the same account-row lock before it writes
         (slice 4 write path) and re-reads the state under it;
       * as a second check the tool refuses a Deleted character whose last_login_time is more
         than a day later than its deletion time, which a Deleted character cannot have.
   Any other character state is refused.

No switch overrides a refusal.
"""

from . import partition, restore
from .db import int_id, query_rows

ACTIVE, DELETED = "Active", "Deleted"


def decide(c, partitions_ok, partition_problems, location_known):
    """Pure decision. `c`: state, online (Offline|LoggingOut|Online), grace_future,
    logoff_future, login_after_delete. Returns {"allowed", "refusals", "notices"}."""
    refusals, notices = [], []
    if not location_known:
        refusals.append("an actor of the character has neither a partition nor a dimension: cannot tell where it runs")
    if not partitions_ok:
        if partition_problems:
            refusals.extend("partition %s %s (%s)" % tuple(p) for p in partition_problems)
        else:
            refusals.append("the partitions of the character's actors could not be shown to be down")
    if c["grace_future"]:
        refusals.append("reconnect grace period has not ended")
    if c["logoff_future"]:
        refusals.append("logoff persistence has not ended")
    state, online = c["state"], c["online"]
    if state == ACTIVE:
        if online != "Offline":
            refusals.append("character is Active and not Offline (status %s)" % online)
    elif state == DELETED:
        if c["login_after_delete"]:
            refusals.append("character is Deleted but logged in more than a day after its deletion")
        elif online != "Offline":
            notices.append("status says %s but the character is Deleted and every partition is down: stale" % online)
    else:
        refusals.append("character state %r is not Active or Deleted" % state)
    return {"allowed": not refusals, "refusals": refusals, "notices": notices}


def read_character(character_id):
    rows = query_rows(
        "select character_state::text, online_status::text, "
        "coalesce(reconnect_grace_period_end > (now() at time zone 'utc'), false), "
        "coalesce(logoff_persistence_end_time > (now() at time zone 'utc'), false), "
        "coalesce(last_login_time > (last_character_state_change at time zone current_setting('TimeZone')) "
        "         + interval '1 day', false), "
        "coalesce(player_controller_id::text, ''), coalesce(player_pawn_id::text, ''), "
        "coalesce(player_state_id::text, ''), coalesce(previous_server_partition_id::text, '') "
        "from dune.encrypted_player_state where id = %d" % int_id(character_id, "character id"))
    if len(rows) != 1:
        return None
    r = rows[0]
    flag = lambda v: v in ("t", "true", "True")
    return {"state": r[0], "online": r[1], "grace_future": flag(r[2]), "logoff_future": flag(r[3]),
            "login_after_delete": flag(r[4]),
            "actors": [int(x) for x in r[5:8] if x], "previous_partition": int(r[8]) if r[8] else None}


def locations(c):
    """(partition ids that could run the character, every actor located?)."""
    ids = set()
    if c["previous_partition"] is not None:
        ids.add(c["previous_partition"])
    present = [int(r[0]) for r in query_rows(
        "select id from dune.actors where id in (%s)" % ",".join(str(i) for i in c["actors"]))] if c["actors"] else []
    if not present:
        return ids, True          # no actor row left: nothing of the character can be running
    try:
        ids |= restore.partitions_of_roots(present)
    except restore.RestoreError:
        return ids, False
    return ids, True


def evaluate(character_id, partition_checker=None):
    """Read the character and decide. Returns None when the character row does not exist."""
    checker = partition_checker or partition.check_partitions
    c = read_character(character_id)
    if c is None:
        return None
    ids, known = locations(c)
    ok, results = checker(ids) if ids else (True, [])
    problems = [r for r in results if r[1] != partition.DOWN]
    verdict = decide(c, ok, problems, known)
    verdict["partitions"] = sorted(ids)
    return verdict

"""Read-only plan for a player (public spec 4.2 to 4.6).

`--player` takes `char:N` (a character row id, encrypted_player_state.id), `ctl:N` (a player
controller id) or a SteamID64. A bare number is ambiguous (both id spaces start at 1) and is
refused by the command line; the library keeps accepting it for the read-only plan. Characters are read from encrypted_player_state, never
from the player_state view, because the view shows active characters only and
the game's own delete is a soft delete (state 'Deleted', rows kept). Lookup by
SteamID64 is not in this slice (it needs the account to SteamID mapping).
"""

import hashlib
import re

from .db import int_id, query_rows
from . import handover
from .plan_base import SERVER_PLAYER_ID

RESERVED_IDENTITIES = (SERVER_PLAYER_ID, 900000101, 900000301)   # Server, GM, Message of the Day
GUILD_LEADER_ROLE = 100


class NoController(ValueError):
    pass


def _characters_of_account(account, query=None):
    q = query or query_rows
    rows = q("select id, player_controller_id, character_state::text, online_status::text, "
             "coalesce(to_char(last_login_time at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US'), '') "
             "from dune.encrypted_player_state "
             "where account_id = %d order by id" % account)
    for r in rows:
        if r[1] == "":
            raise NoController("character %s has no controller: the plan fails closed" % r[0])
    return [{"character_id": int(r[0]), "controller": int(r[1]), "state": r[2],
             "online": r[3], "last_login": r[4]} for r in rows]


_STEAM64 = re.compile(r"^7656119[0-9]{10}$")


def is_steam_id(ident):
    return bool(_STEAM64.match(str(ident).strip()))


def shown(ident):
    """How an id is printed: a SteamID64 only as a short hash, never in clear."""
    if is_steam_id(ident):
        return "steam:" + hashlib.sha256(str(ident).strip().encode("utf-8")).hexdigest()[:10]
    return str(ident)


def resolve_account(ident, query=None):
    q = query or query_rows
    text = str(ident).strip()
    for prefix, column in (("char:", "id"), ("ctl:", "player_controller_id")):
        if text.startswith(prefix):
            n = int_id(text[len(prefix):], "player id")
            accounts = sorted({int(r[0]) for r in q(
                "select account_id from dune.encrypted_player_state where %s = %d" % (column, n))})
            return accounts[0] if len(accounts) == 1 else None
    if is_steam_id(ident):
        # dune.accounts.platform_id with platform_name Steam (any letter case), the lookup the Console uses.
        rows = q(
            "select id from dune.accounts where lower(platform_name) = 'steam' and platform_id = '%s'"
            % str(ident).strip())
        return int(rows[0][0]) if len(rows) == 1 else None
    if not re.fullmatch(r"[0-9]{1,18}", text):
        raise ValueError("player id must be a SteamID64, char:N or ctl:N")
    n = int_id(ident, "player id")
    rows = q(
        "select account_id from dune.encrypted_player_state "
        "where id = %d or player_controller_id = %d" % (n, n))
    accounts = sorted({int(r[0]) for r in rows})
    return accounts[0] if len(accounts) == 1 else None


def _owned_things(controller, query=None):
    q = query or query_rows
    ids = ",".join(str(i) for i in RESERVED_IDENTITIES)
    rows = q(
        "select r.permission_actor_id, "
        "case when p.id is not null and p.building_type ilike '%%Totem%%' then 'base' "
        "     when v.id is not null then 'vehicle' "
        "     when p.id is not null then p.building_type else 'other' end, "
        "coalesce(pa.actor_name, ''), "
        "coalesce((select string_agg(r2.player_id::text, ',' order by r2.rank, r2.player_id) "
        "  from dune.permission_actor_rank r2 "
        "  where r2.permission_actor_id = r.permission_actor_id and r2.player_id <> r.player_id "
        "    and r2.player_id not in (%s) "
        "    and exists (select 1 from dune.encrypted_player_state s "
        "                where s.player_controller_id = r2.player_id and s.character_state::text = 'Active')), '') "
        "from dune.permission_actor_rank r "
        "left join dune.placeables p on p.id = r.permission_actor_id "
        "left join dune.vehicles v on v.id = r.permission_actor_id "
        "left join dune.permission_actor pa on pa.actor_id = r.permission_actor_id "
        "where r.player_id = %d and r.rank = 1 order by 2, 1" % (ids, controller))
    return [{"actor": int(r[0]), "kind": r[1], "name": r[2],
             "shared_with": [int(x) for x in r[3].split(",") if x]} for r in rows]


def plan_player(ident, query=None):
    q = query or query_rows
    account = resolve_account(ident, query)
    if account is None:
        return {"requested": shown(ident), "found": False,
                "problem": "no single character or controller with that id"}
    try:
        chars = _characters_of_account(account, query)
    except NoController as exc:
        return {"requested": shown(ident), "found": False, "problem": str(exc)}
    for c in chars:
        k = c["controller"]
        c["wallet"] = [{"currency": r[0], "balance": r[1]} for r in q(
            "select currency_id, balance from dune.player_virtual_currency_balances "
            "where player_controller_id = %d order by currency_id" % k)]
        c["guilds"] = [{"guild": int(r[0]), "role": int(r[1]),
                        "other_members": int(r[2])} for r in q(
            "select m.guild_id, m.role_id, (select count(*) from dune.guild_members o "
            "where o.guild_id = m.guild_id and o.player_id <> m.player_id) "
            "from dune.guild_members m where m.player_id = %d" % k)]
        c["owned"] = _owned_things(k, query)
        c["backed_up_bases"] = [{"backup": int(r[0]), "name": r[1], "actors": int(r[2])} for r in q(
            "select b.id, coalesce(b.base_backup_name, ''), "
            "(select count(*) from dune.base_backup_linked_actors l where l.id = b.id) "
            "from dune.base_backups b where b.player_id = %d order by b.id" % k)]
        cid = c["character_id"]
        c["stored_vehicles"] = (
            [{"vehicle": int(r[0]), "store": "backup tool"} for r in q(
                "select vehicle_id from dune.backup_vehicles where character_id = %d" % cid)]
            + [{"vehicle": int(r[0]), "store": "recovery"} for r in q(
                "select vehicle_id from dune.recovered_vehicles where character_id = %d order by 1" % cid)])
        c["loose_placeables"] = [{"actor": int(r[0]), "type": r[1]} for r in q(
            "select p.id, p.building_type from dune.placeables p "
            "where p.last_placed_by_player_id = %d and p.owner_entity_id is null "
            "and p.building_type not ilike '%%Totem%%' order by p.id" % k)]
        c["party_with_others"] = int(q(
            "select count(*) from dune.parties p join dune.party_members m on m.party_id = p.party_id "
            "where p.party_leader_id = %d and m.player_id <> %d" % (k, k))[0][0])
        c["loose_foreign_owner"] = [int(p["actor"]) for p in c["loose_placeables"] if q(
            "select 1 from dune.permission_actor_rank where permission_actor_id = %d and rank = 1 "
            "and player_id <> %d" % (p["actor"], k))]
        c["warnings"] = []
        if c["state"] == "Active" and c["online"].lower() not in ("offline", ""):
            c["warnings"].append("online: hard block (spec 4.3)")
        for g in c["guilds"]:
            if g["role"] == GUILD_LEADER_ROLE and g["other_members"] > 0:
                c["warnings"].append("leads guild %d with %d other members: needs --guild disband"
                                     % (g["guild"], g["other_members"]))
        if c["backed_up_bases"]:
            c["warnings"].append("%d backed-up base(s): hard block until each is named with --raw-only"
                                 % len(c["backed_up_bases"]))
        for t in c["owned"]:
            if t["shared_with"]:
                c["warnings"].append("%s %d is used by other active players %s: a base goes to the server, a vehicle blocks for now (spec 4.6)"
                                     % (t["kind"], t["actor"], t["shared_with"]))
    return {"requested": shown(ident), "found": True, "account": account, "characters": chars}


def _actor_ids(query, sql):
    return {int(r[0]) for r in query(sql) if r[0] != ""}


def delete_roots(plan, query=None, raw_only=False, partition_checker=None, batch_controllers=None):
    """What a player delete removes, from a plan: the single source for the backup, the delete and
    the sweep before commit (public spec 4.5). Returns
      {"characters": [...], "account": id, "actors": [...], "kinds": {kind: count},
       "blocks": [...], "notices": [...]}
    `blocks` are the hard blocks of spec 4.3 for this slice: while it has any, nothing is deleted.
    An Active character is NOT a block: an offline Active player is deletable by design (abandoned
    or banned players). What guards it is the online rule, the account lock, the verified backup and
    the typed confirmation of the plan (plan_view).
    Order of the group (spec 4.5) is the order of the kinds; the delete itself is one statement
    over all roots, in one transaction."""
    from . import online, plan_base          # online needs the database layer; keep imports local
    query = query or query_rows
    out = {"characters": [], "account": plan.get("account"), "actors": set(), "kinds": {},
           "blocks": [], "notices": [], "guild_disbands": set(), "guild_members": {}, "handovers": []}
    if not plan.get("found"):
        out["blocks"].append("player not found")
        out["actors"] = []
        return out
    kinds = out["kinds"]
    # Controllers of every player in this run: a guild whose members are all in it is disbanded first.
    batch = set(batch_controllers) if batch_controllers is not None else {c["controller"] for c in plan["characters"]}
    totems = []
    counts = out["counts"] = {"bases": 0, "vehicles": 0, "stored": 0, "loose": 0, "handover": 0}

    def add(kind, ids):
        ids = {int(i) for i in ids}
        fresh = ids - out["actors"]
        out["actors"] |= ids
        if fresh:
            kinds[kind] = kinds.get(kind, 0) + len(fresh)

    reserved_platform = query("select count(*) from dune.encrypted_accounts "
                              "where id = %d and platform_name = 'RedBlink Console'" % int(plan["account"]))
    if int(reserved_platform[0][0]):
        out["blocks"].append("account %d is a reserved console identity: never deleted" % int(plan["account"]))
    for c in plan["characters"]:
        out["characters"].append(c["character_id"])
        if c["controller"] in RESERVED_IDENTITIES:
            out["blocks"].append("character %d is a reserved identity (Server, GM or Message of the Day): "
                                 "never deleted" % c["character_id"])
        if c.get("party_with_others"):
            out["blocks"].append("character %d leads a party with %d other member(s): the game promotes a "
                                 "new leader, a raw delete would remove the party" % (
                                     c["character_id"], c["party_with_others"]))
        for a in c.get("loose_foreign_owner", []):
            out["blocks"].append("loose placeable %d has a rank-1 owner other than its placer" % a)
        verdict = online.evaluate(c["character_id"], partition_checker)
        if verdict is None:
            out["blocks"].append("character %d has no row" % c["character_id"])
        else:
            out["blocks"] += ["character %d: %s" % (c["character_id"], r) for r in verdict["refusals"]]
            out["notices"] += ["character %d: %s" % (c["character_id"], n) for n in verdict["notices"]]
        k = c["controller"]
        own = query("select player_controller_id, player_pawn_id, player_state_id "
                    "from dune.encrypted_player_state where id = %d" % c["character_id"])
        add("character actors", _actor_ids(query, "select id from dune.actors where id in (%s)" % ",".join(
            str(int(x)) for x in [k] + [v for v in own[0] if v != ""])))
        stored_ids = {v["vehicle"] for v in c["stored_vehicles"]}
        for t in c["owned"]:
            if t["actor"] in stored_ids:
                continue                      # a stored vehicle goes with its owner (spec 4.6.3)
            if t["shared_with"] and t["kind"] == "base":
                # Spec 4.6.1: the base stays and the Server identity owns it. Nothing of it is backed up
                # or deleted, so it is not counted among the bases or added to the actors.
                entry, why = handover.plan_one(t, k, query)
                if entry is None:
                    out["blocks"].append(why)
                else:
                    entry["with"] = list(t["shared_with"])
                    out["handovers"].append(entry)
                    counts["handover"] += 1
            elif t["shared_with"]:
                out["blocks"].append(
                    "%s %d is used by other active players %s: a shared vehicle's hand-over is not built yet"
                    % (t["kind"], t["actor"], t["shared_with"]))
            elif t["kind"] == "base":
                totems.append(t["actor"])
                counts["bases"] += 1
                base = plan_base.base_roots(t["actor"], query)
                if plan_base.foreign_pieces(t["actor"], base, query):
                    out["blocks"].append("a building of base %d holds pieces of another owner or of nobody"
                                         % t["actor"])
                add("standing bases", base)
            elif t["kind"] == "vehicle":
                counts["vehicles"] += 1
                add("vehicles in use", [t["actor"]])
            else:
                add("other owned things", [t["actor"]])
        for b in c["backed_up_bases"]:
            add("backed-up bases", _actor_ids(query, (
                "select actor_id from dune.base_backup_linked_actors where id = %d" % b["backup"])))
        if c["backed_up_bases"] and not raw_only:
            out["blocks"].append("character %d has %d backed-up base(s): name them with --raw-only"
                                 % (c["character_id"], len(c["backed_up_bases"])))
        counts["bases"] += len(c["backed_up_bases"])
        counts["stored"] += len(c["stored_vehicles"])
        counts["loose"] += len(c["loose_placeables"])
        add("stored vehicles", [v["vehicle"] for v in c["stored_vehicles"]])
        add("loose placeables", [p["actor"] for p in c["loose_placeables"]])
        for g in c["guilds"]:
            members = {int(r[0]) for r in query(
                "select player_id from dune.guild_members where guild_id = %d" % g["guild"])}
            if members <= batch:
                out["guild_disbands"].add(g["guild"])
            elif g["role"] == GUILD_LEADER_ROLE:
                out["blocks"].append(
                    "leads guild %d, which has %d member(s) outside this run: name them too, or hand the "
                    "guild over first" % (g["guild"], len(members - batch)))
            else:
                out["notices"].append(
                    "member of guild %d, which stays: the membership row goes with a raw delete (the game "
                    "would also notify the servers)" % g["guild"])
    out["actors"] = sorted(out["actors"])
    out["guild_disbands"] = sorted(out["guild_disbands"])
    out["guild_members"] = {g: sorted(int(r[0]) for r in query(
        "select player_id from dune.guild_members where guild_id = %d" % g)) for g in out["guild_disbands"]}
    if not out["actors"] and plan.get("found"):
        out["blocks"].append("the account has no actors, so there is nothing to back up or delete here")
    out["notices"] += _leftover_notices(plan, out["actors"], totems, query)
    return out


def _leftover_notices(plan, actors, totems, query):
    """Things a raw delete leaves that the game's own delete would have cleaned (spec 4.5: the plan
    says what may stay standing). Counts only; read-only."""
    mine = set(actors)
    notes = []
    for c in plan["characters"]:
        who = "character %d" % c["character_id"]
        tied = {int(r[0]) for r in query(
            "select distinct locator_actor_id from dune.player_respawn_locations where character_id = %d "
            "and locator_actor_id is not null and locator_actor_id in (select id from dune.actors)"
            % c["character_id"])} - mine
        if tied:
            notes.append("%s: %d actor(s) tied to it only by a respawn point stay standing" % (who, len(tied)))
        placed = {int(r[0]) for r in query(
            "select id from dune.placeables where last_placed_by_player_id = %d "
            "and building_type ilike '%%Totem%%'" % c["controller"])} - mine
        if placed:
            notes.append("%s: %d totem(s) it last placed are not its own and stay standing" % (who, len(placed)))
        orders = int(query("select count(*) from dune.dune_exchange_orders where owner_id = %d"
                           % c["controller"])[0][0])
        if orders:
            notes.append("%s: %d exchange order(s) go; their item rows stay in the exchange inventory"
                         % (who, orders))
    if totems:
        ids = ",".join(str(int(t)) for t in totems)
        n = int(query("select count(*) from dune.markers where payload_type::text = 'Permissions' "
                      "and marker_hash_id::bigint in (%s)" % ids)[0][0])
        if n:
            notes.append("%d base marker(s) of the deleted bases stay on the map (the game removes them "
                         "only when it deletes the base itself)" % n)
    return notes


def sweep(roots, controllers, query=None):
    """The collection of spec 4.5 run again after the delete: every tie the plan used. Returns what
    is still there ([] when nothing is), so the delete can refuse to commit."""
    query = query or query_rows
    left = []
    ids = ",".join(str(int(i)) for i in roots["actors"]) or "0"
    ctl = ",".join(str(int(i)) for i in controllers) or "0"
    chars = ",".join(str(int(i)) for i in roots["characters"]) or "0"
    checks = (
        ("actors", "select id from dune.actors where id in (%s)" % ids),
        ("rank-1 rows", "select permission_actor_id from dune.permission_actor_rank "
                        "where player_id in (%s) and rank = 1" % ctl),
        ("backed-up bases", "select id from dune.base_backups where player_id in (%s)" % ctl),
        ("backed-up base actors", "select id from dune.base_backup_linked_actors where actor_id in (%s)" % ids),
        ("stored vehicles", "select vehicle_id from dune.backup_vehicles where character_id in (%s)" % chars),
        ("vehicles in recovery", "select vehicle_id from dune.recovered_vehicles where character_id in (%s)" % chars),
        ("loose placeables", "select id from dune.placeables where last_placed_by_player_id in (%s) "
                             "and owner_entity_id is null and building_type not ilike '%%Totem%%'" % ctl),
        ("character rows", "select id from dune.encrypted_player_state where id in (%s)" % chars),
        ("actors of the account", "select id from dune.actors where owner_account_id = %d"
                                  % int(roots["account"])),
        ("account row", "select id from dune.encrypted_accounts where id = %d" % int(roots["account"])),
    )
    for name, sql in checks:
        n = len(query(sql))
        if n:
            left.append("%d %s" % (n, name))
    return left


def format_plan(plan):
    if not plan["found"]:
        return "PLAYER %s: %s" % (plan["requested"], plan["problem"])
    out = ["PLAYER account %d, %d character row(s)" % (plan["account"], len(plan["characters"]))]
    for c in plan["characters"]:
        owned = {}
        for t in c["owned"]:
            owned[t["kind"]] = owned.get(t["kind"], 0) + 1
        out += [
            "  character %d  controller %d  state %s  %s" % (
                c["character_id"], c["controller"], c["state"], c["online"]),
            "    wallet %d currenc%s, guild role(s) %s" % (
                len(c["wallet"]), "y" if len(c["wallet"]) == 1 else "ies",
                ",".join(str(g["role"]) for g in c["guilds"]) or "none"),
            "    owns %s" % (", ".join("%d %s" % (n, k) for k, n in sorted(owned.items())) or "nothing at rank 1"),
            "    backed-up bases %d, stored vehicles %d, loose placeables %d" % (
                len(c["backed_up_bases"]), len(c["stored_vehicles"]), len(c["loose_placeables"])),
        ]
        out += ["    WARNING " + w for w in c["warnings"]]
    return "\n".join(out)

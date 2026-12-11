"""Read-only plan for a base (public spec 4.1, 4.3, 4.4, 4.6, 5.3).

A base is identified by its totem actor. `--base` takes either the totem actor
id or the Console base id (dune.buildings.id); the Console resolves a base the
same way: building -> building_instances.owner_entity_id -> actor_fgl_entities
-> actors.
"""

from .db import int_id, query_rows

SERVER_PLAYER_ID = 900000201      # the reserved Server identity (Console systemPersonas.js)

ENTITY = ("(select min(x.entity_id) from dune.actor_fgl_entities x "
          "where x.actor_id = {actor} and x.slot_name = 'Actor')")


def resolve_totem(ident):
    """Return the totem actor id for a totem actor id or a Console base id, or None."""
    n = int_id(ident, "base id")
    totem = query_rows(
        "select a.id from dune.actors a join dune.placeables p on p.id = a.id "
        "where a.id = %d and p.building_type ilike '%%Totem%%'" % n)
    if totem:
        return int(totem[0][0])
    rows = query_rows(
        "select distinct a.id from dune.buildings b "
        "join dune.building_instances bi on bi.building_id = b.id "
        "join dune.actor_fgl_entities afe on afe.entity_id = bi.owner_entity_id "
        "join dune.actors a on a.id = afe.actor_id "
        "where b.id = %d" % n)
    return int(rows[0][0]) if len(rows) == 1 else None


def base_roots(totem, query=None):
    """Actors a base delete removes: the totem, its placeables and its building actors.
    `query` lets a caller run the reads inside its own transaction."""
    query = query or query_rows
    ent = ENTITY.format(actor=int_id(totem))
    ids = {int(totem)}
    ids.update(int(r[0]) for r in query(
        "select id from dune.placeables where owner_entity_id = %s" % ent))
    ids.update(int(r[0]) for r in query(
        "select distinct building_id from dune.building_instances where owner_entity_id = %s" % ent))
    return sorted(ids)


def foreign_pieces(totem, roots, query=None):
    """Pieces inside this base's building actors that belong to someone else or to nobody. A building
    actor is a root when ANY piece is the totem's, and all its pieces go with it."""
    query = query or query_rows
    ent = ENTITY.format(actor=int_id(totem))
    ids = ",".join(str(int_id(i)) for i in roots)
    return int(query(
        "select count(*) from dune.building_instances where building_id in (%s) "
        "and owner_entity_id is distinct from %s" % (ids, ent))[0][0])


def plan_base(ident):
    totem = resolve_totem(ident)
    if totem is None:
        return {"requested": str(ident), "found": False,
                "problem": "no base with that totem actor id or Console base id"}
    ent = ENTITY.format(actor=totem)
    head = query_rows(
        "select a.dimension_index, coalesce(a.partition_id::text, ''), "
        "coalesce(a.state::text, ''), coalesce(pa.actor_name, ''), p.building_type "
        "from dune.actors a join dune.placeables p on p.id = a.id "
        "left join dune.permission_actor pa on pa.actor_id = a.id "
        "where a.id = %d" % totem)[0]
    dim, part, state, name, btype = head
    pieces = int(query_rows(
        "select count(*) from dune.building_instances where owner_entity_id = %s" % ent)[0][0])
    placeables = int(query_rows(
        "select count(*) from dune.placeables where owner_entity_id = %s" % ent)[0][0])
    items = int(query_rows(
        "select count(*) from dune.items i join dune.inventories inv on inv.id = i.inventory_id "
        "where inv.actor_id in (select id from dune.placeables where owner_entity_id = %s)" % ent)[0][0])
    buildings = [int(r[0]) for r in query_rows(
        "select distinct building_id from dune.building_instances "
        "where owner_entity_id = %s order by 1" % ent)]
    ranks = [{"player": int(r[0]), "rank": int(r[1])} for r in query_rows(
        "select player_id, rank from dune.permission_actor_rank "
        "where permission_actor_id = %d order by rank, player_id" % totem)]
    backed_up = bool(query_rows(
        "select 1 from dune.base_backup_linked_actors where actor_id = %d limit 1" % totem)) \
        or state == "BaseBackup"
    owners = [r["player"] for r in ranks if r["rank"] == 1]
    plan = {
        "requested": str(ident), "found": True, "totem_actor": totem,
        "console_base_ids": buildings, "name": name, "type": btype,
        "dimension": int(dim), "partition": part or None, "state": state,
        "pieces": pieces, "placeables": placeables, "stored_items": items,
        "ranks": ranks, "owner": owners[0] if len(owners) == 1 else None,
        "owned_by_server": owners == [SERVER_PLAYER_ID],
        "backed_up": backed_up, "warnings": [],
    }
    if not owners:
        plan["warnings"].append("no rank-1 owner: the Console exporter cannot make a JSON; "
                                "deleting needs --raw-only (spec 5.3)")
    if len(owners) > 1:
        plan["warnings"].append("more than one rank-1 row on this base")
    if backed_up:
        plan["warnings"].append("picked up with the base tool (state BaseBackup): "
                                "no JSON export; deleting needs --raw-only (spec 5.3, 4.4)")
    if pieces == 0 and placeables == 0:
        plan["warnings"].append("empty totem: no pieces and no placeables")
    return plan


def format_plan(plan):
    if not plan["found"]:
        return "BASE %s: %s" % (plan["requested"], plan["problem"])
    lines = [
        "BASE totem %d  Console base id(s) %s  %s" % (
            plan["totem_actor"], ",".join(map(str, plan["console_base_ids"])) or "-",
            ('"%s"' % plan["name"]) if plan["name"] else "(unnamed)"),
        "  where       dimension %d  partition %s  state %s" % (
            plan["dimension"], plan["partition"] or "none", plan["state"] or "-"),
        "  contents    %d pieces, %d placeables, %d stored item rows" % (
            plan["pieces"], plan["placeables"], plan["stored_items"]),
        "  permissions %s" % (", ".join("player %d rank %d" % (r["player"], r["rank"])
                                         for r in plan["ranks"]) or "none"),
    ]
    for w in plan["warnings"]:
        lines.append("  WARNING     " + w)
    return "\n".join(lines)

"""What deleting some actors takes with it: the foreign-key closure (public spec 4.1).

The tool does not keep a list of tables. It reads the database's foreign keys and
works out, from the actors to be deleted, every table whose rows go with them
(ON DELETE CASCADE, followed to any depth) and every table whose rows survive
but lose a reference (ON DELETE SET NULL). A table a game update adds is
therefore backed up and counted without a code change.

One extra edge is not a foreign key: deleting a row of actor_fgl_entities fires a
trigger that deletes the matching fgl_entities row (spec 4.1, entity rows).

The result is one read-only SELECT, so the counts and the rows come from a single
snapshot even on a live database.
"""

import re

from .db import int_id, query_rows

# (child table, child column(s), parent table, parent column(s), kind) not expressed as a foreign key.
TRIGGER_EDGES = (
    ("fgl_entities", ("entity_id",), "actor_fgl_entities", ("entity_id",), "c"),
)


class ClosureError(Exception):
    pass


def read_fks(query=None):
    """All foreign keys of schema dune: (child, child_cols, parent, parent_cols, action).
    `query` lets a caller read them inside its own transaction."""
    rows = (query or query_rows)(
        "select c.conrelid::regclass::text, "
        "(select string_agg(a.attname, ',' order by k.ord) from unnest(c.conkey) with ordinality k(attnum, ord) "
        "   join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum), "
        "c.confrelid::regclass::text, "
        "(select string_agg(a.attname, ',' order by k.ord) from unnest(c.confkey) with ordinality k(attnum, ord) "
        "   join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.attnum), "
        "c.confdeltype::text "
        "from pg_constraint c join pg_namespace n on n.oid = c.connamespace "
        "where c.contype = 'f' and n.nspname = 'dune' order by 1, 2, 3")
    out = []
    for child, ccols, parent, pcols, action in rows:
        out.append((child.replace("dune.", "", 1), tuple(ccols.split(",")),
                    parent.replace("dune.", "", 1), tuple(pcols.split(",")), action))
    return out


def foreign_schema_fks(query=None):
    """Foreign keys whose child table is OUTSIDE schema dune but whose parent is inside it:
    [(child "schema.table", parent, action)]. A cascade or set-null key like that would change
    rows the closure walk (which reads schema dune only) neither backs up nor counts."""
    query = query or query_rows
    rows = query(
        "select cn.nspname || '.' || cc.relname, pc.relname, c.confdeltype::text "
        "from pg_constraint c join pg_class cc on cc.oid = c.conrelid "
        "join pg_namespace cn on cn.oid = cc.relnamespace "
        "join pg_class pc on pc.oid = c.confrelid join pg_namespace pn on pn.oid = pc.relnamespace "
        "where c.contype = 'f' and pn.nspname = 'dune' and cn.nspname <> 'dune' order by 1, 2")
    return [(r[0], r[1], r[2]) for r in rows]


def check_foreign_schemas(reach_tables, query=None):
    """Refuse when a key from another schema can change rows of a table the delete reaches."""
    bad = [(child, parent, action) for child, parent, action in foreign_schema_fks(query)
           if parent in reach_tables and action in ("c", "n", "d")]
    if bad:
        raise ClosureError("a foreign key from outside schema dune would change rows the backup does not "
                           "cover: " + "; ".join("%s -> %s" % (c, p) for c, p, _ in bad))


def read_pks():
    rows = query_rows(
        "select i.indrelid::regclass::text, string_agg(a.attname, ',' order by x.ord) "
        "from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace "
        "cross join lateral unnest(i.indkey) with ordinality x(attnum, ord) "
        "join pg_attribute a on a.attrelid = i.indrelid and a.attnum = x.attnum "
        "where i.indisprimary and n.nspname = 'dune' group by 1")
    return {t.replace("dune.", "", 1): tuple(c.split(",")) for t, c in rows}


def reach(fks, root="actors"):
    """Table-level reach from `root`: one table name, or several (a player delete starts from the
    actors table AND from the character rows, accounts and so on; slice 4).

    Returns (deleted, nulled, cascade_edges): `deleted` is the set of tables whose rows go with
    the root's rows, `nulled` the list of (table, columns, parent, parent columns) whose rows stay
    but lose the reference, `cascade_edges` the edges to follow. Foreign keys can form cycles
    (inventories and items point at each other), so no table order is promised. Raises
    ClosureError for a NO ACTION / RESTRICT edge that would block the delete, or an action the
    tool does not understand."""
    edges = list(fks) + list(TRIGGER_EDGES)
    roots = [root] if isinstance(root, str) else list(root)
    if not roots:
        raise ClosureError("no root table")
    deleted = set(roots)
    cascade, nulled, blocking = [], [], []
    queue = list(dict.fromkeys(roots))
    while queue:
        parent = queue.pop(0)
        for child, ccols, par, pcols, action in edges:
            if par != parent:
                continue
            if action == "c":
                cascade.append((child, ccols, par, pcols))
                if child not in deleted:
                    deleted.add(child)
                    queue.append(child)
            elif action == "n":
                nulled.append((child, ccols, par, pcols))
            elif action in ("a", "r"):
                blocking.append((child, ccols, par))
            else:
                raise ClosureError("unknown foreign-key action %r on %s" % (action, child))
    for child, ccols, par in blocking:
        # fine when the child rows are deleted in the same run (entity rows, deleted by their trigger)
        if child not in deleted:
            raise ClosureError(
                "%s.%s references %s with NO ACTION/RESTRICT and is not deleted with it: deleting "
                "the actors would fail or needs a rule this tool does not have"
                % (child, ",".join(ccols), par))
    return deleted, nulled, cascade


def _lit(value):
    return "'" + str(value).replace("'", "''") + "'"


def _tuple_sql(rows):
    return ",".join("(" + ",".join(_lit(v) for v in r) + ")" for r in rows)


def _tids(keys):
    """A list of ctid keys as an SQL array literal."""
    return "array[" + ",".join(_lit(k[0]) for k in keys) + "]::tid[]"


def _chunks(items, n=400):
    items = list(items)
    for i in range(0, len(items), n):
        yield items[i:i + n]


def _refs(snap, table, cols, keys):
    """Values of `cols` for the rows `keys` (ctid keys) of `table`."""
    out = set()
    for part in _chunks(keys):
        out.update(tuple(r) for r in snap.query(
            "select %s from dune.%s where ctid = any(%s)" % (",".join(cols), table, _tids(part))))
    return out


_IDENT = re.compile(r"^[a-z_][a-z0-9_]*$")


def collect(snap, root_actor_ids, fks=None):
    """The closure of some actors (a base): see collect_roots."""
    return collect_roots(snap, [("actors", "id", root_actor_ids)], fks, strict=False)


def collect_roots(snap, roots, fks=None, strict=True):
    """Walk the closure in the snapshot `snap` (db.Snapshot).

    `roots` is a list of (table, key column, ids): the rows to delete first. A base starts from
    actors only. A player starts from several tables, because deleting a player's actors does not
    delete the character row (encrypted_player_state points at them with SET NULL) and the
    character, account and wallet rows are not reached from any actor. `strict` makes a root id
    that is not in the database an error (a plan that names a row that is gone must not go on).

    Rows are identified by ctid, which is stable inside one snapshot; many game tables have no
    primary key (building_instances, permission_actor_rank, actor_fgl_entities ...). The ids are
    only meaningful for dumping the rows in the same snapshot, never across runs.

    Returns {"deleted": {table: set of (ctid,)}, "nulled": {(table, cols): set of (ctid,)}}."""
    fks = fks if fks is not None else read_fks()
    roots = [(t, c, sorted({int_id(i) for i in ids})) for t, c, ids in roots]
    roots = [r for r in roots if r[2]]
    if not roots:
        raise ClosureError("nothing to delete")
    for table, col, _ in roots:
        if not (_IDENT.match(table) and _IDENT.match(col)):
            raise ClosureError("bad root table or column name")
    tables, nulled_edges, cascade = reach(fks, [r[0] for r in roots])
    deleted = {t: set() for t in tables}
    frontier = {}
    for table, col, ids in roots:
        found = [r[0] for r in snap.query("select ctid::text from dune.%s where %s in (%s)" % (
            table, col, ",".join(str(i) for i in ids)))]
        if strict and len(found) != len(ids):
            raise ClosureError("%d of %d %s row(s) named as roots are not in the database" % (
                len(ids) - len(found), len(ids), table))
        keys = {(c,) for c in found}
        deleted[table] |= keys
        frontier.setdefault(table, set()).update(keys)
    while frontier:
        nxt = {}
        for child, ccols, par, pcols in cascade:
            fresh = frontier.get(par)
            if not fresh:
                continue
            for part in _chunks(_refs(snap, par, pcols, fresh)):
                for r in snap.query("select ctid::text from dune.%s where (%s) in (%s)" % (
                        child, ",".join(ccols), _tuple_sql(part))):
                    key = (r[0],)
                    if key not in deleted[child]:
                        deleted[child].add(key)
                        nxt.setdefault(child, set()).add(key)
        frontier = nxt
    nulled = {}
    for child, ccols, par, pcols in nulled_edges:
        hits = set()
        for part in _chunks(_refs(snap, par, pcols, deleted.get(par, set()))):
            hits.update((r[0],) for r in snap.query(
                "select ctid::text from dune.%s where (%s) in (%s)" % (
                    child, ",".join(ccols), _tuple_sql(part))))
        hits -= deleted.get(child, set())      # rows that are deleted anyway need no put-back
        if hits:
            nulled[(child, ccols)] = hits
    return {"deleted": deleted, "nulled": nulled}


def count_present(snap, deleted):
    """How many of the rows of a collected closure ({table: {(ctid,)}}) are still visible in `snap`.
    After the DELETE this must be 0 for every table: with equal per-table counts it proves the rows
    that went are the rows that were backed up."""
    present = {}
    for table, keys in deleted.items():
        n = 0
        for part in _chunks(sorted(keys)):
            n += int(snap.query("select count(*) from dune.%s where ctid = any(%s)" % (table, _tids(part)))[0][0])
        if n:
            present[table] = n
    return present

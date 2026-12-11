"""Schema check (public spec 7.3).

The tool fingerprints the columns of every table it reads or writes and compares
them with the layout it was tested against (schema-compat.json, next to this
file). A mismatch stops the run and names the table and the columns.
"""

import hashlib
import json
import os
import re

from .db import query_rows

# Every table this slice reads. Later slices add the tables they write.
TABLES = (
    "actors", "actor_fgl_entities", "buildings", "building_instances",
    "placeables", "inventories", "items", "permission_actor",
    "permission_actor_rank", "map_names", "base_backups",
    "base_backup_linked_actors", "backup_vehicles", "recovered_vehicles",
    "encrypted_player_state", "guild_members", "player_virtual_currency_balances",
    "vehicles", "accounts",
)

COMPAT_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "schema-compat.json")


def read_columns(tables=TABLES):
    """Return {table: ["column type", ...]} as the database has it now."""
    names = ",".join("'%s'" % t for t in tables)   # constants above, not user input
    rows = query_rows(
        "select table_name, column_name || ' ' || data_type || ' ' || udt_name || ' ' || is_nullable "
        "from information_schema.columns "
        "where table_schema = 'dune' and table_name in (%s) "
        "order by table_name, ordinal_position" % names)
    found = {t: [] for t in tables}
    for table, column in rows:
        found[table].append(column)
    return found


def fingerprint(columns):
    return hashlib.sha256("\n".join(columns).encode("utf-8")).hexdigest()


def snapshot(tables=TABLES):
    cols = read_columns(tables)
    return {t: {"sha256": fingerprint(c), "columns": c} for t, c in cols.items()}


def compare(current, tested):
    """Return a list of human-readable problems; empty means the layout matches."""
    problems = []
    for table in sorted(set(current) | set(tested)):
        have = current.get(table, {}).get("columns", [])
        want = tested.get(table, {}).get("columns", [])
        if not have and want:
            problems.append("table %s is missing" % table)
        elif have and not want:
            problems.append("table %s is not in the tested layout" % table)
        elif have != want:
            added = [c for c in have if c not in want]
            gone = [c for c in want if c not in have]
            problems.append("table %s differs: new columns %s, missing columns %s"
                            % (table, added or "none", gone or "none"))
    return problems


def load_tested(path=COMPAT_FILE):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)["tables"]


def write_tested(path=COMPAT_FILE, note=""):
    data = {"note": note or "Columns the tool was tested against. Regenerate with: dune delete schema write",
            "tables": snapshot()}
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=1, sort_keys=True)
        handle.write("\n")
    return data


def check(path=COMPAT_FILE):
    """Return problems for the live database against the tested layout."""
    return compare(snapshot(), load_tested(path))


def column_names(tables):
    """{table: [column names in order]} for any tables of schema dune (names come from the backup,
    so they are matched against the catalog, never put into SQL unchecked)."""
    from .db import query_rows
    want = sorted(set(tables))
    for t in want:
        if not re.fullmatch(r"[a-z_][a-z0-9_]*", t):
            raise ValueError("bad table name %r" % t)
    names = ",".join("'%s'" % t for t in want)
    rows = query_rows(
        "select table_name, column_name from information_schema.columns "
        "where table_schema = 'dune' and table_name in (%s) order by table_name, ordinal_position" % names)
    out = {t: [] for t in want}
    for t, c in rows:
        out[t].append(c)
    return out


def table_fingerprints(tables):
    """{table: sha256 of its column list (name, type, underlying type, nullability)}."""
    from .db import query_rows
    want = sorted(set(tables))
    for t in want:
        if not re.fullmatch(r"[a-z_][a-z0-9_]*", t):
            raise ValueError("bad table name %r" % t)
    cols = read_columns(want)
    return {t: fingerprint(cols[t]) for t in want}

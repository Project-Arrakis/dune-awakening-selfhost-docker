"""Pinned list of the triggers and rules on the tables a delete or restore touches.

A restore runs with session_replication_role = replica, so the game's user triggers do NOT fire
for the rows it puts back; a delete runs with them on. Either way the tool's result is only the
tested one if the triggers are the reviewed ones. trigger-allowlist.json pins every user trigger on
the tables the foreign-key closure can reach by table, name, enabled state, a hash of its
definition and a hash of its function's source. Any difference (a new, changed, disabled or
missing trigger, or any rule) refuses the run. Regenerate the file only after reading the new
trigger: `python3 -m delete_tool triggers write`.
"""

import json
import os
import re

from .db import query_rows as _default_query

ALLOWLIST_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "trigger-allowlist.json")

# What each known trigger does and what the tool does about it (shown in the report).
NOTES = {
    "actor_fgl_entities_cleanup_orphaned_entities":
        "deletes the fgl_entities row of a removed actor_fgl_entities row; fires on delete; "
        "the restore re-inserts the entity rows itself",
    "console_market_history_capture":
        "copies fulfilled market orders into the market history; deliberately skipped on restore "
        "(it would write the history a second time)",
    "trg_item_audit":
        "logs item changes of two special inventories only; a base never owns them; not fired on restore",
    "landsraad_tasks_house_rewards_changed":
        "player closures only (Landsraad rewards); analyse before a player restore; not fired on restore",
    "landsraad_tasks_process_house_rewards":
        "player closures only (Landsraad contributions); analyse before a player restore; not fired on restore",
}


class TriggerError(RuntimeError):
    pass


def _names(tables):
    want = sorted(set(tables))
    for t in want:
        if not re.fullmatch(r"[a-z_][a-z0-9_]*", t):
            raise ValueError("bad table name %r" % t)
    return want, ",".join("'%s'" % t for t in want)


# Tables reviewed triggers write into: their own triggers are pinned too.
EXTRA_TABLES = {"item_audit_log"}


def read_triggers(tables, query=None):
    """[{table, name, enabled, def_sha, func_sha}] for the user triggers on these dune tables.
    def_sha hashes the trigger's catalog fields (type, function, arguments, columns, condition, timing)
    built from the catalog, not from pg_get_triggerdef, whose text depends on the search_path. The
    WHEN condition is hashed as its stored node tree: pg_get_expr cannot print a condition that uses
    both OLD and NEW, and the tree keeps OLD and NEW apart;
    func_sha hashes the whole function definition: source, search_path setting, security mode, language."""
    query_rows = query or _default_query
    want, names = _names(tables)
    if not want:
        return []
    rows = query_rows(
        "select c.relname, t.tgname, t.tgenabled, "
        "encode(sha256(convert_to(concat_ws('|', t.tgtype, pn.nspname, p.proname, encode(t.tgargs, 'hex'), "
        "t.tgattr::text, coalesce(t.tgqual::text, ''), t.tgdeferrable, t.tginitdeferred, "
        "coalesce(t.tgoldtable, ''), coalesce(t.tgnewtable, '')), 'UTF8')), 'hex'), "
        "encode(sha256(convert_to(pg_get_functiondef(p.oid), 'UTF8')), 'hex') "
        "from pg_trigger t join pg_class c on c.oid = t.tgrelid "
        "join pg_namespace n on n.oid = c.relnamespace join pg_proc p on p.oid = t.tgfoid "
        "join pg_namespace pn on pn.oid = p.pronamespace "
        "where n.nspname = 'dune' and not t.tgisinternal and c.relname in (%s) "
        "order by c.relname, t.tgname" % names)
    return [{"table": r[0], "name": r[1], "enabled": r[2], "def_sha": r[3], "func_sha": r[4]} for r in rows]


def read_disabled_constraint_triggers(tables, query=None):
    """[(table, trigger)] for the foreign-key triggers of these tables that are not in their normal
    enabled state: a disabled one means a cascade silently does not happen."""
    query_rows = query or _default_query
    want, names = _names(tables)
    if not want:
        return []
    return [(r[0], r[1]) for r in query_rows(
        "select c.relname, t.tgname from pg_trigger t join pg_class c on c.oid = t.tgrelid "
        "join pg_namespace n on n.oid = c.relnamespace "
        "where n.nspname = 'dune' and t.tgisinternal and t.tgconstraint <> 0 and t.tgenabled <> 'O' "
        "and c.relname in (%s) order by 1, 2" % names)]


def read_rules(tables, query=None):
    """[(table, rule)] for rewrite rules on these dune tables (a rule can change what a delete does)."""
    query_rows = query or _default_query
    want, names = _names(tables)
    if not want:
        return []
    return [(r[0], r[1]) for r in query_rows(
        "select tablename, rulename from pg_rules where schemaname = 'dune' and tablename in (%s) "
        "order by 1, 2" % names)]


def write_allowlist(tables, path=ALLOWLIST_FILE):
    live = read_triggers(set(tables) | EXTRA_TABLES)
    data = {"format": 1, "triggers": [dict(t, note=NOTES.get(t["name"], "")) for t in live]}
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, indent=1, sort_keys=True)
        f.write("\n")
    return data


def load_allowlist(path=ALLOWLIST_FILE):
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if data.get("format") != 1:
        raise TriggerError("unknown trigger allowlist format")
    return data["triggers"]


def check(tables, path=ALLOWLIST_FILE, query=None):
    """Compare the live triggers and rules on `tables` (and the tables reviewed triggers write to)
    with the pinned list. `query` runs the reads inside the caller's own transaction.
    Returns report lines (one per pinned trigger); raises TriggerError on any difference."""
    pinned = {(t["table"], t["name"]): t for t in load_allowlist(path)}
    want = set(tables) | EXTRA_TABLES
    live = {(t["table"], t["name"]): t for t in read_triggers(want, query)}
    problems = []
    for key, t in sorted(live.items()):
        p = pinned.get(key)
        if p is None:
            problems.append("unreviewed trigger %s.%s" % key)
        elif t["enabled"] != "O":
            problems.append("trigger %s.%s is not in its normal enabled state" % key)
        elif (t["def_sha"], t["func_sha"]) != (p["def_sha"], p["func_sha"]):
            problems.append("trigger %s.%s changed since it was reviewed" % key)
    for key in sorted(k for k in pinned if k[0] in want and k not in live):
        problems.append("reviewed trigger %s.%s is missing" % key)
    for table, rule in read_rules(want, query):
        problems.append("rule %s on %s" % (rule, table))
    for table, name in read_disabled_constraint_triggers(want, query):
        problems.append("foreign-key trigger %s on %s is disabled" % (name, table))
    if problems:
        raise TriggerError("trigger check failed: " + "; ".join(problems))
    return ["%s.%s: %s" % (t["table"], t["name"], t.get("note") or "reviewed")
            for k, t in sorted(pinned.items()) if k in live]

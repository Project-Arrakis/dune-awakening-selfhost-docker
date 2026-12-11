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

from .db import query_rows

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


def read_triggers(tables):
    """[{table, name, enabled, def_sha, func_sha}] for the user triggers on these dune tables."""
    want, names = _names(tables)
    if not want:
        return []
    rows = query_rows(
        "select c.relname, t.tgname, t.tgenabled, "
        "encode(sha256(convert_to(pg_get_triggerdef(t.oid, true), 'UTF8')), 'hex'), "
        "encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') "
        "from pg_trigger t join pg_class c on c.oid = t.tgrelid "
        "join pg_namespace n on n.oid = c.relnamespace join pg_proc p on p.oid = t.tgfoid "
        "where n.nspname = 'dune' and not t.tgisinternal and c.relname in (%s) "
        "order by c.relname, t.tgname" % names)
    return [{"table": r[0], "name": r[1], "enabled": r[2], "def_sha": r[3], "func_sha": r[4]} for r in rows]


def read_rules(tables):
    """[(table, rule)] for rewrite rules on these dune tables (a rule can change what a delete does)."""
    want, names = _names(tables)
    if not want:
        return []
    return [(r[0], r[1]) for r in query_rows(
        "select tablename, rulename from pg_rules where schemaname = 'dune' and tablename in (%s) "
        "order by 1, 2" % names)]


def write_allowlist(tables, path=ALLOWLIST_FILE):
    live = read_triggers(tables)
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


def check(tables, path=ALLOWLIST_FILE):
    """Compare the live triggers and rules on `tables` with the pinned list.
    Returns report lines (one per pinned trigger); raises TriggerError on any difference."""
    pinned = {(t["table"], t["name"]): t for t in load_allowlist(path)}
    want = set(tables)
    live = {(t["table"], t["name"]): t for t in read_triggers(want)}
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
    for table, rule in read_rules(want):
        problems.append("rule %s on %s" % (rule, table))
    if problems:
        raise TriggerError("trigger check failed: " + "; ".join(problems))
    return ["%s.%s: %s" % (t["table"], t["name"], t.get("note") or "reviewed")
            for k, t in sorted(pinned.items()) if k in live]

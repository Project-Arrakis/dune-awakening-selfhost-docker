"""Pin the game functions a delete calls (public spec 7): a function whose body changed since it was
reviewed refuses the delete, like a changed trigger does.

The hash is over pg_get_functiondef (source, language, security mode, settings). The reviewed list
is function-allowlist.json; regenerate it only after reading what changed."""

import json
import os

from .db import query_rows

ALLOWLIST_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "function-allowlist.json")

# What `dune.disband_guild` runs: it takes the guilds advisory lock, deletes the guilds row (members,
# invites and Landsraad guild rows follow by foreign key) and sends pg_notify to the servers.
GUILD_DISBAND = ("dune.disband_guild(bigint)", "dune.guilds_get_exclusive_operation_lock()")


class FunctionError(Exception):
    pass


def read(signatures, query=None):
    q = query or query_rows
    out = {}
    for sig in signatures:
        # Hashed in SQL: the definition has many lines and the row reader splits on newlines.
        rows = q("select encode(sha256(convert_to(pg_get_functiondef(to_regprocedure('%s')), 'UTF8')), 'hex')"
                 % sig.replace("'", ""))
        if not rows or not rows[0] or len(rows[0][0]) != 64:
            raise FunctionError("function %s does not exist" % sig)
        out[sig] = rows[0][0]
    return out


def write_allowlist(signatures, path=ALLOWLIST_FILE):
    data = {"format": 1, "functions": read(signatures)}
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, indent=1, sort_keys=True)
        f.write("\n")
    return data


def check(signatures, path=ALLOWLIST_FILE, query=None):
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if data.get("format") != 1:
        raise FunctionError("unknown function allowlist format")
    live = read(signatures, query)
    bad = [sig for sig in signatures if data["functions"].get(sig) != live[sig]]
    if bad:
        raise FunctionError("function(s) changed since they were reviewed (or are not pinned): " + ", ".join(bad))

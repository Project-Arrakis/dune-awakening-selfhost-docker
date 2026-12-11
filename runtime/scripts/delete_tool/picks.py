"""Where a run's player list can come from besides --player: a guild, a last-login date, the Console's
ban list. All read-only; each returns char:N idents (one per account, any character of it) and a short
description for the plan. Nothing selects by character name.

The ban list is the Console's runtime/generated/player-bans.json (console/api/src/services/playerBans.js):
{"bans": {FLS id: entry}}. The key is the account's stable FLS id, which is dune.encrypted_accounts."user".
Entries are never printed (they carry names and reasons)."""

import datetime
import json
import os
import re

from .db import int_id, query_rows

_ROOT = os.path.abspath(__file__)
for _ in range(4):                      # delete_tool, scripts, runtime, the repository root
    _ROOT = os.path.dirname(_ROOT)
DEFAULT_BAN_FILE = os.path.join(_ROOT, "runtime", "generated", "player-bans.json")
_FLS = re.compile(r"^[A-Fa-f0-9]{15,64}$")
_NOT_RESERVED = "coalesce(a.platform_name, '') <> 'RedBlink Console'"


def _idents(rows):
    return ["char:%d" % int(r[0]) for r in rows]


def by_guild(guilds, query=None):
    q = query or query_rows
    found, lines = [], []
    for g in guilds:
        g = int_id(g, "guild id")
        rows = q("select min(s.id) from dune.guild_members m join dune.encrypted_player_state s "
                 "on s.player_controller_id = m.player_id where m.guild_id = %d group by s.account_id "
                 "order by 1" % g)
        if not rows:
            raise ValueError("guild %d has no members with a character" % g)
        total = int(q("select count(*) from dune.guild_members where guild_id = %d" % g)[0][0])
        found += _idents(rows)
        lines.append("guild %d: %d player(s)%s" % (g, len(rows), (
            "; %d member(s) have no character and are not listed" % (total - len(rows))
            if total > len(rows) else "")))
    return found, lines


def inactive_since(date_text, include_never=False, query=None):
    """Accounts whose NEWEST last login (over all their characters) is before the date and that have no
    Active character online. Accounts that never logged in only with include_never."""
    q = query or query_rows
    try:
        day = datetime.date.fromisoformat(str(date_text))
    except ValueError:
        raise ValueError("--inactive-since must be a date like 2026-09-01")
    lit = day.isoformat()
    cut = "(timestamp '%s 00:00' at time zone 'UTC')" % lit          # the cut-off is midnight UTC, not session time
    never = " or max(s.last_login_time) is null" if include_never else ""
    base = ("from dune.encrypted_player_state s join dune.encrypted_accounts a on a.id = s.account_id "
            "where " + _NOT_RESERVED + " group by s.account_id having "
            "bool_and(not (s.character_state::text = 'Active' and s.online_status::text <> 'Offline'))")
    rows = q("select min(s.id) " + base + " and (max(s.last_login_time) < %s%s) order by 1" % (cut, never))
    later = int(q("select count(*) from (select 1 " + base + " and max(s.last_login_time) >= %s) t" % cut)[0][0])
    lines = ["inactive since %s UTC: %d account(s); %d account(s) with a login on or after that date are excluded"
             % (lit, len(rows), later)]
    if not include_never:
        lines.append("accounts that never logged in are not included (add --include-never-logged-in)")
    return _idents(rows), lines


def banned(path=None, query=None):
    q = query or query_rows
    path = path or DEFAULT_BAN_FILE
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        bans = data["bans"]
        if not isinstance(bans, dict):
            raise TypeError
    except FileNotFoundError:
        raise ValueError("the ban file %s does not exist: nothing is selected" % os.path.basename(path))
    except (OSError, ValueError, KeyError, TypeError):
        raise ValueError("the ban file %s cannot be read as a Console ban list: nothing is selected"
                         % os.path.basename(path))
    keys = sorted({k.strip().lower() for k in bans if isinstance(k, str) and _FLS.match(k.strip())})
    rows = []
    for i in range(0, len(keys), 300):
        lits = ",".join("'%s'" % k for k in keys[i:i + 300])
        rows += q("select min(s.id) from dune.encrypted_accounts a join dune.encrypted_player_state s "
                  "on s.account_id = a.id where lower(trim(a.\"user\")) in (%s) and %s group by a.id order by 1"
                  % (lits, _NOT_RESERVED))
    skipped = len([k for k in bans if not (isinstance(k, str) and _FLS.match(k.strip()))])
    return _idents(rows), ["bans: %d entr%s in the ban list, %d with an account here%s" % (
        len(keys), "y" if len(keys) == 1 else "ies", len(rows),
        "; %d entr%s with an unusable id skipped" % (skipped, "y" if skipped == 1 else "ies") if skipped else "")]

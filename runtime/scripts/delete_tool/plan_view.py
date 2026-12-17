"""The listing an operator reads before deleting players, and the confirmation that follows it.

One entry per account ("player"). Active players are listed first and counted in the summary; the
summary line is the LAST thing printed before the prompt, so it is never scrolled off by a long list.
The plan hash binds a confirmation to what was listed: the apply refuses if the plan changed.

Players are shown as steam:<hash> (a short hash of the SteamID64) or acct:<hash> of the account id;
never a character name, never a SteamID in clear.
"""

import hashlib
import json

from . import plan_player
from .db import query_rows


def account_label(account, query=None):
    q = query or query_rows
    rows = q("select lower(coalesce(platform_name, '')), coalesce(platform_id, '') from dune.accounts "
             "where id = %d" % int(account))
    if rows and rows[0][0] == "steam" and plan_player.is_steam_id(rows[0][1]):
        return plan_player.shown(rows[0][1])
    return "acct:" + hashlib.sha256(str(int(account)).encode("utf-8")).hexdigest()[:10]


def collect(idents, partition_checker=None, raw_only=False, query=None):
    """Plan and delete_roots for each ident. Returns [{"ident", "plan", "roots", "entry"}]. A guild whose
    members are all in the run is disbanded as its own step first (roots["guild_disbands"])."""
    plans = [plan_player.plan_player(ident, query) for ident in idents]
    batch = {c["controller"] for p in plans if p.get("found") for c in p["characters"]}
    out = []
    for ident, plan in zip(idents, plans):
        roots = plan_player.delete_roots(plan, query, raw_only=raw_only, partition_checker=partition_checker,
                                         batch_controllers=batch)
        out.append({"ident": ident, "plan": plan, "roots": roots, "entry": entry(plan, roots, query)})
    return out


def entry(plan, roots, query=None):
    if not plan.get("found"):
        return {"label": plan_player.shown(plan["requested"]), "account": None, "active": False,
                "last_login": "", "counts": {}, "guilds": [], "characters": [], "actors_sha": "",
                "blocks": list(roots["blocks"]), "notices": [], "guild_disbands": []}
    chars = plan["characters"]
    return {
        "label": account_label(plan["account"], query),
        "account": int(plan["account"]),
        "active": any(c["state"] == "Active" for c in chars),
        "last_login": max((c["last_login"][:10] for c in chars if c["last_login"]), default=""),
        "counts": dict(roots.get("counts", {})),
        "guilds": sorted({g["guild"] for c in chars for g in c["guilds"]}),
        "characters": sorted([c["character_id"], c["state"]] for c in chars),
        "actors_sha": hashlib.sha256(",".join(str(i) for i in roots["actors"]).encode("ascii")).hexdigest(),
        "blocks": list(roots["blocks"]),
        "notices": list(roots["notices"]),
        "guild_disbands": list(roots.get("guild_disbands", [])),
        "handovers": [{"actor": h["actor"], "owner": h["owner"], "with": list(h.get("with", [])),
                       "roster": h["roster"]} for h in roots.get("handovers", [])],
    }


def plan_hash(entries):
    """Eight hex characters over what a delete would remove: accounts, characters with their state,
    the actors, and the blocks."""
    keep = []
    for e in entries:
        d = {k: e[k] for k in ("account", "characters", "actors_sha", "blocks", "guild_disbands",
                               "last_login", "guilds", "active")}
        if e.get("handovers"):              # only when there is one, so a plan without keeps its old hash
            d["handovers"] = e["handovers"]
        keep.append(d)
    keep.sort(key=lambda e: (e["account"] or 0, json.dumps(e, sort_keys=True)))
    return hashlib.sha256(json.dumps(keep, sort_keys=True).encode("utf-8")).hexdigest()[:8]


def step_digest(plan, roots):
    """What one player's step re-checks right before its backup: the same account, characters (state and
    exact last login), actors and no block. Guild membership is checked by the guild step itself."""
    chars = sorted([c["character_id"], c["state"], c["last_login"]] for c in plan["characters"])
    parts = [roots["account"], chars, roots["actors"], roots["blocks"]]
    if roots.get("handovers"):
        parts.append(roots["handovers"])
    return hashlib.sha256(json.dumps(parts, sort_keys=True).encode("utf-8")).hexdigest()


def _row(e):
    c = e["counts"]
    return "  %-18s %-7s last login %-10s  bases %d  vehicles %d  stored %d  loose %d  guild %s%s" % (
        e["label"], "Active" if e["active"] else "Deleted", e["last_login"] or "never",
        c.get("bases", 0), c.get("vehicles", 0), c.get("stored", 0), c.get("loose", 0),
        ",".join(str(g) for g in e["guilds"]) or "-",
        "  TO SERVER %d" % len(e["handovers"]) if e.get("handovers") else "")


def render(entries, selection=()):
    """The listing as lines. The LAST line is the plan summary (it repeats how the players were chosen)."""
    active = [e for e in entries if e["active"] and e["account"] is not None]
    deleted = [e for e in entries if not e["active"] and e["account"] is not None]
    lines = []
    for e in entries:
        lines += ["NOTICE %s: %s" % (e["label"], n) for n in e["notices"]]
        lines += ["TO SERVER %s: base %d stays, owner %d goes to rank 2, the Server identity becomes owner; "
                  "roster before %s" % (e["label"], h["actor"], h["owner"],
                                        ",".join("%d:%d" % (p, r) for p, r in h["roster"]))
                  for h in e.get("handovers", [])]
    if active:
        lines.append("%d ACTIVE player(s) will be deleted:" % len(active))
        lines += [_row(e) for e in active]
    if deleted:
        lines.append("%d Deleted-only player(s) will be deleted:" % len(deleted))
        lines += [_row(e) for e in deleted]
    blocked = [(e["label"], b) for e in entries for b in e["blocks"]]
    if blocked:
        lines.append("BLOCKED (%d): nothing is deleted while any block exists" % len(blocked))
        lines += ["  %s: %s" % lb for lb in blocked]
    total = {k: sum(e["counts"].get(k, 0) for e in entries) for k in ("bases", "vehicles", "stored", "loose")}
    guilds = sorted({g for e in entries for g in e.get("guild_disbands", [])})
    if guilds:
        lines.append("%d guild(s) will be disbanded first, in their own steps (restored last): %s"
                     % (len(guilds), ", ".join(str(g) for g in guilds)))
    shared = sum(len(e.get("handovers", [])) for e in entries)
    lines.append("PLAN SUMMARY: %d players (%d Active, %d Deleted), %d bases, %d vehicles, %d stored vehicles, "
                 "%d loose placeables, %d guilds disbanded%s%s, plan hash %s" % (
                     len(active) + len(deleted), len(active), len(deleted), total["bases"], total["vehicles"],
                     total["stored"], total["loose"], len(guilds),
                     ", %d shared base(s) to the server" % shared if shared else "",
                     "".join("; " + n for n in selection), plan_hash(entries)))
    return lines


def confirm(entries, word, count, given_hash, interactive, prompt, require_hash=False):
    """(ok, message). Interactive: the word, then (when any player is Active) the one total count.
    Not interactive: --confirm delete, and for Active players --confirm-count N and --plan-hash H.
    A given hash is always checked; `require_hash` (players chosen by a selector) makes it mandatory."""
    n = len([e for e in entries if e["account"] is not None])
    needs_count = any(e["active"] for e in entries)
    now = plan_hash(entries)
    if given_hash and given_hash != now:
        return False, "the plan changed since it was listed (plan hash is %s now, not %s)" % (now, given_hash)
    if interactive:
        if (prompt("Type delete to continue: ") or "").strip().lower() != "delete":
            return False, "not confirmed: the word was not delete"
        if needs_count and (prompt("Type %d to delete %d players: " % (n, n)) or "").strip() != str(n):
            return False, "not confirmed: the count was not %d" % n
        return True, ""
    if (word or "").lower() != "delete":
        return False, "add --confirm delete after reading the plan"
    if needs_count:
        if count is None:
            return False, "Active players are in the plan: add --confirm-count %d" % n
        if str(count).strip() != str(n):
            return False, "--confirm-count %s does not match the %d players in the plan" % (count, n)
        if not given_hash:
            return False, "Active players are in the plan: add --plan-hash %s (from the plan summary)" % now
    if require_hash and not given_hash:
        return False, "the players were chosen by a selector: add --plan-hash %s (from the plan summary)" % now
    return True, ""

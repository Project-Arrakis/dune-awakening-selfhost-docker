"""Is a partition down? (public spec 7.1; test evidence in the design notes)

Observed on a test server: after a hard kill the container is gone at once but
the database lags it by up to 30 seconds (the farm_state row stays alive and the
partition stays linked to its server). A graceful stop unlinks the partition at
once. Every restart creates a new server id and a new farm_state row, and the
old row stays behind as alive=false, so alive=false rows are ignored and only
the partition's CURRENT server id counts.

A partition is RUNNING if its current server id has an alive farm_state row OR
its game container is up. It is DOWN only when both say down and the container
has been down for at least GRACE_SECONDS. Anything unreadable, and any partition
whose container name we cannot derive, is REFUSED: never guessed.
"""

import re
import subprocess
from datetime import datetime, timezone

from .db import int_id, query_rows

GRACE_SECONDS = 30
DOWN, RUNNING, REFUSE = "down", "running", "refuse"

_STATIC = {("Survival_1", 1): "dune-server-survival-1", ("Overmap", 2): "dune-server-overmap"}


def container_name(map_name, partition_id):
    """Container of a partition, derived the way the stack names them; None if unknown."""
    if not map_name or not str(partition_id).isdigit():
        return None
    static = _STATIC.get((map_name, int(partition_id)))
    if static:
        return static
    if map_name in ("Survival_1", "Overmap"):
        return None            # a second Survival_1 or Overmap is not named by the dynamic rule
    safe = re.sub(r"-+", "-", re.sub(r"[^a-z0-9]", "-", map_name.lower())).strip("-")
    return "dune-server-%s-%s" % (safe, partition_id)


def decide(server_id, farm_alive, container):
    """Pure decision. container: None = unreadable, or a dict
    {"mapping_known": bool, "state": "running"|"exited"|"missing", "down_seconds": float|None}.
    Returns (state, reason)."""
    if container is None:
        return REFUSE, "container state could not be read"
    if not container.get("mapping_known"):
        return REFUSE, "no known container for this partition"
    if farm_alive is True:
        return RUNNING, "its current server is marked alive in farm_state"
    if container["state"] == "running":
        return RUNNING, "its game container is up"
    if container["state"] == "other":
        return REFUSE, "its container is neither running nor cleanly stopped (paused, restarting or being removed)"
    if server_id:
        return REFUSE, "the partition is still linked to a server in the database"
    if container["state"] == "exited":
        secs = container.get("down_seconds")
        if secs is None:
            return REFUSE, "cannot tell how long the container has been down"
        if secs < GRACE_SECONDS:
            return REFUSE, ("container went down %.0f s ago; the database can lag a kill by up to %d s"
                            % (secs, GRACE_SECONDS))
    # exited long enough, or no container at all (never created or removed)
    return DOWN, "no alive server row and no running container"


def _docker_state(name, now=None):
    try:
        out = subprocess.run(
            ["docker", "inspect", "-f", "{{.State.Status}}|{{.State.FinishedAt}}", name],
            capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if out.returncode != 0:
        if "no such object" in (out.stderr or "").lower():
            return {"mapping_known": True, "state": "missing", "down_seconds": None}
        return None            # daemon down or any other failure: unreadable
    status, _, finished = out.stdout.strip().partition("|")
    if status == "running":
        return {"mapping_known": True, "state": "running", "down_seconds": None}
    if status not in ("exited", "dead", "created"):
        return {"mapping_known": True, "state": "other", "down_seconds": None}
    try:
        text = finished.rstrip("Z")
        text = text[:26] if "." in text else text          # trim nanoseconds to microseconds
        when = datetime.fromisoformat(text).replace(tzinfo=timezone.utc)
        secs = ((now or datetime.now(timezone.utc)) - when).total_seconds()
    except ValueError:
        secs = None
    return {"mapping_known": True, "state": "exited", "down_seconds": secs}


def check_partition(partition_id):
    """Read the database and docker, then decide. Re-run before every write batch."""
    pid = int_id(partition_id, "partition id")
    rows = query_rows(
        "select coalesce(w.map, ''), coalesce(w.server_id, ''), "
        "coalesce((select bool_or(f.alive) from dune.farm_state f where f.server_id = w.server_id), false) "
        "from dune.world_partition w where w.partition_id = %d" % pid)
    if not rows:
        return REFUSE, "partition %d is not in world_partition" % pid
    map_name, server_id, alive = rows[0][0], rows[0][1], rows[0][2] in ("t", "true", "True")
    name = container_name(map_name, pid)
    if name is None:
        return decide(server_id, alive, {"mapping_known": False})
    return decide(server_id, alive, _docker_state(name))


def check_partitions(partition_ids):
    """Every partition must be DOWN. Returns (ok, [(id, state, reason)])."""
    results = [(p,) + check_partition(p) for p in sorted(set(partition_ids))]
    return all(r[1] == DOWN for r in results), results

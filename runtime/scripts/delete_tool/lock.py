"""One run at a time: a lock file in the backup directory (public spec 7.2)."""

import json
import os
import socket
import time


class LockHeld(Exception):
    pass


def _alive(pid):
    try:
        os.kill(pid, 0)
    except PermissionError:
        return True            # the process exists, it is just not ours
    except OSError:
        return False           # no such process (and, on Windows, an invalid pid)
    return True


def lock_path(directory):
    return os.path.join(directory, ".delete.lock")


UNREADABLE_AFTER = 30      # seconds: an empty lock file this old was left by a run that died while writing it


def read_lock(directory):
    path = lock_path(directory)
    try:
        with open(path, encoding="utf-8") as handle:
            info = json.load(handle)
        return info if isinstance(info, dict) else {"unreadable": True, "age": _age(path)}
    except FileNotFoundError:
        return None
    except (ValueError, OSError):
        return {"unreadable": True, "age": _age(path)}


def _age(path):
    try:
        return time.time() - os.stat(path).st_mtime
    except OSError:
        return 0


def is_stale(info):
    """Stale means: same host, and the process that took it is gone."""
    if info.get("unreadable"):
        return info.get("age", 0) > UNREADABLE_AFTER
    return (info.get("host") == socket.gethostname()
            and isinstance(info.get("pid"), int)
            and not _alive(info["pid"]))


def acquire(directory, break_lock=False):
    """Take the lock or raise LockHeld. A stale lock is only removed on request."""
    os.makedirs(directory, exist_ok=True)
    path = lock_path(directory)
    info = read_lock(directory)
    if info is not None:
        if is_stale(info):
            if not break_lock:
                raise LockHeld("stale lock (%s); remove it with --break-lock"
                               % ("unreadable file" if info.get("unreadable") else "process %s is gone" % info.get("pid")))
            os.unlink(path)
        else:
            raise LockHeld("another run holds the lock (pid %s on %s)"
                           % (info.get("pid"), info.get("host")))
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        raise LockHeld("another run took the lock first")
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump({"pid": os.getpid(), "host": socket.gethostname(),
                   "since": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, handle)
    return path


def release(directory):
    info = read_lock(directory)
    if info is not None and info.get("pid") == os.getpid():
        os.unlink(lock_path(directory))

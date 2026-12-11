"""One run at a time: a lock file in the backup directory (public spec 7.2)."""

import json
import os
import socket
import time


class LockHeld(Exception):
    pass


def _alive(pid):
    if os.name == "nt":
        # os.kill(pid, 0) on Windows TERMINATES the process: ask the process table instead.
        import ctypes
        kernel = ctypes.windll.kernel32
        handle = kernel.OpenProcess(0x1000, 0, int(pid))          # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ctypes.GetLastError() == 5                        # access denied: it exists
        code = ctypes.c_ulong()
        ok = kernel.GetExitCodeProcess(handle, ctypes.byref(code))
        kernel.CloseHandle(handle)
        return bool(ok) and code.value == 259                        # STILL_ACTIVE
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
    except ValueError:
        return {"unreadable": True, "age": _age(path)}      # opened, but not a lock file: left half-written
    except OSError:
        return {"held_unknown": True}                       # cannot open it (permissions, I/O): a live run may own it


def _age(path):
    try:
        return time.time() - os.stat(path).st_mtime
    except OSError:
        return 0


def is_stale(info):
    """Stale means: same host, and the process that took it is gone."""
    if info.get("held_unknown"):
        return False
    if info.get("unreadable"):
        return info.get("age", 0) > UNREADABLE_AFTER
    return (info.get("host") == socket.gethostname()
            and isinstance(info.get("pid"), int)
            and not _alive(info["pid"]))


def _break(path, seen):
    """Remove the stale lock `seen` by renaming it away first, so two runs breaking at the same time
    cannot each delete the other's fresh lock: whoever renamed a file that is not the stale one puts
    it back and gives up."""
    mine = "%s.broken.%d" % (path, os.getpid())
    try:
        os.replace(path, mine)
    except FileNotFoundError:
        return                                   # somebody else broke it first
    try:
        with open(mine, encoding="utf-8") as handle:
            now = json.load(handle)
    except (OSError, ValueError):
        now = {"unreadable": True, "age": 0}
    same = (now == seen) or (seen.get("unreadable") and now.get("unreadable"))
    if same:
        os.unlink(mine)
        return
    try:
        os.link(mine, path)                      # put the other run's fresh lock back
    except OSError:
        pass
    os.unlink(mine)
    raise LockHeld("another run took the lock while it was being broken")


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
            _break(path, info)
        else:
            if info.get("held_unknown"):
                raise LockHeld("the lock file cannot be read: another run may hold it; not breaking it")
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

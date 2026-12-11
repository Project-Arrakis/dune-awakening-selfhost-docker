"""Read-only database access for `dune delete` (slice 1: nothing here writes).

Every query goes through query_rows(), which refuses anything that is not a
single SELECT or WITH statement. The transport is the repository's own
(dune_psql.query_tsv). For tests on a scratch database, DUNE_DELETE_PSQL can
hold a full psql command prefix (for example a unix-socket connection); it is
used instead, with the session forced read-only.
"""

import os
import re
import shlex
import subprocess

_READONLY = re.compile(r"^\s*(select|with)\b", re.IGNORECASE)


class QueryRefused(Exception):
    pass


def _check(sql):
    body = sql.strip().rstrip(";").strip()
    if ";" in body:
        raise QueryRefused("more than one statement")
    if not _READONLY.match(body):
        raise QueryRefused("only SELECT or WITH statements are allowed in this slice")
    return body


def query_rows(sql):
    """Run one read-only statement; return rows as lists of strings."""
    body = _check(sql)
    custom = os.environ.get("DUNE_DELETE_PSQL")
    if custom:
        env = os.environ.copy()
        env["PGOPTIONS"] = "-c default_transaction_read_only=on"
        out = subprocess.run(
            shlex.split(custom) + ["-X", "-At", "-F", "\t", "-c", body],
            check=True, text=True, capture_output=True,
            stdin=subprocess.DEVNULL, env=env).stdout
    else:
        import dune_psql
        os.environ.setdefault("PGOPTIONS", "-c default_transaction_read_only=on")
        out = dune_psql.query_tsv(body)
    return [line.split("\t") for line in out.splitlines() if line != ""]


def int_id(value, what="id"):
    """Ids reach SQL as text, so they are validated as integers first."""
    text = str(value).strip()
    if not re.fullmatch(r"[0-9]{1,18}", text):
        raise ValueError(f"{what} must be a whole number, got {value!r}")
    return int(text)


SENTINEL = "@@END-OF-RESULT@@"


class Snapshot:
    """One psql process holding one REPEATABLE READ, READ ONLY transaction.

    Every query through it sees the same snapshot, so a backup's counts and rows agree even on a
    live database. Same guard as query_rows(): one SELECT or WITH at a time, nothing else."""

    def __init__(self):
        custom = os.environ.get("DUNE_DELETE_PSQL")
        env = os.environ.copy()
        if custom:
            argv = shlex.split(custom) + ["-X", "-At", "-F", "\t", "-v", "ON_ERROR_STOP=0"]
        else:
            import dune_psql
            transport, port = dune_psql._resolve()
            if transport == "tcp":
                argv = ["psql", "-h", "127.0.0.1", "-p", port, "-U", dune_psql.SUPERUSER,
                        "-d", dune_psql.DATABASE, "-X", "-At", "-F", "\t"]
                env["PGPASSWORD"] = dune_psql.SUPERUSER_PASSWORD
            else:
                argv = ["docker", "exec", "-i", dune_psql.CONTAINER, "psql",
                        "-U", dune_psql.SUPERUSER, "-d", dune_psql.DATABASE, "-X", "-At", "-F", "\t"]
        env["PGOPTIONS"] = "-c default_transaction_read_only=on"
        self._p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.STDOUT, text=True, env=env)
        self._raw("begin isolation level repeatable read read only;")

    def _raw(self, sql):
        self._p.stdin.write(sql.strip().rstrip(";") + ";\n\\echo " + SENTINEL + "\n")
        self._p.stdin.flush()
        lines = []
        for line in self._p.stdout:
            line = line.rstrip("\n")
            if line == SENTINEL:
                break
            lines.append(line)
        else:
            raise RuntimeError("database session ended unexpectedly")
        errors = [x for x in lines if x.startswith(("ERROR:", "psql:", "FATAL:"))]
        if errors:
            raise RuntimeError("database error: " + errors[0][:200])
        return lines

    def query(self, sql):
        body = _check(sql)
        return [line.split("\t") for line in self._raw(body) if line != ""]

    def close(self):
        try:
            self._raw("rollback;")
        finally:
            self._p.stdin.close()
            self._p.wait(timeout=20)
            self._p.stdout.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

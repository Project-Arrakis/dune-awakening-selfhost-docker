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

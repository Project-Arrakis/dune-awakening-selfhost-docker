"""Read-only database access for `dune delete` (slice 1: nothing here writes).

Every query goes through query_rows(), which refuses anything that is not a
single SELECT or WITH statement. The transport is the repository's own
(dune_psql.query_tsv). For tests on a scratch database, DUNE_DELETE_PSQL can
hold a full psql command prefix (for example a unix-socket connection); it is
used instead, with the session forced read-only.
"""

import hashlib
import os
import re
import shlex
import subprocess

_READONLY = re.compile(r"^\s*(select|with)\b", re.IGNORECASE)


class QueryRefused(Exception):
    pass


class LockBusy(RuntimeError):
    """Another delete or restore holds the database-wide lock; nothing was changed."""


_WRITE_WORDS = re.compile(
    r"\b(insert|update|delete|truncate|drop|alter|create|grant|revoke|copy|call|do|vacuum|"
    r"reindex|cluster|refresh|lock|set|reset|begin|commit|rollback|savepoint|listen|notify|into|"
    r"setval|nextval|lo_import|lo_export|lo_unlink|lo_create|pg_terminate_backend|pg_cancel_backend|"
    r"pg_advisory_lock|pg_advisory_xact_lock|dblink|pg_sleep)\b",
    re.IGNORECASE)


def _check(sql):
    body = sql.strip().rstrip(";").strip()
    bare = re.sub(r"'(?:[^']|'')*'", "''", body)          # words inside quoted text do not count
    if ";" in bare:
        raise QueryRefused("more than one statement")
    if not _READONLY.match(body):
        raise QueryRefused("only SELECT or WITH statements are allowed here")
    if _WRITE_WORDS.search(bare):
        raise QueryRefused("a data-changing or session keyword in a read-only query")
    return body


def query_rows(sql):
    """Run one read-only statement in its own READ ONLY transaction; return rows as lists of strings.

    Works the same on every transport: the transaction is opened read only explicitly, nothing
    depends on environment variables, and the process environment is never changed."""
    _check(sql)                       # refuse before any connection is opened
    with Snapshot() as snap:
        return snap.query(sql)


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

    readonly = True
    pre = ""
    begin = "begin isolation level repeatable read read only; set local extra_float_digits = 1;"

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
        # The transaction mode is set by the explicit begin below, never by the environment.
        env["PGOPTIONS"] = "-c default_transaction_read_only=" + ("on" if self.readonly else "off")
        self._p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.STDOUT, text=True, env=env)
        self.committed = False
        try:
            if self.pre:
                self._after_pre(self._raw(self.pre))
            started = [x.strip() for x in self._raw(self.begin)]
            if not started or started[0] != "BEGIN":
                raise RuntimeError("the transaction did not start: %s" % started[:2])
        except BaseException:
            self._p.kill()                    # never leave a half-opened session behind
            raise

    def _after_pre(self, output):
        pass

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


def json_literal(raw):
    """A jsonb literal for text the tool read from a backup: dollar-quoted with a tag that is
    asserted absent from the text (fails closed), never string-escaped."""
    tag = "j" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:8]
    while ("$" + tag + "$") in raw:
        tag += "x"
    if ("$" + tag + "$") in raw:
        raise QueryRefused("payload contains its own quote tag")
    return "$%s$%s$%s$::jsonb" % (tag, raw, tag)


LOCK_KEY = 7261337          # one writer at a time, across every directory and every run


class WriteTransaction(Snapshot):
    """The one place the tool changes the database: a single read-write transaction.

    A session advisory lock is taken first (two runs never write at once, whatever directory they
    use), then the transaction starts REPEATABLE READ so the ctids used by the closure stay valid.
    Foreign-key and user triggers are switched off for the transaction (session_replication_role =
    replica) because the game's foreign keys form cycles that no insert order can satisfy; the
    caller re-checks every foreign key, the closure counts and the trigger allowlist before
    commit(). Reads go through query() (guarded); changes only through execute_insert() and
    execute_update()."""

    readonly = False
    pre = "select pg_try_advisory_lock(%d);" % LOCK_KEY
    begin = ("begin isolation level repeatable read read write; set local extra_float_digits = 1; "
             "set local session_replication_role = replica; set local search_path = dune, public;")

    def _after_pre(self, output):
        if [x.strip() for x in output] != ["t"]:
            raise LockBusy("another delete or restore holds the database lock; nothing was changed")

    def execute_insert(self, table, json_rows):
        """Insert whole rows from JSON text; return the ctid keys of the inserted rows."""
        if not re.fullmatch(r"[a-z_][a-z0-9_]*", table):
            raise QueryRefused("bad table name %r" % table)
        lit = json_literal("[" + ",".join(json_rows) + "]")
        sql = ('insert into dune."%s" overriding system value select * from '
               'jsonb_populate_recordset(null::dune."%s", %s) returning ctid::text' % (table, table, lit))
        return [line for line in self._raw(sql) if line and not line.startswith("INSERT ")]

    def execute_update(self, sql):
        """A statement built by the tool itself (never from user text)."""
        return self._raw(sql)

    def commit(self):
        out = self._raw("commit;")
        if "COMMIT" not in [x.strip() for x in out]:
            raise RuntimeError("the database did not confirm the commit: %s" % out[:2])
        self.committed = True

    def rollback(self):
        if not self.committed:
            self._raw("rollback;")

    def close(self):
        """Tear the session down. Never raises: an error here must not hide the error that matters
        (or turn a confirmed commit into a reported failure). A session that is gone has rolled back."""
        try:
            if not self.committed:
                self._raw("rollback;")
        except Exception:
            pass
        for step in (self._p.stdin.close, lambda: self._p.wait(timeout=20), self._p.stdout.close):
            try:
                step()
            except Exception:
                pass

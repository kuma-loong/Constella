"""Build a verified, physically clustered copy of a Constella history database."""

import argparse
import os
import re
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path

TABLES = ("gpu_metric_rollups", "nvidia_gpm_rollups")
KEY = "bucket_seconds, node_id, bucket_start, gpu_uuid"
LEGACY_KEY = "bucket_start, bucket_seconds, node_id, gpu_uuid"


def cluster(conn: sqlite3.Connection, table: str, legacy: bool) -> None:
    schema = conn.execute(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?", (table,)
    ).fetchone()
    if schema is None:
        if table == TABLES[0]:
            raise ValueError("Missing GPU history table")
        return
    target_key = LEGACY_KEY if legacy else KEY
    clustered = bool(re.search(r"\s+WITHOUT\s+ROWID\s*$", schema[0], re.I))
    ddl = re.sub(r"\s+WITHOUT\s+ROWID\s*$", "", schema[0], flags=re.I)
    key_pattern = (
        r"PRIMARY\s+KEY\s*\(\s*"
        + r"\s*,\s*".join((KEY if clustered else LEGACY_KEY).split(", "))
        + r"\s*\)"
    )
    ddl, matched = re.subn(key_pattern, f"PRIMARY KEY({target_key})", ddl, flags=re.I)
    if matched != 1:
        raise ValueError(f"Unrecognized primary key in {table}")
    if clustered == (target_key == KEY):
        return
    draft = f"compact_{table}"
    ddl, matched = re.subn(
        rf'^CREATE TABLE\s+"?{table}"?\s*\(', f"CREATE TABLE {draft} (", ddl, flags=re.I
    )
    if matched != 1:
        raise ValueError(f"Unrecognized CREATE statement for {table}")
    conn.execute(ddl if legacy else ddl + " WITHOUT ROWID")
    conn.execute(f"INSERT INTO {draft} SELECT * FROM {table} ORDER BY {target_key}")
    # The source key is unique, so equal counts plus containment proves equality.
    same_count = conn.execute(
        f"SELECT (SELECT COUNT(*) FROM {table}) = (SELECT COUNT(*) FROM {draft})"
    ).fetchone()[0]
    difference = conn.execute(
        f"SELECT * FROM {table} EXCEPT SELECT * FROM {draft} LIMIT 1"
    ).fetchone()
    if not same_count or difference is not None:
        raise ValueError(f"Rollup verification failed for {table}")
    obsolete = {f"idx_{table}_node_bucket_time", "idx_gpu_metric_rollups_120_metrics"}
    if legacy:
        obsolete = {f"idx_{table}_archive"}
    objects = conn.execute(
        "SELECT name,sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') "
        "AND sql IS NOT NULL",
        (table,),
    ).fetchall()
    conn.execute(f"DROP TABLE {table}")
    conn.execute(f"ALTER TABLE {draft} RENAME TO {table}")
    for name, statement in objects:
        if name not in obsolete:
            conn.execute(statement)
    if legacy:
        conn.execute(
            f"CREATE INDEX IF NOT EXISTS idx_{table}_node_bucket_time "
            f"ON {table}(node_id,bucket_seconds,bucket_start)"
        )
    else:
        conn.execute(
            f"CREATE INDEX IF NOT EXISTS idx_{table}_archive "
            f"ON {table}(bucket_seconds,bucket_start)"
        )


def compact(source: Path, destination: Path, *, legacy: bool = False) -> None:
    if os.path.lexists(destination):
        raise FileExistsError(destination)
    with tempfile.TemporaryDirectory(dir=destination.parent) as directory:
        draft = Path(directory) / "history.db"
        with closing(sqlite3.connect(draft)) as target:
            os.chmod(draft, 0o600)
            uri = source.resolve().as_uri() + "?mode=ro"
            with closing(sqlite3.connect(uri, uri=True)) as original:
                original.execute("BEGIN")
                original.execute("SELECT count(*) FROM sqlite_schema").fetchone()
                original.backup(target)
            target.execute("PRAGMA journal_mode=DELETE")
            # Dependent views and foreign keys retain the public table names
            # during the transactional swap. Check all references before publishing.
            target.execute("PRAGMA legacy_alter_table=ON")
            target.execute("PRAGMA foreign_keys=OFF")
            target.execute("BEGIN")
            for table in TABLES:
                cluster(target, table, legacy)
            target.commit()
            target.execute("VACUUM")
            if target.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise ValueError("SQLite integrity check failed")
            if target.execute("PRAGMA foreign_key_check").fetchone() is not None:
                raise ValueError("SQLite foreign key check failed")
        # Publish only the completed single-file database. Never replace an existing path.
        os.link(draft, destination)
        directory_fd = os.open(destination.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument(
        "--legacy-layout", action="store_true", help="build a rollback copy for an older manager"
    )
    args = parser.parse_args()
    compact(args.source, args.destination, legacy=args.legacy_layout)

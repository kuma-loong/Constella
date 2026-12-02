import runpy
import sqlite3
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]
compact = runpy.run_path(str(ROOT / "scripts/maintenance/compact_history.py"))["compact"]


def test_compaction_preserves_wal_rows_and_never_replaces_files(tmp_path):
    source = tmp_path / "original.db"
    out = tmp_path / "clustered.db"
    with sqlite3.connect(source) as db:
        db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE gpu_metric_rollups(
                bucket_start REAL NOT NULL, bucket_seconds INTEGER NOT NULL,
                node_id TEXT NOT NULL, gpu_uuid TEXT NOT NULL, samples INTEGER,
                PRIMARY KEY(bucket_start, bucket_seconds, node_id, gpu_uuid));
            CREATE INDEX local_samples ON gpu_metric_rollups(samples);
            CREATE VIEW counts AS SELECT samples FROM gpu_metric_rollups;
            CREATE TABLE audit(n INTEGER);
            CREATE TRIGGER watch AFTER INSERT ON gpu_metric_rollups
            BEGIN INSERT INTO audit VALUES(new.samples); END;
            INSERT INTO gpu_metric_rollups VALUES (240,120,'x','g',4);
        """)
        compact(source, out)
        with pytest.raises(FileExistsError):
            compact(source, out)
        assert db.execute("SELECT rowid FROM gpu_metric_rollups").fetchall() == [(1,)]
    with sqlite3.connect(out) as db:
        assert db.execute("SELECT * FROM gpu_metric_rollups").fetchall() == [
            (240, 120, "x", "g", 4)
        ]
        assert db.execute("SELECT * FROM audit").fetchall() == [(4,)]
        assert db.execute("SELECT * FROM counts").fetchall() == [(4,)]
        assert db.execute(
            "SELECT wr FROM pragma_table_list WHERE name='gpu_metric_rollups'"
        ).fetchone() == (1,)
        assert db.execute("SELECT name FROM sqlite_schema WHERE name='local_samples'").fetchone()
        db.execute("INSERT INTO gpu_metric_rollups VALUES (360,120,'x','g',2)")
        assert db.execute("SELECT * FROM audit ORDER BY n").fetchall() == [(2,), (4,)]

    restored = tmp_path / "restored.db"
    compact(out, restored, legacy=True)
    with sqlite3.connect(restored) as db:
        assert db.execute("SELECT count(rowid) FROM gpu_metric_rollups").fetchone() == (2,)
        assert db.execute("SELECT * FROM audit ORDER BY n").fetchall() == [(2,), (4,)]


def test_unrecognized_database_does_not_publish_partial_output(tmp_path):
    source = tmp_path / "original.db"
    with sqlite3.connect(source) as db:
        db.execute("CREATE TABLE gpu_metric_rollups(x INTEGER PRIMARY KEY)")
    out = tmp_path / "clustered.db"
    with pytest.raises(ValueError, match="primary key"):
        compact(source, out)
    assert not out.exists()

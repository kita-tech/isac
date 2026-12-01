"""
memory-service/migrations.py（起動時のデータ移行）の単体テスト。Memory Service の起動は不要。

実行: pytest tests/test_migrations.py
"""

import json
import sqlite3
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "memory-service"))

from migrations import clear_pending_todo_expiry  # noqa: E402


@pytest.fixture
def conn():
    c = sqlite3.connect(":memory:")
    c.execute("CREATE TABLE memories (id TEXT PRIMARY KEY, type TEXT, metadata TEXT, expires_at TEXT)")
    yield c
    c.close()


def add(conn, id_, type_, metadata, expires_at):
    conn.execute("INSERT INTO memories VALUES (?, ?, ?, ?)",
                 (id_, type_, json.dumps(metadata) if metadata is not None else None, expires_at))


def expiry(conn, id_):
    return conn.execute("SELECT expires_at FROM memories WHERE id = ?", (id_,)).fetchone()[0]


class TestClearPendingTodoExpiry:
    def test_pending_todos_lose_expiry_including_expired(self, conn):
        """未完了の todo は、期限前でも期限切れでも期限を外す（期限切れで消えていたものが一覧に戻る）"""
        add(conn, "past", "todo", {"status": "pending"}, "2026-01-01T00:00:00")
        add(conn, "future", "todo", {"status": "pending"}, "2099-01-01T00:00:00")
        assert clear_pending_todo_expiry(conn) == 2
        assert expiry(conn, "past") is None and expiry(conn, "future") is None

    def test_missing_status_is_treated_as_pending(self, conn):
        add(conn, "nostatus", "todo", {}, "2026-01-01T00:00:00")
        add(conn, "nullmeta", "todo", None, "2026-01-01T00:00:00")
        assert clear_pending_todo_expiry(conn) == 2

    def test_done_todos_and_other_types_untouched(self, conn):
        add(conn, "done", "todo", {"status": "done"}, "2026-01-01T00:00:00")
        add(conn, "work", "work", {"status": "pending"}, "2026-01-01T00:00:00")
        add(conn, "decision", "decision", {}, "2099-01-01T00:00:00")
        assert clear_pending_todo_expiry(conn) == 0
        assert expiry(conn, "done") == "2026-01-01T00:00:00"
        assert expiry(conn, "work") == "2026-01-01T00:00:00"

    def test_idempotent(self, conn):
        add(conn, "p", "todo", {"status": "pending"}, "2026-01-01T00:00:00")
        assert clear_pending_todo_expiry(conn) == 1
        assert clear_pending_todo_expiry(conn) == 0

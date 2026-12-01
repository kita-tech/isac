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


from migrations import clear_decision_knowledge_expiry, flag_aged_memories  # noqa: E402


@pytest.fixture
def conn2():
    c = sqlite3.connect(":memory:")
    c.execute("""CREATE TABLE memories (id TEXT PRIMARY KEY, type TEXT, created_at TEXT, expires_at TEXT, deprecated BOOLEAN DEFAULT FALSE,
                 review_flag TEXT, review_reason TEXT, review_flagged_at TEXT, review_checked_at TEXT)""")
    yield c
    c.close()


def add2(c, id_, type_, created_at, **kw):
    cols = {"expires_at": None, "deprecated": 0, "review_flag": None, "review_checked_at": None, **kw}
    c.execute("INSERT INTO memories (id, type, created_at, expires_at, deprecated, review_flag, review_checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
              (id_, type_, created_at, cols["expires_at"], cols["deprecated"], cols["review_flag"], cols["review_checked_at"]))


def flag_of(c, id_):
    return c.execute("SELECT review_flag, review_reason FROM memories WHERE id = ?", (id_,)).fetchone()


class TestClearDecisionKnowledgeExpiry:
    def test_only_decision_and_knowledge(self, conn2):
        add2(conn2, "d", "decision", "2026-01-01", expires_at="2027-01-01")
        add2(conn2, "k", "knowledge", "2026-01-01", expires_at="2025-01-01")   # 期限切れ（まだ /cleanup で消えていない）も戻す
        add2(conn2, "w", "work", "2026-01-01", expires_at="2026-02-01")
        assert clear_decision_knowledge_expiry(conn2) == 2
        assert conn2.execute("SELECT id FROM memories WHERE expires_at IS NULL ORDER BY id").fetchall() == [("d",), ("k",)]
        assert clear_decision_knowledge_expiry(conn2) == 0   # 冪等


class TestFlagAgedMemories:
    NOW = "2027-07-01T00:00:00"

    def test_flags_old_decision_and_knowledge_only(self, conn2):
        add2(conn2, "old-d", "decision", "2026-06-30T00:00:00")
        add2(conn2, "old-k", "knowledge", "2026-07-01T00:00:00")   # ちょうど 365 日
        add2(conn2, "new-d", "decision", "2026-07-02T00:00:00")    # 364 日
        add2(conn2, "old-w", "work", "2026-01-01T00:00:00")
        add2(conn2, "old-dep", "decision", "2026-01-01T00:00:00", deprecated=1)
        assert flag_aged_memories(conn2, 365, "1年経過", now=self.NOW) == 2
        assert flag_of(conn2, "old-d") == ("needs_review", "1年経過")
        assert flag_of(conn2, "old-k")[0] == "needs_review"
        for i in ("new-d", "old-w", "old-dep"):
            assert flag_of(conn2, i)[0] is None

    def test_does_not_overwrite_existing_flag(self, conn2):
        add2(conn2, "f", "decision", "2026-01-01T00:00:00", review_flag="needs_review")
        conn2.execute("UPDATE memories SET review_reason = '誤りの可能性: X' WHERE id = 'f'")
        assert flag_aged_memories(conn2, 365, "1年経過", now=self.NOW) == 0
        assert flag_of(conn2, "f") == ("needs_review", "誤りの可能性: X")

    def test_recently_checked_is_not_reflagged(self, conn2):
        """人が確認して印を外したものは、確認から 1 年たつまで付け直さない"""
        add2(conn2, "checked", "decision", "2025-01-01T00:00:00", review_checked_at="2027-01-01T00:00:00")
        add2(conn2, "checked-long-ago", "decision", "2025-01-01T00:00:00", review_checked_at="2026-01-01T00:00:00")
        assert flag_aged_memories(conn2, 365, "1年経過", now=self.NOW) == 1
        assert flag_of(conn2, "checked")[0] is None
        assert flag_of(conn2, "checked-long-ago")[0] == "needs_review"

    def test_idempotent(self, conn2):
        add2(conn2, "old", "decision", "2026-01-01T00:00:00")
        assert flag_aged_memories(conn2, 365, "1年経過", now=self.NOW) == 1
        assert flag_aged_memories(conn2, 365, "1年経過", now=self.NOW) == 0

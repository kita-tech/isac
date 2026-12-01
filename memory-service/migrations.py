"""
起動時に既存のデータを直す処理（データ移行）。どれも冪等で、何度実行しても結果は同じ。

main.py から切り出しているのは、FastAPI などに依存せず sqlite3 だけで単体テストできるようにするため。
"""

from __future__ import annotations

import sqlite3


def clear_pending_todo_expiry(conn: sqlite3.Connection) -> int:
    """未完了（pending。status 未設定も含む）の todo の有効期限を外し、外した件数を返す。

    以前は todo にも保存から 30 日の期限が付き、未完了のまま期限が過ぎると一覧から黙って消えていた。
    期限切れで見えなくなっていた未完了の todo も、これで一覧に戻る。完了済み（done）の期限はそのまま。
    """
    return conn.execute(
        """
        UPDATE memories SET expires_at = NULL
        WHERE type = 'todo' AND expires_at IS NOT NULL
        AND COALESCE(json_extract(metadata, '$.status'), 'pending') = 'pending'
        """
    ).rowcount


def clear_decision_knowledge_expiry(conn: sqlite3.Connection) -> int:
    """決定（decision）と知見（knowledge）の有効期限を外し、外した件数を返す。

    以前は保存から 365 日で期限切れになり、/cleanup で物理削除されていた。今後は消さず、
    1 年たったら「要確認」の印を付ける（flag_aged_memories）。
    """
    return conn.execute(
        "UPDATE memories SET expires_at = NULL WHERE type IN ('decision', 'knowledge') AND expires_at IS NOT NULL"
    ).rowcount


def flag_aged_memories(conn: sqlite3.Connection, days: int, reason: str, now: str | None = None) -> int:
    """保存から days 日以上たった有効な決定・知見のうち、まだ印の無いものに「要確認」の印を付け、件数を返す。

    廃止済みと、すでに印の付いたもの（人が外した後も含めて、確認済みの印 review_checked_at があるもの）は対象外。
    """
    from datetime import datetime, timedelta
    now_dt = datetime.fromisoformat(now) if now else datetime.utcnow()
    cutoff = (now_dt - timedelta(days=days)).isoformat()
    return conn.execute(
        """
        UPDATE memories
        SET review_flag = 'needs_review', review_reason = ?, review_flagged_at = ?
        WHERE type IN ('decision', 'knowledge')
        AND created_at <= ?
        AND review_flag IS NULL
        AND (review_checked_at IS NULL OR review_checked_at <= ?)
        AND (deprecated IS NULL OR deprecated = FALSE)
        """,
        (reason, now_dt.isoformat(), cutoff, cutoff),
    ).rowcount

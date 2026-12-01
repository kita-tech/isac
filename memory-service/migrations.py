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

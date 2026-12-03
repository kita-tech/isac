#!/usr/bin/env python3
"""Docker 版の Memory Service のデータベース（SQLite）から、Cloudflare D1 に入れるための SQL（データだけ）を作る。

使い方（docs/TEAM_SHARING.md「6. Cloudflare で動かす」）:
    python3 scripts/export-for-d1.py <memory.db> <出力.sql>

- スキーマは入れない（D1 には `wrangler d1 migrations apply` で作る）。`INSERT` 文だけを書き出す
- `INSERT` には列名を付ける（古いデータベースは、後から足した列の並びが D1 のスキーマと違うことがあるため。
  列名なしだと、値が別の列に黙って入る）
- D1 の SQL 文 1 つの大きさの上限（100 KB）を超える文があれば、書き出さずに終了コード 1 で知らせる
- 検索用の列がまだ埋まっていない記憶があれば、書き出さずに知らせる（先に Docker 版を v3.0.0 以降で起動する）
"""

from __future__ import annotations

import os
import sqlite3
import sys
from pathlib import Path

# D1 が当てたマイグレーションを別の表（d1_migrations）で持つので、Docker 版の記録は入れない
SKIP_TABLES = {"schema_migrations", "sqlite_sequence"}
# D1 の SQL 文 1 つの大きさの上限（バイト）
MAX_STATEMENT_BYTES = 100_000


def quote_identifier(name: str) -> str:
    """表・列の名前を SQL の識別子として引用符で囲む"""
    return '"' + name.replace('"', '""') + '"'


def literal(conn: sqlite3.Connection, value: object) -> str:
    """値を SQL のリテラルにする（文字列の引用符の扱いは SQLite の quote() に任せる）"""
    return conn.execute("SELECT quote(?)", (value,)).fetchone()[0]


def statements(conn: sqlite3.Connection) -> list[str]:
    """すべての表の行を、列名つきの INSERT 文にする（表は名前の順、行は rowid の順）"""
    out: list[str] = []
    tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
    for table in tables:
        if table in SKIP_TABLES:
            continue
        columns = [r[1] for r in conn.execute(f"PRAGMA table_info({quote_identifier(table)})")]
        column_list = ", ".join(quote_identifier(c) for c in columns)
        for row in conn.execute(f"SELECT {column_list} FROM {quote_identifier(table)} ORDER BY rowid"):
            values = ", ".join(literal(conn, v) for v in row)
            out.append(f"INSERT INTO {quote_identifier(table)} ({column_list}) VALUES ({values});")
    return out


def underived_count(conn: sqlite3.Connection) -> int | None:
    """検索用の列がまだ埋まっていない記憶の数。列そのものが無い（v3.0.0 より前の）データベースなら None"""
    columns = {r[1] for r in conn.execute("PRAGMA table_info(memories)")}
    if "content_norm" not in columns:
        return None
    return conn.execute("SELECT COUNT(*) FROM memories WHERE content_norm IS NULL").fetchone()[0]


def main(argv: list[str]) -> int:
    """書き出す。成功は 0、書き出せない理由があれば 1（出力ファイルは作らない）"""
    if len(argv) != 2:
        print(__doc__.strip().splitlines()[0], file=sys.stderr)
        print("使い方: python3 scripts/export-for-d1.py <memory.db> <出力.sql>", file=sys.stderr)
        return 1
    source, dest = Path(argv[0]), Path(argv[1])
    if not source.is_file():
        print(f"error: データベースが無い: {source}", file=sys.stderr)
        return 1
    conn = sqlite3.connect(f"file:{source}?mode=ro", uri=True)
    try:
        pending = underived_count(conn)
        if pending is None or pending > 0:
            print("error: 検索用の列が埋まっていない記憶がある。先に Docker 版の Memory Service を v3.0.0 以降で 1 回起動する"
                  f"（埋まっていない記憶: {'すべて' if pending is None else pending}）", file=sys.stderr)
            return 1
        rows = statements(conn)
    finally:
        conn.close()
    too_long = [(len(s.encode("utf-8")), s[:80]) for s in rows if len(s.encode("utf-8")) > MAX_STATEMENT_BYTES]
    if too_long:
        print(f"error: D1 の SQL 文 1 つの上限（{MAX_STATEMENT_BYTES} バイト）を超える文が {len(too_long)} 個ある。"
              "本文の長い記憶を、先に Docker 版で短くする（PATCH）か廃止・削除する:", file=sys.stderr)
        for size, head in too_long:
            print(f"  {size} バイト: {head}...", file=sys.stderr)
        return 1
    # 記憶と API キーのハッシュが入るので、本人だけが読める権限で作る
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write("\n".join(rows) + "\n")
    os.chmod(dest, 0o600)
    print(f"ok: {len(rows)} 文を {dest} に書き出した（最長 {max((len(s.encode('utf-8')) for s in rows), default=0)} バイト）")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

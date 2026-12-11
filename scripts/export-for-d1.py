#!/usr/bin/env python3
"""Docker 版の Memory Service のデータベース（SQLite）から、Cloudflare D1 に入れるための SQL（データだけ）を作る。

使い方（docs/TEAM_SHARING.md「6. Cloudflare で動かす」）:
    python3 scripts/export-for-d1.py <memory.db> <出力.sql>

- スキーマは入れない（D1 には `wrangler d1 migrations apply` で作る）。`INSERT` 文だけを書き出す
- `INSERT` には列名を付ける（古いデータベースは、後から足した列の並びが D1 のスキーマと違うことがあるため。
  列名なしだと、値が別の列に黙って入る）
- D1 の SQL 文 1 つの大きさの上限（99,999 バイトまで）を超える文があれば、書き出さずに終了コード 1 で知らせる
  （どの表のどの行かを出す。1 文でも超えると、D1 は取り込み全体を断って 1 行も入れない）
- 検索用の列がまだ埋まっていない記憶があれば、書き出さずに知らせる（先に Docker 版を v3.0.0 以降で起動する）
- 文字列の中の NUL 文字（U+0000）は除いて書き出し、どの行から除いたかを知らせる（以前の版の PATCH で入った行がありうる。
  SQLite の quote() は NUL の所で文字列を切るので、そのままだと NUL より後ろが黙って失われる。今の Memory Service は書き込みで NUL を除く）。
  除いた結果、主キーや一意の索引（同じ key の有効な記憶など）が重なって D1 に入らなくなるなら、書き出さずに知らせる。
  JSON の列（metadata・tags・監査ログの details）の中にエスケープ（\\u0000）で書かれた NUL は、そのままにする（D1 の書き出しは壊さない）
"""

from __future__ import annotations

import os
import sqlite3
import sys
from pathlib import Path

# D1 が当てたマイグレーションを別の表（d1_migrations）で持つので、Docker 版の記録は入れない
# 記憶の使われ方の記録（usage_*）は、90 日で消える捨ててよいものなので移さない
SKIP_TABLES = {"schema_migrations", "sqlite_sequence", "usage_turns", "usage_items", "usage_reads", "usage_scene_counts"}
# D1 が受け付ける SQL 文 1 つの大きさ（バイト。末尾の「;」を含む）の最大。資料の上の上限は 100 KB で、ちょうど 100,000 バイトの文は
# 断られる（✅ 2026-12-04 に wrangler 4.170.0 の `d1 execute --local --file` で確認: 99,999 バイトは通り、100,000 バイトは
# 「statement too long: SQLITE_TOOBIG」。⚠️ --remote では未確認）
MAX_STATEMENT_BYTES = 99_999


def quote_identifier(name: str) -> str:
    """表・列の名前を SQL の識別子として引用符で囲む"""
    return '"' + name.replace('"', '""') + '"'


def literal(conn: sqlite3.Connection, value: object) -> str:
    """値を SQL のリテラルにする（文字列の引用符の扱いは SQLite の quote() に任せる）"""
    return conn.execute("SELECT quote(?)", (value,)).fetchone()[0]


def labelled_statements(conn: sqlite3.Connection, nul_rows: list[str] | None = None) -> list[tuple[str, str]]:
    """すべての表の行を、（どの行かの説明, 列名つきの INSERT 文）にする（表は名前の順、行は rowid の順）。

    文字列の中の NUL 文字は除く。除いた行の説明（元のデータベースで行を探せるように rowid を添える）を nul_rows に足す（渡されたとき）。

    説明は「表の名前 主キーの列=値」（例: memories id='abc123'、memory_revisions memory_id='abc123' revision=2）。
    上限を超えた文を知らせるときに、直す行を特定するために使う。主キーの無い表は最初の列を使い、長い値は 60 文字で切って「…」を付ける。
    """
    out: list[tuple[str, str]] = []
    tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
    for table in tables:
        if table in SKIP_TABLES:
            continue
        info = list(conn.execute(f"PRAGMA table_info({quote_identifier(table)})"))
        columns = [r[1] for r in info]
        # 主キーの列の位置（複合の主キーは定義の順）。無ければ最初の列
        key_positions = [i for _, i in sorted((r[5], i) for i, r in enumerate(info) if r[5] > 0)] or [0]
        column_list = ", ".join(quote_identifier(c) for c in columns)
        for rowid, *row in conn.execute(f"SELECT rowid, {column_list} FROM {quote_identifier(table)} ORDER BY rowid"):
            clean = [v.replace("\x00", "") if isinstance(v, str) else v for v in row]
            values = [literal(conn, v) for v in clean]
            label = table + "".join(f" {columns[i]}={values[i] if len(values[i]) <= 60 else values[i][:60] + '…'}" for i in key_positions)
            if nul_rows is not None and row != clean:
                # 主キーに NUL があると、除いた後の値では元の行を探せないので、rowid を添える
                nul_rows.append(f"{label}（rowid={rowid}）")
            out.append((label, f"INSERT INTO {quote_identifier(table)} ({column_list}) VALUES ({', '.join(values)});"))
    return out


def statements(conn: sqlite3.Connection) -> list[str]:
    """すべての表の行を、列名つきの INSERT 文にする（表は名前の順、行は rowid の順）。文字列の中の NUL 文字は除く（どの行かは返さない）"""
    return [sql for _, sql in labelled_statements(conn)]


def insert_error(conn: sqlite3.Connection, labelled: list[tuple[str, str]]) -> str | None:
    """書き出す文を、元と同じスキーマ（表と索引）の空のデータベースに順に入れてみて、入らない文があれば「どの行か: 理由」を返す。

    NUL 文字を除いた結果、主キーや一意の索引が重なる行ができていないかを確かめる（1 文でも失敗すると、D1 は取り込み全体を断る）。
    """
    check = sqlite3.connect(":memory:")
    try:
        for (sql,) in conn.execute("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type = 'table' DESC"):
            check.execute(sql)
        for label, sql in labelled:
            try:
                check.execute(sql)
            except sqlite3.Error as e:
                return f"{label}: {e}"
    finally:
        check.close()
    return None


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
    # パスに ? や # があっても同じファイルを開くように、エスケープした URI にする
    conn = sqlite3.connect(f"{source.resolve().as_uri()}?mode=ro", uri=True)
    try:
        pending = underived_count(conn)
        if pending is None or pending > 0:
            print("error: 検索用の列が埋まっていない記憶がある。先に Docker 版の Memory Service を v3.0.0 以降で 1 回起動する"
                  f"（埋まっていない記憶: {'すべて' if pending is None else pending}）", file=sys.stderr)
            return 1
        nul_rows: list[str] = []
        labelled = labelled_statements(conn, nul_rows)
        # NUL を除いた行があるときだけ、除いた結果が重ならないかを、実際に入れてみて確かめる
        failed = insert_error(conn, labelled) if nul_rows else None
        if failed:
            print("error: NUL 文字（U+0000）を除くと、ほかの行と主キーか一意の索引が重なって D1 に入らない行がある（入らなかった行と理由）:", file=sys.stderr)
            print(f"  {failed}", file=sys.stderr)
            print("NUL 文字を含む行:", file=sys.stderr)
            for label in nul_rows:
                print(f"  {label}", file=sys.stderr)
            print("重なる行のどちらかを、元のデータベースで消してから取り直す（NUL を含む ID の記憶は、API では指せないことがある。"
                  "そのときはバックアップの写しを sqlite3 で開き、上の rowid で消す）", file=sys.stderr)
            return 1
    finally:
        conn.close()
    rows = [sql for _, sql in labelled]
    too_long = [(len(sql.encode("utf-8")), label) for label, sql in labelled if len(sql.encode("utf-8")) > MAX_STATEMENT_BYTES]
    if too_long:
        print(f"error: D1 の SQL 文 1 つの上限（{MAX_STATEMENT_BYTES} バイト）を超える文が {len(too_long)} 個ある。"
              "本文の長い記憶を、先に Docker 版で削除するか短くして（PATCH）、バックアップから取り直す"
              "（短くすると前の版が memory_revisions に残る。その行が上限を超えるなら、記憶ごと削除する）:", file=sys.stderr)
        for size, label in too_long:
            print(f"  {size} バイト: {label}", file=sys.stderr)
        return 1
    # 記憶と API キーのハッシュが入るので、本人だけが読める権限で作る
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write("\n".join(rows) + "\n")
    os.chmod(dest, 0o600)
    if nul_rows:
        print(f"注意: NUL 文字（U+0000）を {len(nul_rows)} 行から除いて書き出した（D1 に入れると、書き出しを戻せなくなるため。元のデータベースは変えていない）:")
        for label in nul_rows:
            print(f"  {label}")
    print(f"ok: {len(rows)} 文を {dest} に書き出した（最長 {max((len(s.encode('utf-8')) for s in rows), default=0)} バイト）")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

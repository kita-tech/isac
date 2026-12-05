#!/usr/bin/env python3
"""
memory-service/wrangler.toml の database_id を本番の D1 の ID に置き換えた写し（wrangler.prod.toml）を作る。

タグでのデプロイ（.github/workflows/deploy.yml）が使う。ID は引数ではなく環境変数 D1_DATABASE_ID から読む
（コマンドの行がログに残っても値が出ないように）。エラーのメッセージにも値を出さない。

使い方: D1_DATABASE_ID=... python3 scripts/make-prod-wrangler.py <wrangler.toml> <出力先>
"""

import os
import re
import sys

UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
LINE_RE = re.compile(r'^database_id = "[^"\n]*"$', re.MULTILINE)


def make_prod_config(text: str, database_id: str) -> str:
    """database_id の行（ちょうど 1 行）を置き換えた全文を返す。ID が UUID の形でない・行が 1 行でなければ ValueError"""
    db_id = database_id.lower()
    if not UUID_RE.fullmatch(db_id):
        raise ValueError("D1_DATABASE_ID が UUID の形ではありません")
    if len(LINE_RE.findall(text)) != 1:
        raise ValueError('database_id = "..." の行がちょうど 1 行ではありません')
    return LINE_RE.sub(f'database_id = "{db_id}"', text)


def main(argv: list[str]) -> int:
    """CLI の入口。成功で 0、失敗で 1"""
    if len(argv) != 3:
        print("使い方: make-prod-wrangler.py <wrangler.toml> <出力先>", file=sys.stderr)
        return 1
    db_id = os.environ.get("D1_DATABASE_ID", "")
    try:
        with open(argv[1], encoding="utf-8") as f:
            out = make_prod_config(f.read(), db_id)
    except ValueError as e:
        print(f"エラー: {e}", file=sys.stderr)
        return 1
    with open(argv[2], "w", encoding="utf-8") as f:
        f.write(out)
    print(f"{argv[2]} を作りました")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

#!/usr/bin/env python3
"""
本番の Worker に入れる secret を検査し、Worker ごとの JSON（wrangler deploy --secrets-file に渡す）を作る。

タグでのデプロイ（.github/workflows/deploy.yml）が、D1 のスキーマ更新より前に使う。値は引数ではなく環境変数から読む
（ADMIN_API_KEY・SESSION_SECRET は GitHub の Secrets、MEMORY_SERVICE_URL は Variables）。標準出力・エラーの文には
名前だけを出し、値は出さない。検査がすべて通ってから 2 つのファイルを権限 600 で書く（失敗したら何も書かない）。
JSON にするのは、.env 形式だと wrangler が値の $VAR を展開してしまうため。

使い方: ADMIN_API_KEY=... SESSION_SECRET=... MEMORY_SERVICE_URL=... \
        python3 scripts/make-worker-secrets.py <Memory Service 用の出力先> <管理画面用の出力先>
"""

import json
import os
import sys
import unicodedata
from collections.abc import Mapping
from urllib.parse import urlsplit

# web/server/session.ts の SESSION_SECRET_MIN_LENGTH と同じ
SESSION_SECRET_MIN_LENGTH = 32
MEMORY_NAMES = ("ADMIN_API_KEY",)
WEB_NAMES = ("SESSION_SECRET", "MEMORY_SERVICE_URL")


def _check_common(name: str, value: str | None) -> str:
    """ある・空でない・前後に空白が無い・制御文字が無いことを確かめて値を返す。満たさなければ ValueError（文に値は入れない）"""
    if not value:
        raise ValueError(f"{name} がありません（GitHub の Secrets／Variables を確かめてください）")
    if value != value.strip():
        raise ValueError(f"{name} の前後に空白か改行があります")
    # Cc（C0・DEL・C1）と行・段落の区切り（U+2028・U+2029）
    if any(unicodedata.category(c) in ("Cc", "Zl", "Zp") for c in value):
        raise ValueError(f"{name} に制御文字があります")
    return value


def build_secrets(env: Mapping[str, str]) -> tuple[dict[str, str], dict[str, str]]:
    """環境変数から (Memory Service 用, 管理画面用) の secret を作る。不正なら ValueError"""
    values = {name: _check_common(name, env.get(name)) for name in MEMORY_NAMES + WEB_NAMES}
    if len(values["SESSION_SECRET"]) < SESSION_SECRET_MIN_LENGTH:
        raise ValueError(f"SESSION_SECRET は {SESSION_SECRET_MIN_LENGTH} 文字以上にしてください")
    raw_url = values["MEMORY_SERVICE_URL"]
    url = urlsplit(raw_url)
    try:
        url.port  # 範囲外・数字でないポートは ValueError
    except ValueError:
        raise ValueError("MEMORY_SERVICE_URL のポートが正しくありません") from None
    if url.scheme != "https" or not url.hostname:
        raise ValueError("MEMORY_SERVICE_URL は https:// で始まる URL にしてください")
    if url.username is not None or url.password is not None:
        raise ValueError("MEMORY_SERVICE_URL にユーザー名・パスワード（…@）を入れないでください")
    # 管理画面は「URL + パス」で呼ぶので、空白・クエリ・フラグメントがあると呼び出し先が壊れる
    if any(c.isspace() for c in raw_url) or url.query or url.fragment or "?" in raw_url or "#" in raw_url:
        raise ValueError("MEMORY_SERVICE_URL に空白・? ・# を入れないでください")
    return {n: values[n] for n in MEMORY_NAMES}, {n: values[n] for n in WEB_NAMES}


def _write_private_json(path: str, data: dict[str, str]) -> None:
    """data を JSON で path に書く。権限は 600（既にあるファイルも 600 にする）"""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)


def main(argv: list[str]) -> int:
    """CLI の入口。成功で 0、失敗で 1"""
    if len(argv) != 3:
        print("使い方: make-worker-secrets.py <Memory Service 用の出力先> <管理画面用の出力先>", file=sys.stderr)
        return 1
    try:
        memory, web = build_secrets(os.environ)
    except ValueError as e:
        print(f"エラー: {e}", file=sys.stderr)
        return 1
    _write_private_json(argv[1], memory)
    _write_private_json(argv[2], web)
    print(f"{argv[1]} と {argv[2]} を作りました")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

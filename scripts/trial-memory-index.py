#!/usr/bin/env python3
"""
記憶の注入を「見出し＋ID」にする試作（使い捨て）: 索引の注入文の組み立てと、claude -p の
stream-json から「引いた記憶」を読み取る関数。

このファイルを読み込んでも副作用は無い（実行用の部分は後の Task で足す）。
"""

from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

VERSIONS = ("idx-plain", "idx-strong", "idx-all")

GUIDE_PLAIN = "関係しそうな記憶の索引。要るものは全文を読める。"
GUIDE_STRONG = (
    "これは関連する記憶の索引である。作業を始める前に、要るものを必ず全文で読み、"
    "索引に無いものは検索せよ。"
)

HEADER = "## 📇 記憶の索引"

# /memory/<id> の ID。区切りの文字で止め、/memory/<id>/feedback のような下の道は数えない
_MEMORY_RE = re.compile(r"/memory/([^\s\"'/?|;&)><`]+)(?=[\s\"'?|;&)><`]|$)")
_SEARCH_RE = re.compile(r"/search\?([^\s\"']+)")
_SEARCH_ANY_RE = re.compile(r"/search(?![\w/-])")
_DATA_QUERY_RE = re.compile(
    r"--data-urlencode[=\s]+(?:\"query=([^\"]*)\"|'query=([^']*)'|query=([^\s|;&)><`\"']*))"
)
# 記憶の呼び出しとみなすのは isac-curl / curl を呼ぶ Bash だけ（grep "/search" などは数えない）
_CURL_RE = re.compile(r"(?<![\w-])(?:isac-)?curl(?![\w-])")
_TOKEN_RE = re.compile(r"[0-9A-Za-z_-]+")


def build_index_text(version: str, ids: list[str], headlines: dict[str, str], memory_url: str) -> str:
    """索引の注入文を作る。見出しの無い ID は飛ばし、1 件も無ければ空文字を返す。

    idx-strong だけ案内が強い言い方になる（idx-plain と idx-all は同じ案内）。
    """
    rows = [f"- {headlines[i]} (id: {i})" for i in ids if i in headlines]
    if not rows:
        return ""
    guide = GUIDE_STRONG if version == "idx-strong" else GUIDE_PLAIN
    how = (
        f'全文: isac-curl "{memory_url}/memory/{{id}}"\n'
        f'探す: isac-curl "{memory_url}/search?query=...&scope_id=isac"'
    )
    return "\n".join([HEADER, *rows, "", guide, how]) + "\n"


def _result_text(content: Any) -> str:
    """tool_result の content（文字列または text ブロックの配列）を文字列にする"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            b.get("text", "") for b in content if isinstance(b, dict) and isinstance(b.get("text"), str)
        )
    return ""


def parse_stream(lines: list[str], known_ids: set[str]) -> dict:
    """claude -p --output-format stream-json の行から、引いた記憶などを読み取る。

    - pulled_ids: Bash の `/memory/<id>` の ID と、/search の tool_result に出た known_ids の ID
      （出てきた順・重複なし。known_ids に無い ID は数えない）。/memory の結果の本文は見ない
    - searched / queries: /search を呼んだか、その query（URL デコード済み）
    - model: system/init の model。tokens: result の usage の
      input_tokens + output_tokens + cache_creation_input_tokens + cache_read_input_tokens
      （キャッシュ分も実際に処理された入力なので含める）。turns: num_turns
    JSON でない行は黙って飛ばす。
    """
    pulled: list[str] = []
    queries: list[str] = []
    searched = False
    model: str | None = None
    tokens = 0
    turns = 0
    search_ids: set[str] = set()  # 結果を読む対象の tool_use の id

    def add(i: str) -> None:
        if i in known_ids and i not in pulled:
            pulled.append(i)

    for line in lines:
        try:
            ev = json.loads(line)
        except (ValueError, TypeError):
            continue
        if not isinstance(ev, dict):
            continue
        typ = ev.get("type")
        if typ == "system" and ev.get("subtype") == "init":
            model = ev.get("model") or model
        elif typ == "result":
            u = ev.get("usage") or {}
            tokens = sum(int(u.get(k) or 0) for k in (
                "input_tokens", "output_tokens",
                "cache_creation_input_tokens", "cache_read_input_tokens"))
            turns = int(ev.get("num_turns") or 0)
        elif typ in ("assistant", "user"):
            content = (ev.get("message") or {}).get("content")
            if not isinstance(content, list):
                continue
            for b in content:
                if not isinstance(b, dict):
                    continue
                if typ == "assistant" and b.get("type") == "tool_use" and b.get("name") == "Bash":
                    cmd = (b.get("input") or {}).get("command") or ""
                    if not _CURL_RE.search(cmd):
                        continue
                    for m in _MEMORY_RE.finditer(cmd):
                        add(unquote(m.group(1)))
                    if _SEARCH_ANY_RE.search(cmd):
                        searched = True
                        search_ids.add(b.get("id"))
                        for sm in _SEARCH_RE.finditer(cmd):
                            q = parse_qs(urlparse("x?" + sm.group(1)).query).get("query")
                            if q:
                                queries.append(q[0])
                        for dm in _DATA_QUERY_RE.finditer(cmd):
                            queries.append(next(g for g in dm.groups() if g is not None).strip())
                elif typ == "user" and b.get("type") == "tool_result" and b.get("tool_use_id") in search_ids:
                    for tok in _TOKEN_RE.findall(_result_text(b.get("content"))):
                        add(tok)
    return {"pulled_ids": pulled, "searched": searched, "queries": queries,
            "model": model, "tokens": tokens, "turns": turns}

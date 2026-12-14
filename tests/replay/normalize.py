"""再生の道具: 比べるデータの揺れ（印・時刻・パス・ポート）を決まった記号に置き換える。

記号化は比べるデータにだけ当て、実行には当てない。
"""

from __future__ import annotations

import re
from typing import Any

ISO_RE = re.compile(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?")
STUB_RE = re.compile(r"127\.0\.0\.1:\d+")
EPOCH_RE = re.compile(r"(?<![0-9A-Za-z])1\d{9}(?:\d{3})?(?![0-9A-Za-z])")


class MappingBroken(Exception):
    """記号と値の対応が崩れた（同じ記号に別の値、または同じ値に別の記号を結ぼうとした）。"""


class Normalizer:
    """実行中に分かった印の値だけを <TURN1>・<TURN2>… に、時刻・エポック秒・パス・スタブの URL を記号に置き換える。

    印を正規表現で推測しない（記憶の ID も 8 桁の 16 進で、8 桁の数値も当たるため）。印は add_turn で教える。
    """

    def __init__(self) -> None:
        self._by_symbol: dict[str, str] = {}
        self._by_value: dict[str, str] = {}

    def bind(self, symbol: str, value: str) -> None:
        """記号と値を結ぶ。同じ結びは何度でもよく、食い違えば MappingBroken。"""
        if self._by_symbol.get(symbol, value) != value or self._by_value.get(value, symbol) != symbol:
            raise MappingBroken(f"{symbol} ↔ {value} は、すでに結んだ対応と食い違う")
        self._by_symbol[symbol] = value
        self._by_value[value] = symbol

    def add_turn(self, value: str) -> str:
        """印の値を、出てきた順の次の記号（<TURN1>…）に結ぶ。すでに結んでいればその記号を返す。"""
        if value not in self._by_value:
            self.bind(f"<TURN{sum(1 for k in self._by_symbol if k.startswith('<TURN')) + 1}>", value)
        return self._by_value[value]

    def normalize(self, value: Any, roots: dict[str, str]) -> Any:
        """値の中の文字列（辞書の鍵も）を置き換えて返す。

        roots は記号とパスの対応。{"<HOME>": "/tmp/x/home"} でも {"/tmp/x/home": "HOME"}（記号は <> で囲む）でもよい。
        長いパスから先に置き換える。
        """
        pairs = []
        for k, v in roots.items():
            symbol, path = (k, v) if k.startswith("<") and k.endswith(">") else (f"<{v}>", k)
            if path:
                pairs.append((path.rstrip("/") or "/", symbol))
        pairs.sort(key=lambda p: len(p[0]), reverse=True)
        return self._walk(value, pairs)

    def _walk(self, v: Any, pairs: list[tuple[str, str]]) -> Any:
        if isinstance(v, str):
            return self._text(v, pairs)
        if isinstance(v, list):
            return [self._walk(x, pairs) for x in v]
        if isinstance(v, tuple):
            return tuple(self._walk(x, pairs) for x in v)
        if isinstance(v, dict):
            return {self._text(k, pairs) if isinstance(k, str) else k: self._walk(x, pairs) for k, x in v.items()}
        return v

    def _text(self, s: str, pairs: list[tuple[str, str]]) -> str:
        for path, symbol in pairs:
            s = s.replace(path, symbol)
        s = ISO_RE.sub("<TIME>", s)
        s = STUB_RE.sub("<STUB>", s)
        s = EPOCH_RE.sub("<EPOCH>", s)
        for value, symbol in sorted(self._by_value.items(), key=lambda kv: -len(kv[0])):
            s = re.sub(r"(?<![0-9A-Za-z_-])" + re.escape(value) + r"(?![0-9A-Za-z_-])", symbol, s)
        return s

"""再生の道具: 比べるデータの揺れ（印・時刻・パス・ポート）を決まった記号に置き換える。

記号化は比べるデータにだけ当て、実行には当てない。
"""

from __future__ import annotations

import re
from typing import Any

ISO_RE = re.compile(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?")
STUB_RE = re.compile(r"127\.0\.0\.1:\d+")
EPOCH_RE = re.compile(r"(?<![0-9A-Za-z])1\d{9}(?:\d{3})?(?![0-9A-Za-z])")
# 既定の印の形（前後が英数字・_・- でない 8 文字の小文字 16 進）。harness は、印が出る文脈に絞った正規表現を渡せる
DEFAULT_TURN_RE = r"(?<![0-9A-Za-z_-])[0-9a-f]{8}(?![0-9A-Za-z_-])"


class MappingBroken(Exception):
    """記号と値の対応が崩れた（同じ記号に別の値、または同じ値に別の記号を結ぼうとした）。"""


class Normalizer:
    """印を出てきた順に <TURN1>・<TURN2>… に、時刻・エポック秒・パス・スタブの URL を記号に置き換える。"""

    def __init__(self, turn_re: str = DEFAULT_TURN_RE) -> None:
        self._turn_re = re.compile(turn_re)
        self._by_symbol: dict[str, str] = {}
        self._by_value: dict[str, str] = {}

    def bind(self, symbol: str, value: str) -> None:
        """記号と値を結ぶ。同じ結びは何度でもよく、食い違えば MappingBroken。"""
        if self._by_symbol.get(symbol, value) != value or self._by_value.get(value, symbol) != symbol:
            raise MappingBroken(f"{symbol} ↔ {value} は、すでに結んだ対応と食い違う")
        self._by_symbol[symbol] = value
        self._by_value[value] = symbol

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
        return self._turn_re.sub(self._turn_symbol, s)

    def _turn_symbol(self, m: re.Match[str]) -> str:
        value = m.group(0)
        if value not in self._by_value:
            self.bind(f"<TURN{sum(1 for k in self._by_symbol if k.startswith('<TURN')) + 1}>", value)
        return self._by_value[value]

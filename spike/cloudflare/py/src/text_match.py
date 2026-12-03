"""
記憶の検索で使う、クエリと本文の照合（日本語対応）。

これまでの照合は「空白で区切った単語の集合どうしの一致」だった。日本語の文には空白がほとんど無いので、
本文もクエリも大きな1つのかたまりになり、日本語のクエリはほぼ一致しなかった（一致 0 件のときの
フォールバック＝重要度順の上位が毎回返っていた）。

ここでは追加の依存なしに、次の方法で照合する。
- クエリから検索語を取り出す: 英数字の語、カタカナの語、漢字の語（2文字以上）。ひらがなと記号は区切りとみなす
  （助詞・送り仮名がほとんどで、語として使うと「の」「する」のような語でどの記憶にも当たってしまうため）。
  4文字以上の漢字の語は、2文字ずつの部分語も弱い重みで足す（「有効期限切替」で「有効期限」の記憶にも当たるように）。
- 本文とタグに検索語が部分文字列として含まれるかを見る（2文字の語も扱える。FTS5 の trigram は3文字未満に当たらない）。
- 語の重みは、候補の中で多くの記憶に出てくる語ほど小さくする（IDF）。「確認」「対応」のようなありふれた語で順位が決まらないように。
  候補の 2 割を超える記憶に出てくる語は、手がかりにならないので使わない（候補が 20 件以上のとき）。

記憶の件数は数千件規模なので、候補をすべて Python で照合しても十分速い（1,000件で数ミリ秒）。
件数が桁違いに増えたら、SQLite の FTS5 で候補を絞ってからここで順位を付ける形に変える。
"""

from __future__ import annotations

import math
import re
import unicodedata
from typing import Callable, Iterable, Sequence, TypeVar

T = TypeVar("T")

# 一度に使う検索語の上限（プロンプト全文がクエリとして渡るため、長い文で語が増えすぎないように）
MAX_TERMS = 40
# 部分語（漢字の2文字ずつ）の重み。元の語より弱くする
SUBTERM_WEIGHT = 0.5
# タグに含まれる語の重みの倍率（タグは人が付けた要約なので、本文より強い手がかり）
TAG_BONUS = 2.0
# 候補の COMMON_RATIO を超える割合の記憶に出てくる語は、手がかりにならないので使わない
# （実データで、自動保存の作業記録の 4 割近くに「ドキュメント」「md」「pr」が出ており、IDF で弱めても
# それだけの一致で関係の薄い記憶が上位に来た）。候補が少ないときは割合が当てにならないので適用しない。
COMMON_RATIO = 0.2
COMMON_MIN_DOCS = 20

# 英語のありふれた語（語として数えない）
_EN_STOPWORDS = frozenset(
    "a an and are as at be but by can do does for from has have how i if in into is it its me my no not of on or "
    "please so that the then there this to was we what when where which who why will with you your".split()
)

# 文字の種類ごとの連続（英数字の語は . _ - / # も語の一部として許す。ファイル名や識別子、#123 のため）
_TOKEN_RE = re.compile(
    r"(?P<ascii>[0-9a-z][0-9a-z._\-/#]*[0-9a-z]|[0-9a-z])"
    r"|(?P<kata>[ァ-ヺー]+)"
    r"|(?P<kanji>[㐀-䶿一-鿿豈-﫿々〆]+)"
)


def normalize(text: str) -> str:
    """全角英数・半角カナなどの表記ゆれをそろえ、小文字にする。"""
    return unicodedata.normalize("NFKC", text or "").lower()


def extract_terms(query: str) -> list[tuple[str, float]]:
    """クエリから検索語と重みを取り出す（重複は除き、出てきた順に MAX_TERMS 個まで）。"""
    terms: dict[str, float] = {}

    def add(term: str, weight: float) -> None:
        if len(terms) >= MAX_TERMS and term not in terms:
            return
        terms[term] = max(weight, terms.get(term, 0.0))

    for m in _TOKEN_RE.finditer(normalize(query)):
        word = m.group(0)
        if m.lastgroup == "ascii":
            # 英数字は2文字以上、ありふれた語は除く（数字だけの語は PR 番号などに使うので残す）
            if len(word) >= 2 and word not in _EN_STOPWORDS:
                add(word, 1.0)
            # 記号でつながった語（isac-pr-review-v2、main.py など）は、部品も弱い重みで足す
            parts = [p for p in re.split(r"[._\-/#]+", word) if len(p) >= 2 and p not in _EN_STOPWORDS]
            if len(parts) >= 2:
                for p in parts:
                    add(p, SUBTERM_WEIGHT)
        elif m.lastgroup == "kata":
            if len(word) >= 2 and word != "ー" * len(word):
                add(word, 1.0)
        else:  # kanji
            if len(word) >= 2:
                add(word, 1.0)
            if len(word) >= 4:
                for i in range(len(word) - 1):
                    add(word[i:i + 2], SUBTERM_WEIGHT)
    return list(terms.items())


def rank(
    items: Sequence[T],
    query: str,
    text_of: Callable[[T], str],
    tags_of: Callable[[T], Iterable[str]],
) -> list[tuple[float, T]]:
    """クエリに一致した記憶を、スコアの高い順に返す（一致しないものは含めない）。

    同じスコアのものは、渡された順（呼び出し側の並び。重要度順や新しい順）を保つ。
    """
    return [(score, it) for score, it, _ in rank_detailed(items, query, text_of, tags_of)]


def rank_detailed(
    items: Sequence[T],
    query: str,
    text_of: Callable[[T], str],
    tags_of: Callable[[T], Iterable[str]],
) -> list[tuple[float, T, list[str]]]:
    """rank と同じ順で、一致した検索語（スコアに効いたもの）も一緒に返す。検索の質を調べるときに使う。"""
    terms = extract_terms(query)
    if not terms or not items:
        return []

    docs = [(normalize(text_of(it)), normalize(" ".join(tags_of(it) or []))) for it in items]
    n = len(docs)
    # 候補の中でその語を含む記憶の数（IDF の計算用）
    df = {t: sum(1 for body, tags in docs if t in body or t in tags) for t, _ in terms}
    if n >= COMMON_MIN_DOCS:
        df = {t: (0 if c > n * COMMON_RATIO else c) for t, c in df.items()}

    scored: list[tuple[float, int, T, list[str]]] = []
    for idx, (it, (body, tags)) in enumerate(zip(items, docs)):
        score = 0.0
        matched: list[str] = []
        for term, weight in terms:
            if df[term] == 0:
                continue
            idf = math.log(1.0 + n / df[term])
            if term in tags:
                score += weight * idf * TAG_BONUS
                matched.append(term)
            elif term in body:
                score += weight * idf
                matched.append(term)
        if score > 0:
            scored.append((score, idx, it, matched))

    scored.sort(key=lambda x: (-x[0], x[1]))
    return [(s, it, m) for s, _, it, m in scored]

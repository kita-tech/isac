"""
memory-service/text_match.py（記憶の検索の照合）の単体テスト。Memory Service の起動は不要。

実行: pytest tests/test_text_match.py
"""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "memory-service"))

from text_match import COMMON_MIN_DOCS, COMMON_RATIO, MAX_TERMS, SUBTERM_WEIGHT, extract_terms, normalize, rank  # noqa: E402


def terms(q):
    return [t for t, _ in extract_terms(q)]


def ranked(docs, q, tags=None):
    tags = tags or {}
    return [d for _, d in rank(docs, q, lambda d: d, lambda d: tags.get(d, []))]


class TestExtractTerms:
    def test_japanese_sentence_splits_on_hiragana(self):
        """空白の無い日本語の文から、漢字・カタカナの語を取り出す（以前は文全体が1語になり一致しなかった）"""
        assert terms("認証の有効期限を延ばしたい")[:2] == ["認証", "有効期限"]
        assert terms("ワークツリーでレビューして") == ["ワークツリー", "レビュー"]

    def test_two_char_kanji_is_a_term(self):
        """2文字の漢字語も語になる（FTS5 の trigram では当たらない長さ）"""
        assert terms("認証") == ["認証"]

    def test_single_chars_and_hiragana_only_are_dropped(self):
        """1文字の漢字・ひらがなだけの文は語にしない（どの記憶にも当たる語で順位が決まらないように）"""
        assert terms("これはなに") == []
        assert terms("値を見る") == []

    def test_long_kanji_word_adds_weak_bigrams(self):
        weights = dict(extract_terms("有効期限切替"))
        assert weights["有効期限切替"] == 1.0
        assert weights["有効"] == SUBTERM_WEIGHT and weights["切替"] == SUBTERM_WEIGHT

    def test_three_char_kanji_word_has_no_bigrams(self):
        assert terms("決定事") == ["決定事"]

    def test_ascii_words_and_stopwords(self):
        assert terms("How to fix the JWT auth") == ["fix", "jwt", "auth"]

    def test_ascii_compound_adds_parts(self):
        weights = dict(extract_terms("isac-pr-review-v2 を直す"))
        assert weights["isac-pr-review-v2"] == 1.0
        assert weights["review"] == SUBTERM_WEIGHT and weights["isac"] == SUBTERM_WEIGHT
        assert "v2" in weights

    def test_fullwidth_and_halfwidth_kana_are_normalized(self):
        """全角英数・半角カナは NFKC でそろえる"""
        assert terms("ＪＷＴ認証") == ["jwt", "認証"]
        assert terms("ﾜｰｸﾂﾘｰ") == ["ワークツリー"]

    def test_long_dash_only_katakana_is_not_a_term(self):
        assert terms("ーー") == []

    def test_duplicates_removed_and_capped(self):
        assert terms("認証 認証 認証") == ["認証"]
        long_query = " ".join(f"word{i}" for i in range(MAX_TERMS * 2))
        assert len(extract_terms(long_query)) == MAX_TERMS

    @pytest.mark.parametrize("q", ["", "   ", "!!!", "*", "😀🔥", "<script>", "'; DROP TABLE memories;--"])
    def test_symbols_only_or_empty(self, q):
        """記号だけ・空・絵文字は語にならない（例外を出さない）"""
        assert isinstance(extract_terms(q), list)
        assert terms("*") == []

    def test_sql_like_text_is_just_words(self):
        assert terms("'; DROP TABLE memories;--") == ["drop", "table", "memories"]


class TestRank:
    DOCS = [
        "JWT 認証の有効期限を 30 日に延長した",
        "Stripe の Webhook を追加",
        "有効期限切れのトークンを削除するバッチ",
        "認証まわりの確認",
    ]

    def test_japanese_query_matches(self):
        """日本語のクエリで、語を含む記憶が見つかり、多く一致するものが上に来る"""
        result = ranked(self.DOCS, "認証の有効期限を延ばしたい")
        assert result[0] == "JWT 認証の有効期限を 30 日に延長した"
        assert "Stripe の Webhook を追加" not in result

    def test_no_match_returns_empty(self):
        assert ranked(self.DOCS, "zzzqqq ないことば") == []

    def test_empty_inputs(self):
        assert ranked([], "認証") == []
        assert ranked(self.DOCS, "") == []

    def test_rare_term_beats_common_term(self):
        """多くの記憶に出てくる語より、少ない記憶にしか出ない語の一致を重く見る（IDF）"""
        docs = ["確認した A", "確認した B", "確認した C", "Webhook を確認した"]
        assert ranked(docs, "Webhook の確認")[0] == "Webhook を確認した"

    def test_tag_match_weighs_more(self):
        docs = ["本文に stripe とだけ書いた", "決済の話"]
        assert ranked(docs, "stripe", tags={"決済の話": ["stripe"]})[0] == "決済の話"

    def test_ties_keep_input_order(self):
        """同じスコアなら、渡された順（呼び出し側の重要度順など）を保つ"""
        docs = ["認証 その1", "認証 その2", "認証 その3"]
        assert ranked(docs, "認証") == docs

    def test_substring_match_for_ascii(self):
        """英数字は部分文字列で照合する（workflow で workflows にも当たる）"""
        assert ranked(["edit .claude/workflows/x.js"], "workflow") == ["edit .claude/workflows/x.js"]

    def test_case_insensitive(self):
        assert ranked(["Uses JWT tokens"], "jwt") == ["Uses JWT tokens"]

    def test_too_common_term_is_ignored(self):
        """候補の 2 割を超える記憶に出てくる語は使わない（自動保存の記録に多い「ドキュメント」だけで当たらないように）"""
        n = 30
        common = int(n * COMMON_RATIO) + 1
        docs = [f"ドキュメント: f{i}.md を編集" for i in range(common)] + [f"作業 {i}" for i in range(n - common - 1)] + ["Webhook の署名検証を追加"]
        assert ranked(docs, "ドキュメントをまとめて") == []
        assert ranked(docs, "ドキュメントの Webhook") == ["Webhook の署名検証を追加"]

    def test_common_filter_needs_enough_docs(self):
        """候補が少ないときは割合が当てにならないので、ありふれた語でも使う"""
        docs = ["ドキュメント A", "ドキュメント B"] + ["別"] * (COMMON_MIN_DOCS - 3)
        assert len(docs) < COMMON_MIN_DOCS
        assert ranked(docs, "ドキュメント") == ["ドキュメント A", "ドキュメント B"]

    def test_normalize(self):
        assert normalize("ＡＢＣ ﾃｽﾄ") == "abc テスト"
        assert normalize(None) == ""

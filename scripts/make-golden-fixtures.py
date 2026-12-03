#!/usr/bin/env python3
"""Memory Service（Python 版）の関数の出力を「正解データ」として書き出す。

Memory Service を TypeScript に書き直す（docs/DESIGN_memory_service_ts.md）ときに、移植した関数が Python 版と同じ結果を返すことを
確かめるための正解データを作る。Python 版を消した後も、正解データ（memory-service/test/fixtures/golden.json）は残して使い続ける。

  python3 scripts/make-golden-fixtures.py inputs  > memory-service/test/fixtures/inputs.json
      入力を作る（リポジトリの日本語ドキュメントの段落と、境界の値）。ホストで動く。入力は固定して使い回すので、
      中身を意図して変えるとき以外は作り直さない（ドキュメントを直すたびに正解データが変わらないように）。

  python3 make-golden-fixtures.py golden <inputs.json> <memory-service のディレクトリ>  > golden.json
      入力を Python 版の関数に通して、出力を書き出す。main.py を import するので、fastapi・tiktoken が入った環境
      （Memory Service のコンテナの中）で動かす。tests/test_golden_fixtures.py が、コミットされた golden.json と
      今の Python 版の出力が一致することを確かめる。作り直す手順はそのテストの冒頭を参照。
"""
from __future__ import annotations

import importlib.metadata
import json
import random
import re
import sys
from pathlib import Path


NO_ENCODER_EXIT = 3  # tiktoken のエンコーダが読めない（ネットワークが無いなど）。テストはこの終了コードなら飛ばす


# ============================================================
# 入力を作る
# ============================================================

def build_inputs() -> dict:
    """正解データの入力（本文・クエリ・境界の値・検証のケース）を作る。乱数の種は固定で、同じリポジトリの状態なら同じ結果になる。"""
    root = Path(__file__).resolve().parents[1]
    rng = random.Random(20261203)

    paras: list[str] = []
    for path in sorted(list(root.glob("docs/*.md")) + [root / "CLAUDE.md", root / "README.md"]):
        text = re.sub(r"```.*?```", "", path.read_text(encoding="utf-8"), flags=re.S)
        for block in re.split(r"\n\s*\n", text):
            block = block.strip()
            if 60 <= len(block) <= 1200 and re.search(r"[ぁ-ん]", block):
                paras.append(block)
    rng.shuffle(paras)
    paras = paras[:160]

    edge_texts = [
        "", " ", "\n", "a", "ab", "A", "ＡＢＣ１２３", "ｶﾀｶﾅ ﾊﾝｶｸ", "ーーー", "ー", "カ", "カナ", "漢", "漢字", "有効期限切替",
        "isac-pr-review-v2", "main.py", "#123", "PR #137 を見て", "the and for", "x" * 300, "テスト" * 50,
        "絵文字 🎉 を含む 👨‍👩‍👧 文", "tab\tand\nnewline\r\nCRLF", "ESC\x1b[31m赤\x1b[0m と \x00 NUL と \x7f DEL と \x1f US",
        "  前後に空白  ", "\x1c区切り文字で囲む\x1f", "１行目\n２行目\n３行目", "末尾に改行\n", "\n先頭に改行",
        "MySQL と mysqldb と DBの設計 と build と ui と UI", "REST API のエンドポイント。apis と rests", "next.js と Next.JS と nextjs",
        "認証（JWT / OAuth）を authentication で", "Ⅷ ㍻ ① ㈱ ﬁ ½", "İstanbul ǅ ß ẞ Σ ς", "々〆 仝 〇 ヶ ヵ ヷ ヺ ゟ",
        "㐀䶿一鿿豈﫿", "a.b_c-d/e#f", "a..b", ".a.", "1", "12", "v2", "x1y2z3",
    ]
    texts = paras[:60] + edge_texts

    queries = [
        "記憶を見せて",
        "メモリーサービスの認証を有効にしたときに、他のプロジェクトの記憶が検索で読めないことを確かめるテストを足して",
        "isac-pr-review-v2 の Workflow で独立検証が落ちる。tests/run_all_tests.sh --workflows-only を直して",
        "自動要約のワーカーが保存した記憶のカテゴリとタグを付け直すスクリプトを実行して、決定の有効期限の扱いも確認したい",
        " ".join(p[:300] for p in paras[60:68]),
        "", "の は を", "zzzz 該当なしの語 qqqq", "isac", "ISAC", "ｉｓａｃ", "有効期限切替", "PR #137", "main.py text_match.py",
        "docker compose up -d --build", "テスト", "the test of a memory",
    ]

    tags_pool = ["memory", "hooks", "skill", "review", "test", "docker", "api", "認証", "自動要約", "検索", "バックアップ", "todo", "pr", "設計", "ISAC", "Memory-Service"]

    def items(start: int, n: int) -> list[dict]:
        out = []
        for i in range(n):
            out.append({
                "id": f"m{start + i:05d}",
                "content": paras[(start + i) % len(paras)] + (f"\n（補足 {start + i}）" if start + i >= len(paras) else ""),
                "tags": rng.sample(tags_pool, rng.randint(0, 3)),
            })
        return out

    # 記憶の集まりは 1 回だけ書き、照合のケースからは番号で指す（クエリごとに写すとファイルが数 MB になる）
    item_sets = [items(n * 7, n) for n in (0, 1, 5, 19, 20, 21, 120, 400)]
    rank_sets = [{"query": q, "items": i} for i in range(len(item_sets)) for q in queries]

    category_cases = [{"content": t, "file_path": None} for t in texts]
    for fp in ["tests/test_x.py", "src/foo_test.go", "a/b.test.ts", "docs/guide.txt", "README", "notes.md", "src/components/A.ts", "x.tsx",
               "src/api/users.py", "docker-compose.yml", "k8s/deploy.yaml", "infra/main.tf", "Dockerfile", "src/app/page.js", "TEST_plan.TXT"]:
        for t in ["記録", "認証の設計", "DB の移行", ""]:
            category_cases.append({"content": t, "file_path": fp})

    tags_cases = [{"explicit": [], "content": t, "file_path": None} for t in texts]
    tags_cases += [
        {"explicit": ["a", "b", "a", " c ", "", "  "], "content": "python と docker", "file_path": None},
        {"explicit": [f"t{i}" for i in range(15)], "content": "x", "file_path": None},
        {"explicit": ["Auth", "auth"], "content": "x", "file_path": None},
        {"explicit": ["\x1c\x1d"], "content": "redis のキャッシュ", "file_path": None},
        {"explicit": [], "content": "x", "file_path": "src/user-auth_service.test.py"},
        {"explicit": [], "content": "python javascript typescript react vue next.js nuxt fastapi django flask postgres mysql", "file_path": "a/the_and_for.py"},
        {"explicit": [], "content": "", "file_path": "noext"},
        {"explicit": [], "content": "", "file_path": ".hidden"},
    ]

    summary_cases = texts + ["あ" * 99, "あ" * 100, "あ" * 101, "🎉" * 99, "🎉" * 100, "🎉" * 101, "  先頭の空白\n2 行目", "\n\n空行から"]

    metadata_cases = [
        {}, {"a": "x\x1by", "b": ["\x00", 1, None, {"c": "\x7f"}], "d": {"e": {"f": "ok\tタブは残す"}}}, {"n": 1.5, "t": True, "z": None},
        {"\x1bkey": "キーは直さない"},
    ]

    expires_at_cases = [
        "2026-12-31T23:59:59", "2026-12-31", "2026-12-31T23:59:59Z", "2026-12-31T23:59:59+09:00", "2026-12-31T23:59:59.123456",
        "2026-12-31 23:59:59", "20261231", "20261231T235959", "2026-12-31T23:59", "2026-12-31T23", "2026-W01-1", "2026-13-01", "2026-02-30",
        "", " ", "tomorrow", "2026/12/31", "2026-12-31T24:00:00", "2026-12-31T23:59:60", "2026-1-1", "+2026-12-31", "2026-12-31T23:59:59.1",
        "2026-12-31t23:59:59", "2026-12-31T23:59:59z", "0000", "0001-01-01", "9999-12-31T23:59:59.999999",
    ]

    actor_cases = [None, "", "auto-summary", " auto-summary ", "hook:post-edit", "A", "a b", "a" * 64, "a" * 65, "あ", "a\n", "\x1ca\x1c", "a_b-c:d"]

    strip_cases = ["", " a ", "\ta\n", "\x1ca\x1f", "\x0ba\x0c", "\u3000全角空白\u3000", "\xa0nbsp\xa0", "\u200bzero\u200b", "\ufeffbom\ufeff",
                   "\u2028ls\u2029", "\x85nel\x85", "\x00nul\x00", "\x1bEsc\x1b"]

    round_cases = [[0.5, 0], [1.5, 0], [2.5, 0], [0.125, 2], [0.135, 2], [2.675, 2], [1.00005, 4], [0.00005, 4], [0.00015, 4], [3.14159265, 4],
                   [7.569100638448491, 4], [0.045, 2], [0.055, 2], [1e-9, 4], [123456.78945, 4], [0.3333333333333333, 3], [0.6665, 3], [0.6675, 3], [-0.5, 0], [-2.5, 0]]

    api_key_cases = ["isac_test_admin_key_12345", "", "isac_" + "a" * 43, "日本語のキー", "key with space", "🎉"]

    long_text = "\n".join(paras[70:90])
    truncate_texts = [paras[0], long_text, "あ" * 4000, "word " * 2000, "🎉" * 800, "短い"]
    truncate_cases = [{"text": i, "max_tokens": t, "id": "abc12345"} for i in range(len(truncate_texts)) for t in (1, 5, 40, 41, 100, 400, 1000)]

    def mem(i: int, content: str, summary: str | None, summary_source: str | None) -> dict:
        return {"id": f"b{i:04d}", "content": content, "summary": summary, "summary_source": summary_source}

    pool = [mem(i, paras[90 + i], None, None) for i in range(20)]
    long_pool = [
        mem(100, long_text, "書き手の短い要約", "writer"),
        mem(101, long_text, "機械的な要約", "auto"),
        mem(102, long_text, None, None),
        mem(103, "あ" * 3000, "あ" * 2000, "writer"),
        mem(104, "短い記憶", "短い", "writer"),
        mem(105, long_text, "", "writer"),
    ]
    budget_pools = {"short": pool, "long_first": long_pool + pool[:5], "long_last": pool[:3] + long_pool, "empty": []}
    budget_cases = [{"max_tokens": t, "pool": name}
                    for t in (0, -1, 1, 39, 40, 80, 81, 150, 300, 600, 800, 2000, 100000) for name in ("short", "long_first", "long_last")]
    budget_cases.append({"max_tokens": 300, "pool": "empty"})

    entry_ok = {"content": "本文", "type": "work", "scope": "project", "scope_id": "p"}
    validate_cases = {
        "MemoryEntry": [
            entry_ok, {}, {"content": None}, {"content": 1}, {"content": ""}, {"content": "x", "type": "bad"}, {"content": "x", "scope": "bad"},
            {"content": "x", "importance": "0.7"}, {"content": "x", "importance": 1.1}, {"content": "x", "importance": -0.1}, {"content": "x", "importance": "abc"},
            {"content": "x", "importance": None}, {"content": "x", "importance": True}, {"content": "x", "importance": 1}, {"content": "x", "importance": 0},
            {"content": "x", "category": "architecture"}, {"content": "x", "category": "nope"}, {"content": "x", "category": None},
            {"content": "x", "tags": "a"}, {"content": "x", "tags": ["a", 1]}, {"content": "x", "tags": None}, {"content": "x", "tags": []},
            {"content": "x", "supersedes": ["a", "b"]}, {"content": "x", "supersedes": "a"},
            {"content": "x", "metadata": []}, {"content": "x", "metadata": None}, {"content": "x", "metadata": {"a": {"b": [1, 2]}}},
            {"content": "x", "source": "hook:post-edit"}, {"content": "x", "source": "Hook"}, {"content": "x", "source": ""}, {"content": "x", "source": "a" * 64},
            {"content": "x", "source": "a" * 65}, {"content": "x", "source": "a\n"},
            {"content": "x", "session_id": "s" * 128}, {"content": "x", "session_id": "s" * 129}, {"content": "x", "session_id": "🎉" * 128}, {"content": "x", "session_id": "🎉" * 129},
            {"content": "x", "source_ref": "r" * 500}, {"content": "x", "source_ref": "r" * 501},
            {"content": "x", "provisional": "true"}, {"content": "x", "provisional": "yes"}, {"content": "x", "provisional": 1}, {"content": "x", "provisional": 2},
            {"content": "x", "provisional": "maybe"}, {"content": "x", "provisional": None}, {"content": "x", "provisional": "on"}, {"content": "x", "provisional": "0"},
            {"content": "x", "key": ""}, {"content": "x", "key": "k"}, {"content": "x", "key": "k" * 200}, {"content": "x", "key": "k" * 201}, {"content": "x", "key": None},
            {"content": "x", "unknown_field": 1}, {"content": "x", "scope_id": 5}, {"content": "x", "summary": 5}, {"content": "x", "expires_at": 5},
            {"content": "x", "type": "todo", "metadata": {"status": "pending"}}, {"content": ["x"]}, {"content": "x", "type": None},
        ],
        "MemoryUpdate": [
            {}, {"content": "x"}, {"importance": 2}, {"importance": "0.3"}, {"review_flag": "needs_review"}, {"review_flag": None}, {"review_flag": "other"},
            {"review_reason": "r" * 200}, {"review_reason": "r" * 201}, {"tags": ["a"]}, {"add_tags": ["a"], "remove_tags": ["b"]}, {"tags": "a"},
            {"metadata": {"status": "done"}}, {"metadata": []}, {"provisional": False}, {"provisional": "false"}, {"category": "bad"}, {"source_ref": "r" * 501},
            {"scope": "global", "content": "x"},
        ],
        "ContextRequest": [
            {"query": "x"}, {}, {"query": ""}, {"query": "q" * 20000}, {"query": "q" * 20001}, {"query": "x", "max_tokens": "100"}, {"query": "x", "max_tokens": 1.5},
            {"query": "x", "max_tokens": 1.0}, {"query": "x", "max_tokens": -5}, {"query": "x", "max_tokens": "abc"}, {"query": "x", "category": "test"}, {"query": "x", "category": "x"},
            {"query": "x", "debug": "1"}, {"query": "x", "include_deprecated": "no"}, {"query": "x", "owner": "o" * 320}, {"query": "x", "owner": "o" * 321},
            {"query": "x", "session_id": "s" * 129}, {"query": 5},
        ],
        "BatchRequest": [
            {"operations": [{"op": "store", "entry": entry_ok}]}, {"operations": []}, {}, {"operations": [{"op": "bad"}]}, {"operations": [{"op": "deprecate", "id": "x"}]},
            {"operations": [{"op": "store", "entry": {"content": "x", "importance": 5}}]}, {"operations": [{"op": "store"}]}, {"operations": "x"},
            {"operations": [{"op": "store", "entry": entry_ok}] * 50}, {"operations": [{"op": "store", "entry": entry_ok}] * 51},
            {"operations": [{"op": "store", "entry": entry_ok}, {"op": "store", "entry": {"type": "bad"}}]}, {"operations": [{}]}, {"operations": [{"op": "store\n"}]},
        ],
        "FeedbackRequest": [
            {"verdict": "stale"}, {"verdict": "wrong", "reason": "r" * 200}, {"verdict": "useful", "reason": "r" * 201}, {"verdict": "bad"}, {}, {"verdict": "stale", "session_id": "s" * 129},
            {"verdict": "stale\n"}, {"verdict": None},
        ],
        "AuditRequest": [
            {"change_id": "abc:0", "verdict": "correct"}, {"change_id": "c" * 64, "verdict": "wrong", "note": "n" * 500}, {"change_id": "c" * 65, "verdict": "wrong"},
            {"change_id": "x", "verdict": "bad"}, {"verdict": "correct"}, {"change_id": "x", "verdict": "correct", "note": "n" * 501},
        ],
        "DeprecateRequest": [
            {"deprecated": True}, {"deprecated": False, "superseded_by": "x"}, {}, {"deprecated": "true"}, {"deprecated": "no"}, {"deprecated": 1}, {"deprecated": 0}, {"deprecated": 2},
            {"deprecated": None}, {"deprecated": "x"}, {"deprecated": 1.0}, {"deprecated": "ON"}, {"deprecated": "T"}, {"deprecated": "y"},
        ],
    }

    return {
        "texts": texts, "queries": queries, "item_sets": item_sets, "rank_sets": rank_sets, "category_cases": category_cases, "tags_cases": tags_cases,
        "summary_cases": summary_cases, "metadata_cases": metadata_cases, "expires_at_cases": expires_at_cases, "actor_cases": actor_cases,
        "strip_cases": strip_cases, "api_key_cases": api_key_cases, "round_cases": round_cases, "truncate_texts": truncate_texts, "truncate_cases": truncate_cases, "budget_pools": budget_pools, "budget_cases": budget_cases,
        "validate_cases": validate_cases,
    }


# ============================================================
# Python 版の関数に通す
# ============================================================

def build_golden(inputs: dict, service_dir: str) -> dict:
    """入力を Python 版（service_dir の main.py・text_match.py）の関数に通して、出力をまとめる。

    main.py は import した時点で DATABASE_PATH の DB を初期化するので、呼び出し側が一時ファイルを指定すること。
    tiktoken のエンコーダが読めていなければ、終了コード NO_ENCODER_EXIT で終わる（代用の数え方で正解データを作らないため）。
    """
    sys.path.insert(0, service_dir)
    import main  # noqa: E402  （import した時点で DATABASE_PATH の DB を初期化する。呼び出し側が一時ファイルを指定する）
    import text_match  # noqa: E402
    from fastapi import HTTPException
    from pydantic import ValidationError

    if main.ENCODER is None:
        sys.stderr.write("tiktoken のエンコーダが読み込めていない（トークン数が文字数 / 4 の代用になる）。ネットワークを確認して作り直すこと\n")
        raise SystemExit(NO_ENCODER_EXIT)

    def http_ok(fn, *args) -> bool:
        try:
            fn(*args)
            return True
        except HTTPException:
            return False

    def memory(m: dict) -> "main.MemoryResponse":
        return main.MemoryResponse(
            id=m["id"], scope="project", scope_id="p", type="work", content=m["content"], summary=m["summary"], importance=0.5, metadata={},
            category=None, tags=[], created_by=None, created_at="2026-01-01T00:00:00", tokens=main.count_tokens(m["content"]),
            summary_source=m["summary_source"])

    def validate(model, value) -> dict:
        try:
            return {"ok": True, "value": model.model_validate(value).model_dump(mode="json")}
        except ValidationError as e:
            # msg は pydantic の版で文面が変わりうる。TypeScript 版は type と loc を合わせ、msg は参考にする
            return {"ok": False, "errors": [{"type": err["type"], "loc": list(err["loc"]), "msg": err["msg"]} for err in e.errors()]}

    models = {name: getattr(main, name) for name in inputs["validate_cases"]}

    return {
        "normalize": [text_match.normalize(t) for t in inputs["texts"]],
        "extract_terms": [[[t, w] for t, w in text_match.extract_terms(q)] for q in inputs["texts"] + inputs["queries"]],
        "rank": [
            [[it["id"], score, matched] for score, it, matched in
             text_match.rank_detailed(inputs["item_sets"][rs["items"]], rs["query"], lambda r: r["content"], lambda r: r["tags"])]
            for rs in inputs["rank_sets"]
        ],
        "count_tokens": [main.count_tokens(t) for t in inputs["texts"]],
        "category": [main.auto_detect_category(c["content"], c["file_path"]) for c in inputs["category_cases"]],
        "tags": [main.merge_tags(c["explicit"], c["content"], c["file_path"]) for c in inputs["tags_cases"]],
        "summary": [main.create_summary(t) for t in inputs["summary_cases"]],
        "sanitize": [main.sanitize_control_chars(t) for t in inputs["texts"]],
        "sanitize_metadata": [main.sanitize_metadata(m) for m in inputs["metadata_cases"]],
        "content_not_empty": [http_ok(main.validate_content_not_empty, t) for t in inputs["texts"] + inputs["strip_cases"]],
        "expires_at_valid": [http_ok(main.validate_expires_at, t) for t in inputs["expires_at_cases"]],
        "actor": [main.actor_of(a) for a in inputs["actor_cases"]],
        "strip": [t.strip() for t in inputs["strip_cases"]],
        "hash_api_key": [main.hash_api_key(k) for k in inputs["api_key_cases"]],
        "length": [len(t) for t in inputs["texts"]],
        "round": [round(v, n) for v, n in inputs["round_cases"]],
        "truncate": [main.truncate_to_tokens(inputs["truncate_texts"][c["text"]], c["max_tokens"], c["id"]) for c in inputs["truncate_cases"]],
        "budget": [
            [[m.id, m.content, m.tokens, m.abridged] for m in main.select_within_budget([memory(x) for x in inputs["budget_pools"][c["pool"]]], c["max_tokens"])]
            for c in inputs["budget_cases"]
        ],
        "validate": {name: [validate(models[name], v) for v in cases] for name, cases in inputs["validate_cases"].items()},
        # 正解データを作ったライブラリの版。検証エラーの種類（pydantic）とトークン数（tiktoken）は版で変わりうるので、食い違ったときの手がかりにする
        "versions": {name: importlib.metadata.version(name) for name in ("pydantic", "tiktoken", "fastapi")},
        "categories": [c.value for c in main.MemoryCategory],
        "constants": {
            "MAX_CONTENT_LENGTH": main.MAX_CONTENT_LENGTH, "MAX_TAGS": main.MAX_TAGS, "BATCH_MAX_OPERATIONS": main.BATCH_MAX_OPERATIONS,
            "SEARCH_MAX_CANDIDATES": main.SEARCH_MAX_CANDIDATES, "CONTEXT_MAX_CANDIDATES": main.CONTEXT_MAX_CANDIDATES,
            "CONTEXT_MAX_QUERY_LENGTH": main.CONTEXT_MAX_QUERY_LENGTH, "CONTEXT_CATEGORY_BONUS": main.CONTEXT_CATEGORY_BONUS,
            "BUDGET_PER_ITEM_RATIO": main.BUDGET_PER_ITEM_RATIO, "BUDGET_MIN_TRUNCATED_TOKENS": main.BUDGET_MIN_TRUNCATED_TOKENS,
            "TRUNCATION_MARK": main.TRUNCATION_MARK, "SUMMARY_MARK": main.SUMMARY_MARK,
            "MAX_TERMS": text_match.MAX_TERMS, "SUBTERM_WEIGHT": text_match.SUBTERM_WEIGHT, "TAG_BONUS": text_match.TAG_BONUS,
            "COMMON_RATIO": text_match.COMMON_RATIO, "COMMON_MIN_DOCS": text_match.COMMON_MIN_DOCS,
        },
    }


def dump(data: dict) -> None:
    """JSON を標準出力に書く。"""
    # 1 行に 1 つの最上位キー（差分を読めるように）。日本語はそのまま書く
    out = ["{"]
    keys = list(data)
    for i, key in enumerate(keys):
        out.append(f"{json.dumps(key)}: {json.dumps(data[key], ensure_ascii=False, separators=(',', ':'))}" + ("," if i < len(keys) - 1 else ""))
    out.append("}")
    sys.stdout.write("\n".join(out) + "\n")


def main_cli(argv: list[str]) -> int:
    """コマンドライン（inputs / golden）を処理して、終了コードを返す。"""
    if len(argv) >= 2 and argv[1] == "inputs":
        dump(build_inputs())
        return 0
    if len(argv) == 4 and argv[1] == "golden":
        dump(build_golden(json.loads(Path(argv[2]).read_text(encoding="utf-8")), argv[3]))
        return 0
    sys.stderr.write(__doc__ or "")
    return 2


if __name__ == "__main__":
    sys.exit(main_cli(sys.argv))

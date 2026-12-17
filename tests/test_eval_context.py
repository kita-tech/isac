"""
scripts/eval-context.py（記憶の注入の評価）のテスト

- 単体: 注入された記憶の並べ方・率の計算・前回との比較・表の出力
- ケースの作成（scripts/eval-context-cases.py）: 会話の記録から人が打ったプロンプトだけを取り出す・セッションの選び方
- AI の判定（scripts/eval-context-judge.py）: 判定の鍵・未判定の組・答えの読み取り・人の判定を上書きしない・見直しの一覧
- 集計（eval-context.py --report）: 出てほしい記憶の作り方・要らない記憶の割合・繰り返し・しきい値の選び方
- 結合: テスト用の Memory Service（localhost:8200）に記憶を入れ、評価が注入・見落とし・古い・暫定を正しく数えるか、
  使われた回数を数えないか、--sequence で前に注入した記憶を除くか
"""

import hashlib
import importlib.util
import json
import os
import shutil
import stat
import subprocess
import uuid
from pathlib import Path

import pytest
import requests

BASE_URL = os.environ.get("ISAC_TEST_URL", "http://localhost:8200")
SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
SCRIPT = SCRIPTS / "eval-context.py"
# テスト用のサービスのコンテナは、tests/run_all_tests.sh と同じ compose のプロジェクト名とファイルで探す
TEST_COMPOSE = ["docker", "compose", "-p", "isac-memory-test",
                "-f", str(Path(__file__).resolve().parent.parent / "memory-service" / "docker-compose.test.yml")]


def load_script(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def E(tmp_path, monkeypatch):
    monkeypatch.setenv("ISAC_GLOBAL_DIR", str(tmp_path / "isac"))
    monkeypatch.setenv("MEMORY_SERVICE_URL", BASE_URL)
    monkeypatch.delenv("ISAC_MEMORY_API_KEY", raising=False)
    return load_script("eval_context", SCRIPT)


@pytest.fixture
def C(tmp_path, monkeypatch):
    monkeypatch.setenv("ISAC_GLOBAL_DIR", str(tmp_path / "isac"))
    return load_script("eval_context_cases", SCRIPTS / "eval-context-cases.py")


@pytest.fixture
def J(tmp_path, monkeypatch):
    monkeypatch.setenv("ISAC_GLOBAL_DIR", str(tmp_path / "isac"))
    return load_script("eval_context_judge", SCRIPTS / "eval-context-judge.py")


def result(name, expected, injected=(), stale=(), provisional=(), top5=(), search=(), kind="real"):
    live = [m for m in expected if m not in stale and m not in provisional]
    return {"name": name, "kind": kind, "expected": list(expected), "stale": list(stale), "provisional": list(provisional),
            "injected": list(injected), "missed": [m for m in live if m not in injected], "in_top5": list(top5),
            "in_search_top5": list(search), "ranks": {m: i + 1 for i, m in enumerate(injected)}, "tiers": {}}


class TestUnits:
    def test_ranking_by_score_then_tier_order(self, E):
        ctx = {"global_knowledge": [{"id": "g1", "score": 1.0}],
               "project_decisions": [{"id": "d1", "score": 3.0}, {"id": "d2", "score": 1.0}],
               "project_recent": [{"id": "r1", "score": 2.0}]}
        assert [x["id"] for x in E.injected_ranking(ctx)] == ["d1", "r1", "g1", "d2"]

    def test_ranking_without_score_keeps_tier_order(self, E):
        ctx = {"global_knowledge": [{"id": "g1"}], "project_recent": [{"id": "r1"}, {"id": "r2"}]}
        assert [x["id"] for x in E.injected_ranking(ctx)] == ["g1", "r1", "r2"]

    def test_ranking_empty(self, E):
        assert E.injected_ranking({}) == []

    def test_summary_rates(self, E):
        rs = [result("a", ["m1", "m2"], injected=["m1"], top5=["m1"], search=["m1", "m2"]),
              result("b", ["m3"]),
              result("c", ["m4"], injected=["m4"], top5=["m4"], kind="paraphrase")]
        s = E.summarize(rs)
        assert (s["usable"], s["hit_rate"], s["recall"], s["top5_rate"]) == (3, 0.667, 0.5, 0.667)
        assert s["by_kind"]["real"]["usable"] == 2 and s["by_kind"]["paraphrase"]["hit_rate"] == 1.0

    def test_stale_and_provisional_excluded_from_rates(self, E):
        rs = [result("a", ["m1"], stale=["m1"]), result("b", ["m2"], provisional=["m2"]),
              result("c", ["m3", "m4"], injected=["m3"], stale=["m4"])]
        s = E.summarize(rs)
        assert (s["usable"], s["stale_cases"], s["provisional_cases"], s["hit_rate"], s["recall"]) == (1, 2, 1, 1.0, 1.0)

    def test_summary_errors_counted_not_rated(self, E):
        s = E.summarize([{"name": "x", "error": "/context が 500"}, result("a", ["m1"], injected=["m1"])])
        assert (s["errors"], s["usable"], s["hit_rate"]) == (1, 1, 1.0)

    def test_summary_no_usable_cases(self, E):
        s = E.summarize([])
        assert s["hit_rate"] is None and s["usable"] == 0

    def test_compare_reports_changed_cases_only(self, E):
        prev = {"results": [result("a", ["m1"], injected=["m1"]), result("b", ["m2"])]}
        now = [result("a", ["m1"]), result("b", ["m2"]), result("new", ["m3"])]
        assert E.compare(prev, now) == ["a: 注入 1 → 0"]

    def test_private_dir_makes_results_700(self, E, tmp_path, monkeypatch):
        eval_dir = tmp_path / "eval"
        monkeypatch.setattr(E, "EVAL_DIR", eval_dir)
        results = eval_dir / "results"
        E.private_dir(results)
        assert (results.stat().st_mode & 0o777) == 0o700

    def test_render_marks_excluded(self, E):
        rs = [result("a", ["m1", "m2", "m3"], injected=["m1"], stale=["m2"], provisional=["m3"])]
        text = E.render(rs, E.summarize(rs))
        assert "m2(古い)" in text and "m3(暫定)" in text and "| 1/1 |" in text


@pytest.fixture
def seeded(E):
    """テスト用の Memory Service に、評価の対象になる記憶を入れる"""
    try:
        requests.get(f"{BASE_URL}/health", timeout=2)
    except requests.RequestException:
        pytest.skip(f"テスト用の Memory Service（{BASE_URL}）が動いていない")
    project = f"eval-{uuid.uuid4().hex[:8]}"
    word = f"zqx{uuid.uuid4().hex[:6]}"

    def store(content, **kw):
        r = requests.post(f"{BASE_URL}/store", json={"content": content, "type": "knowledge", "scope": "project",
                                                     "scope_id": project, "headline": "評価の記憶。注入の評価で使う", **kw})
        assert r.status_code == 200, r.text
        return r.json()["id"]

    hit = store(f"{word} の設定は config.yaml に書く")
    old = store(f"{word} の古い手順")
    requests.patch(f"{BASE_URL}/memory/{old}/deprecate", json={"deprecated": True})
    prov = store(f"{word} の暫定の知見", session_id="sess-eval-1", provisional=True)
    miss = store("まったく関係のない語だけの記憶 ぽぽぽ")
    return {"project": project, "word": word, "hit": hit, "old": old, "prov": prov, "miss": miss}


class TestAgainstService:
    def test_counts_injected_stale_provisional_missed(self, E, seeded):
        case = {"name": "c", "project_id": seeded["project"], "prompt": f"{seeded['word']} の設定はどこ？",
                "expected": [seeded["hit"], seeded["old"], seeded["prov"], seeded["miss"]]}
        r = E.evaluate_case(BASE_URL, case)
        assert r["injected"] == [seeded["hit"]]
        assert r["stale"] == [seeded["old"]]
        assert r["provisional"] == [seeded["prov"]]
        assert seeded["hit"] in r["in_search_top5"]

    def test_session_view_includes_own_provisional(self, E, seeded):
        case = {"name": "c", "project_id": seeded["project"], "prompt": f"{seeded['word']} の暫定の知見",
                "expected": [seeded["prov"]]}
        r = E.evaluate_case(BASE_URL, case, session_id="sess-eval-1")
        assert r["provisional"] == [] and r["injected"] == [seeded["prov"]]

    def test_unknown_memory_is_stale(self, E, seeded):
        case = {"name": "c", "project_id": seeded["project"], "prompt": "x", "expected": ["no-such-id"]}
        assert E.evaluate_case(BASE_URL, case)["stale"] == ["no-such-id"]

    def test_main_writes_result_file(self, E, seeded, tmp_path, capsys):
        cases = tmp_path / "cases.json"
        cases.write_text(json.dumps({"cases": [{"name": "c", "kind": "real", "project_id": seeded["project"],
                                                 "prompt": f"{seeded['word']} の設定", "expected": [seeded["hit"]]}]}))
        assert E.main(["--cases", str(cases), "--save"]) == 0
        saved = list((tmp_path / "isac" / "eval" / "results").glob("*.json"))
        assert len(saved) == 1 and json.loads(saved[0].read_text())["summary"]["hit_rate"] == 1.0
        assert (saved[0].parent.stat().st_mode & 0o777) == 0o700, "results ディレクトリは本人だけ（700）"
        assert "注入率 100%" in capsys.readouterr().out

    def test_main_bad_cases_file(self, E, tmp_path):
        bad = tmp_path / "bad.json"
        bad.write_text("{not json")
        assert E.main(["--cases", str(bad)]) == 2
        assert E.main(["--cases", str(tmp_path / "missing.json")]) == 2


# ---------------------------------------------------------------- ケースの作成

def human(text, **extra):
    """会話の記録の、人が打ったプロンプトの行（実機の記録の形。人が打ったものには origin が有る）"""
    return {"type": "user", "entrypoint": "cli", "origin": {"kind": "human"}, "message": {"role": "user", "content": text},
            **extra}


def headless(text, **extra):
    """claude -p（自動要約のワーカーなど）が渡した指示の行（entrypoint は sdk-cli、origin が無い）"""
    return {"type": "user", "entrypoint": "sdk-cli", "message": {"role": "user", "content": text}, **extra}


def write_jsonl(path: Path, records: list) -> Path:
    path.write_text("\n".join(r if isinstance(r, str) else json.dumps(r, ensure_ascii=False) for r in records) + "\n",
                    encoding="utf-8")
    return path


class TestCases:
    def test_extract_only_human_prompts(self, C, tmp_path):
        f = write_jsonl(tmp_path / "aaaaaaaa-1111.jsonl", [
            human("記憶を見せて"),
            {"type": "user", "entrypoint": "cli",
             "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t", "content": "ok"}]}},
            human("スキルの本文", isMeta=True),
            human("これまでの要約", isCompactSummary=True),
            human("ツールの結果の文字列", toolUseResult={"stdout": "x"}),
            human("<task-notification>\n<task-id>x</task-id>"),
            human("<command-name>/clear</command-name>"),
            headless("以下の指示に従って JSON を返して"),
            headless("origin の無い sdk-cli の記録"),
            human("リモートで打った sdk-cli の記録", entrypoint="sdk-cli", clientPlatform="web"),
            {"type": "user", "message": {"role": "user", "content": "entrypoint の無い記録"}},
            {"type": "user", "origin": {"kind": "human"}, "message": {"role": "user", "content": "entrypoint の無い origin 付き"}},
            {"type": "user", "entrypoint": "cli", "message": {"role": "user", "content": "origin の無い cli の記録"}},
            {"type": "assistant", "message": {"role": "assistant", "content": "答え"}},
            human("   "),
            human("マージしたよ"),
        ])
        got = C.extract_prompts([f], project_id="isac")
        assert [p["prompt"] for p in got] == ["記憶を見せて", "リモートで打った sdk-cli の記録", "entrypoint の無い記録",
                                              "entrypoint の無い origin 付き", "origin の無い cli の記録", "マージしたよ"]
        assert all(p["kind"] == "real" and p["project_id"] == "isac" for p in got)

    def test_extract_keeps_session_order(self, C, tmp_path):
        a = write_jsonl(tmp_path / "aaaaaaaa-1111-2222.jsonl", [human("一"), human("二"), human("三")])
        b = write_jsonl(tmp_path / "bbbbbbbb-3333.jsonl", [human("四")])
        got = C.extract_prompts([a, b], project_id="p")
        assert [(p["session"], p["order"], p["name"], p["prompt"]) for p in got] == [
            ("aaaaaaaa-1111-2222", 1, "aaaaaaaa-1", "一"), ("aaaaaaaa-1111-2222", 2, "aaaaaaaa-2", "二"),
            ("aaaaaaaa-1111-2222", 3, "aaaaaaaa-3", "三"), ("bbbbbbbb-3333", 1, "bbbbbbbb-1", "四")]

    def test_extract_broken_lines_are_skipped(self, C, tmp_path):
        f = write_jsonl(tmp_path / "cccccccc.jsonl", [
            "{not json", "null", "[]", "42", '"文字列"', json.dumps({"type": "user"}),
            json.dumps({"type": "user", "message": "文字列のメッセージ"}),
            json.dumps({"type": "user", "message": {"content": None}}), "", human("残る")])
        f.write_bytes(f.read_bytes() + b"\xff\xfe broken utf8\n")
        assert [p["prompt"] for p in C.extract_prompts([f], project_id="p")] == ["残る"]
        assert C.extract_prompts([tmp_path / "missing.jsonl"], project_id="p") == []

    def test_extract_special_characters(self, C, tmp_path):
        text = '改行\nの後 🎉 "引用" \'単\' 100% \\バックスラッシュ\\ $HOME `x` <b>途中のタグ</b>'
        f = write_jsonl(tmp_path / "dddddddd.jsonl", [human(text)])
        assert C.extract_prompts([f], project_id="p")[0]["prompt"] == text

    def test_select_whole_sessions_within_limit(self, C):
        prompts = []
        for s, n in (("s1", 3), ("s2", 2), ("s3", 4), ("s4", 1)):
            prompts += [{"session": s, "order": i + 1, "name": f"{s}-{i + 1}"} for i in range(n)]
        got = C.select_cases(prompts, limit=6, seed=0)
        assert len(got) <= 6
        sessions = {p["session"] for p in got}
        for s in sessions:   # 選んだセッションは全部・順に入る
            assert [p["order"] for p in got if p["session"] == s] == \
                   [p["order"] for p in prompts if p["session"] == s]
        assert C.select_cases(prompts, limit=6, seed=0) == got          # seed で決まる
        assert C.select_cases(prompts, limit=100, seed=0) and len(C.select_cases(prompts, limit=100, seed=0)) == 10
        assert C.select_cases(prompts, limit=0, seed=0) == []
        # 上限より大きいセッションは入れない（途中で切ると繰り返しを測れない）
        assert C.select_cases(prompts, limit=1, seed=3) == [p for p in prompts if p["session"] == "s4"]

    def test_main_writes_cases_file_private(self, C, tmp_path, capsys):
        d = tmp_path / "proj"
        d.mkdir()
        write_jsonl(d / "aaaaaaaa.jsonl", [human("一"), human("二")])
        write_jsonl(d / "bbbbbbbb.jsonl", [human("三")])
        (d / "notes.txt").write_text(json.dumps(human("拾わない")))
        assert C.main(["--transcripts", str(d), "--project-id", "isac", "--limit", "60", "--seed", "1"]) == 0
        out = tmp_path / "isac" / "eval" / "context-cases.json"
        cases = json.loads(out.read_text(encoding="utf-8"))["cases"]
        assert sorted(c["prompt"] for c in cases) == ["一", "三", "二"]
        assert stat.S_IMODE(out.stat().st_mode) == 0o600
        assert stat.S_IMODE(out.parent.stat().st_mode) == 0o700
        other = tmp_path / "x" / "cases.json"
        assert C.main(["--transcripts", str(d), "--project-id", "isac", "--limit", "1", "--out", str(other)]) == 0
        assert len(json.loads(other.read_text())["cases"]) == 1 and stat.S_IMODE(other.stat().st_mode) == 0o600

    def test_out_does_not_chmod_existing_dir(self, C, tmp_path):
        """--out に既にあるディレクトリ（リポジトリやホームなど）の下を渡しても、その権限は変えない。作ったディレクトリは 700"""
        d = tmp_path / "proj"
        d.mkdir()
        write_jsonl(d / "aaaaaaaa.jsonl", [human("一")])
        existing = tmp_path / "repo"
        existing.mkdir()
        existing.chmod(0o755)
        assert C.main(["--transcripts", str(d), "--project-id", "p", "--out", str(existing / "cases.json")]) == 0
        assert stat.S_IMODE(existing.stat().st_mode) == 0o755
        assert stat.S_IMODE((existing / "cases.json").stat().st_mode) == 0o600
        new = existing / "new-dir"
        assert C.main(["--transcripts", str(d), "--project-id", "p", "--out", str(new / "cases.json")]) == 0
        assert stat.S_IMODE(new.stat().st_mode) == 0o700 and stat.S_IMODE(existing.stat().st_mode) == 0o755
        # ~/.isac/eval が既にあって緩い権限でも、そこは 700 にそろえる
        eval_dir = tmp_path / "isac" / "eval"
        eval_dir.mkdir(parents=True)
        eval_dir.chmod(0o755)
        assert C.main(["--transcripts", str(d), "--project-id", "p"]) == 0
        assert stat.S_IMODE(eval_dir.stat().st_mode) == 0o700

    def test_main_errors(self, C, tmp_path):
        assert C.main(["--transcripts", str(tmp_path / "none"), "--project-id", "p"]) == 2
        empty = tmp_path / "empty"
        empty.mkdir()
        assert C.main(["--transcripts", str(empty), "--project-id", "p"]) == 2
        assert C.main(["--transcripts", str(empty), "--project-id", "p", "--limit", "-1"]) == 2
        with pytest.raises(SystemExit):
            C.main(["--transcripts", str(empty)])   # --project-id は必須


# ---------------------------------------------------------------- AI の判定

def pkey(prompt):
    return hashlib.sha1(prompt.encode("utf-8")).hexdigest()[:12]


def run(name, prompt, injected=(), search=(), session="", order=0, memories=None, tokens=0):
    """保存する結果の 1 ケース（評価の新しい項目だけ）"""
    return {"name": name, "prompt_key": pkey(prompt), "injected_ids": list(injected), "search_ids": list(search),
            "session": session, "order": order, "total_tokens": tokens,
            "memories": memories if memories is not None else {m: f"本文 {m}" for m in [*injected, *search]}}


def verdict(v, by="ai", reason="理由"):
    return {"verdict": v, "by": by, "reason": reason}


class TestJudge:
    def test_judgment_key_stable(self, J):
        k = J.judgment_key("記憶を見せて", "m1")
        assert k == pkey("記憶を見せて") + ":m1" and len(k.split(":")[0]) == 12
        assert J.judgment_key("記憶を見せて", "m1") == k
        assert J.judgment_key("記憶を見せた", "m1") != k
        assert J.judgment_key("記憶を見せて", "m2") != k

    def test_pending_skips_judged(self, J):
        cases = [{"name": "a", "prompt": "P1"}, {"name": "b", "prompt": "P2"}, {"name": "c", "prompt": "P1"}]
        results = [run("a", "P1", injected=["m1", "m2"], search=["m2", "m3"]), run("b", "P2", injected=["m1"]),
                   run("c", "P1", injected=["m4"])]
        judgments = {J.judgment_key("P1", "m1"): verdict("relevant")}
        got = J.pending_pairs(results, cases, judgments)
        # 同じプロンプト（a と c）は 1 組にまとめ、判定済みの m1 は入れない
        assert [(c["name"], ids) for c, ids in got] == [("a", ["m2", "m3", "m4"]), ("b", ["m1"])]
        judgments.update({J.judgment_key("P1", m): verdict("irrelevant") for m in ("m2", "m3", "m4")})
        judgments[J.judgment_key("P2", "m1")] = verdict("unsure")
        assert J.pending_pairs(results, cases, judgments) == []
        # ケースの無い結果・prompt_key の無い古い結果は飛ばす
        assert J.pending_pairs([run("z", "知らない", injected=["m1"]), {"name": "old", "injected": ["m1"]}], cases, {}) == []

    def test_judge_case_parses_answer(self, J):
        seen = []

        def stub(prompt):
            seen.append(prompt)
            return ('はい。\n```json\n[{"id": "m1", "verdict": "relevant", "reason": "設定の話"},'
                    ' {"id": "m2", "verdict": "irrelevant", "reason": "別の話"},'
                    ' {"id": "m3", "verdict": "unsure", "reason": "迷う"}]\n```')
        case = {"name": "a", "prompt": "設定は\nどこ？ \"x\""}
        mems = [{"id": "m1", "content": "設定は config.yaml"}, {"id": "m2", "content": "デプロイ"},
                {"id": "m3", "content": "ほか"}]
        got = J.judge_case(case, mems, stub)
        assert got == {J.judgment_key(case["prompt"], "m1"): verdict("relevant", reason="設定の話"),
                       J.judgment_key(case["prompt"], "m2"): verdict("irrelevant", reason="別の話"),
                       J.judgment_key(case["prompt"], "m3"): verdict("unsure", reason="迷う")}
        assert len(seen) == 1 and case["prompt"] in seen[0] and "設定は config.yaml" in seen[0]
        # 毎回同じ指示（記憶の並びが違っても、指示の部分は同じ）
        J.judge_case(case, list(reversed(mems)), stub)
        assert seen[0].split("<prompt>")[0] == seen[1].split("<prompt>")[0]
        assert J.judge_case(case, [], stub) == {} and len(seen) == 2   # 記憶が無ければ呼ばない

    def test_judge_case_rejects_bad_answer(self, J):
        case = {"name": "a", "prompt": "P"}
        mems = [{"id": "m1", "content": "x"}, {"id": "m2", "content": "y"}]
        ok = {"id": "m1", "verdict": "relevant", "reason": "r"}
        bad_answers = [
            "JSON ではない答え",
            "",
            "{\"id\": \"m1\"}",
            json.dumps([ok, {"id": "m2", "verdict": "maybe", "reason": "r"}]),       # 知らない verdict
            json.dumps([ok]),                                                         # m2 が欠けた
            json.dumps([ok, {"id": "m2", "verdict": "irrelevant"}]),                  # reason が無い
            json.dumps([ok, {"verdict": "irrelevant", "reason": "r"}]),               # id が無い
            json.dumps([ok, {"id": "m2", "verdict": "irrelevant", "reason": "r"}, {"id": "m9", "verdict": "relevant", "reason": "r"}]),
            json.dumps([ok, {"id": "m1", "verdict": "irrelevant", "reason": "r"}]),  # 同じ ID で食い違い
            json.dumps([ok, "文字列"]),
        ]
        for answer in bad_answers:
            assert J.judge_case(case, mems, lambda _p, a=answer: a) == {}, answer

        def boom(_p):
            raise RuntimeError("claude -p が失敗")
        assert J.judge_case(case, mems, boom) == {}

    def test_human_verdict_not_overwritten(self, J):
        k1, k2 = J.judgment_key("P", "m1"), J.judgment_key("P", "m2")
        judgments = {k1: verdict("relevant", by="human", reason="人"), k2: verdict("unsure")}
        J.merge_judgments(judgments, {k1: verdict("irrelevant"), k2: verdict("irrelevant")})
        assert judgments[k1] == verdict("relevant", by="human", reason="人")
        assert judgments[k2]["verdict"] == "irrelevant"

    def test_review_lists_unsure_and_sample(self, J):
        judgments = {f"{i:012x}:m": verdict("relevant" if i % 2 else "irrelevant") for i in range(30)}
        judgments.update({f"{100 + i:012x}:u": verdict("unsure") for i in range(3)})
        judgments["ffffffffffff:h"] = verdict("irrelevant", by="human")
        judgments["eeeeeeeeeeee:h"] = verdict("unsure", by="human")
        keys = J.review_keys(judgments, sample=10, seed=0)
        unsure = [k for k in keys if judgments[k]["verdict"] == "unsure"]
        assert sorted(unsure) == sorted(k for k, v in judgments.items() if v["verdict"] == "unsure" and v["by"] == "ai")
        others = [k for k in keys if k not in unsure]
        assert len(others) == 10 and "ffffffffffff:h" not in keys
        assert J.review_keys(judgments, sample=10, seed=0) == keys
        assert J.review_keys(judgments, sample=10, seed=1) != keys
        assert len(J.review_keys(judgments, sample=100, seed=0)) == 33
        assert len(J.review_keys(judgments, sample=0, seed=0)) == 3

    def test_main_judges_and_saves(self, J, tmp_path, capsys):
        cases_file = tmp_path / "cases.json"
        cases_file.write_text(json.dumps({"cases": [{"name": "a", "prompt": "P1"}, {"name": "b", "prompt": "P2"}]}))
        res = tmp_path / "r.json"
        res.write_text(json.dumps({"label": "after", "results": [run("a", "P1", injected=["m1"], search=["m2"]),
                                                                  run("b", "P2", injected=["m3"])]}))
        calls = []

        def stub(prompt):
            calls.append(prompt)
            ids = [m for m in ("m1", "m2", "m3") if f'id="{m}"' in prompt]
            return json.dumps([{"id": m, "verdict": "relevant", "reason": "r"} for m in ids])
        assert J.main([str(res), "--cases", str(cases_file)], run_claude=stub) == 0
        path = tmp_path / "isac" / "eval" / "judgments.json"
        saved = json.loads(path.read_text())
        assert set(saved) == {J.judgment_key("P1", "m1"), J.judgment_key("P1", "m2"), J.judgment_key("P2", "m3")}
        assert stat.S_IMODE(path.stat().st_mode) == 0o600 and len(calls) == 2
        assert J.main([str(res), "--cases", str(cases_file)], run_claude=stub) == 0
        assert len(calls) == 2   # 2 回目は判定済みなので呼ばない

    def test_main_failed_answer_exit_1(self, J, tmp_path):
        cases_file = tmp_path / "cases.json"
        cases_file.write_text(json.dumps({"cases": [{"name": "a", "prompt": "P1"}]}))
        res = tmp_path / "r.json"
        res.write_text(json.dumps({"results": [run("a", "P1", injected=["m1"])]}))
        assert J.main([str(res), "--cases", str(cases_file)], run_claude=lambda _p: "だめ") == 1
        assert not (tmp_path / "isac" / "eval" / "judgments.json").exists() or \
            json.loads((tmp_path / "isac" / "eval" / "judgments.json").read_text()) == {}

    def test_main_set_and_review(self, J, tmp_path, capsys):
        path = tmp_path / "isac" / "eval" / "judgments.json"
        path.parent.mkdir(parents=True)
        cases_file = tmp_path / "cases.json"
        cases_file.write_text(json.dumps({"cases": [{"name": "a", "prompt": "プロンプト本文"}]}))
        k = J.judgment_key("プロンプト本文", "m1")
        path.write_text(json.dumps({k: verdict("unsure", reason="AI の理由")}))
        res = tmp_path / "r.json"
        res.write_text(json.dumps({"results": [run("a", "プロンプト本文", injected=["m1"], memories={"m1": "記憶の本文"})]}))
        assert J.main(["--review", str(res), "--cases", str(cases_file)]) == 0
        out = capsys.readouterr().out
        assert k in out and "プロンプト本文" in out and "記憶の本文" in out and "AI の理由" in out and "unsure" in out
        assert J.main(["--set", k, "irrelevant"]) == 0
        saved = json.loads(path.read_text())
        assert saved[k]["verdict"] == "irrelevant" and saved[k]["by"] == "human"
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
        assert J.main(["--set", k, "maybe"]) == 2
        assert J.main(["--set", "not-a-key", "relevant"]) == 2
        assert json.loads(path.read_text())[k]["verdict"] == "irrelevant"

    def test_save_judgments_does_not_chmod_existing_dir(self, J, tmp_path):
        existing = tmp_path / "shared"
        existing.mkdir()
        existing.chmod(0o755)
        J.save_judgments({"a" * 12 + ":m": verdict("relevant")}, existing / "j.json")
        assert stat.S_IMODE(existing.stat().st_mode) == 0o755
        assert stat.S_IMODE((existing / "j.json").stat().st_mode) == 0o600

    def test_main_cases_not_found(self, J, tmp_path, capsys):
        """結果のプロンプトがケースのファイルに無いときは件数を出す。全部無ければ終了コード 2（黙って 0 件で終わらない）"""
        other = tmp_path / "other.json"
        other.write_text(json.dumps({"cases": [{"name": "x", "prompt": "別のプロンプト"}]}))
        res = tmp_path / "r.json"
        res.write_text(json.dumps({"results": [run("a", "P1", injected=["m1"]), run("b", "P2", injected=["m2"])]}))
        calls = []
        stub = lambda p: calls.append(p) or json.dumps([{"id": "m1", "verdict": "relevant", "reason": "r"}])  # noqa: E731
        assert J.main([str(res), "--cases", str(other)], run_claude=stub) == 2
        assert "2 件" in capsys.readouterr().err and calls == []
        part = tmp_path / "part.json"
        part.write_text(json.dumps({"cases": [{"name": "a", "prompt": "P1"}]}))
        assert J.main([str(res), "--cases", str(part)], run_claude=stub) == 0   # 一部だけ無い: 件数を出して残りを判定する
        assert "1 件" in capsys.readouterr().err and len(calls) == 1

    def test_main_bad_files(self, J, tmp_path):
        bad = tmp_path / "bad.json"
        bad.write_text("{not json")
        cases_file = tmp_path / "cases.json"
        cases_file.write_text(json.dumps({"cases": []}))
        assert J.main([str(bad), "--cases", str(cases_file)], run_claude=lambda _p: "") == 2
        assert J.main([str(tmp_path / "missing.json"), "--cases", str(cases_file)], run_claude=lambda _p: "") == 2
        assert J.main(["--cases", str(cases_file)], run_claude=lambda _p: "") == 2   # 結果のファイルが無い
        jf = tmp_path / "isac" / "eval" / "judgments.json"
        jf.parent.mkdir(parents=True)
        jf.write_text("{broken")
        ok = tmp_path / "ok.json"
        ok.write_text(json.dumps({"results": []}))
        assert J.main([str(ok), "--cases", str(cases_file)], run_claude=lambda _p: "") == 2   # 判定のファイルが壊れている

    def test_real_runner_sets_worker_env(self, J, tmp_path, monkeypatch):
        """本物の run_claude は ISAC_AUTO_SUMMARY_WORKER=1 を立て、プロンプトを標準入力で渡す（claude はスタブ）"""
        fake = tmp_path / "bin" / "claude"
        fake.parent.mkdir()
        fake.write_text('#!/bin/sh\necho "env=$ISAC_AUTO_SUMMARY_WORKER args=$*"\ncat\n')
        fake.chmod(0o755)
        monkeypatch.setenv("PATH", f"{fake.parent}:{os.environ['PATH']}")
        out = J.run_claude("入力の本文 \"x\"")
        assert "env=1" in out and "-p" in out and "入力の本文 \"x\"" in out
        fake.write_text("#!/bin/sh\nexit 3\n")
        with pytest.raises(RuntimeError):
            J.run_claude("x")


class TestRequestBody:
    def test_context_body(self, E, monkeypatch):
        """/context に送る本文: 常に record_access=false、除く ID は新しい方から 500 件、None のしきい値は送らない"""
        sent = []

        def fake(method, url, body=None):
            sent.append((method, url, body))
            return (200, {"project_recent": [{"id": "m1", "score": 1.0, "content": "c", "tokens": 7}]}) \
                if "/context/" in url else (200, {"memories": []})
        monkeypatch.setattr(E, "http_json", fake)
        ids = [f"id{i}" for i in range(600)]
        r = E.evaluate_case("http://x", {"name": "a", "project_id": "p/q", "prompt": "P"}, exclude_ids=ids,
                            thresholds={"min_score": 0.5, "min_ratio": None, "min_weight": 0.0})
        body = next(b for m, u, b in sent if "/context/" in u)
        assert body["record_access"] is False and body["debug"] is True
        assert body["exclude_ids"] == ids[100:] and len(body["exclude_ids"]) == 500
        assert body["min_score"] == 0.5 and body["min_weight"] == 0.0 and "min_ratio" not in body
        assert "/context/p%2Fq" in next(u for m, u, b in sent if "/context/" in u)
        assert r["injected_ids"] == ["m1"] and r["total_tokens"] == 7
        sent.clear()
        E.evaluate_case("http://x", {"name": "a", "project_id": "p", "prompt": "P"})
        body = next(b for m, u, b in sent if "/context/" in u)
        assert "exclude_ids" not in body and not any(k in body for k in ("min_score", "min_ratio", "min_weight"))
        assert body["record_access"] is False

    @pytest.mark.parametrize("failing", ["project", "global"])
    def test_search_failure_is_error(self, E, monkeypatch, failing):
        """/context が通っても /search が 200 でなければ（2 本目の全体共有だけでも）、ケースの失敗にする"""
        def fake(method, url, body=None):
            if "/context/" in url:
                return 200, {"project_recent": [{"id": "m1", "content": "c", "matched_terms": ["a"]}]}
            is_global = "scope=global" in url
            return (500, {"error_body": "boom"}) if is_global == (failing == "global") else (200, {"memories": []})
        monkeypatch.setattr(E, "http_json", fake)
        r = E.evaluate_case("http://x", {"name": "a", "project_id": "p", "prompt": "P"})
        assert r["error"].startswith("/search が 500")
        assert "injected_ids" not in r and r["name"] == "a" and r["prompt_key"] == E.prompt_key("P")

    def test_matched_terms_saved(self, E, monkeypatch, tmp_path, capsys):
        """注入した記憶ごとの一致した語（/context の debug の値）を、ID ごとに保存する"""
        def fake(method, url, body=None):
            if "/context/" in url:
                return 200, {"project_decisions": [{"id": "d1", "score": 2.0, "content": "c", "matched_terms": ["auth", "認証"]}],
                             "project_recent": [{"id": "w1", "score": 1.0, "content": "c", "matched_terms": ["token"]}]}
            return 200, {"memories": []}
        monkeypatch.setattr(E, "http_json", fake)
        cases = tmp_path / "cases.json"
        cases.write_text(json.dumps({"cases": [{"name": "c", "project_id": "p", "prompt": "認証の token"}]}))
        assert E.main(["--cases", str(cases), "--save", "--label", "raw"]) == 0
        saved = list((tmp_path / "isac" / "eval" / "results").glob("*-raw.json"))
        assert len(saved) == 1
        got = json.loads(saved[0].read_text())["results"][0]
        assert got["injected_ids"] == ["d1", "w1"]
        assert got["matched_terms"] == {"d1": ["auth", "認証"], "w1": ["token"]}


# ---------------------------------------------------------------- 集計

class TestReport:
    def test_expected_is_union_of_versions_and_search(self, E):
        P = "P"
        by_label = {"before": [run("a", P, injected=["m1", "m2"])],
                    "after": [run("a", P, injected=["m3"], search=["m4", "m5"])]}
        j = {f"{pkey(P)}:{m}": verdict(v) for m, v in
             (("m1", "relevant"), ("m2", "irrelevant"), ("m3", "relevant"), ("m4", "relevant"), ("m5", "unsure"))}
        assert E.expected_from_judgments(by_label, j) == {"a": {"m1", "m3", "m4"}}

    def test_irrelevant_ratio_ignores_unsure(self, E):
        P = "P"
        j = {f"{pkey(P)}:{m}": verdict(v) for m, v in
             (("m1", "relevant"), ("m2", "irrelevant"), ("m3", "unsure"), ("m4", "irrelevant"))}
        rs = [run("a", P, injected=["m1", "m2", "m3"]), run("b", P, injected=["m4"])]
        assert E.irrelevant_ratio(rs, j) == pytest.approx(2 / 3)
        assert E.irrelevant_ratio([run("a", P, injected=["m3"])], j) is None
        assert E.irrelevant_ratio([], j) is None

    def test_repeats_counted_per_session(self, E):
        rs = [run("s1-1", "a", injected=["m1", "m2"], session="s1", order=1),
              run("s1-3", "c", injected=["m1"], session="s1", order=3),
              run("s1-2", "b", injected=["m1", "m3"], session="s1", order=2),
              run("s2-1", "d", injected=["m1", "m3"], session="s2", order=1),
              run("x", "e", injected=["m1"]), run("y", "f", injected=["m1"])]   # セッションの無いケースは数えない
        assert E.count_repeats(rs) == 2
        assert E.count_repeats([]) == 0

    def test_empty_rate(self, E):
        rs = [run("a", "a", injected=[]), run("b", "b", injected=["m1"]), run("c", "c", injected=[]),
              run("d", "d", injected=["m2"]), {"name": "e", "error": "/context が 500"}]
        m = E.version_metrics(rs, {}, {})
        assert m["empty_rate"] == 0.5 and m["avg_injected"] == 0.5 and m["cases"] == 4
        assert E.version_metrics([], {}, {})["empty_rate"] is None

    def test_version_metrics_recall_and_tokens(self, E):
        P, Q = "P", "Q"
        rs = [run("a", P, injected=["m1", "m2"], tokens=100), run("b", Q, injected=["m3"], tokens=50),
              run("c", "R", injected=[], tokens=0)]
        expected = {"a": {"m1", "m9"}, "b": {"m3"}, "c": set()}
        j = {f"{pkey(P)}:m1": verdict("relevant"), f"{pkey(P)}:m2": verdict("irrelevant"),
             f"{pkey(Q)}:m3": verdict("relevant")}
        m = E.version_metrics(rs, expected, j)
        assert m["recall"] == pytest.approx(0.75) and m["hit_rate"] == 1.0
        assert m["avg_tokens"] == 50 and m["avg_injected"] == 1.0
        assert m["irrelevant_ratio"] == pytest.approx(1 / 3)

    def test_unjudged_pair_refuses_report(self, E, tmp_path, capsys):
        f = tmp_path / "after.json"
        f.write_text(json.dumps({"label": "after", "mode": "single",
                                 "results": [run("a", "P", injected=["m1"], search=["m2"])]}))
        jf = tmp_path / "isac" / "eval" / "judgments.json"
        jf.parent.mkdir(parents=True)
        jf.write_text(json.dumps({f"{pkey('P')}:m1": verdict("relevant")}))
        assert E.main(["--report", str(f)]) == 2
        assert "1 組" in capsys.readouterr().err
        jf.write_text(json.dumps({f"{pkey('P')}:m1": verdict("relevant"), f"{pkey('P')}:m2": verdict("relevant")}))
        assert E.main(["--report", str(f)]) == 0

    def test_choose_threshold_within_5_points(self, E):
        rows = [{"label": "base", "recall": 0.8, "irrelevant_ratio": 0.4},
                {"label": "t1", "recall": 0.75, "irrelevant_ratio": 0.2},     # ちょうど 5 ポイント → 合格
                {"label": "t2", "recall": 0.749, "irrelevant_ratio": 0.1}]    # 5.1 ポイント → 不合格
        assert E.choose_threshold(rows, "base") == "t1"
        assert E.choose_threshold(rows, "base", max_drop=0.051) == "t2"
        rows2 = [{"label": "base", "recall": 0.6, "irrelevant_ratio": 0.4},
                 {"label": "t1", "recall": 0.55, "irrelevant_ratio": 0.3}]
        assert E.choose_threshold(rows2, "base") == "t1"
        rows3 = [{"label": "base", "recall": 0.6, "irrelevant_ratio": 0.4},
                 {"label": "t1", "recall": 0.549, "irrelevant_ratio": 0.3}]
        assert E.choose_threshold(rows3, "base") is None

    def test_choose_threshold_none_when_all_drop_too_much(self, E):
        rows = [{"label": "base", "recall": 0.9, "irrelevant_ratio": 0.5},
                {"label": "t1", "recall": 0.8, "irrelevant_ratio": 0.1},
                {"label": "t2", "recall": 0.7, "irrelevant_ratio": 0.0}]
        assert E.choose_threshold(rows, "base") is None
        assert E.choose_threshold(rows, "missing") is None
        assert E.choose_threshold([{"label": "base", "recall": 0.9, "irrelevant_ratio": 0.5}], "base") is None
        assert E.choose_threshold([{"label": "base", "recall": None, "irrelevant_ratio": 0.5},
                                   {"label": "t1", "recall": 0.9, "irrelevant_ratio": 0.1}], "base") is None

    def test_choose_threshold_tie_breaks(self, E):
        rows = [{"label": "base", "recall": 0.8, "irrelevant_ratio": 0.4},
                {"label": "tb", "recall": 0.78, "irrelevant_ratio": 0.2},
                {"label": "ta", "recall": 0.78, "irrelevant_ratio": 0.2},
                {"label": "tc", "recall": 0.79, "irrelevant_ratio": 0.2},
                {"label": "td", "recall": 0.8, "irrelevant_ratio": 0.3}]
        assert E.choose_threshold(rows, "base") == "tc"            # 割合が同じなら再現率の高い方
        rows = [r for r in rows if r["label"] != "tc"]
        assert E.choose_threshold(rows, "base") == "ta"            # それも同じなら label の名前順
        # 基準の版・before（埋め合わせのある前の版）は候補にしない。recall の無い版も外す
        rows = [{"label": "base", "recall": 0.8, "irrelevant_ratio": 0.0},
                {"label": "before", "recall": 0.9, "irrelevant_ratio": 0.1},
                {"label": "tn", "recall": None, "irrelevant_ratio": 0.0},
                {"label": "ty", "recall": 0.8, "irrelevant_ratio": 0.05}]
        assert E.choose_threshold(rows, "base") == "ty"

    def test_choose_threshold_none_ratio_is_worst(self, E):
        """要らない記憶の割合が出ない版（判定の付く記憶を注入しなかった）は、一番悪いものとして扱う"""
        rows = [{"label": "base", "recall": 0.8, "irrelevant_ratio": 0.5},
                {"label": "t1", "recall": 0.8, "irrelevant_ratio": 0.9},
                {"label": "t2", "recall": 0.8, "irrelevant_ratio": None}]
        assert E.choose_threshold(rows, "base") == "t1"
        assert E.choose_threshold([rows[0], rows[2]], "base") == "t2"   # ほかに無ければ選ばれうる

    def test_choose_threshold_skips_sequence(self, E):
        """--sequence の版は前に注入した記憶を除くので、しきい値の候補にしない"""
        rows = [{"label": "nofill", "mode": "single", "recall": 0.8, "irrelevant_ratio": 0.5},
                {"label": "t1", "mode": "single", "recall": 0.78, "irrelevant_ratio": 0.4},
                {"label": "seq", "mode": "sequence", "recall": 0.77, "irrelevant_ratio": 0.2}]
        assert E.choose_threshold(rows, "nofill") == "t1"
        assert E.choose_threshold([rows[0], rows[2]], "nofill") is None
        assert [E.is_candidate(r, "nofill") for r in rows] == [False, True, False]

    def test_fallback_loss_reported_separately(self, E):
        rows = [{"label": "before", "recall": 0.8}, {"label": "nofill", "recall": 0.7}]
        assert E.fallback_loss(rows, "nofill") == pytest.approx(0.1)
        assert E.fallback_loss(rows[1:], "nofill") is None
        assert E.fallback_loss(rows, None) is None

    def test_report_end_to_end(self, E, tmp_path, capsys):
        P, Q = "P", "Q"
        files = []
        for label, mode, a, b in (("before", "single", ["m1", "m2", "m5"], ["m3"]),
                                   ("nofill", "single", ["m1", "m2"], ["m3"]),
                                   ("t1", "single", ["m1", "m2"], ["m3"]),
                                   ("seq", "sequence", ["m1"], ["m3"])):
            f = tmp_path / f"{label}.json"
            f.write_text(json.dumps({"label": label, "mode": mode, "results": [
                run("s-1", P, injected=a, session="s", order=1, tokens=10 * len(a)),
                run("s-2", Q, injected=b, session="s", order=2, tokens=10 * len(b))]}))
            files.append(str(f))
        j = {f"{pkey(P)}:m1": verdict("relevant"), f"{pkey(P)}:m2": verdict("irrelevant"),
             f"{pkey(P)}:m5": verdict("relevant"), f"{pkey(Q)}:m3": verdict("relevant")}
        jf = tmp_path / "isac" / "eval" / "judgments.json"
        jf.parent.mkdir(parents=True)
        jf.write_text(json.dumps(j))
        assert E.main(["--report", *files, "--baseline", "nofill"]) == 0
        out = capsys.readouterr().out
        for label, mode, role in (("before", "single", "対象外"), ("nofill", "single", "基準"),
                                  ("t1", "single", "候補"), ("seq", "sequence", "対象外")):
            assert f"| {label} | {mode} | {role} |" in out
        # seq は要らない記憶の割合が 0 で t1（1/3）より良く再現率も同じだが、--sequence の版なので選ばない
        assert "しきい値の既定: t1" in out
        assert "埋め合わせをやめたことで落ちる分" in out and "25.0 ポイント" in out
        assert E.main(["--report", *files, "--baseline", "before"]) == 0       # どれも 5 ポイントを超えて下がる
        assert "しきい値を入れない" in capsys.readouterr().out
        assert E.main(["--report", files[0], files[0]]) == 2                 # 同じ label の版が 2 つ
        assert E.main(["--report", str(tmp_path / "missing.json")]) == 2
        old = tmp_path / "old.json"                                         # 古い形（prompt_key が無い）の結果が混ざる
        old.write_text(json.dumps({"label": "old", "results": [{"name": "c", "injected_ids": ["m1"]}]}))
        assert E.main(["--report", *files, str(old)]) == 2
        assert "古い形の結果" in capsys.readouterr().err
        assert E.main(["--report", *files, "--baseline", "nolabel"]) == 2      # 知らない基準


def find_test_container() -> str:
    """テスト用のサービス（memory-test）のコンテナの ID。サービスが動いているのに見つからなければ失敗にする（黙って飛ばさない）"""
    assert shutil.which("docker"), "docker が無い（テスト用のサービスは動いているのに access_count を読めない）"
    p = subprocess.run([*TEST_COMPOSE, "ps", "-q", "memory-test"], capture_output=True, text=True, timeout=30)
    cid = p.stdout.strip()
    assert p.returncode == 0 and cid, f"テスト用のコンテナが見つからない（{' '.join(TEST_COMPOSE)} ps -q memory-test）: {p.stderr}"
    return cid


def access_counts(ids: list[str]) -> dict:
    """テスト用のコンテナの DB から access_count を読む。

    API は access_count を返さず、返しそうな GET /memory/{id} は読むたびに回数を増やす（読む操作で数が変わる）ため、
    DB を読み取り専用で開いて直接読む。
    """
    script = ("const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/data/memory.db',{readOnly:true});"
              "const ids=JSON.parse(process.argv[1]);const out={};"
              "for(const id of ids){out[id]=db.prepare('SELECT access_count FROM memories WHERE id=?').get(id).access_count}"
              "console.log(JSON.stringify(out))")
    p = subprocess.run(["docker", "exec", find_test_container(), "node", "-e", script, json.dumps(ids)],
                       capture_output=True, text=True, timeout=30)
    assert p.returncode == 0, p.stderr
    return json.loads(p.stdout.strip().splitlines()[-1])


class TestIntegration:
    def test_eval_does_not_record_access(self, E, seeded, tmp_path):
        case = {"name": "c", "project_id": seeded["project"], "prompt": f"{seeded['word']} の設定はどこ？"}
        before = access_counts([seeded["hit"]])
        r = E.evaluate_case(BASE_URL, case)
        assert seeded["hit"] in r["injected_ids"]
        assert access_counts([seeded["hit"]]) == before
        cases = tmp_path / "cases.json"
        cases.write_text(json.dumps({"cases": [case]}))
        assert E.main(["--cases", str(cases), "--sequence"]) == 0
        assert access_counts([seeded["hit"]]) == before
        # 比べるために: record_access を付けなければ数える（このテストが数えた回数を読めていることの確かめ）
        requests.post(f"{BASE_URL}/context/{seeded['project']}", json={"query": case["prompt"]})
        assert access_counts([seeded["hit"]])[seeded["hit"]] == before[seeded["hit"]] + 1

    def test_result_fields(self, E, seeded):
        case = {"name": "c", "project_id": seeded["project"], "prompt": f"{seeded['word']} の設定はどこ？",
                "session": "s", "order": 1}
        r = E.evaluate_case(BASE_URL, case)
        assert r["prompt_key"] == pkey(case["prompt"])
        assert r["injected_ids"] == [seeded["hit"]] and seeded["hit"] in r["search_ids"]
        assert r["total_tokens"] > 0 and r["session"] == "s" and r["order"] == 1
        assert "config.yaml" in r["memories"][seeded["hit"]]
        assert r["expected"] == [] and r["missed"] == []

    def test_sequence_excludes_previous(self, E, seeded, tmp_path):
        prompt = f"{seeded['word']} の設定はどこ？"
        cases = [{"name": "s-2", "project_id": seeded["project"], "prompt": prompt, "session": "s", "order": 2},
                 {"name": "s-1", "project_id": seeded["project"], "prompt": prompt, "session": "s", "order": 1},
                 {"name": "t-1", "project_id": seeded["project"], "prompt": prompt, "session": "t", "order": 1}]
        f = tmp_path / "cases.json"
        f.write_text(json.dumps({"cases": cases}))
        assert E.main(["--cases", str(f), "--sequence", "--save", "--label", "seq"]) == 0
        saved = json.loads(next((tmp_path / "isac" / "eval" / "results").glob("*.json")).read_text())
        assert saved["mode"] == "sequence" and saved["label"] == "seq"
        by_name = {r["name"]: r for r in saved["results"]}
        assert by_name["s-1"]["injected_ids"] == [seeded["hit"]]
        assert by_name["s-2"]["injected_ids"] == []                  # 1 件目に注入した記憶は出ない
        assert by_name["t-1"]["injected_ids"] == [seeded["hit"]]     # 別のセッションは引き継がない
        assert [r["name"] for r in saved["results"]] == ["s-1", "s-2", "t-1"]
        # 並べて流すだけ（--sequence なし）なら、同じ記憶が毎回入る
        assert E.main(["--cases", str(f), "--save", "--label", "single"]) == 0
        files = sorted((tmp_path / "isac" / "eval" / "results").glob("*.json"))
        single = [json.loads(p.read_text()) for p in files if json.loads(p.read_text())["label"] == "single"][0]
        assert single["mode"] == "single" and all(r["injected_ids"] == [seeded["hit"]] for r in single["results"])
        assert E.count_repeats(single["results"]) == 1 and E.count_repeats(saved["results"]) == 0

    def test_thresholds_are_sent(self, E, seeded, tmp_path, capsys):
        case = {"name": "c", "project_id": seeded["project"], "prompt": f"{seeded['word']} の設定はどこ？"}
        assert E.evaluate_case(BASE_URL, case, thresholds={"min_score": 1000.0})["injected_ids"] == []
        assert E.evaluate_case(BASE_URL, case, thresholds={"min_weight": 1000.0})["injected_ids"] == []
        assert E.evaluate_case(BASE_URL, case, thresholds={"min_ratio": 0.0})["injected_ids"] == [seeded["hit"]]
        f = tmp_path / "cases.json"
        f.write_text(json.dumps({"cases": [case]}))
        assert E.main(["--cases", str(f), "--min-score", "1000", "--save", "--label", "t"]) == 0
        saved = json.loads(next((tmp_path / "isac" / "eval" / "results").glob("*.json")).read_text())
        assert saved["results"][0]["injected_ids"] == [] and saved["params"]["min_score"] == 1000.0
        assert E.main(["--cases", str(f), "--min-ratio", "1.5"]) == 1     # サーバが 422 で断る → エラーのケース
        assert "422" in capsys.readouterr().out


class _FakeResponse:
    """urlopen の偽の応答（with で使える）"""
    status = 200

    def read(self):
        return b'{"ok": true}'

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_http_json_sends_isac_user_agent(E, monkeypatch):
    """スクリプトの http_json は ISAC の名乗りで呼ぶ（Python の既定の名乗りは Cloudflare にボットとして断られる。403、error code 1010）"""
    sent = []
    monkeypatch.setattr(E.urllib.request, "urlopen", lambda req, timeout=None: sent.append(req) or _FakeResponse())
    assert E.http_json("GET", "https://memory.example/health") == (200, {"ok": True})
    ua = sent[0].get_header("User-agent")
    assert ua == "isac-scripts"
    assert not ua.lower().startswith("python")


def test_http_json_keeps_error_body(E, monkeypatch):
    """エラーの応答の本文の先頭を返す（Cloudflare の「error code: 1010」のように、原因の手がかりを捨てない）"""
    import io
    import urllib.error

    def fail(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", {}, io.BytesIO(b"error code: 1010"))
    monkeypatch.setattr(E.urllib.request, "urlopen", fail)
    assert E.http_json("GET", "https://memory.example/health") == (403, {"error_body": "error code: 1010"})


def test_http_json_error_body_is_clipped(E, monkeypatch):
    """長いエラーの本文は 200 文字で切る"""
    import io
    import urllib.error

    def fail(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, 500, "x", {}, io.BytesIO(b"a" * 1000))
    monkeypatch.setattr(E.urllib.request, "urlopen", fail)
    code, body = E.http_json("GET", "https://memory.example/x")
    assert code == 500 and body["error_body"] == "a" * 200

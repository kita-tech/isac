"""
scripts/eval-context.py（記憶の注入の評価）のテスト

- 単体: 注入された記憶の並べ方・率の計算・前回との比較・表の出力
- 結合: テスト用の Memory Service（localhost:8200）に記憶を入れ、評価が注入・見落とし・古い・暫定を正しく数えるか
"""

import importlib.util
import json
import os
import uuid
from pathlib import Path

import pytest
import requests

BASE_URL = os.environ.get("ISAC_TEST_URL", "http://localhost:8200")
SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "eval-context.py"


@pytest.fixture
def E(tmp_path, monkeypatch):
    monkeypatch.setenv("ISAC_GLOBAL_DIR", str(tmp_path / "isac"))
    monkeypatch.setenv("MEMORY_SERVICE_URL", BASE_URL)
    monkeypatch.delenv("ISAC_MEMORY_API_KEY", raising=False)
    spec = importlib.util.spec_from_file_location("eval_context", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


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
                                                     "scope_id": project, **kw})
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
        assert "注入率 100%" in capsys.readouterr().out

    def test_main_bad_cases_file(self, E, tmp_path):
        bad = tmp_path / "bad.json"
        bad.write_text("{not json")
        assert E.main(["--cases", str(bad)]) == 2
        assert E.main(["--cases", str(tmp_path / "missing.json")]) == 2

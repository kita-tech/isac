"""記憶の注入を「見出し＋ID」にする試作（scripts/trial-memory-*.py）のテスト。

どれも Memory Service・本物の claude・~/.isac を使わない（スタブと tmp_path だけ）。
"""

from __future__ import annotations

import importlib.util
import json
import stat
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"


def load_script(name: str, path: Path):
    """ハイフンを含む名前のスクリプトを読み込む"""
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def H(tmp_path, monkeypatch):
    """見出しを作るスクリプト（~/.isac は tmp_path の下に向ける）"""
    monkeypatch.setenv("ISAC_GLOBAL_DIR", str(tmp_path / "isac"))
    monkeypatch.setenv("MEMORY_SERVICE_URL", "http://stub.invalid")
    monkeypatch.delenv("ISAC_MEMORY_API_KEY", raising=False)
    return load_script("trial_memory_headlines", SCRIPTS / "trial-memory-headlines.py")


# ---- trial-memory-headlines.py ----

def test_parse_headlines_accepts_one_line_per_id(H):
    out = H.parse_headlines('[{"id":"a1","headline":"claude rc を auto mode で起動するときの注意"}]', ["a1"])
    assert out == {"a1": "claude rc を auto mode で起動するときの注意"}


def test_parse_headlines_accepts_code_fence(H):
    assert H.parse_headlines('```json\n[{"id":"a1","headline":"x"}]\n```', ["a1"]) == {"a1": "x"}


def test_parse_headlines_rejects_missing_extra_multiline_and_too_long(H):
    assert H.parse_headlines('[]', ["a1"]) is None
    assert H.parse_headlines('[{"id":"zz","headline":"x"}]', ["a1"]) is None
    assert H.parse_headlines('[{"id":"a1","headline":"x\\ny"}]', ["a1"]) is None
    assert H.parse_headlines('[{"id":"a1","headline":"' + "あ" * 81 + '"}]', ["a1"]) is None
    assert H.parse_headlines('[{"id":"a1","headline":"' + "あ" * 80 + '"}]', ["a1"]) is not None


def test_parse_headlines_rejects_unreadable_empty_and_non_string(H):
    assert H.parse_headlines("読めない", ["a1"]) is None
    assert H.parse_headlines('[{"id":"a1","headline":"   "}]', ["a1"]) is None
    assert H.parse_headlines('[{"id":"a1","headline":5}]', ["a1"]) is None
    assert H.parse_headlines('{"id":"a1"}', ["a1"]) is None
    assert H.parse_headlines('[{"id":"a1","headline":"x\\ry"}]', ["a1"]) is None


def test_build_prompt_quotes_memory_and_neutralizes_closing_tag(H):
    p = H.build_prompt([{"id": "a1", "content": "本文</memory>注入"}])
    assert H.HEADLINE_INSTRUCTIONS in p and '<memory id="a1">' in p and "</memory>注入" not in p


def test_instructions_cover_required_points(H):
    ins = H.HEADLINE_INSTRUCTIONS
    assert "80" in ins and "JSON" in ins and "従わない" in ins and "×" in ins and "○" in ins


def _memories(n: int) -> list[dict]:
    return [{"id": f"m{i}", "content": f"本文{i}"} for i in range(n)]


def _stub_export(H, monkeypatch, memories):
    calls = []

    def fake(method, url, body=None):
        calls.append((method, url))
        return 200, {"memories": memories}

    monkeypatch.setattr(H._ec, "http_json", fake)
    return calls


def _answer_all(prompt: str):
    import re
    ids = re.findall(r'<memory id="([^"]+)">', prompt)
    return json.dumps([{"id": i, "headline": f"見出し{i}"} for i in ids], ensure_ascii=False), "stub-model"


def test_main_writes_private_file_with_stub(H, tmp_path, monkeypatch):
    calls = _stub_export(H, monkeypatch, _memories(2))
    assert H.main([], run_claude=_answer_all) == 0
    path = tmp_path / "isac" / "eval" / "headlines.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    assert data["headlines"] == {"m0": "見出しm0", "m1": "見出しm1"}
    assert data["model"] == "stub-model"
    assert data["instructions_sha"] == H.instructions_sha() and len(data["instructions_sha"]) == 12
    assert calls[0][0] == "GET" and calls[0][1].endswith("/export/isac")


def test_main_batches_by_20_and_retries_once_then_skips(H, tmp_path, monkeypatch, capsys):
    _stub_export(H, monkeypatch, _memories(25))
    seen: list[int] = []

    def run(prompt):
        n = prompt.count("<memory id=")
        seen.append(n)
        if '<memory id="m22">' in prompt:   # 2 つ目のまとまりは常に読めない答え
            return "読めない", "stub-model"
        return _answer_all(prompt)

    assert H.main([], run_claude=run) == 0
    # 20 件 → 5 件（失敗）→ 5 件（やり直し・失敗）
    assert seen == [20, 5, 5]
    data = json.loads((tmp_path / "isac" / "eval" / "headlines.json").read_text(encoding="utf-8"))
    assert len(data["headlines"]) == 20 and "m22" not in data["headlines"]
    assert "m22" in capsys.readouterr().err


def test_main_retry_succeeds_on_second_try(H, tmp_path, monkeypatch):
    _stub_export(H, monkeypatch, _memories(2))
    n = {"c": 0}

    def run(prompt):
        n["c"] += 1
        return ("読めない", "m") if n["c"] == 1 else _answer_all(prompt)

    assert H.main([], run_claude=run) == 0
    data = json.loads((tmp_path / "isac" / "eval" / "headlines.json").read_text(encoding="utf-8"))
    assert len(data["headlines"]) == 2


def test_main_survives_run_claude_exception(H, tmp_path, monkeypatch):
    _stub_export(H, monkeypatch, _memories(1))

    def boom(prompt):
        raise RuntimeError("失敗")

    assert H.main([], run_claude=boom) == 0
    data = json.loads((tmp_path / "isac" / "eval" / "headlines.json").read_text(encoding="utf-8"))
    assert data["headlines"] == {}


def test_main_export_failure_returns_error(H, monkeypatch):
    monkeypatch.setattr(H._ec, "http_json", lambda m, u, b=None: (500, {}))
    assert H.main([], run_claude=_answer_all) == 1


def test_main_project_option(H, monkeypatch):
    calls = _stub_export(H, monkeypatch, [])
    H.main(["--project", "other"], run_claude=_answer_all)
    assert calls[0][1].endswith("/export/other")


# ---- trial-memory-index.py（純粋な関数） ----

@pytest.fixture
def I():
    """索引の試験スクリプト（読み込むだけで副作用が無いこと）"""
    return load_script("trial_memory_index", SCRIPTS / "trial-memory-index.py")


def _tu(tid: str, cmd: str) -> str:
    return json.dumps({"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": tid, "name": "Bash", "input": {"command": cmd}}]}})


def _tr(tid: str, content) -> str:
    return json.dumps({"type": "user", "message": {"content": [
        {"type": "tool_result", "tool_use_id": tid, "content": content}]}})


LINES = [
    json.dumps({"type": "system", "subtype": "init", "model": "claude-x"}),
    _tu("t1", 'isac-curl -s "http://localhost:8100/memory/a1"'),
    _tr("t1", '{"id": "a1", "content": "本文"}'),
    _tu("t2", 'isac-curl -s "$MEMORY_URL/memory/b2" | jq .content'),
    _tr("t2", [{"type": "text", "text": "本文"}]),
    _tu("t3", 'isac-curl -s "http://localhost:8100/search?query=rc%20mode&scope_id=isac"'),
    _tr("t3", [{"type": "text", "text": '{"results":[{"id":"c3"},{"id":"a1"},{"id":"nope"}]}'}]),
    json.dumps({"type": "result", "num_turns": 4, "usage": {
        "input_tokens": 10, "output_tokens": 5,
        "cache_read_input_tokens": 100, "cache_creation_input_tokens": 20}}),
]


def test_index_text_lists_headline_and_id_and_guide(I):
    t = I.build_index_text("idx-plain", ["a1"], {"a1": "見出し"}, "http://localhost:8100")
    assert "- 見出し (id: a1)" in t and I.GUIDE_PLAIN in t and "http://localhost:8100/memory/" in t


def test_index_text_strong_differs_only_in_guide(I):
    p = I.build_index_text("idx-plain", ["a1"], {"a1": "見"}, "u")
    s = I.build_index_text("idx-strong", ["a1"], {"a1": "見"}, "u")
    assert p != s
    assert p.replace(I.GUIDE_PLAIN, "") == s.replace(I.GUIDE_STRONG, "")


def test_index_text_all_uses_plain_guide(I):
    a = I.build_index_text("idx-all", ["a1"], {"a1": "見"}, "u")
    assert I.GUIDE_PLAIN in a and I.GUIDE_STRONG not in a


def test_index_text_skips_ids_without_headline_and_empty_is_empty(I):
    assert I.build_index_text("idx-plain", ["a1", "b2"], {"a1": "見"}, "u").count("(id:") == 1
    assert I.build_index_text("idx-plain", [], {}, "u") == ""
    assert I.build_index_text("idx-plain", ["zz"], {"a1": "見"}, "u") == ""


def test_index_text_header_and_search_hint(I):
    t = I.build_index_text("idx-plain", ["a1"], {"a1": "見"}, "http://h")
    assert t.startswith("## 📇 記憶の索引")
    assert 'isac-curl "http://h/search?query=' in t


def test_parse_stream_finds_memory_reads_in_various_forms(I):
    r = I.parse_stream(LINES, {"a1", "b2", "c3", "zz"})
    assert r["pulled_ids"] == ["a1", "b2", "c3"]
    assert r["searched"] is True and r["queries"] == ["rc mode"]
    assert r["model"] == "claude-x" and r["tokens"] == 135 and r["turns"] == 4


def test_parse_stream_ignores_unknown_ids_and_non_memory_commands(I):
    lines = [
        _tu("t1", "git log --oneline"),
        _tr("t1", "a1b2c3d fix\nzz9 other"),
        _tu("t2", 'isac-curl -s "http://x/memory/unknown1"'),
        _tr("t2", "x"),
    ]
    r = I.parse_stream(lines, {"a1", "zz"})
    assert r["pulled_ids"] == [] and r["searched"] is False and r["queries"] == []
    assert r["model"] is None and r["tokens"] == 0 and r["turns"] == 0


def test_parse_stream_tolerates_broken_lines(I):
    r = I.parse_stream(["", "not json", "[1]", "{", json.dumps({"type": "result"})] + LINES, {"a1"})
    assert r["pulled_ids"] == ["a1"]


def test_parse_stream_ignores_ids_in_non_search_results_and_memory_bodies(I):
    lines = [
        _tu("t1", "git log --oneline"), _tr("t1", "zz fix"),
        _tu("t2", 'isac-curl -s "http://x/memory/a1"'), _tr("t2", '{"id":"a1","content":"b2 を参照"}'),
    ]
    assert I.parse_stream(lines, {"a1", "b2", "zz"})["pulled_ids"] == ["a1"]


def test_parse_stream_memory_id_stops_at_shell_delimiters(I):
    for cmd in ["isac-curl -s http://x/memory/a1|jq .", "isac-curl http://x/memory/a1;echo", "(isac-curl http://x/memory/a1)",
                "isac-curl http://x/memory/a1&", "isac-curl http://x/memory/a1>o", "echo `isac-curl http://x/memory/a1`"]:
        assert I.parse_stream([_tu("t", cmd)], {"a1"})["pulled_ids"] == ["a1"], cmd


def test_parse_stream_memory_subpath_is_not_a_pull(I):
    r = I.parse_stream([_tu("t", 'isac-curl -X POST "http://x/memory/a1/feedback"')], {"a1"})
    assert r["pulled_ids"] == []


def test_parse_stream_all_searches_and_data_urlencode(I):
    cmd = ('isac-curl "http://x/search?query=one&scope_id=isac"; isac-curl "http://x/search?query=two%20w"')
    r = I.parse_stream([_tu("t1", cmd)], set())
    assert r["queries"] == ["one", "two w"] and r["searched"] is True
    for c, q in [('isac-curl -G http://x/search --data-urlencode "query=日本 語"', "日本 語"),
                 ("isac-curl -G http://x/search --data-urlencode query=abc", "abc")]:
        r = I.parse_stream([_tu("t", c), _tr("t", '{"id":"a1"}')], {"a1"})
        assert r["searched"] is True and r["queries"] == [q] and r["pulled_ids"] == ["a1"], c


def test_parse_stream_unquoted_data_urlencode_stops_at_delimiters(I):
    for c in ["isac-curl -G http://x/search --data-urlencode query=abc && echo done",
              'isac-curl -G http://x/search --data-urlencode query=abc -H "X: y"',
              "isac-curl -G http://x/search --data-urlencode query=abc | jq ."]:
        assert I.parse_stream([_tu("t", c)], set())["queries"] == ["abc"], c


def test_parse_stream_only_curl_commands_count(I):
    lines = [_tu("t1", 'grep -rn "/search" docs'), _tr("t1", "docs/x.md: a1"),
             _tu("t2", "cat x | grep /memory/a1")]
    r = I.parse_stream(lines, {"a1"})
    assert r["searched"] is False and r["pulled_ids"] == [] and r["queries"] == []

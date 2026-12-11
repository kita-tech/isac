"""
.claude/skills/isac-pr-review/code_review_hook.py（/isac-pr-review が起動する /code-review に、
SubagentStart フックで指示を渡し、終わった後に指摘を取り出す）のテスト。

実行: pytest tests/test_code_review_hook.py
"""

import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / ".claude" / "skills" / "isac-pr-review" / "code_review_hook.py"


@pytest.fixture
def M():
    spec = importlib.util.spec_from_file_location("code_review_hook", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def cli(*args):
    return subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True, timeout=30)


def context_of(out):
    return json.loads((out / "context.json").read_text(encoding="utf-8"))["hookSpecificOutput"]["additionalContext"]


# ---------- prepare ----------


def test_exec_has_everything(M):
    c = M.build_context(7, True, "/tmp/w", "ENVTEXT")
    for s in (M.marker(7), "厳守:", "実行してよい範囲", "/tmp/w", "ENVTEXT", "候補を落とすための検証ではない", "未実行: <理由>"):
        assert s in c


def test_exec_without_env_does_not_mention_it(M):
    for env in ("", " \n"):
        c = M.build_context(7, True, "/tmp/w", env)
        assert "このレビュー専用の実行環境:" not in c and "候補を落とすための検証ではない" in c


def test_no_exec_drops_env_and_reproduction(M):
    c = M.build_context(7, False, "/tmp/w", "ENVTEXT 実行してよい")
    assert M.marker(7) in c and "厳守:" in c and "PR のコードは実行しない" in c
    for s in ("ENVTEXT", "実行してよい", "候補を落とすための検証ではない"):
        assert s not in c


def test_rules_never_ask_reproduction(M):
    for e in (True, False):
        rules = M.build_rules(e, "/tmp/w")
        assert "厳守:" in rules and "failure_scenario" not in rules


def test_hook_command_runs(tmp_path):
    out = tmp_path / "a b'c"
    env = tmp_path / "e.txt"
    env.write_text('1行目 "x"\n2行目 $HOME', encoding="utf-8")
    r = cli("prepare", "--pr", "7", "--exec", "--work-dir", "/tmp/w", "--out", str(out), "--env-file", str(env))
    assert r.returncode == 0, r.stderr
    hook = json.loads((out / "settings.json").read_text())["hooks"]["SubagentStart"][0]["hooks"][0]
    assert hook["type"] == "command"
    p = subprocess.run(["sh", "-c", hook["command"]], cwd="/", capture_output=True, text=True)
    got = json.loads(p.stdout)
    assert got["hookSpecificOutput"]["hookEventName"] == "SubagentStart"
    assert '1行目 "x"\n2行目 $HOME' in got["hookSpecificOutput"]["additionalContext"]
    assert "厳守:" in (out / "rules.txt").read_text(encoding="utf-8")


def test_relative_out_becomes_absolute(tmp_path):
    r = subprocess.run(
        [sys.executable, str(SCRIPT), "prepare", "--pr", "7", "--no-exec", "--work-dir", "/tmp/w", "--out", "o"],
        cwd=tmp_path, capture_output=True, text=True,
    )
    assert r.returncode == 0, r.stderr
    hook = json.loads((tmp_path / "o" / "settings.json").read_text())["hooks"]["SubagentStart"][0]["hooks"][0]
    p = subprocess.run(["sh", "-c", hook["command"]], cwd="/", capture_output=True, text=True)
    assert p.returncode == 0 and "厳守:" in json.loads(p.stdout)["hookSpecificOutput"]["additionalContext"]


def test_second_run_replaces(tmp_path):
    out, env = tmp_path / "o", tmp_path / "e.txt"
    env.write_text("ENVTEXT", encoding="utf-8")
    base = ["prepare", "--pr", "7", "--exec", "--work-dir", "/tmp/w", "--out", str(out)]
    assert cli(*base, "--env-file", str(env)).returncode == 0
    assert "ENVTEXT" in context_of(out)
    assert cli(*base).returncode == 0
    assert "ENVTEXT" not in context_of(out)


@pytest.mark.parametrize("args", [
    ["--pr", "x", "--exec"], ["--pr", "0", "--exec"], ["--pr", "-1", "--exec"],
    ["--pr", "7"], ["--pr", "7", "--exec", "--no-exec"],
    ["--pr", "7", "--exec", "--env-file", "/no/such"],
])
def test_bad_input(tmp_path, args):
    out = tmp_path / "o"
    r = cli("prepare", *args, "--work-dir", "/tmp/w", "--out", str(out))
    assert r.returncode != 0 and "Traceback" not in r.stderr and not out.exists()


# ---------- collect ----------

FINDINGS = '```json\n[{"file": "a.py", "line": 1, "summary": "s", "failure_scenario": "f。実行: bash run_tests.sh a.mjs → 1", "severity": "nit"}]\n```'
SUMMARY = "レビュー結果は上の 7 件です"


def hook_context(pr=7, end=True):
    text = f"[ISAC-PR-REVIEW-HOOK {pr}]\n厳守: …" + (f"\n[ISAC-PR-REVIEW-HOOK {pr} END]" if end else "")
    return {"type": "attachment", "attachment": {"type": "hook_additional_context", "content": [text]}}


def said(text):
    return {"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}


def bash_use(tool_id, command):
    use = {"type": "tool_use", "id": tool_id, "name": "Bash", "input": {"command": command}}
    return {"type": "assistant", "session_id": "sid-1", "message": {"content": [use]}}


def finding(name):
    return json.dumps([{"file": name, "failure_scenario": "f"}])


def bash_result(tool_id, output):
    res = {"type": "tool_result", "tool_use_id": tool_id, "content": output}
    return {"type": "user", "session_id": "sid-1", "message": {"content": [res]}}


def result(text=SUMMARY, denied=()):
    denials = [{"tool_use_id": i, "tool_input": {"command": c}} for i, c in denied]
    return {"type": "result", "subtype": "success", "is_error": False, "session_id": "sid-1", "result": text, "permission_denials": denials}


def lines(items):
    return "".join(json.dumps(i, ensure_ascii=False) + "\n" for i in items)


def collect(tmp_path, log, *records):
    """ログ（文字列か行のリスト）とサブエージェントごとの記録から collect を動かし、(出力の行, ファイルの本文) を返す。"""
    logfile, out, projects = tmp_path / "log.jsonl", tmp_path / "out.txt", tmp_path / "projects"
    logfile.write_text(log if isinstance(log, str) else lines(log), encoding="utf-8")
    sub = projects / "-some-project" / "sid-1" / "subagents"
    for i, items in enumerate(records):
        sub.mkdir(parents=True, exist_ok=True)
        (sub / f"agent-{i}.jsonl").write_text(lines(items), encoding="utf-8")
    r = cli("collect", "--pr", "7", "--log", str(logfile), "--out", str(out), "--projects-dir", str(projects))
    assert r.returncode == 0, r.stderr
    return r.stdout.strip(), out.read_text(encoding="utf-8")


def test_findings_come_from_subagent_not_result(tmp_path):
    log = [bash_use("t1", "bash run_tests.sh a.mjs"), bash_result("t1", "OUTPUT-1"), result()]
    line, text = collect(tmp_path, log, [hook_context(), said(FINDINGS)])
    assert line == "delivery=delivered findings=subagent"
    assert text.startswith(FINDINGS) and SUMMARY not in text
    assert "$ bash run_tests.sh a.mjs\nOUTPUT-1" in text and "⚠️" not in text


def test_last_findings_win(tmp_path):
    records = [hook_context(), said("failure_scenario の書き方を考える"), said(FINDINGS), said("failure_scenario を書き終えた")]
    line, text = collect(tmp_path, [result()], records)
    assert line.endswith("findings=subagent") and text.startswith(FINDINGS)


def test_empty_findings_array_is_a_result(tmp_path):
    line, text = collect(tmp_path, [result()], [hook_context(), said("```json\n[]\n```")])
    assert line == "delivery=delivered findings=subagent" and text.startswith("```json\n[]\n```")


def test_marker_elsewhere_is_not_delivered(tmp_path):
    other = {"type": "attachment", "attachment": {"type": "prompt_snapshot", "systemPrompt": ["[ISAC-PR-REVIEW-HOOK 7]\n厳守: …\n[ISAC-PR-REVIEW-HOOK 7 END]"]}}
    line, _ = collect(tmp_path, [result()], [other, said(FINDINGS)])
    assert line == "delivery=not_delivered findings=subagent"


@pytest.mark.parametrize("pr", [8, 70, 77])
def test_other_pr_marker_is_not_delivered(tmp_path, pr):
    line, _ = collect(tmp_path, [result()], [hook_context(pr), said(FINDINGS)])
    assert line.startswith("delivery=not_delivered")


def test_every_subagent_must_have_it(tmp_path):
    line, _ = collect(tmp_path, [result()], [hook_context(), said(FINDINGS)], [said("別の担当")])
    assert line.startswith("delivery=not_delivered")


def test_no_records_falls_back_to_result(tmp_path):
    line, text = collect(tmp_path, [result("RESULT-TEXT")])
    assert line == "delivery=unknown findings=result"
    assert text.startswith("⚠️ 指摘の本文を") and "RESULT-TEXT" in text


@pytest.mark.parametrize("log", [
    "", "{壊れた\n", '{"type":"system"}\n', "[1]\n", '"x"\n', '{"session_id": 5}\n', '{"session_id": "../.."}\n',
    '{"type":"assistant","message":{"content":[1,{"type":"tool_use","name":"Bash"}]}}\n',
    '{"type":"result","result":null,"permission_denials":[1]}\n',
])
def test_broken_log(tmp_path, log):
    line, _ = collect(tmp_path, log)
    assert line == "delivery=unknown findings=none"


def test_missing_log(tmp_path):
    r = cli("collect", "--pr", "7", "--log", str(tmp_path / "no"), "--out", str(tmp_path / "o"), "--projects-dir", str(tmp_path))
    assert r.returncode == 0 and r.stdout.strip() == "delivery=unknown findings=none"


def test_truncated_last_line_keeps_the_rest(tmp_path):
    line, _ = collect(tmp_path, lines([result()]) + '{"type": "resu', [hook_context(), said(FINDINGS)])
    assert line == "delivery=delivered findings=subagent"


def test_denied_is_separate(tmp_path):
    log = [bash_use("t1", "ls"), bash_result("t1", "x"), bash_use("t2", "pip install y"), result(denied=[("t2", "pip install y")])]
    _, text = collect(tmp_path, log, [hook_context(), said(FINDINGS)])
    ran, denied = text.split("## 権限で拒否されたコマンド")
    assert "$ ls" in ran and "pip install y" not in ran and "$ pip install y" in denied


def test_long_command_is_cut_at_1500(tmp_path):
    log = [bash_use("t1", "a" * 1500 + "Z"), bash_result("t1", "b" * 1500 + "Y"), result()]
    _, text = collect(tmp_path, log, [hook_context(), said(FINDINGS)])
    assert "a" * 1500 in text and "b" * 1500 in text and "Z" not in text and "Y" not in text


def test_default_projects_dir_follows_config_dir(tmp_path, M, monkeypatch):
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path))
    assert M.default_projects_dir() == tmp_path / "projects"
    monkeypatch.delenv("CLAUDE_CONFIG_DIR")
    assert M.default_projects_dir() == Path.home() / ".claude" / "projects"


def test_reading_is_not_execution(M):
    c = M.build_context(7, True, "/tmp/w")
    assert "読むだけの確認は「実行」に数えず" in c and "未実行: 読解のみ" in c


def test_context_ends_with_end_marker(M):
    for e in (True, False):
        assert M.build_context(7, e, "/tmp/w", "E").endswith(M.end_marker(7))


def test_truncated_context_is_not_delivered(tmp_path):
    line, _ = collect(tmp_path, [result()], [hook_context(end=False), said(FINDINGS)])
    assert line.startswith("delivery=not_delivered")


def test_lone_surrogate_does_not_lose_findings(tmp_path):
    log = lines([bash_use("t1", "ls")]) + '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"a\\ud83d"}]}}\n' + lines([result()])
    line, text = collect(tmp_path, log, [hook_context(), said(FINDINGS)])
    assert line == "delivery=delivered findings=subagent" and text.startswith(FINDINGS) and "$ ls" in text


def test_prose_mentioning_the_key_is_not_findings(tmp_path):
    records = [hook_context(), said(FINDINGS), said('すべての指摘に "failure_scenario" を付けました')]
    _, text = collect(tmp_path, [result()], records)
    assert text.startswith(FINDINGS)


def test_empty_array_with_a_comment_replaces_candidates(tmp_path):
    line, text = collect(tmp_path, [result()], [hook_context(), said(FINDINGS), said("残りません。\n```json\n[]\n```")])
    assert line.endswith("findings=subagent") and "a.py" not in text.split("## /code-review が実行した")[0]


def test_bare_json_array(tmp_path):
    line, text = collect(tmp_path, [result()], [hook_context(), said(finding("x.py"))])
    assert line.endswith("findings=subagent") and "x.py" in text


def test_code_fence_inside_a_finding(tmp_path):
    body = "```json\n" + json.dumps([{"file": "z.py", "failure_scenario": "a\n```\nb\n```"}]) + "\n```"
    line, text = collect(tmp_path, [result()], [hook_context(), said(body)])
    assert line.endswith("findings=subagent") and "z.py" in text


def test_findings_of_all_subagents_are_kept(tmp_path):
    for agents in (["x.py", "y.py"], ["y.py", "x.py"]):
        _, text = collect(tmp_path, [result()], *[[hook_context(), said(finding(a))] for a in agents])
        assert "x.py" in text and "y.py" in text
    _, text = collect(tmp_path, [result()], [hook_context(), said(finding("x.py"))], [hook_context(), said("[]")])
    assert "x.py" in text


@pytest.mark.parametrize("last", [
    {"type": "result", "session_id": "sid-1", "subtype": "success", "is_error": True, "result": "API Error: 529"},
    {"type": "result", "session_id": "sid-1", "subtype": "error_max_turns", "is_error": False},
    None,
])
def test_failed_run_is_not_success(tmp_path, last):
    log = [bash_use("t1", "ls")] + ([last] if last else [])
    line, text = collect(tmp_path, log, [hook_context(), said(FINDINGS)])
    assert line == "delivery=delivered findings=failed"
    assert text.startswith("⚠️ /code-review は途中で失敗した") and FINDINGS in text


def test_failed_run_without_findings(tmp_path):
    last = {"type": "result", "session_id": "sid-1", "subtype": "success", "is_error": True, "result": "API Error: 529"}
    line, text = collect(tmp_path, [last])
    assert line == "delivery=unknown findings=none" and "API Error: 529" in text


def test_same_command_denied_then_allowed(tmp_path):
    log = [bash_use("t1", "run a"), bash_use("t2", "run a"), bash_result("t2", "OK-2"), result(denied=[("t1", "run a")])]
    _, text = collect(tmp_path, log, [hook_context(), said(FINDINGS)])
    ran, denied = text.split("## 権限で拒否されたコマンド")
    assert "$ run a\nOK-2" in ran and ran.count("$ run a") == 1 and "$ run a" in denied


@pytest.mark.parametrize("other", ['["web/a.ts", "web/b.ts"]', '[{"file": "a.py"}]'])
def test_other_json_array_is_not_findings(tmp_path, other):
    _, text = collect(tmp_path, [result()], [hook_context(), said(FINDINGS), said("調べたファイル:\n" + other)])
    assert text.startswith(FINDINGS)

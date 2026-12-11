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

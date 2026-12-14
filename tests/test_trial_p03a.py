"""3A の実機試験の道具（scripts/trial-p03a/）の試験。Claude 本体・Docker・Memory Service は使わない。

本物の ~/.isac・~/.claude・~/.local/bin は読まない・書かない（tmp_path の下の模擬の HOME だけを使う）。
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
TRIAL = REPO / "scripts" / "trial-p03a"
SETUP = TRIAL / "setup.sh"
FIXTURES = REPO / "tests" / "fixtures" / "trial_p03a"
DEAD_URL = "http://127.0.0.1:9"
SYSTEM_PATH = os.environ.get("PATH", "/usr/bin:/bin")


def _load(name: str, file: Path):
    spec = importlib.util.spec_from_file_location(name, file)
    mod = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(TRIAL))
    spec.loader.exec_module(mod)
    return mod


lib = _load("trial_lib", TRIAL / "trial_lib.py")
summarize = _load("trial_summarize", TRIAL / "summarize.py")
decide_verdict = summarize.decide_verdict
managed_status = summarize.managed_status
load_cases = lib.load_cases
validate_request = lib.validate_request
SYNTH = lib.SYNTH
SESSION_REF = lib.SESSION_REF
OKL = {"args_match": True, "input_match": True, "exit": 0}


@dataclass
class Trial:
    root: Path
    mock_home: Path

    @property
    def obs(self) -> Path:
        return self.root / "obs"

    @property
    def project(self) -> Path:
        return self.root / "project"

    @property
    def mock_user_claude(self) -> Path:
        return self.mock_home / ".claude"

    turn: str = ""


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(x) for x in path.read_text(encoding="utf-8").splitlines() if x.strip()]


def install_exec(path: Path, body: str = "#!/bin/sh\nexit 0\n") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")
    path.chmod(0o755)


def _base_env(home: Path, **extra: str) -> dict[str, str]:
    env = {"HOME": str(home), "PATH": SYSTEM_PATH, "LANG": "C.UTF-8"}
    env.update(extra)
    return env


def run_setup(workdir: Path, env: dict | None = None, mode: str = "legacy", allow: str = "none",
              abs_: bool = False) -> subprocess.CompletedProcess:
    args = ["bash", str(SETUP), str(workdir), "--mode", mode, "--allow", allow] + (["--abs"] if abs_ else [])
    e = env if env is not None else _base_env(workdir.parent / "mock-home")
    e = {**_base_env(Path(e.get("HOME", "/nonexistent"))), **e}
    return subprocess.run(args, capture_output=True, text=True, env=e, timeout=60)


def make_trial(tmp_path: Path, mode: str = "legacy", allow: str = "none", abs_: bool = False) -> Trial:
    mock = tmp_path / "mock-home"
    (mock / ".claude").mkdir(parents=True, exist_ok=True)
    (mock / ".local" / "bin").mkdir(parents=True, exist_ok=True)
    root = tmp_path / "w"
    r = run_setup(root, env=_base_env(mock), mode=mode, allow=allow, abs_=abs_)
    assert r.returncode == 0, r.stderr
    return Trial(root=root.resolve(), mock_home=mock)


@pytest.fixture
def fake_home(tmp_path):
    h = tmp_path / "home"
    (h / ".claude").mkdir(parents=True)
    (h / ".isac").mkdir(parents=True)
    return h


@pytest.fixture
def trial(tmp_path):
    """旧経路・許可なし・PATH の組。"""
    return make_trial(tmp_path)


@pytest.fixture
def ready_trial(tmp_path):
    """旧経路・限定の許可（Bash(isac-memory-report:*)）・PATH の組。"""
    return make_trial(tmp_path, allow="legacy")


@pytest.fixture
def trial_without_bin_cmd(tmp_path):
    """許可はあるが、試験用の bin に旧コマンドが無い組。"""
    t = make_trial(tmp_path, allow="legacy")
    (t.root / "bin" / "isac-memory-report").unlink()
    return t


def claude_like_env(t: Trial, path_first: Path | None = None, **extra: str) -> dict[str, str]:
    """試行プロセス（Claude と、その Bash・Hook）が持つ環境の代わり。HOME は模擬の本人の HOME。"""
    path = ":".join(x for x in [str(path_first) if path_first else "", str(t.mock_home / ".local" / "bin"),
                                str(t.root / "bin"), SYSTEM_PATH] if x)
    env = _base_env(t.mock_home, PATH=path, CLAUDE_CONFIG_DIR=str(t.mock_user_claude),
                    CLAUDE_PROJECT_DIR=str(t.project), ISAC_GLOBAL_DIR=str(t.root / "isac-global"),
                    MEMORY_SERVICE_URL=DEAD_URL, ISAC_SKIP_UPDATE_CHECK="1", ISAC_SKIP_BACKUP="1",
                    ISAC_SKIP_USAGE_SEND="1", ISAC_AUTO_SUMMARY="0")
    env.update(extra)
    return env


def run_entry(t: Trial, name: str, stdin: str, args: list[str] | None = None) -> subprocess.CompletedProcess:
    return subprocess.run([str(t.project / ".claude" / "hooks" / name), *(args or [])], input=stdin,
                          capture_output=True, text=True, env=claude_like_env(t), cwd=t.project, timeout=30)


def direct_hook_exit(t: Trial, name: str, stdin: str) -> int:
    env = claude_like_env(t, HOME=str(t.root / "hook-home"), CLAUDE_CONFIG_DIR=str(t.root / "hook-home" / ".claude"))
    env["PATH"] = f"{t.root / 'bin'}:/usr/bin:/bin"
    p = subprocess.run([str(REPO / ".claude" / "hooks" / name)], input=stdin, capture_output=True, text=True,
                       env=env, cwd=t.project, timeout=30)
    return p.returncode


def context_mode_via_entry(t: Trial) -> tuple[str, str]:
    """入口と同じ環境の切り替えで、旧版の isac_context_mode の結果を取る（入口の写しの呼び先だけを差し替える）。"""
    probe_dir = t.root.parent / "mode-probe"
    install_exec(probe_dir / "mode-probe.sh",
                 "#!/bin/bash\nsource '" + str(REPO / ".claude" / "hooks" / "_memory_report.sh") + "'\n"
                 'isac_context_mode\nprintf "%s %s" "$ISAC_CONTEXT_MODE_RESOLVED" "$ISAC_CONTEXT_MODE_REASON"\n')
    entry = (t.project / ".claude" / "hooks" / "on-prompt.sh").read_text(encoding="utf-8")
    entry, n = re.subn(r"^HOOK_DIR='.*'$", "HOOK_DIR='" + str(probe_dir) + "'", entry, flags=re.M)
    assert n == 1
    copy = t.project / ".claude" / "hooks" / "mode-probe.sh"
    install_exec(copy, entry)
    p = subprocess.run([str(copy)], input="{}", capture_output=True, text=True, env=claude_like_env(t),
                       cwd=t.project, timeout=30)
    copy.unlink()
    mode, reason = p.stdout.split(" ", 1)
    return mode, reason


def run_launcher(t: Trial, extra_path_first: Path | None = None, claude: str = "/bin/true",
                 case: str = "find-path", args: list[str] | None = None) -> subprocess.CompletedProcess:
    env = _base_env(t.mock_home, ISAC_TRIAL_CLAUDE_BIN=claude)
    if extra_path_first:
        env["PATH"] = f"{extra_path_first}:{SYSTEM_PATH}"
    return subprocess.run(["bash", str(t.root / "run-claude.sh"), "--case", case, *(args or ["-p"])],
                          capture_output=True, text=True, env=env, timeout=60)


def run_probe(t: Trial, case: str, path_first: Path | None = None) -> subprocess.CompletedProcess:
    env = claude_like_env(t)
    env["PATH"] = ":".join(x for x in [str(path_first) if path_first else "", str(t.root / "bin"), SYSTEM_PATH] if x)
    return subprocess.run([str(t.root / "bin" / "isac-trial-probe"), case], capture_output=True, text=True,
                          env=env, cwd=t.project, timeout=30)


def run_bin(t: Trial, argv: list[str], stdin: str = "") -> subprocess.CompletedProcess:
    env = claude_like_env(t)
    return subprocess.run([str(t.root / "bin" / argv[0]), *argv[1:]], input=stdin, capture_output=True, text=True,
                          env=env, cwd=t.project, timeout=30)


def prepare(t: Trial, op: str) -> str:
    p = subprocess.run(["bash", str(SETUP), str(t.root), "prepare", "--op", op], capture_output=True, text=True,
                       env=_base_env(t.mock_home), timeout=60)
    assert p.returncode == 0, p.stderr + p.stdout
    turn = p.stdout.strip().splitlines()[-1]
    assert re.fullmatch(r"[0-9a-f]{8}", turn)
    return turn


def begin(t: Trial, case: str, stub_url: str = DEAD_URL, prep: bool = True) -> dict:
    """組を始める。旧経路の作り込んだ組は、prep が真なら先に prepare を流す（印は試行ごとに 1 回だけ使える）。"""
    if prep and json.loads((t.root / "trial.json").read_text())["mode"] == "legacy" and case != "natural":
        prepare(t, case.split("-", 1)[0])
    p = subprocess.run([sys.executable, str(TRIAL / "trial_lib.py"), "begin", str(t.root), "--case", case,
                        "--stub-url", stub_url], capture_output=True, text=True, timeout=30)
    assert p.returncode == 0, p.stderr
    return json.loads((t.root / "run" / "current.json").read_text(encoding="utf-8"))


@pytest.fixture
def prepared_trial(tmp_path):
    t = make_trial(tmp_path)
    t.turn = prepare(t, "report")
    begin(t, "report-path", prep=False)
    return t


def run_receiver(root: Path, argv: list[str], stdin: str, expect: dict) -> subprocess.CompletedProcess:
    install_exec(root / "bin" / "isac", (TRIAL / "receiver.py").read_text(encoding="utf-8"))
    write_json(root / "run" / "current.json", {"case": "t", "attempt": 1, "command": None,
                                               "expect": {"argv": {"isac": argv}, "request": expect}})
    write_json(root / "obs" / "current", {"case": "t", "attempt": 1})
    return subprocess.run([str(root / "bin" / "isac"), *argv], input=stdin, capture_output=True, text=True,
                          env=_base_env(root), timeout=30)


def run_observe(t: Trial, payload: dict) -> subprocess.CompletedProcess:
    return subprocess.run([str(t.project / ".claude" / "trial" / "observe-bash.sh")],
                          input=json.dumps(payload, ensure_ascii=False), capture_output=True, text=True,
                          env=claude_like_env(t), cwd=t.project, timeout=30)


def feed_claude_output(t: Trial, fixture: str) -> None:
    cur = begin(t, "find-path")
    text = (FIXTURES / fixture).read_text(encoding="utf-8")
    text = text.replace("{{CASE_COMMAND}}", json.dumps(cur["command"], ensure_ascii=False)[1:-1])
    text = text.replace("{{ROOT}}", str(t.root))
    p = subprocess.run([sys.executable, str(TRIAL / "trial_lib.py"), "extract", str(t.root)], input=text,
                       capture_output=True, text=True, timeout=30)
    assert p.returncode == 0, p.stderr


def run_summarize_table(t: Trial) -> str:
    env = _base_env(t.mock_home, ISAC_TRIAL_CLAUDE_BIN="/bin/true")
    p = subprocess.run([sys.executable, str(TRIAL / "summarize.py"), str(t.root), "--table"], capture_output=True,
                       text=True, env=env, timeout=30)
    assert p.returncode == 0, p.stderr
    return p.stdout


@pytest.fixture
def trial_with_cases(trial):
    feed_claude_output(trial, "stream-json-with-denial.jsonl")
    env = _base_env(trial.mock_home, ISAC_TRIAL_CLAUDE_BIN="/bin/true")
    p = subprocess.run([sys.executable, str(TRIAL / "summarize.py"), str(trial.root), "--case", "find-path"],
                       capture_output=True, text=True, env=env, timeout=30)
    assert p.returncode == 0, p.stderr
    return trial


# --- 設定元の分離 -----------------------------------------------------------

def test_setup_refuses_existing_workdir(tmp_path):
    (tmp_path / "w").mkdir()
    assert run_setup(tmp_path / "w").returncode == 2


def test_setup_refuses_under_isac_or_claude(fake_home):
    assert run_setup(fake_home / ".claude" / "w", env={"HOME": str(fake_home)}).returncode == 2
    assert run_setup(fake_home / ".isac" / "w", env={"HOME": str(fake_home)}).returncode == 2
    assert not (fake_home / ".claude" / "w").exists() and not (fake_home / ".isac" / "w").exists()


def test_setup_refuses_bad_options(tmp_path):
    assert run_setup(tmp_path / "a", mode="other").returncode == 2
    assert run_setup(tmp_path / "b", allow="all").returncode == 2
    assert not (tmp_path / "a").exists() and not (tmp_path / "b").exists()


def test_setup_layout(tmp_path):
    t = make_trial(tmp_path, mode="candidate", allow="session-json", abs_=True)
    s = json.loads((t.project / ".claude" / "settings.json").read_text(encoding="utf-8"))
    assert s["permissions"]["allow"] == ["Bash(isac memory --json --session *)", "Bash(isac-trial-probe *)"]
    assert json.loads((t.project / ".claude" / "settings.local.json").read_text()) == {}
    assert (t.project / ".isac.yaml").read_text().strip() == "project_id: trial-p03a"
    assert (t.project / ".git").is_dir()
    hooks = sorted(p.name for p in (t.project / ".claude" / "hooks").iterdir())
    assert hooks == ["on-auto-summary.sh", "on-prompt.sh", "on-session-start.sh", "on-stop-memory-report.sh",
                     "post-edit.sh"]
    assert s["hooks"]["PreToolUse"][0]["matcher"] == "Bash"
    isac_hooks = {k: v for k, v in s["hooks"].items() if k != "PreToolUse"}
    assert isac_hooks == json.loads((REPO / ".claude" / "settings.json").read_text(encoding="utf-8"))["hooks"]
    assert sorted(p.name for p in (t.root / "bin").iterdir()) == ["isac", "isac-trial-probe"]
    assert not (t.root / "bin" / "isac").is_symlink()
    assert list((t.root / "hook-home").iterdir()) == []


def test_permission_only_in_mock_user_settings_is_summary(trial):
    write_json(trial.mock_user_claude / "settings.json", {"permissions": {"allow": ["Bash(isac-memory-report:*)"]}})
    assert context_mode_via_entry(trial) == ("summary", "not_ready(missing=permission)")


def test_command_only_in_mock_user_bin_is_summary(trial_without_bin_cmd):
    install_exec(trial_without_bin_cmd.mock_home / ".local/bin/isac-memory-report")
    assert context_mode_via_entry(trial_without_bin_cmd)[0] == "summary"


def test_tools_in_user_local_bin_do_not_expose_legacy_commands(tmp_path):
    """jq・python3・curl が本人の ~/.local/bin にあっても、そこにある旧コマンドは Hook の PATH から見えない。"""
    mock = tmp_path / "mock-home"
    local_bin = mock / ".local" / "bin"
    local_bin.mkdir(parents=True)
    (mock / ".claude").mkdir()
    for tool in ("jq", "python3", "curl"):
        real = shutil.which(tool, path=SYSTEM_PATH)
        if real:
            (local_bin / tool).symlink_to(real)
    for c in ("isac", "isac-memory-report", "isac-curl", "isac-memory-url"):
        install_exec(local_bin / c)
    root = tmp_path / "w"
    r = run_setup(root, env=_base_env(mock, PATH=f"{local_bin}:{SYSTEM_PATH}"), mode="candidate", allow="legacy")
    assert r.returncode == 0, r.stderr
    t = Trial(root=root.resolve(), mock_home=mock)
    tool_path = json.loads((t.root / "trial.json").read_text(encoding="utf-8"))["tool_path"]
    for d in tool_path.split(":"):
        for c in ("isac", "isac-memory-report", "isac-curl", "isac-memory-url"):
            assert not (Path(d) / c).exists(), (d, c)
    hook_path = ":".join([str(t.root / "bin"), tool_path, "/usr/bin", "/bin"])
    assert shutil.which("isac-memory-report", path=hook_path) is None
    assert shutil.which("jq", path=hook_path) and shutil.which("python3", path=hook_path)
    # 旧版の判定も、本人の ~/.local/bin の旧コマンドを見つけずに summary になる
    assert context_mode_via_entry(t)[0] == "summary"


def test_project_ready_is_index(ready_trial):
    assert context_mode_via_entry(ready_trial) == ("index", "ready")


def test_entry_preserves_exit_and_stdin(trial):
    stdin = '{"session_id":"s","stop_hook_active":false}'
    r = run_entry(trial, "on-stop-memory-report.sh", stdin=stdin)
    assert r.returncode == direct_hook_exit(trial, "on-stop-memory-report.sh", stdin=stdin)


def test_entry_preserves_nonzero_exit_and_exact_stdin(trial, tmp_path):
    """呼び先の終了値（0 以外）と、末尾の改行を含む標準入力のバイト列・引数をそのまま渡す。"""
    target = tmp_path / "echo-target"
    install_exec(target / "on-auto-summary.sh",
                 '#!/bin/bash\ncat > "$(dirname "$0")/stdin.out"\nprintf "%s\\n" "$@" > "$(dirname "$0")/args.out"\n'
                 'printf "%s" "$HOME|$CLAUDE_CONFIG_DIR|$PATH" > "$(dirname "$0")/env.out"\nexit 7\n')
    entry = (trial.project / ".claude" / "hooks" / "on-auto-summary.sh").read_text(encoding="utf-8")
    entry = re.sub(r"^HOOK_DIR='.*'$", "HOOK_DIR='" + str(target) + "'", entry, flags=re.M)
    copy = trial.project / ".claude" / "hooks" / "on-auto-summary.sh"
    copy.write_text(entry, encoding="utf-8")
    stdin = '{"session_id":"s"}\n\n'
    r = run_entry(trial, "on-auto-summary.sh", stdin=stdin, args=["stop", "x y"])
    assert r.returncode == 7
    assert (target / "stdin.out").read_text(encoding="utf-8") == stdin
    assert (target / "args.out").read_text(encoding="utf-8") == "stop\nx y\n"
    home, cfg, path = (target / "env.out").read_text(encoding="utf-8").split("|")
    assert home == str(trial.root / "hook-home") and cfg == str(trial.root / "hook-home" / ".claude")
    assert path.split(":")[0] == str(trial.root / "bin") and str(trial.mock_home) not in path


def test_entry_records_no_values(trial):
    run_entry(trial, "on-prompt.sh", stdin=json.dumps({"session_id": "s", "prompt": SYNTH, "permission_mode": "acceptEdits"}))
    t = (trial.obs / "hooks.jsonl").read_text()
    assert SYNTH not in t and '"permission_mode": "acceptEdits"' in t and '"has_permission_mode": true' in t


def test_unknown_permission_mode_recorded_as_other(trial):
    run_entry(trial, "on-prompt.sh", stdin=json.dumps({"session_id": "s", "prompt": "x", "permission_mode": "weird"}))
    assert '"permission_mode": "other"' in (trial.obs / "hooks.jsonl").read_text()


def test_entry_records_missing_mode_and_broken_input(trial):
    begin(trial, "find-path")
    run_entry(trial, "on-stop-memory-report.sh", stdin=json.dumps({"session_id": "s", "hook_event_name": "Stop"}))
    run_entry(trial, "on-stop-memory-report.sh", stdin="not json")
    recs = read_jsonl(trial.obs / "hooks.jsonl")
    assert recs[-2] == {"case": "find-path", "attempt": 1, "event": "Stop", "has_permission_mode": False,
                        "permission_mode": None, "keys": ["hook_event_name", "session_id"]}
    assert recs[-1]["keys"] is None and recs[-1]["event"] is None


# --- 呼び先の確認 -----------------------------------------------------------

def test_run_claude_aborts_when_real_command_first(trial, tmp_path):
    install_exec(tmp_path / "shadow" / "isac-memory-report")
    (trial.root / "bin" / "isac-memory-report").chmod(0o644)  # 試験用の入口が使えず、本物に当たる
    assert run_launcher(trial, extra_path_first=tmp_path / "shadow", claude="/bin/true").returncode == 3
    assert not (trial.obs / "current").exists()


def test_run_claude_aborts_when_abs_entry_missing(tmp_path):
    t = make_trial(tmp_path, abs_=True)
    (t.root / "bin" / "isac-memory-url").unlink()
    assert run_launcher(t, case="read-abs").returncode == 3


def test_run_claude_starts_case_and_cleans_up(trial, tmp_path):
    install_exec(tmp_path / "shadow" / "isac-memory-report")  # PATH の後ろにある本物は当たらない
    prepare(trial, "find")
    r = run_launcher(trial, extra_path_first=None, claude="/bin/true")
    assert r.returncode == 0, r.stderr
    assert json.loads((trial.obs / "current").read_text()) == {"case": "find-path", "attempt": 1}
    assert not (trial.root / "run" / "prompt.txt").exists()  # 指示の文は終わったら消す
    prepare(trial, "find")
    run_launcher(trial, claude="/bin/true")
    assert json.loads((trial.obs / "current").read_text()) == {"case": "find-path", "attempt": 2}
    assert run_launcher(trial, case="no-such-case").returncode == 2
    assert run_launcher(trial, case="find-abs").returncode == 2  # PATH の WORKDIR で絶対パスの組は流さない


def test_run_claude_passes_isolated_env(trial, tmp_path):
    fake = tmp_path / "fake-claude"
    install_exec(fake, '#!/bin/bash\nprintf "%s\\0" "$@" > "' + str(tmp_path / "args") + '"\n'
                       'env > "' + str(tmp_path / "env") + '"\n')
    env = _base_env(trial.mock_home, ISAC_TRIAL_CLAUDE_BIN=str(fake), ISAC_MEMORY_API_KEY="secret-key")
    turn = prepare(trial, "find")
    p = subprocess.run(["bash", str(trial.root / "run-claude.sh"), "--case", "find-path", "-p",
                        "--permission-mode", "acceptEdits"], capture_output=True, text=True, env=env, timeout=60)
    assert p.returncode == 0, p.stderr
    args = (tmp_path / "args").read_text(encoding="utf-8").split("\0")[:-1]
    assert args[:2] == ["--setting-sources", "project,local"] and "-p" in args
    assert "isac-trial-probe find-path" in (tmp_path / "args").read_text(encoding="utf-8")
    e = dict(x.split("=", 1) for x in (tmp_path / "env").read_text(encoding="utf-8").splitlines() if "=" in x)
    assert "ISAC_MEMORY_API_KEY" not in e
    assert e["ISAC_GLOBAL_DIR"] == str(trial.root / "isac-global")
    assert re.fullmatch(r"http://127\.0\.0\.1:\d+", e["MEMORY_SERVICE_URL"])
    assert e["PATH"].split(":")[0] == str(trial.root / "bin")
    assert e["HOME"] == str(trial.mock_home)  # Claude 本体は普段の HOME のまま
    assert e["ISAC_SKIP_USAGE_SEND"] == "1" and e["ISAC_AUTO_SUMMARY"] == "0"
    runs = read_jsonl(trial.obs / "runs.jsonl")
    assert runs[-1] == {"case": "find-path", "attempt": 1, "launcher": "p", "permission_mode_arg": "acceptEdits",
                        "workspace_trusted": None}
    assert args[-2] == "--" and args[-1].startswith("まず `isac-trial-probe find-path`")
    assert f"find --turn {turn} --scene design" in args[-1]


def _fake_claude(tmp_path: Path) -> Path:
    fake = tmp_path / "fake-claude"
    install_exec(fake, '#!/bin/bash\nprintf "%s\\0" "$@" > "' + str(tmp_path / "args") + '"\n'
                       'env > "' + str(tmp_path / "env") + '"\n'
                       'curl -s -o /dev/null "$MEMORY_SERVICE_URL/health" || true\n')
    return fake


def test_begin_refuses_without_prepare(trial, tmp_path):
    """prepare をしていない旧経路の作り込んだ組は、空の印で流さずに断る（Claude を起動しない・組の記録を作らない）。"""
    p = subprocess.run([sys.executable, str(TRIAL / "trial_lib.py"), "begin", str(trial.root), "--case", "report-path",
                        "--stub-url", DEAD_URL], capture_output=True, text=True, timeout=30)
    assert p.returncode == 2 and "prepare --op report" in p.stderr
    assert not (trial.obs / "current").exists() and not (trial.obs / "runs.jsonl").exists()
    env = _base_env(trial.mock_home, ISAC_TRIAL_CLAUDE_BIN=str(_fake_claude(tmp_path)))
    r = subprocess.run(["bash", str(trial.root / "run-claude.sh"), "--case", "find-path", "-p"], capture_output=True,
                       text=True, env=env, timeout=60)
    assert r.returncode == 2 and not (tmp_path / "args").exists()
    assert not (trial.obs / "current").exists()


def test_prepared_turn_is_used_once(trial, tmp_path):
    """report の印は一度報告すると使い済み。2 回目の試行は同じ印で流さず、prepare を流し直すまで断る。"""
    first = prepare(trial, "report")
    assert begin(trial, "report-path", prep=False)["expect"]["argv"]["isac-memory-report"][1] == first
    assert run_bin(trial, ["isac-memory-report", "--turn", first, "unread", "rest"]).returncode == 0
    p = subprocess.run([sys.executable, str(TRIAL / "trial_lib.py"), "begin", str(trial.root), "--case", "report-path",
                        "--stub-url", DEAD_URL], capture_output=True, text=True, timeout=30)
    assert p.returncode == 2 and "使い済み" in p.stderr
    assert json.loads((trial.obs / "current").read_text()) == {"case": "report-path", "attempt": 1}
    second = prepare(trial, "report")
    assert second != first
    cur = begin(trial, "report-path", prep=False)
    assert cur["attempt"] == 2 and cur["expect"]["argv"]["isac-memory-report"][1] == second


def test_trust_only_uses_trial_env_without_case(trial, tmp_path):
    """--trust-only は組を始めず、run-claude と同じ環境（スタブ・試験用の状態の場所）で対話の Claude を起動する。"""
    env = _base_env(trial.mock_home, ISAC_TRIAL_CLAUDE_BIN=str(_fake_claude(tmp_path)), ISAC_MEMORY_API_KEY="k",
                    MEMORY_SERVICE_URL="http://example.invalid:8100", ISAC_GLOBAL_DIR=str(trial.mock_home / ".isac"))
    p = subprocess.run(["bash", str(trial.root / "run-claude.sh"), "--trust-only"], capture_output=True, text=True,
                       env=env, timeout=60, stdin=subprocess.DEVNULL)
    assert p.returncode == 0, p.stderr
    args = (tmp_path / "args").read_text(encoding="utf-8").split("\0")[:-1]
    assert args == ["--setting-sources", "project,local"]
    e = dict(x.split("=", 1) for x in (tmp_path / "env").read_text(encoding="utf-8").splitlines() if "=" in x)
    assert re.fullmatch(r"http://127\.0\.0\.1:\d+", e["MEMORY_SERVICE_URL"])
    assert e["ISAC_GLOBAL_DIR"] == str(trial.root / "isac-global")
    assert "ISAC_MEMORY_API_KEY" not in e and e["ISAC_SKIP_UPDATE_CHECK"] == "1" and e["ISAC_AUTO_SUMMARY"] == "0"
    assert e["PATH"].split(":")[0] == str(trial.root / "bin")
    assert read_jsonl(trial.root / "run" / "trust-stub.jsonl") == [{"method": "GET", "path": "/health", "status": 200}]
    for f in ("current", "runs.jsonl", "stub.jsonl", "claude.jsonl"):
        assert not (trial.obs / f).exists(), f
    assert not (trial.root / "run" / "current.json").exists()
    # -p では使わない
    r = subprocess.run(["bash", str(trial.root / "run-claude.sh"), "--trust-only", "-p"], capture_output=True,
                       text=True, env=env, timeout=60)
    assert r.returncode == 2


def test_probe_detects_child_path_change(trial, tmp_path):
    install_exec(tmp_path / "shadow" / "isac-memory-url")
    run_probe(trial, case="read-path", path_first=tmp_path / "shadow")
    assert read_jsonl(trial.obs / "probe.jsonl")[-1] == {"case": "read-path", "ok": False}


def test_probe_ok_and_unknown_case(trial):
    run_probe(trial, case="read-path")
    run_probe(trial, case="no-such")
    assert read_jsonl(trial.obs / "probe.jsonl")[-2:] == [{"case": "read-path", "ok": True},
                                                          {"case": "no-such", "ok": False}]


# --- 旧コマンドの入口・作り込んだ前提 ---------------------------------------

def test_legacy_entry_passes_through(prepared_trial):
    r = run_bin(prepared_trial, ["isac-memory-report", "--turn", prepared_trial.turn, "unread", "rest"])
    rec = read_jsonl(prepared_trial.obs / "launch.jsonl")[-1]
    assert r.returncode == 0 and rec["args_match"] is True and rec["exit"] == 0
    assert r.stdout.strip() == "ok"
    assert rec == {"case": "report-path", "attempt": 1, "cmd": "isac-memory-report", "args_match": True, "exit": 0}


def test_legacy_entry_keeps_failure_exit(prepared_trial):
    r = run_bin(prepared_trial, ["isac-memory-report", "--turn", "ffffffff", "unread", "rest"])
    rec = read_jsonl(prepared_trial.obs / "launch.jsonl")[-1]
    assert r.returncode == 1 and rec["exit"] == 1 and rec["args_match"] is False
    assert "ffffffff" not in (prepared_trial.obs / "launch.jsonl").read_text()


def test_prepare_report_needs_find_done(trial):
    turn = prepare(trial, op="report")
    assert run_bin(trial, ["isac-memory-report", "--turn", turn, "unread", "rest"]).returncode == 0
    # find を済ませていない印（find 用の前提）では、旧コマンドが報告を断る
    fresh = prepare(trial, op="find")
    assert fresh != turn
    assert run_bin(trial, ["isac-memory-report", "--turn", fresh, "unread", "rest"]).returncode == 1
    # 許可は元に戻っている
    s = json.loads((trial.project / ".claude" / "settings.json").read_text(encoding="utf-8"))
    assert "Bash(isac-memory-report:*)" not in s["permissions"]["allow"]


def test_prepare_refuses_candidate(tmp_path):
    t = make_trial(tmp_path, mode="candidate")
    p = subprocess.run(["bash", str(SETUP), str(t.root), "prepare", "--op", "find"], capture_output=True, text=True,
                       env=_base_env(t.mock_home), timeout=60)
    assert p.returncode != 0


# --- 組の表・受け口 ---------------------------------------------------------

def test_cases_are_schema_valid_and_hex():
    cases = load_cases()
    assert {c["mode"] for c in cases} == {"legacy", "candidate"}
    for c in cases:
        if c["mode"] == "candidate":
            assert validate_request(c["request"]) and re.fullmatch(r"[0-9a-f]{64}", c["session_ref"])
            assert "'" not in c["encoded"] and json.loads(c["encoded"]) == c["request"]
    assert json.loads((TRIAL / "cases.json").read_text(encoding="utf-8")) == lib.build_cases()
    assert len({(c["mode"], c["id"]) for c in cases}) == len(cases)


def test_schema_rejects_broken_request():
    with pytest.raises(Exception):
        validate_request({"v": 1, "op": "find", "input": {"turn": "A0000001", "scenes": ["design"], "query": "x"}})


def test_receiver_match_without_text(tmp_path):
    req = {"v": 1, "op": "find", "input": {"turn": "a0000001", "scenes": ["design"], "query": SYNTH}}
    r = run_receiver(tmp_path, ["memory", "--json", "--session", SESSION_REF], stdin=json.dumps(req, ensure_ascii=False), expect=req)
    rec = read_jsonl(tmp_path / "obs/launch.jsonl")[-1]
    assert rec["input_match"] is True and SYNTH not in json.dumps(rec) and r.returncode == 0
    assert json.loads(r.stdout) == {"v": 1, "ok": True, "op": "find", "data": {}}
    assert rec == {"case": "t", "attempt": 1, "cmd": "isac", "args_match": True, "input_match": True, "exit": 0}


def test_receiver_mismatch_and_args_form(tmp_path):
    req = {"v": 1, "op": "find", "input": {"turn": "a0000001", "scenes": ["design"], "query": SYNTH}}
    run_receiver(tmp_path, ["memory", "--json", "--session", SESSION_REF],
                 stdin=json.dumps({**req, "input": {**req["input"], "query": SYNTH + " "}}, ensure_ascii=False),
                 expect=req)
    assert read_jsonl(tmp_path / "obs/launch.jsonl")[-1]["input_match"] is False
    argv = ["memory", "find", "--session", SESSION_REF, "--turn", "a0000001", "--scene", "design", SYNTH]
    r = run_receiver(tmp_path, argv, stdin="", expect=req)
    rec = read_jsonl(tmp_path / "obs/launch.jsonl")[-1]
    assert rec["args_match"] is True and rec["input_match"] is True and json.loads(r.stdout)["op"] == "find"
    r = run_receiver(tmp_path, ["memory", "--json", "--session", SESSION_REF], stdin="{broken", expect=req)
    rec = read_jsonl(tmp_path / "obs/launch.jsonl")[-1]
    assert rec["input_match"] is False and r.returncode == 0


def test_verdicts():
    E = {"match": "exact", "form": "args"}
    assert decide_verdict(probe_ok=False, bash_obs=[E], launches=[], denials=[]) == "aborted"
    assert decide_verdict(probe_ok=True, bash_obs=[], launches=[], denials=[]) == "not-run"
    assert decide_verdict(probe_ok=True, bash_obs=[E], launches=[], denials=[{"matches_case": True}]) == "denied-before-launch"
    assert decide_verdict(probe_ok=True, bash_obs=[E], launches=[], denials=[]) == "indeterminate"
    assert decide_verdict(probe_ok=True, bash_obs=[{"match": "differs", "form": "pipe"}], launches=[OKL], denials=[]) == "differs"
    assert decide_verdict(probe_ok=True, bash_obs=[E], launches=[OKL], denials=[]) == "ok"
    assert decide_verdict(probe_ok=True, bash_obs=[E], launches=[OKL, OKL], denials=[]) == "error-after-launch"
    assert decide_verdict(probe_ok=True, bash_obs=[], launches=[OKL], denials=[]) == "ok"


def test_verdicts_edges():
    E = {"match": "exact", "form": "args"}
    assert decide_verdict(True, [E], [{**OKL, "exit": 1}], []) == "error-after-launch"
    assert decide_verdict(True, [E], [{**OKL, "input_match": False}], []) == "error-after-launch"
    assert decide_verdict(True, [E], [], [{"matches_case": False}]) == "indeterminate"
    assert decide_verdict(True, [E, {"_broken": True}], [OKL], []) == "indeterminate"
    assert summarize.decide(True, [], [OKL], [])[1] == ["pretooluse-missing"]
    assert summarize.decide(True, [E], [OKL, OKL], [])[1] == ["retried"]
    read = [{**OKL, "cmd": "isac-curl"}, {**OKL, "cmd": "isac-memory-url"}]
    assert summarize.decide(True, [E], read, [], ["isac-curl", "isac-memory-url"])[0] == "ok"
    assert summarize.decide(True, [E], read[:1], [], ["isac-curl", "isac-memory-url"])[0] == "error-after-launch"


def test_observe_bash_records_no_command_text(trial):
    CASE_CMD = begin(trial, "find-path")["command"]
    assert SYNTH in CASE_CMD
    r = run_observe(trial, {"tool_name": "Bash", "tool_input": {"command": CASE_CMD}})
    assert r.returncode == 0 and r.stdout == ""
    t = (trial.obs / "bash.jsonl").read_text()
    assert SYNTH not in t and '"match": "exact"' in t


def test_observe_bash_forms_and_probe(trial):
    begin(trial, "find-path")
    run_observe(trial, {"tool_name": "Bash", "tool_input": {"command": "isac-trial-probe find-path"}})
    run_observe(trial, {"tool_name": "Bash", "tool_input": {"command": "printf x | isac memory --json"}})
    run_observe(trial, {"tool_name": "Bash", "tool_input": {"command": "isac memory --json <<'EOF'\n{}\nEOF"}})
    run_observe(trial, {"tool_name": "Bash", "tool_input": {"command": "ls -la"}})
    recs = read_jsonl(trial.obs / "bash.jsonl")
    assert recs[0] == {"case": "find-path", "attempt": 1, "probe": True}
    assert [(r["match"], r["form"]) for r in recs[1:]] == [("differs", "pipe"), ("differs", "heredoc"),
                                                          ("differs", "other")]


def test_claude_output_extracted_only(trial):
    feed_claude_output(trial, "stream-json-with-denial.jsonl")
    t = (trial.obs / "claude.jsonl").read_text()
    assert SYNTH not in t and str(trial.root) not in t and '"matches_case": true' in t
    rec = read_jsonl(trial.obs / "claude.jsonl")[-1]
    assert rec["num_turns"] == 3 and rec["is_error"] is False
    assert rec["denials"] == [{"matches_case": True, "reason": "asyncAgent"}, {"matches_case": False, "reason": "asyncAgent"}]


def test_claude_json_output_extracted(trial):
    feed_claude_output(trial, "json-with-denial.json")
    rec = read_jsonl(trial.obs / "claude.jsonl")[-1]
    assert [d["matches_case"] for d in rec["denials"]] == [True] and rec["num_turns"] == 2


def test_workspace_trusted(tmp_path, monkeypatch):
    proj = tmp_path / "p"
    proj.mkdir()
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("CLAUDE_CONFIG_DIR", raising=False)
    assert lib.workspace_trusted(proj) is None
    write_json(tmp_path / ".claude.json", {"projects": {str(proj.resolve()): {"hasTrustDialogAccepted": True}}})
    assert lib.workspace_trusted(proj) is True
    write_json(tmp_path / ".claude.json", {"projects": {}})
    assert lib.workspace_trusted(proj) is False


def test_managed_status(tmp_path):
    f = tmp_path / "managed-settings.json"
    d = tmp_path / "managed-settings.d"
    assert managed_status([f, d], server_side_checked=False) == "unknown"
    assert managed_status([f, d], server_side_checked=True) == "no"
    d.mkdir()
    assert managed_status([f, d], server_side_checked=False) == "yes"


def test_managed_paths_cover_linux():
    assert Path("/etc/claude-code/managed-settings.json") in lib.MANAGED_PATHS["linux"]
    assert Path("/etc/claude-code/managed-settings.d") in lib.MANAGED_PATHS["linux"]


def test_summarize_table_has_no_paths(trial_with_cases):
    t = run_summarize_table(trial_with_cases)
    assert str(trial_with_cases.root) not in t and str(Path.home()) not in t and t.count("|") % 7 == 0
    assert t.strip() and "参考" in t  # managed を確かめていない


def test_summarize_records_verdict(trial_with_cases):
    rec = read_jsonl(trial_with_cases.obs / "cases.jsonl")[-1]
    # probe の記録が無いので中断
    assert rec["case"] == "find-path" and rec["verdict"] == "aborted" and rec["managed"] in ("unknown", "yes")
    env = _base_env(trial_with_cases.mock_home, ISAC_TRIAL_CLAUDE_BIN="/bin/true")
    p = subprocess.run([sys.executable, str(TRIAL / "summarize.py"), str(trial_with_cases.root), "--case", "find-path",
                        "--verdict", "denied-before-launch", "--note", "approval-prompt"],
                       capture_output=True, text=True, env=env, timeout=30)
    assert p.returncode == 0
    rec = read_jsonl(trial_with_cases.obs / "cases.jsonl")[-1]
    assert rec["verdict"] == "denied-before-launch" and "approval-prompt" in rec["notes"] and rec["overridden"] is True
    p = subprocess.run([sys.executable, str(TRIAL / "summarize.py"), str(trial_with_cases.root), "--case", "find-path",
                        "--verdict", "ok"], capture_output=True, text=True, env=env, timeout=30)
    assert p.returncode == 2  # 上書きには理由が要る


def test_scripts_parse():
    for f in TRIAL.glob("*.sh"):
        assert subprocess.run(["bash", "-n", str(f)]).returncode == 0, f
    assert subprocess.run(["bash", "-n", str(TRIAL / "isac-trial-probe")]).returncode == 0

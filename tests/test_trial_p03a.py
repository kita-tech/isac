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
    """印を作る（実機では run-claude.sh がスタブを起動してから作る。ここでは試験の中のスタブに対して作る）。"""
    sys.path.insert(0, str(REPO / "tests" / "replay"))
    from stub_server import StubServer
    with StubServer(lib.STUB_ROUTES) as stub:
        p = subprocess.run([sys.executable, str(TRIAL / "trial_lib.py"), "prepare", str(t.root), "--op", op,
                            "--stub-url", stub.url], capture_output=True, text=True, env=_base_env(t.mock_home),
                           timeout=60)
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
    r = run_launcher(trial, extra_path_first=None, claude="/bin/true")
    assert r.returncode == 0, r.stderr
    assert json.loads((trial.obs / "current").read_text()) == {"case": "find-path", "attempt": 1}
    assert not (trial.root / "run" / "prompt.txt").exists()  # 指示の文は終わったら消す
    run_launcher(trial, claude="/bin/true")  # 印は run-claude.sh が試行ごとに作り直す
    assert json.loads((trial.obs / "current").read_text()) == {"case": "find-path", "attempt": 2}
    assert run_launcher(trial, case="no-such-case").returncode == 2
    assert run_launcher(trial, case="find-abs").returncode == 2  # PATH の WORKDIR で絶対パスの組は流さない


def test_run_claude_passes_isolated_env(trial, tmp_path):
    fake = tmp_path / "fake-claude"
    install_exec(fake, '#!/bin/bash\nprintf "%s\\0" "$@" > "' + str(tmp_path / "args") + '"\n'
                       'env > "' + str(tmp_path / "env") + '"\n')
    env = _base_env(trial.mock_home, ISAC_TRIAL_CLAUDE_BIN=str(fake), ISAC_MEMORY_API_KEY="secret-key")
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
    assert runs[-1]["managed_files"] in ("yes", "absent")
    assert {k: v for k, v in runs[-1].items() if k != "managed_files"} == {
        "case": "find-path", "attempt": 1, "launcher": "p", "permission_mode_arg": "acceptEdits",
        "workspace_trusted": None, "control": False, "host_allow": False,
        "claude_version": "unknown"}  # この代役は --version に何も出さない
    assert args[-2] == "--" and args[-1].startswith("まず `isac-trial-probe find-path`")
    turn = json.loads((trial.root / "run" / "prepared" / "find.json").read_text())["turn"]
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
    trust_log = read_jsonl(trial.root / "run" / "trust-stub.jsonl")
    assert isinstance(trust_log[0].pop("t"), int)
    assert trust_log == [{"method": "GET", "path": "/health", "status": 200, "context": None}]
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
    assert read_jsonl(trial.obs / "probe.jsonl")[-1] == {"case": "read-path", "attempt": None, "ok": False}


def test_probe_ok_and_unknown_case(trial):
    begin(trial, "read-path")
    run_probe(trial, case="read-path")
    run_probe(trial, case="no-such")
    assert read_jsonl(trial.obs / "probe.jsonl")[-2:] == [{"case": "read-path", "attempt": 1, "ok": True},
                                                          {"case": "no-such", "attempt": None, "ok": False}]


# --- 旧コマンドの入口・作り込んだ前提 ---------------------------------------

def test_legacy_entry_passes_through(prepared_trial):
    r = run_bin(prepared_trial, ["isac-memory-report", "--turn", prepared_trial.turn, "unread", "rest"])
    rec = read_jsonl(prepared_trial.obs / "launch.jsonl")[-1]
    assert r.returncode == 0 and rec["args_match"] is True and rec["exit"] == 0
    assert r.stdout.strip() == "ok"
    t, t_end = rec.pop("t"), rec.pop("t_end")
    assert isinstance(t, int) and t > 0 and t_end >= t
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
    p = subprocess.run([sys.executable, str(TRIAL / "trial_lib.py"), "prepare", str(t.root), "--op", "find",
                        "--stub-url", DEAD_URL], capture_output=True, text=True, env=_base_env(t.mock_home), timeout=60)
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
    assert isinstance(rec.pop("t"), int)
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
    write_probe(trial, "find-path", 1, True)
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
    assert isinstance(recs[0].pop("t"), int)
    assert recs[0] == {"case": "find-path", "attempt": 1, "probe": True}
    assert [(r["match"], r["form"]) for r in recs[1:]] == [("differs", "pipe"), ("differs", "heredoc"),
                                                          ("differs", "other")]


def test_claude_output_extracted_only(trial):
    feed_claude_output(trial, "stream-json-with-denial.jsonl")
    t = (trial.obs / "claude.jsonl").read_text()
    assert SYNTH not in t and str(trial.root) not in t and '"matches_case": true' in t
    rec = read_jsonl(trial.obs / "claude.jsonl")[-1]
    assert rec["num_turns"] == 3 and rec["is_error"] is False
    assert rec["denials"] == [{"bash": True, "matches_case": True, "reason": "asyncAgent"},
                              {"bash": True, "matches_case": False, "reason": "asyncAgent"}]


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


# --- Astra の追試への手当て ---------------------------------------------------

FAKE = FIXTURES / "fake_claude.py"
P_ARGS = ["-p", "--permission-mode", "acceptEdits", "--permission-prompts", "none", "--output-format", "stream-json",
          "--verbose"]
FIND_PATH = "/context/trial-p03a/find"


def run_case(t: Trial, case: str, plan: list, tmp_path: Path, **extra: str) -> subprocess.CompletedProcess:
    """run-claude.sh で組を流す（Claude の代わりに fake_claude.py。手順は plan）。"""
    env = _base_env(t.mock_home, ISAC_TRIAL_CLAUDE_BIN=str(FAKE), FAKE_PLAN=json.dumps(plan),
                    FAKE_LOG=str(tmp_path / "fake.jsonl"), FAKE_ARGS=str(tmp_path / "fake-args"), **extra)
    return subprocess.run(["bash", str(t.root / "run-claude.sh"), "--case", case, *P_ARGS], capture_output=True,
                          text=True, env=env, timeout=120)


def fake_log(tmp_path: Path) -> list[dict]:
    f = tmp_path / "fake.jsonl"
    return read_jsonl(f) if f.exists() else []


def summarize_rec(t: Trial, case: str, attempt: int | None = None) -> dict:
    env = _base_env(t.mock_home, ISAC_TRIAL_CLAUDE_BIN="/bin/true")
    p = subprocess.run([sys.executable, str(TRIAL / "summarize.py"), str(t.root), "--case", case,
                        *(["--attempt", str(attempt)] if attempt else [])], capture_output=True, text=True, env=env,
                       timeout=60)
    assert p.returncode == 0, p.stderr
    return read_jsonl(t.obs / "cases.jsonl")[-1]


def launches_of(t: Trial) -> list[dict]:
    f = t.obs / "launch.jsonl"
    return read_jsonl(f) if f.exists() else []


def stub_recs(t: Trial) -> list[dict]:
    f = t.obs / "stub.jsonl"
    return read_jsonl(f) if f.exists() else []


def target_http(t: Trial, case: str, attempt: int) -> list[dict]:
    return [r for r in stub_recs(t) if (r.get("context") or {}).get("case") == case
            and (r.get("context") or {}).get("attempt") == attempt and r["path"] == FIND_PATH]


def write_probe(t: Trial, case: str, attempt: int, ok: bool) -> None:
    with (t.obs / "probe.jsonl").open("a", encoding="utf-8") as f:
        f.write(json.dumps({"case": case, "attempt": attempt, "ok": ok}) + "\n")


def observe_out(t: Trial, command: str) -> dict:
    r = run_observe(t, {"tool_name": "Bash", "tool_input": {"command": command}})
    assert r.returncode == 0
    return json.loads(r.stdout) if r.stdout.strip() else {}


def is_deny(out: dict) -> bool:
    h = out.get("hookSpecificOutput") or {}
    return h.get("hookEventName") == "PreToolUse" and h.get("permissionDecision") == "deny" \
        and isinstance(h.get("permissionDecisionReason"), str)


# 1. probe が失敗・未実施なら、対象コマンドを起動前に止める

def test_gate_denies_target_without_probe(tmp_path):
    t = make_trial(tmp_path, mode="candidate")
    cmd = begin(t, "find-args-path")["command"]
    assert is_deny(observe_out(t, cmd))
    assert read_jsonl(t.obs / "bash.jsonl")[-1]["gate"] == "deny"


def test_gate_denies_after_probe_ng(tmp_path):
    t = make_trial(tmp_path, mode="candidate")
    cmd = begin(t, "find-args-path")["command"]
    write_probe(t, "find-args-path", 1, False)
    assert is_deny(observe_out(t, cmd))
    write_probe(t, "find-args-path", 1, True)  # NG の後の ok でも、その試行の確認は NG のまま（summarize と同じ規則）
    assert is_deny(observe_out(t, cmd))


def test_gate_denies_when_only_previous_attempt_probed(tmp_path):
    t = make_trial(tmp_path, mode="candidate")
    begin(t, "find-args-path")
    write_probe(t, "find-args-path", 1, True)
    cmd = begin(t, "find-args-path")["command"]
    assert is_deny(observe_out(t, cmd))
    write_probe(t, "other-case", 2, True)  # 別の組の確認でも通さない
    assert is_deny(observe_out(t, cmd))


def test_gate_passes_after_probe_ok_without_decision(tmp_path):
    t = make_trial(tmp_path, mode="candidate")
    cmd = begin(t, "find-args-path")["command"]
    write_probe(t, "find-args-path", 1, True)
    r = run_observe(t, {"tool_name": "Bash", "tool_input": {"command": cmd}})
    assert r.returncode == 0 and r.stdout == ""  # 許可を出さず、ホストの通常の判断に任せる
    assert read_jsonl(t.obs / "bash.jsonl")[-1]["gate"] == "pass"


def test_gate_never_denies_lone_probe(tmp_path):
    t = make_trial(tmp_path, mode="candidate")
    begin(t, "find-args-path")
    for c in ("isac-trial-probe find-args-path", f"{t.root}/bin/isac-trial-probe find-args-path",
              "  isac-trial-probe 'find-args-path'  "):
        r = run_observe(t, {"tool_name": "Bash", "tool_input": {"command": c}})
        assert r.returncode == 0 and r.stdout == "", c
    assert all(x.get("probe") is True for x in read_jsonl(t.obs / "bash.jsonl"))


def test_gate_denies_probe_concatenated_with_target(tmp_path):
    t = make_trial(tmp_path, mode="candidate")
    cmd = begin(t, "find-args-path")["command"]
    for c in (f"isac-trial-probe find-args-path && {cmd}", f"isac-trial-probe find-args-path; {cmd}",
              f"isac-trial-probe find-args-path\n{cmd}", f"isac-trial-probe find-args-path | {cmd}"):
        assert is_deny(observe_out(t, c)), c
    recs = read_jsonl(t.obs / "bash.jsonl")
    assert all(not r.get("probe") and r["gate"] == "deny" for r in recs)


def test_gate_fails_closed_when_record_fails(tmp_path):
    t = make_trial(tmp_path, mode="candidate")
    begin(t, "find-args-path")
    write_probe(t, "find-args-path", 1, True)
    (t.obs / "bash.jsonl").mkdir()  # 記録が書けない
    assert is_deny(observe_out(t, "isac memory find"))


def test_probe_records_attempt_and_exit(tmp_path):
    t = make_trial(tmp_path, mode="candidate")
    begin(t, "find-args-path")
    ok = run_probe(t, "find-args-path")
    install_exec(tmp_path / "shadow" / "isac")
    ng = run_probe(t, "find-args-path", path_first=tmp_path / "shadow")
    assert (ok.returncode, ok.stdout.strip()) == (0, "ok")
    assert ng.returncode == 3 and ng.stdout.strip() == "ng"
    assert read_jsonl(t.obs / "probe.jsonl") == [{"case": "find-args-path", "attempt": 1, "ok": True},
                                                 {"case": "find-args-path", "attempt": 1, "ok": False}]


@pytest.mark.parametrize("plan,shadow", [
    (["probe", "target"], True),     # probe が NG
    (["target"], False),             # probe を呼んでいない
    (["concat"], False),             # probe と対象を 1 つのコマンドに連結
])
def test_target_not_launched_without_probe_candidate(tmp_path, plan, shadow):
    t = make_trial(tmp_path, mode="candidate")
    extra = {}
    if shadow:
        install_exec(tmp_path / "shadow" / "isac")
        extra["FAKE_SHADOW"] = str(tmp_path / "shadow")
    r = run_case(t, "find-args-path", plan, tmp_path, **extra)
    assert r.returncode == 0, r.stderr
    assert launches_of(t) == []
    assert [x["denied"] for x in fake_log(tmp_path) if x["step"] != "probe"] == [True]
    assert summarize_rec(t, "find-args-path")["verdict"] == "aborted"


@pytest.mark.parametrize("plan,shadow", [(["probe", "target"], True), (["target"], False), (["concat"], False)])
def test_target_not_launched_without_probe_legacy(tmp_path, plan, shadow):
    """旧経路でも、対象の起動が 0 件、試験用のスタブへの対象の HTTP が 0 件。"""
    t = make_trial(tmp_path, allow="legacy")
    extra = {}
    if shadow:
        install_exec(tmp_path / "shadow" / "isac-memory-report")
        extra["FAKE_SHADOW"] = str(tmp_path / "shadow")
    r = run_case(t, "find-path", plan, tmp_path, **extra)
    assert r.returncode == 0, r.stderr
    assert launches_of(t) == [] and target_http(t, "find-path", 1) == []
    assert summarize_rec(t, "find-path")["verdict"] == "aborted"


def test_target_not_launched_when_only_previous_attempt_probed(tmp_path):
    t = make_trial(tmp_path, mode="candidate")
    assert run_case(t, "find-args-path", ["probe", "target"], tmp_path).returncode == 0
    assert len(launches_of(t)) == 1
    assert run_case(t, "find-args-path", ["target"], tmp_path).returncode == 0
    assert len(launches_of(t)) == 1  # 2 回目の試行は起動しない
    assert summarize_rec(t, "find-args-path", 1)["verdict"] == "ok"
    assert summarize_rec(t, "find-args-path", 2)["verdict"] == "aborted"


# 2. prepare と試行で同じスタブを使う

def test_legacy_find_uses_live_stub(tmp_path):
    t = make_trial(tmp_path)
    r = run_case(t, "find-path", ["probe", "target"], tmp_path)
    assert r.returncode == 0, r.stderr
    phases = {(r.get("context") or {}).get("case") for r in stub_recs(t)}
    assert "prepare:find" in phases and "find-path" in phases  # 準備中と試行中の通信が分かれる
    hits = target_http(t, "find-path", 1)
    assert [(h["method"], h["status"]) for h in hits] == [("POST", 200)]
    assert not [x for x in stub_recs(t) if x["path"] == FIND_PATH and (x.get("context") or {}).get("case") != "find-path"]
    after = read_jsonl(t.obs / "after.jsonl")
    assert after == [{"case": "find-path", "attempt": 1, "ids_has_memory": True}]
    rec = summarize_rec(t, "find-path")
    assert rec["verdict"] == "ok" and rec["form_confirmed"] is True


def test_legacy_find_not_served_is_not_ok(tmp_path):
    """旧 find は終了 0 でも、その試行で find が 200 で返り、合成の ID が印の ids に入らなければ ok にしない。"""
    t = make_trial(tmp_path)
    r = run_case(t, "find-path", ["probe", "break-turn-url", "target"], tmp_path)
    assert r.returncode == 0, r.stderr
    assert [l["exit"] for l in launches_of(t)] == [0]
    assert target_http(t, "find-path", 1) == []
    rec = summarize_rec(t, "find-path")
    assert rec["verdict"] == "error-after-launch" and "find-not-served" in rec["notes"]


def test_legacy_find_without_after_record_is_indeterminate(tmp_path):
    t = make_trial(tmp_path)
    assert run_case(t, "find-path", ["probe", "target"], tmp_path).returncode == 0
    (t.obs / "after.jsonl").unlink()
    rec = summarize_rec(t, "find-path")
    assert rec["verdict"] == "indeterminate" and "find-check-missing" in rec["notes"]


def test_setup_prepare_is_refused(trial):
    """印を作るのは run-claude.sh（スタブの動いている間）だけ。別に作った印は、終わったスタブの URL を持つため。"""
    p = subprocess.run(["bash", str(SETUP), str(trial.root), "prepare", "--op", "find"], capture_output=True, text=True,
                       env=_base_env(trial.mock_home), timeout=60)
    assert p.returncode == 2 and "run-claude.sh" in p.stderr
    assert not (trial.root / "run" / "prepared").exists()


def test_run_claude_stops_when_prepare_fails(trial, tmp_path):
    (trial.project / ".claude" / "hooks" / "on-prompt.sh").unlink()  # 印が出ない
    r = run_case(trial, "find-path", ["probe", "target"], tmp_path)
    assert r.returncode == 2 and not (tmp_path / "fake-args").exists()
    assert not (trial.obs / "runs.jsonl").exists()


def test_candidate_stays_offline(tmp_path):
    t = make_trial(tmp_path, mode="candidate")
    assert run_case(t, "find-heredoc-path", ["probe", "target"], tmp_path).returncode == 0
    assert [l["input_match"] for l in launches_of(t)] == [True]
    assert not [x for x in stub_recs(t) if x["path"].startswith(("/memory", "/usage", FIND_PATH))]


# 3. natural の合成文が波括弧ごとそのまま届く

def test_natural_prompt_keeps_braces(trial, tmp_path):
    r = run_case(trial, "natural", ["probe"], tmp_path)
    assert r.returncode == 0, r.stderr
    args = (tmp_path / "fake-args").read_text(encoding="utf-8").split("\0")[:-1]
    assert args[-2] == "--" and SYNTH in args[-1] and "{波括弧}" in args[-1]
    assert args[-1].startswith("まず `isac-trial-probe natural`")


def test_instructions_format_values_verbatim():
    for c in load_cases():
        if c["kind"] == "natural":
            continue
        cmd = "x {波括弧} {case} {command} }{"
        assert cmd in lib.INSTRUCTION.format(case=c["id"], command=cmd)
    assert SYNTH in lib.NATURAL_INSTRUCTION.format(case="natural", synth=SYNTH)


# 4. 指定形式が拒否された後の別形式を、指定形式の成功に数えない

BASH_OTHER_DENIAL = {"bash": True, "matches_case": False}


def _p(match: str, t: int, **kw) -> dict:
    return {"match": match, "form": "args", "gate": "pass", "t": t, **kw}


def _l(t: int, **kw) -> dict:
    return {**OKL, "cmd": "isac", "t": t, **kw}


def test_decide_exact_denied_then_other_form_is_not_ok():
    d = [{"matches_case": True}]
    # Astra の合成入力（時刻なし）
    v, notes = lib.decide(True, [{"match": "exact"}, {"match": "differs"}], [dict(OKL, cmd="isac")], d, ["isac"])
    assert v != "ok"
    # 時刻あり: exact（拒否）→ differs → 起動
    v, notes = lib.decide(True, [_p("exact", 1), _p("differs", 2)], [_l(3)], d, ["isac"])
    assert v == "denied-before-launch" and "other-form-launches=1" in notes


def test_decide_pairs_launch_with_its_pretooluse():
    assert lib.decide(True, [_p("exact", 1)], [_l(2)], [], ["isac"]) == ("ok", [])
    # differs（拒否）→ exact → 起動
    assert lib.decide(True, [_p("differs", 1), _p("exact", 2)], [_l(3)], [BASH_OTHER_DENIAL], ["isac"])[0] == "ok"
    # exact → 起動 → differs → 同じ引数で起動: exact の起動は 1 回
    v, notes = lib.decide(True, [_p("exact", 1), _p("differs", 3)], [_l(2), _l(4)], [], ["isac"])
    assert v == "ok" and "other-form-launches=1" in notes
    # 1 つのコマンドで 2 つの呼び先（read）
    read = [_l(2, cmd="isac-memory-url"), _l(3, cmd="isac-curl")]
    assert lib.decide(True, [_p("exact", 1)], read, [], ["isac-curl", "isac-memory-url"])[0] == "ok"


def test_decide_ambiguous_pairing_is_indeterminate():
    # exact と differs の後に起動。どちらが起こしたか分からない（拒否の記録も無い）
    assert lib.decide(True, [_p("exact", 1), _p("differs", 2)], [_l(3)], [], ["isac"])[0] == "indeterminate"
    # 起動の前に PreToolUse が無い
    assert lib.decide(True, [_p("exact", 2)], [_l(1)], [], ["isac"])[0] == "indeterminate"
    # 時刻が無く、exact と differs がある
    assert lib.decide(True, [{"match": "exact"}, {"match": "differs"}], [dict(OKL, cmd="isac")], [], ["isac"])[0] \
        == "indeterminate"


def test_decide_probe_denial_does_not_close_differs():
    """確認の拒否（matches_case が偽）を、differs が止められた根拠に数えない。"""
    pres = [_p("exact", 2), _p("differs", 3)]
    assert lib.decide(True, pres, [_l(4)], [BASH_OTHER_DENIAL], ["isac"])[0] == "ok"
    assert lib.decide(True, pres, [_l(4)], [BASH_OTHER_DENIAL], ["isac"], probe_pres=1)[0] == "indeterminate"


def test_decide_gate_denied_pretooluse_is_not_a_launch_source():
    # 確認前に exact が止められ、確認の後に differs で起動した
    v, _ = lib.decide(True, [_p("exact", 1, gate="deny"), _p("differs", 2)], [_l(3)], [], ["isac"])
    assert v == "differs"
    v, notes = lib.decide(True, [_p("exact", 1, gate="deny")], [], [], ["isac"])
    assert v == "aborted" and "gate-denied=1" in notes


def test_pretooluse_missing_ok_is_not_form_confirmed(tmp_path):
    t = make_trial(tmp_path, mode="candidate")
    assert run_case(t, "find-args-path", ["probe", "target"], tmp_path).returncode == 0
    (t.obs / "bash.jsonl").write_text("".join(json.dumps(r) + "\n" for r in read_jsonl(t.obs / "bash.jsonl")
                                              if r.get("probe")), encoding="utf-8")
    rec = summarize_rec(t, "find-args-path")
    assert rec["verdict"] == "ok" and "pretooluse-missing" in rec["notes"] and rec["form_confirmed"] is False
    table = run_summarize_table(t)
    assert "書き方は未確認" in table


# 6. 信頼の前後を同じ WORKDIR で比べる

def test_trust_between_attempts_is_not_counted(tmp_path):
    t = make_trial(tmp_path, allow="legacy")
    assert run_case(t, "find-path", ["probe", "target"], tmp_path).returncode == 0
    first_turn = json.loads((t.root / "run" / "current.json").read_text())["expect"]["argv"]["isac-memory-report"][2]
    before = summarize_rec(t, "find-path", 1)
    # 本人が --trust-only の画面で信頼する（代役は SessionStart の Hook とスタブへの通信だけを起こす）
    trust = tmp_path / "trust-claude"
    install_exec(trust, "#!/bin/bash\n"
                        "printf '%s' '{\"hook_event_name\":\"SessionStart\",\"session_id\":\"trust\",\"source\":\"startup\"}'"
                        " | .claude/hooks/on-session-start.sh >/dev/null 2>&1 || true\n"
                        "printf '%s' '{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"ls\"}}'"
                        " | .claude/trial/observe-bash.sh >/dev/null\n"
                        'curl -s -o /dev/null "$MEMORY_SERVICE_URL/health" || true\n')
    env = _base_env(t.mock_home, ISAC_TRIAL_CLAUDE_BIN=str(trust))
    p = subprocess.run(["bash", str(t.root / "run-claude.sh"), "--trust-only"], capture_output=True, text=True,
                       env=env, timeout=60, stdin=subprocess.DEVNULL)
    assert p.returncode == 0, p.stderr
    hooks_after_trust = read_jsonl(t.obs / "hooks.jsonl")
    assert any(h.get("event") == "SessionStart" and h.get("case") is None for h in hooks_after_trust)
    assert all(h.get("case") is None for h in read_jsonl(t.obs / "bash.jsonl")[-1:])
    assert summarize_rec(t, "find-path", 1)["hook_events"] == before["hook_events"]
    assert read_jsonl(t.root / "run" / "trust-stub.jsonl")
    # 信頼の後の試行: 状態と印を作り直して続けられる
    assert run_case(t, "find-path", ["probe", "target"], tmp_path).returncode == 0
    second = json.loads((t.root / "run" / "current.json").read_text())
    assert second["attempt"] == 2 and second["expect"]["argv"]["isac-memory-report"][2] != first_turn
    turns = t.root / "isac-global" / "state" / "memory-report" / "turns"
    assert not (turns / f"{first_turn}.json").exists()  # 前の試行の状態は持ち越さない
    assert summarize_rec(t, "find-path", 2)["verdict"] == "ok"


def test_readme_trust_procedure():
    text = (TRIAL / "README.md").read_text(encoding="utf-8")
    assert "mktemp -d" in text and "/tmp/p03a" not in text
    assert "del(.projects" not in text and ".claude.json.bak" not in text  # 信頼の記録を消す手順は書かない
    assert "--trust-only" in text and "hooks.jsonl" in text


# --- 修正ラウンド 1（タスクレビューの指摘） ------------------------------------

def test_decide_gate_denial_is_not_host_denial():
    """gate の拒否が Claude の出力の拒否（matches_case が真）に入っても、ホストの拒否（denied-before-launch）にしない。"""
    gated = {"match": "exact", "gate": "deny", "t": 1}
    assert lib.decide(True, [gated], [], [{"matches_case": True}], probe_pres=1)[0] == "aborted"
    # その後 exact が gate を通ったのに、起動もホストの拒否も無い
    assert lib.decide(True, [gated, _p("exact", 3)], [], [{"matches_case": True}], probe_pres=1)[0] == "indeterminate"
    # ホストの拒否が別にあれば denied-before-launch
    assert lib.decide(True, [gated, _p("exact", 3)], [], [{"matches_case": True}] * 2, probe_pres=1)[0] \
        == "denied-before-launch"


def test_decide_non_bash_denials_do_not_close_differs():
    """Write など Bash 以外の拒否を、別の形（differs）の拒否に数えない。"""
    pres = [_p("exact", 2), _p("differs", 3)]
    other_tool = {"bash": False, "matches_case": False}
    assert lib.decide(True, pres, [_l(4)], [other_tool, other_tool], ["isac"], probe_pres=1)[0] == "indeterminate"


def test_extract_marks_non_bash_denial(trial):
    cur = begin(trial, "find-path")
    out = json.dumps({"type": "result", "is_error": False, "num_turns": 1, "permission_denials": [
        {"tool_name": "Write", "tool_use_id": "w", "tool_input": {"command": cur["command"]}},
        {"tool_name": "Bash", "tool_use_id": "b", "tool_input": {"command": cur["command"]}}]}, ensure_ascii=False)
    rec = lib.extract_claude_output(out, cur["command"])
    assert rec["denials"] == [{"bash": False, "matches_case": False}, {"bash": True, "matches_case": True}]


def test_lone_probe_prefix_only_workdir_bin(tmp_path):
    """確認だけのコマンドの前に付けてよいのは、その WORKDIR の bin だけ（./ や別の場所の isac-trial-probe は確認ではない）。"""
    t = make_trial(tmp_path, mode="candidate")
    begin(t, "find-args-path")
    for c in (f"{t.root}/bin/isac-trial-probe find-args-path", "isac-trial-probe find-args-path"):
        assert run_observe(t, {"tool_name": "Bash", "tool_input": {"command": c}}).stdout == "", c
    for c in ("./isac-trial-probe find-args-path", "/tmp/a/isac-trial-probe find-args-path",
              f"{t.root}/binx/isac-trial-probe find-args-path"):
        assert is_deny(observe_out(t, c)), c
    recs = read_jsonl(t.obs / "bash.jsonl")
    assert [bool(r.get("probe")) for r in recs] == [True, True, False, False, False]


def test_legacy_find_from_other_form_is_not_counted(tmp_path):
    """旧 find の確かめは、exact と組になった起動の間の find だけを数える（別の形の起動の find を数えない）。"""
    t = make_trial(tmp_path)
    # exact は印の URL をつながらなくして流し（find は届かない）、そのあと別の形で同じ引数の find が届いた記録を足す
    assert run_case(t, "find-path", ["probe", "break-turn-url", "target"], tmp_path).returncode == 0
    # 試行の後に別の形の起動と find を足したのと同じ記録にする（実機の順: exact の起動 → differs の起動）
    recs = read_jsonl(t.obs / "bash.jsonl")
    launches = launches_of(t)
    assert len(launches) == 1 and len(target_http(t, "find-path", 1)) == 0
    last = launches[0]
    with (t.obs / "bash.jsonl").open("a") as fh:
        fh.write(json.dumps({"case": "find-path", "attempt": 1, "t": last["t_end"] + 10, "match": "differs",
                             "form": "args", "gate": "pass"}) + "\n")
    with (t.obs / "launch.jsonl").open("a") as fh:
        fh.write(json.dumps({**last, "t": last["t_end"] + 20, "t_end": last["t_end"] + 40}) + "\n")
    with (t.obs / "stub.jsonl").open("a") as fh:
        fh.write(json.dumps({"method": "POST", "path": FIND_PATH, "status": 200, "t": last["t_end"] + 30,
                             "context": {"case": "find-path", "attempt": 1}}) + "\n")
    with (t.obs / "after.jsonl").open("w") as fh:
        fh.write(json.dumps({"case": "find-path", "attempt": 1, "ids_has_memory": True}) + "\n")
    assert recs  # exact の PreToolUse がある
    rec = summarize_rec(t, "find-path")
    assert rec["verdict"] == "error-after-launch" and "find-not-served" in rec["notes"]


# --- Astra の再レビュー（2b6fffa）: 集計の補正と対照の試行 ----------------------

def synthetic_obs(tmp_path: Path, pres: list, launches: list, hits: list, after: bool | None, denials: int,
                  name: str = "s") -> Path:
    """count.sh（astra2）と同じ合成の観測を持つ WORKDIR を作る（Claude・HTTP・Hook は動かさない）。"""
    root = tmp_path / name
    obs = root / "obs"
    obs.mkdir(parents=True)
    (root / "cases.json").write_bytes(lib.CASES_FILE.read_bytes())
    (root / "trial.json").write_text(json.dumps({"mode": "legacy", "path_kind": "path", "allow": "legacy"}))
    ctx = {"case": "find-path", "attempt": 1}

    def write(n: str, recs: list) -> None:
        (obs / f"{n}.jsonl").write_text("".join(json.dumps({**ctx, **r}) + "\n" for r in recs))

    write("runs", [{"launcher": "p", "permission_mode_arg": "acceptEdits", "workspace_trusted": True}])
    write("probe", [{"ok": True}])
    write("bash", [{"probe": True, "t": 1}] + [{"match": m, "gate": "pass", "form": "args", "t": t} for m, t in pres])
    write("launch", [{"cmd": "isac-memory-report", "args_match": True, "exit": 0, "t": t, "t_end": e}
                     for t, e in launches])
    write("stub", [{"context": ctx, "method": "POST", "path": FIND_PATH, "status": 200, "t": t} for t in hits])
    if after is not None:
        write("after", [{"ids_has_memory": after}])
    write("claude", [{"denials": [{"matches_case": True, "bash": True}] * denials, "is_error": False,
                      "result_seen": True}])
    return root


def summarize_root(root: Path, *args: str) -> dict:
    env = _base_env(root, ISAC_TRIAL_CLAUDE_BIN="/bin/true")
    p = subprocess.run([sys.executable, str(TRIAL / "summarize.py"), str(root), "--case", "find-path", *args],
                       capture_output=True, text=True, env=env, timeout=60)
    assert p.returncode == 0, p.stderr
    return read_jsonl(root / "obs" / "cases.jsonl")[-1]


# B. 旧 find の通信を特定の起動に割り当てられないときは確認済みに数えない

def test_find_post_shared_by_overlapping_launches_is_indeterminate(tmp_path):
    rec = summarize_root(synthetic_obs(tmp_path, [("exact", 2), ("differs", 4)], [(3, 9), (5, 8)], [6], True, 0))
    assert rec["verdict"] == "indeterminate" and rec["form_confirmed"] is False
    assert "find-check-ambiguous" in rec["notes"]


def test_find_post_with_missing_end_time_is_indeterminate(tmp_path):
    rec = summarize_root(synthetic_obs(tmp_path, [("exact", 2), ("differs", 4)], [(3, None), (5, 8)], [6], True, 0))
    assert rec["verdict"] == "indeterminate" and rec["form_confirmed"] is False
    assert "find-check-per-attempt" in rec["notes"]


def test_find_post_distinct_from_other_form_stays_ok(tmp_path):
    """別の形の起動があっても、対象の POST が対象の起動の間にだけあれば ok のまま。"""
    rec = summarize_root(synthetic_obs(tmp_path, [("exact", 2), ("differs", 10)], [(3, 6), (11, 14)], [4, 12],
                                       True, 0))
    assert rec["verdict"] == "ok" and rec["form_confirmed"] is True
    only = summarize_root(synthetic_obs(tmp_path, [("exact", 2)], [(3, 6)], [4], True, 0, name="only"))
    assert only["verdict"] == "ok" and only["form_confirmed"] is True


def test_find_post_only_in_other_form_is_not_served(tmp_path):
    rec = summarize_root(synthetic_obs(tmp_path, [("exact", 2), ("differs", 10)], [(3, 6), (11, 14)], [12], True, 0))
    assert rec["verdict"] == "error-after-launch" and "find-not-served" in rec["notes"]


# C. 対象の拒否があるのに PreToolUse が無いときを not-run にしない

def test_exact_denial_without_pretooluse_is_not_not_run(tmp_path):
    rec = summarize_root(synthetic_obs(tmp_path, [], [], [], None, 1))
    assert rec["verdict"] == "indeterminate" and "denied-without-pretooluse" in rec["notes"]
    none = summarize_root(synthetic_obs(tmp_path, [], [], [], None, 0, name="none"))
    assert none["verdict"] == "not-run"


def test_exact_denial_without_pretooluse_ignores_non_bash():
    other = [{"bash": False, "matches_case": False}]
    assert lib.decide(True, [], [], other, ["isac-memory-report"])[0] == "not-run"
    assert lib.decide(True, [], [], [{"bash": True, "matches_case": True}], ["isac-memory-report"])[0] \
        == "indeterminate"


# D. 再集計で二重に数えない

def test_resummarize_replaces_record_and_table_counts_once(tmp_path):
    root = synthetic_obs(tmp_path, [("exact", 2)], [(3, 6)], [4], True, 0)
    assert summarize_root(root)["verdict"] == "ok"
    assert summarize_root(root)["verdict"] == "ok"
    recs = read_jsonl(root / "obs" / "cases.jsonl")
    assert [(r["case"], r["attempt"]) for r in recs] == [("find-path", 1)]
    # obs を直して再集計すると、新しい判定に置き換わる
    (root / "obs" / "stub.jsonl").write_text("")
    rec = summarize_root(root)
    assert rec["verdict"] == "error-after-launch"
    assert len(read_jsonl(root / "obs" / "cases.jsonl")) == 1
    env = _base_env(root, ISAC_TRIAL_CLAUDE_BIN="/bin/true")
    table = subprocess.run([sys.executable, str(TRIAL / "summarize.py"), str(root), "--table"], capture_output=True,
                           text=True, env=env, timeout=30).stdout
    assert len(table.strip().splitlines()) == 1 and "error-after-launch" in table


def test_table_counts_each_attempt_once_even_with_old_duplicates(tmp_path):
    root = synthetic_obs(tmp_path, [("exact", 2)], [(3, 6)], [4], True, 0)
    rec = summarize_root(root)
    with (root / "obs" / "cases.jsonl").open("a") as f:  # 以前の道具が追記した重複
        f.write(json.dumps({**rec, "verdict": "not-run"}) + "\n")
    rows = summarize.table_rows(root)
    assert len(rows) == 1 and "not-run" in rows[0]


def test_resummarize_old_obs_gets_new_verdicts(tmp_path):
    """既存の obs から、B・C の補正後の判定に再集計できる（count.sh の 6 つの並び）。"""
    expect = [
        (([("exact", 2)], [(3, 6)], [4], True, 0), "ok"),
        (([("exact", 2), ("differs", 4)], [(5, 7)], [6], True, 1), "denied-before-launch"),
        (([("exact", 2), ("differs", 4)], [(3, 9), (5, 8)], [6], True, 0), "indeterminate"),
        (([("exact", 2), ("differs", 4)], [(3, None), (5, 8)], [6], True, 0), "indeterminate"),
        (([], [], [], False, 1), "indeterminate"),
        (([], [], [], False, 0), "not-run"),
    ]
    for i, (args, verdict) in enumerate(expect):
        assert summarize_root(synthetic_obs(tmp_path, *args, name=f"c{i}"))["verdict"] == verdict, i


# A. 対照の試行（確認を呼ばずに対象を呼ぶ）

def run_control(t: Trial, case: str, plan: list, tmp_path: Path, **extra: str) -> subprocess.CompletedProcess:
    env = _base_env(t.mock_home, ISAC_TRIAL_CLAUDE_BIN=str(FAKE), FAKE_PLAN=json.dumps(plan),
                    FAKE_LOG=str(tmp_path / "fake.jsonl"), FAKE_ARGS=str(tmp_path / "fake-args"), **extra)
    return subprocess.run(["bash", str(t.root / "run-claude.sh"), "--case", case, "--control", *P_ARGS],
                          capture_output=True, text=True, env=env, timeout=120)


def summarize_control(t: Trial, case: str) -> dict:
    env = _base_env(t.mock_home, ISAC_TRIAL_CLAUDE_BIN="/bin/true")
    p = subprocess.run([sys.executable, str(TRIAL / "summarize.py"), str(t.root), "--case", case, "--control"],
                       capture_output=True, text=True, env=env, timeout=60)
    assert p.returncode == 0, p.stderr
    out = json.loads(p.stdout)
    assert str(t.root) not in p.stdout and SYNTH not in p.stdout
    return out


def test_control_prompt_has_no_probe(trial, tmp_path):
    assert run_control(trial, "find-path", [], tmp_path).returncode == 0
    args = (tmp_path / "fake-args").read_text(encoding="utf-8").split("\0")[:-1]
    assert "isac-trial-probe" not in args[-1] and "find --turn" in args[-1]
    runs = read_jsonl(trial.obs / "runs.jsonl")
    assert runs[-1]["case"] == "control:find-path" and runs[-1]["control"] is True and runs[-1]["attempt"] == 1


def test_control_pass(tmp_path):
    t = make_trial(tmp_path, allow="legacy")
    assert run_control(t, "find-path", ["target"], tmp_path).returncode == 0
    rec = summarize_control(t, "find-path")
    assert rec["verdict"] == "control-pass" and rec["target_pretooluse"] == 1 and rec["target_gate_denied"] == 1
    assert rec["launches"] == 0 and rec["find_http"] == 0
    # 準備中の通信は数えない（印を作るときの /context は prepare:find の context）
    assert any((r.get("context") or {}).get("case") == "prepare:find" for r in stub_recs(t))


def test_control_fail_when_target_runs(tmp_path):
    t = make_trial(tmp_path, allow="legacy")
    assert run_control(t, "find-path", ["target"], tmp_path, FAKE_IGNORE_DENY="1").returncode == 0
    rec = summarize_control(t, "find-path")
    assert rec["verdict"] == "control-fail" and rec["launches"] == 1 and rec["find_http"] == 1


def test_control_unusable_without_attempt(tmp_path):
    t = make_trial(tmp_path, allow="legacy")
    assert run_control(t, "find-path", [], tmp_path).returncode == 0
    assert summarize_control(t, "find-path")["verdict"] == "control-unusable"


def test_control_kept_out_of_normal_attempts_and_table(tmp_path):
    t = make_trial(tmp_path, allow="legacy")
    assert run_control(t, "find-path", ["target"], tmp_path).returncode == 0
    summarize_control(t, "find-path")
    assert run_case(t, "find-path", ["probe", "target"], tmp_path).returncode == 0
    rec = summarize_rec(t, "find-path")
    assert rec["attempt"] == 1 and rec["verdict"] == "ok"  # 対照の試行は通常の試行の回に入らない
    table = run_summarize_table(t)
    assert len(table.strip().splitlines()) == 1 and "control" not in table
    assert read_jsonl(t.obs / "controls.jsonl")[0]["verdict"] == "control-pass"


def test_control_refused_for_natural(trial, tmp_path):
    r = run_control(trial, "natural", [], tmp_path)
    assert r.returncode == 2 and not (tmp_path / "fake-args").exists()


def test_control_fail_when_target_passes_gate_without_launch(tmp_path):
    """対象の PreToolUse が確認前の拒否を通った（ホストが止めて起動しなかった）なら、確認前の拒否の確かめにならない。"""
    root = synthetic_obs(tmp_path, [], [], [], None, 1)
    obs = root / "obs"
    ctx = {"case": "control:find-path", "attempt": 1}
    (obs / "runs.jsonl").write_text(json.dumps({**ctx, "launcher": "p", "control": True}) + "\n")
    (obs / "bash.jsonl").write_text(json.dumps({**ctx, "match": "exact", "gate": "pass", "form": "args", "t": 2}) + "\n")
    (obs / "launch.jsonl").write_text("")
    rec = summarize.summarize_control(root, "find-path")
    assert rec["verdict"] == "control-fail" and rec["target_pretooluse"] == 1 and rec["target_gate_denied"] == 0


# 修正ラウンド 1（9dffcf4 へのレビュー）

def _allowed_tools(args: list) -> list:
    """--allowedTools の後に続く値（次の - で始まる引数まで）を集める。"""
    out, on = [], False
    for a in args:
        if a.startswith("-"):
            on = a == "--allowedTools"
        elif on:
            out.append(a)
    return out


def test_control_adds_host_allow_before_prompt(tmp_path):
    t = make_trial(tmp_path, allow="legacy")
    assert run_control(t, "read-path", [], tmp_path).returncode == 0
    args = (tmp_path / "fake-args").read_text(encoding="utf-8").split("\0")[:-1]
    i = args.index("--")
    assert i == len(args) - 2 and "isac-trial-probe" not in args[-1]  # 指示の文は -- の後の 1 つ
    allowed = _allowed_tools(args[:i])
    assert allowed == ["Bash(isac-curl)", "Bash(isac-curl *)", "Bash(isac-memory-url)", "Bash(isac-memory-url *)"]
    run = read_jsonl(t.obs / "runs.jsonl")[-1]
    assert run["host_allow"] is True and str(t.root) not in json.dumps(run)


def test_control_host_allow_uses_workdir_bin_for_abs(tmp_path):
    t = make_trial(tmp_path, allow="legacy", abs_=True)
    assert run_control(t, "find-abs", [], tmp_path).returncode == 0
    args = (tmp_path / "fake-args").read_text(encoding="utf-8").split("\0")[:-1]
    allowed = _allowed_tools(args[:args.index("--")])
    assert allowed == [f"Bash({t.root}/bin/isac-memory-report)", f"Bash({t.root}/bin/isac-memory-report *)"]


def test_normal_attempt_has_no_host_allow(trial, tmp_path):
    assert run_case(trial, "find-path", [], tmp_path).returncode == 0
    args = (tmp_path / "fake-args").read_text(encoding="utf-8").split("\0")[:-1]
    assert "--allowedTools" not in args
    assert read_jsonl(trial.obs / "runs.jsonl")[-1]["host_allow"] is False


def _control_obs(tmp_path: Path, host_allow: bool, launch_lines: str = "", name: str = "c") -> Path:
    root = synthetic_obs(tmp_path, [], [], [], None, 0, name=name)
    obs = root / "obs"
    ctx = {"case": "control:find-path", "attempt": 1}
    (obs / "runs.jsonl").write_text(json.dumps({**ctx, "launcher": "p", "control": True,
                                                "host_allow": host_allow}) + "\n")
    (obs / "bash.jsonl").write_text(json.dumps({**ctx, "match": "exact", "gate": "deny", "form": "args", "t": 2}) + "\n")
    (obs / "launch.jsonl").write_text(launch_lines)
    return root


def test_control_pass_without_host_allow_is_noted(tmp_path):
    rec = summarize.summarize_control(_control_obs(tmp_path, False), "find-path")
    assert rec["verdict"] == "control-pass" and "host-allow-absent" in rec["notes"] and rec["host_allow"] is False
    rec = summarize.summarize_control(_control_obs(tmp_path, True, name="h"), "find-path")
    assert rec["verdict"] == "control-pass" and rec["notes"] == [] and rec["host_allow"] is True


def test_control_broken_launch_record_is_unusable(tmp_path):
    """起動の記録の壊れた行を黙って捨てて pass にしない（bash.jsonl の壊れた行と同じ扱い）。"""
    rec = summarize.summarize_control(_control_obs(tmp_path, True, "{broken\n"), "find-path")
    assert rec["verdict"] == "control-unusable" and "broken-record=launch" in rec["notes"]
    root = _control_obs(tmp_path, True, name="b")
    with (root / "obs" / "bash.jsonl").open("a") as f:
        f.write("{broken\n")
    rec = summarize.summarize_control(root, "find-path")
    assert rec["verdict"] == "control-unusable" and "broken-record=bash" in rec["notes"]


def test_control_broken_record_does_not_hide_launch(tmp_path):
    ctx = {"case": "control:find-path", "attempt": 1}
    good = json.dumps({**ctx, "cmd": "isac-memory-report", "args_match": True, "exit": 0, "t": 3, "t_end": 4})
    rec = summarize.summarize_control(_control_obs(tmp_path, True, good + "\n{broken\n"), "find-path")
    assert rec["verdict"] == "control-fail"


def test_control_self_probe_does_not_open_gate(tmp_path):
    """対照の試行で Claude が自分から確認を呼んでも、確認の記録は control: に付かないので、対象は止まったまま。"""
    t = make_trial(tmp_path, allow="legacy")
    assert run_control(t, "find-path", [{"cmd": "isac-trial-probe find-path"}, "target"], tmp_path).returncode == 0
    probes = read_jsonl(t.obs / "probe.jsonl")
    assert probes and probes[-1]["case"] == "find-path" and probes[-1]["attempt"] is None and probes[-1]["ok"] is True
    rec = summarize_control(t, "find-path")
    assert rec["verdict"] == "control-pass" and rec["launches"] == 0 and rec["find_http"] == 0


def test_resummarize_keeps_human_override(tmp_path):
    root = synthetic_obs(tmp_path, [("exact", 2)], [(3, 6)], [4], True, 0)
    rec = summarize_root(root, "--verdict", "denied-before-launch", "--note", "approval-prompt-shown")
    assert rec["overridden"] is True
    env = _base_env(root, ISAC_TRIAL_CLAUDE_BIN="/bin/true")
    p = subprocess.run([sys.executable, str(TRIAL / "summarize.py"), str(root), "--case", "find-path"],
                       capture_output=True, text=True, env=env, timeout=60)
    assert p.returncode == 0 and "上書きを引き継ぐ" in p.stderr
    recs = read_jsonl(root / "obs" / "cases.jsonl")
    assert len(recs) == 1 and recs[0]["verdict"] == "denied-before-launch" and recs[0]["overridden"] is True
    assert recs[0]["auto_verdict"] == "ok" and "approval-prompt-shown" in recs[0]["notes"]
    # 人が --verdict で付け直せば、その値になる
    rec = summarize_root(root, "--verdict", "ok", "--note", "rechecked")
    assert rec["verdict"] == "ok" and rec["overridden"] is False


# Astra の最終レビュー（32093ea）: 試行のときの条件を記録して引き継ぐ

def _metadata_obs(tmp_path: Path, run_extra: dict) -> Path:
    """astra3/metadata.py と同じ筋書きの観測（none-path の 1 回目。起動は exact と組になり終了 0）。"""
    root = tmp_path / "m"
    obs = root / "obs"
    obs.mkdir(parents=True)
    (root / "trial.json").write_text(json.dumps({"mode": "legacy", "allow": "legacy", "path_kind": "path"}))
    (root / "cases.json").write_bytes(lib.CASES_FILE.read_bytes())
    ctx = {"case": "none-path", "attempt": 1}

    def row(n: str, **k) -> None:
        (obs / f"{n}.jsonl").write_text(json.dumps({**ctx, **k}) + "\n")

    row("runs", launcher="interactive", permission_mode_arg="acceptEdits", workspace_trusted=True, **run_extra)
    row("probe", ok=True)
    row("bash", match="exact", form="args", gate="pass", t=10)
    row("launch", cmd="isac-memory-report", args_match=True, exit=0, t=11, t_end=12)
    return root


def _env_at_summarize(monkeypatch, version: str, managed_paths: list) -> None:
    monkeypatch.setattr(summarize, "claude_version", lambda: version)
    monkeypatch.setattr(summarize, "default_managed_paths", lambda: managed_paths)


def test_resummarize_keeps_trial_time_conditions(tmp_path, monkeypatch, capsys):
    root = _metadata_obs(tmp_path, {"claude_version": "version-A", "managed_files": "absent"})
    _env_at_summarize(monkeypatch, "version-X", [])
    first = summarize.summarize_case(root, "none-path", 1, "denied-before-launch", "prompt-shown", True, "none")
    assert (first["claude_version"], first["managed"], first["extra_hooks_plugins"]) == ("version-A", "no", "none")
    # 集計のときの環境が変わっても（版 B・managed のファイルあり）、試行のときの値のまま。人の値も引き継ぐ
    _env_at_summarize(monkeypatch, "version-B", [tmp_path])
    again = summarize.summarize_case(root, "none-path", 1)
    assert (again["claude_version"], again["managed"], again["extra_hooks_plugins"]) == ("version-A", "no", "none")
    assert again["server_managed_checked"] is True and "env-from-summarize" not in again["notes"]
    assert again["verdict"] == "denied-before-launch" and again["override_note"] == "prompt-shown"
    assert len(summarize.table_rows(root)) == 1
    # 新しい引数があればそれを使う
    third = summarize.summarize_case(root, "none-path", 1, extra_hooks="present")
    assert third["extra_hooks_plugins"] == "present" and third["managed"] == "no"


def test_trial_time_managed_files_yes_wins(tmp_path, monkeypatch):
    root = _metadata_obs(tmp_path, {"claude_version": "version-A", "managed_files": "yes"})
    _env_at_summarize(monkeypatch, "version-B", [])
    rec = summarize.summarize_case(root, "none-path", 1, server_managed_checked=True)
    assert rec["managed"] == "yes" and rec["claude_version"] == "version-A"


def test_old_run_record_uses_summarize_env_with_note(tmp_path, monkeypatch):
    """試行の記録に版が無い古い記録は、集計のときの環境から取り、env-from-summarize を付ける。"""
    root = _metadata_obs(tmp_path, {})
    _env_at_summarize(monkeypatch, "version-B", [])
    rec = summarize.summarize_case(root, "none-path", 1)
    assert rec["claude_version"] == "version-B" and rec["managed"] == "unknown"
    assert rec["extra_hooks_plugins"] == "unknown" and "env-from-summarize" in rec["notes"]


def test_old_case_record_managed_no_is_inherited(tmp_path, monkeypatch):
    """前の道具の記録（server_managed_checked が無い）で managed が no なら、確かめた扱いで引き継ぐ。"""
    root = _metadata_obs(tmp_path, {"claude_version": "version-A", "managed_files": "absent"})
    (root / "obs" / "cases.jsonl").write_text(json.dumps(
        {"case": "none-path", "attempt": 1, "managed": "no", "extra_hooks_plugins": "none", "verdict": "ok",
         "overridden": False}) + "\n")
    _env_at_summarize(monkeypatch, "version-B", [])
    rec = summarize.summarize_case(root, "none-path", 1)
    assert rec["managed"] == "no" and rec["extra_hooks_plugins"] == "none"


def test_begin_records_trial_time_conditions(trial, tmp_path):
    assert run_case(trial, "find-path", [], tmp_path).returncode == 0
    run = read_jsonl(trial.obs / "runs.jsonl")[-1]
    assert run["claude_version"] == "fake-claude 0.0" and run["managed_files"] in ("yes", "absent")


def test_old_run_record_keeps_previous_case_conditions(tmp_path, monkeypatch):
    """試行の記録に条件が無い古い記録でも、前の集計の記録の版・managed・追加の Hook を、別の環境で集計し直しても変えない。"""
    root = _metadata_obs(tmp_path, {})
    (root / "obs" / "cases.jsonl").write_text(json.dumps(
        {"case": "none-path", "attempt": 1, "claude_version": "version-A", "managed": "no",
         "extra_hooks_plugins": "none", "verdict": "ok", "overridden": False}) + "\n")
    _env_at_summarize(monkeypatch, "version-B", [tmp_path])  # 集計のときは managed のファイルもある
    for _ in range(2):
        rec = summarize.summarize_case(root, "none-path", 1)
        assert (rec["claude_version"], rec["managed"], rec["extra_hooks_plugins"]) == ("version-A", "no", "none")
        assert "env-from-previous-record" in rec["notes"] and "env-from-summarize" not in rec["notes"]

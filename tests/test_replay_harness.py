"""再生の道具（tests/replay/）の試験。Docker も Memory Service も要らない（スタブだけで動く）。"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

from tests.replay.harness import (  # noqa: E402
    collect_turns,
    RegistrationMismatch,
    expand_turns,
    load_registrations,
    make_sandbox,
    run_cli,
    run_event,
    run_send,
    wait_spawns,
)
from tests.replay.normalize import MappingBroken, Normalizer  # noqa: E402
from tests.replay.stub_server import StubServer  # noqa: E402

# on-auto-summary.sh を有効にする環境変数（ENABLED="${ISAC_AUTO_SUMMARY:-}" が 1・true・yes のとき）
AUTO_SUMMARY_ON = "1"

OK_ROUTES = [
    {"method": "GET", "path_prefix": "/health", "status": 200, "body": {"status": "ok"}},
    {"method": "GET", "path_prefix": "/projects", "status": 200, "body": []},
    {"method": "POST", "path_prefix": "/context/replay/find", "status": 200,
     "body": {"scene": [{"id": "mem1", "headline": "見出し。作るときに要る", "scenes": ["build"]}], "extra": []}},
    {"method": "POST", "path_prefix": "/context/", "status": 200, "body": {}},
]
ECHO_ROUTES = OK_ROUTES + [
    {"method": "POST", "path_prefix": "/usage/report", "status": 200, "echo_turns": "accepted"},
]


class Resp:
    def __init__(self, status: int, data: bytes) -> None:
        self.status, self._data = status, data

    def json(self):
        return json.loads(self._data)


def _call(req: urllib.request.Request) -> Resp:
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return Resp(r.status, r.read())
    except urllib.error.HTTPError as e:
        return Resp(e.code, e.read())


def post(url: str, body: dict) -> Resp:
    return _call(urllib.request.Request(url, json.dumps(body).encode(), {"Content-Type": "application/json"}, method="POST"))


def get(url: str) -> Resp:
    return _call(urllib.request.Request(url))


@pytest.fixture
def repo() -> Path:
    return REPO


@pytest.fixture
def tmp_repo_with_edited_settings(tmp_path: Path) -> Path:
    (tmp_path / "bin").mkdir()
    (tmp_path / ".claude").mkdir()
    shutil.copy2(REPO / "bin" / "isac", tmp_path / "bin" / "isac")
    settings = json.loads((REPO / ".claude" / "settings.json").read_text(encoding="utf-8"))
    settings["hooks"]["Stop"][0]["hooks"][0]["timeout"] = 99
    (tmp_path / ".claude" / "settings.json").write_text(json.dumps(settings), encoding="utf-8")
    return tmp_path


@pytest.fixture
def stub():
    with StubServer(OK_ROUTES) as s:
        yield s


stub_ok = stub


@pytest.fixture
def stub_echo_accepted():
    with StubServer(ECHO_ROUTES) as s:
        yield s


@pytest.fixture
def sandbox(tmp_path: Path, stub):
    return make_sandbox(tmp_path / "sb", REPO, "direct", stub.url)


def children_of(pid: int) -> list[int]:
    """pid の子プロセス（/proc を読む。ps を起動すると、それ自身が子として数えられる）。"""
    out = []
    for stat in Path("/proc").glob("[0-9]*/stat"):
        try:
            ppid = int(stat.read_text().rsplit(")", 1)[1].split()[1])
        except (OSError, ValueError, IndexError):
            continue
        if ppid == pid:
            out.append(int(stat.parent.name))
    return out


def count_spawns(results, needle: str) -> int:
    return sum(1 for r in results for a in r.spawns if needle in " ".join(a))


def worker_side_effects(sb) -> list[str]:
    """ワーカーが動いたときに出来るもの（要約の状態ファイル・/store への要求）。"""
    found = [p.name for p in (sb.global_dir / "state").rglob("*") if "auto-summary" in str(p)] if (sb.global_dir / "state").exists() else []
    s = __import__("tests.replay.stub_server", fromlist=["lookup"]).lookup(sb.stub_url)
    found += [r["path"] for r in (s.requests() if s else []) if r["path"].startswith("/store")]
    return found


def spawn_many_via_shim(sb, n: int, jitter_ms: int) -> None:
    procs = [subprocess.Popen(
        ["bash", "-c", f'sleep 0.0{i % 5}; "{sb.bin_dir}/nohup" python3 worker-{i}.py --event stop']) for i in range(n)]
    for p in procs:
        p.wait()


def leave_pending(sb) -> None:
    (sb.spawn_dir / "x.pending").write_text("")


def finalize_one_turn(sb) -> str:
    """発言 → find（スタブが 1 件返す）→ report → Stop を流して、確定した印を返す。"""
    r = run_event(sb, "UserPromptSubmit", {"session_id": "s1", "prompt": "作業をする"})
    m = re.search(r"この発言の印: ([0-9a-f]{8})", r[0].stdout)
    assert m, r[0].stdout
    turn = m.group(1)
    f = run_cli(sb, ["isac-memory-report", "find", "--turn", turn, "--scene", "build", "作業をする"])
    assert f.exit == 0 and "mem1" in f.stdout, f.stdout + f.stderr
    u = run_cli(sb, ["isac-memory-report", "--turn", turn, "use", "mem1"])
    assert u.exit == 0, u.stderr
    run_event(sb, "Stop", {"session_id": "s1", "stop_hook_active": False})
    assert (sb.global_dir / "state" / "memory-report" / "turns" / f"{turn}.done").exists()
    return turn


def test_registrations_match_settings(repo):
    regs = load_registrations(repo)
    assert [(r.event, r.command, r.args, r.timeout) for r in regs if r.event == "Stop"] == [
        ("Stop", "on-stop-memory-report.sh", [], 5), ("Stop", "on-auto-summary.sh", ["stop"], 5)]


def test_registration_mismatch_detected(tmp_repo_with_edited_settings):
    with pytest.raises(RegistrationMismatch):
        load_registrations(tmp_repo_with_edited_settings)


def test_normalizer_same_turn_same_symbol():
    n = Normalizer()
    n.add_turn("0b8f5c0a")
    assert n.normalize("印: 0b8f5c0a / --turn 0b8f5c0a", {}) == "印: <TURN1> / --turn <TURN1>"


def test_normalizer_two_turns_two_symbols():
    n = Normalizer()
    n.add_turn("0b8f5c0a")
    n.add_turn("b06780e2")
    assert n.normalize(["印: 0b8f5c0a", "印: b06780e2"], {}) == ["印: <TURN1>", "印: <TURN2>"]


def test_normalizer_unknown_hex_and_numbers_untouched():
    n = Normalizer()
    n.add_turn("0b8f5c0a")
    assert n.normalize("use 3f9a1c2e skip 20261214", {}) == "use 3f9a1c2e skip 20261214"


def test_normalizer_session_key_kept_content_replaced():
    n = Normalizer()
    n.add_turn("b06780e2")
    v = {"sessions/0b8f5c0a": "b06780e2\n", "r": "…（印 b06780e2）"}
    assert n.normalize(v, {}) == {"sessions/0b8f5c0a": "<TURN1>\n", "r": "…（印 <TURN1>）"}


def test_collect_turns_from_output_and_state():
    class R:
        stdout = "## 記憶（この発言の印: 0b8f5c0a）"
        state = {"memory-report/turns/b06780e2.json": "{}", "memory-report/sessions/s1": "b06780e2\n"}
    assert collect_turns([R()]) == ["0b8f5c0a", "b06780e2"]


def test_normalizer_mapping_broken():
    n = Normalizer()
    n.bind("<TURN1>", "0b8f5c0a")
    with pytest.raises(MappingBroken):
        n.bind("<TURN1>", "b06780e2")


def test_normalizer_multibyte_untouched():
    s = '設定の "優先順位" と {波括弧}'
    assert Normalizer().normalize(s, {}) == s


def test_normalizer_time_epoch_roots_stub():
    v = {"/tmp/x/home/.isac/a": "2026-12-14T01:02:03Z 1765674123 127.0.0.1:43121"}
    out = Normalizer().normalize(v, {"<HOME>": "/tmp/x/home"})
    assert out == {"<HOME>/.isac/a": "<TIME> <EPOCH> <STUB>"}


def test_expand_turns_in_paths_and_bodies():
    v = {"path": "global:state/memory-report/turns/$TURN.json.lock", "body": {"t": "$TURN_PREV"}}
    assert expand_turns(v, ["0b8f5c0a", "b06780e2"]) == {
        "path": "global:state/memory-report/turns/b06780e2.json.lock", "body": {"t": "0b8f5c0a"}}


def test_stub_records_order_and_body():
    with StubServer([{"method": "POST", "path_prefix": "/context/", "status": 200, "body": {}}]) as s:
        post(s.url + "/context/replay", {"a": 1})
        get(s.url + "/health")
        assert [r["path"] for r in s.requests()] == ["/context/replay", "/health"]
        assert s.requests()[0]["body"] == {"a": 1}
        assert s.requests()[1]["status"] == 404


def test_stub_set_routes_changes_next_response():
    with StubServer([{"method": "POST", "path_prefix": "/context/", "status": 200, "body": {}}]) as s:
        s.set_routes([{"method": "POST", "path_prefix": "/context/", "status": 401, "body": {}}])
        assert post(s.url + "/context/x", {}).status == 401


def test_stub_echo_turns():
    with StubServer([{"method": "POST", "path_prefix": "/usage/report", "status": 200, "echo_turns": "accepted"}]) as s:
        body = post(s.url + "/usage/report", {"turns": [{"turn": "0b8f5c0a"}]}).json()
        assert body == {"results": [{"turn": "0b8f5c0a", "result": "accepted"}]}


def test_stub_standalone_cli(tmp_path):
    routes, log = tmp_path / "r.json", tmp_path / "log.jsonl"
    routes.write_text(json.dumps([{"method": "GET", "path_prefix": "/health", "status": 200, "body": {"ok": 1}}]))
    p = subprocess.Popen([sys.executable, str(REPO / "tests/replay/stub_server.py"), "--port", "0",
                          "--routes", str(routes), "--log", str(log)], stdout=subprocess.PIPE, text=True)
    try:
        url = p.stdout.readline().strip()
        assert url.startswith("http://127.0.0.1:")
        assert get(url + "/health").json() == {"ok": 1}
        assert json.loads(log.read_text().splitlines()[0]) == {"method": "GET", "path": "/health", "status": 200}
    finally:
        p.terminate()
        p.wait(timeout=5)


def test_spawns_recorded_not_executed(sandbox, stub):
    r = run_event(sandbox, "Stop", {"session_id": "s1", "stop_hook_active": False},
                  {"ISAC_AUTO_SUMMARY": AUTO_SUMMARY_ON, "CLAUDE_CODE_ENTRYPOINT": "cli"})
    assert any("auto-summary-worker.py" in " ".join(a) for x in r for a in x.spawns)
    assert not worker_side_effects(sandbox)


def test_parallel_spawns_all_recorded(sandbox):
    spawn_many_via_shim(sandbox, n=5, jitter_ms=50)
    spawns, timed_out = wait_spawns(sandbox)
    assert len(spawns) == 5 and not timed_out


def test_wait_spawns_deadline(sandbox):
    leave_pending(sandbox)
    assert wait_spawns(sandbox, deadline_ms=300)[1] is True


def leftover_in_sessions(sids: list[int]) -> list[int]:
    """起動した子のセッションに残っているプロセス（Hook が & で回した孫は init の子になるので、親子では見えない）。"""
    out = []
    for stat in Path("/proc").glob("[0-9]*/stat"):
        try:
            fields = stat.read_text().rsplit(")", 1)[1].split()
        except (OSError, IndexError):
            continue
        if fields[0] != "Z" and int(fields[3]) in sids:
            out.append(int(stat.parent.name))
    return out


def test_no_leftover_processes(tmp_path):
    with StubServer(OK_ROUTES) as stub:
        sb = make_sandbox(tmp_path, REPO, "direct", stub.url)
        run_event(sb, "SessionStart", {"session_id": "s1", "source": "startup"})
    assert sb.sessions and leftover_in_sessions(sb.sessions) == []


def test_leftover_detector_catches_background_grandchild(tmp_path):
    with StubServer(OK_ROUTES) as stub:
        sb = make_sandbox(tmp_path, REPO, "direct", stub.url)
        hook = sb.project / ".claude/hooks/on-session-start.sh"
        first, rest = hook.read_text().split("\n", 1)
        hook.write_text(first + "\nsleep 5 > /dev/null 2>&1 &\n" + rest)
        try:
            run_event(sb, "SessionStart", {"session_id": "s1", "source": "startup"})
            assert leftover_in_sessions(sb.sessions) != []
        finally:
            for pid in leftover_in_sessions(sb.sessions):
                os.kill(pid, 9)


def test_send_runs_synchronously(tmp_path, stub_echo_accepted):
    sb = make_sandbox(tmp_path, REPO, "direct", stub_echo_accepted.url, send_enabled=True)
    turn = finalize_one_turn(sb)
    r = run_send(sb)
    assert [h["path"] for h in r.http] == ["/usage/report"]
    assert f"memory-report/turns/{turn}.sent" in r.state


def test_skip_at_issue_is_never_sent(tmp_path, stub_echo_accepted):
    sb = make_sandbox(tmp_path, REPO, "direct", stub_echo_accepted.url, send_enabled=False)
    turn = finalize_one_turn(sb)
    r = run_send(sb)
    assert r.http == [] and f"memory-report/turns/{turn}.rejected" in r.state
    # 送信役が実際に動いたことの確認: 印を外せば、send_enabled=False の砂場でも送る（run_send は ISAC_SKIP_USAGE_SEND を外している）
    (sb.global_dir / "state" / "memory-report" / "turns" / f"{turn}.rejected").unlink()
    assert [h["path"] for h in run_send(sb).http] == ["/usage/report"]


def test_backup_spawn_requires_global_script(tmp_path, stub_ok):
    for flag, n in ((False, 0), (True, 1)):
        sb = make_sandbox(tmp_path / str(flag), REPO, "direct", stub_ok.url, backup_script=flag)
        r = run_event(sb, "SessionStart", {"session_id": "s", "source": "startup"}, {"ISAC_SKIP_BACKUP": ""})
        assert count_spawns(r, "memory-backup.py") == n


def test_linked_layout_runs_hooks_through_symlinks(tmp_path, stub_echo_accepted):
    sb = make_sandbox(tmp_path, REPO, "linked", stub_echo_accepted.url)
    assert (sb.project / ".claude/hooks/on-prompt.sh").is_symlink()
    assert not (sb.global_dir / "hooks/memory-backup.py").exists()
    r = run_event(sb, "UserPromptSubmit", {"session_id": "s1", "prompt": "x"})
    assert "この発言の印" in r[0].stdout


def test_hook_cannot_see_real_home(sandbox, stub):
    r = run_event(sandbox, "UserPromptSubmit", {"session_id": "s1", "prompt": "x"})
    assert str(Path.home()) not in json.dumps([x.__dict__ for x in r])

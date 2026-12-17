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


def test_normalizer_same_turn_added_twice_keeps_symbol():
    # 同じ印を何度教えても同じ記号のまま。次の印は <TURN2>。同じ値に別の記号を結ぼうとすれば MappingBroken
    n = Normalizer()
    assert n.add_turn("0b8f5c0a") == "<TURN1>"
    assert n.add_turn("0b8f5c0a") == "<TURN1>"
    assert n.add_turn("b06780e2") == "<TURN2>"
    assert n.normalize("0b8f5c0a b06780e2", {}) == "<TURN1> <TURN2>"
    with pytest.raises(MappingBroken):
        n.bind("<TURN3>", "0b8f5c0a")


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


def test_slow_background_spawn_stays_in_its_step(tmp_path):
    """Hook が & で回した子が 400 ms 後に裏の起動を記録しても、同じ手順の記録になる（次の手順に紛れない）。"""
    with StubServer(OK_ROUTES) as stub:
        sb = make_sandbox(tmp_path, REPO, "direct", stub.url)
        hook = sb.project / ".claude/hooks/on-session-start.sh"
        original = hook.read_text()
        first, rest = original.split("\n", 1)
        hook.write_text(first + "\n(sleep 0.4; nohup slow-marker) > /dev/null 2>&1 &\n" + rest)
        r1 = run_event(sb, "SessionStart", {"session_id": "s1", "source": "startup"})
        hook.write_text(original)
        r2 = run_event(sb, "SessionStart", {"session_id": "s1", "source": "startup"})
    assert ["slow-marker"] in r1[0].spawns and not r1[0].spawn_timeout
    assert all(["slow-marker"] not in x.spawns for x in r2)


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


# ---------------------------------------------------------------------------
# 場面の台本の再生（tests/replay/run_replay.py）と基準データ（tests/replay/golden/）
# ---------------------------------------------------------------------------

SC = REPO / "tests" / "replay" / "scenarios"
GOLDEN = REPO / "tests" / "replay" / "golden"


def _rr():
    """run_replay を読み込む（無ければ、その試験だけが落ちる）。"""
    from tests.replay import run_replay as m
    return m


@pytest.mark.parametrize("layout", ["direct", "linked"])
@pytest.mark.parametrize("change", ["remove", "crlf", "extra"])
def test_runtime_no_match_checks_state(tmp_path, layout, change):
    """Read で Hook が呼ばれなくても制御の消失・改変・想定外の状態を検出する。"""
    m = _rr()
    step = {"id": "read", "event": "PostToolUse", "input": {"tool_name": "Read", "session_id": "s"}}
    op = {"op": "write", "path": "global:state/runtime/v1-control", "content": "on initial\r\n"}
    if change == "remove":
        op["op"] = "remove"
    elif change == "extra":
        op["path"] = "global:state/runtime/unexpected"
    step["files"] = [op]
    path = tmp_path / "read.json"
    path.write_text(json.dumps({"name": "read", "steps": [step]}))
    if change == "extra":
        result = m.run_scenario(path, layout, tmp_path / "sb", runtime_present=True)
        assert result[0]["name"] == "(no-match)"
        assert set(result[0]["state"]) == {"runtime/unexpected"}
    else:
        with pytest.raises(ValueError, match="read: runtime/v1-control"):
            m.run_scenario(path, layout, tmp_path / "sb", runtime_present=True)


def test_run_replay_refuses_root(monkeypatch, capsys):
    """root で流すと書けないはずの所に書けて failures が DIFF になるので、理由を出して 2 で止める（再生しない）。"""
    m = _rr()
    monkeypatch.setattr(m.os, "geteuid", lambda: 0)
    monkeypatch.setattr(m, "_targets", lambda args: pytest.fail("root でも再生しようとした"))
    assert m.main(["--check"]) == 2
    assert "root" in capsys.readouterr().err


def run_scenario(path: Path, layout: str, root: Path) -> list[dict]:
    return _rr().run_scenario(path, layout, root)


_CACHE: dict[tuple[str, str], list[dict]] = {}


@pytest.fixture
def replayed(tmp_path_factory):
    """同じ台本・配置の再生を、試験の間で使い回す（意味を見る試験は、結果を読むだけなので）。"""
    def get(name: str, layout: str = "direct") -> list[dict]:
        if (name, layout) not in _CACHE:
            _CACHE[(name, layout)] = run_scenario(SC / f"{name}.json", layout, tmp_path_factory.mktemp(f"{name}-{layout}"))
        return _CACHE[(name, layout)]
    return get


def steps_of(r: list[dict], sid: str) -> list[dict]:
    out = [s for s in r if s["step_id"] == sid]
    assert out, f"手順 {sid} が無い"
    return out


def step(r: list[dict], sid: str) -> dict:
    return steps_of(r, sid)[0]


def all_http(r: list[dict], sid: str) -> list[tuple]:
    return [(h["method"], h["path"], h["status"]) for s in steps_of(r, sid) for h in s["http"]]


def http_seq(r: list[dict], sid: str) -> list[tuple]:
    return [x for x in all_http(r, sid) if x[1].startswith("/context/")]


def count_step_spawns(s: dict | list[dict], needle: str) -> int:
    items = s if isinstance(s, list) else [s]
    return sum(1 for x in items for a in x["spawns"] if needle in " ".join(a))


def block_count(stops: list[dict], turn: str) -> int:
    return sum(1 for s in stops if '"decision":"block"' in s["stdout"] and turn in s["stdout"])


def _report_status(state: dict, turn: str) -> str | None:
    key = f"memory-report/turns/{turn}.report.json"
    return json.loads(state[key])["status"] if key in state else None


def finalized(r: list[dict], turn: str) -> str | None:
    """最後の状態で確定（.done）していれば、その報告の status。"""
    st = r[-1]["state"]
    return _report_status(st, turn) if f"memory-report/turns/{turn}.done" in st else None


def report_state(r: list[dict], turn: str, after_step: str) -> str:
    """その手順の後の報告の status（報告が無ければ pending）。"""
    return _report_status(steps_of(r, after_step)[-1]["state"], turn) or "pending"


_LAYOUT_PATH_RE = re.compile(r"<GLOBAL>/hooks/|<PROJECT>/\.claude/hooks/")


def strip_layout(results: list[dict]) -> list[dict]:
    """配置に由来する差（Hook の実ファイルの場所。例: 自動要約のワーカーが direct では <PROJECT>/.claude/hooks/、
    linked では <GLOBAL>/hooks/ にある）だけを消す。"""
    return json.loads(_LAYOUT_PATH_RE.sub("<HOOKS>/", json.dumps(results, ensure_ascii=False, sort_keys=True)))


def test_replay_twice_identical(tmp_path):
    a = run_scenario(SC / "turn-flow.json", "direct", tmp_path / "a")
    b = run_scenario(SC / "turn-flow.json", "direct", tmp_path / "b")
    assert a == b


def test_every_result_has_step_id_and_no_elapsed(replayed):
    r = replayed("turn-flow")
    assert r and all("step_id" in s and "elapsed_ms" not in s for s in r)


def test_golden_has_no_raw_values():
    files = list(GOLDEN.glob("*.json"))
    assert files
    for f in files:
        t = f.read_text(encoding="utf-8")
        assert "/home/" not in t and "/tmp/" not in t, f
        assert not re.search(r"127\.0\.0\.1:\d", t) and not re.search(r"印: [0-9a-f]{8}", t), f


def test_golden_covers_every_scenario_layout():
    m = _rr()
    for sc in sorted(SC.glob("*.json")):
        for layout in m.scenario_layouts(json.loads(sc.read_text(encoding="utf-8"))):
            assert (GOLDEN / f"{sc.stem}.{layout}.json").is_file(), (sc.stem, layout)


def test_update_refuses_when_nondeterministic(monkeypatch, tmp_path):
    m = _rr()
    calls = []

    def flaky(path, layout, root):
        calls.append(1)
        return [{"step_id": "1-event", "n": len(calls)}]

    monkeypatch.setattr(m, "run_scenario", flaky)
    monkeypatch.setattr(m, "GOLDEN_DIR", tmp_path)
    assert m.main(["--update", "--scenario", "turn-flow"]) == 1
    assert list(tmp_path.iterdir()) == []


def test_update_refuses_on_spawn_timeout(monkeypatch, tmp_path):
    m = _rr()
    monkeypatch.setattr(m, "run_scenario", lambda p, l, r: [{"step_id": "1-event", "spawn_timeout": True}])
    monkeypatch.setattr(m, "GOLDEN_DIR", tmp_path)
    assert m.main(["--update", "--scenario", "turn-flow", "--layout", "direct"]) == 1
    assert list(tmp_path.iterdir()) == []


@pytest.fixture
def tmp_golden_with_one_field_changed(monkeypatch, tmp_path):
    m = _rr()
    for f in GOLDEN.glob("turn-flow.*.json"):
        data = json.loads(f.read_text(encoding="utf-8"))
        data[0]["exit"] = 99
        (tmp_path / f.name).write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    monkeypatch.setattr(m, "GOLDEN_DIR", tmp_path)
    return tmp_path


def test_check_reports_diff(tmp_golden_with_one_field_changed, capsys):
    assert _rr().main(["--check", "--scenario", "turn-flow", "--layout", "direct"]) == 1
    assert '"exit": 99' in capsys.readouterr().out


def test_check_passes_against_golden():
    assert _rr().main(["--check", "--scenario", "prompt-kinds", "--layout", "direct"]) == 0


def test_check_fails_without_golden(monkeypatch, tmp_path):
    m = _rr()
    monkeypatch.setattr(m, "GOLDEN_DIR", tmp_path)
    assert m.main(["--check", "--scenario", "prompt-kinds", "--layout", "direct"]) == 1


def test_unknown_scenario_is_error():
    assert _rr().main(["--check", "--scenario", "no-such-scenario"]) == 2


def test_turn_flow_semantics(replayed):
    r = replayed("turn-flow")
    stops = [s for s in r if s["name"] == "on-stop-memory-report.sh"]
    assert block_count(stops, "<TURN2>") == 1 and finalized(r, "<TURN2>") == "missing"
    assert finalized(r, "<TURN1>") == "reported"
    # none（--scene none）は空の報告で済み、Stop で reported のまま確定する
    assert finalized(r, "<TURN3>") == "reported"
    assert "場面なし" in step(r, "find-none")["stdout"]


def test_turn_flow_read_goes_to_memory(replayed):
    r = replayed("turn-flow")
    h = step(r, "read")["http"]
    assert [(x["method"], x["path"], x["query"]) for x in h] == [("GET", "/memory/3f9a1c2e", {"turn": "<TURN1>"})]


def test_empty_then_hit_cancels_empty_report(replayed):
    r = replayed("turn-flow")
    assert report_state(r, "<TURN4>", after_step="find-1") == "reported"
    assert report_state(r, "<TURN4>", after_step="find-2") == "pending"


def test_late_report_finalized_at_next_prompt(replayed):
    r = replayed("turn-flow")
    assert report_state(r, "<TURN4>", after_step="report-late") == "reported"
    st = steps_of(r, "report-late")[-1]["state"]
    assert "memory-report/turns/<TURN4>.done" not in st
    assert "memory-report/turns/<TURN4>.done" in step(r, "prompt-5")["state"]


def test_prefix_requests_before_context(replayed):
    r = replayed("failures")
    for sid in ("old-summary", "old-index", "auth-summary", "auth-index"):
        assert all_http(r, sid)[:3] == [("GET", "/health", 200), ("GET", "/health", 200), ("GET", "/projects/suggest", 200)]


def test_old_server_post405_get200(replayed):
    r = replayed("failures")
    assert http_seq(r, "old-summary") == [("POST", "/context/replay", 405), ("GET", "/context/replay", 200)]
    assert http_seq(r, "old-index") == [("POST", "/context/replay", 405)]
    assert "todo-1" in step(r, "old-summary")["stdout"] or "タスク" in step(r, "old-summary")["stdout"]


def test_summary_401_then_get(replayed):
    r = replayed("failures")
    assert http_seq(r, "auth-summary") == [("POST", "/context/replay", 401), ("GET", "/context/replay", 401)]
    assert http_seq(r, "auth-index") == [("POST", "/context/replay", 401)]


def test_failures_exit_zero_and_keep_state(replayed):
    r = replayed("failures")
    assert all(s["exit"] in (0, None) for s in r), [(s["step_id"], s["exit"]) for s in r if s["exit"] not in (0, None)]
    slow = step(r, "slow-index")
    assert "この発言の印: <TURN" in slow["stdout"] and http_seq(r, "slow-index") == [("POST", "/context/replay", 200)]
    lock = step(r, "find-locked")
    assert "記憶を出せなかった" in lock["stdout"]
    # 書けない状態の後に戻すと、前の状態がそのまま残っている
    before = steps_of(r, "stop-before-unwritable")[-1]["state"]
    after = steps_of(r, "restore-writable")[-1]["state"]
    assert {k: v for k, v in before.items() if k.startswith("memory-report/")} == \
        {k: v for k, v in after.items() if k.startswith("memory-report/")}


def test_send_payload_and_marks(replayed):
    r = replayed("turn-flow")
    s = step(r, "send-accepted")
    assert s["http"][0]["path"] == "/usage/report" and s["http"][0]["body"]["turns"][0]["turn"] == "<TURN1>"
    assert "memory-report/turns/<TURN1>.sent" in s["state"]


def test_send_rejected_marks(replayed):
    r = replayed("turn-flow")
    s = step(r, "send-rejected")
    assert "memory-report/turns/<TURN3>.rejected" in s["state"]


def test_send_retry_same_body(replayed):
    r = replayed("turn-flow")
    a, b = step(r, "send-500"), step(r, "send-retry")
    assert a["http"][0]["status"] == 500 and a["http"][0]["body"] == b["http"][0]["body"]
    sent = [k for k in a["state"] if k.endswith(".sent")]
    assert "memory-report/turns/<TURN4>.sent" not in sent
    assert "memory-report/turns/<TURN4>.sent" in b["state"]


def test_skip_at_issue_scenario(replayed):
    r = replayed("turn-flow-skip")
    s = step(r, "send-after-skip")
    assert s["http"] == [] and "memory-report/turns/<TURN1>.rejected" in s["state"]


def test_spawns_compared_as_multiset(replayed):
    r = replayed("summary-and-edit")
    assert all(s["spawns"] == sorted(s["spawns"]) and not s["spawn_timeout"] for s in r)


def test_summary_and_edit_counts(replayed):
    r = replayed("summary-and-edit")
    store = [sid for sid in dict.fromkeys(s["step_id"] for s in r) if any(h["path"] == "/store" for h in sum((x["http"] for x in steps_of(r, sid)), []))]
    assert store == ["off-edit", "off-write"]
    assert step(r, "off-read")["name"] == "(no-match)"
    worker = {sid: count_step_spawns(steps_of(r, sid), "auto-summary-worker.py") for sid in dict.fromkeys(s["step_id"] for s in r)}
    assert {k for k, v in worker.items() if v} == {"on-stop", "on-precompact", "on-sessionend"}
    assert all(v <= 1 for v in worker.values())
    assert all(s["stdout"] == "" and s["http"] == [] and s["spawns"] == [] for s in r if s["step_id"].startswith("worker-"))


def test_backup_only_when_placed_and_enabled(replayed):
    r = replayed("session-lifecycle")
    ids = ("backup-none", "backup-placed", "backup-skipped", "backup-disabled")
    assert [count_step_spawns(steps_of(r, i), "memory-backup.py") for i in ids] == [0, 1, 0, 0]


def test_lifecycle_seen_and_injected(replayed):
    r = replayed("session-lifecycle")
    keys = ("memory-seen/s1", "context-injected/s1")
    assert all(k in step(r, "resume")["state"] for k in keys)
    for sid in ("compact", "clear", "startup-again"):
        assert not any(k in step(r, sid)["state"] for k in keys), sid


def test_lifecycle_update_check(replayed):
    r = replayed("session-lifecycle")
    assert "Update available" in step(r, "update-source-dir")["stdout"]
    assert "unknown" in step(r, "update-none")["stdout"]


def _recheck(tmp_path, layout, name, ids, *, summary=False, prompt=None):
    """元の台本から追試に必要な手順だけを取り出す。基準データは更新しない。"""
    scenario = json.loads((SC / f"{name}.json").read_text(encoding="utf-8"))
    steps = {s["id"]: s for s in scenario["steps"]}
    scenario["steps"] = [steps[sid] for sid in ids]
    if summary:
        scenario["steps"][-1].setdefault("env", {})["ISAC_CONTEXT_MODE"] = "summary"
    if prompt is not None:
        scenario["steps"][-1]["input"]["prompt"] = prompt
    path = tmp_path / "probe.json"
    path.write_text(json.dumps(scenario), encoding="utf-8")
    results = run_scenario(path, layout, tmp_path / "sb")
    assert all(r["exit"] == 0 and not r["spawn_timeout"] for r in results)
    return results


@pytest.mark.parametrize("layout", ["direct", "linked"])
@pytest.mark.parametrize("start", ["startup-again", "clear", "compact", "resume"])
def test_recheck_pending_turn(tmp_path, layout, start):
    rows = _recheck(tmp_path, layout, "session-lifecycle", ["startup", "prompt-1", "find-1", start, "stop-1"])
    key = "memory-report/sessions/s1"
    mark = step(rows, "find-1")["state"][key]
    assert mark.strip() == "<TURN1>"
    assert steps_of(rows, start)[-1]["state"][key] == mark
    decisions = [json.loads(s["stdout"]) for s in steps_of(rows, "stop-1") if s["stdout"].strip()]
    assert [d["decision"] for d in decisions] == ["block"]
    assert mark.strip() in decisions[0]["reason"]


@pytest.mark.parametrize("layout", ["direct", "linked"])
@pytest.mark.parametrize("kind", ["status", "notification"])
def test_recheck_legacy_summary(tmp_path, layout, kind):
    rows = _recheck(tmp_path, layout, "prompt-kinds", [kind], summary=True)
    result = step(rows, kind)
    assert "ISAC Status (CLI出力)" not in result["stdout"] and result["stdout"].strip()
    assert [(h["method"], h["path"]) for h in result["http"]] == [
        ("GET", "/health"), ("GET", "/health"), ("GET", "/projects/suggest"), ("POST", "/context/replay")]


@pytest.mark.parametrize("prompt", ["isac statuses", "例\nisac status"])
def test_recheck_legacy_status_prefix(tmp_path, prompt):
    rows = _recheck(tmp_path, "direct", "isac-status-direct", ["status-index"], prompt=prompt)
    assert "ISAC Status (CLI出力)" in step(rows, "status-index")["stdout"]


def test_isac_status_direct(replayed):
    r = replayed("isac-status-direct")
    s = step(r, "status-index")
    assert "ISAC Status (CLI出力)" in s["stdout"]
    paths = [h["path"] for h in s["http"]]
    assert "/stats/replay" in paths and "/search" in paths


def test_prompt_kinds_bodies(replayed):
    r = replayed("prompt-kinds")
    ctx = [h for h in step(r, "human")["http"] if h["path"] == "/context/replay"]
    assert ctx[0]["body"]["record_access"] is False
    assert step(r, "notification")["stdout"] == "" and step(r, "empty")["stdout"] == ""
    s2 = [h for h in step(r, "summary-2")["http"] if h["path"] == "/context/replay"]
    assert "record_access" not in s2[0]["body"] and "dec-1" in s2[0]["body"]["exclude_ids"]


@pytest.mark.parametrize("name", ["prompt-kinds", "summary-and-edit"])
def test_direct_and_linked_same_except_paths(tmp_path, name):
    d = run_scenario(SC / f"{name}.json", "direct", tmp_path / "d")
    l = run_scenario(SC / f"{name}.json", "linked", tmp_path / "l")
    assert strip_layout(d) == strip_layout(l)


def test_direct_and_linked_differ_before_strip(replayed):
    """strip_layout が何かを消していること（配置の差が生の結果に出ること）。自動要約のワーカーは、
    linked ではプロジェクトにリンクが無いので ~/.isac/hooks のものを起動する（isac init は *.sh だけをリンクする）。"""
    d, l = replayed("summary-and-edit", "direct"), replayed("summary-and-edit", "linked")
    assert d != l
    worker = lambda r: [a[1] for s in r for a in s["spawns"] if "auto-summary-worker.py" in " ".join(a)]
    assert worker(d) == ["<PROJECT>/.claude/hooks/auto-summary-worker.py"] * 3
    assert worker(l) == ["<GLOBAL>/hooks/auto-summary-worker.py"] * 3


def test_linked_layout_links_only_shell_scripts(tmp_path, stub):
    sb = make_sandbox(tmp_path / "sb", REPO, "linked", stub.url)
    linked = sorted(p.name for p in (sb.project / ".claude/hooks").iterdir())
    assert linked and all(n.endswith(".sh") for n in linked)
    assert (sb.global_dir / "hooks/auto-summary-worker.py").is_file()


def test_step_env_empty_string_unsets():
    assert _rr()._step_env({"A": "1", "B": "x"}, {"A": "", "C": "2"}) == {"A": None, "B": "x", "C": "2"}


def test_files_path_outside_sandbox_refused(tmp_path, stub):
    sb = make_sandbox(tmp_path / "sb", REPO, "direct", stub.url)
    with pytest.raises(ValueError):
        _rr()._apply_files(sb, [{"op": "write", "path": "home:../../escape", "content": "x"}])
    with pytest.raises(ValueError):
        _rr()._apply_files(sb, [{"op": "write", "path": "nowhere:x", "content": "x"}])
    assert not (tmp_path / "escape").exists()


def test_step_without_action_is_error(tmp_path):
    sc = tmp_path / "bad.json"
    sc.write_text(json.dumps({"name": "bad", "stub": [], "steps": [{"id": "x"}]}), encoding="utf-8")
    with pytest.raises(ValueError):
        run_scenario(sc, "direct", tmp_path / "r")


# ---- 差の一覧（Task 3）----

EXP_PATH = REPO / "tests" / "replay" / "expectations.json"
DOC = REPO / "docs" / "superpowers" / "specs" / "2026-12-14-agent-runtime" / "replay-p03a.md"
FIELDS = {"stdout", "http", "state", "spawns", "exit"}
CLASSES = {"exact", "semantic", "intended"}
ACCEPTANCE = DOC.with_name("verification-p03.md")


def _allowed_differences() -> set[str]:
    """3A の比較表の最終列を読み、理由の出典を一か所に保つ。"""
    header = "| 再生する場面 | 比べるもの | v1 で認める差 |"
    lines = ACCEPTANCE.read_text(encoding="utf-8").splitlines()
    phrases = set()
    for line in lines[lines.index(header) + 2:]:
        if not line.startswith("|"):
            break
        _, _, _, allowed, _ = line.split("|")
        phrases.update(part.strip() for part in allowed.split("、"))
    assert phrases and "" not in phrases
    return phrases


DOC_ROW_RE = re.compile(r"^\| (R\d{3}) \| ([^|]+?) \| ([^|]+?) \| ([^|]+?) \| ([^|]+?) \|", re.M)


def _exp() -> list[dict]:
    return json.loads(EXP_PATH.read_text(encoding="utf-8"))


def _golden_steps() -> set[tuple[str, str]]:
    return {(g.stem.split(".")[0], s["step_id"])
            for g in GOLDEN.glob("*.direct.json") for s in json.loads(g.read_text(encoding="utf-8"))}


def test_every_golden_step_classified():
    exp = _exp()
    assert _golden_steps() <= {(e["scenario"], e["step"]) for e in exp}
    # 手順ごとに既定（field "*"）がちょうど 1 つあり、5 項目すべての class が決まる
    defaults = [(e["scenario"], e["step"]) for e in exp if e["field"] == "*"]
    assert len(defaults) == len(set(defaults))
    assert set(defaults) == _golden_steps()


def test_expectations_well_formed():
    exp = _exp()
    ids = [e["id"] for e in exp]
    assert len(ids) == len(set(ids))
    assert all(re.fullmatch(r"R\d{3}", i) for i in ids)
    assert ids == sorted(ids)
    keys = [(e["scenario"], e["step"], e["field"]) for e in exp]
    assert len(keys) == len(set(keys))
    golden = _golden_steps()
    for e in exp:
        assert set(e) == {"id", "scenario", "step", "field", "class", "reason"}, e["id"]
        assert e["field"] in FIELDS | {"*"}, e["id"]
        assert e["class"] in CLASSES, e["id"]
        assert e["reason"].strip(), e["id"]
        assert (e["scenario"], e["step"]) in golden, f"{e['id']} は基準データに無い手順"
        if e["field"] != "*":
            default = next(d for d in exp if d["field"] == "*"
                           and (d["scenario"], d["step"]) == (e["scenario"], e["step"]))
            assert e["class"] != default["class"], f"{e['id']} は既定と同じ class"


def test_worker_spawns_are_semantic():
    """自動要約のワーカーを起こす手順は、spawns を semantic にする（spec の「起動する入口とプロセス」。入口とプロセスは変わってよい）。"""
    exp = _exp()
    worker_steps = {(g.stem.split(".")[0], s["step_id"])
                    for g in GOLDEN.glob("*.json") for s in json.loads(g.read_text(encoding="utf-8"))
                    if any("auto-summary-worker.py" in " ".join(a) for a in s["spawns"])}
    assert worker_steps
    for sc, step in sorted(worker_steps):
        rows = [e for e in exp if (e["scenario"], e["step"], e["field"]) == (sc, step, "spawns")]
        assert len(rows) == 1 and rows[0]["class"] == "semantic", (sc, step)
        assert "「起動する入口とプロセス」" in rows[0]["reason"], (sc, step)


def test_intended_reasons_cite_spec():
    phrases = _allowed_differences()
    for e in _exp():
        if e["class"] == "intended":
            r = e["reason"]
            assert any(f"「{p}」" in r for p in phrases) or re.search(
                r"03-hook-typescript\.md §\d", r), e["id"]


def test_comparison_preconditions():
    """legacy の入力・実測、v1 の置換条件と比較対象のずれを検出する。"""
    rows = {r["id"]: r for r in _exp()}
    prompt = json.loads((SC / "prompt-kinds.json").read_text(encoding="utf-8"))
    status = next(s for s in prompt["steps"] if s["id"] == "status")
    assert status["v1"] == {"statusCli": "source-missing"}
    assert "ソース" in rows["R112"]["reason"]
    failures = json.loads((SC / "failures.json").read_text(encoding="utf-8"))["steps"]
    index = next(i for i, s in enumerate(failures) if s["id"] == "find-locked")
    assert failures[index]["v1"] == {"holdSessionLockThrough": "stop-locked"}
    assert failures[index + 1]["id"] == "stop-locked"
    for layout in ("direct", "linked"):
        data = json.loads((GOLDEN / f"failures.{layout}.json").read_text(encoding="utf-8"))
        find, = steps_of(data, "find-locked")
        assert [(r["method"], r["path"], r["status"]) for r in find["http"]] == [
            ("POST", "/context/replay/find", 200)]
        assert "memory-report/sessions/s1" not in find["state"]
        assert all(not s["stdout"] for s in steps_of(data, "stop-locked"))
    assert any((r["step"], r["field"], r["class"]) == ("find-locked", "http", "intended")
               for r in rows.values())
    assert "免除" in rows["R290"]["reason"] and "排他" in rows["R290"]["reason"]
    for i in range(318, 325):
        assert "「startup / clear 後の停止対象」" in rows[f"R{i}"]["reason"]
    assert "「排他の時間切れで印を変更しないこと」" in rows["R326"]["reason"]


def test_intended_ids_listed_in_doc():
    doc = DOC.read_text(encoding="utf-8")
    assert all(f"| {e['id']} |" in doc for e in _exp() if e["class"] == "intended")


def test_doc_ids_exist():
    ids = set(re.findall(r"^\| (R\d{3}) \|", DOC.read_text(encoding="utf-8"), re.M))
    assert ids and ids <= {e["id"] for e in _exp()}


def test_doc_rows_match_expectations():
    by_id = {e["id"]: e for e in _exp()}
    rows = DOC_ROW_RE.findall(DOC.read_text(encoding="utf-8"))
    assert {r[0] for r in rows} == set(by_id), "文書の表と expectations.json の ID がそろっていない"
    for rid, step_id, field, cls, reason in rows:
        e = by_id[rid]
        assert (step_id, field, cls) == (f"`{e['step']}`", e["field"], e["class"]), rid
        assert reason == e["reason"], rid


def test_hooks_sh_runs_replay_check():
    sh = (REPO / "tests" / "test_hooks.sh").read_text(encoding="utf-8")
    assert 'python3 "$SCRIPT_DIR/tests/replay/run_replay.py" --check' in sh
    tail = sh[sh.index("run_replay.py"):]
    assert "テスト結果" in tail, "再生試験は集計の前に流す"
    assert "SKIP" not in sh[sh.index("# 再生試験"):sh.index("テスト結果")]


# ---------------------------------------------------------------------------
# ファイル分類が一時領域の名前に左右されない（Astra の追試。TMPDIR の末尾が review だと backend が ui に変わった）
# ---------------------------------------------------------------------------

# post-edit.sh が親を含むパス全体（dirname）で分類に使う語（.claude/hooks/post-edit.sh の case と同じ並び）
_CATEGORY_WORDS = ("test", "spec", "doc", "component", "ui", "view", "pages", "api", "routes", "endpoint", "handlers",
                   "infra", "deploy", "ci", "cd", ".github", "db", "database", "migration", "models", "schema", "auth",
                   "security", "permission")


def _file_paths(value):
    if isinstance(value, dict):
        for k, v in value.items():
            if k == "file_path" and isinstance(v, str):
                yield v
            else:
                yield from _file_paths(v)
    elif isinstance(value, list):
        for v in value:
            yield from _file_paths(v)


def test_scenario_file_paths_do_not_depend_on_sandbox():
    """台本の Edit / Write の file_path は砂場（一時領域）の下ではなく、分類の語を含まない固定の場所に置く。"""
    m = _rr()
    fixed = m.FIXED_PROJECT
    assert fixed.startswith("/") and not any(w in fixed.lower() for w in _CATEGORY_WORDS), fixed
    seen = 0
    for p in sorted(SC.glob("*.json")):
        for fp in _file_paths(json.loads(p.read_text(encoding="utf-8"))):
            seen += 1
            assert fp.startswith("$FIXED_PROJECT/"), (p.name, fp)
            assert "$SB_" not in fp, (p.name, fp)
    assert seen > 0


@pytest.mark.parametrize("suffix", ["review", "tests-api-docs-db"])
def test_check_independent_of_tmpdir_name(tmp_path, suffix):
    """分類の語を含む TMPDIR でも、Edit / Write の場面の --check が基準データと一致する（分類の比較は残す）。"""
    tmpdir = tmp_path / suffix
    tmpdir.mkdir()
    env = {"HOME": str(tmp_path / "home"), "TMPDIR": str(tmpdir), "LANG": "C.UTF-8",
           "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "PYTHONDONTWRITEBYTECODE": "1"}
    (tmp_path / "home").mkdir()
    p = subprocess.run([sys.executable, str(REPO / "tests" / "replay" / "run_replay.py"), "--check",
                        "--scenario", "summary-and-edit"], capture_output=True, text=True, env=env, timeout=300,
                       cwd=REPO)
    assert p.returncode == 0, p.stdout + p.stderr
    golden = json.loads((GOLDEN / "summary-and-edit.direct.json").read_text(encoding="utf-8"))
    cats = [h["body"]["category"] for s in golden for h in s["http"] if h["path"] == "/store"]
    assert cats == ["backend", "docs"]

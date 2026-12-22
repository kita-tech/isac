"""
Claude のスキルと Codex の CLI（isac memory --json --agent codex）の記憶の往復と、MCP（isac mcp serve --stdio）の読み取りの試験

認証ありのテスト用サービス（REQUIRE_AUTH=true）に向けて流す（tests/run_all_tests.sh が ISAC_TEST_URL を渡す）。
packages/dist/cli.mjs・mcp.mjs（ビルド済み）と Node 24 以上が要る。
接続設定は一時 HOME に置き、子プロセスの環境は空から作る。本人の設定・普段使いの記憶には触れない。
"""

import json
import os
import queue
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path

import pytest

from conftest import BASE_URL, APIClient

ISAC_BIN = Path(__file__).resolve().parent.parent / "bin" / "isac"
_TEMP_DIRS: list[Path] = []


@pytest.fixture(autouse=True)
def _remove_temp_dirs():
    """試験で作った一時 HOME（試験用のキーを含む）とプロジェクトを、試験ごとに消す。"""
    yield
    while _TEMP_DIRS:
        shutil.rmtree(_TEMP_DIRS.pop(), ignore_errors=True)


def _temp_dir(prefix: str) -> Path:
    d = Path(tempfile.mkdtemp(prefix=prefix))
    _TEMP_DIRS.append(d)
    return d


def _child_env(home: Path) -> dict[str, str]:
    """子プロセスの環境。空から作り、PATH（node・jq を探すため）のほかは引き継がない。"""
    return {"HOME": str(home), "ISAC_GLOBAL_DIR": str(home / ".isac"), "PATH": os.environ["PATH"], "LANG": "C.UTF-8"}


def _make_home(api_key: str) -> Path:
    """接続先とキーを書いた一時 HOME を作る。"""
    home = _temp_dir("isac-rt-home-")
    (home / ".isac").mkdir()
    (home / ".isac" / "config.yaml").write_text(
        f"memory_service_url: {BASE_URL}\nmemory_api_key: {api_key}\n", encoding="utf-8"
    )
    return home


def _make_project_dir(project_id: str) -> Path:
    """.isac.yaml だけを置いた一時プロジェクトを作る。"""
    d = _temp_dir("isac-rt-proj-")
    (d / ".isac.yaml").write_text(f"project_id: {project_id}\n", encoding="utf-8")
    return d


def run_isac_memory(home: Path, project_dir: Path, request: dict) -> tuple[int, dict | None, str]:
    """isac memory --json --agent codex を 1 回呼ぶ。(終了コード, 応答の JSON, 標準出力の生の文字列) を返す。"""
    proc = subprocess.run(
        [str(ISAC_BIN), "memory", "--json", "--agent", "codex"],
        input=json.dumps(request), capture_output=True, text=True, env=_child_env(home),
        cwd=str(project_dir), timeout=60,
    )
    try:
        body = json.loads(proc.stdout) if proc.stdout.strip() else None
    except json.JSONDecodeError:
        body = None
    return proc.returncode, body, proc.stdout


@pytest.fixture
def codex_env(project_with_user_a, test_users):
    """利用者 A（プロジェクトのメンバー）として動く Codex の環境。(HOME, プロジェクトのディレクトリ, プロジェクト ID)。"""
    home = _make_home(test_users["user_a"].api_key)
    return home, _make_project_dir(project_with_user_a), project_with_user_a


def test_claude_saved_is_read_by_codex(user_a_client, codex_env):
    """Claude のスキルと同じ形で保存した記憶を、Codex が find で見つけ、read で同じ本文と revision で読む。"""
    home, project_dir, project_id = codex_env
    content = f"Claude のスキルが保存した知見 {uuid.uuid4().hex}"
    payload = {
        "content": content, "type": "knowledge", "scope": "project", "scope_id": project_id,
        "headline": "往復の試験。Codex から Claude の保存を読むときに要る",
        "category": "test", "tags": ["agent-runtime"], "scenes": ["test"],
    }
    r = user_a_client.post("/store", json=payload)
    assert r.status_code == 200, r.text
    saved = r.json()

    code, body, _ = run_isac_memory(home, project_dir, {
        "v": 1, "op": "find", "input": {"scenes": ["test"], "query": "往復の試験"}})
    assert code == 0, body
    assert saved["id"] in [m["id"] for m in body["data"]["scene"]]

    code, body, _ = run_isac_memory(home, project_dir, {"v": 1, "op": "read", "input": {"id": saved["id"]}})
    assert code == 0, body
    assert body["data"]["id"] == saved["id"]
    assert body["data"]["revision"] == saved["revision"]
    assert body["data"]["content"] == content


def test_codex_saved_is_read_by_claude_skill(user_a_client, codex_env):
    """Codex が save した記憶を、isac-memory のスキルと同じ GET /memory/{id} で読める（出どころと記録も確かめる）。"""
    home, project_dir, _ = codex_env
    content = f"Codex が保存した知見 {uuid.uuid4().hex}"
    code, body, _ = run_isac_memory(home, project_dir, {"v": 1, "op": "save", "input": {
        "type": "knowledge", "content": content,
        "headline": "往復の試験。Claude から Codex の保存を読むときに要る",
        "category": "test", "tags": ["agent-runtime"], "scenes": ["test"]}})
    assert code == 0, body
    saved = body["data"]

    r = user_a_client.get(f"/memory/{saved['id']}")
    assert r.status_code == 200, r.text
    mem = r.json()
    assert mem["id"] == saved["id"]
    assert mem["revision"] == saved["revision"]
    assert mem["content"] == content
    assert mem["source"] == "agent:codex"
    assert mem["metadata"]["isac_origin"] == {"v": 1, "agent": "codex", "method": "explicit"}


def _save_as_a(user_a_client, project_id: str, content: str) -> str:
    r = user_a_client.post("/store", json={
        "content": content, "type": "knowledge", "scope": "project", "scope_id": project_id,
        "headline": "往復の試験。権限の確認に使う", "category": "test", "tags": ["agent-runtime"], "scenes": ["test"]})
    assert r.status_code == 200, r.text
    return r.json()["id"]


def test_other_project_cannot_read(user_a_client, codex_env):
    """別のプロジェクトの .isac.yaml から read すると、終了 3 で本文は出ない。"""
    home, _, project_id = codex_env
    content = f"他のプロジェクトからは読めない {uuid.uuid4().hex}"
    mem_id = _save_as_a(user_a_client, project_id, content)

    other_dir = _make_project_dir(f"test-other-{uuid.uuid4().hex[:8]}")
    code, body, raw = run_isac_memory(home, other_dir, {"v": 1, "op": "read", "input": {"id": mem_id}})
    assert code == 3, raw
    assert body["ok"] is False and body["error"]["code"] in ("DENIED", "NOT_FOUND")
    assert content not in raw


def test_unauthorized_user_cannot_read(user_a_client, codex_env, test_users):
    """プロジェクトのメンバーでない利用者 B のキーで read すると、終了 3 で本文は出ない。"""
    _, project_dir, project_id = codex_env
    content = f"メンバー以外には読めない {uuid.uuid4().hex}"
    mem_id = _save_as_a(user_a_client, project_id, content)

    home_b = _make_home(test_users["user_b"].api_key)
    code, body, raw = run_isac_memory(home_b, project_dir, {"v": 1, "op": "read", "input": {"id": mem_id}})
    assert code == 3, raw
    assert body["ok"] is False and body["error"]["code"] in ("DENIED", "NOT_FOUND")
    assert content not in raw


# ---- MCP（isac mcp serve --stdio） ----


class OwnGroup:
    """start_new_session で起動した子のグループ。

    番号は、グループが無くなると無関係なグループに使い回されうる。無くなったと分かった後は、調べも止めもしない。
    """

    def __init__(self, proc: subprocess.Popen):
        self._proc = proc
        self._gone = False

    def _send(self, sig: int) -> bool:
        """残っていれば送り、残っているかを返す。0 は調べるだけ。"""
        if not self._gone:
            try:
                os.killpg(self._proc.pid, sig)
            except ProcessLookupError:
                self._gone = True
        return not self._gone

    def wait_gone(self, seconds: float = 3) -> bool:
        """無くなるのを期限まで待ち、無くなったかを返す。"""
        deadline = time.monotonic() + seconds
        while self._send(0):
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.02)
        return True

    def stop(self) -> None:
        """終わっていない子と残った子だけを止め、無くなるまで待つ。止まらなければ失敗する。"""
        if self._send(signal.SIGKILL):
            self._proc.wait(timeout=10)
            assert self.wait_gone(), "子のグループが止まらない"


class McpProcess:
    """isac mcp serve を子プロセスで動かし、JSON-RPC の行で話す。応答も終了も期限つきで待つ。"""

    def __init__(self, home: Path, project_dir: Path):
        self._proc = subprocess.Popen(
            [str(ISAC_BIN), "mcp", "serve", "--stdio", "--project-dir", str(project_dir)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=_child_env(home), cwd=str(home), start_new_session=True,
        )
        self._group = OwnGroup(self._proc)
        self.raw = b""  # 標準出力の全部（本文が漏れていないかを見る）
        self.stderr = b""
        self._lines: queue.Queue[bytes | None] = queue.Queue()
        self._next_id = 0
        self._threads = [threading.Thread(target=f, daemon=True) for f in (self._read_stdout, self._read_stderr)]
        for t in self._threads:
            t.start()

    def _read_stdout(self) -> None:
        for line in self._proc.stdout:
            self.raw += line
            self._lines.put(line)
        self._lines.put(None)

    def _read_stderr(self) -> None:
        for line in self._proc.stderr:
            self.stderr += line

    def _send(self, message: dict) -> None:
        self._proc.stdin.write((json.dumps({"jsonrpc": "2.0", **message}, ensure_ascii=False) + "\n").encode())
        self._proc.stdin.flush()

    def request(self, method: str, params: dict | None = None) -> dict:
        """要求を 1 件送り、その応答を返す。"""
        self._next_id += 1
        self._send({"id": self._next_id, "method": method, "params": params or {}})
        line = self._lines.get(timeout=20)
        assert line is not None, f"応答の前に終わった: {self.stderr!r}"
        message = json.loads(line)
        assert message["id"] == self._next_id
        return message

    def handshake(self) -> None:
        """初期化を済ませる。"""
        result = self.request("initialize", {
            "protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "isac-test", "version": "0"}})
        assert result["result"]["protocolVersion"] == "2025-11-25"
        self._send({"method": "notifications/initialized"})

    def call(self, name: str, arguments: dict) -> dict:
        """ツールを 1 回呼び、結果のテキスト 1 件（v1 の JSON）を返す。"""
        result = self.request("tools/call", {"name": name, "arguments": arguments})["result"]
        assert len(result["content"]) == 1 and result["content"][0]["type"] == "text"
        body = json.loads(result["content"][0]["text"])
        assert result["isError"] is (not body["ok"])
        return body

    def wait_exit(self) -> int:
        """自分で終わるのを待ち、終了値を返す。出力を最後まで読み、残った子がいないことも確かめる。"""
        code = self._proc.wait(timeout=10)
        # 終わった直後に見る。残っていれば、番号が確かなうちに止める
        clean = self._group.wait_gone()
        self._group.stop()
        for t in self._threads:
            t.join(timeout=10)
            assert not t.is_alive(), "出力が閉じない"
        assert self.raw == b"" or self.raw.endswith(b"\n")
        assert clean, "子プロセスが残っている"
        return code

    def finish(self) -> int:
        """標準入力を閉じて終わらせ、終了値を返す。"""
        self._proc.stdin.close()
        return self.wait_exit()

    def close(self) -> None:
        """後始末。残っていれば、この子のグループだけを止める。"""
        self._group.stop()
        for t in self._threads:
            t.join(timeout=10)
        for stream in (self._proc.stdin, self._proc.stdout, self._proc.stderr):
            try:
                stream.close()
            except BrokenPipeError:
                pass


@pytest.fixture
def start_mcp():
    """握手まで済ませた MCP の接続を作る関数。"""
    started: list[McpProcess] = []

    def start(home: Path, project_dir: Path) -> McpProcess:
        mcp = McpProcess(home, project_dir)
        started.append(mcp)
        mcp.handshake()
        return mcp

    yield start
    errors = []
    for mcp in started:  # 1 つが失敗しても、残りを止める
        try:
            mcp.close()
        except Exception as e:
            errors.append(e)
    assert not errors, errors


@pytest.fixture
def mcp_user(admin_client, unique_scope_id):
    """この試験だけの利用者（チーム A、プロジェクトのメンバー）。所属を途中で変えるので、ほかの試験と共有しない。"""
    tag = uuid.uuid4().hex[:8]
    user_id = f"test-mcp-{tag}@example.com"
    teams = [f"test-team-{tag}-a", f"test-team-{tag}-b"]
    for team in teams:
        r = admin_client.post("/admin/teams", json={"id": team, "name": team})
        assert r.status_code == 200, r.text
    r = admin_client.post("/admin/users", json={"id": user_id, "team_id": teams[0]})
    assert r.status_code == 200, r.text
    key = r.json()["api_key"]
    r = admin_client.post(f"/projects/{unique_scope_id}/members", json={"user_id": user_id, "role": "member"})
    assert r.status_code == 200, r.text
    yield {"id": user_id, "client": APIClient(key), "home": _make_home(key), "teams": teams, "project": unique_scope_id}
    assert admin_client.delete(f"/admin/users/{user_id}").status_code == 200


FIND_INPUT = {"scenes": ["test"], "query": "往復の試験"}


def _found_ids(body: dict) -> list[str]:
    assert body["ok"], body
    return [m["id"] for m in body["data"]["scene"] + body["data"]["extra"]]


def _error_code(body: dict) -> str:
    assert body["ok"] is False, body
    return body["error"]["code"]


def test_mcp_reads_same_as_cli(user_a_client, codex_env, start_mcp):
    """find → read の結果の全体（並び・本文・revision）が、CLI と同じになる。"""
    home, project_dir, project_id = codex_env
    first = _save_as_a(user_a_client, project_id, "書き換える前の本文")
    second = _save_as_a(user_a_client, project_id, f"2 件目 {uuid.uuid4().hex}")
    content = f"1 行目\n\"二重\" '単' \\ ` $X\t<b>&amp; 日本語 😀 {uuid.uuid4().hex}"
    r = user_a_client.patch(f"/memory/{first}", json={"content": content, "headline": "往復の試験。書き換えた後"})
    assert r.status_code == 200, r.text

    mcp = start_mcp(home, project_dir)
    found = mcp.call("memory_find", FIND_INPUT)
    assert set(_found_ids(found)) == {first, second}
    code, cli_found, _ = run_isac_memory(home, project_dir, {"v": 1, "op": "find", "input": FIND_INPUT})
    assert (code, cli_found) == (0, found)

    for mem_id in (first, second):
        read = mcp.call("memory_read", {"id": mem_id})
        code, cli_read, _ = run_isac_memory(home, project_dir, {"v": 1, "op": "read", "input": {"id": mem_id}})
        assert (code, cli_read) == (0, read)
        if mem_id == first:
            assert (read["data"]["content"], read["data"]["revision"]) == (content, 2)
    assert mcp.finish() == 0
    assert content not in mcp.stderr.decode()


def test_mcp_other_project_cannot_read(admin_client, user_a_client, codex_env, test_users, start_mcp):
    """別のプロジェクトの接続からは、両方のメンバーでも本文が出ない。返していない ID として断る（送らないことは packages/test/mcp-contract.test.ts が数える）。"""
    home, _, project_id = codex_env
    content = f"他のプロジェクトからは読めない {uuid.uuid4().hex}"
    mem_id = _save_as_a(user_a_client, project_id, content)
    other_id = f"test-other-{uuid.uuid4().hex[:8]}"
    r = admin_client.post(f"/projects/{other_id}/members", json={"user_id": test_users["user_a"].user_id, "role": "member"})
    assert r.status_code == 200, r.text
    own_id = _save_as_a(user_a_client, other_id, "この接続のプロジェクトの記憶")
    other_dir = _make_project_dir(other_id)

    mcp = start_mcp(home, other_dir)
    assert _found_ids(mcp.call("memory_find", FIND_INPUT)) == [own_id]
    denied = mcp.call("memory_read", {"id": mem_id})
    assert _error_code(denied) == "DENIED"
    # 断る理由が違う: MCP はこの接続で返していないから、CLI はサービスが返した記憶が範囲の外だから（D6 の差）
    code, body, raw = run_isac_memory(home, other_dir, {"v": 1, "op": "read", "input": {"id": mem_id}})
    assert (code, _error_code(body)) == (3, "DENIED")
    assert "memory_find" in denied["error"]["message"] and "memory_find" not in body["error"]["message"]
    assert mcp.call("memory_read", {"id": own_id})["ok"], "接続は続いている"
    assert mcp.finish() == 0
    assert content not in raw and content not in mcp.raw.decode() + mcp.stderr.decode()


def test_mcp_unauthorized_user_cannot_read(user_a_client, codex_env, test_users, start_mcp):
    """メンバーでない利用者 B には、read でも find でも本文と見出しが出ない。find の 403 で接続を閉じる。"""
    _, project_dir, project_id = codex_env
    content = f"メンバー以外には読めない {uuid.uuid4().hex}"
    mem_id = _save_as_a(user_a_client, project_id, content)
    home_b = _make_home(test_users["user_b"].api_key)

    mcp = start_mcp(home_b, project_dir)
    assert _error_code(mcp.call("memory_read", {"id": mem_id})) == "DENIED"
    denied = mcp.call("memory_find", FIND_INPUT)
    assert _error_code(denied) == "DENIED"
    assert mcp.wait_exit() == 3
    code, body, _ = run_isac_memory(home_b, project_dir, {"v": 1, "op": "find", "input": FIND_INPUT})
    assert (code, body) == (3, denied), "find の結果は CLI と同じ"
    for secret in (content, mem_id, "往復の試験。"):
        assert secret not in mcp.raw.decode() + mcp.stderr.decode()


@pytest.mark.parametrize("op", ["find", "read"])
def test_mcp_closes_when_team_changes(admin_client, mcp_user, start_mcp, op):
    """接続の途中で利用者のチームが変わると、次の呼び出しで結果を出さずに閉じる。つなぎ直せば使える。"""
    content = f"チームが変わった後は出さない {uuid.uuid4().hex}"
    mem_id = _save_as_a(mcp_user["client"], mcp_user["project"], content)
    project_dir = _make_project_dir(mcp_user["project"])
    name, arguments = ("memory_find", FIND_INPUT) if op == "find" else ("memory_read", {"id": mem_id})

    mcp = start_mcp(mcp_user["home"], project_dir)
    assert _found_ids(mcp.call("memory_find", FIND_INPUT)) == [mem_id]
    sent = len(mcp.raw)
    r = admin_client.patch(f"/admin/users/{mcp_user['id']}", json={"team_id": mcp_user["teams"][1]})
    assert r.status_code == 200, r.text
    assert _error_code(mcp.call(name, arguments)) == "DENIED"
    assert mcp.wait_exit() == 3
    after = mcp.raw[sent:].decode()
    assert content not in after and mem_id not in after

    again = start_mcp(mcp_user["home"], project_dir)
    assert _error_code(again.call("memory_read", {"id": mem_id})) == "DENIED", "前の接続の ID は引き継がない"
    assert _found_ids(again.call("memory_find", FIND_INPUT)) == [mem_id]
    assert again.call("memory_read", {"id": mem_id})["data"]["content"] == content
    assert again.finish() == 0


def test_mcp_member_removed(admin_client, mcp_user, start_mcp):
    """途中でメンバーから外れると、find は DENIED で閉じ、project の記憶の read は NOT_FOUND で閉じない。"""
    content = f"外れた後は読めない {uuid.uuid4().hex}"
    mem_id = _save_as_a(mcp_user["client"], mcp_user["project"], content)
    project_dir = _make_project_dir(mcp_user["project"])
    finder, reader = (start_mcp(mcp_user["home"], project_dir) for _ in range(2))
    for mcp in (finder, reader):
        assert _found_ids(mcp.call("memory_find", FIND_INPUT)) == [mem_id]

    r = admin_client.delete(f"/projects/{mcp_user['project']}/members/{mcp_user['id']}")
    assert r.status_code == 200, r.text
    assert _error_code(finder.call("memory_find", FIND_INPUT)) == "DENIED"
    assert finder.wait_exit() == 3

    denied = reader.call("memory_read", {"id": mem_id})
    assert _error_code(denied) == "NOT_FOUND"
    code, body, _ = run_isac_memory(mcp_user["home"], project_dir, {"v": 1, "op": "read", "input": {"id": mem_id}})
    assert (code, body) == (3, denied), "read の結果は CLI と同じ"
    assert len(reader.request("tools/list")["result"]["tools"]) == 2, "接続は続いている"
    assert reader.finish() == 0
    assert content not in (finder.raw + finder.stderr + reader.raw + reader.stderr).decode()


# ---- 試験の道具の後始末 ----


def test_mcp_close_ignores_finished_group(codex_env, start_mcp, monkeypatch):
    """正常に終わった子の番号には、別のグループに使い回されていても、照会も停止も送らない。"""
    home, project_dir, _ = codex_env
    mcp = start_mcp(home, project_dir)
    assert mcp.finish() == 0
    sent: list[tuple[int, int]] = []
    with monkeypatch.context() as m:
        m.setattr(os, "killpg", lambda pgid, sig: sent.append((pgid, sig)))
        mcp.close()
    assert sent == []


@pytest.mark.parametrize("command", ["exec sleep 60", "sleep 60 &"], ids=["終わらない子", "残った孫"])
def test_own_group_stops_what_is_left(monkeypatch, command):
    """終わらない子と、親が終わった後に残った孫は止める。止まらなければ、期限で失敗する。"""
    proc = subprocess.Popen(["/bin/sh", "-c", command], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, env={"PATH": "/usr/bin:/bin"}, start_new_session=True)
    group = OwnGroup(proc)
    try:
        if command.endswith("&"):
            assert proc.wait(timeout=10) == 0
            with monkeypatch.context() as m:
                m.setattr(os, "killpg", lambda pgid, sig: None)
                with pytest.raises(AssertionError, match="止まらない"):
                    group.stop()
        assert not group.wait_gone(0.1), "前提: 残っている"
    finally:
        group.stop()
    assert proc.returncode == (0 if command.endswith("&") else -signal.SIGKILL)
    sent: list[tuple[int, int]] = []
    with monkeypatch.context() as m:
        m.setattr(os, "killpg", lambda pgid, sig: sent.append((pgid, sig)))
        assert group.wait_gone()
        group.stop()
    assert sent == [], "無くなったと分かった後は送らない"

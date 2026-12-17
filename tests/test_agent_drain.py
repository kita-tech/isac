"""
送信役（drain）の試験

送信役の試験専用のサービス（tests/docker-compose.agent-drain.yml。認証あり・8202・Node の版を固定）に向けて流す。
tests/run_all_tests.sh が、独立した pytest で、次の環境変数を渡して流す:
  ISAC_TEST_URL                    サービスの URL
  ISAC_TEST_SERVICE_NODE           起動したコンテナで実測した Node の版
  ISAC_TEST_SERVICE_NODE_EXPECTED  指定した Node の版
実測が指定と違えば、最初の要求の前に ERROR にする（製品の失敗ではないので FAILED と分ける。SKIPPED にもしない）。

本物のサービスを使う試験は、packages/test/fixtures の試験用の入口（送信役・Hook・状態の投入）を esbuild で一時ディレクトリに束ね、
別プロセスで起動する（packages の npm ci が要る）。HOME・ISAC_GLOBAL_DIR・ISAC_BACKUP_DIR は一時ディレクトリで、
PATH の先頭の docker・claude は呼ばれたことを記録するだけの偽物。接続先は、要求と応答を記録してサービスに渡すループバックの中継。
"""

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import uuid
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
import requests

from conftest import BASE_URL

REPO = Path(__file__).resolve().parent.parent
PACKAGES = REPO / "packages"
FIXTURES = PACKAGES / "test" / "fixtures"

# サービス側でこの版は使わない（同じ利用報告が HTTP 500 になる。別件として扱う）
UNSUPPORTED_SERVICE_NODE = "24.0.0"
NODE_VERSION_PATTERN = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")


def service_node_ok(expected: str, actual: str) -> bool:
    """サービスの Node の版が試験の前提を満たすか。指定と実測が x.y.z の同じ値で、使わない版でないこと。"""
    return (
        NODE_VERSION_PATTERN.fullmatch(actual) is not None
        and actual == expected
        and actual != UNSUPPORTED_SERVICE_NODE
    )


def _host_node_version() -> str:
    """ホスト側の Node の版（記録用。取れなければ「不明」）。"""
    try:
        proc = subprocess.run(
            ["node", "-p", "process.versions.node"], capture_output=True, text=True, timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        return "不明"
    return proc.stdout.strip() or "不明"


@pytest.fixture(scope="session", autouse=True)
def drain_service_version(request) -> str:
    """最初の要求の前に、サービスの Node の版を照らす（環境変数だけを見る。HTTP は使わない）。"""
    expected = os.environ.get("ISAC_TEST_SERVICE_NODE_EXPECTED", "")
    actual = os.environ.get("ISAC_TEST_SERVICE_NODE", "")
    reporter = request.config.pluginmanager.getplugin("terminalreporter")
    if reporter is not None:
        reporter.write_line(
            f"Node: ホスト側 {_host_node_version()} / サービス側 {actual or '不明'}（指定 {expected or '不明'}）"
        )
    if not service_node_ok(expected, actual):
        pytest.fail(
            f"環境不一致: サービスの Node は {actual or '不明'}、指定は {expected or '不明'}（3D の製品の失敗ではない）",
            pytrace=False,
        )
    return actual


@pytest.fixture(scope="session")
def admin_client(drain_service_version, admin_client):
    """conftest の admin_client を、版の確認の後にしか使えないようにする。

    test_users（session。ユーザーを作る HTTP を送る）がこれに依存するので、版の確認が必ず先になる。
    """
    return admin_client


@contextmanager
def _counting_stub():
    """受けた要求を数えるループバックのスタブ。(URL, 要求の一覧) を返す。

    ユーザーの作成と GET /me にだけ、試験が先へ進める応答を返す。
    """
    received: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def parse_request(self) -> bool:
            ok = super().parse_request()
            received.append(self.requestline)  # メソッドを問わず、届いた要求をすべて数える
            return ok

        def _reply(self, body: dict) -> None:
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            payload = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_POST(self) -> None:
            self._reply({"api_key": "stub-key"})

        def do_GET(self) -> None:
            self._reply({"user_id": "test-user-a@example.com"})

        def log_message(self, *args) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}", received
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _run_user_test_against(url: str, expected: str, actual: str) -> subprocess.CompletedProcess:
    """ユーザーの作成に依存する試験 1 件を、別の pytest で url に向けて流す。"""
    env = {k: v for k, v in os.environ.items() if k != "PYTEST_ADDOPTS"}
    env.update({
        "ISAC_TEST_URL": url,
        "ISAC_TEST_SERVICE_NODE_EXPECTED": expected,
        "ISAC_TEST_SERVICE_NODE": actual,
        "NO_PROXY": "127.0.0.1",
        "no_proxy": "127.0.0.1",
        "PYTHONIOENCODING": "utf-8",
    })
    target = f"{Path(__file__).resolve()}::test_drain_service_accepts_test_users"
    return subprocess.run(
        [sys.executable, "-m", "pytest", target, "-q", "-p", "no:cacheprovider"],
        capture_output=True, text=True, encoding="utf-8", env=env,
        cwd=str(Path(__file__).resolve().parent.parent), timeout=60,
    )


@pytest.mark.parametrize("expected, actual, ok", [
    ("24.24.0", "24.24.0", True),
    ("26.14.0", "26.14.0", True),
    ("24.24.0", "26.14.0", False),
    ("24.24.0", "24.24.1", False),
    ("24.0.0", "24.24.0", False),
    ("24.24.0", "24.0.0", False),
    ("24.0.0", "24.0.0", False),
    ("24.24.0", "", False),
    ("", "", False),
    ("24", "24", False),
    ("v24.24.0", "v24.24.0", False),
    ("24.24.0\n", "24.24.0\n", False),
    ("24.24.0-rc.1", "24.24.0-rc.1", False),
    ("unknown", "unknown", False),
])
def test_service_node_requirement(expected, actual, ok):
    """指定と実測が同じ版の形で一致するときだけ可。24.0.0・空・形の違う値は環境不一致。"""
    assert service_node_ok(expected, actual) is ok


def test_drain_service_accepts_test_users(user_a_client, test_users):
    """送信役の試験のサービスで、作った試験用の利用者の鍵が使える。"""
    response = user_a_client.get("/me")
    assert response.status_code == 200, response.text
    assert response.json()["user_id"] == test_users["user_a"].user_id


@pytest.mark.parametrize("expected, actual", [
    ("24.0.0", "24.24.0"),
    ("24.24.0", "26.14.0"),
    ("24.0.0", "24.0.0"),
    ("24.24.0", ""),
])
def test_drain_service_version_first(expected, actual):
    """版が不一致の実行では、ユーザーの作成を含めて要求が 1 つも送られず、ERROR になる。"""
    with _counting_stub() as (url, received):
        proc = _run_user_test_against(url, expected, actual)
    assert received == [], proc.stdout
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "環境不一致" in proc.stdout
    assert f"サービスの Node は {actual or '不明'}、指定は {expected}" in proc.stdout
    summary = proc.stdout.strip().splitlines()[-1]
    assert "1 error" in summary, summary
    assert not any(word in summary for word in ("passed", "failed", "skipped")), summary


def test_drain_service_version_match_sends_requests():
    """版が一致する実行では、ユーザーを 2 人作ってから試験の要求を送る（上の 0 件が意味を持つことの確認）。"""
    with _counting_stub() as (url, received):
        proc = _run_user_test_against(url, "24.24.0", "24.24.0")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert received == [
        "POST /admin/users HTTP/1.1",
        "POST /admin/users HTTP/1.1",
        "GET /me HTTP/1.1",
    ]


PRODUCT_STAGES = "FROM node:24-bookworm-slim AS build\nRUN npm ci\nFROM node:24-bookworm-slim\nCOPY a b\n"


def _run_runner_with_dockerfile(tmp_path: Path, dockerfile: str, up_status: int = 0, down_status: int = 0):
    """run_all_tests.sh の写しを、指定の Dockerfile を持つ仮のプロジェクトで流す。

    docker・curl・sleep は偽物にする（コンテナも通信も起こさない）。curl は常に失敗するので、
    版の固定を通った実行は、起動待ちの時間切れで終わる。up_status・down_status は偽の docker の終了値。
    curl の引数は tmp_path / "curl.log" に残す。
    (結果, docker の引数の一覧, compose に渡った写しの中身か None, 残った一時ファイル) を返す。
    """
    project = tmp_path / "project"
    for name in ("tests", "memory-service"):
        (project / name).mkdir(parents=True)
    shutil.copy(Path(__file__).resolve().parent / "run_all_tests.sh", project / "tests")
    (project / "memory-service" / "Dockerfile").write_text(dockerfile, encoding="utf-8")

    fake_bin, work, home = tmp_path / "bin", tmp_path / "work", tmp_path / "home"
    for directory in (fake_bin, work, home):
        directory.mkdir()
    docker_log, pinned = tmp_path / "docker.log", tmp_path / "pinned"
    fakes = {
        "docker": (
            'printf \'%s\\n\' "$*" >> "$FAKE_DOCKER_LOG"\n'
            'case " $* " in\n'
            '*" up "*) printf \'%s\\n\' "$ISAC_TEST_DRAIN_DOCKERFILE_INLINE" > "$FAKE_PINNED_COPY"\n'
            f'    echo "stub up output"; exit {up_status};;\n'
            f'*" down "*) exit {down_status};;\n'
            'esac\n'
        ),
        "curl": 'printf \'%s\\n\' "$*" >> "$FAKE_CURL_LOG"\nexit 1\n',
        "sleep": "exit 0\n",
    }
    for name, body in fakes.items():
        (fake_bin / name).write_text("#!/bin/sh\n" + body, encoding="utf-8")
        (fake_bin / name).chmod(0o755)

    env = {
        "PATH": f"{fake_bin}{os.pathsep}{os.environ['PATH']}",
        "HOME": str(home),
        "TMPDIR": str(work),
        "FAKE_DOCKER_LOG": str(docker_log),
        "FAKE_CURL_LOG": str(tmp_path / "curl.log"),
        "FAKE_PINNED_COPY": str(pinned),
    }
    proc = subprocess.run(
        ["bash", str(project / "tests" / "run_all_tests.sh"), "--pytest-only"],
        capture_output=True, text=True, encoding="utf-8", env=env, timeout=60,
    )
    calls = docker_log.read_text(encoding="utf-8").splitlines() if docker_log.exists() else []
    copied = pinned.read_text(encoding="utf-8") if pinned.exists() else None
    return proc, calls, copied, list(work.iterdir())


def test_drain_dockerfile_pinned(tmp_path):
    """全部の FROM が置き換えの対象なら、版だけを固定した写しを compose に渡し、後で消す。"""
    proc, calls, copied, leftover = _run_runner_with_dockerfile(tmp_path, PRODUCT_STAGES)
    assert "固定できません" not in proc.stdout, proc.stdout
    assert any(" up " in f" {call} " for call in calls), proc.stdout + proc.stderr
    assert copied == PRODUCT_STAGES.replace("node:24-bookworm-slim", "node:24.24.0-bookworm-slim")
    assert leftover == []


def test_drain_dockerfile_passed_inline():
    """compose には、プロジェクトの外のファイルのパスではなく、写しの中身を渡す（Buildx Bake の fs.read の制限）。"""
    compose = (REPO / "tests" / "docker-compose.agent-drain.yml").read_text(encoding="utf-8")
    keys = [line.strip() for line in compose.splitlines() if line.strip().startswith("dockerfile")]
    assert keys == ["dockerfile_inline: ${ISAC_TEST_DRAIN_DOCKERFILE_INLINE:?}"]


@pytest.mark.parametrize("down_status", [0, 1], ids=["down-ok", "down-fails"])
def test_drain_dockerfile_build_failure(tmp_path, down_status):
    """ビルド・起動に失敗したら、起動を待たずに失敗にし、コンテナと一時ファイルを後始末する。"""
    proc, calls, _, leftover = _run_runner_with_dockerfile(
        tmp_path, PRODUCT_STAGES, up_status=17, down_status=down_status,
    )
    assert proc.returncode != 0, proc.stdout + proc.stderr
    assert "stub up output" in proc.stdout, proc.stdout + proc.stderr
    assert "docker compose up の終了値 17" in proc.stdout, proc.stdout + proc.stderr
    assert "ヘルスチェック待機中" not in proc.stdout, proc.stdout
    assert not (tmp_path / "curl.log").exists()
    after_up = calls[next(i for i, call in enumerate(calls) if " up " in f" {call} ") + 1:]
    assert any(call.endswith(" down -v") for call in after_up), calls
    assert leftover == []


@pytest.mark.parametrize("dockerfile", [
    # 置き換えが 0 行でも、指定の版に見える行だけが 2 行ある
    "FROM node:24-24-0-bookworm-slim AS build\nFROM node:24.24.0-bookworm-slim\n",
    "FROM node:24.24.0-bookworm-slim AS build\nFROM node:24.24.0-bookworm-slim\n",
    "FROM node:24-bookworm-slim AS build\nFROM node:24.24.0-bookworm-slim\n",
    "FROM node:24-bookworm-slim AS build\nFROM node:24-24-0-bookworm-slim\n",
    "FROM node:24-bookworm-slim AS build\nFROM alpine\n",
    "FROM node:24-bookworm-slim AS build\n  from node:24-bookworm-slim\n",
    "FROM node:24-bookworm-slim-extra\n",
    "RUN true\n",
], ids=[
    "lookalike-tags", "already-pinned", "one-already-pinned", "one-lookalike",
    "other-image", "indented-lowercase", "longer-tag", "no-from",
])
def test_drain_dockerfile_not_pinnable(tmp_path, dockerfile):
    """置き換えの対象でない FROM が 1 行でもあれば、docker を 1 度も呼ばずに失敗にする。"""
    proc, calls, copied, leftover = _run_runner_with_dockerfile(tmp_path, dockerfile)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "FROM を Node 24.24.0 に固定できません" in proc.stdout, proc.stdout + proc.stderr
    assert calls == []
    assert copied is None
    assert leftover == []


# ---- 本物のサービスを使う試験（送信役と編集の記録） ----

PROMPT = "設定の優先順を見直したい"
TEST_COMBO = {
    "permissionMode": "acceptEdits", "entry": "path", "runtimeHash": "a" * 64,
    "permissionDigest": "b" * 64, "executableSha256": "c" * 64,
    "styles": dict.fromkeys(("find", "read", "report", "none"), "heredoc"),
}
HOOK_TEST_CONFIG = {
    "holder": str(FIXTURES / "lock-holder.mjs"),
    "statusFile": None,
    "trial": {**TEST_COMBO, "record": {"v": 1, "combos": [TEST_COMBO]}},
    "stopRegistered": True,
    "entryPresent": True,
    "entry": {"kind": "path"},
    "pidFile": None,
    "timesFile": None,
}


@pytest.fixture(scope="session")
def agent_bundles(tmp_path_factory) -> dict:
    """送信役・Hook・状態の投入の入口を 1 つずつのファイルに束ねる（HTTP は使わない。autouse にしない）。"""
    esbuild = PACKAGES / "node_modules" / ".bin" / "esbuild"
    assert esbuild.exists(), "packages の依存が無い（cd packages && npm ci を先に流す）"
    out = tmp_path_factory.mktemp("agent-bundle")
    bundles = {}
    for name, source in (("drain", "drain-test-entry.ts"), ("hook", "hook-test-main.ts"), ("seed", "drain-seed-entry.ts")):
        bundles[name] = out / f"{name}.mjs"
        proc = subprocess.run(
            [str(esbuild), str(FIXTURES / source), "--bundle", "--platform=node", "--format=esm",
             f"--outfile={bundles[name]}", "--log-level=warning"],
            capture_output=True, text=True, encoding="utf-8", cwd=str(PACKAGES), timeout=60,
        )
        assert proc.returncode == 0, proc.stderr
    return bundles


def _json_or_none(raw: bytes):
    try:
        return json.loads(raw) if raw else None
    except ValueError:
        return None


@contextmanager
def _recording_relay():
    """要求と応答を記録してサービスに渡すループバックの中継。(URL, 記録, 応答を返す直前に呼ぶ関数の一覧) を返す。"""
    records: list[dict] = []
    before_reply: list = []
    upstream = requests.Session()
    upstream.trust_env = False

    class Handler(BaseHTTPRequestHandler):
        def _forward(self) -> None:
            raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            skip = ("host", "content-length", "connection", "accept-encoding")
            headers = {k: v for k, v in self.headers.items() if k.lower() not in skip}
            response = upstream.request(
                self.command, BASE_URL + self.path, data=raw or None, headers=headers,
                allow_redirects=False, timeout=30,
            )
            record = {
                "call": f"{self.command} {self.path.split('?', 1)[0]}",
                "request": _json_or_none(raw),
                "status": response.status_code,
                "response": _json_or_none(response.content),
            }
            records.append(record)
            for callback in before_reply:
                callback(record)
            self.send_response(response.status_code)
            self.send_header("Content-Type", response.headers.get("Content-Type", "application/json"))
            self.send_header("Content-Length", str(len(response.content)))
            self.end_headers()
            self.wfile.write(response.content)

        do_GET = _forward
        do_POST = _forward

        def log_message(self, *args) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}", records, before_reply
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        upstream.close()


class _Agent:
    """隔離した 1 台分の環境（利用者 A の鍵・1 つのプロジェクト）で、試験用の入口を別プロセスで動かす。"""

    def __init__(self, root: Path, bundles: dict, url: str, records: list, before_reply: list,
                 client, user_id: str, project_id: str):
        self.bundles, self.records, self.before_reply = bundles, records, before_reply
        self.client, self.user_id, self.project_id = client, user_id, project_id
        self.global_dir = root / "global"
        self.project_dir = root / "project"
        self.external_calls = root / "external-calls"
        for name in ("home", "global", "backup", "project", "bin"):
            (root / name).mkdir()
        (self.project_dir / ".isac.yaml").write_text(f"project_id: {project_id}\n", encoding="utf-8")
        for command in ("docker", "claude"):
            fake = root / "bin" / command
            fake.write_text(f'#!/bin/sh\necho "{command} $*" >> "{self.external_calls}"\nexit 1\n', encoding="utf-8")
            fake.chmod(0o755)
        config = root / "hook-test.json"
        config.write_text(json.dumps({
            **HOOK_TEST_CONFIG, "spawnedFile": str(root / "spawned"), "diagFile": str(root / "diag"),
        }), encoding="utf-8")
        self.env = {
            "PATH": f"{root / 'bin'}{os.pathsep}{os.environ['PATH']}",
            "HOME": str(root / "home"),
            "ISAC_GLOBAL_DIR": str(self.global_dir),
            "ISAC_BACKUP_DIR": str(root / "backup"),
            "CLAUDE_PROJECT_DIR": str(self.project_dir),
            "MEMORY_SERVICE_URL": url,
            "ISAC_MEMORY_API_KEY": client.api_key,
            "ISAC_CONTEXT_MODE": "index",
            "ISAC_V1_TURN_CLI": "1",
            "ISAC_HOOK_TEST_CONFIG": str(config),
            "GIT_CONFIG_NOSYSTEM": "1",
            "LANG": "C.UTF-8",
        }

    def _node(self, args: list, stdin: str | None = None) -> subprocess.CompletedProcess:
        proc = subprocess.run(
            ["node", *args], input=stdin if stdin is not None else "", env=self.env, cwd=str(self.project_dir),
            capture_output=True, text=True, encoding="utf-8", timeout=90,
        )
        assert proc.returncode == 0, proc.stdout + proc.stderr
        return proc

    def calls(self, start: int = 0) -> list[str]:
        return [r["call"] for r in self.records[start:]]

    def hook(self, event: str, payload: dict) -> str:
        """Hook の入口を 1 回動かし、標準出力を返す。"""
        payload = {"permission_mode": "acceptEdits", **payload}
        return self._node([str(self.bundles["hook"]), "claude", event], json.dumps(payload)).stdout

    def seed(self, sessions: list[dict]) -> None:
        """確定済み・送信待ちの印を作る（本人のキャッシュは /me で作る）。"""
        self._node(
            [str(self.bundles["seed"]), str(FIXTURES / "lock-holder.mjs")], json.dumps({"sessions": sessions}),
        )

    def drain(self) -> list[str]:
        """送信役を 1 回動かし、その間に届いた要求の一覧を返す。"""
        start = len(self.records)
        self._node([str(self.bundles["drain"]), "drain"])
        return self.calls(start)

    def turns(self) -> dict:
        """手元の状態にある印（印の値 → 記録）。"""
        found = {}
        for file in (self.global_dir / "state" / "runtime" / "v1" / "sessions").glob("*.json"):
            found.update(json.loads(file.read_text(encoding="utf-8"))["turns"])
        return found

    def sends(self) -> list[str]:
        return sorted(t["send"] for t in self.turns().values())

    def state_bytes(self) -> dict:
        directory = self.global_dir / "state" / "runtime" / "v1" / "sessions"
        return {file.name: file.read_bytes() for file in directory.glob("*.json")}

    def daily(self) -> dict:
        """GET /usage/daily の全部の日の合計。"""
        response = self.client.get("/usage/daily", params={"project_id": self.project_id})
        assert response.status_code == 200, response.text
        days = response.json()["days"]
        keys = ("shown", "read", "used", "skipped", "unread", "unknown", "read_outside")
        total = {key: sum(day[key] for day in days) for key in keys}
        total["turns"] = {
            status: sum(day["turns"][status] for day in days)
            for status in ("reported", "forced", "missing", "interrupted")
        }
        return total


@pytest.fixture
def agent(tmp_path, agent_bundles, user_a_client, test_users, project_with_user_a):
    """利用者 A が 1 つのプロジェクトで使う、隔離した環境。終わりに、本物の docker・claude を呼ぼうとしていないことも見る。"""
    root = tmp_path / "agent"
    root.mkdir()
    with _recording_relay() as (url, records, before_reply):
        made = _Agent(root, agent_bundles, url, records, before_reply,
                      user_a_client, test_users["user_a"].user_id, project_with_user_a)
        yield made
        assert not made.external_calls.exists(), made.external_calls.read_text(encoding="utf-8")


ZERO_TURNS = {"reported": 0, "forced": 0, "missing": 0, "interrupted": 0}


def _new_session(label: str) -> str:
    """実行ごとに違う会話の ID。サービスは利用者・会話・印で重複を除くので、同じサービスに流し直しても数え直せるようにする。"""
    return f"sess-{label}-{uuid.uuid4().hex[:8]}"


def test_drain_usage_batch(agent):
    """4 発言（報告あり・催促の後・報告なし・中断）が GET /usage/daily に入り、2 回起動しても増えない。"""
    def turn(turn_id, status, matched, report):
        scenes = ["design"] if matched else []
        return {"turn": turn_id, "status": status, "scenes": scenes,
                "matched": {memory: scenes for memory in matched}, "report": report}

    sessions = [{"sessionId": _new_session("batch"), "turns": [
        turn("abcd1234", "reported", ["m1"], {"use": ["m1"], "skip": []}),
        turn("efef1234", "forced", ["m2"], {"use": [], "skip": ["m2"]}),
        turn("abcdef12", "missing", [], None),
        turn("aaaa1234", "interrupted", ["m3"], None),
    ]}]
    expected = {
        "shown": 3, "read": 2, "used": 1, "skipped": 1, "unread": 0, "unknown": 1, "read_outside": 0,
        "turns": {"reported": 1, "forced": 1, "missing": 1, "interrupted": 1},
    }
    agent.seed(sessions)
    assert agent.daily()["turns"] == ZERO_TURNS

    assert agent.drain() == ["GET /me", "POST /usage/report"]
    results = agent.records[-1]["response"]["results"]
    assert [r["result"] for r in results] == ["accepted"] * 4, results
    assert agent.sends() == ["sent"] * 4
    assert agent.daily() == expected

    # 送り済みの印だけなら、次の起動は通信しない
    assert agent.drain() == []
    assert agent.daily() == expected

    # 受理の後に手元へ反映できなかった場合と同じく、同じ発言がもう一度届いても増えない
    agent.seed(sessions)
    assert agent.drain() == ["GET /me", "POST /usage/report"]
    assert [t["turn"] for t in agent.records[-1]["request"]["turns"]] == ["abcd1234", "efef1234", "abcdef12", "aaaa1234"]
    assert agent.sends() == ["sent"] * 4
    assert agent.daily() == expected


def test_drain_oversized(agent):
    """20 発言のまとめは 422 で何も保存されず、1 発言ずつ（1 + 20 回）で全部が受理される。送り直しても集計は変わらない。"""
    scenes = ["design", "build", "test", "review"]
    ids = [f"{n:08x}" for n in range(1, 501)]
    turns = [
        {"turn": f"{n:08x}", "status": "reported", "scenes": scenes, "matched": {memory: scenes for memory in ids},
         "report": {"use": ids[:50], "skip": ids[50:100]}}
        for n in range(1, 21)
    ]
    agent.seed([{"sessionId": _new_session("oversized"), "turns": turns}])

    saved_at_422: list[dict] = []

    def snapshot(record: dict) -> None:
        if record["call"] == "POST /usage/report" and record["status"] == 422:
            saved_at_422.append(agent.daily())

    agent.before_reply.append(snapshot)
    calls = agent.drain()

    assert calls == ["GET /me"] + ["POST /usage/report"] * 21
    posts = [r for r in agent.records if r["call"] == "POST /usage/report"]
    assert [len(p["request"]["turns"]) for p in posts] == [20] + [1] * 20
    assert [p["status"] for p in posts] == [422] + [200] * 20
    assert all(len(t["matched"]) == 500 and len(t["items"]) == 100 for t in posts[0]["request"]["turns"])
    assert len(saved_at_422) == 1
    assert saved_at_422[0]["turns"] == ZERO_TURNS and saved_at_422[0]["shown"] == 0, saved_at_422[0]
    assert [p["request"]["turns"][0] for p in posts[1:]] == posts[0]["request"]["turns"]
    assert [p["response"]["results"][0]["result"] for p in posts[1:]] == ["accepted"] * 20
    assert agent.sends() == ["sent"] * 20

    expected = {
        "shown": 10_000, "read": 2_000, "used": 1_000, "skipped": 1_000, "unread": 8_000, "unknown": 0,
        "read_outside": 0, "turns": {**ZERO_TURNS, "reported": 20},
    }
    assert agent.daily() == expected
    again = agent.client.post("/usage/report", json=posts[1]["request"])
    assert again.status_code == 200, again.text
    assert [r["result"] for r in again.json()["results"]] == ["accepted"]
    assert agent.daily() == expected


def _team_of(admin_client, user_id: str):
    response = admin_client.get("/admin/users")
    assert response.status_code == 200, response.text
    return next(u["team_id"] for u in response.json()["users"] if u["id"] == user_id)


def _set_team(admin_client, user_id: str, team_id) -> None:
    response = admin_client.patch(f"/admin/users/{user_id}", json={"team_id": team_id})
    assert response.status_code == 200, response.text


def test_drain_team_changed(agent, admin_client):
    """Hook が確定した報告は、利用者の所属が変わった後は送らず、元に戻すと届く。"""
    session = {"session_id": "sess-team"}
    assert "この発言の印" in agent.hook("UserPromptSubmit", {**session, "prompt": PROMPT})
    assert json.loads(agent.hook("Stop", {**session, "stop_hook_active": False}))["decision"] == "block"
    assert agent.hook("Stop", {**session, "stop_hook_active": True}) == ""
    [turn] = agent.turns().values()
    assert (turn["status"], turn["send"], turn.get("shown"), turn["team"]) == ("missing", "queued", True, None), turn
    assert "POST /usage/report" not in agent.calls()

    original = _team_of(admin_client, agent.user_id)
    try:
        _set_team(admin_client, agent.user_id, "team-drain-changed")
        before = agent.state_bytes()
        assert agent.drain() == ["GET /me"]
        assert agent.records[-1]["response"]["team_id"] == "team-drain-changed"
        assert agent.state_bytes() == before
        assert agent.daily()["turns"] == ZERO_TURNS
    finally:
        _set_team(admin_client, agent.user_id, original)

    assert agent.drain() == ["GET /me", "POST /usage/report"]
    assert agent.sends() == ["sent"]
    assert agent.daily()["turns"] == {**ZERO_TURNS, "missing": 1}


def _record_edit(agent, session_id: str, path: str) -> tuple[dict, dict]:
    """PostToolUse の Hook を 1 回動かし、(送られた POST /store の記録, 保存された記憶) を返す。"""
    start = len(agent.records)
    output = agent.hook("PostToolUse", {
        "session_id": session_id, "tool_name": "Write", "tool_input": {"file_path": path, "content": "x"},
        "tool_response": {"type": "create", "filePath": path},
    })
    assert output == ""
    assert agent.calls(start) == ["POST /store"]
    record = agent.records[-1]
    assert record["status"] == 200, record
    memory = agent.client.get(f"/memory/{record['response']['id']}")
    assert memory.status_code == 200, memory.text
    return record, memory.json()


def test_edit_store(agent):
    """編集の記録が受理され、出どころ・会話・場面・分類・タグが読める。"""
    # ディレクトリの語で分類が決まるので、一時ディレクトリではなく固定の名前のパスにする（ファイルは読まれない）
    _, memory = _record_edit(agent, "sess-edit", "/work/app/docs/a.ts")
    assert memory["source"] == "hook:post-edit"
    assert memory["session_id"] == "sess-edit"
    assert memory["scenes"] == ["build"]
    assert memory["category"] == "docs"
    assert memory["tags"] == ["javascript"]
    assert (memory["type"], memory["scope"], memory["scope_id"]) == ("work", "project", agent.project_id)
    assert memory["created_by"] == agent.user_id


@pytest.mark.parametrize("name, tag", [
    ("a.ts", "javascript"), ("README", "file-edit"), ("a.c", "c"), ("b.other", "file-edit"),
])
def test_edit_store_tags_without_warning(agent, name, tag):
    """タグが空になりうる種類でも、応答に警告が出ず、タグが 1 つ付く。"""
    record, memory = _record_edit(agent, "sess-edit-tags", f"/work/app/{name}")
    assert not record["response"].get("warnings"), record["response"]
    assert memory["tags"] == [tag]

"""
送信役（drain）の試験

送信役の試験専用のサービス（tests/docker-compose.agent-drain.yml。認証あり・8202・Node の版を固定）に向けて流す。
tests/run_all_tests.sh が、独立した pytest で、次の環境変数を渡して流す:
  ISAC_TEST_URL                    サービスの URL
  ISAC_TEST_SERVICE_NODE           起動したコンテナで実測した Node の版
  ISAC_TEST_SERVICE_NODE_EXPECTED  指定した Node の版
実測が指定と違えば、最初の要求の前に ERROR にする（製品の失敗ではないので FAILED と分ける。SKIPPED にもしない）。
"""

import json
import os
import re
import shutil
import subprocess
import sys
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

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


def _run_runner_with_dockerfile(tmp_path: Path, dockerfile: str):
    """run_all_tests.sh の写しを、指定の Dockerfile を持つ仮のプロジェクトで流す。

    docker・curl・sleep は偽物にする（コンテナも通信も起こさない）。curl は常に失敗するので、
    版の固定を通った実行は、起動待ちの時間切れで終わる。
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
            'case " $* " in *" up "*) cp "$ISAC_TEST_DRAIN_DOCKERFILE" "$FAKE_PINNED_COPY";; esac\n'
        ),
        "curl": "exit 1\n",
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

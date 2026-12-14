"""
Claude のスキルと Codex の CLI（isac memory --json --agent codex）の記憶の往復の試験

認証ありのテスト用サービス（REQUIRE_AUTH=true）に向けて流す（tests/run_all_tests.sh が ISAC_TEST_URL を渡す）。
packages/dist/cli.mjs（ビルド済み）と Node 24 以上が要る。
接続設定は一時 HOME に置き、本人の設定・普段使いの記憶には触れない。
"""

import json
import os
import subprocess
import tempfile
import uuid
from pathlib import Path

import pytest

from conftest import BASE_URL

ISAC_BIN = Path(__file__).resolve().parent.parent / "bin" / "isac"


def _make_home(api_key: str) -> Path:
    """接続先とキーを書いた一時 HOME を作る。"""
    home = Path(tempfile.mkdtemp(prefix="isac-rt-home-"))
    (home / ".isac").mkdir()
    (home / ".isac" / "config.yaml").write_text(
        f"memory_service_url: {BASE_URL}\nmemory_api_key: {api_key}\n", encoding="utf-8"
    )
    return home


def _make_project_dir(project_id: str) -> Path:
    """.isac.yaml だけを置いた一時プロジェクトを作る。"""
    d = Path(tempfile.mkdtemp(prefix="isac-rt-proj-"))
    (d / ".isac.yaml").write_text(f"project_id: {project_id}\n", encoding="utf-8")
    return d


def run_isac_memory(home: Path, project_dir: Path, request: dict) -> tuple[int, dict | None, str]:
    """isac memory --json --agent codex を 1 回呼ぶ。(終了コード, 応答の JSON, 標準出力の生の文字列) を返す。"""
    env = {k: v for k, v in os.environ.items()
           if k not in ("ISAC_MEMORY_API_KEY", "MEMORY_SERVICE_URL", "ISAC_GLOBAL_DIR")}
    env["HOME"] = str(home)
    proc = subprocess.run(
        [str(ISAC_BIN), "memory", "--json", "--agent", "codex"],
        input=json.dumps(request), capture_output=True, text=True, env=env,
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
    assert body["ok"] is False and body["error"]["code"] in ("DENIED", "NOT_FOUND", "AUTH")
    assert content not in raw

"""
scripts/make-worker-secrets.py（タグでのデプロイが、Worker の secret を検査して Worker ごとの JSON を作る）のテスト。

実行: pytest tests/test_make_worker_secrets.py
"""

import importlib.util
import json
import os
import stat
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "make-worker-secrets.py"
NAMES = ("ADMIN_API_KEY", "SESSION_SECRET", "MEMORY_SERVICE_URL")
GOOD = {
    "ADMIN_API_KEY": "a" * 40,
    "SESSION_SECRET": "s" * 32,
    "MEMORY_SERVICE_URL": "https://isac-memory.example.workers.dev",
}


@pytest.fixture
def M():
    spec = importlib.util.spec_from_file_location("make_worker_secrets", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_splits_per_worker(M):
    mem, web = M.build_secrets(GOOD)
    assert mem == {"ADMIN_API_KEY": "a" * 40}
    assert web == {"SESSION_SECRET": "s" * 32, "MEMORY_SERVICE_URL": GOOD["MEMORY_SERVICE_URL"]}


@pytest.mark.parametrize("name", NAMES)
def test_rejects_missing(M, name):
    missing = {k: v for k, v in GOOD.items() if k != name}
    for env in (missing, {**GOOD, name: ""}):
        with pytest.raises(ValueError, match=name):
            M.build_secrets(env)


def test_session_secret_length_boundary(M):
    with pytest.raises(ValueError, match="SESSION_SECRET"):
        M.build_secrets({**GOOD, "SESSION_SECRET": "s" * 31})
    M.build_secrets({**GOOD, "SESSION_SECRET": "s" * 32})


@pytest.mark.parametrize(
    "url",
    ["http://x.example", "https://", "isac.example", "ftp://x.example", " https://x.example", "https:///path"],
)
def test_rejects_bad_url(M, url):
    with pytest.raises(ValueError, match="MEMORY_SERVICE_URL"):
        M.build_secrets({**GOOD, "MEMORY_SERVICE_URL": url})


@pytest.mark.parametrize(
    "url",
    ["https://exa mple.com", "https://x.dev:99999", "https://x.dev?a=1", "https://x.dev#f", "https://x.dev/?a=1#f"],
)
def test_rejects_url_that_breaks_path_join(M, url):
    # 管理画面は「URL + パス」で呼ぶので、途中の空白・不正なポート・クエリ・フラグメントがあるとデプロイは通ってもログインが 502 になる
    with pytest.raises(ValueError, match="MEMORY_SERVICE_URL"):
        M.build_secrets({**GOOD, "MEMORY_SERVICE_URL": url})


@pytest.mark.parametrize("url", ["https://user:pw@x.dev", "https://user@x.dev", "https://:pw@x.dev"])
def test_rejects_url_with_credentials(M, url):
    with pytest.raises(ValueError, match="MEMORY_SERVICE_URL"):
        M.build_secrets({**GOOD, "MEMORY_SERVICE_URL": url})


def test_accepts_url_with_valid_port(M):
    M.build_secrets({**GOOD, "MEMORY_SERVICE_URL": "https://x.dev:8443"})


def test_accepts_url_with_path_and_trailing_slash(M):
    _, web = M.build_secrets({**GOOD, "MEMORY_SERVICE_URL": "https://x.example/base/"})
    assert web["MEMORY_SERVICE_URL"] == "https://x.example/base/"


@pytest.mark.parametrize("name", NAMES)
@pytest.mark.parametrize("wrap", [lambda v: v + "\n", lambda v: " " + v, lambda v: v + "\t", lambda v: v + "\r\n"])
def test_rejects_surrounding_whitespace(M, name, wrap):
    with pytest.raises(ValueError, match=name):
        M.build_secrets({**GOOD, name: wrap(GOOD[name])})


@pytest.mark.parametrize("bad", ["a\x85b" + "a" * 30, "a\u2028b" + "a" * 30, "a\u2029b" + "a" * 30, "a\x00b" + "a" * 30, "a\nb" + "a" * 30, "a\x7fb" + "a" * 30, "a\x1bb" + "a" * 30])
def test_rejects_control_chars_inside(M, bad):
    with pytest.raises(ValueError, match="ADMIN_API_KEY"):
        M.build_secrets({**GOOD, "ADMIN_API_KEY": bad})


def _run(tmp_path, env_values, nargs=2):
    env = {k: v for k, v in os.environ.items() if k not in NAMES}
    env.update(env_values)
    mem = tmp_path / "memory-secrets.json"
    web = tmp_path / "web-secrets.json"
    args = [str(mem), str(web)][:nargs]
    r = subprocess.run([sys.executable, str(SCRIPT), *args], env=env, capture_output=True, text=True)
    return r, mem, web


def test_special_chars_roundtrip(tmp_path):
    key = 'x$HOME"\\y日本語 ${PATH}' + "a" * 20
    secret = "$" * 16 + '"\\' * 8 + "ü" * 8
    r, mem, web = _run(tmp_path, {**GOOD, "ADMIN_API_KEY": key, "SESSION_SECRET": secret})
    assert r.returncode == 0, r.stderr
    assert json.loads(mem.read_text(encoding="utf-8")) == {"ADMIN_API_KEY": key}
    assert json.loads(web.read_text(encoding="utf-8"))["SESSION_SECRET"] == secret


def test_cli_writes_files_mode_600(tmp_path):
    r, mem, web = _run(tmp_path, GOOD)
    assert r.returncode == 0, r.stderr
    for p in (mem, web):
        assert stat.S_IMODE(p.stat().st_mode) == 0o600
    assert GOOD["ADMIN_API_KEY"] not in r.stdout + r.stderr
    assert GOOD["SESSION_SECRET"] not in r.stdout + r.stderr


def test_cli_overwrites_existing_file_with_mode_600(tmp_path):
    mem = tmp_path / "memory-secrets.json"
    mem.write_text("old", encoding="utf-8")
    mem.chmod(0o644)
    r, mem, _ = _run(tmp_path, GOOD)
    assert r.returncode == 0, r.stderr
    assert stat.S_IMODE(mem.stat().st_mode) == 0o600
    assert json.loads(mem.read_text(encoding="utf-8")) == {"ADMIN_API_KEY": GOOD["ADMIN_API_KEY"]}


def test_cli_missing_writes_nothing(tmp_path):
    values = {k: v for k, v in GOOD.items() if k != "MEMORY_SERVICE_URL"}
    r, mem, web = _run(tmp_path, values)
    assert r.returncode == 1
    assert "MEMORY_SERVICE_URL" in r.stderr
    assert not mem.exists() and not web.exists()


def test_error_does_not_print_values(tmp_path):
    values = {**GOOD, "ADMIN_API_KEY": "admin-looking-value-0123456789", "SESSION_SECRET": "short-secret-value"}
    r, mem, web = _run(tmp_path, values)
    assert r.returncode == 1
    out = r.stdout + r.stderr
    assert "admin-looking-value-0123456789" not in out
    assert "short-secret-value" not in out
    assert not mem.exists() and not web.exists()


def test_cli_wrong_arg_count(tmp_path):
    r, mem, _ = _run(tmp_path, GOOD, nargs=1)
    assert r.returncode == 1
    assert not mem.exists()

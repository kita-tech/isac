"""
scripts/make-prod-wrangler.py（wrangler.toml の database_id を本番の値に置き換えた写しを作る）のテスト。

実行: pytest tests/test_make_prod_wrangler.py
"""

import importlib.util
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "make-prod-wrangler.py"
SRC = ROOT / "memory-service" / "wrangler.toml"
GOOD = "0123abcd-4567-89ef-0123-456789abcdef"


@pytest.fixture
def M():
    spec = importlib.util.spec_from_file_location("make_prod_wrangler", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_replaces_only_database_id(M):
    text = SRC.read_text(encoding="utf-8")
    out = M.make_prod_config(text, GOOD)
    assert f'database_id = "{GOOD}"' in out
    assert "00000000-0000-0000-0000-000000000000" not in out
    changed = [(a, b) for a, b in zip(text.splitlines(), out.splitlines()) if a != b]
    assert len(changed) == 1
    assert len(text.splitlines()) == len(out.splitlines())


def test_uppercase_id_is_lowercased(M):
    out = M.make_prod_config(SRC.read_text(encoding="utf-8"), GOOD.upper())
    assert f'database_id = "{GOOD}"' in out


@pytest.mark.parametrize("bad", ["", "abc", GOOD + "\n", 'x"y', GOOD[:-1], GOOD + "0", " " + GOOD])
def test_rejects_non_uuid(M, bad):
    with pytest.raises(ValueError):
        M.make_prod_config(SRC.read_text(encoding="utf-8"), bad)


def test_rejects_zero_or_two_lines(M):
    with pytest.raises(ValueError):
        M.make_prod_config('name = "x"\n', GOOD)
    two = 'database_id = "a"\ndatabase_id = "b"\n'
    with pytest.raises(ValueError):
        M.make_prod_config(two, GOOD)


def _run(tmp_path, env_id):
    env = {k: v for k, v in os.environ.items() if k != "D1_DATABASE_ID"}
    if env_id is not None:
        env["D1_DATABASE_ID"] = env_id
    out = tmp_path / "wrangler.prod.toml"
    r = subprocess.run([sys.executable, str(SCRIPT), str(SRC), str(out)], env=env, capture_output=True, text=True)
    return r, out


def test_cli_writes_file(tmp_path):
    r, out = _run(tmp_path, GOOD)
    assert r.returncode == 0, r.stderr
    assert f'database_id = "{GOOD}"' in out.read_text(encoding="utf-8")
    assert GOOD not in r.stdout + r.stderr


def test_cli_fails_without_env(tmp_path):
    r, out = _run(tmp_path, None)
    assert r.returncode == 1
    assert not out.exists()


def test_cli_error_does_not_echo_value(tmp_path):
    r, out = _run(tmp_path, "secret-looking-value")
    assert r.returncode == 1
    assert "secret-looking-value" not in r.stdout + r.stderr
    assert not out.exists()

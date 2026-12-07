"""pytest のテストが、流す人の個人の設定から切り離されていることを確かめる（tests/conftest.py）。

本番に向けた MEMORY_SERVICE_URL・本物のキー（ISAC_MEMORY_API_KEY・~/.isac/config.yaml）が残ると、
テストが本番に書き込む・テスト用の Memory Service に本物のキーが送られて落ちるため。
"""

import os
import subprocess
import sys
from pathlib import Path


def test_personal_env_vars_are_removed():
    """キーと接続先の環境変数が消えている"""
    for name in ("ISAC_MEMORY_API_KEY", "MEMORY_SERVICE_URL", "NOTION_API_TOKEN", "CONTEXT7_API_KEY"):
        assert name not in os.environ, name


def test_global_dir_is_not_the_real_one():
    """ISAC_GLOBAL_DIR は本人の ~/.isac ではない、一時的なディレクトリ"""
    global_dir = Path(os.environ["ISAC_GLOBAL_DIR"])
    assert global_dir.resolve() != (Path.home() / ".isac").resolve()
    assert global_dir.name.startswith("isac-test-global-")
    assert global_dir.is_dir()
    assert not (global_dir / "config.yaml").exists()


def test_conftest_removes_personal_settings_given_to_the_process():
    """本人の設定（キー・本番の URL・~/.isac）を渡したプロセスでも、conftest を読むと切り離される

    このテストを流す環境に本人の設定が無いと上の 2 つは必ず通るので、子のプロセスに目印を渡して確かめる。
    """
    env = dict(os.environ, ISAC_MEMORY_API_KEY="KEY_SENTINEL", MEMORY_SERVICE_URL="https://prod.example.dev",
               NOTION_API_TOKEN="N_SENTINEL", CONTEXT7_API_KEY="C_SENTINEL", ISAC_GLOBAL_DIR=str(Path.home() / ".isac"))
    code = ("import os, conftest, json; print(json.dumps({k: os.environ.get(k) for k in "
            "('ISAC_MEMORY_API_KEY', 'MEMORY_SERVICE_URL', 'NOTION_API_TOKEN', 'CONTEXT7_API_KEY', 'ISAC_GLOBAL_DIR')}))")
    out = subprocess.run([sys.executable, "-c", code], cwd=Path(__file__).parent, env=env,
                         capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    import json
    got = json.loads(out.stdout.strip().splitlines()[-1])
    assert got["ISAC_MEMORY_API_KEY"] is None
    assert got["MEMORY_SERVICE_URL"] is None
    assert got["NOTION_API_TOKEN"] is None
    assert got["CONTEXT7_API_KEY"] is None
    assert Path(got["ISAC_GLOBAL_DIR"]).name.startswith("isac-test-global-")

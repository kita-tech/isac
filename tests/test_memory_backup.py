"""
.claude/hooks/memory-backup.py（記憶のデータベースのバックアップ）のテスト。docker はスタブに差し替える（Memory Service は不要）。

実行: pytest tests/test_memory_backup.py
"""

import gzip
import importlib.util
import os
import sqlite3
import stat
import subprocess
import sys
import time
from pathlib import Path

import pytest

HOOKS = Path(__file__).resolve().parent.parent / ".claude" / "hooks"


def make_db(path: Path, rows: int = 3) -> None:
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT)")
    conn.executemany("INSERT INTO memories VALUES (?, ?)", [(f"m{i}", f"c{i}") for i in range(rows)])
    conn.commit()
    conn.close()


@pytest.fixture
def env(tmp_path, monkeypatch):
    """docker のスタブ: コンテナの /data/memory.db と /tmp を、手元の一時ディレクトリに置き換える"""
    container_root = tmp_path / "container"
    (container_root / "data").mkdir(parents=True)
    (container_root / "tmp").mkdir()
    make_db(container_root / "data" / "memory.db")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    stub = bin_dir / "docker"
    stub.write_text(f"""#!{sys.executable}
import os, shutil, subprocess, sys
ROOT = {str(container_root)!r}
args = sys.argv[1:]
open({str(tmp_path / "calls.txt")!r}, "a").write(" ".join(args) + "\\n")
if os.path.exists({str(tmp_path / "stopped")!r}) and args[0] == "inspect":
    print("false"); sys.exit(0)
if args[0] == "inspect":
    print("true"); sys.exit(0)
if args[0] == "exec" and args[2] == "node":
    # コンテナの中の node の代わり。古い（Python の）コンテナを真似るときは「node が無い」で失敗させる
    if os.path.exists({str(tmp_path / "python-container")!r}):
        sys.stderr.write("exec: node: not found\\n"); sys.exit(127)
    assert args[3:5] == ["--no-warnings", "-e"] and "backup(" in args[5], args
    src, dst = ROOT + args[6], ROOT + args[7]
    import sqlite3
    if not os.path.exists(src):
        sys.stderr.write("unable to open database file\\n"); sys.exit(1)
    s = sqlite3.connect(src); d = sqlite3.connect(dst); s.backup(d); d.close(); s.close()
    sys.exit(0)
if args[0] == "exec" and args[2] == "python3":
    code, src, dst = args[4], ROOT + args[5], ROOT + args[6]
    if not os.path.exists(src):   # 本物の sqlite3.connect は空の DB を作ってしまうので、ここで失敗にする
        sys.stderr.write("python: unable to open database file\\n"); sys.exit(1)
    sys.exit(subprocess.run([sys.executable, "-c", code, src, dst]).returncode)
if args[0] == "exec" and args[2] == "rm":
    p = ROOT + args[-1]
    if os.path.exists(p): os.remove(p)
    sys.exit(0)
if args[0] == "cp":
    src = ROOT + args[1].split(":", 1)[1]
    shutil.copy(src, args[2]); sys.exit(0)
sys.exit(2)
""")
    stub.chmod(stub.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("PATH", f"{bin_dir}:{os.environ['PATH']}")
    monkeypatch.setenv("ISAC_GLOBAL_DIR", str(tmp_path / "isac"))
    monkeypatch.setenv("ISAC_BACKUP_DIR", str(tmp_path / "backups"))
    monkeypatch.setenv("ISAC_BACKUP_LOG", str(tmp_path / "backup.log"))
    spec = importlib.util.spec_from_file_location("backup", HOOKS / "memory-backup.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return {"B": mod, "tmp": tmp_path, "root": container_root}


def test_backup_creates_verified_gzip_with_private_permissions(env):
    B = env["B"]
    assert B.main(["--quiet"]) == 0
    files = B.backups()
    assert len(files) == 1 and files[0].name.startswith("memory-") and files[0].name.endswith(".db.gz")
    assert stat.S_IMODE(files[0].stat().st_mode) == 0o600
    assert stat.S_IMODE(B.BACKUP_DIR.stat().st_mode) == 0o700
    restored = env["tmp"] / "restored.db"
    restored.write_bytes(gzip.decompress(files[0].read_bytes()))
    assert sqlite3.connect(restored).execute("SELECT COUNT(*) FROM memories").fetchone()[0] == 3
    assert "ok: memory-" in B.LOG_FILE.read_text() and "記憶 3 件" in B.LOG_FILE.read_text()
    assert not list((env["root"] / "tmp").iterdir())   # コンテナの中の一時ファイルは消す


def test_prune_keeps_newest(env, monkeypatch):
    B = env["B"]
    B.BACKUP_DIR.mkdir(parents=True)
    for i in range(5):
        (B.BACKUP_DIR / f"memory-2026010{i}-000000.db.gz").write_bytes(b"x")
    (B.BACKUP_DIR / "other.txt").write_text("keep")   # 名前の形が違うものは消さない
    assert B.main(["--keep", "3", "--quiet"]) == 0
    names = [p.name for p in B.backups()]
    # 新しく取った 1 個と、古いもののうち新しい 2 個が残る
    assert len(names) == 3 and names[1:] == ["memory-20260104-000000.db.gz", "memory-20260103-000000.db.gz"]
    assert (B.BACKUP_DIR / "other.txt").exists()


def test_keep_from_config(env):
    B = env["B"]
    (B.ISAC_GLOBAL_DIR).mkdir(parents=True)
    (B.ISAC_GLOBAL_DIR / "config.yaml").write_text("memory_backup_keep: 2\n")
    B.BACKUP_DIR.mkdir(parents=True)
    for i in range(4):
        (B.BACKUP_DIR / f"memory-2026010{i}-000000.db.gz").write_bytes(b"x")
    B.main(["--quiet"])
    assert len(B.backups()) == 2


def test_if_older_than_skips_recent(env):
    B = env["B"]
    B.main(["--quiet"])
    calls_before = (env["tmp"] / "calls.txt").read_text().count("\n")
    assert B.main(["--if-older-than-hours", "24", "--quiet"]) == 0
    assert (env["tmp"] / "calls.txt").read_text().count("\n") == calls_before   # docker を呼ばない
    old = time.time() - 25 * 3600
    os.utime(B.backups()[0], (old, old))
    time.sleep(1)   # ファイル名の秒が変わるように
    B.main(["--if-older-than-hours", "24", "--quiet"])
    assert len(B.backups()) == 2


def test_container_not_running_is_skipped(env):
    B = env["B"]
    (env["tmp"] / "stopped").write_text("")
    assert B.main(["--quiet"]) == 0
    assert B.backups() == [] and "skip: コンテナ isac-memory が動いていない" in B.LOG_FILE.read_text()


def test_no_docker_is_skipped(env, monkeypatch):
    B = env["B"]
    monkeypatch.setenv("PATH", "/nonexistent")
    assert B.main(["--quiet"]) == 0
    assert "skip: docker が無い" in B.LOG_FILE.read_text()


def test_corrupted_snapshot_is_not_kept(env):
    B = env["B"]
    (env["root"] / "data" / "memory.db").write_bytes(b"SQLite format 3\x00" + b"\x00" * 200)
    assert B.main(["--quiet"]) == 1
    assert B.backups() == [] and "error:" in B.LOG_FILE.read_text()


def test_list(env, capsys):
    B = env["B"]
    B.main(["--quiet"])
    capsys.readouterr()
    B.main(["--list"])
    assert "memory-" in capsys.readouterr().out


def test_keep_from_config_with_comment(env):
    """行末コメント付きの memory_backup_keep も読める（以前は '2 # 世代' を数値にできず失敗した）"""
    B = env["B"]
    (B.ISAC_GLOBAL_DIR).mkdir(parents=True)
    (B.ISAC_GLOBAL_DIR / "config.yaml").write_text("memory_backup_keep: 2   # 残す世代\r\n")
    B.BACKUP_DIR.mkdir(parents=True)
    for i in range(4):
        (B.BACKUP_DIR / f"memory-2026010{i}-000000.db.gz").write_bytes(b"x")
    assert B.main(["--quiet"]) == 0
    assert len(B.backups()) == 2


def test_old_python_container_falls_back_to_python(env):
    """Memory Service を作り直していない（Python 版のイメージのままの）コンテナには node が無い。python3 で写しを作る"""
    B = env["B"]
    (env["tmp"] / "python-container").write_text("")
    assert B.main([]) == 0
    calls = (env["tmp"] / "calls.txt").read_text()
    assert " node " in calls and " python3 " in calls
    assert len(B.backups()) == 1


def test_backup_failure_reports_both_errors(env):
    """node でも python3 でも写しを作れなければ失敗（バックアップは残さない）"""
    B = env["B"]
    (env["tmp"] / "python-container").write_text("")
    (env["root"] / "data" / "memory.db").unlink()
    assert B.main([]) != 0
    log = B.LOG_FILE.read_text()
    assert "node: not found" in log and "python: unable to open database file" in log   # 両方の理由が残る
    assert B.backups() == []


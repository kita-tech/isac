#!/usr/bin/env python3
"""
Memory Service のデータベース（memory.db）のバックアップ。

自動要約（docs/DESIGN_auto_summary.md）で AI が記憶を書いたり置き換えたりするようになったので、定期的に写しを残す。

- 取り方: 動いているコンテナの中で SQLite のバックアップ機能（Connection.backup）を使って整合した写しを作り、docker cp で取り出す
  （書き込み中のファイルをそのままコピーすると、途中の状態を写すおそれがあるため）
- 置き場所: ~/.isac/backups/memory-YYYYmmdd-HHMMSS.db.gz（Docker のボリュームの外。ボリュームが失われても残る）
- 確認: 取り出した写しに PRAGMA integrity_check をかけ、ok でなければ残さない
- 世代: 新しいものから keep 個を残し、古いものは消す（既定 14。config.yaml の memory_backup_keep）
- 自動: on-session-start.sh が --if-older-than-hours 24 で裏で起動する（最後のバックアップから 24 時間たっていなければ何もしない）
- 結果は ~/.isac/logs/memory-backup.log に残す

使い方:
  python3 memory-backup.py                         # すぐ取る
  python3 memory-backup.py --if-older-than-hours 24
  python3 memory-backup.py --list
"""

from __future__ import annotations

import argparse
import gzip
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

ISAC_GLOBAL_DIR = Path(os.environ.get("ISAC_GLOBAL_DIR", str(Path.home() / ".isac")))
BACKUP_DIR = Path(os.environ.get("ISAC_BACKUP_DIR", str(ISAC_GLOBAL_DIR / "backups")))
LOG_FILE = Path(os.environ.get("ISAC_BACKUP_LOG", str(ISAC_GLOBAL_DIR / "logs" / "memory-backup.log")))
DEFAULT_CONTAINER = os.environ.get("ISAC_MEMORY_CONTAINER", "isac-memory")
DB_PATH_IN_CONTAINER = os.environ.get("ISAC_MEMORY_DB_PATH", "/data/memory.db")
DEFAULT_KEEP = 14
NAME_RE = re.compile(r"^memory-\d{8}-\d{6}\.db\.gz$")


def log(msg: str) -> None:
    try:
        LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        with LOG_FILE.open("a", encoding="utf-8") as f:
            f.write(f"{datetime.now(timezone.utc).isoformat()} {msg}\n")
    except OSError:
        pass


def _strip_config_value(raw: str) -> str:
    """config.yaml の値から、行末のコメント（空白のあとの #...）・前後の空白・引用符を取り除く"""
    return re.sub(r"\s+#.*$", "", raw).strip().strip("\"'")


def config_value(key: str) -> str:
    try:
        for line in (ISAC_GLOBAL_DIR / "config.yaml").read_text(encoding="utf-8").splitlines():
            m = re.match(rf"^{re.escape(key)}:\s*(.*?)\s*$", line)
            if m:
                return _strip_config_value(m.group(1))
    except OSError:
        pass
    return ""


def backups() -> list[Path]:
    """残っているバックアップ（新しい順）"""
    if not BACKUP_DIR.is_dir():
        return []
    return sorted((p for p in BACKUP_DIR.iterdir() if NAME_RE.match(p.name)), key=lambda p: p.name, reverse=True)


def latest_age_hours() -> float | None:
    found = backups()
    return (time.time() - found[0].stat().st_mtime) / 3600 if found else None


def docker(*args: str, timeout: int = 120) -> subprocess.CompletedProcess:
    return subprocess.run(["docker", *args], capture_output=True, text=True, timeout=timeout)


# コンテナの中で整合した写しを作るコード（SQLite のオンラインバックアップ。書き込み中でも壊れない）
NODE_BACKUP = ('const {DatabaseSync,backup}=require("node:sqlite");const s=new DatabaseSync(process.argv[1],{readOnly:true});'
               'backup(s,process.argv[2]).then(()=>s.close()).catch(e=>{console.error(e.message);process.exit(1)})')
PYTHON_BACKUP = "import sqlite3,sys; s=sqlite3.connect(sys.argv[1]); d=sqlite3.connect(sys.argv[2]); s.backup(d); d.close(); s.close()"


def snapshot(container: str, dest: Path) -> None:
    """コンテナの中で整合した写しを作り、dest に取り出す。失敗は例外"""
    tmp_in = f"/tmp/isac-backup-{os.getpid()}.db"
    r = docker("exec", container, "node", "--no-warnings", "-e", NODE_BACKUP, DB_PATH_IN_CONTAINER, tmp_in)
    if r.returncode != 0:
        # Memory Service を作り直していない（Python 版のイメージのままの）コンテナには node が無いので、python3 で作る
        first_error = r.stderr.strip()[:300]
        r = docker("exec", container, "python3", "-c", PYTHON_BACKUP, DB_PATH_IN_CONTAINER, tmp_in)
        if r.returncode != 0:
            raise RuntimeError(f"コンテナの中での写しの作成に失敗: {first_error} / {r.stderr.strip()[:300]}")
    try:
        r = docker("cp", f"{container}:{tmp_in}", str(dest))
        if r.returncode != 0:
            raise RuntimeError(f"docker cp に失敗: {r.stderr.strip()[:300]}")
    finally:
        docker("exec", container, "rm", "-f", tmp_in)


def integrity_ok(path: Path) -> tuple[bool, int]:
    """PRAGMA integrity_check が ok か、と記憶の件数"""
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        ok = conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        count = conn.execute("SELECT COUNT(*) FROM memories").fetchone()[0] if ok else 0
        return ok, count
    finally:
        conn.close()


def prune(keep: int) -> list[Path]:
    removed = []
    for p in backups()[keep:]:
        p.unlink(missing_ok=True)
        removed.append(p)
    return removed


def run_backup(container: str, keep: int) -> str:
    if shutil.which("docker") is None:
        return "skip: docker が無い"
    r = docker("inspect", "-f", "{{.State.Running}}", container, timeout=15)
    if r.returncode != 0 or r.stdout.strip() != "true":
        return f"skip: コンテナ {container} が動いていない"
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    os.chmod(BACKUP_DIR, 0o700)   # 記憶には社内の知見が入るので、本人だけが読めるようにする
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    with tempfile.TemporaryDirectory() as td:
        raw = Path(td) / "memory.db"
        snapshot(container, raw)
        ok, count = integrity_ok(raw)
        if not ok:
            raise RuntimeError("取り出した写しの integrity_check が ok でない（残さない）")
        out = BACKUP_DIR / f"memory-{stamp}.db.gz"
        with raw.open("rb") as src, gzip.open(out, "wb") as dst:
            shutil.copyfileobj(src, dst)
        os.chmod(out, 0o600)
    removed = prune(keep)
    return f"ok: {out.name}（記憶 {count} 件、{out.stat().st_size // 1024} KB）、古いもの {len(removed)} 個を削除"


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description="Memory Service のデータベースのバックアップ")
    ap.add_argument("--if-older-than-hours", type=float, default=None, help="最後のバックアップがこれより新しければ何もしない")
    ap.add_argument("--keep", type=int, default=None, help=f"残す世代の数（既定 {DEFAULT_KEEP}。config.yaml の memory_backup_keep）")
    ap.add_argument("--container", default=DEFAULT_CONTAINER)
    ap.add_argument("--list", action="store_true", help="残っているバックアップを表示する")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args(argv)

    if args.list:
        for p in backups():
            print(f"{p}  {p.stat().st_size // 1024} KB")
        return 0
    if args.if_older_than_hours is not None:
        age = latest_age_hours()
        if age is not None and age < args.if_older_than_hours:
            return 0
    keep = args.keep if args.keep is not None else int(config_value("memory_backup_keep") or DEFAULT_KEEP)
    keep = max(1, keep)
    try:
        result = run_backup(args.container, keep)
    except Exception as e:  # noqa: BLE001 — 失敗はログと終了コードで知らせる
        result = f"error: {e}"
    log(result)
    if not args.quiet:
        print(result)
    return 1 if result.startswith("error") else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

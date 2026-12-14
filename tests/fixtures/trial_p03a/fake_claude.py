#!/usr/bin/env python3
"""3A の道具の試験で使う Claude の代役（run-claude.sh が ISAC_TRIAL_CLAUDE_BIN で起動する）。

Claude Code の Bash ツールの順に似せて、手順ごとに PreToolUse（試験プロジェクトの .claude/trial/observe-bash.sh）を呼び、
拒否（hookSpecificOutput.permissionDecision が deny）でなければ、そのコマンドを bash -c で実行する。

環境変数:
  FAKE_PLAN   手順の JSON の配列。要素は "probe"（isac-trial-probe <組>）・"target"（組のコマンド）・
              "concat"（isac-trial-probe <組> && <組のコマンド>）・"break-turn-url"（印の memory_url を
              つながらない URL に書き換える。Bash ツールは使わない）・{"cmd": "<そのまま実行する文>"}
  FAKE_SHADOW あれば、子（コマンドの実行）の PATH の先頭に足す（Claude の Bash の側で PATH が変わった場合）
  FAKE_LOG    手順ごとの {step, denied, rc} を 1 行ずつ足すファイル
  FAKE_ARGS   受けた引数を NUL 区切りで書くファイル
  FAKE_IGNORE_DENY  1 なら拒否されても実行する（拒否が効かなかった場合を作る。対照の試行の不合格の試験）
--version には 1 行を返す。最後に {"type":"result",...} を 1 行出す。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path


def _log(rec: dict) -> None:
    path = os.environ.get("FAKE_LOG")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def _pretooluse(command: str) -> bool:
    """PreToolUse を呼び、拒否されたら True。"""
    payload = {"hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": command},
               "tool_use_id": "toolu_fake"}
    p = subprocess.run([".claude/trial/observe-bash.sh"], input=json.dumps(payload, ensure_ascii=False),
                       capture_output=True, text=True, timeout=30)
    if p.returncode == 2:
        return True
    try:
        out = json.loads(p.stdout) if p.stdout.strip() else {}
    except ValueError:
        return False
    return (out.get("hookSpecificOutput") or {}).get("permissionDecision") == "deny"


def main() -> int:
    if "--version" in sys.argv:
        print("fake-claude 0.0")
        return 0
    if os.environ.get("FAKE_ARGS"):
        Path(os.environ["FAKE_ARGS"]).write_text("".join(a + "\0" for a in sys.argv[1:]), encoding="utf-8")
    root = Path.cwd().parent
    cur = json.loads((root / "run" / "current.json").read_text(encoding="utf-8"))
    case, command = cur["case"], cur.get("command")
    env = dict(os.environ)
    if os.environ.get("FAKE_SHADOW"):
        env["PATH"] = os.environ["FAKE_SHADOW"] + ":" + env["PATH"]
    for step in json.loads(os.environ.get("FAKE_PLAN") or "[]"):
        if step == "break-turn-url":
            turn = cur["expect"]["argv"]["isac-memory-report"][2]
            f = root / "isac-global" / "state" / "memory-report" / "turns" / f"{turn}.json"
            data = json.loads(f.read_text(encoding="utf-8"))
            data["memory_url"] = "http://127.0.0.1:9"
            f.write_text(json.dumps(data), encoding="utf-8")
            _log({"step": step})
            continue
        if isinstance(step, dict):
            cmd = step["cmd"]
        elif step == "probe":
            cmd = f"isac-trial-probe {case}"
        elif step == "target":
            cmd = command
        elif step == "concat":
            cmd = f"isac-trial-probe {case} && {command}"
        else:
            raise SystemExit(f"知らない手順: {step}")
        if _pretooluse(cmd) and os.environ.get("FAKE_IGNORE_DENY") != "1":
            _log({"step": step if isinstance(step, str) else "cmd", "denied": True, "rc": None})
            continue
        p = subprocess.run(["bash", "--noprofile", "--norc", "-c", cmd], env=env, capture_output=True, text=True,
                           timeout=60)
        _log({"step": step if isinstance(step, str) else "cmd", "denied": False, "rc": p.returncode})
    print(json.dumps({"type": "result", "permission_denials": [], "is_error": False, "num_turns": 1}))
    return 0


if __name__ == "__main__":
    sys.exit(main())

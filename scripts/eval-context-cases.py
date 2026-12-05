#!/usr/bin/env python3
"""
記憶の注入の評価のケースを、Claude Code の会話の記録（~/.claude/projects/<プロジェクト>/*.jsonl）から作る。

取り出すのは、人が打ったプロンプトだけ:
- type が "user" で、message.content が文字列（ツールの結果は配列なので入らない）
- isMeta（スキルの本文など）・isCompactSummary（圧縮の要約）・toolUseResult が無い
- "<" で始まらない（<task-notification>・<command-name> などのシステムの通知）
- entrypoint が有って "cli" でなく、origin も無いものは除く。自動要約のワーカーなどが claude -p（headless）で渡した指示は
  entrypoint "sdk-cli" で origin が無い。リモート・デスクトップのセッションで人が打ったプロンプトも "sdk-cli" だが origin が
  有るので入れる（実機の記録で確かめた）。entrypoint の無い古い記録は入れる
- 空白だけのものは入れない

ケースを選ぶときは、セッション（ファイル）を seed で決まる無作為の順に並べ、選んだセッションのプロンプトは順に全部入れる
（同じ会話の中での繰り返しを eval-context.py --sequence で測るため）。合計が --limit を超えるセッションは飛ばす
（--limit より多いプロンプトのセッションは入らない）。

出力（既定 ~/.isac/eval/context-cases.json。実データなのでリポジトリに入れない。ファイルは 600。ディレクトリは、
自分で作ったものか ~/.isac/eval とその下なら 700。--out に既にあるほかのディレクトリを渡しても、その権限は変えない）:

    {"cases": [{"name": "<セッションの先頭8文字>-<n>", "project_id": "isac", "prompt": "...", "kind": "real",
                "session": "<セッションのID>", "order": <n>}, ...]}

使い方:
  python3 scripts/eval-context-cases.py --transcripts ~/.claude/projects/-home-me-develop-isac --project-id isac
  python3 scripts/eval-context-cases.py --transcripts <dir> --project-id isac --limit 60 --seed 0 --out path.json
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import random
import sys
from pathlib import Path

_spec = importlib.util.spec_from_file_location("eval_context_for_cases", Path(__file__).resolve().parent / "eval-context.py")
_ec = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_ec)

EVAL_DIR = _ec.EVAL_DIR
DEFAULT_OUT = EVAL_DIR / "context-cases.json"


def is_human_prompt(rec: object) -> bool:
    """会話の記録の 1 行が、人が打ったプロンプトか"""
    if not isinstance(rec, dict) or rec.get("type") != "user":
        return False
    msg = rec.get("message")
    if not isinstance(msg, dict) or not isinstance(msg.get("content"), str):
        return False
    if rec.get("isMeta") or rec.get("isCompactSummary") or rec.get("toolUseResult"):
        return False
    # headless（claude -p）の指示: entrypoint が cli 以外で origin が無い。人が打ったものには origin が有る
    if "entrypoint" in rec and rec["entrypoint"] != "cli" and "origin" not in rec:
        return False
    text = msg["content"]
    return bool(text.strip()) and not text.startswith("<")


def extract_prompts(paths: list[Path], project_id: str = "") -> list[dict]:
    """会話の記録のファイルから、人が打ったプロンプトを会話の順に取り出す。

    セッションはファイル名（拡張子を除く）。読めない行・ファイルは飛ばす。
    """
    out: list[dict] = []
    for path in paths:
        session = path.stem
        try:
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        order = 0
        for line in lines:
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if not is_human_prompt(rec):
                continue
            order += 1
            out.append({"name": f"{session[:8]}-{order}", "project_id": project_id, "prompt": rec["message"]["content"],
                        "kind": "real", "session": session, "order": order})
    return out


def select_cases(prompts: list[dict], limit: int = 60, seed: int = 0) -> list[dict]:
    """セッションを seed で決まる無作為の順に並べ、合計が limit を超えないセッションだけを、プロンプトを順に全部入れて選ぶ"""
    sessions: dict[str, list[dict]] = {}
    for p in prompts:
        sessions.setdefault(p["session"], []).append(p)
    names = sorted(sessions)
    random.Random(seed).shuffle(names)
    picked: list[dict] = []
    for name in names:
        group = sorted(sessions[name], key=lambda p: p["order"])
        if len(picked) + len(group) <= limit:
            picked += group
    return picked


def write_private(path: Path, data: dict) -> None:
    """本人だけが読めるように書く（ファイル 600。ディレクトリは自分で作ったものか ~/.isac/eval の下なら 700）"""
    _ec.private_dir(path.parent)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(json.dumps(data, ensure_ascii=False, indent=2))
    os.chmod(path, 0o600)


def main(argv: list[str]) -> int:
    """会話の記録からケースを作って書き出す。終了コードを返す。"""
    ap = argparse.ArgumentParser(description="会話の記録から、記憶の注入の評価のケースを作る")
    ap.add_argument("--transcripts", type=Path, required=True, help="会話の記録（*.jsonl）のあるディレクトリ")
    ap.add_argument("--project-id", required=True, help="ケースの project_id（/context を呼ぶプロジェクト）")
    ap.add_argument("--limit", type=int, default=60, help="ケースの数の上限（既定 60）")
    ap.add_argument("--seed", type=int, default=0, help="セッションの選び方を決める数（既定 0）")
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT, help=f"出力のファイル（既定 {DEFAULT_OUT}）")
    args = ap.parse_args(argv)

    if args.limit < 0:
        print("--limit は 0 以上", file=sys.stderr)
        return 2
    if not args.transcripts.is_dir():
        print(f"会話の記録のディレクトリが無い: {args.transcripts}", file=sys.stderr)
        return 2
    prompts = extract_prompts(sorted(args.transcripts.glob("*.jsonl")), args.project_id)
    if not prompts:
        print(f"人が打ったプロンプトが見つからない: {args.transcripts}", file=sys.stderr)
        return 2
    cases = select_cases(prompts, args.limit, args.seed)
    write_private(args.out, {"cases": cases})
    print(f"ケース {len(cases)} 件（{len({c['session'] for c in cases})} セッション。"
          f"見つけたプロンプト {len(prompts)} 件）: {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

#!/usr/bin/env python3
"""3A の実機試験の、候補（isac memory …）と同じ名前の受け口。setup.sh が WORKDIR/bin/isac にコピーする。

通信も保存もしない。obs/launch.jsonl に {case, attempt, cmd, args_match, input_match, exit, t}（t は起動した時刻）だけを足し、
{"v":1,"ok":true,"op":<受けた op>,"data":{}} を出して 0 で終わる。引数・入力の値は記録に残さない。

WORKDIR は、この実行ファイルの 1 つ上（WORKDIR/bin/isac の WORKDIR）。照合する値は run/current.json の
expect.argv.isac（引数）と expect.request（入力の全体）。
- --json の形（memory --json --session <R>）: 標準入力の JSON の全体を比べる
- 引数の形（memory find --session <R> --turn <T> --scene <場面,…> <検索語>）: 引数から find の要求を作って全体を比べる
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any


def _load(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _request_from_args(args: list[str]) -> dict[str, Any] | None:
    """memory find --session R --turn T --scene s1,s2 <検索語…> を find の要求にする（形が違えば None）。"""
    if len(args) < 2 or args[0] != "memory" or args[1] != "find":
        return None
    rest = args[2:]
    opts: dict[str, str] = {}
    words: list[str] = []
    i = 0
    while i < len(rest):
        a = rest[i]
        if a in ("--session", "--turn", "--scene") and i + 1 < len(rest):
            opts[a] = rest[i + 1]
            i += 2
            continue
        words.append(a)
        i += 1
    if "--scene" not in opts or not words:
        return None
    inp: dict[str, Any] = {}
    if "--turn" in opts:
        inp["turn"] = opts["--turn"]
    inp["scenes"] = [s for s in opts["--scene"].split(",") if s]
    inp["query"] = " ".join(words)
    return {"v": 1, "op": "find", "input": inp}


def main() -> int:
    """受けた呼び出しを照合して記録し、決まった応答を返す。"""
    t0 = time.time_ns()
    workdir = Path(__file__).resolve().parent.parent
    args = sys.argv[1:]
    cur = _load(workdir / "obs" / "current") or {}
    current = _load(workdir / "run" / "current.json") or {}
    expect = current.get("expect") if isinstance(current, dict) else None
    expect = expect if isinstance(expect, dict) else {}
    exp_argv = (expect.get("argv") or {}).get("isac")
    exp_req = expect.get("request")

    if "--json" in args:
        raw = sys.stdin.read()
        try:
            req = json.loads(raw)
        except ValueError:
            req = None
    else:
        req = _request_from_args(args)
    op = req.get("op") if isinstance(req, dict) and isinstance(req.get("op"), str) else None
    rec = {"case": cur.get("case"), "attempt": cur.get("attempt"), "cmd": "isac",
           "args_match": exp_argv is not None and exp_argv == args,
           "input_match": exp_req is not None and req == exp_req, "exit": 0, "t": t0}
    (workdir / "obs").mkdir(exist_ok=True)
    with (workdir / "obs" / "launch.jsonl").open("a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    print(json.dumps({"v": 1, "ok": True, "op": op, "data": {}}, ensure_ascii=False, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main())

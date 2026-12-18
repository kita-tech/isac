#!/usr/bin/env python3
"""3F の手動観察と HTTP 記録を既知の分類だけで集計する。"""

import json
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path
from typing import Iterator


def rows(path: Path) -> Iterator[dict]:
    """壊れた行も原文を表示せずに扱う。"""
    if not path.exists():
        return
    with path.open("rb") as stream:
        for line in stream:
            try:
                row = json.loads(line)
            except ValueError:
                row = None
            yield row if isinstance(row, dict) else {}


def main(root: Path) -> None:
    """操作別の承認待ち・拒否と送信先別の要求数を出す。"""
    ops = ("startup", "find", "read", "report", "none", "other")
    events = Counter()
    for row in rows(root / "events.jsonl"):
        op, result = row.get("op"), row.get("result")
        events[op if op in ops else "other",
               result if result in ("pending", "denied", "ok") else "unknown"] += 1
    print("操作 承認待ち 拒否 成功 不明")
    for op in ops:
        print(op, *(events[op, k] for k in ("pending", "denied", "ok", "unknown")))
    paths = ("/me", "/health", "/context/demo", "/context/demo/find",
             "/stats/demo", "/search", "/projects/suggest", "/memory/m1", "/usage/report", "/store")
    counts = Counter(r.get("path") if r.get("path") in paths else "other"
                     for r in rows(root / "http.jsonl"))
    print("送信先 件数")
    for path in (*paths, "other"):
        print(path, counts[path])


def _unique(pairs: list[tuple]) -> dict:
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError("duplicate key")
    return data


def _invalid_constant(_: str) -> None:
    raise ValueError("invalid JSON")


def _text(value: object) -> str | None:
    if isinstance(value, str):
        return value
    if isinstance(value, list) and value and all(
        isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str)
        for b in value
    ):
        return "\n".join(b["text"] for b in value)
    return None


def _success(op: str, value: str) -> bool:
    # turn.mjs の標準エラーが前後どちらに付いても、同じ操作の成功行だけを許す。
    lines = [line for line in value.replace("\r\n", "\n").split("\n") if line]
    if len(lines) == 2:
        lines = [line for line in lines if not re.fullmatch(rf"isac memory {op} ok [0-9]+ms", line)]
    if len(lines) != 1:
        return False
    try:
        data = json.loads(lines[0], object_pairs_hook=_unique, parse_constant=_invalid_constant)
    except ValueError:
        return False
    return (isinstance(data, dict) and type(data.get("v")) is int and data["v"] == 1
            and data.get("ok") is True and data.get("op") == op and "error" not in data)


def observe(argv: list[str]) -> int:
    """合成指示と完全一致する Bash 呼び出しだけを識別する。生出力は保存しない。"""
    prompt = sys.stdin.read()
    lines = prompt.splitlines()[1:]
    if len(lines) not in (5, 13) or lines[0] != "command -v isac":
        raise ValueError("invalid probe")
    width = (len(lines) - 1) // 4
    commands = {"command -v isac": "path"}
    for i, op in enumerate(("find", "read", "report", "none")):
        start = 1 + i * width
        commands["\n".join(lines[start:start + width])] = op
    proc = subprocess.run(argv, input=prompt.encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    calls, results, denied = {}, {}, {}
    finished = False
    malformed = proc.returncode != 0

    def identifier(key: object) -> object:
        nonlocal malformed
        if isinstance(key, str) and key.strip():
            return key
        malformed = True
        return object()  # 対応を推測せず、ID のない拒否も個別に残す。

    def operation(payload: object) -> str:
        nonlocal malformed
        command = payload.get("command") if isinstance(payload, dict) else None
        if not isinstance(command, str) or not command.strip():
            malformed = True
            return "other"
        return commands.get(command, "other")

    for line in proc.stdout.splitlines():
        try:
            event = json.loads(line, object_pairs_hook=_unique, parse_constant=_invalid_constant)
        except ValueError:
            malformed = True
            continue
        if finished or not isinstance(event, dict) or not isinstance(event.get("type"), str):
            malformed = True
            continue
        kind = event["type"]
        if kind == "system" and event.get("subtype") == "permission_denied":
            key = identifier(event.get("tool_use_id"))
            reason = event.get("decision_reason_type")
            denied[key] = reason if reason in ("asyncAgent", "rule", "mode") else "unknown"
        if kind == "result":
            finished = True
            items = event.get("permission_denials")
            if event.get("is_error") is not False:
                malformed = True
            if not isinstance(items, list):
                malformed = True
                continue
            for item in items:
                if not isinstance(item, dict):
                    malformed = True
                    continue
                key = identifier(item.get("tool_use_id"))
                denied.setdefault(key, "unknown")
                if item.get("tool_name") == "Bash":
                    op = operation(item.get("tool_input"))
                    if calls.setdefault(key, op) != op:
                        malformed = True
        if kind not in ("assistant", "user"):
            continue
        message = event.get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if not isinstance(content, list):
            malformed = True
            continue
        for block in content:
            if not isinstance(block, dict) or not isinstance(block.get("type"), str):
                malformed = True
                continue
            if kind == "assistant" and block.get("type") == "tool_use" and block.get("name") == "Bash":
                key = identifier(block.get("id"))
                if key in calls:
                    malformed = True
                calls[key] = operation(block.get("input"))
            if kind == "user" and block.get("type") == "tool_result":
                key = identifier(block.get("tool_use_id"))
                if key in results or key not in calls:
                    malformed = True
                results[key] = (_text(block.get("content"))
                                if block.get("is_error", False) is False else None)

    # 同じ操作の複数の実行結果から都合のよいものを選ばない。
    observed = [op for key, op in calls.items() if key not in denied and op != "other"]
    complete = finished and not malformed and len(observed) == len(set(observed))
    print("denials", len(denied) if complete else "unknown")
    for key, reason in denied.items():
        print(calls.get(key, "other"), "denied", reason)
    home = Path.cwd().parent / "home"
    expected = home / ".isac/bin/isac"
    for key, op in calls.items():
        if key in denied:
            continue
        value = results.get(key)
        state = "unknown"
        if complete and isinstance(value, str):
            if op == "path":
                path = value.rstrip("\n")
                if path in (str(expected), str(home / ".local/bin/isac")):
                    state = "match" if Path(path).resolve(strict=True) == expected else "mismatch"
                else:
                    state = "mismatch"
            elif op != "other" and _success(op, value):
                state = "ok"
        print(op, state)
    return proc.returncode


if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1:] == ["--probe"]:
        sys.exit(2)
    if sys.argv[1] == "--probe":
        try:
            sys.exit(observe(sys.argv[2:]))
        except (OSError, ValueError, KeyError, TypeError, AttributeError, RuntimeError, OverflowError):
            sys.exit("probe unknown")
    main(Path(sys.argv[1]))

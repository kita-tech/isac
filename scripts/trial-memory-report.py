#!/usr/bin/env python3
"""
記憶の報告（isac-memory-report）の強制の文を確かめる試作（使い捨て）。

評価のケース（~/.isac/eval/context-cases.json）を、使い捨ての git worktree で本物のフックを動かしたまま
claude -p で流し、フックが手元に書いた報告の状態（reported・forced・missing）を数える。
設計は docs/superpowers/specs/2026-12-09-memory-usage-tracking-design.md「書き方の確かめ方」。

注意: 今の形（2026-12-11 から、Claude が場面を選んで isac-memory-report find で見出しを引く）では動かない。
この試作は、フックが言葉で作った索引（見出しと ID）を出すことと、索引の ID が印の状態（turns/<印>.json の ids）に入っていることに頼っている。
今は、フックが出すのは印と find の呼び方だけで、見せた ID は find の後に足される。強制の文を確かめ直すときは、この試作を直すか、場面の形用に作り直す
（設計は docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md）。履歴として残すだけで、tests/test_trial_memory_report.py は読み込みの部分だけを見る。

このファイルを読み込んでも副作用は無い（trial-memory-index.py を読み込むだけ）。

使い方（練習用の Memory Service を先に起動しておく: isac web dev --from-prod。本番には向けない）:
  python3 scripts/trial-memory-report.py run --variant red|green --url http://127.0.0.1:8231 \
    --api-key <練習用の管理者キー> [--limit 15] [--per-session 5] [--label NAME]
  python3 scripts/trial-memory-report.py count <state_dir>
結果（会話の記録を含む）は ~/.isac/eval/results/ に本人だけが読める形で残す（リポジトリに入れない）。

- red: セッションの始めの決まり（on-session-start.sh の print_report_rules）と、発言ごとの鉄則の行を外した版（呼び方だけ）
- green: 今の作業ツリーのフックのまま
どちらも、今の作業ツリーの .claude/hooks と bin/isac-memory-report を worktree に写してから流す（書きかけの文面を試すため）。
MEMORY_SERVICE_URL と API キーは、このスクリプトが起動する claude -p にだけ渡す。
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
STATUSES = ("reported", "forced", "missing")
_TURN_RE = re.compile(r"^([0-9a-f]{8})\.json$")
CLAUDE_TIMEOUT = 420   # claude -p 1 回の時間切れ（秒）
MAX_TURNS = 14         # Stop で止められたあとの続きも入るので、索引の試作（6）より多くする


def count_statuses(state_dir: Path) -> dict[str, int]:
    """報告の状態のディレクトリ（.../state/memory-report）から、報告の状態ごとの印の数を数える。

    - reported・forced・missing: turns/<印>.report.json の status ごとの数（読めない・知らない status は数えない）
    - unfinished: 報告も turns/<印>.done も無い印（Stop のフックが確定させる前に打ち切られた）の数
    区分は重ならない（報告があれば .done が無くても報告の状態で数える）ので、合計が印の数になる。
    """
    counts = {s: 0 for s in STATUSES}
    counts["unfinished"] = 0
    turns = Path(state_dir) / "turns"
    if not turns.is_dir():
        return counts
    for f in sorted(turns.iterdir()):
        m = _TURN_RE.match(f.name)
        if not m:
            continue
        turn = m.group(1)
        report = turns / f"{turn}.report.json"
        if report.exists():
            try:
                status = json.loads(report.read_text(encoding="utf-8")).get("status")
            except (OSError, ValueError, AttributeError):
                continue
            if status in STATUSES:
                counts[status] += 1
            continue
        if not (turns / f"{turn}.done").exists():
            counts["unfinished"] += 1
    return counts


def reported_rate(counts: dict[str, int]) -> float | None:
    """自分から報告した割合（reported ÷ 全部の印。確定していない印も分母に入れる）。印が無ければ None"""
    total = sum(counts.get(k, 0) for k in (*STATUSES, "unfinished"))
    return counts.get("reported", 0) / total if total else None


def _load(name: str, path: Path):
    """ハイフンを含む名前のスクリプトを読み込む"""
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _context_ids(url: str, key: str, project: str, prompt: str) -> list[str]:
    """練習用の Memory Service の /context で、索引に載る記憶の ID を出す（届かなければ空）"""
    body = json.dumps({"query": prompt[:20000], "max_tokens": 2000}).encode()
    req = urllib.request.Request(f"{url}/context/{urllib.parse.quote(project, safe='')}", data=body, method="POST",
                                 headers={"Content-Type": "application/json", "X-API-Key": key})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            ctx = json.loads(r.read().decode())
    except (urllib.error.URLError, ValueError, OSError):
        return []
    out: list[str] = []
    for tier in ("global_knowledge", "team_knowledge", "project_decisions", "project_recent"):
        for m in ctx.get(tier) or []:
            if isinstance(m, dict) and isinstance(m.get("id"), str) and m["id"] not in out:
                out.append(m["id"])
    return out


def select_cases(cases: list[dict], url: str, key: str, limit: int, per_session: int) -> list[list[dict]]:
    """索引が 1 件以上出るケースを、セッションごとに順に（order の順）最大 per_session 件、全体で最大 limit 件選ぶ。

    `isac status` のプロンプトは索引を出さないので除く。戻り値はセッションごとのケースの並び。
    """
    groups: dict[str, list[dict]] = {}
    for c in sorted(cases, key=lambda c: (c.get("session", ""), c.get("order", 0))):
        groups.setdefault(c.get("session", ""), []).append(c)
    picked: list[list[dict]] = []
    total = 0
    for _, group in sorted(groups.items(), key=lambda kv: -len(kv[1])):
        chosen: list[dict] = []
        for c in group:
            if total + len(chosen) >= limit or len(chosen) >= per_session:
                break
            if re.match(r"^isac\s+status", c.get("prompt", ""), re.I):
                continue
            if _context_ids(url, key, c.get("project_id") or "isac", c["prompt"]):
                chosen.append(c)
        if chosen:
            picked.append(chosen)
            total += len(chosen)
    return picked


RULE_LINE_RE = re.compile(r"^\s*echo '```'\n\s*echo \"[^\"\n]*isac-memory-report[^\"\n]*\"\n\s*echo '```'\n", re.M)


def apply_variant(wt: Path, variant: str) -> None:
    """worktree に今の作業ツリーのフックとコマンドを写し、red なら決まりと鉄則の行を外す（外せなければ止める）"""
    src = REPO_ROOT / ".claude" / "hooks"
    for f in src.iterdir():
        if f.is_file():
            shutil.copy2(f, wt / ".claude" / "hooks" / f.name)
    shutil.copy2(REPO_ROOT / "bin" / "isac-memory-report", wt / "bin" / "isac-memory-report")
    if variant != "red":
        return
    op = wt / ".claude" / "hooks" / "on-prompt.sh"
    text, n = RULE_LINE_RE.subn("", op.read_text(encoding="utf-8"))
    if n != 1:
        raise RuntimeError(f"on-prompt.sh の鉄則の行を外せない（{n} か所）")
    op.write_text(text, encoding="utf-8")
    ss = wt / ".claude" / "hooks" / "on-session-start.sh"
    text = ss.read_text(encoding="utf-8")
    # 決まりの関数の呼び出しを外す（まだ無ければ何もしない）
    text = re.sub(r"^(\s*)print_report_rules\s*$", r"\1:", text, flags=re.M)
    ss.write_text(text, encoding="utf-8")


def _texts(lines: list[str]) -> list[dict]:
    """stream-json から、Claude の文・考え・ツールの呼び出し（Bash のコマンド）と、フックの止めの理由を順に出す"""
    out: list[dict] = []
    for line in lines:
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if not isinstance(ev, dict):
            continue
        content = (ev.get("message") or {}).get("content") if ev.get("type") in ("assistant", "user") else None
        if not isinstance(content, list):
            continue
        for b in content:
            if not isinstance(b, dict):
                continue
            t = b.get("type")
            if ev["type"] == "assistant" and t == "text":
                out.append({"kind": "text", "v": b.get("text", "")[:2000]})
            elif ev["type"] == "assistant" and t == "thinking":
                out.append({"kind": "thinking", "v": (b.get("thinking") or "")[:3000]})
            elif ev["type"] == "assistant" and t == "tool_use":
                inp = b.get("input") or {}
                out.append({"kind": "tool", "v": f"{b.get('name')}: {(inp.get('command') or json.dumps(inp, ensure_ascii=False))[:400]}"})
            elif ev["type"] == "user" and t == "text" and "isac-memory-report" in (b.get("text") or ""):
                out.append({"kind": "hook", "v": b.get("text", "")[:600]})
    return out


def _model_and_sid(lines: list[str]) -> tuple[str | None, str | None]:
    """system/init の model とセッション ID"""
    for line in lines:
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if isinstance(ev, dict) and ev.get("type") == "system" and ev.get("subtype") == "init":
            return ev.get("model"), ev.get("session_id")
    return None, None


def _turn_files(state: Path) -> set[str]:
    turns = state / "turns"
    return {m.group(1) for f in (turns.iterdir() if turns.is_dir() else []) if (m := _TURN_RE.match(f.name))}


def _status_of(state: Path, turn: str) -> str:
    turns = state / "turns"
    try:
        return json.loads((turns / f"{turn}.report.json").read_text(encoding="utf-8")).get("status") or "?"
    except (OSError, ValueError):
        return "unfinished" if not (turns / f"{turn}.done").exists() else "?"


def run_trial(variant: str, groups: list[list[dict]], url: str, key: str, model: str | None) -> dict:
    """使い捨ての worktree で、セッションごとに順に（2 件目からは --resume）claude -p を流し、印ごとの結果を返す"""
    ti = _load("trial_memory_index_for_report", REPO_ROOT / "scripts" / "trial-memory-index.py")
    tmp = Path(tempfile.mkdtemp(prefix="trial-report-"))
    os.chmod(tmp, 0o700)
    calls: list[dict] = []
    try:
        gdir, bindir = tmp / "isac", tmp / "bin"
        gdir.mkdir()
        bindir.mkdir()
        with ti.trial_worktree(REPO_ROOT) as wt:
            apply_variant(wt, variant)
            (gdir / "hooks").symlink_to(wt / ".claude" / "hooks")
            for name in ("isac-memory-report", "isac-curl", "isac-memory-url"):
                (bindir / name).symlink_to(wt / "bin" / name)
            env = dict(os.environ)
            env.pop("ISAC_AUTO_SUMMARY_WORKER", None)
            env.update({"ISAC_GLOBAL_DIR": str(gdir), "MEMORY_SERVICE_URL": url, "ISAC_MEMORY_API_KEY": key,
                        "ISAC_AUTO_SUMMARY": "0", "ISAC_SKIP_UPDATE_CHECK": "1", "ISAC_SKIP_BACKUP": "1", "ISAC_SKIP_USAGE_SEND": "1",
                        "ISAC_CONTEXT_MODE": "index", "PATH": f"{bindir}:{env.get('PATH', '')}"})
            state = gdir / "state" / "memory-report"
            allowed = [*ti.ALLOWED_TOOLS, "Bash(isac-memory-report:*)"]
            for group in groups:
                sid = None
                for case in group:
                    before = _turn_files(state)
                    cmd = ["claude", "-p", "--permission-mode", "dontAsk", "--output-format", "stream-json",
                           "--verbose", "--max-turns", str(MAX_TURNS)]
                    if model:
                        cmd += ["--model", model]
                    if sid:
                        cmd += ["--resume", sid]
                    cmd += ["--disallowedTools", *ti.DISALLOWED_TOOLS, "--allowedTools", *allowed, "--"]
                    rec: dict[str, Any] = {"case": case.get("name"), "session": case.get("session")}
                    try:
                        p = subprocess.run(cmd, input=case["prompt"], capture_output=True, text=True, env=env,
                                           cwd=str(wt), timeout=CLAUDE_TIMEOUT)
                        lines = (p.stdout or "").splitlines()
                        m, s = _model_and_sid(lines)
                        sid = sid or s
                        rec.update({"rc": p.returncode, "model": m, "events": _texts(lines)})
                    except subprocess.TimeoutExpired:
                        rec["error"] = "timeout"
                    new = sorted(_turn_files(state) - before)
                    rec["turns"] = {t: _status_of(state, t) for t in new}
                    calls.append(rec)
                    print(f"  {rec['case']}: {rec['turns'] or '索引なし'} {rec.get('error', '')}", file=sys.stderr, flush=True)
            counts = count_statuses(state)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return {"variant": variant, "counts": counts, "rate": reported_rate(counts), "calls": calls}


def save(label: str, result: dict) -> Path:
    """結果を ~/.isac/eval/results/ に本人だけが読める形で残す（会話の記録を含むのでリポジトリに入れない）"""
    d = Path(os.environ.get("ISAC_GLOBAL_DIR", Path.home() / ".isac")) / "eval" / "results"
    d.mkdir(parents=True, exist_ok=True)
    os.chmod(d, 0o700)
    path = d / f"{datetime.now():%Y%m%d-%H%M%S}-report-{label}.json"
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    return path


def main(argv: list[str]) -> int:
    """サブコマンド: run（流して数える）・count（状態のディレクトリを数える）"""
    ap = argparse.ArgumentParser(description="記憶の報告の強制の文を確かめる")
    sub = ap.add_subparsers(dest="cmd", required=True)
    rp = sub.add_parser("run")
    rp.add_argument("--variant", required=True, choices=("red", "green"))
    rp.add_argument("--url", required=True, help="練習用の Memory Service の URL（本番に向けない）")
    rp.add_argument("--api-key", required=True)
    rp.add_argument("--limit", type=int, default=15)
    rp.add_argument("--per-session", type=int, default=5)
    rp.add_argument("--label", default=None)
    rp.add_argument("--model", default=None)
    rp.add_argument("--cases", type=Path, default=Path.home() / ".isac" / "eval" / "context-cases.json")
    cp = sub.add_parser("count")
    cp.add_argument("state_dir", type=Path)
    args = ap.parse_args(argv)
    if args.cmd == "count":
        c = count_statuses(args.state_dir)
        print(json.dumps({**c, "rate": reported_rate(c)}, ensure_ascii=False))
        return 0
    host = urllib.parse.urlparse(args.url).hostname
    port = urllib.parse.urlparse(args.url).port
    # 手元の普段使いの Docker 版（8100）にも向けない（その人の記憶の置き場のため）
    if host not in ("127.0.0.1", "localhost", "::1") or port in (None, 8100):
        print("練習用の Memory Service（手元。isac web dev の 8231 など）だけに向ける", file=sys.stderr)
        return 2
    cases = json.loads(args.cases.read_text(encoding="utf-8"))["cases"]
    groups = select_cases(cases, args.url.rstrip("/"), args.api_key, args.limit, args.per_session)
    print(f"ケース: {sum(len(g) for g in groups)} 件（{len(groups)} セッション）", file=sys.stderr)
    result = run_trial(args.variant, groups, args.url.rstrip("/"), args.api_key, args.model)
    path = save(args.label or args.variant, result)
    print(json.dumps({"counts": result["counts"], "rate": result["rate"],
                      "models": sorted({c.get("model") for c in result["calls"] if c.get("model")}),
                      "saved": str(path)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

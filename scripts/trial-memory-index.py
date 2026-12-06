#!/usr/bin/env python3
"""
記憶の注入を「見出し＋ID」にする試作（使い捨て）: 索引の注入文の組み立てと、claude -p の
stream-json から「引いた記憶」を読み取る関数。

このファイルを読み込んでも副作用は無い（eval-context.py を読み込むだけ）。

使い方（先に scripts/trial-memory-headlines.py で ~/.isac/eval/headlines.json を作っておく）:
  python3 scripts/trial-memory-index.py run --version idx-plain [--limit N] [--jobs 4]
    [--cases FILE] [--headlines FILE]
結果は eval-context.py --save と同じ形（label = 版の名前、mode = "trial"）で ~/.isac/eval/results/ に残る。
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
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, unquote, urlparse

_spec = importlib.util.spec_from_file_location("eval_context_for_index", Path(__file__).resolve().parent / "eval-context.py")
_ec = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_ec)

REPO_ROOT = Path(__file__).resolve().parent.parent
CLAUDE_TIMEOUT = 300    # claude -p 1 回の時間切れ（秒）
MAX_TURNS = 6
# 共有の記憶への書き込み（POST・PATCH など）になる isac-curl の形。パターンで止めるだけで、安全の境界ではない
# （--data-urlencode は -G の GET 検索に使うので止めない）
DISALLOWED_TOOLS = [
    "Bash(isac-curl * -X *)", "Bash(isac-curl * --request *)", "Bash(isac-curl * -d *)",
    "Bash(isac-curl * --data *)", "Bash(isac-curl * --data-raw *)", "Bash(isac-curl * --json *)",
    "Bash(isac-curl * -F *)", "Bash(isac-curl * --form *)",
    # フラグが先頭に来る形（* が空に当たらない場合に備える）
    "Bash(isac-curl -X *)", "Bash(isac-curl --request *)", "Bash(isac-curl -d *)",
    "Bash(isac-curl --data *)", "Bash(isac-curl --data-raw *)", "Bash(isac-curl --json *)",
    "Bash(isac-curl -F *)", "Bash(isac-curl --form *)",
    # 値をくっつけた形
    "Bash(isac-curl *-XPOST*)", "Bash(isac-curl *-XPATCH*)", "Bash(isac-curl *-XDELETE*)",
    "Bash(isac-curl *--data=*)",
]
ALLOWED_TOOLS = ["Bash(isac-curl:*)", "Read", "Grep", "Glob"]

VERSIONS = ("idx-plain", "idx-strong", "idx-all")

GUIDE_PLAIN = "関係しそうな記憶の索引。要るものは全文を読める。"
GUIDE_STRONG = (
    "これは関連する記憶の索引である。作業を始める前に、要るものを必ず全文で読み、"
    "索引に無いものは検索せよ。"
)

HEADER = "## 📇 記憶の索引"

# /memory/<id> の ID。区切りの文字で止め、/memory/<id>/feedback のような下の道は数えない
_MEMORY_RE = re.compile(r"/memory/([^\s\"'/?|;&)><`]+)(?=[\s\"'?|;&)><`]|$)")
_SEARCH_RE = re.compile(r"/search\?([^\s\"']+)")
_SEARCH_ANY_RE = re.compile(r"/search(?![\w/-])")
_DATA_QUERY_RE = re.compile(
    r"--data-urlencode[=\s]+(?:\"query=([^\"]*)\"|'query=([^']*)'|query=([^\s|;&)><`\"']*))"
)
# 記憶の呼び出しとみなすのは isac-curl / curl を呼ぶ Bash だけ（grep "/search" などは数えない）
_CURL_RE = re.compile(r"(?<![\w-])(?:isac-)?curl(?![\w-])")
_TOKEN_RE = re.compile(r"[0-9A-Za-z_-]+")


def build_index_text(version: str, ids: list[str], headlines: dict[str, str], memory_url: str) -> str:
    """索引の注入文を作る。見出しの無い ID は飛ばし、1 件も無ければ空文字を返す。

    idx-strong だけ案内が強い言い方になる（idx-plain と idx-all は同じ案内）。
    """
    rows = [f"- {headlines[i]} (id: {i})" for i in ids if i in headlines]
    if not rows:
        return ""
    guide = GUIDE_STRONG if version == "idx-strong" else GUIDE_PLAIN
    how = (
        f'全文: isac-curl "{memory_url}/memory/{{id}}"\n'
        f'探す: isac-curl "{memory_url}/search?query=...&scope_id=isac"'
    )
    return "\n".join([HEADER, *rows, "", guide, how]) + "\n"


def _result_text(content: Any) -> str:
    """tool_result の content（文字列または text ブロックの配列）を文字列にする"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            b.get("text", "") for b in content if isinstance(b, dict) and isinstance(b.get("text"), str)
        )
    return ""


def parse_stream(lines: list[str], known_ids: set[str]) -> dict:
    """claude -p --output-format stream-json の行から、引いた記憶などを読み取る。

    - pulled_ids: Bash の `/memory/<id>` の ID と、/search の tool_result に出た known_ids の ID
      （出てきた順・重複なし。known_ids に無い ID は数えない）。/memory の結果の本文は見ない
    - searched / queries: /search を呼んだか、その query（URL デコード済み）
    - model: system/init の model。tokens: result の usage の
      input_tokens + output_tokens + cache_creation_input_tokens + cache_read_input_tokens
      （キャッシュ分も実際に処理された入力なので含める）。turns: num_turns
    JSON でない行は黙って飛ばす。
    """
    pulled: list[str] = []
    queries: list[str] = []
    searched = False
    model: str | None = None
    tokens = 0
    turns = 0
    search_ids: set[str] = set()  # 結果を読む対象の tool_use の id

    def add(i: str) -> None:
        if i in known_ids and i not in pulled:
            pulled.append(i)

    for line in lines:
        try:
            ev = json.loads(line)
        except (ValueError, TypeError):
            continue
        if not isinstance(ev, dict):
            continue
        typ = ev.get("type")
        if typ == "system" and ev.get("subtype") == "init":
            model = ev.get("model") or model
        elif typ == "result":
            u = ev.get("usage") or {}
            tokens = sum(int(u.get(k) or 0) for k in (
                "input_tokens", "output_tokens",
                "cache_creation_input_tokens", "cache_read_input_tokens"))
            turns = int(ev.get("num_turns") or 0)
        elif typ in ("assistant", "user"):
            content = (ev.get("message") or {}).get("content")
            if not isinstance(content, list):
                continue
            for b in content:
                if not isinstance(b, dict):
                    continue
                if typ == "assistant" and b.get("type") == "tool_use" and b.get("name") == "Bash":
                    cmd = (b.get("input") or {}).get("command") or ""
                    if not _CURL_RE.search(cmd):
                        continue
                    for m in _MEMORY_RE.finditer(cmd):
                        add(unquote(m.group(1)))
                    if _SEARCH_ANY_RE.search(cmd):
                        searched = True
                        search_ids.add(b.get("id"))
                        for sm in _SEARCH_RE.finditer(cmd):
                            q = parse_qs(urlparse("x?" + sm.group(1)).query).get("query")
                            if q:
                                queries.append(q[0])
                        for dm in _DATA_QUERY_RE.finditer(cmd):
                            queries.append(next(g for g in dm.groups() if g is not None).strip())
                elif typ == "user" and b.get("type") == "tool_result" and b.get("tool_use_id") in search_ids:
                    for tok in _TOKEN_RE.findall(_result_text(b.get("content"))):
                        add(tok)
    return {"pulled_ids": pulled, "searched": searched, "queries": queries,
            "model": model, "tokens": tokens, "turns": turns}


def hook_settings(version: str, text_path: Path) -> dict:
    """索引の文（text_path）を cat で注入するフックだけの settings。
    idx-plain / idx-strong は毎プロンプト（UserPromptSubmit）、idx-all はセッション開始（SessionStart）に入れる"""
    event = "SessionStart" if version == "idx-all" else "UserPromptSubmit"
    cmd = "cat '" + str(text_path).replace("'", "'\\''") + "'"
    return {"hooks": {event: [{"hooks": [{"type": "command", "command": cmd}]}]}}


def claude_command(settings_path: Path) -> list[str]:
    """claude -p の引数。--allowedTools は可変長なので最後に置き、-- で閉じる（プロンプトは標準入力）"""
    return ["claude", "-p", "--settings", str(settings_path), "--permission-mode", "dontAsk",
            "--output-format", "stream-json", "--verbose", "--max-turns", str(MAX_TURNS),
            "--disallowedTools", *DISALLOWED_TOOLS,
            "--allowedTools", *ALLOWED_TOOLS, "--"]


def _run_case(version: str, case: dict, headlines: dict[str, str], base: str, run: Callable) -> dict:
    """1 ケースを流す。/context の評価の結果を、引いた記憶などで上書きして返す"""
    r = _ec.evaluate_case(base, case)
    if "error" in r:
        return r
    ctx_ids = list(r.get("injected_ids") or [])
    offered = list(headlines) if version == "idx-all" else ctx_ids
    known = set(headlines) | set(ctx_ids) | set(r.get("search_ids") or [])
    tmp = Path(tempfile.mkdtemp(prefix="trial-index-"))
    try:
        os.chmod(tmp, 0o700)
        text_path, settings_path = tmp / "index.txt", tmp / "settings.json"
        text_path.write_text(build_index_text(version, offered, headlines, base), encoding="utf-8")
        settings_path.write_text(json.dumps(hook_settings(version, text_path)), encoding="utf-8")
        env = dict(os.environ, ISAC_AUTO_SUMMARY_WORKER="1")
        p = run(claude_command(settings_path), input=case["prompt"], capture_output=True, text=True,
                env=env, cwd=str(REPO_ROOT), timeout=CLAUDE_TIMEOUT)
        if p.returncode != 0:
            raise RuntimeError(f"claude -p が失敗した（終了コード {p.returncode}）: {(p.stderr or '')[-300:]}")
        parsed = parse_stream((p.stdout or "").splitlines(), known)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    memories = dict(r.get("memories") or {})
    for mid in parsed["pulled_ids"]:
        code, m = _ec.http_json("GET", f"{base}/memory/{urllib.parse.quote(mid)}")
        if code == 200 and isinstance(m, dict):
            memories[mid] = m.get("content") or ""
    pulled = parsed["pulled_ids"]
    live = [m for m in r.get("expected") or [] if m not in (r.get("stale") or []) and m not in (r.get("provisional") or [])]
    # /context の選び方ではなく、モデルが引いた記憶で測り直す（summarize がこの試作の結果を表すように）
    r.update({"injected": [m for m in live if m in pulled], "missed": [m for m in live if m not in pulled],
              "in_top5": [m for m in live if m in pulled[:_ec.TOP_K]],
              "ranks": {m: pulled.index(m) + 1 for m in live if m in pulled}, "tiers": {},
              "injected_count": len(pulled)})
    r.update({"injected_ids": pulled, "offered_ids": offered, "model": parsed["model"],
              "searched": parsed["searched"], "queries": parsed["queries"],
              "total_tokens": parsed["tokens"], "memories": memories})
    return r


def run_version(version: str, cases: list[dict], headlines: dict[str, str],
                run: Callable = subprocess.run, jobs: int = 4) -> list[dict]:
    """版 1 つを全ケースで流す（並列。結果はケースの順）。1 ケースの失敗は "error" に残して続ける"""
    if version not in VERSIONS:
        raise ValueError(f"知らない版: {version}")
    base = _ec.memory_url()

    def one(case: dict) -> dict:
        try:
            return _run_case(version, case, headlines, base, run)
        except Exception as e:  # noqa: BLE001 1 ケースの失敗で全体を止めない（時間切れ・起動失敗など）
            return {"name": case.get("name", ""), "prompt_key": _ec.prompt_key(case.get("prompt", "")),
                    "session": case.get("session", ""), "order": case.get("order", 0),
                    "error": f"{type(e).__name__}: {e}"}

    with ThreadPoolExecutor(max_workers=max(1, jobs)) as ex:
        return list(ex.map(one, cases))


def save_results(version: str, results: list[dict], cases_file: Path, params: dict) -> Path:
    """eval-context.py --save と同じ形で結果を残す（ファイルは 600）"""
    out = {"at": datetime.now().isoformat(timespec="seconds"), "label": version, "mode": "trial",
           "cases_file": str(cases_file), "session_id": None, "params": params,
           "summary": _ec.summarize(results), "results": results}
    _ec.private_dir(_ec.RESULTS_DIR)
    os.chmod(_ec.EVAL_DIR, 0o700)
    path = _ec.save_path(version)
    path.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    os.chmod(path, 0o600)
    return path


def trial_metrics(results: list[dict]) -> dict:
    """試作の結果から、引いた割合などを数える（error の結果は割合の分母に入れず、errors に数える）。

    - pull_rate: 1 件以上引いたケースの割合
    - search_rate: /search を使ったケースの割合（searched の無い結果＝base は数えない）
    - offered_pull_ratio: 引いた ID のうち索引に出した ID の数 ÷ 索引に出した ID の数
      （offered_ids の無い結果は数えない。出した ID が 0 件なら None）
    - models: モデルごとの件数
    該当する結果が 1 件も無い項目は None。
    """
    ok = [r for r in results if "error" not in r]
    errors = len(results) - len(ok)
    pull_rate = (sum(1 for r in ok if r.get("injected_ids")) / len(ok)) if ok else None
    searched = [r["searched"] for r in ok if "searched" in r]
    search_rate = (sum(1 for s in searched if s) / len(searched)) if searched else None
    offered = [r for r in ok if "offered_ids" in r]
    n_offered = sum(len(set(r["offered_ids"])) for r in offered)
    n_hit = sum(len(set(r.get("injected_ids") or []) & set(r["offered_ids"])) for r in offered)
    ratio = (n_hit / n_offered) if n_offered else None
    models: dict[str, int] = {}
    for r in ok:
        if r.get("model"):
            models[r["model"]] = models.get(r["model"], 0) + 1
    return {"pull_rate": pull_rate, "search_rate": search_rate, "offered_pull_ratio": ratio,
            "models": models, "errors": errors}


def _fmt(v: float | None) -> str:
    """割合を表に出す形にする（無いときは -）"""
    return "-" if v is None else f"{v:.3f}"


def report(paths: list[Path]) -> int:
    """結果ファイルごとに試作の指標の表を出し、続けて eval-context.py の report（再現率・要らない記憶・トークン）を出す"""
    rows = []
    for path in paths:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            results = data["results"]
        except (OSError, ValueError, KeyError, TypeError) as e:
            print(f"結果を読めない: {path}（{e}）", file=sys.stderr)
            return 2
        rows.append((data.get("label") or path.stem, trial_metrics(results)))
    print(f"{'label':<16}{'pull_rate':>10}{'search_rate':>13}{'offered_pull':>14}{'errors':>8}  models")
    for label, m in rows:
        models = ", ".join(f"{k}:{v}" for k, v in m["models"].items()) or "-"
        print(f"{label:<16}{_fmt(m['pull_rate']):>10}{_fmt(m['search_rate']):>13}"
              f"{_fmt(m['offered_pull_ratio']):>14}{m['errors']:>8}  {models}")
    print()
    return _ec.report(paths, "base", 0.05)


def main(argv: list[str], run: Callable = subprocess.run) -> int:
    """サブコマンド: run（版を流して結果を保存する）・report（結果を集計する）"""
    ap = argparse.ArgumentParser(description="記憶の索引の試作を流す")
    sub = ap.add_subparsers(dest="cmd", required=True)
    rp = sub.add_parser("run", help="版を流して結果を保存する")
    rp.add_argument("--version", required=True, choices=VERSIONS)
    rp.add_argument("--limit", type=int, help="先頭の N ケースだけ流す")
    rp.add_argument("--jobs", type=int, default=4)
    rp.add_argument("--cases", type=Path, default=None)
    rp.add_argument("--headlines", type=Path, default=None)
    gp = sub.add_parser("report", help="保存した結果を集計する")
    gp.add_argument("results", nargs="+", type=Path)
    args = ap.parse_args(argv)
    if args.cmd == "report":
        return report(args.results)
    cases_file = args.cases or _ec.DEFAULT_CASES
    headlines_file = args.headlines or (_ec.EVAL_DIR / "headlines.json")
    try:
        cases = json.loads(cases_file.read_text(encoding="utf-8"))["cases"]
        hl = json.loads(headlines_file.read_text(encoding="utf-8"))
        headlines = hl["headlines"]
    except (OSError, ValueError, KeyError) as e:
        print(f"ケースか見出しを読めない（{e}）", file=sys.stderr)
        return 2
    if args.limit is not None:
        cases = cases[:max(0, args.limit)]
    results = run_version(args.version, cases, headlines, run=run, jobs=args.jobs)
    params = {"headlines_model": hl.get("model"), "instructions_sha": hl.get("instructions_sha"),
              "jobs": args.jobs, "limit": args.limit}
    path = save_results(args.version, results, cases_file, params)
    errors = sum(1 for r in results if "error" in r)
    print(f"{args.version}: {len(results)} ケース（エラー {errors}）。保存: {path}")
    return 0 if errors == 0 else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

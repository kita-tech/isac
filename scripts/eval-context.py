#!/usr/bin/env python3
"""
記憶の注入（/context）の評価: 実際のプロンプトに対して、出てほしい記憶が注入されるかを測る。

評価用の組（ケース）は JSON で書く（既定 ~/.isac/eval/context-cases.json。実データなのでリポジトリに入れない）:

    {"cases": [
      {"name": "短い名前", "project_id": "isac", "prompt": "実際に打ったプロンプト",
       "expected": ["記憶のID", ...], "kind": "real", "note": "なぜこの記憶が出てほしいか（任意）"}
    ]}

1 件ずつ、フック（on-prompt.sh）と同じ形で POST /context/{project_id} を呼び（max_tokens 2000、debug=true、todo は除く）、
次を測る:

- 注入率（hit）: 出てほしい記憶が 1 件でも注入されたケースの割合
- 再現率（recall）: 出てほしい記憶のうち、注入された割合（全ケースの平均）
- 上位 5 件: 注入された記憶を score の順に並べたとき、出てほしい記憶が上位 5 件に入る割合
- 参考に GET /search（fallback=false。プロジェクトと全体共有を別々に）の上位 5 件に入るかも測る（注入の枠・予算の影響と、照合そのものの弱さを分けるため）

kind は任意。real（実際に打ったプロンプト）と paraphrase（起きた問題を言い換えたもの）を分けて率を出す
（言い換えは記憶の中身を知る人が書くので、言葉が似て成績が良く出がち。real を主に見る）。

出てほしい記憶が廃止済み・存在しないケースは「期待が古い」として別に数え、率の計算から外す（記憶が置き換わったら、ケースを直す）。
暫定の記憶（自動要約が書き、書いたセッションが終わるまでほかのセッションには注入されない）も同じく別に数える。
--session-id を付けると、そのセッションの目で測る（そのセッションの暫定の記憶も対象になる）。

使い方:
  python3 scripts/eval-context.py                      # 既定のケースで評価して表を出す
  python3 scripts/eval-context.py --cases path.json
  python3 scripts/eval-context.py --save               # 結果を ~/.isac/eval/results/ に残す（前回との比較用）
  python3 scripts/eval-context.py --compare            # 最新の保存結果と比べて、変わったケースを出す
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path

ISAC_GLOBAL_DIR = Path(os.environ.get("ISAC_GLOBAL_DIR", str(Path.home() / ".isac")))
EVAL_DIR = ISAC_GLOBAL_DIR / "eval"
DEFAULT_CASES = EVAL_DIR / "context-cases.json"
RESULTS_DIR = EVAL_DIR / "results"
TIERS = ("global_knowledge", "team_knowledge", "project_decisions", "project_recent")
TOP_K = 5


def _strip_config_value(raw: str) -> str:
    """config.yaml の値から、行末のコメント（空白のあとの #...）・前後の空白・引用符を取り除く"""
    return re.sub(r"\s+#.*$", "", raw).strip().strip("\"'")


def config_value(key: str) -> str:
    try:
        for line in (ISAC_GLOBAL_DIR / "config.yaml").read_text(encoding="utf-8").splitlines():
            if line.startswith(f"{key}:"):
                return _strip_config_value(line.split(":", 1)[1])
    except OSError:
        pass
    return ""


def memory_url() -> str:
    return os.environ.get("MEMORY_SERVICE_URL") or config_value("memory_service_url") or "http://localhost:8100"


def http_json(method: str, url: str, body: dict | None = None) -> tuple[int, dict]:
    headers = {"Content-Type": "application/json"}
    key = os.environ.get("ISAC_MEMORY_API_KEY") or config_value("memory_api_key")
    if key:
        headers["X-API-Key"] = key
    data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        return e.code, {}


def injected_ranking(context: dict) -> list[dict]:
    """注入された記憶（todo を除く全部の層）を score の高い順に。同点は層の順・層の中の順"""
    items = []
    for t, tier in enumerate(TIERS):
        for i, m in enumerate(context.get(tier) or []):
            items.append({"id": m["id"], "tier": tier, "score": m.get("score") or 0.0, "order": (t, i)})
    items.sort(key=lambda x: (-x["score"], x["order"]))
    return items


def evaluate_case(base: str, case: dict, max_tokens: int = 2000, session_id: str | None = None) -> dict:
    """1 ケースを評価する。

    期待の記憶が廃止済み・存在しなければ stale に、暫定（書いたセッションが終わるまで、ほかのセッションには注入されない）
    なら provisional に入れ、どちらも率の計算から外す。session_id を渡すと、そのセッションの目で測る（そのセッションの
    暫定の記憶も注入される）。
    """
    expected = list(dict.fromkeys(case.get("expected") or []))
    stale, provisional = [], []
    for mid in expected:
        code, m = http_json("GET", f"{base}/memory/{urllib.parse.quote(mid)}")
        if code != 200 or m.get("deprecated"):
            stale.append(mid)
        elif m.get("provisional") and m.get("session_id") != session_id:
            provisional.append(mid)
    project = urllib.parse.quote(case["project_id"], safe="")
    body = {"query": case["prompt"][:20000], "max_tokens": max_tokens, "debug": True}
    if session_id:
        body["session_id"] = session_id
    code, ctx = http_json("POST", f"{base}/context/{project}", body)
    if code != 200:
        return {"name": case["name"], "error": f"/context が {code}"}
    ranking = injected_ranking(ctx)
    injected_ids = [x["id"] for x in ranking]
    top_ids = injected_ids[:TOP_K]
    # 検索はプロジェクトの記憶と全体共有の記憶を別々に引き、それぞれの上位 5 件を見る（注入も層ごとに選ぶため）
    search_ids: list[str] = []
    for scope_params in ({"scope_id": case["project_id"]}, {"scope": "global"}):
        q = urllib.parse.urlencode({"query": case["prompt"][:2000], "fallback": "false", "limit": TOP_K, **scope_params})
        code, found = http_json("GET", f"{base}/search?{q}")
        if code == 200:
            search_ids += [m["id"] for m in found.get("memories", [])]
    live = [m for m in expected if m not in stale and m not in provisional]
    hits = [m for m in live if m in injected_ids]
    return {
        "name": case["name"],
        "kind": case.get("kind", ""),
        "expected": expected,
        "stale": stale,
        "provisional": provisional,
        "injected": hits,
        "missed": [m for m in live if m not in injected_ids],
        "in_top5": [m for m in live if m in top_ids],
        "in_search_top5": [m for m in live if m in search_ids],
        "ranks": {m: injected_ids.index(m) + 1 for m in hits},
        "tiers": {x["id"]: x["tier"] for x in ranking if x["id"] in hits},
        "injected_count": len(injected_ids),
        "total_tokens": ctx.get("total_tokens"),
    }


def live(r: dict) -> int:
    """率の計算に使う期待の記憶の数（古いもの・暫定のものを除く）"""
    return len(r["expected"]) - len(r["stale"]) - len(r.get("provisional") or [])


def summarize(results: list[dict], by_kind: bool = True) -> dict:
    """率の計算（期待がすべて古いケース・エラーのケースは除く）。kind（real / paraphrase など）ごとの率も付ける"""
    usable = [r for r in results if "error" not in r and live(r) > 0]
    n = len(usable)

    def rate(f) -> float | None:
        return round(sum(f(r) for r in usable) / n, 3) if n else None

    return {
        "cases": len(results),
        "usable": n,
        "errors": sum(1 for r in results if "error" in r),
        "stale_cases": sum(1 for r in results if "error" not in r and r["stale"]),
        "provisional_cases": sum(1 for r in results if "error" not in r and r.get("provisional")),
        "hit_rate": rate(lambda r: 1 if r["injected"] else 0),
        "recall": rate(lambda r: len(r["injected"]) / live(r)),
        "top5_rate": rate(lambda r: 1 if r["in_top5"] else 0),
        "search_top5_rate": rate(lambda r: 1 if r["in_search_top5"] else 0),
        **({"by_kind": {k: summarize([r for r in results if r.get("kind", "") == k], by_kind=False)
                        for k in sorted({r.get("kind", "") for r in results}) if k}} if by_kind else {}),
    }


def render(results: list[dict], summary: dict) -> str:
    lines = ["| ケース | 注入 | 上位5 | 検索上位5 | 順位 | 見落とし | 期待が古い・暫定 |", "|---|---|---|---|---|---|---|"]
    for r in results:
        if "error" in r:
            lines.append(f"| {r['name']} | エラー: {r['error']} | | | | | |")
            continue
        n = live(r)
        ranks = ", ".join(f"{m}:{k}" for m, k in r["ranks"].items()) or "-"
        excluded = [f"{m}(古い)" for m in r["stale"]] + [f"{m}(暫定)" for m in r.get("provisional") or []]
        lines.append(f"| {r['name']} | {len(r['injected'])}/{n} | {len(r['in_top5'])}/{n} | "
                     f"{len(r['in_search_top5'])}/{n} | {ranks} | {', '.join(r['missed']) or '-'} | {', '.join(excluded) or '-'} |")
    pct = lambda v: "-" if v is None else f"{v * 100:.0f}%"  # noqa: E731
    lines += ["", f"ケース {summary['cases']} 件（評価できたもの {summary['usable']} 件・期待が古いものを含む {summary['stale_cases']} 件・"
                  f"暫定のものを含む {summary['provisional_cases']} 件・エラー {summary['errors']} 件）",
              f"注入率 {pct(summary['hit_rate'])} ／ 再現率 {pct(summary['recall'])} ／ 上位5件 {pct(summary['top5_rate'])} ／ "
              f"検索の上位5件 {pct(summary['search_top5_rate'])}"]
    for k, sub in (summary.get("by_kind") or {}).items():
        lines.append(f"  {k}（{sub['usable']} 件）: 注入率 {pct(sub['hit_rate'])} ／ 再現率 {pct(sub['recall'])} ／ "
                     f"上位5件 {pct(sub['top5_rate'])} ／ 検索の上位5件 {pct(sub['search_top5_rate'])}")
    return "\n".join(lines)


def compare(prev: dict, results: list[dict]) -> list[str]:
    """前回の保存結果と比べ、注入された件数が変わったケースを返す"""
    before = {r["name"]: r for r in prev.get("results", [])}
    out = []
    for r in results:
        p = before.get(r["name"])
        if not p or "error" in r or "error" in p:
            continue
        if len(p["injected"]) != len(r["injected"]):
            out.append(f"{r['name']}: 注入 {len(p['injected'])} → {len(r['injected'])}")
    return out


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description="記憶の注入（/context）の評価")
    ap.add_argument("--cases", type=Path, default=DEFAULT_CASES)
    ap.add_argument("--max-tokens", type=int, default=2000)
    ap.add_argument("--save", action="store_true", help="結果を ~/.isac/eval/results/ に残す")
    ap.add_argument("--compare", action="store_true", help="最新の保存結果と比べる")
    ap.add_argument("--json", action="store_true", help="結果を JSON で出す")
    ap.add_argument("--session-id", help="このセッションの目で測る（そのセッションの暫定の記憶も注入される）")
    args = ap.parse_args(argv)

    try:
        cases = json.loads(args.cases.read_text(encoding="utf-8"))["cases"]
    except (OSError, ValueError, KeyError) as e:
        print(f"ケースを読めない: {args.cases}（{e}）", file=sys.stderr)
        return 2
    base = memory_url()
    results = [evaluate_case(base, c, args.max_tokens, args.session_id) for c in cases]
    summary = summarize(results)
    out = {"at": datetime.now().isoformat(timespec="seconds"), "cases_file": str(args.cases), "session_id": args.session_id,
           "summary": summary, "results": results}
    print(json.dumps(out, ensure_ascii=False, indent=2) if args.json else render(results, summary))

    if args.compare:
        prev_files = sorted(RESULTS_DIR.glob("*.json")) if RESULTS_DIR.is_dir() else []
        if prev_files:
            changed = compare(json.loads(prev_files[-1].read_text(encoding="utf-8")), results)
            print(f"\n前回（{prev_files[-1].name}）から変わったケース: " + ("なし" if not changed else ""))
            for c in changed:
                print(f"  {c}")
        else:
            print("\n比べる保存結果が無い（--save で残す）")
    if args.save:
        RESULTS_DIR.mkdir(parents=True, exist_ok=True)
        os.chmod(EVAL_DIR, 0o700)
        path = RESULTS_DIR / f"{datetime.now().strftime('%Y%m%d-%H%M%S')}.json"
        path.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
        os.chmod(path, 0o600)
        print(f"\n保存: {path}")
    return 0 if summary["errors"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

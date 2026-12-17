#!/usr/bin/env python3
"""
記憶の注入（/context）の評価: 実際のプロンプトに対して、出てほしい記憶が注入されるか・要らない記憶がどれだけ入るかを測る。

ケースは JSON で書く（既定 ~/.isac/eval/context-cases.json。実データなのでリポジトリに入れない）。2 つの形がある:

- 会話の記録から作ったケース（scripts/eval-context-cases.py が書く。expected が無い）:
    {"name": "<セッションの先頭8文字>-<n>", "project_id": "isac", "prompt": "...", "kind": "real", "session": "...", "order": 1}
  出てほしい記憶は、AI の判定（scripts/eval-context-judge.py。~/.isac/eval/judgments.json）から --report が作る
- 以前の形（出てほしい記憶を手で書く）:
    {"name": "短い名前", "project_id": "isac", "prompt": "...", "expected": ["記憶のID", ...], "kind": "real", "note": "任意"}

1 件ずつ、フック（on-prompt.sh）と同じ形で POST /context/{project_id} を呼ぶ（max_tokens 2000、debug=true、todo の層は数えない）。
評価の呼び出しには常に record_access=false を付け、記憶の使われた回数を数えない（以前の形の expected を GET /memory で確かめる
ときだけは、その記憶の回数が増える）。--min-score・--min-ratio・--min-weight はそのまま要求に入れる。

以前の形のケースでは、次を測る（表の出力）:

- 注入率（hit）: 出てほしい記憶が 1 件でも注入されたケースの割合
- 再現率（recall）: 出てほしい記憶のうち、注入された割合（全ケースの平均）
- 上位 5 件: 注入された記憶を score の順に並べたとき、出てほしい記憶が上位 5 件に入る割合
- 参考に GET /search（fallback=false。プロジェクトと全体共有を別々に）の上位 5 件に入るかも測る（注入の枠・予算の影響と、照合そのものの弱さを分けるため）

kind は任意。real（実際に打ったプロンプト）と paraphrase（起きた問題を言い換えたもの）を分けて率を出す
（言い換えは記憶の中身を知る人が書くので、言葉が似て成績が良く出がち。real を主に見る）。

出てほしい記憶が廃止済み・存在しないケースは「期待が古い」として別に数え、率の計算から外す（記憶が置き換わったら、ケースを直す）。
暫定の記憶（自動要約が書き、書いたセッションが終わるまでほかのセッションには注入されない）も同じく別に数える。
--session-id を付けると、そのセッションの目で測る（そのセッションの暫定の記憶も対象になる）。

保存する結果（--save）の各ケースには、prompt_key（プロンプトの sha1 の先頭 12 文字）・injected_ids（注入した記憶の ID。score の順）・
matched_terms（ID → /context が返した一致した語）・
search_ids（GET /search の上位）・total_tokens（注入した記憶のトークンの合計。todo を除く）・memories（ID → 本文。AI の判定に使う）が入る。

使い方:
  python3 scripts/eval-context.py                      # 既定のケースで評価して表を出す
  python3 scripts/eval-context.py --cases path.json
  python3 scripts/eval-context.py --save --label nofill  # 結果を ~/.isac/eval/results/ に残す（label は --report の版の名前）
  python3 scripts/eval-context.py --save --label seq --sequence  # 同じセッションのケースを順に流し、前に注入した ID を除く
  python3 scripts/eval-context.py --save --label t1 --min-ratio 0.3  # しきい値の候補を当てて測る
  python3 scripts/eval-context.py --compare            # 最新の保存結果と比べて、変わったケースを出す
  python3 scripts/eval-context.py --report r1.json r2.json --baseline nofill [--max-drop 0.05]  # 判定を使って版ごとに集計する
"""

from __future__ import annotations

import argparse
import hashlib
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
JUDGMENTS_FILE = EVAL_DIR / "judgments.json"
EXCLUDE_IDS_MAX = 500   # /context の exclude_ids の上限
THRESHOLD_KEYS = ("min_score", "min_ratio", "min_weight")
BEFORE_LABEL = "before"   # 埋め合わせのある前の版。しきい値の候補にせず、埋め合わせで落ちる分を出すのに使う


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


def prompt_key(prompt: str) -> str:
    """プロンプトの鍵（sha1 の先頭 12 文字）。判定の鍵と結果の prompt_key に使う"""
    return hashlib.sha1(prompt.encode("utf-8")).hexdigest()[:12]


def judgment_key(prompt: str, memory_id: str) -> str:
    """判定の鍵: プロンプトの鍵 + ":" + 記憶の ID（同じプロンプトと記憶の組は 1 回だけ判定する）"""
    return f"{prompt_key(prompt)}:{memory_id}"


def private_dir(path: Path) -> None:
    """書き出すファイルのディレクトリを用意する。700 にするのは、自分で作ったディレクトリか ~/.isac/eval とその下だけ
    （--out にリポジトリやホームの下を渡したとき、そのディレクトリの権限を変えないため）"""
    created = not path.exists()
    path.mkdir(parents=True, exist_ok=True)
    resolved, eval_dir = path.resolve(), EVAL_DIR.resolve()
    if created or resolved == eval_dir or eval_dir in resolved.parents:
        os.chmod(path, 0o700)


# Memory Service を呼ぶときの名乗り。Python の既定（Python-urllib/…）のままだと、Cloudflare に置いた Memory Service が
# ボットとして断る（403、error code 1010）。このモジュールの http_json を使うスクリプト（見出し・タグの付け直し・断片の整理など）すべてに効く
USER_AGENT = "isac-scripts"


def http_json(method: str, url: str, body: dict | None = None) -> tuple[int, dict]:
    headers = {"Content-Type": "application/json", "User-Agent": USER_AGENT}
    key = os.environ.get("ISAC_MEMORY_API_KEY") or config_value("memory_api_key")
    if key:
        headers["X-API-Key"] = key
    data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        # 本文の先頭を残す（Cloudflare の断り「error code: 1010」のように、原因の手がかりになる。呼び出し側はステータスを先に見る）
        return e.code, {"error_body": (e.read() or b"").decode(errors="replace")[:200]}


def injected_ranking(context: dict) -> list[dict]:
    """注入された記憶（todo を除く全部の層）を score の高い順に。同点は層の順・層の中の順"""
    items = []
    for t, tier in enumerate(TIERS):
        for i, m in enumerate(context.get(tier) or []):
            items.append({"id": m["id"], "tier": tier, "score": m.get("score") or 0.0, "order": (t, i)})
    items.sort(key=lambda x: (-x["score"], x["order"]))
    return items


def failed_case(case: dict, path: str, code: int, response: dict) -> dict:
    """呼び出しに失敗したケースの結果（率の計算から外し、エラーの件数に数える）"""
    return {"name": case["name"], "prompt_key": prompt_key(case["prompt"]), "session": case.get("session", ""),
            "order": case.get("order", 0), "error": f"{path} が {code} {response.get('error_body', '')}".rstrip()}


def evaluate_case(base: str, case: dict, max_tokens: int = 2000, session_id: str | None = None,
                  exclude_ids: list[str] | None = None, thresholds: dict | None = None) -> dict:
    """1 ケースを評価する。

    期待の記憶が廃止済み・存在しなければ stale に、暫定（書いたセッションが終わるまで、ほかのセッションには注入されない）
    なら provisional に入れ、どちらも率の計算から外す。session_id を渡すと、そのセッションの目で測る（そのセッションの
    暫定の記憶も注入される）。exclude_ids は /context に渡す除く ID（新しい方から上限まで）、thresholds は min_score・
    min_ratio・min_weight（None の項目は送らない）。使われた回数は数えない（record_access=false）。
    /context か /search が 200 でなければ、error だけを持つ結果を返す（検索できなかったことを「0 件」にしない）。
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
    body: dict = {"query": case["prompt"][:20000], "max_tokens": max_tokens, "debug": True, "record_access": False}
    if session_id:
        body["session_id"] = session_id
    if exclude_ids:
        body["exclude_ids"] = list(exclude_ids)[-EXCLUDE_IDS_MAX:]
    for k in THRESHOLD_KEYS:
        if (thresholds or {}).get(k) is not None:
            body[k] = thresholds[k]
    code, ctx = http_json("POST", f"{base}/context/{project}", body)
    if code != 200:
        return failed_case(case, "/context", code, ctx)
    ranking = injected_ranking(ctx)
    injected_ids = [x["id"] for x in ranking]
    top_ids = injected_ids[:TOP_K]
    memories: dict[str, str] = {}
    matched_terms: dict[str, list[str]] = {}
    total_tokens = 0
    for tier in TIERS:
        for m in ctx.get(tier) or []:
            memories[m["id"]] = m.get("content") or ""
            matched_terms[m["id"]] = m.get("matched_terms") or []
            total_tokens += m.get("tokens") or 0
    # 検索はプロジェクトの記憶と全体共有の記憶を別々に引き、それぞれの上位 5 件を見る（注入も層ごとに選ぶため）
    search_ids: list[str] = []
    for scope_params in ({"scope_id": case["project_id"]}, {"scope": "global"}):
        q = urllib.parse.urlencode({"query": case["prompt"][:2000], "fallback": "false", "limit": TOP_K, **scope_params})
        code, found = http_json("GET", f"{base}/search?{q}")
        if code != 200:
            return failed_case(case, "/search", code, found)
        for m in found.get("memories", []):
            if m["id"] not in search_ids:
                search_ids.append(m["id"])
            # 注入では要約・切り詰めた本文になることがある。判定には長い方（検索の本文）を使う
            if len(m.get("content") or "") > len(memories.get(m["id"], "")):
                memories[m["id"]] = m.get("content") or ""
    live = [m for m in expected if m not in stale and m not in provisional]
    hits = [m for m in live if m in injected_ids]
    return {
        "name": case["name"],
        "kind": case.get("kind", ""),
        "prompt_key": prompt_key(case["prompt"]),
        "session": case.get("session", ""),
        "order": case.get("order", 0),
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
        "injected_ids": injected_ids,
        "matched_terms": matched_terms,
        "search_ids": search_ids,
        "total_tokens": total_tokens,
        "memories": memories,
    }


def run_cases(base: str, cases: list[dict], max_tokens: int = 2000, session_id: str | None = None,
              thresholds: dict | None = None, sequence: bool = False) -> list[dict]:
    """ケースを流す。sequence なら、同じ session のケースを order の順に流し、それまでに注入した ID を exclude_ids で渡す
    （session の無いケースは 1 件ずつ別のセッションとして扱う）。結果はセッションごとに order の順に並ぶ"""
    if not sequence:
        return [evaluate_case(base, c, max_tokens, session_id, thresholds=thresholds) for c in cases]
    groups: dict[tuple, list[dict]] = {}
    for i, c in enumerate(cases):
        groups.setdefault(("s", c["session"]) if c.get("session") else ("one", i), []).append(c)
    results = []
    for group in groups.values():
        seen: list[str] = []
        for c in sorted(group, key=lambda c: c.get("order", 0)):
            r = evaluate_case(base, c, max_tokens, session_id, exclude_ids=seen, thresholds=thresholds)
            results.append(r)
            seen += [m for m in r.get("injected_ids") or [] if m not in seen]
    return results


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
    ran = [r for r in results if "error" not in r and "injected_ids" in r]
    if ran:
        # 出てほしい記憶を書いていないケース（会話の記録から作ったもの）でも見られる量。要らない記憶の割合は --report で出す
        lines.append(f"注入した件数の平均 {sum(len(r['injected_ids']) for r in ran) / len(ran):.1f} ／ "
                     f"トークンの平均 {sum(r.get('total_tokens') or 0 for r in ran) / len(ran):.1f} ／ "
                     f"何も入らなかったケース {pct(sum(1 for r in ran if not r['injected_ids']) / len(ran))}")
    return "\n".join(lines)


def compare(prev: dict, results: list[dict]) -> list[str]:
    """前回の保存結果と比べ、注入された件数（出てほしい記憶のうち）か、注入した記憶の ID が変わったケースを返す"""
    before = {r["name"]: r for r in prev.get("results", [])}
    out = []
    for r in results:
        p = before.get(r["name"])
        if not p or "error" in r or "error" in p:
            continue
        if len(p["injected"]) != len(r["injected"]):
            out.append(f"{r['name']}: 注入 {len(p['injected'])} → {len(r['injected'])}")
        elif "injected_ids" in p and "injected_ids" in r and set(p["injected_ids"]) != set(r["injected_ids"]):
            out.append(f"{r['name']}: 注入した記憶 {len(p['injected_ids'])} 件 → {len(r['injected_ids'])} 件"
                       f"（入れ替わり {len(set(p['injected_ids']) ^ set(r['injected_ids']))} 件）")
    return out


# ---------------------------------------------------------------- 判定を使った集計（--report）

def load_judgments(path: Path = JUDGMENTS_FILE) -> dict:
    """判定のファイルを読む。無ければ空。壊れていれば ValueError"""
    if not path.exists():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("判定のファイルがオブジェクトでない")
    return data


def _verdict(judgments: dict, r: dict, memory_id: str) -> str | None:
    j = judgments.get(f"{r['prompt_key']}:{memory_id}")
    return j.get("verdict") if isinstance(j, dict) else None


def _usable(results: list[dict]) -> list[dict]:
    return [r for r in results if "error" not in r]


def expected_from_judgments(results_by_label: dict[str, list[dict]], judgments: dict) -> dict[str, set[str]]:
    """ケース（name）ごとの出てほしい記憶: 比べるすべての版の injected_ids と search_ids の和のうち、判定が relevant のもの"""
    expected: dict[str, set[str]] = {}
    for results in results_by_label.values():
        for r in _usable(results):
            got = expected.setdefault(r["name"], set())
            for m in [*r.get("injected_ids", []), *r.get("search_ids", [])]:
                if _verdict(judgments, r, m) == "relevant":
                    got.add(m)
    return expected


def irrelevant_ratio(results: list[dict], judgments: dict) -> float | None:
    """注入した記憶のうち irrelevant の数 ÷（relevant ＋ irrelevant の数）。unsure はどちらにも数えない。分母が 0 なら None"""
    rel = irr = 0
    for r in _usable(results):
        for m in r.get("injected_ids", []):
            v = _verdict(judgments, r, m)
            rel += v == "relevant"
            irr += v == "irrelevant"
    return irr / (rel + irr) if rel + irr else None


def count_repeats(results: list[dict]) -> int:
    """繰り返しの回数: セッションごとに、同じ ID が 2 回目以降に注入された回数の合計（session の無いケースは数えない）"""
    sessions: dict[str, list[dict]] = {}
    for r in _usable(results):
        if r.get("session"):
            sessions.setdefault(r["session"], []).append(r)
    total = 0
    for rs in sessions.values():   # 回数は流した順に依らない（出た回数 − 種類の数）
        seen: set[str] = set()
        for r in rs:
            for m in r.get("injected_ids", []):
                total += m in seen
                seen.add(m)
    return total


def version_metrics(results: list[dict], expected: dict[str, set[str]], judgments: dict) -> dict:
    """1 つの版の指標。再現率・注入率は出てほしい記憶のあるケースだけで、ほかはエラーでないケース全部で出す"""
    usable = _usable(results)
    n = len(usable)
    with_expected = [r for r in usable if expected.get(r["name"])]

    def avg(values: list[float]) -> float | None:
        return sum(values) / len(values) if values else None

    hits = [len(expected[r["name"]] & set(r.get("injected_ids", []))) for r in with_expected]
    return {
        "cases": n,
        "errors": len(results) - n,
        "expected_cases": len(with_expected),
        "recall": avg([h / len(expected[r["name"]]) for h, r in zip(hits, with_expected)]),
        "hit_rate": avg([1.0 if h else 0.0 for h in hits]),
        "irrelevant_ratio": irrelevant_ratio(usable, judgments),
        "avg_injected": avg([len(r.get("injected_ids", [])) for r in usable]),
        "avg_tokens": avg([r.get("total_tokens") or 0 for r in usable]),
        "empty_rate": avg([0.0 if r.get("injected_ids") else 1.0 for r in usable]),
        "repeats": count_repeats(usable),
    }


def unjudged_keys(results_by_label: dict[str, list[dict]], judgments: dict) -> set[str]:
    """判定の無い組（プロンプトの鍵:記憶の ID）。注入した記憶と検索の上位の両方を見る"""
    keys = set()
    for results in results_by_label.values():
        for r in _usable(results):
            for m in [*r.get("injected_ids", []), *r.get("search_ids", [])]:
                if f"{r['prompt_key']}:{m}" not in judgments:
                    keys.add(f"{r['prompt_key']}:{m}")
    return keys


def choose_threshold(rows: list[dict], baseline: str, max_drop: float = 0.05) -> str | None:
    """しきい値の既定に使う版を選ぶ。

    rows は版ごとの {"label", "recall", "irrelevant_ratio"}（mode があれば使う）。基準の版より再現率の下がりが max_drop 以内
    （ちょうどは合格）の候補のうち、要らない記憶の割合が一番少ないもの（同じなら再現率の高い方、それも同じなら label の名前順）。
    候補は is_candidate の版（基準の版自身・before・--sequence の版は入れない）で、再現率の無い版も外す。割合の無い版
    （判定の付く記憶を注入しなかった）は一番悪いと見る。候補が無ければ None（しきい値を入れない）。
    """
    base = next((r for r in rows if r["label"] == baseline), None)
    if base is None or base.get("recall") is None:
        return None
    # 小数の誤差で「ちょうど 5 ポイント」が落ちないように、わずかな幅を許す
    cands = [r for r in rows if is_candidate(r, baseline) and r.get("recall") is not None
             and base["recall"] - r["recall"] <= max_drop + 1e-9]
    if not cands:
        return None
    worst = float("inf")
    return min(cands, key=lambda r: (worst if r.get("irrelevant_ratio") is None else r["irrelevant_ratio"],
                                     -r["recall"], r["label"]))["label"]


def is_candidate(row: dict, baseline: str | None) -> bool:
    """しきい値の候補になる版か。基準の版・before（埋め合わせのある前の版）・--sequence の版（前に注入した記憶を除くので、
    再現率・要らない記憶の割合を基準の版と同じ条件で比べられない）は候補にしない"""
    return row["label"] not in (baseline, BEFORE_LABEL) and row.get("mode") != "sequence"


def fallback_loss(rows: list[dict], baseline: str | None) -> float | None:
    """埋め合わせをやめたことで落ちる分: before の再現率 − 基準の版の再現率。どちらかが無ければ None"""
    by = {r["label"]: r for r in rows}
    if not baseline or BEFORE_LABEL not in by or baseline not in by:
        return None
    a, b = by[BEFORE_LABEL].get("recall"), by[baseline].get("recall")
    return None if a is None or b is None else a - b


def render_report(rows: list[dict], baseline: str | None, max_drop: float) -> str:
    """--report の表と、しきい値の選び方・埋め合わせで落ちる分"""
    pct = lambda v: "-" if v is None else f"{v * 100:.1f}%"  # noqa: E731
    num = lambda v: "-" if v is None else f"{v:.1f}"  # noqa: E731
    lines = ["| 版 | 流し方 | しきい値の候補 | ケース | 再現率 | 注入率 | 要らない記憶の割合 | 注入した件数の平均 | トークンの平均 | 何も入らない | 繰り返し |",
             "|---|---|---|---|---|---|---|---|---|---|---|"]
    for r in rows:
        role = ("基準" if r["label"] == baseline else "候補" if is_candidate(r, baseline) else "対象外") if baseline else "-"
        lines.append(f"| {r['label']} | {r['mode']} | {role} | {r['cases']}（出てほしい記憶あり {r['expected_cases']}・エラー {r['errors']}） | "
                     f"{pct(r['recall'])} | {pct(r['hit_rate'])} | {pct(r['irrelevant_ratio'])} | {num(r['avg_injected'])} | "
                     f"{num(r['avg_tokens'])} | {pct(r['empty_rate'])} | {r['repeats']} |")
    lines.append("")
    loss = fallback_loss(rows, baseline)
    if loss is not None:
        lines.append(f"埋め合わせをやめたことで落ちる分（しきい値の合否には含めない）: {BEFORE_LABEL} と {baseline} の再現率の差 "
                     f"{loss * 100:.1f} ポイント")
    if baseline is None:
        lines.append("しきい値の選び方は --baseline を付けたときだけ出す")
    else:
        lines.append("しきい値の候補は、基準の版・before・--sequence の版を除く版（--sequence の版は前に注入した記憶を除くので、"
                     "基準の版と同じ条件で比べられない）")
        chosen = choose_threshold(rows, baseline, max_drop)
        if chosen:
            lines.append(f"しきい値の既定: {chosen}（{baseline} より再現率の下がりが {max_drop * 100:.1f} ポイント以内の版のうち、"
                         "要らない記憶の割合が一番少ない）")
        else:
            lines.append(f"しきい値を入れない（{baseline} より再現率の下がりが {max_drop * 100:.1f} ポイント以内の候補が無い）")
    return "\n".join(lines)


def report(paths: list[Path], baseline: str | None, max_drop: float) -> int:
    """保存した結果を判定で集計して表を出す。判定の無い組があれば集計しない（終了コード 2）"""
    by_label: dict[str, list[dict]] = {}
    modes: dict[str, str] = {}
    for path in paths:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            results = data["results"]
        except (OSError, ValueError, KeyError, TypeError) as e:
            print(f"結果を読めない: {path}（{e}）", file=sys.stderr)
            return 2
        label = data.get("label") or path.stem
        if label in by_label:
            print(f"同じ版の名前（label）が 2 つある: {label}（--label を変えて保存し直す）", file=sys.stderr)
            return 2
        if any("error" not in r and "prompt_key" not in r for r in results):
            print(f"古い形の結果で集計できない（prompt_key が無い）: {path}", file=sys.stderr)
            return 2
        by_label[label] = results
        modes[label] = data.get("mode") or "single"
    if baseline is not None and baseline not in by_label:
        print(f"基準の版が無い: {baseline}（あるのは {', '.join(by_label)}）", file=sys.stderr)
        return 2
    try:
        judgments = load_judgments()
    except (OSError, ValueError) as e:
        print(f"判定のファイルを読めない: {JUDGMENTS_FILE}（{e}）", file=sys.stderr)
        return 2
    missing = unjudged_keys(by_label, judgments)
    if missing:
        print(f"判定の無い組が {len(missing)} 組ある。先に scripts/eval-context-judge.py で判定する", file=sys.stderr)
        return 2
    expected = expected_from_judgments(by_label, judgments)
    rows = [{"label": label, "mode": modes[label], **version_metrics(results, expected, judgments)}
            for label, results in by_label.items()]
    print(render_report(rows, baseline, max_drop))
    return 0


def save_path(label: str) -> Path:
    """保存する結果のファイル名（日時 + label）。同じ名前があれば番号を付ける"""
    stem = datetime.now().strftime("%Y%m%d-%H%M%S")
    if label:
        stem += "-" + re.sub(r"[^0-9A-Za-z_.-]", "_", label)[:64]
    path, n = RESULTS_DIR / f"{stem}.json", 2
    while path.exists():
        path, n = RESULTS_DIR / f"{stem}-{n}.json", n + 1
    return path


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description="記憶の注入（/context）の評価")
    ap.add_argument("--cases", type=Path, default=DEFAULT_CASES)
    ap.add_argument("--max-tokens", type=int, default=2000)
    ap.add_argument("--save", action="store_true", help="結果を ~/.isac/eval/results/ に残す")
    ap.add_argument("--compare", action="store_true", help="最新の保存結果と比べる")
    ap.add_argument("--json", action="store_true", help="結果を JSON で出す")
    ap.add_argument("--session-id", help="このセッションの目で測る（そのセッションの暫定の記憶も注入される）")
    ap.add_argument("--label", default="", help="版の名前（保存する結果に入り、--report の表の行になる）")
    ap.add_argument("--sequence", action="store_true", help="同じセッションのケースを順に流し、前に注入した ID を exclude_ids で除く")
    for k in THRESHOLD_KEYS:
        ap.add_argument(f"--{k.replace('_', '-')}", type=float, dest=k, help=f"/context の {k}（そのまま要求に入れる）")
    ap.add_argument("--report", nargs="+", type=Path, metavar="RESULTS", help="保存した結果を判定で集計する（評価は流さない）")
    ap.add_argument("--baseline", help="--report: しきい値を当てない版の label（しきい値の候補と比べる基準）")
    ap.add_argument("--max-drop", type=float, default=0.05, help="--report: 基準より再現率が下がってよい幅（既定 0.05 = 5 ポイント）")
    args = ap.parse_args(argv)

    if args.report:
        return report(args.report, args.baseline, args.max_drop)
    try:
        cases = json.loads(args.cases.read_text(encoding="utf-8"))["cases"]
    except (OSError, ValueError, KeyError) as e:
        print(f"ケースを読めない: {args.cases}（{e}）", file=sys.stderr)
        return 2
    base = memory_url()
    thresholds = {k: getattr(args, k) for k in THRESHOLD_KEYS}
    results = run_cases(base, cases, args.max_tokens, args.session_id, thresholds, args.sequence)
    summary = summarize(results)
    out = {"at": datetime.now().isoformat(timespec="seconds"), "label": args.label,
           "mode": "sequence" if args.sequence else "single", "cases_file": str(args.cases), "session_id": args.session_id,
           "params": {"max_tokens": args.max_tokens, **thresholds}, "summary": summary, "results": results}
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
        private_dir(RESULTS_DIR)
        os.chmod(EVAL_DIR, 0o700)
        path = save_path(args.label)
        path.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
        os.chmod(path, 0o600)
        print(f"\n保存: {path}")
    return 0 if summary["errors"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

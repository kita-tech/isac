#!/usr/bin/env python3
"""Cloudflare にデプロイした Memory Service の CPU 時間を測る（docs/DESIGN_memory_service_ts.md §12 の関門）。

Cloudflare は Worker の CPU 時間を応答に載せないので、`wrangler tail --format json` の記録から読む。手順:

  1. 計測用の Worker と D1 を作ってデプロイする（本番のデータとは別にする）
  2. `wrangler tail <Worker の名前> --format json > tail.log` を動かしておく
  3. python3 scripts/measure-cloudflare.py seed    <URL> <データ>   記憶を 1 件ずつ /store で入れる（書き込みの計測を兼ねる）
     python3 scripts/measure-cloudflare.py measure <URL> <データ> [回数]   /context・/search・GET /memory を呼ぶ（クエリはデータから取る）
     python3 scripts/measure-cloudflare.py write   <URL> <プロジェクト> [回数]   書き込みの経路（/batch・PATCH・廃止・削除ほか）と、
                                                                          段階 3 の読み出しを呼び、/batch に並べられる文の数を探す
  4. python3 scripts/measure-cloudflare.py report  tail.log         経路ごとの CPU 時間・経過時間・結果をまとめる

API キーは環境変数で渡す（ISAC_GATE_ADMIN_KEY = 管理者、ISAC_GATE_USER_KEY = 利用者）。
データは spike/cloudflare/bench/make_data.py が作る data.json（{"items": [...], "queries": [...]}）。
"""
from __future__ import annotations

import collections
import concurrent.futures
import json
import os
import re
import statistics
import sys
import time
import urllib.error
import urllib.parse
import urllib.request


def call(method: str, url: str, key: str, body: dict | None = None, timeout: float = 60) -> tuple[int, dict | str, float]:
    """要求を 1 つ送り、状態コード・本文・往復の時間（ミリ秒）を返す。"""
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(url, data=data, method=method, headers={
        "X-API-Key": key, "Content-Type": "application/json", "User-Agent": "isac-measure"})
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status, text = response.status, response.read().decode()
    except urllib.error.HTTPError as e:
        status, text = e.code, e.read().decode(errors="replace")
    except (urllib.error.URLError, TimeoutError) as e:
        status, text = 0, str(e)
    elapsed = (time.perf_counter() - started) * 1000
    try:
        return status, json.loads(text), elapsed
    except ValueError:
        return status, text[:200], elapsed


# 計測で書く記憶の見出し（todo 以外の保存と、本文を変える PATCH では必須）
MEASURE_HEADLINE = "Cloudflare の計測用の記憶。CPU 時間を測るときに要る"


def seed(base: str, data_path: str, scopes: list[str]) -> None:
    """記憶を 1 件ずつ /store で入れる。全体共有は管理者のキー、プロジェクトは利用者のキーで書く。"""
    admin, user = os.environ["ISAC_GATE_ADMIN_KEY"], os.environ["ISAC_GATE_USER_KEY"]
    items = [it for it in json.load(open(data_path, encoding="utf-8"))["items"]
             if (it.get("scope_id") or "global") in scopes]
    print(f"{len(items)} 件を入れる（{', '.join(scopes)}）")

    rejected: list[int] = []

    def store(item: dict) -> tuple[int, float]:
        entry = {k: item[k] for k in ("scope", "scope_id", "type", "content", "importance", "category", "tags", "headline")
                 if item.get(k) is not None}
        entry["source"] = "import"
        if entry.get("type") != "todo" and not entry.get("headline"):
            entry["headline"] = MEASURE_HEADLINE  # todo 以外の保存は見出しが必須。データに無ければ計測用の見出しを付ける
        if entry.get("category") == "testing":
            entry["category"] = "test"  # 検証のときの合成データは、一覧に無い testing を使っていた
        key = admin if item["scope"] == "global" else user
        for attempt in range(4):
            status, body, elapsed = call("POST", f"{base}/store?c=store", key, entry)
            if status == 200:
                return attempt, elapsed
            if 400 <= status < 500 and status != 429:
                # 入力の誤り・権限なしは、やり直しても同じ。最初の 1 件の中身を見せる
                if not rejected:
                    print(f"断られた入力（{status}）: {str(body)[:300]}", file=sys.stderr)
                rejected.append(status)
                return -1, elapsed
            time.sleep(1 + attempt)
        return -1, elapsed

    # 最初の 1 件は、起動したての実行環境に当たる（トークナイザの初期化を含む）
    first = store(items[0])
    print(f"最初の 1 件: やり直し {first[0]} 回、往復 {first[1]:.0f} ms")
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(store, items[1:]))
    retries = collections.Counter(r[0] for r in results)
    print(f"やり直しの回数ごとの件数（-1 は失敗）: {dict(sorted(retries.items()))}")
    print(f"往復の中央値 {statistics.median(r[1] for r in results):.0f} ms")


def measure(base: str, data_path: str, rounds: int) -> None:
    """/context・/search・GET /memory を呼ぶ（候補の数とクエリの長さを変える）。"""
    user = os.environ["ISAC_GATE_USER_KEY"]
    queries = json.load(open(data_path, encoding="utf-8"))["queries"]
    picks = {"short": min(queries, key=len), "medium": sorted(queries, key=len)[len(queries) // 2], "long": max(queries, key=len)}
    print({name: len(q) for name, q in picks.items()})
    some_id = None
    for _ in range(rounds):
        for project in ("p200", "p1000"):
            for name, query in picks.items():
                label = f"context-{project}-{name}"
                status, body, elapsed = call("POST", f"{base}/context/{project}?c={label}", user, {"query": query, "session_id": "measure"})
                count = sum(len(v) for v in body.values() if isinstance(v, list)) if isinstance(body, dict) else -1
                print(f"{label:28} {status} 往復 {elapsed:6.0f} ms 選ばれた {count} 件")
                if isinstance(body, dict) and body.get("project_decisions"):
                    some_id = body["project_decisions"][0]["id"]
                label = f"search-{project}-{name}"
                status, body, elapsed = call("GET", f"{base}/search?c={label}&" + urllib.parse.urlencode(
                    {"query": query[:1500], "scope_id": project, "limit": 10}), user)
                print(f"{label:28} {status} 往復 {elapsed:6.0f} ms {body.get('count') if isinstance(body, dict) else body} 件")
        if some_id:
            status, _, elapsed = call("GET", f"{base}/memory/{some_id}?c=get-memory", user)
            print(f"{'get-memory':28} {status} 往復 {elapsed:6.0f} ms")
        status, _, elapsed = call("GET", f"{base}/health?c=health", user)
        print(f"{'health':28} {status} 往復 {elapsed:6.0f} ms")


def _entry(project: str, text: str, **extra) -> dict:
    """計測用の記憶を 1 件作る（本文は 200 文字ほど）。"""
    return {"content": f"{text} " + "計測用の本文。" * 25, "type": "work", "scope": "project", "scope_id": project,
            "category": "other", "tags": ["measure"], "headline": MEASURE_HEADLINE, **extra}


def _batch(base: str, key: str, label: str, operations: list[dict]) -> tuple[int, dict | str, float]:
    return call("POST", f"{base}/batch?c={label}", key, {"operations": operations}, timeout=120)


def write(base: str, project: str, rounds: int) -> None:
    """書き込みの経路と段階 3 の読み出しを呼ぶ。最後に、/batch の supersedes の合計をどこまで並べられるかを探す。

    利用者のキー（ISAC_GATE_USER_KEY）は、project の admin のメンバーであること。管理者だけの経路は ISAC_GATE_ADMIN_KEY で呼ぶ。
    """
    admin, user = os.environ["ISAC_GATE_ADMIN_KEY"], os.environ["ISAC_GATE_USER_KEY"]
    seq = iter(range(10**9))
    status, me, _ = call("GET", f"{base}/me?c=me", user)
    owner = me.get("user_id", "") if isinstance(me, dict) else ""

    def show(label: str, result: tuple[int, dict | str, float], note: str = "") -> None:
        status, body, elapsed = result
        detail = "" if status == 200 else f" {str(body)[:160]}"
        print(f"{label:28} {status} 往復 {elapsed:6.0f} ms {note}{detail}")

    ids: list[str] = []
    for _ in range(rounds):
        for size in (1, 10, 50):
            result = _batch(base, user, f"batch-{size}", [{"op": "store", "entry": _entry(project, f"batch {next(seq)}")} for _ in range(size)])
            show(f"batch-{size}", result)
            if result[0] == 200 and isinstance(result[1], dict):
                ids += [r["id"] for r in result[1]["results"]]
    if not ids:
        print("記憶を作れなかったので、ほかの経路は呼ばない")
        return

    # 前から書き換え、後ろから消す（同じ記憶に当てない）
    for i in range(min(rounds, len(ids) // 2)):
        target = ids[i]
        show("patch", call("PATCH", f"{base}/memory/{target}?c=patch", user, {"content": f"書き換え {i} " + "書き換えた本文。" * 25, "headline": MEASURE_HEADLINE}))
        show("revisions", call("GET", f"{base}/memory/{target}/revisions?c=revisions", user))
        show("feedback", call("POST", f"{base}/memory/{target}/feedback?c=feedback", user, {"verdict": "stale", "reason": "計測"}))
        show("deprecate", call("PATCH", f"{base}/memory/{target}/deprecate?c=deprecate", user, {"deprecated": True}))
        show("restore", call("PATCH", f"{base}/memory/{target}/deprecate?c=restore", user, {"deprecated": False}))
        show("delete", call("DELETE", f"{base}/memory/{ids[-1 - i]}?c=delete", user))
        show("my-todos", call("GET", f"{base}/my/todos?c=my-todos&project_id={project}&owner={urllib.parse.quote(owner)}", user))
        show("stats", call("GET", f"{base}/stats/{project}?c=stats", user))
        show("tags", call("GET", f"{base}/tags/{project}?c=tags", user))
        show("export", call("GET", f"{base}/export/{project}?c=export", user, timeout=120))
        show("audit-logs", call("GET", f"{base}/admin/audit-logs?c=audit-logs&limit=100", admin))
        show("auto-changes", call("GET", f"{base}/auto-changes?c=auto-changes&since=2000-01-01T00:00:00", admin))
    status, exported, _ = call("GET", f"{base}/export/{project}?c=export", user, timeout=120)
    if status == 200 and isinstance(exported, dict):
        sample = exported["memories"][:200]
        show("project-import", call("POST", f"{base}/projects/{project}-imported/import?c=project-import", admin, {"memories": sample}, timeout=120),
             f"{len(sample)} 件")

    # supersedes の合計。50 操作 × 50 件（約 2,600 文）から始めて、断られたら減らす
    for ops in (50, 25, 10):
        pool: list[str] = []
        while len(pool) < ops * 50:
            result = _batch(base, user, "batch-50", [{"op": "store", "entry": _entry(project, f"置き換えられる {next(seq)}")} for _ in range(50)])
            if result[0] != 200 or not isinstance(result[1], dict):
                show("batch-50", result, "（置き換える記憶を作れなかった）")
                return
            pool += [r["id"] for r in result[1]["results"]]
        operations = [{"op": "store", "entry": _entry(project, f"置き換える {next(seq)}", supersedes=pool[i * 50:(i + 1) * 50])} for i in range(ops)]
        result = _batch(base, user, f"batch-supersede-{ops}x50", operations)
        show(f"batch-supersede-{ops}x50", result, f"置き換え {ops * 50} 件")
        if result[0] == 200:
            return


def report(tail_path: str) -> None:
    """wrangler tail の記録から、経路（?c= の印）ごとの CPU 時間・経過時間・結果をまとめる。"""
    text = open(tail_path, encoding="utf-8", errors="replace").read()
    decoder = json.JSONDecoder()
    events, i = [], 0
    while True:
        i = text.find("{", i)
        if i < 0:
            break
        try:
            obj, end = decoder.raw_decode(text, i)
        except ValueError:
            i += 1
            continue
        events.append(obj)
        i = end
    by: dict[str, list] = collections.defaultdict(list)
    seen: set[tuple] = set()
    for e in events:
        request = (e.get("event") or {}).get("request") or {}
        m = re.search(r"[?&]c=([^&]+)", request.get("url", ""))
        if not m:
            continue
        status = ((e.get("event") or {}).get("response") or {}).get("status")
        # 同じ記録が 2 回入っていても 1 回と数える（記録を取るプロセスを 2 つ動かしてしまったとき）
        ident = (e.get("eventTimestamp"), request.get("url"), (request.get("headers") or {}).get("cf-ray"), e.get("cpuTime"), e.get("wallTime"))
        if ident in seen:
            continue
        seen.add(ident)
        # 成功と、断った要求（4xx）は処理の量が違うので分けて数える
        label = m.group(1) if status == 200 else f"{m.group(1)} [{status}]"
        by[label].append((e.get("cpuTime"), e.get("wallTime"), e.get("outcome"), status))
    print(f"{'経路':28} {'回数':>5} {'CPU 中央値':>9} {'90%':>6} {'最大':>6} {'経過 中央値':>10}  結果")
    for label in sorted(by):
        v = by[label]
        cpu = sorted(x[0] for x in v if x[0] is not None)
        outcomes = collections.Counter(f"{x[2]}/{x[3]}" for x in v)
        if not cpu:
            print(f"{label:28} {len(v):5} CPU 時間の記録なし {dict(outcomes)}")
            continue
        p90 = cpu[min(len(cpu) - 1, int(len(cpu) * 0.9))]
        wall = statistics.median(x[1] for x in v if x[1] is not None)
        print(f"{label:28} {len(v):5} {statistics.median(cpu):9.1f} {p90:6} {max(cpu):6} {wall:10.1f}  {dict(outcomes)}")


def main(argv: list[str]) -> int:
    """コマンドライン（seed / measure / report）を処理する。"""
    if len(argv) >= 4 and argv[1] == "seed":
        seed(argv[2].rstrip("/"), argv[3], argv[4].split(",") if len(argv) > 4 else ["global", "p200", "p1000"])
    elif len(argv) >= 4 and argv[1] == "measure":
        measure(argv[2].rstrip("/"), argv[3], int(argv[4]) if len(argv) > 4 else 6)
    elif len(argv) >= 4 and argv[1] == "write":
        write(argv[2].rstrip("/"), argv[3], int(argv[4]) if len(argv) > 4 else 6)
    elif len(argv) == 3 and argv[1] == "report":
        report(argv[2])
    else:
        sys.stderr.write(__doc__ or "")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

"""検証: デプロイした Worker で /context の 3 方式（app / sql / mask）を呼ぶ。CPU 時間は wrangler tail のログを集計する。

  python3 bench/prod.py seed    https://<worker>
  python3 bench/prod.py measure https://<worker> [回数]     # 方式を 1 回ずつ順に回す（直前の重い呼び出しの影響を方式間でならす）
  docker logs <tail のコンテナ> 2>&1 | python3 bench/prod.py tail
"""
import collections
import json
import re
import statistics
import sys
import time
import urllib.request
from pathlib import Path

DATA = json.loads(Path(__file__).with_name("data.json").read_text())
MODES = ("app", "sql", "mask")
CASES = [(size, qi) for size in (200, 1000, 4000) for qi in (0, 1, 4)]
QLABEL = {0: "short", 1: "mid", 4: "long"}


def call(base: str, path: str, body=None):
    req = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={"content-type": "application/json", "user-agent": "curl/8"},
                                 method="GET" if body is None else "POST")
    t = time.perf_counter()
    try:
        raw = urllib.request.urlopen(req, timeout=60).read()
        return json.loads(raw), (time.perf_counter() - t) * 1000, 200
    except urllib.error.HTTPError as e:
        return {"err": e.read()[:80].decode(errors="replace")}, (time.perf_counter() - t) * 1000, e.code


def seed(base: str) -> None:
    items = DATA["items"]
    failed = 0
    for i in range(0, len(items), 20):  # 保存のたびにトークン数を数えるので、まとめすぎると CPU の上限を超える
        for attempt in range(6):
            _, _, code = call(base, "/store?c=seed", items[i:i + 20])
            if code == 200:
                break
            failed += 1
            time.sleep(1 + attempt)
        else:
            raise SystemExit(f"投入に失敗: {i} 件目から")
    print("やり直した回数", failed, call(base, "/count")[0])


def measure(base: str, n: int) -> None:
    stats = collections.defaultdict(list)
    for _ in range(n):
        for size, qi in CASES:
            for mode in MODES:
                label = f"{mode}-p{size}-{QLABEL[qi]}"
                res, ms, code = call(base, f"/context/p{size}?c={label}", {"query": DATA["queries"][qi], "mode": mode})
                stats[label].append((code, ms, res.get("_meta", {})))
                time.sleep(0.15)
    for size, qi in CASES:
        for mode in MODES:
            label = f"{mode}-p{size}-{QLABEL[qi]}"
            v = stats[label]
            ok = [x for x in v if x[0] == 200]
            meta = ok[-1][2] if ok else {}
            print(f"{label:22} 成功 {len(ok)}/{len(v)} 往復 {statistics.median(x[1] for x in v):4.0f} ms "
                  f"候補 {sum(c or 0 for c in meta.get('candidates', {}).values())} 読んだ行 {meta.get('rows_read')} 書いた行 {meta.get('rows_written')}")


def tail() -> None:
    s = sys.stdin.read()
    by = collections.defaultdict(list)
    dec = json.JSONDecoder()
    i = 0
    while True:
        i = s.find("{\n", i)
        if i < 0:
            break
        try:
            e, i = dec.raw_decode(s, i)
        except ValueError:
            i += 2
            continue
        m = re.search(r"[?&]c=([^&]+)", (e.get("event") or {}).get("request", {}).get("url", ""))
        if m:
            by[m.group(1)].append((e.get("cpuTime"), e.get("wallTime"), e.get("outcome")))
    for label in sorted(by, key=lambda x: (x.split("-")[1:], x)):
        v = by[label]
        cpu = [x[0] for x in v if x[0] is not None]
        out = collections.Counter(x[2] for x in v)
        if not cpu:
            print(f"{label:22} n={len(v):3} CPU 時間の記録なし {dict(out)}")
            continue
        print(f"{label:22} n={len(v):3} CPU 中央値 {statistics.median(cpu):6.1f} ms 最大 {max(cpu):4} ms "
              f"経過 中央値 {statistics.median(x[1] for x in v):6.1f} ms {dict(out)}")


if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "seed":
        seed(sys.argv[2].rstrip("/"))
    elif cmd == "measure":
        measure(sys.argv[2].rstrip("/"), int(sys.argv[3]) if len(sys.argv) > 3 else 12)
    else:
        tail()

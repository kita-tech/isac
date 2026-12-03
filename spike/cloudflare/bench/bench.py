"""検証: 投入（seed）・照合の突き合わせ（parity）・時間の計測（time）。

  python3 bench/bench.py seed   http://localhost:8787
  python3 bench/bench.py parity http://localhost:8787     # Python 版（memory-service/text_match.py）と順位・スコアを比べる
  python3 bench/bench.py time   http://localhost:8787 [--token-modes stored,tiktoken]
"""
import json
import statistics
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
# Python 版（memory-service/text_match.py）は切り替えで消したので、検証のときに取った写しを使う
sys.path.insert(0, str(ROOT / "spike" / "cloudflare" / "py" / "src"))
import text_match  # noqa: E402

DATA = json.loads(Path(__file__).with_name("data.json").read_text())


def call(base: str, path: str, body=None, timeout: float = 300):
    req = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={"content-type": "application/json"}, method="GET" if body is None else "POST")
    t = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        raise SystemExit(f"{path}: HTTP {e.code}: {e.read().decode()[:2000]}")
    return json.loads(raw), (time.perf_counter() - t) * 1000


def seed(base: str) -> None:
    items = DATA["items"]
    for i in range(0, len(items), 50):
        call(base, "/store", items[i:i + 50])
    print(call(base, "/count")[0])


def parity(base: str) -> None:
    bad = 0
    checks = 0
    for size in (30, 300, 2000):
        items = DATA["items"][200:200 + size]
        for q in DATA["queries"]:
            want = [(it["id"], s, m) for s, it, m in text_match.rank_detailed(items, q, lambda r: r["content"], lambda r: r["tags"])]
            got, _ = call(base, "/rank", {"items": items, "query": q})
            checks += 1
            same_order = [w[0] for w in want] == [g["id"] for g in got]
            same_score = len(want) == len(got) and all(abs(w[1] - g["score"]) < 1e-9 for w, g in zip(want, got))
            same_terms = len(want) == len(got) and all(w[2] == g["matched"] for w, g in zip(want, got))
            if not (same_order and same_score and same_terms):
                bad += 1
                print(f"NG size={size} query={q[:30]!r} order={same_order} score={same_score} terms={same_terms} "
                      f"want={len(want)} got={len(got)}")
    print(f"parity: {checks - bad}/{checks} 一致")


def med(base: str, path: str, body, n: int = 15) -> tuple[float, dict]:
    call(base, path, body)  # 1 回目は捨てる
    times, last = [], {}
    for _ in range(n):
        last, ms = call(base, path, body)
        times.append(ms)
    return statistics.median(times), last


def timing(base: str, token_modes: list[str]) -> None:
    noop, _ = med(base, "/noop", None, 30)
    print(f"noop（往復だけ）: {noop:.1f} ms")
    labels = ["短い", "中1", "中2", "中3", "長い"]
    for size in (200, 1000, 4000):
        for qi in (0, 1, 4):
            q = DATA["queries"][qi]
            row = [f"p{size:<5} クエリ={labels[qi]}（{len(q)}字）"]
            db, meta = med(base, f"/context/p{size}", {"query": q, "stage": "db"})
            rank, _ = med(base, f"/context/p{size}", {"query": q, "stage": "rank"})
            row.append(f"候補 {sum(meta['_meta']['candidates'].values())} 件 | DB 読み {db - noop:6.1f} ms | 照合 +{rank - db:6.1f} ms")
            for mode in token_modes:
                full, meta = med(base, f"/context/p{size}", {"query": q, "stage": "full", "token_mode": mode})
                m = meta["_meta"]
                row.append(f"全体[{mode}] {full - noop:6.1f} ms（読んだ行 {m.get('rows_read', '-')}・書いた行 {m.get('rows_written', '-')}・選んだ {m['selected']} 件）")
            print(" | ".join(row))


if __name__ == "__main__":
    cmd, base = sys.argv[1], sys.argv[2].rstrip("/")
    modes = sys.argv[sys.argv.index("--token-modes") + 1].split(",") if "--token-modes" in sys.argv else ["stored"]
    {"seed": seed, "parity": parity, "time": lambda b: timing(b, modes)}[cmd](base)

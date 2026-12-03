"""検証: 同じアプリ本体が、2 つの実行環境（例: Cloudflare のローカル環境と Node + SQLite ファイル）で同じ応答を返すか。

  python3 bench/compare_runtimes.py http://localhost:8787 http://localhost:8789
各プロジェクト × クエリ × 方式で、各層の上位 50 件の順位、スコア（1e-9 以内）、予算内に選ばれた記憶（id・トークン数・本文）を比べる。
スコアを完全一致で比べないのは、Math.log の最後の桁が実行環境（V8 の版）で違うことがあるため。
"""
import json
import sys
import urllib.request
from pathlib import Path

DATA = json.loads(Path(__file__).with_name("data.json").read_text())
LAYERS = ("global_knowledge", "project_decisions", "project_recent")


def ctx(base: str, project: str, query: str, mode: str) -> dict:
    body = {"query": query, "mode": mode, "debug": True, "no_update": True}
    req = urllib.request.Request(f"{base.rstrip('/')}/context/{project}", data=json.dumps(body).encode(),
                                 headers={"content-type": "application/json", "user-agent": "curl/8"})
    return json.loads(urllib.request.urlopen(req, timeout=120).read())


ok = total = exact = 0
for project in ("p200", "p1000", "p4000", "none"):
    for q in DATA["queries"] + ["zzzz 該当なしの語", "isac"]:
        for mode in ("app", "sql", "mask"):
            a, b = ctx(sys.argv[1], project, q, mode), ctx(sys.argv[2], project, q, mode)
            total += 1
            same = True
            bits = True
            for layer in LAYERS:
                ra, rb = a["_ranked"][layer], b["_ranked"][layer]
                same &= [x[0] for x in ra] == [x[0] for x in rb] and all(abs(x[1] - y[1]) < 1e-9 for x, y in zip(ra, rb))
                same &= [(m["id"], m["tokens"], m["content"]) for m in a[layer]] == [(m["id"], m["tokens"], m["content"]) for m in b[layer]]
                bits &= ra == rb
            ok += same
            exact += same and bits
            if not same:
                print(f"NG {project} {mode} {q[:24]!r}")
print(f"一致 {ok}/{total}（うちスコアが最後の桁まで同じ {exact}）")

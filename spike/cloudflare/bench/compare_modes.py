"""検証: 候補を SQL で絞る方式（mode=sql・mode=mask）が、今の方式（mode=app）と同じ順位・スコアを返すか。

  python3 bench/compare_modes.py http://localhost:8787
各プロジェクト × クエリで、各層の上位 50 件（id とスコア）と、予算内に選ばれた記憶の id を比べる。
"""
import json
import sys
import urllib.request
from pathlib import Path

DATA = json.loads(Path(__file__).with_name("data.json").read_text())
base = sys.argv[1].rstrip("/")


def ctx(project: str, query: str, mode: str) -> dict:
    body = {"query": query, "mode": mode, "debug": True, "no_update": True}
    req = urllib.request.Request(f"{base}/context/{project}", data=json.dumps(body).encode(),
                                 headers={"content-type": "application/json", "user-agent": "curl/8"})
    try:
        return json.loads(urllib.request.urlopen(req, timeout=120).read())
    except urllib.error.HTTPError as e:
        raise SystemExit(f"{project} {mode}: HTTP {e.code}: {e.read().decode()[:3000]}")


extra = ["", "zzzz 該当なしの語 qqqq", "の は を", "isac"]
MODES = ("sql", "mask")
ok = dict.fromkeys(MODES, 0)
total = dict.fromkeys(MODES, 0)
for project in ("p200", "p1000", "p4000", "none"):
    for q in DATA["queries"] + extra[1:]:
      for mode in MODES:
        a, s = ctx(project, q, "app"), ctx(project, q, mode)
        total[mode] += 1
        problems = []
        for layer in ("global_knowledge", "project_decisions", "project_recent"):
            ra, rs = a["_ranked"][layer], s["_ranked"][layer]
            if [x[0] for x in ra] != [x[0] for x in rs]:
                first = next((i for i, (x, y) in enumerate(zip(ra, rs)) if x[0] != y[0]), min(len(ra), len(rs)))
                problems.append(f"{layer}: 順位が違う（{first} 番目から。app {len(ra)} 件 / sql {len(rs)} 件）")
            elif any(abs(x[1] - y[1]) > 1e-9 for x, y in zip(ra, rs)):
                problems.append(f"{layer}: スコアが違う")
            if [(m["id"], m["content"]) for m in a[layer]] != [(m["id"], m["content"]) for m in s[layer]]:
                problems.append(f"{layer}: 選ばれた記憶が違う")
        if problems:
            print(f"NG [{mode}] {project} {q[:24]!r}: " + " / ".join(problems))
        else:
            ok[mode] += 1
for mode in MODES:
    print(f"[{mode}] 一致 {ok[mode]}/{total[mode]}")

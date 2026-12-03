"""Memory Service の Python 版と TypeScript 版に同じ要求を送り、応答が同じことを確かめる（書き直しの間だけ使う）。

同じ記憶を両方に入れ、検索・注入・取得・不正な入力への応答を突き合わせる。id・時刻のように実行ごとに変わる値は比べない。
設計は docs/DESIGN_memory_service_ts.md。Python 版を消すときに、このテストも消す。

実行方法（両方のテスト用サービスを起動してから）:
    cd memory-service
    docker compose -p isac-memory-test -f docker-compose.test.yml up -d --build
    docker compose -p isac-memory-test-ts -f docker-compose.test-ts.yml up -d --build
    cd ..
    pytest tests/test_ts_parity.py -v

向き先は ISAC_PARITY_PY_URL（既定 http://localhost:8200）と ISAC_PARITY_TS_URL（既定 http://localhost:8300）。
どちらかに繋がらなければ飛ばす。
"""
import json
import os
import re
import uuid
from pathlib import Path

import pytest
import requests

PY_URL = os.environ.get("ISAC_PARITY_PY_URL", "http://localhost:8200")
TS_URL = os.environ.get("ISAC_PARITY_TS_URL", "http://localhost:8300")
FIXTURES = Path(__file__).resolve().parent.parent / "memory-service" / "test" / "fixtures"
SCORE_TOLERANCE = 1e-4  # debug の score は小数 4 桁に丸めてある。丸める前の最後の桁の違いで 1 つずれうる
TIMEOUT = 30
TRUNCATION_MARK_HEAD = "…（以下略。"


def alive(url: str) -> bool:
    """サービスが応答するか"""
    try:
        return requests.get(f"{url}/health", timeout=3).status_code == 200
    except requests.RequestException:
        return False


pytestmark = pytest.mark.skipif(not (alive(PY_URL) and alive(TS_URL)), reason="Python 版と TypeScript 版の両方が動いていない")


def both(method: str, path: str, **kwargs) -> tuple[requests.Response, requests.Response]:
    """同じ要求を両方に送る"""
    kwargs.setdefault("allow_redirects", False)
    return (requests.request(method, f"{PY_URL}{path}", timeout=TIMEOUT, **kwargs),
            requests.request(method, f"{TS_URL}{path}", timeout=TIMEOUT, **kwargs))


def comparable(memory: dict, ids: dict[str, str]) -> dict:
    """記憶の応答から、実行ごとに変わる値を除く。id は「何番目に入れた記憶か」に直す"""
    out = dict(memory)
    out["id"] = ids.get(memory["id"], memory["id"])
    out["content"] = re.sub(r"GET /memory/[0-9a-f]{8}", "GET /memory/ID", memory["content"])
    out["superseded_by"] = ids.get(memory["superseded_by"], memory["superseded_by"])
    for key in ("created_at", "score"):
        out.pop(key, None)
    if memory.get("abridged"):
        # 短くした本文には記憶の id が入る（「全文は GET /memory/{id}」）。id は実行ごとに違い、トークン数が 1〜2 ずれるので比べない
        out.pop("tokens")
    out["expires_at"] = memory["expires_at"][:10] if memory["expires_at"] else None  # 日付まで（時刻は実行の時点で違う）
    return out


def assert_same_memories(py: list[dict], ts: list[dict], py_ids: dict, ts_ids: dict, where: str) -> bool:
    """記憶の並びが同じ（順番・中身・スコア）。全部を比べられたら True を返す。

    短くした記憶（abridged）があると、そのトークン数は記憶の id に依って 1〜2 ずれ、残りの予算に入る記憶が変わりうる。
    その場合は、最初の短くした記憶までを厳密に比べ、その後ろは選ばれた記憶が同じときだけ比べる（違えば False を返す）。
    """
    a = [comparable(m, py_ids) for m in py]
    b = [comparable(m, ts_ids) for m in ts]
    complete = True
    if [m["id"] for m in a] != [m["id"] for m in b]:
        first = next((i for i, (x, y) in enumerate(zip(a, b)) if x.get("abridged") or y.get("abridged")), None)
        assert first is not None, f"{where}: 選ばれた記憶か順番が違う"
        a, b, py, ts = a[:first + 1], b[:first + 1], py[:first + 1], ts[:first + 1]
        assert [m["id"] for m in a] == [m["id"] for m in b], f"{where}: 最初の短くした記憶までの、選ばれた記憶か順番が違う"
        complete = False
    for x, y in zip(a, b):
        if x.get("abridged") == "truncated" and y.get("abridged") == "truncated":
            # 切り詰める長さは「印（記憶の id を含む）のトークン数」で決まるので、id が違うと切る位置が数文字ずれる。
            # 印を除いた本文が、片方がもう片方の先頭になっていて、長さの差が小さいことを確かめる
            cx, cy = (m["content"].split(TRUNCATION_MARK_HEAD)[0].rstrip() for m in (x, y))
            short, long = sorted((cx, cy), key=len)
            assert long.startswith(short) and len(long) - len(short) <= 20, f"{where}: 記憶 {x['id']} の切り詰めた本文が違う"
            x, y = {**x, "content": ""}, {**y, "content": ""}
        assert x == y, f"{where}: 記憶 {x['id']} の中身が違う"
    for x, y in zip(py, ts):
        if x.get("score") is not None or y.get("score") is not None:
            assert abs(x["score"] - y["score"]) <= SCORE_TOLERANCE, f"{where}: スコアが違う {x['score']} / {y['score']}"
    return complete


@pytest.fixture(scope="module")
def inputs() -> dict:
    return json.loads((FIXTURES / "inputs.json").read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def seeded(inputs: dict) -> dict:
    """両方のサービスに同じ記憶を入れる。プロジェクトの ID と、各サービスの id → 入れた順の番号 の対応を返す"""
    project = f"parity-{uuid.uuid4().hex[:8]}"
    items = inputs["item_sets"][6]  # 120 件
    long_text = "\n".join(it["content"] for it in items[:12])
    types = ["decision", "work", "knowledge"]
    entries = []
    for i, it in enumerate(items):
        entry = {"content": it["content"], "tags": it["tags"], "type": types[i % 3], "scope": "project", "scope_id": project,
                 "importance": [0.3, 0.5, 0.5, 0.8, 0.95][i % 5]}
        if i % 7 == 0:
            entry["summary"] = f"書き手の要約 {i}"
        if i % 11 == 0:
            entry["category"] = "test"
        if i % 13 == 0:
            entry["metadata"] = {"file": "src/api/users.py", "note": "x"}
        if i % 17 == 0:
            entry["provisional"] = True
            entry["session_id"] = "parity-session"
        if i % 19 == 0:
            entry["source"] = "hook:post-edit"
        entries.append(entry)
    entries += [
        {"content": long_text, "type": "decision", "scope": "project", "scope_id": project, "importance": 0.99, "summary": "長い決定の、書き手の要約"},
        {"content": long_text + "\n（要約なし）", "type": "decision", "scope": "project", "scope_id": project, "importance": 0.98},
        {"content": long_text + "\n（作業）", "type": "work", "scope": "project", "scope_id": project},
        {"content": "認証のテストを足す", "type": "todo", "scope": "project", "scope_id": project, "metadata": {"owner": "parity@example.com"}},
        {"content": "検索の設計を見直す", "type": "todo", "scope": "project", "scope_id": project, "metadata": {"owner": "parity@example.com"}},
        {"content": "他人の todo。認証", "type": "todo", "scope": "project", "scope_id": project, "metadata": {"owner": "other@example.com"}},
        {"content": "完了した todo。認証", "type": "todo", "scope": "project", "scope_id": project, "metadata": {"owner": "parity@example.com", "status": "done"}},
        {"content": "期限つきの記憶。認証", "type": "work", "scope": "project", "scope_id": project, "expires_at": "2099-12-31T23:59:59"},
        {"content": "期限切れの記憶。認証", "type": "work", "scope": "project", "scope_id": project, "expires_at": "2000-01-01"},
        {"content": "key つきの記憶。認証", "type": "knowledge", "scope": "project", "scope_id": project, "key": "parity-key"},
        {"content": "key つきの記憶を上書きした。認証と検索", "type": "knowledge", "scope": "project", "scope_id": project, "key": "parity-key", "tags": ["auth"]},
        {"content": "特殊文字 \"二重\" '一重' <tag> & \\ ` $VAR \t タブ\n2 行目 🎉 \x1b[31m制御文字", "type": "knowledge", "scope": "project", "scope_id": project},
    ]
    py_ids: dict[str, str] = {}
    ts_ids: dict[str, str] = {}
    stores = []
    for n, entry in enumerate(entries):
        py, ts = both("POST", "/store", json=entry)
        assert py.status_code == ts.status_code == 200, (n, py.text[:200], ts.text[:200])
        py_ids[py.json()["id"]] = f"#{n}"
        ts_ids[ts.json()["id"]] = f"#{n}"
        stores.append((py.json(), ts.json()))
    return {"project": project, "py_ids": py_ids, "ts_ids": ts_ids, "stores": stores, "count": len(entries)}


def test_store_responses_match(seeded: dict) -> None:
    """保存の応答（トークン数・カテゴリ・タグ・版・メッセージ・警告）が同じ"""
    for n, (py, ts) in enumerate(seeded["stores"]):
        py, ts = dict(py), dict(ts)
        py["id"], ts["id"] = seeded["py_ids"][py["id"]], seeded["ts_ids"][ts["id"]]
        assert py == ts, f"{n} 番目の保存"


def test_get_memory_matches(seeded: dict) -> None:
    """GET /memory/{id} が同じ"""
    for (py_id, n), ts_id in zip(seeded["py_ids"].items(), seeded["ts_ids"]):
        py, ts = requests.get(f"{PY_URL}/memory/{py_id}", timeout=TIMEOUT), requests.get(f"{TS_URL}/memory/{ts_id}", timeout=TIMEOUT)
        assert py.status_code == ts.status_code == 200
        assert comparable(py.json(), seeded["py_ids"]) == comparable(ts.json(), seeded["ts_ids"]), n


SEARCH_VARIANTS = [
    {}, {"limit": 100}, {"limit": 3, "offset": 2}, {"type": "decision"}, {"type": "todo"}, {"category": "test"}, {"tags": "api, 認証"},
    {"tags": "ISAC"}, {"include_deprecated": "true"}, {"provisional": "true"}, {"provisional": "false"}, {"source": "hook:post-edit"},
    {"session_id": "parity-session"}, {"fallback": "false"}, {"scope": "project"}, {"scope": "global"}, {"limit": 0}, {"limit": -1}, {"offset": 1000},
    {"review_flag": "needs_review"},
]


def test_search_matches(seeded: dict, inputs: dict) -> None:
    """GET /search が、クエリと絞り込みの組み合わせで同じ"""
    checked = 0
    for qi, query in enumerate(inputs["queries"] + ["*", "認証", "auth"]):
        if not query:
            continue  # 空のクエリは下の不正な入力で見る
        for vi, variant in enumerate(SEARCH_VARIANTS if qi % 4 == 0 else SEARCH_VARIANTS[:3]):
            params = {"query": query, "scope_id": seeded["project"], **variant}
            py, ts = both("GET", "/search", params=params)
            assert py.status_code == ts.status_code, (params, py.text[:200], ts.text[:200])
            assert py.json()["count"] == ts.json()["count"], params
            assert_same_memories(py.json()["memories"], ts.json()["memories"], seeded["py_ids"], seeded["ts_ids"], f"search {qi}/{vi}")
            checked += 1
    assert checked > 100


CONTEXT_VARIANTS = [
    {}, {"debug": True}, {"max_tokens": 300, "debug": True}, {"max_tokens": 100}, {"max_tokens": 50000, "debug": True}, {"max_tokens": 0}, {"max_tokens": -10},
    {"owner": "parity@example.com", "debug": True}, {"owner": "nobody@example.com"}, {"category": "test", "debug": True},
    {"session_id": "parity-session", "debug": True}, {"include_edit_logs": True}, {"include_deprecated": True}, {"max_tokens": 81, "owner": "parity@example.com"},
]
LAYERS = ["global_knowledge", "team_knowledge", "project_decisions", "project_recent", "my_todos"]


@pytest.mark.parametrize("method", ["GET", "POST"])
def test_context_matches(seeded: dict, inputs: dict, method: str) -> None:
    """/context が、クエリ・予算・絞り込みの組み合わせで同じ（選ばれる記憶・順番・短くした本文・トークン数・スコア）"""
    checked = compared = complete = 0
    for qi, query in enumerate(inputs["queries"] + ["認証", "zzzz 該当なし"]):
        if not query:
            continue
        for vi, variant in enumerate(CONTEXT_VARIANTS if qi % 3 == 0 else CONTEXT_VARIANTS[:4]):
            body = {"query": query, **variant}
            if method == "GET" and len(query) > 1500:
                continue  # 長いクエリは POST で送る
            py, ts = both(method, f"/context/{seeded['project']}", **({"params": body} if method == "GET" else {"json": body}))
            assert py.status_code == ts.status_code == 200, (body, py.text[:200], ts.text[:200])
            assert list(py.json()) == list(ts.json())
            for layer in LAYERS:
                if layer == "global_knowledge":
                    continue  # 全体共有の記憶は、ほかのテストが入れたものが混ざるので下で別に見る
                compared += 1
                complete += assert_same_memories(py.json()[layer], ts.json()[layer], seeded["py_ids"], seeded["ts_ids"], f"{method} context {qi}/{vi} {layer}")
            checked += 1
    assert checked > 50
    assert complete >= compared * 0.9, f"全部を比べられた層が少ない（{complete}/{compared}）"


INVALID = [
    ("POST", "/store", {"json": {}}),
    ("POST", "/store", {"json": {"content": ""}}),
    ("POST", "/store", {"json": {"content": "  \n "}}),
    ("POST", "/store", {"json": {"content": "x" * 65537}}),
    ("POST", "/store", {"json": {"content": "x", "type": "bad"}}),
    ("POST", "/store", {"json": {"content": "x", "importance": 2}}),
    ("POST", "/store", {"json": {"content": "x", "importance": "abc"}}),
    ("POST", "/store", {"json": {"content": "x", "tags": ["a", 1]}}),
    ("POST", "/store", {"json": {"content": "x", "expires_at": "tomorrow"}}),
    ("POST", "/store", {"json": {"content": "x", "source": "Bad Source"}}),
    ("POST", "/store", {"json": {"content": "x", "key": ""}}),
    ("POST", "/store", {"json": {"content": "x", "type": "todo", "metadata": {"status": "doing"}}}),
    ("POST", "/store", {"json": {"content": "x", "scope": "team"}}),
    ("POST", "/store", {"json": [1, 2]}),
    ("POST", "/store", {"data": "{not json", "headers": {"Content-Type": "application/json"}}),
    ("POST", "/store", {"data": "", "headers": {"Content-Type": "application/json"}}),
    ("GET", "/search", {}),
    ("GET", "/search", {"params": {"query": "x", "limit": 101}}),
    ("GET", "/search", {"params": {"query": "x", "limit": "abc"}}),
    ("GET", "/search", {"params": {"query": "x", "offset": -1}}),
    ("GET", "/search", {"params": {"query": "x", "scope": "bad"}}),
    ("GET", "/search", {"params": {"query": "x", "provisional": "maybe"}}),
    ("GET", "/search", {"params": {"query": "x", "review_flag": "other"}}),
    ("GET", "/context/p", {}),
    ("GET", "/context/p", {"params": {"query": "x", "max_tokens": "1.5"}}),
    ("GET", "/context/p", {"params": {"query": "x", "category": "nope"}}),
    ("POST", "/context/p", {"json": {"query": ""}}),
    ("POST", "/context/p", {"json": {"query": "q" * 20001}}),
    ("POST", "/context/p", {"json": {}}),
    ("GET", "/memory/no-such-id", {}),
    ("GET", "/no-such-path", {}),
    ("GET", "/no-such-path/", {}),
    ("POST", "/search", {"params": {"query": "x"}}),
    ("DELETE", "/store", {}),
    ("PUT", "/context/p", {"json": {"query": "x"}}),
    ("POST", "/store", {"data": '{"content": "x"}', "headers": {"Content-Type": "application/x-www-form-urlencoded"}}),
    ("POST", "/store", {"data": '{"content": "x"}', "headers": {"Content-Type": "text/plain"}}),
    ("POST", "/store", {"json": {"content": "x", "type": "todo", "metadata": {"status": "doing", "owner": []}}}),
]
REDIRECTS = ["/search/?query=x", "/context/p/?query=x", "/store/", "/health/"]


@pytest.mark.parametrize("path", REDIRECTS)
def test_trailing_slash_redirects_match(path: str) -> None:
    """末尾に / を付けた要求は、どちらも 307 で / の無い経路に送る"""
    py, ts = both("GET", path)
    assert py.status_code == ts.status_code == 307
    strip = lambda r, base: r.headers["Location"].replace(base, "")
    assert strip(py, PY_URL) == strip(ts, TS_URL)


def test_method_not_allowed_matches() -> None:
    """違うメソッドは、どちらも 405 で、使えるメソッドを Allow に入れる"""
    for method, path in (("POST", "/search?query=x"), ("DELETE", "/store"), ("PATCH", "/health")):
        py, ts = both(method, path)
        assert py.status_code == ts.status_code == 405
        assert py.headers["Allow"] == ts.headers["Allow"], (method, path)


def test_todo_empty_metadata_values_match() -> None:
    """todo の metadata の空の配列は、どちらも未指定として扱う"""
    py, ts = both("POST", "/store", json={"content": "todo", "type": "todo", "scope_id": "parity-todo", "metadata": {"status": []}})
    assert py.status_code == ts.status_code == 200
    assert py.json()["warnings"] == ts.json()["warnings"]


@pytest.mark.parametrize("case", range(len(INVALID)))
def test_invalid_requests_match(case: int) -> None:
    """不正な入力への応答（状態コードと、エラーの種類・場所・文面）が同じ"""
    method, path, kwargs = INVALID[case]
    py, ts = both(method, path, **kwargs)
    assert py.status_code == ts.status_code, (py.text[:300], ts.text[:300])
    a, b = py.json(), ts.json()
    if isinstance(a.get("detail"), list):
        # 検証エラー: 種類・場所・文面を比べる（input と ctx は、Python の表現に依る値を含むので比べない）
        strip = lambda errors: [{k: e.get(k) for k in ("type", "loc", "msg")} for e in errors]
        assert strip(a["detail"]) == strip(b["detail"])
    else:
        assert a == b


def test_empty_query_is_accepted_by_get(seeded: dict) -> None:
    """GET /search と GET /context は、空のクエリを受け付ける（一覧を返す）"""
    py, ts = both("GET", "/search", params={"query": "", "scope_id": seeded["project"], "limit": 100})
    assert py.status_code == ts.status_code == 200
    assert_same_memories(py.json()["memories"], ts.json()["memories"], seeded["py_ids"], seeded["ts_ids"], "search 空のクエリ")

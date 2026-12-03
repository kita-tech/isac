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


# ---- 書き込みの操作（PATCH・廃止と復元・/batch・フィードバック・版の履歴・削除）の突き合わせ ----

VOLATILE_KEYS = ("created_at", "changed_at", "review_flagged_at", "last_accessed_at", "last_activity", "audited_at", "at", "api_key", "ip_address")


def normalized(value, ids: dict[str, str]):
    """応答から、実行ごとに変わる値を除く（id は名前に、時刻は除くか日付だけに、タグは並べ替える）"""
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            if k in VOLATILE_KEYS:
                out[k] = v is not None
            elif k == "expires_at" and isinstance(v, str):
                out[k] = v[:10]
            elif k == "tags" and isinstance(v, list) and all(isinstance(t, str) for t in v):
                out[k] = sorted(v)  # Python 版は、PATCH の後のタグの順が決まっていない
            else:
                out[k] = normalized(v, ids)
        return out
    if isinstance(value, (list, tuple)):
        return [normalized(v, ids) for v in value]
    if isinstance(value, str):
        for real, name in ids.items():
            value = value.replace(real, name)
    return value


class Scenario:
    """1 つのサービスに対して一連の操作を行い、応答を記録する"""

    def __init__(self, url: str, project: str):
        self.url, self.project, self.ids, self.log = url, project, {}, []

    def call(self, label: str, method: str, path: str, name: str | None = None, view=None, **kwargs):
        """要求を送り、(ラベル, 状態コード, 本文) を記録する。name を渡すと、応答の id にその名前を付ける。

        view を渡すと、記録するのは view(本文)（ほかのテストのデータが混ざる一覧から、このシナリオの分だけを取り出す）。返すのは元の本文。
        """
        r = requests.request(method, f"{self.url}{path}", timeout=TIMEOUT, **kwargs)
        try:
            body = r.json()
        except ValueError:
            body = r.text
        if view is not None and r.status_code == 200:
            self.log.append((label, r.status_code, view(body)))
            return body
        if name and isinstance(body, dict) and "id" in body:
            self.ids[body["id"]] = f"<{name}>"
        # /batch が新しく作った記憶にも、順に名前を付ける
        if isinstance(body, dict) and isinstance(body.get("results"), list):
            for item in body["results"]:
                if isinstance(item, dict) and item.get("id") and item["id"] not in self.ids:
                    self.ids[item["id"]] = f"<{label}#{item['index']}>"
        self.log.append((label, r.status_code, body))
        return body

    def entry(self, content: str, **extra) -> dict:
        return {"content": content, "type": "knowledge", "scope": "project", "scope_id": self.project, **extra}

    def result(self) -> list:
        return [(label, status, normalized(body, self.ids)) for label, status, body in self.log]


def write_scenario(s: Scenario) -> None:
    """書き込みの操作をひととおり行う"""
    e = s.entry
    a = s.call("store a", "POST", "/store", "a", json=e("最初の本文", key="k1", tags=["x"]))["id"]
    M = f"/memory/{a}"
    s.call("patch 本文・タグ・分類", "PATCH", M, json={"content": "書き直した本文\n2 行目", "tags": [" B ", "a", "a", "C", " "], "category": "api", "importance": 0.9, "summary": "書いた要約"})
    s.call("get", "GET", M)
    s.call("patch タグの追加と削除", "PATCH", M, json={"add_tags": ["New", "a"], "remove_tags": [" B", "none"]})
    s.call("patch タグの削除だけ", "PATCH", M, json={"remove_tags": ["new"]})
    s.call("patch tags があれば add は見ない", "PATCH", M, json={"tags": ["only"], "add_tags": ["ignored"]})
    s.call("patch 空の add_tags", "PATCH", M, json={"add_tags": []})
    s.call("patch metadata（更新できるキーとできないキー）", "PATCH", M, json={"metadata": {"priority": "high", "owner": "x", "zzz": 1, "due_date": None}})
    s.call("patch metadata（できないキーだけ）", "PATCH", M, json={"metadata": {"owner": "x"}})
    s.call("patch 空の metadata", "PATCH", M, json={"metadata": {}})
    s.call("patch 変えられない項目つき", "PATCH", M, json={"scope": "global", "type": "work", "importance": 0.2})
    s.call("patch 変えられない項目だけ", "PATCH", M, json={"session_id": "s"})
    s.call("patch 何も無い", "PATCH", M, json={})
    s.call("patch 空の本文", "PATCH", M, json={"content": " \n"})
    s.call("patch 長すぎる本文", "PATCH", M, json={"content": "x" * 65537})
    s.call("patch 範囲外の重要度", "PATCH", M, json={"importance": 2})
    s.call("patch 一覧に無い分類", "PATCH", M, json={"category": "nope"})
    s.call("patch 暫定と根拠", "PATCH", M, json={"provisional": True, "source_ref": "PR #1"})
    s.call("patch 印を付ける", "PATCH", M, json={"review_flag": "needs_review", "review_reason": "確かめる"})
    s.call("patch 不正な印", "PATCH", M, json={"review_flag": "other"})
    s.call("get 印つき", "GET", M)
    s.call("patch 印を外す", "PATCH", M, json={"review_flag": None})
    s.call("patch 制御文字", "PATCH", M, json={"content": "NUL\x00 と ESC\x1b[31m と\ttab"})
    s.call("get 制御文字", "GET", M)
    s.call("revisions", "GET", f"{M}/revisions")
    s.call("patch 無い記憶", "PATCH", "/memory/no-such-id", json={"content": "x"})
    s.call("revisions 無い記憶", "GET", "/memory/no-such-id/revisions")

    t = s.call("store todo", "POST", "/store", "todo", json=e("やること", type="todo", metadata={"owner": "me@example.com"}))["id"]
    s.call("todo 完了", "PATCH", f"/memory/{t}", json={"metadata": {"status": "done", "completed_at": "2026-12-03T00:00:00Z"}})
    s.call("todo get（期限が付く）", "GET", f"/memory/{t}")
    s.call("todo 不正な状態", "PATCH", f"/memory/{t}", json={"metadata": {"status": "doing"}})
    s.call("todo 不正な状態（数）", "PATCH", f"/memory/{t}", json={"metadata": {"status": 1}})
    for n, bad in enumerate(["it's", 'say "x"', "a'b\"c\\d\n", ["done"], {"a": [True, None]}, 1.5]):
        s.call(f"todo 不正な状態（文面 {n}）", "PATCH", f"/memory/{t}", json={"metadata": {"status": bad}})
    s.call("todo 未完了に戻す", "PATCH", f"/memory/{t}", json={"metadata": {"status": "pending"}})
    s.call("todo get（期限が外れる）", "GET", f"/memory/{t}")

    for label, body in (("stale", {"verdict": "stale", "reason": "  手順が変わった  "}), ("wrong", {"verdict": "wrong", "reason": "逆" * 300}),
                        ("理由なし", {"verdict": "wrong"}), ("空白だけの理由", {"verdict": "stale", "reason": "  "}), ("useful", {"verdict": "useful"}),
                        ("不正な判定", {"verdict": "bad"}), ("長い理由", {"verdict": "stale", "reason": "x" * 201}), ("空", {})):
        s.call(f"feedback {label}", "POST", f"{M}/feedback", json=body)
        s.call(f"feedback {label} の後", "GET", M)
    s.call("feedback 無い記憶", "POST", "/memory/no-such-id/feedback", json={"verdict": "useful"})

    s.call("廃止: 後継が無い", "PATCH", f"{M}/deprecate", json={"deprecated": True, "superseded_by": "no-such-id"})
    s.call("廃止", "PATCH", f"{M}/deprecate", json={"deprecated": True, "superseded_by": t})
    s.call("廃止の後", "GET", M)
    s.call("廃止: もう一度", "PATCH", f"{M}/deprecate", json={"deprecated": True})
    b = s.call("store b（同じ key。a は廃止済みなので新しく作る）", "POST", "/store", "b", json=e("b の本文", key="k1"))["id"]
    s.call("復元: 同じ key の有効な記憶がある", "PATCH", f"{M}/deprecate", json={"deprecated": False})
    s.call("b を廃止", "PATCH", f"/memory/{b}/deprecate", json={"deprecated": True})
    s.call("復元", "PATCH", f"{M}/deprecate", json={"deprecated": False, "superseded_by": "ignored"})
    s.call("復元の後", "GET", M)
    s.call("廃止: 項目なし", "PATCH", f"{M}/deprecate", json={})
    s.call("廃止: 無い記憶", "PATCH", "/memory/no-such-id/deprecate", json={"deprecated": True})

    # /batch: 前の操作の結果を、後の操作が見る
    r = s.call("batch 同じ key を 2 回（2 回目は上書き）と廃止", "POST", "/batch", json={"operations": [
        {"op": "store", "entry": e("1 回目", key="t1")},
        {"op": "store", "entry": e("2 回目", key="t1", summary="要約")},
        {"op": "store", "entry": e("key なし")},
        {"op": "deprecate", "id": b},
        {"op": "deprecate", "id": b, "superseded_by": a},
    ]})
    t1 = r["results"][0]["id"]
    s.ids[t1], s.ids[r["results"][2]["id"]] = "<t1>", "<nokey>"
    s.call("batch の後: t1", "GET", f"/memory/{t1}")
    s.call("batch の後: t1 の履歴", "GET", f"/memory/{t1}/revisions")
    s.call("batch の後: b", "GET", f"/memory/{b}")
    r = s.call("batch 既存の key の記憶を廃止してから、同じ key で保存（新しく作る）し、もう一度保存（それを上書き）", "POST", "/batch", json={"operations": [
        {"op": "deprecate", "id": t1},
        {"op": "store", "entry": e("t1 の後継", key="t1")},
        {"op": "store", "entry": e("t1 の後継を上書き", key="t1", tags=["z"])},
    ]})
    t1b = r["results"][1]["id"]
    s.ids[t1b] = "<t1b>"
    s.call("t1b", "GET", f"/memory/{t1b}")
    r = s.call("batch 自分自身を supersedes（置き換え）してから、同じ key で保存（置き換えた方を上書き）", "POST", "/batch", json={"operations": [
        {"op": "store", "entry": e("t1b を置き換え", key="t1", supersedes=[t1b, "no-such-id", t1b])},
        {"op": "store", "entry": e("置き換えた方を上書き", key="t1")},
        {"op": "store", "entry": e("上書き済みの古い方をもう一度 supersedes", supersedes=[t1b])},
    ]})
    t1c = r["results"][0]["id"]
    s.ids[t1c], s.ids[r["results"][2]["id"]] = "<t1c>", "<extra>"
    s.call("t1b（廃止された）", "GET", f"/memory/{t1b}")
    s.call("t1c", "GET", f"/memory/{t1c}")
    s.call("batch 途中で失敗（無い記憶の廃止）", "POST", "/batch", json={"operations": [
        {"op": "store", "entry": e("上書きされるはず", key="t1")}, {"op": "store", "entry": e("新規")}, {"op": "deprecate", "id": "no-such-id"}]})
    s.call("失敗の後: t1c は変わっていない", "GET", f"/memory/{t1c}")
    s.call("batch タイプの違う上書き", "POST", "/batch", json={"operations": [
        {"op": "store", "entry": e("ok")}, {"op": "store", "entry": e("作業", key="t1", type="work")}]})
    s.call("batch 同じ batch の中でタイプの違う上書き", "POST", "/batch", json={"operations": [
        {"op": "store", "entry": e("知見", key="t9")}, {"op": "store", "entry": e("作業", key="t9", type="work")}]})
    s.call("batch entry なし", "POST", "/batch", json={"operations": [{"op": "store"}]})
    s.call("batch id なし", "POST", "/batch", json={"operations": [{"op": "store", "entry": e("ok")}, {"op": "deprecate"}]})
    s.call("batch 空の本文", "POST", "/batch", json={"operations": [{"op": "store", "entry": e("  ")}]})
    s.call("batch 不正な op", "POST", "/batch", json={"operations": [{"op": "delete", "id": a}]})
    s.call("batch 不正な entry", "POST", "/batch", json={"operations": [{"op": "store", "entry": {"content": "x", "type": "bad"}}]})
    s.call("batch 空", "POST", "/batch", json={"operations": []})
    s.call("batch 項目なし", "POST", "/batch", json={})
    s.call("batch 51 件", "POST", "/batch", json={"operations": [{"op": "store", "entry": e(f"n{i}")} for i in range(51)]})
    s.call("batch todo（owner なしの警告）", "POST", "/batch", json={"operations": [{"op": "store", "entry": e("todo", type="todo")}]})
    s.call("検索: 有効な記憶", "GET", "/search", params={"query": "*", "scope_id": s.project, "limit": 100})
    s.call("検索: 廃止済みも", "GET", "/search", params={"query": "*", "scope_id": s.project, "limit": 100, "include_deprecated": "true"})

    s.call("削除", "DELETE", M)
    s.call("削除の後", "GET", M)
    s.call("削除の後の履歴", "GET", f"{M}/revisions")
    s.call("削除: もう一度", "DELETE", M)
    s.call("同じ key で保存（削除したので新しく作れる）", "POST", "/store", "a2", json=e("a の後", key="k1"))


def test_write_operations_match() -> None:
    """PATCH・廃止と復元・/batch・フィードバック・版の履歴・削除の応答が、一連の操作を通して同じ"""
    project = f"parity-w-{uuid.uuid4().hex[:8]}"
    py, ts = Scenario(PY_URL, project), Scenario(TS_URL, project)
    write_scenario(py)
    write_scenario(ts)
    a, b = py.result(), ts.result()
    assert len(a) == len(b) > 80
    for (label, status_a, body_a), (_, status_b, body_b) in zip(a, b):
        if label.startswith("検索"):
            # 並びは作成時刻の順。同じ batch の中の記憶は Python 版では同じ時刻になりうるので、集合として比べる
            key = lambda m: json.dumps(m, sort_keys=True, ensure_ascii=False)
            strip = lambda body: sorted(({k: v for k, v in m.items() if k not in ("tokens",)} for m in body["memories"]), key=key)
            assert (status_a, strip(body_a)) == (status_b, strip(body_b)), label
            continue
        if status_a == 422 and isinstance(body_a.get("detail"), list):
            strip = lambda errors: [{k: e.get(k) for k in ("type", "loc", "msg")} for e in errors]
            assert (status_a, strip(body_a["detail"])) == (status_b, strip(body_b["detail"])), label
            continue
        assert (status_a, body_a) == (status_b, body_b), label


# ---- 同時の書き込み（TypeScript 版だけ。Python 版は要求を 1 本ずつ処理するので、競合が起きない） ----

def _in_parallel(count: int, send) -> list[requests.Response]:
    """send(i) を count 本、同時に呼ぶ"""
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=count) as pool:
        return list(pool.map(send, range(count)))


def _assert_history_is_complete(memory_id: str, succeeded: int, created: int = 1) -> None:
    """成功した書き込みの数だけ版が進み、履歴に抜けが無い"""
    memory = requests.get(f"{TS_URL}/memory/{memory_id}", timeout=TIMEOUT).json()
    history = requests.get(f"{TS_URL}/memory/{memory_id}/revisions", timeout=TIMEOUT).json()
    assert memory["revision"] == succeeded + (1 - created)
    assert [r["revision"] for r in history["revisions"]] == list(range(1, memory["revision"]))


def test_concurrent_upserts_keep_one_memory_and_full_history() -> None:
    """同じ key への同時の保存: 1 件の記憶になり、成功した数だけ版が進み、履歴が欠けない。重なり続けた分は 409 で、500 にはならない"""
    project = f"parity-race-{uuid.uuid4().hex[:8]}"
    responses = _in_parallel(8, lambda i: requests.post(f"{TS_URL}/store", timeout=TIMEOUT, json={
        "content": f"同時の保存 {i}", "type": "knowledge", "scope": "project", "scope_id": project, "key": "same"}))
    assert {r.status_code for r in responses} <= {200, 409}, [r.text[:200] for r in responses if r.status_code not in (200, 409)]
    ok = [r.json() for r in responses if r.status_code == 200]
    assert ok and len({r["id"] for r in ok}) == 1
    assert sorted(r["revision"] for r in ok) == list(range(1, len(ok) + 1))
    assert sum(r["created"] for r in ok) == 1
    found = requests.get(f"{TS_URL}/search", params={"query": "*", "scope_id": project, "include_deprecated": "true"}, timeout=TIMEOUT).json()
    assert found["count"] == 1
    _assert_history_is_complete(ok[0]["id"], len(ok))


def test_concurrent_patches_and_batches_keep_full_history() -> None:
    """同じ記憶への同時の PATCH と /batch（key での上書き）: 成功した数だけ版が進み、履歴が欠けない"""
    project = f"parity-race-{uuid.uuid4().hex[:8]}"
    entry = {"content": "最初", "type": "knowledge", "scope": "project", "scope_id": project, "key": "k"}
    memory_id = requests.post(f"{TS_URL}/store", json=entry, timeout=TIMEOUT).json()["id"]

    def send(i: int) -> requests.Response:
        if i % 2:
            return requests.patch(f"{TS_URL}/memory/{memory_id}", json={"add_tags": [f"t{i}"]}, timeout=TIMEOUT)
        return requests.post(f"{TS_URL}/batch", timeout=TIMEOUT, json={"operations": [{"op": "store", "entry": {**entry, "content": f"batch {i}"}}]})

    responses = _in_parallel(8, send)
    assert {r.status_code for r in responses} <= {200, 409}, [r.text[:200] for r in responses if r.status_code not in (200, 409)]
    succeeded = sum(r.status_code == 200 for r in responses)
    assert succeeded >= 1
    _assert_history_is_complete(memory_id, succeeded, created=0)



# ---- 管理・一覧・統計・自動整理の監査（段階 3） ----

ADMIN = {"X-API-Key": os.environ.get("ISAC_PARITY_ADMIN_KEY", "isac_test_admin_key_12345")}


def admin_scenario(s: Scenario, run: str) -> None:
    """管理・一覧・統計・書き出しと取り込み・自動整理の監査をひととおり行う。run は、この実行だけの名前の印"""
    e = s.entry
    P, P2 = s.project, f"{s.project}-other"
    team, alice, bob, viewer = f"team-{run}", f"alice-{run}", f"bob-{run}", f"viewer-{run}"
    mine = lambda key, field: (lambda body: sorted((x for x in body[key] if run in str(x.get(field))), key=lambda x: str(x.get(field))))

    # チームと利用者
    s.call("team 作成", "POST", "/admin/teams", headers=ADMIN, json={"id": team, "name": "チーム"})
    s.call("team 重複", "POST", "/admin/teams", headers=ADMIN, json={"id": team, "name": "x"})
    s.call("team 項目なし", "POST", "/admin/teams", headers=ADMIN, json={"id": team})
    s.call("team 一覧", "GET", "/admin/teams", headers=ADMIN, view=mine("teams", "id"))
    keys = {}
    for user, body in ((alice, {"team_id": team}), (bob, {}), (viewer, {"role": "viewer"})):
        keys[user] = {"X-API-Key": s.call(f"user 作成 {user[:5]}", "POST", "/admin/users", headers=ADMIN, json={"id": user, **body})["api_key"]}
    A, B, V = keys[alice], keys[bob], keys[viewer]
    s.call("user 重複", "POST", "/admin/users", headers=ADMIN, json={"id": alice})
    s.call("user 役割の誤り", "POST", "/admin/users", headers=ADMIN, json={"id": f"x-{run}", "role": "owner"})
    s.call("user 無いチーム", "POST", "/admin/users", headers=ADMIN, json={"id": f"noteam-{run}", "team_id": f"none-{run}"})
    s.call("user 一覧", "GET", "/admin/users", headers=ADMIN, view=mine("users", "id"))
    for label, method, path in (("team 作成", "POST", "/admin/teams"), ("team 一覧", "GET", "/admin/teams"), ("user 作成", "POST", "/admin/users"),
                                ("user 一覧", "GET", "/admin/users"), ("鍵の再発行", "POST", f"/admin/users/{bob}/regenerate-key"),
                                ("監査ログ", "GET", "/admin/audit-logs"), ("掃除", "POST", "/cleanup"), ("取り込み", "POST", "/import")):
        s.call(f"管理者でない: {label}", method, path, headers=A, **({"json": {"id": "x", "name": "x", "memories": []}} if method == "POST" else {}))
    regenerated = s.call("鍵の再発行", "POST", f"/admin/users/{bob}/regenerate-key", headers=ADMIN)["api_key"]
    s.call("古い鍵は使えない", "GET", f"/projects/{P}/members", headers=B)
    B = {"X-API-Key": regenerated}
    s.call("鍵の再発行（無い利用者）", "POST", f"/admin/users/none-{run}/regenerate-key", headers=ADMIN)

    # プロジェクトのメンバー
    s.call("member 追加（プロジェクトの管理者）", "POST", f"/projects/{P}/members", headers=ADMIN, json={"user_id": alice, "role": "admin"})
    s.call("member 追加（管理者でないメンバーから）", "POST", f"/projects/{P}/members", headers=B, json={"user_id": bob})
    s.call("member 追加（プロジェクトの管理者から）", "POST", f"/projects/{P}/members", headers=A, json={"user_id": bob})
    s.call("member 追加（閲覧だけ）", "POST", f"/projects/{P}/members", headers=A, json={"user_id": viewer, "role": "viewer"})
    s.call("member 重複", "POST", f"/projects/{P}/members", headers=A, json={"user_id": bob})
    s.call("member 無い利用者", "POST", f"/projects/{P}/members", headers=A, json={"user_id": f"ghost-{run}"})
    s.call("member 役割の誤り", "POST", f"/projects/{P}/members", headers=A, json={"user_id": bob, "role": "x"})
    s.call("member 追加（別のプロジェクト）", "POST", f"/projects/{P2}/members", headers=ADMIN, json={"user_id": bob})
    s.call("member 一覧", "GET", f"/projects/{P}/members", headers=V, view=lambda b: {**b, "members": sorted(b["members"], key=lambda m: m["user_id"])})
    s.call("member 一覧（メンバーでない）", "GET", f"/projects/{P2}/members", headers=A)

    # 記憶を入れる（自動整理の印つき・なし）
    actor = {"X-ISAC-Actor": f"parity-{run}"}
    auto = lambda h: {**h, **actor}
    m1 = s.call("store m1（自動）", "POST", "/store", "m1", headers=auto(A), json=e("デプロイは金曜にしない", type="decision", tags=["deploy", "rule"], category="process", key="k1"))["id"]
    s.call("store m1 上書き（自動）", "POST", "/store", headers=auto(A), json=e("デプロイは金曜と月曜にしない", type="decision", tags=["deploy"], key="k1"))
    m2 = s.call("store m2", "POST", "/store", "m2", headers=B, json=e("ボブの知見", tags=["deploy", "bob"], importance=0.9))["id"]
    s.call("store m3（m2 を置き換え。自動）", "POST", "/store", "m3", headers=auto(B), json=e("ボブの知見の改訂", tags=["bob"], supersedes=[m2]))
    s.call("store 別のプロジェクト（自動）", "POST", "/store", "other", headers=auto(B), json={**e("別のプロジェクトの記憶"), "scope_id": P2})
    g = s.call("store 全体共有（自動）", "POST", "/store", "g", headers=auto(A), json={"content": f"全体の知見 {run}", "type": "knowledge", "scope": "global", "tags": [f"g{run}"]})["id"]
    s.call("store チーム", "POST", "/store", "team", headers=A, json={"content": "チームの知見", "type": "knowledge", "scope": "team", "tags": ["teamtag"]})
    s.call("patch m1（自動）", "PATCH", f"/memory/{m1}", headers=auto(A), json={"importance": 0.8})
    s.call("feedback 印つき（自動）", "POST", f"/memory/{m1}/feedback", headers=auto(B), json={"verdict": "stale", "reason": "古い"})
    s.call("feedback 役に立った（自動）", "POST", f"/memory/{m1}/feedback", headers=auto(B), json={"verdict": "useful"})
    s.call("batch（自動）", "POST", "/batch", headers=auto(A), json={"operations": [
        {"op": "store", "entry": e("batch の 1 件目", key="bk")},
        {"op": "store", "entry": e("batch の 2 件目（m1 を置き換え）", supersedes=[m1])},
        {"op": "deprecate", "id": g}]})
    s.call("廃止と復元（自動）", "PATCH", f"/memory/{g}/deprecate", headers=auto(A), json={"deprecated": False})
    gone = s.call("store 消す記憶（自動）", "POST", "/store", "gone", headers=auto(A), json=e("消す記憶"))["id"]
    s.call("削除", "DELETE", f"/memory/{gone}", headers=A)
    for n, (owner, status) in enumerate((("alice@example.com", "pending"), ("alice@example.com", "done"), ("bob@example.com", "pending"))):
        s.call(f"store todo {n}", "POST", "/store", f"todo{n}", headers=A, json=e(f"やること {n}", type="todo", metadata={"owner": owner, "status": status}))

    # 一覧・統計
    tags = lambda b: {**b, "tags": sorted(b["tags"], key=lambda t: (-t["count"], t["tag"]))}
    s.call("tags（管理者）", "GET", f"/tags/{P}", headers=ADMIN, view=tags)
    s.call("tags（メンバー）", "GET", f"/tags/{P}", headers=V, view=tags)
    s.call("tags（メンバーでない）", "GET", f"/tags/{P2}", headers=A, view=tags)
    s.call("tags（チーム）", "GET", f"/tags/{team}", headers=A, view=tags)
    s.call("tags（チーム・ほかの人）", "GET", f"/tags/{team}", headers=B, view=tags)
    s.call("categories", "GET", "/categories")
    for status in ("pending", "done", "all", "x"):
        s.call(f"todos {status}", "GET", "/my/todos", headers=A, params={"project_id": P, "owner": "alice@example.com", "status": status})
    s.call("todos 既定", "GET", "/my/todos", headers=V, params={"project_id": P, "owner": "bob@example.com"})
    s.call("todos owner なし", "GET", "/my/todos", headers=A, params={"project_id": P})
    s.call("todos メンバーでない", "GET", "/my/todos", headers=A, params={"project_id": P2, "owner": "x"})
    projects = lambda b: sorted((x for x in b if run in x["project_id"]), key=lambda x: x["project_id"])
    s.call("projects（管理者）", "GET", "/projects", headers=ADMIN, view=projects)
    s.call("projects（alice）", "GET", "/projects", headers=A, view=projects)
    s.call("projects（bob）", "GET", "/projects", headers=B, view=projects)
    suggest = lambda b: {**b, "suggestions": sorted(b["suggestions"], key=lambda x: (-x["similarity"], x["project_id"]))}
    for name in (P, P[:-2], P.upper(), P + "zz", f"x{P}x"[2:], "zzzzzz", "", P[::-1]):
        s.call(f"suggest {name.replace(run, 'RUN')!r}", "GET", "/projects/suggest", headers=B, params={"name": name}, view=suggest)
    s.call("suggest name なし", "GET", "/projects/suggest", headers=B)
    stats = lambda b: {"project_id": b["project_id"], "stats": {k: v for k, v in b["stats"].items() if k.startswith("project/")}, "project_total": b["by_scope"].get("project"),
                       "consistent": b["total_memories"] == sum(b["by_type"].values()) == sum(b["by_scope"].values()) == sum(v["count"] for v in b["stats"].values())}
    s.call("stats", "GET", f"/stats/{P}", headers=V, view=stats)
    s.call("stats（廃止済みも）", "GET", f"/stats/{P}", headers=V, params={"include_deprecated": "true"}, view=stats)
    s.call("stats メンバーでない", "GET", f"/stats/{P2}", headers=A)
    s.call("stats 真偽値の誤り", "GET", f"/stats/{P}", headers=A, params={"include_deprecated": "maybe"})

    # 自動で行われた変更
    since = {"since": "2020-01-01T00:00:00", "actor": actor["X-ISAC-Actor"]}
    # 並べる順は、id そのものではなく、id に付けた名前で決める（id は実行ごと・サービスごとに違う）
    named = lambda i: s.ids.get(i, str(i))
    order = lambda c: (c["kind"], named(c["memory_id"]), named(c["related_id"]))
    change = lambda c: {**c, "change_id": c["change_id"].split(":")[1]}
    changes = lambda b: {"count": b["count"], "changes": sorted((change(c) for c in b["changes"]), key=order)}
    listed = s.call("変更の一覧（管理者）", "GET", "/auto-changes", headers=ADMIN, params={**since, "limit": 500}, view=changes)
    for label, headers in (("alice", A), ("bob", B), ("閲覧だけ", V)):
        s.call(f"変更の一覧（{label}）", "GET", "/auto-changes", headers=headers, params=since, view=changes)
        s.call(f"変更の数（{label}）", "GET", "/auto-changes/summary", headers=headers, params=since, view=lambda b: {**b, "needs_review_total": b["needs_review_total"] >= 0})
    s.call("変更の数（管理者）", "GET", "/auto-changes/summary", headers=ADMIN, params=since, view=lambda b: b["counts"])
    for kind in ("superseded", "stored, flagged", "global_stored", "none"):
        s.call(f"変更の一覧 kind={kind}", "GET", "/auto-changes", headers=ADMIN, params={**since, "kind": kind}, view=changes)
    s.call("変更の一覧 limit=2 の件数", "GET", "/auto-changes", headers=ADMIN, params={**since, "limit": 2}, view=lambda b: b["count"])
    for label, params in (("since なし", {}), ("since の誤り", {"since": "yesterday"}), ("limit 0", {**since, "limit": 0}), ("limit 501", {**since, "limit": 501})):
        s.call(f"変更の一覧 {label}", "GET", "/auto-changes", headers=ADMIN, params=params)
    s.call("変更の数 since の誤り", "GET", "/auto-changes/summary", headers=ADMIN, params={"since": "x"})
    s.call("変更の一覧（ほかの actor）", "GET", "/auto-changes", headers=ADMIN, params={**since, "actor": f"nobody-{run}"})

    # 抜き取りと監査
    sample = lambda b: {"count": b["count"], "remaining": b["remaining_unaudited"],
                        "changes": sorted(({**change(c), "memory": c.get("memory", "無い"), "related": c.get("related", "無い")} for c in b["changes"]), key=order)}
    s.call("抜き取り（既定の種類・全部）", "GET", "/auto-changes/sample", headers=ADMIN, params={**since, "n": 50}, view=sample)
    s.call("抜き取り（bob・全部の種類）", "GET", "/auto-changes/sample", headers=B, params={**since, "n": 50, "kind": "stored,updated,superseded,deprecated,flagged,global_stored"}, view=sample)
    s.call("抜き取り 1 件の数", "GET", "/auto-changes/sample", headers=ADMIN, params={**since, "n": 1}, view=lambda b: (b["count"], b["remaining_unaudited"]))
    s.call("抜き取り n=0", "GET", "/auto-changes/sample", headers=ADMIN, params={**since, "n": 0})
    by_kind = {}
    for c in sorted(listed["changes"], key=order):
        by_kind.setdefault(c["audit_kind"], c["change_id"])
    q = {"actor": actor["X-ISAC-Actor"]}
    s.call("監査 正しい", "POST", "/auto-changes/audit", headers=A, params=q, json={"change_id": by_kind["superseded"], "verdict": "correct", "note": "よい"}, view=lambda b: {**b, "change_id": "ID"})
    s.call("監査 誤り", "POST", "/auto-changes/audit", headers=ADMIN, params=q, json={"change_id": by_kind["global_stored"], "verdict": "wrong"}, view=lambda b: {**b, "change_id": "ID"})
    s.call("監査 上書き", "POST", "/auto-changes/audit", headers=ADMIN, params=q, json={"change_id": by_kind["superseded"], "verdict": "wrong"}, view=lambda b: {**b, "change_id": "ID"})
    s.call("監査 actor が違う", "POST", "/auto-changes/audit", headers=ADMIN, json={"change_id": by_kind["flagged"], "verdict": "correct"})
    s.call("監査 無い変更", "POST", "/auto-changes/audit", headers=ADMIN, params=q, json={"change_id": "00000000:0", "verdict": "correct"})
    s.call("監査 番号が無い", "POST", "/auto-changes/audit", headers=ADMIN, params=q, json={"change_id": by_kind["flagged"].split(":")[0] + ":99", "verdict": "correct"})
    s.call("監査 判定の誤り", "POST", "/auto-changes/audit", headers=ADMIN, params=q, json={"change_id": by_kind["flagged"], "verdict": "maybe"})
    s.call("変更の一覧（監査の結果つき）", "GET", "/auto-changes", headers=ADMIN, params={**since, "limit": 500}, view=changes)
    s.call("抜き取り（監査済みは出ない）", "GET", "/auto-changes/sample", headers=ADMIN, params={**since, "n": 50}, view=sample)
    s.call("監査の集計の形", "GET", "/auto-changes/audit-stats", headers=A,
           view=lambda b: (sorted(b), b["audited"] == b["correct"] + b["wrong"], all(sorted(k) == ["correct", "error_rate", "wrong"] for k in b["by_kind"].values())))
    s.call("監査の集計（先の日付から）", "GET", "/auto-changes/audit-stats", headers=A, params={"since": "9999"})

    # 監査ログ（この実行の利用者の分だけ）
    logs = lambda b: {"count": b["count"], "logs": [{k: v for k, v in log.items() if k != "id"} for log in b["logs"]]}
    s.call("監査ログ（alice）", "GET", "/admin/audit-logs", headers=ADMIN, params={"user_id": alice, "limit": 1000}, view=logs)
    s.call("監査ログ（bob・廃止だけ）", "GET", "/admin/audit-logs", headers=ADMIN, params={"user_id": bob, "action": "store_memory"}, view=logs)
    s.call("監査ログ limit=1", "GET", "/admin/audit-logs", headers=ADMIN, params={"user_id": alice, "limit": 1}, view=lambda b: b["count"])
    s.call("監査ログ limit の誤り", "GET", "/admin/audit-logs", headers=ADMIN, params={"limit": 1001})
    s.call("監査ログ limit の誤り（管理者でない。検証が先）", "GET", "/admin/audit-logs", headers=A, params={"limit": "abc"})

    # 書き出しと取り込み
    exported = lambda b: {"project_id": b["project_id"], "memories": sorted((m for m in b["memories"] if m["scope"] == "project"), key=lambda m: m["content"]),
                          "has_global": any(m["content"] == f"全体の知見 {run}" for m in b["memories"]), "count_ok": b["count"] == len(b["memories"])}
    data = s.call("書き出し", "GET", f"/export/{P}", headers=V, view=exported)
    s.call("書き出し メンバーでない", "GET", f"/export/{P2}", headers=A)
    P3 = f"{P}-imported"
    moved = [{**m, "id": f"{m['id'][:4]}{n:04d}", "scope_id": P3} for n, m in enumerate(sorted((m for m in data["memories"] if m["scope"] == "project"), key=lambda m: m["content"]))]
    for n, m in enumerate(moved):
        s.ids[m["id"]] = f"<imported{n}>"
    s.call("取り込み", "POST", "/import", headers=ADMIN, json={"memories": moved})
    s.call("取り込み（もう一度。同じ id は置き換え）", "POST", "/import", headers=ADMIN, json={"memories": moved[:2]})
    s.call("取り込み（省略した項目は既定の値）", "POST", "/import", headers=ADMIN, json={"memories": [{"content": f"最小の取り込み {run}", "scope_id": P3}, {"content": "タグは文字列でも", "scope_id": P3, "tags": "[\"a\", \"b\"]"}]})
    s.call("取り込み（空）", "POST", "/import", headers=ADMIN, json={})
    s.call("取り込み（本文が配列）", "POST", "/import", headers=ADMIN, json=[1])
    s.call("取り込んだ記憶の書き出し", "GET", f"/export/{P3}", headers=ADMIN,
           view=lambda b: sorted(({k: v for k, v in m.items() if k != "id" or m["id"] in s.ids} for m in b["memories"] if m["scope"] == "project"), key=lambda m: m["content"]))
    s.call("取り込んだ記憶が検索に当たる", "GET", "/search", headers=ADMIN, params={"query": f"最小の取り込み {run}", "scope_id": P3, "fallback": "false"},
           view=lambda b: [(m["content"], m["type"], m["importance"], m["tokens"], m["revision"], m["expires_at"] is not None) for m in b["memories"]])
    s.call("取り込んだ記憶の統計", "GET", f"/stats/{P3}", headers=ADMIN, params={"include_deprecated": "true"}, view=stats)

    # 期限切れの掃除
    old = s.call("store 期限切れ", "POST", "/store", "expired", headers=A, json=e("期限の切れた記憶", type="work", expires_at="2020-01-01T00:00:00"))["id"]
    s.call("掃除", "POST", "/cleanup", headers=ADMIN, view=lambda b: (sorted(b), b["deleted"] >= 1))
    s.call("掃除の後（消えている）", "GET", f"/memory/{old}", headers=ADMIN)
    s.call("掃除の後（期限内は残る）", "GET", f"/memory/{m1}", headers=ADMIN)


def test_admin_and_listing_operations_match() -> None:
    """管理・一覧・統計・書き出しと取り込み・自動整理の監査の応答が、一連の操作を通して同じ"""
    run = uuid.uuid4().hex[:8]
    project = f"parity-adm-{run}"
    py, ts = Scenario(PY_URL, project), Scenario(TS_URL, project)
    admin_scenario(py, run)
    admin_scenario(ts, run)
    a, b = py.result(), ts.result()
    assert len(a) == len(b) > 120
    for (label, status_a, body_a), (_, status_b, body_b) in zip(a, b):
        if status_a == 422 and isinstance(body_a, dict) and isinstance(body_a.get("detail"), list):
            strip = lambda errors: [{k: e.get(k) for k in ("type", "loc", "msg")} for e in errors]
            assert (status_a, strip(body_a["detail"])) == (status_b, strip(body_b["detail"])), label
            continue
        assert (status_a, body_a) == (status_b, body_b), label


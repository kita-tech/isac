"""検証用: Memory Service の /store・/context 相当を Cloudflare の Python Workers + D1 で動かす。

text_match.py は memory-service のものをそのままコピーして使う（書き換えない）。
本番の実装ではない。予算内の選択は切り詰め・要約への置き換えを省いた簡略版。トークン数は保存時に文字数/4 で持つ
（tiktoken は Pyodide に無い）。
"""
import json
import re
import uuid
from datetime import datetime, timezone
from urllib.parse import unquote, urlparse

from workers import Response, WorkerEntrypoint

import text_match

try:  # D1 に None を渡すと JS の undefined になって拒否される。JS の null に直して渡す
    from pyodide.ffi import jsnull as JS_NULL
except ImportError:  # 古い Pyodide
    import js
    JS_NULL = js.eval("null")


def n(value):
    """Python の None を JS の null にする（D1 の bind 用）"""
    return JS_NULL if value is None else value


def rows_of(res) -> list[dict]:
    """D1 の結果の行を Python の dict の一覧にする（SDK が変換済みならそのまま）"""
    rows = res.results if hasattr(res, "results") else res["results"]
    return rows.to_py() if hasattr(rows, "to_py") else list(rows)

CONTEXT_MAX_CANDIDATES = 2000
COND = """AND (expires_at IS NULL OR expires_at > ?) AND (deprecated IS NULL OR deprecated = FALSE)
          AND (COALESCE(provisional, 0) = 0 OR session_id = ?)"""


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def reply(data, status: int = 200) -> Response:
    return Response(json.dumps(data, ensure_ascii=False), status=status, headers={"content-type": "application/json"})


async def store(db, entries: list[dict]) -> dict:
    stmt = db.prepare(
        """INSERT INTO memories (id, scope, scope_id, type, content, importance, metadata, category, tags, created_at, tokens)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"""
    )
    now = now_iso()
    # 検証では 1 件ずつ保存する。D1 の batch に Python から文の一覧を渡す書き方は、2 通り試してどちらも失敗した
    # （内包表記で作ると borrowed proxy が破棄される。JS の配列で渡すと SDK の引数変換で落ちる）。README に記録
    for e in entries:
        await stmt.bind(
            e.get("id") or uuid.uuid4().hex[:8], e["scope"], n(e.get("scope_id")), e["type"], e["content"],
            e["importance"] if e.get("importance") is not None else 0.5, json.dumps(e.get("metadata") or {}), n(e.get("category")),
            json.dumps(e.get("tags") or [], ensure_ascii=False), e.get("created_at") or now, len(e["content"]) // 4,
        ).run()
    return {"stored": len(entries)}


def select_within_budget(rows: list[dict], max_tokens: int) -> list[dict]:
    out, total = [], 0
    for r in rows:
        if total + r["tokens"] > max_tokens:
            continue
        out.append(r)
        total += r["tokens"]
    return out


async def context(db, project_id: str, body: dict) -> dict:
    query = body["query"]
    max_tokens = body.get("max_tokens", 2000)
    stage = body.get("stage", "full")
    now = now_iso()
    session_id = body.get("session_id")
    layers = [
        ("global_knowledge",
         f"SELECT * FROM memories WHERE scope = 'global' {COND} ORDER BY importance DESC, created_at DESC LIMIT ?",
         (now, session_id, CONTEXT_MAX_CANDIDATES), 0.15),
        ("project_decisions",
         f"""SELECT * FROM memories WHERE scope = 'project' AND scope_id = ? AND type = 'decision' {COND}
             ORDER BY importance DESC, created_at DESC LIMIT ?""",
         (project_id, now, session_id, CONTEXT_MAX_CANDIDATES), 0.3),
        ("project_recent",
         f"""SELECT * FROM memories WHERE scope = 'project' AND scope_id = ? AND type IN ('work', 'knowledge') {COND}
             AND NOT (COALESCE(source, '') = 'hook:post-edit'
                      OR (type = 'work' AND COALESCE(json_extract(metadata, '$.action'), '') = 'edit'))
             ORDER BY created_at DESC LIMIT ?""",
         (project_id, now, session_id, CONTEXT_MAX_CANDIDATES), 0.4),
    ]
    out: dict = {}
    candidates: dict = {}
    selected_ids: list[str] = []
    for name, sql, params, ratio in layers:
        res = await db.prepare(sql).bind(*[n(p) for p in params]).all()
        rows = rows_of(res)
        candidates[name] = len(rows)
        for r in rows:
            r["tags"] = json.loads(r["tags"]) if r["tags"] else []
        if stage == "db":
            continue
        ranked = text_match.rank_detailed(rows, query, lambda r: r["content"], lambda r: r["tags"])
        ordered = [dict(r, score=s, matched_terms=m) for s, r, m in ranked] if ranked else rows[:5]
        if stage == "rank":
            continue
        picked = select_within_budget(ordered, int(max_tokens * ratio))
        out[name] = [{"id": r["id"], "score": r.get("score", 0), "tokens": r["tokens"], "content": r["content"]} for r in picked]
        selected_ids += [r["id"] for r in picked]
    if stage == "full" and selected_ids:
        marks = ",".join("?" * len(selected_ids))
        await db.prepare(
            f"UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id IN ({marks})"
        ).bind(now, *selected_ids).run()
    out["_meta"] = {"candidates": candidates, "selected": len(selected_ids)}
    return out


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        path = urlparse(request.url).path
        try:
            if path == "/noop":
                return reply({"ok": True})
            if path == "/health":
                return reply({"status": "healthy", "impl": "py"})
            if path == "/store" and request.method == "POST":
                body = json.loads(await request.text())
                return reply(await store(self.env.DB, body if isinstance(body, list) else [body]))
            if path == "/rank" and request.method == "POST":
                body = json.loads(await request.text())
                ranked = text_match.rank_detailed(body["items"], body["query"], lambda r: r["content"], lambda r: r["tags"])
                return reply([{"id": it["id"], "score": s, "matched": m} for s, it, m in ranked])
            if path == "/count":
                res = await self.env.DB.prepare("SELECT scope, scope_id, type, COUNT(*) AS n FROM memories GROUP BY 1, 2, 3").all()
                return reply(rows_of(res))
            m = re.match(r"^/context/([^/]+)$", path)
            if m and request.method == "POST":
                return reply(await context(self.env.DB, unquote(m.group(1)), json.loads(await request.text())))
            return reply({"detail": "Not Found"}, 404)
        except Exception as e:  # 検証用: 失敗の中身をそのまま返す
            import traceback
            return reply({"detail": traceback.format_exc()}, 500)

// POST /context/{project_id}/find（場面と作業内容から記憶の見出しを返す）を、メモリ上の SQLite で確かめる。
// 記憶は SQLite の行を直接入れて、日時と検索用の列をそろえる。設計は docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md の §2。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app";
import type { Bindings } from "../src/context";
import { hashApiKey } from "../src/core/auth-hash";
import { derivedColumns } from "../src/core/memory";
import { applyMigrations } from "../src/db/migrate";
import { SqliteDb } from "../src/db/sqlite";

const MIGRATIONS = process.env.MIGRATIONS_DIR ?? "migrations";

function newDb(): SqliteDb {
  const db = new SqliteDb(":memory:");
  applyMigrations(db, MIGRATIONS);
  return db;
}

function client(db: SqliteDb, env: Partial<Bindings> = {}) {
  const app = createApp();
  const bindings: Bindings = { db, REQUIRE_AUTH: "false", ADMIN_API_KEY: "admin-key-for-test", RATE_LIMIT_REQUESTS: "0", ...env };
  return async (method: string, path: string, json?: unknown, key?: string) => {
    const headers: Record<string, string> = {};
    if (json !== undefined) headers["Content-Type"] = "application/json";
    if (key) headers["X-API-Key"] = key;
    const response = await app.fetch(new Request(`http://test${path}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) }), bindings);
    return { status: response.status, body: (await response.json()) as any };
  };
}

interface Row {
  id: string;
  content?: string;
  headline?: string | null;
  summary?: string | null;
  scenes?: string[] | null;
  type?: string;
  scope?: string;
  scope_id?: string | null;
  tags?: string[];
  created_at?: string;
  expires_at?: string | null;
  deprecated?: number;
  provisional?: number;
  session_id?: string | null;
  source?: string | null;
  metadata?: Record<string, unknown> | null;
  review_flag?: string | null;
}

let clock = 0;

/** 記憶の行を直接入れる（created_at は、指定が無ければ呼ぶたびに 1 分ずつ新しくなる） */
function put(db: SqliteDb, r: Row): string {
  const content = r.content ?? `${r.id} の本文`;
  const tags = r.tags ?? ["t"];
  const d = derivedColumns(content, tags);
  const createdAt = r.created_at ?? new Date(Date.UTC(2026, 0, 1, 0, ++clock)).toISOString().slice(0, 19);
  db.raw.prepare(
    `INSERT INTO memories (id, scope, scope_id, type, content, summary, headline, scenes, importance, metadata, category, tags, created_by, created_at, expires_at,
       deprecated, provisional, session_id, source, review_flag, tokens, content_norm, tags_norm)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0.5, ?, 'other', ?, 'u', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    r.id, r.scope ?? "project", r.scope === "global" ? null : (r.scope_id === undefined ? "p" : r.scope_id), r.type ?? "knowledge", content, r.summary ?? null,
    r.headline === undefined ? `${r.id} の見出し` : r.headline, r.scenes ? JSON.stringify(r.scenes) : null, r.metadata ? JSON.stringify(r.metadata) : null,
    JSON.stringify(tags), createdAt, r.expires_at ?? null, r.deprecated ?? 0, r.provisional ?? 0, r.session_id ?? null, r.source ?? null, r.review_flag ?? null,
    d.tokens, d.content_norm, d.tags_norm,
  );
  return r.id;
}

const find = (call: ReturnType<typeof client>, body: Record<string, unknown>, project = "p") =>
  call("POST", `/context/${project}/find`, { scenes: ["test"], query: "無関係な言葉", ...body });
const ids = (list: any[]) => list.map((m) => m.id);

test("場面に合う記憶と場面の無い記憶が、新しい順に全件出る。合わない記憶は出ない", async () => {
  const db = newDb();
  put(db, { id: "only-design", scenes: ["design"] });
  put(db, { id: "test-only", scenes: ["test"] });
  put(db, { id: "none" });
  put(db, { id: "design-test", scenes: ["design", "test"], review_flag: "needs_review" });
  const r = await find(client(db), {});
  assert.equal(r.status, 200);
  assert.deepEqual(ids(r.body.scene), ["design-test", "none", "test-only"]);
  assert.deepEqual(r.body.scene[0], { id: "design-test", headline: "design-test の見出し", review_flag: "needs_review", scenes: ["design", "test"] });
  assert.equal(r.body.scene[1].scenes.length, 0);
  assert.equal(r.body.scene[1].review_flag, null);
  assert.deepEqual(r.body.extra, []);
  // 2 つの場面で引いても、1 件は 1 回だけ
  const two = await find(client(db), { scenes: ["design", "test"] });
  assert.deepEqual(ids(two.body.scene), ["design-test", "none", "test-only", "only-design"]);
});

test("入れないもの: todo・編集の自動記録・廃止・期限切れ・別プロジェクト・別チーム・ほかのセッションの暫定", async () => {
  const db = newDb();
  const ok = put(db, { id: "ok", scenes: ["test"] });
  put(db, { id: "todo", type: "todo", scenes: ["test"] });
  put(db, { id: "edit-source", type: "work", source: "hook:post-edit", scenes: ["test"] });
  put(db, { id: "edit-meta", type: "work", metadata: { action: "edit" }, scenes: ["test"] });
  put(db, { id: "old", deprecated: 1, scenes: ["test"] });
  put(db, { id: "expired", expires_at: "2020-01-01T00:00:00", scenes: ["test"] });
  put(db, { id: "other-project", scope_id: "q", scenes: ["test"] });
  put(db, { id: "other-team", scope: "team", scope_id: "t-other", scenes: ["test"] });
  put(db, { id: "mine", provisional: 1, session_id: "s1", scenes: ["test"] });
  put(db, { id: "theirs", provisional: 1, session_id: "s2", scenes: ["test"] });
  const call = client(db);
  // 自分のセッションの暫定は出る（mine の方が新しい）。session_id を省くと暫定は出ない
  assert.deepEqual(ids((await find(call, { session_id: "s1" })).body.scene), ["mine", ok]);
  assert.deepEqual(ids((await find(call, {})).body.scene), [ok]);
});

test("global と自分のチームの記憶は出る。別のチームのものは出ない", async () => {
  const db = newDb();
  db.raw.prepare("INSERT INTO teams (id, name, created_at) VALUES ('t-a', 'a', '2026-01-01T00:00:00')").run();
  db.raw.prepare("INSERT INTO users (id, team_id, api_key_hash, role, created_at) VALUES ('alice', 't-a', ?, 'member', '2026-01-01T00:00:00')").run(await hashApiKey("key-alice"));
  db.raw.prepare("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ('p', 'alice', 'member', '2026-01-01T00:00:00')").run();
  put(db, { id: "global", scope: "global" });
  put(db, { id: "team-a", scope: "team", scope_id: "t-a" });
  put(db, { id: "team-b", scope: "team", scope_id: "t-b" });
  put(db, { id: "proj" });
  const call = client(db, { REQUIRE_AUTH: "true" });
  const withKey = await call("POST", "/context/p/find", { scenes: ["test"], query: "x" }, "key-alice");
  assert.equal(withKey.status, 200);
  assert.deepEqual(ids(withKey.body.scene).sort(), ["global", "proj", "team-a"]);
  const noAccess = await call("POST", "/context/other/find", { scenes: ["test"], query: "x" }, "key-alice");
  assert.equal(noAccess.status, 403);
});

test("言葉で合った場面の外の記憶: 12 件合うとき extra は 10 件。extra: 0 は空。scene と重ならない。一致なしなら空", async () => {
  const db = newDb();
  put(db, { id: "in-scene", scenes: ["test"], content: "認証トークンの更新" });
  for (let i = 0; i < 12; i++) put(db, { id: `out-${String(i).padStart(2, "0")}`, scenes: ["design"], content: `認証トークンの有効期限 ${i}` });
  put(db, { id: "out-miss", scenes: ["design"], content: "まったく別の話" });
  const call = client(db);
  const r = await find(call, { query: "認証トークン" });
  assert.deepEqual(ids(r.body.scene), ["in-scene"]);
  assert.equal(r.body.extra.length, 10);
  assert.ok(ids(r.body.extra).every((id) => id.startsWith("out-") && id !== "out-miss"));
  // 同点なら新しい順
  assert.deepEqual(ids(r.body.extra), Array.from({ length: 10 }, (_, i) => `out-${String(11 - i).padStart(2, "0")}`));
  assert.deepEqual((await find(call, { query: "認証トークン", extra: 0 })).body.extra, []);
  assert.equal((await find(call, { query: "認証トークン", extra: 12 })).body.extra.length, 12);
  assert.deepEqual((await find(call, { query: "存在しない語句ゼロ" })).body.extra, []);
});

test("extra は点数の高い順（同点は新しい順）", async () => {
  const db = newDb();
  put(db, { id: "high", scenes: ["design"], content: "署名と検証と鍵の話" });
  put(db, { id: "low", scenes: ["design"], content: "署名の話" }); // 新しいが点数は低い
  const r = await find(client(db), { query: "署名 検証 鍵" });
  assert.deepEqual(ids(r.body.extra), ["high", "low"]);
});

test("部品の語 1 つだけの一致（重み 0.5）は extra に入れない", async () => {
  const db = newDb();
  // 「認証基盤」は「認証」「基盤」に分けられる部品の語（各 0.5）。クエリの「認証」だけが一致する記憶は重み 0.5 で落ちる
  put(db, { id: "part-only", scenes: ["design"], content: "認証の話", tags: ["x"] });
  put(db, { id: "whole", scenes: ["design"], content: "認証基盤の話", tags: ["x"] });
  const r = await find(client(db), { query: "認証基盤" });
  assert.deepEqual(ids(r.body.extra), ["whole"]);
});

test("珍しさは対象のすべてで数える: 場面の 25 件すべてに出る語は、場面の外の 1 件に合っても extra に出ない", async () => {
  const db = newDb();
  for (let i = 0; i < 25; i++) put(db, { id: `in-${i}`, scenes: ["test"], content: `共通語 ${i}` });
  put(db, { id: "out", scenes: ["design"], content: "共通語 の外の記憶" });
  const r = await find(client(db), { query: "共通語" });
  assert.equal(r.body.scene.length, 25);
  assert.deepEqual(r.body.extra, []);
  // 対象が少なければ（20 件未満）珍しさで落とされず、出る
  const small = newDb();
  put(small, { id: "in", scenes: ["test"], content: "共通語 1" });
  put(small, { id: "out", scenes: ["design"], content: "共通語 の外の記憶" });
  assert.deepEqual(ids((await find(client(small), { query: "共通語" })).body.extra), ["out"]);
});

test("見出しの無い記憶: 要約の先頭 80 文字＋「（見出しなし）」。改行は空白。要約も無ければ本文", async () => {
  const db = newDb();
  put(db, { id: "from-content", headline: null, content: "本文の1行目\n本文の2行目", scenes: ["test"] });
  put(db, { id: "from-summary", headline: null, summary: "あ".repeat(100), content: "使わない本文", scenes: ["test"] });
  put(db, { id: "newline", headline: null, summary: "一行目\r\n二行目", scenes: ["test"] });
  const r = await find(client(db), {});
  const byId = Object.fromEntries(r.body.scene.map((m: any) => [m.id, m.headline]));
  assert.equal(byId["from-content"], "本文の1行目 本文の2行目（見出しなし）");
  assert.equal(byId["from-summary"], `${"あ".repeat(80)}（見出しなし）`);
  assert.equal(byId.newline, "一行目 二行目（見出しなし）");
});

test("引いても access_count・last_accessed_at が増えない", async () => {
  const db = newDb();
  put(db, { id: "a", scenes: ["test"], content: "認証トークン" });
  put(db, { id: "b", scenes: ["design"], content: "認証トークンの期限" });
  const call = client(db);
  const r = await find(call, { query: "認証トークン" });
  assert.equal(r.body.scene.length + r.body.extra.length, 2);
  const rows = db.raw.prepare("SELECT access_count, last_accessed_at FROM memories").all() as { access_count: number; last_accessed_at: string | null }[];
  assert.deepEqual(rows.map((x) => [x.access_count, x.last_accessed_at]), [[0, null], [0, null]]);
});

test("入力が不正なら 422（scenes・query・extra）。scenes に重複があってもよい", async () => {
  const call = client(newDb());
  const bad: Record<string, unknown>[] = [
    { scenes: [] }, { scenes: ["x"] }, { scenes: ["test", "設計"] }, { scenes: "test" }, { query: "" }, { query: "あ".repeat(20001) }, { extra: 51 }, { extra: -1 }, { extra: 1.5 },
  ];
  for (const body of bad) assert.equal((await find(call, body)).status, 422, JSON.stringify(body).slice(0, 60));
  assert.equal((await call("POST", "/context/p/find", { scenes: ["test"] })).status, 422);
  assert.equal((await call("POST", "/context/p/find", { query: "x" })).status, 422);
  for (const ok of [{ extra: 0 }, { extra: 50 }, { scenes: ["test", "test"] }, { query: "あ".repeat(20000) }]) {
    assert.equal((await find(call, ok)).status, 200, JSON.stringify(ok).slice(0, 60));
  }
});

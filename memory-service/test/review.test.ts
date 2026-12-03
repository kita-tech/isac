// 2026-12 のテストケースのレビュー（/isac-review --team）で足したもの。
// HTTP ごしのテストと単体テストのどちらも通っていなかった行（カバレッジの実測）と、
// Python 版との突き合わせのテストを消したことで見る所が無くなった挙動を確かめる。
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/app";
import type { Bindings } from "../src/context";
import { isIsoDatetime, nowIso } from "../src/core/time";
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
  const bindings: Bindings = { db, REQUIRE_AUTH: "false", RATE_LIMIT_REQUESTS: "0", ...env };
  return async (method: string, path: string, json?: unknown) => {
    const response = await app.fetch(new Request(`http://test${path}`, {
      method, headers: json === undefined ? {} : { "Content-Type": "application/json" }, body: json === undefined ? undefined : JSON.stringify(json),
    }), bindings);
    const text = await response.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* JSON でない応答はそのまま */ }
    return { status: response.status, body };
  };
}

const entry = (content: string, extra: Record<string, unknown> = {}) => ({ content, type: "knowledge", scope: "project", scope_id: "p", ...extra });

test("監査ログ: user_id で絞れる（該当なしは空）。limit の境界", async () => {
  const call = client(newDb());
  await call("POST", "/admin/teams", { id: "t1", name: "チーム" });
  await call("POST", "/store", entry("監査ログの確認"));
  const all = await call("GET", "/admin/audit-logs?limit=100");
  assert.equal(all.status, 200);
  assert.ok(all.body.logs.length >= 2);
  const actor = all.body.logs[0].user_id;
  const mine = await call("GET", `/admin/audit-logs?user_id=${encodeURIComponent(actor)}&limit=100`);
  assert.equal(mine.body.logs.length, all.body.logs.filter((l: any) => l.user_id === actor).length);
  assert.ok(mine.body.logs.every((l: any) => l.user_id === actor));
  assert.deepEqual((await call("GET", "/admin/audit-logs?user_id=nobody%27%20OR%201=1")).body.logs, [], "特殊文字は値として扱う");
  assert.equal((await call("GET", "/admin/audit-logs?limit=1")).body.logs.length, 1);
});

test("/import: タグが JSON の文字列でも読む。読めない文字列・辞書でない本文は断る／飛ばす", async () => {
  const db = newDb();
  const call = client(db);
  const base = { scope: "project", scope_id: "p", type: "knowledge", created_at: "2026-01-01T00:00:00" };
  const res = await call("POST", "/import", { memories: [
    { ...base, id: "ok1", content: "タグが文字列のインポート", tags: '["alpha","beta"]' },
    { ...base, id: "bad1", content: "タグが読めない", tags: "[not json" },
    { ...base, id: "bad2", content: "タグが配列でない", tags: '{"a":1}' },
  ] });
  assert.equal(res.status, 200);
  assert.equal(res.body.imported, 1);
  assert.deepEqual((await call("GET", "/memory/ok1")).body.tags, ["alpha", "beta"]);
  assert.equal((await call("GET", "/memory/bad1")).status, 404);
  for (const body of [[1, 2], "text", 5]) {
    const bad = await call("POST", "/import", body);
    assert.equal(bad.status, 422, JSON.stringify(body));
    assert.equal(bad.body.detail[0].type, "dict_type");
  }
});

test("自動の変更の一覧: /batch の中の保存・廃止・置き換えも 1 件ずつ出る", async () => {
  const headers = { "X-ISAC-Actor": "auto-summary" };
  const app = createApp();
  const db = newDb();
  const bindings: Bindings = { db, REQUIRE_AUTH: "false", RATE_LIMIT_REQUESTS: "0" };
  const send = async (method: string, path: string, json?: unknown) => {
    const r = await app.fetch(new Request(`http://test${path}`, { method, headers: { ...headers, "Content-Type": "application/json" }, body: json === undefined ? undefined : JSON.stringify(json) }), bindings);
    return { status: r.status, body: await r.json() as any };
  };
  const old1 = (await send("POST", "/store", entry("古い記憶 1"))).body.id;
  const old2 = (await send("POST", "/store", entry("古い記憶 2"))).body.id;
  const batch = await send("POST", "/batch", { operations: [
    { op: "store", entry: entry("バッチで保存した記憶", { supersedes: [old1] }) },
    { op: "deprecate", id: old2 },
  ] });
  assert.equal(batch.status, 200, JSON.stringify(batch.body));
  const changes = (await send("GET", "/auto-changes?since=2000-01-01T00:00:00&actor=auto-summary&limit=100")).body.changes as any[];
  const kinds = (id: string) => changes.filter((c) => c.memory_id === id).map((c) => c.kind).sort();
  assert.ok(kinds(old1).includes("superseded"), JSON.stringify(changes));
  assert.ok(kinds(old2).includes("deprecated"), JSON.stringify(changes));
  assert.ok(changes.some((c) => c.kind === "stored" && c.memory_id === batch.body.results[0].id));
});

test("回数制限: /batch も上限を超えたら 429（上限ちょうどまでは通る）", async () => {
  const call = client(newDb(), { RATE_LIMIT_REQUESTS: "2", RATE_LIMIT_WINDOW: "60" });
  const body = { operations: [{ op: "store", entry: entry("回数制限の確認") }] };
  assert.equal((await call("POST", "/batch", body)).status, 200);
  assert.equal((await call("POST", "/batch", body)).status, 200);
  const third = await call("POST", "/batch", body);
  assert.deepEqual(third, { status: 429, body: { detail: "Rate limit exceeded" } });
});

test("プロジェクトのメンバー: 同じ利用者を 2 回足すと 409", async () => {
  const call = client(newDb());
  await call("POST", "/admin/users", { id: "alice" });
  assert.equal((await call("POST", "/projects/p/members", { user_id: "alice", role: "member" })).status, 200);
  const again = await call("POST", "/projects/p/members", { user_id: "alice", role: "viewer" });
  assert.deepEqual(again, { status: 409, body: { detail: "Member already exists" } });
  const members = (await call("GET", "/projects/p/members")).body.members;
  assert.deepEqual(members.map((m: any) => [m.user_id, m.role]), [["alice", "member"]], "2 回目は反映されない");
});

test("マイグレーション: 途中で失敗したファイルは丸ごと取り消し、ファイル名を示す。直せば続きから当たる", () => {
  const dir = mkdtempSync(join(tmpdir(), "isac-migrations-"));
  writeFileSync(join(dir, "0001_ok.sql"), "CREATE TABLE a (id TEXT);\nINSERT INTO a VALUES ('1');\n");
  writeFileSync(join(dir, "0002_bad.sql"), "CREATE TABLE b (id TEXT);\nINSERT INTO no_such_table VALUES (1);\n");
  const db = new SqliteDb(":memory:");
  assert.throws(() => applyMigrations(db, dir), /0002_bad\.sql/);
  const tables = () => (db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('a', 'b') ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  assert.deepEqual(tables(), ["a"], "失敗したファイルの前半（表 b）は残らない。前のファイルは当たったまま");
  writeFileSync(join(dir, "0002_bad.sql"), "CREATE TABLE b (id TEXT);\n");
  assert.deepEqual(applyMigrations(db, dir), ["0002_bad.sql"], "当たっていないものだけを当てる");
  assert.deepEqual(tables(), ["a", "b"]);
});

test("時刻: 同じミリ秒の中で 1,000 回を超えて呼んでも、必ず増える", () => {
  const seen: string[] = [];
  for (let i = 0; i < 2500; i++) seen.push(nowIso());
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] > seen[i - 1], `${seen[i - 1]} → ${seen[i]}`);
  assert.match(seen[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/);
});

test("日時の検証: 週の形式（ISO 8601）の境界。53 週がある年だけ W53 を通す", () => {
  for (const ok of ["2026-12-03", "20261203", "2026-12-03T04:05:06", "2024-02-29", "2020-W53", "2020-W53-7", "2026-W01-1", "2026W011"]) assert.equal(isIsoDatetime(ok), true, ok);
  for (const bad of ["2023-02-29", "2026-13-01", "2026-00-10", "2026-12-32", "2021-W53", "2026-W00", "2026-W54", "2026-W01-0", "2026-W01-8", "", "abc", "2026-1-1", null, 20261203]) {
    assert.equal(isIsoDatetime(bad), false, String(bad));
  }
});

test("入力の検証: 真偽値と小数は、文字列・数からも読む（pydantic と同じ）。読めない値は 422", async () => {
  const call = client(newDb());
  await call("POST", "/store", entry("真偽値の確認 カタカナ"));
  for (const v of ["true", "1", "yes", "on", "TRUE", "false", "0", "no", "off"]) {
    assert.equal((await call("GET", `/search?query=${encodeURIComponent("カタカナ")}&include_deprecated=${v}`)).status, 200, v);
  }
  for (const v of ["2", "maybe", ""]) {
    const bad = await call("GET", `/search?query=x&include_deprecated=${v}`);
    assert.equal(bad.status, 422, v);
    assert.deepEqual(bad.body.detail[0].loc, ["query", "include_deprecated"]);
  }
  const asString = await call("POST", "/store", entry("重要度が文字列", { importance: " 0.25 " }));
  assert.equal(asString.status, 200);
  assert.equal((await call("GET", `/memory/${asString.body.id}`)).body.importance, 0.25);
  assert.equal((await call("GET", `/memory/${(await call("POST", "/store", entry("重要度が真偽値", { importance: true }))).body.id}`)).body.importance, 1);
  for (const v of ["abc", "", "1e", [0.5], { a: 1 }, 1.01, -0.01, "Infinity"]) {
    assert.equal((await call("POST", "/store", entry("重要度が不正", { importance: v }))).status, 422, JSON.stringify(v));
  }
  for (const v of [0, 1, "0", "1.0", "1e0"]) assert.equal((await call("POST", "/store", entry("重要度の境界", { importance: v }))).status, 200, JSON.stringify(v));
});

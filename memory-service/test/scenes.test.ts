// 記憶が要る場面（scenes）: 値の検査（normalizeScenes）と、書く所・返す所・前の版・書き出し・取り込み。
// 必須にはしない（無ければ警告）。設計は docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md の §1。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app";
import type { Bindings } from "../src/context";
import { MEMORY_SCENES } from "../src/core/constants";
import { normalizeScenes } from "../src/core/memory";
import { applyMigrations } from "../src/db/migrate";
import { SqliteDb } from "../src/db/sqlite";

const MIGRATIONS = process.env.MIGRATIONS_DIR ?? "migrations";
const ADMIN_KEY = "admin-key-for-test";

function newDb(): SqliteDb {
  const db = new SqliteDb(":memory:");
  applyMigrations(db, MIGRATIONS);
  return db;
}

function client(db: SqliteDb) {
  const app = createApp();
  const bindings: Bindings = { db, REQUIRE_AUTH: "false", ADMIN_API_KEY: ADMIN_KEY, RATE_LIMIT_REQUESTS: "0" };
  return async (method: string, path: string, json?: unknown) => {
    const headers: Record<string, string> = { "X-API-Key": ADMIN_KEY };
    if (json !== undefined) headers["Content-Type"] = "application/json";
    const response = await app.fetch(new Request(`http://test${path}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) }), bindings);
    return { status: response.status, body: (await response.json()) as any };
  };
}

const entry = (content: string, extra: Record<string, unknown> = {}) =>
  ({ content, headline: "見出し", type: "knowledge", scope: "project", scope_id: "p", category: "other", tags: ["t"], ...extra });
const rawScenes = (db: SqliteDb, id: string) => (db.raw.prepare("SELECT scenes FROM memories WHERE id = ?").get(id) as { scenes: string | null }).scenes;
const count = (db: SqliteDb) => (db.raw.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n;

test("場面の一覧", () => {
  assert.deepEqual([...MEMORY_SCENES], ["design", "build", "test", "review", "release", "investigate", "operate"]);
});

test("normalizeScenes: 決まった順に並べ、重複を除く", () => {
  assert.deepEqual(normalizeScenes(["test", "design", "test"]), { ok: true, value: ["design", "test"] });
  assert.deepEqual(normalizeScenes([...MEMORY_SCENES].reverse()), { ok: true, value: [...MEMORY_SCENES] });
  for (const none of [null, undefined, []]) assert.deepEqual(normalizeScenes(none), { ok: true, value: null });
  for (const bad of [["設計"], ["Design"], [""], ["design", "x"], "design", [1], {}, [["design"]]]) {
    assert.equal(normalizeScenes(bad).ok, false, JSON.stringify(bad));
  }
});

test("保存した場面が、記憶を返すすべての所に出る。無い記憶は空の配列（DB は NULL）", async () => {
  const db = newDb();
  const call = client(db);
  const id = (await call("POST", "/store", entry("認証の方式を決めた経緯", { scenes: ["test", "design"] }))).body.id;
  const plain = (await call("POST", "/store", entry("場面の無い認証の記憶"))).body.id;
  assert.equal(rawScenes(db, id), '["design","test"]');
  assert.equal(rawScenes(db, plain), null);
  for (const [target, want] of [[id, ["design", "test"]], [plain, []]] as const) {
    const pick = (list: any[]) => list.find((m) => m.id === target)?.scenes;
    assert.deepEqual((await call("GET", `/memory/${target}`)).body.scenes, want);
    assert.deepEqual(pick((await call("GET", "/search?query=認証&scope_id=p")).body.memories), want);
    assert.deepEqual(pick((await call("GET", "/context/p?query=認証&max_tokens=5000")).body.project_recent), want);
    assert.deepEqual(pick((await call("GET", "/export/p")).body.memories), want);
  }
});

test("知らない場面は /store・/batch・PATCH で 422。何も書かない", async () => {
  const db = newDb();
  const call = client(db);
  for (const bad of [["x"], ["設計"], "design", [1]]) {
    assert.equal((await call("POST", "/store", entry("本文", { scenes: bad }))).status, 422, JSON.stringify(bad));
  }
  const batch = await call("POST", "/batch", { operations: [
    { op: "store", entry: entry("1 件目", { scenes: ["test"] }) }, { op: "store", entry: entry("2 件目", { scenes: ["x"] }) }] });
  assert.equal(batch.status, 422);
  assert.equal(batch.body.detail.failed_index, 1);
  assert.equal(count(db), 0);
  const id = (await call("POST", "/store", entry("本文", { scenes: ["test"] }))).body.id;
  assert.equal((await call("PATCH", `/memory/${id}`, { scenes: ["test", "x"], importance: 0.9 })).status, 422);
  assert.equal(rawScenes(db, id), '["test"]');
});

test("場面の無い保存は警告する（todo は除く。空の配列は省略と同じ）", async () => {
  const call = client(newDb());
  const warnings = async (extra: Record<string, unknown>) => (await call("POST", "/store", entry("本文", extra))).body.warnings as string[];
  for (const extra of [{}, { scenes: [] }, { scenes: null }]) {
    const got = await warnings(extra);
    assert.equal(got.length, 1);
    assert.match(got[0], /場面（scenes）/);
  }
  assert.deepEqual(await warnings({ scenes: ["build"] }), []);
  assert.ok(!(await warnings({ type: "todo", metadata: { owner: "u" } })).some((w) => w.includes("場面")));
});

test("key での上書きで省略すると前の場面が残り、値を送れば置き換わる", async () => {
  const db = newDb();
  const call = client(db);
  const id = (await call("POST", "/store", entry("初め", { key: "k", scenes: ["test"] }))).body.id;
  const again = await call("POST", "/store", entry("二度目", { key: "k" }));
  assert.deepEqual([again.body.id, again.body.warnings], [id, []]);
  assert.equal(rawScenes(db, id), '["test"]');
  await call("POST", "/store", entry("三度目", { key: "k", scenes: ["build"] }));
  assert.equal(rawScenes(db, id), '["build"]');
  // 1 つの /batch の中の 2 回の上書きでも残る
  await call("POST", "/batch", { operations: [
    { op: "store", entry: entry("a", { key: "k2", scenes: ["release"] }) }, { op: "store", entry: entry("b", { key: "k2" }) }] });
  assert.equal((db.raw.prepare("SELECT scenes FROM memories WHERE memory_key = 'k2'").get() as any).scenes, '["release"]');
});

test("PATCH: 値で置き換え、null と省略は変えず、空の配列で外す。前の版が履歴に残る", async () => {
  const db = newDb();
  const call = client(db);
  const id = (await call("POST", "/store", entry("本文", { scenes: ["test"] }))).body.id;
  assert.equal((await call("PATCH", `/memory/${id}`, { scenes: ["operate", "build"] })).status, 200);
  assert.equal(rawScenes(db, id), '["build","operate"]');
  await call("PATCH", `/memory/${id}`, { importance: 0.9, scenes: null });
  assert.equal(rawScenes(db, id), '["build","operate"]');
  await call("PATCH", `/memory/${id}`, { scenes: [] });
  assert.equal(rawScenes(db, id), null);
  const history = (await call("GET", `/memory/${id}/revisions`)).body.revisions;
  assert.deepEqual(history.map((h: any) => h.scenes), [["test"], ["build", "operate"], ["build", "operate"]]);
});

test("取り込みで持ち運ぶ。不正な場面は場面だけ落とし、記憶は入れる", async () => {
  for (const path of ["/import", "/projects/q/import"]) {
    const db = newDb();
    const call = client(db);
    const values: unknown[] = [["test", "build"], "build", ["x"], 5, null, undefined];
    const memories = values.map((scenes, i) => ({ id: `i${i}`, scope: "project", scope_id: "q", type: "knowledge", content: `本文${i}`, headline: "見出し", scenes }));
    const r = await call("POST", path, { memories });
    assert.equal(r.status, 200);
    assert.equal(r.body.imported, values.length, path);
    assert.ok(!("headline_dropped" in r.body));
    const rows = db.raw.prepare("SELECT scenes FROM memories ORDER BY content").all() as { scenes: string | null }[];
    assert.deepEqual(rows.map((row) => row.scenes), ['["build","test"]', null, null, null, null, null], path);
  }
});

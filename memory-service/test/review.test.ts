// 2026-12 のテストケースのレビュー（/isac-review --team）で足したもの。
// HTTP ごしのテストと単体テストのどちらも通っていなかった行（カバレッジの実測）と、
// Python 版との突き合わせのテストを消したことで見る所が無くなった挙動を確かめる。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const entry = (content: string, extra: Record<string, unknown> = {}) => ({ content, type: "knowledge", scope: "project", scope_id: "p", headline: "テストの見出し", ...extra });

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
  assert.deepEqual((await call("GET", "/admin/audit-logs?limit=0")).body.logs, []);
  assert.equal((await call("GET", "/admin/audit-logs?limit=1000")).status, 200);
  // 負の値は断る（SQLite の LIMIT -1 は「上限なし」で、上限の 1000 をすり抜けて全件を返していた）
  for (const v of ["-1", "1001", "abc"]) {
    const bad = await call("GET", `/admin/audit-logs?limit=${v}`);
    assert.equal(bad.status, 422, v);
    assert.deepEqual(bad.body.detail[0].loc, ["query", "limit"], v);
  }
});

test("/search の limit: 0〜100。負の値は断る（LIMIT -1 で上限をすり抜けない）", async () => {
  const call = client(newDb());
  for (let i = 0; i < 3; i++) await call("POST", "/store", entry(`リミットの確認 ${i}`));
  const q = encodeURIComponent("リミット");
  assert.equal((await call("GET", `/search?query=${q}&limit=2`)).body.memories.length, 2);
  assert.equal((await call("GET", `/search?query=${q}&limit=0`)).body.memories.length, 0);
  assert.equal((await call("GET", `/search?query=${q}&limit=1`)).body.memories.length, 1);
  assert.equal((await call("GET", `/search?query=${q}&limit=100`)).body.memories.length, 3, "上限ちょうどは通り、ある分だけ返す");
  for (const v of ["-1", "101", "1.5"]) {
    const bad = await call("GET", `/search?query=${q}&limit=${v}`);
    assert.equal(bad.status, 422, v);
    assert.deepEqual(bad.body.detail[0].loc, ["query", "limit"]);
  }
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
  await call("POST", "/admin/users", { id: "alice@example.com" });
  assert.equal((await call("POST", "/projects/p/members", { user_id: "alice@example.com", role: "member" })).status, 200);
  const again = await call("POST", "/projects/p/members", { user_id: "alice@example.com", role: "viewer" });
  assert.deepEqual(again, { status: 409, body: { detail: "Member already exists" } });
  const members = (await call("GET", "/projects/p/members")).body.members;
  assert.deepEqual(members.map((m: any) => [m.user_id, m.role]), [["alice@example.com", "member"]], "2 回目は反映されない");
});

test("マイグレーション: 途中で失敗したファイルは丸ごと取り消し、ファイル名を示す。直せば続きから当たる", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "isac-migrations-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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

test("時刻: 同じミリ秒の中で 1,000 回を超えて呼んでも、必ず増える（時計を止めて、繰り上がりを確実に通す）", (t) => {
  const frozen = Date.now() + 60_000;   // ほかのテストが進めた時刻より先に置く
  t.mock.method(Date, "now", () => frozen);
  const seen: string[] = [];
  for (let i = 0; i < 2500; i++) seen.push(nowIso());
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] > seen[i - 1], `${seen[i - 1]} → ${seen[i]}`);
  assert.match(seen[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/);
  // 連番（下 3 桁）が 999 の次は、ミリ秒を 1 つ進めて 000 に戻る
  const at = seen.findIndex((v) => v.endsWith("999"));
  assert.ok(at >= 0 && seen[at + 1].endsWith("000"), `${seen[at]} → ${seen[at + 1]}`);
  assert.equal(Number(seen[at + 1].slice(20, 23)), (Number(seen[at].slice(20, 23)) + 1) % 1000);
});

test("日時の検証: 週の形式（ISO 8601）の境界。53 週がある年だけ W53 を通す", () => {
  for (const ok of ["2026-12-03", "20261203", "2026-12-03T04:05:06", "2024-02-29", "2020-W53", "2020-W53-7", "2026-W01-1", "2026W011"]) assert.equal(isIsoDatetime(ok), true, ok);
  for (const bad of ["2023-02-29", "2026-13-01", "2026-00-10", "2026-12-32", "2021-W53", "2026-W00", "2026-W54", "2026-W01-0", "2026-W01-8", "", "abc", "2026-1-1", null, 20261203]) {
    assert.equal(isIsoDatetime(bad), false, String(bad));
  }
});

test("入力の検証: 真偽値と小数は、文字列・数からも読む（pydantic と同じ）。読めない値は 422", async () => {
  const call = client(newDb());
  // 廃止した記憶は、include_deprecated が真のときだけ結果に入る（真と偽を取り違えていないことまで見る）
  const gone = (await call("POST", "/store", entry("真偽値の確認 カタカナ"))).body.id;
  await call("PATCH", `/memory/${gone}/deprecate`, { deprecated: true });
  for (const [v, expected] of [["true", 1], ["1", 1], ["yes", 1], ["on", 1], ["TRUE", 1], ["false", 0], ["0", 0], ["no", 0], ["off", 0], ["False", 0]] as const) {
    const got = await call("GET", `/search?query=${encodeURIComponent("カタカナ")}&include_deprecated=${v}`);
    assert.equal(got.status, 200, v);
    assert.equal(got.body.memories.length, expected, v);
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

test("PATCH の remove_tags: 大文字・前後の空白を揃えて外す。無いタグは無視。add_tags と一緒なら足してから外す", async () => {
  const call = client(newDb());
  const id = (await call("POST", "/store", entry("タグを外す確認", { tags: ["alpha", "beta", "gamma"] }))).body.id;
  const hits = async (word: string) => (await call("GET", `/search?query=${word}&fallback=false`)).body.memories.length;
  assert.equal(await hits("beta"), 1, "外す前は、タグの語で検索に当たる");
  assert.deepEqual((await call("PATCH", `/memory/${id}`, { remove_tags: [" BETA ", "no-such"] })).body.tags, ["alpha", "gamma"]);
  assert.equal(await hits("beta"), 0, "外したタグの語では当たらなくなる（検索用の列も一緒に書き直す）");
  assert.equal(await hits("gamma"), 1, "残したタグの語では当たる");
  assert.deepEqual((await call("PATCH", `/memory/${id}`, { add_tags: ["delta", "alpha"], remove_tags: ["alpha"] })).body.tags, ["gamma", "delta"]);
  assert.deepEqual((await call("PATCH", `/memory/${id}`, { remove_tags: ["gamma", "delta"] })).body.tags, [], "全部外すと空になる");
  assert.deepEqual((await call("PATCH", `/memory/${id}`, { remove_tags: ["gamma"] })).body.tags, [], "空から外しても空のまま");
  const nothing = await call("PATCH", `/memory/${id}`, { remove_tags: [] });
  assert.equal(nothing.status, 400, "空の配列だけなら、更新するものが無い");
  assert.equal(nothing.body.detail, "No updates provided");
  assert.deepEqual((await call("PATCH", `/memory/${id}`, { tags: ["x", "y"], remove_tags: ["x"] })).body.tags, ["x", "y"], "tags（置き換え）と一緒なら、remove_tags は使わない");
  const bad = await call("PATCH", `/memory/${id}`, { remove_tags: "alpha" });
  assert.equal(bad.status, 422, "配列でなければ断る");
  assert.deepEqual(bad.body.detail[0].loc, ["body", "remove_tags"]);
  assert.deepEqual((await call("GET", `/memory/${id}`)).body.tags, ["x", "y"], "断ったときは変わらない");
});

test("廃止した記憶の復元: 同じ key の有効な記憶が後からできていたら 409（復元されない）", async () => {
  const call = client(newDb());
  const first = (await call("POST", "/store", entry("キーつきの最初の記憶", { key: "k1" }))).body.id;
  assert.equal((await call("PATCH", `/memory/${first}/deprecate`, { deprecated: true })).status, 200);
  const second = (await call("POST", "/store", entry("同じキーの新しい記憶", { key: "k1" }))).body.id;
  assert.notEqual(second, first);
  const restore = await call("PATCH", `/memory/${first}/deprecate`, { deprecated: false });
  assert.equal(restore.status, 409, JSON.stringify(restore.body));
  assert.match(restore.body.detail, /同じ key の有効な記憶がある/);
  assert.equal((await call("GET", `/memory/${first}`)).body.deprecated, true);
  assert.equal((await call("GET", `/memory/${second}`)).body.deprecated, false, "有効な方はそのまま");
  const restored = (await call("GET", "/admin/audit-logs?action=restore_memory")).body.logs;
  assert.deepEqual(restored, [], "断った復元は、監査ログにも残らない");
  assert.equal((await call("PATCH", `/memory/${second}/deprecate`, { deprecated: true })).status, 200);
  assert.equal((await call("PATCH", `/memory/${first}/deprecate`, { deprecated: false })).status, 200, "有効な方を廃止すれば復元できる");
  const logged = (await call("GET", "/admin/audit-logs?action=restore_memory")).body.logs;
  assert.deepEqual(logged.map((l: any) => l.resource_id), [first], "成功した復元は 1 件だけ残る（上の「残らない」が、絞り込みの誤りで通っていないことも分かる）");
});

test("本文なしの POST は 422。空の本文は Field required、空白だけは JSON の誤り、空の JSON（{}）は足りない項目を示す", async () => {
  const app = createApp();
  const bindings: Bindings = { db: newDb(), REQUIRE_AUTH: "false", RATE_LIMIT_REQUESTS: "0" };
  const cases: [string | undefined, string, unknown[]][] = [
    [undefined, "missing", ["body"]],
    ["", "missing", ["body"]],
    ["   ", "json_invalid", ["body"]],   // 誤りの位置（loc の 2 つ目）は見ない。V8 の文面に位置が無いと 0 になり、Python 版（3）と違う
    ["{}", "missing", ["body", "content"]],
    ["null", "model_attributes_type", ["body"]],
  ];
  for (const [body, type, loc] of cases) {
    const r = await app.fetch(new Request("http://test/store", { method: "POST", headers: { "Content-Type": "application/json" }, body }), bindings);
    assert.equal(r.status, 422, JSON.stringify(body));
    const detail = ((await r.json()) as any).detail;
    assert.equal(detail[0].type, type, JSON.stringify(body));
    assert.deepEqual(type === "json_invalid" ? detail[0].loc.slice(0, 1) : detail[0].loc, loc, JSON.stringify(body));
    if (type === "missing") assert.equal(detail[0].msg, "Field required", JSON.stringify(body));
  }
});

test("権限: プロジェクトにメンバーを足せるのは、管理者とそのプロジェクトの admin だけ（member・viewer・部外者は 403）", async () => {
  const app = createApp();
  const bindings: Bindings = { db: newDb(), REQUIRE_AUTH: "true", ADMIN_API_KEY: "admin-key-for-test", RATE_LIMIT_REQUESTS: "0" };
  const call = async (method: string, path: string, key: string | null, json?: unknown) => {
    const headers: Record<string, string> = json === undefined ? {} : { "Content-Type": "application/json" };
    if (key) headers["X-API-Key"] = key;
    const r = await app.fetch(new Request(`http://test${path}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) }), bindings);
    return { status: r.status, body: (await r.json()) as any };
  };
  const keys: Record<string, string> = {};
  for (const id of ["padmin@example.com", "pmember@example.com", "pviewer@example.com", "outsider@example.com", "newcomer@example.com"]) keys[id] = (await call("POST", "/admin/users", "admin-key-for-test", { id })).body.api_key;
  for (const [id, role] of [["padmin@example.com", "admin"], ["pmember@example.com", "member"], ["pviewer@example.com", "viewer"]]) {
    assert.equal((await call("POST", "/projects/p/members", "admin-key-for-test", { user_id: id, role })).status, 200);
  }
  for (const who of ["pmember@example.com", "pviewer@example.com", "outsider@example.com"]) {
    const refused = await call("POST", "/projects/p/members", keys[who], { user_id: "newcomer@example.com", role: "member" });
    assert.equal(refused.status, 403, who);
    assert.equal(refused.body.detail, "Project admin access required", who);
  }
  const noKey = await call("POST", "/projects/p/members", null, { user_id: "newcomer@example.com", role: "member" });
  assert.equal(noKey.status, 401);
  assert.equal(noKey.body.detail, "API key required");
  assert.equal((await call("POST", "/projects/p/members", "no-such-key", { user_id: "newcomer@example.com", role: "member" })).status, 401, "無いキー");
  assert.equal((await call("POST", "/projects/p/members", keys["padmin@example.com"], { user_id: "newcomer@example.com", role: "owner" })).status, 422, "一覧に無い役割");
  assert.equal((await call("POST", "/projects/other/members", keys["padmin@example.com"], { user_id: "newcomer@example.com", role: "member" })).status, 403, "別のプロジェクトの admin ではない");
  assert.equal((await call("POST", "/projects/p/members", keys["padmin@example.com"], { user_id: "newcomer@example.com", role: "member" })).status, 200);
  const members = (await call("GET", "/projects/p/members", keys["padmin@example.com"])).body.members.map((m: any) => m.user_id).sort();
  assert.deepEqual(members, ["newcomer@example.com", "padmin@example.com", "pmember@example.com", "pviewer@example.com"]);
});

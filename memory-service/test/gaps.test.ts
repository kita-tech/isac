// テストの残りの穴（docs/DESIGN_memory_service_ts.md §21.2 の 10〜13）を埋める。
//   10: Cloudflare の差し込み口（src/db/d1.ts）と入口（src/entry-worker.ts）。D1 の代わりに、同じ形の偽物（node:sqlite で動く）を渡す。
//       本物の workerd + D1 では tests/test_service_worker.sh が API テストを流す
//   11: /context の「候補を読んだ後に消された記憶」の道。DB の差し込み口を包んで、候補を読んだ直後に記憶を消す
//   12: Docker 版の入口（src/entry-node.ts）の起動と停止。ビルドした dist/node.mjs を別のプロセスで起動する
//   13: 件数の多いデータでの性能の退行。DB に送る文の数と、本文まで読む行の数が、記憶の件数で増えないことを見る
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApp } from "../src/app";
import type { Bindings } from "../src/context";
import { CONTEXT_MAX_CANDIDATES, SEARCH_MAX_CANDIDATES } from "../src/core/constants";
import { derivedColumns } from "../src/core/memory";
import { countTokens } from "../src/core/tokens";
import { D1Db } from "../src/db/d1";
import { applyMigrations } from "../src/db/migrate";
import { SqliteDb } from "../src/db/sqlite";
import { type Db, DbError, type Statement, type StatementResult, guard } from "../src/db/types";
import worker from "../src/entry-worker";
import { resetAgedCheckForTest } from "../src/routes/context";

const MIGRATIONS = resolve(process.env.MIGRATIONS_DIR ?? "migrations");
const ADMIN_KEY = "admin-key-for-test";

function newDb(): SqliteDb {
  const db = new SqliteDb(":memory:");
  applyMigrations(db, MIGRATIONS);
  return db;
}

type Call = (method: string, path: string, json?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: any }>;

async function readResponse(response: Response): Promise<{ status: number; body: any }> {
  const text = await response.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* JSON でない応答はそのまま */ }
  return { status: response.status, body };
}

function buildRequest(method: string, path: string, json?: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://test${path}`, {
    method, headers: { ...(json === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
}

/** Docker 版と同じ渡し方（入口が作った差し込み口を渡す）でアプリを呼ぶ */
function client(db: Db, env: Partial<Bindings> = {}): Call {
  const app = createApp();
  const bindings: Bindings = { db, REQUIRE_AUTH: "false", RATE_LIMIT_REQUESTS: "0", ...env };
  return async (method, path, json, headers) => readResponse(await app.fetch(buildRequest(method, path, json, headers), bindings));
}

// ============================================================
// 11: /context の「候補を読んだ後に消された記憶」
// ============================================================

/** 差し込み口を包む。/context が層ごとの候補を読んだ直後に、1 回だけ afterCandidates を呼ぶ（その瞬間の競合を作る） */
class RaceDb implements Db {
  constructor(private inner: Db, private afterCandidates?: () => void) {}

  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    return this.inner.all<T>(sql, params);
  }

  run(sql: string, params?: unknown[]): Promise<{ changes: number }> {
    return this.inner.run(sql, params);
  }

  async batch(statements: Statement[]): Promise<StatementResult[]> {
    const results = await this.inner.batch(statements);
    if (this.afterCandidates && statements.some((s) => s.sql.includes(" AS m FROM memories"))) {
      const hook = this.afterCandidates;
      this.afterCandidates = undefined;
      hook();
    }
    return results;
  }
}

/** およそ tokens トークンの本文（クエリ「race」に当たる） */
function sized(label: string, tokens: number): string {
  let text = `race ${label}`;
  while (countTokens(text) < tokens) text += " lorem ipsum dolor sit amet";
  return text;
}

/** /context の応答から、比べる所（層ごとの id・トークン数・短くした印と、合計）だけを取り出す */
function contextShape(body: any) {
  const layer = (name: string) => (body[name] as any[]).map((m) => ({ id: m.id, tokens: m.tokens, abridged: m.abridged ?? null }));
  return {
    global_knowledge: layer("global_knowledge"), project_decisions: layer("project_decisions"), project_recent: layer("project_recent"),
    total_tokens: body.total_tokens,
  };
}

/**
 * 記憶を作り、victim を「候補を読んだ直後」に消して /context を呼ぶ。
 * 応答が、初めから victim が無いときの応答と同じであることを確かめる（消された記憶で予算の計算や並びが狂わない）。
 */
async function raceCase(
  memories: { label: string; tokens: number }[], victim: string, prepare?: (db: SqliteDb, ids: Record<string, string>) => void,
): Promise<{ raced: ReturnType<typeof contextShape>; ids: Record<string, string> }> {
  resetAgedCheckForTest();
  const db = newDb();
  const ids: Record<string, string> = {};
  const store = client(db);
  for (const m of memories) {
    const r = await store("POST", "/store", { content: sized(m.label, m.tokens), type: "knowledge", scope: "project", scope_id: "p", headline: "テストの見出し" });
    assert.equal(r.status, 200);
    ids[m.label] = r.body.id;
  }
  prepare?.(db, ids);
  let deleted = 0;
  const raced = await client(new RaceDb(db, () => {
    deleted = Number(db.raw.prepare("DELETE FROM memories WHERE id = ?").run(ids[victim]).changes);
  }))("GET", "/context/p?query=race&max_tokens=2000");
  assert.equal(deleted, 1, "候補を読んだ直後に、記憶を 1 件消している");
  assert.equal(raced.status, 200, JSON.stringify(raced.body));
  const after = await client(db)("GET", "/context/p?query=race&max_tokens=2000");
  assert.equal(after.status, 200);
  const shape = contextShape(raced.body);
  assert.deepEqual(shape, contextShape(after.body), "初めから無いときの応答と同じ");
  assert.ok(!shape.project_recent.some((m) => m.id === ids[victim]), "消された記憶は返さない");
  assert.equal(shape.total_tokens, shape.project_recent.reduce((sum, m) => sum + m.tokens, 0), "合計は、返した記憶の分だけ");
  // 最近の作業の層の予算は max_tokens の 40%
  assert.ok(shape.total_tokens <= 800, `予算（800）を超えない: ${shape.total_tokens}`);
  return { raced: shape, ids };
}

test("/context: 選んだ後に消された小さい記憶は、応答から外して続ける", async () => {
  // 層の並びは新しい順なので、後に保存したものが先に来る
  const { raced, ids } = await raceCase([{ label: "c", tokens: 30 }, { label: "b", tokens: 30 }, { label: "a", tokens: 30 }], "b");
  assert.deepEqual(raced.project_recent.map((m) => m.id), [ids.a, ids.c]);
});

test("/context: 短くするために先に読もうとした大きい記憶が消されていたら、候補から外して続ける", async () => {
  // 1 件が層の予算の半分（400）を超えるので、先に読む対象になる
  const { raced, ids } = await raceCase([{ label: "small", tokens: 30 }, { label: "big", tokens: 1000 }], "big");
  assert.deepEqual(raced.project_recent.map((m) => m.id), [ids.small]);
});

test("/context: 残りの予算に収まらず、後から読もうとした記憶が消されていたら、候補から外して続ける", async () => {
  // a・b（各 300）で残りが 200 になり、c（300。予算の半分以下なので先には読まない）は短くするために中身が要る
  const { raced, ids } = await raceCase(
    [{ label: "d", tokens: 30 }, { label: "c", tokens: 300 }, { label: "b", tokens: 300 }, { label: "a", tokens: 300 }], "c");
  assert.deepEqual(raced.project_recent.map((m) => m.id), [ids.a, ids.b, ids.d]);
  assert.ok(raced.project_recent.every((m) => m.abridged === null), "残った記憶は短くしていない");
});

test("/context: トークン数が入っていない記憶が消されていたら、候補から外す（残すと予算の計算が壊れる）", async () => {
  // old は検索用の列を埋める前の行（tokens が NULL）。先頭に来て消される。残りは予算（800）を超える量
  const { raced, ids } = await raceCase(
    [{ label: "e", tokens: 300 }, { label: "d", tokens: 300 }, { label: "c", tokens: 300 }, { label: "b", tokens: 300 }, { label: "old", tokens: 30 }],
    "old", (db, id) => { db.raw.prepare("UPDATE memories SET tokens = NULL WHERE id = ?").run(id.old); });
  assert.deepEqual(raced.project_recent.slice(0, 2).map((m) => m.id), [ids.b, ids.c]);
  assert.ok(raced.project_recent.length < 4, "予算を超える分まで入れていない");
});

// ============================================================
// 13: 件数の多いデータでの性能の退行
// ============================================================

/** 差し込み口を包んで、DB に送った文の数と、返ってきた行の数を数える */
class CountingDb implements Db {
  calls = 0;
  statements = 0;
  /** 本文まで読んだ行（SELECT * FROM memories）の数 */
  fullRows = 0;
  /** 1 つの文が返した行の数の最大 */
  maxRows = 0;

  constructor(private inner: Db) {}

  private note(sql: string, rows: number): void {
    this.statements += 1;
    this.maxRows = Math.max(this.maxRows, rows);
    if (/SELECT \* FROM memories/.test(sql)) this.fullRows += rows;
  }

  async all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    this.calls += 1;
    const rows = await this.inner.all<T>(sql, params);
    this.note(sql, rows.length);
    return rows;
  }

  async run(sql: string, params?: unknown[]): Promise<{ changes: number }> {
    this.calls += 1;
    this.note(sql, 0);
    return this.inner.run(sql, params);
  }

  async batch(statements: Statement[]): Promise<StatementResult[]> {
    this.calls += 1;
    const results = await this.inner.batch(statements);
    statements.forEach((s, i) => this.note(s.sql, results[i].rows.length));
    return results;
  }
}

/** 記憶を count 件、DB に直接入れる（/store を通すと遅いので。検索用の列は /store と同じ関数で作る） */
function seed(db: SqliteDb, scope: string, scopeId: string | null, type: string, count: number, prefix: string): void {
  const insert = db.raw.prepare(
    `INSERT INTO memories (id, scope, scope_id, type, content, importance, tags, created_at, tokens, content_norm, tags_norm)
     VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)`);
  db.raw.exec("BEGIN");
  for (let i = 0; i < count; i++) {
    // 5 件に 1 件だけがクエリ「perf」に当たる
    const content = `${i % 5 === 0 ? "perf" : "other"} ${prefix} 記憶 ${i}: lorem ipsum dolor sit amet consectetur`;
    const d = derivedColumns(content, []);
    const createdAt = new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString().slice(0, 23);
    insert.run(`${prefix}-${i}`, scope, scopeId, type, content, 0.5, createdAt, d.tokens, d.content_norm, d.tags_norm);
  }
  db.raw.exec("COMMIT");
}

/** 記憶の件数を変えて /search と /context を呼び、DB とのやり取りの量と時間を返す */
async function measure(projectRecent: number, decisions: number, globals: number) {
  resetAgedCheckForTest();
  const db = newDb();
  seed(db, "project", "p", "knowledge", projectRecent, "k");
  seed(db, "project", "p", "decision", decisions, "d");
  seed(db, "global", null, "knowledge", globals, "g");
  const run = async (path: string) => {
    const counting = new CountingDb(db);
    const started = performance.now();
    const r = await client(counting)("GET", path);
    const ms = performance.now() - started;
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return { body: r.body, ms, calls: counting.calls, statements: counting.statements, fullRows: counting.fullRows, maxRows: counting.maxRows };
  };
  // /context を先に呼ぶ（1 時間に 1 回の「要確認」の印付けが、1 回目の呼び出しに入る。件数によらず同じ文の数）
  const context = await run("/context/p?query=perf&max_tokens=2000");
  const search = await run("/search?query=perf&scope_id=p&limit=10");
  const list = await run("/search?query=*&scope_id=p&limit=10");
  return { context, search, list };
}

test("性能: 記憶が数千件あっても、DB に送る文の数と本文まで読む行の数は増えない（/search・/context）", async () => {
  // 少ない方も、どの層も予算を使い切る件数にする（返す記憶の数が同じなら、文の数も同じになる）
  const small = await measure(300, 250, 150);
  // 上限（/search の候補 5,000 件、/context の層ごとの候補 2,000 件）を超える件数
  const large = await measure(SEARCH_MAX_CANDIDATES + 300, 500, 500);

  for (const name of ["search", "list"] as const) {
    assert.equal(large[name].body.count, 10);
    assert.equal(large[name].calls, small[name].calls, `${name}: DB の呼び出しの回数が件数で変わらない`);
    assert.equal(large[name].statements, small[name].statements, `${name}: 文の数が件数で変わらない`);
    assert.equal(large[name].fullRows, 10, `${name}: 本文まで読むのは、返す件数（limit）だけ`);
    assert.equal(large[name].maxRows, SEARCH_MAX_CANDIDATES, `${name}: 候補は上限で止める`);
  }

  const returned = (body: any) => body.global_knowledge.length + body.project_decisions.length + body.project_recent.length;
  assert.ok(returned(large.context.body) > 90, "返す記憶が、1 文で読める数（90 件）を超えている");
  assert.ok(returned(small.context.body) > 90);
  assert.equal(large.context.calls, small.context.calls, "/context: DB の呼び出しの回数が件数で変わらない");
  assert.equal(large.context.statements, small.context.statements, "/context: 文の数が件数で変わらない");
  assert.equal(large.context.fullRows, returned(large.context.body), "/context: 本文まで読むのは、返す記憶だけ");
  assert.equal(large.context.maxRows, CONTEXT_MAX_CANDIDATES, "/context: 層ごとの候補は上限で止める");
  assert.ok(large.context.body.total_tokens <= 2000);

  // 時間は環境で揺れるので、桁が変わる退行（件数の 2 乗の処理など）だけを見る。手元の実測は数十ミリ秒
  for (const name of ["context", "search", "list"] as const) {
    assert.ok(large[name].ms < 5000, `${name}: ${Math.round(large[name].ms)} ms`);
  }
});

// ============================================================
// 10: Cloudflare の差し込み口（db/d1.ts）と入口（entry-worker.ts）
// ============================================================

interface FakeD1Options {
  /** run / batch の結果から meta.changes を落とす（D1 が返さない場合の扱いを見る） */
  omitChanges?: boolean;
  /** batch の結果から results を落とす */
  omitResults?: boolean;
}

/**
 * D1 の binding と同じ形の偽物（node:sqlite で動く）。D1Db が使う prepare / bind / all / run / batch だけを持つ。
 * 失敗は D1 と同じく「D1_ERROR: <SQLite の文面>: SQLITE_...」の文面で投げる。bind に渡った値と batch の回数を記録する。
 */
function fakeD1(raw: DatabaseSync, options: FakeD1Options = {}) {
  const log = { binds: [] as unknown[][], batches: 0 };
  const wrap = (e: unknown) => new Error(`D1_ERROR: ${(e as Error).message}: SQLITE_ERROR`);
  const exec = (sql: string, params: unknown[]) => {
    const stmt = raw.prepare(sql);
    if (stmt.columns().length > 0) return { results: stmt.all(...(params as never[])).map((row) => ({ ...row })), success: true, meta: { changes: 0 } };
    const changes = Number(stmt.run(...(params as never[])).changes);
    return { results: [], success: true, meta: options.omitChanges ? {} : { changes } };
  };
  const statement = (sql: string, params: unknown[] = []) => ({
    sql, params,
    bind: (...values: unknown[]) => { log.binds.push(values); return statement(sql, values); },
    all: async () => { try { return exec(sql, params); } catch (e) { throw wrap(e); } },
    run: async () => { try { return exec(sql, params); } catch (e) { throw wrap(e); } },
  });
  const d1 = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: { sql: string; params: unknown[] }[]) => {
      log.batches += 1;
      raw.exec("BEGIN");
      try {
        const results = statements.map((s) => exec(s.sql, s.params));
        raw.exec("COMMIT");
        return options.omitResults ? results.map((r) => ({ success: true, meta: r.meta })) : results;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw wrap(e);
      }
    },
  };
  return { d1: d1 as unknown as D1Database, log };
}

async function rejectsWith(promise: Promise<unknown>, kind: string, message: RegExp): Promise<void> {
  await assert.rejects(promise, (e: unknown) => {
    assert.ok(e instanceof DbError, `DbError で投げる: ${String(e)}`);
    assert.equal(e.kind, kind);
    assert.match(e.message, message);
    return true;
  });
}

test("D1 の差し込み口: 行と変更した行数を返し、真偽値は 1 / 0 に直して bind する", async () => {
  const raw = newDb().raw;
  const { d1, log } = fakeD1(raw);
  const db = new D1Db(d1);
  assert.deepEqual(await db.run("INSERT INTO service_state (key, value) VALUES (?, ?)", ["k1", "v1"]), { changes: 1 });
  assert.deepEqual(await db.run("UPDATE service_state SET value = ? WHERE key = ?", ["x", "nobody"]), { changes: 0 });
  assert.deepEqual(await db.all("SELECT key, value FROM service_state WHERE key = ?", ["k1"]), [{ key: "k1", value: "v1" }]);
  assert.deepEqual(await db.all("SELECT key FROM service_state WHERE key = ?", ["nobody"]), []);
  assert.deepEqual(await db.all("SELECT COUNT(*) AS n FROM service_state"), [{ n: 1 }], "引数なしでも呼べる");

  log.binds.length = 0;
  assert.deepEqual(await db.all("SELECT ? AS t, ? AS f, ? AS n, ? AS s", [true, false, null, "it's \"x\" 日本語"]),
    [{ t: 1, f: 0, n: null, s: "it's \"x\" 日本語" }]);
  assert.deepEqual(log.binds, [[1, 0, null, "it's \"x\" 日本語"]]);

  // undefined は D1 に渡す前に断る（D1 が断るので、SQLite 向けと同じにしてある）
  log.binds.length = 0;
  await rejectsWith(db.all("SELECT ? AS a, ? AS b", ["a", undefined]), "other", /bind の 2 番目が undefined/);
  await rejectsWith(db.run("UPDATE service_state SET value = ?", [undefined]), "other", /bind の 1 番目が undefined/);
  await rejectsWith(db.batch([{ sql: "SELECT ?", params: [undefined] }]), "other", /bind の 1 番目が undefined/);
  assert.deepEqual(log.binds, [], "D1 には届いていない");
  assert.equal(log.batches, 0);
});

test("D1 の差し込み口: batch は文ごとの結果を返し、空なら D1 を呼ばない。1 つ失敗したら全部取り消す", async () => {
  const raw = newDb().raw;
  const { d1, log } = fakeD1(raw);
  const db = new D1Db(d1);
  assert.deepEqual(await db.batch([]), []);
  assert.equal(log.batches, 0, "空の batch は D1 を呼ばない（D1 は空の batch を断る）");

  assert.deepEqual(await db.batch([
    { sql: "INSERT INTO service_state (key, value) VALUES (?, ?)", params: ["a", "1"] },
    { sql: "INSERT INTO service_state (key, value) VALUES (?, ?), (?, ?)", params: ["b", "2", "c", "3"] },
    { sql: "SELECT key FROM service_state ORDER BY key" },
    { sql: "UPDATE service_state SET value = ? WHERE key = ?", params: ["9", "nobody"] },
  ]), [
    { rows: [], changes: 1 }, { rows: [], changes: 2 }, { rows: [{ key: "a" }, { key: "b" }, { key: "c" }], changes: 0 }, { rows: [], changes: 0 },
  ]);
  assert.equal(log.batches, 1);

  // 2 文目が失敗したら、1 文目も残らない
  await rejectsWith(db.batch([
    { sql: "INSERT INTO service_state (key, value) VALUES (?, ?)", params: ["d", "4"] },
    { sql: "INSERT INTO service_state (key, value) VALUES (?, ?)", params: ["a", "dup"] },
  ]), "unique", /UNIQUE constraint failed/);
  assert.deepEqual(await db.all("SELECT key FROM service_state ORDER BY key"), [{ key: "a" }, { key: "b" }, { key: "c" }]);
});

test("D1 の差し込み口: 失敗を種類に直す（一意の違反・読んだときからの変化・その他）", async () => {
  const raw = newDb().raw;
  const db = new D1Db(fakeD1(raw).d1);
  await db.run("INSERT INTO service_state (key, value) VALUES (?, ?)", ["k", "v"]);
  await rejectsWith(db.run("INSERT INTO service_state (key, value) VALUES (?, ?)", ["k", "v"]), "unique", /^D1_ERROR: UNIQUE constraint failed/);
  // 「条件を満たす記憶が無ければ失敗する」文（guard）。同じ batch の書き込みも取り消される
  await rejectsWith(db.batch([
    { sql: "UPDATE service_state SET value = ? WHERE key = ?", params: ["changed", "k"] },
    guard("id = ? AND revision = ?", ["nobody", 1]),
  ]), "guard", /CHECK constraint failed: ok = 1/);
  assert.deepEqual(await db.all("SELECT value FROM service_state WHERE key = ?", ["k"]), [{ value: "v" }]);
  await rejectsWith(db.all("SELECT * FROM no_such_table"), "other", /no such table/);
  await rejectsWith(db.run("THIS IS NOT SQL"), "other", /syntax error/);
});

test("D1 の差し込み口: D1 が変更した行数・行を返さないときは、0 件・空として扱う", async () => {
  const raw = newDb().raw;
  const db = new D1Db(fakeD1(raw, { omitChanges: true, omitResults: true }).d1);
  assert.deepEqual(await db.run("INSERT INTO service_state (key, value) VALUES (?, ?)", ["k", "v"]), { changes: 0 });
  assert.deepEqual(await db.batch([
    { sql: "INSERT INTO service_state (key, value) VALUES (?, ?)", params: ["k2", "v"] }, { sql: "SELECT key FROM service_state" },
  ]), [{ rows: [], changes: 0 }, { rows: [], changes: 0 }]);
});

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

/** Cloudflare 版の入口を、D1 の偽物を binding に渡して呼ぶ */
function workerClient(extra: Record<string, string> = {}): { call: Call; raw: DatabaseSync } {
  const raw = newDb().raw;
  const env = { DB: fakeD1(raw).d1, ADMIN_API_KEY: ADMIN_KEY, ...extra } as unknown as Bindings;
  const call: Call = async (method, path, json, headers) =>
    readResponse(await worker.fetch(buildRequest(method, path, json, headers) as never, env, ctx) as unknown as Response);
  return { call, raw };
}

const admin = { "X-API-Key": ADMIN_KEY };
const note = (content: string, extra: Record<string, unknown> = {}) => ({ content, type: "knowledge", scope: "project", scope_id: "p", headline: "テストの見出し", ...extra });

test("Cloudflare 版の入口: 認証は設定に関わらず有効（REQUIRE_AUTH=false でも、ALLOW_NO_AUTH が true 以外でも）", async () => {
  const forced: Record<string, string>[] = [
    {}, { REQUIRE_AUTH: "false" }, { REQUIRE_AUTH: "" }, { ALLOW_NO_AUTH: "TRUE", REQUIRE_AUTH: "false" }, { ALLOW_NO_AUTH: "1", REQUIRE_AUTH: "false" },
    { ALLOW_NO_AUTH: "", REQUIRE_AUTH: "false" }, { ALLOW_NO_AUTH: " true", REQUIRE_AUTH: "false" }, { ALLOW_NO_AUTH: "false" },
    { ALLOW_NO_AUTH: "true", REQUIRE_AUTH: "true" },
  ];
  for (const vars of forced) {
    const { call } = workerClient(vars);
    const label = JSON.stringify(vars);
    assert.equal((await call("GET", "/health")).body.auth_required, true, label);
    assert.deepEqual(await call("GET", "/search?query=x"), { status: 401, body: { detail: "API key required" } }, label);
    assert.deepEqual(await call("POST", "/store", note("x")), { status: 401, body: { detail: "API key required" } }, label);
    assert.deepEqual(await call("GET", "/search?query=x", undefined, { "X-API-Key": "wrong" }), { status: 401, body: { detail: "Invalid API key" } }, label);
    assert.equal((await call("GET", "/search?query=x", undefined, admin)).status, 200, label);
  }
});

test("Cloudflare 版の入口: ALLOW_NO_AUTH=true のときだけ、認証を外せる（手元の wrangler dev 用）", async () => {
  const open: Record<string, string>[] = [{ ALLOW_NO_AUTH: "true" }, { ALLOW_NO_AUTH: "true", REQUIRE_AUTH: "false" }];
  for (const vars of open) {
    const { call } = workerClient(vars);
    assert.equal((await call("GET", "/health")).body.auth_required, false, JSON.stringify(vars));
    assert.equal((await call("POST", "/store", note("キーなしで保存"))).status, 200);
    assert.equal((await call("GET", "/search?query=キーなしで保存&scope_id=p")).body.count, 1);
  }
});

test("Cloudflare 版の入口: D1 ごしに、保存・検索・注入・上書き・まとめての書き込みが動く", async () => {
  const { call, raw } = workerClient();
  const first = await call("POST", "/store", note("最初の内容 worker'\"%_", { key: "k1", tags: ["Tag-A"] }), admin);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  // 同じ key の保存は上書き（読んだ版を確かめてから書く道を通る）
  const second = await call("POST", "/store", note("書き換えた内容 worker", { key: "k1" }), admin);
  assert.equal(second.body.id, first.body.id);
  assert.equal((await call("GET", `/memory/${first.body.id}`, undefined, admin)).body.revision, 2);
  assert.equal((await call("GET", `/memory/${first.body.id}/revisions`, undefined, admin)).body.revisions.length, 1);

  const batch = await call("POST", "/batch", { operations: [
    { op: "store", entry: note("まとめて 1 worker") }, { op: "store", entry: note("まとめて 2 worker", { type: "decision" }) },
  ] }, admin);
  assert.equal(batch.status, 200, JSON.stringify(batch.body));

  const search = await call("GET", "/search?query=worker&scope_id=p", undefined, admin);
  assert.equal(search.body.count, 3);
  const context = await call("GET", "/context/p?query=worker", undefined, admin);
  assert.equal(context.status, 200);
  assert.equal(context.body.project_decisions.length + context.body.project_recent.length, 3);
  // 無い記憶・断られる入力は Docker 版と同じ応答
  assert.equal((await call("GET", "/memory/nobody", undefined, admin)).status, 404);
  assert.equal((await call("POST", "/store", note(""), admin)).status, 422);
  assert.equal(Number((raw.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n), 3);
});

test("Cloudflare 版の入口: 呼び出し元の IP は CF-Connecting-IP から取り、回数制限は数えない", async () => {
  const { call } = workerClient({ RATE_LIMIT_REQUESTS: "1", RATE_LIMIT_WINDOW: "60" });
  const ips = async () => (await call("GET", "/admin/audit-logs?limit=10", undefined, admin)).body.logs.map((l: any) => l.ip_address);
  // 回数制限が 1 でも、2 回目以降が 429 にならない（Cloudflare 版ではアプリが数えない）
  for (let i = 0; i < 3; i++) {
    assert.equal((await call("POST", "/store", note(`ip ${i}`), { ...admin, "CF-Connecting-IP": "203.0.113.7", "x-isac-client-ip": "8.8.8.8" })).status, 200);
  }
  assert.deepEqual(await ips(), ["203.0.113.7", "203.0.113.7", "203.0.113.7"]);
  // Docker 版の入口が使うヘッダ（x-isac-client-ip）は信じない
  assert.equal((await call("POST", "/store", note("ip none"), { ...admin, "x-isac-client-ip": "8.8.8.8" })).status, 200);
  assert.ok(!(await ips()).includes("8.8.8.8"));
});

// ============================================================
// 12: Docker 版の入口（entry-node.ts）の起動と停止
// ============================================================

/** ビルドした入口（npm test が、テストの前に dist/node.mjs を作り直す） */
const ENTRY = resolve(process.env.ENTRY_NODE ?? "dist/node.mjs");

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.on("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === "object" ? done(address.port) : fail(new Error("ポートを取れない"))));
    });
  });
}

/** 起動したままのプロセス。テストが途中で失敗しても残さない（残ると、テストの実行が終わらない） */
const running = new Set<ChildProcess>();

interface Service {
  url: string;
  logs: () => string;
  /** 止める合図を送り、終わり方（終了コード・かかった時間）を返す */
  stop: (signal: NodeJS.Signals) => Promise<{ code: number | null; signal: NodeJS.Signals | null; ms: number }>;
}

/** 入口を別のプロセスで起動し、受け付けを始めるまで待つ */
async function startService(databasePath: string, env: Record<string, string> = {}): Promise<Service> {
  assert.ok(existsSync(ENTRY), `${ENTRY} が無い（先に npm run build を実行する）`);
  // 空きポートを調べてから起動するまでの間に、ほかのプロセスがそのポートを取ることがある。そのときは別のポートでやり直す
  for (let attempt = 1; ; attempt++) {
    try {
      return await startOnce(databasePath, env);
    } catch (e) {
      if (attempt >= 3 || !String((e as Error).message).includes("EADDRINUSE")) throw e;
    }
  }
}

async function startOnce(databasePath: string, env: Record<string, string>): Promise<Service> {
  const port = await freePort();
  // カバレッジの生データ（NODE_V8_COVERAGE）は、テストのプロセスの分だけにする
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "NODE_V8_COVERAGE" && name !== "REBUILD_DERIVED_COLUMNS"));
  const proc: ChildProcess = spawn(process.execPath, ["--no-warnings", ENTRY], {
    env: { ...base, DATABASE_PATH: databasePath, MIGRATIONS_DIR: MIGRATIONS, PORT: String(port), REQUIRE_AUTH: "false", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(proc);
  let output = "";
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => proc.on("exit", (code, signal) => {
    running.delete(proc);
    done({ code, signal });
  }));
  await new Promise<void>((ready, fail) => {
    const timer = setTimeout(() => { proc.kill("SIGKILL"); fail(new Error(`10 秒たっても起動しない:\n${output}`)); }, 10000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(`ISAC Memory Service ready on :${port}`)) { clearTimeout(timer); ready(); }
    };
    proc.stdout!.on("data", onData);
    proc.stderr!.on("data", onData);
    void exited.then((end) => { clearTimeout(timer); fail(new Error(`起動の途中で終わった（${JSON.stringify(end)}）:\n${output}`)); });
  });
  return {
    url: `http://127.0.0.1:${port}`,
    logs: () => output,
    stop: async (signal) => {
      const started = performance.now();
      proc.kill(signal);
      const timer = setTimeout(() => proc.kill("SIGKILL"), 15000);
      const end = await exited;
      clearTimeout(timer);
      return { ...end, ms: performance.now() - started };
    },
  };
}

async function http(service: Service, method: string, path: string, json?: unknown, headers: Record<string, string> = {}) {
  return readResponse(await fetch(`${service.url}${path}`, {
    method, headers: { ...(json === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body: json === undefined ? undefined : JSON.stringify(json),
  }));
}

function withTempDir(run: (dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "isac-entry-"));
    try {
      await run(dir);
    } finally {
      // 残っているプロセスを止め、終わるのを待ってから消す（終わる前に消すと、DB のファイルを書かれて消せないことがある）
      await Promise.all([...running].map((proc) => new Promise<void>((done) => {
        proc.once("exit", () => done());
        proc.kill("SIGKILL");
      })));
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  };
}

test("Docker 版の入口: マイグレーションを当ててから受け付け、止める合図で DB を閉じて 0 で終わる", withTempDir(async (dir) => {
  const path = join(dir, "memory.db");
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    const first = signal === "SIGTERM";
    const service = await startService(path);
    const migrated = service.logs().split("\n").filter((line) => line.startsWith("[migration]"));
    if (first) {
      assert.deepEqual(migrated, ["[migration] 0001_initial.sql を当てた", "[migration] 0002_derived_columns.sql を当てた", "[migration] 0003_headline.sql を当てた", "[migration] 0004_usage.sql を当てた", "[migration] 0005_scenes.sql を当てた", "[migration] 0006_usage_scenes.sql を当てた"]);
    } else {
      assert.deepEqual(migrated, [], "2 回目の起動では、当て直さない（検索用の列も埋まっている）");
      assert.equal((await http(service, "GET", "/search?query=SIGTERM&scope_id=p")).body.count, 1, "前回の記憶が残っている");
    }
    // 保存する（この接続は開いたまま残る。残っていても、止める合図ですぐ終わること）
    assert.equal((await http(service, "POST", "/store", note(`${signal} の前に保存`))).status, 200);
    assert.ok(existsSync(`${path}-wal`), "動いている間は WAL のファイルがある");

    const end = await service.stop(signal);
    assert.deepEqual({ code: end.code, signal: end.signal }, { code: 0, signal: null }, service.logs());
    assert.ok(end.ms < 3000, `すぐ終わる（開いたままの接続を待たない）: ${Math.round(end.ms)} ms`);
    assert.ok(!existsSync(`${path}-wal`), "DB を閉じて、WAL を本体に書き戻している");
    const raw = new DatabaseSync(path, { readOnly: true });
    assert.equal(Number((raw.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n), first ? 1 : 2);
    raw.close();
  }
}));

test("Docker 版の入口: REBUILD_DERIVED_COLUMNS=true のときだけ、すべての記憶の検索用の列を作り直す", withTempDir(async (dir) => {
  const path = join(dir, "memory.db");
  let service = await startService(path);
  const a = (await http(service, "POST", "/store", note("alpha の記憶"))).body.id;
  const b = (await http(service, "POST", "/store", note("beta の記憶"))).body.id;
  await service.stop("SIGTERM");

  // 検索用の列を書かない道具で書き換えた状態を作る: a は本文だけ変わり（検索用の列が古い）、b は検索用の列が空
  const raw = new DatabaseSync(path);
  raw.prepare("UPDATE memories SET content = ? WHERE id = ?").run("zebra の記憶", a);
  raw.prepare("UPDATE memories SET content = ?, content_norm = NULL, tokens = NULL WHERE id = ?").run("yak の記憶", b);
  raw.close();

  const hits = async (query: string) =>
    (await http(service, "GET", `/search?query=${query}&scope_id=p&fallback=false`)).body.memories.map((m: any) => m.id);
  const filled = () => service.logs().split("\n").filter((line) => line.includes("検索用の列を埋めた"));

  // 指定なし・true 以外の値: 空の列だけを埋める（古い列はそのまま）
  for (const value of [undefined, "", "1", "yes", "false"]) {
    service = await startService(path, value === undefined ? {} : { REBUILD_DERIVED_COLUMNS: value });
    const label = `REBUILD_DERIVED_COLUMNS=${String(value)}`;
    assert.deepEqual(filled(), value === undefined ? ["[migration] 記憶 1 件の検索用の列を埋めた"] : [], label);
    assert.deepEqual(await hits("yak"), [b], label);
    assert.deepEqual(await hits("zebra"), [], `${label}: 古い列のままなので当たらない`);
    assert.deepEqual(await hits("alpha"), [a], label);
    assert.equal((await service.stop("SIGTERM")).code, 0);
  }

  // true（大文字・小文字は問わない）: すべて作り直す
  for (const value of ["TRUE", "true"]) {
    service = await startService(path, { REBUILD_DERIVED_COLUMNS: value });
    assert.deepEqual(filled(), ["[migration] 記憶 2 件の検索用の列を埋めた"], value);
    assert.deepEqual(await hits("zebra"), [a], value);
    assert.deepEqual(await hits("alpha"), [], value);
    assert.deepEqual(await hits("yak"), [b], value);
    assert.equal((await service.stop("SIGTERM")).code, 0);
  }
}));

test("Docker 版の入口: 受け付けられないリクエストで落ちない。呼び出し元の IP は接続から取る", withTempDir(async (dir) => {
  const service = await startService(join(dir, "memory.db"));
  // Request が受け付けないメソッド（TRACE）は 400 で断り、プロセスは動き続ける
  const traced = await new Promise<{ status: number; body: string }>((done, fail) => {
    const req = httpRequest(`${service.url}/health`, { method: "TRACE", agent: false }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => done({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", fail);
    req.end();
  });
  assert.equal(traced.status, 400, traced.body);
  assert.equal(typeof JSON.parse(traced.body).detail, "string");
  assert.equal((await http(service, "GET", "/health")).status, 200);

  // 利用者が送った IP のヘッダは信じない（接続の値で上書きする）
  assert.equal((await http(service, "POST", "/store", note("ip"), { "x-isac-client-ip": "8.8.8.8", "CF-Connecting-IP": "9.9.9.9" })).status, 200);
  const logs = (await http(service, "GET", "/admin/audit-logs?limit=5")).body.logs;
  assert.equal(logs.length, 1);
  assert.match(logs[0].ip_address, /^(::ffff:)?127\.0\.0\.1$/);
  assert.equal((await service.stop("SIGTERM")).code, 0);
}));

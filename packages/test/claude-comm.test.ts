// Claude Adapter の通信（packages/adapters/claude/src/transport.ts・identity.ts・context.ts）。
// 偽の Memory Service（fixtures/memory-stub.ts）とループバックの node:http だけを相手にし、本物のサービスには接続しない。
// 本人のキャッシュ・無効化の世代・通信失敗の記録は一時ディレクトリの本物のファイルと鍵で確かめる。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();
const { DatabaseSync } = await import("node:sqlite");

import { getEventListeners } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookConfig } from "../adapters/claude/src/config";
import {
  COMPAT_URL_MAX_BYTES, compatUrl, contextBody, createCommPorts, parseContext,
} from "../adapters/claude/src/context";
import {
  CONNECT_TIMEOUT_MS, IDENTITY_TTL_MS, OFFLINE_TTL_MS, cacheFiles, cacheStillValid, health, identityStore, ownerFor,
  resolveIdentity, toBinding, type CacheStamp, type IdentityStore, type IdentityStoreOptions,
} from "../adapters/claude/src/identity";
import { createTransport, isTransportError } from "../adapters/claude/src/transport";
import type { ContextResult } from "../runtime/src/turn/handle";
import { lockFile, statePaths, type StatePaths } from "../runtime/src/turn/store";
import type { Identity } from "../runtime/src/turn/turnops";
import { json, memoryStub, stubMyTodos, type StubOptions, type StubTodo, type StubUser } from "./fixtures/memory-stub";
import { eachCase, settles } from "./fixtures/cases";
import { SECRET_BODY, rawServer, type BodyShape } from "./fixtures/raw-server";

const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
const ROOT_SKIP = IS_ROOT ? "root はファイルの権限を無視するので、書けなくする試験は意味を持たない（CI は root でない）" : false;

const T0 = Date.parse("2026-12-15T00:00:00Z");
const URL_ = "http://stub.test";
const KEY = "k-personal-SYNTH";
const KEYS: Record<string, StubUser> = {
  [KEY]: { userId: "u1", teamId: "t1", shared: false },
  "k-admin-SYNTH": { userId: "admin", teamId: null, shared: true },
};
const U1: Identity = { principal: "user:u1", userId: "u1", teamId: "t1", sharedAdmin: false };
const TODOS: StubTodo[] = [
  { id: "t1", content: "自分の todo", createdBy: "u1", owner: null },
  { id: "t2", content: "git の宛先の todo", createdBy: "someone", owner: "dev@example.invalid" },
];

const dirs: string[] = [];
test.after(() => {
  for (const d of dirs) {
    for (const sub of ["", "cache", "locks"]) {
      try { chmodSync(join(d, "state", "runtime", "v1", sub), 0o700); } catch { /* 無い */ }
    }
    rmSync(d, { recursive: true, force: true });
  }
});
function mkPaths(): StatePaths {
  const d = mkdtempSync(join(tmpdir(), "isac-comm-"));
  dirs.push(d);
  return statePaths(d);
}
function cfgOf(paths: StatePaths, o: Partial<HookConfig> = {}): HookConfig {
  return {
    origin: "/synthetic/origin-a", originHash: "o1", baseUrl: URL_, apiKey: KEY, keyFingerprint: "fp1", projectId: "demo",
    projectSource: "local", globalDir: paths.root, maxTokens: 2000, contextMode: "index", skipUsage: false, autoSummary: false, backupEnabled: true, ...o,
  };
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("待ちきれない");
    await sleep(2);
  }
}
/** resolveIdentity の既定の引数。 */
function ro(fetchFn: typeof fetch, now: number, o: { force?: boolean; deadline?: number; ignoreOffline?: boolean; revokeOnAuth?: boolean } = {}) {
  return { now: () => now, clock: Date.now, deadline: o.deadline ?? Date.now() + 5000, fetch: fetchFn, force: o.force, ignoreOffline: o.ignoreOffline, revokeOnAuth: o.revokeOnAuth };
}
/** 本人のキャッシュを now の時点の値で用意する（/me を 1 回）。 */
async function seed(store: IdentityStore, cfg: HookConfig, now: number, stubOpts: StubOptions = {}): Promise<void> {
  const s = memoryStub({ keys: KEYS, ...stubOpts });
  const r = await resolveIdentity(store, cfg, ro(s.fetch, now));
  assert.equal(r.kind, "ok", "キャッシュを用意できる");
}
/** キャッシュの鍵を別の接続で持つ。release で放す。 */
function holdCacheLock(paths: StatePaths, cfg: HookConfig): () => void {
  const file = lockFile(paths, "cache", cacheFiles(paths, cfg).lockKey);
  mkdirSync(paths.locks, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("BEGIN IMMEDIATE");
  return () => { try { db.exec("ROLLBACK"); } catch { /* 済み */ } db.close(); };
}

type Comm = ReturnType<typeof createCommPorts>;
function comm(paths: StatePaths, cfg: HookConfig, fetchFn: typeof fetch, o: {
  now?: number; deadline?: number; git?: string | null; gitCalls?: { n: number }; store?: IdentityStore; diags?: unknown[];
  /** 設定の照らし直しの結果（本人の部分は本物の cacheStillValid） */
  settingsUnchanged?: () => boolean;
} = {}): Comm {
  const store = o.store ?? identityStore(paths, cfg);
  return createCommPorts({
    cfg, store, fetch: fetchFn, sessionId: "s1", now: () => o.now ?? T0,
    clock: Date.now, deadline: o.deadline ?? Date.now() + 4500,
    gitEmail: async () => { if (o.gitCalls) o.gitCalls.n++; return o.git === undefined ? null : o.git; },
    diag: (d) => o.diags?.push(d), stillValid: (start) => (o.settingsUnchanged?.() ?? true) && cacheStillValid(store, start, o.now ?? T0),
  });
}
/** handle と同じ順（照合値 → /context →（summary の 405 なら互換 GET）→ 照合値）で通信の ports を呼ぶ。 */
async function flow(p: Comm, mode: "index" | "summary", query = "[MASKED:test] を直す", exclude: string[] = []) {
  const b1 = await p.binding();
  if (typeof b1 !== "object") return { b1, res: null as ContextResult | null, b2: null };
  let res = await p.context(mode, query, exclude);
  if (mode === "summary" && res.kind === "http" && res.status === 405) res = await p.compatGet(query, exclude);
  const b2 = await p.binding();
  return { b1, res, b2 };
}

// ---- client と本文 ----

test("comm-index-fresh: 新しいキャッシュなら POST /context だけ。本文は検索語・max_tokens・session_id・record_access:false", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  await seed(store, cfg, T0);
  const s = memoryStub({ keys: KEYS, todos: TODOS });
  const r = await flow(comm(paths, cfg, s.fetch, { now: T0 + 1000, store }), "index");
  assert.deepEqual(s.log(), ["POST /context/demo"]);
  assert.deepEqual(s.requests[0].body, { query: "[MASKED:test] を直す", max_tokens: 2000, session_id: "s1", record_access: false, owner: "u1" });
  assert.equal("exclude_ids" in (s.requests[0].body as object), false, "injected が空なら exclude_ids を送らない");
  assert.deepEqual(r.b1, toBinding(cfg, U1));
  assert.deepEqual(r.b2, r.b1);
  assert.equal(r.res?.kind, "ok");
});

test("comm-index-expired: 期限切れなら GET /me と POST /context。2 回目の照合値はキャッシュから", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  await seed(store, cfg, T0);
  const s = memoryStub({ keys: KEYS });
  const r = await flow(comm(paths, cfg, s.fetch, { now: T0 + IDENTITY_TTL_MS, store }), "index");
  assert.deepEqual(s.log(), ["GET /me", "POST /context/demo"]);
  assert.deepEqual(r.b2, r.b1);
  assert.equal(store.read(T0 + IDENTITY_TTL_MS).state, "fresh", "取り直した値を保存した");
});

test("comm-summary: summary は record_access を送らない。/context の後の照合値で HTTP は増えない", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths, { contextMode: "summary" });
  const s = memoryStub({ keys: KEYS });
  const r = await flow(comm(paths, cfg, s.fetch), "summary");
  assert.deepEqual(s.log(), ["GET /me", "POST /context/demo"]);
  assert.equal("record_access" in (s.requests[1].body as object), false);
  assert.deepEqual(r.b2, r.b1);
  assert.equal(r.res?.kind, "ok");
});

test("comm-anonymous: 鍵なしは /health の auth_required:false で匿名。auth_required:true なら本人不明で POST 0 回", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths, { apiKey: null, keyFingerprint: "none" });
  const s = memoryStub({ authRequired: false });
  const r = await flow(comm(paths, cfg, s.fetch), "index");
  assert.deepEqual(s.log(), ["GET /health", "POST /context/demo"]);
  assert.equal(typeof r.b1 === "object" && r.b1.principal, "anonymous");
  assert.deepEqual(r.b2, r.b1);

  const p2 = mkPaths();
  const c2 = cfgOf(p2, { apiKey: null, keyFingerprint: "none" });
  const s2 = memoryStub({ authRequired: true });
  const r2 = await flow(comm(p2, c2, s2.fetch), "index");
  assert.equal(r2.b1, "unknown");
  assert.deepEqual(s2.log(), ["GET /health"]);
});

test("headers-post-get: 鍵ありは X-API-Key だけ（X-Team-Id なし・鍵はほかのヘッダーと URL に無い）。鍵なしは X-API-Key なし", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths, { contextMode: "summary" });
  const s = memoryStub({ keys: KEYS, on: (q) => (q.method === "POST" && q.path === "/context/demo" ? json({}, 405) : undefined) });
  const r = await flow(comm(paths, cfg, s.fetch), "summary");
  assert.deepEqual(s.log(), ["GET /me", "POST /context/demo", "GET /context/demo"]);
  assert.equal(r.res?.kind, "ok");
  for (const q of s.requests) {
    assert.equal(q.headers["x-api-key"], KEY, `${q.method} ${q.path}`);
    assert.equal("x-team-id" in q.headers, false);
    assert.ok(!q.url.includes(KEY), "URL に鍵が無い");
    for (const [k, v] of Object.entries(q.headers)) if (k !== "x-api-key") assert.ok(!v.includes(KEY), `${k} に鍵が無い`);
    const allowed = q.method === "POST" ? ["accept", "content-type", "x-api-key"] : ["accept", "x-api-key"];
    for (const k of Object.keys(q.headers)) assert.ok(allowed.includes(k), `${q.method} ${q.path} の ${k}`);
  }

  const p2 = mkPaths();
  const c2 = cfgOf(p2, { apiKey: null, keyFingerprint: "none", contextMode: "summary" });
  const s2 = memoryStub({ on: (q) => (q.method === "POST" && q.path === "/context/demo" ? json({}, 405) : undefined) });
  await flow(comm(p2, c2, s2.fetch), "summary");
  assert.deepEqual(s2.log(), ["GET /health", "POST /context/demo", "GET /context/demo"]);
  for (const q of s2.requests) {
    assert.equal("x-api-key" in q.headers, false);
    assert.equal("x-team-id" in q.headers, false);
  }
});

test("comm-binding-gen-changed: 通信の間に無効化され同じ本人を取り直されても、2 回目の照合値は unknown（開始時の世代と違う）", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  await seed(store, cfg, T0);
  const s = memoryStub({ keys: KEYS });
  const k = comm(paths, cfg, s.fetch, { now: T0 + 1, store });
  assert.equal(typeof (await k.binding()), "object");
  // 別のプロセス: 401 で無効化し、同じ本人・所属を取り直して新しい世代で保存する
  const other = identityStore(paths, cfg);
  assert.equal(await other.revoke(), "revoked");
  const again = await resolveIdentity(other, cfg, ro(memoryStub({ keys: KEYS }).fetch, T0 + 1));
  assert.equal(again.kind === "ok" && again.identity.teamId, "t1");
  assert.equal(store.read(T0 + 1).state, "fresh", "キャッシュは同じ本人で新しい");
  assert.equal(await k.binding(), "unknown", "世代が違うので古い処理を打ち切る");
});

// ---- 本人のキャッシュ ----

test("identity-ttl: 取得から 299,999 ms は使い、300,000 ms で取り直す", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  await seed(store, cfg, T0);
  assert.equal(store.read(T0 + IDENTITY_TTL_MS - 1).state, "fresh");
  assert.equal(store.read(T0 + IDENTITY_TTL_MS).state, "expired");
  const s = memoryStub({ keys: KEYS });
  const a = await resolveIdentity(store, cfg, ro(s.fetch, T0 + IDENTITY_TTL_MS - 1));
  assert.deepEqual([a.kind, a.kind === "ok" && a.fetched], ["ok", false]);
  assert.equal(s.requests.length, 0);
  const b = await resolveIdentity(store, cfg, ro(s.fetch, T0 + IDENTITY_TTL_MS));
  assert.deepEqual([b.kind, b.kind === "ok" && b.fetched], ["ok", true]);
  assert.deepEqual(s.log(), ["GET /me"]);
});

test("identity-cache-states: 壊れた JSON・形違い・未来の取得時刻は invalid、無効化の後は revoked。どれも値を返さず 1 回だけ取り直して上書きする", async () => {
  const cases: [string, (paths: StatePaths, cfg: HookConfig, store: IdentityStore) => Promise<void>, string][] = [
    ["切れた JSON", async (p, c) => { const f = cacheFiles(p, c).body; writeFileSync(f, readFileSync(f, "utf8").slice(0, 20)); }, "invalid"],
    ["形が違う", async (p, c) => {
      const f = cacheFiles(p, c).body;
      const j = JSON.parse(readFileSync(f, "utf8"));
      j.identity.principal = 3;
      writeFileSync(f, JSON.stringify(j));
    }, "invalid"],
    ["取得時刻が未来", async (p, c) => {
      const f = cacheFiles(p, c).body;
      const j = JSON.parse(readFileSync(f, "utf8"));
      j.fetchedAt = T0 + 10_000;
      writeFileSync(f, JSON.stringify(j));
    }, "invalid"],
    ["無効化の後", async (_p, _c, store) => { assert.equal(await store.revoke(), "revoked"); }, "revoked"],
  ];
  for (const [name, breakIt, want] of cases) {
    const paths = mkPaths();
    const cfg = cfgOf(paths);
    const store = identityStore(paths, cfg);
    await seed(store, cfg, T0);
    await breakIt(paths, cfg, store);
    const r = store.read(T0 + 1000);
    assert.equal(r.state, want, name);
    assert.equal(r.identity, null, `${name}: 値を返さない`);
    const s = memoryStub({ keys: KEYS });
    const a = await resolveIdentity(store, cfg, ro(s.fetch, T0 + 1000));
    assert.equal(a.kind, "ok", name);
    const b = await resolveIdentity(store, cfg, ro(s.fetch, T0 + 1001));
    assert.equal(b.kind, "ok", name);
    assert.deepEqual(s.log(), ["GET /me"], `${name}: 1 回だけ取り直す`);
    assert.equal(store.read(T0 + 1001).state, "fresh", `${name}: 上書きした`);
  }
});

test("identity-no-resurrect: /me の間に無効化されたら保存も採用もしない。キャッシュの鍵を持たれている間の save も rejected（50 ms で諦める）", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  await seed(store, cfg, T0);
  const gate = deferred();
  const s = memoryStub({ keys: KEYS, on: (q) => (q.path === "/me" ? { kind: "gate", wait: gate.promise } : undefined) });
  const p = resolveIdentity(store, cfg, ro(s.fetch, T0 + IDENTITY_TTL_MS));
  await until(() => s.requests.length === 1);
  // /context の 401 と同じ無効化（context の 401 の経路は auth-401-403 で確かめる）
  assert.equal(await store.revoke(), "revoked");
  gate.resolve();
  assert.deepEqual(await p, { kind: "unknown", reason: "conflict" });
  assert.equal(store.read(T0 + IDENTITY_TTL_MS).state, "revoked", "古い値は復活しない");

  // 鍵を持たれている間の save
  const r = store.read(T0 + IDENTITY_TTL_MS);
  const release = holdCacheLock(paths, cfg);
  try {
    const t = Date.now();
    assert.equal(await store.save(U1, T0 + IDENTITY_TTL_MS, { gen: store.genNow()!, ver: r.stamp.ver }), "rejected");
    const spent = Date.now() - t;
    assert.ok(spent >= 40 && spent < 1000, `50 ms で諦める（${spent} ms）`);
  } finally { release(); }
  assert.equal(store.read(T0 + IDENTITY_TTL_MS).state, "revoked");
});

test("revoke-while-locked: 鍵を持たれていても無効化は効き、本体は残る。遅い /me は rejected", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  await seed(store, cfg, T0);
  const gate = deferred();
  const s = memoryStub({ keys: KEYS, on: (q) => (q.path === "/me" ? { kind: "gate", wait: gate.promise } : undefined) });
  const slow = resolveIdentity(store, cfg, ro(s.fetch, T0 + 10, { force: true }));
  await until(() => s.requests.length === 1);
  const release = holdCacheLock(paths, cfg);
  let released = false;
  try {
    const t = Date.now();
    assert.equal(await store.revoke(), "revoked");
    assert.ok(Date.now() - t < 1000);
    assert.ok(existsSync(cacheFiles(paths, cfg).body), "本体は残る");
    const other = identityStore(paths, cfg); // 別のプロセスと同じく、ファイルから読む
    const r = other.read(T0 + 20);
    assert.equal(r.state, "revoked");
    assert.equal(r.identity, null, "Stop が使える値（fresh・expired）を返さない");
    release();
    released = true;
    gate.resolve();
    assert.deepEqual(await slow, { kind: "unknown", reason: "conflict" });
    assert.equal(other.read(T0 + 20).state, "revoked", "古い値は保存されない");
  } finally { if (!released) release(); }
});

test("me-two-success-reversed: 同じ世代から始めた /me A・B で B が先に保存したら A は rejected。A も同じ所属なら same で使う", async () => {
  for (const aTeam of ["t1", "t2"]) {
    const paths = mkPaths();
    const cfg = cfgOf(paths);
    const store = identityStore(paths, cfg);
    const ga = deferred();
    const gb = deferred();
    let n = 0;
    const s = memoryStub({
      keys: KEYS,
      on: (q) => {
        if (q.path !== "/me") return undefined;
        n++;
        const team = n === 1 ? aTeam : "t2";
        return { kind: "gate", wait: n === 1 ? ga.promise : gb.promise, then: () => json({ user_id: "u1", team_id: team, is_shared_admin_key: false }) };
      },
    });
    const a = resolveIdentity(store, cfg, ro(s.fetch, T0));
    await until(() => s.requests.length === 1);
    const b = resolveIdentity(store, cfg, ro(s.fetch, T0));
    await until(() => s.requests.length === 2);
    gb.resolve();
    const rb = await b;
    assert.equal(rb.kind === "ok" && rb.identity.teamId, "t2");
    ga.resolve();
    const ra = await a;
    if (aTeam === "t1") {
      assert.deepEqual(ra, { kind: "unknown", reason: "conflict" }, "A の t1 は使わない");
    } else {
      assert.equal(ra.kind === "ok" && ra.identity.teamId, "t2", "同じ本人・所属なら same で使う");
    }
    assert.equal(store.read(T0).identity?.teamId, "t2", "キャッシュは t2");
  }
});

test("revoke-during-lock-wait: save が鍵を待つ間に無効化されたら、鍵を取った後に書かない", async () => {
  for (const doRevoke of [true, false]) {
    const paths = mkPaths();
    const cfg = cfgOf(paths);
    const store = identityStore(paths, cfg);
    const gen = (await store.establishGen())!;
    const stamp: CacheStamp = { gen, ver: null };
    const release = holdCacheLock(paths, cfg);
    const p = store.save(U1, T0, stamp);
    await sleep(5);
    if (doRevoke) assert.equal(await store.revoke(), "revoked");
    release();
    const r = await p;
    if (doRevoke) {
      assert.equal(r, "rejected");
      assert.equal(existsSync(cacheFiles(paths, cfg).body), false, "書かない");
    } else {
      assert.equal(r, "saved", "対照: 無効化が無ければ鍵を取った後に書く");
    }
  }
});

test("revoke-slow-me-no-body: 本体の無い世代 g0 で始めた遅い /me は、別の成功の後に世代のファイルが消えると rejected", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg, { faults: { failGenReplace: true } });
  const gate = deferred();
  let n = 0;
  const s = memoryStub({ keys: KEYS, on: (q) => (q.path === "/me" && ++n === 1 ? { kind: "gate", wait: gate.promise } : undefined) });
  const a = resolveIdentity(store, cfg, ro(s.fetch, T0));
  await until(() => s.requests.length === 1);
  const b = await resolveIdentity(store, cfg, ro(s.fetch, T0));
  assert.equal(b.kind, "ok", "別の成功が本体を書く");
  assert.ok(existsSync(cacheFiles(paths, cfg).body));
  // 401: 世代の置換は失敗し、世代のファイルの削除で失効させる
  assert.equal(await store.revoke(), "revoked");
  assert.equal(existsSync(cacheFiles(paths, cfg).gen), false);
  gate.resolve();
  assert.deepEqual(await a, { kind: "unknown", reason: "conflict" });
  const r = store.read(T0 + 1);
  assert.equal(r.state, "revoked", "次の Stop は使える本人を得ない");
  assert.equal(r.identity, null);
});

test("revoke-cache-dir-unwritable: cache/ だけが書けなくても世代の置換で無効化が効く", { skip: ROOT_SKIP }, async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  await seed(store, cfg, T0);
  const gate = deferred();
  const s = memoryStub({ keys: KEYS, on: (q) => (q.path === "/me" ? { kind: "gate", wait: gate.promise } : undefined) });
  const old = resolveIdentity(store, cfg, ro(s.fetch, T0 + 10, { force: true }));
  await until(() => s.requests.length === 1);
  chmodSync(join(paths.root, "cache"), 0o500);
  try {
    assert.equal(await store.revoke(), "revoked");
    assert.ok(existsSync(cacheFiles(paths, cfg).body), "本体は残る");
    assert.equal(identityStore(paths, cfg).read(T0 + 20).state, "revoked", "別のプロセスの read");
    gate.resolve();
    assert.deepEqual(await old, { kind: "unknown", reason: "conflict" });
    assert.equal(identityStore(paths, cfg).read(T0 + 20).identity, null, "次の Stop は使える本人を得ない");
  } finally { chmodSync(join(paths.root, "cache"), 0o700); }
});

test("revoke-nothing-writable: v1/ も書けなければ failed。その呼び出しは中止し、診断 REVOKE_FAILED・後の通信 0 回", { skip: ROOT_SKIP }, async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  await seed(store, cfg, T0);
  const diags: unknown[] = [];
  const s = memoryStub({ keys: KEYS, on: (q) => (q.method === "POST" ? json({ detail: "BODY-SECRET" }, 401) : undefined) });
  const p = comm(paths, cfg, s.fetch, { now: T0 + 10, store, diags });
  assert.equal(typeof (await p.binding()), "object");
  chmodSync(join(paths.root, "cache"), 0o500);
  chmodSync(paths.root, 0o500);
  try {
    assert.equal(await identityStore(paths, cfg).revoke(), "failed", "置換も削除もできない");
    const res = await p.context("index", "q");
    assert.deepEqual(res, { kind: "http", status: 401 });
    assert.equal(p.state.aborted, true);
    assert.deepEqual(diags, [{ op: "context", reason: "REVOKE_FAILED", count: 1 }]);
    const n = s.requests.length;
    assert.equal(await p.binding(), "unknown");
    assert.deepEqual(await p.context("index", "q"), { kind: "unreachable" });
    assert.deepEqual(await p.compatGet("q"), { kind: "unreachable" });
    assert.equal(s.requests.length, n, "後の通信 0 回");
  } finally {
    chmodSync(paths.root, 0o700);
    chmodSync(join(paths.root, "cache"), 0o700);
  }
});

test("revoke-body-deletable-only: 世代の置換も削除もできず cache/ だけが書けるとき、本体を消せても failed。本体は残り、世代は変わらない", { skip: ROOT_SKIP }, async () => {
  // 本体の削除は無効化の成功に数えない（決めること 4。Task 15 の変異の確認で生き残った変異を落とす）
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  await seed(store, cfg, T0);
  const g0 = store.genNow();
  chmodSync(paths.root, 0o500);
  try {
    assert.equal(await identityStore(paths, cfg).revoke(), "failed", "置換も削除もできない");
  } finally {
    chmodSync(paths.root, 0o700);
  }
  assert.ok(existsSync(cacheFiles(paths, cfg).body), "本体を消さない");
  assert.equal(store.genNow(), g0);
});

test("gen-file-init-race: 世代のファイルが無いときの同時の確立は、一方が作り他方はその値を使う（上書きしない）", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const b = identityStore(paths, cfg);
  let bGen: string | null = null;
  const a = identityStore(paths, cfg, { faults: { beforeGenLink: () => { void b.establishGen().then((g) => { bGen = g; }); } } });
  // beforeGenLink の中で b が先に作る（b の establishGen は同期で link まで進む）
  const aGen = await a.establishGen();
  await until(() => bGen !== null);
  assert.equal(aGen, bGen);
  assert.equal(JSON.parse(readFileSync(cacheFiles(paths, cfg).gen, "utf8")).gen, bGen, "先に作った値が残る");
  const tmps = readdirSync(paths.root).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(tmps, [], "一時ファイルを残さない");
});

test("gen-file-missing: 世代のファイルが欠けている・壊れている・読めなければ本体は revoked。確立し直してから /me", async (t) => {
  const kinds: ("missing" | "corrupt" | "unreadable")[] = IS_ROOT ? ["missing", "corrupt"] : ["missing", "corrupt", "unreadable"];
  if (IS_ROOT) t.diagnostic("root なので読めない（0000）の場合は省く");
  for (const kind of kinds) {
    const paths = mkPaths();
    const cfg = cfgOf(paths);
    const store = identityStore(paths, cfg);
    await seed(store, cfg, T0);
    const f = cacheFiles(paths, cfg);
    const before = JSON.parse(readFileSync(f.gen, "utf8")).gen;
    if (kind === "missing") unlinkSync(f.gen);
    if (kind === "corrupt") writeFileSync(f.gen, "{");
    if (kind === "unreadable") chmodSync(f.gen, 0o000);
    assert.equal(store.genNow(), null, kind);
    assert.equal(store.read(T0 + 1).state, "revoked", kind);
    const s = memoryStub({ keys: KEYS });
    const r = await resolveIdentity(store, cfg, ro(s.fetch, T0 + 1));
    assert.equal(r.kind, "ok", kind);
    assert.deepEqual(s.log(), ["GET /me"]);
    const now = store.genNow();
    assert.ok(now !== null && now !== before, `${kind}: 新しい一意の世代`);
    assert.equal(r.kind === "ok" && r.gen, now);
    assert.equal(store.read(T0 + 2).state, "fresh");
  }
});

test("save-same-gen-only: 同じ世代で同じ本人・所属が先に保存されていれば same、世代が変わった後は同じ値でも rejected", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  const gen = (await store.establishGen())!;
  const stamp: CacheStamp = { gen, ver: store.read(T0).stamp.ver };
  assert.equal(await store.save(U1, T0, stamp), "saved");
  assert.equal(await store.save(U1, T0, stamp), "same");
  assert.equal(await store.save({ ...U1, teamId: "t9" }, T0, stamp), "rejected", "所属が違えば rejected");
  assert.equal(await store.revoke(), "revoked");
  assert.equal(await store.save(U1, T0, stamp), "rejected");
  assert.equal(await store.save(U1, T0, { gen, ver: store.read(T0).stamp.ver }), "rejected", "版が同じでも世代が違えば rejected");
});

test("cleanup-keeps-new-body: 遅れた掃除は今の世代の本体を消さず、古い世代の本体だけを消す", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  await seed(store, cfg, T0);
  assert.equal(await store.revoke(), "revoked");
  await seed(store, cfg, T0 + 5);
  await store.sweepStaleBody();
  assert.equal(store.read(T0 + 6).state, "fresh", "今の世代の本体は残す");
  assert.equal(await store.revoke(), "revoked");
  assert.ok(existsSync(cacheFiles(paths, cfg).body));
  await store.sweepStaleBody();
  assert.equal(existsSync(cacheFiles(paths, cfg).body), false, "古い世代の本体は消す");
  assert.ok(existsSync(cacheFiles(paths, cfg).gen), "世代のファイルは消さない");
});

test("cache-await: save・revoke は Promise を返し、待った後の read は新しい値を返す", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  const gen = (await store.establishGen())!;
  const release = holdCacheLock(paths, cfg);
  const saving: Promise<"saved" | "same" | "rejected"> = store.save(U1, T0, { gen, ver: null });
  assert.ok(saving instanceof Promise);
  setTimeout(release, 15);
  assert.equal(await saving, "saved");
  assert.equal(store.read(T0).identity?.principal, "user:u1");
  const revoking: Promise<"revoked" | "failed"> = store.revoke();
  assert.ok(revoking instanceof Promise);
  assert.equal(await revoking, "revoked");
  assert.equal(store.read(T0).state, "revoked");
});

test("identity-temp-files: 書き込みの失敗の後に自分の一時ファイルを残さず、他の書き手の一時ファイルと世代のファイルは消さない", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  const gen = (await store.establishGen())!;
  const f = cacheFiles(paths, cfg);
  mkdirSync(join(paths.root, "cache"), { recursive: true });
  const foreign = join(paths.root, "cache", `.${f.body.split("/").pop()}.99999.deadbeef.tmp`);
  writeFileSync(foreign, "x");
  // 本体のパスをディレクトリにして置換を失敗させる
  mkdirSync(f.body);
  assert.equal(await store.save(U1, T0, { gen, ver: null }), "rejected");
  const left = readdirSync(join(paths.root, "cache")).sort();
  assert.deepEqual(left, [f.body.split("/").pop(), foreign.split("/").pop()].sort(), "自分の一時ファイルは残らない");
  assert.ok(existsSync(f.gen), "世代のファイルは消さない");
  rmSync(f.body, { recursive: true });
  assert.equal(await store.save(U1, T0, { gen, ver: null }), "saved");
  assert.ok(existsSync(foreign), "他の書き手の一時ファイルは消さない");
});

test("identity-me-404: 鍵あり・/me が 404 なら unsupported。/health も鍵なしの要求も送らない", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const s = memoryStub({ keys: KEYS, version: "old" });
  const r = await resolveIdentity(identityStore(paths, cfg), cfg, ro(s.fetch, T0));
  assert.deepEqual(r, { kind: "unknown", reason: "unsupported" });
  assert.deepEqual(s.log(), ["GET /me"]);
  assert.equal(s.requests[0].headers["x-api-key"], KEY);
});

test("offline-ttl: 接続の確立の失敗の後 29,999 ms は通信 0 回、30,000 ms で試す。成功で消す。遅いだけ・500 は残さない", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  const fail = memoryStub({ keys: KEYS, on: () => ({ kind: "connect-fail" }) });
  assert.deepEqual(await resolveIdentity(store, cfg, ro(fail.fetch, T0)), { kind: "unknown", reason: "unreachable" });
  assert.ok(existsSync(cacheFiles(paths, cfg).offline));
  const s = memoryStub({ keys: KEYS });
  assert.deepEqual(await resolveIdentity(store, cfg, ro(s.fetch, T0 + OFFLINE_TTL_MS - 1)), { kind: "unknown", reason: "offline" });
  assert.equal(s.requests.length, 0);
  // 明示の操作（ターン付き CLI）は記録を読まない
  const ex = await resolveIdentity(store, cfg, ro(s.fetch, T0 + OFFLINE_TTL_MS - 1, { ignoreOffline: true }));
  assert.equal(ex.kind, "ok");
  assert.equal(existsSync(cacheFiles(paths, cfg).offline), false, "成功で消す");
  // 期限ちょうどで試す
  const p2 = mkPaths();
  const c2 = cfgOf(p2);
  const st2 = identityStore(p2, c2);
  await resolveIdentity(st2, c2, ro(fail.fetch, T0));
  const s2 = memoryStub({ keys: KEYS });
  assert.equal((await resolveIdentity(st2, c2, ro(s2.fetch, T0 + OFFLINE_TTL_MS))).kind, "ok");
  assert.deepEqual(s2.log(), ["GET /me"]);
  // 新しい本人のキャッシュがあっても、記録の間は /context も送らない
  const p4 = mkPaths();
  const c4 = cfgOf(p4);
  const st4 = identityStore(p4, c4);
  await seed(st4, c4, T0);
  st4.markOffline(T0);
  const s4 = memoryStub({ keys: KEYS });
  const f4 = await flow(comm(p4, c4, s4.fetch, { now: T0 + OFFLINE_TTL_MS - 1, store: st4 }), "index");
  assert.deepEqual(f4.res, { kind: "unreachable" });
  assert.equal(s4.requests.length, 0, "自動の通信 0 回");
  const f5 = await flow(comm(p4, c4, s4.fetch, { now: T0 + OFFLINE_TTL_MS, store: st4 }), "index");
  assert.equal(f5.res?.kind, "ok");
  assert.deepEqual(s4.log(), ["POST /context/demo"]);
  // 遅いだけ・500 は残さない
  for (const on of [() => ({ kind: "hang" as const }), () => json({}, 500)]) {
    const p3 = mkPaths();
    const c3 = cfgOf(p3);
    const s3 = memoryStub({ keys: KEYS, on });
    const r = await resolveIdentity(identityStore(p3, c3), c3, ro(s3.fetch, T0, { deadline: Date.now() + 80 }));
    assert.equal(r.kind, "unknown");
    assert.equal(existsSync(cacheFiles(p3, c3).offline), false);
  }
});

test("offline-shared-across-projects: 接続の失敗は同じ接続先と鍵のほかのプロジェクトでも 30 秒止める。本人のキャッシュは別", async () => {
  const paths = mkPaths();
  const demo = cfgOf(paths);
  const other = cfgOf(paths, { projectId: "other" });
  const fail = memoryStub({ keys: KEYS, on: () => ({ kind: "connect-fail" }) });
  await resolveIdentity(identityStore(paths, demo), demo, ro(fail.fetch, T0));
  const s = memoryStub({ keys: KEYS });
  const st = identityStore(paths, other);
  assert.equal(st.offline(T0 + 1), true);
  assert.deepEqual(await resolveIdentity(st, other, ro(s.fetch, T0 + 1)), { kind: "unknown", reason: "offline" });
  assert.equal(s.requests.length, 0);
  assert.equal(cacheFiles(paths, demo).offline, cacheFiles(paths, other).offline);
  assert.notEqual(cacheFiles(paths, demo).body, cacheFiles(paths, other).body);
  assert.equal(identityStore(paths, cfgOf(paths, { keyFingerprint: "fp2" })).offline(T0 + 1), false, "鍵が違えば別");
});

test("auth-401-403: /me・/context・互換 GET の 401 / 403 でキャッシュを revoked にし、以後の要求 0 回。本文を返さない", async () => {
  for (const status of [401, 403] as const) {
    // /me
    const paths = mkPaths();
    const cfg = cfgOf(paths);
    const store = identityStore(paths, cfg);
    await seed(store, cfg, T0);
    const s = memoryStub({ keys: KEYS, on: () => json({ detail: "BODY-SECRET" }, status) });
    const r = await resolveIdentity(store, cfg, ro(s.fetch, T0 + IDENTITY_TTL_MS));
    assert.deepEqual(r, { kind: "auth", status }, "401 と 403 を丸めない");
    assert.equal(store.read(T0 + IDENTITY_TTL_MS).state, "revoked");
    // revokeOnAuth:false（ターン付き CLI。turnops が 1 回無効にする）は無効にしない
    const p0 = mkPaths();
    const c0 = cfgOf(p0);
    const st0 = identityStore(p0, c0);
    await seed(st0, c0, T0);
    const g0 = st0.genNow();
    assert.deepEqual(await resolveIdentity(st0, c0, ro(s.fetch, T0 + 1, { force: true, revokeOnAuth: false })), { kind: "auth", status });
    assert.equal(st0.genNow(), g0, "ここでは世代を進めない");
    // comm の /me
    const p1 = mkPaths();
    const c1 = cfgOf(p1);
    const s1 = memoryStub({ keys: KEYS, on: () => json({ detail: "BODY-SECRET" }, status) });
    const k1 = comm(p1, c1, s1.fetch);
    assert.equal(await k1.binding(), "denied");
    assert.deepEqual(await k1.context("index", "q"), { kind: "unreachable" });
    assert.deepEqual(s1.log(), ["GET /me"]);
    // /context
    for (const mode of ["index", "summary"] as const) {
      const p2 = mkPaths();
      const c2 = cfgOf(p2);
      const st2 = identityStore(p2, c2);
      await seed(st2, c2, T0);
      const s2 = memoryStub({ keys: KEYS, on: (q) => (q.method === "POST" ? json({ detail: "BODY-SECRET" }, status) : undefined) });
      const k2 = comm(p2, c2, s2.fetch, { now: T0 + 1, store: st2 });
      const f = await flow(k2, mode);
      assert.deepEqual(f.res, { kind: "http", status });
      assert.ok(!JSON.stringify(f.res).includes("BODY-SECRET"));
      assert.equal(st2.read(T0 + 1).state, "revoked", `${mode} の /context`);
      assert.deepEqual(s2.log(), ["POST /context/demo"], "以後の要求 0 回（/health・互換 GET も無い）");
      assert.notEqual(typeof f.b2, "object", "後の照合値は使えない");
    }
    // 互換 GET
    const p3 = mkPaths();
    const c3 = cfgOf(p3, { contextMode: "summary" });
    const st3 = identityStore(p3, c3);
    await seed(st3, c3, T0);
    const s3 = memoryStub({
      keys: KEYS,
      on: (q) => (q.method === "POST" ? json({}, 405) : q.method === "GET" && q.path === "/context/demo" ? json({ detail: "BODY-SECRET" }, status) : undefined),
    });
    const k3 = comm(p3, c3, s3.fetch, { now: T0 + 1, store: st3 });
    const f3 = await flow(k3, "summary");
    assert.deepEqual(f3.res, { kind: "http", status });
    assert.equal(st3.read(T0 + 1).state, "revoked", "互換 GET");
    assert.deepEqual(s3.log(), ["POST /context/demo", "GET /context/demo"]);
    assert.deepEqual(await k3.context("summary", "q"), { kind: "unreachable" });
    assert.equal(s3.requests.length, 2);
  }
});

// ---- /context と互換 GET ----

test("index-405-then-post: index の 405 では互換 GET を送らず、次の発言はまた POST する", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  await seed(store, cfg, T0);
  const s = memoryStub({ keys: KEYS, on: (q) => (q.method === "POST" ? json({}, 405) : undefined) });
  const k = comm(paths, cfg, s.fetch, { now: T0 + 1, store });
  const f = await flow(k, "index");
  assert.deepEqual(f.res, { kind: "http", status: 405 });
  assert.deepEqual(await k.compatGet("q"), { kind: "unreachable" }, "index の後は差し替え口も送らない");
  await flow(comm(paths, cfg, s.fetch, { now: T0 + 2, store }), "index");
  assert.deepEqual(s.log(), ["POST /context/demo", "POST /context/demo"]);
});

test("summary-405-compat: summary の 405 だけ同じ検索語で GET 1 回。404・401・403・500・時間切れの後は 0 回", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths, { contextMode: "summary" });
  const store = identityStore(paths, cfg);
  await seed(store, cfg, T0);
  const s = memoryStub({ keys: KEYS, todos: TODOS, on: (q) => (q.method === "POST" ? json({}, 405) : undefined) });
  const f = await flow(comm(paths, cfg, s.fetch, { now: T0 + 1, store }), "summary", "[MASKED:test] 検索");
  assert.deepEqual(s.log(), ["POST /context/demo", "GET /context/demo"]);
  assert.equal(new URL(s.requests[1].url).searchParams.get("query"), "[MASKED:test] 検索");
  assert.equal(f.res?.kind, "ok");
  const others: [string, () => Response | { kind: "hang" }][] = [
    ["404", () => json({}, 404)], ["401", () => json({}, 401)], ["403", () => json({}, 403)], ["500", () => json({}, 500)],
    ["時間切れ", () => ({ kind: "hang" })],
  ];
  for (const [name, resp] of others) {
    const p2 = mkPaths();
    const c2 = cfgOf(p2, { contextMode: "summary" });
    const st2 = identityStore(p2, c2);
    await seed(st2, c2, T0);
    const s2 = memoryStub({ keys: KEYS, on: (q) => (q.method === "POST" ? resp() : undefined) });
    const k2 = comm(p2, c2, s2.fetch, { now: T0 + 1, store: st2, deadline: Date.now() + 800 });
    await k2.binding();
    await k2.context("summary", "q");
    await k2.compatGet("q");
    assert.deepEqual(s2.log(), ["POST /context/demo"], `${name} の後の GET は 0 回`);
  }
});

test("compat-url-limit: 全項目込みの URL が 2,047 / 2,048 / 2,049 バイトなら GET 1 / 1 / 0 回。session_id があり owner が無い", async () => {
  const base = "日本語 a&b=c#d%e+f ";
  const exclude = ["m1", "m2"];
  const urlFor = (n: number) => compatUrl(URL_, "demo", { query: base + "x".repeat(n), maxTokens: 2000, sessionId: "s1", exclude });
  // 長さを求める（URL を作る関数の外で、同じ規則でエンコードした長さ）
  const enc = (n: number) => `${URL_}/context/demo?query=${encodeURIComponent(base + "x".repeat(n))}&max_tokens=2000&session_id=s1&exclude_ids=${encodeURIComponent("m1,m2")}`;
  const n0 = COMPAT_URL_MAX_BYTES - Buffer.byteLength(enc(0), "utf8");
  for (const [delta, sent] of [[-1, true], [0, true], [1, false]] as const) {
    const n = n0 + delta;
    assert.equal(Buffer.byteLength(enc(n), "utf8"), COMPAT_URL_MAX_BYTES + delta);
    const u = urlFor(n);
    assert.equal(u !== null, sent, `${COMPAT_URL_MAX_BYTES + delta} バイト`);
    if (u !== null) {
      assert.equal(u, enc(n));
      const sp = new URL(u).searchParams;
      assert.equal(sp.get("query"), base + "x".repeat(n));
      assert.equal(sp.get("session_id"), "s1");
      assert.equal(sp.get("max_tokens"), "2000");
      assert.equal(sp.get("exclude_ids"), "m1,m2");
      assert.equal(sp.has("owner"), false);
    }
    // 通信でも同じ
    const paths = mkPaths();
    const cfg = cfgOf(paths, { contextMode: "summary" });
    const store = identityStore(paths, cfg);
    await seed(store, cfg, T0);
    const s = memoryStub({ keys: KEYS, on: (q) => (q.method === "POST" ? json({}, 405) : undefined) });
    const k = comm(paths, cfg, s.fetch, { now: T0 + 1, store, git: "dev@example.invalid" });
    await k.binding();
    await k.context("summary", base + "x".repeat(n), exclude);
    await k.compatGet(base + "x".repeat(n), exclude);
    assert.equal(s.requests.filter((q) => q.method === "GET").length, sent ? 1 : 0);
  }
});

test("compat-old-shape: 互換 GET の旧版の形は my_todos を空・headline と review_flag を null で補う。型違い・POST の同じ形は invalid", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths, { apiKey: null, keyFingerprint: "none", contextMode: "summary" });
  const s = memoryStub({
    version: "old", todos: TODOS,
    layers: { project_decisions: [{ id: "m1", content: "決定", headline: "h", review_flag: "needs_review" }] },
  });
  const f = await flow(comm(paths, cfg, s.fetch, { git: "dev@example.invalid" }), "summary");
  assert.deepEqual(s.log(), ["GET /health", "POST /context/demo", "GET /context/demo"]);
  assert.deepEqual(f.res, { kind: "ok", todos: [], reviewIds: [], memories: [{ id: "m1", content: "決定", headline: null, review_flag: null }] });
  const old = { global_knowledge: [], team_knowledge: [], project_decisions: [{ id: "m1", content: "c" }], project_recent: [], total_tokens: 1 };
  assert.equal(parseContext(old, { compat: true }).kind, "ok");
  assert.deepEqual(parseContext(old, { compat: false }), { kind: "invalid" }, "POST の 200 は省略を許さない");
  const badHeadline = { ...old, project_decisions: [{ id: "m1", content: "c", headline: 3 }] };
  assert.deepEqual(parseContext(badHeadline, { compat: true }), { kind: "invalid" });
  const badTodos = { ...old, my_todos: "x" };
  assert.deepEqual(parseContext(badTodos, { compat: true }), { kind: "invalid" }, "あれば型を見る");
  // POST が同じ旧版の形を 200 で返したら invalid
  const p2 = mkPaths();
  const c2 = cfgOf(p2, { apiKey: null, keyFingerprint: "none", contextMode: "summary" });
  const s2 = memoryStub({ on: (q) => (q.method === "POST" ? json(old) : undefined) });
  const f2 = await flow(comm(p2, c2, s2.fetch), "summary");
  assert.deepEqual(f2.res, { kind: "invalid" });
  assert.deepEqual(s2.log(), ["GET /health", "POST /context/demo"]);
});

test("query-cut: マスク後の 20,001 コードポイントのうち先頭 20,000 を送る（サロゲートを分けない）", () => {
  const q = "a".repeat(19_999) + "𠮷" + "b";
  const body = contextBody({ query: q, maxTokens: 2000, sessionId: "s1", owner: null, injected: [], mode: "index" });
  assert.equal(body.query, "a".repeat(19_999) + "𠮷");
  assert.equal(Array.from(body.query as string).length, 20_000);
  const exact = "c".repeat(20_000);
  assert.equal(contextBody({ query: exact, maxTokens: 1, sessionId: "s1", owner: null, injected: [], mode: "summary" }).query, exact);
  const u = compatUrl(URL_, "demo", { query: "あ".repeat(20_001), maxTokens: 1, sessionId: "s1", exclude: [] });
  assert.equal(u, null, "長すぎる URL は送らない");
});

test("exclude-ids-500: injected が 501 件なら新しい方の 500 件、最古の 1 件は送らない", () => {
  const injected = Array.from({ length: 501 }, (_, i) => `m${i}`);
  const body = contextBody({ query: "q", maxTokens: 2000, sessionId: "s1", owner: null, injected, mode: "index" });
  const ex = body.exclude_ids as string[];
  assert.equal(ex.length, 500);
  assert.equal(ex.includes("m0"), false);
  assert.deepEqual(ex, injected.slice(1));
  const b500 = contextBody({ query: "q", maxTokens: 2000, sessionId: "s1", owner: null, injected: injected.slice(1), mode: "index" });
  assert.deepEqual(b500.exclude_ids, injected.slice(1), "500 件ちょうどはすべて");
});

// ---- owner ----

test("owner-by-identity: 個人の鍵は user_id（git 0 回）、匿名・共有の管理者キー・判定なしは git の email、git が null なら送らない", async () => {
  const calls = { n: 0 };
  const git = (v: string | null) => async () => { calls.n++; return v; };
  assert.equal(await ownerFor(U1, git("dev@example.invalid")), "u1");
  assert.equal(calls.n, 0);
  const anon: Identity = { principal: "anonymous", userId: null, teamId: null, sharedAdmin: null };
  const shared: Identity = { principal: "user:admin", userId: "admin", teamId: null, sharedAdmin: true };
  const unknownShared: Identity = { ...U1, sharedAdmin: null };
  const anonKey: Identity = { principal: "user:anonymous", userId: "anonymous", teamId: null, sharedAdmin: false };
  for (const i of [anon, shared, unknownShared, anonKey]) {
    assert.equal(await ownerFor(i, git("dev@example.invalid")), "dev@example.invalid", i.principal);
    assert.equal(await ownerFor(i, git(null)), null);
  }
  // 通信: git が null なら owner を送らない
  const paths = mkPaths();
  const cfg = cfgOf(paths, { apiKey: null, keyFingerprint: "none" });
  const s = memoryStub({});
  const gitCalls = { n: 0 };
  await flow(comm(paths, cfg, s.fetch, { git: null, gitCalls }), "index");
  assert.equal("owner" in (s.requests[1].body as object), false);
  assert.equal(gitCalls.n, 1);
  // 個人の鍵は git を呼ばない
  const p2 = mkPaths();
  const s2 = memoryStub({ keys: KEYS });
  const g2 = { n: 0 };
  await flow(comm(p2, cfgOf(p2), s2.fetch, { git: "dev@example.invalid", gitCalls: g2 }), "index");
  assert.equal((s2.requests[1].body as Record<string, unknown>).owner, "u1");
  assert.equal(g2.n, 0);
});

test("owner-my-todos-stub: サーバーの規則（service-now.log と同じ）で、個人の鍵は git なしでも t1、匿名・git なしは my_todos:[]", async () => {
  // service-now.log の結果: owner を省くと 0 件、個人の鍵は送った owner が別でも本人の分、共有の管理者キーと匿名は送った owner の分
  const personal = KEYS[KEY];
  const shared = KEYS["k-admin-SYNTH"];
  const table: [string, StubUser | "anonymous", string | null, string[]][] = [
    ["owner なし・個人", personal, null, []],
    ["owner なし・匿名", "anonymous", null, []],
    ["個人・別の owner", personal, "dev@example.invalid", ["t1"]],
    ["個人・本人の ID", personal, "u1", ["t1"]],
    ["共有・送った owner", shared, "dev@example.invalid", ["t2"]],
    ["匿名・送った owner", "anonymous", "dev@example.invalid", ["t2"]],
  ];
  for (const [name, user, owner, want] of table) {
    assert.deepEqual(stubMyTodos(user, owner, TODOS).map((t) => t.id), want, name);
  }
  const paths = mkPaths();
  const s = memoryStub({ keys: KEYS, todos: TODOS });
  const f = await flow(comm(paths, cfgOf(paths), s.fetch, { git: null }), "index");
  assert.deepEqual(f.res?.kind === "ok" && f.res.todos.map((t) => t.id), ["t1"]);
  const p2 = mkPaths();
  const s2 = memoryStub({ todos: TODOS });
  const f2 = await flow(comm(p2, cfgOf(p2, { apiKey: null, keyFingerprint: "none" }), s2.fetch, { git: null }), "index");
  assert.equal("owner" in (s2.requests[1].body as object), false);
  assert.deepEqual(f2.res?.kind === "ok" && f2.res.todos, []);
});

// ---- 応答の検証 ----

test("context-invalid-body: 200 でも形が違えば invalid（my_todos が文字列・層が配列でない・行に id が無い）", async () => {
  const good = { global_knowledge: [], team_knowledge: [], project_decisions: [], project_recent: [], my_todos: [], total_tokens: 0 };
  assert.equal(parseContext(good, { compat: false }).kind, "ok");
  for (const [name, bad] of [
    ["my_todos が文字列", { ...good, my_todos: "x" }],
    ["層が配列でない", { ...good, project_recent: {} }],
    ["my_todos の行に id が無い", { ...good, my_todos: [{ content: "c", review_flag: null }] }],
    ["行の content が無い", { ...good, global_knowledge: [{ id: "m", headline: null, review_flag: null }] }],
    ["review_flag が数値", { ...good, project_decisions: [{ id: "m", content: "c", headline: null, review_flag: 1 }] }],
    ["total_tokens が無い", { ...good, total_tokens: undefined }],
    ["配列", []],
    ["null", null],
  ] as [string, unknown][]) {
    assert.deepEqual(parseContext(bad, { compat: false }), { kind: "invalid" }, name);
  }
  const paths = mkPaths();
  const s = memoryStub({ keys: KEYS, on: (q) => (q.method === "POST" ? json({ ...good, my_todos: "x" }) : undefined) });
  assert.deepEqual((await flow(comm(paths, cfgOf(paths), s.fetch), "index")).res, { kind: "invalid" });
  const s2 = memoryStub({ keys: KEYS, on: (q) => (q.method === "POST" ? new Response("{", { status: 200 }) : undefined) });
  const p2 = mkPaths();
  assert.deepEqual((await flow(comm(p2, cfgOf(p2), s2.fetch), "index")).res, { kind: "invalid" }, "JSON でない");
});

test("context-review-ids: 4 層の要確認の ID を重複なく数え、my_todos の要確認は数えない", () => {
  const m1 = { id: "m1", content: "c", headline: "h", review_flag: "needs_review" };
  const m2 = { id: "m2", content: "c", headline: "h", review_flag: null };
  const m3 = { id: "m3", content: "c", headline: null, review_flag: "needs_review" };
  const r = parseContext({
    global_knowledge: [m3], team_knowledge: [], project_decisions: [m1, m2], project_recent: [m1],
    my_todos: [{ id: "t1", content: "todo", review_flag: "needs_review" }], total_tokens: 3,
  }, { compat: false });
  assert.equal(r.kind, "ok");
  if (r.kind !== "ok") return;
  assert.deepEqual([...r.reviewIds].sort(), ["m1", "m3"]);
  assert.deepEqual(r.memories.map((m) => m.id), ["m3", "m1", "m2"], "同じ ID は最初の 1 件");
  assert.deepEqual(r.todos, [{ id: "t1", content: "todo", review_flag: "needs_review" }], "todo の行には要確認を残す");
});

// ---- 送り口と /health ----

function activeCounts(): { sockets: number; timers: number } {
  const info = process.getActiveResourcesInfo();
  return { sockets: info.filter((x) => x === "TCPSocketWrap" || x === "TCPWRAP").length, timers: info.filter((x) => x === "Timeout").length };
}

test("transport-connect-vs-response: 接続が確立しない → connect、接続後に応答なし → response、リダイレクト → 失敗。ソケット・タイマーを残さない", async () => {
  const server: Server = createServer((req, res) => {
    if (req.url === "/silent") return; // 応答しない
    if (req.url === "/redirect") { res.writeHead(302, { location: "/ok" }); res.end(); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, headers: req.headers }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const before = activeCounts();
  try {
    const t = createTransport({ connectTimeoutMs: CONNECT_TIMEOUT_MS });
    const ok = await t(`${base}/ok`, { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: "{}" });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { headers: Record<string, string> }).headers.connection, "close", "keep-alive しない");

    const silent = await t(`${base}/silent`, { signal: AbortSignal.timeout(150) }).then(() => null, (e) => e);
    assert.ok(isTransportError(silent));
    assert.equal(silent.phase, "response");

    const redirect = await t(`${base}/redirect`, {}).then(() => null, (e) => e);
    assert.ok(isTransportError(redirect));
    assert.deepEqual([redirect.phase, redirect.reason], ["response", "redirect"]);

    // 接続が 1,000 ms 確立しない（確立しないソケットを差し込む）
    const never = createTransport({ connectTimeoutMs: CONNECT_TIMEOUT_MS, connect: () => { const s = new Socket(); (s as unknown as { connecting: boolean }).connecting = true; return s; } });
    const t0 = Date.now();
    const e1 = await never(`${base}/ok`, {}).then(() => null, (e) => e);
    const spent = Date.now() - t0;
    assert.ok(isTransportError(e1));
    assert.deepEqual([e1.phase, e1.reason], ["connect", "timeout"]);
    assert.ok(spent >= CONNECT_TIMEOUT_MS - 20 && spent < CONNECT_TIMEOUT_MS + 1000, `${spent} ms`);

    // 閉じたポート
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", () => r()));
    const cport = (closed.address() as { port: number }).port;
    await new Promise<void>((r) => closed.close(() => r()));
    const e2 = await t(`http://127.0.0.1:${cport}/x`, {}).then(() => null, (e) => e);
    assert.ok(isTransportError(e2));
    assert.equal(e2.phase, "connect");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
  await sleep(20);
  const after = activeCounts();
  assert.ok(after.sockets <= before.sockets, `ソケットが残らない（${JSON.stringify({ before, after })}）`);
  assert.ok(after.timers <= before.timers, `タイマーが残らない（${JSON.stringify({ before, after })}）`);
});

test("health-valid-success: 200 で auth_required が真偽値の JSON だけを到達とみなす。期限は残り時間と 500 ms の短い方", async () => {
  const mk = (r: () => Response | { kind: "hang" }) => memoryStub({ on: () => r() });
  assert.deepEqual(await health(mk(() => json({ auth_required: false })).fetch, URL_, Date.now() + 2000, Date.now), { kind: "ok", authRequired: false });
  for (const [name, r] of [
    ["壊れた本文", () => new Response("{", { status: 200 })],
    ["auth_required が無い", () => json({ status: "healthy" })],
    ["auth_required が文字列", () => json({ auth_required: "false" })],
    ["500", () => json({ auth_required: false }, 500)],
  ] as [string, () => Response][]) {
    const h = await health(mk(r).fetch, URL_, Date.now() + 2000, Date.now);
    assert.notEqual(h.kind, "ok", name);
  }
  const unreachable = memoryStub({ on: () => ({ kind: "connect-fail" }) });
  assert.deepEqual(await health(unreachable.fetch, URL_, Date.now() + 2000, Date.now), { kind: "unreachable" });
  let t = Date.now();
  assert.deepEqual(await health(mk(() => ({ kind: "hang" })).fetch, URL_, Date.now() + 200, Date.now), { kind: "slow" });
  let spent = Date.now() - t;
  assert.ok(spent >= 180 && spent < 450, `残り 200 ms なら 200 ms で打ち切る（${spent}）`);
  t = Date.now();
  await health(mk(() => ({ kind: "hang" })).fetch, URL_, Date.now() + 3000, Date.now);
  spent = Date.now() - t;
  assert.ok(spent >= 480 && spent < 900, `500 ms で打ち切る（${spent}）`);
  const none = memoryStub({});
  assert.deepEqual(await health(none.fetch, URL_, Date.now() - 1, Date.now), { kind: "slow" });
  assert.equal(none.requests.length, 0, "残り 0 なら送らない");
});

test("context-silent-vs-slow: 無応答と /context だけ遅いのを、キャッシュあり・なしで分ける", async () => {
  const silent = () => ({ kind: "hang" as const });
  const slowContext = (q: { path: string }) => (q.path.startsWith("/context/") ? { kind: "hang" as const } : undefined);
  // キャッシュあり
  for (const [name, on, reachable] of [["無応答", silent, false], ["/context だけ遅い", slowContext, true]] as const) {
    const paths = mkPaths();
    const cfg = cfgOf(paths);
    const store = identityStore(paths, cfg);
    await seed(store, cfg, T0);
    const s = memoryStub({ keys: KEYS, on });
    const k = comm(paths, cfg, s.fetch, { now: T0 + 1, store, deadline: Date.now() + 1200 });
    const f = await flow(k, "index");
    assert.deepEqual(f.res, { kind: "timeout", reachable }, `キャッシュあり・${name}`);
    assert.deepEqual(s.log(), ["POST /context/demo", "GET /health"], `${name}: /health は 1 回だけ`);
  }
  // キャッシュなし
  {
    const paths = mkPaths();
    const cfg = cfgOf(paths);
    const s = memoryStub({ keys: KEYS, on: silent });
    const f = await flow(comm(paths, cfg, s.fetch, { deadline: Date.now() + 1200 }), "index");
    assert.equal(f.b1, "unknown", "無応答: /me が応答せず本人不明");
    assert.deepEqual(s.log(), ["GET /me"], "/context 0 回");
  }
  {
    const paths = mkPaths();
    const cfg = cfgOf(paths);
    const s = memoryStub({ keys: KEYS, on: slowContext });
    const f = await flow(comm(paths, cfg, s.fetch, { deadline: Date.now() + 1200 }), "index");
    assert.deepEqual(f.res, { kind: "timeout", reachable: true }, "/me が応答したので到達");
    assert.deepEqual(s.log(), ["GET /me", "POST /context/demo"], "/health 0 回");
  }
  // 接続の確立の失敗・401 / 403 の後は /health 0 回
  for (const [name, resp] of [
    ["接続の失敗", () => ({ kind: "connect-fail" as const })], ["401", () => json({}, 401)], ["403", () => json({}, 403)],
  ] as const) {
    const paths = mkPaths();
    const cfg = cfgOf(paths);
    const store = identityStore(paths, cfg);
    await seed(store, cfg, T0);
    const s = memoryStub({ keys: KEYS, on: (q) => (q.method === "POST" ? resp() : undefined) });
    await flow(comm(paths, cfg, s.fetch, { now: T0 + 1, store, deadline: Date.now() + 1200 }), "index");
    assert.deepEqual(s.log(), ["POST /context/demo"], `${name}: /health 0 回`);
  }
});

test("context-connect-fail-after-me: /me が成功した直後でも /context の接続の確立に失敗したら unreachable", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const s = memoryStub({ keys: KEYS, on: (q) => (q.method === "POST" ? { kind: "connect-fail" } : undefined) });
  const f = await flow(comm(paths, cfg, s.fetch), "index");
  assert.deepEqual(f.res, { kind: "unreachable" });
  assert.deepEqual(s.log(), ["GET /me", "POST /context/demo"]);
  assert.ok(identityStore(paths, cfg).offline(T0), "接続の失敗を残す");
});

// ---- ターン付き操作の本人の照らし（Task 4 の stillValid の本人の部分） ----

test("cache-still-valid: 強制の /me が同じ本人・所属を書き直しても有効。所属が変われば・無効化されれば無効", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  const s = memoryStub({ keys: KEYS });
  const first = await resolveIdentity(store, cfg, ro(s.fetch, T0));
  assert.equal(first.kind, "ok");
  if (first.kind !== "ok") return;
  const start = { gen: first.gen, identity: first.identity };
  assert.equal(cacheStillValid(store, start, T0 + 1), true);
  const again = await resolveIdentity(store, cfg, ro(s.fetch, T0 + 2, { force: true }));
  assert.equal(again.kind === "ok" && again.fetched, true);
  assert.equal(cacheStillValid(store, start, T0 + 3), true, "同じ本人・所属の書き直しでは無効にならない");
  const moved = memoryStub({ keys: { [KEY]: { userId: "u1", teamId: "t2", shared: false } } });
  await resolveIdentity(store, cfg, ro(moved.fetch, T0 + 4, { force: true }));
  assert.equal(cacheStillValid(store, start, T0 + 5), false, "所属が変われば無効");
  const p2 = mkPaths();
  const st2 = identityStore(p2, cfg);
  const r2 = await resolveIdentity(st2, cfg, ro(s.fetch, T0));
  if (r2.kind !== "ok") throw new Error("用意");
  await st2.revoke();
  await resolveIdentity(st2, cfg, ro(s.fetch, T0 + 1));
  assert.equal(cacheStillValid(st2, { gen: r2.gen, identity: r2.identity }, T0 + 2), false, "同じ本人を取り直しても世代が違えば無効");
});

test("cache-still-valid-stamp: 世代のファイルの値が開始時と同じでも、読んだ本体の stamp.gen が違えば無効。2 回目の照合値も unknown", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const real = identityStore(paths, cfg);
  await seed(real, cfg, T0);
  const g0 = real.genNow()!;
  // genNow と read の間に別の処理が無効化して同じ本人を取り直した場合を、genNow だけ前の値を返すことで作る
  let other = false;
  const store: IdentityStore = {
    ...real,
    genNow: () => g0,
    read: (now) => {
      const r = real.read(now);
      return other ? { ...r, stamp: { ...r.stamp, gen: "f".repeat(32) } } : r;
    },
  };
  const start = { gen: g0, identity: U1 };
  assert.equal(cacheStillValid(store, start, T0 + 1), true, "対照");
  const c = comm(paths, cfg, memoryStub({ keys: KEYS }).fetch, { store });
  assert.deepEqual(await c.binding(), toBinding(cfg, U1));
  assert.deepEqual(await c.binding(), toBinding(cfg, U1), "対照");
  other = true;
  assert.equal(cacheStillValid(store, start, T0 + 1), false);
  assert.equal(await c.binding(), "unknown");
});

test("comm-settings-changed: 設定が変わっていれば、2 回目の照合値は unknown、最初の POST も 405 の後の互換 GET も送らない。どれも HTTP を足さない", async () => {
  {
    const paths = mkPaths();
    const cfg = cfgOf(paths, { contextMode: "summary" });
    let changed = false;
    const s = memoryStub({ keys: KEYS, version: "current", on: (q) => (q.method === "POST" ? json({}, 405) : undefined) });
    const c = comm(paths, cfg, s.fetch, { settingsUnchanged: () => !changed });
    assert.equal(typeof (await c.binding()), "object");
    assert.deepEqual(await c.context("summary", "q"), { kind: "http", status: 405 });
    changed = true;
    assert.deepEqual(await c.context("summary", "q"), { kind: "unreachable" }, "POST も送らない");
    assert.deepEqual(await c.compatGet("q"), { kind: "unreachable" });
    assert.equal(await c.binding(), "unknown");
    assert.deepEqual(s.log(), ["GET /me", "POST /context/demo"]);
  }
});

test("comm-compat-identity-changed: 405 の後に本人のキャッシュが無効化・別の所属になっていれば互換 GET を送らない", async () => {
  for (const how of ["revoke", "team"] as const) {
    const paths = mkPaths();
    const cfg = cfgOf(paths, { contextMode: "summary" });
    const store = identityStore(paths, cfg);
    const s = memoryStub({ keys: KEYS, on: (q) => (q.method === "POST" ? json({}, 405) : undefined) });
    const c = comm(paths, cfg, s.fetch, { store });
    await c.binding();
    await c.context("summary", "q");
    if (how === "revoke") await store.revoke();
    else assert.equal(await store.save({ ...U1, teamId: "t2" }, T0, store.read(T0).stamp), "saved");
    assert.deepEqual(await c.compatGet("q"), { kind: "unreachable" }, how);
    assert.deepEqual(s.log(), ["GET /me", "POST /context/demo"], how);
  }
});

// 使わない import を型の検査で落とさない
void (null as unknown as IdentityStoreOptions);

// ---- 接続が確立しない（本物の送り口。修正 1 回目） ----

/** 接続が確立しないソケットを差し込んだ本物の送り口（宛先には接続しない）。 */
function neverConnects(): typeof fetch {
  return createTransport({
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    connect: () => { const s = new Socket(); (s as unknown as { connecting: boolean }).connecting = true; return s; },
  });
}

test("never-connect-offline: 接続が確立しなければ /me・鍵なしの /health・/context とも通信失敗を残す（本物の送り口）", async () => {
  // 鍵あり: /me
  {
    const paths = mkPaths();
    const cfg = cfgOf(paths);
    const store = identityStore(paths, cfg);
    const t = Date.now();
    const r = await resolveIdentity(store, cfg, { now: () => T0, clock: Date.now, deadline: Date.now() + 4500, fetch: neverConnects() });
    const spent = Date.now() - t;
    assert.deepEqual(r, { kind: "unknown", reason: "unreachable" });
    assert.ok(spent < CONNECT_TIMEOUT_MS + 500, `/me は 1 秒で諦める（${spent}）`);
    assert.equal(store.offline(T0 + 1), true, "/me: 通信失敗を残す");
  }
  // 鍵なし: /health
  {
    const paths = mkPaths();
    const cfg = cfgOf(paths, { apiKey: null, keyFingerprint: "none" });
    const store = identityStore(paths, cfg);
    const r = await resolveIdentity(store, cfg, { now: () => T0, clock: Date.now, deadline: Date.now() + 4500, fetch: neverConnects() });
    assert.deepEqual(r, { kind: "unknown", reason: "unreachable" });
    assert.equal(store.offline(T0 + 1), true, "/health: 通信失敗を残す");
  }
  // /context（新しいキャッシュで /me を省いた発言）
  {
    const paths = mkPaths();
    const cfg = cfgOf(paths);
    const store = identityStore(paths, cfg);
    await seed(store, cfg, T0);
    const k = comm(paths, cfg, neverConnects(), { now: T0 + 1, store, deadline: Date.now() + 4500 });
    const f = await flow(k, "index");
    assert.deepEqual(f.res, { kind: "unreachable" });
    assert.equal(store.offline(T0 + 2), true, "/context: 通信失敗を残す");
  }
});

test("never-connect-truncated: 全体の期限で接続の待ちが切られたときは通信失敗を残さない", async () => {
  const paths = mkPaths();
  const cfg = cfgOf(paths);
  const store = identityStore(paths, cfg);
  const r = await resolveIdentity(store, cfg, { now: () => T0, clock: Date.now, deadline: Date.now() + 200, fetch: neverConnects() });
  assert.equal(r.kind, "unknown");
  assert.equal(store.offline(T0 + 1), false, "1 秒の接続の待ちを確かめていない");
});

// ---- 400 以上はヘッダーで決める（PR #210 レビュー A） ----

test("transport-error-by-header: 400 以上（401 / 403 を含む）は本文が完了・途中で切れる・届かないのどれでも、ヘッダーの時点で本文なしの応答を返し、ソケット・期限・中断の待ち受けを残さない。Response で表せない 600 以上は 599 にする", async (t0) => {
  const before = activeCounts();
  const one = (status: number, shape: BodyShape) => async () => {
    const srv = await rawServer(status, shape);
    try {
      const t = createTransport({ connectTimeoutMs: CONNECT_TIMEOUT_MS });
      const ac = new AbortController();
      const guard = setTimeout(() => ac.abort(), 1500);
      const at = Date.now();
      const r = await settles(t(`${srv.base}/me`, { method: "POST", body: "{}", signal: ac.signal }).then((x) => x, (e: unknown) => e));
      const spent = Date.now() - at;
      clearTimeout(guard);
      assert.ok(r instanceof Response, `応答を返す（${String(r)}）`);
      assert.equal(r.status, Math.min(status, 599));
      assert.equal(r.headers.get("x-raw"), "1", "ヘッダーを写す");
      assert.equal(r.body === null, true, "本文を持たない");
      assert.ok(spent < 1000, `本文を待たない（${spent} ms）`);
      assert.equal(getEventListeners(ac.signal, "abort").length, 0, "中断の待ち受けを残さない");
      await until(() => srv.open() === 0);   // サーバーの側から見て接続が閉じる
      // 決まった後の切断・中断は何も起こさない（未処理の誤りがあれば node:test が落とす）
      ac.abort();
      await sleep(50);
      assert.deepEqual(srv.requests, ["POST /me"]);
    } finally {
      await srv.close();
    }
  };
  const shapes = ["truncated", "no-body", "complete"] as BodyShape[];
  await eachCase([400, 401, 402, 403, 404, 405, 429, 500, 503, 599].flatMap((status) =>
    shapes.map((shape): [string, () => Promise<void>] => [`${status} ${shape}`, one(status, shape)])));
  // 受け手の中で投げた誤りは拾われない例外になるので、行ごとの部分試験にする
  for (const status of [600, 999]) for (const shape of shapes) await t0.test(`${status} ${shape}`, one(status, shape));
  // Node 24.0 の t.test は Promise を返さず await で待てないので、数えるのも最後の部分試験にする（部分試験は書いた順に走る）
  await t0.test("後始末", async () => {
    await sleep(20);
    const after = activeCounts();
    assert.ok(after.sockets <= before.sockets, `ソケットが残らない（${JSON.stringify({ before, after })}）`);
    assert.ok(after.timers <= before.timers, `タイマーが残らない（${JSON.stringify({ before, after })}）`);
  });
});

test("transport-header-copy-throws: ヘッダーを写せなくても、状態コードは失わず応答を返す", async (t0) => {
  for (const status of [200, 401, 500, 999]) await t0.test(String(status), async () => {
    const srv = await rawServer(status, "complete");
    const proto = Headers.prototype as { set: unknown; append: unknown };
    const orig = Headers.prototype.set;
    const origAppend = Headers.prototype.append;
    const reject = (name: string) => { if (name === "x-raw") throw new TypeError("invalid header value"); };
    proto.set = function (this: Headers, k: string, v: string) { reject(k); orig.call(this, k, v); };
    proto.append = function (this: Headers, k: string, v: string) { reject(k); origAppend.call(this, k, v); };
    try {
      const r = await settles(createTransport({ connectTimeoutMs: CONNECT_TIMEOUT_MS })(`${srv.base}/x`, {}));
      assert.deepEqual([r.status, r.headers.get("x-raw"), r.headers.get("content-type")], [Math.min(status, 599), null, "application/json"]);
    } finally {
      proto.set = orig;
      proto.append = origAppend;
      await srv.close();
    }
  });
});

test("transport-others-wait-end: 2xx は本文の終わりを待つ。途中で切れた・届かない 2xx は失敗で、完了すれば本文がある", async () => {
  for (const status of [200, 201, 299]) {
    const srv = await rawServer(status, "truncated");
    try {
      const t = createTransport({ connectTimeoutMs: CONNECT_TIMEOUT_MS });
      const e = await t(`${srv.base}/x`, { signal: AbortSignal.timeout(1500) }).then(() => null, (x) => x);
      assert.ok(isTransportError(e), `${status}: 途中で切れたら失敗`);
      assert.deepEqual([e.phase, e.reason], ["response", "error"], String(status));
      srv.shape = "no-body";
      const slow = await t(`${srv.base}/x`, { signal: AbortSignal.timeout(100) }).then(() => null, (x) => x);
      assert.ok(isTransportError(slow), `${status}: 本文が来なければ期限切れ`);
      assert.deepEqual([slow.phase, slow.reason], ["response", "aborted"], String(status));
      srv.shape = "complete";
      const r = await t(`${srv.base}/x`, {});
      assert.deepEqual([r.status, await r.text()], [status, SECRET_BODY]);
    } finally {
      await srv.close();
    }
  }
});

test("auth-header-timeout: ヘッダーが届く前の時間切れは 401 / 403 と扱わない。/me は本人不明、/context は timeout で、キャッシュは無効にしない", async () => {
  const srv = await rawServer(401, "no-header");
  try {
    {
      const paths = mkPaths();
      const cfg = cfgOf(paths);
      const store = identityStore(paths, cfg);
      await seed(store, cfg, T0);
      const g0 = store.genNow();
      const f = srv.route("GET /me", memoryStub({ keys: KEYS }).fetch, []);
      const r = await resolveIdentity(store, cfg, ro(f, T0 + IDENTITY_TTL_MS, { deadline: Date.now() + 300 }));
      assert.deepEqual(r, { kind: "unknown", reason: "slow" });
      assert.deepEqual([store.read(T0 + IDENTITY_TTL_MS).state, store.genNow()], ["expired", g0], "/me: 無効にしない");
    }
    for (const mode of ["index", "summary"] as const) {
      const paths = mkPaths();
      const cfg = cfgOf(paths);
      const store = identityStore(paths, cfg);
      await seed(store, cfg, T0);
      const g0 = store.genNow();
      const log: string[] = [];
      const f = srv.route("POST /context/demo", memoryStub({ keys: KEYS }).fetch, log);
      const r = await flow(comm(paths, cfg, f, { now: T0 + 1, store, deadline: Date.now() + 900 }), mode);
      assert.deepEqual(r.res, { kind: "timeout", reachable: mode === "index" }, mode);
      assert.deepEqual(log, mode === "index" ? ["POST /context/demo", "GET /health"] : ["POST /context/demo"], mode);
      assert.deepEqual([store.read(T0 + 1).state, store.genNow()], ["fresh", g0], `/context ${mode}: 無効にしない`);
    }
  } finally {
    await srv.close();
  }
});

test("health-auth-by-header: 本文が届かない 401 / 403 の /health は、完了した 401 / 403 と同じ invalid（期限切れの slow にしない）", async () => {
  for (const status of [401, 403]) {
    for (const shape of ["complete", "truncated", "no-body"] as BodyShape[]) {
      const srv = await rawServer(status, shape);
      try {
        const f = srv.route("GET /health", memoryStub({}).fetch, []);
        assert.deepEqual(await health(f, URL_, Date.now() + 2000, Date.now), { kind: "invalid" }, `${status} ${shape}`);
      } finally {
        await srv.close();
      }
    }
  }
});

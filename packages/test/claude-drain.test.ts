// 送信役の通し（packages/adapters/claude/src/drain.ts の runDrain と drainUsage）。状態・本人のキャッシュ・保留印・鍵は一時ディレクトリの
// 本物のファイル、Memory Service は偽の fetch（fixtures/memory-stub.ts）。本物のサービスには接続せず、docker・claude も起こさない。
// 子プロセスとして起動されたとき（ISAC_SENDER_CHILD）は、指定の所で止まる送信役を 1 回動かす（強制終了の試験が使う）。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();
const { DatabaseSync } = await import("node:sqlite");

import { test } from "node:test";
import assert from "node:assert/strict";
import fs, {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DRAIN_DEADLINE_MS, USAGE_REQUEST_MS, type DrainFaults, type DrainIo } from "../adapters/claude/src/drain";
import {
  cacheFiles, identityStore, resolveIdentity, type IdentityStore, type IdentityStoreOptions, type ResolveOptions,
} from "../adapters/claude/src/identity";
import { lockSupportFile } from "../adapters/claude/src/probe";
import { handleDetailed, recordGuidanceShown } from "../runtime/src/turn/handle";
import { routeIndex, keyFingerprint, principalKey, sessionRef } from "../runtime/src/turn/ids";
import { DELAY_MS, EXPIRE_MS, type SessionBinding, type SessionState, type TurnRecord } from "../runtime/src/turn/model";
import { fingerprintSalt, lockFile, statePaths, writePrincipal, writeSession, type StatePaths } from "../runtime/src/turn/store";
import type { UsageTurnBody } from "../runtime/src/turn/usage";
import { drainTestMain } from "./fixtures/drain-test-main";
import { json, memoryStub, type StubAction, type StubRequest, type StubUser } from "./fixtures/memory-stub";
import { eachCase, settles } from "./fixtures/cases";
import { T0, URL_, World, event, handleContext, humanBody, idsOf, simplePorts, startChild, withBoundary } from "./fixtures/scenario-world";

const KEY = "k-drain-SYNTH";
const NOW = Date.parse("2026-12-20T00:00:00.000Z");
const AGENT = "claude-code";
const iso = (ms: number): string => new Date(ms).toISOString();
const P = { a: "pa", b: "pb", c: "pc" } as const;

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("条件を待てなかった");
    await new Promise((r) => setTimeout(r, 2));
  }
}
/** n 回呼ばれるまで全員を待たせる。 */
function barrier(n: number): () => Promise<void> {
  const d = deferred();
  let count = 0;
  return () => {
    if (++count >= n) d.resolve();
    return settles(d.promise, 4000);
  };
}

type Reply = Response | StubAction | "lost" | undefined;
type W = {
  dir: string; global: string; paths: StatePaths; env: NodeJS.ProcessEnv; t: number;
  /** 期限の時計の進み */
  skew: number;
  stub: ReturnType<typeof memoryStub>;
  users: Record<string, StubUser>;
  /** 要求ごとの差し替え（undefined なら既定） */
  on: ((req: StubRequest) => Reply) | null;
  /** 受け手が受理した (session_id, turn) */
  accepted: Set<string>;
  diags: string[];
  origin(p: string): string;
  run(project?: string, over?: Partial<DrainIo>, argv?: string[]): Promise<void>;
  seed(...projects: string[]): Promise<void>;
};

const dirs: string[] = [];
test.after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const keyOf = (s: string, t: string) => `${s}\u0000${t}`;
const allAccepted = (body: { turns: UsageTurnBody[] }): Response =>
  json({ results: body.turns.map((t) => ({ turn: t.turn, session_id: t.session_id, result: "accepted" })) });

function world(o: { anonymous?: boolean } = {}): W {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "isac-sender-")));
  dirs.push(dir);
  const global = join(dir, "global");
  mkdirSync(join(dir, "home"), { recursive: true });
  for (const p of ["pa", "pb", "pc", "demo"]) {
    mkdirSync(join(dir, p), { recursive: true });
    writeFileSync(join(dir, p, ".isac.yaml"), `project_id: ${p}\n`);
  }
  const paths = statePaths(global);
  mkdirSync(paths.locks, { recursive: true, mode: 0o700 });
  writeFileSync(lockSupportFile(paths), JSON.stringify({ realpath: realpathSync(paths.locks), dev: statSync(paths.locks).dev, ok: true, at: iso(NOW) }));
  const env: NodeJS.ProcessEnv = {
    HOME: join(dir, "home"), ISAC_GLOBAL_DIR: global, ISAC_BACKUP_DIR: join(dir, "backup"), MEMORY_SERVICE_URL: URL_,
    ...(o.anonymous ? {} : { ISAC_MEMORY_API_KEY: KEY }),
  };
  const users: Record<string, StubUser> = { [KEY]: { userId: "u1", teamId: null, shared: false } };
  const w: W = {
    dir, global, paths, env, t: NOW, skew: 0, users, on: null, accepted: new Set(), diags: [],
    stub: undefined as never,
    origin: (p) => join(dir, p),
    async run(project = "pa", over = {}, argv = []) {
      await drainTestMain({ ...w.env, CLAUDE_PROJECT_DIR: join(dir, project) }, argv, {
        now: () => w.t, clock: () => Date.now() + w.skew, fetch: w.stub.fetch,
        diag: (d) => { w.diags.push(`${d.op}:${d.reason}`); }, ...over,
      });
    },
    async seed(...projects) {
      for (const p of projects) {
        const r = await resolve(w, p, { force: true });
        assert.equal(r.kind, "ok", `試験の前提: ${p} の本人`);
      }
      w.stub.requests.splice(0);
    },
  };
  w.stub = memoryStub({
    keys: users,
    on: (req) => {
      const custom = w.on?.(req);
      if (req.path !== "/usage/report") return custom as StubAction | undefined;
      const body = req.body as { turns: UsageTurnBody[] };
      if (custom === undefined || custom === "lost") {
        for (const t of body.turns) w.accepted.add(keyOf(t.session_id, t.turn));
        return custom === "lost" ? { kind: "connect-fail" } : allAccepted(body);
      }
      return custom;
    },
  });
  return w;
}

const apiKeyOf = (w: W) => w.env.ISAC_MEMORY_API_KEY ?? null;
function fingerprint(w: W): string {
  const key = apiKeyOf(w);
  if (key === null) return "none";
  return keyFingerprint(fingerprintSalt(w.paths), key);
}
const storeCfg = (w: W, projectId: string) => ({ baseUrl: URL_, keyFingerprint: fingerprint(w), projectId });
const storeOf = (w: W, projectId: string, o: IdentityStoreOptions = {}): IdentityStore =>
  identityStore(w.paths, storeCfg(w, projectId), { now: () => w.t, ...o });
const filesOf = (w: W, projectId: string) => cacheFiles(w.paths, storeCfg(w, projectId));
/** 人の側の照合（Hook と同じ。expectGen なし）。 */
function resolve(w: W, projectId: string, over: Partial<ResolveOptions> = {}, store = storeOf(w, projectId)) {
  return resolveIdentity(store, { baseUrl: URL_, apiKey: apiKeyOf(w) }, {
    now: () => w.t, clock: Date.now, deadline: Date.now() + 5000, fetch: w.stub.fetch, ...over,
  });
}
/** 同じ本人・所属のまま、無効化の世代だけが替わった状態にする（作り直し。同期）。 */
function regen(w: W, projectId: string, over: { teamId?: string | null } = {}): void {
  const f = filesOf(w, projectId);
  const gen = "c".repeat(31) + String(Math.floor(Math.random() * 10));
  const body = JSON.parse(readFileSync(f.body, "utf8"));
  body.gen = gen;
  body.ver = "v2";
  Object.assign(body.identity, over);
  writeFileSync(f.gen, JSON.stringify({ v: 1, gen }));
  writeFileSync(f.body, JSON.stringify(body));
}
/** 世代は変えず、本体の所属だけを替える。 */
function changeTeam(w: W, projectId: string, teamId: string | null): void {
  const f = filesOf(w, projectId);
  const body = JSON.parse(readFileSync(f.body, "utf8"));
  body.identity.teamId = teamId;
  writeFileSync(f.body, JSON.stringify(body));
}
const revoke = (w: W, projectId: string) => storeOf(w, projectId).revoke();
const stateOfCache = (w: W, projectId: string) => storeOf(w, projectId).read(w.t).state;
const cacheBytes = (w: W, projectId: string) => {
  const f = filesOf(w, projectId);
  return [f.body, f.gen].map((x) => (existsSync(x) ? readFileSync(x, "utf8") : null));
};
const holdDir = (w: W) => join(w.paths.root, "drain-hold");
const markers = (w: W): { kind: string; until?: number }[] =>
  existsSync(holdDir(w)) ? readdirSync(holdDir(w)).filter((n) => !n.startsWith(".")).map((n) => JSON.parse(readFileSync(join(holdDir(w), n), "utf8"))) : [];
const kinds = (w: W) => markers(w).map((m) => m.kind).sort();

function binding(projectId: string, over: Partial<SessionBinding> = {}): SessionBinding {
  return { url: URL_, keyFingerprint: "fp-old", originHash: "o1", agent: AGENT, projectId, principal: "user:u1", teamId: null, ...over };
}
const refOf = (b: SessionBinding, sessionId: string) =>
  sessionRef({ url: b.url, principal: b.principal, projectId: b.projectId, agent: b.agent, sessionId });
/** 案内を出せた確定済みの送信待ち（age ms 前）。 */
function queued(w: W, id: string, age = 1000, o: Partial<TurnRecord> = {}): TurnRecord {
  const at = iso(w.t - age);
  return {
    turn: id, createdAt: at, updatedAt: at, utterance: `u-${id}`, displayGen: 0, scenes: ["design"], candidates: ["m1"],
    matched: { m1: ["design"] }, overflow: [], searched: true, report: { use: ["m1"], skip: [], unread: "rest", at }, emptyReport: false,
    blocked: false, status: "reported", finalizedAt: at, send: "queued", skipUsage: false, shown: true, ...o,
  };
}
const id8 = (n: number) => n.toString(16).padStart(8, "0");
function put(w: W, projectId: string, sessionId: string, turns: TurnRecord[], over: Partial<SessionBinding> = {}): string {
  const b = binding(projectId, over);
  const ref = refOf(b, sessionId);
  const s: SessionState = {
    v: 1, sessionRef: ref, binding: b, httpSessionId: sessionId, latest: null, displayGen: 0, seen: [], injected: [],
    turns: Object.fromEntries(turns.map((t) => [t.turn, t])), updatedAt: iso(w.t - 1),
  };
  writeSession(w.paths, ref, s);
  return ref;
}
const sessionText = (w: W, ref: string) => readFileSync(join(w.paths.sessions, `${ref}.json`), "utf8");
const sends = (w: W, ref: string): Record<string, string> =>
  Object.fromEntries(Object.values((JSON.parse(sessionText(w, ref)) as SessionState).turns).map((t) => [t.turn, t.send]));
const posts = (w: W): UsageTurnBody[][] =>
  w.stub.requests.filter((r) => r.path === "/usage/report").map((r) => (r.body as { turns: UsageTurnBody[] }).turns);
const meCount = (w: W) => w.stub.requests.filter((r) => r.path === "/me").length;
const sids = (turns: UsageTurnBody[]) => turns.map((t) => t.session_id).sort();

/** A・B に送信待ちを 1 件ずつ置き、pa・pb の本人を持つ世界。 */
async function twoProjects(): Promise<{ w: W; a: string; b: string }> {
  const w = world();
  await w.seed(P.a, P.b);
  const a = put(w, P.a, "sa", [queued(w, id8(1), 2000)]);
  const b = put(w, P.b, "sb", [queued(w, id8(2), 1000)]);
  return { w, a, b };
}

// ---- 子プロセス（強制終了の試験） ----
if (process.env.ISAC_SENDER_CHILD) {
  const c = JSON.parse(process.env.ISAC_SENDER_CHILD) as { env: NodeJS.ProcessEnv; t: number; stopAt: "post" | "auth" };
  const forever = () => new Promise<never>(() => { setInterval(() => {}, 1000); });
  const stub = memoryStub({
    keys: { [KEY]: { userId: "u1", teamId: null, shared: false } },
    on: (req) => {
      if (req.path !== "/usage/report") return undefined;
      if (c.stopAt === "auth") return json({ detail: "no" }, 403);
      process.stdout.write("stopped\n");
      return { kind: "gate", wait: forever() };
    },
  });
  const faults: DrainFaults = c.stopAt === "auth"
    ? { beforeFail: async () => { process.stdout.write("stopped\n"); await forever(); } } : {};
  await drainTestMain(c.env, [], { now: () => c.t, fetch: stub.fetch, faults });
  process.exit(0);
}

test("配布版の巡回・/me・POST の直前に停止すると送信待ちを保つ", async () => {
  for (const when of ["sweep", "me", "post", "on"]) {
    const w = world();
    await w.seed(P.a);
    const originHash = "c".repeat(64), versionHash = "d".repeat(64);
    const ref = put(w, P.a, "demo", [queued(w, id8(1))], { originHash });
    const root = join(w.global, "state/runtime");
    const index = routeIndex(AGENT, "demo");
    for (const name of ["refs", "routes"]) mkdirSync(join(root, name));
    writeFileSync(join(root, "refs", ref), "index=" + index + "\n");
    writeFileSync(join(root, "routes", index),
      `format=1\nroute=v1\norigin=${originHash}\nversion=${versionHash}\ngeneration=initial\nref=${ref}\n`);
    const control = join(root, "v1-control");
    writeFileSync(control, "on initial\n");
    let stopped = false, attempts = 0;
    const stop = () => { stopped = true; writeFileSync(control, "off\n"); };
    if (when === "sweep") stop();
    const before = sessionText(w, ref);
    await w.run(P.a, {
      versionHash,
      faults: {
        beforeResolve() { if (when === "me") stop(); },
        beforePost() { if (when === "post") stop(); },
      },
      fetch: (input, init) => {
        if (stopped) { attempts++; throw Error("停止中の通信を送信前に遮断"); }
        return w.stub.fetch(input, init);
      },
    });
    assert.equal(stopped, when !== "on", when);
    assert.equal(attempts, 0, when);
    assert.equal(meCount(w), Number(when === "post" || when === "on"));
    assert.equal(posts(w).length, Number(when === "on"));
    if (stopped) assert.equal(sessionText(w, ref), before);
  }
});

// ---- 正常系と本人 ----

test("drain-usage-batch: 例 usage-batch の 4 発言が /me 1 回と POST 1 回で届き、本文が例と同じで 4 件とも sent", async () => {
  const w = world();
  const examples = JSON.parse(readFileSync(fileURLToPath(new URL("../../docs/superpowers/specs/2026-12-14-agent-runtime/examples/turns.json", import.meta.url)), "utf8"));
  const list = (Array.isArray(examples) ? examples : examples.scenarios) as { name: string; steps: Record<string, unknown>[]; expect: { usageBody: { turns: UsageTurnBody[] } } }[];
  const sc = list.find((s) => s.name === "usage-batch")!;
  const world_ = new World(w.global);
  await world_.run(sc.steps.filter((s) => !("flush" in s) && !("advanceHours" in s)));
  w.t = T0 + 25 * 3_600_000;
  await w.seed("demo");
  await w.run("demo");
  assert.deepEqual(w.stub.log(), ["GET /me", "POST /usage/report"]);
  const got = posts(w)[0].map((t) => ({ ...t, shown_at: t.shown_at.replace(".000Z", "Z") }));
  const key = (t: UsageTurnBody) => t.turn;
  const sort = (x: UsageTurnBody[]) => [...x].sort((p, q) => key(p).localeCompare(key(q)));
  assert.deepEqual(sort(got), sort(sc.expect.usageBody.turns));
  assert.deepEqual(Object.values(sends(w, idsOf("s1").ref)), ["sent", "sent", "sent", "sent"]);
});

test("drain-identity-once: 21 発言・3 プロジェクト・422 の切り分けがあっても /me は 1 回", async () => {
  const w = world();
  await w.seed(P.a, P.b, P.c);
  const refs = [P.a, P.b, P.c].map((p, k) => put(w, p, `s${k}`, Array.from({ length: 7 }, (_, i) => queued(w, id8(k * 10 + i + 1), 5000 - i))));
  let first = true;
  w.on = (r) => {
    if (r.path !== "/usage/report" || !first) return undefined;
    first = false;
    return json({ detail: "too large" }, 422);
  };
  await w.run();
  assert.equal(meCount(w), 1);
  assert.equal(posts(w).length, 22, "20 件のまとめ・20 件の個別・残り 1 件");
  for (const ref of refs) assert.deepEqual([...new Set(Object.values(sends(w, ref)))], ["sent"]);
});

test("drain-anonymous: 鍵なしは /health 1 回（/me 0 回）で送る。auth_required:true なら POST 0 回", async () => {
  for (const authRequired of [false, true]) {
    const w = world({ anonymous: true });
    await w.seed(P.a);
    const ref = put(w, P.a, "sa", [queued(w, id8(1))], { principal: "anonymous" });
    w.on = (r) => (authRequired && r.path === "/health" ? json({ status: "healthy", auth_required: true }) : undefined);
    await w.run();
    assert.deepEqual(w.stub.log(), authRequired ? ["GET /health"] : ["GET /health", "POST /usage/report"]);
    assert.equal(w.stub.requests.some((r) => "x-api-key" in r.headers), false);
    assert.deepEqual(sends(w, ref), { [id8(1)]: authRequired ? "queued" : "sent" });
  }
});

test("drain-identity-mismatch: 本人・所属・接続先の違いは /usage/report 0 回で、印も照合値も変えない。所属なしどうしは送る", async () => {
  // me は前提のキャッシュを作る前の本人、later は作った後にサービス側で変わる本人（キャッシュは新しいまま）
  type Row = { turn?: string | null; bind?: Partial<SessionBinding>; me?: Partial<StubUser>; later?: Partial<StubUser>; send: boolean };
  const rows: Record<string, Row> = {
    "本人が違う": { me: { userId: "u2" }, send: false },
    "t1→t2": { turn: "t1", me: { teamId: "t2" }, send: false },
    "null→t1": { turn: null, me: { teamId: "t1" }, send: false },
    "t1→null": { turn: "t1", send: false },
    "所属の項目が無ければ binding.teamId": { bind: { teamId: "t1" }, me: { teamId: "t2" }, send: false },
    "項目が無く binding と同じ": { bind: { teamId: "t1" }, me: { teamId: "t1" }, send: true },
    "印の所属を binding より優先": { turn: null, bind: { teamId: "t1" }, send: true },
    "接続先が違う": { bind: { url: "http://other.test" }, send: false },
    "null どうし": { turn: null, send: true },
    "新しいキャッシュの後に本人が変わる": { turn: null, later: { userId: "u2" }, send: false },
    "新しいキャッシュの後に null→t1": { turn: null, later: { teamId: "t1" }, send: false },
    "新しいキャッシュの後に t1→t2": { turn: "t1", me: { teamId: "t1" }, later: { teamId: "t2" }, send: false },
    "新しいキャッシュの後に t1→null": { turn: "t1", me: { teamId: "t1" }, later: { teamId: null }, send: false },
  };
  await eachCase(Object.entries(rows).map(([name, row]) => [name, async () => {
    const w = world();
    Object.assign(w.users[KEY], row.me);
    await w.seed(P.a);
    Object.assign(w.users[KEY], row.later);
    const ref = put(w, P.a, "sa", [queued(w, id8(1), 1000, row.turn === undefined ? {} : { team: row.turn })], row.bind);
    const before = sessionText(w, ref);
    await w.run();
    // 前提のキャッシュが新しくても、送る前に必ず /me で照らす
    if (row.later) assert.equal(meCount(w), 1);
    assert.equal(posts(w).length, row.send ? 1 : 0);
    if (!row.send) assert.equal(sessionText(w, ref), before);
    assert.deepEqual(markers(w), []);
  }]));
});

test("drain-key-rotated: 同じ本人・所属で鍵だけが違い、今の鍵のキャッシュが有効なら送る", async () => {
  const w = world();
  await w.seed(P.a);
  const ref = put(w, P.a, "sa", [queued(w, id8(1))], { keyFingerprint: "another-key" });
  await w.run();
  assert.deepEqual(sends(w, ref), { [id8(1)]: "sent" });
});

// ---- 起動元と対象の無効化 ----

function reserve(w: W, ref: string, turn: string): string {
  const key = principalKey(binding(P.a));
  writePrincipal(w.paths, key, { v: 1, reserved: { [turn]: { sessionRef: ref, at: iso(w.t) } } });
  return join(w.paths.principals, `${key}.json`);
}

test("drain-sweep-only / drain-prune-local: 巡回だけ・送信禁止・候補なし・通信失敗の記録があるときは HTTP 0 回で、確定・破棄・予約の掃除は行う", async () => {
  await eachCase((["sweepOnly", "skipUsage", "noCandidate", "offline"] as const).map((mode) => [mode, async () => {
    const w = world();
    await w.seed(P.a);
    const old = queued(w, id8(1), DELAY_MS + 1, { status: "open", send: "none", finalizedAt: null, report: null });
    const gone = queued(w, id8(2), EXPIRE_MS);
    const ref = put(w, P.a, "sa", [old, gone, ...(mode === "noCandidate" ? [] : [queued(w, id8(3))])]);
    if (mode === "noCandidate") {
      // 確定した古い印の分も対象にならないように、shown を外す
      const s = JSON.parse(sessionText(w, ref)) as SessionState;
      delete s.turns[id8(1)].shown;
      writeSession(w.paths, ref, s);
    }
    const reservation = reserve(w, "f".repeat(64), id8(9));
    if (mode === "skipUsage") w.env.ISAC_SKIP_USAGE_SEND = "1";
    if (mode === "offline") storeOf(w, P.a).markOffline(w.t);
    await w.run("pa", {}, mode === "sweepOnly" ? ["--sweep-only"] : []);
    assert.deepEqual(w.stub.log(), []);
    const after = JSON.parse(sessionText(w, ref)) as SessionState;
    assert.equal(after.turns[id8(1)].status, "interrupted");
    assert.equal(after.turns[id8(2)], undefined);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(reservation, "utf8")).reserved), []);
  }]));
});

test("drain-origin-state: 起動元が revoked・invalid・absent なら HTTP 0 回。fresh・expired では送る", async () => {
  await eachCase((["revoked", "invalid", "absent", "fresh", "expired"] as const).map((state) => [state, async () => {
    const w = world();
    await w.seed(P.a);
    put(w, P.a, "sa", [queued(w, id8(1), 400_000)]);
    if (state === "revoked") await revoke(w, P.a);
    if (state === "invalid") writeFileSync(filesOf(w, P.a).body, "{");
    if (state === "absent") unlinkSync(filesOf(w, P.a).body);
    if (state === "expired") w.t += 300_000;
    assert.equal(stateOfCache(w, P.a), state, "試験の前提");
    await w.run();
    assert.equal(posts(w).length, state === "fresh" || state === "expired" ? 1 : 0);
    if (!(state === "fresh" || state === "expired")) assert.deepEqual(w.stub.log(), []);
  }]));
});

test("drain-origin-revoked-other-queued / drain-origin-swept-absent: A を無効にすると、B が有効でも A から起きた送信役は /me も呼ばない", async () => {
  for (const swept of [false, true]) {
    const w = world();
    await w.seed(P.a, P.b);
    const b = put(w, P.b, "sb", [queued(w, id8(2))]);
    await revoke(w, P.a);
    if (swept) await storeOf(w, P.a).sweepStaleBody();
    const state = swept ? "absent" : "revoked";
    assert.equal(stateOfCache(w, P.a), state);
    await w.run("pa");
    assert.deepEqual(w.stub.log(), []);
    assert.equal(stateOfCache(w, P.a), state);
    assert.deepEqual(sends(w, b), { [id8(2)]: "queued" });
  }
});

test("drain-other-project-revoked / drain-independent-launch: 無効な対象の印だけを保留し、正常な起点から送る", async () => {
  for (const swept of [false, true]) {
    const { w, a, b } = await twoProjects();
    await revoke(w, P.b);
    if (swept) await storeOf(w, P.b).sweepStaleBody();
    await w.run("pa");
    assert.deepEqual(sids(posts(w).flat()), ["sa"]);
    assert.deepEqual([sends(w, a)[id8(1)], sends(w, b)[id8(2)]], ["sent", "queued"]);
  }
  const { w, a, b } = await twoProjects();
  await revoke(w, P.a);
  await w.run("pb");
  assert.deepEqual(sids(posts(w).flat()), ["sb"]);
  assert.deepEqual([sends(w, a)[id8(1)], sends(w, b)[id8(2)]], ["queued", "sent"]);
});

test("drain-resume-after-human: 無効の後は 0 回。人の発言の側の照合が通った後の送信役で届く", async () => {
  const w = world();
  await w.seed(P.a);
  const ref = put(w, P.a, "sa", [queued(w, id8(1))]);
  await revoke(w, P.a);
  await w.run();
  assert.deepEqual(w.stub.log(), []);
  assert.equal((await resolve(w, P.a)).kind, "ok");
  await w.run();
  assert.deepEqual(sends(w, ref), { [id8(1)]: "sent" });
});

/** 最初の /me だけを止める。 */
function gateMe(w: W): { open(): void } {
  const d = deferred();
  let first = true;
  w.on = (r) => {
    if (r.path !== "/me" || !first) return undefined;
    first = false;
    return { kind: "gate", wait: d.promise };
  };
  return { open: () => d.resolve() };
}

test("drain-me-race: /me を待つ間に B が失効する（作り直される）と、その回は B を送らない", async () => {
  for (const how of ["revoked", "regenerated"] as const) {
    const { w, a, b } = await twoProjects();
    const gate = gateMe(w);
    const run = w.run("pa");
    await until(() => meCount(w) === 1);
    if (how === "revoked") await revoke(w, P.b);
    else regen(w, P.b);
    gate.open();
    await run;
    assert.deepEqual(sids(posts(w).flat()), ["sa"], how);
    assert.deepEqual([sends(w, a)[id8(1)], sends(w, b)[id8(2)]], ["sent", "queued"]);
  }
});

test("drain-origin-regenerated: 起動元が /me の直前・途中に失効する・作り直されると POST 0 回で、本体を書き戻さない", async () => {
  // resolve は、保留を取った後の照らし直しを通ってから /me の照合に入るまでの間
  await eachCase(["before", "resolve", "during"].flatMap((when) => ["revoked", "regenerated"].map((how): [string, () => Promise<void>] => [`${when} ${how}`, async () => {
    const { w, a } = await twoProjects();
    let body: (string | null)[] = [];
    const change = () => {
      if (how === "revoked") void revoke(w, P.a);
      else regen(w, P.a);
      body = cacheBytes(w, P.a);
    };
    const gate = gateMe(w);
    let first = true;
    const run = w.run("pa", { faults: {
      beforeHold: () => { if (when === "before" && first) { first = false; change(); } },
      beforeResolve: () => { if (when === "resolve") change(); },
    } });
    if (when === "during") {
      await until(() => meCount(w) === 1);
      change();
    }
    gate.open();
    await run;
    assert.equal(body.length, 2, "前提: 世代を動かした");
    assert.equal(posts(w).length, 0);
    assert.equal(meCount(w), when === "during" ? 1 : 0);
    assert.deepEqual(cacheBytes(w, P.a), body, "送信役は本体を書き戻さない");
    assert.deepEqual(markers(w), []);
    assert.equal(sends(w, a)[id8(1)], "queued");
  }])));
});

test("drain-target-identity-changed: /me の後に B のキャッシュの所属だけが変わると B を保留する", async () => {
  const { w, a, b } = await twoProjects();
  await w.run("pa", { faults: { afterIdentity: () => changeTeam(w, P.b, "t9") } });
  assert.deepEqual(sids(posts(w).flat()), ["sa"]);
  assert.deepEqual([sends(w, a)[id8(1)], sends(w, b)[id8(2)]], ["sent", "queued"]);
});

test("drain-me-auth: /me の 401・403 は POST 0 回で起動元を無効にし、次の送信役も 0 回", async () => {
  for (const status of [401, 403]) {
    const { w, a } = await twoProjects();
    w.on = (r) => (r.path === "/me" ? json({ detail: "no" }, status) : undefined);
    await w.run("pa");
    assert.deepEqual(w.stub.log(), ["GET /me"]);
    assert.equal(stateOfCache(w, P.a), "revoked");
    assert.equal(stateOfCache(w, P.b), "fresh");
    assert.deepEqual(kinds(w), ["failed"]);
    await w.run("pa");
    assert.deepEqual(w.stub.log(), ["GET /me"]);
    assert.equal(sends(w, a)[id8(1)], "queued");
  }
});

const reject = (status: number) => (r: StubRequest) => (r.path === "/usage/report" ? json({ detail: "no" }, status) : undefined);

test("drain-post-auth: POST の 401・403 は残りを打ち切り、含めた全部を無効にする。含めていないプロジェクトは変えない", async () => {
  for (const status of [401, 403]) {
    const { w, a, b } = await twoProjects();
    await w.seed(P.c);
    const more = put(w, P.a, "sa2", Array.from({ length: 20 }, (_, i) => queued(w, id8(100 + i), 500 - i)));
    const c = cacheBytes(w, P.c);
    w.on = reject(status);
    await w.run("pa");
    assert.equal(posts(w).length, 1, "残りの要求 0 回");
    assert.deepEqual([stateOfCache(w, P.a), stateOfCache(w, P.b)], ["revoked", "revoked"]);
    assert.deepEqual(cacheBytes(w, P.c), c);
    assert.deepEqual([sends(w, a)[id8(1)], sends(w, b)[id8(2)], ...new Set(Object.values(sends(w, more)))], ["queued", "queued", "queued"]);
    const n = w.stub.requests.length;
    w.on = null;
    await w.run("pa");
    await w.run("pb");
    assert.equal(w.stub.requests.length, n);
  }
});

test("drain-post-auth-origin-not-target: 送る印の無い起動元も無効にし、別の起点から残りを送る", async () => {
  for (const status of [401, 403]) {
    const w = world();
    await w.seed(P.a, P.b, P.c);
    const b = put(w, P.b, "sb", Array.from({ length: 20 }, (_, i) => queued(w, id8(100 + i), 9000 - i)));
    const c = put(w, P.c, "sc", [queued(w, id8(1), 10)]);
    const bytes = cacheBytes(w, P.c);
    w.on = reject(status);
    await w.run("pa");
    assert.deepEqual(posts(w).map((p) => [p.length, sids(p)[0]]), [[20, "sb"]]);
    assert.deepEqual([stateOfCache(w, P.a), stateOfCache(w, P.b)], ["revoked", "revoked"]);
    assert.deepEqual(cacheBytes(w, P.c), bytes);
    w.on = null;
    w.stub.requests.splice(0);
    await w.run("pa");
    await w.run("pb");
    assert.deepEqual(w.stub.log(), []);
    await w.run("pc");
    assert.deepEqual(w.stub.log(), ["GET /me", "POST /usage/report"]);
    assert.deepEqual(sids(posts(w)[0]), ["sc"]);
    assert.equal(sends(w, c)[id8(1)], "sent");
    assert.deepEqual([...new Set(Object.values(sends(w, b)))], ["queued"]);
  }
});

const revokeFails = (...projects: string[]): DrainFaults => ({
  identity: (p) => (projects.includes(p) ? { failGenReplace: true, failGenUnlink: true } : undefined),
});

test("drain-revoke-partial-failed: 無効化に失敗した側は failed の保留印が残り、次の回も使わない（POST と /me）", async () => {
  await eachCase([["pa"], ["pb"], ["pa", "pb"]].map((failed): [string, () => Promise<void>] => [failed.join(","), async () => {
    const { w, a, b } = await twoProjects();
    await w.seed(P.c);
    w.on = reject(403);
    await w.run("pa", { faults: revokeFails(...failed) });
    for (const p of [P.a, P.b]) assert.equal(stateOfCache(w, p), failed.includes(p) ? "fresh" : "revoked", p);
    assert.deepEqual(kinds(w), ["failed", "failed"]);
    w.on = null;
    w.stub.requests.splice(0);
    const c = put(w, P.c, "sc", [queued(w, id8(3))]);
    for (const p of ["pa", "pb"]) await w.run(p);
    assert.deepEqual(w.stub.log(), []);
    await w.run("pc");
    assert.deepEqual(sids(posts(w).flat()), ["sc"]);
    assert.deepEqual([sends(w, a)[id8(1)], sends(w, b)[id8(2)], sends(w, c)[id8(3)]], ["queued", "queued", "sent"]);
  }]));
  // /me が 401 で無効化に失敗しても、次の回は HTTP 0 回
  const { w } = await twoProjects();
  w.on = (r) => (r.path === "/me" ? json({ detail: "no" }, 401) : undefined);
  await w.run("pa", { faults: revokeFails("pa") });
  assert.equal(stateOfCache(w, P.a), "fresh");
  w.stub.requests.splice(0);
  await w.run("pa");
  assert.deepEqual(w.stub.log(), []);
});

/** A が POST の 403 と無効化の失敗で保留になった世界。 */
async function heldA(extra: DrainFaults = {}): Promise<{ w: W; a: string }> {
  const w = world();
  await w.seed(P.a);
  const a = put(w, P.a, "sa", [queued(w, id8(1))]);
  w.on = reject(403);
  await w.run("pa", { faults: { ...revokeFails("pa"), ...extra } });
  w.on = null;
  w.stub.requests.splice(0);
  return { w, a };
}

test("drain-hold-release: 新しいキャッシュの発言では届かず、キャッシュが切れた後の人の照合の成功で解けて届く。成功・422・500・時間切れの後は印を残さない", async () => {
  const { w, a } = await heldA();
  assert.equal((await resolve(w, P.a)).kind, "ok", "キャッシュが新しい（/me なし）");
  await w.run();
  assert.deepEqual(w.stub.log(), []);
  w.t += 300_000;
  assert.equal((await resolve(w, P.a)).kind, "ok");
  assert.deepEqual(markers(w), []);
  await w.run();
  assert.equal(sends(w, a)[id8(1)], "sent");
  // ほかの結果では自分の印だけを消し、別のプロジェクトの印は残す
  await eachCase(([200, 422, 500, "hang"] as const).map((r): [string, () => Promise<void>] => [String(r), async () => {
    const w2 = world();
    await w2.seed(P.a);
    put(w2, P.a, "sa", [queued(w2, id8(1))]);
    mkdirSync(holdDir(w2), { recursive: true });
    const other = join(holdDir(w2), `${filesOf(w2, P.b).holdPrefix}${"0".repeat(32)}.json`);
    writeFileSync(other, JSON.stringify({ v: 1, kind: "failed" }));
    w2.on = (q) => {
      if (q.path !== "/usage/report" || r === 200) return undefined;
      return r === "hang" ? { kind: "hang" } : json({ detail: "no" }, r);
    };
    await w2.run("pa", r === "hang" ? { faults: { beforeHold: nth(2, () => { w2.skew = DRAIN_DEADLINE_MS - 150; }) } } : {});
    assert.deepEqual(kinds(w2), ["failed"]);
    assert.ok(existsSync(other));
  }]));
});

/** n 回目の呼び出しだけで fn を流す。 */
function nth(n: number, fn: () => void): () => void {
  let count = 0;
  return () => { if (++count === n) fn(); };
}

test("drain-hold-human-overlap: POST の応答を待つ間の /me の成功で本体が新しくなっても、後から来た 403 の保留は解けない", async () => {
  for (const order of ["finished-before", "started-before"] as const) {
    const { w, b } = await twoProjects();
    const post = deferred();
    const me = deferred();
    let gateHuman = false;
    w.on = (r) => {
      if (r.path === "/usage/report") return { kind: "gate", wait: post.promise, then: () => json({ detail: "no" }, 403) };
      if (r.path === "/me" && gateHuman) { gateHuman = false; return { kind: "gate", wait: me.promise }; }
      return undefined;
    };
    const run = w.run("pa", { faults: revokeFails("pb") });
    await until(() => posts(w).length === 1);
    gateHuman = order === "started-before";
    const n = meCount(w);
    const human = resolve(w, P.b, { force: true });
    if (order === "finished-before") assert.equal((await human).kind, "ok");
    else await until(() => meCount(w) === n + 1);
    post.resolve();
    await run;
    me.resolve();
    await human;
    assert.equal(stateOfCache(w, P.b), "fresh");
    w.on = null;
    w.stub.requests.splice(0);
    await w.seed(P.c);
    for (const p of ["pa", "pb", "pc"]) await w.run(p);
    assert.equal(posts(w).flat().some((t) => t.session_id === "sb"), false, order);
    w.stub.requests.splice(0);
    await w.run("pb");
    assert.deepEqual(w.stub.log(), [], "B からは /me も 0 回");
    assert.equal(sends(w, b)[id8(2)], "queued");
    assert.equal((await resolve(w, P.b, { force: true })).kind, "ok");
    await w.run("pb");
    assert.equal(sends(w, b)[id8(2)], "sent");
  }
});

/** sending が残った世界を、人の照合と送信役で確かめる。 */
async function checkStuckSending(w: W, ref: string): Promise<void> {
  const limit = Math.max(...markers(w).map((m) => m.until!));
  w.stub.requests.splice(0);
  for (const t of [w.t, limit, limit + 1]) {
    w.t = t;
    await w.run();
  }
  assert.deepEqual(w.stub.log(), [], "時間だけでは解けない");
  w.t = limit;
  assert.equal((await resolve(w, P.a, { force: true })).kind, "ok");
  assert.deepEqual(kinds(w), ["sending"], "until ちょうどに始めた照合では残る");
  w.t = limit + 1;
  assert.equal((await resolve(w, P.a, { force: true })).kind, "ok");
  assert.deepEqual(markers(w), []);
  await w.run();
  assert.equal(sends(w, ref)[id8(1)], "sent");
}

test("drain-hold-crash: POST の送信の後・403 の後で failed を書く前に強制終了すると sending が残り、until を過ぎた後の人の照合だけで解ける", { timeout: 20_000 }, async () => {
  for (const stopAt of ["post", "auth"] as const) {
    const w = world();
    await w.seed(P.a);
    const ref = put(w, P.a, "sa", [queued(w, id8(1))]);
    const env = { ...w.env, CLAUDE_PROJECT_DIR: w.origin("pa") };
    const child = startChild([process.argv[1]], { ...process.env, ISAC_SENDER_CHILD: JSON.stringify({ env, t: w.t, stopAt }) });
    await child.waitLine(/^stopped$/);
    await child.kill();
    assert.deepEqual(kinds(w), ["sending"], stopAt);
    assert.ok(markers(w)[0].until! > w.t + DRAIN_DEADLINE_MS && markers(w)[0].until! <= w.t + DRAIN_DEADLINE_MS + 5_000);
    await checkStuckSending(w, ref);
  }
});

test("drain-hold-fail-write: failed の書き込みと無効化がどちらも失敗すると sending が残る。人の照合の後の削除が失敗すれば保留のまま", async () => {
  const faults: DrainFaults = { identity: () => ({ failHoldFailed: true, failGenReplace: true, failGenUnlink: true }) };
  const { w, a } = await heldA(faults);
  assert.deepEqual(kinds(w), ["sending"]);
  await checkStuckSending(w, a);
  const again = await heldA(faults);
  again.w.t = Math.max(...markers(again.w).map((m) => m.until!)) + 1;
  assert.equal((await resolve(again.w, P.a, { force: true }, storeOf(again.w, P.a, { faults: { failHoldRemove: true } }))).kind, "ok");
  assert.deepEqual(kinds(again.w), ["sending"]);
  again.w.stub.requests.splice(0);
  await again.w.run();
  assert.deepEqual(again.w.stub.log(), []);
});

test("drain-hold-recheck: A の印を取った後、B の鍵を待つ間の変化を、全部取った後に照らし直す", async () => {
  type Row = { origin?: "pa" | "pc"; change(w: W): void | Promise<unknown>; sent: string[]; bAge?: number };
  const rows: Record<string, Row> = {
    "起動元 A が失効": { change: (w) => revoke(w, P.a), sent: [] },
    "対象 A が失効（起動元 C）": { origin: "pc", change: (w) => revoke(w, P.a), sent: ["sb"] },
    "設定の変更": { change: (w) => writeFileSync(join(w.origin("pa"), ".isac.yaml"), "project_id: other\n"), sent: [] },
    "通信失敗の記録": { change: (w) => storeOf(w, P.a).markOffline(w.t), sent: [] },
    "60 秒の期限": { change: (w) => { w.skew = DRAIN_DEADLINE_MS; }, sent: [] },
    "起動元の作り直し": { change: (w) => regen(w, P.a), sent: [] },
    "起動元の所属の変更": { change: (w) => changeTeam(w, P.a, "t9"), sent: [] },
    "B の所属の変更": { change: (w) => changeTeam(w, P.b, "t9"), sent: ["sa"] },
    "B の印の 8 日": { change: (w) => { w.t += 2000; }, sent: ["sa"], bAge: EXPIRE_MS - 1000 },
    "B の印が別の発行": { change: (w) => { put(w, P.b, "sb", [queued(w, id8(2), 1000, { utterance: "other" })]); }, sent: ["sa"] },
    "B の shown が無い": { change: (w) => { put(w, P.b, "sb", [queued(w, id8(2), 1000, { shown: undefined })]); }, sent: ["sa"] },
    "変化なし": { change: () => {}, sent: ["sa", "sb"] },
  };
  await eachCase(Object.entries(rows).map(([name, row]): [string, () => Promise<void>] => [name, async () => {
    const w = world();
    await w.seed(P.a, P.b, P.c);
    const a = put(w, P.a, "sa", [queued(w, id8(1), 2000)]);
    put(w, P.b, "sb", [queued(w, id8(2), row.bAge ?? 1000)]);
    let done = false;
    // POST の時点の印は、起動元と要求に含めるプロジェクトの分だけ（使わなくなった分は消してある）
    let atPost = 0;
    w.on = (r) => { if (r.path === "/usage/report") atPost = markers(w).length; return undefined; };
    await w.run(row.origin ?? "pa", { faults: { beforeHold: async (p) => { if (p === P.b && !done) { done = true; await row.change(w); } } } });
    assert.ok(done, "試験の前提: B の印を取りに行く");
    assert.deepEqual(sids(posts(w).flat()), row.sent);
    const projects = new Set([row.origin ?? "pa", ...row.sent.map((x) => (x === "sa" ? "pa" : "pb"))]);
    assert.equal(atPost, row.sent.length === 0 ? 0 : projects.size);
    assert.deepEqual(markers(w), []);
    assert.equal(sends(w, a)[id8(1)], row.sent.includes("sa") ? "sent" : "queued");
  }]));
});

test("drain-hold-recheck-me: 起動元の鍵を待つ間の失効・設定の変更・期限の到達は /me 0 回", async () => {
  const rows: Record<string, (w: W) => unknown> = {
    "失効": (w) => revoke(w, P.a),
    "設定の変更": (w) => writeFileSync(join(w.origin("pa"), ".isac.yaml"), "project_id: other\n"),
    "期限": (w) => { w.skew = DRAIN_DEADLINE_MS; },
    "通信失敗の記録": (w) => storeOf(w, P.a).markOffline(w.t),
  };
  await eachCase(Object.entries(rows).map(([name, change]): [string, () => Promise<void>] => [name, async () => {
    const { w } = await twoProjects();
    let done = false;
    await w.run("pa", { faults: { beforeHold: async () => { if (!done) { done = true; await change(w); } } } });
    assert.deepEqual(w.stub.log(), []);
    assert.deepEqual(markers(w), []);
  }]));
});

test("drain-hold-write-failure: 保留印を書けなければ通信をしない。2 件目だけが書けなくても 1 件目の印は残さない", async () => {
  for (const broken of [false, true]) {
    const also = broken ? { failGenReplace: true, failGenUnlink: true } : {};
    // /me の前
    {
      const { w, a, b } = await twoProjects();
      await w.run("pa", { faults: { identity: () => ({ failHoldSending: true, ...also }) } });
      assert.deepEqual(w.stub.log(), []);
      assert.deepEqual([sends(w, a)[id8(1)], sends(w, b)[id8(2)], markers(w).length], ["queued", "queued", 0]);
    }
    // POST の前（起動元・2 件目）
    for (const failing of [P.a, P.b]) {
      const { w, a, b } = await twoProjects();
      let afterMe = false;
      await w.run("pa", { faults: {
        afterIdentity: () => { afterMe = true; },
        identity: (p) => (afterMe && p === failing ? { failHoldSending: true, ...also } : undefined),
      } });
      assert.deepEqual(w.stub.log(), ["GET /me"], failing);
      assert.deepEqual([sends(w, a)[id8(1)], sends(w, b)[id8(2)], markers(w).length], ["queued", "queued", 0]);
    }
  }
});

test("drain-hold-race: 事前の確認を通った後続は取得で止まり、/me・POST を出さない。先行の 401 と無効化の失敗の後も保留は残る", async () => {
  const w = world();
  await w.seed(P.a);
  put(w, P.a, "sa", [queued(w, id8(1))]);
  const both = barrier(2);
  const firstHeld = deferred();
  const me = deferred();
  w.on = (r) => (r.path === "/me" ? { kind: "gate", wait: me.promise, then: () => json({ detail: "no" }, 401) } : undefined);
  let calls = 0;
  const lead = w.run("pa", { faults: { ...revokeFails("pa"), beforeHold: async () => { await both(); } } });
  const follow = w.run("pa", { faults: { beforeHold: async () => { calls++; await both(); await firstHeld.promise; } } });
  await until(() => meCount(w) === 1);
  firstHeld.resolve();
  await settles(follow);
  assert.equal(calls, 1);
  me.resolve();
  await settles(lead);
  assert.deepEqual(w.stub.log(), ["GET /me"]);
  assert.deepEqual(kinds(w), ["failed"]);
});

test("drain-hold-unreadable: 壊れた印・読めない drain-hold/ は起動元にも対象にもしない。人の照合でも消えない。一時ファイルは止めない", async () => {
  const marker = (w: W, p: string) => join(holdDir(w), `${filesOf(w, p).holdPrefix}${"0".repeat(32)}.json`);
  for (const [name, project, sent] of [["起動元", P.a, []], ["対象", P.b, ["sa"]]] as const) {
    const { w } = await twoProjects();
    mkdirSync(holdDir(w), { recursive: true });
    writeFileSync(marker(w, project), "{");
    await w.run("pa");
    assert.deepEqual(sids(posts(w).flat()), [...sent], name);
    assert.equal((await resolve(w, project, { force: true })).kind, "ok");
    assert.ok(existsSync(marker(w, project)));
  }
  const { w } = await twoProjects();
  mkdirSync(holdDir(w), { recursive: true });
  chmodSync(holdDir(w), 0o000);
  try {
    await w.run("pa");
    assert.deepEqual(w.stub.log(), []);
  } finally {
    chmodSync(holdDir(w), 0o700);
  }
  writeFileSync(join(holdDir(w), `.${filesOf(w, P.a).holdPrefix}x.tmp`), "{");
  await w.run("pa");
  assert.deepEqual(sids(posts(w).flat()), ["sa", "sb"]);
});

test("drain-config-changed: /me の後に接続先・鍵・プロジェクトが変わると POST 0 回", async () => {
  const rows: Record<string, (w: W) => void> = {
    "接続先": (w) => { w.env.MEMORY_SERVICE_URL = "http://other.test"; },
    "鍵": (w) => { w.env.ISAC_MEMORY_API_KEY = "k-other-SYNTH"; },
    "プロジェクト": (w) => writeFileSync(join(w.origin("pa"), ".isac.yaml"), "project_id: other\n"),
  };
  await eachCase(Object.entries(rows).map(([name, change]): [string, () => Promise<void>] => [name, async () => {
    const { w } = await twoProjects();
    // 設定の読み直しに使う env は、試験の世界の env をそのまま渡す
    const env = { ...w.env, CLAUDE_PROJECT_DIR: w.origin("pa") };
    await drainTestMain(env, [], {
      now: () => w.t, fetch: w.stub.fetch,
      faults: { afterIdentity: () => { const held = w.env; w.env = env; change(w); w.env = held; } },
    });
    assert.deepEqual(w.stub.log(), ["GET /me"]);
  }]));
});

// ---- 422・期限・失敗 ----

/** 複数発言の要求は 422、単独では bad の session_id だけ 422。 */
const splitting = (bad: string[] = [], fail?: (turns: UsageTurnBody[]) => number | undefined) => (r: StubRequest): Reply => {
  if (r.path !== "/usage/report") return undefined;
  const turns = (r.body as { turns: UsageTurnBody[] }).turns;
  const status = fail?.(turns) ?? (turns.length > 1 || bad.includes(turns[0].session_id) ? 422 : undefined);
  return status === undefined ? undefined : json({ detail: "no" }, status);
};
async function three(): Promise<{ w: W; refs: string[] }> {
  const w = world();
  await w.seed(P.a);
  return { w, refs: [1, 2, 3].map((n) => put(w, P.a, `s${n}`, [queued(w, id8(n), 4000 - n * 100)])) };
}
const sendAll = (w: W, refs: string[]) => refs.map((r) => Object.values(sends(w, r))[0]);

test("drain-422-split: 3 件のうち 1 件が単独でも 422 → POST 4 回。切り分けの途中の 500 で打ち切る", async () => {
  const { w, refs } = await three();
  w.on = splitting(["s2"]);
  await w.run();
  assert.equal(posts(w).length, 4);
  assert.deepEqual(sendAll(w, refs), ["sent", "rejected", "sent"]);
  const again = await three();
  again.w.on = splitting([], (t) => (t.length === 1 && t[0].session_id === "s2" ? 500 : undefined));
  await again.w.run();
  assert.equal(posts(again.w).length, 3);
  assert.deepEqual(sendAll(again.w, again.refs), ["sent", "queued", "queued"]);
});

test("drain-422-single: 初めから 1 件の要求が 422 → POST 1 回で rejected", async () => {
  const w = world();
  await w.seed(P.a);
  const ref = put(w, P.a, "sa", [queued(w, id8(1))]);
  w.on = splitting(["sa"]);
  await w.run();
  assert.equal(posts(w).length, 1);
  assert.deepEqual(sends(w, ref), { [id8(1)]: "rejected" });
});

test("drain-422-max: 20 件のまとめが 422 → POST 21 回で 20 件 sent。個別の本文はまとめたときの各発言と同じ", async () => {
  const w = world();
  await w.seed(P.a);
  const ref = put(w, P.a, "sa", Array.from({ length: 20 }, (_, i) => queued(w, id8(i + 1), 5000 - i)));
  w.on = splitting();
  await w.run();
  const sent = posts(w);
  assert.equal(sent.length, 21);
  assert.deepEqual(sent.slice(1).map((p) => p[0]), sent[0]);
  assert.deepEqual([...new Set(Object.values(sends(w, ref)))], ["sent"]);
});

test("drain-422-generation: 個別送信の途中で起動元の世代が変わると残り 0 回。対象の世代だけなら対象の分だけ送らない", async () => {
  for (const target of [P.a, P.b]) {
    const w = world();
    await w.seed(P.a, P.b);
    const a = put(w, P.a, "s1", [queued(w, id8(1), 3000), queued(w, id8(3), 1000)]);
    const b = put(w, P.b, "s2", [queued(w, id8(2), 2000)]);
    const split = splitting();
    let singles = 0;
    w.on = (r) => {
      if (r.path === "/usage/report" && (r.body as { turns: unknown[] }).turns.length === 1 && ++singles === 1) regen(w, target);
      return split(r);
    };
    await w.run("pa");
    if (target === P.a) {
      assert.equal(posts(w).length, 2);
      assert.deepEqual([sends(w, a)[id8(3)], sends(w, b)[id8(2)]], ["queued", "queued"]);
    } else {
      assert.equal(posts(w).length, 3);
      assert.deepEqual([sends(w, a)[id8(1)], sends(w, a)[id8(3)], sends(w, b)[id8(2)]], ["sent", "sent", "queued"]);
    }
  }
});

async function twenty(): Promise<{ w: W; ref: string }> {
  const w = world();
  await w.seed(P.a);
  return { w, ref: put(w, P.a, "sa", Array.from({ length: 20 }, (_, i) => queued(w, id8(i + 1), 5000 - i))) };
}
const allQueued = (w: W, ref: string) => assert.deepEqual([...new Set(Object.values(sends(w, ref)))], ["queued"]);
/** 20 件のまとまりの後ろに 1 件ある（打ち切りを守らないと次の要求が出る）。 */
async function twentyOne(): Promise<{ w: W; ref: string }> {
  const w = world();
  await w.seed(P.a);
  return { w, ref: put(w, P.a, "sa", Array.from({ length: 21 }, (_, i) => queued(w, id8(i + 1), 5000 - i))) };
}
/** 1 回目の利用報告だけを差し替える（2 回目以降は受理するので、打ち切らなければ印が sent になる）。 */
function firstPost(w: W, reply: () => Reply): void {
  let posted = false;
  w.on = (r) => {
    if (r.path !== "/usage/report" || posted) return undefined;
    posted = true;
    return reply();
  };
}

test("drain-stop-codes: 404・405・413・429・500・503・3xx・時間切れは 21 件でも POST 1 回で全件 queued（切り分けず、次のまとまりも送らない）", async () => {
  await eachCase(([404, 405, 413, 429, 500, 503, 302, "hang"] as const).map((code): [string, () => Promise<void>] => [String(code), async () => {
    const { w, ref } = await twentyOne();
    firstPost(w, () => {
      if (code !== "hang") return new Response(null, { status: code });
      // この要求の期限（残り 150 ms）は確定済み。時計を戻して、打ち切りが期限切れに頼らないようにする
      w.skew = 0;
      return { kind: "hang" };
    });
    await w.run("pa", code === "hang" ? { faults: { beforeHold: nth(2, () => { w.skew = DRAIN_DEADLINE_MS - 150; }) } } : {});
    assert.equal(posts(w).length, 1);
    allQueued(w, ref);
    assert.deepEqual(markers(w), []);
    assert.equal(stateOfCache(w, P.a), "fresh");
  }]));
});

test("drain-malformed-200: JSON でない・results が無い・配列でない 200 は 21 件でも POST 1 回で全件 queued", async () => {
  await eachCase(["<html>", "{}", "{\"results\":{}}"].map((body): [string, () => Promise<void>] => [body, async () => {
    const { w, ref } = await twentyOne();
    firstPost(w, () => new Response(body, { status: 200 }));
    await w.run();
    assert.equal(posts(w).length, 1);
    allQueued(w, ref);
  }]));
});

test("drain-offline: 通信失敗の記録がある 30 秒は 0 回。/me の接続失敗で記録する", async () => {
  const { w, ref } = await twenty();
  w.on = (r) => (r.path === "/me" ? { kind: "connect-fail" } : undefined);
  await w.run();
  assert.equal(storeOf(w, P.a).offline(w.t), true);
  assert.deepEqual(markers(w), []);
  w.on = null;
  w.stub.requests.splice(0);
  w.t += 29_999;
  await w.run();
  assert.deepEqual(w.stub.log(), []);
  allQueued(w, ref);
  w.t += 1;
  await w.run();
  assert.deepEqual(w.stub.log(), ["GET /me", "POST /usage/report"]);
});

/** AbortSignal.timeout に渡った値を順に控える。 */
async function timeouts(fn: () => Promise<void>): Promise<number[]> {
  const orig = AbortSignal.timeout;
  const seen: number[] = [];
  AbortSignal.timeout = (ms: number) => { seen.push(ms); return orig.call(AbortSignal, ms); };
  try { await fn(); } finally { AbortSignal.timeout = orig; }
  return seen;
}

test("drain-deadline: 1 要求の期限は残りと 20 秒の短い方。60 秒に達したら次の要求を始めない", async () => {
  for (const left of [null, 5_000]) {
    const { w } = await twenty();
    let posting = false;
    const seen = await timeouts(() => w.run("pa", { faults: {
      beforeHold: nth(2, () => { posting = true; if (left !== null) w.skew = DRAIN_DEADLINE_MS - left; }),
    } }));
    assert.ok(posting);
    const post = seen.at(-1)!;
    if (left === null) assert.ok(post <= USAGE_REQUEST_MS && post > USAGE_REQUEST_MS - 500, `${post}`);
    else assert.ok(post > 0 && post <= left, `${post}`);
  }
  const { w, ref } = await twenty();
  const second = put(w, P.a, "sa2", [queued(w, id8(99), 10)]);
  w.on = (r) => { if (r.path === "/usage/report") w.skew = DRAIN_DEADLINE_MS; return undefined; };
  await w.run();
  assert.equal(posts(w).length, 1);
  assert.deepEqual([...new Set(Object.values(sends(w, ref)))], ["sent"]);
  assert.deepEqual(sends(w, second), { [id8(99)]: "queued" });
});

test("drain-expire-before-send: 起動の後、POST の前（個別送信の途中も）に 8 日に達した印は送らない", async () => {
  for (const split of [false, true]) {
    const w = world();
    await w.seed(P.a);
    const young = put(w, P.a, "s1", [queued(w, id8(1), 1000)]);
    const old = put(w, P.a, "s2", [queued(w, id8(2), EXPIRE_MS - 5000)]);
    const s = splitting();
    w.on = (r) => {
      if (split && r.path === "/usage/report") {
        if ((r.body as { turns: unknown[] }).turns.length > 1) w.t += 10_000;
        return s(r);
      }
      if (!split && r.path === "/me") w.t += 10_000;
      return undefined;
    };
    await w.run();
    // 個別送信は古い順なので、まとめの 422 の後に古い印が期限に達して送られない
    assert.deepEqual(posts(w).at(-1)!.map((t) => t.session_id), ["s1"]);
    assert.equal(posts(w).length, split ? 2 : 1);
    assert.deepEqual([sends(w, young)[id8(1)], sends(w, old)[id8(2)]], ["sent", "queued"]);
  }
});

// ---- 照合と反映 ----

test("drain-mixed-results: accepted・rejected・欠落・逆順・未知の組を混ぜる。次の回は欠落した 1 件だけを同じ内容で送る", async () => {
  const { w, refs } = await three();
  w.on = (r) => {
    if (r.path !== "/usage/report") return undefined;
    const t = (r.body as { turns: UsageTurnBody[] }).turns;
    if (t.length !== 3) return undefined;
    return json({ results: [
      { turn: "ffffffff", session_id: "nobody", result: "accepted" },
      { turn: t[1].turn, session_id: t[1].session_id, result: "rejected" },
      { turn: t[0].turn, session_id: t[0].session_id, result: "accepted" },
    ] });
  };
  await w.run();
  assert.deepEqual(sendAll(w, refs), ["sent", "rejected", "queued"]);
  await w.run();
  assert.equal(posts(w).length, 2);
  assert.deepEqual(posts(w)[1], [posts(w)[0][2]]);
});

test("drain-lost-response: 受理の後に接続を切ると、次の回に同じ内容を送り、受理は印ごとに 1 件", async () => {
  const { w, refs } = await three();
  w.on = (r) => (r.path === "/usage/report" ? "lost" : undefined);
  await w.run();
  assert.deepEqual(sendAll(w, refs), ["queued", "queued", "queued"]);
  w.on = null;
  put(w, P.a, "s4", [queued(w, id8(4), 10_000)]);
  await w.run();
  const [first, second] = posts(w);
  for (const t of first) assert.deepEqual(second.find((x) => x.session_id === t.session_id), t);
  assert.equal(second.length, 4);
  assert.equal(w.accepted.size, 4);
  assert.deepEqual(sendAll(w, refs), ["sent", "sent", "sent"]);
});

const HOLDER = fileURLToPath(new URL("../test/fixtures/lock-holder.mjs", import.meta.url));

test("drain-mark-locked: 受理の後に別プロセスが鍵を持つと queued のまま。次の回で sent、受理は 1 件", async () => {
  const w = world();
  await w.seed(P.a);
  const ref = put(w, P.a, "sa", [queued(w, id8(1))]);
  const gate = deferred();
  w.on = (r) => (r.path === "/usage/report" ? { kind: "gate", wait: gate.promise, then: () => {
    for (const t of (r.body as { turns: UsageTurnBody[] }).turns) w.accepted.add(keyOf(t.session_id, t.turn));
    return allAccepted(r.body as never);
  } } : undefined);
  const run = w.run();
  await until(() => posts(w).length === 1);
  const child = startChild([HOLDER, lockFile(w.paths, "session", ref)]);
  await child.waitLine(/^locked$/);
  gate.resolve();
  await settles(run, 4000);
  assert.deepEqual(sends(w, ref), { [id8(1)]: "queued" });
  await child.kill();
  w.on = null;
  await w.run();
  assert.deepEqual(sends(w, ref), { [id8(1)]: "sent" });
  assert.equal(w.accepted.size, 1);
});

test("drain-mark-recheck: 応答を待つ間に持ち主の合わない内容・別の発行に置き換わったら反映せず、バイト列も変えない", async () => {
  for (const how of ["owner", "utterance"] as const) {
    const w = world();
    await w.seed(P.a);
    const ref = put(w, P.a, "sa", [queued(w, id8(1))]);
    let after = "";
    w.on = (r) => {
      if (r.path !== "/usage/report") return undefined;
      const s = JSON.parse(sessionText(w, ref)) as SessionState;
      if (how === "owner") s.httpSessionId = "someone";
      else s.turns[id8(1)].utterance = "another";
      writeSession(w.paths, ref, s);
      after = sessionText(w, ref);
      return undefined;
    };
    await w.run();
    assert.equal(sessionText(w, ref), after, how);
  }
});

test("drain-mark-failure-isolated: 1 つのセッションの反映の書き込みが失敗しても、ほかは sent", async () => {
  const { w, refs } = await three();
  const orig = fs.renameSync;
  w.on = (r) => {
    if (r.path !== "/usage/report") return undefined;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).endsWith(`${refs[1]}.json`)) throw Object.assign(new Error("EIO"), { code: "EIO" });
      orig(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    return undefined;
  };
  try {
    await w.run();
  } finally {
    fs.renameSync = orig;
    syncBuiltinESMExports();
  }
  assert.deepEqual(sendAll(w, refs), ["sent", "queued", "sent"]);
});

test("drain-concurrent: 同じ印を先に集めた後続は、先行が送った後で読み直して送らず、受理は印ごとに 1 件", async () => {
  const { w, a, b } = await twoProjects();
  const collected = deferred();
  const go = deferred();
  let first = true;
  const follow = w.run("pa", { faults: { beforeHold: async () => { if (first) { first = false; collected.resolve(); await go.promise; } } } });
  await settles(collected.promise);
  await w.run("pa");
  go.resolve();
  await settles(follow);
  assert.equal(posts(w).length, 1);
  assert.equal(meCount(w), 2);
  assert.equal(w.accepted.size, 2);
  assert.deepEqual([sends(w, a)[id8(1)], sends(w, b)[id8(2)]], ["sent", "sent"]);
  assert.deepEqual(markers(w), []);
});

test("drain-concurrent: 並行する 2 つの送信役が同じ印を POST し、先行の受理後に応答が失われても、本文は同じで受理は 1 件、最後は sent", async () => {
  const w = world();
  await w.seed(P.a);
  const ref = put(w, P.a, "sa", [queued(w, id8(1))]);
  const collected = deferred();
  const go = deferred();
  let holds = 0;
  // 後続は候補を集めて /me を終え、POST の保留印を取る直前（2 回目の取得）で待つ
  const follow = w.run("pa", { faults: { beforeHold: async () => { if (++holds === 2) { collected.resolve(); await go.promise; } } } });
  await settles(collected.promise);
  firstPost(w, () => "lost");
  await w.run("pa");
  assert.equal(posts(w).length, 1);
  assert.deepEqual(sends(w, ref), { [id8(1)]: "queued" }, "試験の前提: 先行は応答を受け取れていない");
  assert.equal(w.accepted.size, 1, "試験の前提: 先行の分は受理されている");
  go.resolve();
  await settles(follow);
  assert.equal(posts(w).length, 2, "後続も同じ印を POST する");
  assert.deepEqual(posts(w)[1], posts(w)[0]);
  assert.equal(w.accepted.size, 1);
  assert.deepEqual(sends(w, ref), { [id8(1)]: "sent" });
  assert.deepEqual(markers(w), []);
});

test("drain-concurrent: 起点の違う 2 つの送信役が保留印を取り合うと双方が見送り、次の 1 つで届く", async () => {
  const { w, a, b } = await twoProjects();
  // 1 回目は /me の前の起動元、2 回目は POST の 1 件目、3 回目は 2 件目。どれも双方が揃ってから進む
  const steps = [barrier(2), barrier(2), barrier(2)];
  const bothFailed = barrier(2);
  let failed = 0;
  const faults = (): DrainFaults => {
    let holds = 0;
    return {
      beforeHold: async () => { await steps[holds++](); },
      beforeHoldCleanup: async () => { failed++; await bothFailed(); },
    };
  };
  await Promise.all([w.run("pa", { faults: faults() }), w.run("pb", { faults: faults() })]);
  assert.equal(failed, 2, "双方が 2 件目を取れない");
  assert.equal(meCount(w), 2);
  assert.equal(posts(w).length, 0);
  assert.equal(w.accepted.size, 0);
  assert.deepEqual([sends(w, a)[id8(1)], sends(w, b)[id8(2)]], ["queued", "queued"]);
  assert.deepEqual(markers(w), []);
  await w.run("pa");
  assert.equal(w.accepted.size, 2);
  assert.deepEqual([sends(w, a)[id8(1)], sends(w, b)[id8(2)]], ["sent", "sent"]);
});

// ---- 対象の選び方 ----

test("drain-skip-matrix: 作成時の禁止と送信時の禁止の 4 通り。作成時の禁止は別プロジェクトの送信役からも送らない", async () => {
  for (const created of [false, true]) {
    for (const sending of [false, true]) {
      const w = world();
      await w.seed(P.a, P.b);
      const ref = put(w, P.a, "sa", [queued(w, id8(1), 1000, created ? { send: "skip", skipUsage: true } : {})]);
      if (sending) w.env.ISAC_SKIP_USAGE_SEND = "1";
      await w.run("pb");
      const label = `${created} ${sending}`;
      assert.equal(posts(w).length, !created && !sending ? 1 : 0, label);
      if (sending) assert.deepEqual(w.stub.log(), [], label);
      delete w.env.ISAC_SKIP_USAGE_SEND;
      await w.run("pb");
      assert.equal(sends(w, ref)[id8(1)], created ? "skip" : "sent", label);
    }
  }
});

test("drain-unshown-stop-none: 案内の表示を記録していない印は、検索して Stop → 報告 → Stop で forced・queued になっても送らない", async () => {
  const w = world();
  const sim = new World(w.global);
  const ids = idsOf("s1");
  // 発行だけする（World は案内の表示を記録するので使わない）。recordGuidanceShown は呼ばない
  const hctx = withBoundary(handleContext(w.paths, ids), humanBody());
  const issued = await handleDetailed(hctx, simplePorts(["abcd1234"]), event(ids.sessionId, humanBody(), T0));
  assert.equal(issued.issued?.turn, "abcd1234", "試験の前提: 案内は出る");
  assert.equal(sim.state()!.turns.abcd1234.shown, undefined, "発行の時点では shown を付けない");
  // 検索した印は shown が無くても止める。報告の後の Stop で確定する
  await sim.run([
    { op: "find", turn: "abcd1234", scene: ["m1"], extra: [] }, { event: "turn_ended" },
    { op: "report", turn: "abcd1234", use: ["m1"], skip: [], unread: "rest" }, { event: "turn_ended" },
  ]);
  assert.equal(sim.obs.blocks.length, 1, "試験の前提: 最初の Stop は報告を促す");
  const t = sim.state()!.turns.abcd1234;
  assert.deepEqual([t.status, t.send, t.shown], ["forced", "queued", undefined]);
  w.t = T0 + 60_000;
  await w.seed("demo");
  await w.run("demo");
  assert.deepEqual(w.stub.log(), []);
  assert.equal(sim.state()!.turns.abcd1234.send, "queued");
});

test("drain-shown-late / drain-nothing: 対象が無い・shown が無いだけなら HTTP 0 回。後から出力を記録した印は次の回で送る", async () => {
  const w = world();
  await w.seed(P.a);
  await w.run();
  assert.deepEqual(w.stub.log(), []);
  const t = queued(w, id8(1), 1000, { shown: undefined });
  const ref = put(w, P.a, "sa", [t]);
  await w.run();
  assert.deepEqual(w.stub.log(), []);
  const before = JSON.parse(sessionText(w, ref)) as SessionState;
  const ctx = handleContext(w.paths, idsOf("sa"), { now: () => w.t });
  assert.ok(await recordGuidanceShown(ctx, { sessionRef: ref, turn: t.turn, createdAt: t.createdAt, utterance: t.utterance }));
  assert.equal((JSON.parse(sessionText(w, ref)) as SessionState).updatedAt, before.updatedAt);
  await w.run();
  assert.deepEqual(sends(w, ref), { [id8(1)]: "sent" });
});

test("drain-skipped-not-collected: 巡回で鍵を取れず飛ばしたセッションは、直後に鍵が空いてもその回は送らない", async () => {
  const { w, a, b } = await twoProjects();
  const file = lockFile(w.paths, "session", a);
  mkdirSync(w.paths.locks, { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=0");
  db.exec("BEGIN IMMEDIATE");
  let held = true;
  // 巡回の後に最初に本人のキャッシュを見る所で鍵を放す
  await w.run("pa", { faults: { identity: () => { if (held) { held = false; db.exec("ROLLBACK"); db.close(); } return undefined; } } });
  assert.equal(held, false);
  assert.deepEqual(sids(posts(w).flat()), ["sb"]);
  assert.deepEqual([sends(w, a)[id8(1)], sends(w, b)[id8(2)]], ["queued", "sent"]);
});

test("drain-corrupt-mixed: 持ち主の合わない・時刻の壊れた・v:2 のファイルを混ぜても正常な印だけを送り、壊れた分は変えない", async () => {
  const { w, refs } = await three();
  const files = refs.map((r) => join(w.paths.sessions, `${r}.json`));
  const owner = JSON.parse(readFileSync(files[0], "utf8"));
  writeFileSync(files[0], JSON.stringify({ ...owner, httpSessionId: "other" }));
  const time = JSON.parse(readFileSync(files[1], "utf8"));
  writeFileSync(files[1], JSON.stringify({ ...time, updatedAt: "bad" }));
  const v2 = join(w.paths.sessions, `${"e".repeat(64)}.json`);
  writeFileSync(v2, JSON.stringify({ v: 2 }));
  const before = [files[0], files[1], v2].map((f) => readFileSync(f, "utf8"));
  await w.run();
  assert.deepEqual(sids(posts(w).flat()), ["s3"]);
  assert.deepEqual([files[0], files[1], v2].map((f) => readFileSync(f, "utf8")), before);
});

test("drain-expired-log: 未送信の損失 2 件は 1 行（count:2、0600）。ほかの破棄・書き戻しの失敗・2 回目は 0 行で、印や本人は残さない", async () => {
  const log = (w: W) => join(w.global, "logs", "runtime-usage.log");
  const setup = async () => {
    const w = world();
    await w.seed(P.a);
    put(w, P.a, "sa", [queued(w, id8(1), EXPIRE_MS), queued(w, id8(2), EXPIRE_MS)]);
    put(w, P.a, "sb", [
      queued(w, id8(3), EXPIRE_MS, { send: "sent" }), queued(w, id8(4), EXPIRE_MS, { send: "skip", skipUsage: true }),
      queued(w, id8(5), EXPIRE_MS, { shown: undefined }),
    ]);
    return w;
  };
  const failing = await setup();
  await failing.run("pa", { faults: { store: { failWrite: true } } });
  assert.equal(existsSync(log(failing)), false);
  const w = await setup();
  await w.run();
  await w.run();
  const lines = readFileSync(log(w), "utf8").split("\n").filter((l) => l !== "");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), { at: iso(w.t), reason: "expired", count: 2 });
  assert.equal(statSync(log(w)).mode & 0o777, 0o600);
  const all = lines.join("") + w.diags.join("");
  for (const secret of [id8(1), "user:u1", w.dir, KEY, URL_]) assert.equal(all.includes(secret), false, secret);
});

test("drain-worker / drain-lock-unsupported: 要約のワーカーの中・排他を使えないときは状態も予約も HTTP も変わらない", async () => {
  for (const how of ["worker", "lock"] as const) {
    const w = world();
    await w.seed(P.a);
    const ref = put(w, P.a, "sa", [queued(w, id8(1), DELAY_MS + 1, { status: "open", send: "none", finalizedAt: null, report: null })]);
    const reservation = reserve(w, "f".repeat(64), id8(9));
    const before = [sessionText(w, ref), readFileSync(reservation, "utf8")];
    if (how === "worker") w.env.ISAC_AUTO_SUMMARY_WORKER = "1";
    else unlinkSync(lockSupportFile(w.paths));
    await w.run();
    assert.deepEqual([sessionText(w, ref), readFileSync(reservation, "utf8")], before, how);
    assert.deepEqual(w.stub.log(), []);
  }
});

test("旧世代の確定・期限・禁止分と再送は元の版の drain に限る", async () => {
  const w = world();
  await w.seed(P.a);
  const originHash = "c".repeat(64), versionHash = "d".repeat(64);
  const ref = put(w, P.a, "demo", [
    queued(w, id8(1)), queued(w, id8(2), EXPIRE_MS),
    queued(w, id8(3), DELAY_MS + 1, { status: "open", send: "none", finalizedAt: null, report: null }),
    queued(w, id8(4), 1000, { send: "skip", skipUsage: true }),
  ], { originHash });
  const root = join(w.global, "state/runtime"), index = routeIndex(AGENT, "demo");
  for (const name of ["refs", "routes"]) mkdirSync(join(root, name));
  writeFileSync(join(root, "refs", ref), "index=" + index + "\n");
  writeFileSync(join(root, "routes", index),
    `format=1\nroute=v1\norigin=${originHash}\nversion=${versionHash}\ngeneration=initial\nref=${ref}\n`);
  writeFileSync(join(root, "v1-control"), "on " + "a".repeat(32) + "\n");
  const before = sessionText(w, ref);
  await w.run(P.a, { versionHash: "b".repeat(64), sweepOnly: true });
  assert.equal(sessionText(w, ref), before);
  await w.run(P.a, { versionHash, sweepOnly: true });
  assert.deepEqual(sends(w, ref), { [id8(1)]: "queued", [id8(3)]: "queued", [id8(4)]: "skip" });
  assert.equal(w.stub.requests.length, 0);
  await w.run(P.a, { versionHash });
  assert.deepEqual(posts(w).flat().map(t => t.turn).sort(), [id8(1), id8(3)]);
  assert.deepEqual(sends(w, ref), { [id8(1)]: "sent", [id8(3)]: "sent", [id8(4)]: "skip" });
});

test("非常停止を挟む /me・報告の応答で本人・保留印・送信待ちを変えない", async () => {
  for (const path of ["/me", "/usage/report"]) for (const code of [401, 403, 200]) {
    const w = world();
    await w.seed(P.a);
    const ref = put(w, P.a, "demo", [queued(w, id8(1))]);
    const before = sessionText(w, ref), gen = storeOf(w, P.a).genNow();
    let active = true;
    w.on = q => {
      if (q.path !== path) return;
      active = false;
      return code === 200 ? undefined : json({}, code);
    };
    await w.run(P.a, { allowed: () => active });
    assert.equal(active, false);
    assert.equal(storeOf(w, P.a).genNow(), gen);
    assert.deepEqual(kinds(w), ["sending"]);
    assert.equal(sessionText(w, ref), before);
  }
});

test("非常停止が本人の保存の鍵待ちと重なるとキャッシュも保留印も残す", async () => {
  const w = world();
  await w.seed(P.a);
  const files = filesOf(w, P.a);
  const old = readFileSync(files.body);
  const h = await storeOf(w, P.a).hold(w.t + 100);
  assert.ok(h);
  const db = new DatabaseSync(lockFile(w.paths, "cache", files.lockKey));
  db.exec("BEGIN IMMEDIATE");
  let active = true;
  const store = identityStore({ ...w.paths, allowed: () => active }, storeCfg(w, P.a), {
    deadline: () => Date.now() + 3000,
    clock: () => {
      // deadline は固定。時刻を最初に求めるのは競合を検出したとき。
      if (active) { active = false; db.exec("ROLLBACK"); }
      return Date.now();
    },
  });
  try {
    const r = store.read(w.t);
    assert.equal(await store.save(r.identity!, w.t, r.stamp), "rejected");
    assert.equal(active, false);
    store.dropHolds([h.name]);
    assert.deepEqual(kinds(w), ["sending"]);
    assert.deepEqual(readFileSync(files.body), old);
  } finally { db.close(); }
});

for (const missing of ["runtime", "current", "unreadable"]) test(
  "送信直前に他版へ替わり " + missing + " を確認できなくても自版の次のバッチを送る", async () => {
    const w = world();
    await w.seed(P.a);
    const root = join(w.global, "state/runtime"), runtime = join(w.global, "runtime");
    const versionHash = "a".repeat(64), originHash = "c".repeat(64);
    for (const name of ["refs", "routes"]) mkdirSync(join(root, name));
    writeFileSync(join(root, "v1-control"), "on initial\n");
    if (missing !== "runtime") mkdirSync(runtime);
    if (missing === "unreadable") writeFileSync(join(runtime, "current"), versionHash + "\n", { mode: 0 });
    function pin(sid: string, turns: TurnRecord[]) {
      const ref = put(w, P.a, sid, turns, { originHash });
      const index = routeIndex(AGENT, sid);
      writeFileSync(join(root, "refs", ref), "index=" + index + "\n");
      const route = (version: string) => writeFileSync(join(root, "routes", index),
        `format=1\nroute=v1\norigin=${originHash}\nversion=${version}\ngeneration=initial\nref=${ref}\n`);
      route(versionHash);
      return { ref, route };
    }
    const first = pin("first", Array.from({ length: 20 }, (_, i) => queued(w, id8(i), 2000)));
    const next = pin("next", [queued(w, id8(21))]);
    const before = sessionText(w, first.ref);
    let changed = false, blocked = false;
    await w.run(P.a, { versionHash, faults: { afterIdentity() {
      first.route("b".repeat(64));
      changed = true;
    } }, fetch: async (url, init) => {
      if (String(url).endsWith("/usage/report") &&
          JSON.parse(String(init?.body)).turns.some((t: UsageTurnBody) => t.session_id !== "next")) {
        blocked = true;
        throw Error("他版の送信を遮断");
      }
      return w.stub.fetch(url, init);
    } });
    assert.ok(changed && !blocked);
    assert.deepEqual(w.diags.filter(d => d.endsWith(":ERROR")), []);
    assert.deepEqual(posts(w).map(sids), [["next"]]);
    assert.equal(sends(w, next.ref)[id8(21)], "sent");
    assert.equal(sessionText(w, first.ref), before);
  });

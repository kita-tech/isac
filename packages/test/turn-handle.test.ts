// イベントの処理（packages/runtime/src/turn/handle.ts）。偽の ports と一時ディレクトリの本物の状態・排他で、
// events.md「発言時の案内」の B5〜B9 の表、背景の通知、印の発行（本人をまたぐ重複の防止・予約の索引の隔離・発言の入れ替わり）、
// 送信禁止の印、状態の隔離、経路とセッションの両方に書けない障害、Stop の鍵の時間切れ、予約の掃除を確かめる。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();
const { DatabaseSync } = await import("node:sqlite");

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  GUIDANCE_TEXT, beginBoundary, handle, handleDetailed, pruneReservations, recordGuidanceShown, type Boundary, type ContextResult, type HandleContext,
  type HandlePorts, type RouteContext, type StatusOutcome,
} from "../runtime/src/turn/handle";
import type { Capabilities, Effect, EnqueuedTurn, EventBody, EventV1, SessionBinding, SessionState } from "../runtime/src/turn/model";
import { principalKey, routeIndex, sessionRef } from "../runtime/src/turn/ids";
import {
  StoreCrash, lockFile, readPrincipal, readRoute, readSession, statePaths, writeRoute, writeSession, type StatePaths,
} from "../runtime/src/turn/store";
import { applyFind, applyReport } from "../runtime/src/turn/transition";
import { withBoundary } from "./fixtures/scenario-world";
import { boundaryJson, withWriteFaults } from "./fixtures/write-faults";
import { createClient } from "../client/src/client";
import { executeTurn, type TurnContext, type TurnResult } from "../runtime/src/turn/turnops";

const T0 = Date.parse("2026-12-15T00:00:00Z");
const BIND: SessionBinding = {
  url: "http://stub.test", keyFingerprint: "fp1", originHash: "o1", agent: "claude-code", projectId: "demo",
  principal: "user:u1", teamId: null,
};
const ALL_CAPS: Capabilities = {
  sessionStart: true, userMessage: true, toolEvents: false, transcript: false, turnEnd: true, turnCommands: true,
  blockCompletion: true, contextInjection: true,
};
const T1 = { id: "t1", content: "設定の優先順を直す", review_flag: null };
const M1 = { id: "m1", content: "接続先は端末の設定から決める。", headline: "接続先の決め方", review_flag: "needs_review" };
const OK: ContextResult = { kind: "ok", todos: [T1], reviewIds: ["m1"], memories: [M1] };
const OK_EMPTY: ContextResult = { kind: "ok", todos: [], reviewIds: [], memories: [] };

const dirs: string[] = [];
test.after(() => {
  for (const d of dirs) {
    try { chmodSync(join(d, "state", "runtime", "v1", "routes"), 0o700); } catch { /* 無い */ }
    try { chmodSync(join(d, "state", "runtime", "v1", "sessions"), 0o700); } catch { /* 無い */ }
    rmSync(d, { recursive: true, force: true });
  }
});

type Calls = { binding: number; context: number; compat: number; status: number; mask: number; random: number };
type PortsOpts = {
  binding?: () => SessionBinding | "unknown" | "denied";
  context?: (mode: "index" | "summary", q: string) => Promise<ContextResult> | ContextResult;
  compatGet?: ((q: string) => Promise<ContextResult> | ContextResult) | null;
  showStatus?: (() => Promise<StatusResult> | StatusResult) | null;
  mask?: (t: string) => Promise<string> | string;
  random?: string[] | (() => string);
};

type Sent = Omit<Effect, "enqueue"> & { enqueue: EnqueuedTurn[] };
type StatusResult = { ok: boolean; authFailed: boolean; outcome: StatusOutcome };
const ORIGIN = "/synthetic/origin-a";

type Env = {
  dir: string; paths: StatePaths; calls: Calls; held: { n: number; sessions: number; maxSessions: number }; trace: string[];
  ctx: HandleContext; ports: HandlePorts; sessionId: string; ref: string; pk: string;
  /** Effect の enqueue を、このイベントで送信待ちに入った印（queued）に置き換えて返す（Effect の enqueue は毎回検査する）。 */
  send(body: EventBody, o?: { ctx?: Partial<HandleContext>; boundary?: Boundary }): Promise<Sent>;
  state(): SessionState | null;
  diags: unknown[];
  /** 今の無効化の世代（ctx.gen.now() が返す値）。試験から書き換える */
  gen: { v: string | null };
};

/** 状態の置き場所を共有して、別のセッション（sessionId）の環境を作る。 */
function mkEnv(o: { dir?: string; sessionId?: string; ports?: PortsOpts; caps?: Partial<Capabilities>; mode?: "index" | "summary"; ctx?: Partial<HandleContext> } = {}): Env {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "isac-handle-"));
  if (!o.dir) dirs.push(dir);
  const paths = statePaths(dir);
  const sessionId = o.sessionId ?? "s1";
  const ref = sessionRef({ url: BIND.url, principal: BIND.principal, projectId: "demo", agent: "claude-code", sessionId });
  const pk = principalKey(BIND);
  const calls: Calls = { binding: 0, context: 0, compat: 0, status: 0, mask: 0, random: 0 };
  const held = { n: 0, sessions: 0, maxSessions: 0 };
  const trace: string[] = [];
  const diags: unknown[] = [];
  const gen = { v: "g1" as string | null };
  const p = o.ports ?? {};
  const seq = Array.isArray(p.random) ? [...p.random] : null;
  /** ports は鍵を持たない状態でだけ呼ばれること */
  const free = (what: string) => assert.equal(held.n, 0, `${what} を鍵を持ったまま呼んだ`);
  const ports: HandlePorts = {
    binding: async () => { free("binding"); calls.binding++; return p.binding ? p.binding() : { ...BIND }; },
    context: async (mode, q) => { free("context"); calls.context++; return p.context ? p.context(mode, q) : OK; },
    mask: async (t) => { free("mask"); calls.mask++; return p.mask ? p.mask(t) : t; },
    random8: () => {
      calls.random++;
      if (typeof p.random === "function") return p.random();
      if (seq) return seq.length > 1 ? seq.shift()! : seq[0];
      return "abcd1234";
    },
  };
  if (p.compatGet !== null) {
    ports.compatGet = async (q) => { free("compatGet"); calls.compat++; return p.compatGet ? p.compatGet(q) : OK; };
  }
  if (p.showStatus !== null) {
    ports.showStatus = async () => { free("showStatus"); calls.status++; return p.showStatus ? p.showStatus() : { ok: true, authFailed: false, outcome: "ok" }; };
  }
  const ctx: HandleContext = {
    paths, capabilities: { ...ALL_CAPS, ...o.caps }, mode: o.mode ?? "index", routeIndex: routeIndex("claude-code", sessionId),
    session: { ref, principalKey: pk, httpSessionId: sessionId, projectId: "demo" }, origin: ORIGIN, originHash: BIND.originHash,
    combo: "c1", gen: { start: "g1", now: () => gen.v }, stillValid: () => true,
    skipUsage: false, promptGen: null, now: () => T0, deadline: Date.now() + 60_000,
    lock: {
      now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), pollMs: 2,
      trace: (e) => {
        trace.push(`${e.kind}:${e.name}`);
        held.n += e.kind === "acquire" ? 1 : -1;
        if (e.name === "session") {
          held.sessions += e.kind === "acquire" ? 1 : -1;
          held.maxSessions = Math.max(held.maxSessions, held.sessions);
        }
      },
    },
    maxWaitMs: 2000, diag: (d) => diags.push(d), ...o.ctx,
  };
  const env: Env = {
    dir, paths, calls, held, trace, ctx, ports, sessionId, ref, pk, diags, gen,
    send: async (body, so) => {
      // Claude の入口の役: 区切りの発言で世代を記録してから handle に渡し、index の案内は出力できたとみなして shown を記録する
      const c = withBoundary({ ...ctx, ...so?.ctx }, body);
      const { effect, queued, issued: guided } = await handleDetailed(c, ports, ev(sessionId, body), so?.boundary ? { boundary: so.boundary } : undefined);
      if (guided) await recordGuidanceShown(c, guided);
      // IF-02 の Effect: 送信待ちに入った印があれば "usage" だけ、無ければ空。summary は返さない
      assert.deepEqual(effect.enqueue, queued.length > 0 ? ["usage"] : []);
      return { ...effect, enqueue: queued };
    },
    state: () => { const r = readSession(paths, ref); return r.kind === "ok" ? r.value : null; },
  };
  return env;
}

function ev(sessionId: string, body: EventBody): EventV1 {
  return { v: 1, agent: "claude-code", sessionId, projectId: "demo", occurredAt: new Date(T0).toISOString(), body };
}
const human = (text = "設定の優先順を見直したい", statusRequested = false): EventBody =>
  statusRequested ? { kind: "user_message", text, origin: "human", statusRequested: true } : { kind: "user_message", text, origin: "human" };
const notify: EventBody = { kind: "user_message", text: "背景の処理が終わりました", origin: "notification" };
const stop: EventBody = { kind: "turn_ended", stopHookActive: false };
/** root はファイルの権限（chmod 000）を無視して読めるので、読めなくする試験は意味を持たない（CI は root でない）。 */
const ROOT_SKIP = typeof process.getuid === "function" && process.getuid() === 0
  ? "root はファイルの権限を無視するので、chmod 000 で読めなくする試験は意味を持たない（CI は root でない）" : false;
const started = (reason: "startup" | "clear" | "compact" | "resume"): EventBody => ({ kind: "session_started", reason });

/** 印を発行し、その印を返す。 */
async function issued(env: Env, text?: string): Promise<string> {
  const e = await env.send(human(text));
  assert.equal(e.guidance?.mode, "index", JSON.stringify(e));
  return (e.guidance as { turn: string }).turn;
}

/** cond が真になるまで待つ（2 秒で失敗。試験が止まらないように）。 */
async function until(cond: () => boolean): Promise<void> {
  const end = Date.now() + 2000;
  while (!cond()) {
    if (Date.now() > end) throw new Error("待ちが時間切れになりました");
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** 同じプロセスの別の接続で鍵を持つ。 */
function hold(file: string): { release(): void } {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=0");
  db.exec("BEGIN IMMEDIATE");
  return { release() { db.exec("ROLLBACK"); db.close(); } };
}

// ---- 通常の発行と Stop ----

test("index: 発言で印を発行し、todo を injected に足し、Stop は検索前なら find で 1 回だけ止め、次は missing で確定する", async () => {
  const env = mkEnv();
  const e = await env.send(human());
  assert.deepEqual(e, { guidance: { mode: "index", sessionRef: env.ref, turn: "abcd1234", todos: [T1], reviewCount: 1 }, enqueue: [] });
  const s = env.state()!;
  assert.equal(s.latest, "abcd1234");
  assert.deepEqual(s.injected, ["t1"]);
  assert.deepEqual(s.seen, []);
  const route = readRoute(env.paths, env.ctx.routeIndex);
  assert.ok(route.kind === "ok" && route.value.stopTurn === "abcd1234" && route.value.sessionRef === env.ref);
  const pr = readPrincipal(env.paths, env.pk);
  assert.ok(pr.kind === "ok" && pr.value.reserved.abcd1234.sessionRef === env.ref);
  assert.deepEqual(await env.send(stop), { block: { turn: "abcd1234", reason: "find" }, enqueue: [] });
  assert.deepEqual(await env.send(stop), { enqueue: [{ sessionRef: env.ref, turn: "abcd1234" }] });
  assert.equal(env.state()!.turns.abcd1234.status, "missing");
  assert.equal(env.state()!.latest, null);
  assert.deepEqual(await env.send(stop), { enqueue: [] }, "確定後の Stop は何もしない");
});

test("Stop: 検索後なら report で止める。turnCommands:false・blockCompletion:false では止めずに missing", async () => {
  const env = mkEnv();
  const turn = await issued(env);
  const s = env.state()!;
  writeSession(env.paths, env.ref, applyFind(s, turn, { scene: [{ id: "m1", headline: "h", review_flag: null, scenes: ["design"] }], extra: [] }, ["design"], T0).state);
  assert.deepEqual((await env.send(stop)).block, { turn, reason: "report" });

  for (const caps of [{ turnCommands: false }, { blockCompletion: false }]) {
    const e2 = mkEnv();
    const t2 = await issued(e2);
    const r = await e2.send(stop, { ctx: { capabilities: { ...ALL_CAPS, ...caps } } });
    assert.deepEqual(r, { enqueue: [{ sessionRef: e2.ref, turn: t2 }] }, JSON.stringify(caps));
    assert.equal(e2.state()!.turns[t2].status, "missing");
  }
});

test("Stop: 報告のある印は reported で確定して送信待ちに入れる", async () => {
  const env = mkEnv();
  const turn = await issued(env);
  let s = applyFind(env.state()!, turn, { scene: [{ id: "m1", headline: "h", review_flag: null, scenes: ["design"] }], extra: [] }, ["design"], T0).state;
  const r = applyReport(s, turn, { use: ["m1"], skip: [], unread: "rest" }, T0);
  assert.ok("state" in r);
  s = r.state;
  writeSession(env.paths, env.ref, s);
  assert.deepEqual(await env.send(stop), { enqueue: [{ sessionRef: env.ref, turn }] });
  assert.equal(env.state()!.turns[turn].status, "reported");
});

// ---- B5〜B9 ----

test("unwritable-todos: 印の保存だけに失敗すると、検証済みの todo だけを mode:todos で出し、印も停止もない", async () => {
  const env = mkEnv();
  const e = await env.send(human(), { ctx: { issueWrite: { failWrite: true } } });
  assert.deepEqual(e, { guidance: { mode: "todos", todos: [T1] }, enqueue: [] });
  assert.equal(env.calls.context, 1);
  assert.equal(env.state(), null, "セッションに印を保存しない");
  assert.deepEqual(await env.send(stop), { enqueue: [] });
  // todo が空なら案内なし
  const env2 = mkEnv({ ports: { context: () => OK_EMPTY } });
  assert.deepEqual(await env2.send(human(), { ctx: { issueWrite: { failWrite: true } } }), { enqueue: [] });
});

test("unwritable-todos（経路の最後の保存だけ失敗）: 印は todo だけの案内になり、セッションに印が残っても Stop は止めない", async () => {
  const env = mkEnv();
  const e = await env.send(human(), { ctx: { issueWrite: { failWrite: true, at: "route" } } });
  assert.deepEqual(e, { guidance: { mode: "todos", todos: [T1] }, enqueue: [] });
  assert.equal(env.state()!.latest, "abcd1234", "セッションの保存は済んでいる");
  const route = readRoute(env.paths, env.ctx.routeIndex);
  assert.ok(route.kind === "ok" && route.value.stopTurn === null);
  assert.deepEqual(await env.send(stop), { enqueue: [] });
  assert.equal(env.state()!.turns.abcd1234.blocked, false);
});

test("issue-short-write: 印の保存が途中までしか書けなければ印を案内せず Stop も止めない。続きが書ければ通常どおり発行する", async () => {
  const sessionJson = (b: Buffer) => b.subarray(0, 20).toString() === '{"v":1,"sessionRef":';
  for (const tail of ["zero", "efbig"] as const) {
    const env = mkEnv();
    const r = await withWriteFaults(["short", tail], () => env.send(human()), sessionJson);
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(r.value, { guidance: { mode: "todos", todos: [T1] }, enqueue: [] }, `${tail}: 印を案内しない`);
    assert.ok(r.log.targeted >= 2, tail);
    assert.equal(env.state(), null, `${tail}: 途中までのセッションを置かない`);
    assert.deepEqual(readdirSync(env.paths.sessions), [], `${tail}: 一時ファイルも残さない`);
    assert.deepEqual(await env.send(stop), { enqueue: [] }, `${tail}: Stop は止めない`);
  }
  const env = mkEnv();
  const r = await withWriteFaults(["short"], () => env.send(human()), sessionJson);
  assert.equal((r.value as Sent).guidance?.mode, "index");
  assert.equal(env.state()!.latest, "abcd1234");
  assert.deepEqual(await env.send(stop), { block: { turn: "abcd1234", reason: "find" }, enqueue: [] });
});

test("発行の途中の異常終了（セッションの保存の直後・経路の置換の直前）: Stop は止めない", async () => {
  for (const f of [{ at: "session" as const, crashAfterRename: true }, { at: "route" as const, crashBeforeRename: true }]) {
    const env = mkEnv();
    await assert.rejects(env.send(human(), { ctx: { issueWrite: f } }), StoreCrash);
    assert.equal(env.state()!.latest, "abcd1234", JSON.stringify(f));
    assert.deepEqual(await env.send(stop), { enqueue: [] }, JSON.stringify(f));
    assert.equal(env.state()!.turns.abcd1234.blocked, false);
  }
});

test("index-405: GET も印もなく、Stop でも止めない", async () => {
  const env = mkEnv({ ports: { context: () => ({ kind: "http", status: 405 }) } });
  assert.deepEqual(await env.send(human()), { enqueue: [] });
  assert.deepEqual([env.calls.context, env.calls.compat], [1, 0]);
  assert.deepEqual(await env.send(stop), { enqueue: [] });
  assert.equal(env.state(), null);
});

test("summary-405: 同じマスク済みの検索語で互換 GET を 1 回だけ試し、成功時だけ注入。印は作らない", async () => {
  const qs: string[] = [];
  const env = mkEnv({
    caps: { turnCommands: false },
    ports: { mask: (t) => `[masked]${t}`, context: (_m, q) => { qs.push(q); return { kind: "http", status: 405 }; }, compatGet: (q) => { qs.push(q); return OK; } },
  });
  assert.deepEqual(await env.send(human("abc")), { guidance: { mode: "summary", memories: [M1], todos: [T1] }, enqueue: [] });
  assert.deepEqual(qs, ["[masked]abc", "[masked]abc"]);
  assert.deepEqual([env.calls.context, env.calls.compat], [1, 1]);
  assert.equal(env.state()!.latest, null);
  assert.deepEqual(env.state()!.injected, ["m1", "t1"]);
  assert.deepEqual(await env.send(stop), { enqueue: [] });
  // 互換 GET も失敗すれば注入なし
  const env2 = mkEnv({ caps: { turnCommands: false }, ports: { context: () => ({ kind: "http", status: 405 }), compatGet: () => ({ kind: "http", status: 500 }) } });
  assert.deepEqual(await env2.send(human()), { enqueue: [] });
});

test("index-401: 前の印は開いたまま外れ、案内も停止もない", async () => {
  let status: ContextResult = OK;
  const env = mkEnv({ ports: { context: () => status } });
  const turn = await issued(env);
  status = { kind: "http", status: 401 };
  assert.deepEqual(await env.send(human()), { enqueue: [] });
  assert.equal(env.calls.context, 2);
  assert.equal(env.state()!.latest, null);
  assert.equal(env.state()!.turns[turn].status, "open");
  assert.deepEqual(await env.send(stop), { enqueue: [] });
});

test("summary-403: 注入なし、互換 GET も試さない", async () => {
  const env = mkEnv({ caps: { turnCommands: false }, ports: { context: () => ({ kind: "http", status: 403 }) } });
  assert.deepEqual(await env.send(human()), { enqueue: [] });
  assert.deepEqual([env.calls.context, env.calls.compat], [1, 0]);
});

test("identity-unknown: /context を送らず、本人確認が戻っても古い印で止めない", async () => {
  let who: SessionBinding | "unknown" = { ...BIND };
  const env = mkEnv({ ports: { binding: () => who } });
  const turn = await issued(env);
  who = "unknown";
  assert.deepEqual(await env.send(human()), { enqueue: [] });
  assert.equal(env.calls.context, 1);
  assert.deepEqual(await env.send(stop), { enqueue: [] }, "本人不明の Stop");
  who = { ...BIND };
  assert.deepEqual(await env.send(stop), { enqueue: [] }, "本人確認が戻った後の Stop");
  assert.equal(env.state()!.turns[turn].status, "open");
  assert.equal(env.state()!.turns[turn].blocked, false);
});

test("本人が別人・denied・照合値が通信の間に変わったときは印を出さない", async () => {
  for (const [name, binding] of [
    ["denied", () => "denied" as const],
    ["別の本人", () => ({ ...BIND, principal: "user:u2" })],
    ["別の project", () => ({ ...BIND, projectId: "other" })],
  ] as const) {
    const env = mkEnv({ ports: { binding } });
    assert.deepEqual(await env.send(human()), { enqueue: [] }, name);
    assert.equal(env.state(), null, name);
  }
  let n = 0;
  const env = mkEnv({ ports: { binding: () => (++n === 1 ? { ...BIND } : { ...BIND, keyFingerprint: "fp2" }) } });
  assert.deepEqual(await env.send(human()), { enqueue: [] }, "通信の後に鍵が変わった");
  assert.equal(env.state(), null);
  // 保存済みのセッションと照合値が（鍵・所属のほかで）違えば発行しない。鍵の指紋だけの違いは rebind-key-rotation
  const env2 = mkEnv();
  await issued(env2);
  writeSession(env2.paths, env2.ref, { ...env2.state()!, binding: { ...BIND, url: "http://other.test" } });
  assert.deepEqual(await env2.send(human()), { enqueue: [] });
  assert.equal(env2.state()!.latest, null);
  assert.equal(env2.state()!.binding.url, "http://other.test", "付け替えない");
});

test("index-review: 要確認の ID を重複なく数え、todo を出す。index-review-empty は 0", async () => {
  const env = mkEnv({ ports: { context: () => ({ ...OK, reviewIds: ["m1", "m1", "m2"] }) } });
  const e = await env.send(human());
  assert.equal((e.guidance as { reviewCount: number }).reviewCount, 2);
  assert.deepEqual(GUIDANCE_TEXT.reviewNotice(2), "関連する記憶に要確認が 2 件あります");
  const env2 = mkEnv({ ports: { context: () => OK_EMPTY } });
  assert.deepEqual(await env2.send(human()), { guidance: { mode: "index", sessionRef: env2.ref, turn: "abcd1234", todos: [], reviewCount: 0 }, enqueue: [] });
  assert.deepEqual(env2.state()!.injected, []);
});

test("index-review-unknown: /context だけが時間切れで到達は確認できたら、todo なし・reviewCount:null で印を出す。それ以外の障害では出さない", async () => {
  const env = mkEnv({ ports: { context: () => ({ kind: "timeout", reachable: true }) } });
  assert.deepEqual(await env.send(human()), { guidance: { mode: "index", sessionRef: env.ref, turn: "abcd1234", todos: [], reviewCount: null }, enqueue: [] });
  for (const r of [{ kind: "timeout", reachable: false }, { kind: "unreachable" }, { kind: "http", status: 500 }] as ContextResult[]) {
    const e2 = mkEnv({ ports: { context: () => r } });
    assert.deepEqual(await e2.send(human()), { enqueue: [] }, JSON.stringify(r));
    assert.equal(e2.state(), null);
    // 時間切れの summary は注入なし
    const e3 = mkEnv({ caps: { turnCommands: false }, ports: { context: () => r } });
    assert.deepEqual(await e3.send(human()), { enqueue: [] });
  }
  const e4 = mkEnv({ caps: { turnCommands: false }, ports: { context: () => ({ kind: "timeout", reachable: true }) } });
  assert.deepEqual(await e4.send(human()), { enqueue: [] });
  // context が例外を投げても接続不能と同じ
  const e5 = mkEnv({ ports: { context: () => { throw new Error("boom"); } } });
  assert.deepEqual(await e5.send(human()), { enqueue: [] });
});

test("マスク失敗: /context を送らず、案内なし。前の印は開いたまま外れる", async () => {
  let fail = false;
  const env = mkEnv({ ports: { mask: (t) => { if (fail) throw new Error("mask"); return t; } } });
  const turn = await issued(env);
  fail = true;
  assert.deepEqual(await env.send(human()), { enqueue: [] });
  assert.equal(env.calls.context, 1);
  assert.equal(env.state()!.latest, null);
  assert.equal(env.state()!.turns[turn].status, "open");
  assert.deepEqual(await env.send(stop), { enqueue: [] });
});

test("status-index: 前の印を外してから状態表示を 1 回だけ呼び、/context・印・停止なしで終える", async () => {
  const env = mkEnv();
  const turn = await issued(env);
  assert.deepEqual(await env.send(human("isac status", true)), { enqueue: [] });
  assert.deepEqual([env.calls.status, env.calls.context, env.calls.mask], [1, 1, 1]);
  assert.equal(env.state()!.latest, null);
  assert.equal(env.state()!.turns[turn].status, "open");
  assert.deepEqual(await env.send(stop), { enqueue: [] });
});

test("status-index-no-source: 状態表示が失敗しても index は /context を送らない", async () => {
  const env = mkEnv({ ports: { showStatus: () => ({ ok: false, authFailed: false, outcome: "source-missing" }) } });
  assert.deepEqual(await env.send(human("isac status", true)), { enqueue: [] });
  assert.deepEqual([env.calls.status, env.calls.context], [1, 0]);
});

test("status-summary: 状態表示の後も summary の注入を続ける。showStatus が無ければ呼ばずに注入", async () => {
  const env = mkEnv({ caps: { turnCommands: false } });
  assert.deepEqual(await env.send(human("isac status", true)), { guidance: { mode: "summary", memories: [M1], todos: [T1] }, enqueue: [] });
  assert.deepEqual([env.calls.status, env.calls.context], [1, 1]);
  const env2 = mkEnv({ caps: { turnCommands: false }, ports: { showStatus: null } });
  assert.equal((await env2.send(human("isac status", true))).guidance?.mode, "summary");
  assert.deepEqual([env2.calls.status, env2.calls.context], [0, 1]);
});

test("status-unauthorized・全体の期限切れ: 両方式とも以後の通信を見送る", async () => {
  for (const mode of ["index", "summary"] as const) {
    const env = mkEnv({ mode, ports: { showStatus: () => ({ ok: false, authFailed: true, outcome: "auth" }) } });
    assert.deepEqual(await env.send(human("isac status", true)), { enqueue: [] }, mode);
    assert.deepEqual([env.calls.status, env.calls.context, env.calls.binding], [1, 0, 0], mode);
  }
  // 状態表示の間に期限が過ぎる
  const env: Env = mkEnv({ mode: "summary", ports: { showStatus: () => { env.ctx.lock.now = () => env.ctx.deadline; return { ok: true, authFailed: false, outcome: "ok" }; } } });
  assert.deepEqual(await env.send(human("isac status", true)), { enqueue: [] });
  assert.deepEqual([env.calls.status, env.calls.context], [1, 0]);
});

test("status-deadline-confirmed: 起点を確かめた経路では、イベントの前に全体の期限が過ぎていても状態表示は 1 回出し、/context は呼ばない。起点を確かめていない経路では状態表示も出さない", async () => {
  const env = mkEnv({ mode: "summary" });
  await env.send(human("前の発言"));
  assert.equal(routeOf(env).provisional, undefined, "試験の前提（確定した経路）");
  const before = { ...env.calls };
  assert.deepEqual(await env.send(human("isac status", true), { ctx: { deadline: 0 } }), { enqueue: [] });
  assert.deepEqual([env.calls.status - before.status, env.calls.context - before.context], [1, 0]);
  const first = mkEnv({ mode: "summary", ctx: { deadline: 0 } });
  assert.deepEqual(await first.send(human("isac status", true)), { enqueue: [] });
  assert.deepEqual([first.calls.status, first.calls.context, routeOf(first).provisional], [0, 0, true]);
});

test("background-notification: index でも summary でも印を変えず、ports を 1 回も呼ばない", async () => {
  for (const mode of ["index", "summary"] as const) {
    const env = mkEnv({ mode });
    const before = mode === "index" ? await issued(env) : null;
    const calls = { ...env.calls };
    const route = readRoute(env.paths, env.ctx.routeIndex);
    assert.deepEqual(await env.send(notify), { enqueue: [] });
    assert.deepEqual(env.calls, calls, mode);
    assert.deepEqual(readRoute(env.paths, env.ctx.routeIndex), route, mode);
    assert.equal(env.state()?.latest ?? null, before, mode);
    if (before) assert.deepEqual((await env.send(stop)).block, { turn: before, reason: "find" }, "通知の後も前の印で止まる");
  }
});

test("空の発言・注入できないホスト: 前の印を外すだけで通信しない", async () => {
  const env = mkEnv();
  await issued(env);
  assert.deepEqual(await env.send(human("  \n")), { enqueue: [] });
  assert.equal(env.calls.context, 1);
  assert.equal(env.state()!.latest, null);
  const env2 = mkEnv({ caps: { contextInjection: false } });
  assert.deepEqual(await env2.send(human()), { enqueue: [] });
  assert.deepEqual([env2.calls.binding, env2.calls.mask, env2.calls.context], [0, 0, 0]);
});

test("command-unverified: turnCommands:false の index は summary で注入し、印を作らない", async () => {
  const env = mkEnv({ caps: { turnCommands: false } });
  assert.equal((await env.send(human())).guidance?.mode, "summary");
  assert.equal(env.state()!.latest, null);
  assert.equal(env.calls.random, 0);
});

// ---- 印の発行の排他 ----

test("turn-unique-across-sessions: 同じ本人の 2 つのセッションが同時に発行し、乱数が同じ 8 桁を返しても印は重ならない", async () => {
  const a = mkEnv({ sessionId: "s1", ports: { random: ["11111111", "22222222"] } });
  const b = mkEnv({ dir: a.dir, sessionId: "s2", ports: { random: ["11111111", "33333333"] } });
  const [ea, eb] = await Promise.all([a.send(human()), b.send(human())]);
  const ta = (ea.guidance as { turn: string }).turn;
  const tb = (eb.guidance as { turn: string }).turn;
  assert.notEqual(ta, tb);
  assert.ok(["11111111", "22222222"].includes(ta) && ["11111111", "33333333"].includes(tb));
  assert.ok(ta === "11111111" || tb === "11111111");
  const pr = readPrincipal(a.paths, a.pk);
  assert.ok(pr.kind === "ok");
  assert.deepEqual(Object.keys(pr.value.reserved).sort(), [ta, tb].sort());
  assert.equal(a.held.maxSessions, 1, "セッションの鍵を 2 つ同時に持たない");
  assert.equal(b.held.maxSessions, 1);
  // 発行は経路 → 本人 → セッションを 1 回で取る
  const i = a.trace.indexOf("acquire:principal");
  assert.deepEqual(a.trace.slice(i - 1, i + 2), ["acquire:route", "acquire:principal", "acquire:session"]);
  assert.deepEqual(a.trace.slice(i + 2, i + 5), ["release:session", "release:principal", "release:route"]);

  // 乱数がいつも同じなら、片方は印を案内しない
  const c = mkEnv({ sessionId: "s1", ports: { random: () => "44444444" } });
  const d = mkEnv({ dir: c.dir, sessionId: "s2", ports: { random: () => "44444444" } });
  const [ec, ed] = await Promise.all([c.send(human()), d.send(human())]);
  const modes = [ec.guidance?.mode, ed.guidance?.mode].sort();
  assert.deepEqual(modes, ["index", undefined].sort());
  const got = [c.state(), d.state()].filter((s) => s !== null && s.latest !== null);
  assert.equal(got.length, 1, "同じ印が 2 つのセッションに残らない");
});

test("乱数が印の形でなければ発行しない", async () => {
  const env = mkEnv({ ports: { random: () => "ABCD1234" } });
  assert.deepEqual(await env.send(human()), { enqueue: [] });
  assert.equal(env.state(), null);
});

test("principal-index-quarantined: 予約の索引が壊れていると、どのセッションでも印を案内せず、空で作り直さない", async () => {
  const a = mkEnv({ sessionId: "s1" });
  mkdirSync(a.paths.principals, { recursive: true, mode: 0o700 });
  writeFileSync(join(a.paths.principals, `${a.pk}.json`), '{"v":1,"reserved":', { mode: 0o600 });
  assert.deepEqual(await a.send(human()), { enqueue: [] });
  assert.ok(readdirSync(a.paths.quarantine).some((f) => f.startsWith(`principal-${a.pk}.`)));
  const b = mkEnv({ dir: a.dir, sessionId: "s2" });
  assert.deepEqual(await b.send(human()), { enqueue: [] });
  assert.deepEqual(await a.send(human()), { enqueue: [] }, "次の発言でも発行しない");
  assert.equal(existsSync(join(a.paths.principals, `${a.pk}.json`)), false, "索引を作り直さない");
  assert.equal(a.state()?.latest ?? null, null);
});

test("utterance-race-at-save: A の照合の後、A が鍵を取る前に B が発行すると、A は保存せず B の印が残る", async () => {
  let n = 0;
  let inner: Promise<Sent> | null = null;
  const env: Env = mkEnv({
    ports: {
      random: ["aaaa0001", "bbbb0002"],
      binding: () => {
        n++;
        // A の通信後の照らし直し（2 回目）の間に B を割り込ませる
        if (n === 2) inner = env.send(human("B"));
        return { ...BIND };
      },
    },
  });
  const ea = env.send(human("A"));
  const [ra] = await Promise.all([ea]);
  const rb = await inner!;
  assert.deepEqual(ra, { enqueue: [] }, "A は案内しない");
  assert.equal((rb.guidance as { turn: string }).turn, "aaaa0001");
  const s = env.state()!;
  assert.equal(s.latest, "aaaa0001");
  assert.deepEqual(Object.keys(s.turns), ["aaaa0001"], "A の印は保存しない");
  assert.deepEqual((await env.send(stop)).block, { turn: "aaaa0001", reason: "find" });
});

test("utterance-race: A の /context の間に B が発行・確定し、clear も来ると、A は案内・latest・表示の履歴を変えず、確定済みを戻さない", async () => {
  let gate: (() => void) | null = null;
  let first = true;
  const env: Env = mkEnv({
    caps: { blockCompletion: false },
    ports: {
      random: ["aaaa0001", "bbbb0002"],
      context: async () => {
        if (first) {
          first = false;
          await new Promise<void>((r) => { gate = r; });
        }
        return OK;
      },
    },
  });
  const pa = env.send(human("A"));
  await until(() => gate !== null);
  const rb = await env.send(human("B"));
  const tb = (rb.guidance as { turn: string }).turn;
  assert.deepEqual(await env.send(stop), { enqueue: [{ sessionRef: env.ref, turn: tb }] }, "B は止めずに missing で確定");
  (gate as unknown as () => void)();
  assert.deepEqual(await pa, { enqueue: [] });
  const s = env.state()!;
  assert.equal(s.latest, null);
  assert.equal(s.turns[tb].status, "missing", "確定済みを復活させない");
  assert.deepEqual(Object.keys(s.turns), [tb]);
  assert.deepEqual(await env.send(stop), { enqueue: [] });

  // clear が割り込んだ場合も、A は保存せず、clear の後の Stop は止めない
  let gate2: (() => void) | null = null;
  const env2: Env = mkEnv({ ports: { context: async () => { await new Promise<void>((r) => { gate2 = r; }); return OK; } } });
  const p2 = env2.send(human("A"));
  await until(() => gate2 !== null);
  await env2.send(started("clear"));
  (gate2 as unknown as () => void)();
  assert.deepEqual(await p2, { enqueue: [] });
  assert.deepEqual(await env2.send(stop), { enqueue: [] });
  assert.equal(env2.state(), null);

  // summary も、発言が替わっていれば注入しない
  let gate3: (() => void) | null = null;
  let firstS = true;
  const env3: Env = mkEnv({
    caps: { turnCommands: false },
    ports: { context: async () => { if (firstS) { firstS = false; await new Promise<void>((r) => { gate3 = r; }); } return OK; } },
  });
  const p3 = env3.send(human("A"));
  await until(() => gate3 !== null);
  assert.equal((await env3.send(human("B"))).guidance?.mode, "summary");
  (gate3 as unknown as () => void)();
  assert.deepEqual(await p3, { enqueue: [] });
});

test("鍵を持ったまま ports を呼ばない・発行の時間切れでは印を出さない", async () => {
  const env = mkEnv({ ctx: { maxWaitMs: 30 } });
  const h = hold(lockFile(env.paths, "principal", env.pk));
  try {
    assert.deepEqual(await env.send(human()), { enqueue: [] });
  } finally { h.release(); }
  assert.equal(env.calls.context, 1);
  assert.equal(env.state(), null);
  assert.ok(env.diags.some((d) => (d as { stage: string }).stage === "issue"));
});

// ---- 送信禁止・状態の隔離・書けない障害 ----

test("skip-usage-at-issue: 発行時に送信禁止の印は、確定しても送信待ちに入らず、後の発言でも変わらない", async () => {
  const env = mkEnv({ caps: { blockCompletion: false }, ctx: { skipUsage: true }, ports: { random: ["aaaa0001", "bbbb0002"] } });
  await issued(env);
  assert.deepEqual(await env.send(stop), { enqueue: [] });
  assert.equal(env.state()!.turns.aaaa0001.send, "skip");
  assert.equal(env.state()!.turns.aaaa0001.status, "missing");
  const e = await env.send(human(), { ctx: { skipUsage: false } });
  assert.deepEqual(e.enqueue, []);
  assert.deepEqual(await env.send(stop, { ctx: { skipUsage: false } }), { enqueue: [{ sessionRef: env.ref, turn: "bbbb0002" }] });
  assert.equal(env.state()!.turns.aaaa0001.send, "skip");
  assert.equal(env.state()!.turns.bbbb0002.skipUsage, false);
});

test("handle-corrupt-state: セッションが壊れていると隔離して印を案内せず、Stop でも止めない。次の発言は新しい状態で始める", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"] } });
  await issued(env);
  writeFileSync(join(env.paths.sessions, `${env.ref}.json`), '{"v":1,"sessionRef":', { mode: 0o600 });
  assert.deepEqual(await env.send(human()), { enqueue: [] });
  assert.ok(readdirSync(env.paths.quarantine).some((f) => f.startsWith(`session-${env.ref}.`)));
  assert.deepEqual(await env.send(stop), { enqueue: [] });
  assert.equal((await env.send(human())).guidance?.mode, "index", "次の発言は新しい状態で発行");
  assert.deepEqual(Object.keys(env.state()!.turns), ["bbbb0002"]);

  // 経路が壊れていても、その発言では印を案内しない
  const env3 = mkEnv();
  mkdirSync(env3.paths.routes, { recursive: true, mode: 0o700 });
  writeFileSync(join(env3.paths.routes, `${env3.ctx.routeIndex}.json`), "{", { mode: 0o600 });
  assert.deepEqual(await env3.send(human()), { enqueue: [] });
  assert.equal(env3.calls.context, 0);
  // 壊れた経路は隔離し、今の起点で作り直す（起点が違うとは扱わない）
  assert.ok(readdirSync(env3.paths.quarantine).some((f) => f.startsWith(`route-${env3.ctx.routeIndex}.`)));
  assert.equal(routeOf(env3).originHash, env3.ctx.originHash);
  assert.ok(!env3.diags.some((d) => (d as { reason?: string }).reason === "ORIGIN_MISMATCH"));
  assert.equal((await env3.send(human())).guidance?.mode, "index");
});

test("both-unwritable-then-recover: 経路にもセッションにも書けない発言の後に両方が直っても、発言の世代が進んでいるので古い印で止めない", async () => {
  // Phase 3F: 発言の世代は経路・セッションの外（boundaries/）に記録するので、両方に書けなくても入れ替わりが分かる。
  // 世代のファイルも書けない場合の限界は turn-boundary.test.ts の D15
  const env = mkEnv();
  const turn = await issued(env, "前の発言");
  chmodSync(env.paths.routes, 0o500);
  chmodSync(env.paths.sessions, 0o500);
  try {
    assert.deepEqual(await env.send(human("書けない間の発言")), { enqueue: [] });
    assert.equal(env.calls.context, 1, "経路を替えられなければ index は通信しない");
  } finally {
    chmodSync(env.paths.routes, 0o700);
    chmodSync(env.paths.sessions, 0o700);
  }
  assert.deepEqual(await env.send(stop), { enqueue: [{ sessionRef: env.ref, turn }] }, "止めずに missing で確定する");
  assert.equal(env.state()!.turns[turn].status, "missing");
});

test("lock-timeout-stop: Stop が経路かセッションの鍵を取れなければ {enqueue:[]} だけを返し、鍵が戻った次の Stop はその時点の印を検査する", async () => {
  for (const which of ["route", "session"] as const) {
    const env = mkEnv({ ctx: { maxWaitMs: 30 } });
    const turn = await issued(env);
    const before = readFileSync(join(env.paths.sessions, `${env.ref}.json`), "utf8");
    const h = hold(which === "route" ? lockFile(env.paths, "route", env.ctx.routeIndex) : lockFile(env.paths, "session", env.ref));
    try {
      assert.deepEqual(await env.send(stop), { enqueue: [] }, which);
    } finally { h.release(); }
    assert.equal(readFileSync(join(env.paths.sessions, `${env.ref}.json`), "utf8"), before, which);
    assert.deepEqual(env.diags.at(-1), { op: "turn_ended", stage: "stop", reason: "LOCK_TIMEOUT", count: 1 }, which);
    assert.deepEqual((await env.send(stop)).block, { turn, reason: "find" }, which);
  }
});

test("Stop: 経路が別のセッションを指していれば（発言と印が同じでも）止めない", async () => {
  const env = mkEnv();
  const turn = await issued(env);
  const r = readRoute(env.paths, env.ctx.routeIndex);
  assert.ok(r.kind === "ok");
  writeRoute(env.paths, env.ctx.routeIndex, { ...r.value, sessionRef: "d".repeat(64) });
  assert.deepEqual(await env.send(stop), { enqueue: [] });
  assert.equal(env.state()!.turns[turn].blocked, false);
});

test("Stop の保存に失敗したら block を返さない", async () => {
  const env = mkEnv();
  await issued(env);
  chmodSync(env.paths.sessions, 0o500);
  try {
    assert.deepEqual(await env.send(stop), { enqueue: [] });
  } finally { chmodSync(env.paths.sessions, 0o700); }
  assert.equal(env.state()!.turns.abcd1234.blocked, false);
});

// ---- session_started ----

test("session_started: 知らない理由は状態も経路も変えず、ports を呼ばない", async () => {
  const env = mkEnv();
  const turn = await issued(env);
  const calls = { ...env.calls };
  const route = readRoute(env.paths, env.ctx.routeIndex);
  const before = JSON.stringify(env.state());
  const odd = { kind: "session_started", reason: "restart" } as unknown as EventBody;
  assert.deepEqual(await env.send(odd), { enqueue: [] });
  assert.deepEqual(env.calls, calls);
  assert.deepEqual(readRoute(env.paths, env.ctx.routeIndex), route);
  assert.equal(JSON.stringify(env.state()), before);
  assert.deepEqual((await env.send(stop)).block, { turn, reason: "find" }, "前の印はそのまま Stop の対象");
});

for (const lost of [false, true]) test("compact-reset-interrupted-" + lost + ": 世代を記録した後に別の発言がリセットを当てて保存した履歴を消さない", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"] } });
  await env.send(human());
  const before = env.state()!;
  const body = started("compact");
  const delayed = withBoundary(env.ctx, body);
  assert.ok(delayed.promptGen);
  await env.send(human());
  shownOnly(env, "bbbb0002");
  const saved = env.state()!;
  assert.ok(saved.boundaryResetApplied);
  assert.equal(saved.displayGen, before.displayGen + 1);
  assert.deepEqual([saved.latest, saved.seen, saved.injected], ["bbbb0002", ["m1"], ["t1"]]);
  // 入口で記録済みなので、ここでは世代を書き直さず後半だけを実行する。
  if (lost) rmSync(join(env.paths.root, "boundaries"), { recursive: true });
  await handle(delayed, env.ports, ev(env.sessionId, body));
  assert.deepEqual(env.state(), saved);
});

test("compact-reset-write-failure: 記録できなければ退避した世代が適用済みでも表示をリセットする", async () => {
  const env = mkEnv();
  await env.send(started("compact"));
  await env.send(human());
  shownOnly(env, "abcd1234");
  const before = env.state()!;
  assert.ok(before.boundaryResetApplied);
  assert.deepEqual([before.seen, before.injected], [["m1"], ["t1"]]);
  const f = await withWriteFaults(["efbig"], () => env.send(started("compact")), boundaryJson);
  assert.deepEqual([f.error, f.log.steps, f.value], [undefined, ["efbig"], { enqueue: [] }]);
  const after = env.state()!;
  assert.deepEqual([after.latest, after.seen, after.injected], ["abcd1234", [], []]);
  assert.equal(after.displayGen, before.displayGen + 1);
});

test("session_started: startup/clear の後の Stop は止めず、報告済みは確定する。compact/resume は前の印で止める", async () => {
  for (const reason of ["startup", "clear"] as const) {
    const env = mkEnv();
    const turn = await issued(env);
    assert.deepEqual(await env.send(started(reason)), { enqueue: [] }, reason);
    assert.deepEqual(await env.send(stop), { enqueue: [] }, reason);
    assert.equal(env.state()!.turns[turn].status, "open");
    // 報告済みならその場で確定して送信待ち
    const env2 = mkEnv();
    const t2 = await issued(env2);
    const s = applyFind(env2.state()!, t2, { scene: [{ id: "m1", headline: "h", review_flag: null, scenes: ["design"] }], extra: [] }, ["design"], T0).state;
    const r = applyReport(s, t2, { use: ["m1"], skip: [], unread: "rest" }, T0);
    assert.ok("state" in r);
    writeSession(env2.paths, env2.ref, r.state);
    assert.deepEqual(await env2.send(started(reason)), { enqueue: [{ sessionRef: env2.ref, turn: t2 }] });
    assert.deepEqual(env2.state()!.injected, []);
  }
  for (const reason of ["compact", "resume"] as const) {
    const env = mkEnv();
    const turn = await issued(env);
    assert.deepEqual(await env.send(started(reason)), { enqueue: [] });
    assert.deepEqual((await env.send(stop)).block, { turn, reason: "find" }, reason);
    assert.deepEqual(await env.send(started(reason)), { enqueue: [] });
    assert.deepEqual(await env.send(stop), { enqueue: [{ sessionRef: env.ref, turn }] }, `${reason}: 2 回目は missing`);
  }
});

test("handle の Effect: 確定して送信待ちに入れば enqueue は [\"usage\"]、block だけ・送信禁止の確定では []", async () => {
  const env = mkEnv();
  await issued(env);
  const ev1 = ev(env.sessionId, stop);
  assert.deepEqual(await handle(env.ctx, env.ports, ev1), { block: { turn: "abcd1234", reason: "find" }, enqueue: [] });
  assert.deepEqual(await handle(env.ctx, env.ports, ev1), { enqueue: ["usage"] });
  const env2 = mkEnv({ caps: { blockCompletion: false }, ctx: { skipUsage: true } });
  await issued(env2);
  assert.deepEqual(await handle(env2.ctx, env2.ports, ev(env2.sessionId, stop)), { enqueue: [] });
  assert.equal(env2.state()!.turns.abcd1234.status, "missing");
});

test("全体の期限切れ: /context が期限の後に戻ると、index は印を保存せず案内もせず、次の Stop も止めない。summary は注入しない", async () => {
  for (const mode of ["index", "summary"] as const) {
    let clock = Date.now();
    let slow = false;
    const env = mkEnv({
      mode, caps: mode === "summary" ? { turnCommands: false } : {},
      // 期限の後に戻る /context（期限は lock.now の時計で見る）
      ports: { random: ["aaaa0001", "bbbb0002"], context: () => { if (slow) clock += 10_000; return OK; } },
      ctx: { deadline: clock + 5_000 },
    });
    env.ctx.lock = { ...env.ctx.lock, now: () => clock };
    const turn = mode === "index" ? await issued(env, "前の発言（期限内）") : null;
    slow = true;
    assert.deepEqual(await env.send(human()), { enqueue: [] }, mode);
    assert.equal(env.state()?.latest ?? null, null, mode);
    if (turn) assert.deepEqual(Object.keys(env.state()!.turns), [turn], "期限切れの印を保存しない");
    if (mode === "summary") assert.deepEqual(env.state()?.injected ?? [], [], "注入した扱いにしない");
    const route = readRoute(env.paths, env.ctx.routeIndex);
    assert.ok(route.kind === "ok" && route.value.stopTurn === null, mode);
    assert.equal(env.calls.context, mode === "index" ? 2 : 1);
    // 次の Stop は止めない（鍵の待ちの予算が 0 でも、競合の無い鍵は 1 回取れる）
    assert.deepEqual(await env.send(stop), { enqueue: [] }, mode);
    if (turn) assert.equal(env.state()!.turns[turn].blocked, false);
  }
});

test("未知の版・種別と、Phase 3 で扱わないイベントは何もしない", async () => {
  const env = mkEnv();
  assert.deepEqual(await handle(env.ctx, env.ports, { ...ev("s1", human()), v: 2 } as unknown as EventV1), { enqueue: [] });
  assert.deepEqual(await handle(env.ctx, env.ports, ev("s1", { kind: "bogus" } as unknown as EventBody)), { enqueue: [] });
  for (const body of [{ kind: "context_compacting" }, { kind: "session_ended" }, { kind: "file_changed", tool: "Edit", path: "a.ts" }] as EventBody[]) {
    assert.deepEqual(await env.send(body), { enqueue: [] });
  }
  assert.deepEqual(env.calls, { binding: 0, context: 0, compat: 0, status: 0, mask: 0, random: 0 });
  assert.equal(existsSync(env.paths.root), false);
});

// ---- 予約の掃除 ----

test("予約の掃除: 予約だけが残った印を外し、持ち主に印がある・持ち主が読めないときは外さない", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"] } });
  // 予約を保存した直後の異常終了で、予約だけが残る
  await assert.rejects(env.send(human(), { ctx: { issueWrite: { at: "principal", crashAfterRename: true } } }), StoreCrash);
  const t2 = await issued(env);
  const pctx = { paths: env.paths, lock: env.ctx.lock, maxWaitMs: 2000, diag: env.ctx.diag, deadline: Date.now() + 60_000, now: env.ctx.now };
  const before = env.trace.length;
  assert.deepEqual(await pruneReservations(pctx, env.pk), { removed: 1 });
  const pr = readPrincipal(env.paths, env.pk);
  assert.ok(pr.kind === "ok");
  assert.deepEqual(Object.keys(pr.value.reserved), [t2]);
  assert.ok(env.trace.slice(before).join(",").includes("acquire:principal,acquire:session"), "本人と持ち主のセッションの鍵の下で外す");

  // 持ち主が読めない（壊れている）ときは外さない
  writeFileSync(join(env.paths.sessions, `${env.ref}.json`), "{", { mode: 0o600 });
  assert.deepEqual(await pruneReservations(pctx, env.pk), { removed: 0 });
  const pr2 = readPrincipal(env.paths, env.pk);
  assert.ok(pr2.kind === "ok" && Object.keys(pr2.value.reserved).length === 1);
});

test("quarantine-recreate: 隔離した持ち主のセッションを同じ参照で作り直しても、隔離前の印の予約を外さず、別のセッションが同じ印を使えない", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"] } });
  const ta = await issued(env);
  assert.equal(ta, "aaaa0001");
  // 持ち主のセッションを壊し、次の発言で隔離する
  writeFileSync(join(env.paths.sessions, `${env.ref}.json`), "{", { mode: 0o600 });
  assert.deepEqual(await env.send(human()), { enqueue: [] });
  assert.ok(readdirSync(env.paths.quarantine).some((f) => f.startsWith(`session-${env.ref}.`)));
  const pctx = { paths: env.paths, lock: env.ctx.lock, maxWaitMs: 2000, diag: env.ctx.diag, deadline: Date.now() + 60_000, now: env.ctx.now };
  const reserved = () => {
    const pr = readPrincipal(env.paths, env.pk);
    assert.ok(pr.kind === "ok");
    return Object.keys(pr.value.reserved).sort();
  };
  // 隔離した直後（持ち主のファイルが無い）
  assert.deepEqual(await pruneReservations(pctx, env.pk), { removed: 0 }, "隔離した直後は外さない");
  assert.deepEqual(reserved(), ["aaaa0001"]);
  // 同じ参照で作り直した後（新しい正常なファイルに A が無い）
  const tb = await issued(env);
  assert.equal(tb, "bbbb0002");
  assert.deepEqual(Object.keys(env.state()!.turns), ["bbbb0002"], "作り直したファイルに A は無い");
  assert.deepEqual(await pruneReservations(pctx, env.pk), { removed: 0 }, "作り直した後も、隔離が残る間は外さない");
  assert.deepEqual(reserved(), ["aaaa0001", "bbbb0002"]);
  // 同じ本人の別のセッションが同じ乱数を引いても、A は使えない
  const other = mkEnv({ dir: env.dir, sessionId: "s2", ports: { random: ["aaaa0001", "cccc0003"] } });
  assert.equal(await issued(other), "cccc0003");
});

test("deadline-after-lock-wait: /context は期限内でも、保存の鍵を待って期限を過ぎたら、index は印を保存・案内せず Stop の対象にしない。summary は案内も注入もしない", async () => {
  for (const mode of ["index", "summary"] as const) {
    let clock = 1000;
    let h: { release(): void } | null = null;
    const env: Env = mkEnv({
      mode, caps: mode === "summary" ? { turnCommands: false } : {},
      ports: {
        random: ["aaaa0001", "bbbb0002"],
        // /context は期限内に戻り、その間に別の接続が保存に要る鍵（index は本人、summary はセッション）を取る
        context: () => { h = hold(mode === "index" ? lockFile(env.paths, "principal", env.pk) : lockFile(env.paths, "session", env.ref)); return OK; },
      },
      ctx: { deadline: 1010 },
    });
    // 鍵の待ちの間に期限（1010）を 1 ms 越え、その間に相手が鍵を放す
    env.ctx.lock = { ...env.ctx.lock, now: () => clock, pollMs: 20, sleep: async (ms) => { clock += ms + 1; h?.release(); h = null; } };
    assert.deepEqual(await env.send(human()), { enqueue: [] }, mode);
    assert.equal(clock, 1011, `${mode}: 試験の前提（待ってから期限の後に取れた）`);
    assert.equal(env.state()?.latest ?? null, null, mode);
    assert.deepEqual(Object.keys(env.state()?.turns ?? {}), [], `${mode}: 期限の後に印を保存しない`);
    assert.deepEqual(env.state()?.injected ?? [], [], `${mode}: 注入した扱いにしない`);
    const pr = readPrincipal(env.paths, env.pk);
    assert.ok(pr.kind !== "ok" || Object.keys(pr.value.reserved).length === 0, `${mode}: 予約もしない`);
    assert.deepEqual(env.diags.at(-1), { op: "user_message", stage: mode === "index" ? "issue" : "write", reason: "LOCK_TIMEOUT", count: 1 }, mode);
    assert.deepEqual(await env.send(stop, { ctx: { deadline: 2000 } }), { enqueue: [] }, `${mode}: 次の Stop は止めない`);
  }
});

// ---- 発言の区切り（経路の鍵だけで先に記録する） ----

test("boundary-session-contended: セッションの鍵だけが混んでいても、人の発言・startup・clear は経路の Stop の対象を外し、鍵が戻った後の Stop は前の印で止めない", async () => {
  for (const kind of ["human", "startup", "clear"] as const) {
    const env = mkEnv({ ctx: { maxWaitMs: 30 }, ports: { random: ["aaaa0001", "bbbb0002"] } });
    const ta = await issued(env, "前の発言");
    const h = hold(lockFile(env.paths, "session", env.ref));
    try {
      assert.deepEqual(await env.send(kind === "human" ? human("次の発言") : started(kind)), { enqueue: [] }, kind);
    } finally { h.release(); }
    const route = readRoute(env.paths, env.ctx.routeIndex);
    assert.ok(route.kind === "ok" && route.value.stopTurn === null, `${kind}: 経路の Stop の対象を外す`);
    assert.equal(env.calls.context, 1, `${kind}: セッションを確かめられない発言では通信しない`);
    assert.deepEqual(await env.send(stop), { enqueue: [] }, `${kind}: 前の印 ${ta} で止めない`);
    assert.equal(env.state()!.turns[ta].blocked, false, kind);
    // 前の印は消えず、次の発言で通常どおり切り離される
    assert.equal(env.state()!.turns[ta].status, "open", kind);
    assert.equal((await env.send(human("その次の発言"))).guidance?.mode, "index", kind);
    assert.equal(env.state()!.latest, "bbbb0002", kind);
  }
});

test("boundary-report-kept: セッションの鍵が混んで区切りをセッションに書けなくても、前の印の報告は失われず、次の区切りで reported として確定する", async () => {
  const env = mkEnv({ ctx: { maxWaitMs: 30 }, ports: { random: ["aaaa0001", "bbbb0002"] } });
  const ta = await issued(env, "前の発言");
  let s = applyFind(env.state()!, ta, { scene: [{ id: "m1", headline: "h", review_flag: null, scenes: ["design"] }], extra: [] }, ["design"], T0).state;
  const r = applyReport(s, ta, { use: ["m1"], skip: [], unread: "rest" }, T0);
  assert.ok("state" in r);
  s = r.state;
  writeSession(env.paths, env.ref, s);
  const h = hold(lockFile(env.paths, "session", env.ref));
  try {
    assert.deepEqual(await env.send(human("次の発言")), { enqueue: [] });
  } finally { h.release(); }
  const r1 = await env.send(stop);
  assert.equal(r1.block, undefined, "Stop は止めない");
  assert.deepEqual(env.state()!.turns[ta].report?.use, ["m1"], "報告は残る");
  const r2 = await env.send(human("その次の発言"));
  assert.deepEqual([...r1.enqueue, ...r2.enqueue], [{ sessionRef: env.ref, turn: ta }], "Stop か次の区切りで 1 回だけ確定して送信待ちに入る");
  assert.equal(env.state()!.turns[ta].status, "reported");
  assert.ok(env.state()!.injected.includes("m1"), "use の報告を injected に反映する");
});

test("boundary-race: 区切りを経路に記録した後、セッションの鍵を待つ間に後の発言が印を発行しても、前の処理は後の印を外さず、案内もしない", async () => {
  for (const kind of ["human", "startup", "clear"] as const) {
    const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002", "cccc0003"] } });
    await issued(env, "最初の発言");
    // 表示の履歴がある状態から始める（startup/clear が空にすることを確かめるため）
    writeSession(env.paths, env.ref, { ...env.state()!, seen: ["m9"] });
    let h: { release(): void } | null = hold(lockFile(env.paths, "session", env.ref));
    let later: Sent | null = null;
    const lock = {
      ...env.ctx.lock,
      // 前の処理がセッションの鍵を待つ間に、後の発言を最後まで処理する
      sleep: async (ms: number) => {
        if (h) {
          h.release();
          h = null;
          later = await env.send(human("後の発言"));
        }
        await new Promise((r) => setTimeout(r, ms));
      },
    };
    const r = await env.send(kind === "human" ? human("前の発言") : started(kind), { ctx: { lock } });
    assert.ok(later !== null, `${kind}: 試験の前提（後の発言が割り込んだ）`);
    const tb = ((later as Sent).guidance as { turn: string }).turn;
    assert.equal(tb, "bbbb0002", kind);
    assert.deepEqual(r, { enqueue: [] }, `${kind}: 前の処理は案内しない`);
    const s = env.state()!;
    assert.equal(s.latest, tb, `${kind}: 後の印を外さない`);
    assert.deepEqual(Object.keys(s.turns).sort(), ["aaaa0001", "bbbb0002"], `${kind}: 前の処理は印を発行しない`);
    const route = readRoute(env.paths, env.ctx.routeIndex);
    assert.ok(route.kind === "ok" && route.value.stopTurn === tb, `${kind}: 経路の Stop の対象は後の印のまま`);
    assert.deepEqual(await env.send(stop), { block: { turn: tb, reason: "find" }, enqueue: [] }, `${kind}: Stop は後の印で止める`);
    assert.deepEqual(s.seen, kind === "human" ? ["m9"] : [], `${kind}: startup/clear は表示の履歴を空にする`);
    assert.equal(env.calls.context, 2, `${kind}: 前の処理は /context を送らない`);
  }
});

test("boundary-route-unwritable: 経路の書き込みだけが失敗しても、セッション側で前の印を外し、Stop は止めない", async () => {
  for (const kind of ["human", "clear"] as const) {
    const env = mkEnv();
    const ta = await issued(env, "前の発言");
    chmodSync(env.paths.routes, 0o500);
    try {
      assert.deepEqual(await env.send(kind === "human" ? human("書けない間の発言") : started(kind)), { enqueue: [] }, kind);
    } finally { chmodSync(env.paths.routes, 0o700); }
    const route = readRoute(env.paths, env.ctx.routeIndex);
    assert.ok(route.kind === "ok" && route.value.stopTurn === ta, `${kind}: 試験の前提（経路は書けていない）`);
    assert.equal(env.state()!.latest, null, `${kind}: セッション側で外す`);
    assert.deepEqual(await env.send(stop), { enqueue: [] }, kind);
    assert.equal(env.state()!.turns[ta].blocked, false, kind);
  }
});

// ---- startup/clear の表示の履歴のリセット（2 段目の時間切れ。PR #207 再レビュー B） ----

const HIT_M1 = { id: "m1", headline: "接続先の決め方", review_flag: null, scenes: ["design" as const] };

/** 印 ta で m1 を検索・表示し（seen に足す）、use で報告した状態にする（Stop はまだ）。 */
function shownAndUsed(env: Env, ta: string): void {
  let s = applyFind(env.state()!, ta, { scene: [HIT_M1], extra: [] }, ["design"], T0).state;
  s = { ...s, seen: [...s.seen, "m1"] };
  const r = applyReport(s, ta, { use: ["m1"], skip: [], unread: "rest" }, T0);
  assert.ok("state" in r);
  writeSession(env.paths, env.ref, r.state);
}

/** 新しい印で m1 をもう一度検索したときの結果（見せる ID と seen_count）。 */
function findAgain(env: Env, turn: string): { shown: string[]; seenCount: number } {
  const f = applyFind(env.state()!, turn, { scene: [HIT_M1], extra: [] }, ["design"], T0);
  return { shown: f.shown.map((h) => h.id), seenCount: f.seenCount };
}

test("display-reset-pending: startup/clear の 2 段目がセッションの鍵の時間切れでも、表示の履歴のリセットは失われず、次のセッションの参照（Stop）で 1 回だけ当たる", async () => {
  for (const [kind, wait] of [["clear", 30], ["startup", 30], ["clear", 2000]] as const) {
    const label = `${kind}/${wait}ms`;
    const env = mkEnv({ ctx: { maxWaitMs: wait }, ports: { random: ["aaaa0001", "bbbb0002"], context: () => OK_EMPTY } });
    const ta = await issued(env, "前の発言");
    shownAndUsed(env, ta);
    const h = hold(lockFile(env.paths, "session", env.ref));
    try {
      assert.deepEqual(await env.send(started(kind)), { enqueue: [] }, label);
    } finally { h.release(); }
    assert.equal(env.state()!.displayGen, 0, `${label}: 試験の前提（2 段目は当たっていない）`);
    const st = await env.send(stop);
    assert.equal(st.block, undefined, `${label}: 前の印で止めない`);
    assert.deepEqual(st.enqueue, [{ sessionRef: env.ref, turn: ta }], `${label}: 前の報告は Stop で確定する`);
    const r2 = await env.send(human("次の発言"));
    assert.equal((r2.guidance as { turn: string }).turn, "bbbb0002", label);
    const s = env.state()!;
    assert.equal(s.displayGen, 1, `${label}: 世代は 1 回だけ進む`);
    assert.deepEqual(s.seen, [], `${label}: seen は空`);
    assert.deepEqual(s.injected, [], `${label}: 前の use を新しい injected に足さない`);
    assert.equal(s.turns[ta].status, "reported", `${label}: 前の報告は reported のまま`);
    assert.deepEqual(findAgain(env, "bbbb0002"), { shown: ["m1"], seenCount: 0 }, `${label}: 次の find は m1 を見せる`);
  }
});

test("display-reset-resume: resume は 2 段目の有無にかかわらず表示の履歴を消さない（対照）", async () => {
  const env = mkEnv({ ctx: { maxWaitMs: 30 }, ports: { random: ["aaaa0001", "bbbb0002"], context: () => OK_EMPTY } });
  const ta = await issued(env, "前の発言");
  shownAndUsed(env, ta);
  const h = hold(lockFile(env.paths, "session", env.ref));
  try { await env.send(started("resume")); } finally { h.release(); }
  await env.send(stop);
  await env.send(human("次の発言"));
  const s = env.state()!;
  assert.equal(s.displayGen, 0);
  assert.deepEqual(s.seen, ["m1"]);
  assert.deepEqual(s.injected, ["m1"]);
  assert.deepEqual(findAgain(env, "bbbb0002"), { shown: [], seenCount: 1 });
});

test("display-reset-survives-utterance: 時間切れの clear の後、人の発言もセッションの鍵の時間切れになっても、経路のリセットの印は消えず次の発言で当たる", async () => {
  const env = mkEnv({ ctx: { maxWaitMs: 30 }, ports: { random: ["aaaa0001", "bbbb0002"], context: () => OK_EMPTY } });
  const ta = await issued(env, "前の発言");
  shownAndUsed(env, ta);
  const h = hold(lockFile(env.paths, "session", env.ref));
  try {
    await env.send(started("clear"));
    assert.deepEqual(await env.send(human("間の発言")), { enqueue: [] }, "セッションを確かめられない発言は案内しない");
  } finally { h.release(); }
  assert.equal(env.state()!.displayGen, 0, "試験の前提（まだ当たっていない）");
  const r2 = await env.send(human("次の発言"));
  assert.equal((r2.guidance as { turn: string }).turn, "bbbb0002");
  assert.deepEqual(r2.enqueue, [{ sessionRef: env.ref, turn: ta }]);
  const s = env.state()!;
  assert.equal(s.displayGen, 1);
  assert.deepEqual(s.seen, []);
  assert.deepEqual(s.injected, []);
  assert.equal(s.turns[ta].status, "reported");
  assert.deepEqual(findAgain(env, "bbbb0002"), { shown: ["m1"], seenCount: 0 });
});

test("display-reset-applied-by: 残ったリセットは、印を出さない人の発言の 2 段目でも、区切りでセッションに書けなかった後の印の発行でも当たる", async () => {
  for (const path of ["detach", "issue"] as const) {
    const env = mkEnv({
      ctx: { maxWaitMs: 30 },
      ports: {
        random: ["aaaa0001", "bbbb0002"],
        context: () => {
          if (env.calls.context === 1) return OK_EMPTY;
          // detach: 通信に失敗して印を出さない。
          if (path === "detach") return { kind: "unreachable" };
          // issue: 区切りの 2 段目がセッションに書けなかった場合を模して、/context の間に経路へリセットを残す
          const r = readRoute(env.paths, env.ctx.routeIndex);
          assert.ok(r.kind === "ok");
          writeRoute(env.paths, env.ctx.routeIndex, { ...r.value, pendingReset: { sessionRef: env.ref, id: "late" } });
          return OK_EMPTY;
        },
      },
    });
    const ta = await issued(env, "前の発言");
    shownAndUsed(env, ta);
    if (path === "detach") {
      const h = hold(lockFile(env.paths, "session", env.ref));
      try { await env.send(started("clear")); } finally { h.release(); }
    }
    const r = await env.send(human("次の発言"));
    assert.deepEqual(r.enqueue, [{ sessionRef: env.ref, turn: ta }], `${path}: 前の報告はこの発言で確定する`);
    if (path === "detach") assert.equal(r.guidance, undefined, path);
    else assert.equal((r.guidance as { turn: string }).turn, "bbbb0002", path);
    const s = env.state()!;
    assert.equal(s.displayGen, 1, path);
    assert.deepEqual(s.seen, [], path);
    assert.deepEqual(s.injected, [], path);
    assert.equal(s.turns[ta].status, "reported", path);
    if (path === "issue") {
      assert.equal(s.turns.bbbb0002.displayGen, 1, "新しい印は進めた後の世代で始まる");
      assert.equal(s.resetApplied, "late");
    }
  }
});

test("display-reset-fresh-session: セッションがまだ無いときの startup の予定は、最初の発行で当て済みにし、後の Stop で表示の履歴を消さない", async () => {
  for (const mode of ["index", "summary"] as const) {
    const env = mkEnv(mode === "index" ? {} : { mode, caps: { turnCommands: false } });
    await env.send(started("startup"));
    assert.equal(env.state(), null, `${mode}: 試験の前提（セッションはまだ無い）`);
    await env.send(human("最初の発言"));
    writeSession(env.paths, env.ref, { ...env.state()!, seen: ["m5"] });
    await env.send(stop);
    const s = env.state()!;
    assert.equal(s.displayGen, 0, mode);
    assert.deepEqual(s.seen, ["m5"], `${mode}: 最初の発言の表示の履歴を消さない`);
  }
});

test("display-reset-summary: summary でも、時間切れの clear のリセットを、注入した ID を記録する前に当てる（記録した後に消さない）", async () => {
  let h: { release(): void } | null = null;
  const env = mkEnv({
    mode: "summary", caps: { turnCommands: false }, ctx: { maxWaitMs: 30 },
    ports: { context: () => { h?.release(); h = null; return OK; } },
  });
  assert.equal((await env.send(human("最初の発言"))).guidance?.mode, "summary");
  writeSession(env.paths, env.ref, { ...env.state()!, seen: ["m9"], injected: ["m9"] });
  h = hold(lockFile(env.paths, "session", env.ref));
  await env.send(started("clear"));
  // 発言の区切りの 2 段目も時間切れ。/context の間に鍵が戻り、記録のときに当てる
  assert.equal((await env.send(human("次の発言"))).guidance?.mode, "summary");
  assert.equal(h, null, "試験の前提（/context の間に鍵が戻った）");
  let s = env.state()!;
  assert.equal(s.displayGen, 1);
  assert.deepEqual(s.injected, ["m1", "t1"], "前の世代の m9 を残さず、今回の注入を残す");
  await env.send(stop);
  s = env.state()!;
  assert.equal(s.displayGen, 1, "Stop でもう一度当てない");
  assert.deepEqual(s.injected, ["m1", "t1"]);
});

test("display-reset-other-ref: 同じ sessionId で照合値が替わった（セッション参照が違う）セッションにも、clear のリセットを次の照合済みの処理で 1 回だけ当てる（会話全体のリセット。食い違い 6）", async () => {
  const envA = mkEnv();
  const B2 = { ...BIND, principal: "user:u2" };
  const refB = sessionRef({ url: B2.url, principal: B2.principal, projectId: "demo", agent: "claude-code", sessionId: "s1" });
  assert.notEqual(refB, envA.ref, "試験の前提（参照が違う）");
  const envB = mkEnv({
    dir: envA.dir, ports: { binding: () => ({ ...B2 }), context: () => OK_EMPTY },
    ctx: { session: { ref: refB, principalKey: principalKey(B2), httpSessionId: "s1", projectId: "demo" } },
  });
  const stateB = () => { const r = readSession(envB.paths, refB); assert.ok(r.kind === "ok"); return r.value; };
  assert.equal((await envB.send(human("B の発言"))).guidance?.mode, "index");
  writeSession(envB.paths, refB, { ...stateB(), seen: ["m7"] });
  // A の clear（経路に会話全体のリセットが残る。3B の参照宛ての pendingReset は書かない）
  await envA.send(started("clear"));
  const route = readRoute(envA.paths, envA.ctx.routeIndex);
  assert.ok(route.kind === "ok" && typeof route.value.resetAll === "string", "試験の前提（会話全体のリセット）");
  assert.equal(route.kind === "ok" && route.value.pendingReset, undefined, "3B の pendingReset は書かない");
  const resetAll = route.kind === "ok" ? route.value.resetAll : "";
  await envB.send(stop);
  let s = stateB();
  assert.equal(s.displayGen, 1, "B にも当てる");
  assert.deepEqual(s.seen, []);
  assert.equal(s.resetApplied, resetAll);
  // 2 回目の照合済みの処理では当てない
  writeSession(envB.paths, refB, { ...s, seen: ["m8"] });
  await envB.send(stop);
  s = stateB();
  assert.equal(s.displayGen, 1, "1 回だけ");
  assert.deepEqual(s.seen, ["m8"]);
});

test("display-reset-summary-enqueue: summary の記録が予定を当てて前の印を確定したら、その印を送信待ちとして返す", async () => {
  let h: { release(): void } | null = null;
  const env = mkEnv({
    ctx: { maxWaitMs: 30 },
    ports: { random: ["aaaa0001"], context: () => { const r = h === null ? OK_EMPTY : OK; h?.release(); h = null; return r; } },
  });
  const ta = await issued(env, "前の発言");
  shownAndUsed(env, ta);
  h = hold(lockFile(env.paths, "session", env.ref));
  await env.send(started("clear"));
  const r = await env.send(human("次の発言"), { ctx: { mode: "summary", capabilities: { ...ALL_CAPS, turnCommands: false } } });
  assert.equal(h, null, "試験の前提（/context の間に鍵が戻った）");
  assert.equal(r.guidance?.mode, "summary");
  assert.deepEqual(r.enqueue, [{ sessionRef: env.ref, turn: ta }], "記録で確定した前の印を返す");
  const s = env.state()!;
  assert.equal(s.turns[ta].status, "reported");
  assert.equal(s.displayGen, 1);
  assert.deepEqual(s.injected, ["m1", "t1"]);
});

test("display-reset-twice: 当て済みの予定の後の、もう一度の時間切れの clear は新しい予定を作り、2 回目のリセットも当たる", async () => {
  const env = mkEnv({ ctx: { maxWaitMs: 30 }, ports: { random: ["aaaa0001", "bbbb0002", "cccc0003"], context: () => OK_EMPTY } });
  const ta = await issued(env, "前の発言");
  shownAndUsed(env, ta);
  const clearBusy = async () => {
    const h = hold(lockFile(env.paths, "session", env.ref));
    try { await env.send(started("clear")); } finally { h.release(); }
  };
  await clearBusy();
  assert.equal((await env.send(human("次の発言"))).guidance?.mode, "index");
  assert.equal(env.state()!.displayGen, 1, "1 回目を当てた");
  shownAndUsed(env, "bbbb0002");
  await clearBusy();
  const st = await env.send(stop);
  assert.deepEqual(st.enqueue, [{ sessionRef: env.ref, turn: "bbbb0002" }]);
  const s = env.state()!;
  assert.equal(s.displayGen, 2, "2 回目も当たる");
  assert.deepEqual(s.seen, []);
  assert.deepEqual(s.injected, []);
  assert.equal(s.turns.bbbb0002.status, "reported");
});

test("display-reset-once: clear の 2 段目が遅れて戻っても、先に当てた後の発言の表示の履歴をもう一度消さない", async () => {
  for (const kind of ["clear", "startup"] as const) {
    const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"], context: () => OK_EMPTY } });
    const ta = await issued(env, "前の発言");
    shownAndUsed(env, ta);
    let h: { release(): void } | null = hold(lockFile(env.paths, "session", env.ref));
    let tb: string | null = null;
    const lock = {
      ...env.ctx.lock,
      // clear の 2 段目がセッションの鍵を待つ間に、後の発言を発行し、その発言で m2 を表示する
      sleep: async (ms: number) => {
        if (h) {
          h.release();
          h = null;
          tb = ((await env.send(human("後の発言"))).guidance as { turn: string }).turn;
          writeSession(env.paths, env.ref, { ...env.state()!, seen: ["m2"] });
        }
        await new Promise((r) => setTimeout(r, ms));
      },
    };
    await env.send(started(kind), { ctx: { lock } });
    assert.equal(tb, "bbbb0002", `${kind}: 試験の前提（後の発言が割り込んだ）`);
    const s = env.state()!;
    assert.equal(s.displayGen, 1, `${kind}: 世代は 1 回だけ進む`);
    assert.deepEqual(s.seen, ["m2"], `${kind}: 後の発言の表示の履歴を消さない`);
    assert.equal(s.latest, "bbbb0002", kind);
    assert.equal(s.turns[ta].status, "reported", kind);
    assert.deepEqual(s.injected, [], kind);
  }
});

// ---- summary の返却前の再照合 ----

test("summary-binding-recheck: /context の間に本人・所属・設定が変わる・分からなくなると、通常の POST でも 405 の後の互換 GET でも案内せず injected も変えない", async () => {
  const changes: [string, () => SessionBinding | "unknown" | "denied"][] = [
    ["principal", () => ({ ...BIND, principal: "user:u2" })],
    ["team", () => ({ ...BIND, teamId: "team-b" })],
    ["config", () => ({ ...BIND, keyFingerprint: "fp2" })],
    ["unknown", () => "unknown"],
    ["denied", () => "denied"],
    ["throws", () => { throw new Error("binding failed"); }],
  ];
  for (const path of ["post", "compat-get"] as const) {
    for (const [name, after] of changes) {
      let changed = false;
      const switchBinding = (): ContextResult => { changed = true; return OK; };
      const env = mkEnv({
        mode: "summary", caps: { turnCommands: false },
        ports: {
          binding: () => (changed ? after() : { ...BIND }),
          context: () => (path === "post" ? switchBinding() : { kind: "http", status: 405 }),
          compatGet: () => switchBinding(),
        },
      });
      const label = `${path}/${name}`;
      assert.deepEqual(await env.send(human()), { enqueue: [] }, label);
      assert.ok(changed, `${label}: 試験の前提（通信の間に変わった）`);
      assert.ok(env.calls.binding >= 2, `${label}: 返す前にもう一度照合する`);
      assert.deepEqual(env.state()?.injected ?? [], [], `${label}: 注入した扱いにしない`);
    }
    // 変わらなければ通常どおり注入する
    const env = mkEnv({
      mode: "summary", caps: { turnCommands: false },
      ports: { context: () => (path === "post" ? OK : { kind: "http", status: 405 }) },
    });
    assert.deepEqual(await env.send(human()), { guidance: { mode: "summary", memories: [M1], todos: [T1] }, enqueue: [] }, path);
    assert.deepEqual(env.state()!.injected, ["m1", "t1"], path);
  }
});

test("summary-utterance-unconfirmed: 発言を確かめられない（区切りの経路の鍵が取れない・/context の間に clear が来て戻りでセッションの鍵が混む）と、summary は案内も注入もしない", async () => {
  // 区切りの経路の鍵が取れない
  const env = mkEnv({ mode: "summary", caps: { turnCommands: false }, ctx: { maxWaitMs: 30 } });
  const h = hold(lockFile(env.paths, "route", env.ctx.routeIndex));
  try {
    assert.deepEqual(await env.send(human()), { enqueue: [] });
  } finally { h.release(); }
  assert.deepEqual(env.state()?.injected ?? [], []);

  // /context の間に clear が完了し、戻りではセッションの鍵が混む
  let h2: { release(): void } | null = null;
  let env2!: Env;
  env2 = mkEnv({
    mode: "summary", caps: { turnCommands: false }, ctx: { maxWaitMs: 30 },
    ports: {
      context: async () => {
        await env2.send(started("clear"));
        h2 = hold(lockFile(env2.paths, "session", env2.ref));
        return OK;
      },
    },
  });
  try {
    assert.deepEqual(await env2.send(human()), { enqueue: [] });
  } finally { (h2 as { release(): void } | null)?.release(); }
  assert.deepEqual(env2.state()?.injected ?? [], []);
});

test("summary-history-unsaved: 照合と発言は確かめられ、履歴（injected）の保存だけに失敗したら、案内は返す", async () => {
  // 既存のセッションに書けない
  const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"] } });
  await issued(env);
  const before = env.state()!.injected;
  chmodSync(env.paths.sessions, 0o500);
  let e: Sent;
  try {
    e = await env.send(human(), { ctx: { mode: "summary", capabilities: { ...ALL_CAPS, turnCommands: false } } });
  } finally { chmodSync(env.paths.sessions, 0o700); }
  assert.deepEqual(e, { guidance: { mode: "summary", memories: [M1], todos: [T1] }, enqueue: [] });
  assert.deepEqual(env.state()!.injected, before, "履歴は変わらない");
});

test("boundary-interleave: N の 1 段目 → N+1 の 1 段目 → N の 2 段目 → N+1 の 2 段目の順でも、N は stale で何も外さず、N+1 が今の発言として発行され Stop の対象になる", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002", "cccc0003"] } });
  const ta = await issued(env, "最初の発言");
  const h = hold(lockFile(env.paths, "session", env.ref));
  const signal = () => { let r!: () => void; const p = new Promise<void>((res) => { r = res; }); return { p, r }; };
  const nWaiting = signal(), n1Waiting = signal(), gateN = signal();
  let nSleeps = 0, n1Sleeps = 0;
  const order: string[] = [];
  // N: 2 段目でセッションの鍵を待つ間に止める
  const lockN = { ...env.ctx.lock, sleep: async (ms: number) => { if (nSleeps++ === 0) { order.push("N:1段目の後"); nWaiting.r(); await gateN.p; } else await new Promise((r) => setTimeout(r, ms)); } };
  const pN = env.send(human("発言 N"), { ctx: { lock: lockN } });
  await nWaiting.p;
  // N+1: 1 段目を済ませ、2 段目でセッションの鍵を待つ間に N の 2 段目を先に終わらせる
  let pNdone: Promise<Sent> | null = null;
  const lockN1 = { ...env.ctx.lock, sleep: async (ms: number) => { if (n1Sleeps++ === 0) { order.push("N+1:1段目の後"); n1Waiting.r(); await pNdone; } else await new Promise((r) => setTimeout(r, ms)); } };
  const pN1 = env.send(human("発言 N+1"), { ctx: { lock: lockN1 } });
  await n1Waiting.p;
  pNdone = pN.then((r) => { order.push("N:2段目の後"); return r; });
  h.release();
  gateN.r();
  const rN = await pNdone;
  const rN1 = await pN1;
  order.push("N+1:2段目の後");
  assert.deepEqual(order, ["N:1段目の後", "N+1:1段目の後", "N:2段目の後", "N+1:2段目の後"], "試験の前提（順序）");
  assert.deepEqual(rN, { enqueue: [] }, "N は stale で案内しない");
  assert.equal(env.calls.context, 2, "N は /context を送らない");
  const tb = (rN1.guidance as { turn: string }).turn;
  assert.equal(tb, "bbbb0002", "N+1 は今の発言として発行する");
  const s = env.state()!;
  assert.equal(s.latest, tb);
  assert.equal(s.turns[ta].status, "open", "最初の印は N+1 の 2 段目で切り離されるだけ");
  const route = readRoute(env.paths, env.ctx.routeIndex);
  assert.ok(route.kind === "ok" && route.value.stopTurn === tb, "経路の Stop の対象は N+1 の印");
  assert.deepEqual(await env.send(stop), { block: { turn: tb, reason: "find" }, enqueue: [] });
});

test("summary-route-unreadable: 返す前の確認で経路のファイルを読めなければ（EACCES）、summary は案内も injected の更新もしない", { skip: ROOT_SKIP }, async () => {
  let env!: Env;
  const file = () => join(env.paths.routes, `${env.ctx.routeIndex}.json`);
  env = mkEnv({
    mode: "summary", caps: { turnCommands: false },
    // 区切りの後、/context の間に経路のファイルが読めなくなる
    ports: { context: () => { chmodSync(file(), 0o000); return OK; } },
  });
  let e: Sent;
  try {
    e = await env.send(human());
  } finally { chmodSync(file(), 0o600); }
  assert.deepEqual(e, { enqueue: [] });
  assert.deepEqual(env.state()?.injected ?? [], []);
});

// ---- Phase 3C Task 1 ----

/** 状態のファイル（セッション・経路）の今の内容。無ければ空。 */
function rawState(env: Env): string {
  const read = (f: string) => { try { return readFileSync(f, "utf8"); } catch { return ""; } };
  return read(join(env.paths.sessions, `${env.ref}.json`)) + "|" + read(join(env.paths.routes, `${env.ctx.routeIndex}.json`));
}

test("event-ctx-mismatch: sessionId か projectId が ctx と違う人の発言・startup・Stop は、状態を変えず ports を呼ばず鍵も取らない", async () => {
  const bodies: [string, EventBody][] = [["human", human()], ["startup", started("startup")], ["clear", started("clear")], ["stop", stop]];
  const wrongs: [string, Partial<EventV1>][] = [["sessionId", { sessionId: "s9" }], ["projectId", { projectId: "other" }]];
  for (const [bn, body] of bodies) {
    for (const [wn, wrong] of wrongs) {
      const label = `${bn}/${wn}`;
      // 状態がある（発行済み）
      const env = mkEnv();
      await issued(env);
      const before = rawState(env);
      const calls = { ...env.calls };
      const trace = env.trace.length;
      const r = await handleDetailed(env.ctx, env.ports, { ...ev(env.sessionId, body), ...wrong });
      assert.deepEqual(r, { effect: { enqueue: [] }, queued: [] }, label);
      assert.equal(rawState(env), before, `${label}: 状態を変えない`);
      assert.deepEqual(env.calls, calls, `${label}: ports を呼ばない`);
      assert.equal(env.trace.length, trace, `${label}: 鍵を取らない`);
      // 状態が無い：鍵のファイルも状態のディレクトリも作らない
      const fresh = mkEnv();
      await handleDetailed(fresh.ctx, fresh.ports, { ...ev(fresh.sessionId, body), ...wrong });
      assert.equal(existsSync(fresh.paths.root), false, `${label}: 何も作らない`);
      assert.deepEqual(fresh.calls, { binding: 0, context: 0, compat: 0, status: 0, mask: 0, random: 0 }, label);
    }
  }
  // 合っていれば今までどおり処理する（照らす値が ctx 側であること）
  const env = mkEnv();
  assert.equal((await env.send(human())).guidance?.mode, "index");
});

test("new-session-origin: 新しいセッションの状態に ctx.origin が入る（index の発行・summary の記録のどちらでも）", async () => {
  const env = mkEnv();
  await issued(env);
  assert.equal(env.state()!.origin, ORIGIN);
  const env2 = mkEnv({ mode: "summary", ctx: { origin: "/synthetic/origin-b" } });
  assert.equal((await env2.send(human())).guidance?.mode, "summary");
  assert.equal(env2.state()!.origin, "/synthetic/origin-b");
});

test("status-outcome-stops-comm: summary で状態表示が timed-out・unreaped・auth なら /context 0 回・案内なし。source-missing・failed は /context 1 回・注入あり", async () => {
  const stops: StatusOutcome[] = ["timed-out", "unreaped", "auth"];
  for (const outcome of stops) {
    const env = mkEnv({ mode: "summary", ports: { showStatus: () => ({ ok: false, authFailed: outcome === "auth", outcome }) } });
    assert.deepEqual(await env.send(human("isac status", true)), { enqueue: [] }, outcome);
    assert.deepEqual([env.calls.status, env.calls.binding, env.calls.mask, env.calls.context, env.calls.compat], [1, 0, 0, 0, 0], outcome);
  }
  // outcome:"auth" だけでも止める（authFailed:false でも。authFailed に頼らず outcome を見る）
  {
    const env = mkEnv({ mode: "summary", ports: { showStatus: () => ({ ok: false, authFailed: false, outcome: "auth" }) } });
    assert.deepEqual(await env.send(human("isac status", true)), { enqueue: [] }, "auth/authFailed:false");
    assert.deepEqual([env.calls.status, env.calls.binding, env.calls.mask, env.calls.context, env.calls.compat], [1, 0, 0, 0, 0], "auth/authFailed:false");
  }
  for (const outcome of ["source-missing", "failed"] as const) {
    const env = mkEnv({ mode: "summary", ports: { showStatus: () => ({ ok: false, authFailed: false, outcome }) } });
    assert.deepEqual(await env.send(human("isac status", true)), { guidance: { mode: "summary", memories: [M1], todos: [T1] }, enqueue: [] }, outcome);
    assert.deepEqual([env.calls.status, env.calls.context], [1, 1], outcome);
  }
  // ok も続ける。index はどの結果でもそこで終える（3B どおり）
  const ok = mkEnv({ mode: "summary" });
  assert.equal((await ok.send(human("isac status", true))).guidance?.mode, "summary");
  for (const outcome of ["ok", "source-missing", "failed", "timed-out"] as const) {
    const env = mkEnv({ ports: { showStatus: () => ({ ok: outcome === "ok", authFailed: false, outcome }) } });
    assert.deepEqual(await env.send(human("isac status", true)), { enqueue: [] }, `index/${outcome}`);
    assert.equal(env.calls.context, 0, `index/${outcome}`);
  }
});

// ---- 区切りの前半を本人の照合から分ける・会話全体のリセット・起点の照合（Phase 3C Task 2。決めること 1） ----

const O1 = BIND.originHash;
const O2 = "o2";

/** env の ctx から区切りの前半の文脈を作る（起点だけ差し替えられる）。 */
function rcOf(env: Env, originHash: string = O1, over: Partial<HandleContext> = {}): RouteContext {
  const c = { ...env.ctx, ...over };
  return { paths: c.paths, routeIndex: c.routeIndex, lock: c.lock, maxWaitMs: c.maxWaitMs, diag: c.diag, deadline: c.deadline, now: c.now, originHash };
}

/** Adapter の流れ（前半 → handle に前半の結果を渡す）。前半で終われば "origin-mismatch" か null。 */
async function viaBoundary(env: Env, body: EventBody, o: { originHash?: string; ctx?: Partial<HandleContext> } = {}): Promise<Sent | "origin-mismatch" | null> {
  const kind = body.kind === "user_message" ? "user_message" : (body as { reason: "startup" | "clear" }).reason;
  const b = await beginBoundary(rcOf(env, o.originHash ?? O1, o.ctx), kind);
  if (b === null) return null;
  if (b.kind === "origin-mismatch") return "origin-mismatch";
  return env.send(body, { ctx: o.ctx, boundary: b });
}

function routeOf(env: Env) {
  const r = readRoute(env.paths, env.ctx.routeIndex);
  assert.ok(r.kind === "ok", "経路が読める");
  return r.value;
}

/** 印 ta で m1 を見せた（seen に足した）だけの状態にする（報告はしない）。 */
function shownOnly(env: Env, ta: string): void {
  const s = applyFind(env.state()!, ta, { scene: [HIT_M1], extra: [] }, ["design"], T0).state;
  writeSession(env.paths, env.ref, { ...s, seen: [...s.seen, "m1"] });
}

/** 同じ状態の置き場所で、本人だけが違う（u2・u3 …）環境を作る。 */
function otherPrincipal(base: Env, principal: string, o: { ports?: PortsOpts } = {}): Env {
  const b = { ...BIND, principal };
  const ref = sessionRef({ url: b.url, principal, projectId: "demo", agent: "claude-code", sessionId: base.sessionId });
  const env = mkEnv({
    dir: base.dir, sessionId: base.sessionId, ports: { binding: () => ({ ...b }), context: () => OK_EMPTY, ...o.ports },
    ctx: { session: { ref, principalKey: principalKey(b), httpSessionId: base.sessionId, projectId: "demo" } },
  });
  return { ...env, ref, state: () => { const r = readSession(env.paths, ref); return r.kind === "ok" ? r.value : null; } };
}

test("boundary-before-identity: 前半だけ（本人不明の模擬）で経路の発言を替えて stopTurn を外し、sessionRef とセッションは変えない。続く Stop は止めない", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001"] } });
  const a1 = await issued(env);
  const r0 = routeOf(env);
  assert.equal(r0.stopTurn, a1, "試験の前提");
  const sessionBefore = readFileSync(join(env.paths.sessions, `${env.ref}.json`), "utf8");
  const calls = { ...env.calls };
  const b = await beginBoundary(rcOf(env), "user_message");
  assert.ok(b !== null && b.kind === "user_message");
  const r1 = routeOf(env);
  assert.notEqual(r1.utterance, r0.utterance);
  assert.equal(r1.utterance, b.utterance);
  assert.equal(r1.stopTurn, null);
  assert.equal(r1.sessionRef, r0.sessionRef, "前半では付け替えない");
  assert.equal(r1.originHash, O1);
  assert.equal(readFileSync(join(env.paths.sessions, `${env.ref}.json`), "utf8"), sessionBefore, "確定・切り離しをしない");
  assert.deepEqual(env.calls, calls, "前半は ports を呼ばない");
  const st = await env.send(stop);
  assert.equal(st.block, undefined, "前の印で止めない");
});

test("boundary-handed-once: 前半の結果を渡した handle は経路の発言を 2 回替えず、待ちの予算は前半と後半で 1 つ", async () => {
  let vt = 0;
  let hr: { release(): void } | null = null;
  const lock = {
    now: () => vt, pollMs: 10,
    sleep: async (ms: number) => { vt += ms; if (hr && vt >= 40) { hr.release(); hr = null; } },
  };
  const env = mkEnv({ ctx: { maxWaitMs: 100, lock }, ports: { random: ["aaaa0001", "bbbb0002"] } });
  await issued(env);
  // 混んでいなければ、handle の後の経路の発言は前半の値のまま。発行した印もその値
  const b0 = await beginBoundary(rcOf(env), "user_message");
  assert.ok(b0 !== null && b0.kind === "user_message");
  const r = await env.send(human("次の発言"), { boundary: b0 });
  const tb = (r.guidance as { turn: string }).turn;
  assert.equal(routeOf(env).utterance, b0.utterance, "handle は経路の発言を替えない");
  assert.equal(env.state()!.turns[tb].utterance, b0.utterance);
  // 前半で経路の鍵を 40 ms 待つ → 後半のセッションの鍵は残りの 60 ms だけ待つ
  hr = hold(lockFile(env.paths, "route", env.ctx.routeIndex));
  const b = await beginBoundary(rcOf(env), "user_message");
  assert.ok(b !== null && b.kind === "user_message");
  assert.equal(b.budget.spentMs, 40, "前半で使った待ち");
  const hs = hold(lockFile(env.paths, "session", env.ref));
  const t0 = vt;
  try {
    assert.deepEqual(await env.send(human("混んだ発言"), { boundary: b }), { enqueue: [] });
  } finally { hs.release(); }
  assert.equal(vt - t0, 60, "後半は残りだけ待つ（予算は 1 つ）");
  assert.equal(b.budget.spentMs, 100);
  assert.equal(routeOf(env).utterance, b.utterance, "後半は経路の発言を替えない");
});

test("boundary-kind-mismatch: 前半の種類がイベントと合わなければ何もしない", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001"] } });
  await issued(env);
  const b = await beginBoundary(rcOf(env), "clear");
  assert.ok(b !== null && b.kind === "clear");
  const before = rawState(env);
  const calls = { ...env.calls };
  for (const body of [human(), started("startup"), started("compact"), started("resume"), stop, notify]) {
    assert.deepEqual(await env.send(body, { boundary: b }), { enqueue: [] }, JSON.stringify(body));
  }
  assert.equal(rawState(env), before);
  assert.deepEqual(env.calls, calls);
});

test("slow-identity-reordered: 発言 1 の前半 → 発言 2 の前半と handle → 発言 1 の handle（遅い /me）では、発言 1 は何も出さず t2 が残る", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"] } });
  const a1 = await issued(env, "最初の発言");
  const b1 = await beginBoundary(rcOf(env), "user_message");
  assert.ok(b1 !== null && b1.kind === "user_message");
  assert.equal((await env.send(stop)).block, undefined, "発言 1 の前半の後の Stop は止めない");
  assert.equal(env.state()!.turns[a1].blocked, false);
  const b2 = await beginBoundary(rcOf(env), "user_message");
  assert.ok(b2 !== null && b2.kind === "user_message");
  const r2 = await env.send(human("発言 2"), { boundary: b2 });
  const t2 = (r2.guidance as { turn: string }).turn;
  assert.equal(t2, "bbbb0002");
  const calls = { ...env.calls };
  assert.deepEqual(await env.send(human("発言 1"), { boundary: b1 }), { enqueue: [] }, "発言 1 は何も出さない");
  assert.deepEqual(env.calls, calls, "発言 1 は通信しない");
  assert.equal(env.state()!.latest, t2);
  assert.equal(routeOf(env).stopTurn, t2);
});

test("reset-all-other-ref: A が m1 を見せて報告 → B の clear → A の人の発言で A の表示の履歴が 1 回リセットされ、find が m1 を見せる", async () => {
  const envA = mkEnv({ ports: { random: ["aaaa0001", "aaaa0002"], context: () => OK_EMPTY } });
  const envB = otherPrincipal(envA, "user:u2");
  const a1 = await issued(envA, "A の発言");
  shownAndUsed(envA, a1);
  assert.ok(typeof await viaBoundary(envB, started("clear")) === "object", "B の clear は区切る");
  const r = await viaBoundary(envA, human("A の次の発言"));
  assert.ok(typeof r === "object" && r !== null);
  assert.equal((r.guidance as { turn: string }).turn, "aaaa0002");
  const s = envA.state()!;
  assert.equal(s.displayGen, 1);
  assert.deepEqual(s.seen, []);
  assert.equal(s.turns[a1].status, "reported");
  assert.deepEqual(findAgain(envA, "aaaa0002"), { shown: ["m1"], seenCount: 0 });
});

test("reset-all-once: 同じ resetAll は 1 回だけ当て、新しく作ったセッションには当てない", async () => {
  const envA = mkEnv({ ports: { random: ["aaaa0001", "aaaa0002", "aaaa0003"], context: () => OK_EMPTY } });
  const envB = otherPrincipal(envA, "user:u2");
  const a1 = await issued(envA, "A の発言");
  shownAndUsed(envA, a1);
  await viaBoundary(envB, started("clear"));
  await viaBoundary(envA, human("A の 2 回目"));
  assert.equal(envA.state()!.displayGen, 1, "試験の前提（当たった）");
  writeSession(envA.paths, envA.ref, { ...envA.state()!, seen: ["m2"] });
  await viaBoundary(envA, human("A の 3 回目"));
  await envA.send(stop);
  let s = envA.state()!;
  assert.equal(s.displayGen, 1, "2 回目は当てない");
  assert.deepEqual(s.seen, ["m2"]);
  // 新しく作る C のセッションは当て済みで始める
  const envC = otherPrincipal(envA, "user:u3", { ports: { random: ["cccc0001"] } });
  assert.equal(((await viaBoundary(envC, human("C の発言"))) as Sent).guidance?.mode, "index");
  s = envC.state()!;
  assert.equal(s.resetApplied, routeOf(envA).resetAll);
  writeSession(envC.paths, envC.ref, { ...s, seen: ["m3"] });
  await envC.send(stop);
  s = envC.state()!;
  assert.equal(s.displayGen, 0, "C には当てない");
  assert.deepEqual(s.seen, ["m3"]);
});

test("reset-legacy-pending: 起点を確かめた 3B の pendingReset は、その参照にだけ当て、次の clear で resetAll に置き換わる", async () => {
  const envA = mkEnv({ ports: { random: ["aaaa0001", "aaaa0002"], context: () => OK_EMPTY } });
  const envB = otherPrincipal(envA, "user:u2", { ports: { random: ["bbbb0001"] } });
  assert.equal(((await viaBoundary(envB, human("B の発言"))) as Sent).guidance?.mode, "index");
  writeSession(envB.paths, envB.ref, { ...envB.state()!, seen: ["m7"] });
  const a1 = await issued(envA, "A の発言");
  shownAndUsed(envA, a1);
  const r0 = routeOf(envA);
  assert.equal(r0.originHash, O1, "試験の前提（経路に起点があり今と同じ）");
  writeRoute(envA.paths, envA.ctx.routeIndex, { ...r0, pendingReset: { sessionRef: envA.ref, id: "legacy1" } });
  await viaBoundary(envA, human("A の次の発言"));
  let a = envA.state()!;
  assert.equal(a.displayGen, 1, "A に当てる");
  assert.equal(a.resetApplied, "legacy1");
  assert.deepEqual(a.seen, []);
  await envB.send(stop);
  let b = envB.state()!;
  assert.equal(b.displayGen, 0, "B には当てない");
  assert.deepEqual(b.seen, ["m7"]);
  assert.equal(routeOf(envA).pendingReset?.id, "legacy1", "人の発言では引き継ぐ");
  // 次の clear で resetAll に置き換わる
  await viaBoundary(envA, started("clear"));
  const r1 = routeOf(envA);
  assert.equal(r1.pendingReset, undefined);
  assert.equal(typeof r1.resetAll, "string");
  await envB.send(stop);
  b = envB.state()!;
  assert.equal(b.displayGen, 1, "clear の resetAll は B にも当たる");
  a = envA.state()!;
  assert.equal(a.resetApplied, r1.resetAll);
});

test("origin-mismatch-boundary: 別の起点の人の発言・startup・clear は何も書かず ports も呼ばない。別の起点の Stop も止めず、元の起点の Stop は 1 回止める", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001"] } });
  const a1 = await issued(env);
  shownOnly(env, a1);
  const before = rawState(env);
  const calls = { ...env.calls };
  for (const body of [human("別の起点の発言"), started("startup"), started("clear")]) {
    const label = JSON.stringify(body);
    const nd = env.diags.length;
    assert.equal(await viaBoundary(env, body, { originHash: O2 }), "origin-mismatch", label);
    assert.deepEqual(env.diags.slice(nd), [{
      op: body.kind === "user_message" ? "user_message" : "session_started",
      stage: body.kind === "user_message" ? "before-request" : "write", reason: "ORIGIN_MISMATCH", count: 1,
    }], `${label}: 診断を 1 件`);
    // ctx の起点が違う handle（前半を自分で行う）も同じ
    assert.deepEqual(await env.send(body, { ctx: { originHash: O2 } }), { enqueue: [] }, label);
    assert.equal(rawState(env), before, `${label}: 経路とセッションは前後でバイトまで同じ`);
    assert.deepEqual(env.calls, calls, `${label}: ports を呼ばない`);
  }
  // 別の起点の Stop（照合値の起点も O2）は止めず、状態も変えない
  const b2 = { ...BIND, originHash: O2 };
  const envO2 = mkEnv({ dir: env.dir, ports: { binding: () => ({ ...b2 }) }, ctx: { originHash: O2 } });
  assert.deepEqual(await envO2.send(stop), { enqueue: [] });
  assert.equal(rawState(env), before);
  // 元の起点の Stop は a1 で 1 回止める
  assert.deepEqual(await env.send(stop), { block: { turn: a1, reason: "report" }, enqueue: [] });
  assert.equal((await env.send(stop)).block, undefined, "1 回だけ");
});

test("origin-legacy-route: 起点の無い 3B の経路は、sessionRef が結ばれていれば確かめられないとして何も書かず、null なら今の起点を書いて区切る", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001"] } });
  await issued(env);
  const { originHash: _drop, ...legacy } = routeOf(env);
  writeRoute(env.paths, env.ctx.routeIndex, legacy);
  const before = rawState(env);
  for (const kind of ["user_message", "startup", "clear"] as const) {
    assert.deepEqual(await beginBoundary(rcOf(env), kind), { kind: "origin-mismatch" }, kind);
    assert.equal(rawState(env), before, `${kind}: 呼び出し元の値で上書きしない`);
  }
  // sessionRef が null の 3B の経路
  const fresh = mkEnv();
  writeRoute(fresh.paths, fresh.ctx.routeIndex, { v: 1, utterance: "u0", sessionRef: null, stopTurn: null, updatedAt: new Date(T0).toISOString() });
  const b = await beginBoundary(rcOf(fresh), "user_message");
  assert.ok(b !== null && b.kind === "user_message");
  const r = routeOf(fresh);
  assert.equal(r.originHash, O1);
  assert.equal(r.utterance, b.utterance);
  // 経路が無ければ今の値で作る
  const none0 = mkEnv();
  const b0 = await beginBoundary(rcOf(none0, "o-new"), "startup");
  assert.ok(b0 !== null && b0.kind === "startup");
  assert.equal(routeOf(none0).originHash, "o-new");
});

test("origin-legacy-dormant: 起点の無い 3B の経路（結ばれたセッションの起点は今と違う）は休止のまま。古い印で止めず、確定もしない", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001"] } });
  const a1 = await issued(env);
  const { originHash: _drop, ...legacy } = routeOf(env);
  writeRoute(env.paths, env.ctx.routeIndex, legacy);
  // Ruling P3: セッションに保存した起点は今の起点と違う（補いの条件を満たさない）
  writeSession(env.paths, env.ref, { ...env.state()!, binding: { ...BIND, originHash: "o-old" } });
  const before = rawState(env);
  for (const body of [human("発言"), started("clear")]) {
    assert.equal(await viaBoundary(env, body), "origin-mismatch", JSON.stringify(body));
  }
  assert.equal(rawState(env), before, "経路は変わらない");
  assert.deepEqual(await env.send(stop), { enqueue: [] }, "古い印を復活させない");
  assert.equal(env.state()!.turns[a1].status, "open", "確定もしない");
  for (let i = 0; i < 3; i++) assert.equal(await viaBoundary(env, human(`発言 ${i}`)), "origin-mismatch");
  assert.equal(rawState(env), before, "休止のまま");
});

test("origin-control-reset（対照）: 同じ起点で本人だけが違う B の clear は resetAll を書き、A の次の照合済みの処理で A に当たる", async () => {
  const envA = mkEnv({ ports: { random: ["aaaa0001"] } });
  const envB = otherPrincipal(envA, "user:u2");
  const a1 = await issued(envA);
  shownOnly(envA, a1);
  const b = await beginBoundary(rcOf(envB), "clear");
  assert.ok(b !== null && b.kind === "clear");
  await envB.send(started("clear"), { boundary: b });
  assert.equal(routeOf(envA).resetAll, b.utterance);
  await envA.send(stop);
  const s = envA.state()!;
  assert.equal(s.displayGen, 1);
  assert.deepEqual(s.seen, []);
  assert.equal(s.resetApplied, b.utterance);
});

test("route-rebound-at-issue: 後に発行した B が経路の Stop の対象を持ち、A の Stop は止めず、B の Stop は 1 回だけ止める", async () => {
  const envA = mkEnv({ ports: { random: ["aaaa0001"] } });
  const envB = otherPrincipal(envA, "user:u2", { ports: { random: ["bbbb0001"] } });
  const a1 = await issued(envA, "A の発言");
  assert.equal(routeOf(envA).sessionRef, envA.ref);
  const rb = await viaBoundary(envB, human("B の発言"));
  const b1 = ((rb as Sent).guidance as { turn: string }).turn;
  const r = routeOf(envA);
  assert.equal(r.sessionRef, envB.ref);
  assert.equal(r.stopTurn, b1);
  assert.equal((await envA.send(stop)).block, undefined, "A は止めない");
  assert.equal(envA.state()!.turns[a1].blocked, false);
  assert.deepEqual(await envB.send(stop), { block: { turn: b1, reason: "find" }, enqueue: [] });
  assert.equal((await envB.send(stop)).block, undefined, "1 回だけ");
});

test("origin-route-unreadable: 起点を照らす前半で経路のファイルを読めなければ（EACCES）、確かめられないとして何も書かない。照らさない 3B の呼び方は今までどおり 2 段目で切り離す", { skip: ROOT_SKIP }, async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001"] } });
  const a1 = await issued(env);
  const file = join(env.paths.routes, `${env.ctx.routeIndex}.json`);
  const before = rawState(env);
  const calls = { ...env.calls };
  chmodSync(file, 0o000);
  try {
    assert.deepEqual(await beginBoundary(rcOf(env), "user_message"), { kind: "origin-mismatch" });
    assert.deepEqual(await env.send(human()), { enqueue: [] });
    assert.deepEqual(env.calls, calls, "ports を呼ばない");
  } finally { chmodSync(file, 0o600); }
  assert.equal(rawState(env), before);
  // 起点を照らさない 3B の呼び方（ctx.originHash なし）は Task 3 で無くなった（Ruling P4: originHash は必須）
  assert.equal(env.state()!.latest, a1);
});

test("stop-route-not-ok: Stop で経路が無い・壊れて隔離したなら、onStop を呼ばず（止めも確定もしない）、ORIGIN_MISMATCH の診断も残さない", async () => {
  for (const how of ["absent", "corrupt"] as const) {
    const env = mkEnv({ ports: { random: ["aaaa0001"] } });
    const a1 = await issued(env);
    const file = join(env.paths.routes, `${env.ctx.routeIndex}.json`);
    if (how === "absent") rmSync(file);
    else writeFileSync(file, "{", { mode: 0o600 });
    const nd = env.diags.length;
    assert.deepEqual(await env.send(stop), { enqueue: [] }, how);
    assert.deepEqual(env.diags.slice(nd), [], `${how}: 診断を残さない`);
    const s = env.state()!;
    assert.equal(s.latest, a1, `${how}: latest はそのまま`);
    assert.equal(s.turns[a1].blocked, false, `${how}: 止めていない`);
    assert.equal(s.turns[a1].status, "open", `${how}: 確定していない`);
    if (how === "corrupt") assert.ok(readdirSync(env.paths.quarantine).some((f) => f.startsWith("route-")), "壊れた経路は隔離する");
  }
});

// ---- 照合値の付け替え・所属の変更・Stop の組と世代・起点の補い（Phase 3C Task 3。決めること 1・2・4・8） ----

/** 照合値と同じ本人（本人の確認の差し替え口が返す値）。 */
const sameId = (b: SessionBinding) => ({ principal: b.principal, userId: "u1", teamId: b.teamId, sharedAdmin: false });
/** 同じセッションに対するターン付き操作の文脈（照合値は bind。通信は数えるだけで 500 を返す）。 */
function turnCtx(env: Env, bind: SessionBinding, fetched: string[] = []): TurnContext {
  const client = createClient({
    baseUrl: bind.url, apiKey: null, deadline: Date.now() + 10_000, now: Date.now, actor: "agent:claude-code",
    fetch: (async (url: unknown) => {
      fetched.push(String(url));
      return new Response(JSON.stringify({ scene: [HIT_M1], extra: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  });
  return {
    projectId: "demo", projectSource: "local", client, agent: "claude-code", writable: true, mask: async (t) => t,
    sessionRef: env.ref, httpSessionId: env.sessionId, paths: env.paths, binding: () => bind,
    identity: async () => sameId(bind), localIdentity: () => sameId(bind), stillValid: () => true, revoke: async () => {},
    lock: { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), pollMs: 2 }, maxWaitMs: 2000,
    deadline: Date.now() + 60_000, now: () => T0 + 1000, diag: () => {},
  };
}
const opReqs = (turn: string) => ({
  find: { v: 1, op: "find", input: { scenes: ["design"], query: "接続先の決め方", turn } },
  read: { v: 1, op: "read", input: { id: "m1", turn } },
  report: { v: 1, op: "report", input: { turn, use: ["m1"], skip: [], unread: "rest" } },
  none: { v: 1, op: "none", input: { turn } },
});
const codeOf = (r: TurnResult): string => (r.response.ok ? "OK" : (r.response as { error: { code: string } }).error.code);

/** 印のすべての操作が、通信 0 回・状態を変えずに DENIED になることを確かめる。 */
async function allDenied(env: Env, turn: string, bind: SessionBinding, label: string): Promise<void> {
  const fetched: string[] = [];
  const before = rawState(env);
  for (const [op, req] of Object.entries(opReqs(turn))) {
    assert.equal(codeOf(await executeTurn(turnCtx(env, bind, fetched), req)), "DENIED", `${label}: ${op}`);
  }
  assert.deepEqual(fetched, [], `${label}: 通信しない`);
  assert.equal(rawState(env), before, `${label}: 状態を変えない`);
}

/** 印から team の項目を取り除く（3B の形の印）。 */
function stripTeam(env: Env, turn: string): void {
  const s = env.state()!;
  const { team: _drop, ...t } = s.turns[turn];
  writeSession(env.paths, env.ref, { ...s, turns: { ...s.turns, [turn]: t } });
}

test("combo-stop-mismatch: 組 c1 で発行して検索した未報告の印は、組 c2・null の Stop で止めず missing に確定し、c1 に戻した Stop は何もしない。報告済みなら reported", async () => {
  for (const cur of ["c2", null] as const) {
    const env = mkEnv({ ports: { random: ["aaaa0001"] } });
    const a1 = await issued(env);
    assert.equal(env.state()!.turns[a1].combo, "c1", "発行時の組を残す");
    shownOnly(env, a1);
    assert.deepEqual(await env.send(stop, { ctx: { combo: cur } }), { enqueue: [{ sessionRef: env.ref, turn: a1 }] }, String(cur));
    const s = env.state()!;
    assert.equal(s.turns[a1].status, "missing");
    assert.equal(s.turns[a1].blocked, false);
    assert.equal(s.latest, null);
    const before = rawState(env);
    assert.deepEqual(await env.send(stop), { enqueue: [] }, "c1 に戻しても止めない");
    assert.equal(rawState(env), before);
  }
  const env = mkEnv({ ports: { random: ["aaaa0001"] } });
  const a1 = await issued(env);
  shownAndUsed(env, a1);
  assert.deepEqual(await env.send(stop, { ctx: { combo: "c2" } }), { enqueue: [{ sessionRef: env.ref, turn: a1 }] });
  assert.equal(env.state()!.turns[a1].status, "reported");
});

test("combo-stop-null-pair: 組の無い印（3B の形）・組が null の印は、今の組が null でも止めない（null どうしで止めない）", async () => {
  for (const [label, issueCombo] of [["3B の形", undefined], ["null", null]] as const) {
    const env = mkEnv({ ports: { random: ["aaaa0001"] } });
    const e = await env.send(human(), { ctx: { combo: issueCombo } });
    const a1 = (e.guidance as { turn: string }).turn;
    const t = env.state()!.turns[a1];
    if (issueCombo === undefined) assert.ok(!("combo" in t), `${label}: 項目なし`);
    else assert.equal(t.combo, null, label);
    const r = await env.send(stop, { ctx: { combo: null } });
    assert.equal(r.block, undefined, label);
    assert.equal(env.state()!.turns[a1].status, "missing", label);
  }
  // 空の文字列の組どうしでも止めない
  const env = mkEnv({ ports: { random: ["aaaa0001"] } });
  await env.send(human(), { ctx: { combo: "" } });
  assert.equal((await env.send(stop, { ctx: { combo: "" } })).block, undefined, "空の組");
});

test("combo-stop-match: 同じ組なら 3B と同じく 1 回だけ止める", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001"] } });
  const a1 = await issued(env);
  assert.deepEqual(await env.send(stop), { block: { turn: a1, reason: "find" }, enqueue: [] });
  assert.deepEqual(await env.send(stop), { enqueue: [{ sessionRef: env.ref, turn: a1 }] });
});

test("rebind-key-rotation: 鍵の指紋だけが違う照合値の人の発言で印を出し、照合値の指紋を付け替える。旧い指紋の report は DENIED、新しい指紋の遅延報告は受ける", async () => {
  let cur: SessionBinding = { ...BIND };
  const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"], binding: () => ({ ...cur }), context: () => OK_EMPTY } });
  const a1 = await issued(env);
  assert.equal(a1, "aaaa0001");
  shownOnly(env, a1);
  cur = { ...BIND, keyFingerprint: "fp2" };
  const e = await env.send(human("鍵を替えた後の発言"));
  assert.equal((e.guidance as { turn: string }).turn, "bbbb0002", JSON.stringify(e));
  assert.equal(env.state()!.binding.keyFingerprint, "fp2");
  assert.equal(codeOf(await executeTurn(turnCtx(env, { ...BIND }), opReqs(a1).report)), "DENIED", "旧い指紋");
  const r = await executeTurn(turnCtx(env, { ...cur }), opReqs(a1).report);
  assert.deepEqual((r.response as { data?: unknown }).data, { turn: a1, recorded: true }, JSON.stringify(r.response));
});

test("rebind-summary: 鍵を替えた summary の発言でも照合値を付け替えて注入を記録する（同じ内容の次の発言の exclude_ids の元になる）", async () => {
  let cur: SessionBinding = { ...BIND };
  let res: ContextResult = { kind: "ok", todos: [T1], reviewIds: [], memories: [] };
  const env = mkEnv({ mode: "summary", caps: { turnCommands: false }, ports: { binding: () => ({ ...cur }), context: () => res } });
  await env.send(human());
  assert.deepEqual(env.state()!.injected, ["t1"], "試験の前提（セッションがある）");
  cur = { ...BIND, keyFingerprint: "fp2" };
  res = { kind: "ok", todos: [], reviewIds: [], memories: [M1] };
  assert.equal((await env.send(human())).guidance?.mode, "summary");
  const s = env.state()!;
  assert.equal(s.binding.keyFingerprint, "fp2");
  assert.deepEqual(s.injected, ["t1", "m1"], "recorded（unsaved ではない）");
  // 同じ内容の 2 回目: 照合値は合い、injected は保たれる（Adapter が exclude_ids に入れる。Ruling P7）
  assert.equal((await env.send(human())).guidance?.mode, "summary");
  assert.deepEqual(env.state()!.injected, ["t1", "m1"]);
});

test("team-change-new-gen: 同じ本人で所属が t1 → t2 に変わった人の発言は、照合値を付け替えて新しい表示の世代を始める。旧い所属の印は DENIED、送信待ちの印の team は保つ", async () => {
  let cur: SessionBinding = { ...BIND, teamId: "t1" };
  const env = mkEnv({ ports: { random: ["aaaa0000", "aaaa0001", "bbbb0002"], binding: () => ({ ...cur }), context: () => OK_EMPTY } });
  const a0 = await issued(env, "最初の発言");
  shownAndUsed(env, a0);
  const a1 = await issued(env, "二つ目の発言");
  shownOnly(env, a1);
  const s0 = env.state()!;
  assert.equal(s0.turns[a0].send, "queued", "試験の前提（送信待ち）");
  assert.equal(s0.turns[a1].team, "t1");
  assert.ok(s0.seen.length > 0);
  cur = { ...BIND, teamId: "t2" };
  const e = await env.send(human("所属を替えた後の発言"));
  const b = (e.guidance as { turn: string }).turn;
  assert.equal(b, "bbbb0002");
  const s = env.state()!;
  assert.equal(s.binding.teamId, "t2");
  assert.equal(s.displayGen, s0.displayGen + 1);
  assert.deepEqual(s.seen, []);
  assert.deepEqual(s.injected, []);
  assert.equal(s.turns[b].team, "t2");
  assert.equal(s.turns[a0].team, "t1");
  assert.equal(s.turns[a0].send, "queued");
  await allDenied(env, a1, { ...cur }, "旧い所属の印");
});

test("team-change-summary: summary でも所属の変更で新しい表示の世代を始める", async () => {
  let cur: SessionBinding = { ...BIND, teamId: "t1" };
  let res: ContextResult = { kind: "ok", todos: [], reviewIds: [], memories: [M1] };
  const env = mkEnv({ mode: "summary", caps: { turnCommands: false }, ports: { binding: () => ({ ...cur }), context: () => res } });
  await env.send(human());
  const s0 = env.state()!;
  assert.deepEqual(s0.injected, ["m1"]);
  cur = { ...BIND, teamId: "t2" };
  res = OK_EMPTY;
  await env.send(human());
  const s = env.state()!;
  assert.equal(s.binding.teamId, "t2");
  assert.equal(s.displayGen, s0.displayGen + 1);
  assert.deepEqual(s.injected, []);
  assert.deepEqual(s.seen, []);
});

/** 所属 t1 で印 a1 を出して検索し、team を加工してから t2 に付け替える。 */
async function teamPinEnv(prep: (env: Env, a1: string) => void, o: { reported?: boolean } = {}): Promise<{ env: Env; a1: string; cur: SessionBinding }> {
  const box = { cur: { ...BIND, teamId: "t1" } as SessionBinding };
  const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"], binding: () => ({ ...box.cur }), context: () => OK_EMPTY } });
  const a1 = await issued(env);
  if (o.reported) {
    shownAndUsed(env, a1);
    await env.send(stop);
  } else shownOnly(env, a1);
  prep(env, a1);
  box.cur = { ...BIND, teamId: "t2" };
  assert.equal((await env.send(human("付け替える発言"))).guidance?.mode, "index");
  assert.equal(env.state()!.binding.teamId, "t2", "試験の前提（付け替えた）");
  return { env, a1, cur: box.cur };
}

test("team-pin-missing: team の無い 3B の形の印は、付け替えの前に旧い所属 t1 を書き、以後の操作は DENIED", async () => {
  const { env, a1, cur } = await teamPinEnv((e, t) => stripTeam(e, t));
  assert.equal(env.state()!.turns[a1].team, "t1");
  await allDenied(env, a1, cur, "team の無い印");
});

test("team-pin-null: 明示の team:null の印は付け替えの後も null のまま、操作は DENIED", async () => {
  const { env, a1, cur } = await teamPinEnv((e, t) => {
    const s = e.state()!;
    writeSession(e.paths, e.ref, { ...s, turns: { ...s.turns, [t]: { ...s.turns[t], team: null } } });
  });
  const t = env.state()!.turns[a1];
  assert.ok("team" in t && t.team === null, "null を上書きしない");
  await allDenied(env, a1, cur, "null の印");
});

test("team-pin-queued: team の無い送信待ちの印は、付け替えの後に team:t1、send は変わらない", async () => {
  const { env, a1 } = await teamPinEnv((e, t) => stripTeam(e, t), { reported: true });
  const t = env.state()!.turns[a1];
  assert.equal(t.status, "reported", "試験の前提");
  assert.equal(t.team, "t1");
  assert.equal(t.send, "queued");
});

test("key-only-keeps-history: 鍵だけの交換では seen・injected・displayGen を保ち、印の team も変えない", async () => {
  let cur: SessionBinding = { ...BIND, teamId: "t1" };
  const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"], binding: () => ({ ...cur }), context: () => OK_EMPTY } });
  const a1 = await issued(env);
  shownOnly(env, a1);
  writeSession(env.paths, env.ref, { ...env.state()!, injected: ["t9"] });
  const s0 = env.state()!;
  cur = { ...cur, keyFingerprint: "fp2" };
  await issued(env, "鍵を替えた後の発言");
  const s = env.state()!;
  assert.equal(s.binding.keyFingerprint, "fp2");
  assert.deepEqual([s.seen, s.injected, s.displayGen], [s0.seen, s0.injected, s0.displayGen]);
  assert.equal(s.turns[a1].team, "t1");
});

test("gen-check-before-write: issue・recordSummary の状態の鍵を待つ間に無効化の世代が変わると、印・stopTurn・injected を書かない", async () => {
  for (const mode of ["index", "summary"] as const) {
    let hs: { release(): void } | null = null;
    let env!: Env;
    env = mkEnv({
      mode, caps: mode === "summary" ? { turnCommands: false } : {},
      ports: { context: () => { hs = hold(lockFile(env.paths, "session", env.ref)); return OK; } },
    });
    const lock = {
      ...env.ctx.lock,
      sleep: async (ms: number) => {
        if (hs) { env.gen.v = "g2"; hs.release(); hs = null; }
        await new Promise((r) => setTimeout(r, ms));
      },
    };
    assert.deepEqual(await env.send(human(), { ctx: { lock } }), { enqueue: [] }, mode);
    assert.equal(env.gen.v, "g2", `${mode}: 試験の前提（鍵を待つ間に世代が変わった）`);
    assert.deepEqual(env.state()?.injected ?? [], [], mode);
    assert.equal(env.state()?.latest ?? null, null, mode);
    const r = readRoute(env.paths, env.ctx.routeIndex);
    assert.ok(r.kind === "ok" && r.value.stopTurn === null && r.value.stopGen === undefined, mode);
    const pr = readPrincipal(env.paths, env.pk);
    assert.ok(pr.kind !== "ok" || Object.keys(pr.value.reserved).length === 0, `${mode}: 予約も残さない`);
  }
});

test("still-valid-before-write: issue・recordSummary は状態の鍵の中で ctx.stillValid() を照らし、false・例外なら予約・印・stopTurn・stopGen・injected・照合値の付け替えを書かず案内しない", async () => {
  for (const mode of ["index", "summary"] as const) {
    for (const bad of ["false", "throw"] as const) {
      const label = `${mode} ${bad}`;
      const env = mkEnv({ mode, caps: mode === "summary" ? { turnCommands: false } : {}, ports: { random: ["aaaa0001", "bbbb0002"] } });
      const first = await env.send(human("前の発言"));
      assert.ok(first.guidance, `${label}: 試験の前提（true なら案内する）`);
      // 付け替えの対象にする（鍵の指紋だけが違う）
      writeSession(env.paths, env.ref, { ...env.state()!, binding: { ...env.state()!.binding, keyFingerprint: "old" }, injected: [] });
      const prev = env.state()!;
      const pr0 = readPrincipal(env.paths, env.pk);
      const heldAt: number[] = [];
      const stillValid = () => {
        heldAt.push(env.held.n);
        // 区切りの後半（起点を確かめる前と、記録を読んだ後の 2 回）の後に変わった場合
        if (heldAt.length <= 2) return true;
        if (bad === "throw") throw new Error("読めない");
        return false;
      };
      assert.deepEqual(await env.send(human(), { ctx: { stillValid } }), { enqueue: [] }, label);
      assert.deepEqual(heldAt, [2, 2, mode === "index" ? 3 : 2], `${label}: 区切りの後半と、書く前に、状態の鍵をすべて持って照らす`);
      const s = env.state()!;
      assert.deepEqual([s.injected, s.binding, Object.keys(s.turns), s.latest], [[], prev.binding, Object.keys(prev.turns), null], label);
      assert.deepEqual([routeOf(env).stopTurn, routeOf(env).stopGen], [null, undefined], label);
      assert.deepEqual(readPrincipal(env.paths, env.pk), pr0, `${label}: 予約`);
      assert.deepEqual(await env.send(stop), { enqueue: [] }, `${label}: 次の Stop`);
    }
  }
});

test("still-valid-stop: Stop は鍵の中で ctx.stillValid() を照らし、false・例外なら止めも確定もしない。true に戻れば 1 回止める", async () => {
  const env = mkEnv();
  const t = await issued(env);
  const before = rawState(env);
  for (const bad of [() => false, () => { throw new Error("読めない"); }]) {
    let held = -1;
    assert.deepEqual(await env.send(stop, { ctx: { stillValid: () => { held = env.held.n; return bad(); } } }), { enqueue: [] });
    assert.equal(held, 2, "経路とセッションの鍵の中で照らす");
    assert.equal(rawState(env), before);
  }
  assert.deepEqual(await env.send(stop), { block: { turn: t, reason: "find" }, enqueue: [] });
  // 3B の形の経路に起点を書き足すのも、照らした後だけ
  const r0 = routeOf(env);
  const { originHash: _o, ...old } = r0;
  writeRoute(env.paths, env.ctx.routeIndex, old);
  const bare = rawState(env);
  assert.deepEqual(await env.send(stop, { ctx: { stillValid: () => false } }), { enqueue: [] });
  assert.equal(rawState(env), bare, "起点を書き足さない");
  writeRoute(env.paths, env.ctx.routeIndex, r0);
  // 停止済みの印も、照らせない間は missing に確定しない
  const blocked = rawState(env);
  assert.deepEqual(await env.send(stop, { ctx: { stillValid: () => false } }), { enqueue: [] });
  assert.equal(rawState(env), blocked);
});

test("stop-gen-mismatch: 発行して経路に stopGen を書いた後に世代が変わると Stop は止めない。区切りで stopGen を外し、後の発言の印は今の世代なので 1 回止める", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"] } });
  const a1 = await issued(env);
  assert.equal(routeOf(env).stopGen, "g1", "発行時の世代");
  env.gen.v = "g2";
  const before = rawState(env);
  assert.deepEqual(await env.send(stop), { enqueue: [] });
  assert.equal(rawState(env), before, "止めず、確定もしない");
  assert.equal(env.state()!.turns[a1].blocked, false);
  const b = await beginBoundary(rcOf(env), "user_message");
  assert.ok(b !== null && b.kind === "user_message");
  assert.equal(routeOf(env).stopGen, undefined, "区切りで stopGen を外す");
  const g2 = { start: "g2", now: () => env.gen.v };
  const r = await env.send(human("次の発言"), { boundary: b, ctx: { gen: g2 } });
  const b1 = (r.guidance as { turn: string }).turn;
  assert.equal(routeOf(env).stopGen, "g2");
  assert.deepEqual(await env.send(stop, { ctx: { gen: g2 } }), { block: { turn: b1, reason: "find" }, enqueue: [] });
  assert.equal((await env.send(stop, { ctx: { gen: g2 } })).block, undefined, "1 回だけ");
});

test("origin-fill-no-block: 3B の形の経路で、結ばれたセッションの起点が今と同じなら、Stop は originHash を書き足すだけで止めも確定もしない。次の発言からは通常どおり。起点が違えば書き足さない", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"] } });
  const a1 = await issued(env);
  const { originHash: _drop, ...legacy } = routeOf(env);
  writeRoute(env.paths, env.ctx.routeIndex, legacy);
  const sessionBefore = readFileSync(join(env.paths.sessions, `${env.ref}.json`), "utf8");
  const nd = env.diags.length;
  assert.deepEqual(await env.send(stop), { enqueue: [] });
  assert.deepEqual(env.diags.slice(nd), [], "補えたので食い違いの診断は残さない");
  assert.deepEqual(routeOf(env), { ...legacy, originHash: O1 }, "起点だけを書き足す");
  assert.equal(readFileSync(join(env.paths.sessions, `${env.ref}.json`), "utf8"), sessionBefore, "止めも確定もしない");
  const r = await viaBoundary(env, human("次の発言"));
  assert.ok(typeof r === "object" && r !== null);
  const b1 = (r.guidance as { turn: string }).turn;
  assert.equal(b1, "bbbb0002");
  assert.deepEqual(await env.send(stop), { block: { turn: b1, reason: "find" }, enqueue: [] });

  // 結ばれたセッションの起点が今と違えば書き足さない
  const env2 = mkEnv({ ports: { random: ["aaaa0001"], binding: () => ({ ...BIND, originHash: "o-old" }) } });
  await env2.send(human(), { ctx: { originHash: "o-old" } });
  const { originHash: _d2, ...legacy2 } = routeOf(env2);
  writeRoute(env2.paths, env2.ctx.routeIndex, legacy2);
  const before2 = rawState(env2);
  assert.deepEqual(await env2.send(stop), { enqueue: [] });
  assert.equal(rawState(env2), before2, "書き足さない");
});

test("origin-mismatch-stop-issue: 経路の起点 O1 に対して、起点 O2 の Stop・発行・summary の記録・compact・resume は状態を変えず、止めず、印も出さない", async () => {
  // Stop
  const env = mkEnv({ ports: { random: ["aaaa0001"] } });
  const a1 = await issued(env);
  shownOnly(env, a1);
  const before = rawState(env);
  let nd = env.diags.length;
  assert.deepEqual(await env.send(stop, { ctx: { originHash: O2 } }), { enqueue: [] });
  assert.equal(rawState(env), before);
  assert.deepEqual(env.diags.slice(nd), [{ op: "turn_ended", stage: "stop", reason: "ORIGIN_MISMATCH", count: 1 }]);
  // compact・resume（セッションの鍵の中で保存した binding.originHash と照らす）
  for (const reason of ["compact", "resume"] as const) {
    nd = env.diags.length;
    assert.deepEqual(await env.send(started(reason), { ctx: { originHash: O2 } }), { enqueue: [] }, reason);
    assert.equal(rawState(env), before, reason);
    assert.deepEqual(env.diags.slice(nd), [{ op: "session_started", stage: "write", reason: "ORIGIN_MISMATCH", count: 1 }], reason);
  }
  // 保存した起点は今と同じでも、経路に固定した起点が違えば（経路の鍵の中で照らす）止めない
  const r0 = routeOf(env);
  writeRoute(env.paths, env.ctx.routeIndex, { ...r0, originHash: O2 });
  const before2 = rawState(env);
  nd = env.diags.length;
  assert.deepEqual(await env.send(stop), { enqueue: [] }, "経路の起点が違う");
  assert.equal(rawState(env), before2);
  assert.deepEqual(env.diags.slice(nd), [{ op: "turn_ended", stage: "stop", reason: "ORIGIN_MISMATCH", count: 1 }]);
  writeRoute(env.paths, env.ctx.routeIndex, r0);
  assert.deepEqual(await env.send(stop), { block: { turn: a1, reason: "report" }, enqueue: [] }, "元の起点の Stop は止める");
  // 対照: 同じ起点の compact は表示の集合を空にする
  await env.send(started("compact"));
  assert.deepEqual(env.state()!.seen, []);

  // 発行・summary の記録: 通信の間に経路の起点が O2 に替わっていれば（経路の鍵の中で照らす）何も書かない
  for (const mode of ["index", "summary"] as const) {
    let envI!: Env;
    let snap = "";
    envI = mkEnv({
      mode, caps: mode === "summary" ? { turnCommands: false } : {},
      ports: {
        random: ["aaaa0001", "bbbb0002"],
        context: () => {
          if (envI.state() !== null && envI.state()!.latest === null) {
            writeRoute(envI.paths, envI.ctx.routeIndex, { ...routeOf(envI), originHash: O2 });
            snap = rawState(envI);
          }
          return OK;
        },
      },
    });
    await envI.send(human("最初の発言"));
    assert.ok(envI.state() !== null, `${mode}: 試験の前提`);
    nd = envI.diags.length;
    assert.deepEqual(await envI.send(human("次の発言")), { enqueue: [] }, mode);
    assert.ok(snap !== "", `${mode}: 試験の前提（起点を替えた）`);
    assert.equal(rawState(envI), snap, `${mode}: 状態を変えない`);
    assert.deepEqual(envI.diags.slice(nd), [{ op: "user_message", stage: mode === "index" ? "issue" : "write", reason: "ORIGIN_MISMATCH", count: 1 }], mode);
  }
});

test("rebind-refused: 保存した照合値と接続先・本人・起点・agent・project のどれかが違えば付け替えず、印を出さない", async () => {
  const changes: [string, Partial<SessionBinding>, string][] = [
    ["url", { url: "http://other.test" }, "DENIED"],
    ["principal", { principal: "user:u9" }, "DENIED"],
    ["agent", { agent: "codex" }, "DENIED"],
    ["projectId", { projectId: "other" }, "DENIED"],
    ["originHash", { originHash: "o9" }, "ORIGIN_MISMATCH"],
  ];
  for (const [name, change, reason] of changes) {
    const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"], binding: () => ({ ...BIND, keyFingerprint: "fp2", teamId: "t2" }) } });
    await env.send(human());
    writeSession(env.paths, env.ref, { ...env.state()!, binding: { ...BIND, ...change } });
    const nd = env.diags.length;
    const nc = env.calls.context;
    const e = await env.send(human("付け替えを試す発言"));
    assert.equal(e.guidance, undefined, name);
    const s = env.state()!;
    assert.deepEqual(s.binding, { ...BIND, ...change }, `${name}: 付け替えない`);
    assert.equal(s.turns.bbbb0002, undefined, `${name}: 印を出さない`);
    // 起点の違いは区切りの後半で見つけ、/context も送らない（PR #210 レビュー B）。残りは発行の照合で見つける
    const early = name === "originHash";
    assert.deepEqual(env.diags.slice(nd), [{ op: "user_message", stage: early ? "before-request" : "issue", reason, count: 1 }], name);
    assert.equal(env.calls.context - nc, early ? 0 : 1, `${name}: /context`);
  }
});

// ---- 仮の経路（PR #210 レビュー B） ----

test("provisional-first-half: 起点を新しく決める前半は仮の経路を書く。仮の経路は同じ起点なら引き継ぎ、違う起点なら無いものとして書き直す。確定した経路は今までどおり", async () => {
  const base = { v: 1 as const, utterance: "u0", sessionRef: null, stopTurn: null, updatedAt: new Date(T0).toISOString() };
  const pend = { sessionRef: "d".repeat(64), id: "p1" };
  type Case = [name: string, prev: object | null | "corrupt", want: object | "mismatch"];
  const cases: Case[] = [
    ["absent", null, { provisional: true, originHash: O1 }],
    ["corrupt", "corrupt", { provisional: true, originHash: O1 }],
    ["legacy-null", base, { provisional: true, originHash: O1 }],
    ["legacy-null-reset", { ...base, pendingReset: pend }, { provisional: true, originHash: O1, pendingReset: pend }],
    ["provisional-same", { ...base, originHash: O1, provisional: true, resetAll: "r1" }, { provisional: true, originHash: O1, resetAll: "r1" }],
    ["provisional-other", { ...base, originHash: O2, provisional: true, resetAll: "r2", sessionRef: "e".repeat(64) }, { provisional: true, originHash: O1 }],
    ["confirmed-same", { ...base, originHash: O1, resetAll: "r1" }, { originHash: O1, resetAll: "r1" }],
    ["confirmed-other", { ...base, originHash: O2 }, "mismatch"],
  ];
  const got: unknown[] = [];
  for (const [name, prev] of cases) {
    const env = mkEnv();
    mkdirSync(env.paths.routes, { recursive: true });
    if (prev !== null) writeFileSync(join(env.paths.routes, `${env.ctx.routeIndex}.json`), prev === "corrupt" ? "{" : JSON.stringify(prev));
    const b = await beginBoundary(rcOf(env), "user_message");
    if (b === null || b.kind === "origin-mismatch") { got.push([name, "mismatch"]); continue; }
    const { v: _v, utterance, updatedAt: _u, ...rest } = routeOf(env);
    assert.equal(utterance, b.utterance, name);
    got.push([name, rest]);
  }
  assert.deepEqual(got, cases.map(([name, , want]) => [name, want === "mismatch" ? want : { sessionRef: null, stopTurn: null, ...want }]));
});

test("provisional-not-stop-target: 仮の経路の間の Stop は、前の印を止めも確定もしない", async () => {
  const env = mkEnv();
  const ta = await issued(env);
  shownAndUsed(env, ta);
  unlinkSync(join(env.paths.routes, `${env.ctx.routeIndex}.json`));
  assert.notEqual(await beginBoundary(rcOf(env), "user_message"), null);
  const before = rawState(env);
  assert.deepEqual(await env.send(stop), { enqueue: [] });
  assert.equal(rawState(env), before);
});

for (const mode of ["index", "summary"] as const) {
  test(`provisional-needs-confirmed-${mode}: 発行・summary の記録は確定した経路だけに行う（仮の経路なら保存も案内もしない）`, async () => {
    const env: Env = mkEnv({
      mode, ports: {
        context: () => {
          writeRoute(env.paths, env.ctx.routeIndex, { ...routeOf(env), provisional: true });
          return OK;
        },
      },
    });
    const e = await env.send(human());
    assert.deepEqual(e, { enqueue: [] });
    assert.equal(env.state(), null, "セッションを作らない");
    assert.equal(readPrincipal(env.paths, env.pk).kind, "absent", "予約しない");
    assert.equal(routeOf(env).stopTurn, null);
  });
}

for (const mode of ["index", "summary"] as const) {
  test(`origin-changed-after-second-half-${mode}: 後半で起点を確かめた後、/context の間に保存した照合値の起点が替わっても、発行・summary の記録の照合で見つけ、何も書かず案内しない`, async () => {
    let snap = "";
    const env: Env = mkEnv({
      mode, ports: {
        random: ["aaaa0001", "bbbb0002"],
        context: () => {
          if (env.calls.context === 2) {
            writeSession(env.paths, env.ref, { ...env.state()!, binding: { ...BIND, originHash: O2 } });
            snap = rawState(env);
          }
          return OK;
        },
      },
    });
    await env.send(human("最初の発言"));
    const reserved = JSON.stringify(readPrincipal(env.paths, env.pk));
    const nd = env.diags.length;
    assert.deepEqual(await env.send(human("次の発言")), { enqueue: [] });
    assert.notEqual(snap, "", "試験の前提（起点を替えた）");
    assert.equal(rawState(env), snap);
    assert.equal(JSON.stringify(readPrincipal(env.paths, env.pk)), reserved, "予約もしない");
    assert.deepEqual(env.diags.slice(nd), [{ op: "user_message", stage: mode === "index" ? "issue" : "write", reason: "ORIGIN_MISMATCH", count: 1 }]);
  });
}

/** 同じ会話（sessionId）の、別の起点・プロジェクトのセッションを置く。 */
function leftover(env: Env, over: Partial<SessionBinding>, httpSessionId = env.sessionId): string {
  const binding: SessionBinding = { ...BIND, originHash: O2, projectId: "other", ...over };
  const ref = sessionRef({ url: binding.url, principal: binding.principal, projectId: binding.projectId, agent: binding.agent, sessionId: httpSessionId });
  writeSession(env.paths, ref, {
    v: 1, sessionRef: ref, binding, httpSessionId, latest: null, displayGen: 0, seen: [], injected: [], turns: {}, updatedAt: new Date(T0).toISOString(),
  });
  return ref;
}

for (const body of [human(), started("startup"), started("clear")]) {
  const label = body.kind === "user_message" ? "human" : (body as { reason: string }).reason;
  test(`leftover-scan-${label}: 仮の経路を確定する前だけ、同じ会話の別の起点のセッションを探す。別の agent・別の会話は合わず、確定した経路では探さない`, async () => {
    const same = mkEnv();
    leftover(same, {});
    assert.deepEqual(await viaBoundary(same, body), { enqueue: [] });
    assert.equal(readRoute(same.paths, same.ctx.routeIndex).kind, "absent", "仮の経路を戻す");
    assert.equal(same.calls.context, 0);
    assert.deepEqual(same.diags.map((d) => (d as { reason: string }).reason), ["ORIGIN_MISMATCH"]);

    const others = mkEnv();
    leftover(others, { agent: "codex" });
    leftover(others, {}, "s2");
    await viaBoundary(others, body);
    assert.equal(routeOf(others).provisional, undefined, "確定する");
    assert.deepEqual(others.diags, []);

    const confirmed = mkEnv();
    const ta = await issued(confirmed);
    leftover(confirmed, {});
    await viaBoundary(confirmed, body);
    assert.equal(routeOf(confirmed).provisional, undefined);
    assert.equal(confirmed.state()!.latest === ta, false, "確定した経路は今までどおり区切る");
    assert.deepEqual(confirmed.diags, []);
  });
}

test("leftover-many-unrelated: 関係のないセッション（壊れたもの・知らない版・一時ファイルを含む）が多くても、初めての会話は確定し、それらを動かさない", async () => {
  const env = mkEnv();
  for (let i = 0; i < 200; i++) leftover(env, {}, `other-${i}`);
  const junk: Record<string, string> = {
    [`${"1".repeat(64)}.json`]: `{"httpSessionId":"${env.sessionId}"`, [`${"2".repeat(64)}.json`]: `{"v":2,"httpSessionId":"${env.sessionId}"}`,
  };
  for (const [f, text] of Object.entries(junk)) writeFileSync(join(env.paths.sessions, f), text);
  const before = readdirSync(env.paths.sessions).sort();
  await issued(env);
  assert.equal(routeOf(env).provisional, undefined);
  for (const [f, text] of Object.entries(junk)) assert.equal(readFileSync(join(env.paths.sessions, f), "utf8"), text);
  assert.deepEqual(readdirSync(env.paths.sessions).sort(), [...before, `${env.ref}.json`].sort());
  assert.equal(existsSync(env.paths.quarantine), false, "隔離しない");
});

for (const mode of ["index", "summary"] as const) {
  for (const bound of ["scan-limit", "deadline"] as const) {
    for (const body of [human(), human("isac status", true), started("startup")]) {
      if (mode === "summary" && body.kind === "session_started") continue;   // 方式によらない
      const label = body.kind === "session_started" ? "startup" : (body as { statusRequested?: true }).statusRequested ? "status" : "human";
      test(`leftover-scan-bound-${mode}-${bound}-${label}: 残ったセッションを探し終える前に上限に達したら、確かめられないので何も送らず出さず、経路は仮のまま。次の発言で確定する`, async () => {
        const clock = { t: 1_000_000, step: 0 };
        const env = mkEnv({ mode });
        for (let i = 0; i < 200; i++) leftover(env, {}, `other-${i}`);
        const lock = { ...env.ctx.lock, now: () => (clock.t += clock.step) };
        // scan-limit: 1 回見るたびに 20 ms（全部見れば 4,000 ms で、期限より先に 500 ms に達する）。deadline: 1 ms ずつで 100 ms 後が期限
        clock.step = bound === "scan-limit" ? 20 : 1;
        const ctx = { lock, deadline: clock.t + (bound === "scan-limit" ? 60_000 : 100) };
        const spent = clock.t;
        assert.deepEqual(await viaBoundary(env, body, { ctx }), { enqueue: [] });
        if (bound === "scan-limit") assert.ok(clock.t - spent < 1_500, `500 ms で止まる: ${clock.t - spent}`);
        assert.deepEqual([env.calls.context, env.calls.status, env.diags], [0, 0, []], "/context・状態表示・起点違いの診断なし");
        assert.equal(routeOf(env).provisional, true);
        assert.equal(env.state(), null);
        // 次の発言は上限に達しない
        clock.step = 0;
        const next = await viaBoundary(env, human(), { ctx: { lock, deadline: clock.t + 60_000 } }) as Sent;
        assert.equal(next.guidance?.mode, mode);
        assert.equal(routeOf(env).provisional, undefined);
      });
    }
  }
}

test("leftover-scan-bound-unwritable: 前半が経路に書けず、残ったセッションを探し終えられなければ、確かめられないので summary も何も送らない", async () => {
  const clock = { t: 1_000_000, step: 20 };
  const env = mkEnv({ mode: "summary" });
  for (let i = 0; i < 200; i++) leftover(env, {}, `other-${i}`);
  const ctx = { lock: { ...env.ctx.lock, now: () => (clock.t += clock.step) }, deadline: clock.t + 60_000 };
  const f = await withWriteFaults(["efbig"], () => viaBoundary(env, human("isac status", true), { ctx }));
  assert.deepEqual([f.error, f.log.steps, f.value], [undefined, ["efbig"], { enqueue: [] }]);
  assert.deepEqual([env.calls.context, env.calls.status, env.diags], [0, 0, []]);
  assert.equal(readRoute(env.paths, env.ctx.routeIndex).kind, "absent");
});

// ---- 読めない新しい形式の状態（3F D4） ----

type Kind3 = "route" | "session" | "principal";
const KINDS3: Kind3[] = ["route", "session", "principal"];

function stateFile(env: Env, kind: Kind3): string {
  if (kind === "route") return join(env.paths.routes, `${env.ctx.routeIndex}.json`);
  if (kind === "session") return join(env.paths.sessions, `${env.ref}.json`);
  return join(env.paths.principals, `${env.pk}.json`);
}

/** 版だけを 2 にする（無ければ版だけのファイルを置く）。書いた中身を返す。 */
function makeNewer(env: Env, kind: Kind3): string {
  const file = stateFile(env, kind);
  const now = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> : {};
  const text = JSON.stringify({ ...now, v: 2, added: "newer" });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
  return text;
}

const reasonsOf = (env: Env): (string | undefined)[] => env.diags.map((d) => (d as { reason?: string }).reason);
const startedBy = (reason: "startup" | "clear" | "compact" | "resume"): EventBody => ({ kind: "session_started", reason });

test("handle-unknown-format: v が 2 の経路・セッション・予約は、中身も場所も更新時刻も変えず、送らず止めない", async () => {
  for (const mode of ["index", "summary"] as const) {
    for (const kind of KINDS3) {
      const label = `${mode}/${kind}`;
      const env = mkEnv({ mode, ports: { random: ["aaaa0001", "bbbb0002"] } });
      await env.send(human());
      const file = stateFile(env, kind);
      const original = existsSync(file) ? readFileSync(file, "utf8") : null;
      const text = makeNewer(env, kind);
      const old = new Date(T0 - 86_400_000);
      utimesSync(file, old, old);
      const calls = { ...env.calls };
      const bodies: EventBody[] = [startedBy("startup"), startedBy("clear"), startedBy("compact"), startedBy("resume"), human(), human("状態を見せて", true), stop];
      for (const body of bodies) assert.deepEqual(await env.send(body), { enqueue: [] }, `${label} ${JSON.stringify(body)}`);
      // Adapter の流れ（前半を先に行う）でも同じ
      for (const body of [startedBy("startup"), startedBy("clear"), human()]) {
        const r = await viaBoundary(env, body);
        // index は経路からセッションと本人の予約も辿れる。summary は後半で本人が分かる。
        if (kind === "route" || mode === "index") assert.equal(r, "origin-mismatch", `${label}: 前半で終える`);
        else assert.deepEqual(r, { enqueue: [] }, `${label}: 後半は何もしない`);
      }
      assert.deepEqual([env.calls.context, env.calls.compat, env.calls.status], [calls.context, calls.compat, calls.status], `${label}: 通信しない`);
      assert.equal(readFileSync(file, "utf8"), text, `${label}: 中身`);
      assert.equal(statSync(file).mtimeMs, old.getTime(), `${label}: 更新時刻`);
      assert.equal(existsSync(env.paths.quarantine), false, `${label}: 隔離しない`);
      assert.ok(reasonsOf(env).includes("UNKNOWN_FORMAT"), label);
      // 対照: 読める形に戻せば、次の発言から処理する（壊れた状態のように作り直さない）
      if (original === null) unlinkSync(file);
      else writeFileSync(file, original);
      assert.equal((await env.send(human())).guidance?.mode, mode, `${label}: 戻した後`);
    }
  }
});

test("handle-unknown-format-race: /context の間に新しい版が書いた状態は、発行も summary の記録も上書きせず、何も案内しない", async () => {
  const cases = [
    ["index", "route"], ["index", "session"], ["index", "principal"], ["summary", "session"], ["summary", "route"], ["summary", "principal"],
  ] as const;
  for (const [mode, kind] of cases) {
    const label = `${mode}/${kind}`;
    let text: string | null = null;
    let session = "";
    let arm = false;
    const env: Env = mkEnv({
      mode, ports: {
        random: ["aaaa0001", "bbbb0002"],
        context: () => {
          if (arm) {
            text = makeNewer(env, kind);
            session = readFileSync(stateFile(env, "session"), "utf8");
          }
          return OK;
        },
      },
    });
    await env.send(human());
    arm = true;
    assert.deepEqual(await env.send(human()), { enqueue: [] }, label);
    assert.ok(text !== null, `${label}: 試験の前提（/context まで進んだ）`);
    assert.equal(readFileSync(stateFile(env, kind), "utf8"), text, `${label}: 上書きしない`);
    assert.equal(readFileSync(stateFile(env, "session"), "utf8"), session, `${label}: 通信の後はセッションを書かない`);
    assert.equal(existsSync(env.paths.quarantine), false, label);
  }
});

/** 指定の鍵を取った直後に 1 回だけ fn を呼ぶ ctx（鍵の中の読み取りの前に、状態が書き換わる場合の模擬）。 */
function onLock(env: Env, name: "route" | "session", fn: () => void): Partial<HandleContext> {
  let done = false;
  return {
    lock: {
      ...env.ctx.lock,
      trace: (e) => {
        env.ctx.lock.trace?.(e);
        if (!done && e.kind === "acquire" && e.name === name) { done = true; fn(); }
      },
    },
  };
}
const onSessionLock = (env: Env, fn: () => void): Partial<HandleContext> => onLock(env, "session", fn);

test("handle-unknown-format-in-lock: 鍵の中で新しい形式に変わっていたら、人の発言は通信せず、Stop は残るリセットも書かない", async () => {
  const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"] } });
  await issued(env);
  const calls = env.calls.context;
  let text = "";
  assert.deepEqual(await env.send(human(), { ctx: onSessionLock(env, () => { text = makeNewer(env, "session"); }) }), { enqueue: [] });
  assert.notEqual(text, "", "試験の前提");
  assert.equal(env.calls.context, calls, "セッションが読めない新しい形式なら送らない");
  assert.equal(readFileSync(stateFile(env, "session"), "utf8"), text);

  const env2 = mkEnv();
  await issued(env2);
  // まだ当てていない compact のリセットを残す（Stop が経路を読めれば、当ててセッションを書く）
  withBoundary(env2.ctx, startedBy("compact"));
  const session = readFileSync(stateFile(env2, "session"), "utf8");
  let route = "";
  assert.deepEqual(await env2.send(stop, { ctx: onSessionLock(env2, () => { route = makeNewer(env2, "route"); }) }), { enqueue: [] });
  assert.notEqual(route, "", "試験の前提");
  assert.equal(readFileSync(stateFile(env2, "session"), "utf8"), session, "セッションも書かない");
  assert.equal(readFileSync(stateFile(env2, "route"), "utf8"), route);
});

test("handle-unknown-format-in-lock-principal: 鍵の中で本人の予約だけが新しい形式に変わっていても、Stop は止めず、区切りは書かず通信しない", async () => {
  const events: [label: string, mode: "index" | "summary", body: EventBody][] = [
    ["stop", "index", stop], ["human/index", "index", human()], ["human/summary", "summary", human()],
    ["startup", "index", startedBy("startup")], ["clear", "index", startedBy("clear")],
    ["compact", "index", startedBy("compact")], ["resume", "index", startedBy("resume")],
  ];
  for (const [label, mode, body] of events) {
    const env = mkEnv({ mode, ports: { random: ["aaaa0001", "bbbb0002"] } });
    await env.send(human());
    const session = readFileSync(stateFile(env, "session"), "utf8");
    const original = existsSync(stateFile(env, "principal")) ? readFileSync(stateFile(env, "principal"), "utf8") : null;
    const calls = env.calls.context;
    let text = "";
    assert.deepEqual(await env.send(body, { ctx: onSessionLock(env, () => { text = makeNewer(env, "principal"); }) }), { enqueue: [] }, label);
    assert.notEqual(text, "", `${label}: 試験の前提（セッションの鍵まで進んだ）`);
    assert.equal(env.calls.context, calls, `${label}: 通信しない`);
    assert.equal(readFileSync(stateFile(env, "session"), "utf8"), session, `${label}: セッション`);
    assert.equal(readFileSync(stateFile(env, "principal"), "utf8"), text, `${label}: 予約`);
    assert.ok(reasonsOf(env).includes("UNKNOWN_FORMAT"), label);
    // 対照: 読める形に戻せば、同じ Stop はこの印で止める
    if (label === "stop") {
      assert.ok(original !== null, "試験の前提（index は予約を書く）");
      writeFileSync(stateFile(env, "principal"), original);
      assert.ok((await env.send(stop)).block !== undefined, "戻した後は止める");
    }
  }
});

test("handle-unknown-format-first-half: 経路の鍵の中で本人の予約だけが新しい形式に変わっていたら、区切りの前半は経路を書かない", async () => {
  for (const body of [human(), startedBy("startup"), startedBy("clear")]) {
    const label = JSON.stringify(body);
    const env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"] } });
    await issued(env);
    const route = readFileSync(stateFile(env, "route"), "utf8");
    const calls = env.calls.context;
    let text = "";
    assert.deepEqual(await env.send(body, { ctx: onLock(env, "route", () => { text = makeNewer(env, "principal"); }) }), { enqueue: [] }, label);
    assert.notEqual(text, "", `${label}: 試験の前提`);
    assert.equal(env.calls.context, calls, `${label}: 通信しない`);
    assert.equal(readFileSync(stateFile(env, "route"), "utf8"), route, `${label}: 経路`);
  }
});

test("handle-newer-pinned: 通信中に経路が別参照の未知版を指せば発行しない", async () => {
  let arm = false;
  const env: Env = mkEnv({ ports: { random: ["aaaa0001", "bbbb0002"], context: () => {
    if (arm) {
      const file = stateFile(env, "route");
      const other = "b".repeat(64);
      writeFileSync(join(env.paths.sessions, other + ".json"), '{"v":2}');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), sessionRef: other }));
    }
    return OK;
  } } });
  await issued(env);
  arm = true;
  assert.deepEqual(await env.send(human()), { enqueue: [] });
  assert.deepEqual(env.diags.at(-1), { op: "user_message", stage: "issue", reason: "UNKNOWN_FORMAT", count: 1 });
  assert.equal(env.state()!.turns.bbbb0002, undefined);
});

test("handle-newer-mixed: 後半の鍵の取得時に予約が未知版なら壊れたセッションも隔離しない", async () => {
  const env = mkEnv();
  await issued(env);
  const ctx = onSessionLock(env, () => {
    makeNewer(env, "principal");
    writeFileSync(stateFile(env, "session"), "{broken");
  });
  assert.deepEqual(await env.send(human(), { ctx }), { enqueue: [] });
  assert.equal(readFileSync(stateFile(env, "session"), "utf8"), "{broken");
  assert.equal(existsSync(env.paths.quarantine), false);
  assert.deepEqual(env.diags.at(-1), { op: "user_message", stage: "before-request", reason: "UNKNOWN_FORMAT", count: 1 });
});

test("shown-newer-lock: 案内の記録時に未知の経路を診断し、破損しても隔離しない", async () => {
  const env = mkEnv();
  const r = await handleDetailed(withBoundary(env.ctx, human()), env.ports, ev(env.sessionId, human()));
  assert.ok(r.issued);
  makeNewer(env, "route");
  assert.equal(await recordGuidanceShown(env.ctx, r.issued), false);
  assert.deepEqual(env.diags.at(-1), { op: "guidance_shown", stage: "write", reason: "UNKNOWN_FORMAT", count: 1 });
  writeFileSync(stateFile(env, "session"), "{broken");
  assert.equal(await recordGuidanceShown(env.ctx, r.issued), false);
  assert.equal(readFileSync(stateFile(env, "session"), "utf8"), "{broken");
});

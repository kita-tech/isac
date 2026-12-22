// ターン付きの操作（packages/runtime/src/turn/turnops.ts）。本物の createClient と偽の fetch、一時ディレクトリの本物の状態と排他で、
// operations-turn.json の 21 件と operations.json の report 3 件、鍵の時間切れ・待ちの予算・通信中の鍵の解放・並行の find・
// 通信中の照合値の変化・read の範囲・検索失敗の報告要否・表示の反映・通信なしの report/none を確かめる。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();
const { DatabaseSync } = await import("node:sqlite");

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createClient, type Client } from "../client/src/client";
import { IsacError } from "../client/src/errors";
import { validateRequest } from "../runtime/src/validate";
import { execute, type RuntimeContext } from "../runtime/src/execute";
import type { Hit, V1Response } from "../runtime/src/types";
import type { SessionBinding, SessionState } from "../runtime/src/turn/model";
import { lockFile, readSession, statePaths, writeSession, type StatePaths } from "../runtime/src/turn/store";
import {
  applyFind, applyReport, commitShown as commitShownState, issueTurn, onStop, startSession, sweep, EXPIRE_MS,
} from "../runtime/src/turn/transition";
import { principalKey, routeIndex } from "../runtime/src/turn/ids";
import { REISSUED_MESSAGE, commitShown, executeTurn, type Identity, type TurnContext, type TurnResult } from "../runtime/src/turn/turnops";
import { validateTurnRequest } from "../runtime/src/turn/validate-turn";
import { checkResponse, operationCases, turnOperationCases } from "./schema-check";
import { withWriteFaults } from "./fixtures/write-faults";

const T0 = Date.parse("2026-12-15T00:00:00Z");
const SREF = "c".repeat(64);
const TURN = "abcd1234";
const BIND: SessionBinding = {
  url: "http://stub.test", keyFingerprint: "fp1", originHash: "o1", agent: "claude-code", projectId: "demo",
  principal: "user:u1", teamId: "t1",
};
const M1: Hit = { id: "m1", headline: "接続先は端末の設定から決める", review_flag: null, scenes: ["design"] };
const M2: Hit = { id: "m2", headline: "鍵は端末の設定から読む", review_flag: null, scenes: ["design"] };

const dirs: string[] = [];
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// ---- 状態の前提 ----
type Kind = "open" | "seenM1M2" | "shownM1" | "reportedM1" | "closed";
function baseState(): SessionState {
  return {
    v: 1, sessionRef: SREF, binding: { ...BIND }, httpSessionId: "s1", latest: null, displayGen: 1,
    seen: [], injected: [], turns: {}, updatedAt: new Date(T0).toISOString(),
  };
}
/** 名前の状態を遷移関数で作る（m1 の表示 → use の報告 → Stop での確定）。 */
function stateOf(kind: Kind): SessionState {
  let s = issueTurn(baseState(), TURN, "u1", false, T0);
  if (kind === "open") return s;
  if (kind === "seenM1M2") return { ...s, seen: ["m1", "m2"] };
  s = applyFind(s, TURN, { scene: [M1], extra: [] }, ["design"], T0 + 1).state;
  s = commitShownState(s, TURN, ["m1"], s.displayGen);
  if (kind === "shownM1") return s;
  const r = applyReport(s, TURN, { use: ["m1"], skip: [], unread: "rest" }, T0 + 2);
  assert.ok("state" in r);
  s = r.state;
  if (kind === "reportedM1") return s;
  return onStop(s, { canBlock: true, turnCommands: true, utteranceOk: true, routeStopTurn: TURN, promptGen: null }, T0 + 3).state;
}

// ---- 偽の fetch と文脈 ----
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
const hang: Handler = (_u, init) =>
  new Promise((_res, rej) => { const s = init.signal!; s.addEventListener("abort", () => rej(s.reason), { once: true }); });
const row = (o: Record<string, unknown> = {}) => ({
  id: "m1", scope: "project", scope_id: "demo", type: "knowledge", content: "接続先には利用者の設定を使う。",
  headline: "接続先は端末の設定から決める", revision: 2, review_flag: "needs_review", deprecated: false,
  provisional: false, session_id: null, access_count: 3, ...o,
});

type Env = {
  ctx: TurnContext; client: Client; paths: StatePaths; calls: { url: string; body: any }[]; diags: unknown[];
  bind: { v: SessionBinding };
  /** identity() の呼び出し（force の値）。forced() は force:true の回数。 */
  idCalls: { force: boolean }[]; forced: () => number; localCalls: () => number; validCalls: () => number;
  /** revoke() に渡った状態コード。 */
  revokes: number[];
  /** 本人のキャッシュの無効化の世代（既定の stillValid は 0 のときだけ true）。 */
  gen: { v: number };
  /** HTTP・本人の確認・照らし直しの順の記録。 */
  log: string[];
  state(): SessionState | null; put(s: SessionState): void; raw(): string; sessionLock: string;
};
type IdentityResult = Identity | "unknown" | { auth: 401 | 403 };
type EnvOpts = {
  handler?: Handler; state?: SessionState | null; clientDeadlineMs?: number; maxWaitMs?: number;
  lock?: Partial<TurnContext["lock"]>; deadline?: number;
  identity?: (env: Env, o: { force: boolean }) => Promise<IdentityResult>;
  localIdentity?: (env: Env) => Identity | "unknown";
  stillValid?: (env: Env) => boolean;
  revoke?: (status: 401 | 403) => Promise<void>;
};
/** 照合値と同じ本人（既定の identity・localIdentity の値）。 */
const idOf = (b: SessionBinding, o: Partial<Identity> = {}): Identity =>
  ({ principal: b.principal, userId: "u1", teamId: b.teamId, sharedAdmin: false, ...o });
function mkEnv(o: EnvOpts = {}): Env {
  const dir = mkdtempSync(join(tmpdir(), "isac-turnops-"));
  dirs.push(dir);
  const paths = statePaths(dir);
  const calls: Env["calls"] = [];
  const diags: unknown[] = [];
  const bind = { v: { ...BIND } };
  const idCalls: { force: boolean }[] = [];
  const revokes: number[] = [];
  const log: string[] = [];
  let localCount = 0;
  let validCount = 0;
  const handler = o.handler ?? (() => json({}, 500));
  const fetchFn = (async (url: any, init: any) => {
    calls.push({ url: String(url).replace("http://stub.test", ""), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    log.push(`http ${String(url).replace("http://stub.test", "")}`);
    return handler(String(url).replace("http://stub.test", ""), init);
  }) as typeof fetch;
  const client = createClient({
    baseUrl: "http://stub.test", apiKey: null, fetch: fetchFn, deadline: Date.now() + (o.clientDeadlineMs ?? 10_000),
    now: Date.now, actor: "agent:claude-code",
  });
  const env = {} as Env;
  const ctx: TurnContext = {
    projectId: "demo", projectSource: "local", client, agent: "claude-code", writable: true, mask: async (t) => t,
    sessionRef: SREF, httpSessionId: "s1", paths,
    binding: () => bind.v,
    identity: async (io) => {
      idCalls.push({ ...io });
      log.push(`identity ${io.force}`);
      return o.identity ? o.identity(env, io) : idOf(bind.v);
    },
    localIdentity: () => {
      localCount++;
      return o.localIdentity ? o.localIdentity(env) : idOf(bind.v);
    },
    stillValid: () => {
      validCount++;
      log.push("stillValid");
      return o.stillValid ? o.stillValid(env) : env.gen.v === 0;
    },
    revoke: async (status) => {
      revokes.push(status);
      if (o.revoke) await o.revoke(status);
    },
    lock: { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), pollMs: 5, ...o.lock },
    maxWaitMs: o.maxWaitMs ?? 2000,
    deadline: o.deadline ?? Date.now() + 60_000,
    now: () => T0 + 10_000,
    diag: (d) => diags.push(d),
  };
  const sessionFile = join(paths.sessions, `${SREF}.json`);
  Object.assign(env, {
    ctx, client, paths, calls, diags, bind, idCalls, revokes, log, gen: { v: 0 },
    forced: () => idCalls.filter((c) => c.force).length, localCalls: () => localCount, validCalls: () => validCount,
    state: () => { const r = readSession(paths, SREF); return r.kind === "ok" ? r.value : null; },
    put: (s: SessionState) => writeSession(paths, SREF, s),
    raw: () => { try { return readFileSync(sessionFile, "utf8"); } catch { return ""; } },
    sessionLock: lockFile(paths, "session", SREF),
  });
  if (o.state !== null) env.put(o.state ?? stateOf("open"));
  return env;
}

/** 同じプロセスの別の接続で鍵を持つ。 */
function hold(file: string): { release(): void } {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=0");
  db.exec("BEGIN IMMEDIATE");
  return { release() { db.exec("ROLLBACK"); db.close(); } };
}
/** 別の接続で取れるかを 1 回だけ試す。 */
function canTake(file: string): boolean {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=0");
    db.exec("BEGIN IMMEDIATE");
    db.exec("ROLLBACK");
    return true;
  } catch (e) {
    if ((e as { errcode?: number }).errcode === 5) return false;
    throw e;
  } finally { db.close(); }
}

const FIND = (o: Record<string, unknown> = {}) => ({ v: 1, op: "find", input: { scenes: ["design"], query: "記憶の取得を共通化する", turn: TURN, ...o } });
const READ = { v: 1, op: "read", input: { id: "m1", turn: TURN } };
const REPORT = (use: string[] = ["m1"]) => ({ v: 1, op: "report", input: { turn: TURN, use, skip: [], unread: "rest" } });
const NONE = { v: 1, op: "none", input: { turn: TURN } };
const findOne: Handler = () => json({ scene: [M1], extra: [] });
const findEmpty: Handler = () => json({ scene: [], extra: [] });
const errOf = (r: TurnResult) => { assert.equal(r.response.ok, false, JSON.stringify(r.response)); return (r.response as Extract<V1Response, { ok: false }>).error; };
const dataOf = (r: TurnResult): any => { assert.equal(r.response.ok, true, JSON.stringify(r.response)); return (r.response as any).data; };
const lockedPrecondition = (env: Env) => {
  const h = hold(env.sessionLock);
  return () => h.release();
};

// ---- operations-turn-contract ----
type Case = { state: Kind | null; handler?: Handler; clientDeadlineMs?: number; holdLock?: boolean; httpCalls: number };
const CASES: Record<string, Case> = {
  "none-before-find": { state: "open", httpCalls: 0 },
  "none-after-find": { state: "shownM1", httpCalls: 0 },
  "none-after-report": { state: "reportedM1", httpCalls: 0 },
  "none-closed": { state: "closed", httpCalls: 0 },
  "none-bad-turn": { state: "open", httpCalls: 0 },
  "none-no-input": { state: "open", httpCalls: 0 },
  "none-extra-key": { state: "open", httpCalls: 0 },
  "turn-find-hit": { state: "open", handler: findOne, httpCalls: 1 },
  "turn-find-seen": { state: "seenM1M2", handler: () => json({ scene: [M1, M2], extra: [M1] }), httpCalls: 1 },
  "turn-find-empty": { state: "open", handler: findEmpty, httpCalls: 1 },
  "turn-find-empty-after-hit": { state: "reportedM1", handler: findEmpty, httpCalls: 1 },
  "turn-read-own-provisional": { state: "open", handler: () => json(row({ provisional: true, session_id: "s1" })), httpCalls: 1 },
  "turn-read-other-provisional": { state: "open", handler: () => json(row({ provisional: true, session_id: "s2" })), httpCalls: 1 },
  "turn-find-no-turn": { state: "open", httpCalls: 0 },
  "turn-find-closed": { state: "closed", handler: findOne, httpCalls: 0 },
  "turn-find-locked": { state: "open", handler: findOne, holdLock: true, httpCalls: 0 },
  "turn-save": { state: "open", httpCalls: 0 },
  "turn-find-timeout-first": { state: "open", handler: hang, clientDeadlineMs: 40, httpCalls: 1 },
  "turn-find-timeout-pending": { state: "shownM1", handler: hang, clientDeadlineMs: 40, httpCalls: 1 },
  "turn-find-timeout-reported": { state: "reportedM1", handler: hang, clientDeadlineMs: 40, httpCalls: 1 },
  "report-local": { state: "shownM1", httpCalls: 0 },
  "report-overlap": { state: "shownM1", httpCalls: 0 },
  "report-closed": { state: "closed", httpCalls: 0 },
};
const REPORT_CASES = ["report-local", "report-overlap", "report-closed"];

function compareResponse(name: string, got: V1Response, want: any) {
  assert.deepEqual(checkResponse(got), [], `${name}: response.schema.json の形`);
  assert.equal(got.ok, want.ok, `${name}: ${JSON.stringify(got)}`);
  if (got.ok) {
    assert.equal(got.op, want.op);
    assert.deepStrictEqual(got.data, want.data, name);
    return;
  }
  const e = got.error as Record<string, unknown>;
  for (const k of ["code", "reason", "retryable", "report_required"]) assert.equal(e[k], want.error[k], `${name}: ${k}`);
  assert.equal(e.message, want.error.message, `${name}: message`);
}

const contractCases = [
  ...turnOperationCases,
  ...operationCases.filter((c) => REPORT_CASES.includes(c.name)),
];

test("operations-turn-contract: 例は 21 + 3 = 24 件で、どれにも前提がある", () => {
  assert.equal(turnOperationCases.length, 21);
  assert.equal(contractCases.length, 24);
  for (const c of contractCases) if (c.name !== "none-no-session") assert.ok(CASES[c.name], c.name);
});

for (const c of contractCases) {
  test(`operations-turn-contract: ${c.name}`, async () => {
    if (c.name === "none-no-session") {
      // 単発の経路（validateRequest → execute）
      const ctx: RuntimeContext = {
        projectId: "demo", projectSource: "local", agent: "codex", writable: true, mask: async (t) => t,
        client: mkEnv({ state: null }).client,
      };
      let res: V1Response;
      try {
        res = await execute(ctx, validateRequest(c.request));
      } catch (e) {
        assert.ok(e instanceof IsacError);
        res = { v: 1, ok: false, error: { code: e.code, message: e.message, retryable: e.retryable } };
      }
      compareResponse(c.name, res, c.response);
      return;
    }
    const k = CASES[c.name];
    const env = mkEnv({ state: k.state ? stateOf(k.state) : null, handler: k.handler, clientDeadlineMs: k.clientDeadlineMs, maxWaitMs: k.holdLock ? 60 : 2000 });
    const before = env.raw();
    // 検証で断る要求は executeTurn も同じ応答で、通信しない
    const v = validateTurnRequest(c.request);
    const release = k.holdLock ? lockedPrecondition(env) : () => {};
    let r: TurnResult;
    try {
      r = await executeTurn(env.ctx, c.request);
    } finally { release(); }
    if (!v.ok) assert.deepStrictEqual(r.response, v.response);
    compareResponse(c.name, r.response, c.response);
    assert.equal(r.exit, c.exit, c.name);
    assert.equal(env.calls.length, k.httpCalls, `${c.name}: HTTP の回数`);
    assert.equal(env.calls.filter((x) => x.url.includes("/usage/report")).length, 0);
    if (!r.response.ok && (c.response.error.code === "CONFLICT" || c.exit === 2 || c.exit === 3)) assert.equal(env.raw(), before, "失敗で状態を変えない");
  });
}

test("operations-turn-contract: 足した report の 3 件は単発では今までどおり UNSUPPORTED", () => {
  for (const c of operationCases.filter((x) => REPORT_CASES.includes(x.name))) {
    assert.throws(() => validateRequest(c.request), (e) => e instanceof IsacError && e.code === "UNSUPPORTED");
  }
});

test("turn-find: 成功の状態を保存してから返す。空の初回は免除し、後の検索で開き直す", async () => {
  const env = mkEnv({ handler: findEmpty });
  assert.equal(dataOf(await executeTurn(env.ctx, FIND())).report_required, false);
  assert.equal(env.state()!.turns[TURN].status, "exempt");
  assert.equal(env.state()!.turns[TURN].emptyReport, true);
  const env2 = mkEnv({ state: env.state()!, handler: findOne });
  const r = await executeTurn(env2.ctx, FIND());
  assert.deepEqual(dataOf(r), { scene: [M1], extra: [], truncated: false, seen_count: 0, report_required: true });
  const t = env2.state()!.turns[TURN];
  assert.equal(t.status, "open");
  assert.deepEqual(t.candidates, ["m1"]);
  assert.equal(env2.calls[0].body.session_id, "s1", "照合済みの session_id を付ける");
});

test("find-locked-before: 通信の前で時間切れ → HTTP 0 回、状態は変わらない、診断 1 件", async () => {
  const env = mkEnv({ handler: findOne, maxWaitMs: 60 });
  const before = env.raw();
  const h = hold(env.sessionLock);
  let r: TurnResult;
  try { r = await executeTurn(env.ctx, FIND()); } finally { h.release(); }
  assert.deepEqual(errOf(r), { code: "CONFLICT", reason: "LOCK_TIMEOUT", message: "印の状態を確認できませんでした", retryable: false });
  assert.equal(r.exit, 5);
  assert.equal(env.calls.length, 0);
  assert.equal(env.raw(), before);
  assert.deepEqual(env.diags, [{ op: "find", stage: "before-request", reason: "LOCK_TIMEOUT", count: 1 }]);
});

test("find-locked-after: 通信の後で時間切れ → HTTP 1 回、結果を捨て、競合相手の更新はそのまま", async () => {
  let h: { release(): void } | undefined;
  let env!: Env;
  env = mkEnv({
    maxWaitMs: 60,
    handler: () => {
      // 競合相手が状態を更新して鍵を持ち続ける
      env.put({ ...env.state()!, seen: ["zz"] });
      h = hold(env.sessionLock);
      return json({ scene: [M1], extra: [] });
    },
  });
  let r: TurnResult;
  try { r = await executeTurn(env.ctx, FIND()); } finally { h?.release(); }
  const e = errOf(r);
  assert.equal(e.reason, "LOCK_TIMEOUT");
  assert.equal("report_required" in e, false);
  assert.equal(r.shown, undefined);
  assert.equal(env.calls.length, 1);
  const s = env.state()!;
  assert.deepEqual(s.seen, ["zz"]);
  assert.deepEqual(s.turns[TURN].candidates, [], "結果を当てない");
  assert.deepEqual(env.diags, [{ op: "find", stage: "reacquire", reason: "LOCK_TIMEOUT", count: 1 }]);
});

test("find-deadline-after-wait: 検索は期限内に戻っても、取り直しで待って全体の期限を過ぎたら LOCK_TIMEOUT。結果を当てず、報告の要否も返さない", async () => {
  let clock = 1_000_000;
  let h: { release(): void } | undefined;
  let env!: Env;
  env = mkEnv({
    handler: () => { h = hold(env.sessionLock); return json({ scene: [M1], extra: [] }); },
    // 待ちの間に期限を 1 ms 越え、その間に相手が鍵を放す
    lock: { now: () => clock, pollMs: 100, sleep: async (ms) => { clock += ms + 1; h?.release(); h = undefined; } },
    deadline: 1_000_000 + 50,
  });
  const before = env.raw();
  let r: TurnResult;
  try { r = await executeTurn(env.ctx, FIND()); } finally { h?.release(); }
  const e = errOf(r);
  assert.equal(e.code, "CONFLICT");
  assert.equal(e.reason, "LOCK_TIMEOUT");
  assert.equal("report_required" in e, false);
  assert.equal(r.shown, undefined);
  assert.equal(clock, 1_000_000 + 51, "試験の前提（待ってから期限の後に取れた）");
  assert.equal(env.raw(), before, "状態を変えない");
  assert.deepEqual(env.diags, [{ op: "find", stage: "reacquire", reason: "LOCK_TIMEOUT", count: 1 }]);
});

test("find-deadline-uncontended: 全体の期限を過ぎていても、競合の無い鍵は待たずに 1 回取れ、HTTP の時間切れを UNAVAILABLE（報告の要否つき）で返す", async () => {
  const env = mkEnv({ handler: hang, clientDeadlineMs: 40, deadline: Date.now() - 1 });
  const r = await executeTurn(env.ctx, FIND());
  const e = errOf(r);
  assert.equal(e.code, "UNAVAILABLE");
  assert.equal(e.message, "検索が時間切れになりました");
  assert.equal(e.report_required, false, "未検索の印の初回の失敗");
  assert.equal(env.state()!.turns[TURN].status, "exempt", "鍵を取れて免除を保存した");
  assert.deepEqual(env.diags, []);
});

test("find-shared-budget: 通信の前に 1,500 ms 待つと、取り直しは 500 ms で時間切れ", async () => {
  let clock = 1_000_000;
  let phase1 = true;
  let h: { release(): void } | undefined;
  const sleeps: { phase1: boolean; ms: number }[] = [];
  let env!: Env;
  env = mkEnv({
    handler: () => {
      phase1 = false;
      clock += 100; // 通信の時間は待ちに数えない
      h = hold(env.sessionLock);
      return json({ scene: [M1], extra: [] });
    },
    lock: {
      now: () => clock,
      pollMs: 100,
      sleep: async (ms) => {
        sleeps.push({ phase1, ms });
        clock += ms;
        if (phase1 && clock - 1_000_000 >= 1500) h!.release();
      },
    },
    deadline: 1_000_000 + 60_000,
  });
  h = hold(env.sessionLock);
  let r: TurnResult;
  try { r = await executeTurn(env.ctx, FIND()); } finally { h?.release(); }
  assert.equal(errOf(r).reason, "LOCK_TIMEOUT");
  const sum = (p: boolean) => sleeps.filter((s) => s.phase1 === p).reduce((a, s) => a + s.ms, 0);
  assert.equal(sum(true), 1500);
  assert.equal(sum(false), 500);
  assert.equal(env.calls.length, 1);
});

test("find-locks-free-during-io: 通信中は別の接続で経路とセッションの鍵を取れる", async () => {
  let free: boolean[] = [];
  let env!: Env;
  env = mkEnv({
    handler: () => {
      free = [canTake(lockFile(env.paths, "route", "r".repeat(64))), canTake(env.sessionLock)];
      return json({ scene: [M1], extra: [] });
    },
  });
  dataOf(await executeTurn(env.ctx, FIND()));
  assert.deepEqual(free, [true, true]);
});

test("find-reverse-order: 同じ印の find A・B を B から終わらせても、候補は A ∪ B。確定済みの印は復活させない", async () => {
  for (const finalizeBetween of [false, true]) {
    let releaseA!: () => void;
    const aGate = new Promise<void>((r) => { releaseA = r; });
    let n = 0;
    let env!: Env;
    env = mkEnv({
      state: stateOf("open"),
      handler: async () => {
        if (n++ === 0) { await aGate; return json({ scene: [M1], extra: [] }); }
        return json({ scene: [M2], extra: [] });
      },
    });
    const pa = executeTurn(env.ctx, FIND());
    while (env.calls.length < 1) await new Promise((r) => setTimeout(r, 1));
    const rb = await executeTurn(env.ctx, FIND());
    assert.deepEqual(dataOf(rb).scene, [M2]);
    if (finalizeBetween) {
      // B の後に報告して確定させる（A の通信中）
      let s = env.state()!;
      const rr = applyReport(s, TURN, { use: ["m2"], skip: [], unread: "rest" }, T0 + 5);
      assert.ok("state" in rr);
      s = onStop({ ...rr.state, latest: TURN }, { canBlock: true, turnCommands: true, utteranceOk: true, routeStopTurn: TURN, promptGen: null }, T0 + 6).state;
      env.put(s);
    }
    releaseA();
    const ra = await pa;
    const t = env.state()!.turns[TURN];
    if (!finalizeBetween) {
      assert.deepEqual(dataOf(ra).scene, [M1]);
      assert.deepEqual([...t.candidates].sort(), ["m1", "m2"]);
      assert.equal(t.status, "open");
    } else {
      assert.deepEqual(errOf(ra), { code: "CONFLICT", message: "この印は確定済みです", retryable: false });
      assert.equal(ra.shown, undefined);
      assert.equal(t.status, "reported");
      assert.deepEqual(t.candidates, ["m2"]);
    }
  }
});

test("find-after-finalize: 通信中に印が確定・期限切れになる → 見出しを返さず CONFLICT（reason なし）", async () => {
  const changes: ((s: SessionState) => SessionState)[] = [
    (s) => {
      const rr = applyFind(s, TURN, { scene: [M2], extra: [] }, ["design"], T0 + 2).state;
      const rep = applyReport(rr, TURN, { use: [], skip: [], unread: "rest" }, T0 + 3);
      assert.ok("state" in rep);
      return onStop({ ...rep.state, latest: TURN }, { canBlock: true, turnCommands: true, utteranceOk: true, routeStopTurn: TURN, promptGen: null }, T0 + 4).state;
    },
    (s) => sweep(s, T0 + EXPIRE_MS + 1).state,
  ];
  for (const change of changes) {
    let env!: Env;
    let after = "";
    env = mkEnv({
      handler: () => { env.put(change(env.state()!)); after = env.raw(); return json({ scene: [M1], extra: [] }); },
    });
    const r = await executeTurn(env.ctx, FIND());
    const e = errOf(r);
    assert.equal(e.code, "CONFLICT");
    assert.equal("reason" in e, false);
    assert.equal(r.exit, 5);
    assert.equal(r.shown, undefined);
    assert.equal(env.raw(), after, "状態を変えない");
  }
});

const BINDING_CHANGES: [string, Partial<SessionBinding>][] = [
  ["url", { url: "http://other.test" }],
  ["keyFingerprint", { keyFingerprint: "fp2" }],
  ["originHash", { originHash: "o2" }],
  ["agent", { agent: "codex" }],
  ["projectId", { projectId: "other" }],
];
for (const [name, change] of BINDING_CHANGES) {
  test(`binding-change-${name}: find と read の通信中に変わる → DENIED、古い本文・候補を返さない、状態は変わらない`, async () => {
    for (const op of [FIND(), READ]) {
      let env!: Env;
      env = mkEnv({
        handler: () => {
          env.bind.v = { ...BIND, ...change };
          return op.op === "find" ? json({ scene: [M1], extra: [] }) : json(row());
        },
      });
      const before = env.raw();
      const r = await executeTurn(env.ctx, op);
      assert.equal(errOf(r).code, "DENIED", `${name} ${op.op}`);
      assert.equal(r.exit, 3);
      assert.equal(r.shown, undefined);
      assert.ok(!JSON.stringify(r.response).includes("接続先"), "本文・見出しを出さない");
      assert.equal(env.raw(), before);
      assert.equal(env.calls.length, 1);
    }
    // 通信の前に合わなければ通信しない
    const env = mkEnv({ handler: findOne });
    env.bind.v = { ...BIND, ...change };
    assert.equal(errOf(await executeTurn(env.ctx, FIND())).code, "DENIED");
    assert.equal(errOf(await executeTurn(env.ctx, NONE)).code, "DENIED");
    assert.equal(env.calls.length, 0);
  });
}

test("binding-change-team: team の read で、本文の後の identity({force:true}) の本人・所属が変わる → DENIED", async () => {
  for (const me of [{ principal: "user:u2", teamId: "t1" }, { principal: "user:u1", teamId: "t2" }, { principal: "user:u1", teamId: null }]) {
    const env = mkEnv({
      handler: () => json(row({ scope: "team", scope_id: "t1" })),
      identity: async (e, io) => (io.force ? idOf(e.bind.v, me) : idOf(e.bind.v)),
    });
    const r = await executeTurn(env.ctx, READ);
    assert.equal(errOf(r).code, "DENIED", JSON.stringify(me));
    assert.equal(env.forced(), 1);
  }
});

test("read-scope-turn: project・team・global・暫定の session_id で返すかが決まる", async () => {
  const cases: [string, Record<string, unknown>, Partial<Identity> | null, string, number][] = [
    ["project 一致", {}, null, "OK", 0],
    ["project 不一致", { scope_id: "other" }, null, "DENIED", 0],
    ["team 一致", { scope: "team", scope_id: "t1" }, { principal: "user:u1", teamId: "t1" }, "OK", 1],
    ["team 状態の所属と今の所属が違う", { scope: "team", scope_id: "t2" }, { principal: "user:u1", teamId: "t2" }, "DENIED", 1],
    ["global", { scope: "global", scope_id: null }, null, "OK", 0],
    ["想定外の範囲", { scope: "user", scope_id: "u1" }, null, "DENIED", 0],
    ["暫定 一致", { provisional: true, session_id: "s1" }, null, "OK", 0],
    ["暫定 不一致", { provisional: true, session_id: "s9" }, null, "DENIED", 0],
    ["暫定 欠落", { provisional: true, session_id: undefined }, null, "DENIED", 0],
  ];
  for (const [label, o, me, want, meCalls] of cases) {
    const body = row(o);
    if (o.session_id === undefined && "session_id" in o) delete (body as Record<string, unknown>).session_id;
    const env = mkEnv({ handler: () => json(body), identity: async (e, io) => (io.force && me ? idOf(e.bind.v, me) : idOf(e.bind.v)) });
    const r = await executeTurn(env.ctx, READ);
    assert.equal(r.response.ok ? "OK" : errOf(r).code, want, label);
    assert.equal(env.forced(), meCalls, `${label}: identity({force:true}) の回数`);
    assert.equal(env.idCalls.length - env.forced(), 1, `${label}: 通信の前の identity({force:false}) は 1 回`);
    assert.equal(env.calls[0].url, "/memory/m1?turn=abcd1234");
    if (r.response.ok) assert.equal("session_id" in dataOf(r), false, "session_id は出力しない");
  }
});

test("me-outside-lock: /me の通信中は別の接続で経路とセッションの鍵を取れる", async () => {
  let free: boolean[] = [];
  let env!: Env;
  env = mkEnv({
    handler: (url) => {
      if (url === "/me") {
        free = [canTake(lockFile(env.paths, "route", "r".repeat(64))), canTake(env.sessionLock)];
        return json({ user_id: "u1", team_id: "t1" });
      }
      return json(row({ scope: "team", scope_id: "t1" }));
    },
    identity: async (e, io) => {
      if (!io.force) return idOf(e.bind.v);
      const m = await e.client.me();
      return idOf(e.bind.v, { principal: `user:${m.user_id}`, teamId: m.team_id });
    },
  });
  dataOf(await executeTurn(env.ctx, READ));
  assert.deepEqual(free, [true, true]);
  assert.deepEqual(env.calls.map((c) => c.url), ["/memory/m1?turn=abcd1234", "/me"]);
});

test("failure-report-required: UNAVAILABLE で未報告の候補 → true、報告済み → false、初回で免除を保存できない → INTERNAL", async () => {
  const down: Handler = () => json({}, 503);
  for (const [kind, want] of [["shownM1", true], ["reportedM1", false], ["open", false]] as const) {
    const env = mkEnv({ state: stateOf(kind), handler: down });
    const r = await executeTurn(env.ctx, FIND());
    const e = errOf(r);
    assert.deepEqual([e.code, e.retryable, e.report_required, r.exit], ["UNAVAILABLE", true, want, 4], kind);
  }
  // 初回の失敗は免除を保存する。その後の同じ印は免除済みで CONFLICT（再試行しない）
  const env = mkEnv({ handler: down });
  await executeTurn(env.ctx, FIND());
  const t = env.state()!.turns[TURN];
  assert.deepEqual([t.status, t.emptyReport], ["exempt", false]);
  for (const req of [FIND(), NONE, REPORT([])]) {
    const r = await executeTurn(env.ctx, req);
    assert.deepEqual([errOf(r).code, "reason" in errOf(r)], ["CONFLICT", false], req.op);
  }
  assert.equal(env.calls.length, 1);
  // マスクの失敗も同じ（FILTER_FAILED に要否を付ける）
  const envF = mkEnv({ state: stateOf("shownM1"), handler: findOne });
  envF.ctx.mask = async () => { throw new IsacError("FILTER_FAILED", "マスクできませんでした"); };
  const rf = await executeTurn(envF.ctx, FIND());
  assert.deepEqual([errOf(rf).code, errOf(rf).report_required, envF.calls.length], ["FILTER_FAILED", true, 0]);
  // 初回で免除を保存できない → INTERNAL（要否を付けない）
  let envW!: Env;
  envW = mkEnv({ handler: () => { chmodSync(envW.paths.sessions, 0o500); return json({}, 503); } });
  const before = envW.raw();
  let rw: TurnResult;
  try { rw = await executeTurn(envW.ctx, FIND()); } finally { chmodSync(envW.paths.sessions, 0o700); }
  assert.deepEqual([errOf(rw).code, "report_required" in errOf(rw), rw.exit], ["INTERNAL", false, 5]);
  assert.equal(envW.raw(), before);
  // 要否を返さない失敗：入力に戻る 4xx・認証
  for (const [status, code] of [[401, "AUTH"], [403, "DENIED"], [409, "CONFLICT"]] as const) {
    const e2 = mkEnv({ state: stateOf("shownM1"), handler: () => json({}, status) });
    const r2 = await executeTurn(e2.ctx, FIND());
    assert.deepEqual([errOf(r2).code, "report_required" in errOf(r2)], [code, false]);
  }
});

test("retry-after-report-op: 報告済みの印に再検索が成功 → 報告を外して true。失敗なら報告を残す", async () => {
  const env = mkEnv({ state: stateOf("reportedM1"), handler: findOne });
  const d = dataOf(await executeTurn(env.ctx, FIND()));
  assert.deepEqual([d.seen_count, d.report_required], [1, true]);
  assert.equal(env.state()!.turns[TURN].report, null);
  const env2 = mkEnv({ state: stateOf("reportedM1"), handler: () => json({}, 503) });
  assert.equal(errOf(await executeTurn(env2.ctx, FIND())).report_required, false);
  assert.deepEqual(env2.state()!.turns[TURN].report?.use, ["m1"]);
});

test("shown-then-commit: shown を渡すと seen に入る。渡さなければ次も出る。compact をまたいだ shown は入らない", async () => {
  const env = mkEnv({ handler: findOne });
  const r1 = await executeTurn(env.ctx, FIND());
  assert.deepEqual(r1.shown, { turn: TURN, ids: ["m1"], gen: 1 });
  assert.deepEqual(env.state()!.seen, [], "出力の前は seen に足さない");
  // 出力に失敗した（commitShown を呼ばない）→ 次の find でも同じ見出しが出る
  const r2 = await executeTurn(env.ctx, FIND());
  assert.deepEqual(dataOf(r2).scene, [M1]);
  await commitShown(env.ctx, r2.shown!);
  assert.deepEqual(env.state()!.seen, ["m1"]);
  const r3 = await executeTurn(env.ctx, FIND());
  assert.deepEqual([dataOf(r3).scene, dataOf(r3).seen_count, r3.shown], [[], 1, undefined]);
  // compact の後に古い shown を渡しても入らない。取り直した shown は入る
  const envC = mkEnv({ handler: findOne });
  const old = (await executeTurn(envC.ctx, FIND())).shown!;
  envC.put(startSession(envC.state()!, "compact", T0 + 20));
  await commitShown(envC.ctx, old);
  assert.deepEqual(envC.state()!.seen, []);
  const fresh = (await executeTurn(envC.ctx, FIND())).shown!;
  assert.equal(fresh.gen, 2);
  await commitShown(envC.ctx, fresh);
  assert.deepEqual(envC.state()!.seen, ["m1"]);
  // 鍵を取れなくても投げない（表示履歴を残せないだけ）
  const envL = mkEnv({ handler: findOne, maxWaitMs: 30 });
  const sh = (await executeTurn(envL.ctx, FIND())).shown!;
  const h = hold(envL.sessionLock);
  try { await commitShown(envL.ctx, sh); } finally { h.release(); }
  assert.deepEqual(envL.state()!.seen, []);
});

test("report-none-offline: 本人情報の期限が切れていても report・none は通信 0 回で成功する。古い印への遅延報告も受ける", async () => {
  const env = mkEnv({
    state: stateOf("shownM1"), localIdentity: () => "unknown",
    identity: async () => { throw new IsacError("AUTH", "expired"); },
  });
  // 印は latest から外れている（後続の発言が来た）が、未確定なら元の印で受ける
  env.put({ ...env.state()!, latest: null });
  const n = await executeTurn(env.ctx, NONE);
  assert.deepEqual(dataOf(n), { turn: TURN, recorded: false, report_required: true });
  const r = await executeTurn(env.ctx, REPORT());
  assert.deepEqual(dataOf(r), { turn: TURN, recorded: true });
  assert.deepEqual(env.state()!.turns[TURN].report?.use, ["m1"]);
  assert.equal(env.calls.length, 0);
  assert.equal(env.idCalls.length, 0);
});

test("report-short-write: 報告の保存が途中までしか書けなければ INTERNAL で、前の状態を残す。続きが書ければ記録する", async () => {
  for (const tail of ["zero", "efbig"] as const) {
    const env = mkEnv({ state: stateOf("shownM1") });
    const before = env.raw();
    const r = await withWriteFaults(["short", tail], () => executeTurn(env.ctx, REPORT()));
    assert.equal(r.error, undefined, String(r.error));
    const e = errOf(r.value!);
    assert.deepEqual([e.code, r.value!.exit], ["INTERNAL", 5], tail);
    assert.ok(r.log.targeted >= 2, tail);
    assert.equal(env.raw(), before, `${tail}: 前の状態のまま`);
    assert.equal(env.state()!.turns[TURN].report, null, `${tail}: 報告済みにしない`);
  }
  const env = mkEnv({ state: stateOf("shownM1") });
  const r = await withWriteFaults(["short"], () => executeTurn(env.ctx, REPORT()));
  assert.deepEqual(dataOf(r.value!), { turn: TURN, recorded: true });
  assert.deepEqual(env.state()!.turns[TURN].report?.use, ["m1"]);
});

test("report: 未知の ID・未分類・検索前は状態を変えず断る", async () => {
  const env = mkEnv({ state: stateOf("shownM1") });
  const before = env.raw();
  const unknown = await executeTurn(env.ctx, REPORT(["m9"]));
  assert.deepEqual([errOf(unknown).code, unknown.exit], ["INVALID_INPUT", 2]);
  const uncovered = await executeTurn(env.ctx, { v: 1, op: "report", input: { turn: TURN, use: [], skip: [], unread: [] } });
  assert.equal(errOf(uncovered).code, "INVALID_INPUT");
  assert.equal(env.raw(), before);
  const env2 = mkEnv({ state: stateOf("open") });
  assert.equal(errOf(await executeTurn(env2.ctx, REPORT([]))).code, "CONFLICT");
  // 未発行の印・状態が無いセッション
  assert.equal(errOf(await executeTurn(env2.ctx, { ...NONE, input: { turn: "00000000" } })).code, "CONFLICT");
  // 参照のセッションが無いのは解決の誤り（食い違い 5。turnops-session-absent-config）
  const env3 = mkEnv({ state: null });
  assert.equal(errOf(await executeTurn(env3.ctx, NONE)).code, "CONFIG");
});

test("report-after-empty-find: 空の find の後、過去に提示した ID の報告を受ける。未知の ID は断り、none だけの印は検索前で CONFLICT", async () => {
  const env = mkEnv({ state: stateOf("seenM1M2"), handler: findEmpty });
  assert.equal(dataOf(await executeTurn(env.ctx, FIND())).report_required, false);
  assert.deepEqual([env.state()!.turns[TURN].status, env.state()!.turns[TURN].emptyReport], ["exempt", true]);
  const before = env.raw();
  const unknown = await executeTurn(env.ctx, REPORT(["m9"]));
  assert.deepEqual([errOf(unknown).code, errOf(unknown).message, unknown.exit], ["INVALID_INPUT", "この印で提示していない記憶があります", 2]);
  assert.equal(env.raw(), before);
  assert.deepEqual(dataOf(await executeTurn(env.ctx, REPORT(["m1"]))), { turn: TURN, recorded: true });
  const t = env.state()!.turns[TURN];
  assert.deepEqual([t.status, t.emptyReport, t.report?.use], ["open", false, ["m1"]]);
  // 確定前は再提出できる
  assert.deepEqual(dataOf(await executeTurn(env.ctx, REPORT(["m2"]))), { turn: TURN, recorded: true });
  assert.deepEqual(env.state()!.turns[TURN].report?.use, ["m2"]);
  // none だけの印（検索前の空報告）は検索前として断る
  const env2 = mkEnv({ state: stateOf("seenM1M2") });
  assert.equal(dataOf(await executeTurn(env2.ctx, NONE)).recorded, true);
  const before2 = env2.raw();
  const ns = await executeTurn(env2.ctx, REPORT(["m1"]));
  assert.deepEqual([errOf(ns).code, errOf(ns).message], ["CONFLICT", "この印はまだ検索していません"]);
  assert.equal(env2.raw(), before2);
});

test("validate-turn: input の外の turn・未知の項目・不正な型を INVALID_INPUT、save を UNSUPPORTED で断る", () => {
  const code = (raw: unknown) => { const v = validateTurnRequest(raw); return v.ok ? "OK" : (v.response as any).error.code; };
  assert.equal(code(FIND()), "OK");
  assert.equal(code(READ), "OK");
  assert.equal(code({ v: 1, op: "read", input: { id: "m1" } }), "INVALID_INPUT");
  assert.equal(code({ ...FIND(), extra: 1 }), "INVALID_INPUT");
  assert.equal(code({ v: 2, op: "none", input: { turn: TURN } }), "INVALID_INPUT");
  assert.equal(code({ v: 1, op: "stop", input: { turn: TURN } }), "INVALID_INPUT");
  assert.equal(code({ v: 1, op: "none", input: { turn: 12345678 } }), "INVALID_INPUT");
  assert.equal(code({ v: 1, op: "none", input: { turn: "abcd123" } }), "INVALID_INPUT");
  assert.equal(code({ v: 1, op: "none", input: { turn: "abcd12345" } }), "INVALID_INPUT");
  assert.equal(code({ v: 1, op: "report", input: { turn: TURN, use: ["m1", "m1"], skip: [], unread: "rest" } }), "INVALID_INPUT");
  assert.equal(code({ v: 1, op: "report", input: { turn: TURN, use: [], skip: [], unread: "all" } }), "INVALID_INPUT");
  assert.equal(code({ v: 1, op: "report", input: { turn: TURN, use: [], skip: [] } }), "INVALID_INPUT");
  assert.equal(code({ v: 1, op: "report", input: { turn: TURN, use: ["m1"], skip: [], unread: ["m1"] } }), "INVALID_INPUT");
  assert.equal(code({ v: 1, op: "save", input: {} }), "UNSUPPORTED");
  assert.equal(code(null), "INVALID_INPUT");
  assert.equal(code(FIND({ query: "   " })), "INVALID_INPUT");
});

test("find-concurrent-failures: 新しい印で find 2 つが両方 503 → どちらも UNAVAILABLE・report_required:false、免除は 1 回だけ保存", async () => {
  let releaseBoth!: () => void;
  const gate = new Promise<void>((r) => { releaseBoth = r; });
  const env = mkEnv({ handler: async () => { await gate; return json({}, 503); } });
  const pa = executeTurn(env.ctx, FIND());
  const pb = executeTurn(env.ctx, FIND());
  // 両方が通信の前の照合を通ってから失敗させる
  while (env.calls.length < 2) await new Promise((r) => setTimeout(r, 1));
  const before = env.raw();
  releaseBoth();
  const [ra, rb] = await Promise.all([pa, pb]);
  for (const r of [ra, rb]) {
    assert.deepEqual(errOf(r), { code: "UNAVAILABLE", message: "memory service error (503)", retryable: true, report_required: false });
    assert.equal(r.exit, 4);
  }
  const s = env.state()!;
  assert.deepEqual([s.turns[TURN].status, s.turns[TURN].emptyReport], ["exempt", false]);
  assert.notEqual(env.raw(), before);
  // 免除済みの印への次の find は、通信の前に CONFLICT（再試行しない）
  const again = await executeTurn(env.ctx, FIND());
  assert.deepEqual([errOf(again).code, "report_required" in errOf(again)], ["CONFLICT", false]);
  assert.equal(env.calls.length, 2);
});

// ---- 8 日の有効期限（PR #207 再レビュー A1）と read の通信後の照合（同 A2） ----

/** 印の最後の更新から offset ms の時計にした環境。 */
function envAtAge(kind: Kind, offset: number, handler?: Handler): { env: Env; last: number } {
  const env = mkEnv({ state: stateOf(kind), handler });
  const last = Date.parse(env.state()!.turns[TURN].updatedAt);
  env.ctx.now = () => last + EXPIRE_MS + offset;
  return { env, last };
}

test("eight-days-expiry: 最後の更新から 8 日以上の印（巡回の前）には、find・read・none・report が通信 0 回・状態を変えずに CONFLICT。8 日の 1 ms 前は受ける", async () => {
  const ops: [string, unknown, Handler][] = [
    ["find", FIND(), findOne],
    ["read", READ, () => json(row())],
    ["none", NONE, findOne],
    ["report", REPORT(), findOne],
  ];
  for (const [name, req, handler] of ops) {
    for (const offset of [-1, 0, 1]) {
      const label = `${name} ${offset}`;
      const { env, last } = envAtAge("shownM1", offset, handler);
      const before = env.raw();
      // 巡回と同じ境界（ちょうど 8 日で期限切れ）
      assert.equal(sweep(env.state()!, last + EXPIRE_MS + offset).expired, offset < 0 ? 0 : 1, label);
      const r = await executeTurn(env.ctx, req);
      if (offset < 0) {
        assert.equal(r.response.ok, true, `${label}: ${JSON.stringify(r.response)}`);
        continue;
      }
      const e = errOf(r);
      assert.deepEqual([e.code, "reason" in e, "report_required" in e, r.exit], ["CONFLICT", false, false, 5], label);
      assert.equal(e.message, "この印は期限切れです", label);
      assert.equal(env.calls.length, 0, `${label}: 通信しない`);
      assert.equal(env.raw(), before, `${label}: 状態を変えない（更新日時を延ばさない）`);
      assert.equal(r.shown, undefined, label);
      assert.ok(!JSON.stringify(r.response).includes("接続先"), `${label}: 本文・見出しを出さない`);
    }
  }
});

test("eight-days-late-report: 期限内の遅延報告と再提出は受け、提出ごとに最後の更新が進む", async () => {
  const { env, last } = envAtAge("shownM1", -1);
  env.put({ ...env.state()!, latest: null });
  assert.deepEqual(dataOf(await executeTurn(env.ctx, REPORT())), { turn: TURN, recorded: true });
  // 再提出（同じ時刻）
  const again = { v: 1, op: "report", input: { turn: TURN, use: [], skip: ["m1"], unread: "rest" } };
  assert.deepEqual(dataOf(await executeTurn(env.ctx, again)), { turn: TURN, recorded: true });
  const t = env.state()!.turns[TURN];
  assert.deepEqual(t.report?.skip, ["m1"]);
  assert.equal(Date.parse(t.updatedAt), last + EXPIRE_MS - 1);
  // 提出から 8 日の 1 ms 前も受け、ちょうどで断る
  env.ctx.now = () => last + 2 * EXPIRE_MS - 2;
  assert.equal((await executeTurn(env.ctx, REPORT())).response.ok, true);
  env.ctx.now = () => last + 2 * EXPIRE_MS - 2 + EXPIRE_MS;
  assert.equal(errOf(await executeTurn(env.ctx, REPORT())).code, "CONFLICT");
});

/** TURN を消して、同じ 8 桁で作り直す。 */
function reissueTurn(env: Env, utterance: string, at: number): void {
  const s = env.state()!;
  const { [TURN]: _drop, ...rest } = s.turns;
  env.put(issueTurn({ ...s, turns: rest }, TURN, utterance, false, at));
}

test("read-reissued・read-crossing-expiry: read の通信中に印が同じ 8 桁で作り直される・期限切れになると、本文を返さず CONFLICT", async () => {
  // 別の発行は「操作開始時と異なる印」（食い違い 4）、期限切れは開始時と同じ「期限切れ」
  const changes: [string, (env: Env) => void, string][] = [
    ["別の発言・別の発行時刻", (env) => reissueTurn(env, "u2", T0 + 5), "操作開始時と異なる印です"],
    ["発行時刻だけ違う", (env) => reissueTurn(env, "u1", T0 + 5), "操作開始時と異なる印です"],
    ["発言だけ違う", (env) => reissueTurn(env, "u2", T0), "操作開始時と異なる印です"],
    ["期限をまたぐ", (env) => { const last = Date.parse(env.state()!.turns[TURN].updatedAt); env.ctx.now = () => last + EXPIRE_MS; }, "この印は期限切れです"],
    ["期限をまたいで巡回・同じ 8 桁で再発行", (env) => {
      const s = env.state()!;
      const at = Date.parse(s.turns[TURN].updatedAt) + EXPIRE_MS;
      const swept = sweep(s, at);
      assert.equal(swept.expired, 1);
      env.put(issueTurn(swept.state, TURN, "u2", false, at));
      env.ctx.now = () => at;
    }, "操作開始時と異なる印です"],
  ];
  for (const [label, change, message] of changes) {
    let env!: Env;
    let after = "";
    env = mkEnv({ handler: () => { change(env); after = env.raw(); return json(row()); } });
    const r = await executeTurn(env.ctx, READ);
    const e = errOf(r);
    assert.deepEqual([e.code, "reason" in e, "report_required" in e, r.exit], ["CONFLICT", false, false, 5], label);
    assert.equal(e.message, message, label);
    assert.ok(!("data" in r.response), `${label}: data を返さない`);
    assert.ok(!JSON.stringify(r.response).includes("接続先"), `${label}: 本文を返さない`);
    assert.equal(env.raw(), after, `${label}: 状態を変えない`);
    assert.equal(env.calls.length, 1, label);
  }
});

test("read-not-latest: read の通信中に後の発言が来て最新の印でなくなっても、同じ発行で期限内なら本文を返す。失敗による免除になったら返さない", async () => {
  let env!: Env;
  env = mkEnv({
    handler: () => {
      const s = env.state()!;
      env.put(issueTurn({ ...s, latest: null }, "bbbb0002", "u2", false, T0 + 5));
      return json(row());
    },
  });
  const r = await executeTurn(env.ctx, READ);
  assert.equal(dataOf(r).content, "接続先には利用者の設定を使う。");
  assert.equal(env.state()!.latest, "bbbb0002");
  // 並行 find の失敗による免除は read には広げない（開始後に免除になれば CONFLICT）
  let env2!: Env;
  env2 = mkEnv({
    handler: () => {
      const s = env2.state()!;
      env2.put({ ...s, turns: { ...s.turns, [TURN]: { ...s.turns[TURN], status: "exempt", emptyReport: false } } });
      return json(row());
    },
  });
  const r2 = await executeTurn(env2.ctx, READ);
  assert.equal(errOf(r2).code, "CONFLICT");
  assert.ok(!JSON.stringify(r2.response).includes("接続先"));
});

test("reissued-message-constant: 作り直された印の文は定数で、確定済みの文とは別", () => {
  assert.equal(REISSUED_MESSAGE, "操作開始時と異なる印です");
});

test("turnops-session-absent-config: 参照のセッションが無ければ find・read・report・none のどれも CONFIG（終了 2）・HTTP 0 回。印の無い・期限切れ・確定済みは CONFLICT のまま", async () => {
  const ops: [string, unknown][] = [["find", FIND()], ["read", READ], ["report", REPORT()], ["none", NONE]];
  for (const [name, req] of ops) {
    const env = mkEnv({ state: null, handler: findOne });
    const r = await executeTurn(env.ctx, req);
    const e = errOf(r);
    assert.deepEqual([e.code, r.exit, "reason" in e, "report_required" in e], ["CONFIG", 2, false, false], name);
    assert.equal(env.calls.length, 0, `${name}: HTTP 0 回`);
    assert.equal(env.raw(), "", `${name}: セッションを作らない`);
  }
  // セッションはある（照合済み）：印が無い・期限切れ・確定済みは CONFLICT（終了 5）
  const expiredEnv = () => {
    const env = mkEnv({ state: stateOf("open"), handler: findOne });
    env.ctx.now = () => T0 + EXPIRE_MS;
    return env;
  };
  const conflicts: [string, () => Env, unknown, string][] = [
    ["no-turn", () => mkEnv({ state: stateOf("open"), handler: findOne }), FIND({ turn: "00000000" }), "この印は発行されていません"],
    ["expired", expiredEnv, FIND(), "この印は期限切れです"],
    ["closed", () => mkEnv({ state: stateOf("closed"), handler: findOne }), FIND(), "この印は確定済みです"],
    ["closed-none", () => mkEnv({ state: stateOf("closed") }), NONE, "この印は確定済みです"],
  ];
  for (const [name, make, req, message] of conflicts) {
    const env = make();
    const r = await executeTurn(env.ctx, req);
    assert.deepEqual([errOf(r).code, errOf(r).message, r.exit], ["CONFLICT", message, 5], name);
    assert.equal(env.calls.length, 0, `${name}: HTTP 0 回`);
  }
  // 通信の間にセッションが消えた（取り直しの loadVerified）も CONFIG
  let env!: Env;
  env = mkEnv({ handler: () => { rmSync(join(env.paths.sessions, `${SREF}.json`)); return json({ scene: [M1], extra: [] }); } });
  const r = await executeTurn(env.ctx, FIND());
  assert.deepEqual([errOf(r).code, r.exit, r.shown], ["CONFIG", 2, undefined]);
  assert.equal(env.calls.length, 1);
});

// ---- 印の所属（Phase 3C Task 3。決めること 2） ----

test("turn-team-denied: 印の team（欠けていれば保存した binding.teamId）が今の照合値の所属と違えば、find・read・report・none は通信 0 回で DENIED。null は null のまま照らす", async () => {
  const searched = (s: SessionState) => applyFind(s, TURN, { scene: [M1], extra: [] }, ["design"], T0 + 1).state;
  const withTeam = (team: string | null | undefined, bindTeam: string | null) => {
    const b = { ...baseState(), binding: { ...BIND, teamId: bindTeam } };
    return searched(issueTurn(b, TURN, "u1", false, T0, team === undefined ? undefined : { team }));
  };
  const denied: [string, SessionState, string | null][] = [
    ["旧い所属 t0 の印", withTeam("t0", "t1"), "t1"],
    ["所属なし（null）の印・今は t1", withTeam(null, "t1"), "t1"],
    ["t1 の印・今は所属なし", withTeam("t1", null), null],
  ];
  for (const [label, state, bindTeam] of denied) {
    for (const req of [FIND(), READ, REPORT(), NONE]) {
      const env = mkEnv({ state, handler: findOne });
      env.bind.v = { ...BIND, teamId: bindTeam };
      const before = env.raw();
      const r = await executeTurn(env.ctx, req);
      assert.equal(errOf(r).code, "DENIED", `${label}/${req.op}`);
      assert.equal(r.exit, 3, `${label}/${req.op}`);
      assert.equal(env.calls.length, 0, `${label}/${req.op}: 通信しない`);
      assert.equal(env.raw(), before, `${label}/${req.op}: 状態を変えない`);
      assert.equal(env.idCalls.length, 0);
      assert.deepEqual(env.revokes, [], "ローカルの照合の DENIED では無効化しない");
    }
  }
  // 合う場合（欠けた team は保存した照合値の所属を使う・null どうし・同じ所属）は通常どおり
  const accepted: [string, SessionState, string | null][] = [
    ["欠けた team", withTeam(undefined, "t1"), "t1"],
    ["null どうし", withTeam(null, null), null],
    ["同じ所属", withTeam("t1", "t1"), "t1"],
  ];
  for (const [label, state, bindTeam] of accepted) {
    const env = mkEnv({ state, handler: findOne });
    env.bind.v = { ...BIND, teamId: bindTeam };
    assert.equal(dataOf(await executeTurn(env.ctx, REPORT())).recorded, true, label);
    const env2 = mkEnv({ state, handler: findOne });
    env2.bind.v = { ...BIND, teamId: bindTeam };
    assert.equal(dataOf(await executeTurn(env2.ctx, FIND())).report_required, true, label);
  }
});

test("turn-team-denied-reacquire: find の通信の間に印の所属が替わっていれば（付け替えの模擬）、取り直しで DENIED にして結果を当てない", async () => {
  let env!: Env;
  env = mkEnv({
    handler: () => {
      const s = env.state()!;
      env.put({ ...s, turns: { ...s.turns, [TURN]: { ...s.turns[TURN], team: "t0" } } });
      return json({ scene: [M1], extra: [] });
    },
  });
  const r = await executeTurn(env.ctx, FIND());
  assert.equal(errOf(r).code, "DENIED");
  assert.equal(env.state()!.turns[TURN].searched, false, "結果を当てない");
});

// ---- 本人の確認（Phase 3C Task 4。決めること 4・5・15） ----

const TEAM_READ: Handler = () => json(row({ scope: "team", scope_id: "t1" }));
const handlerFor = (op: string): Handler => (op === "find" ? findOne : () => json(row()));

test("turnops-identity-local-first: 印が無い・ローカルの照合値が違う → identity を呼ばず、HTTP 0 回で断る", async () => {
  for (const req of [FIND({ turn: "ffff0000" }), { ...READ, input: { ...READ.input, turn: "ffff0000" } }]) {
    const env = mkEnv({ handler: handlerFor(req.op) });
    const r = await executeTurn(env.ctx, req);
    assert.equal(errOf(r).code, "CONFLICT", `${req.op} 印なし`);
    assert.deepEqual([env.idCalls.length, env.calls.length, env.revokes.length], [0, 0, 0], `${req.op} 印なし`);
  }
  for (const req of [FIND(), READ, REPORT(), NONE]) {
    const env = mkEnv({ state: stateOf("shownM1"), handler: handlerFor(req.op) });
    env.bind.v = { ...BIND, keyFingerprint: "fp2" };
    const r = await executeTurn(env.ctx, req);
    assert.equal(errOf(r).code, "DENIED", `${req.op} 照合値`);
    assert.deepEqual([env.idCalls.length, env.localCalls(), env.calls.length, env.revokes.length], [0, 0, 0, 0], `${req.op} 照合値`);
  }
});

test("turnops-identity-find: identity が保存と違う本人・所属 → DENIED で通信 0 回・状態を変えない。unknown → UNAVAILABLE で通信 0 回（read は状態を変えず、find は検索失敗として免除して report_required を返す）", async () => {
  for (const op of ["find", "read"]) {
    const req = op === "find" ? FIND() : READ;
    const cases: [string, IdentityResult, string, number][] = [
      ["別の本人", idOf(BIND, { principal: "user:u2" }), "DENIED", 3],
      ["別の所属", idOf(BIND, { teamId: "t9" }), "DENIED", 3],
      ["所属なし", idOf(BIND, { teamId: null }), "DENIED", 3],
      ["unknown", "unknown", "UNAVAILABLE", 4],
    ];
    for (const [label, id, code, exit] of cases) {
      const env = mkEnv({ handler: handlerFor(op), identity: async () => id });
      const before = env.raw();
      const r = await executeTurn(env.ctx, req);
      const e = errOf(r);
      // 本人が分からない find は、検索の通信失敗と同じ扱い（IF-01「検索失敗時」。候補の無い印は免除して false）
      const failure = op === "find" && label === "unknown";
      assert.deepEqual([e.code, r.exit, e.report_required], [code, exit, failure ? false : undefined], `${op} ${label}`);
      assert.deepEqual([env.calls.length, env.revokes.length], [0, 0], `${op} ${label}: 通信・無効化 0 回`);
      assert.deepEqual(env.idCalls, [{ force: false }], `${op} ${label}`);
      if (failure) assert.equal(env.state()!.turns[TURN].status, "exempt", `${op} ${label}: 免除する`);
      else assert.equal(env.raw(), before, `${op} ${label}: 状態を変えない`);
      assert.deepEqual(checkResponse(r.response), [], `${op} ${label}: 形`);
    }
  }
});

test("turnops-auth-codes: identity・本体の 401 は AUTH、403 は DENIED で、無効化の口が 1 回。ローカルの照合の DENIED では 0 回", async () => {
  for (const [status, code] of [[401, "AUTH"], [403, "DENIED"]] as const) {
    for (const op of ["find", "read"]) {
      const req = op === "find" ? FIND() : READ;
      // identity の {auth}
      const e1 = mkEnv({ state: stateOf("shownM1"), handler: handlerFor(op), identity: async () => ({ auth: status }) });
      const before = e1.raw();
      const r1 = await executeTurn(e1.ctx, req);
      assert.deepEqual([errOf(r1).code, r1.exit, e1.calls.length], [code, 3, 0], `${op} identity ${status}`);
      assert.deepEqual(e1.revokes, [status], `${op} identity ${status}: 無効化 1 回`);
      assert.equal(e1.raw(), before);
      // 本体の 401 / 403
      const e2 = mkEnv({ state: stateOf("shownM1"), handler: () => json({}, status) });
      const r2 = await executeTurn(e2.ctx, req);
      assert.deepEqual([errOf(r2).code, r2.exit, e2.calls.length, "report_required" in errOf(r2)], [code, 3, 1, false], `${op} 本体 ${status}`);
      assert.deepEqual(e2.revokes, [status], `${op} 本体 ${status}: 無効化 1 回`);
      // 無効化に失敗しても同じコードで、本文を返さない（REVOKE_FAILED の扱い）
      const e3 = mkEnv({ state: stateOf("shownM1"), handler: () => json({}, status), revoke: async () => { throw new Error("EACCES"); } });
      const r3 = await executeTurn(e3.ctx, req);
      assert.deepEqual([errOf(r3).code, r3.exit], [code, 3], `${op} 無効化の失敗 ${status}`);
    }
    // team の read の後の identity({force:true}) の {auth}
    const e4 = mkEnv({ handler: TEAM_READ, identity: async (e, io) => (io.force ? { auth: status } : idOf(e.bind.v)) });
    const r4 = await executeTurn(e4.ctx, READ);
    assert.equal(errOf(r4).code, code, `team の read の force ${status}`);
    assert.ok(!JSON.stringify(r4.response).includes("接続先"), "本文を返さない");
    assert.deepEqual(e4.revokes, [status]);
  }
  // ローカルの照合の DENIED（印の team の違い・鍵の指紋の違い）と、本人の違いの DENIED は無効化しない
  const s = stateOf("open");
  const t0 = { ...s, turns: { ...s.turns, [TURN]: { ...s.turns[TURN], team: "t0" } } };
  for (const req of [FIND(), READ]) {
    const a = mkEnv({ state: t0, handler: handlerFor(req.op) });
    assert.equal(errOf(await executeTurn(a.ctx, req)).code, "DENIED");
    const b = mkEnv({ handler: handlerFor(req.op) });
    b.bind.v = { ...BIND, keyFingerprint: "fp2" };
    assert.equal(errOf(await executeTurn(b.ctx, req)).code, "DENIED");
    const c = mkEnv({ handler: handlerFor(req.op), identity: async () => idOf(BIND, { principal: "user:u2" }) });
    assert.equal(errOf(await executeTurn(c.ctx, req)).code, "DENIED");
    assert.deepEqual([a.revokes, b.revokes, c.revokes], [[], [], []], req.op);
  }
});

test("turnops-stale-after-relock: 通信の後、鍵を取り直すまでの間に stillValid() が false に変わる → 本文を返さず、seen に足さない", async () => {
  for (const op of ["find", "read"]) {
    let env!: Env;
    env = mkEnv({
      handler: () => {
        // 鍵を持ち、通信の後の照らし直し（鍵の外）を通した後で世代を進めてから放す
        const h = hold(env.sessionLock);
        setTimeout(() => { env.gen.v++; h.release(); }, 40);
        return op === "find" ? json({ scene: [M1], extra: [] }) : json(row());
      },
    });
    const before = env.raw();
    const r = await executeTurn(env.ctx, op === "find" ? FIND() : READ);
    assert.deepEqual([errOf(r).code, r.exit], ["DENIED", 3], op);
    assert.equal(r.shown, undefined, op);
    assert.ok(!JSON.stringify(r.response).includes("接続先"), `${op}: 本文・見出しを返さない`);
    assert.equal(env.raw(), before, `${op}: 状態（候補・seen）を変えない`);
    assert.deepEqual(env.state()!.seen, []);
    assert.equal(env.validCalls(), 3, `${op}: 本体を送る直前・通信の後（鍵の外）・取り直した後の 3 回`);
    assert.deepEqual(env.revokes, []);
  }
});

test("turnops-identity-changed-during: find・read の通信中に本人のキャッシュの世代が進む・設定の接続先が変わる → 本文・見出しを返さず DENIED、seen に足さない", async () => {
  // 照合値（binding）は変えず、設定の解決し直しの結果だけが変わる場合も stillValid が捕まえる
  const changes: [string, (env: Env) => void][] = [
    ["世代", (env) => { env.gen.v++; }],
    ["接続先", (env) => { (env as Env & { configUrl: string }).configUrl = "http://other.test"; }],
  ];
  for (const [label, change] of changes) {
    for (const op of ["find", "read"]) {
      let env!: Env;
      let afterHttp = -1;
      const free: boolean[] = [];
      env = mkEnv({
        handler: () => { change(env); afterHttp = env.log.length; return op === "find" ? json({ scene: [M1], extra: [] }) : json(row()); },
        stillValid: (e) => {
          free.push(canTake(e.sessionLock));
          return e.gen.v === 0 && ((e as Env & { configUrl?: string }).configUrl ?? "http://stub.test") === "http://stub.test";
        },
      });
      const before = env.raw();
      const r = await executeTurn(env.ctx, op === "find" ? FIND() : READ);
      assert.deepEqual([errOf(r).code, r.exit], ["DENIED", 3], `${label} ${op}`);
      assert.equal(r.shown, undefined);
      assert.ok(!JSON.stringify(r.response).includes("接続先は"), `${label} ${op}: 本文・見出しを返さない`);
      assert.equal(env.raw(), before, `${label} ${op}: 状態を変えない`);
      // 通信の直後（鍵を取り直す前）に照らし直している
      assert.equal(env.log[afterHttp], "stillValid", `${label} ${op}: ${JSON.stringify(env.log)}`);
      assert.deepEqual(free, [true, true], `${label} ${op}: 本体を送る直前と、鍵を取り直す前（どちらも鍵の外）だけで断る`);
    }
  }
});

test("turnops-team-read-forced-me: team の記憶の read は本文の後に identity({force:true}) を 1 回呼ぶ。新しいキャッシュがあっても呼び、所属が違えば本文を返さない", async () => {
  // 既定の identity は新しいキャッシュの模擬（force:false でも本人を返し HTTP 0 回）
  const ok = mkEnv({ handler: TEAM_READ });
  assert.equal(dataOf(await executeTurn(ok.ctx, READ)).id, "m1");
  assert.deepEqual(ok.idCalls, [{ force: false }, { force: true }]);
  assert.deepEqual(ok.log.filter((l) => l !== "stillValid"), ["identity false", "http /memory/m1?turn=abcd1234", "identity true"]);
  // 所属・本人の違い、unknown は本文を返さない
  const bad: [string, IdentityResult, string][] = [
    ["所属", idOf(BIND, { teamId: "t2" }), "DENIED"],
    ["本人", idOf(BIND, { principal: "user:u9" }), "DENIED"],
    ["unknown", "unknown", "UNAVAILABLE"],
  ];
  for (const [label, forced, code] of bad) {
    const env = mkEnv({ handler: TEAM_READ, identity: async (e, io) => (io.force ? forced : idOf(e.bind.v)) });
    const r = await executeTurn(env.ctx, READ);
    assert.equal(errOf(r).code, code, label);
    assert.ok(!JSON.stringify(r.response).includes("接続先"), `${label}: 本文を返さない`);
    assert.equal(env.forced(), 1, label);
  }
  // team でない記憶では force しない
  const proj = mkEnv({ handler: () => json(row()) });
  dataOf(await executeTurn(proj.ctx, READ));
  assert.equal(proj.forced(), 0);
});

test("turnops-identity-report-local: report・none は identity 0 回・HTTP 0 回。localIdentity が違う本人 → DENIED、unknown → 受けて記録する", async () => {
  for (const req of [REPORT(), NONE]) {
    const diff = mkEnv({ state: stateOf("shownM1"), localIdentity: () => idOf(BIND, { principal: "user:u2" }) });
    const before = diff.raw();
    const r = await executeTurn(diff.ctx, req);
    assert.deepEqual([errOf(r).code, r.exit], ["DENIED", 3], req.op);
    assert.equal(diff.raw(), before, `${req.op}: 状態を変えない`);
    assert.deepEqual([diff.idCalls.length, diff.calls.length, diff.localCalls(), diff.revokes.length], [0, 0, 1, 0], req.op);
    for (const local of ["unknown", idOf(BIND)] as const) {
      const env = mkEnv({ state: stateOf("shownM1"), localIdentity: () => local });
      const d = dataOf(await executeTurn(env.ctx, req));
      if (req.op === "report") {
        assert.equal(d.recorded, true, String(local));
        assert.deepEqual(env.state()!.turns[TURN].report?.use, ["m1"]);
      } else assert.equal(d.report_required, true);
      assert.deepEqual([env.idCalls.length, env.calls.length, env.localCalls()], [0, 0, 1], `${req.op} ${String(local)}`);
    }
  }
});

test("turnops-identity-no-null-skip: localIdentity が unknown でも find は照合を省かず identity を呼ぶ", async () => {
  const env = mkEnv({ handler: findOne, localIdentity: () => "unknown" });
  dataOf(await executeTurn(env.ctx, FIND()));
  assert.deepEqual(env.idCalls, [{ force: false }]);
  const env2 = mkEnv({ handler: findOne, localIdentity: () => "unknown", identity: async () => "unknown" });
  assert.equal(errOf(await executeTurn(env2.ctx, FIND())).code, "UNAVAILABLE");
  assert.equal(env2.calls.length, 0);
});

// ---- report・none の所属の照合（PR #210 レビュー D1） ----

test("turnops-local-team: report・none は、キャッシュの所属が保存した照合値と違えば DENIED（null は所属なしという値）。同じ・unknown は受ける", async () => {
  const stateWith = (team: string | null) => {
    const s = issueTurn({ ...baseState(), binding: { ...BIND, teamId: team } }, TURN, "u1", false, T0, { team });
    return applyFind(s, TURN, { scene: [M1], extra: [] }, ["design"], T0 + 1).state;
  };
  const cases: [string | null, string | null, boolean][] = [
    ["t1", "t2", false], ["t1", null, false], [null, "t1", false], ["t1", "t1", true], [null, null, true],
  ];
  for (const req of [REPORT(), NONE]) {
    for (const [saved, now, ok] of cases) {
      const label = `${req.op} ${saved}→${now}`;
      const env = mkEnv({ state: stateWith(saved), localIdentity: () => idOf(BIND, { teamId: now }) });
      const before = env.raw();
      const r = await executeTurn(env.ctx, req);
      if (ok) dataOf(r);
      else {
        assert.deepEqual([errOf(r).code, errOf(r).message, r.exit], ["DENIED", "このセッションの照合値が合いません", 3], label);
        assert.equal(env.raw(), before, `${label}: 状態を変えない`);
      }
      assert.deepEqual([env.idCalls.length, env.calls.length, env.revokes.length], [0, 0, 0], label);
    }
    for (const saved of ["t1", null]) {
      const env = mkEnv({ state: stateWith(saved), localIdentity: () => "unknown" });
      dataOf(await executeTurn(env.ctx, req));
    }
  }
});

test("turnops-local-identity-order: report・none は、未発行の印 → CONFLICT、本人・所属の不一致 → DENIED、確定済み・免除済み・期限切れ → CONFLICT の順に判定する", async () => {
  const exempted = (): SessionState => {
    const s = stateOf("open");
    return { ...s, turns: { ...s.turns, [TURN]: { ...s.turns[TURN], status: "exempt", emptyReport: false } } };
  };
  const states: [string, () => SessionState, number, string][] = [
    ["確定済み", () => stateOf("closed"), T0 + 10_000, "この印は確定済みです"],
    ["免除済み", exempted, T0 + 10_000, "この印は免除済みです"],
    ["期限切れ", () => stateOf("open"), T0 + EXPIRE_MS, "この印は期限切れです"],
  ];
  const others: [string, Identity][] = [
    ["別の所属", idOf(BIND, { teamId: "t2" })], ["所属なし", idOf(BIND, { teamId: null })], ["別の本人", idOf(BIND, { principal: "user:u2" })],
  ];
  for (const base of [REPORT(), NONE]) {
    for (const [name, state, now, message] of states) {
      for (const [who, local] of others) {
        const env = mkEnv({ state: state(), localIdentity: () => local });
        env.ctx.now = () => now;
        const before = env.raw();
        const r = await executeTurn(env.ctx, base);
        assert.deepEqual([errOf(r).code, r.exit], ["DENIED", 3], `${base.op} ${name} ${who}`);
        assert.equal(env.raw(), before);
        assert.deepEqual([env.calls.length, env.idCalls.length, env.revokes.length], [0, 0, 0]);
      }
      for (const local of [idOf(BIND), "unknown"] as const) {
        const env = mkEnv({ state: state(), localIdentity: () => local });
        env.ctx.now = () => now;
        const r = await executeTurn(env.ctx, base);
        assert.deepEqual([errOf(r).code, errOf(r).message], ["CONFLICT", message], `${base.op} ${name} 同じ本人・不明`);
      }
    }
    const req = { ...base, input: { ...base.input, turn: "ffff0000" } };
    for (const [who, local] of others) {
      const env = mkEnv({ state: stateOf("shownM1"), localIdentity: () => local });
      const r = await executeTurn(env.ctx, req);
      assert.deepEqual([errOf(r).code, errOf(r).message, r.exit], ["CONFLICT", "この印は発行されていません", 5], `${base.op} 未発行 ${who}`);
    }
  }
});

test("turnops-find-unknown-local-team: 本人が分からない find も、取り直しでキャッシュの所属が違えば DENIED で、印を免除しない", async () => {
  for (const [label, local, code, status] of [
    ["別の所属", idOf(BIND, { teamId: "t2" }), "DENIED", "open"],
    ["所属なし", idOf(BIND, { teamId: null }), "DENIED", "open"],
    ["同じ", idOf(BIND), "UNAVAILABLE", "exempt"],
  ] as const) {
    const env = mkEnv({ handler: findOne, identity: async () => "unknown", localIdentity: () => local });
    const r = await executeTurn(env.ctx, FIND());
    assert.equal(errOf(r).code, code, label);
    assert.equal(env.state()!.turns[TURN].status, status, label);
    assert.deepEqual([env.calls.length, env.idCalls.length], [0, 1], `${label}: 本人を確かめる前には断らない`);
  }
});

test("turnops-valid-before-send: 本人を確かめた後・本体を送る直前に stillValid() が false なら、find・read は本体を送らず DENIED。免除も無効化もしない", async () => {
  for (const op of ["find", "read"]) {
    const env = mkEnv({ handler: handlerFor(op), stillValid: () => false });
    const before = env.raw();
    const r = await executeTurn(env.ctx, op === "find" ? FIND() : READ);
    assert.deepEqual([errOf(r).code, errOf(r).report_required, r.exit], ["DENIED", undefined, 3], op);
    assert.deepEqual([env.log, env.raw(), env.revokes], [["identity false", "stillValid"], before, []], op);
  }
});

test("turnops-unknown-format-mixed: セッションが版 1 でも、会話の経路か本人の予約が版 2 なら、どの操作も CONFIG で HTTP 0 回、何も書かない", async () => {
  const files = (env: Env) => [
    ["経路", join(env.paths.routes, `${routeIndex(BIND.agent, "s1")}.json`)],
    ["予約", join(env.paths.principals, `${principalKey(BIND)}.json`)],
  ] as const;
  for (const i of [0, 1]) {
    for (const req of [FIND(), READ, REPORT(), NONE]) {
      const env = mkEnv();
      const [label, file] = files(env)[i];
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, '{"v":2}');
      const before = env.raw();
      const e = errOf(await executeTurn(env.ctx, req));
      assert.equal(e.code, "CONFIG", `${label} ${req.op}`);
      assert.match(e.message, /新しい版の形式/, `${label} ${req.op}`);
      assert.deepEqual([env.calls, env.idCalls], [[], []], `${label} ${req.op}: 本人の確認もしない`);
      assert.deepEqual([env.raw(), readFileSync(file, "utf8")], [before, '{"v":2}'], `${label} ${req.op}`);
    }
  }
  // 検索の間に経路が版 2 になった: 結果を当てない
  let before = "";
  const env: Env = mkEnv({
    handler: () => {
      const file = files(env)[0][1];
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, '{"v":2}');
      before = env.raw();
      return json({ scene: [M1], extra: [] });
    },
  });
  assert.equal(errOf(await executeTurn(env.ctx, FIND())).code, "CONFIG");
  assert.equal(env.raw(), before);
});

test("turnops-unknown-format: 版が 2 のセッションはどの操作も CONFIG で、通信の前は HTTP 0 回、通信の後の取り直しでも書かない", async () => {
  const newer = (env: Env) => JSON.stringify({ ...stateOf("open"), v: 2 }) + "\n";
  const put = (env: Env, text: string) => writeFileSync(join(env.paths.sessions, `${SREF}.json`), text);
  for (const req of [FIND(), READ, REPORT(), NONE]) {
    const env = mkEnv();
    const text = newer(env);
    put(env, text);
    const e = errOf(await executeTurn(env.ctx, req));
    assert.equal(e.code, "CONFIG", req.op);
    assert.match(e.message, /新しい版の形式/, req.op);
    assert.deepEqual(env.calls, [], req.op);
    assert.equal(env.raw(), text, req.op);
    assert.equal(existsSync(env.paths.quarantine), false, req.op);
  }
  // 検索の間に新しい版が書き換えた
  let text = "";
  const env: Env = mkEnv({ handler: () => { text = newer(env); put(env, text); return json({ scene: [M1], extra: [] }); } });
  assert.equal(errOf(await executeTurn(env.ctx, FIND())).code, "CONFIG");
  assert.equal(env.raw(), text);
  assert.equal(existsSync(env.paths.quarantine), false);
});

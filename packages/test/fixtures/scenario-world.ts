// turns.json のシナリオを再生する試験用の世界（verification.md「イベント列の読み方」）。
// 時計・find の結果・/context・本人・状態表示・鍵の保持者・送信の受け手だけを差し替え、状態と排他は一時ディレクトリの
// 本物（store.ts・lock.ts）を使う。イベントは handleDetailed、find・report・none は executeTurn と commitShown に渡す。
// 巡回と送信は本物の drainUsage に、本人・保留印・通信だけを偽にした DrainPorts を渡して流す（受け手は受理を数える）。
// 手順・期待値のキーは下の一覧だけを解釈し、知らないキー・値が来たら例外にする（黙って読み飛ばさない）。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "../../client/src/client";
import { drainUsage, type DrainContext, type DrainPorts, type HoldSet } from "../../runtime/src/turn/drain";
import {
  handleDetailed, recordGuidanceShown, type ContextResult, type HandleContext, type HandlePorts, type IssueFaults,
} from "../../runtime/src/turn/handle";
import { recordBoundary, type BoundaryKind } from "../../runtime/src/turn/boundary";
import { installSqliteWarningFilter, type LockDiag } from "../../runtime/src/turn/lock";
import type {
  Capabilities, EnqueuedTurn, EventBody, EventV1, Guidance, SessionBinding, SessionState, TurnRecord,
} from "../../runtime/src/turn/model";
import { principalKey, routeIndex, sessionRef } from "../../runtime/src/turn/ids";
import { lockFile, readSession, statePaths, type StatePaths } from "../../runtime/src/turn/store";
import { commitShown, executeTurn, type Identity, type TurnContext, type TurnResult } from "../../runtime/src/turn/turnops";
import { buildUsageRequests, type UsageTurnBody } from "../../runtime/src/turn/usage";
import type { V1Response } from "../../runtime/src/types";
import { UsageReportModel, validate } from "../../../memory-service/src/core/validate";

/** 試験時計の初期値（usage-batch の案内時刻）。時計は advanceHours だけで進める。 */
export const T0 = Date.parse("2026-12-14T00:00:00Z");
export const URL_ = "http://stub.test";
export const BIND: SessionBinding = {
  url: URL_, keyFingerprint: "none", originHash: "o1", agent: "claude-code", projectId: "demo", principal: "user:u1", teamId: null,
};
export const ALL_CAPS: Capabilities = {
  sessionStart: true, userMessage: true, toolEvents: true, transcript: true, turnEnd: true, turnCommands: true,
  blockCompletion: true, contextInjection: true,
};
/** 照合値と同じ本人（ターン付き操作の本人の確認の差し替え口が返す値）。 */
const SAME_ID: Identity = { principal: BIND.principal, userId: "u1", teamId: BIND.teamId, sharedAdmin: false };
const TEXT = "設定の優先順を見直したい";
const QUERY = "設定の優先順を見直す";
/** 手順に turn が無いのに乱数が要るときの値。これで印が出れば試験を落とす。 */
const UNDECLARED = "0f0f0f0f";

export type Step = Record<string, unknown>;
export type Scenario = { name: string; steps: Step[]; expect: Record<string, unknown>; capabilities?: Partial<Capabilities> };

/** 手順の種類ごとに許すキー（verification.md「イベント列の読み方」）。 */
const STEP_KEYS: Record<string, readonly string[]> = {
  "event:user_message": ["turn", "origin", "text", "mask", "identity", "context", "reachable", "compatGet", "statusCli", "issueWrite"],
  "event:turn_ended": ["turnCommands", "lockTimeout"],
  "event:session_started": ["reason"],
  "op:find": ["turn", "scene", "extra", "error", "lockTimeout"],
  "op:report": ["turn", "use", "skip", "unread"],
  "op:none": ["turn"],
  advanceHours: [],
  flush: ["expectReceived"],
  rollback: [], drain: [], send: [],
  lockOwner: [],
  skipUsage: [],
};
/** 期待値のキー。states は replay-find-locked-chain で足した手順ごとの状態（verification.md）。 */
export const EXPECT_KEYS = new Set([
  "blocks", "status", "turn", "items", "matched", "reportRequired", "send", "received", "lastFind", "lastError", "findCalls",
  "contextCalls", "statusCalls", "latest", "mode", "todoIds", "reviewCount", "reviewIds", "seen", "injected", "identityCached",
  "lockTimeouts", "queue", "expired", "usageBody", "states",
]);

/** 手順の種類（event:<kind>・op:<op>・単独のキー）を返す。種類が 1 つに決まらなければ例外。 */
export function stepKind(step: Step): string {
  const kinds: string[] = [];
  if ("event" in step) kinds.push(`event:${String(step.event)}`);
  if ("op" in step) kinds.push(`op:${String(step.op)}`);
  for (const k of ["advanceHours", "flush", "rollback", "drain", "send", "lockOwner", "skipUsage"]) if (k in step) kinds.push(k);
  if (kinds.length !== 1 || !(kinds[0] in STEP_KEYS)) throw new Error(`解釈できない手順: ${JSON.stringify(step)}`);
  const head = kinds[0].includes(":") ? kinds[0].split(":")[0] : kinds[0];
  const allowed = new Set([head, ...STEP_KEYS[kinds[0]]]);
  for (const k of Object.keys(step)) if (!allowed.has(k)) throw new Error(`解釈できないキー ${k}: ${JSON.stringify(step)}`);
  return kinds[0];
}

const fail = (what: string, v: unknown): never => { throw new Error(`解釈できない値 ${what}: ${JSON.stringify(v)}`); };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let sqliteMod: Promise<typeof import("node:sqlite")> | undefined;
function sqlite(): Promise<typeof import("node:sqlite")> {
  installSqliteWarningFilter();
  sqliteMod ??= import("node:sqlite");
  return sqliteMod;
}

/** 同じプロセスの別の接続で鍵を持つ（その手順だけの排他の時間切れ）。返す関数で放す。 */
export async function holdHere(file: string): Promise<() => void> {
  const { DatabaseSync } = await sqlite();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=0");
  db.exec("BEGIN IMMEDIATE");
  return () => { db.exec("ROLLBACK"); db.close(); };
}

/** 別の接続で鍵を取れるかを 1 回だけ試す。 */
export async function canTake(file: string): Promise<boolean> {
  const { DatabaseSync } = await sqlite();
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

// ---- 別プロセス（鍵の保持者・試験の子） ----

const children = new Set<ChildProcess>();
/** 起動した子が残っていないか（試験の終わりに確かめる）。残っていれば止めて回収し、false を返す。 */
export async function reapChildren(): Promise<boolean> {
  let clean = true;
  for (const c of children) {
    if (c.exitCode === null && c.signalCode === null) {
      clean = false;
      const done = new Promise((r) => c.once("exit", r));
      c.kill("SIGKILL");
      await done;
    }
  }
  children.clear();
  return clean;
}

export type Child = { pid: number; lines: string[]; waitLine(re: RegExp, ms?: number): Promise<string>; kill(): Promise<void>; exited(): Promise<number | null> };
/** 子を起動し、標準出力の行を集める。kill は SIGKILL して exit を待つ。 */
export function startChild(args: string[], env: NodeJS.ProcessEnv = process.env): Child {
  const c = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  children.add(c);
  const lines: string[] = [];
  let buf = "";
  let err = "";
  const waiters: (() => void)[] = [];
  c.stdout!.on("data", (b) => {
    buf += b;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); }
    for (const w of waiters.splice(0)) w();
  });
  c.stderr!.on("data", (b) => { err += b; });
  const exit = new Promise<number | null>((r) => c.once("exit", (code) => { for (const w of waiters.splice(0)) w(); r(code); }));
  return {
    pid: c.pid!, lines,
    async waitLine(re, ms = 5000) {
      const end = Date.now() + ms;
      for (;;) {
        const hit = lines.find((l) => re.test(l));
        if (hit !== undefined) return hit;
        if (c.exitCode !== null || c.signalCode !== null) throw new Error(`子が終わった（${re}）: ${lines.join("|")} ${err}`);
        if (Date.now() > end) throw new Error(`子の行を待てなかった（${re}）: ${lines.join("|")} ${err}`);
        await Promise.race([new Promise<void>((r) => waiters.push(r)), sleep(20)]);
      }
    },
    async kill() {
      if (c.exitCode !== null || c.signalCode !== null) return;
      const done = new Promise<void>((r) => c.once("exit", () => r()));
      c.kill("SIGKILL");
      await done;
    },
    exited: () => exit,
  };
}

const HOLDER = fileURLToPath(new URL("../test/fixtures/lock-holder.mjs", import.meta.url));

// ---- 1 つのセッションの handle の文脈 ----

export type SessionIds = { sessionId: string; ref: string; pk: string; route: string };
export function idsOf(sessionId: string): SessionIds {
  return {
    sessionId,
    ref: sessionRef({ url: BIND.url, principal: BIND.principal, projectId: "demo", agent: "claude-code", sessionId }),
    pk: principalKey(BIND),
    route: routeIndex("claude-code", sessionId),
  };
}

export type CtxOpts = {
  caps?: Partial<Capabilities>; now?: () => number; skipUsage?: boolean; maxWaitMs?: number; diag?: LockDiag; issueWrite?: IssueFaults;
  promptGen?: string | null;
};
/** 試験の起点の実体パス（合成した値）。 */
const ORIGIN = "/synthetic/origin";
/** 試験の無効化の世代と組の識別子（合成した値）。 */
const GEN = "g1";
const COMBO = "c1";
/** handle の文脈を作る。呼び出しの期限は今から 60 秒、鍵の時計は実時間。 */
export function handleContext(paths: StatePaths, ids: SessionIds, o: CtxOpts = {}): HandleContext {
  const capabilities = { ...ALL_CAPS, ...o.caps };
  return {
    paths, capabilities, mode: "index", routeIndex: ids.route,
    session: { ref: ids.ref, principalKey: ids.pk, httpSessionId: ids.sessionId, projectId: "demo" }, origin: ORIGIN,
    // 起点・無効化の世代は固定の合成値。組はターン付きの案内を出す手順（turnCommands が true）だけ値を持つ（決めること 8）
    originHash: BIND.originHash, gen: { start: GEN, now: () => GEN }, stillValid: () => true, combo: capabilities.turnCommands ? COMBO : null,
    skipUsage: o.skipUsage ?? false, promptGen: o.promptGen ?? null, now: o.now ?? (() => T0), deadline: Date.now() + 60_000,
    lock: { now: Date.now, sleep, pollMs: 2 }, maxWaitMs: o.maxWaitMs ?? 2000, diag: o.diag ?? (() => {}),
    ...(o.issueWrite ? { issueWrite: o.issueWrite } : {}),
  };
}

/**
 * Claude の入口（runHook）の役: 人の発言と startup・clear・compact で発言の世代を記録し、その値を持つ文脈を返す。
 * ほかのイベントでは文脈を変えない。Stop で止まる条件（今の世代の印）を満たすには、発言の前にこれを通す。
 */
export function withBoundary(ctx: HandleContext, body: EventBody, now = T0): HandleContext {
  const kind: BoundaryKind | null = body.kind === "user_message" ? (body.origin === "human" ? "user_message" : null)
    // 知らない理由（"restart" など）は handle が何もしないので、ここでも世代を進めない
    : body.kind === "session_started" && (body.reason === "startup" || body.reason === "clear" || body.reason === "compact")
      ? body.reason : null;
  if (kind === null) return ctx;
  const rec = recordBoundary(ctx.paths, ctx.routeIndex, ctx.originHash, kind, now);
  return { ...ctx, promptGen: rec?.promptGen ?? null, recordedResetGen: rec?.resetGen ?? null };
}

/** 固定の ports（本人は BIND、/context は空の成功、マスクはそのまま）。乱数は列の先頭から順に、最後の値を繰り返す。 */
export function simplePorts(random: string[]): HandlePorts {
  const seq = [...random];
  return {
    binding: async () => ({ ...BIND }),
    context: async () => ({ kind: "ok", todos: [], reviewIds: [], memories: [] }),
    mask: async (t) => t,
    random8: () => (seq.length > 1 ? seq.shift()! : seq[0]),
  };
}

export function event(sessionId: string, body: EventBody, at = T0): EventV1 {
  return { v: 1, agent: "claude-code", sessionId, projectId: "demo", occurredAt: new Date(at).toISOString(), body };
}
export const humanBody = (text = TEXT): EventBody => ({ kind: "user_message", text, origin: "human" });
export const stopBody = (stopHookActive = false): EventBody => ({ kind: "turn_ended", stopHookActive });

/** 状態のディレクトリ（セッション・経路・予約）の中身をまとめて読む（状態の全体の比較用）。 */
export function rawState(paths: StatePaths): Record<string, string> {
  const out: Record<string, string> = {};
  for (const dir of [paths.sessions, paths.routes, paths.principals]) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).sort()) out[join(dir, f)] = readFileSync(join(dir, f), "utf8");
  }
  return out;
}

// ---- 送信の受け手 ----

/** 偽の受け手。POST の本文をすべて残し、session_id と turn の組で重複を除いて受理を数える。 */
export class Receiver {
  posts: { turns: UsageTurnBody[] }[] = [];
  private accepted = new Set<string>();
  receive(body: { turns: UsageTurnBody[] }): string[] {
    const v = validate(UsageReportModel, body);
    if (!v.ok) throw new Error(`受け手の検証に通らない本文: ${JSON.stringify(v)}`);
    this.posts.push(body);
    const keys = body.turns.map((t) => `${t.session_id}\u0000${t.turn}`);
    for (const k of keys) this.accepted.add(k);
    return keys;
  }
  get received(): number { return this.accepted.size; }
}

// ---- 世界 ----

export type Observed = {
  blocks: string[];
  reportRequired: (boolean | null)[];
  lastFind: unknown;
  lastError: { response: V1Response; exit: number } | null;
  findCalls: number;
  contextCalls: number;
  statusCalls: number;
  lastMode: string | null;
  lastGuidance: Guidance | null;
  identityCached: boolean | null;
  lockTimeouts: number;
  /** 確定して送信待ちに入った印（handle と巡回）。同じ印が 2 回入れば二重の確定 */
  finalized: string[];
  /** 手順ごとの状態の射影と生の中身（states の比較用） */
  trace: { projection: Projection; raw: Record<string, string>; state: SessionState | null }[];
};
export type Projection = { latest: string | null; turns: Record<string, { status: string; blocked: boolean }>; queued: number };

export function project(s: SessionState | null): Projection {
  const turns: Projection["turns"] = {};
  let queued = 0;
  for (const t of Object.values(s?.turns ?? {})) {
    turns[t.turn] = { status: t.status, blocked: t.blocked };
    if (t.send === "queued") queued++;
  }
  return { latest: s?.latest ?? null, turns, queued };
}

/** シナリオ 1 件の世界。一時ディレクトリを ISAC_GLOBAL_DIR に見立てて、セッション s1 の手順を流す。 */
export class World {
  readonly paths: StatePaths;
  readonly ids = idsOf("s1");
  readonly receiver = new Receiver();
  private clock = T0;
  private skipUsage = false;
  /** flush と send が通った drainUsage の回数 */
  drains = 0;
  expired = 0;
  private legacy = false;
  private holder: Child | null = null;
  private lastTurn: string | null = null;
  private stoppedSinceHuman = false;
  private identityValid = true;
  readonly obs: Observed = {
    blocks: [], reportRequired: [], lastFind: undefined, lastError: null, findCalls: 0, contextCalls: 0, statusCalls: 0,
    lastMode: null, lastGuidance: null, identityCached: null, lockTimeouts: 0, finalized: [], trace: [],
  };

  constructor(readonly dir: string, readonly caps: Partial<Capabilities> = {}) {
    this.paths = statePaths(dir);
  }

  private diag: LockDiag = (d) => { if (d.reason === "LOCK_TIMEOUT") this.obs.lockTimeouts++; };
  private get sessionLock(): string { return lockFile(this.paths, "session", this.ids.ref); }
  state(): SessionState | null {
    const r = readSession(this.paths, this.ids.ref);
    return r.kind === "ok" ? r.value : null;
  }

  /** シナリオの手順を順に流す。各手順の後の状態を trace に残す。 */
  async run(steps: Step[]): Promise<void> {
    try {
      for (const step of steps) {
        await this.step(step);
        const s = this.state();
        this.obs.trace.push({ projection: project(s), raw: rawState(this.paths), state: s });
      }
    } finally {
      await this.holder?.kill();
      this.holder = null;
    }
  }

  private async step(step: Step): Promise<void> {
    const kind = stepKind(step);
    switch (kind) {
      case "event:user_message": return this.userMessage(step);
      case "event:turn_ended": return this.turnEnded(step);
      case "event:session_started": return this.sessionStarted(step);
      case "op:find": case "op:report": case "op:none": return this.op(kind.slice(3) as "find" | "report" | "none", step);
      case "advanceHours":
        if (typeof step.advanceHours !== "number" || step.advanceHours < 0) fail("advanceHours", step.advanceHours);
        this.clock += (step.advanceHours as number) * 3_600_000;
        return;
      case "rollback":
        if (step.rollback !== "legacy") fail("rollback", step.rollback);
        this.legacy = true;
        return;
      case "drain":
        if (!this.legacy || step.drain !== "legacy") fail("drain", step.drain);
        return this.drain(true);
      case "flush": return this.flush(step);
      case "send": {
        if (step.send !== "accepted" && step.send !== "timeout-after-accept") fail("send", step.send);
        await this.drain(step.send === "accepted");
        return;
      }
      case "lockOwner": return this.lockOwner(step.lockOwner);
      case "skipUsage":
        if (typeof step.skipUsage !== "boolean") fail("skipUsage", step.skipUsage);
        this.skipUsage = step.skipUsage as boolean;
        return;
    }
  }

  private ctx(o: CtxOpts = {}): HandleContext {
    return handleContext(this.paths, this.ids, {
      caps: { ...this.caps, ...o.caps }, now: () => this.clock, skipUsage: this.skipUsage, diag: this.diag,
      maxWaitMs: o.maxWaitMs ?? (this.holder ? 50 : 2000), issueWrite: o.issueWrite,
    });
  }

  private async send(body: EventBody, o: CtxOpts = {}) {
    const ctx = withBoundary(this.ctx(o), body, this.clock);
    const r = await handleDetailed(ctx, this.handlePorts ?? simplePorts([UNDECLARED]), event(this.ids.sessionId, body, this.clock));
    // IF-02 の Effect: 送信待ちに入った印があれば "usage" だけ
    const want = r.queued.length > 0 ? ["usage"] : [];
    if (JSON.stringify(r.effect.enqueue) !== JSON.stringify(want)) throw new Error(`${body.kind}: Effect.enqueue が queued と合わない`);
    this.noteQueued(r.queued);
    // index の案内は出力できたとみなして記録する（Adapter の afterWrite の役）
    if (r.issued && !(await recordGuidanceShown(ctx, r.issued))) throw new Error(`${body.kind}: 案内の記録に失敗した`);
    if (r.effect.block) this.obs.blocks.push(r.effect.block.reason);
    return r.effect;
  }
  private handlePorts: HandlePorts | null = null;

  private noteQueued(q: EnqueuedTurn[]): void {
    for (const e of q) this.obs.finalized.push(`${e.sessionRef}:${e.turn}`);
  }

  private contextResult(step: Step): ContextResult {
    const c = step.context;
    if (c === undefined || c === 200) return { kind: "ok", todos: [], reviewIds: [], memories: [] };
    if (c === "review") {
      return {
        kind: "ok",
        todos: [{ id: "t1", content: "設定の優先順位の試験を足す", review_flag: null }],
        // project_decisions と project_recent に同じ要確認 m1
        reviewIds: ["m1", "m1"],
        memories: [
          { id: "m1", content: "設定は端末の設定から決める", headline: "設定の決め方", review_flag: "needs_review" },
          { id: "m2", content: "鍵は端末の設定から読む", headline: "鍵の読み方", review_flag: null },
        ],
      };
    }
    if (c === "timeout") {
      if (typeof step.reachable !== "boolean") fail("reachable", step.reachable);
      return { kind: "timeout", reachable: step.reachable as boolean };
    }
    if (typeof c === "number" && Number.isInteger(c) && c >= 300) return { kind: "http", status: c };
    return fail("context", c);
  }

  private async userMessage(step: Step): Promise<void> {
    const origin = step.origin ?? "human";
    if (origin !== "human" && origin !== "notification") fail("origin", origin);
    if (step.text !== undefined && typeof step.text !== "string") fail("text", step.text);
    const text = (step.text as string | undefined) ?? TEXT;
    if (step.mask !== undefined && step.mask !== "error") fail("mask", step.mask);
    if (step.identity !== undefined && step.identity !== "unknown") fail("identity", step.identity);
    if (step.issueWrite !== undefined && step.issueWrite !== "error") fail("issueWrite", step.issueWrite);
    if (step.compatGet !== undefined && step.compatGet !== 200) fail("compatGet", step.compatGet);
    if (step.reachable !== undefined && step.context !== "timeout") fail("reachable", step.reachable);
    const declared = step.turn as string | undefined;
    if (declared !== undefined && (typeof declared !== "string" || !/^[0-9a-f]{8}$/.test(declared))) fail("turn", declared);
    const ctxResult = this.contextResult(step);
    // Adapter の変換: 人の「isac status」だけを状態表示にする（接頭辞・複数行・引数付きは通常の発言）
    const statusRequested = origin === "human" && text.trim() === "isac status";
    const sc = step.statusCli;
    if (sc !== undefined && sc !== "absent" && sc !== "source-missing" && typeof sc !== "number") fail("statusCli", sc);

    const ports: HandlePorts = {
      binding: async () => {
        if (step.identity === "unknown") return "unknown";
        // 本人情報のキャッシュが無ければ /me で取り直す（Adapter の役。ここでは成功する）
        this.identityValid = true;
        return { ...BIND };
      },
      context: async () => {
        this.obs.contextCalls++;
        // 401 / 403 は本人情報のキャッシュを捨てる（Adapter の役）
        if (ctxResult.kind === "http" && (ctxResult.status === 401 || ctxResult.status === 403)) this.identityValid = false;
        return ctxResult;
      },
      mask: async (t) => {
        if (step.mask === "error") throw new Error("mask");
        return t;
      },
      random8: () => declared ?? UNDECLARED,
    };
    if (step.compatGet === 200) {
      ports.compatGet = async () => { this.obs.contextCalls++; return { kind: "ok", todos: [], reviewIds: [], memories: [] }; };
    } else {
      // 互換 GET は想定しない。呼ばれたら回数に出る
      ports.compatGet = async () => { this.obs.contextCalls++; return { kind: "http", status: 500 }; };
    }
    if (sc !== "absent") {
      ports.showStatus = async () => {
        this.obs.statusCalls++;
        if (sc === "source-missing") return { ok: false, authFailed: false, outcome: "source-missing" };
        if (typeof sc === "number") {
          if (sc === 401 || sc === 403) { this.identityValid = false; return { ok: false, authFailed: true, outcome: "auth" }; }
          const ok = sc >= 200 && sc < 300;
          return { ok, authFailed: false, outcome: ok ? "ok" : "failed" };
        }
        return { ok: true, authFailed: false, outcome: "ok" };
      };
    }
    this.handlePorts = ports;
    const body: EventBody = statusRequested
      ? { kind: "user_message", text, origin: "human", statusRequested: true }
      : { kind: "user_message", text, origin: origin as "human" | "notification" };
    const effect = await this.send(body, step.issueWrite === "error" ? { issueWrite: { failWrite: true } } : {});
    this.handlePorts = null;
    if (origin === "human") this.stoppedSinceHuman = false;
    const g = effect.guidance ?? null;
    this.obs.lastMode = g?.mode ?? null;
    this.obs.lastGuidance = g;
    this.obs.identityCached = this.identityValid;
    if (g?.mode === "index") {
      if (declared === undefined || g.turn !== declared) throw new Error(`手順に無い印を案内した: ${JSON.stringify(g)}`);
    }
    if (declared !== undefined) this.lastTurn = declared;
  }

  private async turnEnded(step: Step): Promise<void> {
    if (step.turnCommands !== undefined && step.turnCommands !== false) fail("turnCommands", step.turnCommands);
    if (step.lockTimeout !== undefined && step.lockTimeout !== "before") fail("lockTimeout", step.lockTimeout);
    const caps = step.turnCommands === false ? { turnCommands: false } : {};
    // 同じ発言での 2 回目以降の Stop は再入（stopHookActive）
    const body = stopBody(this.stoppedSinceHuman);
    this.stoppedSinceHuman = true;
    this.handlePorts = { ...simplePorts([UNDECLARED]), binding: async () => { this.identityValid = true; return { ...BIND }; } };
    let release: (() => void) | null = null;
    if (step.lockTimeout === "before" && !this.holder) release = await holdHere(this.sessionLock);
    try {
      await this.send(body, { caps, maxWaitMs: step.lockTimeout ? 50 : undefined });
    } finally {
      release?.();
      this.handlePorts = null;
    }
  }

  private async sessionStarted(step: Step): Promise<void> {
    const reason = step.reason;
    if (reason !== "startup" && reason !== "clear" && reason !== "compact" && reason !== "resume") fail("reason", reason);
    await this.send({ kind: "session_started", reason: reason as "startup" });
  }

  private turnCtx(handler: (url: string, init: RequestInit) => Promise<Response>, maxWaitMs: number): TurnContext {
    const fetchFn = (async (url: unknown, init: RequestInit) => handler(String(url).replace(URL_, ""), init)) as typeof fetch;
    const client = createClient({ baseUrl: URL_, apiKey: null, fetch: fetchFn, deadline: Date.now() + 10_000, now: Date.now, actor: "agent:claude-code" });
    return {
      projectId: "demo", projectSource: "local", client, agent: "claude-code", writable: true, mask: async (t) => t,
      sessionRef: this.ids.ref, httpSessionId: this.ids.sessionId, paths: this.paths,
      binding: () => ({ ...BIND }),
      // 3B の再生は本人が変わらない世界。新しいキャッシュの本人を返し、HTTP を足さない
      identity: async () => SAME_ID, localIdentity: () => SAME_ID, stillValid: () => true, revoke: async () => {},
      lock: { now: Date.now, sleep, pollMs: 2 }, maxWaitMs, deadline: Date.now() + 60_000, now: () => this.clock, diag: this.diag,
    };
  }

  private hit(id: unknown, inScene: boolean) {
    if (typeof id !== "string") fail("id", id);
    return { id, headline: `見出し ${id as string}`, review_flag: null, scenes: inScene ? ["design"] : ["build"] };
  }

  private async op(op: "find" | "report" | "none", step: Step): Promise<void> {
    const turn = (step.turn as string | undefined) ?? this.lastTurn;
    if (turn === null) throw new Error(`印の無い操作: ${JSON.stringify(step)}`);
    let req: unknown;
    if (op === "find") req = { v: 1, op: "find", input: { scenes: ["design"], query: QUERY, turn } };
    else if (op === "report") {
      for (const k of ["use", "skip"]) if (!Array.isArray(step[k])) fail(k, step[k]);
      if (step.unread !== "rest" && !Array.isArray(step.unread)) fail("unread", step.unread);
      req = { v: 1, op: "report", input: { turn, use: step.use, skip: step.skip, unread: step.unread } };
    } else req = { v: 1, op: "none", input: { turn } };
    if (step.lockTimeout !== undefined && step.lockTimeout !== "before" && step.lockTimeout !== "after") fail("lockTimeout", step.lockTimeout);
    if (step.error !== undefined && step.error !== "UNAVAILABLE") fail("error", step.error);

    const holds: (() => void)[] = [];
    const handler = async (url: string): Promise<Response> => {
      if (!url.endsWith("/find")) throw new Error(`想定しない通信: ${url}`);
      this.obs.findCalls++;
      // 成功応答・失敗応答の後の取り直しで時間切れにする
      if (step.lockTimeout === "after") holds.push(await holdHere(this.sessionLock));
      if (step.error === "UNAVAILABLE") return json({ error: "unavailable" }, 503);
      if (!Array.isArray(step.scene) || !Array.isArray(step.extra)) throw new Error(`find の結果が手順に無い: ${JSON.stringify(step)}`);
      return json({ scene: step.scene.map((id) => this.hit(id, true)), extra: step.extra.map((id) => this.hit(id, false)) });
    };
    const ctx = this.turnCtx(handler, step.lockTimeout ? 50 : this.holder ? 50 : 2000);
    if (step.lockTimeout === "before" && !this.holder) holds.push(await holdHere(this.sessionLock));
    let r: TurnResult;
    try {
      r = await executeTurn(ctx, req);
    } finally {
      for (const h of holds.splice(0)) h();
    }
    // 出力に成功したとみなして seen に足す（CLI が標準出力に書けた後の通知）
    if (r.shown) await commitShown(ctx, r.shown);
    const res = r.response;
    if (op === "find" || op === "none") {
      const rr = res.ok ? (res.data as { report_required?: boolean }).report_required : (res.error as { report_required?: boolean }).report_required;
      this.obs.reportRequired.push(rr ?? null);
    }
    if (res.ok && op === "find") this.obs.lastFind = res.data;
    if (!res.ok) this.obs.lastError = { response: res, exit: r.exit };
  }

  private async lockOwner(v: unknown): Promise<void> {
    if (v === "hold") {
      if (this.holder) throw new Error("保持者が既にいる");
      mkdirSync(this.paths.locks, { recursive: true, mode: 0o700 });
      const h = startChild([HOLDER, this.sessionLock]);
      await h.waitLine(/^locked$/);
      this.holder = h;
      return;
    }
    if (v === "kill") {
      if (!this.holder) throw new Error("保持者がいない");
      await this.holder.kill();
      this.holder = null;
      return;
    }
    fail("lockOwner", v);
  }

  private sessionRefs(): string[] {
    return existsSync(this.paths.sessions)
      ? readdirSync(this.paths.sessions).filter((f) => /^[0-9a-f]{64}\.json$/.test(f)).map((f) => f.slice(0, 64)) : [];
  }

  private sessions(): [string, SessionState][] {
    return this.sessionRefs().flatMap((ref): [string, SessionState][] => {
      const r = readSession(this.paths, ref);
      return r.kind === "ok" ? [[ref, r.value]] : [];
    });
  }

  /** 本人・無効化の世代・保留印は変わらない世界の送り口。ack が false なら、受け手が受理した後に応答を失う。 */
  private ports(ack: boolean): DrainPorts {
    const holds: HoldSet = { names: new Set(), keep: () => {}, release: () => {} };
    return {
      url: URL_, originGen: () => GEN, targetGen: () => GEN, identity: async () => SAME_ID, offline: () => false,
      configUnchanged: () => true, originMatches: () => true, targetMatches: () => true, hold: async () => holds,
      send: async (body) => {
        this.receiver.receive(body);
        if (!ack) return { kind: "stop" };
        return { kind: "ok", results: body.turns.map((t) => ({ turn: t.turn, session_id: t.session_id, result: "accepted" as const })) };
      },
    };
  }

  /** 本物の巡回・予約の掃除・送信を 1 回流し、この回で新しく確定して送信待ちに入った印を残す。 */
  private async drain(ack: boolean): Promise<void> {
    const before = new Map(this.sessions());
    const ctx: DrainContext = {
      paths: this.paths, now: () => this.clock, lock: { now: Date.now, sleep, pollMs: 2 }, deadline: Date.now() + 60_000,
      // 巡回が鍵を取れずに飛ばした回数だけを数える（予約の掃除と反映の待ちは数えない）
      diag: (d) => { if (d.op === "sweep") this.diag(d); }, skipUsage: this.skipUsage,
    };
    this.drains++;
    const result = await drainUsage(ctx, this.ports(ack));
    this.expired += result.expired;
    const queued: EnqueuedTurn[] = [];
    for (const [ref, next] of this.sessions()) {
      for (const t of Object.values(next.turns)) {
        const prev = before.get(ref)?.turns[t.turn];
        if (t.finalizedAt !== null && t.send !== "skip" && (!prev || prev.finalizedAt === null)) queued.push({ sessionRef: ref, turn: t.turn });
      }
    }
    this.noteQueued(queued);
  }

  private async flush(step: Step): Promise<void> {
    await this.drain(true);
    if ("expectReceived" in step) {
      if (this.receiver.received !== step.expectReceived) {
        throw new Error(`flush の時点の受理数 ${this.receiver.received} が ${JSON.stringify(step.expectReceived)} と違う`);
      }
    }
  }

  /** 試験の終わりに残った送信待ちと未確定の印の数。 */
  queue(): number {
    const s = this.state();
    return Object.values(s?.turns ?? {}).filter((t) => t.status === "open" || t.send === "queued").length;
  }

  /** 印 1 件の、送るときの本文（送信待ちに入っていなければ null）。 */
  usageOf(t: TurnRecord): UsageTurnBody | null {
    const s = this.state()!;
    // 送った後（sent・rejected）の印も、送ったときと同じ本文で比べる
    const send = t.send === "sent" || t.send === "rejected" ? "queued" as const : t.send;
    const r = buildUsageRequests([{ target: "t", state: s, turn: { ...t, send } }]);
    return r.length === 1 ? r[0].body.turns[0] : null;
  }
}

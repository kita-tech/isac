import { statusDist } from "./status-dist";
import { TEST_TRIAL_SELECTION } from "./trial-fixture";
import { createHookIo } from "../../adapters/claude/src/io";
// legacy の基準データとの再生比較の世界（Phase 3C Task 14）。tests/replay/scenarios/*.json を対応表（replay-v1-adapt.ts）で補い、
// Hook のイベントは runHook（要約の登録は、コピーした on-auto-summary.sh と偽のワーカーを同じ順で起こす）、legacy の
// isac-memory-report・isac-curl の read はターン付きの操作（runTurnCli）、送信の手順（send）は送信役（runDrain）で流す。
// 本物のサービスには接続しない（台本のスタブ規則を返す偽の fetch。接続先が違えば接続の失敗）。一時の HOME と ISAC_GLOBAL_DIR だけを使う。
// 台本の手順・キー・指示・ファイル操作・環境変数は、下の一覧にあるものだけを解釈し、知らないものは例外にする（黙って読み飛ばさない）。
//
// 比べ方（expectations.json の class ごと。tests/replay/golden/*.direct.json の記号に合わせて v1 の印・参照を記号にする）:
//   exact    記号に置き換えた後の完全一致（spawns は起動の種類に置き換えた列）
//   semantic 項目ごとの射影の一致（stdoutProj・httpProj・stateProj・spawns の種類と数）
//   intended legacy との一致は求めず、V1_EXPECT の v1 側の期待値で検査する
import { spawn, type ChildProcess } from "node:child_process";
import {
  accessSync, chmodSync, constants as fsc, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { nodeOriginFs } from "../../adapters/claude/src/config";
import { appendUsageLog, runDrain } from "../../adapters/claude/src/drain";
import { nodeConfigFs, runHook, type HookIo } from "../../adapters/claude/src/hook";
import type { ClaudeHookName } from "../../adapters/claude/src/input";
import { lockSupportFile } from "../../adapters/claude/src/probe";
import { RENDER } from "../../adapters/claude/src/render";
import { backgroundCommand } from "../../adapters/claude/src/spawn";
import { capabilitiesFor, optInFromEnv } from "../../adapters/claude/src/trial";
import { runStatusChild } from "../../adapters/claude/src/status";
import { runTurnCli } from "../../cli/src/turn";
import { GUIDANCE_TEXT, handleDetailed } from "../../runtime/src/turn/handle";
import { routeIndex } from "../../runtime/src/turn/ids";
import type { RouteState, SessionState, TurnRecord } from "../../runtime/src/turn/model";
import { lockFile, statePaths, type StatePaths } from "../../runtime/src/turn/store";
import { COMBO, adaptScenario, type AdaptRow } from "./replay-v1-adapt";
import { createSummaryShell } from "./summary-shell";

// ---- 型と読み込み ----

export type Field = "stdout" | "http" | "state" | "spawns" | "exit";
export const FIELDS: readonly Field[] = ["stdout", "http", "state", "spawns", "exit"];
export type Cls = "exact" | "semantic" | "intended";
export type ExpRow = { id: string; scenario: string; step: string; field: Field | "*"; class: Cls; reason: string };
export type HttpRec = { method: string; path: string; query: Record<string, string>; body: unknown; status: number };
/** v1 の要求の記録（応答の本文と、期限で中断されたか）。 */
export type StubRec = HttpRec & { response: unknown; aborted: boolean };
export type GoldenStep = {
  step_id: string; kind: string; name: string; exit: number; stdout: string; stderr: string; http: HttpRec[]; spawns: string[][];
  state: Record<string, string>; spawn_timeout: boolean;
};
type Json = Record<string, unknown>;
const isRec = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** リポジトリの根（dist-test/*.mjs から 2 つ上）。 */
const REPO = fileURLToPath(new URL("../../", import.meta.url));
const REPLAY = join(REPO, "tests", "replay");
const SPEC = join(REPO, "docs", "superpowers", "specs", "2026-12-14-agent-runtime");
const HOLDER = fileURLToPath(new URL("../test/fixtures/lock-holder.mjs", import.meta.url));
const STATUS_DIR = fileURLToPath(new URL("../test/fixtures/status/", import.meta.url));

export const SCENARIO_NAMES: readonly string[] = [
  "failures", "isac-status-direct", "prompt-kinds", "session-lifecycle", "summary-and-edit", "turn-flow", "turn-flow-skip",
];

export function loadExpectations(): ExpRow[] {
  return JSON.parse(readFileSync(join(REPLAY, "expectations.json"), "utf8")) as ExpRow[];
}
export function loadScenario(name: string): Json & { steps: Json[] } {
  return JSON.parse(readFileSync(join(REPLAY, "scenarios", `${name}.json`), "utf8")) as Json & { steps: Json[] };
}
export function loadGolden(name: string): GoldenStep[] {
  return JSON.parse(readFileSync(join(REPLAY, "golden", `${name}.direct.json`), "utf8")) as GoldenStep[];
}

/** 手順の項目の class と行（項目の行が無ければ既定 "*" の行）。 */
export function classOf(rows: ExpRow[], scenario: string, step: string, field: Field): { cls: Cls; id: string } {
  const own = rows.find((r) => r.scenario === scenario && r.step === step && r.field === field);
  const def = rows.find((r) => r.scenario === scenario && r.step === step && r.field === "*");
  const r = own ?? def;
  if (!r) throw new Error(`expectations.json に ${scenario}:${step} の行が無い`);
  return { cls: r.class, id: r.id };
}

// ---- 範囲 ----

export type ScopeEntry = { scenario: string; step: string; fields: Field[] | "*"; reason: string };
const R_3F_START = "3F（決めること 12・D9: SessionStart は手元のキャッシュだけで表示し、/projects/suggest を含め HTTP 0 回）。送信役・バックアップの起動と状態は比べる";
const START_OUT: Field[] = ["exit", "http", "stdout"];
/** ワーカーの中（ISAC_AUTO_SUMMARY_WORKER=1）の手順か。SessionStart でも接続表示・通信は無いので全部の項目を比べる。 */
const inWorker = (st: Json): boolean => isRec(st.env) && st.env.ISAC_AUTO_SUMMARY_WORKER === "1";

/** 比べない手順・項目の一覧（明示）。 */
export const OUT_OF_SCOPE: readonly ScopeEntry[] = [
  ...["startup", "resume", "compact", "clear", "startup-again", "update-none", "update-source-dir", "update-source-bin", "backup-none",
    "backup-placed", "backup-skipped", "backup-disabled"].map((step) => ({ scenario: "session-lifecycle", step, fields: START_OUT, reason: R_3F_START })),
  { scenario: "failures", step: "unwritable-start", fields: START_OUT, reason: R_3F_START },
];

/** 範囲外の規則（計画の「範囲と範囲外」）から作った一覧。OUT_OF_SCOPE と両方向で照らす。 */
export function expectedOutOfScope(): ScopeEntry[] {
  const out: ScopeEntry[] = [];
  for (const name of SCENARIO_NAMES) {
    const sc = loadScenario(name);
    for (const st of sc.steps) {
      const step = String(st.id);
      const ev = st.event;
      if (ev === "SessionStart" && !inWorker(st)) {
        out.push({ scenario: name, step, fields: START_OUT, reason: R_3F_START });
      }
    }
  }
  return out;
}

/** 比べる項目（範囲外の項目を除く）。 */
export function comparedFields(scenario: string, step: string): Field[] {
  const e = OUT_OF_SCOPE.find((x) => x.scenario === scenario && x.step === step);
  if (!e) return [...FIELDS];
  if (e.fields === "*") return [];
  const off = e.fields;
  return FIELDS.filter((f) => !off.includes(f));
}

// ---- intended の理由 ----

/** 受け入れ試験 3A の表の「v1 で認める差」の語句。 */
export function allowedPhrases(): string[] {
  const lines = readFileSync(join(SPEC, "verification-p03.md"), "utf8").split("\n");
  const head = lines.indexOf("| 再生する場面 | 比べるもの | v1 で認める差 |");
  if (head < 0) throw new Error("3A の表が無い");
  const out: string[] = [];
  for (const line of lines.slice(head + 2)) {
    if (!line.startsWith("|")) break;
    out.push(...line.split("|")[3].split("、").map((s) => s.trim()).filter((s) => s !== ""));
  }
  return out;
}

/** replay-p03a.md の「v1 で意図した状態の差（find-locked 以降）」の表の手順。 */
export function findLockedTableSteps(): string[] {
  const doc = readFileSync(join(SPEC, "replay-p03a.md"), "utf8");
  const start = doc.indexOf("### v1 で意図した状態の差（find-locked 以降）");
  const end = doc.indexOf("\n## ", start);
  if (start < 0 || end < 0) throw new Error("find-locked 以降の表が無い");
  return [...doc.slice(start, end).matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]);
}

/**
 * intended の理由が、3A 表の「v1 で認める差」の語句（「…」で引く）か、find-locked 以降の表の手順を引いているか
 * （replay-p03a.md の 3「intended」の決まり）。詳細設計の節だけを引くのは R268 だけ認める。
 */
export function intendedReasonCites(id: string, reason: string): boolean {
  if (allowedPhrases().some((p) => reason.includes(`「${p}」`))) return true;
  // 詳細設計の節だけを引く理由は R268（互換 GET は 405 のときだけ）の 1 行だけ。3A 表に当たる語句が無いため
  if (id === "R268" && /03-hook-typescript\.md §\d/.test(reason)) return true;
  return findLockedTableSteps().some((s) => reason.includes(`\`${s}\``));
}

// ---- 偽の Memory Service（台本のスタブ規則） ----

export const STUB_URL = "http://replay.stub.test";
const RULE_KEYS = new Set(["method", "path_prefix", "status", "body", "delay_ms", "echo_turns"]);

function transportError(phase: "connect" | "response", reason: "error" | "aborted"): Error {
  const e = new Error(`transport ${phase} ${reason}`, reason === "error" ? { cause: Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }) } : undefined) as Error & { phase: string; reason: string };
  e.name = reason === "aborted" ? "AbortError" : "TransportError";
  e.phase = phase;
  e.reason = reason;
  return e;
}

type Stub = { fetch: typeof fetch; requests: StubRec[]; setRules(rules: Json[]): void };

function stubServer(initial: Json[], baseUrl: string): Stub {
  let rules = initial;
  const requests: StubRec[] = [];
  const setRules = (r: Json[]) => {
    for (const x of r) for (const k of Object.keys(x)) if (!RULE_KEYS.has(k)) throw new Error(`知らないスタブの項目: ${k}`);
    rules = r;
  };
  setRules(initial);
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin !== baseUrl) throw transportError("connect", "error");
    const method = init.method ?? "GET";
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => { query[k] = v; });
    let body: unknown = null;
    if (typeof init.body === "string") { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    const rule = rules.find((r) => (r.method === "*" || r.method === method) && url.pathname.startsWith(String(r.path_prefix)));
    const status = rule ? Number(rule.status) : 404;
    const turns = isRec(body) && Array.isArray(body.turns) ? body.turns as Json[] : [];
    const resBody = rule
      ? (rule.echo_turns !== undefined
        ? { results: turns.map((x) => ({ session_id: x.session_id, turn: x.turn, result: rule.echo_turns })) }
        : rule.body ?? {})
      : { error: "no route" };
    const rec: StubRec = { method, path: url.pathname, query, body, status, response: resBody, aborted: false };
    requests.push(rec);
    const delay = rule && typeof rule.delay_ms === "number" ? rule.delay_ms : 0;
    if (delay > 0) {
      const signal = init.signal ?? undefined;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) { reject(transportError("response", "aborted")); return; }
        const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, delay);
        const onAbort = () => { clearTimeout(t); rec.aborted = true; reject(transportError("response", "aborted")); };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    return new Response(JSON.stringify(resBody), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: f, requests, setRules };
}

// ---- 台本の解釈 ----

/** 手順に置けるキー。adapt の v1Combo・v1Read は対応表が足したもの。 */
const STEP_KEYS = new Set(["id", "event", "input", "cli", "send", "env", "files", "stub", "v1", "v1Combo", "v1Read"]);
const ENV_KEYS = new Set([
  "MEMORY_SERVICE_URL", "ISAC_CONTEXT_MODE", "ISAC_SKIP_UPDATE_CHECK", "ISAC_SKIP_BACKUP", "ISAC_AUTO_SUMMARY", "ISAC_AUTO_SUMMARY_WORKER",
]);
const SCENARIO_KEYS = new Set(["name", "sandbox", "stub", "env", "steps", "layouts"]);
const DIRECTIVES = new Set(["statusCli", "holdSessionLockThrough"]);

/** legacy の書けなくする操作と、v1 の書けなくする場所（経路は書けて、セッションと予約に書けない）。 */
export const UNWRITABLE_MAP: readonly { step: string; legacyPath: string; legacyMode: string; v1Dirs: ("sessions" | "principals")[]; v1Mode: number }[] = [
  { step: "unwritable-prompt", legacyPath: "global:state/memory-report", legacyMode: "000", v1Dirs: ["sessions", "principals"], v1Mode: 0o500 },
  { step: "restore-writable", legacyPath: "global:state/memory-report", legacyMode: "700", v1Dirs: ["sessions", "principals"], v1Mode: 0o700 },
];

/**
 * legacy の files の操作の v1 での扱い。map: UNWRITABLE_MAP で置き換える。directive: steps[].v1 の指示で置き換える。
 * apply: バックアップの起動の条件になる操作（道具・設定のファイル）をそのまま当てる。
 * unused: v1 の比べる項目に関わらない材料（更新通知は 3F 決めること 12）。
 */
const FILES_HANDLING: Record<string, "map" | "directive" | "apply" | "unused"> = {
  "failures:unwritable-prompt": "map",
  "failures:restore-writable": "map",
  "failures:find-locked": "directive",
  "session-lifecycle:update-source-dir": "unused",
  "session-lifecycle:update-source-bin": "unused",
  "session-lifecycle:backup-none": "apply",
  "session-lifecycle:backup-placed": "apply",
  "session-lifecycle:backup-disabled": "apply",
};

/** apply の操作（write と remove だけ）を、v1 の場所（global:・project:）に当てる。 */
function applyFiles(ops: Json[], roots: Record<string, string>): void {
  for (const op of ops) {
    const [base, ...rest] = String(op.path).split(":");
    const rel = rest.join(":");
    const root = roots[base];
    if (root === undefined || rel === "" || rel.split("/").includes("..")) throw new Error(`知らない files の場所: ${String(op.path)}`);
    const file = join(root, rel);
    if (op.op === "write") {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, String(op.content ?? ""));
    } else if (op.op === "remove") {
      rmSync(file, { recursive: true, force: true });
    } else {
      throw new Error(`知らない files の op: ${String(op.op)}`);
    }
  }
}

/** legacy の isac-memory-report の引数を、ターン付き操作の要求にする（知らない形は例外）。 */
export function legacyCliToRequest(argv: string[], turn: string): { op: "find" | "report" | "none"; req: Json } {
  if (argv[0] !== "isac-memory-report") throw new Error(`知らないコマンド: ${argv[0]}`);
  const a = argv.slice(1);
  if (a[0] === "find") {
    if (a.length !== 6 || a[1] !== "--turn" || a[3] !== "--scene") throw new Error(`知らない find の形: ${a.join(" ")}`);
    if (a[2] !== turn) throw new Error("find の印が展開されていない");
    if (a[4] === "none") return { op: "none", req: { v: 1, op: "none", input: { turn } } };
    return { op: "find", req: { v: 1, op: "find", input: { turn, scenes: a[4].split(","), query: a[5] } } };
  }
  if (a[0] !== "--turn" || a[1] !== turn) throw new Error(`知らない報告の形: ${a.join(" ")}`);
  const use: string[] = [];
  const skip: string[] = [];
  let unread: string | null = null;
  let cur: "use" | "skip" | "unread" | null = null;
  for (const t of a.slice(2)) {
    if (t === "use" || t === "skip" || t === "unread") { cur = t; continue; }
    if (cur === "use") use.push(t);
    else if (cur === "skip") skip.push(t);
    else if (cur === "unread" && t === "rest" && unread === null) unread = "rest";
    else throw new Error(`知らない報告の語: ${t}`);
  }
  if (unread !== "rest") throw new Error("報告は unread rest で終える形だけを扱う");
  return { op: "report", req: { v: 1, op: "report", input: { turn, use, skip, unread: "rest" } } };
}

// ---- 状態の射影 ----

export type TurnProj = {
  status: string; blocked: boolean; candidates: string[]; matched: Record<string, string[]>; scenes: string[];
  report: { use: string[]; skip: string[]; unread: string[] } | null;
};
export type SessionProj = { latest: string | null; seen: string[]; injected: string[]; turns: Record<string, TurnProj> };
export type StateProj = Record<string, SessionProj>;

const uniqSorted = (xs: string[]): string[] => [...new Set(xs)].sort();
const lines = (s: string | undefined): string[] => (s ?? "").split("\n").filter((x) => x !== "");
const sortMatched = (m: Record<string, string[]>): Record<string, string[]> =>
  Object.fromEntries(Object.keys(m).sort().map((k) => [k, [...m[k]].sort()]));
/** セッション・印のキーを並べた射影（JSON の比較が書いた順に左右されないように）。 */
function sortProj(p: StateProj): StateProj {
  return Object.fromEntries(Object.keys(p).sort().map((sid) => [sid, {
    ...p[sid], turns: Object.fromEntries(Object.keys(p[sid].turns).sort().map((k) => [k, p[sid].turns[k]])),
  }]));
}

/** legacy の state/（基準データの記号のまま）を射影する。 */
export function legacyState(state: Record<string, string>): StateProj {
  const out: StateProj = {};
  const sess = (sid: string): SessionProj => (out[sid] ??= { latest: null, seen: [], injected: [], turns: {} });
  for (const [k, v] of Object.entries(state)) {
    let m: RegExpExecArray | null;
    if ((m = /^memory-report\/sessions\/(.+)$/.exec(k))) sess(m[1]).latest = v.trim() || null;
    else if ((m = /^memory-seen\/(.+)$/.exec(k))) sess(m[1]).seen = uniqSorted(lines(v));
    else if ((m = /^context-injected\/(.+)$/.exec(k))) sess(m[1]).injected = uniqSorted(lines(v));
  }
  for (const [k, v] of Object.entries(state)) {
    const m = /^memory-report\/turns\/(<TURN\d+>)\.json$/.exec(k);
    if (!m) continue;
    const sym = m[1];
    const t = JSON.parse(v) as { session_id: string; ids: string[]; matched?: Record<string, string[]>; scenes?: string[] };
    const done = `memory-report/turns/${sym}.done` in state;
    const rep = state[`memory-report/turns/${sym}.report.json`];
    const r = rep === undefined ? null : JSON.parse(rep) as { status: string; use: string[]; skip: string[]; unread: string[] };
    const status = !done ? "open" : r === null ? "exempt" : r.status;
    sess(t.session_id).turns[sym] = {
      status, blocked: `memory-report/turns/${sym}.blocked` in state, candidates: [...t.ids], matched: sortMatched(t.matched ?? {}),
      scenes: [...(t.scenes ?? [])].sort(),
      report: r === null || status === "missing" ? null : { use: [...r.use].sort(), skip: [...r.skip].sort(), unread: [...r.unread].sort() },
    };
  }
  return sortProj(out);
}

function readJsonDir<T>(dir: string): T[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as T);
}

/** v1 の状態（state/runtime/v1/）を射影する。sym は v1 の印 → 記号。停止対象（latest）は経路の stopTurn がセッションの latest のときだけ。 */
function v1State(paths: StatePaths, sym: (t: string) => string): StateProj {
  const out: StateProj = {};
  const sessions = readJsonDir<SessionState>(paths.sessions);
  for (const s of sessions) {
    const idx = routeIndex("claude-code", s.httpSessionId);
    const f = join(paths.routes, `${idx}.json`);
    const route = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) as RouteState : null;
    const pending = route !== null && route.resetAll !== undefined && route.resetAll !== s.resetApplied;
    const latest = route !== null && s.latest !== null && route.stopTurn === s.latest && route.sessionRef === s.sessionRef ? s.latest : null;
    const turns: Record<string, TurnProj> = {};
    for (const t of Object.values(s.turns) as TurnRecord[]) {
      const exp = (): { use: string[]; skip: string[]; unread: string[] } | null => {
        if (t.status === "exempt" && t.emptyReport) return { use: [], skip: [], unread: [] };
        if (t.status === "missing" || t.status === "exempt" || t.status === "interrupted") return null;
        if (t.report === null) return t.emptyReport ? { use: [], skip: [], unread: [] } : null;
        const used = new Set([...t.report.use, ...t.report.skip]);
        const unread = t.report.unread === "rest" ? t.candidates.filter((c) => !used.has(c)) : t.report.unread;
        return { use: [...t.report.use].sort(), skip: [...t.report.skip].sort(), unread: [...unread].sort() };
      };
      // 空の find・none の空報告（exempt + emptyReport）は、legacy では報告（空）のある未確定の印。失敗による免除だけが exempt
      const emptyReported = t.status === "exempt" && t.emptyReport;
      turns[sym(t.turn)] = {
        status: emptyReported ? "open" : t.status, blocked: t.blocked, candidates: [...t.candidates], matched: sortMatched(t.matched as Record<string, string[]>),
        scenes: [...t.scenes].sort(), report: exp(),
      };
    }
    // startup / clear の前半で経路に残したリセットは、まだセッションに当てていなくても、表示の履歴を消したものとして読む
    out[s.httpSessionId] = {
      latest: latest === null ? null : sym(latest),
      seen: pending ? [] : uniqSorted(s.seen), injected: pending ? [] : uniqSorted(s.injected), turns,
    };
  }
  return sortProj(out);
}

// ---- 出力の射影 ----

export type OutProj = {
  marks: string[]; block: { turn: string | null; reason: "find" | "report" } | null; todos: string[]; memoryIds: string[];
  review: number; status: boolean; empty: boolean;
};
const MARK_RE = /この発言の印: (<[A-Z0-9]+>)/g;

function itemLines(text: string, heading: RegExp): string[] {
  const out: string[] = [];
  let on = false;
  for (const l of text.split("\n")) {
    if (/^## /.test(l)) { on = heading.test(l); continue; }
    if (on && l.startsWith("- ")) out.push(l);
    else if (on && l.trim() === "") on = false;
  }
  return out;
}

function blockOf(text: string): OutProj["block"] {
  let j: unknown;
  try { j = JSON.parse(text); } catch { return null; }
  if (!isRec(j) || j.decision !== "block" || typeof j.reason !== "string") return null;
  const t = /<[A-Z0-9]+>/.exec(j.reason);
  return { turn: t ? t[0] : null, reason: j.reason.includes("見出しをまだ出していません") ? "find" : "report" };
}

const stripReview = (l: string): string => l.replace(/ ⚠️要確認.*$/, "");

/** legacy の Hook の出力（記号のまま）の射影。 */
export function legacyOut(text: string): OutProj {
  const todos = itemLines(text, /未完了タスク/).map((l) => stripReview(l).slice(2));
  const items = text.split("\n").filter((l) => l.startsWith("- "));
  return {
    marks: [...text.matchAll(MARK_RE)].map((m) => m[1]), block: blockOf(text), todos,
    memoryIds: [...text.matchAll(/^- .*\(id: ([A-Za-z0-9_-]+)\)/gm)].map((m) => m[1]),
    review: items.filter((l) => l.includes("⚠️要確認")).length,
    status: text.includes("`isac status` コマンドの実際の出力"), empty: text.trim() === "",
  };
}

/** v1 の Hook の出力（記号にした後）の射影。summary の記憶の行は、その手順の /context の応答の行に照らして ID にする。 */
function v1Out(text: string, items: ContextRow[], problems: string[]): OutProj {
  const todos = itemLines(text, /未完了タスク/).map((l) => stripReview(l).slice(2));
  const memLines = itemLines(text, /関連する記憶$/);
  const memoryIds: string[] = [];
  for (const l of memLines) {
    const body = stripReview(l).slice(2);
    const hit = items.find((it) => body === RENDER.summaryItem(it.headline === null ? null : oneLine(it.headline), oneLine(it.content)));
    if (!hit) { problems.push(`summary の行が応答の見出しと本文に合わない: ${l}`); continue; }
    memoryIds.push(hit.id);
  }
  const all = [...memLines, ...itemLines(text, /未完了タスク/)];
  return {
    marks: [...text.matchAll(MARK_RE)].map((m) => m[1]), block: blockOf(text), todos, memoryIds,
    review: all.filter((l) => l.includes("⚠️要確認")).length,
    status: text.split("\n").includes("=== ISAC Status ==="), empty: text.trim() === "",
  };
}
const oneLine = (s: string): string => s.replace(/\s*[\r\n]+\s*/g, " ");
type ContextRow = { id: string; content: string; headline: string | null; review_flag: string | null };

/** /context の応答の 4 層の行（同じ ID は最初の 1 件）。 */
function contextRows(body: unknown): ContextRow[] {
  if (!isRec(body)) return [];
  const out: ContextRow[] = [];
  for (const l of ["global_knowledge", "team_knowledge", "project_decisions", "project_recent"]) {
    const rows = body[l];
    if (!Array.isArray(rows)) continue;
    for (const r of rows) {
      if (isRec(r) && typeof r.id === "string" && typeof r.content === "string" && !out.some((x) => x.id === r.id)) {
        out.push({ id: r.id, content: r.content, headline: typeof r.headline === "string" ? r.headline : null, review_flag: typeof r.review_flag === "string" ? r.review_flag : null });
      }
    }
  }
  return out;
}

// ---- 1 回の再生 ----

export type V1Step = {
  step: string;
  /** hook は Hook の名前、ターン付き操作は find・read・report・none */
  op: string | null;
  /** この手順で使った・発行した v1 の印（生の値） */
  turn: string | null;
  exit: number;
  /** 記号にした出力 */
  stdout: string;
  requests: StubRec[];
  statusRequests: HttpRec[];
  spawns: string[];
  state: StateProj;
  /** handle に渡した ctx.mode（handle を呼ばなければ null） */
  mode: "index" | "summary" | null;
  /** Hook が決める mode（製品の capabilitiesFor に Hook と同じ入力を渡した値。ターン付き操作では null） */
  capsMode: "index" | "summary" | null;
  statusOutcome: string | null;
  /** ターン付き操作の応答 */
  response: unknown;
  /** この手順の後の印ごとの send（記号 → none・queued・skip） */
  sends: Record<string, string>;
  writable: { routes: boolean; sessions: boolean; principals: boolean } | null;
  routeChanged: boolean;
  sessionChanged: boolean;
  /** 対応表で組を補った手順か */
  combo: boolean;
  offlineFiles: number;
  /** 射影の途中で見つけた食い違い（summary の行が見出しと本文に合わないなど） */
  problems: string[];
  /** python の起動（バックアップ・要約のワーカー）の引数を記号にした列（[コマンド, ...引数]） */
  spawnArgs: string[][];
  /** この手順の後の、もう送らないと決まった印（記号 → sent・rejected・skip） */
  settled: Record<string, string>;
};

export type ReplayRun = {
  scenario: string;
  order: string[];
  steps: Map<string, V1Step>;
  /** legacy の印の記号 → v1 の印 */
  links: Record<string, string>;
  /** legacy だけが印を出した手順（v1 は出さない: intended の行） */
  legacyOnly: { sym: string; step: string }[];
  /** 送信を止めた設定で作った印がすべて skipUsage */
  allSkipUsage: boolean;
  holder: { acquiredBeforeFind: boolean; heldThroughStop: boolean; released: boolean; through: string } | null;
  /**
   * 起動した別プロセス（鍵の保持者・状態表示の子と孫）を止めた・終わった後に、PID・PGID で消えたかを確かめた記録。
   * pid はプロセス、pgid はプロセスグループ（kill(-pgid, 0) が ESRCH）。
   */
  children: { kind: "holder" | "status"; target: "pid" | "pgid"; id: number; gone: boolean }[];
  /** v1 の印・参照を基準データの記号にする */
  symbolize(s: string): string;
  cleanup(): void;
};

const T0 = Date.parse("2026-12-15T00:00:00Z");
// 3A の台本と偽の通信・時計はそのままにし、マスクだけは配布版の入口から受け取る。
function distributedMask(env: NodeJS.ProcessEnv) {
  const versionDir = join(import.meta.dirname, "../dist/runtime");
  return createHookIo({ versionDir, env, stdin: Buffer.alloc(0), argv: [] }).mask!;
}
const SESSION_REF_RE = /--session ([0-9a-f]{64})/;
const V1_MARK_RE = /この発言の印: ([0-9a-f]{8})/;
/** 台本の $FIXED_PROJECT（tests/replay/run_replay.py の FIXED_PROJECT と同じ。ファイルは作らない）。 */
export const FIXED_PROJECT = "/replay-fixed/project";
/** Hook のイベントと、要約の登録の引数（無いイベントは登録が無い）。 */
const SUMMARY_EVENTS: Partial<Record<ClaudeHookName, string>> = {
  Stop: "stop", PreCompact: "pre-compact", SessionEnd: "session-end", SessionStart: "session-start",
};

function canWrite(p: string): boolean {
  try { accessSync(p, fsc.W_OK); return true; } catch { return false; }
}
function readIf(p: string): string | null {
  try { return readFileSync(p, "utf8"); } catch { return null; }
}

type Holder = { child: ChildProcess; file: string };
/** kill(target, 0) が ESRCH か（target が負ならプロセスグループ）。1 以下の値・整数でない値は見ない（kill(0) にしない）。 */
function goneNow(target: number): boolean {
  if (!Number.isInteger(target) || Math.abs(target) <= 1) return false;
  try { process.kill(target, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
}
/** 消えるのを ms まで待って確かめる。 */
async function goneWithin(target: number, ms = 1000): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (goneNow(target)) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 10));
  }
}
async function startHolder(file: string): Promise<Holder> {
  const child = spawn(process.execPath, [HOLDER, file], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise<void>((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error("鍵の保持者が鍵を取れない")), 5000);
    child.stdout!.on("data", (d: Buffer) => {
      buf += d.toString();
      if (buf.includes("locked\n")) { clearTimeout(t); resolve(); }
    });
    child.on("exit", () => { clearTimeout(t); reject(new Error("鍵の保持者が終わった")); });
  });
  return { child, file };
}
/** 鍵の保持者を止め、exit を待ってから PID で消えたかを返す。 */
async function stopHolder(h: Holder): Promise<boolean> {
  const done = new Promise<void>((r) => {
    if (h.child.exitCode !== null || h.child.signalCode !== null) r();
    else h.child.once("exit", () => r());
  });
  h.child.kill("SIGKILL");
  await done;
  return h.child.pid === undefined ? false : goneWithin(h.child.pid);
}
/** 鍵を今取れるか（別の接続で BEGIN IMMEDIATE を試す）。 */
async function lockFree(file: string): Promise<boolean> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=0");
    db.exec("BEGIN IMMEDIATE");
    db.exec("ROLLBACK");
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/**
 * 台本 1 本を v1 で流す（比べる手順だけ。範囲外の手順は流さない）。variant は対応表を当てる前の台本を変える試験用の口
 * （3A の台本に無い値で比較の側を確かめるときだけ使う。基準データは変えないので、legacy と同じ値を変えると比較は落ちる）。
 * table は当てる対応表（既定は ADAPT_TABLE。行を外した表で、補わなかった場合の動きを確かめる試験だけが渡す）。
 */
export async function replayV1(
  name: string, variant?: (scenario: Json & { steps: Json[] }) => void, table?: readonly AdaptRow[],
): Promise<ReplayRun> {
  const raw = loadScenario(name);
  if (variant) variant(raw);
  for (const k of Object.keys(raw)) if (!SCENARIO_KEYS.has(k)) throw new Error(`知らない台本のキー: ${k}`);
  const sc = adaptScenario(raw, table);
  const golden = loadGolden(name);
  const sandbox = isRec(sc.sandbox) ? sc.sandbox : {};
  for (const k of Object.keys(sandbox)) if (k !== "send_enabled" && k !== "real_isac_bin") throw new Error(`知らない sandbox のキー: ${k}`);

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "isac-replay-v1-")));
  const home = join(dir, "home");
  const gd = join(dir, "global");
  const origin = join(dir, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(origin, { recursive: true });
  writeFileSync(join(origin, ".isac.yaml"), "project_id: replay\n");
  const paths = statePaths(gd);
  mkdirSync(paths.locks, { recursive: true, mode: 0o700 });
  const writeLockCache = () => {
    const st = statSync(paths.locks);
    writeFileSync(lockSupportFile(paths), JSON.stringify({ realpath: realpathSync(paths.locks), dev: st.dev, ok: true, at: new Date(T0).toISOString() }), { mode: 0o600 });
  };
  writeLockCache();
  let holder: Holder | null = null;
  let closeStatus: (() => void) | undefined;
  const cleanup = () => {
    closeStatus?.();
    if (holder) { try { holder.child.kill("SIGKILL"); } catch { /* 終わっている */ } }
    for (const d of [paths.sessions, paths.principals]) { try { chmodSync(d, 0o700); } catch { /* 無い */ } }
    rmSync(dir, { recursive: true, force: true });
  };

  try {
    const rules = (sc.stub as Json[] | undefined) ?? [];
    const dist = sandbox.real_isac_bin === true ? await statusDist(home, gd, rules) : null;
    closeStatus = dist?.close;
    const baseUrl = dist?.url ?? STUB_URL;
    const stub = stubServer(rules, baseUrl);
    const bin = join(dir, "bin");
    const forbidden = join(bin, "forbidden");
    mkdirSync(bin);
    for (const name of ["docker", "claude"]) {
      writeFileSync(join(bin, name), '#!/bin/sh\nprintf "%s\\n" "$0" >> "${0%/*}/forbidden"\nexit 1\n', { mode: 0o700 });
    }
    const baseEnv: NodeJS.ProcessEnv = {
      HOME: home, ISAC_GLOBAL_DIR: gd, CLAUDE_PROJECT_DIR: origin, MEMORY_SERVICE_URL: baseUrl, ISAC_V1_TURN_CLI: "1",
      ISAC_BACKUP_DIR: join(dir, "backups"),
      PATH: `${bin}${delimiter}${process.env.PATH}`, ISAC_SKIP_UPDATE_CHECK: "1", LANG: "C.UTF-8", TZ: "UTC",
    };
    const sendEnabled = sandbox.send_enabled === true;
    if (!sendEnabled) baseEnv.ISAC_SKIP_USAGE_SEND = "1";
    const scenarioEnv = isRec(sc.env) ? sc.env : {};
    const summary = createSummaryShell(dir, gd);
    /** 一時の場所を基準データの記号にする（起動の引数の比較） */
    const places = (s: string): string =>
      s.split(gd).join("<GLOBAL>").split(origin).join("<PROJECT>").split(home).join("<HOME>");

    const run: ReplayRun = {
      scenario: name, order: [], steps: new Map(), links: {}, legacyOnly: [], allSkipUsage: true, holder: null, children: [], cleanup,
      symbolize: (x: string) => symbolize(x),
    };
    const v1ToSym = new Map<string, string>();
    let v1Only = 0;
    const sym = (t: string): string => v1ToSym.get(t) ?? `<V1:${t}>`;
    const symbolize = (s: string): string => {
      let out = s.replace(/[0-9a-f]{64}/g, "<SESSION>").split(FIXED_PROJECT).join("<FIXED_PROJECT>");
      for (const [t, y] of v1ToSym) out = out.split(t).join(y);
      return out;
    };
    const refs = new Map<string, string>();
    let legacyLatest: string | null = null;
    let n = 0;
    let t = T0;
    const directives: { lockThrough: string | null } = { lockThrough: null };

    const goldenOf = (step: string) => golden.filter((g) => g.step_id === step);
    const allSessionsTurns = (): TurnRecord[] => readJsonDir<SessionState>(paths.sessions).flatMap((s) => Object.values(s.turns) as TurnRecord[]);

    for (const st of sc.steps) {
      for (const k of Object.keys(st)) if (!STEP_KEYS.has(k)) throw new Error(`知らない手順のキー: ${k}`);
      const step = String(st.id);
      const g = goldenOf(step);
      if (g.length === 0) throw new Error(`基準データに ${name}:${step} が無い`);
      // legacy の印の発行（基準データの出力の印）。$TURN は legacy の最新の印
      const legacyMarks = g.flatMap((x) => [...x.stdout.matchAll(MARK_RE)].map((m) => m[1]));
      if (isRec(st.stub)) throw new Error("stub は配列");
      if (Array.isArray(st.stub)) stub.setRules(st.stub as Json[]);
      const fields = comparedFields(name, step);
      if (fields.length === 0) {
        // 範囲外の手順は流さない（legacy の印は数えておく）
        if (legacyMarks.length > 0) legacyLatest = legacyMarks[legacyMarks.length - 1];
        continue;
      }
      t += 1000;
      const env: NodeJS.ProcessEnv = { ...baseEnv };
      const stepEnv = { ...scenarioEnv, ...(isRec(st.env) ? st.env : {}) };
      for (const [k, v] of Object.entries(stepEnv)) {
        if (!ENV_KEYS.has(k)) throw new Error(`知らない環境変数: ${k}`);
        env[k] = String(v);
      }
      // 指示（steps[].v1）
      const statusRequests: HttpRec[] = [];
      let statusFile: string | null = null;
      const v1d = isRec(st.v1) ? st.v1 : null;
      if (st.v1 !== undefined && v1d === null) throw new Error("v1 の指示はオブジェクト");
      for (const k of Object.keys(v1d ?? {})) if (!DIRECTIVES.has(k)) throw new Error(`知らない v1 の指示: ${k}`);
      if (v1d?.statusCli !== undefined) {
        if (v1d.statusCli !== "source-missing") throw new Error(`知らない statusCli: ${String(v1d.statusCli)}`);
        // 配布した入口と固定版を残し、status に渡すソースだけが無い（受け口は終了 2）
        statusFile = join(STATUS_DIR, "source-missing.sh");
      } else if (dist) {
        statusFile = join(gd, "bin/isac");
      }
      // files の操作
      const files = Array.isArray(st.files) ? st.files as Json[] : [];
      const unw = UNWRITABLE_MAP.find((m) => m.step === step);
      if (files.length > 0) {
        const how = FILES_HANDLING[`${name}:${step}`];
        if (how === undefined) throw new Error(`files の扱いが決まっていない: ${name}:${step}`);
        if (how === "map") {
          if (!unw) throw new Error(`書けなくする対応が無い: ${step}`);
          const op = files[0];
          if (files.length !== 1 || op.op !== "chmod" || op.path !== unw.legacyPath || op.mode !== unw.legacyMode) throw new Error(`書けなくする操作が対応表と違う: ${step}`);
          for (const d of unw.v1Dirs) { mkdirSync(paths[d], { recursive: true, mode: 0o700 }); chmodSync(paths[d], unw.v1Mode); }
        } else if (how === "apply") {
          applyFiles(files, { global: gd, project: origin });
        } else if (how === "directive" && v1d?.holdSessionLockThrough === undefined) {
          throw new Error(`files を置き換える指示が無い: ${step}`);
        }
      }
      if (v1d?.holdSessionLockThrough !== undefined) {
        const through = String(v1d.holdSessionLockThrough);
        if (!sc.steps.some((s) => s.id === through)) throw new Error(`指示の手順が無い: ${through}`);
        const ref = refs.get("s1");
        if (!ref) throw new Error("鍵を持つセッションの参照が分からない");
        holder = await startHolder(lockFile(paths, "session", ref));
        directives.lockThrough = through;
        run.holder = { acquiredBeforeFind: !(await lockFree(lockFile(paths, "session", ref))), heldThroughStop: false, released: false, through };
      }

      const before = stub.requests.length;
      const routesBefore = readJsonDir<RouteState>(paths.routes).map((r) => JSON.stringify(r)).join("\n");
      const sessBefore = readJsonDir<SessionState>(paths.sessions).map((r) => JSON.stringify(r)).join("\n");
      const offlineCount = () => (existsSync(join(paths.root, "cache")) ? readdirSync(join(paths.root, "cache")).filter((f) => f.startsWith("offline-")).length : 0);
      const spawns: string[] = [];
      const problems: string[] = [];
      let mode: "index" | "summary" | null = null;
      let statusOutcome: string | null = null;
      let stdout = "";
      let exit = 0;
      let op: string | null = null;
      let turn: string | null = null;
      let response: unknown = null;
      const spawnArgs: string[][] = [];

      if (typeof st.event === "string") {
        const ev = st.event as ClaudeHookName;
        if (!["UserPromptSubmit", "Stop", "SessionStart", "PostToolUse", "PreCompact", "SessionEnd"].includes(ev)) {
          throw new Error(`範囲の外のイベント: ${ev}`);
        }
        const placeholders: Record<string, string> = {
          $SB_HOME: home, $SB_PROJECT: origin, $SB_ROOT: dir, $SB_GLOBAL: gd, $STUB_URL: STUB_URL, $FIXED_PROJECT: FIXED_PROJECT,
        };
        const input = JSON.parse(JSON.stringify(st.input ?? {}), (_k, v) => {
          if (typeof v !== "string") return v;
          let s = v;
          for (const [p, real] of Object.entries(placeholders)) s = s.split(p).join(real);
          if (s.includes("$")) throw new Error(`展開できない記号: ${s}`);
          return s;
        }) as Json;
        const combo = st.v1Combo === true;
        op = ev;
        const io: HookIo = {
          stdin: JSON.stringify(input), env, fs: nodeConfigFs, originFs: nodeOriginFs,
          now: () => t, clock: Date.now, fetch: stub.fetch,
          mask: distributedMask(env),
          random8: () => (0xa0000000 + ++n).toString(16),
          trial: () => (combo ? TEST_TRIAL_SELECTION : null),
          stopRegistered: () => (combo ? true : null),
          entryPresent: () => combo,
          entry: { kind: "path" },
          statusFile,
          runStatus: async (file, req, o) => {
            const cwd = process.cwd();
            let r;
            try {
              if (dist) process.chdir(origin);
              r = await runStatusChild(file, req, o);
            } finally {
              if (dist) process.chdir(cwd);
            }
            statusOutcome = r.outcome;
            for (const { method, path, query, body, status } of dist?.calls.splice(0) ?? []) {
              if (new Set(query.map(([k]) => k)).size !== query.length) problems.push("status のクエリが重複");
              statusRequests.push({ method, path, query: Object.fromEntries(query), body, status });
            }
            // 状態表示の子のグループと、受け口が書いた PID（"$HOME/pids"）が消えたか
            if (r.pgid !== null) run.children.push({ kind: "status", target: "pgid", id: r.pgid, gone: await goneWithin(-r.pgid) });
            for (const l of (readIf(join(home, "pids")) ?? "").split("\n").filter((x) => x.trim() !== "")) {
              const pid = Number(l.trim().split(/\s+/)[1]);
              if (!run.children.some((c) => c.kind === "status" && c.target === "pid" && c.id === pid)) {
                run.children.push({ kind: "status", target: "pid", id: pid, gone: await goneWithin(pid) });
              }
            }
            return r;
          },
          gitEmail: async () => null,
          probe: async (locksDir: string) => {
            mkdirSync(locksDir, { recursive: true, mode: 0o700 });
            writeLockCache();
            return { ok: true };
          },
          spawnBackground: (k) => {
            spawns.push(k);
            if (k !== "backup") return;
            const c = backgroundCommand(k, { execPath: process.execPath, drainEntry: "drain.mjs", globalDir: gd });
            spawnArgs.push([c.file, ...c.args].map(places));
          },
          diag: () => { /* 診断は比べない */ },
          handle: async (ctx, ports, event, o) => {
            mode = ctx.mode;
            return handleDetailed(ctx, ports, event, o);
          },
        };
        const capsMode = capabilitiesFor({
          optIn: optInFromEnv(env), ...COMBO, trial: combo ? TEST_TRIAL_SELECTION.record : null, permissionMode: typeof input.permission_mode === "string" ? input.permission_mode : null,
          entry: io.entry.kind, entryPresent: io.entryPresent(), stopRegistered: io.stopRegistered(), lockSupported: true,
          contextMode: env.ISAC_CONTEXT_MODE === "summary" ? "summary" : "index",
        }).mode;
        const r = await runHook(ev, io);
        // 入口は標準出力に書けた後にだけ呼ぶ（index の案内の shown）。再生は書けたものとする
        if (r.afterWrite) await r.afterWrite();
        exit = r.exitCode;
        // 要約の登録は v1 の後に起こす（legacy の Stop の登録の順）。ワーカーの起動は "summary" として記録する
        const summaryEvent = SUMMARY_EVENTS[ev];
        if (summaryEvent !== undefined) {
          const seen = summary.records().length;
          const sr = await summary.run(summaryEvent, input, env);
          if (sr.code !== 0 || sr.stdout !== "") problems.push(`要約の登録: 終了 ${String(sr.code)} 出力 ${sr.stdout}`);
          for (const rec of summary.records().slice(seen)) {
            spawns.push("summary");
            // legacy の argv は python3・ワーカーのパス・引数。ワーカーの場所は変わってよい（R315〜R317）
            spawnArgs.push(["python3", "auto-summary-worker.py", ...rec.argv.map(places)]);
          }
        }
        const sid = String(input.session_id);
        const ref = SESSION_REF_RE.exec(r.stdout);
        if (ref) refs.set(sid, ref[1]);
        const v1Mark = V1_MARK_RE.exec(r.stdout);
        if (v1Mark) turn = v1Mark[1];
        // 印の対応: 同じ手順で legacy と v1 の両方が出した印を結ぶ
        if (legacyMarks.length > 1) throw new Error("1 つの手順で legacy の印が 2 つ");
        if (legacyMarks.length === 1 && turn !== null) v1ToSym.set(turn, legacyMarks[0]);
        else if (legacyMarks.length === 1) run.legacyOnly.push({ sym: legacyMarks[0], step });
        else if (turn !== null) v1ToSym.set(turn, `<V1ONLY${++v1Only}>`);
        if (turn !== null) run.links[legacyMarks[0] ?? sym(turn)] = turn;
        stdout = symbolize(r.stdout);
        // 出力の射影の確認用（summary の行と応答の行）
        const ctxRes = stub.requests.slice(before).filter((q) => q.path === "/context/replay" && q.status === 200).at(-1);
        const items = ctxRes ? contextRows(ctxRes.response) : [];
        v1Out(stdout, items, problems);
        run.steps.set(step, {
          step, op, turn, exit, stdout, statusRequests, requests: stub.requests.slice(before), spawns, state: {}, mode, capsMode, statusOutcome, response, sends: {},
          writable: null, routeChanged: false, sessionChanged: false, combo, offlineFiles: offlineCount(), problems, spawnArgs, settled: {},
        });
      } else if (st.send === true) {
        // 送信役（legacy の run_send と同じく、送信を止める指定を外して 1 回）
        const env2: NodeJS.ProcessEnv = { ...env };
        delete env2.ISAC_SKIP_USAGE_SEND;
        op = "send";
        await runDrain({
          env: env2, fs: nodeConfigFs, originFs: nodeOriginFs, now: () => t, clock: Date.now, fetch: stub.fetch, sweepOnly: false,
          diag: (d) => { if (d.reason === "ERROR") problems.push(`送信役の失敗: ${d.op}`); },
          appendLog: (line) => appendUsageLog(gd, line),
        });
        run.steps.set(step, {
          step, op, turn, exit, stdout, statusRequests, requests: stub.requests.slice(before), spawns, state: {}, mode, capsMode: null, statusOutcome, response, sends: {},
          writable: null, routeChanged: false, sessionChanged: false, combo: false, offlineFiles: offlineCount(), problems, spawnArgs, settled: {},
        });
      } else if (Array.isArray(st.cli)) {
        const argv = (st.cli as unknown[]).map(String);
        if (legacyLatest === null) throw new Error(`$TURN が無い: ${step}`);
        const v1Turn = run.links[legacyLatest];
        if (v1Turn === undefined) throw new Error(`legacy の印 ${legacyLatest} に対応する v1 の印が無い（再現できない）: ${step}`);
        const expanded = argv.map((a) => a.split("$TURN").join(v1Turn).split("$STUB_URL").join(STUB_URL));
        let req: Json;
        if (st.v1Read === true) {
          const m = /^isac-curl -s (\S+)\/memory\/([A-Za-z0-9_-]+)\?turn=([0-9a-f]{8})$/.exec(expanded.join(" "));
          if (!m || m[1] !== STUB_URL || m[3] !== v1Turn) throw new Error(`read の形が違う: ${expanded.join(" ")}`);
          op = "read";
          req = { v: 1, op: "read", input: { id: m[2], turn: v1Turn } };
        } else {
          const c = legacyCliToRequest(expanded, v1Turn);
          op = c.op;
          req = c.req;
        }
        turn = v1Turn;
        // セッションの参照は、その印を持つセッション（Hook の案内に出た --session と同じ値）
        const owner = readJsonDir<SessionState>(paths.sessions).find((x) => x.turns[v1Turn] !== undefined);
        if (!owner) throw new Error(`印 ${v1Turn} を持つセッションが無い: ${step}`);
        const ref = owner.sessionRef;
        if (refs.get(owner.httpSessionId) !== ref) throw new Error(`案内の --session とセッションの参照が違う: ${step}`);
        const env2: NodeJS.ProcessEnv = { ...env };
        const r = await runTurnCli(["--json", "--session", ref, "--agent", "claude-code"], {
          stdin: Readable.from([Buffer.from(JSON.stringify(req), "utf8")]), env: env2, cwd: origin,
          mask: distributedMask(env), fetch: stub.fetch, now: () => t,
        });
        if (r.afterWrite) await r.afterWrite();
        exit = r.exitCode;
        response = JSON.parse(r.stdout);
        stdout = symbolize(r.stdout);
        run.steps.set(step, {
          step, op, turn, exit, stdout, statusRequests, requests: stub.requests.slice(before), spawns, state: {}, mode, capsMode: null, statusOutcome, response, sends: {},
          writable: null, routeChanged: false, sessionChanged: false, combo: false, offlineFiles: offlineCount(), problems, spawnArgs, settled: {},
        });
      } else {
        throw new Error(`範囲の中で流せない手順: ${name}:${step}`);
      }
      if (legacyMarks.length > 0) legacyLatest = legacyMarks[legacyMarks.length - 1];

      // 鍵の保持者は指示の手順の終わりまで持ち、終わったら解放を確かめる
      if (holder && directives.lockThrough === step) {
        const ref = refs.get("s1")!;
        run.holder!.heldThroughStop = !(await lockFree(lockFile(paths, "session", ref)));
        const pid = holder.child.pid ?? 0;
        run.children.push({ kind: "holder", target: "pid", id: pid, gone: await stopHolder(holder) });
        holder = null;
        run.holder!.released = await lockFree(lockFile(paths, "session", ref));
        directives.lockThrough = null;
      }

      const s = run.steps.get(step)!;
      s.state = v1State(paths, sym);
      s.writable = { routes: canWrite(paths.routes) || !existsSync(paths.routes), sessions: canWrite(paths.sessions), principals: canWrite(paths.principals) };
      s.routeChanged = readJsonDir<RouteState>(paths.routes).map((r) => JSON.stringify(r)).join("\n") !== routesBefore;
      s.sessionChanged = readJsonDir<SessionState>(paths.sessions).map((r) => JSON.stringify(r)).join("\n") !== sessBefore;
      const turnsNow = allSessionsTurns();
      s.sends = Object.fromEntries(turnsNow.map((x) => [sym(x.turn), x.send]));
      s.settled = Object.fromEntries(Object.entries(s.sends).filter(([, v]) => v === "sent" || v === "rejected" || v === "skip").sort());
      if (!sendEnabled && turnsNow.some((x) => !x.skipUsage)) run.allSkipUsage = false;
      run.order.push(step);
    }
    if (existsSync(forbidden)) throw new Error("要約の登録で docker・claude が呼ばれた");
    if (holder) throw new Error("鍵の保持者を指示の手順で解放していない");
    if (!sendEnabled && allSessionsTurns().length === 0) run.allSkipUsage = false;
    return run;
  } catch (e) {
    cleanup();
    throw e;
  }
}

// ---- 比較 ----

/** accepted: 承認した差（ACCEPTED_DIFFS）のとおりとして通したとき、その理由 */
export type Verdict = { field: Field; cls: Cls; id: string; ok: boolean; detail: string; accepted?: string };

/**
 * semantic の項目のうち、legacy と違うことを意図した差として承認したもの。legacy と v1 の起動の種類が、それぞれこの値と
 * 同じときだけ通す（legacy と v1 が同じになっても、ほかの値でも落とす）。expectations.json の行（id）のほかの項目は、ほかの行と同じに legacy と比べる。
 */
export const ACCEPTED_DIFFS: readonly {
  scenario: string; step: string; field: "spawns"; id: string; legacy: readonly string[]; v1: readonly string[]; reason: string;
}[] = [
  {
    scenario: "turn-flow", step: "prompt-5", field: "spawns", id: "R184", legacy: [], v1: ["usage"],
    reason: "v1 は、後から来た報告を発言の始めに確定して送信待ちになった時点で usage を起こす（IF-02 の Effect.enqueue）。"
      + "legacy の on-prompt.sh は起こさず、次の Stop・SessionStart で送る。意図した差（Astra 承認、2026-12-16。replay-p03a.md の 9）",
  },
  {
    scenario: "failures", step: "unwritable-start", field: "spawns", id: "R310", legacy: [], v1: ["usage"],
    reason: "送信禁止でも v1 は SessionStart で手元の巡回と予約の掃除のために usage を 1 回起こす。"
      + "送信役は通信しない（Astra 確認・利用者承認、2026-12-17。replay-p03a.md の 9）",
  },
];

/** 承認した差 d のとおりなら空文字、違えば食い違いの説明。 */
export function acceptedDetail(d: (typeof ACCEPTED_DIFFS)[number], legacy: readonly string[], v1: readonly string[]): string {
  return [["legacy", legacy, d.legacy], ["v1", v1, d.v1]]
    .filter(([, got, want]) => JSON.stringify(got) !== JSON.stringify(want))
    .map(([who, got, want]) => `${d.id} の承認した差と違う: ${who} ${JSON.stringify(got)}（承認した値 ${JSON.stringify(want)}）`).join("\n");
}

const SPAWN_KIND: [RegExp, string][] = [[/memory-report-send\.sh$/, "usage"], [/memory-backup\.py$/, "backup"], [/auto-summary-worker\.py$/, "summary"]];
/**
 * legacy の python の起動（バックアップ・要約のワーカー）の引数。ワーカーの場所は配置で変わるので、ファイル名だけにする
 * （R315〜R317: 引数の値と起こす回数は同じに保つ）。
 */
function legacySpawnArgs(spawns: string[][]): string[][] {
  return spawns.filter((a) => a[0] === "python3")
    .map((a) => a.map((x, i) => (i === 1 && x.endsWith("/auto-summary-worker.py") ? "auto-summary-worker.py" : x)));
}
const sortedArgs = (list: string[][]): string[] => list.map((a) => JSON.stringify(a)).sort();

/**
 * legacy の state の .sent・.rejected（もう送らない印）。legacy は送信を止めた設定の印も .rejected にする（v1 は send:"skip"）ので、
 * 送信を止めた台本（sendEnabled が偽）では .rejected を "skip" として読む。
 */
export function legacySettled(state: Record<string, string>, sendEnabled: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(state)) {
    const m = /^memory-report\/turns\/(<TURN\d+>)\.(sent|rejected)$/.exec(k);
    if (m) out[m[1]] = m[2] === "rejected" && !sendEnabled ? "skip" : m[2];
  }
  return Object.fromEntries(Object.entries(out).sort());
}

/** 利用報告の発言を（session_id, turn）で並べる（1 要求にまとめる順は変わってよい）。 */
function usageTurns(list: HttpRec[]): Json[] {
  const turns = list.filter((q) => q.path === "/usage/report").flatMap((q) => (q.body as Json).turns as Json[]);
  return turns.map((x) => sortKeys({ ...x, shown_at: "<TIME>" }) as Json).sort((a, b) =>
    (`${String(a.session_id)} ${String(a.turn)}` < `${String(b.session_id)} ${String(b.turn)}` ? -1 : 1));
}

function legacySpawnKinds(spawns: string[][]): string[] {
  return spawns.map((argv) => {
    const hit = SPAWN_KIND.find(([re]) => argv.some((a) => re.test(a)));
    if (!hit) throw new Error(`知らない起動: ${argv.join(" ")}`);
    return hit[1];
  }).sort();
}

const HTTP_BODY_KEYS = ["session_id", "exclude_ids", "max_tokens", "record_access"] as const;
function httpProj(list: HttpRec[]): { method: string; path: string; body: Json | null }[] {
  return list.map((q) => {
    let body: Json | null = null;
    if (isRec(q.body)) {
      body = {};
      for (const k of HTTP_BODY_KEYS) {
        if (k in q.body) body[k] = k === "exclude_ids" && Array.isArray(q.body[k]) ? [...(q.body[k] as string[])].sort() : q.body[k];
      }
    }
    return { method: q.method, path: q.path, body };
  });
}
const exactHttp = (list: HttpRec[]) => list.map((q) => ({ method: q.method, path: q.path, query: q.query, body: q.body, status: q.status }));

/** legacy の手順の Hook の結果をまとめる（Stop の 2 本などは 1 つの手順）。 */
function legacyCombined(g: GoldenStep[]): {
  stdout: string; http: HttpRec[]; spawns: string[]; spawnArgs: string[][]; exit: number; state: Record<string, string>;
} {
  return {
    stdout: g.map((x) => x.stdout).join(""), http: g.flatMap((x) => x.http), spawns: legacySpawnKinds(g.flatMap((x) => x.spawns)),
    spawnArgs: legacySpawnArgs(g.flatMap((x) => x.spawns)),
    exit: Math.max(...g.map((x) => x.exit)), state: g[g.length - 1].state,
  };
}

/**
 * legacy が状態（state/memory-report）を読めなかった手順: UNWRITABLE_MAP の書けなくする手順から、戻す手順の前まで。
 * 基準データの state にも memory-report が無い（読めない）ことを確かめてから使う。
 */
function unobservable(scenario: string, step: string, state: Record<string, string>): boolean {
  if (scenario !== "failures") return false;
  const ids = loadScenario(scenario).steps.map((x) => String(x.id));
  const i = ids.indexOf(step);
  const from = ids.indexOf(UNWRITABLE_MAP[0].step);
  const to = ids.indexOf(UNWRITABLE_MAP[1].step);
  if (i < from || i >= to) return false;
  if (Object.keys(state).some((k) => k.startsWith("memory-report/"))) throw new Error(`書けなくした間なのに legacy の状態が読めている: ${step}`);
  return true;
}

/**
 * legacy の状態の射影を、比べる形にする: legacy だけが出した印（intended の手順）を除き、find-locked 以降の表の差を当て、
 * legacy が読めない状態（書けなくした間）は v1 の 1 つ前の状態で代える（「状態を変更しない」）。
 */
function expectedState(run: ReplayRun, step: string, legacy: StateProj, prev: StateProj | null, unobservable: boolean): StateProj {
  const out = structuredClone(legacy);
  const drop = new Set(run.legacyOnly.map((x) => x.sym));
  for (const s of Object.values(out)) {
    for (const k of Object.keys(s.turns)) if (drop.has(k)) delete s.turns[k];
    if (s.latest !== null && drop.has(s.latest)) s.latest = null;
  }
  const allowed = run.scenario === "failures" ? FIND_LOCKED_DIFFS[step] : undefined;
  if (allowed) {
    const s = out[allowed.session];
    if (s) {
      s.turns[allowed.turn] = { status: "open", blocked: false, candidates: [], matched: {}, scenes: [], report: null };
      if (allowed.latest !== undefined) s.latest = allowed.latest;
    }
  }
  if (unobservable && prev) {
    for (const [sid, p] of Object.entries(prev)) {
      const l = out[sid];
      out[sid] = { ...structuredClone(p), seen: l ? l.seen : p.seen, injected: l ? l.injected : p.injected };
    }
  }
  return sortProj(out);
}

/**
 * replay-p03a.md「v1 で意図した状態の差（find-locked 以降）」の行。prompt-lock の印（legacy の <TURN5>）は、v1 では open・停止なし
 * のまま残る（find-locked・stop-locked では latest のまま、before-unwritable 以降は latest から外れる）。この表の差だけを認める。
 */
const FIND_LOCKED_DIFFS: Record<string, { session: string; turn: string; latest?: string | null }> = {
  "find-locked": { session: "s1", turn: "<TURN5>", latest: "<TURN5>" },
  "stop-locked": { session: "s1", turn: "<TURN5>", latest: "<TURN5>" },
  "before-unwritable": { session: "s1", turn: "<TURN5>" },
  "find-before-unwritable": { session: "s1", turn: "<TURN5>" },
  "report-before-unwritable": { session: "s1", turn: "<TURN5>" },
  "stop-before-unwritable": { session: "s1", turn: "<TURN5>" },
  "unwritable-prompt": { session: "s1", turn: "<TURN5>" },
  "unwritable-stop": { session: "s1", turn: "<TURN5>" },
  "unwritable-start": { session: "s1", turn: "<TURN5>" },
  "restore-writable": { session: "s1", turn: "<TURN5>" },
};

function prevOf(run: ReplayRun, step: string): V1Step | null {
  const i = run.order.indexOf(step);
  return i > 0 ? run.steps.get(run.order[i - 1])! : null;
}

const same = (a: unknown, b: unknown): string => {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  return x === y ? "" : `legacy ${x}\n    v1 ${y}`;
};

/** 手順 1 つを、比べる項目ごとに判定する。 */
export function compareStep(run: ReplayRun, step: string): Verdict[] {
  const rows = loadExpectations();
  const s = run.steps.get(step);
  if (!s) throw new Error(`v1 で流していない手順: ${run.scenario}:${step}`);
  const g = loadGolden(run.scenario).filter((x) => x.step_id === step);
  const L = legacyCombined(g);
  const prev = prevOf(run, step);
  const out: Verdict[] = [];
  for (const field of comparedFields(run.scenario, step)) {
    const { cls, id } = classOf(rows, run.scenario, step, field);
    // 再生自体の失敗は、出力の比較方法や承認済みの差にかかわらず手順全体を無効にする。
    if (s.problems.length > 0) {
      out.push({ field, cls, id, ok: false, detail: s.problems.join("\n") });
      continue;
    }
    const accepted = ACCEPTED_DIFFS.find((d) => d.scenario === run.scenario && d.step === step && d.field === field);
    if (accepted) {
      const bad = acceptedDetail(accepted, L.spawns, [...s.spawns].sort());
      out.push({ field, cls, id, ok: bad === "", detail: bad, ...(bad === "" ? { accepted: accepted.reason } : {}) });
      continue;
    }
    let detail = "";
    if (cls === "intended") {
      const check = V1_EXPECT[id];
      detail = check ? (check(run, step) ?? "") : `${id} に v1 の期待値が無い`;
    } else if (field === "exit") {
      detail = same(L.exit, s.exit);
    } else if (field === "spawns") {
      detail = [same(L.spawns, [...s.spawns].sort()), same(sortedArgs(L.spawnArgs), sortedArgs(s.spawnArgs))].filter((x) => x !== "").join("\n");
    } else if (field === "http" && id === "R120") {
      detail = [same(exactHttp(L.http), exactHttp(s.statusRequests)), same([{ method: "GET", path: "/health", query: {}, body: null, status: 200 }], exactHttp(s.requests))].filter(Boolean).join("\n");
    } else if (field === "http" && s.op === "send" && cls === "semantic") {
      // 本人の再照合（/me・/health）は別に数える（replay-v1-usage）。発言は（session_id, turn）で並べて全項目
      const v1 = JSON.parse(run.symbolize(JSON.stringify(s.requests))) as HttpRec[];
      const posts = (l: HttpRec[]) => l.filter((q) => q.path === "/usage/report").map((q) => ({ method: q.method, status: q.status }));
      const others = v1.filter((q) => q.path !== "/usage/report" && !(q.method === "GET" && (q.path === "/health" || q.path === "/me")));
      detail = [same(posts(L.http), posts(v1)), same(usageTurns(L.http), usageTurns(v1)), others.length === 0 ? "" : `ほかの要求 ${JSON.stringify(others)}`]
        .filter((x) => x !== "").join("\n");
    } else if (field === "http") {
      detail = cls === "exact"
        ? same(exactHttp(L.http), JSON.parse(run.symbolize(JSON.stringify(exactHttp(s.requests)))))
        : same(httpProj(L.http), JSON.parse(run.symbolize(JSON.stringify(httpProj(s.requests)))));
    } else if (field === "stdout") {
      if (cls === "exact") detail = same(L.stdout, s.stdout);
      else if (s.op === "find" || s.op === "read" || s.op === "report" || s.op === "none") detail = "ターン付き操作の出力は semantic で比べない（JSON 応答）";
      else {
        const ctxRes = s.requests.filter((q) => q.path === "/context/replay" && q.status === 200).at(-1);
        const items = ctxRes ? contextRows(ctxRes.response) : [];
        const problems: string[] = [];
        detail = [same(legacyOut(L.stdout), v1Out(s.stdout, items, problems)), ...problems].filter((x) => x !== "").join("\n");
      }
    } else {
      if (cls === "exact") detail = "state は exact にしない（expectations.json の決まり）";
      else {
        const unobs = unobservable(run.scenario, step, L.state);
        detail = same(expectedState(run, step, legacyState(L.state), prev ? prev.state : null, unobs), s.state);
        // 送信の手順は、受理・拒否された印も合わせる（500 なら残さない: R190）
        if (s.op === "send" && detail === "") {
          const sandbox = loadScenario(run.scenario).sandbox;
          detail = same(legacySettled(L.state, isRec(sandbox) && sandbox.send_enabled === true), s.settled);
        }
      }
    }
    out.push({ field, cls, id, ok: detail === "", detail });
  }
  return out;
}

// ---- intended の行の v1 の期待値 ----

export type V1Check = (run: ReplayRun, step: string) => string | null;

const fail = (cond: boolean, msg: string): string | null => (cond ? null : msg);
/** キーの順に左右されない比較の形。 */
const sortKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(sortKeys)
  : isRec(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v;
const all = (...xs: (string | null)[]): string | null => xs.filter((x) => x !== null).join("; ") || null;
const st = (run: ReplayRun, step: string): V1Step => run.steps.get(step)!;
const legacyOf = (run: ReplayRun, step: string) => legacyCombined(loadGolden(run.scenario).filter((x) => x.step_id === step));
const posts = (s: V1Step, path: string) => s.requests.filter((q) => q.method === "POST" && q.path === path);
const onlyHealthBesides = (s: V1Step, keep: (q: HttpRec) => boolean): boolean =>
  s.requests.filter((q) => !keep(q)).every((q) => q.method === "GET" && q.path === "/health")
  && s.requests.filter((q) => q.method === "GET" && q.path === "/health").length <= 1;
function sameState(run: ReplayRun, step: string): string | null {
  const p = prevOf(run, step);
  return fail(p !== null && JSON.stringify(p.state) === JSON.stringify(st(run, step).state), "状態が前の手順から変わった");
}

/** 「案内のコマンド」: 印の有無と数・本人の todo は legacy と同じ。コマンドは --session のターン付き操作。index でも要確認を出す。 */
const guideCmd: V1Check = (run, step) => {
  const s = st(run, step);
  const L = legacyOut(legacyOf(run, step).stdout);
  const V = v1Out(s.stdout, [], []);
  // 要確認の件数は、この発言で受けた /context の応答（時間切れで中断したものを除く）の 4 層の needs_review の数
  const ctx = s.requests.filter((q) => q.path === "/context/replay" && q.status === 200 && !q.aborted).at(-1);
  const review = ctx ? new Set(contextRows(ctx.response).filter((r) => r.review_flag === "needs_review").map((r) => r.id)).size : 0;
  return all(
    fail(s.mode === "index", `mode ${String(s.mode)}`),
    fail(JSON.stringify(V.marks) === JSON.stringify(L.marks), `印 ${JSON.stringify(V.marks)} / ${JSON.stringify(L.marks)}`),
    fail(JSON.stringify(V.todos) === JSON.stringify(L.todos), `todo ${JSON.stringify(V.todos)} / ${JSON.stringify(L.todos)}`),
    fail(s.stdout.includes("memory --json --session <SESSION> --agent claude-code"), "ターン付きのコマンドが無い"),
    fail(review === 0 ? !s.stdout.includes("要確認が") : s.stdout.includes(GUIDANCE_TEXT.reviewNotice(review)), `要確認の件数 ${review}`),
  );
};

/** 「通信削減」: POST /context 1 回（本人の /health は高々 1 回）。本文の session_id・exclude_ids・max_tokens・record_access は legacy と同じ。 */
const postOnce: V1Check = (run, step) => {
  const s = st(run, step);
  const lp = legacyOf(run, step).http.filter((q) => q.method === "POST" && q.path === "/context/replay");
  const vp = posts(s, "/context/replay");
  return all(
    fail(vp.length === 1 && lp.length === 1, `POST /context ${vp.length} 回`),
    fail(onlyHealthBesides(s, (q) => q.method === "POST" && q.path === "/context/replay"), `ほかの要求 ${JSON.stringify(s.requests.map((q) => `${q.method} ${q.path}`))}`),
    fail(vp.length === 1 && lp.length === 1 && JSON.stringify(httpProj(vp)) === JSON.stringify(httpProj(lp)), `本文 ${JSON.stringify(httpProj(vp))} / ${JSON.stringify(httpProj(lp))}`),
    fail(vp.length === 1 && isRec(vp[0].body) && vp[0].body.query === (lp[0]?.body as Json | undefined)?.query, "query が違う"),
  );
};

/** 互換 GET は summary の POST が 405 のときだけ 1 回（old-summary）。 */
const compatOnce: V1Check = (run, step) => {
  const s = st(run, step);
  const lg = legacyOf(run, step).http.filter((q) => q.method === "GET" && q.path === "/context/replay");
  const vg = s.requests.filter((q) => q.method === "GET" && q.path === "/context/replay");
  // legacy の互換 GET は session_id を送らない。v1 は発言の session_id を足す（決めること 14 の互換 GET の引数）ので、それは別に確かめる
  const pick = (q: HttpRec) => ({ max_tokens: q.query.max_tokens, exclude_ids: (q.query.exclude_ids ?? "").split(",").filter((x) => x).sort(), query: q.query.query });
  const sid = (legacyOf(run, step).http.find((q) => q.method === "POST" && q.path === "/context/replay")?.body as Json | undefined)?.session_id;
  return all(
    fail(posts(s, "/context/replay").length === 1 && posts(s, "/context/replay")[0].status === 405, "POST 405 が 1 回でない"),
    fail(vg.length === 1 && lg.length === 1 && JSON.stringify(pick(vg[0])) === JSON.stringify(pick(lg[0])), `互換 GET ${JSON.stringify(vg.map(pick))} / ${JSON.stringify(lg.map(pick))}`),
    fail(vg.length === 1 && typeof sid === "string" && vg[0].query.session_id === sid && !("owner" in vg[0].query), `互換 GET の session_id・owner ${JSON.stringify(vg[0]?.query)}`),
    fail(onlyHealthBesides(s, (q) => q.path === "/context/replay"), "ほかの要求がある"),
  );
};

/** 互換 GET は 405 のときだけ（401 の後に GET を送らない）。 */
const noCompatAfter = (status: number): V1Check => (run, step) => {
  const s = st(run, step);
  const vp = posts(s, "/context/replay");
  return all(
    fail(vp.length === 1 && vp[0].status === status, `POST /context ${JSON.stringify(vp.map((q) => q.status))}`),
    fail(!s.requests.some((q) => q.method === "GET" && q.path.startsWith("/context/")), "互換 GET を送った"),
    fail(onlyHealthBesides(s, (q) => q.path === "/context/replay"), "ほかの要求がある"),
  );
};

/** 「JSON 応答」の find: legacy が出した見出しの ID・順・要確認、既出の件数、報告の要否を JSON で返す。 */
const findJson: V1Check = (run, step) => {
  const s = st(run, step);
  const text = legacyOf(run, step).stdout;
  type Hit = { id: string; review_flag: string | null };
  const res = s.response as { ok?: boolean; op?: string; data?: { scene?: Hit[]; extra?: Hit[]; seen_count?: number; report_required?: boolean } };
  const ids = [...text.matchAll(/^- .*\(id: ([A-Za-z0-9_-]+)\)/gm)].map((m) => m[1]);
  const review = [...text.matchAll(/^- .*\(id: ([A-Za-z0-9_-]+)\) ⚠️要確認/gm)].map((m) => m[1]);
  const seen = /ほか (\d+) 件は、この会話で前に出した/.exec(text);
  // 順は scene → extra（IF-01 の find の応答）
  const items = [...(res.data?.scene ?? []), ...(res.data?.extra ?? [])];
  return all(
    fail(res.ok === true && res.op === "find", `応答 ${s.stdout}`),
    fail(JSON.stringify(items.map((i) => i.id)) === JSON.stringify(ids), `ID ${JSON.stringify(items.map((i) => i.id))} / ${JSON.stringify(ids)}`),
    fail(JSON.stringify(items.filter((i) => i.review_flag === "needs_review").map((i) => i.id)) === JSON.stringify(review), "要確認"),
    fail(res.data?.seen_count === (seen ? Number(seen[1]) : 0), `seen_count ${String(res.data?.seen_count)}`),
    fail(res.data?.report_required === text.includes("isac-memory-report --turn"), `report_required ${String(res.data?.report_required)}`),
  );
};
/** 「JSON 応答」の report: {turn, recorded:true}。 */
const reportJson: V1Check = (run, step) => {
  const s = st(run, step);
  const res = s.response as { ok?: boolean; op?: string; data?: { turn?: string; recorded?: boolean } };
  return all(
    fail(legacyOf(run, step).stdout === "ok\n", "legacy は ok の 1 行"),
    fail(res.ok === true && res.op === "report" && res.data?.turn === s.turn && res.data?.recorded === true, `応答 ${s.stdout}`),
  );
};
/** none: recorded と report_required:false。 */
const noneJson: V1Check = (run, step) => {
  const s = st(run, step);
  const res = s.response as { ok?: boolean; op?: string; data?: { turn?: string; recorded?: boolean; report_required?: boolean } };
  return fail(res.ok === true && res.op === "none" && res.data?.turn === s.turn && res.data?.recorded === true && res.data?.report_required === false, `応答 ${s.stdout}`);
};
/** read: id・content・headline を投影して返す（legacy の isac-curl が出した本文と同じ値）。 */
const readJson: V1Check = (run, step) => {
  const s = st(run, step);
  const L = JSON.parse(legacyOf(run, step).stdout) as Json;
  const res = s.response as { ok?: boolean; op?: string; data?: Json };
  return fail(res.ok === true && res.op === "read" && res.data?.id === L.id && res.data?.content === L.content && res.data?.headline === L.headline, `応答 ${s.stdout}`);
};
/** 「案内を見送る条件とその理由」: 出力なし。 */
const noOutput: V1Check = (run, step) => fail(st(run, step).stdout === "", `出力 ${st(run, step).stdout}`);
/** 印を作らず、止めた印も残らない: 状態が前の手順と同じ。 */
const unchanged: V1Check = (run, step) => sameState(run, step);
/** 405（旧版）: 新しい印も接続不能の記録も作らない。 */
const oldIndexState: V1Check = (run, step) => {
  const p = prevOf(run, step);
  return all(sameState(run, step), fail(p !== null && st(run, step).offlineFiles === p.offlineFiles, "接続不能の記録を作った"));
};
/** auth-index の全体（401 / 403 では印も案内も出さず、POST /context 1 回だけ）。 */
const authIndex: V1Check = (run, step) => all(noOutput(run, step), noCompatAfter(401)(run, step), sameState(run, step), fail(st(run, step).exit === 0, "終了 0"));
/** find-locked: CONFLICT・LOCK_TIMEOUT、報告要否なし。終了 5。HTTP 0。状態を変えない。 */
const lockedOut: V1Check = (run, step) => {
  const res = st(run, step).response as { ok?: boolean; error?: Json };
  return fail(res.ok === false && res.error?.code === "CONFLICT" && res.error?.reason === "LOCK_TIMEOUT" && !("report_required" in (res.error ?? {})), `応答 ${st(run, step).stdout}`);
};
const lockedExit: V1Check = (run, step) => fail(st(run, step).exit === 5, `終了 ${st(run, step).exit}`);
const noHttp: V1Check = (run, step) => fail(st(run, step).requests.length === 0, `要求 ${st(run, step).requests.length}`);
/** 「startup / clear 後の停止対象」（B1）: 未報告の印は open のまま、停止対象から外れ、後の startup でも戻らない。 */
const startupStop: V1Check = (run, step) => {
  const s = st(run, step).state.s1;
  const open = s ? Object.values(s.turns).filter((x) => x.status === "open") : [];
  return all(fail(s !== undefined && s.latest === null, `latest ${String(s?.latest)}`), fail(open.length === 1 && !open[0].blocked, "未報告の印が open で残らない"));
};

/** 「通信削減」の編集の記録: POST /store 1 回だけで、本文は legacy と同じ。/health・/projects/suggest は送らない。 */
const editStore: V1Check = (run, step) => {
  const s = st(run, step);
  const lp = legacyOf(run, step).http.filter((q) => q.method === "POST" && q.path === "/store");
  const vp = posts(s, "/store");
  const body = vp.length === 1 ? JSON.parse(run.symbolize(JSON.stringify(vp[0].body))) as unknown : null;
  return all(
    fail(vp.length === 1 && lp.length === 1 && s.requests.length === 1, `要求 ${JSON.stringify(s.requests.map((q) => `${q.method} ${q.path}`))}`),
    fail(vp.length === 1 && lp.length === 1 && JSON.stringify(sortKeys(body)) === JSON.stringify(sortKeys(lp[0]?.body)),
      `本文 ${JSON.stringify(body)} / ${JSON.stringify(lp[0]?.body)}`),
  );
};

/** intended の行（比べる手順だけ）の v1 の期待値。 */
export const V1_EXPECT: Record<string, V1Check> = {};
const assign = (ids: string[], c: V1Check) => { for (const i of ids) V1_EXPECT[i] = c; };
assign(["R005", "R025", "R042", "R059", "R076", "R101", "R107", "R126", "R147", "R157", "R171", "R185", "R195", "R250", "R277", "R284", "R293"], guideCmd);
assign(["R123"], (run, step) => all(
  postOnce(run, step),
  same(exactHttp(legacyOf(run, step).http.slice(0, 3)), exactHttp(st(run, step).statusRequests)) || null,
));
assign(["R006", "R026", "R043", "R060", "R077", "R102", "R108", "R115", "R118", "R127", "R148", "R158", "R172", "R186", "R196", "R251", "R278", "R285", "R294", "R306"], postOnce);
assign(["R258"], compatOnce);
assign(["R262"], noCompatAfter(405));
assign(["R268"], noCompatAfter(401));
assign(["R009", "R029", "R046", "R063", "R130", "R175", "R178", "R199", "R297"], findJson);
assign(["R012", "R032", "R049", "R066", "R137", "R181", "R202", "R300"], reportJson);
assign(["R161"], noneJson);
assign(["R133"], readJson);
assign(["R261", "R265", "R274"], noOutput);
assign(["R266", "R275", "R291", "R326"], unchanged);
assign(["R325"], oldIndexState);
assign(["R270"], authIndex);
assign(["R288"], lockedOut);
assign(["R289"], lockedExit);
assign(["R327"], noHttp);
assign(["R210", "R213"], editStore);
assign(["R318", "R319", "R320", "R321", "R322", "R323", "R324"], startupStop);

// ---- todo を保つ手順 ----

/** legacy の POST /context/replay に owner が無く、出力に台本の todo の文が出る手順（対応表の my_todos を保つ理由）。 */
export function noOwnerTodoSteps(): { scenario: string; step: string }[] {
  const out: { scenario: string; step: string }[] = [];
  for (const name of SCENARIO_NAMES) {
    for (const g of loadGolden(name)) {
      const p = g.http.filter((q) => q.method === "POST" && q.path === "/context/replay");
      if (p.length > 0 && p.every((q) => !(isRec(q.body) && "owner" in q.body)) && g.stdout.includes("設定の優先順位の試験を足す")) {
        out.push({ scenario: name, step: g.step_id });
      }
    }
  }
  return out;
}

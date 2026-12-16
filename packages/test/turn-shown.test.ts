// 案内を標準出力に書けた印の記録（Phase 3D Task 1）。遷移の関数・recordGuidanceShown・writeStdout と、
// ターン付きの操作（find・read・report・none）が shown を付けないことを、一時ディレクトリの本物の状態と排他で確かめる。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();
const { DatabaseSync } = await import("node:sqlite");

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { createClient } from "../client/src/client";
import { writeStdout } from "../adapters/claude/src/stdout";
import { handleDetailed, recordGuidanceShown, type HandleContext } from "../runtime/src/turn/handle";
import type { SessionState } from "../runtime/src/turn/model";
import { checkSession, lockFile, peekSession, readSession, statePaths, writeSession, type StatePaths } from "../runtime/src/turn/store";
import { confirmGuidance, sameIssue } from "../runtime/src/turn/transition";
import { executeTurn, type Identity, type TurnContext, type TurnResult } from "../runtime/src/turn/turnops";
import { BIND, T0, URL_, event, handleContext, humanBody, idsOf, simplePorts, stopBody } from "./fixtures/scenario-world";
import { withWriteFaults } from "./fixtures/write-faults";

const dirs: string[] = [];
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const ids = idsOf("s1");
const HIT = { id: "m1", headline: "接続先の決め方", review_flag: null, scenes: ["design"] };
const ROW = {
  id: "m1", scope: "project", scope_id: "demo", type: "knowledge", content: "BODY-m1", headline: "接続先の決め方",
  revision: 1, review_flag: null, deprecated: false, provisional: false, session_id: null,
};

type Detailed = Awaited<ReturnType<typeof handleDetailed>>;
type Env = { paths: StatePaths; turn: string; effect: Detailed["effect"]; issued: NonNullable<Detailed["issued"]>; state(): SessionState };

/** 本物の handle で印を 1 つ発行する（案内の出力はしていない状態）。 */
async function issued(turn = "abcd1234"): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), "isac-shown-"));
  dirs.push(dir);
  const paths = statePaths(dir);
  const r = await handleDetailed(handleContext(paths, ids), simplePorts([turn]), event(ids.sessionId, humanBody()));
  assert.equal(r.effect.guidance?.mode, "index");
  assert.ok(r.issued, "発行した印の参照を返す");
  const state = () => {
    const s = readSession(paths, ids.ref);
    assert.equal(s.kind, "ok");
    return (s as { value: SessionState }).value;
  };
  return { paths, turn, effect: r.effect, issued: r.issued!, state };
}

const shownCtx = (paths: StatePaths, over: Partial<HandleContext> = {}) => ({
  paths, lock: { now: Date.now, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), pollMs: 2 },
  maxWaitMs: 2000, diag: () => {}, deadline: Date.now() + 60_000, ...over,
});

/** 同じプロセスの別の接続で鍵を持つ。 */
function hold(file: string): () => void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=0");
  db.exec("BEGIN IMMEDIATE");
  return () => { db.exec("ROLLBACK"); db.close(); };
}

const sessionFile = (e: Env) => join(e.paths.sessions, `${ids.ref}.json`);
const raw = (e: Env) => readFileSync(sessionFile(e), "utf8");

// ---- 発行の参照 ----

test("shown-issued-ref: 発行した印の参照は、保存した印の 4 項目と一致し、Effect には載らない", async () => {
  const e = await issued();
  const t = e.state().turns[e.turn];
  assert.deepEqual(e.issued, { sessionRef: ids.ref, turn: e.turn, createdAt: t.createdAt, utterance: t.utterance });
  assert.equal(t.shown, undefined, "handle は shown を付けない");
  assert.equal("issued" in e.effect, false, "Effect に issued が無い");
  const effect = JSON.stringify(e.effect);
  assert.equal([e.issued.createdAt, e.issued.utterance].some((v) => effect.includes(v)), false, "Effect に参照の値が無い");
});

test("shown-issued-only-index: 印を発行しない案内（summary・印の保存の失敗の todo だけ）には参照が無い", async () => {
  const dir = mkdtempSync(join(tmpdir(), "isac-shown-"));
  dirs.push(dir);
  const paths = statePaths(dir);
  const summary = await handleDetailed({ ...handleContext(paths, ids), mode: "summary" }, simplePorts(["abcd1234"]), event("s1", humanBody()));
  assert.equal(summary.effect.guidance?.mode, "summary");
  assert.equal(summary.issued, undefined);
  const ports = { ...simplePorts(["abcd1234"]), context: async () => ({ kind: "ok" as const, todos: [{ id: "t1", content: "T", review_flag: null }], reviewIds: [], memories: [] }) };
  const failed = await handleDetailed(handleContext(paths, ids, { issueWrite: { failWrite: true } }), ports, event("s1", humanBody()));
  assert.equal(failed.effect.guidance?.mode, "todos");
  assert.equal(failed.issued, undefined);
});

// ---- 遷移 ----

test("shown-confirm: 同じ発行にだけ shown を付け、updatedAt は変えない。付いていれば同じオブジェクトを返す", async () => {
  const e = await issued();
  const s = e.state();
  assert.equal(sameIssue(s, e.issued), s.turns[e.turn]);
  const next = confirmGuidance(s, e.issued);
  assert.equal(next.turns[e.turn].shown, true);
  assert.equal(next.turns[e.turn].updatedAt, s.turns[e.turn].updatedAt);
  assert.equal(next.updatedAt, s.updatedAt);
  assert.deepEqual({ ...next.turns[e.turn], shown: undefined }, { ...s.turns[e.turn], shown: undefined });
  assert.equal(confirmGuidance(next, e.issued), next);
});

test("shown-record: recordGuidanceShown は保存した印に shown を付けて true。2 回目も true で書き直さない", async () => {
  const e = await issued();
  const before = e.state();
  assert.equal(await recordGuidanceShown(shownCtx(e.paths), e.issued), true);
  const after = e.state();
  assert.equal(after.turns[e.turn].shown, true);
  assert.equal(after.turns[e.turn].updatedAt, before.turns[e.turn].updatedAt);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.deepEqual([after.latest, Object.keys(after.turns)], [before.latest, Object.keys(before.turns)]);
  const text = raw(e);
  // 書き直せば（同じ内容でも）一時ファイルの置換で inode が変わる
  const ino = statSync(sessionFile(e)).ino;
  assert.equal(await recordGuidanceShown(shownCtx(e.paths), e.issued), true);
  assert.equal(raw(e), text);
  assert.equal(statSync(sessionFile(e)).ino, ino, "書き直さない");
});

test("shown-other-issue: 同じ 8 桁で createdAt だけ・utterance だけ・sessionRef が違う発行と、無い印には付けない", async () => {
  const e = await issued();
  const s = e.state();
  const others = {
    createdAt: { ...e.issued, createdAt: new Date(T0 + 1).toISOString() },
    utterance: { ...e.issued, utterance: "f".repeat(32) },
    sessionRef: { ...e.issued, sessionRef: "d".repeat(64) },
    turn: { ...e.issued, turn: "ffff0000" },
  };
  for (const [name, r] of Object.entries(others)) {
    assert.equal(sameIssue(s, r), null, name);
    assert.equal(confirmGuidance(s, r), s, name);
    const text = raw(e);
    assert.equal(await recordGuidanceShown(shownCtx(e.paths), r), false, name);
    assert.equal(raw(e), text, `${name}: 状態を変えない`);
  }
  // キーと中の turn が違う印は、そのキーの発行とはみなさない（別のキーに書き足さない）
  const moved = { ...s, turns: { ffff0000: s.turns[e.turn] } };
  assert.equal(sameIssue(moved, { ...e.issued, turn: "ffff0000" }), null);
  // ファイル名の参照と違う sessionRef を中に持つ状態には付けない
  const other = "d".repeat(64);
  writeSession(e.paths, other, s);
  assert.equal(await recordGuidanceShown(shownCtx(e.paths), { ...e.issued, sessionRef: other }), false);
  assert.equal((readSession(e.paths, other) as { value: SessionState }).value.turns[e.turn].shown, undefined);
});

test("shown-after-finalize: 先に Stop が missing で確定した印にも付き、status・finalizedAt・send・updatedAt は変わらない", async () => {
  const e = await issued();
  const ctx = handleContext(e.paths, ids, { now: () => T0 + 1000 });
  const first = await handleDetailed(ctx, simplePorts(["ffffffff"]), event("s1", stopBody()));
  assert.equal(first.effect.block?.reason, "find");
  await handleDetailed(ctx, simplePorts(["ffffffff"]), event("s1", stopBody()));
  const before = e.state();
  assert.equal(before.turns[e.turn].status, "missing", "試験の前提");
  assert.equal(await recordGuidanceShown(shownCtx(e.paths), e.issued), true);
  const after = e.state();
  const { shown, ...rest } = after.turns[e.turn];
  assert.equal(shown, true);
  assert.deepEqual(rest, before.turns[e.turn]);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(after.turns[e.turn].send, "queued");
});

// ---- ターン付きの操作は表示の証拠にしない ----

const SAME_ID: Identity = { principal: BIND.principal, userId: "u1", teamId: BIND.teamId, sharedAdmin: false };
type Handler = (url: string) => Response;
const jsonRes = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
function turnCtx(e: Env, handler: Handler, over: Partial<TurnContext> = {}): TurnContext {
  const fetchFn = (async (url: unknown) => handler(String(url))) as typeof fetch;
  const client = createClient({ baseUrl: URL_, apiKey: null, fetch: fetchFn, deadline: Date.now() + 10_000, now: Date.now, actor: "agent:claude-code" });
  return {
    projectId: "demo", projectSource: "local", client, agent: "claude-code", writable: true, mask: async (t) => t,
    sessionRef: ids.ref, httpSessionId: "s1", paths: e.paths, binding: () => ({ ...BIND }),
    identity: async () => SAME_ID, localIdentity: () => SAME_ID, stillValid: () => true, revoke: async () => {},
    lock: { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), pollMs: 2 }, maxWaitMs: 2000,
    deadline: Date.now() + 60_000, now: () => T0 + 1000, diag: () => {}, ...over,
  };
}
const codeOf = (r: TurnResult): string => (r.response.ok ? "OK" : (r.response as { error: { code: string } }).error.code);
const req = {
  find: (turn: string) => ({ v: 1, op: "find", input: { scenes: ["design"], query: "接続先", turn } }),
  read: (turn: string) => ({ v: 1, op: "read", input: { id: "m1", turn } }),
  report: (turn: string) => ({ v: 1, op: "report", input: { turn, use: ["m1"], skip: [], unread: "rest" } }),
  none: (turn: string) => ({ v: 1, op: "none", input: { turn } }),
};
const found: Handler = () => jsonRes({ scene: [HIT], extra: [] });
const empty: Handler = () => jsonRes({ scene: [], extra: [] });
const broken: Handler = () => jsonRes({ error: "x" }, 503);
const readRow: Handler = () => jsonRes(ROW);

/** 印の操作の並び。それぞれ期待の応答コードも確かめる（操作が実際にその経路を通ったことを示す）。 */
const FLOWS: Record<string, { op: keyof typeof req; handler?: Handler; over?: Partial<TurnContext>; code: string }[]> = {
  "find-read-report": [{ op: "find", handler: found, code: "OK" }, { op: "read", handler: readRow, code: "OK" }, { op: "report", code: "OK" }],
  "empty-find": [{ op: "find", handler: empty, code: "OK" }],
  "none": [{ op: "none", code: "OK" }],
  "find-failure": [{ op: "find", handler: broken, code: "UNAVAILABLE" }],
  "conflict": [{ op: "report", code: "CONFLICT" }],
  "denied": [{ op: "find", over: { binding: () => ({ ...BIND, url: "http://other.test" }) }, code: "DENIED" }],
};

async function runFlow(e: Env, name: string, after: (at: string) => void): Promise<void> {
  for (const step of FLOWS[name]) {
    const r = await executeTurn(turnCtx(e, step.handler ?? found, step.over), req[step.op](e.turn));
    assert.equal(codeOf(r), step.code, `${name}: ${step.op} ${JSON.stringify(r.response)}`);
    after(`${name}: ${step.op} の直後`);
  }
}

test("shown-by-operation: 見出しのある find・空の find・report・none・read・失敗のどの操作でも shown は付かない", async () => {
  for (const name of Object.keys(FLOWS)) {
    const e = await issued();
    await runFlow(e, name, (at) => assert.equal(e.state().turns[e.turn].shown, undefined, at));
  }
});

test("shown-by-operation: 先に shown が付いていれば、どの操作の後も残る", async () => {
  for (const name of Object.keys(FLOWS)) {
    const e = await issued();
    assert.equal(await recordGuidanceShown(shownCtx(e.paths), e.issued), true);
    await runFlow(e, name, (at) => assert.equal(e.state().turns[e.turn].shown, true, at));
  }
});

// ---- 排他と書き込みの失敗 ----

test("shown-lock-budget: セッションの鍵が取れなければ、待ちの予算と呼び出しの期限の短い方で打ち切り、時間切れの診断を 1 件残して false", async () => {
  for (const [label, maxWaitMs, left, want] of [["予算", 200, 60_000, 200], ["期限", 200, 50, 50], ["期限切れ", 200, -1, 0]] as const) {
    const e = await issued();
    const text = raw(e);
    const release = hold(lockFile(e.paths, "session", ids.ref));
    let t = 1_000_000;
    const diags: { op: string; reason: string }[] = [];
    try {
      const ok = await recordGuidanceShown(shownCtx(e.paths, {
        lock: { now: () => t, sleep: async (ms) => { t += ms; }, pollMs: 20 },
        maxWaitMs, deadline: 1_000_000 + left, diag: (d) => diags.push(d),
      }), e.issued);
      assert.equal(ok, false, label);
    } finally { release(); }
    assert.equal(t - 1_000_000, want, `${label}: 待った時間`);
    assert.deepEqual(diags.map((d) => d.reason), ["LOCK_TIMEOUT"], label);
    assert.equal(raw(e), text, `${label}: 状態を変えない`);
  }
});

test("shown-write-failure: 書けなければ false で、例外を出さず、状態は前のまま", async () => {
  const e = await issued();
  const text = raw(e);
  const r = await withWriteFaults(["efbig"], () => recordGuidanceShown(shownCtx(e.paths), e.issued));
  assert.equal(r.error, undefined);
  assert.equal(r.value, false);
  assert.ok(r.log.targeted > 0, "試験の前提: 書き込みに当たった");
  assert.equal(raw(e), text);
});

test("shown-absent-or-corrupt: セッションが無い・壊れているなら false で、何も作らない", async () => {
  const e = await issued();
  rmSync(sessionFile(e));
  assert.equal(await recordGuidanceShown(shownCtx(e.paths), e.issued), false);
  assert.throws(() => readFileSync(sessionFile(e)), /ENOENT/);
  writeFileSync(sessionFile(e), "{broken");
  assert.equal(await recordGuidanceShown(shownCtx(e.paths), e.issued), false);
});

// ---- 形の検査 ----

test("shown-shape: shown は無いか true だけ。false・null・\"true\"・1 は壊れた形", async () => {
  const e = await issued();
  const s = e.state();
  const withShown = (v: unknown) => ({ ...s, turns: { [e.turn]: { ...s.turns[e.turn], shown: v } } });
  assert.equal(checkSession(s), "ok");
  assert.equal(checkSession(withShown(true)), "ok");
  for (const v of [false, null, "true", 1, {}]) assert.equal(checkSession(withShown(v)), "corrupt", JSON.stringify(v));
  writeFileSync(sessionFile(e), JSON.stringify(withShown(false)));
  assert.equal(peekSession(e.paths, ids.ref).kind, "corrupt");
});

// ---- 標準出力への書き込み ----

const sink = (fail: Error | null) => new Writable({ write(_c, _e, cb) { cb(fail); } });

test("write-stdout: 書けたら true、書き込みの失敗・破棄済み・同期の例外は false で、未処理の error を残さない", async () => {
  const written: string[] = [];
  const ok = new Writable({ write(c, _e, cb) { written.push(String(c)); cb(); } });
  assert.equal(await writeStdout(ok, "案内"), true);
  assert.deepEqual(written, ["案内"]);
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);
  try {
    assert.equal(await writeStdout(sink(Object.assign(new Error("EPIPE"), { code: "EPIPE" })), "x"), false);
    const destroyed = sink(null);
    destroyed.destroy();
    assert.equal(await writeStdout(destroyed, "x"), false);
    const throws = { on() { return this; }, write() { throw new Error("sync"); } } as unknown as NodeJS.WritableStream;
    assert.equal(await writeStdout(throws, "x"), false);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(uncaught, []);
  } finally {
    process.removeListener("uncaughtException", onUncaught);
  }
});

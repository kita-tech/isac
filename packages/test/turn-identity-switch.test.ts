// 同じ sessionId での本人の切り替えと、startup/clear の会話全体のリセット（Phase 3C 決めること 1・食い違い 6）。
// Astra の #207 の probe.ts の 4 通り: A が m1 を見せて報告 → A の clear の 2 段目が時間切れ → B の「なし／人の発言／startup／clear」
// → A の人の発言と find。どれでも A の表示の履歴は clear の分だけ 1 回リセットされ、m1 をもう一度見せる。
// 区切りは Adapter と同じく、前半（beginBoundary）→ 前半の結果を渡した handle の順で呼ぶ。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();
const { DatabaseSync } = await import("node:sqlite");

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beginBoundary, handle, type ContextResult, type HandleContext, type HandlePorts } from "../runtime/src/turn/handle";
import type { Capabilities, Effect, EventBody, EventV1, SessionBinding, SessionState } from "../runtime/src/turn/model";
import { principalKey, routeIndex, sessionRef } from "../runtime/src/turn/ids";
import { lockFile, readSession, statePaths, writeSession, type StatePaths } from "../runtime/src/turn/store";
import { applyFind, applyReport } from "../runtime/src/turn/transition";

const T0 = Date.parse("2026-12-15T00:00:00Z");
const ORIGIN_HASH = "o1";
const CAPS: Capabilities = {
  sessionStart: true, userMessage: true, toolEvents: false, transcript: false, turnEnd: true, turnCommands: true,
  blockCompletion: true, contextInjection: true,
};
const EMPTY: ContextResult = { kind: "ok", todos: [], reviewIds: [], memories: [] };
const HIT_M1 = { id: "m1", headline: "接続先の決め方", review_flag: null, scenes: ["design" as const] };

const dirs: string[] = [];
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

type Who = { ctx: HandleContext; ports: HandlePorts; ref: string; paths: StatePaths; state(): SessionState | null };

/** 状態の置き場所 dir で、本人 principal として動く Adapter の 1 人分。 */
function who(dir: string, principal: string, turns: string[]): Who {
  const b: SessionBinding = {
    url: "http://stub.test", keyFingerprint: "fp1", originHash: ORIGIN_HASH, agent: "claude-code", projectId: "demo", principal, teamId: null,
  };
  const paths = statePaths(dir);
  const ref = sessionRef({ url: b.url, principal, projectId: "demo", agent: "claude-code", sessionId: "s1" });
  const seq = [...turns];
  const ports: HandlePorts = {
    binding: async () => ({ ...b }),
    context: async () => EMPTY,
    mask: async (t) => t,
    random8: () => (seq.length > 1 ? seq.shift()! : seq[0]),
  };
  const ctx: HandleContext = {
    paths, capabilities: CAPS, mode: "index", routeIndex: routeIndex("claude-code", "s1"),
    session: { ref, principalKey: principalKey(b), httpSessionId: "s1", projectId: "demo" }, origin: "/synthetic/origin-a",
    originHash: ORIGIN_HASH, combo: "c1", gen: { start: "g1", now: () => "g1" }, stillValid: () => true, skipUsage: false, promptGen: null, now: () => T0, deadline: Date.now() + 60_000,
    lock: { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), pollMs: 2 }, maxWaitMs: 30, diag: () => {},
  };
  return { ctx, ports, ref, paths, state: () => { const r = readSession(paths, ref); return r.kind === "ok" ? r.value : null; } };
}

const ev = (body: EventBody): EventV1 => ({ v: 1, agent: "claude-code", sessionId: "s1", projectId: "demo", occurredAt: new Date(T0).toISOString(), body });
const human = (text: string): EventBody => ({ kind: "user_message", text, origin: "human" });
const started = (reason: "startup" | "clear"): EventBody => ({ kind: "session_started", reason });

/** Adapter の流れ: 区切りの前半 → 前半の結果を渡した handle。前半で終われば null。 */
async function send(w: Who, body: EventBody): Promise<Effect | null> {
  const kind = body.kind === "user_message" ? "user_message" : (body as { reason: "startup" | "clear" }).reason;
  const { paths, routeIndex: ri, lock, maxWaitMs, diag, deadline, now } = w.ctx;
  const b = await beginBoundary({ paths, routeIndex: ri, lock, maxWaitMs, diag, deadline, now, originHash: ORIGIN_HASH }, kind);
  if (b === null || b.kind === "origin-mismatch") return null;
  return handle(w.ctx, w.ports, ev(body), { boundary: b });
}

function hold(file: string): { release(): void } {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=0");
  db.exec("BEGIN IMMEDIATE");
  return { release() { db.exec("ROLLBACK"); db.close(); } };
}

test("identity-switch-pending-reset: A の clear の 2 段目が時間切れの後、B のなし・人の発言・startup・clear のどれでも、A の表示の履歴は 1 回リセットされる", async () => {
  for (const between of ["none", "human", "startup", "clear"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "isac-switch-"));
    dirs.push(dir);
    const A = who(dir, "user:u1", ["aaaa0001", "aaaa0002"]);
    const B = who(dir, "user:u2", ["bbbb0001"]);
    assert.notEqual(A.ref, B.ref, "試験の前提（参照が違う）");
    // B が先にセッションを持ち、表示の履歴がある
    assert.equal((await send(B, human("B の発言")))?.guidance?.mode, "index", between);
    writeSession(B.paths, B.ref, { ...B.state()!, seen: ["m7"] });
    // A が m1 を見せて報告する
    const e = await send(A, human("A の発言"));
    const a1 = (e?.guidance as { turn: string }).turn;
    let s = applyFind(A.state()!, a1, { scene: [HIT_M1], extra: [] }, ["design"], T0).state;
    s = { ...s, seen: [...s.seen, "m1"] };
    const rep = applyReport(s, a1, { use: ["m1"], skip: [], unread: "rest" }, T0);
    assert.ok("state" in rep);
    writeSession(A.paths, A.ref, rep.state);
    // A の clear の 2 段目を時間切れにする
    const h = hold(lockFile(A.paths, "session", A.ref));
    try { assert.deepEqual(await send(A, started("clear")), { enqueue: [] }, between); } finally { h.release(); }
    assert.equal(A.state()!.displayGen, 0, `${between}: 試験の前提（2 段目は当たっていない）`);
    // B の処理
    if (between === "human") await send(B, human("B の次の発言"));
    if (between === "startup" || between === "clear") await send(B, started(between));
    // A の人の発言と find
    const r = await send(A, human("A の次の発言"));
    assert.equal((r?.guidance as { turn: string }).turn, "aaaa0002", between);
    const a = A.state()!;
    assert.equal(a.displayGen, 1, `${between}: A の世代は clear の分だけ進む`);
    assert.deepEqual(a.seen, [], `${between}: A の seen は空`);
    assert.equal(a.turns[a1].status, "reported", between);
    const f = applyFind(a, "aaaa0002", { scene: [HIT_M1], extra: [] }, ["design"], T0);
    assert.deepEqual([f.shown.map((x) => x.id), f.seenCount], [["m1"], 0], `${between}: find は m1 を見せる`);
    // B: 区切りを処理したなら B にも当たる。何もしていなければまだ当たっていない（次の照合済みの処理で当たる）
    const bs = B.state()!;
    if (between === "none") {
      assert.deepEqual([bs.displayGen, bs.seen], [0, ["m7"]], between);
    } else {
      assert.deepEqual([bs.displayGen, bs.seen], [1, []], `${between}: B にも当たる`);
    }
  }
});

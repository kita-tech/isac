import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Hit } from "../runtime/src/types";
import { sessionRef, principalKey, routeIndex, keyFingerprint, pickTurn } from "../runtime/src/turn/ids";
import type { PrincipalTurns, SessionState } from "../runtime/src/turn/model";
import {
  DELAY_MS,
  DISPLAY_BUDGET,
  EXPIRE_MS,
  applyBoundaryReset,
  applyFind,
  applyFindFailure,
  applyNone,
  applyReport,
  beginHumanUtterance,
  commitShown,
  confirmGuidance,
  headlineLineBytes,
  issueTurn,
  onStop,
  pruneReservation,
  reconcileBinding,
  reserveTurn,
  startSession,
  sweep,
} from "../runtime/src/turn/transition";
import { buildUsageRequests } from "../runtime/src/turn/usage";

const T0 = Date.parse("2026-12-15T00:00:00Z");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function base(): SessionState {
  return {
    v: 1,
    sessionRef: "ref",
    binding: { url: "http://x", keyFingerprint: "none", originHash: "o", agent: "claude-code", projectId: "p", principal: "anonymous", teamId: null },
    httpSessionId: "s1",
    latest: null,
    displayGen: 1,
    seen: [],
    injected: [],
    turns: {},
    updatedAt: new Date(T0).toISOString(),
  };
}
const hit = (id: string, scenes: Hit["scenes"] = ["build"], headline = `h-${id}`): Hit => ({ id, headline, review_flag: null, scenes });
// Stop が止めるのは、Claude が見た（案内を出せた shown か検索済みの）今の世代の印だけなので、案内を出せた印として作る
const unshown = (turn = "aaaaaaaa", skipUsage = false): SessionState =>
  issueTurn(base(), turn, "u1", skipUsage, T0, { promptGen: "g1" });
const issued = (turn = "aaaaaaaa", skipUsage = false): SessionState => {
  const s = unshown(turn, skipUsage);
  return { ...s, turns: { [turn]: { ...s.turns[turn], shown: true } } };
};
function found(ids: string[], turn = "aaaaaaaa", s = issued(turn)) {
  return applyFind(s, turn, { scene: ids.map((i) => hit(i)), extra: [] }, ["build"], T0 + 1);
}
const rep = (use: string[], skip: string[] = [], unread: "rest" | string[] = "rest") => ({ use, skip, unread });
const err2 = (x: ReturnType<typeof applyReport>) => ("error" in x ? x.error : "OK");
function ok<T>(r: T): Exclude<T, { error: string }> {
  assert.ok(!(typeof r === "object" && r !== null && "error" in r), "unexpected error");
  return r as Exclude<T, { error: string }>;
}

test("session-ref", () => {
  const p = { url: "http://x", principal: "anonymous", projectId: "p", agent: "claude-code", sessionId: "s1" };
  assert.equal(sessionRef(p), sha(JSON.stringify(["http://x", "anonymous", "p", "claude-code", "s1"])));
  assert.notEqual(sessionRef(p), sessionRef({ ...p, agent: "s1", sessionId: "claude-code" }));
  assert.match(sessionRef(p), /^[0-9a-f]{64}$/);
  const q = { url: "http://x", principal: "user:a" };
  assert.equal(principalKey(q), sha(JSON.stringify(["http://x", "user:a"])));
  assert.notEqual(principalKey(q), principalKey({ url: "user:a", principal: "http://x" }));
  assert.equal(routeIndex("a", "b"), sha("a\nb"));
  assert.notEqual(routeIndex("a", "b"), routeIndex("b", "a"));
});

test("key-fingerprint", () => {
  const salt = Buffer.from("salt1");
  const f = keyFingerprint(salt, "sk-secret-key");
  assert.equal(f, keyFingerprint(salt, "sk-secret-key"));
  assert.notEqual(f, keyFingerprint(Buffer.from("salt2"), "sk-secret-key"));
  assert.notEqual(f, keyFingerprint(salt, "sk-other"));
  assert.ok(!f.includes("sk-secret-key"));
  assert.equal(keyFingerprint(salt, null), "none");
});

test("pick-turn", () => {
  const vals = ["aaaaaaaa", "bbbbbbbb", "cccccccc"];
  let i = 0;
  assert.equal(pickTurn(() => vals[i++], new Set(["aaaaaaaa", "bbbbbbbb"])), "cccccccc");
  assert.equal(i, 3);
  let n = 0;
  assert.equal(pickTurn(() => (n++, "aaaaaaaa"), new Set(["aaaaaaaa"])), null);
  assert.equal(n, 16);
});

/** 見出し 1 行がちょうど target バイトになる Hit（CR・LF・絵文字・要確認を含む）。 */
function sized(id: string, target: number): Hit {
  const h: Hit = { id, headline: "é🎉\r\n\nq", review_flag: "needs_review", scenes: ["build"] };
  const need = target - headlineLineBytes(h);
  assert.ok(need >= 0);
  return { ...h, headline: h.headline + "x".repeat(need) };
}

test("budget-boundary", () => {
  assert.equal(headlineLineBytes({ id: "m1", headline: "a\r\n\nb", review_flag: "needs_review", scenes: [] }), Buffer.byteLength("- a b (id: m1) ⚠️要確認\n", "utf8"));
  assert.equal(headlineLineBytes({ id: "m1", headline: "a", review_flag: "other", scenes: [] }), Buffer.byteLength("- a (id: m1)\n", "utf8"));
  for (const [sizes, count] of [[[8000, 8000, 7999], 3], [[8000, 8000, 8000], 3], [[8000, 8000, 8001], 2]] as const) {
    const hits = sizes.map((b, i) => sized(`m${i}`, b));
    const r = applyFind(issued(), "aaaaaaaa", { scene: hits, extra: [] }, ["build"], T0 + 1);
    assert.equal(r.shown.length, count, sizes.join(","));
    assert.equal(r.truncated, count < 3);
    assert.equal(r.state.turns.aaaaaaaa.overflow.length, 3 - count);
    assert.ok(r.shown.reduce((a, h) => a + headlineLineBytes(h), 0) <= DISPLAY_BUDGET);
  }
  // あふれた ID は次の find で返る。最初の超過より後の新規は小さくても返らず overflow
  const hits = [sized("m0", 20000), sized("m1", 5000), hit("m2")];
  const r1 = applyFind(issued(), "aaaaaaaa", { scene: hits, extra: [] }, ["build"], T0 + 1);
  assert.deepEqual(r1.shown.map((h) => h.id), ["m0"]);
  assert.deepEqual(r1.state.turns.aaaaaaaa.overflow, ["m1", "m2"]);
  assert.ok(!r1.state.turns.aaaaaaaa.candidates.includes("m1"));
  const s2 = commitShown(r1.state, "aaaaaaaa", ["m0"], r1.gen);
  const r2 = applyFind(s2, "aaaaaaaa", { scene: hits, extra: [] }, ["build"], T0 + 2);
  assert.deepEqual(r2.shown.map((h) => h.id), ["m1", "m2"]);
  assert.equal(r2.seenCount, 1);
});

test("seen-count-150", () => {
  const ids = Array.from({ length: 150 }, (_, i) => `m${i}`);
  let s = issued();
  s = { ...s, seen: ids.slice(0, 100) };
  const r = applyFind(s, "aaaaaaaa", { scene: ids.map((i) => hit(i)), extra: ids.slice(0, 120).map((i) => hit(i)) }, ["build"], T0 + 1);
  assert.equal(r.seenCount, 100);
  assert.equal(r.shown.length, 50);
  assert.equal(r.state.turns.aaaaaaaa.candidates.length, 150);
  // 予算を超えた後の既出 1 件は 1 回だけ数える
  const hs = [sized("n0", 20000), sized("n1", 5000), hit("old")];
  const r2 = applyFind({ ...issued(), seen: ["old"] }, "aaaaaaaa", { scene: hs, extra: [hit("old")] }, ["build"], T0 + 1);
  assert.equal(r2.seenCount, 1);
  assert.equal(r2.truncated, true);
  assert.ok(r2.state.turns.aaaaaaaa.candidates.includes("old"));
});

test("empty-vs-seen-only", () => {
  const r0 = found([]);
  assert.equal(r0.reportRequired, false);
  assert.equal(r0.state.turns.aaaaaaaa.emptyReport, true);
  assert.equal(r0.state.turns.aaaaaaaa.status, "exempt");
  const r1 = applyFind(r0.state, "aaaaaaaa", { scene: [hit("m1")], extra: [] }, ["build"], T0 + 2);
  assert.equal(r1.reportRequired, true);
  assert.equal(r1.state.turns.aaaaaaaa.emptyReport, false);
  assert.equal(r1.state.turns.aaaaaaaa.status, "open");
  assert.equal(r1.shown.length, 1);
  const s = { ...issued(), seen: ["m1", "m2"] };
  const r2 = applyFind(s, "aaaaaaaa", { scene: [hit("m1"), hit("m2")], extra: [] }, ["build"], T0 + 1);
  assert.equal(r2.seenCount, 2);
  assert.equal(r2.shown.length, 0);
  assert.equal(r2.reportRequired, true);
  // 前の find に候補あり、今回は一致なし
  const r3 = applyFind(r1.state, "aaaaaaaa", { scene: [], extra: [] }, ["build"], T0 + 3);
  assert.equal(r3.reportRequired, true);
  assert.equal(r3.seenCount, 0);
  assert.equal(r3.truncated, false);
});

test("matched-scenes", () => {
  const s = issued();
  const r = applyFind(
    s,
    "aaaaaaaa",
    { scene: [hit("a", ["build", "test"]), hit("n", [])], extra: [hit("a"), hit("e", ["review"])] },
    ["build"],
    T0 + 1,
  );
  const m = r.state.turns.aaaaaaaa.matched;
  assert.deepEqual(m.a, ["build"]);
  assert.deepEqual(m.n, ["none"]);
  assert.deepEqual(m.e, ["extra"]);
  // 再検索は和集合。通常の場面に一致したら extra を除く
  const r2 = applyFind(r.state, "aaaaaaaa", { scene: [hit("e", ["review"])], extra: [] }, ["review"], T0 + 2);
  assert.deepEqual(r2.state.turns.aaaaaaaa.matched.e, ["review"]);
  assert.deepEqual(r2.state.turns.aaaaaaaa.scenes, ["build", "review"]);
  const r3 = applyFind(r2.state, "aaaaaaaa", { scene: [hit("a", ["test"])], extra: [] }, ["test"], T0 + 3);
  assert.deepEqual(r3.state.turns.aaaaaaaa.matched.a, ["build", "test"]);

  // 場面のない項目が extra でも当たったときは、none と extra を両方残す（通常の場面ではないため）
  const r4 = applyFind(r3.state, "aaaaaaaa", { scene: [], extra: [hit("n", [])] }, ["build"], T0 + 4);
  assert.deepEqual(r4.state.turns.aaaaaaaa.matched.n, ["none", "extra"]);
});

test("retry-after-report", () => {
  const r = found(["m1", "m2"]);
  const rp = ok(applyReport(r.state, "aaaaaaaa", rep(["m1"]), T0 + 2));
  assert.ok(rp.state.turns.aaaaaaaa.report);
  const f = applyFindFailure(rp.state, "aaaaaaaa", T0 + 3);
  assert.equal(f.reportRequired, false);
  assert.equal(f.state, rp.state);
  assert.ok(f.state.turns.aaaaaaaa.report);
  const again = applyFind(rp.state, "aaaaaaaa", { scene: [], extra: [] }, ["build"], T0 + 4);
  assert.equal(again.reportRequired, true);
  assert.equal(again.state.turns.aaaaaaaa.report, null);
  // 報告前の失敗は要る
  assert.equal(applyFindFailure(r.state, "aaaaaaaa", T0 + 3).reportRequired, true);
  // 初回の失敗は免除。印が無ければ不明
  const e = applyFindFailure(issued(), "aaaaaaaa", T0 + 1);
  assert.equal(e.reportRequired, false);
  assert.equal(e.state.turns.aaaaaaaa.status, "exempt");
  assert.equal(applyFindFailure(issued(), "zzzzzzzz", T0 + 1).reportRequired, null);
  // 空報告済みは維持
  const empty = found([]);
  assert.equal(applyFindFailure(empty.state, "aaaaaaaa", T0 + 5).reportRequired, false);
});

test("report-validation", () => {
  const r = found(["m1", "m2", "m3"]);
  const s = r.state;
  const err = (x: ReturnType<typeof applyReport>) => ("error" in x ? x.error : "OK");
  const u = applyReport(s, "aaaaaaaa", rep(["zz"]), T0 + 2);
  assert.equal(err(u), "UNKNOWN_ID");
  assert.equal(err(applyReport(s, "aaaaaaaa", rep(["m1"], ["m1"]), T0 + 2)), "OVERLAP");
  assert.equal(err(applyReport(s, "aaaaaaaa", rep(["m1"], ["m2"], ["m3", "m1"]), T0 + 2)), "OVERLAP");
  assert.equal(err(applyReport(s, "aaaaaaaa", rep(["m1"], ["m2"], ["m3"]), T0 + 2)), "OK");
  assert.equal(err(applyReport(s, "aaaaaaaa", rep(["m1"], ["m2"], []), T0 + 2)), "UNCOVERED");
  assert.equal(err(applyReport(s, "aaaaaaaa", rep(["m1"], [], "rest"), T0 + 2)), "OK");
  assert.equal(err(applyReport(s, "zzzzzzzz", rep([]), T0 + 2)), "CLOSED");
  assert.equal(err(applyReport(issued(), "aaaaaaaa", rep([]), T0 + 2)), "NOT_SEARCHED");
  for (const bad of [rep(["zz"]), rep(["m1"], ["m1"]), rep(["m1"], [], [])]) {
    const x = applyReport(s, "aaaaaaaa", bad, T0 + 2);
    assert.ok("error" in x);
  }
  // 確定済み
  const closed = onStop(ok(applyReport(s, "aaaaaaaa", rep(["m1"]), T0 + 2)).state, { canBlock: true, turnCommands: true, utteranceOk: true, routeStopTurn: "aaaaaaaa", promptGen: "g1" }, T0 + 3).state;
  assert.equal(closed.turns.aaaaaaaa.status, "reported");
  assert.equal(err(applyReport(closed, "aaaaaaaa", rep(["m1"]), T0 + 4)), "CLOSED");
  // 空の find の後（空報告・未確定）は受ける。none だけの印は検索前、失敗による免除は確定扱い
  assert.equal(err(applyReport(found([]).state, "aaaaaaaa", rep([]), T0 + 4)), "OK");
  assert.equal(err(applyReport(ok(applyNone(issued(), "aaaaaaaa", T0 + 1)).state, "aaaaaaaa", rep([]), T0 + 4)), "NOT_SEARCHED");
  assert.equal(err(applyReport(applyFindFailure(issued(), "aaaaaaaa", T0 + 1).state, "aaaaaaaa", rep([]), T0 + 4)), "CLOSED");
  // 過去の発言で提示済み（seen）で今回の候補でない ID は use / skip に使える
  const sp = { ...s, seen: ["old1", "old2"] };
  const okUse = ok(applyReport(sp, "aaaaaaaa", rep(["old1", "m1"], ["old2"]), T0 + 2));
  assert.deepEqual(okUse.state.turns.aaaaaaaa.report?.use, ["old1", "m1"]);
  assert.deepEqual(okUse.state.turns.aaaaaaaa.report?.skip, ["old2"]);
  assert.equal(err(applyReport(sp, "aaaaaaaa", rep(["m1"], ["old1"], ["m2", "m3"]), T0 + 2)), "OK");
  // 候補でも seen でもない ID、seen だけの ID を unread に書く、は UNKNOWN_ID
  assert.equal(err(applyReport(sp, "aaaaaaaa", rep(["nope"]), T0 + 2)), "UNKNOWN_ID");
  assert.equal(err(applyReport(sp, "aaaaaaaa", rep(["m1"], [], ["old1", "m2", "m3"]), T0 + 2)), "UNKNOWN_ID");
  assert.equal(err(applyReport(sp, "aaaaaaaa", rep(["old1"], ["old2"], ["m1", "m2"]), T0 + 2)), "UNCOVERED");
  // 入力は書き換えない
  assert.equal(s.turns.aaaaaaaa.report, null);
  // 提出済みでも確定前は再提出できる
  const first = ok(applyReport(s, "aaaaaaaa", rep(["m1"]), T0 + 2));
  const second = ok(applyReport(first.state, "aaaaaaaa", rep(["m2"]), T0 + 3));
  assert.deepEqual(second.state.turns.aaaaaaaa.report?.use, ["m2"]);
});

test("report-after-empty-find: 空の find の後でも、過去に提示した ID の報告を受け、Stop で items つきの reported に確定する", () => {
  const stop = { canBlock: true, turnCommands: true, utteranceOk: true, routeStopTurn: "aaaaaaaa", promptGen: "g1" };
  // 案内を出せたことを記録する前の印から始める（送らないことと、記録した後に本文になることを確かめる）
  const empty = { ...found([], "aaaaaaaa", unshown()).state, seen: ["old1", "old2"] };
  assert.equal(err2(applyReport(empty, "aaaaaaaa", rep(["nope"]), T0 + 2)), "UNKNOWN_ID");
  assert.equal(err2(applyReport(empty, "aaaaaaaa", rep([], [], ["old1"]), T0 + 2)), "UNKNOWN_ID");
  const r = ok(applyReport(empty, "aaaaaaaa", rep(["old1"]), T0 + 2)).state;
  const t = r.turns.aaaaaaaa;
  assert.deepEqual([t.status, t.emptyReport, t.report?.use], ["open", false, ["old1"]]);
  // 確定前は再提出できる。none は報告を保つ
  const again = ok(applyReport(r, "aaaaaaaa", rep(["old1"], ["old2"]), T0 + 3)).state;
  assert.deepEqual(again.turns.aaaaaaaa.report?.skip, ["old2"]);
  const n = ok(applyNone(again, "aaaaaaaa", T0 + 4));
  assert.deepEqual([n.recorded, n.reportRequired, n.state], [false, false, again]);
  const done = onStop(again, stop, T0 + 5);
  assert.equal(done.block, undefined);
  const ft = done.state.turns.aaaaaaaa;
  assert.deepEqual([ft.status, ft.send, done.state.latest], ["reported", "queued", null]);
  assert.deepEqual(done.state.injected, ["old1", "old2"]);
  // 案内を出せたことを記録していない印は送らない。記録した後で本文になる
  assert.deepEqual(buildUsageRequests([{ target: "x", state: done.state, turn: ft }]), []);
  const shown = confirmGuidance(done.state, { sessionRef: "ref", turn: "aaaaaaaa", createdAt: ft.createdAt, utterance: ft.utterance });
  const body = buildUsageRequests([{ target: "x", state: shown, turn: shown.turns.aaaaaaaa }])[0].body.turns[0];
  assert.deepEqual([body.status, body.matched, body.items], ["reported", [], [{ memory_id: "old1", outcome: "used" }, { memory_id: "old2", outcome: "skipped" }]]);
  // 再度の空の find は報告を保ち、確定でも items が残る
  const refind = applyFind(again, "aaaaaaaa", { scene: [], extra: [] }, ["build"], T0 + 4).state;
  assert.deepEqual(onStop(refind, stop, T0 + 5).state.turns.aaaaaaaa.report?.use, ["old1"]);
  // 区切り・巡回でも報告ありとして確定する
  assert.equal(beginHumanUtterance(again, T0 + 5).turns.aaaaaaaa.status, "reported");
  const detached = { ...again, latest: null };
  assert.equal(sweep(detached, T0 + 3 + DELAY_MS + 1).state.turns.aaaaaaaa.status, "reported");
  // 一度止めた後の空の find と報告は forced
  const b = onStop(issued(), stop, T0 + 1);
  assert.equal(b.block?.reason, "find");
  const bf = { ...applyFind(b.state, "aaaaaaaa", { scene: [], extra: [] }, ["build"], T0 + 2).state, seen: ["old1"] };
  const br = ok(applyReport(bf, "aaaaaaaa", rep(["old1"]), T0 + 3)).state;
  const bt = onStop(br, stop, T0 + 4).state.turns.aaaaaaaa;
  assert.deepEqual([bt.status, bt.report?.use], ["forced", ["old1"]]);
});

test("none-table", () => {
  // 初回で候補なし
  const a = ok(applyNone(issued(), "aaaaaaaa", T0 + 1));
  assert.deepEqual([a.recorded, a.reportRequired], [true, false]);
  assert.equal(a.state.turns.aaaaaaaa.status, "exempt");
  assert.equal(a.state.turns.aaaaaaaa.emptyReport, true);
  // 候補あり・報告前
  const b = ok(applyNone(found(["m1"]).state, "aaaaaaaa", T0 + 2));
  assert.deepEqual([b.recorded, b.reportRequired], [false, true]);
  // 候補あり・報告済み
  const withReport = ok(applyReport(found(["m1"]).state, "aaaaaaaa", rep(["m1"]), T0 + 2)).state;
  const c = ok(applyNone(withReport, "aaaaaaaa", T0 + 3));
  assert.deepEqual([c.recorded, c.reportRequired], [false, false]);
  assert.equal(c.state, withReport);
  // 2 回目の none は記録しない
  const d = ok(applyNone(a.state, "aaaaaaaa", T0 + 3));
  assert.deepEqual([d.recorded, d.reportRequired], [false, false]);
  // 確定済み・印なし
  assert.deepEqual(applyNone(issued(), "zzzzzzzz", T0), { error: "CLOSED" });
  const stopped = onStop(withReport, { canBlock: true, turnCommands: true, utteranceOk: true, routeStopTurn: "aaaaaaaa", promptGen: "g1" }, T0 + 4).state;
  assert.deepEqual(applyNone(stopped, "aaaaaaaa", T0 + 5), { error: "CLOSED" });
});

const STOP = { canBlock: true, turnCommands: true, utteranceOk: true, routeStopTurn: "aaaaaaaa", promptGen: "g1" };

test("stop-once", () => {
  const s = found(["m1"]).state;
  const r1 = onStop(s, STOP, T0 + 2);
  assert.deepEqual(r1.block, { turn: "aaaaaaaa", reason: "report" });
  assert.equal(r1.state.turns.aaaaaaaa.blocked, true);
  assert.equal(r1.state.turns.aaaaaaaa.status, "open");
  assert.equal(r1.state.latest, "aaaaaaaa");
  const r2 = onStop(r1.state, STOP, T0 + 3);
  assert.equal(r2.block, undefined);
  assert.equal(r2.state.turns.aaaaaaaa.status, "missing");
  assert.equal(r2.state.turns.aaaaaaaa.send, "queued");
  assert.equal(r2.state.latest, null);
  // 検索前は find
  assert.equal(onStop(issued(), STOP, T0 + 1).block?.reason, "find");
  // 止められない・コマンドが使えない
  for (const a of [{ ...STOP, canBlock: false }, { ...STOP, turnCommands: false }]) {
    const r = onStop(s, a, T0 + 2);
    assert.equal(r.block, undefined);
    assert.equal(r.state.turns.aaaaaaaa.status, "missing");
  }
  // utteranceOk:false は何もしない
  const n = onStop(s, { ...STOP, utteranceOk: false }, T0 + 2);
  assert.equal(n.state, s);
  assert.equal(n.block, undefined);
  // 報告あり: 一度も止めていなければ reported、止めた後なら forced
  const withRep = ok(applyReport(s, "aaaaaaaa", rep(["m1"]), T0 + 2)).state;
  assert.equal(onStop(withRep, STOP, T0 + 3).state.turns.aaaaaaaa.status, "reported");
  const blocked = onStop(s, STOP, T0 + 2).state;
  const late = ok(applyReport(blocked, "aaaaaaaa", rep(["m1"]), T0 + 3)).state;
  const fin = onStop(late, STOP, T0 + 4);
  assert.equal(fin.state.turns.aaaaaaaa.status, "forced");
  assert.equal(fin.state.latest, null);
  // 失敗による免除は確定も block もせず、latest から外すだけ（空報告は下の empty-report-finalize で reported に確定する）。
  // 通信中だった find の成功で後から開き直っても、次の Stop の対象に戻さないため（Astra 指摘 7）
  const ex = applyFindFailure(issued(), "aaaaaaaa", T0 + 1).state;
  assert.equal(ex.turns.aaaaaaaa.status, "exempt");
  const exStop = onStop(ex, STOP, T0 + 3);
  assert.equal(exStop.block, undefined);
  assert.deepEqual(exStop.state, { ...ex, latest: null });
  // skipUsage の確定は send:skip
  const sk = onStop(found(["m1"], "aaaaaaaa", issued("aaaaaaaa", true)).state, { ...STOP, canBlock: false }, T0 + 2);
  assert.equal(sk.state.turns.aaaaaaaa.send, "skip");
});

test("empty-report-finalize: 空報告（空の find・none）の印は報告ありとして reported で確定し送信待ちにする。失敗による免除は確定しない", () => {
  const emptyFind = found([]).state;
  const none = ok(applyNone(issued(), "aaaaaaaa", T0 + 1)).state;
  const failed = applyFindFailure(issued(), "aaaaaaaa", T0 + 1).state;
  assert.equal(emptyFind.turns.aaaaaaaa.status, "exempt");
  assert.equal(none.turns.aaaaaaaa.status, "exempt");
  for (const [name, s] of [["空の find", emptyFind], ["none", none]] as const) {
    // 1. Stop（turn_ended、報告あり）: block せずに reported、latest を外す
    const st = onStop(s, STOP, T0 + 2);
    assert.equal(st.block, undefined, name);
    assert.deepEqual([st.state.turns.aaaaaaaa.status, st.state.turns.aaaaaaaa.send, st.state.latest], ["reported", "queued", null], name);
    // 送信禁止の印は確定だけ
    const sk = s === emptyFind ? found([], "aaaaaaaa", issued("aaaaaaaa", true)).state : ok(applyNone(issued("aaaaaaaa", true), "aaaaaaaa", T0 + 1)).state;
    assert.equal(onStop(sk, STOP, T0 + 2).state.turns.aaaaaaaa.send, "skip", name);
    // 2. 人の発言・startup・clear の区切り: 直前の報告として確定する
    for (const d of [beginHumanUtterance(s, T0 + 2), startSession(s, "startup", T0 + 2), startSession(s, "clear", T0 + 2)]) {
      assert.deepEqual([d.turns.aaaaaaaa.status, d.turns.aaaaaaaa.send, d.latest], ["reported", "queued", null], name);
    }
    // 3. 24 時間を超えた巡回: 報告ありとして reported（interrupted にしない）。ちょうど 24 時間は未確定
    const detached = { ...s, latest: null };
    assert.equal(sweep(detached, T0 + 1 + DELAY_MS).state, detached, name);
    const sw = sweep(detached, T0 + 1 + DELAY_MS + 1);
    assert.deepEqual([sw.state.turns.aaaaaaaa.status, sw.interrupted], ["reported", 0], name);
  }
  // 失敗による免除は、Stop・区切り・巡回のどれでも確定しない
  assert.deepEqual(onStop(failed, STOP, T0 + 2).state, { ...failed, latest: null });
  assert.equal(beginHumanUtterance(failed, T0 + 2).turns.aaaaaaaa.status, "exempt");
  assert.equal(sweep({ ...failed, latest: null }, T0 + 1 + DELAY_MS + 1).state.turns.aaaaaaaa.status, "exempt");
  // 空報告の後に候補が見つかれば空報告を外し、報告が要る（Stop は report で止める）
  const reopened = found(["m1"], "aaaaaaaa", emptyFind);
  assert.equal(reopened.reportRequired, true);
  assert.equal(onStop(reopened.state, STOP, T0 + 3).block?.reason, "report");
  // 空報告済みの印への none は recorded:false
  assert.deepEqual(ok(applyNone(none, "aaaaaaaa", T0 + 2)).recorded, false);
});

test("none-after-auto-empty-report: 候補 0 件の find による自動の空報告の後の none は、状態を変えず recorded:false・report_required:false（IF-01 の報告要否の表）", () => {
  const empty = found([]);
  assert.equal(empty.reportRequired, false);
  const t = empty.state.turns.aaaaaaaa;
  assert.deepEqual([t.status, t.emptyReport, t.searched], ["exempt", true, true]);
  const n = ok(applyNone(empty.state, "aaaaaaaa", T0 + 2));
  assert.deepEqual([n.recorded, n.reportRequired], [false, false]);
  assert.equal(n.state, empty.state);
});

test("empty-success-and-failure-order: 同じ印の空の成功と失敗は、どちらの順に終わっても空報告の免除で false になる（IF-01 の通信後の取り直しの規則）", () => {
  // 失敗が先 → 空の成功: 失敗による免除を空報告の免除に置き換える
  const failed = applyFindFailure(issued(), "aaaaaaaa", T0 + 1);
  assert.deepEqual([failed.reportRequired, failed.state.turns.aaaaaaaa.status, failed.state.turns.aaaaaaaa.emptyReport], [false, "exempt", false]);
  const thenEmpty = found([], "aaaaaaaa", failed.state);
  assert.equal(thenEmpty.reportRequired, false);
  const a = thenEmpty.state.turns.aaaaaaaa;
  // 空の成功が先 → 失敗: 空報告の免除を保ち、状態を変えない
  const empty = found([]).state;
  const thenFailed = applyFindFailure(empty, "aaaaaaaa", T0 + 2);
  assert.equal(thenFailed.reportRequired, false);
  assert.equal(thenFailed.state, empty);
  const b = thenFailed.state.turns.aaaaaaaa;
  for (const x of [a, b]) assert.deepEqual([x.status, x.emptyReport, x.searched, x.candidates], ["exempt", true, true, []]);
});

test("stop-requires-route-final", () => {
  const s = found(["m1"]).state;
  const withRep = ok(applyReport(s, "aaaaaaaa", rep(["m1"]), T0 + 2)).state;
  for (const st of [s, withRep]) {
    for (const route of [null, "bbbbbbbb"]) {
      const r = onStop(st, { ...STOP, routeStopTurn: route }, T0 + 3);
      assert.equal(r.state, st);
      assert.equal(r.block, undefined);
    }
  }
  assert.equal(onStop(s, STOP, T0 + 3).block?.reason, "report");
  assert.equal(onStop(withRep, STOP, T0 + 3).state.turns.aaaaaaaa.status, "reported");
  // 遅延の report は経路に関係なく受け付ける（確定済みの latest でも別の印へ付けた後でも）
  const moved = issueTurn(beginHumanUtterance(s, T0 + 2), "bbbbbbbb", "u2", false, T0 + 3);
  assert.ok(!("error" in applyReport(moved, "aaaaaaaa", rep(["m1"]), T0 + 4)));
});

test("start-reasons", () => {
  const unreported = () => ({ ...found(["m1"]).state, seen: ["m1"], injected: ["x"] });
  const reported = () => ({ ...ok(applyReport(unreported(), "aaaaaaaa", rep(["m1"]), T0 + 2)).state });
  const stopped = () => onStop(unreported(), STOP, T0 + 2).state;
  for (const reason of ["startup", "clear"] as const) {
    const a = startSession(unreported(), reason, T0 + 5);
    assert.equal(a.latest, null);
    assert.equal(a.turns.aaaaaaaa.status, "open");
    assert.deepEqual([a.seen, a.injected], [[], []]);
    assert.equal(a.displayGen, 2);
    const b = startSession(reported(), reason, T0 + 5);
    assert.equal(b.latest, null);
    assert.equal(b.turns.aaaaaaaa.status, "reported");
    assert.equal(b.turns.aaaaaaaa.send, "queued");
    assert.deepEqual([b.seen, b.injected], [[], []]);
    const c = startSession(stopped(), reason, T0 + 5);
    assert.equal(c.latest, null);
    assert.equal(c.turns.aaaaaaaa.blocked, true);
    assert.equal(c.turns.aaaaaaaa.status, "open");
  }
  const rep2 = ok(applyReport(stopped(), "aaaaaaaa", rep(["m1"]), T0 + 3)).state;
  assert.equal(startSession(rep2, "clear", T0 + 5).turns.aaaaaaaa.status, "forced");
  for (const [mk, blocked] of [[unreported, false], [reported, false], [stopped, true]] as const) {
    const c = startSession(mk(), "compact", T0 + 5);
    assert.equal(c.latest, "aaaaaaaa");
    assert.equal(c.turns.aaaaaaaa.blocked, blocked);
    assert.equal(c.turns.aaaaaaaa.status, "open");
    assert.deepEqual([c.seen, c.injected], [[], []]);
    assert.equal(c.displayGen, 2);
    const r = startSession(mk(), "resume", T0 + 5);
    assert.equal(r.latest, "aaaaaaaa");
    assert.equal(r.turns.aaaaaaaa.blocked, blocked);
    assert.deepEqual([r.seen, r.injected], [["m1"], ["x"]]);
    assert.equal(r.displayGen, 1);
  }
  // compact の後も Stop の規則は続く（止めた印は missing）
  const afterCompact = startSession(stopped(), "compact", T0 + 5);
  assert.equal(onStop(afterCompact, STOP, T0 + 6).state.turns.aaaaaaaa.status, "missing");
});

test("human-utterance", () => {
  const s = found(["m1"]).state;
  const a = beginHumanUtterance(s, T0 + 5);
  assert.equal(a.latest, null);
  assert.equal(a.turns.aaaaaaaa.status, "open");
  const b = beginHumanUtterance(ok(applyReport(s, "aaaaaaaa", rep(["m1"]), T0 + 2)).state, T0 + 5);
  assert.equal(b.turns.aaaaaaaa.status, "reported");
  const b0 = base();
  assert.equal(beginHumanUtterance(b0, T0), b0);
});

test("late-report-24h", () => {
  const s0 = found(["m1"]).state;
  const detached = beginHumanUtterance(s0, T0 + 10);
  const rp = ok(applyReport(detached, "aaaaaaaa", rep(["m1"]), T0 + 100)).state;
  const last = Date.parse(rp.turns.aaaaaaaa.updatedAt);
  const at = sweep(rp, last + DELAY_MS);
  assert.equal(at.state.turns.aaaaaaaa.status, "open");
  assert.equal(at.state, rp);
  const over = sweep(rp, last + DELAY_MS + 1);
  assert.equal(over.state.turns.aaaaaaaa.status, "reported");
  assert.equal(over.state.turns.aaaaaaaa.send, "queued");
  assert.equal(over.interrupted, 0);
  // 停止済みなら forced
  const stopped = onStop(s0, STOP, T0 + 2).state;
  const d2 = beginHumanUtterance(stopped, T0 + 10);
  const rp2 = ok(applyReport(d2, "aaaaaaaa", rep(["m1"]), T0 + 100)).state;
  assert.equal(sweep(rp2, Date.parse(rp2.turns.aaaaaaaa.updatedAt) + DELAY_MS + 1).state.turns.aaaaaaaa.status, "forced");
  // 報告なしは interrupted
  const lastD = Date.parse(detached.turns.aaaaaaaa.updatedAt);
  assert.equal(sweep(detached, lastD + DELAY_MS).state, detached);
  const i = sweep(detached, lastD + DELAY_MS + 1);
  assert.equal(i.state.turns.aaaaaaaa.status, "interrupted");
  assert.equal(i.interrupted, 1);
  assert.equal(i.state.turns.aaaaaaaa.updatedAt, detached.turns.aaaaaaaa.updatedAt);
  // 確定した後の巡回は変えない
  assert.equal(sweep(i.state, lastD + DELAY_MS + 2).state, i.state);
});

test("injected-generation", () => {
  const mk = () => ok(applyReport(found(["m1", "m2"]).state, "aaaaaaaa", rep(["m1"], ["m2"]), T0 + 2)).state;
  const resumed = startSession(mk(), "resume", T0 + 3);
  const fin = onStop(resumed, STOP, T0 + 4).state;
  assert.deepEqual(fin.injected, ["m1", "m2"]);
  for (const reason of ["compact", "startup", "clear"] as const) {
    // 切り離してから世代が進み、遅れて確定する
    const s = beginHumanUtterance(found(["m1", "m2"]).state, T0 + 3);
    const rp = ok(applyReport(s, "aaaaaaaa", rep(["m1"], ["m2"]), T0 + 4)).state;
    const after = startSession(rp, reason, T0 + 5);
    const lastU = Date.parse(after.turns.aaaaaaaa.updatedAt);
    const swept = sweep(after, lastU + DELAY_MS + 1).state;
    assert.equal(swept.turns.aaaaaaaa.status, "reported");
    assert.deepEqual(swept.injected, [], reason);
  }
  // compact 後でも、その前に確定していれば（compact で latest が残る場合を除き）通常は世代が同じ
  const same = sweep(beginHumanUtterance(mk(), T0 + 3), T0 + 3 + DELAY_MS + 5).state;
  assert.deepEqual(same.injected, ["m1", "m2"]);
});

test("commit-shown-generation", () => {
  const f = found(["m1"]);
  const compacted = startSession(f.state, "compact", T0 + 3);
  const stale = commitShown(compacted, "aaaaaaaa", ["m1"], f.gen);
  assert.equal(stale, compacted);
  assert.deepEqual(stale.seen, []);
  const f2 = applyFind(compacted, "aaaaaaaa", { scene: [hit("m1")], extra: [] }, ["build"], T0 + 4);
  assert.equal(f2.gen, 2);
  assert.deepEqual(f2.shown.map((h) => h.id), ["m1"]);
  const ok2 = commitShown(f2.state, "aaaaaaaa", ["m1"], f2.gen);
  assert.deepEqual(ok2.seen, ["m1"]);
  // 二重に足さない
  assert.deepEqual(commitShown(ok2, "aaaaaaaa", ["m1", "m1"], f2.gen).seen, ["m1"]);
  assert.equal(commitShown(ok2, "aaaaaaaa", [], f2.gen), ok2);
});

test("sweep-expire", () => {
  const s = found(["m1"]).state;
  const d = beginHumanUtterance(s, T0 + 5);
  const u = Date.parse(d.turns.aaaaaaaa.updatedAt);
  const before = sweep(d, u + EXPIRE_MS - 1);
  assert.equal(before.expired, 0);
  assert.equal(before.state.turns.aaaaaaaa.status, "interrupted");
  assert.equal(before.interrupted, 1);
  assert.equal(before.state.turns.aaaaaaaa.updatedAt, d.turns.aaaaaaaa.updatedAt);
  const exact = sweep(d, u + EXPIRE_MS);
  assert.equal(exact.expired, 1);
  assert.equal(exact.interrupted, 0);
  assert.deepEqual(Object.keys(exact.state.turns), []);
  // latest の印が期限切れなら latest も外す
  const l = sweep(s, Date.parse(s.turns.aaaaaaaa.updatedAt) + EXPIRE_MS);
  assert.equal(l.state.latest, null);
  // 確定しても保管期限は延びない（開始・発言・Stop のどれで確定しても）
  const DAY = 86_400_000;
  const reportedAt = ok(applyReport(found(["m1"]).state, "aaaaaaaa", rep(["m1"]), T0 + 2)).state;
  const t = Date.parse(reportedAt.turns.aaaaaaaa.updatedAt);
  const viaClear = startSession(reportedAt, "clear", t + 7 * DAY);
  assert.equal(viaClear.turns.aaaaaaaa.status, "reported");
  assert.equal(viaClear.turns.aaaaaaaa.updatedAt, reportedAt.turns.aaaaaaaa.updatedAt);
  assert.equal(sweep(viaClear, t + 8 * DAY).expired, 1);
  const viaHuman = beginHumanUtterance(reportedAt, t + 7 * DAY);
  assert.equal(sweep(viaHuman, t + 8 * DAY).expired, 1);
  const viaStop = onStop(reportedAt, STOP, t + 7 * DAY).state;
  assert.equal(viaStop.turns.aaaaaaaa.status, "reported");
  assert.equal(sweep(viaStop, t + 8 * DAY).expired, 1);
  // Stop の block（blocked の保存）も延ばさない
  const blk = onStop(found(["m1"]).state, STOP, t + 7 * DAY).state;
  assert.equal(blk.turns.aaaaaaaa.blocked, true);
  assert.equal(blk.turns.aaaaaaaa.updatedAt, found(["m1"]).state.turns.aaaaaaaa.updatedAt);
});

test("prune-reservation", () => {
  const p0: PrincipalTurns = { v: 1, reserved: {} };
  const p = reserveTurn(p0, "aaaaaaaa", "ref", T0);
  assert.deepEqual(p0.reserved, {});
  assert.equal(p.reserved.aaaaaaaa.sessionRef, "ref");
  assert.equal(p.reserved.aaaaaaaa.at, new Date(T0).toISOString());
  const has = { ref: "ref", state: { turns: new Set(["aaaaaaaa"]) } } as const;
  assert.equal(pruneReservation(p, "aaaaaaaa", has), p);
  // 予約から 8 日でも、セッション側に印があれば残る（予約の時刻では外さない）
  const old = reserveTurn(p0, "aaaaaaaa", "ref", T0 - EXPIRE_MS - 1);
  assert.equal(pruneReservation(old, "aaaaaaaa", has), old);
  assert.deepEqual(pruneReservation(p, "aaaaaaaa", { ref: "ref", state: { turns: new Set(["other"]) } }).reserved, {});
  assert.deepEqual(pruneReservation(p, "aaaaaaaa", { ref: "ref", state: "absent" }).reserved, {});
  assert.equal(pruneReservation(p, "aaaaaaaa", { ref: "other", state: "absent" }), p);
  assert.equal(pruneReservation(p, "aaaaaaaa", { ref: "ref", state: "unreadable" }), p);
  assert.equal(pruneReservation(p, "zzzzzzzz", { ref: "ref", state: "absent" }), p);
  // ほかの予約は残る
  const two = reserveTurn(p, "bbbbbbbb", "ref", T0);
  assert.deepEqual(Object.keys(pruneReservation(two, "aaaaaaaa", { ref: "ref", state: "absent" }).reserved), ["bbbbbbbb"]);
});

test("skip-usage-at-issue", () => {
  const s = found(["m1"], "aaaaaaaa", issued("aaaaaaaa", true)).state;
  assert.equal(s.turns.aaaaaaaa.skipUsage, true);
  const withRep = ok(applyReport(s, "aaaaaaaa", rep(["m1"]), T0 + 2)).state;
  const fin = onStop(withRep, STOP, T0 + 3).state;
  assert.equal(fin.turns.aaaaaaaa.status, "reported");
  assert.equal(fin.turns.aaaaaaaa.send, "skip");
  // 送信禁止を解いた後（skipUsage:false の新しい印）でも、この印は queued にならない
  const next = issueTurn(fin, "bbbbbbbb", "u2", false, T0 + 4);
  assert.equal(next.turns.aaaaaaaa.send, "skip");
  // 別の経路（巡回・開始）で確定しても skip
  const d = startSession(withRep, "clear", T0 + 5);
  assert.equal(d.turns.aaaaaaaa.send, "skip");
  assert.equal(sweep(beginHumanUtterance(s, T0 + 3), T0 + 3 + DELAY_MS + 5).state.turns.aaaaaaaa.send, "skip");
});

test("pure-no-mutation", () => {
  const s = found(["m1"]).state;
  const snap = JSON.stringify(s);
  onStop(s, STOP, T0 + 3);
  startSession(s, "clear", T0 + 3);
  beginHumanUtterance(s, T0 + 3);
  sweep(s, T0 + EXPIRE_MS * 2);
  applyReport(s, "aaaaaaaa", rep(["m1"]), T0 + 3);
  applyNone(s, "aaaaaaaa", T0 + 3);
  commitShown(s, "aaaaaaaa", ["m1"], s.displayGen);
  assert.equal(JSON.stringify(s), snap);
});

test("expired-turn-stop-and-boundary: 巡回の前でも最後の更新から 8 日以上の印は、Stop で止めず・確定せず、区切りでも確定しない（latest だけ外す）。1 ms 前は通常どおり", () => {
  const open = issued();
  const reported = ok(applyReport(found(["m1"]).state, "aaaaaaaa", rep(["m1"]), T0 + 2)).state;
  for (const [label, s] of [["検索前", open], ["報告あり", reported]] as const) {
    const last = Date.parse(s.turns.aaaaaaaa.updatedAt);
    for (const offset of [0, 1]) {
      const at = last + EXPIRE_MS + offset;
      const stop = onStop(s, STOP, at);
      assert.equal(stop.state, s, `${label}: Stop は状態を変えない`);
      assert.equal(stop.block, undefined, label);
      for (const next of [beginHumanUtterance(s, at), startSession(s, "clear", at), startSession(s, "startup", at)]) {
        assert.equal(next.latest, null, label);
        assert.deepEqual(next.turns.aaaaaaaa, s.turns.aaaaaaaa, `${label}: 区切りで確定しない`);
      }
      // 破棄と件数は巡回
      assert.equal(sweep(s, at).expired, 1, label);
    }
    const before = onStop(s, STOP, last + EXPIRE_MS - 1);
    if (label === "検索前") assert.deepEqual(before.block, { turn: "aaaaaaaa", reason: "find" });
    else assert.equal(before.state.turns.aaaaaaaa.status, "reported");
    assert.equal(beginHumanUtterance(reported, Date.parse(reported.turns.aaaaaaaa.updatedAt) + EXPIRE_MS - 1).turns.aaaaaaaa.status, "reported");
  }
});

// ---- 組と所属の記録・照合値の付け替え（Phase 3C Task 3。決めること 2・8） ----

test("combo-recorded: 発行時の組と所属を印に残す。省略した項目は書かない（欠落と null を区別する。Ruling P1）", () => {
  const t = issueTurn(base(), "aaaaaaaa", "u1", false, T0, { combo: "c1", team: "t1" }).turns.aaaaaaaa;
  assert.equal(t.combo, "c1");
  assert.equal(t.team, "t1");
  const n = issueTurn(base(), "aaaaaaaa", "u1", false, T0, { combo: null, team: null }).turns.aaaaaaaa;
  assert.ok("combo" in n && n.combo === null, "明示の null は書く");
  assert.ok("team" in n && n.team === null);
  for (const o of [undefined, {}, { combo: undefined, team: undefined }]) {
    const u = issueTurn(base(), "aaaaaaaa", "u1", false, T0, o).turns.aaaaaaaa;
    assert.ok(!("combo" in u) && !("team" in u), `省略なら項目なし: ${JSON.stringify(o)}`);
  }
  const only = issueTurn(base(), "aaaaaaaa", "u1", false, T0, { team: "t1" }).turns.aaaaaaaa;
  assert.ok(!("combo" in only) && only.team === "t1");
});

test("reconcile-binding: 鍵の指紋だけなら key-rotated、所属が違えば team-changed（新しい表示の世代と欠けた team の固定）、それ以外の違いは mismatch", () => {
  const s0: SessionState = {
    ...issueTurn(base(), "aaaaaaaa", "u1", false, T0),
    seen: ["m1"], injected: ["m2"], displayGen: 3,
  };
  const s = { ...s0, binding: { ...s0.binding, teamId: "t1" } };
  const withNull = issueTurn(s, "bbbbbbbb", "u2", false, T0, { team: null });
  const same = reconcileBinding(withNull, { ...withNull.binding }, T0 + 1);
  assert.equal(same.kind, "same");
  assert.equal((same as { state: SessionState }).state, withNull, "同じなら同じオブジェクト");

  const key = reconcileBinding(withNull, { ...withNull.binding, keyFingerprint: "fp2" }, T0 + 1);
  assert.equal(key.kind, "key-rotated");
  const ks = (key as { state: SessionState }).state;
  assert.equal(ks.binding.keyFingerprint, "fp2");
  assert.deepEqual([ks.seen, ks.injected, ks.displayGen], [["m1"], ["m2"], 3], "鍵だけなら履歴を保つ");
  assert.ok(!("team" in ks.turns.aaaaaaaa), "鍵だけなら印の team を変えない");

  const team = reconcileBinding(withNull, { ...withNull.binding, teamId: "t2", keyFingerprint: "fp2" }, T0 + 1);
  assert.equal(team.kind, "team-changed");
  const ts = (team as { state: SessionState }).state;
  assert.deepEqual([ts.binding.teamId, ts.binding.keyFingerprint], ["t2", "fp2"]);
  assert.deepEqual([ts.seen, ts.injected, ts.displayGen], [[], [], 4], "新しい表示の世代");
  assert.equal(ts.turns.aaaaaaaa.team, "t1", "欠けた team に旧い所属を書く");
  assert.equal(ts.turns.bbbbbbbb.team, null, "明示の null は変えない");
  assert.equal(ts.updatedAt, new Date(T0 + 1).toISOString());
  assert.equal(withNull.turns.aaaaaaaa.team, undefined, "入力を書き換えない");

  for (const k of ["url", "originHash", "agent", "projectId", "principal"] as const) {
    assert.deepEqual(reconcileBinding(withNull, { ...withNull.binding, [k]: "other" }, T0 + 1), { kind: "mismatch" }, k);
  }
});

// ---- 発言の世代と表示のリセット（Phase 3F Task 1） ----

test("stop-seen-and-current: Stop が止めるのは、shown か検索済みで、発行した発言の世代が今と同じ印だけ", () => {
  const bare = issueTurn(base(), "aaaaaaaa", "u1", false, T0, { promptGen: "g1" });
  // shown も find も無い印は止めず、送らないと決めて確定する（送信禁止の印は skip のまま）
  const unseen = onStop(bare, STOP, T0 + 1);
  assert.equal(unseen.block, undefined);
  assert.deepEqual([unseen.state.turns.aaaaaaaa.status, unseen.state.turns.aaaaaaaa.send, unseen.state.latest], ["missing", "none", null]);
  const skipped = onStop(issueTurn(base(), "aaaaaaaa", "u1", true, T0, { promptGen: "g1" }), STOP, T0 + 1);
  assert.equal(skipped.state.turns.aaaaaaaa.send, "skip");
  // 検索した印は shown が無くても止める
  const searched = applyFind(bare, "aaaaaaaa", { scene: [hit("m1")], extra: [] }, ["build"], T0 + 1).state;
  assert.equal(onStop(searched, STOP, T0 + 2).block?.reason, "report");
  // 世代が違う・今の世代を確かめられない・印に世代が無い → 止めずに missing（Claude が見た印なので送る）
  const noGen: SessionState = { ...base(), latest: "aaaaaaaa", turns: { aaaaaaaa: { ...issued().turns.aaaaaaaa, promptGen: undefined } } };
  for (const [label, s, gen] of [
    ["違う世代", issued(), "g2"], ["今の世代が無い", issued(), null], ["印に世代が無い", noGen, "g1"], ["どちらも無い", noGen, null],
  ] as const) {
    const r = onStop(s, { ...STOP, promptGen: gen }, T0 + 1);
    assert.equal(r.block, undefined, label);
    assert.deepEqual([r.state.turns.aaaaaaaa.status, r.state.turns.aaaaaaaa.send], ["missing", "queued"], label);
  }
});

test("boundary-reset-once: 同じ resetGen は 1 回だけ当て、同じ処理で消した後は値だけを記録する", () => {
  const s: SessionState = { ...issued(), seen: ["m1"], injected: ["x"] };
  const a = applyBoundaryReset(s, "r1", T0 + 1);
  assert.deepEqual([a.seen, a.injected, a.displayGen, a.latest, a.boundaryResetApplied], [[], [], s.displayGen + 1, "aaaaaaaa", "r1"]);
  const later: SessionState = { ...a, seen: ["m2"] };
  assert.equal(applyBoundaryReset(later, "r1", T0 + 2), later, "当て済みなら同じオブジェクト");
  assert.equal(applyBoundaryReset(later, "r2", T0 + 3).displayGen, a.displayGen + 1, "新しい値は当てる");
  const marked = applyBoundaryReset(s, "r3", T0 + 4, true);
  assert.deepEqual([marked.seen, marked.displayGen, marked.boundaryResetApplied], [["m1"], s.displayGen, "r3"]);
});

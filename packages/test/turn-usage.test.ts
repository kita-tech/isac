import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Hit } from "../runtime/src/types";
import type { SessionState, TurnRecord } from "../runtime/src/turn/model";
import { applyFind, applyReport, beginHumanUtterance, confirmGuidance, issueTurn, onStop, sweep } from "../runtime/src/turn/transition";
import { applyUsageResult, buildUsageRequests, matchUsageResults, type UsageResult, type UsageSource } from "../runtime/src/turn/usage";
import { checkSession } from "../runtime/src/turn/store";
import { USAGE_MAX_ITEMS, USAGE_MAX_MATCHED, USAGE_MAX_TURNS } from "../../memory-service/src/core/constants";
import { UsageReportModel, validate } from "../../memory-service/src/core/validate";

const T0 = Date.parse("2026-12-14T00:00:00Z");
const hit = (id: string, scenes: Hit["scenes"] = ["design"]): Hit => ({ id, headline: `h-${id}`, review_flag: null, scenes });
const empty = (): SessionState => ({
  v: 1,
  sessionRef: "ref",
  binding: { url: "http://x", keyFingerprint: "none", originHash: "o", agent: "claude-code", projectId: "demo", principal: "anonymous", teamId: null },
  httpSessionId: "s1",
  latest: null,
  displayGen: 1,
  seen: [],
  injected: [],
  turns: {},
  updatedAt: new Date(T0).toISOString(),
});

/** 案内を出せた（shown）ことを明示して記録する。送る対象は shown の印だけ。 */
function show(s: SessionState, turn: string): SessionState {
  const t = s.turns[turn];
  return confirmGuidance(s, { sessionRef: s.sessionRef, turn, createdAt: t.createdAt, utterance: t.utterance });
}

// turns.json の usage-batch を Task 1 の遷移だけで再現する（時計は T0 のまま、最後に 25 時間進める）。
function batchState(): SessionState {
  let s = empty();
  const user = (turn: string) => { s = show(issueTurn(beginHumanUtterance(s, T0), turn, `u-${turn}`, false, T0, { promptGen: "g1" }), turn); };
  const find = (turn: string, id: string) => { s = applyFind(s, turn, { scene: [hit(id)], extra: [] }, ["design"], T0).state; };
  const report = (turn: string, use: string[], skip: string[]) => {
    const r = applyReport(s, turn, { use, skip, unread: "rest" }, T0);
    assert.ok(!("error" in r));
    s = r.state;
  };
  const stop = (expectBlock: boolean) => {
    const r = onStop(s, { canBlock: true, turnCommands: true, utteranceOk: true, routeStopTurn: s.latest, promptGen: "g1" }, T0);
    assert.equal(!!r.block, expectBlock);
    s = r.state;
  };
  user("abcd1234"); find("abcd1234", "m1"); report("abcd1234", ["m1"], []); stop(false);
  user("efef1234"); stop(true); find("efef1234", "m2"); report("efef1234", [], ["m2"]); stop(false);
  user("abcdef12"); stop(true); stop(false);
  user("aaaa1234"); find("aaaa1234", "m3");
  s = sweep(s, T0 + 25 * 3_600_000).state;
  return s;
}
const src = (state: SessionState, target = "t1"): UsageSource[] => Object.values(state.turns).map((turn) => ({ target, state, turn }));

test("usage-batch-body", () => {
  const spec = JSON.parse(readFileSync(new URL("../../docs/superpowers/specs/2026-12-14-agent-runtime/examples/turns.json", import.meta.url), "utf8"));
  const expected = spec.find((c: { name: string }) => c.name === "usage-batch").expect.usageBody;
  const reqs = buildUsageRequests(src(batchState()));
  assert.equal(reqs.length, 1);
  // 例の shown_at は秒までの表記。実装は toISOString（ミリ秒つき）なので、時刻だけ同じ値かを別に確かめる。
  const got = reqs[0].body.turns.map((t) => ({ ...t, shown_at: t.shown_at.replace(".000Z", "Z") }));
  const key = (t: { session_id: string; turn: string }) => `${t.session_id},${t.turn}`;
  assert.deepEqual(got.map(key).sort(), expected.turns.map(key).sort());
  const byKey = new Map(got.map((t) => [key(t), t]));
  for (const e of expected.turns) assert.deepEqual(byKey.get(key(e)), e);
  assert.deepEqual(reqs[0].omitted, { items: 0, matched: 0 });
});

test("usage-server-model", () => {
  const r = buildUsageRequests(src(batchState()))[0];
  const v = validate(UsageReportModel, r.body);
  assert.ok(v.ok, JSON.stringify(v));
});

/** 確定済み（reported）で、use・matched を任意件数持つ印を直接作る。 */
function bulk(turn: string, createdAt: number, nUse: number, nSkip = 0, nMatched = nUse + nSkip): TurnRecord {
  const ids = (p: string, n: number) => Array.from({ length: n }, (_, i) => `${p}${i}`);
  const matched: TurnRecord["matched"] = {};
  for (const id of ids("u", nUse).concat(ids("k", nSkip), ids("x", Math.max(0, nMatched - nUse - nSkip)))) matched[id] = ["design"];
  return {
    turn, createdAt: new Date(createdAt).toISOString(), updatedAt: new Date(createdAt).toISOString(), utterance: "u", displayGen: 1,
    scenes: ["design"], candidates: Object.keys(matched), matched, overflow: [], searched: true,
    report: { use: ids("u", nUse), skip: ids("k", nSkip), unread: "rest", at: new Date(createdAt).toISOString() },
    emptyReport: false, blocked: false, status: "reported", finalizedAt: new Date(createdAt).toISOString(), send: "queued", skipUsage: false, shown: true,
  };
}
const hex = (i: number) => i.toString(16).padStart(8, "0");

test("usage-limits", () => {
  const s = empty();
  for (const [n, want] of [[USAGE_MAX_TURNS, 1], [USAGE_MAX_TURNS + 1, 2]] as const) {
    const turns = Array.from({ length: n }, (_, i) => bulk(hex(i), T0 + i, 1));
    const reqs = buildUsageRequests(turns.map((turn) => ({ target: "t", state: s, turn })));
    assert.equal(reqs.length, want, `turns=${n}`);
    assert.equal(reqs[0].body.turns.length, USAGE_MAX_TURNS);
    assert.deepEqual(reqs.flatMap((r) => r.body.turns.map((t) => t.turn)), turns.map((t) => t.turn));
  }
  for (const [n, kept, om] of [[USAGE_MAX_ITEMS, USAGE_MAX_ITEMS, 0], [USAGE_MAX_ITEMS + 1, USAGE_MAX_ITEMS, 1]] as const) {
    const r = buildUsageRequests([{ target: "t", state: s, turn: bulk("aaaaaaaa", T0, n) }])[0];
    assert.equal(r.body.turns[0].items.length, kept);
    assert.equal(r.omitted.items, om);
    assert.ok(validate(UsageReportModel, r.body).ok);
  }
  // used を先に、skipped を後に並べて先頭から切る
  const mixed = buildUsageRequests([{ target: "t", state: s, turn: bulk("aaaaaaaa", T0, 60, 50) }])[0];
  assert.equal(mixed.body.turns[0].items.filter((i) => i.outcome === "used").length, 60);
  assert.equal(mixed.body.turns[0].items.filter((i) => i.outcome === "skipped").length, 40);
  assert.equal(mixed.omitted.items, 10);
  const ids = mixed.body.turns[0].items.map((i) => i.memory_id);
  assert.deepEqual(ids, [...Array.from({ length: 60 }, (_, i) => `u${i}`), ...Array.from({ length: 40 }, (_, i) => `k${i}`)]);
  for (const [n, kept, om] of [[USAGE_MAX_MATCHED, USAGE_MAX_MATCHED, 0], [USAGE_MAX_MATCHED + 1, USAGE_MAX_MATCHED, 1]] as const) {
    const r = buildUsageRequests([{ target: "t", state: s, turn: bulk("aaaaaaaa", T0, 0, 0, n) }])[0];
    assert.equal(r.body.turns[0].matched.length, kept);
    assert.equal(r.omitted.matched, om);
    assert.ok(validate(UsageReportModel, r.body).ok);
  }
  // 省略件数は要求全体の合計
  const two = buildUsageRequests([
    { target: "t", state: s, turn: bulk("aaaaaaaa", T0, USAGE_MAX_ITEMS + 2) },
    { target: "t", state: s, turn: bulk("bbbbbbbb", T0 + 1, USAGE_MAX_ITEMS + 3) },
  ]);
  assert.equal(two[0].omitted.items, 5);
});

test("usage-missing-keeps-matched", () => {
  const byTurn = Object.fromEntries(buildUsageRequests(src(batchState()))[0].body.turns.map((t) => [t.turn, t]));
  assert.equal(byTurn.aaaa1234.status, "interrupted");
  assert.deepEqual(byTurn.aaaa1234.matched, [{ memory_id: "m3", scenes: ["design"] }]);
  assert.deepEqual(byTurn.aaaa1234.scenes, ["design"]);
  assert.deepEqual(byTurn.aaaa1234.items, []);
  // 検索後の missing
  let s = show(issueTurn(empty(), "11111111", "u", false, T0), "11111111");
  s = applyFind(s, "11111111", { scene: [hit("m9")], extra: [] }, ["design"], T0).state;
  s = onStop(s, { canBlock: false, turnCommands: true, utteranceOk: true, routeStopTurn: "11111111", promptGen: null }, T0).state;
  const m = buildUsageRequests(src(s))[0].body.turns[0];
  assert.equal(m.status, "missing");
  assert.deepEqual(m.matched, [{ memory_id: "m9", scenes: ["design"] }]);
  assert.deepEqual(m.items, []);
  // 検索前は両方 []
  assert.deepEqual(byTurn.abcdef12.scenes, []);
  assert.deepEqual(byTurn.abcdef12.matched, []);
});

test("usage-skip", () => {
  const s = batchState();
  const t = Object.values(s.turns);
  const skipped = t.map((x) => (x.turn === "abcd1234" ? { ...x, send: "skip" as const } : x.turn === "efef1234" ? { ...x, send: "none" as const } : x));
  const reqs = buildUsageRequests(skipped.map((turn, i) => ({ target: i % 2 ? "t2" : "t1", state: s, turn })));
  const all = reqs.flatMap((r) => r.body.turns.map((x) => x.turn));
  assert.ok(!all.includes("abcd1234") && !all.includes("efef1234"));
  assert.equal(all.length, 2);
  assert.equal(reqs.length, 2);
  assert.notEqual(reqs[0].target, reqs[1].target);
  for (const r of reqs) assert.equal(new Set(r.body.turns.map((x) => (x as { turn: string }).turn)).size, r.body.turns.length);
  // 未確定の印は含めない
  const open = show(issueTurn(empty(), "22222222", "u", false, T0), "22222222");
  assert.deepEqual(buildUsageRequests(src(open)), []);
});

test("usage-unshown-excluded: shown の無い確定済みの 4 状態は本文に入らない", () => {
  const s = empty();
  const statuses = ["reported", "forced", "missing", "interrupted"] as const;
  const unshown = statuses.map((status, i) => {
    const { shown: _drop, ...t } = bulk(hex(i), T0 + i, 1);
    return { target: "t", state: s, turn: { ...t, status } as TurnRecord };
  });
  assert.deepEqual(buildUsageRequests(unshown), []);
  // 同じ印に shown を付ければ 4 件とも入る
  const shown = unshown.map((x) => ({ ...x, turn: { ...x.turn, shown: true as const } }));
  assert.deepEqual(buildUsageRequests(shown)[0].body.turns.map((t) => t.status), [...statuses]);
  // 一部だけ shown でも、ほかの印は混ざらない
  const mixed = [shown[1], unshown[0], unshown[2], shown[3]];
  assert.deepEqual(buildUsageRequests(mixed)[0].body.turns.map((t) => t.turn), [hex(1), hex(3)]);
});

/** candidates の順と matched の挿入順が同じで、status は reported の印。 */
function ordered(candidates: string[], extraKeys: string[] = []): TurnRecord {
  const matched: TurnRecord["matched"] = {};
  for (const id of candidates.concat(extraKeys)) matched[id] = ["design"];
  return { ...bulk("aaaaaaaa", T0, 0), candidates, matched };
}

test("usage-matched-order: matched は candidates の順。候補に無いキーは後ろに足し、501 件では 501 番目の候補だけが落ちる", () => {
  const s = empty();
  const ids = (turn: TurnRecord) => buildUsageRequests([{ target: "t", state: s, turn }])[0].body.turns[0].matched.map((m) => m.memory_id);
  assert.deepEqual(ids(ordered(["abcd1234", "12345678", "00000012"])), ["abcd1234", "12345678", "00000012"]);
  // 数字だけのキーは Object.entries が先に並べるので、候補順の指定が効く
  assert.deepEqual(ids(ordered(["abcd1234", "2"], ["12345678", "efef0000"])), ["abcd1234", "2", "12345678", "efef0000"]);
  // 候補にあるが matched に無い ID は入れない
  const t = ordered(["abcd1234", "12345678"]);
  assert.deepEqual(ids({ ...t, candidates: ["ffff0000", ...t.candidates] }), ["abcd1234", "12345678"]);
  // 501 番目が数字だけの ID（Object.entries では先頭に来る）
  const cands = Array.from({ length: USAGE_MAX_MATCHED }, (_, i) => (i % 7 === 3 ? String(10000000 + i) : `a${hex(i).slice(1)}`)).concat("99999999");
  const r = buildUsageRequests([{ target: "t", state: s, turn: ordered(cands) }])[0];
  assert.deepEqual(r.body.turns[0].matched.map((m) => m.memory_id), cands.slice(0, USAGE_MAX_MATCHED));
  assert.deepEqual(r.omitted, { items: 0, matched: 1 });
});

test("usage-item-dup: 同じ memory_id の items は最初の 1 つだけ（used が先）", () => {
  const s = empty();
  const turn = { ...bulk("aaaaaaaa", T0, 0), report: { use: ["m1", "m2", "m1"], skip: ["m2", "m3", "m3"], unread: "rest" as const, at: new Date(T0).toISOString() } };
  const r = buildUsageRequests([{ target: "t", state: s, turn }])[0];
  assert.deepEqual(r.body.turns[0].items, [
    { memory_id: "m1", outcome: "used" }, { memory_id: "m2", outcome: "used" }, { memory_id: "m3", outcome: "skipped" },
  ]);
  assert.deepEqual(r.omitted, { items: 0, matched: 0 });
  // 重複は省略件数に数えず、101 件目の一意な ID だけを数える
  const many = Array.from({ length: USAGE_MAX_ITEMS + 1 }, (_, i) => `u${i}`);
  const big = { ...turn, report: { ...turn.report, use: [...many, ...many], skip: [] } };
  const b = buildUsageRequests([{ target: "t", state: s, turn: big }])[0];
  assert.equal(b.body.turns[0].items.length, USAGE_MAX_ITEMS);
  assert.equal(b.omitted.items, 1);
});

test("usage-key-dup: 1 要求に同じ（session_id, turn）を 2 つ入れず、後の方は次の要求に残す", () => {
  const a = empty();
  const b = { ...empty(), sessionRef: "ref2" }; // httpSessionId は同じ s1
  const src1 = { target: "t", state: a, turn: bulk("aaaaaaaa", T0, 1) };
  const src2 = { target: "t", state: b, turn: bulk("aaaaaaaa", T0 + 1, 1) };
  const src3 = { target: "t", state: a, turn: bulk("bbbbbbbb", T0 + 2, 1) };
  const reqs = buildUsageRequests([src2, src3, src1]);
  assert.deepEqual(reqs.map((r) => r.body.turns.map((t) => t.turn)), [["aaaaaaaa", "bbbbbbbb"], ["aaaaaaaa"]]);
  assert.deepEqual(reqs.map((r) => r.refs.map((x) => x.sessionRef)), [["ref", "ref"], ["ref2"]]);
  // session_id が違えば同じ要求に入る
  const c = { ...b, httpSessionId: "s2" };
  assert.equal(buildUsageRequests([src1, { ...src2, state: c }]).length, 1);
  // 20 件に達した後の重複も、次の要求に回して取りこぼさない
  const full = Array.from({ length: USAGE_MAX_TURNS }, (_, i) => ({ target: "t", state: a, turn: bulk(hex(i), T0 + i, 1) }));
  const dup = { target: "t", state: b, turn: bulk(hex(0), T0 + 100, 1) };
  const out = buildUsageRequests([...full, dup]);
  assert.deepEqual(out.map((r) => r.body.turns.length), [USAGE_MAX_TURNS, 1]);
  assert.equal(out[1].refs[0].sessionRef, "ref2");
});

test("usage-limits: 21 発言は古い順に 2 要求に分かれる（入力が逆順でも）", () => {
  const s = empty();
  const turns = Array.from({ length: USAGE_MAX_TURNS + 1 }, (_, i) => bulk(hex(100 - i), T0 + i, 1));
  const reqs = buildUsageRequests(turns.slice().reverse().map((turn) => ({ target: "t", state: s, turn })));
  assert.deepEqual(reqs.map((r) => r.body.turns.length), [USAGE_MAX_TURNS, 1]);
  assert.deepEqual(reqs.flatMap((r) => r.body.turns.map((t) => t.turn)), turns.map((t) => t.turn));
});

test("usage-ref-private: refs は本文と同じ順で、本文には発行の参照のキーも値も無い", () => {
  const state = { ...empty(), sessionRef: "SESSIONREF-SECRET", binding: { ...empty().binding, projectId: "proj-x" } };
  const turns = [bulk("aaaaaaaa", T0 + 5, 1), bulk("bbbbbbbb", T0, 1)].map((t, i) => ({ ...t, utterance: `UTTERANCE-${i}` }));
  const r = buildUsageRequests(turns.map((turn) => ({ target: "t", state, turn })))[0];
  assert.deepEqual(r.refs, [
    { sessionRef: "SESSIONREF-SECRET", turn: "bbbbbbbb", createdAt: turns[1].createdAt, utterance: "UTTERANCE-1", projectId: "proj-x" },
    { sessionRef: "SESSIONREF-SECRET", turn: "aaaaaaaa", createdAt: turns[0].createdAt, utterance: "UTTERANCE-0", projectId: "proj-x" },
  ]);
  assert.deepEqual(r.body.turns.map((t) => t.turn), r.refs.map((x) => x.turn));
  const json = JSON.stringify(r.body);
  for (const bad of ["utterance", "sessionRef", "createdAt", "UTTERANCE-", "SESSIONREF-SECRET"]) assert.ok(!json.includes(bad), bad);
});

test("usage-match-results: 逆順・欠落・知らない組・accepted と rejected の両方", () => {
  const s = empty();
  const turns = ["aaaaaaaa", "bbbbbbbb", "cccccccc", "dddddddd", "eeeeeeee"].map((t, i) => bulk(t, T0 + i, 1));
  const req = buildUsageRequests(turns.map((turn) => ({ target: "t", state: s, turn })))[0];
  const row = (turn: string, result: "accepted" | "rejected", session_id = "s1"): UsageResult => ({ turn, session_id, result });
  const out = matchUsageResults(req, [
    row("eeeeeeee", "rejected"), row("dddddddd", "accepted", "other"), row("zzzzzzzz", "accepted"),
    row("cccccccc", "accepted"), row("cccccccc", "rejected"),
    row("aaaaaaaa", "accepted"), row("aaaaaaaa", "accepted"),
  ]);
  assert.deepEqual(out.map((x) => [x.ref.turn, x.result]), [
    ["aaaaaaaa", "accepted"], ["bbbbbbbb", "held"], ["cccccccc", "held"], ["dddddddd", "held"], ["eeeeeeee", "rejected"],
  ]);
  assert.deepEqual(out.map((x) => x.ref), req.refs);
  assert.deepEqual(matchUsageResults(req, []).map((x) => x.result), ["held", "held", "held", "held", "held"]);
});

test("usage-apply-idempotent: queued の同じ発行だけを終端にし、updatedAt は変えない", () => {
  const turn = { ...bulk("aaaaaaaa", T0, 1), utterance: "u1" };
  const s: SessionState = { ...empty(), turns: { aaaaaaaa: turn }, latest: "aaaaaaaa", updatedAt: "2026-12-01T00:00:00.000Z" };
  const ref = { sessionRef: "ref", turn: "aaaaaaaa", createdAt: turn.createdAt, utterance: "u1" };
  const once = applyUsageResult(s, { ref, result: "accepted" });
  assert.equal(once.turns.aaaaaaaa.send, "sent");
  assert.equal(once.turns.aaaaaaaa.updatedAt, turn.updatedAt);
  assert.equal(once.updatedAt, s.updatedAt);
  assert.equal(once.latest, "aaaaaaaa");
  assert.deepEqual({ ...once.turns.aaaaaaaa, send: "queued" }, turn);
  assert.equal(s.turns.aaaaaaaa.send, "queued", "入力は書き換えない");
  // 同じ結果を 2 回当てても同じ。終端は上書きしない
  assert.equal(applyUsageResult(once, { ref, result: "accepted" }), once);
  assert.equal(applyUsageResult(once, { ref, result: "rejected" }), once);
  const rej = applyUsageResult(s, { ref, result: "rejected" });
  assert.equal(rej.turns.aaaaaaaa.send, "rejected");
  assert.equal(applyUsageResult(rej, { ref, result: "accepted" }), rej);
  // 別の発行・skip・none・無い印には当てない
  for (const bad of [{ ...ref, createdAt: "2026-12-13T00:00:00.000Z" }, { ...ref, utterance: "u2" }, { ...ref, sessionRef: "other" }, { ...ref, turn: "bbbbbbbb" }]) {
    assert.equal(applyUsageResult(s, { ref: bad, result: "accepted" }), s, JSON.stringify(bad));
  }
  for (const send of ["skip", "none"] as const) {
    const other = { ...s, turns: { aaaaaaaa: { ...turn, send } } };
    assert.equal(applyUsageResult(other, { ref, result: "accepted" }), other, send);
  }
});

test("usage-state-persisted: sent・rejected の印は正しい状態として読め、知らない send は壊れた扱い。送る本文には入らない", () => {
  for (const send of ["sent", "rejected"] as const) {
    const turn = { ...bulk("aaaaaaaa", T0, 1), send };
    const s: SessionState = { ...empty(), turns: { aaaaaaaa: turn } };
    assert.equal(checkSession(JSON.parse(JSON.stringify(s))), "ok", send);
    assert.deepEqual(buildUsageRequests(src(s)), []);
  }
  const bad = { ...empty(), turns: { aaaaaaaa: { ...bulk("aaaaaaaa", T0, 1), send: "done" } } };
  assert.equal(checkSession(JSON.parse(JSON.stringify(bad))), "corrupt");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Hit } from "../runtime/src/types";
import type { SessionState, TurnRecord } from "../runtime/src/turn/model";
import { applyFind, applyReport, beginHumanUtterance, issueTurn, onStop, sweep } from "../runtime/src/turn/transition";
import { buildUsageRequests, type UsageSource } from "../runtime/src/turn/usage";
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

// turns.json の usage-batch を Task 1 の遷移だけで再現する（時計は T0 のまま、最後に 25 時間進める）。
function batchState(): SessionState {
  let s = empty();
  const user = (turn: string) => { s = issueTurn(beginHumanUtterance(s, T0), turn, `u-${turn}`, false, T0); };
  const find = (turn: string, id: string) => { s = applyFind(s, turn, { scene: [hit(id)], extra: [] }, ["design"], T0).state; };
  const report = (turn: string, use: string[], skip: string[]) => {
    const r = applyReport(s, turn, { use, skip, unread: "rest" }, T0);
    assert.ok(!("error" in r));
    s = r.state;
  };
  const stop = (expectBlock: boolean) => {
    const r = onStop(s, { canBlock: true, turnCommands: true, utteranceOk: true, routeStopTurn: s.latest }, T0);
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
    emptyReport: false, blocked: false, status: "reported", finalizedAt: new Date(createdAt).toISOString(), send: "queued", skipUsage: false,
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
  let s = issueTurn(empty(), "11111111", "u", false, T0);
  s = applyFind(s, "11111111", { scene: [hit("m9")], extra: [] }, ["design"], T0).state;
  s = onStop(s, { canBlock: false, turnCommands: true, utteranceOk: true, routeStopTurn: "11111111" }, T0).state;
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
  const open = issueTurn(empty(), "22222222", "u", false, T0);
  assert.deepEqual(buildUsageRequests(src(open)), []);
});

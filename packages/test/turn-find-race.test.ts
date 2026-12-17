// 同じ印の並行 find（PR #207 Astra 指摘 7・判断 1）と、通信中の表示用の世代の切替（同レビューの「表示用の世代」）。
// handle（発言・Stop・セッション開始）と executeTurn・commitShown を、一時ディレクトリの本物の状態と排他で通す。
// 通信は偽の fetch で、検索語ごとに応答を止めておき、503 と 200 を好きな順に返す。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "../client/src/client";
import { handle, handleDetailed, recordGuidanceShown } from "../runtime/src/turn/handle";
import type { EventBody, SessionState } from "../runtime/src/turn/model";
import { readSession, statePaths, writeSession } from "../runtime/src/turn/store";
import { EXPIRE_MS, issueTurn } from "../runtime/src/turn/transition";
import { commitShown, executeTurn, type TurnContext, type TurnResult } from "../runtime/src/turn/turnops";
import type { V1Response } from "../runtime/src/types";
import { BIND, T0, URL_, event, handleContext, humanBody, idsOf, simplePorts, stopBody, withBoundary } from "./fixtures/scenario-world";

const TURN = "aaaa0001";
const NEXT = "bbbb0002";
const M1 = { id: "m1", headline: "接続先は端末の設定から決める", review_flag: null, scenes: ["design"] };

const dirs: string[] = [];
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const hit = () => json({ scene: [M1], extra: [] });
const fail = () => json({}, 503);
const tick = () => new Promise((r) => setTimeout(r, 1));

type World = {
  tctx: TurnContext;
  calls: string[];
  /** stillValid() の値（本人のキャッシュの世代・設定が通信の前と同じか）。 */
  valid: { v: boolean };
  /** 止めている検索語の応答を返す。 */
  answer(query: string, res: Response): void;
  waitCalls(n: number): Promise<void>;
  send(body: EventBody): ReturnType<typeof handle>;
  /** 時計を now にしてイベントを送る。 */
  sendAt(body: EventBody, now: number): ReturnType<typeof handle>;
  find(query: string, turn?: string): Promise<TurnResult>;
  state(): SessionState;
  put(s: SessionState): void;
  raw(): string;
};

/** 発言 1 つで TURN を発行した世界。fetch は検索語ごとに止める（onCall があれば止めずにその応答を返す）。 */
async function world(onCall?: (query: string) => Promise<Response>): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), "isac-findrace-"));
  dirs.push(dir);
  const paths = statePaths(dir);
  const ids = idsOf("s1");
  const hctx = handleContext(paths, ids);
  const ports = simplePorts([TURN, NEXT, "cccc0003"]);
  const calls: string[] = [];
  const valid = { v: true };
  const pending = new Map<string, (r: Response) => void>();
  const fetchFn = (async (_url: unknown, init: RequestInit) => {
    const query = String(JSON.parse(String(init.body)).query);
    calls.push(query);
    if (onCall) return onCall(query);
    return new Promise<Response>((res) => pending.set(query, res));
  }) as typeof fetch;
  const client = createClient({ baseUrl: URL_, apiKey: null, fetch: fetchFn, deadline: Date.now() + 10_000, now: Date.now, actor: "agent:claude-code" });
  const tctx: TurnContext = {
    projectId: "demo", projectSource: "local", client, agent: "claude-code", writable: true, mask: async (t) => t,
    sessionRef: ids.ref, httpSessionId: "s1", paths,
    binding: () => ({ ...BIND }),
    identity: async () => ({ principal: BIND.principal, userId: "u1", teamId: null, sharedAdmin: false }),
    localIdentity: () => ({ principal: BIND.principal, userId: "u1", teamId: null, sharedAdmin: false }),
    stillValid: () => valid.v, revoke: async () => {},
    lock: { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), pollMs: 2 },
    maxWaitMs: 2000, deadline: Date.now() + 60_000, now: () => T0, diag: () => {},
  };
  const w: World = {
    tctx, calls, valid,
    answer(query, res) { const f = pending.get(query); assert.ok(f, `止めている検索 ${query}`); pending.delete(query); f(res); },
    async waitCalls(n) { while (calls.length < n) await tick(); },
    // Claude の入口の役: 発言の世代を記録し、index の案内は出力できたとみなして shown を記録する
    send: async (body) => {
      const c = withBoundary(hctx, body);
      const sent = await handleDetailed(c, ports, event("s1", body));
      if (sent.issued) await recordGuidanceShown(c, sent.issued);
      return sent.effect;
    },
    sendAt: (body, now) => handle({ ...hctx, now: () => now }, ports, event("s1", body)),
    find: (query, turn = TURN) => executeTurn(tctx, { v: 1, op: "find", input: { turn, query, scenes: ["design"] } }),
    state: () => { const r = readSession(paths, ids.ref); assert.equal(r.kind, "ok"); return (r as { value: SessionState }).value; },
    put: (s) => writeSession(paths, ids.ref, s),
    raw: () => readFileSync(join(paths.sessions, `${ids.ref}.json`), "utf8"),
  };
  const first = await w.send(humanBody());
  assert.equal(first.guidance?.mode === "index" ? first.guidance.turn : null, TURN);
  return w;
}

const errOf = (r: TurnResult) => { assert.equal(r.response.ok, false, JSON.stringify(r.response)); return (r.response as Extract<V1Response, { ok: false }>).error as Record<string, unknown>; };
const dataOf = (r: TurnResult): any => { assert.equal(r.response.ok, true, JSON.stringify(r.response)); return (r.response as any).data; };

/** find A（first）と B（second）を両方とも通信まで進め、A を失敗させて返す。 */
async function failFirst(w: World): Promise<{ pb: Promise<TurnResult> }> {
  const pa = w.find("first");
  const pb = w.find("second");
  await w.waitCalls(2);
  w.answer("first", fail());
  const ra = await pa;
  assert.deepEqual(errOf(ra), { code: "UNAVAILABLE", message: "memory service error (503)", retryable: true, report_required: false });
  assert.deepEqual([w.state().turns[TURN].status, w.state().turns[TURN].emptyReport], ["exempt", false]);
  return { pb }; // 約束をそのまま返すと async の返り値に取り込まれて待ってしまう
}

// ---- 指摘 7・判断 1 ----

test("find-race-failure-first: 受理済みの B の成功は、A の失敗だけによる免除を置き換えて候補を残し、true を返す。免除の後に始めた find は通信 0 回で CONFLICT", async () => {
  const w = await world();
  const { pb } = await failFirst(w);
  // 免除が決まった後に新しく始めた操作は、入口で CONFLICT（通信しない）
  const late = await w.find("third");
  assert.deepEqual(errOf(late), { code: "CONFLICT", message: "この印は免除済みです", retryable: false });
  assert.equal(w.calls.length, 2, "免除の後の find は通信しない");
  const none = await executeTurn(w.tctx, { v: 1, op: "none", input: { turn: TURN } });
  assert.equal(errOf(none).code, "CONFLICT");
  // 免除の前に入口を通っていた B の成功は受ける
  w.answer("second", hit());
  const rb = await pb;
  assert.deepEqual(dataOf(rb).scene, [M1]);
  assert.equal(dataOf(rb).report_required, true);
  assert.deepEqual(rb.shown, { turn: TURN, ids: ["m1"], gen: 0 });
  const t = w.state().turns[TURN];
  assert.deepEqual([t.status, t.emptyReport, t.candidates, t.matched], ["open", false, ["m1"], { m1: ["design"] }]);
  // 割り込みの無い Stop は、この印で報告を求める
  assert.deepEqual((await w.send(stopBody())).block, { turn: TURN, reason: "report" });
});

test("find-race-success-first: A の成功の後の B の失敗は、候補を残して report_required:true。Stop は報告を求める", async () => {
  const w = await world();
  const pa = w.find("first");
  const pb = w.find("second");
  await w.waitCalls(2);
  w.answer("first", hit());
  assert.equal(dataOf(await pa).report_required, true);
  w.answer("second", fail());
  assert.deepEqual(errOf(await pb), { code: "UNAVAILABLE", message: "memory service error (503)", retryable: true, report_required: true });
  const t = w.state().turns[TURN];
  assert.deepEqual([t.status, t.candidates], ["open", ["m1"]]);
  assert.deepEqual((await w.send(stopBody())).block, { turn: TURN, reason: "report" });
});

test("find-race-both-fail: 順に 2 つとも失敗すると、どちらも false で免除を保つ。後の find は通信 0 回で CONFLICT、Stop は止めない", async () => {
  const w = await world();
  const { pb } = await failFirst(w);
  w.answer("second", fail());
  assert.deepEqual(errOf(await pb), { code: "UNAVAILABLE", message: "memory service error (503)", retryable: true, report_required: false });
  const t = w.state().turns[TURN];
  assert.deepEqual([t.status, t.emptyReport, t.candidates], ["exempt", false, []]);
  assert.equal(errOf(await w.find("retry")).code, "CONFLICT");
  assert.equal(w.calls.length, 2);
  assert.deepEqual(await w.send(stopBody()), { enqueue: [] });
});

test("find-race-empty-success: 失敗による免除の後に受理済みの find が空で成功すると、空報告の免除になり false を返す", async () => {
  const w = await world();
  const { pb } = await failFirst(w);
  w.answer("second", json({ scene: [], extra: [] }));
  const rb = await pb;
  assert.deepEqual([dataOf(rb).report_required, dataOf(rb).scene], [false, []]);
  const t = w.state().turns[TURN];
  assert.deepEqual([t.status, t.emptyReport, t.searched], ["exempt", true, true]);
});

test("find-race-stop-between: A の失敗の後に Stop が入ると、B の成功で候補は残すが、その印を Stop の対象に戻さない。遅れた報告は受ける", async () => {
  const w = await world();
  const { pb } = await failFirst(w);
  assert.deepEqual(await w.send(stopBody()), { enqueue: [] }, "免除の印では止めない");
  w.answer("second", hit());
  const rb = await pb;
  assert.equal(dataOf(rb).report_required, true);
  const s = w.state();
  assert.deepEqual([s.turns[TURN].status, s.turns[TURN].candidates], ["open", ["m1"]]);
  assert.equal(s.latest, null, "Stop の後は最新の印から外れている");
  assert.deepEqual(await w.send(stopBody()), { enqueue: [] }, "後の Stop で過去の印を止めない");
  const rep = await executeTurn(w.tctx, { v: 1, op: "report", input: { turn: TURN, use: ["m1"], skip: [], unread: "rest" } });
  assert.equal(dataOf(rep).recorded, true);
});

test("find-race-utterance-switch: A の失敗の後に人の発言・clear が入ると、B の成功は元の印に残り、Stop は新しい印（または何も）を対象にする", async () => {
  for (const kind of ["human", "clear"] as const) {
    const w = await world();
    const { pb } = await failFirst(w);
    await w.send(kind === "human" ? humanBody("次の話題") : { kind: "session_started", reason: "clear" });
    w.answer("second", hit());
    const rb = await pb;
    assert.equal(dataOf(rb).report_required, true, kind);
    const s = w.state();
    assert.deepEqual([s.turns[TURN].status, s.turns[TURN].candidates], ["open", ["m1"]], kind);
    assert.equal(s.latest, kind === "human" ? NEXT : null, kind);
    const stop = await w.send(stopBody());
    assert.deepEqual(stop.block ?? null, kind === "human" ? { turn: NEXT, reason: "find" } : null, kind);
  }
});

/** TURN を消して、同じ 8 桁で作り直す。 */
function reissue(w: World, how: (t: SessionState["turns"][string]) => { utterance: string; at: number }): void {
  const s = w.state();
  const { [TURN]: old, ...rest } = s.turns;
  const { utterance, at } = how(old);
  w.put(issueTurn({ ...s, turns: rest }, TURN, utterance, false, at));
}

test("find-race-finalized-or-replaced: 受理済みの find の通信中に印が期限切れ・別の発行に替わると、失敗による免除の後でも成功を当てず CONFLICT", async () => {
  // 期限切れは開始時と同じ「期限切れ」、別の発行は「操作開始時と異なる印です」（食い違い 4）
  const cases: [string, (w: World) => void, string][] = [
    // 期限切れ（巡回の前でも、最後の更新から 8 日たった印は受けない）
    ["expired", (w) => { w.tctx.now = () => T0 + EXPIRE_MS; }, "この印は期限切れです"],
    // 同じ 8 桁で別の発行（消えた後に作り直された印）。発行時刻だけ、発言だけが違っても別の発行とみなす
    ["reissued-later", (w) => reissue(w, (t) => ({ utterance: t.utterance, at: T0 + 5 })), "操作開始時と異なる印です"],
    ["reissued-other-utterance", (w) => reissue(w, (t) => ({ utterance: "other-utterance", at: Date.parse(t.createdAt) })), "操作開始時と異なる印です"],
  ];
  for (const [name, change, message] of cases) {
    // 失敗による免除の後
    const w = await world();
    const { pb } = await failFirst(w);
    change(w);
    const before = w.raw();
    w.answer("second", hit());
    const rb = await pb;
    assert.deepEqual([errOf(rb).code, "report_required" in errOf(rb), errOf(rb).message], ["CONFLICT", false, message], name);
    assert.equal(rb.shown, undefined, name);
    assert.ok(!("data" in rb.response), `${name}: data を返さない`);
    assert.equal(w.raw(), before, `${name}: 状態を変えない`);
    // 免除の無い開いた印でも同じ
    let after = "";
    const w2 = await world(async () => { change(w2); after = w2.raw(); return hit(); });
    const r = await w2.find("only");
    assert.deepEqual([errOf(r).code, "report_required" in errOf(r), errOf(r).message], ["CONFLICT", false, message], `${name}（開いた印）`);
    assert.equal(r.shown, undefined, name);
    assert.ok(!("data" in r.response), `${name}（開いた印）: data を返さない`);
    assert.equal(w2.raw(), after, `${name}（開いた印）: 状態を変えない`);
  }
});

test("find-race-failure-after-replaced: 通信中に印が別の発行に替わると、失敗も要否を付けずに CONFLICT で、新しい印を免除しない", async () => {
  const w = await world(async () => {
    const s = w.state();
    const { [TURN]: _drop, ...rest } = s.turns;
    w.put(issueTurn({ ...s, turns: rest }, TURN, "other-utterance", false, T0 + 5));
    return fail();
  });
  const r = await w.find("only");
  assert.deepEqual([errOf(r).code, "report_required" in errOf(r)], ["CONFLICT", false]);
  assert.equal(w.state().turns[TURN].status, "open");
});

// ---- 表示用の世代（IF-02「通信中に後続の発言やリセットがあれば…表示用の集合を上書きしない」「表示時の世代が一致するときだけ反映」）----

test("pending-find-reset: find の通信中に clear・compact が入ると、見出しは返すが shown は開始時の世代で、seen に足さない。resume だけなら足す", async () => {
  for (const reason of ["clear", "compact", "resume"] as const) {
    let w!: World;
    let once = true;
    w = await world(async () => {
      if (once) { once = false; await w.send({ kind: "session_started", reason }); }
      return hit();
    });
    const r = await w.find("q");
    assert.deepEqual(dataOf(r).scene, [M1], reason);
    assert.deepEqual(r.shown, { turn: TURN, ids: ["m1"], gen: 0 }, `${reason}: 開始時の世代`);
    await commitShown(w.tctx, r.shown!);
    const reset = reason !== "resume";
    assert.equal(w.state().displayGen, reset ? 1 : 0, reason);
    assert.deepEqual(w.state().seen, reset ? [] : ["m1"], reason);
    if (reason === "compact") {
      // compact の後に新しく始めた find の結果は、新しい世代で足す
      const fresh = await w.find("again");
      assert.deepEqual(fresh.shown, { turn: TURN, ids: ["m1"], gen: 1 });
      await commitShown(w.tctx, fresh.shown!);
      assert.deepEqual(w.state().seen, ["m1"]);
    }
  }
});

// ---- 8 日の有効期限（PR #207 再レビュー A1） ----

test("expired-during-find: 期限の 1 ms 前に受理した find の通信中に期限を過ぎると、none も CONFLICT で更新日時を延ばさず、find の成功も当てない", async () => {
  const w = await world();
  const last = Date.parse(w.state().turns[TURN].updatedAt);
  w.tctx.now = () => last + EXPIRE_MS - 1;
  const pa = w.find("only");
  await w.waitCalls(1);
  w.tctx.now = () => last + EXPIRE_MS + 1;
  const before = w.raw();
  const n = await executeTurn(w.tctx, { v: 1, op: "none", input: { turn: TURN } });
  assert.deepEqual([errOf(n).code, "report_required" in errOf(n), errOf(n).message], ["CONFLICT", false, "この印は期限切れです"]);
  assert.equal(w.raw(), before, "none は状態を変えない");
  w.answer("only", hit());
  const r = await pa;
  assert.deepEqual([errOf(r).code, "report_required" in errOf(r), errOf(r).message], ["CONFLICT", false, "この印は期限切れです"]);
  assert.equal(r.shown, undefined);
  assert.equal(w.raw(), before, "find も状態を変えない");
  assert.deepEqual(w.state().turns[TURN].candidates, []);
});

test("stop-after-expiry: 巡回の前でも最後の更新から 8 日以上の印では、Stop は止めず、確定・送信予約もしない。破棄は巡回が行う", async () => {
  // 検索前（止めれば find）、報告あり（確定すれば送信予約）
  for (const withReport of [false, true]) {
    const w = await world(async () => hit());
    if (withReport) {
      assert.equal((await w.find("q")).response.ok, true);
      assert.equal((await executeTurn(w.tctx, { v: 1, op: "report", input: { turn: TURN, use: ["m1"], skip: [], unread: "rest" } })).response.ok, true);
    }
    const last = Date.parse(w.state().turns[TURN].updatedAt);
    for (const offset of [0, 1]) {
      const before = w.raw();
      const r = await w.sendAt(stopBody(), last + EXPIRE_MS + offset);
      assert.deepEqual(r, { enqueue: [] }, `report=${withReport} +${offset}`);
      assert.equal(w.raw(), before, "状態を変えない");
    }
    // 1 ms 前なら通常どおり（検索前は find で止める、報告ありは確定して送信予約）
    const r = await w.sendAt(stopBody(), last + EXPIRE_MS - 1);
    assert.deepEqual(r, withReport ? { enqueue: ["usage"] } : { block: { turn: TURN, reason: "find" }, enqueue: [] });
  }
});

test("find-race-identity-changed: 並行した find A・B の通信中に本人のキャッシュの世代が進むと、どちらも DENIED で候補・seen・免除を残さない。Stop は検索を求める", async () => {
  const w = await world();
  const before = w.raw();
  const pa = w.find("first");
  const pb = w.find("second");
  await w.waitCalls(2);
  w.valid.v = false;
  w.answer("first", hit());
  w.answer("second", fail());
  for (const r of [await pa, await pb]) {
    assert.deepEqual([errOf(r).code, "report_required" in errOf(r), r.shown], ["DENIED", false, undefined]);
  }
  assert.equal(w.raw(), before, "候補・免除・seen を残さない");
  const t = w.state().turns[TURN];
  assert.deepEqual([t.searched, t.candidates, t.status, w.state().seen], [false, [], "open", []]);
  const stop = await w.send(stopBody(false));
  assert.deepEqual(stop.block, { turn: TURN, reason: "find" });
});

// 記憶の検索の照合（src/core/text_match.ts）と、起動時のデータの修正の単体テスト。
// Python 版の tests/test_text_match.py・tests/test_migrations.py にあった確認を移したもの。
import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMON_MIN_DOCS, COMMON_RATIO, MAX_TERMS, SUBTERM_WEIGHT, extractTerms, normalize, rankDetailed, scoreMasks } from "../src/core/text_match";
import { applyMigrations, backfillDerivedColumns } from "../src/db/migrate";
import { SqliteDb } from "../src/db/sqlite";
import { flagAgedMemories, resetAgedCheckForTest } from "../src/routes/context";

const MIGRATIONS = process.env.MIGRATIONS_DIR ?? "migrations";
const terms = (q: string) => extractTerms(q).map(([t]) => t);
const weights = (q: string) => Object.fromEntries(extractTerms(q));
const ranked = (docs: string[], q: string, tags: Record<string, string[]> = {}) =>
  rankDetailed(docs, q, (d) => d, (d) => tags[d] ?? []).map(([, d]) => d);

test("語の取り出し: 空白の無い日本語の文から、漢字・カタカナの語を取り出す", () => {
  assert.deepEqual(terms("認証の有効期限を延ばしたい").slice(0, 2), ["認証", "有効期限"]);
  assert.deepEqual(terms("ワークツリーでレビューして"), ["ワークツリー", "レビュー"]);
  assert.deepEqual(terms("認証"), ["認証"], "2 文字の漢字語も語になる");
  assert.deepEqual(terms("決定事"), ["決定事"], "3 文字の漢字語は分けない");
});

test("語の取り出し: 1 文字の漢字・ひらがなだけの文・記号・絵文字は語にしない", () => {
  assert.deepEqual(terms("これはなに"), []);
  assert.deepEqual(terms("値を見る"), []);
  assert.deepEqual(terms("ーー"), [], "長音だけのカタカナは語にしない");
  for (const q of ["", "   ", "!!!", "*", "😀🔥", "<script>"]) assert.ok(Array.isArray(extractTerms(q)), q);
  assert.deepEqual(terms("*"), []);
  assert.deepEqual(terms("'; DROP TABLE memories;--"), ["drop", "table", "memories"], "SQL のような文字列も、ただの語");
});

test("語の取り出し: 長い漢字語と英数字の複合語は、部分の語を弱い重みで足す", () => {
  const kanji = weights("有効期限切替");
  assert.deepEqual([kanji["有効期限切替"], kanji["有効"], kanji["切替"]], [1.0, SUBTERM_WEIGHT, SUBTERM_WEIGHT]);
  const ascii = weights("isac-pr-review-v2 を直す");
  assert.deepEqual([ascii["isac-pr-review-v2"], ascii.review, ascii.isac, "v2" in ascii], [1.0, SUBTERM_WEIGHT, SUBTERM_WEIGHT, true]);
});

test("語の取り出し: 英語の一般的な語は除く。全角英数・半角カナはそろえる。重複は除き、数に上限がある", () => {
  assert.deepEqual(terms("How to fix the JWT auth"), ["fix", "jwt", "auth"]);
  assert.deepEqual(terms("ＪＷＴ認証"), ["jwt", "認証"]);
  assert.deepEqual(terms("ﾜｰｸﾂﾘｰ"), ["ワークツリー"]);
  assert.deepEqual(terms("認証 認証 認証"), ["認証"]);
  assert.equal(extractTerms(Array.from({ length: MAX_TERMS * 2 }, (_, i) => `word${i}`).join(" ")).length, MAX_TERMS);
  assert.equal(normalize("ＡＢＣ ﾃｽﾄ"), "abc テスト");
  assert.equal(normalize(null), "");
});

const DOCS = ["JWT 認証の有効期限を 30 日に延長した", "Stripe の Webhook を追加", "有効期限切れのトークンを削除するバッチ", "認証まわりの確認"];

test("順位: 日本語のクエリで、語を含む記憶が見つかり、多く一致するものが上に来る。一致しなければ空", () => {
  const result = ranked(DOCS, "認証の有効期限を延ばしたい");
  assert.equal(result[0], "JWT 認証の有効期限を 30 日に延長した");
  assert.ok(!result.includes("Stripe の Webhook を追加"));
  assert.deepEqual(ranked(DOCS, "zzzqqq ないことば"), []);
  assert.deepEqual(ranked([], "認証"), []);
  assert.deepEqual(ranked(DOCS, ""), []);
});

test("順位: 少ない記憶にしか出ない語を重く見る。タグの一致は本文より重い。同じスコアなら渡された順", () => {
  assert.equal(ranked(["確認した A", "確認した B", "確認した C", "Webhook を確認した"], "Webhook の確認")[0], "Webhook を確認した");
  assert.equal(ranked(["本文に stripe とだけ書いた", "決済の話"], "stripe", { "決済の話": ["stripe"] })[0], "決済の話");
  const same = ["認証 その1", "認証 その2", "認証 その3"];
  assert.deepEqual(ranked(same, "認証"), same);
});

test("順位: 英数字は部分文字列で、大文字と小文字を区別せずに照合する", () => {
  assert.deepEqual(ranked(["edit .claude/workflows/x.js"], "workflow"), ["edit .claude/workflows/x.js"]);
  assert.deepEqual(ranked(["Uses JWT tokens"], "jwt"), ["Uses JWT tokens"]);
});

test("順位: 候補の 2 割を超える記憶に出てくる語は使わない。候補が少ないときは使う", () => {
  const n = 30;
  const common = Math.floor(n * COMMON_RATIO) + 1;
  const docs = [...Array.from({ length: common }, (_, i) => `ドキュメント: f${i}.md を編集`), ...Array.from({ length: n - common - 1 }, (_, i) => `作業 ${i}`), "Webhook の署名検証を追加"];
  assert.deepEqual(ranked(docs, "ドキュメントをまとめて"), []);
  assert.deepEqual(ranked(docs, "ドキュメントの Webhook"), ["Webhook の署名検証を追加"]);
  const few = ["ドキュメント A", "ドキュメント B", ...Array.from({ length: COMMON_MIN_DOCS - 3 }, () => "別")];
  assert.ok(few.length < COMMON_MIN_DOCS);
  assert.deepEqual(ranked(few, "ドキュメント"), ["ドキュメント A", "ドキュメント B"]);
});

// ---- 起動時のデータの修正（Python 版が作った DB を初めて開くとき） ----

function legacyDb(rows: string): SqliteDb {
  const db = new SqliteDb(":memory:");
  db.execScript(`CREATE TABLE memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT, type TEXT NOT NULL, content TEXT NOT NULL, summary TEXT,
      importance REAL DEFAULT 0.5, metadata TEXT, created_by TEXT, created_at TEXT NOT NULL, expires_at TEXT, access_count INTEGER DEFAULT 0, last_accessed_at TEXT);
    INSERT INTO memories (id, scope, scope_id, type, content, created_at, expires_at, metadata) VALUES ${rows};`);
  return db;
}
const expiries = (db: SqliteDb) =>
  Object.fromEntries((db.raw.prepare("SELECT id, expires_at FROM memories").all() as { id: string; expires_at: string | null }[]).map((r) => [r.id, r.expires_at]));

test("データの修正: 未完了の todo（status なし・metadata なしを含む）と決定・知見の期限を外す。完了した todo と作業はそのまま。2 回目は何もしない", () => {
  const row = (id: string, type: string, expires: string, metadata: string | null) =>
    `('${id}', 'project', 'p', '${type}', '${id}', '2025-01-01T00:00:00', '${expires}', ${metadata === null ? "NULL" : `'${metadata}'`})`;
  const db = legacyDb([
    row("past", "todo", "2026-01-01T00:00:00", '{"status": "pending"}'), row("future", "todo", "2099-01-01T00:00:00", '{"status": "pending"}'),
    row("nostatus", "todo", "2026-01-01T00:00:00", "{}"), row("nullmeta", "todo", "2026-01-01T00:00:00", null),
    row("done", "todo", "2026-01-01T00:00:00", '{"status": "done"}'), row("work", "work", "2026-01-01T00:00:00", '{"status": "pending"}'),
    row("decision", "decision", "2099-01-01T00:00:00", "{}"), row("knowledge", "knowledge", "2025-01-01T00:00:00", null),
  ].join(", "));
  applyMigrations(db, MIGRATIONS);
  const expected = { past: null, future: null, nostatus: null, nullmeta: null, done: "2026-01-01T00:00:00", work: "2026-01-01T00:00:00", decision: null, knowledge: null };
  assert.deepEqual(expiries(db), expected);
  // 修正は初めて開くときの 1 回だけ。その後に付いた期限（期限つきで保存した決定など）は外さない
  db.execScript("UPDATE memories SET expires_at = '2099-12-31T00:00:00' WHERE id = 'decision'");
  assert.deepEqual(applyMigrations(db, MIGRATIONS), []);
  assert.deepEqual(expiries(db), { ...expected, decision: "2099-12-31T00:00:00" });
});

test("1 年たった記憶への印付け: 境目・すでにある印・確認済み・2 回目", async () => {
  const db = new SqliteDb(":memory:");
  applyMigrations(db, MIGRATIONS);
  const day = 86400000;
  const at = (daysAgo: number, shiftMs = 0) => new Date(Date.now() - daysAgo * day + shiftMs).toISOString().slice(0, 23) + "000";
  const add = (id: string, type: string, createdAt: string, extra: Record<string, unknown> = {}) => {
    const cols = { id, scope: "project", scope_id: "p", type, content: id, created_at: createdAt, ...extra };
    db.raw.prepare(`INSERT INTO memories (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map(() => "?").join(", ")})`).run(...(Object.values(cols) as never[]));
  };
  add("old-d", "decision", at(366));
  add("just-old", "knowledge", at(365, -60000)); // 365 日と 1 分
  add("not-yet", "decision", at(365, 60000)); // 365 日に 1 分足りない
  add("old-w", "work", at(500));
  add("old-dep", "decision", at(500), { deprecated: 1 });
  add("flagged", "decision", at(500), { review_flag: "needs_review", review_reason: "誤りの可能性: X" });
  add("checked", "decision", at(800), { review_checked_at: at(100) });
  add("checked-long-ago", "decision", at(800), { review_checked_at: at(400) });
  const flags = () => Object.fromEntries((db.raw.prepare("SELECT id, review_flag, review_reason FROM memories").all() as any[]).map((r) => [r.id, r.review_flag ? r.review_reason : null]));
  resetAgedCheckForTest();
  await flagAgedMemories(db);
  const aged = "保存から1年が経過した（まだ有効か確認する）";
  const expected = { "old-d": aged, "just-old": aged, "not-yet": null, "old-w": null, "old-dep": null, flagged: "誤りの可能性: X", checked: null, "checked-long-ago": aged };
  assert.deepEqual(flags(), expected);
  const flaggedAt = db.raw.prepare("SELECT review_flagged_at FROM memories WHERE id = 'old-d'").get() as { review_flagged_at: string };
  resetAgedCheckForTest();
  await flagAgedMemories(db, Date.now() + 2 * 3600 * 1000);
  assert.deepEqual(flags(), expected);
  assert.deepEqual(db.raw.prepare("SELECT review_flagged_at FROM memories WHERE id = 'old-d'").get(), flaggedAt, "2 回目は、付いている印を書き直さない");
});

test("検索用の列の作り直し: 列を書かない道具で本文を書き換えた記憶は、すべて作り直すと検索に当たる", () => {
  const db = new SqliteDb(":memory:");
  applyMigrations(db, MIGRATIONS);
  db.execScript(`INSERT INTO memories (id, scope, scope_id, type, content, tags, created_at) VALUES ('a', 'project', 'p', 'work', 'ワークツリーの話', '["x"]', '2026-01-01T00:00:00')`);
  assert.equal(backfillDerivedColumns(db), 1);
  // Python 版に戻して PATCH した状態（本文とタグだけが変わり、検索用の列は古いまま）
  db.execScript(`UPDATE memories SET content = 'レビューの話', tags = '["y"]' WHERE id = 'a'`);
  assert.equal(backfillDerivedColumns(db), 0, "ふつうの埋め直しは、列が空の行だけを見る");
  const norm = () => ({ ...(db.raw.prepare("SELECT content_norm, tags_norm FROM memories WHERE id = 'a'").get() as object) });
  assert.deepEqual(norm(), { content_norm: "ワークツリーの話", tags_norm: "x" });
  assert.equal(backfillDerivedColumns(db, { all: true }), 1);
  assert.deepEqual(norm(), { content_norm: "レビューの話", tags_norm: "y" });
});


test("scoreMasks の weight は一致した語の重みの合計（部品の語は 0.5、数えない語は入れない）", () => {
  const t: [string, number][] = [["alpha", 1], ["bravo-charlie", 1], ["bravo", SUBTERM_WEIGHT]];
  // 語ごとの印: 0 = 無し、1 = 本文、2 = タグ
  const r = scoreMasks(t, ["000", "100", "001", "111", "200"]);
  assert.deepEqual(r.map((x) => x.weight), [0, 1, SUBTERM_WEIGHT, 2.5, 1]);
  assert.deepEqual(r.map((x) => x.matched.length), [0, 1, 1, 3, 1]);
  // 多くの記憶に出る語（COMMON_RATIO を超える）は数えない
  const many = Array.from({ length: COMMON_MIN_DOCS }, () => "10");
  many.push("01");
  const common = scoreMasks([["common", 1], ["rare", 1]], many);
  assert.equal(common[0].weight, 0, "ほぼ全部に出る語は、重みにも入れない");
  assert.equal(common[0].score, 0);
  assert.equal(common[COMMON_MIN_DOCS].weight, 1);
  // 語・候補が無ければ空
  assert.deepEqual(scoreMasks([], ["", ""]), [{ score: 0, matched: [], weight: 0 }, { score: 0, matched: [], weight: 0 }]);
  assert.deepEqual(scoreMasks(t, []), []);
});

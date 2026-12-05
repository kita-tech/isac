# ユーザー ID をメールアドレスの形に限る Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `POST /admin/users` で新しく作るユーザーの ID を、メールアドレスの形（小文字にそろえた値）に限る。管理画面のフォームも同じ検査をする。

**Architecture:** 検査と正規化の関数を `memory-service/src/core/user_id.ts` に置き、`createUser`（`src/routes/admin.ts`）だけが使う。既存ユーザーを指す経路（PATCH・DELETE・regenerate-key・メンバーの追加）は検査しない。管理画面は `web/src/lib/users.ts` に同じ正規表現を持つ（web は memory-service のソースを読み込まないため、二重に持つ。両方のテストで同じ例を確かめる）。

**Tech Stack:** TypeScript（Hono・node:test）、React（Void）・vitest・Playwright、pytest、bash

**Spec:** `docs/superpowers/specs/2026-12-05-user-id-email-design.md`

## Global Constraints

- 検査するのは `POST /admin/users` の `id` だけ。既存の非メール ID のユーザーは、ログイン・読み書き・編集・削除・キーの再発行・メンバーの追加ができ続けること
- 正規化: 前後の空白を除き（`trim()`）、全体を小文字（`toLowerCase()`。ロケールに依存しない方）にしてから検査・保存する。応答の `user_id` は正規化した値
- 形（緩い検査）: `^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$`（ローカル部に空白と `@` なし、ドメインは `.` で区切った 2 つ以上の空でないラベル）
- 長さ: 正規化した後の値で 128 文字（`MAX_ID_LENGTH`）まで
- 形が違えば 422。`detail` は既存の検証エラーと同じ配列の形で、`msg` は `ID はメールアドレスの形（例: alice@example.com）で指定する`、`loc` は `["body", "id"]`
- 管理画面: 入力欄は `type="email"`、ラベル「ID（メールアドレス）」、例 `alice@example.com`。形が違えばサーバーに送らず `ID はメールアドレスの形（例: alice@example.com）で入力してください` を出す
- テストのための ID は `@example.com` のドメインを使う

## Review Focus

1. 大文字違いの重複: `alice@example.com` がいるときに `Alice@Example.COM` で作ると、409（別のユーザーにならない） → Task 1 のテスト
2. 小文字にすると長さが変わる文字: `İ`（U+0130）は `toLowerCase()` で 2 文字になる。正規化した後で 128 文字を超えたら 422 → Task 1 のテスト
3. NUL 入りの ID: `alice@exa\x00mple.com` は NUL を除いた `alice@example.com` で作られる（`readBody` が先に除く。今の NUL のテストを書き換える） → Task 2
4. 既存の非メール ID のユーザー（SQL で直接入れた `legacy`）を、メンバーに追加・PATCH・キーの再発行・DELETE できる → Task 1 のテスト
5. 前後の空白: `" bob@example.com "` は `bob@example.com` で作られる。途中の空白（`bob @example.com`）は 422 → Task 1 のテスト

---

### Task 1: Memory Service で ID を検査・正規化する

**Files:**
- Create: `memory-service/src/core/user_id.ts`
- Modify: `memory-service/src/routes/admin.ts`（`createUser`。今の 68〜80 行目）
- Test: `memory-service/test/admin.test.ts`（新しいテストを足す）。`POST /admin/users` で非メールの ID を作っている既存の単体テスト（`admin.test.ts`・`review.test.ts`・`web_admin.test.ts`）の ID をメールアドレスに直す（`"alice"` → `"alice@example.com"` のように。その ID を参照するパス・期待値も合わせる）。SQL で直接ユーザーを入れているテスト（`app.test.ts`・`write.test.ts`）は直さない

**Interfaces:**
- Produces: `export const EMAIL_ID_RE: RegExp`、`export function normalizeUserId(raw: string): string`（trim と toLowerCase だけ）、`export function isEmailUserId(id: string): boolean`（正規化済みの値を受け、形と長さ ≤ `MAX_ID_LENGTH` を見る）

- [ ] **Step 1: 失敗するテストを書く**（`admin.test.ts` に足す。`client`・`newDb`・`ADMIN_KEY` は既存のものを使う）

```ts
test("利用者の作成: ID はメールアドレスの形だけ。前後の空白を除き小文字にそろえる", async () => {
  const call = client(newDb());
  const post = (id: unknown) => call("POST", "/admin/users", { key: ADMIN_KEY, json: { id } });
  const ok = await post(" Alice@Example.COM ");
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user_id, "alice@example.com");
  assert.equal((await post("alice@example.com")).status, 409, "大文字違いは同じ利用者");
  assert.equal((await post("a.b+tag@sub.example.co.jp")).body.user_id, "a.b+tag@sub.example.co.jp");
  for (const bad of ["alice", "alice@", "@example.com", "alice@example", "alice@.com", "alice@example.", "alice@ex..com",
                     "a@b@example.com", "bob @example.com", "", "admin", "anonymous"]) {
    const r = await post(bad);
    assert.equal(r.status, 422, bad);
    assert.equal(r.body.detail[0].msg, "ID はメールアドレスの形（例: alice@example.com）で指定する");
    assert.deepEqual(r.body.detail[0].loc, ["body", "id"]);
  }
  const local = (n: number) => "a".repeat(n - "@example.com".length) + "@example.com";
  assert.equal((await post(local(128))).status, 200);
  assert.equal((await post(local(129))).status, 422);
  assert.equal((await post("İ" + local(127))).status, 422, "小文字にして 129 文字になる");
});

test("非メールの ID の既存ユーザーは、メンバーへの追加・編集・キーの再発行・削除ができる", async () => {
  // SQL で legacy を直接入れ（app.test.ts と同じ形）、POST /projects/p/members {user_id:"legacy"}・
  // PATCH /admin/users/legacy {role:"viewer"}・POST /admin/users/legacy/regenerate-key・新しいキーで GET /projects・
  // DELETE /admin/users/legacy がすべて 200 になることを確かめる
});
```

- [ ] **Step 2: 失敗を確かめる** — Run: `bash tests/run_all_tests.sh --unit-only` / Expected: 上の 2 つのうち 1 つ目が FAIL（`alice` が 200 で作れる）

- [ ] **Step 3: `user_id.ts` を作り、`createUser` で `readBody` の後に `const id = normalizeUserId(body.id)` → `isEmailUserId(id)` でなければ `validationError("body", [{ type: "value_error", loc: ["id"], msg, input: body.id }])` を投げる。INSERT・監査ログ・存在確認・応答はすべて `id` を使う**（`ValidationIssue` の項目名は `src/core/validate.ts` に合わせる）

- [ ] **Step 4: 既存の単体テストの ID をメールアドレスに直す**（Files の通り）

- [ ] **Step 5: 通ることを確かめる** — Run: `bash tests/run_all_tests.sh --unit-only` / Expected: 型検査と単体テストがすべて PASS

- [ ] **Step 6: Commit** — `memory-service: 新しく作るユーザーの ID をメールアドレスの形に限り、小文字にそろえる`

### Task 2: HTTP ごしのテスト（pytest・フック）の ID を直し、境界のテストを足す

**Files:**
- Modify: `tests/conftest.py`（`test-user-a` → `test-user-a@example.com`。辞書のキー `user_a`・`user_b` は変えない。キーの作り方を `user_id.split("@")[0]` から作る形に直す）
- Modify: `tests/test_permission.py`（`_make_user` の ID を `f"tmp-{unique_scope_id}"[:48] + "@example.com"` のように。`unique_scope_id` の大文字は無い前提だが `.lower()` を付ける）
- Modify: `tests/test_memory_service.py`（2301〜2420 行目付近・4718・4743 の `f"...-{uuid}"` を `@example.com` 付きに。`test_admin_ids_boundary` の利用者の 128/129 文字を `local(128)`・`local(129)` の形（Task 1 と同じ）に。`test_nul_is_removed_from_every_field` の `uid` を `f"u{hex}@example.com"`、NUL は `@` の前に入れる。メンバー追加の `user_id: "u"*129` の 422 はそのまま）
- Modify: `tests/test_hooks.sh`（`KEY_USER="hook-key-user-$$@example.com"`）

- [ ] **Step 1: 上の通りに直す**
- [ ] **Step 2: 通ることを確かめる** — Run: `bash tests/run_all_tests.sh --quick`、その後 `bash tests/run_all_tests.sh --worker-only` / Expected: すべて PASS（Cloudflare 版でも同じ挙動）
- [ ] **Step 3: Commit** — `テスト: API ごしに作る利用者の ID をメールアドレスにする`

### Task 3: 管理画面のフォーム

**Files:**
- Modify: `web/src/lib/users.ts`（`isEmailUserId` と `normalizeUserId` を足す。値は Global Constraints の通り。Task 1 と同じ名前・同じ挙動）
- Test: `web/src/lib/users.test.ts`（Task 1 の正常・異常の例と同じ値で `isEmailUserId(normalizeUserId(x))` を確かめる）
- Modify: `web/pages/admin/users.tsx`（`CreateUserCard`: 空のチェックの後に形のチェック、送るのは `normalizeUserId(id)`。入力欄 `type="email"`・ラベル・例を Global Constraints の通りに。ブラウザ自身の email の検査で送信が止まらないよう、`<form noValidate>` にする）
- Modify: `tests/test_web.sh`（作る利用者を `boss@example.com`・`alice@example.com`・`carol@example.com`・`dave@example.com` に。メンバーの追加・コメントも合わせる）
- Modify: `web/e2e/helpers.ts`・`web/e2e/admin.spec.ts`（`createUser('erin', ...)` → `erin@example.com`、`current-user` の期待値、フォームに入れる `boss2`・`frank` をメールアドレスに。e2e を 1 つ足す: フォームに `frank` を入れると `create-user-error` に上のエラー文が出て、ユーザーは増えない）

- [ ] **Step 1: `users.test.ts` に失敗するテストを書く** — Run: `cd web && npx vitest run src/lib/users.test.ts` / Expected: FAIL（関数が無い）
- [ ] **Step 2: `users.ts` に実装し、PASS を確かめる**
- [ ] **Step 3: フォームと e2e・`test_web.sh` を直す**
- [ ] **Step 4: 通ることを確かめる** — Run: `bash tests/run_all_tests.sh --web-only` / Expected: 単体テストと Playwright がすべて PASS
- [ ] **Step 5: Commit** — `web: ユーザーを作るフォームで ID をメールアドレスに限る`

### Task 4: 文書

**Files（全文を読んでから直す）:**
- `docs/MEMORY_SERVICE.md`: API 表の `POST /admin/users` の説明に「ID はメールアドレスの形（小文字にそろえる）」。`#### POST /admin/users` の節が無ければ PATCH の節の前に足す（形・正規化・422・既存の非メール ID は使い続けられること・ID の変更 API は無いこと）。`DELETE` の節の応答例 `"user_id": "alice"` を `alice@example.com` に
- `docs/TEAM_SHARING.md`: 3 章の例の `"alice"` を `alice@example.com` に（2 か所）
- `web/README.md`: ユーザーを作る説明・テスト用の利用者の名前
- `CLAUDE.md`: 技術的決定事項に 1 行（2026-12-05。新しく作るユーザーの ID はメールアドレスの形で小文字にそろえる。将来のメールの疎通確認の準備。既存の非メール ID はそのまま使える。ID を変える API は無い）
- 他に `grep -rn '"id": "alice"\|id.*alice' docs web/README.md` で残りを探す（設計書・計画書の過去の記録は直さない）

- [ ] **Step 1: 直す**
- [ ] **Step 2: Commit** — `docs: ユーザー ID をメールアドレスの形に限ったことを書く`

### 仕上げ（PR 前チェック）

- [ ] 組み込みの `/code-review` を行い、指摘を直す
- [ ] `bash tests/run_all_tests.sh`（フル）が通る

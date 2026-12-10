# todo の持ち主を API キーのユーザーで決める Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** API キーで個人を特定できるときは、git のメールアドレスが何であっても、その人の todo を一覧と注入に出す。

**Architecture:** 「個人を特定できるか」と「自分の todo の条件」を `core/auth.ts` の 2 つの関数に置き、`/my/todos`・`/context`・保存がそれを使う。呼ぶ側（スキル・フック）のコードは変えない。

**Tech Stack:** TypeScript（Hono、SQLite / D1）、pytest、node:test

**Spec:** `docs/superpowers/specs/2026-12-10-todo-owner-from-api-key-design.md`

## Global Constraints

- 認証なし（`anonymous`）と共有の `ADMIN_API_KEY`（`admin`）の動きは変えない（送られた `owner` を使う）。
- 記憶の閲覧権限・`PATCH`・`/import`・`/projects/{project_id}/import` は変えない。
- `/my/todos` の `owner` は必須のまま（無ければ 422）。`my_todos` の層は `owner` が送られたときだけ作る。
- `owner` の置き換えで `warnings` を出さない。
- スキーマの変更・データの移行はしない。main へ直接 push しない。PR は人に頼まれてから作る。

## Review Focus

- `created_by` と `owner` の OR が括弧から漏れ、他プロジェクト・廃止済み・knowledge が一覧に混ざる → 混ざらない（Task 1）
- `/batch` で保存した todo → `/store` と同じく `owner` が置き換わる（Task 1）
- ロールが `admin` の個人キー → 管理者でも、一覧は自分の todo だけ（Task 1）
- 認証なしのサーバーに個人のキーを付けて呼ぶ → 個人として扱う（Task 1）
- 本人が作り、`owner` が他人の todo → 本人と `owner` の人の両方に出る（Task 1）

---

### Task 1: Memory Service の判定・一覧・注入・保存

**Files:**
- Modify: `memory-service/src/core/auth.ts`（末尾に関数 2 つ）
- Modify: `memory-service/src/routes/projects.ts`（`getMyTodos`）
- Modify: `memory-service/src/routes/context.ts`（`my_todos` の層）
- Modify: `memory-service/src/routes/store.ts`（`enforceTypeMetadata`）
- Test: `tests/test_permission.py`（新しいクラス `TestTodoOwner`）、`memory-service/test/todo_owner.test.ts`（新規）

**Interfaces（Produces）:**

```ts
/** API キーから特定できた個人の ID。anonymous（キーなし）と共有の管理者キーは null */
export function identifiedUserId(user: CurrentUser): string | null
/** 「自分の todo」に絞る条件（"(...)" の形。? の順に params）と、絞り込みに使った持ち主 */
export function myTodosFilter(user: CurrentUser, sentOwner: string): { sql: string; params: string[]; owner: string }
```

`myTodosFilter` の値:
- 特定できる: `sql` = `(created_by = ? OR json_extract(metadata, '$.owner') = ?)`、`params` = `[id, id]`、`owner` = id
- できない: `sql` = `(json_extract(metadata, '$.owner') = ?)`、`params` = `[sentOwner]`、`owner` = sentOwner

- [ ] **Step 1: 権限テスト（認証あり）を書く** — `tests/test_permission.py` の末尾に足す

種は管理者の `POST /import` で入れる（`created_by` と `metadata.owner` を好きに決められる）。

```python
class TestTodoOwner:
    """自分の todo は API キーのユーザーで決まる（送った owner は使わない）"""

    OTHER = "other-git@example.com"  # 利用者ではない git のアドレス

    def _seed(self, admin: APIClient, pid: str, name: str, created_by: str, owner: str, **extra) -> str:
        mid = f"{pid}-{name}"
        item = {"id": mid, "scope": "project", "scope_id": pid, "type": "todo", "content": f"署名付きクッキーの点検 {name}",
                "created_by": created_by, "metadata": {"owner": owner, "status": "pending"}, **extra}
        r = admin.post("/import", json={"memories": [item]})
        assert r.status_code == 200 and r.json()["imported"] == 1, r.text
        return mid

    def _ids(self, client: APIClient, pid: str, owner: str, status: str = "pending") -> set[str]:
        r = client.get("/my/todos", params={"project_id": pid, "owner": owner, "status": status})
        assert r.status_code == 200, r.text
        return {t["id"] for t in r.json()["todos"]}

    @pytest.fixture
    def seeded(self, admin_client, test_users, project_with_both_users):
        pid, a, b = project_with_both_users, test_users["user_a"].user_id, test_users["user_b"].user_id
        ids = {
            "created": self._seed(admin_client, pid, "created", a, self.OTHER),
            "owned": self._seed(admin_client, pid, "owned", "admin", a),
            "a_for_b": self._seed(admin_client, pid, "a_for_b", a, b),
            "b": self._seed(admin_client, pid, "b", b, b),
            "done": self._seed(admin_client, pid, "done", a, self.OTHER, metadata={"owner": self.OTHER, "status": "done"}),
            "knowledge": self._seed(admin_client, pid, "knowledge", a, a, type="knowledge"),
            "elsewhere": self._seed(admin_client, pid, "elsewhere", a, a, scope_id=f"{pid}-x"),
            "deprecated": self._seed(admin_client, pid, "deprecated", a, a),
        }
        assert admin_client.patch(f"/memory/{ids['deprecated']}/deprecate", json={"deprecated": True}).status_code == 200
        return pid, ids

    def test_list_ignores_sent_owner(self, seeded, user_a_client, user_b_client, test_users):
        pid, ids = seeded
        mine = {ids["created"], ids["owned"], ids["a_for_b"]}
        b = test_users["user_b"].user_id
        for owner in (self.OTHER, test_users["user_a"].user_id, b):  # 他人を指定しても自分の todo
            assert self._ids(user_a_client, pid, owner) == mine
        assert self._ids(user_a_client, pid, self.OTHER, "done") == {ids["done"]}
        assert self._ids(user_a_client, pid, self.OTHER, "all") == mine | {ids["done"]}
        assert self._ids(user_b_client, pid, self.OTHER) == {ids["b"], ids["a_for_b"]}

    def test_response_owner_is_the_one_used(self, seeded, user_a_client, test_users):
        pid, _ = seeded
        r = user_a_client.get("/my/todos", params={"project_id": pid, "owner": self.OTHER}).json()
        assert r["owner"] == test_users["user_a"].user_id

    def test_owner_param_is_still_required(self, user_a_client, project_with_user_a):
        assert user_a_client.get("/my/todos", params={"project_id": project_with_user_a}).status_code == 422

    def test_shared_admin_key_uses_sent_owner(self, seeded, admin_client, test_users):
        pid, ids = seeded
        assert self._ids(admin_client, pid, self.OTHER) == {ids["created"]}
        assert self._ids(admin_client, pid, test_users["user_a"].user_id) == {ids["owned"]}

    def test_personal_admin_sees_only_own(self, seeded, admin_client, unique_scope_id):
        pid, _ = seeded
        uid = f"adm-{unique_scope_id}"[:48].lower() + "@example.com"
        key = admin_client.post("/admin/users", json={"id": uid, "role": "admin"}).json()["api_key"]
        try:
            mine = self._seed(admin_client, pid, "adm", uid, self.OTHER)
            assert self._ids(APIClient(key), pid, self.OTHER) == {mine}
        finally:
            admin_client.delete(f"/admin/users/{uid}")

    def test_context_my_todos(self, seeded, user_a_client, admin_client):
        pid, ids = seeded
        def todos(client, body):
            r = client.post(f"/context/{pid}", json={"query": "署名付きクッキー", "max_tokens": 8000, "min_weight": 0, **body})
            assert r.status_code == 200, r.text
            return {m["id"] for m in r.json()["my_todos"]}
        assert todos(user_a_client, {"owner": self.OTHER}) == {ids["created"], ids["owned"], ids["a_for_b"]}
        assert todos(user_a_client, {}) == set()
        assert todos(admin_client, {"owner": self.OTHER}) == {ids["created"]}

    @pytest.mark.parametrize("path", ["/store", "/batch"])
    def test_save_replaces_owner(self, path, user_a_client, test_users, project_with_user_a):
        entry = {"content": "保存の持ち主", "type": "todo", "scope": "project", "scope_id": project_with_user_a,
                 "category": "test", "tags": ["todo"], "metadata": {"owner": self.OTHER}}
        body = entry if path == "/store" else {"operations": [{"op": "store", "entry": entry}]}
        r = user_a_client.post(path, json=body)
        assert r.status_code == 200, r.text
        saved = r.json() if path == "/store" else r.json()["results"][0]
        assert not saved.get("warnings")
        assert user_a_client.get(f"/memory/{saved['id']}").json()["metadata"]["owner"] == test_users["user_a"].user_id

    def test_shared_admin_key_keeps_sent_owner(self, admin_client, unique_scope_id):
        r = admin_client.post("/store", json={"content": "共有キーの todo", "type": "todo", "scope": "project", "scope_id": unique_scope_id,
                                              "category": "test", "tags": ["todo"], "metadata": {"owner": self.OTHER}})
        assert admin_client.get(f"/memory/{r.json()['id']}").json()["metadata"]["owner"] == self.OTHER
```

- [ ] **Step 2: 単体テストを書く** — `memory-service/test/todo_owner.test.ts`

`review.test.ts` の `newDb` の作り方を使う。確かめること:

```ts
// getCurrentUser(db, { requireAuth: false, adminApiKey: "shared" }, ...) で作った利用者に対して
assert.equal(identifiedUserId(anonymous), null);          // キーなし
assert.equal(identifiedUserId(sharedAdmin), null);        // apiKey: "shared"
assert.equal(identifiedUserId(personal), "alice@example.com"); // 認証なしのサーバーでも、個人のキーなら特定できる
assert.deepEqual(myTodosFilter(anonymous, "git@example.com").params, ["git@example.com"]);
assert.deepEqual(myTodosFilter(personal, "git@example.com").params, ["alice@example.com", "alice@example.com"]);
assert.equal(myTodosFilter(personal, "git@example.com").owner, "alice@example.com");
```

- [ ] **Step 3: 落ちることを確かめる**

```bash
bash tests/run_all_tests.sh --unit-only     # Expected: identifiedUserId が無く失敗
bash tests/run_all_tests.sh --pytest-only   # Expected: TestTodoOwner の一覧・注入・保存が失敗
```

- [ ] **Step 4: 実装する**

- `auth.ts`: 上の 2 関数。特定できない条件は `userId === "anonymous"` か `isSharedAdminKey`。
- `getMyTodos`: `owner` の条件を `myTodosFilter` に置き換え、応答の `owner` も返り値の `owner` にする。
- `context.ts`: `my_todos` の層の `owner` の条件を置き換える。`Params` は位置の印を返すので、`search.ts` の `readableWhere` と同じく `?` を `p.add(...)` に置き換える。
- `enforceTypeMetadata`: 個人を特定できれば `md.owner` を常にその ID にする。できなければ今までどおり（空なら警告）。

- [ ] **Step 5: 通ることを確かめる**

`--unit-only`・`--pytest-only`・`--worker-only` の 3 つ。Expected: すべて成功、SKIPPED なし。

- [ ] **Step 6: コミット** — `Memory Service: 自分の todo を API キーのユーザーで決める`

### Task 2: 文書・変異の確認・全体のテスト

**Files:**
- Modify: `docs/MEMORY_SERVICE.md`、`.claude/skills/isac-todo/SKILL.md`、`CLAUDE.md`、`docs/DESIGN_memory_api_v2.md`（101〜103 行の owner の説明）

- [ ] **Step 1: 文書を全文読んで直す**（CLAUDE.md の決まり）

- `docs/MEMORY_SERVICE.md`: type 別メタデータの `owner` の行と設計方針／`/context` の `owner`／`GET /my/todos`（認証あり・なしの違い、応答の `owner`）／ユーザー ID の節の「大文字があると一覧に出ない」（個人のキーなら当てはまらなくなる）／ユーザーの削除の節の「持ち主」（`created_by` も見る）
- `isac-todo/SKILL.md`: 「owner は自動設定」と「owner は後から変えられない」を、個人の API キーがあればサーバーが決め、git のアドレスを変えても一覧に出る、認証なし・共有の管理者キーでは今までどおり、と書き直す。コード例は変えない
- `CLAUDE.md`「技術的決定事項」に 1 項目足す（設計書へのリンクつき）

- [ ] **Step 2: 変異の確認** — 1 か所ずつ壊し、`timeout 600 bash tests/run_all_tests.sh --pytest-only`（か `--unit-only`）が落ちるのを見て戻す

1. `myTodosFilter` から `created_by = ? OR` を外す
2. `myTodosFilter` から `OR json_extract(...)` を外す
3. `identifiedUserId` の `isSharedAdminKey` の条件を外す
4. `myTodosFilter` の括弧を外す
5. `enforceTypeMetadata` を「空のときだけ補う」に戻す

生き残ったものは、テストを足すか理由を書く。結果は PR の説明に使うので残す。

- [ ] **Step 3: `/code-review` を流し、指摘を確かめて直す**

- [ ] **Step 4: 全体のテスト** — `bash tests/run_all_tests.sh`。Expected: すべて成功、SKIPPED なし

- [ ] **Step 5: コミット** — `文書: todo の持ち主の決まり方を反映する`。`git log --oneline origin/main..HEAD` がこの件のコミットだけであることを確かめる

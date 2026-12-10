// 「自分の todo」の持ち主の決め方（core/auth.ts の identifiedUserId・myTodosFilter）。
// 一覧・注入・保存での動きは、HTTP ごしのテスト（tests/test_permission.py の TestTodoOwner）で確かめる。
import assert from "node:assert/strict";
import { test } from "node:test";
import { getCurrentUser, identifiedUserId, myTodosFilter } from "../src/core/auth";
import { hashApiKey } from "../src/core/auth-hash";
import { nowIso } from "../src/core/time";
import { applyMigrations } from "../src/db/migrate";
import { SqliteDb } from "../src/db/sqlite";

/** 認証なしのサーバー（共有の管理者キーと、個人のキーもある）での利用者 */
async function users() {
  const db = new SqliteDb(":memory:");
  applyMigrations(db, process.env.MIGRATIONS_DIR ?? "migrations");
  await db.run("INSERT INTO users (id, role, api_key_hash, created_at) VALUES (?, 'admin', ?, ?)",
    ["alice@example.com", await hashApiKey("isac_alice"), nowIso()]);
  const login = (apiKey?: string) => getCurrentUser(db, { requireAuth: false, adminApiKey: "shared" }, { apiKey });
  return { anonymous: await login(), sharedAdmin: await login("shared"), personal: await login("isac_alice") };
}

test("個人を特定できるのは、個人の API キーだけ（認証なしのサーバーでも、個人のキーなら特定できる）", async () => {
  const { anonymous, sharedAdmin, personal } = await users();
  assert.equal(identifiedUserId(anonymous), null);
  assert.equal(identifiedUserId(sharedAdmin), null);
  assert.equal(identifiedUserId(personal), "alice@example.com");
});

test("自分の todo の条件: 特定できなければ送られた owner、特定できれば API キーのユーザー", async () => {
  const { anonymous, sharedAdmin, personal } = await users();
  for (const user of [anonymous, sharedAdmin]) {
    const filter = myTodosFilter(user, "git@example.com");
    assert.deepEqual(filter.params, ["git@example.com"]);
    assert.equal(filter.owner, "git@example.com");
  }
  const mine = myTodosFilter(personal, "git@example.com");
  assert.deepEqual(mine.params, ["alice@example.com", "alice@example.com"]);
  assert.equal(mine.owner, "alice@example.com");
});

// Docker 版（SQLite ファイル）のマイグレーション。起動時に、まだ当てていない migrations/NNNN_*.sql を番号順に当てる。
// Cloudflare 版は同じファイルを `wrangler d1 migrations apply` で当てる（こちらのコードは通らない）。
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { derivedColumns } from "../core/memory";
import type { SqliteDb } from "./sqlite";

/** まだ当てていないマイグレーションを当てる。当てたファイルの名前を返す */
export function applyMigrations(db: SqliteDb, dir: string): string[] {
  db.execScript("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  const done = new Set((db.raw.prepare("SELECT name FROM schema_migrations").all() as { name: string }[]).map((r) => r.name));
  const applied: string[] = [];
  for (const name of readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) {
    if (done.has(name)) continue;
    const sql = readFileSync(join(dir, name), "utf8");
    db.execScript("BEGIN IMMEDIATE");
    try {
      db.execScript(sql);
      db.raw.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run(name, new Date().toISOString());
      db.execScript("COMMIT");
    } catch (e) {
      db.execScript("ROLLBACK");
      throw new Error(`マイグレーション ${name} に失敗した: ${(e as Error).message}`);
    }
    applied.push(name);
  }
  return applied;
}

/**
 * 検索用の列（tokens / content_norm / tags_norm）がまだ無い記憶を埋める。Python 版が書いた行が対象。
 * 埋め終えるまでリクエストを受け付けないこと（空のままだと、検索に黙って当たらない）。埋めた件数を返す。
 */
export function backfillDerivedColumns(db: SqliteDb): number {
  const select = db.raw.prepare("SELECT id, content, tags FROM memories WHERE content_norm IS NULL LIMIT 500");
  const update = db.raw.prepare("UPDATE memories SET tokens = ?, content_norm = ?, tags_norm = ? WHERE id = ?");
  let total = 0;
  for (;;) {
    const rows = select.all() as { id: string; content: string; tags: string | null }[];
    if (rows.length === 0) return total;
    db.execScript("BEGIN IMMEDIATE");
    for (const row of rows) {
      let tags: string[] = [];
      try {
        const parsed = JSON.parse(row.tags || "[]");
        if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === "string");
      } catch {
        // タグが JSON として読めない行は、タグなしとして扱う
      }
      const d = derivedColumns(row.content, tags);
      update.run(d.tokens, d.content_norm, d.tags_norm, row.id);
    }
    db.execScript("COMMIT");
    total += rows.length;
  }
}

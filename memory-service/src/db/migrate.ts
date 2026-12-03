// Docker 版（SQLite ファイル）のマイグレーション。起動時に、まだ当てていない migrations/NNNN_*.sql を番号順に当てる。
// Cloudflare 版は同じファイルを `wrangler d1 migrations apply` で当てる（こちらのコードは通らない）。
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { derivedColumns } from "../core/memory";
import type { SqliteDb } from "./sqlite";

const INITIAL = "0001_initial.sql";

/** Python 版が、後から ALTER TABLE で memories に足してきた列（Python 版だった頃の main.py の init_db と同じ並び） */
const LEGACY_COLUMNS: [string, string][] = [
  ["category", "TEXT"], ["tags", "TEXT"], ["deprecated", "BOOLEAN DEFAULT FALSE"], ["superseded_by", "TEXT"],
  ["source", "TEXT"], ["session_id", "TEXT"], ["source_ref", "TEXT"], ["provisional", "INTEGER DEFAULT 0"], ["revision", "INTEGER DEFAULT 1"],
  ["memory_key", "TEXT"], ["summary_source", "TEXT"], ["review_flag", "TEXT"], ["review_reason", "TEXT"], ["review_flagged_at", "TEXT"],
  ["review_checked_at", "TEXT"],
];

/**
 * Python 版が作った DB を初めて開くときに 1 回だけ通す。古い版の Python で止まっていた DB には、0001 が索引を張る列が
 * 無いことがあるので、足りない列を足す。Python 版が起動時に行っていた 1 回限りのデータの修正（未完了の todo と、
 * 決定・知見の期限を外す）も行う。
 */
function upgradeLegacySchema(db: SqliteDb): void {
  const columns = new Set((db.raw.prepare("PRAGMA table_info(memories)").all() as { name: string }[]).map((c) => c.name));
  if (columns.size === 0) return; // 新しい DB
  if (columns.has("project_id") && !columns.has("scope")) {
    throw new Error("この DB は古い形式（project_id の列）のまま。先に Python 版の Memory Service で 1 回起動して、今の形式に移すこと");
  }
  db.execScript("BEGIN IMMEDIATE");
  try {
    for (const [name, ddl] of LEGACY_COLUMNS) {
      if (!columns.has(name)) db.execScript(`ALTER TABLE memories ADD COLUMN ${name} ${ddl}`);
    }
    db.execScript(`UPDATE memories SET expires_at = NULL WHERE type = 'todo' AND expires_at IS NOT NULL
        AND COALESCE(json_extract(metadata, '$.status'), 'pending') = 'pending';
      UPDATE memories SET expires_at = NULL WHERE type IN ('decision', 'knowledge') AND expires_at IS NOT NULL;`);
    db.execScript("COMMIT");
  } catch (e) {
    db.execScript("ROLLBACK");
    throw new Error(`Python 版の DB の列の追加に失敗した: ${(e as Error).message}`);
  }
}

/** まだ当てていないマイグレーションを当てる。当てたファイルの名前を返す */
export function applyMigrations(db: SqliteDb, dir: string): string[] {
  db.execScript("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  const done = new Set((db.raw.prepare("SELECT name FROM schema_migrations").all() as { name: string }[]).map((r) => r.name));
  const applied: string[] = [];
  if (!done.has(INITIAL)) upgradeLegacySchema(db);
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
 * 検索用の列（tokens / content_norm / tags_norm）がまだ無い記憶を埋める。Python 版だった頃に書かれた行が対象。
 * 埋め終えるまでリクエストを受け付けないこと（空のままだと、検索に黙って当たらない）。埋めた件数を返す。
 */
export function backfillDerivedColumns(db: SqliteDb, options: { all?: boolean } = {}): number {
  // all: すべての行を作り直す。本文やタグを、検索用の列を書かない道具（古い Python 版や、sqlite3 での手作業）で書き換えた後に使う
  if (options.all) db.execScript("UPDATE memories SET content_norm = NULL");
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

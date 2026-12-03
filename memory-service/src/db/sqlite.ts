// Node 標準の SQLite（node:sqlite）用の差し込み口。Docker 版が使う。
import { DatabaseSync } from "node:sqlite";
import { type Db, type Statement, type StatementResult, classifyDbError, normalizeParams } from "./types";

export class SqliteDb implements Db {
  readonly raw: DatabaseSync;

  constructor(path: string) {
    this.raw = new DatabaseSync(path);
    // 外部キーは確かめない（Python 版と同じ。node:sqlite の既定は「確かめる」で、Python 版が作った DB には
    // users.team_id・project_members.user_id の REFERENCES が残っている）
    this.raw.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = OFF;");
  }

  private exec(sql: string, params?: unknown[]): StatementResult {
    const stmt = this.raw.prepare(sql);
    const values = normalizeParams(params) as (string | number | bigint | null | Uint8Array)[];
    // 行を返す文（SELECT など）は all、返さない文は run
    if (stmt.columns().length > 0) return { rows: stmt.all(...values) as Record<string, unknown>[], changes: 0 };
    return { rows: [], changes: Number(stmt.run(...values).changes) };
  }

  async all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    try {
      return this.exec(sql, params).rows as T[];
    } catch (e) {
      throw classifyDbError(e);
    }
  }

  async run(sql: string, params?: unknown[]): Promise<{ changes: number }> {
    try {
      return { changes: this.exec(sql, params).changes };
    } catch (e) {
      throw classifyDbError(e);
    }
  }

  async batch(statements: Statement[]): Promise<StatementResult[]> {
    // 途中で await しないので、ほかのリクエストの文が間に入らない
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map((s) => this.exec(s.sql, s.params));
      this.raw.exec("COMMIT");
      return results;
    } catch (e) {
      this.raw.exec("ROLLBACK");
      throw classifyDbError(e);
    }
  }

  /** 複数の文を含む SQL をそのまま実行する（マイグレーション用） */
  execScript(sql: string): void {
    this.raw.exec(sql);
  }
}

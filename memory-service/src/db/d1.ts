// Cloudflare D1 用の差し込み口。
import { type Db, type Statement, type StatementResult, classifyDbError, normalizeParams } from "./types";

export class D1Db implements Db {
  constructor(private d1: D1Database) {}

  private prepare(sql: string, params?: unknown[]): D1PreparedStatement {
    return this.d1.prepare(sql).bind(...normalizeParams(params));
  }

  async all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    try {
      return (await this.prepare(sql, params).all<T>()).results;
    } catch (e) {
      throw classifyDbError(e);
    }
  }

  async run(sql: string, params?: unknown[]): Promise<{ changes: number }> {
    try {
      return { changes: (await this.prepare(sql, params).run()).meta.changes ?? 0 };
    } catch (e) {
      throw classifyDbError(e);
    }
  }

  async batch(statements: Statement[]): Promise<StatementResult[]> {
    if (statements.length === 0) return [];
    try {
      const results = await this.d1.batch(statements.map((s) => this.prepare(s.sql, s.params)));
      return results.map((r) => ({ rows: (r.results ?? []) as Record<string, unknown>[], changes: r.meta?.changes ?? 0 }));
    } catch (e) {
      throw classifyDbError(e);
    }
  }
}

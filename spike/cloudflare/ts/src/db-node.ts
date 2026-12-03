// 検証用: Node 標準の SQLite（node:sqlite）を、D1 と同じ呼び方（prepare → bind → all / run、batch）で使えるようにする薄い層。
// アプリ本体（index.ts）は D1 の呼び方だけを使うので、この層を差し込めば SQLite のファイルでそのまま動く。
import { DatabaseSync } from "node:sqlite";

type Param = string | number | bigint | null | Uint8Array;

class Statement {
  constructor(private db: DatabaseSync, private sql: string, private params: Param[] = []) {}

  bind(...params: unknown[]): Statement {
    // D1 は true / false を 1 / 0 として受け取る。node:sqlite は boolean を受け取らないので合わせる。
    // undefined は D1 が型エラーで断るので、ここでも断る（黙って NULL にすると、Docker で通ったコードが Cloudflare で落ちる）
    const i = params.findIndex((p) => p === undefined);
    if (i >= 0) throw new TypeError(`D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'（bind の ${i + 1} 番目）`);
    return new Statement(this.db, this.sql, params.map((p) => (typeof p === "boolean" ? Number(p) : p)) as Param[]);
  }

  private exec() {
    const stmt = this.db.prepare(this.sql);
    // 行を返す文（SELECT など）は all、返さない文は run
    if (stmt.columns().length > 0) {
      return { results: stmt.all(...this.params) as Record<string, unknown>[], success: true, meta: {} };
    }
    const info = stmt.run(...this.params);
    return { results: [], success: true, meta: { changes: Number(info.changes), rows_written: Number(info.changes) } };
  }

  async all() { return this.exec(); }
  async run() { return this.exec(); }
  async first() { return this.exec().results[0] ?? null; }
  runSync() { return this.exec(); }
}

export class NodeD1 {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  }

  exec(sql: string): void { this.db.exec(sql); }
  prepare(sql: string): Statement { return new Statement(this.db, sql); }

  // D1 の batch と同じ: 全部成功するか、全部取り消すか
  async batch(statements: Statement[]) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = statements.map((s) => s.runSync());
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}

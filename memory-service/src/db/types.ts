// DB の差し込み口（docs/DESIGN_memory_service_ts.md §3.1）。アプリ本体はこのインターフェースだけを使う。
// D1 でできることに合わせた最小の形で、対話的なトランザクション（読んだ値を見て次の文を決める）は入れない。

export interface Statement {
  sql: string;
  params?: unknown[];
}

export interface StatementResult {
  rows: Record<string, unknown>[];
  changes: number;
}

export interface Db {
  /** 行を返す問い合わせ */
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** 書き込み 1 文。変更した行数を返す */
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  /** 複数の文を 1 つのトランザクションで実行する。1 つでも失敗したら全部取り消す。各文の結果を返す */
  batch(statements: Statement[]): Promise<StatementResult[]>;
}

export type DbErrorKind = "guard" | "unique" | "other";

/** DB の失敗。文面は環境（D1 / node:sqlite）で違うので、種類に直して投げる（アプリ本体は文面を見ない） */
export class DbError extends Error {
  constructor(public kind: DbErrorKind, message: string) {
    super(message);
    this.name = "DbError";
  }
}

/** 失敗の文面から種類を決める（差し込み口の中だけで使う） */
export function classifyDbError(error: unknown): DbError {
  if (error instanceof DbError) return error;
  const message = String((error as { message?: unknown })?.message ?? error);
  if (message.includes("CHECK constraint failed: ok = 1")) return new DbError("guard", message);
  if (message.includes("UNIQUE constraint failed") || message.includes("PRIMARY KEY constraint failed")) return new DbError("unique", message);
  return new DbError("other", message);
}

/** bind する値を揃える。boolean は 1 / 0 に直す。undefined は断る（D1 が断るので、SQLite 向けでも同じにする） */
export function normalizeParams(params: unknown[] | undefined): unknown[] {
  return (params ?? []).map((p, i) => {
    if (p === undefined) throw new DbError("other", `bind の ${i + 1} 番目が undefined（null を渡すこと）`);
    return typeof p === "boolean" ? Number(p) : p;
  });
}

/** 1 文に並べる id の数（D1 は 1 文の bind が 100 個まで） */
export const ID_CHUNK = 90;

/** 配列を size 個ずつに分ける */
export function chunks<T>(items: T[], size: number = ID_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * 「読んだときから変わっていないこと」を確かめる文（§4.2）。条件を満たす行が無ければ CHECK に反する行を入れようとして失敗し、
 * 同じ batch の全部が取り消される。condition は memories に対する WHERE の条件。
 */
export function guard(condition: string, params: unknown[]): Statement {
  return { sql: `INSERT INTO _guard (ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM memories WHERE ${condition})`, params };
}

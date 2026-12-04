// リクエストの処理で共有する型と小さな道具。
import type { Context } from "hono";
import { type AuthConfig, type CurrentUser, getCurrentUser } from "./core/auth";
import { stripNul } from "./core/classify";
import { HttpError, validationError } from "./core/errors";
import { type Model, validate } from "./core/validate";
import { D1Db } from "./db/d1";
import type { Db } from "./db/types";

/** 実行環境から渡される設定。Docker 版は環境変数、Cloudflare 版は wrangler.toml の vars と secrets */
export interface Bindings {
  /** Docker 版: 入口が作った DB の差し込み口 */
  db?: Db;
  /** Cloudflare 版: D1 の binding */
  DB?: D1Database;
  REQUIRE_AUTH?: string;
  ADMIN_API_KEY?: string;
  /** 回数制限（1 以上なら有効）。Cloudflare 版では使わない（実行環境をまたいで数えられない） */
  RATE_LIMIT_REQUESTS?: string;
  RATE_LIMIT_WINDOW?: string;
  CANDIDATE_WARN_RATIO?: string;
  CORS_ORIGINS?: string;
  /** 呼び出し元の IP アドレスが入っているヘッダの名前（入口が決める。利用者が送った値を信じないため） */
  CLIENT_IP_HEADER?: string;
}

export interface Config extends AuthConfig {
  rateLimitRequests: number;
  rateLimitWindow: number;
  candidateWarnRatio: number;
}

export type Variables = { db: Db; config: Config; user?: CurrentUser };
export type AppEnv = { Bindings: Bindings; Variables: Variables };
export type Ctx = Context<AppEnv>;

/** 環境変数から設定を作る */
export function configOf(env: Bindings): Config {
  const number = (value: string | undefined, fallback: number) => {
    const n = Number(value);
    return value !== undefined && value !== "" && Number.isFinite(n) ? n : fallback;
  };
  return {
    requireAuth: (env.REQUIRE_AUTH ?? "false").toLowerCase() === "true",
    adminApiKey: env.ADMIN_API_KEY ?? "",
    rateLimitRequests: env.db ? number(env.RATE_LIMIT_REQUESTS, 100) : 0,
    rateLimitWindow: number(env.RATE_LIMIT_WINDOW, 60),
    candidateWarnRatio: number(env.CANDIDATE_WARN_RATIO, 0.8),
  };
}

/** 実行環境に合った DB の差し込み口 */
export function dbOf(env: Bindings): Db {
  if (env.db) return env.db;
  if (env.DB) return new D1Db(env.DB);
  throw new Error("DB が設定されていない");
}

/** リクエストの利用者（1 つのリクエストで 1 回だけ調べる） */
export async function currentUser(c: Ctx): Promise<CurrentUser> {
  let user = c.get("user");
  if (!user) {
    user = await getCurrentUser(c.get("db"), c.get("config"), {
      authorization: c.req.header("Authorization"),
      apiKey: c.req.header("X-API-Key"),
    });
    c.set("user", user);
  }
  return user;
}

/** 呼び出し元の IP アドレス（回数制限と監査ログ用） */
export function clientIp(c: Ctx): string {
  const header = c.env.CLIENT_IP_HEADER;
  return (header && c.req.header(header)) || "unknown";
}

/** Content-Type が JSON か（FastAPI と同じ: ヘッダが無ければ JSON として読む。application/json と application/*+json） */
function isJsonContentType(header: string | undefined): boolean {
  if (header === undefined || header.trim() === "") return true;
  const [type, subtype = ""] = header.split(";")[0].trim().toLowerCase().split("/");
  return type === "application" && (subtype === "json" || subtype.endsWith("+json"));
}

/**
 * JSON の本文を読んで、モデルで検証する。失敗は 422。認証もここで行う（順序を Python 版に合わせるため）:
 * JSON として読めない本文は認証より先に 422、認証の失敗（401）は項目の検証（422）より先。
 */
export async function readBody<T>(c: Ctx, model: Model): Promise<{ value: T; fieldsSet: Set<string>; raw: unknown }> {
  const text = await c.req.text();
  let json: unknown;
  if (text === "") {
    await currentUser(c);
    throw new HttpError(422, [{ type: "missing", loc: ["body"], msg: "Field required", input: null }]);
  }
  if (!isJsonContentType(c.req.header("Content-Type"))) {
    // JSON でない本文（curl -d の既定の application/x-www-form-urlencoded など）は、文字列のまま検証に渡して断る
    await currentUser(c);
    const result = validate<T>(model, text);
    if (!result.ok) throw validationError("body", result.errors);
    return { ...result, raw: text };
  }
  try {
    json = JSON.parse(text);
  } catch (e) {
    // 誤りの位置（文字の番号）を、Python 版と同じく loc に入れる。V8 のエラーの文面から取り出す（取れなければ 0）
    const message = String((e as Error).message);
    const position = Number(/position (\d+)/.exec(message)?.[1] ?? 0);
    throw new HttpError(422, [{ type: "json_invalid", loc: ["body", position], msg: "JSON decode error", input: {}, ctx: { error: message } }]);
  }
  await currentUser(c);
  // NUL 文字は、どの項目からも除く（D1 の書き出しを壊すため。core/classify.ts の stripNul）
  try {
    json = stripNul(json);
  } catch (e) {
    // 入れ子がとても深い本文（再帰でスタックがあふれる）は、形の誤りとして断る
    if (e instanceof RangeError) throw new HttpError(422, "本文の入れ子が深すぎる");
    throw e;
  }
  const result = validate<T>(model, json);
  if (!result.ok) throw validationError("body", result.errors);
  return { ...result, raw: json };
}

/** クエリ文字列をモデルで検証する（値はすべて文字列で届くので、数値・真偽値はモデルが変換する）。失敗は 422 */
export function readQuery<T>(c: Ctx, model: Model): T {
  const result = validate<T>(model, c.req.query());
  if (!result.ok) {
    // FastAPI は、クエリの必須項目が無いときの input を null にする
    throw validationError("query", result.errors.map((e) => (e.type === "missing" ? { ...e, input: null } : e)));
  }
  return result.value;
}

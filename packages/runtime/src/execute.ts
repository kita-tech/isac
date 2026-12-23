// v1 の操作（find・read・save）を実行する。標準入出力は扱わない（CLI・MCP が同じ関数を呼ぶ）。
// 例外は投げず、失敗は {v:1, ok:false, error} で返す。エラーの文に本文・検索語・鍵を入れない。
import type { Client, Hit as ClientHit, MemoryRow } from "../../client/src/client";
import { IsacError } from "../../client/src/errors";
import { pyLen, pyStrip } from "../../../memory-service/src/core/py";
import { LIMITS, SCENES } from "./limits";
import type { FindInput, Hit, ReadInput, SaveInput, Scene, V1Request, V1Response } from "./types";

export type RuntimeContext = {
  projectId: string;
  projectSource: "local" | "claude" | "global";
  client: Client;
  agent: "cli" | "claude-code" | "codex" | "mcp";
  writable: boolean;
  /** 機密情報のマスク。失敗は IsacError（FILTER_FAILED）を投げる。 */
  mask: (text: string) => Promise<string>;
};

type ReadData = Extract<V1Response, { op: "read" }>["data"];

const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const NEWLINE_RE = new RegExp("[\\r\\n\\u0085\\u2028\\u2029]");
const READ_TYPES = ["work", "knowledge", "decision", "todo"] as const;

const invalidResponse = () => new IsacError("INVALID_RESPONSE", "invalid response from memory service");
const denied = () => new IsacError("DENIED", "この操作は許可されていません");

/** サービスの命中 1 件を v1 の Hit に投影する。形が合わなければ INVALID_RESPONSE。 */
export function toHit(h: ClientHit): Hit {
  if (!ID_RE.test(h.id) || h.headline.length === 0) throw invalidResponse();
  const known = h.scenes.every((s) => (SCENES as readonly string[]).includes(s));
  if (!known || new Set(h.scenes).size !== h.scenes.length) throw invalidResponse();
  return { id: h.id, headline: h.headline, review_flag: h.review_flag, scenes: h.scenes as Scene[] };
}

async function doFind(ctx: RuntimeContext, input: FindInput): Promise<V1Response> {
  const query = await ctx.mask(input.query);
  const n = pyLen(query);
  if (n < 1 || n > LIMITS.query || pyStrip(query) === "") {
    throw new IsacError("INVALID_INPUT", "マスク後の query が範囲外です");
  }
  let found;
  try {
    found = await ctx.client.find(ctx.projectId, { scenes: input.scenes, query, extra: input.extra });
  } catch (e) {
    if (e instanceof IsacError && e.code === "NOT_FOUND") {
      throw new IsacError("UNSUPPORTED", "接続先の Memory Service が find に対応していません");
    }
    throw e;
  }
  // scene → extra の順に並べ、ID が重なれば先に出た方を残す
  const seen = new Set<string>();
  const uniq = (hits: ClientHit[]) =>
    hits.map(toHit).filter((h) => {
      if (seen.has(h.id)) return false;
      seen.add(h.id);
      return true;
    });
  let scene = uniq(found.scene);
  const extra = uniq(found.extra);
  let truncated = false;
  if (scene.length + extra.length > LIMITS.findTotal) {
    // extra の全件の枠を先に取り、残りを scene の先頭から採る
    scene = scene.slice(0, Math.max(0, LIMITS.findTotal - extra.length));
    truncated = true;
  }
  return { v: 1, ok: true, op: "find", data: { scene, extra, truncated } };
}

/** 読んだ記憶を返してよいか。project は ID 一致、team は /me の team_id 一致、global は可、ほかは不可。 */
async function readable(ctx: RuntimeContext, row: MemoryRow): Promise<boolean> {
  if (row.provisional) return false;
  switch (row.scope) {
    case "project":
      return row.scope_id === ctx.projectId;
    case "global":
      return true;
    case "team": {
      if (row.scope_id === null) return false;
      const me = await ctx.client.me();
      return me.team_id !== null && me.team_id === row.scope_id;
    }
    default:
      return false;
  }
}

async function doRead(ctx: RuntimeContext, input: ReadInput): Promise<V1Response> {
  const row = await ctx.client.read(input.id);
  if (row.id !== input.id) throw invalidResponse();
  if (!(await readable(ctx, row))) throw denied();
  return { v: 1, ok: true, op: "read", data: toReadData(row) };
}

/** 読んだ記憶を v1 の read の data に投影する。形が合わなければ INVALID_RESPONSE。 */
export function toReadData(row: MemoryRow): ReadData {
  if (!(READ_TYPES as readonly string[]).includes(row.type) || row.content.length === 0 || row.revision < 1) {
    throw invalidResponse();
  }
  return {
    id: row.id,
    type: row.type as ReadData["type"],
    content: row.content,
    headline: row.headline,
    revision: row.revision,
    review_flag: row.review_flag,
    deprecated: row.deprecated,
  };
}

async function doSave(ctx: RuntimeContext, input: SaveInput): Promise<V1Response> {
  if (ctx.projectSource !== "local" || !ctx.writable) {
    throw new IsacError("CONFIG", "保存にはこのディレクトリの .isac.yaml の project_id が要ります");
  }
  const content = await ctx.mask(input.content);
  const cl = pyLen(content);
  if (cl < 1 || cl > LIMITS.content || pyStrip(content) === "") {
    throw new IsacError("INVALID_INPUT", "マスク後の content が範囲外です");
  }
  const rawHeadline = await ctx.mask(input.headline);
  if (NEWLINE_RE.test(rawHeadline)) throw new IsacError("INVALID_INPUT", "マスク後の headline に改行があります");
  const headline = pyStrip(rawHeadline);
  const hl = pyLen(headline);
  if (hl < 1 || hl > LIMITS.headline) throw new IsacError("INVALID_INPUT", "マスク後の headline が範囲外です");

  const res = await ctx.client.store({
    type: input.type,
    content,
    headline,
    category: input.category,
    tags: input.tags,
    scenes: input.scenes,
    scope: "project",
    scope_id: ctx.projectId,
    source: `agent:${ctx.agent}`,
    metadata: { isac_origin: { v: 1, agent: ctx.agent, method: "explicit" } },
  });
  // 新規の保存だけを送るので、created:false は契約違反（要調査）
  if (res.created !== true) throw invalidResponse();
  // 送信後の応答の形の破損は、保存されたか分からないので WRITE_UNKNOWN（client と同じ扱い）
  if (!ID_RE.test(res.id) || res.warnings.some((w) => w.length === 0)) {
    throw new IsacError("WRITE_UNKNOWN", "invalid response from memory service");
  }
  return { v: 1, ok: true, op: "save", data: { id: res.id, created: true, revision: res.revision, warnings: res.warnings } };
}

/** 要求を 1 件実行する。例外は投げない。IsacError 以外の失敗は INTERNAL（固定の文）にする。 */
export async function execute(ctx: RuntimeContext, request: V1Request): Promise<V1Response> {
  try {
    switch (request.op) {
      case "find":
        return await doFind(ctx, request.input);
      case "read":
        return await doRead(ctx, request.input);
      case "save":
        return await doSave(ctx, request.input);
      default:
        throw new IsacError("UNSUPPORTED", "この操作はまだ使えません");
    }
  } catch (e) {
    if (e instanceof IsacError) {
      return { v: 1, ok: false, error: { code: e.code, message: e.message, retryable: e.retryable } };
    }
    return { v: 1, ok: false, error: { code: "INTERNAL", message: "内部エラーが発生しました", retryable: false } };
  }
}

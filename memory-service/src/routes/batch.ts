// POST /batch（Python 版だった頃の main.py の batch_operations の移植）。複数の保存（key 付きの上書きを含む）と廃止を、1 つのトランザクションで行う。
//
// どれか 1 件でも失敗したら何も書かず、失敗した操作の番号（failed_index）と理由を返す。
// 前の操作の結果（保存した記憶・廃止した記憶）を後の操作が見られるよう、MemoryView に重ねながら全操作の文を組み立て、最後に 1 回で書く（§4.4）。
import { type Ctx, clientIp, currentUser, readBody } from "../context";
import { actorOf } from "../core/classify";
import { HttpError } from "../core/errors";
import { checkRateLimit } from "../core/state";
import { BatchRequestModel, type MemoryEntry } from "../core/validate";
import { MAX_SUPERSEDES, MemoryView, type StoreResult, auditStatement, planStore, prepareEntry, writeWithRetry } from "./store";

interface BatchOperation {
  op: "store" | "deprecate";
  entry: MemoryEntry | null;
  id: string | null;
  superseded_by: string | null;
}

type BatchResult = ({ index: number; op: "store" } & StoreResult) | { index: number; op: "deprecate"; id: string };

/** POST /batch */
export async function batchOperations(c: Ctx): Promise<Response> {
  const { value: body } = await readBody<{ operations: BatchOperation[] }>(c, BatchRequestModel);
  const user = await currentUser(c);
  const config = c.get("config");
  const ip = clientIp(c);
  if (config.rateLimitRequests > 0 && !checkRateLimit(user.userId || ip, config.rateLimitRequests, config.rateLimitWindow)) {
    throw new HttpError(429, "Rate limit exceeded");
  }
  const db = c.get("db");
  const actor = actorOf(c.req.header("X-ISAC-Actor"));
  // 検証と無害化は entry を書き換えるので、やり直しのたびに繰り返さないよう、最初に 1 回だけ行う
  const prepared = new Map<number, string[]>();

  const results = await writeWithRetry(db, async () => {
    const view = new MemoryView(db);
    // 廃止の対象と supersedes の対象を、先にまとめて読む（D1 では 1 件ずつ読むと往復が増える）。
    // 件数の上限を超える supersedes は読まない（その操作は、下の prepareEntry が 422 で断る。断る前に大量に読まないため）
    await view.load(body.operations.flatMap((op) =>
      (op.op === "store" ? (op.entry?.supersedes ?? []).slice(0, MAX_SUPERSEDES) : op.id ? [op.id] : [])));

    const done: BatchResult[] = [];
    for (const [index, op] of body.operations.entries()) {
      try {
        if (op.op === "store") {
          if (op.entry === null) throw new HttpError(422, "store には entry が必要");
          if (!prepared.has(index)) prepared.set(index, await prepareEntry(op.entry, user));
          const stored = await planStore(view, op.entry, user);
          stored.warnings = [...prepared.get(index)!, ...stored.warnings];
          done.push({ index, op: "store", ...stored });
        } else {
          if (!op.id) throw new HttpError(422, "deprecate には id が必要");
          const row = await view.get(op.id);
          if (!row) throw new HttpError(404, `Memory not found: ${op.id}`);
          if (!user.isAdmin && row.created_by && row.created_by !== user.userId) throw new HttpError(403, "Cannot deprecate others' memories");
          view.statements.push({ sql: "UPDATE memories SET deprecated = TRUE, superseded_by = ? WHERE id = ?", params: [op.superseded_by, op.id] });
          view.set({ ...row, deprecated: 1, superseded_by: op.superseded_by });
          done.push({ index, op: "deprecate", id: op.id });
        }
      } catch (e) {
        if (e instanceof HttpError) throw new HttpError(e.status, { failed_index: index, op: op.op, error: e.detail });
        throw e;
      }
    }

    view.statements.push(auditStatement(user.userId, "batch", "memory", null, {
      actor,
      operations: done.map((r) => ({ op: r.op === "store" && !r.created ? "update" : r.op, id: r.id })),
      superseded: done.flatMap((r) => (r.op === "store" ? r.superseded_ids : [])),
    }, ip));
    return { statements: view.all(), result: done };
  });
  return c.json({ results, count: results.length });
}

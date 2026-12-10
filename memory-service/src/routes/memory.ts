// GET /memory/{id}
import { type Ctx, currentUser } from "../context";
import { type CurrentUser, canReadMemory } from "../core/auth";
import { HttpError } from "../core/errors";
import { type MemoryRow, rowToMemory } from "../core/memory";
import { nowIso } from "../core/time";
import type { Db } from "../db/types";
import { recordUsageRead } from "./usage";

/** 記憶を 1 件読む。無い・読めないときは 404（読めない記憶があることも知らせない） */
export async function fetchReadableMemory(db: Db, user: CurrentUser, memoryId: string): Promise<MemoryRow> {
  const rows = await db.all<MemoryRow>("SELECT * FROM memories WHERE id = ?", [memoryId]);
  if (!rows[0] || !(await canReadMemory(user, rows[0]))) throw new HttpError(404, "Memory not found");
  return rows[0];
}

/** GET /memory/{id}（?turn=<印> が付いていれば、記憶の索引から全文を読んだと記録する） */
export async function getMemory(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const db = c.get("db");
  const memoryId = c.req.param("id")!;
  const row = await fetchReadableMemory(db, user, memoryId);
  await db.run("UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?", [nowIso(), memoryId]);
  await recordUsageRead(db, user, c.req.query("turn"), memoryId);
  return c.json(rowToMemory(row));
}

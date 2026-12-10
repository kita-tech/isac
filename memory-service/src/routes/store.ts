// POST /store（Python 版だった頃の main.py の prepare_entry / store_entry_tx / store_memory の移植）。
import { type Ctx, clientIp, currentUser, readBody } from "../context";
import { type CurrentUser, identifiedUserId } from "../core/auth";
import { actorOf, autoDetectCategory, contentNotEmpty, createSummary, mergeTags, sanitizeControlChars, sanitizeMetadata } from "../core/classify";
import { HttpError } from "../core/errors";
import { MAX_ID_LENGTH } from "../core/constants";
import { HEADLINE_REQUIRED, type MemoryRow, SCENES_MISSING, contentTooLong, derivedColumns, generateId, metadataTooLarge, normalizeHeadline, normalizeScenes, tagsTooLong } from "../core/memory";
import { pyFalsy, pyLen, pyStrip } from "../core/py";
import { checkRateLimit } from "../core/state";
import { daysFromNow, isIsoDatetime, nowIso } from "../core/time";
import { type MemoryEntry, MemoryEntryModel } from "../core/validate";
import { type Db, DbError, type Statement, chunks, guard } from "../db/types";

const TODO_DONE_TTL_DAYS = 30;
const DEFAULT_TTL_DAYS: Record<string, number> = { work: 30 };
const TODO_STATUSES = ["pending", "done"];
/** 同時に同じ記憶が書かれてぶつかったときに、読み直してやり直す回数 */
export const MAX_WRITE_ATTEMPTS = 3;

/** expires_at が指定されなかったときの有効期限。未完了の todo と、決定・知見は期限なし */
export function defaultExpiresAt(type: string, metadata: Record<string, unknown>): string | null {
  if (type === "todo") return (metadata.status ?? "pending") === "done" ? daysFromNow(TODO_DONE_TTL_DAYS) : null;
  if (type === "decision" || type === "knowledge") return null;
  return daysFromNow(DEFAULT_TTL_DAYS[type] ?? 30);
}

/** type 別の metadata の補完と検証（todo の owner の補完、status の既定値と値の検証）。警告を返す */
function enforceTypeMetadata(entry: MemoryEntry, user: CurrentUser): string[] {
  const warnings: string[] = [];
  if (entry.type !== "todo") return warnings;
  const md = entry.metadata;
  const userId = identifiedUserId(user);
  // 個人を特定できれば、送られた owner（/isac-todo は git のメールアドレスを毎回送る）は使わない。警告もしない
  if (userId !== null) md.owner = userId;
  else if (pyFalsy(md.owner)) {
    warnings.push("type=todo に metadata.owner が未指定です。owner の無い todo は /my/todos の owner フィルタに現れません。" +
      "isac-todo スキル経由での登録、または metadata.owner の明示指定を推奨します。");
  }
  if (pyFalsy(md.status)) md.status = "pending";
  if (!TODO_STATUSES.includes(md.status as string)) {
    throw new HttpError(422, `metadata.status は ['pending', 'done'] のいずれかである必要があります（指定値: ${String(md.status)}）`);
  }
  return warnings;
}

/**
 * 分類（category・tags）を書き手が指定しなかったときの警告。
 * 本文の語からの推定は「出てくる語」と「主題」を区別できないので、推定で決めたことを書き手に知らせる。
 * metadata.category / metadata.tags は分類として使われないので、それも知らせる。
 */
export function classificationWarnings(entry: MemoryEntry, category: string | null, tags: string[]): string[] {
  const warnings: string[] = [];
  if (entry.category === null || entry.category === undefined) {
    warnings.push((category
      ? `category が未指定のため、本文の語やファイルパスから推定しました（${category}）。`
      : "category が未指定で、本文からも決まりませんでした（空のまま）。") +
      "本文に出てくる語と主題は違うことがあるので、主題に合う category を指定することを推奨します。");
  }
  if (!entry.tags.some((tag) => pyStrip(tag))) {
    warnings.push((tags.length
      ? `tags が未指定のため、本文の語やファイル名から拾いました（${tags.join(", ")}）。`
      : "tags が未指定で、本文からも拾えませんでした（空のまま）。") +
      "主題を表す語を tags に指定することを推奨します。");
  }
  const misplaced = ["category", "tags"].filter((key) => !pyFalsy(entry.metadata[key]));
  if (misplaced.length) {
    warnings.push(`${misplaced.map((key) => `metadata.${key}`).join(", ")} は分類として使われません` +
      "（検索の絞り込みやタグの一致に使われるのは、トップレベルの category と tags）。");
  }
  return warnings;
}

/** 保存の前の検証・無害化・権限の確認。entry を書き換え、警告を返す */
export async function prepareEntry(entry: MemoryEntry, user: CurrentUser): Promise<string[]> {
  if (!contentNotEmpty(entry.content)) throw new HttpError(422, "コンテンツは空にできません");
  const tooLong = contentTooLong(entry.content);
  if (tooLong) throw new HttpError(422, tooLong);
  if (entry.supersedes.length > MAX_SUPERSEDES) {
    throw new HttpError(422, `supersedes は ${MAX_SUPERSEDES} 件まで（受け取った数: ${entry.supersedes.length}）`);
  }
  if (entry.expires_at && !isIsoDatetime(entry.expires_at)) {
    throw new HttpError(422, "expires_at は ISO 8601 形式で指定してください（例: 2025-12-31T23:59:59）");
  }
  // 見出しは todo 以外で必須（key での上書きも同じ。/batch では 1 件でも欠ければ全体を断る）
  if (entry.headline === null && entry.type !== "todo") throw new HttpError(422, HEADLINE_REQUIRED);
  if (entry.headline !== null) {
    const headline = normalizeHeadline(entry.headline);
    if (!headline.ok) throw new HttpError(422, headline.reason);
    entry.headline = headline.value;
  }
  const scenes = normalizeScenes(entry.scenes);
  if (!scenes.ok) throw new HttpError(422, scenes.reason);
  entry.scenes = scenes.value;
  entry.content = sanitizeControlChars(entry.content);
  if (entry.summary) entry.summary = sanitizeControlChars(entry.summary);
  entry.metadata = sanitizeMetadata(entry.metadata);

  const warnings = enforceTypeMetadata(entry, user);

  // 本文のほかの項目の上限（1 つの記憶の行が、D1 の SQL 文の大きさの上限に収まるように。core/constants.ts）
  // タグは、実際に書くもの（重複と空を除いた先頭の 10 個）だけを見る。指定が無いときに本文とファイル名から拾うタグは、planStore で長いものを捨てる
  const longTag = tagsTooLong(mergeTags(entry.tags, "", null));
  if (longTag) throw new HttpError(422, longTag);
  const bigMetadata = metadataTooLarge(entry.metadata);
  if (bigMetadata) throw new HttpError(422, bigMetadata);
  if (entry.supersedes.some((id) => pyLen(id) > MAX_ID_LENGTH)) {
    throw new HttpError(422, `supersedes の ID は ${MAX_ID_LENGTH} 文字まで`);
  }

  if (entry.scope === "project" && entry.scope_id && !(await user.canWriteProject(entry.scope_id))) {
    throw new HttpError(403, "No write access to this project");
  }
  if (entry.scope === "team") {
    if (user.teamId) entry.scope_id = entry.scope_id || user.teamId;
    else if (entry.scope_id === null) throw new HttpError(400, "team scope requires scope_id");
    // 他のチームの記憶には書けない
    if (!user.isAdmin && entry.scope_id !== user.teamId) throw new HttpError(403, "No write access to this team");
  }
  // 閲覧だけの利用者（role: viewer）は、全体共有・チーム共有にも書けない
  if ((entry.scope === "global" || entry.scope === "team") && !user.isAdmin && user.role === "viewer") {
    throw new HttpError(403, "Viewers cannot write shared memories");
  }
  return warnings;
}

export interface StoreResult {
  id: string;
  tokens: number;
  scope: string;
  scope_id: string | null;
  category: string | null;
  tags: string[];
  message: string;
  superseded_ids: string[];
  skipped_supersedes: { id: string; reason: string }[];
  warnings: string[];
  created: boolean;
  revision: number;
}

/** 上書きの前の版を memory_revisions に残す文 */
export function saveRevisionStatement(row: MemoryRow, changedBy: string | null): Statement {
  return {
    sql: `INSERT OR REPLACE INTO memory_revisions
            (memory_id, revision, content, summary, headline, scenes, category, tags, importance, metadata, expires_at, provisional, source_ref, changed_by, changed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [row.id, row.revision || 1, row.content, row.summary, row.headline ?? null, row.scenes ?? null, row.category, row.tags, row.importance, row.metadata, row.expires_at,
      row.provisional ?? 0, row.source_ref, changedBy, nowIso()],
  };
}

/**
 * 1 回の書き込み（/store の 1 件、/batch の全操作）が見る記憶の状態（§4.4）。
 * DB から読んだ行に「この書き込みでこれから書く内容」を重ねて持つ。D1 では書き込みの途中で読み直せないので、
 * 前の操作の結果（保存した記憶・廃止した記憶）を、後の操作はここから読む。
 * 書く文は statements に、「読んだときから変わっていないこと」の確認は guards にためる。最後に guards → statements の順で 1 回の batch にする。
 */
export class MemoryView {
  private rows = new Map<string, MemoryRow | null>();
  /** DB から読んだときの版（この書き込みの中で作った記憶は入らない） */
  private readRevisions = new Map<string, number>();
  private guarded = new Set<string>();
  readonly guards: Statement[] = [];
  readonly statements: Statement[] = [];

  constructor(private db: Db) {}

  /** まだ読んでいない記憶をまとめて読む */
  async load(ids: string[]): Promise<void> {
    const missing = [...new Set(ids)].filter((id) => !this.rows.has(id));
    for (const part of chunks(missing)) {
      const rows = await this.db.all<MemoryRow>(`SELECT * FROM memories WHERE id IN (${part.map(() => "?").join(",")})`, part);
      for (const id of part) this.rows.set(id, null);
      for (const row of rows) this.remember(row);
    }
  }

  private remember(row: MemoryRow): void {
    this.rows.set(row.id, row);
    this.readRevisions.set(row.id, row.revision || 1);
  }

  /** 記憶 1 件（無ければ null）。この書き込みの前の操作が書いた内容を反映している */
  async get(id: string): Promise<MemoryRow | null> {
    await this.load([id]);
    return this.rows.get(id) ?? null;
  }

  /** 同じスコープで key が同じ有効な記憶（廃止済みは除く） */
  async findActiveByKey(scope: string, scopeId: string | null, key: string): Promise<MemoryRow | null> {
    const found = await this.db.all<MemoryRow>(
      `SELECT * FROM memories WHERE scope = ? AND IFNULL(scope_id, '') = IFNULL(?, '') AND memory_key = ?
       AND (deprecated IS NULL OR deprecated = FALSE)`, [scope, scopeId, key]);
    for (const row of found) if (!this.rows.has(row.id)) this.remember(row);
    for (const row of this.rows.values()) {
      if (row && row.scope === scope && (row.scope_id ?? "") === (scopeId ?? "") && row.memory_key === key && !row.deprecated) return row;
    }
    return null;
  }

  /** この書き込みが書いた後の行を覚える */
  set(row: MemoryRow): void {
    this.rows.set(row.id, row);
  }

  /** 「DB から読んだときの版のまま、有効」でなければ、書き込み全体を取り消す確認を足す（この書き込みの中で作った記憶には要らない） */
  guardUnchanged(id: string): void {
    const revision = this.readRevisions.get(id);
    if (revision === undefined || this.guarded.has(id)) return;
    this.guarded.add(id);
    this.guards.push(guard("id = ? AND COALESCE(revision, 1) = ? AND (deprecated IS NULL OR deprecated = FALSE)", [id, revision]));
  }

  /** 実行する文（確認が先） */
  all(): Statement[] {
    return [...this.guards, ...this.statements];
  }
}

/** supersedes に書ける id の数（1 回の batch の文の数を抑える。§4.4） */
export const MAX_SUPERSEDES = 50;

/**
 * 記憶 1 件の保存に要る行を読み、書く文を view に足す（まだ書かない）。key があり、同じ key の有効な記憶があれば上書きになる。
 * prepareEntry を済ませた entry を渡すこと。
 */
export async function planStore(view: MemoryView, entry: MemoryEntry, user: CurrentUser): Promise<StoreResult> {
  const userId = user.userId;
  const now = nowIso();
  const warnings: string[] = [];

  // key が同じ有効な記憶（廃止済みは除く。廃止済みを生き返らせない）
  let existing: MemoryRow | null = null;
  if (entry.key) {
    existing = await view.findActiveByKey(entry.scope, entry.scope_id, entry.key);
    // supersedes に自分自身が入っていれば、上書きではなく置き換え（新しい記憶を作り、古い方を廃止する）
    if (existing && entry.supersedes.includes(existing.id)) {
      // 他人の記憶は廃止できないので、同じ key の新しい記憶も作れない（一意の索引に必ずぶつかる）。やり直しても同じなので、ここで断る
      if (!user.isAdmin && existing.created_by && existing.created_by !== userId) {
        throw new HttpError(409, `key '${entry.key}' の有効な記憶は他の利用者のもので、置き換えられない`);
      }
      existing = null;
    }
  }
  if (existing) {
    if (existing.type !== entry.type) {
      throw new HttpError(409, `key '${entry.key}' の記憶はタイプ ${existing.type} で、${entry.type} には上書きできない。` +
        "タイプを変えるときは supersedes で置き換えること");
    }
    if (!user.isAdmin && existing.created_by !== userId) throw new HttpError(403, "Cannot edit others' memories");
    if ((entry.source && entry.source !== existing.source) || (entry.session_id && entry.session_id !== existing.session_id)) {
      warnings.push("key が同じ既存の記憶を上書きした。source と session_id は変更できないので、既存の値のまま");
    }
  }
  const memoryId = existing ? existing.id : generateId();

  const expiresAt = entry.expires_at || defaultExpiresAt(entry.type, entry.metadata);
  const summary = entry.summary || createSummary(entry.content);
  // 要約を書き手が書いたか（writer）、1 行目から機械的に作ったか（auto）
  const summarySource = entry.summary ? "writer" : "auto";
  const filePath = typeof entry.metadata.file === "string" ? entry.metadata.file : null;
  const category = entry.category ?? autoDetectCategory(entry.content, filePath);
  // 指定されたタグの長さは prepareEntry が確かめてある。ここで落ちるのは、ファイル名から拾った長いタグだけ
  const tags = mergeTags(entry.tags, entry.content, filePath).filter((tag) => tagsTooLong([tag]) === null);
  const derived = derivedColumns(entry.content, tags);
  // 要る場面。上書きで省略されたら、前の場面を残す
  const scenes = entry.scenes ? JSON.stringify(entry.scenes) : (existing?.scenes ?? null);
  warnings.push(...classificationWarnings(entry, category, tags));
  if (scenes === null && entry.type !== "todo") warnings.push(SCENES_MISSING);

  const statements = view.statements;

  // supersedes で指定された記憶を廃止する（重複・自分自身は除く）。key の一意の索引にぶつからないよう、保存より先に並べる
  const oldIds = [...new Set(entry.supersedes)].filter((id) => id !== memoryId);
  await view.load(oldIds);
  const supersededIds: string[] = [];
  const skipped: { id: string; reason: string }[] = [];
  for (const oldId of oldIds) {
    const row = await view.get(oldId);
    if (!row) {
      skipped.push({ id: oldId, reason: "not_found" });
    } else if (!user.isAdmin && row.created_by && row.created_by !== userId) {
      // 廃止できるのは、作成者か管理者だけ
      skipped.push({ id: oldId, reason: "permission_denied" });
    } else {
      statements.push({ sql: "UPDATE memories SET deprecated = TRUE, superseded_by = ? WHERE id = ?", params: [memoryId, oldId] });
      view.set({ ...row, deprecated: 1, superseded_by: memoryId });
      supersededIds.push(oldId);
    }
  }

  let revision = 1;
  if (existing) {
    // 上書き: 読んだときの版のまま（ほかの書き込みが先に入っていない）ことを確かめてから、前の版を残して置き換える。
    // source / session_id / 作成者・作成日時は変えない
    revision = (existing.revision || 1) + 1;
    view.guardUnchanged(existing.id);
    statements.push(saveRevisionStatement(existing, userId));
    statements.push({
      sql: `UPDATE memories
            SET content = ?, summary = ?, summary_source = ?, headline = ?, scenes = ?, importance = ?, metadata = ?, category = ?, tags = ?, expires_at = ?,
                source_ref = ?, provisional = ?, revision = ?, tokens = ?, content_norm = ?, tags_norm = ?
            WHERE id = ?`,
      params: [entry.content, summary, summarySource, entry.headline, scenes, entry.importance, JSON.stringify(entry.metadata), category, JSON.stringify(tags), expiresAt,
        entry.source_ref, entry.provisional ? 1 : 0, revision, derived.tokens, derived.content_norm, derived.tags_norm, memoryId],
    });
    view.set({
      ...existing, content: entry.content, summary, summary_source: summarySource, headline: entry.headline, scenes, importance: entry.importance, metadata: JSON.stringify(entry.metadata),
      category, tags: JSON.stringify(tags), expires_at: expiresAt, source_ref: entry.source_ref, provisional: entry.provisional ? 1 : 0, revision,
      tokens: derived.tokens,
    });
  } else {
    statements.push({
      sql: `INSERT INTO memories (id, scope, scope_id, type, content, summary, importance, metadata, category, tags, created_by, created_at, expires_at, deprecated,
                                  source, session_id, source_ref, provisional, revision, memory_key, summary_source, headline, scenes, tokens, content_norm, tags_norm)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, FALSE, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      params: [memoryId, entry.scope, entry.scope_id, entry.type, entry.content, summary, entry.importance, JSON.stringify(entry.metadata), category,
        JSON.stringify(tags), userId, now, expiresAt, entry.source, entry.session_id, entry.source_ref, entry.provisional ? 1 : 0, entry.key, summarySource,
        entry.headline, scenes, derived.tokens, derived.content_norm, derived.tags_norm],
    });
    view.set({
      id: memoryId, scope: entry.scope, scope_id: entry.scope_id, type: entry.type, content: entry.content, summary, headline: entry.headline, scenes, importance: entry.importance,
      metadata: JSON.stringify(entry.metadata), category, tags: JSON.stringify(tags), created_by: userId, created_at: now, expires_at: expiresAt,
      deprecated: 0, superseded_by: null, source: entry.source, session_id: entry.session_id, source_ref: entry.source_ref,
      provisional: entry.provisional ? 1 : 0, revision: 1, memory_key: entry.key, summary_source: summarySource,
      review_flag: null, review_reason: null, review_flagged_at: null, tokens: derived.tokens,
    });
  }

  return {
    id: memoryId,
    tokens: derived.tokens,
    scope: entry.scope,
    scope_id: entry.scope_id,
    category,
    tags,
    message: `Memory ${existing ? "updated by key" : "stored"} (${entry.scope}/${entry.type})`,
    superseded_ids: supersededIds,
    skipped_supersedes: skipped,
    warnings,
    created: existing === null,
    revision,
  };
}

/** 監査ログを 1 件書く文（本体の書き込みと同じ batch に入れて、変更と監査ログが必ず一緒に残るようにする） */
export function auditStatement(userId: string | null, action: string, resourceType: string | null, resourceId: string | null,
  details: Record<string, unknown> | null, ipAddress: string | null): Statement {
  return {
    sql: `INSERT INTO audit_logs (${AUDIT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [generateId(), userId, action, resourceType, resourceId, details ? JSON.stringify(details) : null, ipAddress, nowIso()],
  };
}

const AUDIT_COLUMNS = "id, user_id, action, resource_type, resource_id, details, ip_address, created_at";

/**
 * 監査ログの文を、`existsSql`（SELECT 1 FROM ... WHERE ... の形。? の値は `existsParams`）の行があるときだけ入る形にする。
 * 対象が無いときに、変更が 0 行なのに監査ログだけ残ることを防ぐ（INSERT ... SELECT ... WHERE EXISTS）。
 */
export function auditIfExists(audit: Statement, existsSql: string, existsParams: unknown[]): Statement {
  const placeholders = AUDIT_COLUMNS.split(",").map(() => "?").join(", ");
  return { sql: `INSERT INTO audit_logs (${AUDIT_COLUMNS}) SELECT ${placeholders} WHERE EXISTS (${existsSql})`, params: [...(audit.params ?? []), ...existsParams] };
}

/**
 * 「読む → 条件付きでまとめて書く」を、ほかの書き込みとぶつかったら読み直してやり直す（§4.2）。
 * ぶつかるのは、読んだ記憶が先に書き換えられた（guard）か、同じ key・同じ id が先に入った（unique）とき。
 */
export async function writeWithRetry<T>(db: Db, plan: () => Promise<{ statements: Statement[]; result: T }>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const { statements, result } = await plan();
    try {
      await db.batch(statements);
      return result;
    } catch (e) {
      if (!(e instanceof DbError) || e.kind === "other") throw e;
      if (attempt >= MAX_WRITE_ATTEMPTS) throw new HttpError(409, "ほかの書き込みと重なった。もう一度試すこと");
    }
  }
}

/** POST /store */
export async function storeMemory(c: Ctx): Promise<Response> {
  const { value: entry } = await readBody<MemoryEntry>(c, MemoryEntryModel);
  const user = await currentUser(c);
  const metadataWarnings = await prepareEntry(entry, user);

  const config = c.get("config");
  const ip = clientIp(c);
  if (config.rateLimitRequests > 0 && !checkRateLimit(user.userId || ip, config.rateLimitRequests, config.rateLimitWindow)) {
    throw new HttpError(429, "Rate limit exceeded");
  }

  const db = c.get("db");
  const actor = actorOf(c.req.header("X-ISAC-Actor"));
  const result = await writeWithRetry(db, async () => {
    const view = new MemoryView(db);
    const stored = await planStore(view, entry, user);
    view.statements.push(auditStatement(user.userId, stored.created ? "store_memory" : "upsert_memory", "memory", stored.id,
      { actor, scope: entry.scope, type: entry.type, key: entry.key, superseded: stored.superseded_ids, skipped: stored.skipped_supersedes }, ip));
    return { statements: view.all(), result: stored };
  });
  result.warnings = [...metadataWarnings, ...result.warnings];
  return c.json(result);
}

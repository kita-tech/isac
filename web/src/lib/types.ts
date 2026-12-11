// Memory Service の応答の形（画面で使う項目だけ。docs/MEMORY_SERVICE.md）

/** GET /api/session・POST /api/login の応答 */
export type SessionInfo = { userId: string; isAdmin: boolean; isSharedAdminKey: boolean; noAuth: boolean };

/** GET /memory/{id}・GET /memories の 1 件 */
export type Memory = {
  id: string;
  scope: string;
  scope_id: string | null;
  type: string;
  content: string;
  summary: string | null;
  /** 一覧用の 1 行の見出し（todo と古い記憶では null） */
  headline: string | null;
  importance: number;
  metadata: Record<string, unknown>;
  category: string | null;
  tags: string[];
  /** 要る場面（無ければ空） */
  scenes: string[];
  created_by: string | null;
  created_at: string;
  expires_at: string | null;
  deprecated: boolean;
  superseded_by: string | null;
  source: string | null;
  session_id: string | null;
  source_ref: string | null;
  provisional: boolean;
  revision: number;
  key: string | null;
  review_flag: string | null;
  review_reason: string | null;
};

/** GET /memories */
export type MemoryList = { memories: Memory[]; count: number; total: number; next_offset: number | null };

/** GET /memory/{id}/revisions の 1 件 */
export type Revision = {
  revision: number;
  content: string;
  summary: string | null;
  category: string | null;
  tags: string[];
  importance: number;
  metadata: Record<string, unknown>;
  source_ref: string | null;
  changed_by: string | null;
  changed_at: string;
};

/** GET /memory/{id}/revisions */
export type RevisionList = { memory_id: string; current_revision: number; revisions: Revision[] };

/** GET /categories */
export type Categories = { categories: string[]; descriptions: Record<string, string> };

/** GET /projects の 1 件 */
export type Project = { project_id: string; memory_count: number; decision_count: number; last_activity: string | null };

-- 検証用の最小スキーマ（memory-service/main.py の memories のうち /store・/search・/context が使う列）。
-- tokens は本番の実装には無い列: 保存時に数えて持つ（読むたびに候補の全件を数え直さないため）。
CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    scope_id TEXT,
    type TEXT NOT NULL,
    content TEXT NOT NULL,
    summary TEXT,
    importance REAL DEFAULT 0.5,
    metadata TEXT,
    category TEXT,
    tags TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    access_count INTEGER DEFAULT 0,
    last_accessed_at TEXT,
    deprecated BOOLEAN DEFAULT FALSE,
    provisional INTEGER DEFAULT 0,
    session_id TEXT,
    source TEXT,
    tokens INTEGER,
    -- 照合を SQL の中で行うための列（保存時に text_match の normalize を通したもの）
    content_norm TEXT,
    tags_norm TEXT
);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, scope_id, type);

-- 最初のスキーマ。Python 版（main.py の init_db）が作っていたものと同じ表・同じインデックス。
-- Python 版が作った既存の DB にそのまま当てられるよう、すべて IF NOT EXISTS で書く。

CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    team_id TEXT REFERENCES teams(id),
    api_key_hash TEXT UNIQUE,
    role TEXT DEFAULT 'member',
    created_at TEXT NOT NULL,
    last_accessed_at TEXT
);

CREATE TABLE IF NOT EXISTS project_members (
    project_id TEXT NOT NULL,
    user_id TEXT REFERENCES users(id),
    role TEXT DEFAULT 'member',
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, user_id)
);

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
    superseded_by TEXT,
    source TEXT,
    session_id TEXT,
    source_ref TEXT,
    provisional INTEGER DEFAULT 0,
    revision INTEGER DEFAULT 1,
    memory_key TEXT,
    summary_source TEXT,
    review_flag TEXT,
    review_reason TEXT,
    review_flagged_at TEXT,
    review_checked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_memories_session ON memories(session_id);
CREATE INDEX IF NOT EXISTS idx_memories_source ON memories(source);
-- key での保存（upsert）: 同じスコープの有効な記憶では key は一意（廃止済みは対象外）
CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_key ON memories(scope, IFNULL(scope_id, ''), memory_key)
    WHERE memory_key IS NOT NULL AND (deprecated IS NULL OR deprecated = FALSE);
CREATE INDEX IF NOT EXISTS idx_memories_review_flag ON memories(review_flag);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, scope_id);
CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(type);
CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created_at);
CREATE INDEX IF NOT EXISTS idx_memories_importance ON memories(importance);
CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category);
CREATE INDEX IF NOT EXISTS idx_memories_deprecated ON memories(deprecated);

CREATE TABLE IF NOT EXISTS memory_feedback (
    id TEXT PRIMARY KEY,
    memory_id TEXT NOT NULL,
    verdict TEXT NOT NULL,
    reason TEXT,
    session_id TEXT,
    actor TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_memory ON memory_feedback(memory_id);

CREATE TABLE IF NOT EXISTS auto_change_audits (
    change_id TEXT PRIMARY KEY,
    kind TEXT,
    verdict TEXT NOT NULL,
    note TEXT,
    audited_by TEXT,
    audited_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_revisions (
    memory_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    content TEXT NOT NULL,
    summary TEXT,
    category TEXT,
    tags TEXT,
    importance REAL,
    metadata TEXT,
    expires_at TEXT,
    provisional INTEGER,
    source_ref TEXT,
    changed_by TEXT,
    changed_at TEXT NOT NULL,
    PRIMARY KEY (memory_id, revision)
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    action TEXT NOT NULL,
    resource_type TEXT,
    resource_id TEXT,
    details TEXT,
    ip_address TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);

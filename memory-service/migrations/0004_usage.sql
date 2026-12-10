-- 記憶の使われ方の記録（見せた・読んだ・使った）。POST /usage/report と GET /memory/{id}?turn= が書き、90 日で消す。
-- ID・区分・点数・一致した語だけを持ち、プロンプト・返答・記憶の本文は持たない。
-- 記憶を消しても、ここの行は残る（90 日で消える）。
-- 設計: docs/superpowers/specs/2026-12-10-memory-usage-stage2-design.md

-- 記憶の索引を出した発言
CREATE TABLE usage_turns (
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    turn TEXT NOT NULL,
    project_id TEXT NOT NULL,
    status TEXT NOT NULL,
    shown_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    PRIMARY KEY (user_id, session_id, turn)
);
CREATE INDEX idx_usage_turns_project ON usage_turns(project_id, shown_at);
CREATE INDEX idx_usage_turns_shown ON usage_turns(shown_at);

-- その発言で見せた記憶。outcome は used / skipped / unread、分からなければ NULL。terms は一致した語（JSON の配列）
CREATE TABLE usage_items (
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    turn TEXT NOT NULL,
    memory_id TEXT NOT NULL,
    outcome TEXT,
    layer TEXT,
    score REAL,
    weight REAL,
    terms TEXT,
    PRIMARY KEY (user_id, session_id, turn, memory_id)
);

-- 全文の読み取り。報告より先に届くので、どの発言のものかは集計のときに印と利用者で突き合わせる
CREATE TABLE usage_reads (
    turn TEXT NOT NULL,
    user_id TEXT NOT NULL,
    memory_id TEXT NOT NULL,
    read_at TEXT NOT NULL,
    PRIMARY KEY (turn, user_id, memory_id)
);
CREATE INDEX idx_usage_reads_at ON usage_reads(read_at);

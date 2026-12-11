-- 記憶 × 場面の回数（POST /usage/report が足し、90 日で消す）。選んだ場面のうち、その記憶が合った場面ごとの、日（日本時間）ごとの回数。
-- scene は MEMORY_SCENES の値か、extra（言葉で選んだ記憶）・none（場面の無い記憶）。shown は合った発言の数、read は use＋skip、used は use。
-- 利用者・セッション・発言の印は持たない。設計: docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md §5
CREATE TABLE usage_scene_counts (
    project_id TEXT NOT NULL,
    memory_id TEXT NOT NULL,
    scene TEXT NOT NULL,
    day TEXT NOT NULL,
    shown INTEGER NOT NULL DEFAULT 0,
    read INTEGER NOT NULL DEFAULT 0,
    used INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, memory_id, scene, day)
);
CREATE INDEX idx_usage_scene_counts_day ON usage_scene_counts(day);

-- 発言ごとに、合った記憶の件数と選んだ場面（JSON の配列）。報告に matched が無い古い形の発言は NULL
ALTER TABLE usage_turns ADD COLUMN shown INTEGER;
ALTER TABLE usage_turns ADD COLUMN scenes TEXT;

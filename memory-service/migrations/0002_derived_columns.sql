-- 検索のために、保存するときに作っておく列（docs/DESIGN_memory_service_ts.md §5.2）。
--   tokens:       本文のトークン数（読むたびに数え直さない）
--   content_norm: 照合用に正規化した本文（NFKC + 小文字）
--   tags_norm:    照合用に正規化したタグ（空白でつないだもの）
-- 本文・タグを書く所は、必ずこの 3 列を一緒に書く（src/core/memory.ts の derivedColumns）。
ALTER TABLE memories ADD COLUMN tokens INTEGER;
ALTER TABLE memories ADD COLUMN content_norm TEXT;
ALTER TABLE memories ADD COLUMN tags_norm TEXT;

-- 3 列がまだ埋まっていない記憶（Python 版が書いた行など）を数えるための索引。埋まっていれば空なので、数えるのに行を読まない
CREATE INDEX idx_memories_underived ON memories(id) WHERE content_norm IS NULL;

-- 「読んだときから変わっていないこと」を確かめるための表（§4.2）。行は 1 件も入らない
CREATE TABLE _guard (ok INTEGER NOT NULL CHECK (ok = 1));

-- プロセスをまたいで持つ小さな状態（最後に行った定期の処理の時刻など）
CREATE TABLE service_state (key TEXT PRIMARY KEY, value TEXT);

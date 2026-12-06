-- 記憶の見出し（headline）。記憶 1 件ごとの 1 行で、「何についての記憶か」と「どんなときに要るか」を書く（答えは書かない）。
-- 既存の行は NULL（scripts で後から埋める）。todo は見出しを持たなくてよいので、NULL を許す。
-- memory_revisions にも足す（上書き・PATCH の前の版の見出しを残すため）。
-- 検索用の列（tokens / content_norm / tags_norm）には入れない（検索の順位を変えないため）。
-- 設計: docs/superpowers/specs/2026-12-07-memory-headline-design.md
ALTER TABLE memories ADD COLUMN headline TEXT;
ALTER TABLE memory_revisions ADD COLUMN headline TEXT;

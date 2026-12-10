-- 記憶が要る場面（scenes）。design・build・test・review・release・investigate・operate の JSON の配列（決まった順・重複なし）。
-- 無ければ NULL（どの場面でも要るものとして扱う）。値の一覧は src/core/constants.ts の MEMORY_SCENES。
-- memory_revisions にも足す（上書き・PATCH の前の版の場面を残すため）。検索用の列には入れない。
-- 設計: docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md
ALTER TABLE memories ADD COLUMN scenes TEXT;
ALTER TABLE memory_revisions ADD COLUMN scenes TEXT;

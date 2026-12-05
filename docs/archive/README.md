# docs/archive — 廃止した機能の設計書

ここに置いてあるのは、**廃止した機能の設計書**。経緯（なぜそう作り、なぜやめたか）として残すだけで、**今の動きの根拠にしない**。
今の動きは CLAUDE.md・各 SKILL.md・docs/ 直下の文書を見ること。

| ファイル | 廃止した機能 | 廃止日 | 廃止の設計 |
|---------|-------------|--------|-----------|
| [DESIGN_isac-review-agents.md](DESIGN_isac-review-agents.md) | `/isac-review --agents`（`/isac-review` ごと） | 2026-12-05 | [skill-cleanup](../superpowers/specs/2026-12-05-skill-cleanup-design.md) |

設計書を新しくここへ移すときは、`git mv` で移し、冒頭に「廃止済み（日付）」を書き、この表に 1 行足す。ほかの文書からのリンクも直す。

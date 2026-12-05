# 設計: ISAC のスキルを整理する（Superpowers・組み込みと重なるものを廃止）

2026-12-05。todo 86b2b7d5。会話で決定済み。

## 目的と理由

- Superpowers（brainstorming → writing-plans → subagent-driven-development）と、組み込みの `/code-review` を入れたことで、役割がかぶる ISAC のスキルが出てきた
- レビュー系がスキル 4 つ・Workflow 5 つ（1,400 行あまり）と多すぎる
- 使った回数での判断は、材料が無いので使わない（会話の記録は 2026-12-02 から、記憶の DB は 2026-12-03 からしか残っておらず、`source: skill:*` の記憶は 1 件だけ）。役割の重なりと、使い手の実感で決めた

## 決定（人が決めたもの）

| スキル | 扱い | 重なる先 |
|--------|------|---------|
| `/isac-autopilot` | 廃止 | Superpowers の一連の流れ |
| `/isac-code-review` | 廃止 | 組み込みの `/code-review`、`superpowers:requesting-code-review` |
| `/isac-pr-review` | 廃止 | `/isac-pr-review-v2` |
| `/isac-pr-review-v2` | **残し、`/isac-pr-review` に名前を変えて正式版にする**（「実験版」の表示を外す） | — |
| `/isac-review` | 廃止 | brainstorming |
| `/isac-notion-design` | 廃止 | brainstorming |
| `/isac-suggest` | 残す | — |
| `/isac-later` | 残す | — |
| `/isac-memory`・`/isac-decide`・`/isac-todo`・`/isac-save-memory` | 残す（Memory Service を触る） | — |

廃止するスキルだけが使う Workflow も廃止する: `isac-pr-review-issues.js`（v1）、`isac-review-agents.js`、`isac-review-dialectic.js`、`isac-review-issues.js`。
v2 の Workflow `isac-pr-review-v2-issues.js` は `isac-pr-review-issues.js` に名前を変える（スキルの名前にそろえる）。

## 進め方の選択肢（名前）

| 案 | 判断 |
|----|------|
| A. v2 を `/isac-pr-review` に名前を変えて正式版にする | **採用**。v1 が無いのに v2 という名前が残らない。古いリンクは `isac init` / `isac update` が掃除する |
| B. 名前は `-v2` のまま、実験版の表示だけ外す | 不採用。変更は少ないが、名前の意味が無くなる |

## 合わせて直すもの（AI の判断。違えば直す）

- `CLAUDE.md`: Skills の一覧、effort の表、設計原則 7〜9（原則 9「AI は推奨する、決定は人間が下す」は考え方として残し、廃止したスキルの名前だけ外す）、PR レビューの「実施側の問題点」の保存の段落、ディレクトリ構成の Workflow の例、開発フローの「任意: ペルソナのレビュー」（行ごと消す）、Workflow の節の例
- `docs/TEST_DESIGN_GUIDE.md`: 「ペルソナのレビュー（任意）」の節を消す（変更履歴に 1 行）
- 残すスキルの中の参照: `isac-suggest`・`isac-memory`・`isac-decide`・`isac-save-memory`、名前を変える PR レビューのスキル本体（v1 との比較の説明を消す）
- テスト: `tests/workflow_pr_review_v1.test.mjs`・`tests/workflow_review.test.mjs` を消す。`tests/workflow_pr_review_v2.test.mjs` は新しい Workflow の名前に合わせる。`tests/test_cli.sh` の v1 と v2 の文の一致の検査は消し、Workflow の配布の検査は残る Workflow を見るようにする。`tests/README.md` も合わせる
- 設計書（`docs/DESIGN_isac-review-agents.md` など、廃止したスキルの設計書）: 消さずに経緯として残し、冒頭に「廃止済み（2026-12-05）」と書き足す。ほかの文書（README.md・docs/*）にある廃止したスキルへの案内は直す。過去の記録（変更履歴・評価の記録）は書き換えない
- 使っている人の手元: `isac init` / `isac update` で、廃止・改名したスキルと Workflow のリンクが消え、新しい名前のリンクができることを、実際に流して確かめる
- 記憶: 廃止したスキルに触れている過去の記憶は書き換えない

## やらないこと

- 残すスキルの中身の作り直し
- Superpowers 側の変更

---
name: isac-suggest
description: 未完了の todo と会話の状況から、今使うとよいスキルを提案する。次に何をすべきか迷ったとき、セッションの始めに続きを確かめたいとき、またはユーザーが「次は何をすればいい」「何から始める」「どのスキルを使えばいい」「おすすめは」と言ったときに使う。
effort: medium
---

# ISAC Suggest Skill

現在の状況を分析し、適切なSkillを提案します。

## 使い方

```
/isac-suggest
```

会話の文脈から、今実行すべきSkillを提案します。

## 実行手順

### 1. 未完了タスクの取得（最初に実行）

まず、Memory Serviceから未完了のTodoを取得して表示します：

```bash
PROJECT_ID=$(grep "project_id:" .isac.yaml 2>/dev/null | sed 's/project_id: *//' | tr -d '"'"'" || echo "default")
USER_EMAIL=$(git config user.email || echo "${USER:-unknown}")
MEMORY_URL=$(isac-memory-url) || { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }   # ~/.isac/config.yaml の memory_service_url（環境変数 MEMORY_SERVICE_URL が優先）

# Memory Service 接続確認（3秒タイムアウト）
MEMORY_CONNECTED=false
if isac-curl -s --max-time 3 "$MEMORY_URL/health" > /dev/null 2>&1; then
    MEMORY_CONNECTED=true
fi

if [ "$MEMORY_CONNECTED" = false ]; then
    echo "⚠️ Memory Service に接続できません（$MEMORY_URL）— 未完了タスクの取得をスキップします"
    echo ""
    # 接続失敗でもスキル提案は続行する
fi

# 接続成功時のみタスク取得
if [ "$MEMORY_CONNECTED" = true ]; then
    RESULT=$(isac-curl -s "$MEMORY_URL/my/todos?project_id=$PROJECT_ID&owner=$USER_EMAIL&status=pending")
    COUNT=$(printf '%s\n' "$RESULT" | jq -r '.count')

    # COUNT が数値かつ1件以上の場合のみ表示
    if [[ "$COUNT" =~ ^[0-9]+$ ]] && [ "$COUNT" -gt 0 ]; then
        echo "## 📋 未完了タスク（${COUNT}件）"
        echo ""
        printf '%s\n' "$RESULT" | jq -r '.todos | to_entries | .[] | "\(.key + 1). [ ] \(.value.content | split("\n")[0] | .[0:60])"'
        echo ""
    fi
fi
```

### 2. 状況分析とSkill提案

未完了タスクを表示した後、会話の文脈を分析してSkillを提案します。

## 判断基準

以下の基準で適切なSkillを提案してください。設計・計画・実装・コードのレビューは、ISAC のスキルではなく
Superpowers（ISAC で必須のプラグイン）と組み込みの `/code-review` を提案する（ISAC の同じ役割のスキルは 2026-12-05 に廃止した）。

### /superpowers:brainstorming を提案する場合

- 設計方針について相談されている
- 技術選定で迷っている
- アーキテクチャの決定が必要
- 「どうすべきか」「どちらがいいか」という質問
- 複数の選択肢がある
- 新しい機能を作りたい（設計を人と詰めてから、`/superpowers:writing-plans` で計画、`/superpowers:subagent-driven-development` などで実装する流れに進む）
- Notion などにある概要から設計を起こしたい（概要のページを渡して始める）

**キーワード例**: 設計、アーキテクチャ、選定、方針、どちらが、比較、検討、作りたい、実装したい、Notion、概要から

### /code-review（Claude Code の組み込み）を提案する場合

- コードが提示されている
- 実装が完了した報告
- PRを作成する前（CLAUDE.md の PR 作成前チェックリストでも必須）
- 「見てほしい」「チェックして」という依頼
- バグがないか確認したい

**キーワード例**: レビュー、チェック、見て、実装した、コード、バグ

### /isac-decide を提案する場合

- 重要な決定が行われた
- 「〜にした」「〜に決めた」という報告
- 技術的な選択が確定した
- 後で参照したい決定事項

**キーワード例**: 決定、決めた、採用、確定、結論

### /isac-memory を提案する場合

- 過去の作業について質問
- 「前に何をしたか」を知りたい
- 類似の問題を過去に解決したか確認
- プロジェクトの経緯を知りたい

**キーワード例**: 前に、以前、過去、履歴、経緯、なぜ

### /isac-pr-review を提案する場合

- GitHub上のPRを徹底的にレビューしたい（`--post` でレビューコメントを投稿）
- PRのURLが提示されている
- チームメンバーのPRをレビューしたい

軽い PR は組み込みの `/code-review`（`--comment` で PR に投稿）で足りる。`/isac-pr-review` はエージェントを多く起動するので、
重要な PR や、決まり・PR の説明との照合・運用まで見たいときに提案する。

**キーワード例**: PR #XX、プルリクエスト、レビューして、PRレビュー

### /isac-save-memory を提案する場合

- タスクが完了した直後
- 重要な作業内容を記録として残したい
- 学んだことや発見を保存したい

**キーワード例**: 完了、保存、記録、覚えておいて、メモ

### /isac-todo を提案する場合

- やることリストの管理
- タスクの追加・確認・完了
- 「後でやる」ことの記録

**キーワード例**: タスク、TODO、やること、後で、リスト

## 出力フォーマット

### 未完了タスクがある場合

```
## 💡 Skill提案

### 📋 未完了タスク（2件）

1. [ ] Skillsのテスト追加
2. [ ] isac doctorコマンド実装

→ 上記タスクに着手する場合は内容を伝えてください

---

現在の状況を分析しました。

### 推奨Skill

**[Skill名]** - [理由]

### 他の選択肢

- [別のSkill] - [こういう場合に有効]

---

実行する場合は `[Skill名]` と入力してください。
```

### 未完了タスクがない場合

```
## 💡 Skill提案

現在の状況を分析しました。

### 推奨Skill

**[Skill名]** - [理由]

### 他の選択肢

- [別のSkill] - [こういう場合に有効]

---

実行する場合は `[Skill名]` と入力してください。
```

## 出力例

### 例1: コードが提示された場合

```
## 💡 Skill提案

現在の状況を分析しました。

### 推奨Skill

**/code-review** - コードが提示されているため、バグがないかの確認をお勧めします（Claude Code の組み込み）。

### 他の選択肢

- /superpowers:brainstorming - 設計から見直したい場合

---

実行する場合は `/code-review` と入力してください。
```

### 例2: 技術選定の相談

```
## 💡 Skill提案

現在の状況を分析しました。

### 推奨Skill

**/superpowers:brainstorming** - 技術選定の相談のため、選択肢と目的を整理しながら一緒に詰めることをお勧めします。

### 他の選択肢

- /isac-memory - 過去に同様の決定をしていないか確認する場合

---

実行する場合は `/superpowers:brainstorming [議題]` と入力してください。決まったら `/isac-decide` で記録します。
```

### 例3: 決定報告

```
## 💡 Skill提案

現在の状況を分析しました。

### 推奨Skill

**/isac-decide** - 重要な決定が行われたため、Memory Serviceに記録することをお勧めします。

---

実行する場合は `/isac-decide` と入力してください。
```

### 例4: 該当なし

```
## 💡 Skill提案

現在の状況を分析しました。

### 結果

特定のSkillは必要なさそうです。このまま会話を続けてください。

### 利用可能なSkill一覧

| Skill | 用途 |
|-------|------|
| /isac-todo | 個人タスク管理（add/list/done/clear） |
| /isac-later | 「後でやる」タスクを素早く記録 |
| /isac-memory | 記憶の検索・管理 |
| /isac-decide | 決定の記録 |
| /isac-pr-review | GitHub PRの徹底レビュー（`--post` でPRコメント投稿） |
| /isac-save-memory | AI分析による保存形式提案 |
| /isac-suggest | Skill提案（このSkill） |
| /superpowers:brainstorming | 設計を人と詰める（Superpowers） |
| /code-review | コードのバグ探し（Claude Code の組み込み） |
```

## 複数提案する場合

状況によっては複数のSkillを順番に提案：

```
## 💡 Skill提案

現在の状況を分析しました。

### 推奨ステップ

1. **/code-review** - まずバグがないかを確認
2. **/isac-decide** - 問題なければ実装内容を記録

---

順番に実行することをお勧めします。
```

## 関連スキル

- `/isac-todo` - 個人タスク管理（add/list/done/clear）
- `/isac-later` - 「後でやる」タスクを素早く記録
- `/isac-memory` - 記憶の検索・管理
- `/isac-decide` - 決定の記録
- `/isac-pr-review` - GitHub PRの徹底レビュー
- `/isac-save-memory` - AI分析による保存形式提案
- `/superpowers:brainstorming`・`/superpowers:writing-plans`・`/superpowers:subagent-driven-development` - 設計・計画・実装（Superpowers）
- `/code-review` - コードのバグ探し（Claude Code の組み込み）

---
name: isac-decide
description: チームで守る技術的な決定（アーキテクチャ・技術選定・設計方針・開発ルール）を、人が決めたものとして記録し、過去の決定を探す。ユーザーが方針を決めたとき、または「これで決定」「〜にすることにした」「決定として残して」「ルールにしよう」「前に何て決めたっけ」と言ったときに使う。AI の推奨を決定として残すためには使わない。
effort: low
---

# ISAC Decide Skill

重要な技術的決定を記録します。

## project_id の取得ルール

**重要**: project_id は必ず `.isac.yaml` ファイルから取得すること。`$CLAUDE_PROJECT` 環境変数は `.isac.yaml` が存在しない場合のフォールバックとしてのみ使用する。

```bash
PROJECT_ID=$(grep "project_id:" .isac.yaml 2>/dev/null | sed 's/project_id: *//' | tr -d '"'"'" || echo "${CLAUDE_PROJECT:-default}")
```

以下のすべての isac-curl コマンドで、この方法で取得した `$PROJECT_ID` を使用すること。

## 使用場面

- アーキテクチャの決定
- 技術選定
- 設計パターンの採用
- 重要なルールの策定

## Memory Service 接続確認

決定の記録・検索の前に、Memory Service の接続を確認する。

```bash
MEMORY_URL=$(isac-memory-url) || { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }   # ~/.isac/config.yaml の memory_service_url（環境変数 MEMORY_SERVICE_URL が優先）

# 接続確認（3秒タイムアウト）
if ! isac-curl -s --max-time 3 "$MEMORY_URL/health" > /dev/null 2>&1; then
    echo "❌ Memory Service に接続できません（$MEMORY_URL）"
    echo ""
    echo "確認事項:"
    echo "  - Docker が起動しているか: docker ps"
    echo "  - Memory Service が起動しているか: docker compose -f memory-service/docker-compose.yml up -d"
    echo ""
    echo "Memory Service を起動してから再実行してください。"
    exit 1
fi
```

## 決定の記録

重要な決定を記録する際は、以下の形式で Memory Service に保存してください。

**見出し（`headline`）を必ず付ける**（無いと 422 で断られる）。見出しは記憶の索引に使う。
「何についての記憶か」と「どんなときに要るか」を 80 文字以内の 1 行で書く。答え（事実・数字・手順・結論）は書かない。

- ×「記憶の本文は 10,000 文字までに決めた」
- ○「記憶の本文の長さの上限を決めた経緯。上限を変えるときや長い記憶を保存するときに要る」

**分類は、トップレベルの `category` と `tags` に入れる**（`metadata.category` には入れない。検索の絞り込みやタグの一致に
使われるのはトップレベルの欄だけで、`metadata` に入れた分類は使われない）。

- `category`: 決定の主題を、下の一覧から 1 つ選ぶ（一覧に無い値は 422 で断られる）
- `tags`: 主題を表す語を 5 つまで（英小文字・数字・ハイフン。例: `auth`, `jwt`）。一覧に無い細かい分類（`technology-stack` など）は
  タグにする。本文に出てくるだけの語は付けない（`tags` を指定すると、Memory Service は本文からのタグを足さない）

| category | 説明 |
|---------|------|
| backend | サーバーサイド、API実装、データ処理 |
| frontend | UI/UX、クライアントサイド、Webアプリ |
| infra | インフラの構成、CI/CD、Docker、デプロイ（本番の監視・障害は operations） |
| security | 認証、認可、セキュリティ対策 |
| database | DB設計、マイグレーション、クエリ最適化 |
| api | API設計、エンドポイント、OpenAPI |
| ui | コンポーネント、スタイリング、レスポンシブ |
| test | テスト、品質保証、カバレッジ |
| docs | ドキュメント、README、コメント |
| architecture | 全体設計、パターン、構造決定 |
| github | GitHub の設定、ワークフロー、PR・Issue・ラベルの運用 |
| tooling | 作業に使う道具の使い方・はまり方（Claude Code、シェル、git、エディタ、ISAC）。そのプロジェクトが作っているもの自体の仕組みは中身で選ぶ（architecture・backend 等） |
| process | 開発の進め方（レビューの手順、チームのルール、作業の流れ） |
| operations | 本番の運用（監視、アラーム、障害、負荷の実測） |
| other | 上記に当てはまらないもの |

**場面は、トップレベルの `scenes` に入れる。** その記憶が要る場面を、下の表から当てはまるだけ選ぶ（1 個以上。念のための場面は入れない）。何についての記憶かではなく、
どの場面の作業をする人が、始める前に知っておくべきかで選ぶ。一覧に無い値は 422 で断られる。

| scenes の値 | 場面 |
|------------|------|
| design | 設計。方針を決める、案を比べる、仕様を相談する、設計書や計画を書く。その話題を変える人が知るべき理由・制約・採らなかった案もここ |
| build | 実装。コード・フック・スキル・文書を書く、直す |
| test | テスト。テストを書く・流す、効果を測る |
| review | PR・レビュー。コミット、PR を作る、コードレビュー、CI |
| release | リリース。マージ後の後片付け、デプロイ、更新の配布、データの移行 |
| investigate | 調査。原因や現状を調べる、ログ・データ・記憶を見る、集計する |
| operate | 起動・操作。サーバーや画面の起動・停止、ブラウザや外部サービスの操作、環境の準備 |

本文の改行は、**文字列の中に実際の改行を書く**（`"...\n..."` と書くと、`jq --arg` は改行にせず `\n` という 2 文字のまま保存する）。

```bash
PROJECT_ID=$(grep "project_id:" .isac.yaml 2>/dev/null | sed 's/project_id: *//' | tr -d '"'"'" || echo "${CLAUDE_PROJECT:-default}")
MEMORY_URL=$(isac-memory-url) || { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }   # ~/.isac/config.yaml の memory_service_url（環境変数 MEMORY_SERVICE_URL が優先）

# Memory Service 接続確認（上記「Memory Service 接続確認」セクション参照）

CONTENT="【決定内容】認証にはJWTを採用する
【理由】ステートレスでスケーラブル、マイクロサービスに適している
【代替案】セッションベース認証 - サーバー側の状態管理が必要なため不採用"

RESPONSE=$(isac-curl -s -X POST "$MEMORY_URL/store" \
  -H "Content-Type: application/json" \
  -d "$(jq -n \
    --arg content "$CONTENT" \
    --arg headline "認証の方式を決めた経緯。認証やセッションの扱いを変えるときに要る" \
    --arg scope_id "$PROJECT_ID" \
    --arg category "security" \
    --argjson tags '["auth", "jwt"]' \
    --argjson scenes '["design", "build"]' \
    --arg decision "JWT採用" \
    '{
      content: $content,
      headline: $headline,
      type: "decision",
      importance: 0.8,
      scope: "project",
      scope_id: $scope_id,
      category: $category,
      tags: $tags,
      scenes: $scenes,
      metadata: {
        decision: $decision
      }
    }')")

# 保存結果の確認
if printf '%s\n' "$RESPONSE" | jq -e '.id' > /dev/null 2>&1; then
    MEMORY_ID=$(printf '%s\n' "$RESPONSE" | jq -r '.id')
    echo "✅ 決定を記録しました (ID: $MEMORY_ID)"
else
    echo "❌ 決定の記録に失敗しました"
    printf '%s\n' "$RESPONSE"
fi
```

### グローバル決定（全プロジェクト共有）

組織全体に影響する決定は`scope: global`で保存:

```bash
MEMORY_URL=$(isac-memory-url) || { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }   # ~/.isac/config.yaml の memory_service_url（環境変数 MEMORY_SERVICE_URL が優先）

# Memory Service 接続確認（上記「Memory Service 接続確認」セクション参照）

RESPONSE=$(isac-curl -s -X POST "$MEMORY_URL/store" \
  -H "Content-Type: application/json" \
  -d "$(jq -n \
    --arg content "【決定内容】全プロジェクトでPython 3.11以上を使用する" \
    --arg headline "全プロジェクトで使う Python の版を決めた経緯。環境を作るときや版を上げるときに要る" \
    --arg category "architecture" \
    --argjson tags '["python", "technology-stack"]' \
    --argjson scenes '["design", "operate"]' \
    '{
      content: $content,
      headline: $headline,
      type: "decision",
      importance: 0.9,
      scope: "global",
      category: $category,
      tags: $tags,
      scenes: $scenes
    }')")

# 保存結果の確認
if printf '%s\n' "$RESPONSE" | jq -e '.id' > /dev/null 2>&1; then
    MEMORY_ID=$(printf '%s\n' "$RESPONSE" | jq -r '.id')
    echo "✅ グローバル決定を記録しました (ID: $MEMORY_ID)"
else
    echo "❌ 決定の記録に失敗しました"
    printf '%s\n' "$RESPONSE"
fi
```

## 重要度の目安

| 重要度 | 説明 | 例 |
|--------|------|-----|
| 0.9-1.0 | プロジェクト全体に影響 | アーキテクチャ決定 |
| 0.7-0.8 | 複数コンポーネントに影響 | 認証方式、DB選定 |
| 0.5-0.6 | 特定機能に影響 | ライブラリ選定 |
| 0.3-0.4 | 軽微な決定 | コーディングスタイル |

## 決定の検索

過去の決定を確認:

```bash
PROJECT_ID=$(grep "project_id:" .isac.yaml 2>/dev/null | sed 's/project_id: *//' | tr -d '"'"'" || echo "${CLAUDE_PROJECT:-default}")
MEMORY_URL=$(isac-memory-url) || { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }   # ~/.isac/config.yaml の memory_service_url（環境変数 MEMORY_SERVICE_URL が優先）

# Memory Service 接続確認（上記「Memory Service 接続確認」セクション参照）

RESULT=$(isac-curl -s --get "$MEMORY_URL/search" \
  --data-urlencode "query=認証" \
  --data-urlencode "type=decision" \
  --data-urlencode "scope=project" \
  --data-urlencode "scope_id=$PROJECT_ID")
COUNT=$(printf '%s\n' "$RESULT" | jq -r '.memories | length')

if [ "$COUNT" = "0" ] || [ -z "$COUNT" ] || [ "$COUNT" = "null" ]; then
    echo "該当する決定は見つかりませんでした。"
else
    echo "## 📋 決定一覧（${COUNT}件）"
    echo ""
    printf '%s\n' "$RESULT" | jq -r '.memories | to_entries | .[] | "\(.key + 1). \(.value.content | split("\n")[0] | .[0:80]) (ID: \(.value.id))"'
fi
```

## 出力フォーマット

### 決定記録 成功時

```
✅ 決定を記録しました (ID: abc123)
```

### グローバル決定記録 成功時

```
✅ グローバル決定を記録しました (ID: abc123)
```

### 記録失敗時

```
❌ 決定の記録に失敗しました
```

### 検索結果

```
## 📋 決定一覧（2件）

1. 【決定内容】認証にはJWTを採用する (ID: abc123)
2. 【決定内容】セッション有効期限は15分 (ID: def456)
```

### 検索結果なし

```
該当する決定は見つかりませんでした。
```

### Memory Service 未接続時

```
❌ Memory Service に接続できません（http://localhost:8100）

確認事項:
  - Docker が起動しているか: docker ps
  - Memory Service が起動しているか: docker compose -f memory-service/docker-compose.yml up -d

Memory Service を起動してから再実行してください。
```

## 関連スキル

- `/isac-memory` - 記憶の検索・管理
- `superpowers:brainstorming` - 設計を人と詰める（Superpowers）
- `/code-review` - コードのバグ探し（Claude Code の組み込み）
- `/isac-save-memory` - AI分析による保存形式提案
- `/isac-suggest` - 状況に応じたSkill提案

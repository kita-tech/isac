---
name: isac-memory
description: Memory Service の記憶（決定・知見・作業の経緯）を検索・保存・集計・書き出しし、AI による記憶の自動整理の結果を確かめる。過去の経緯や理由を調べたいとき、またはユーザーが「前にどうしたっけ」「〜について記憶を探して」「記憶を見せて」「自動整理で何が変わった」「要確認の記憶は」と言ったときに使う。作業の締めの保存は /isac-save-memory。
effort: low
---

# ISAC Memory Skill

プロジェクトの長期記憶を管理します。

## project_id の取得ルール

**重要**: project_id は必ず `.isac.yaml` ファイルから取得すること。`$CLAUDE_PROJECT` 環境変数は `.isac.yaml` が存在しない場合のフォールバックとしてのみ使用する。

```bash
PROJECT_ID=$(grep "project_id:" .isac.yaml 2>/dev/null | sed 's/project_id: *//' | tr -d '"'"'" || echo "${CLAUDE_PROJECT:-default}")
```

以下のすべての isac-curl コマンドで、この方法で取得した `$PROJECT_ID` を使用すること。

## Memory Service 接続確認

全操作の実行前に、Memory Service の接続を確認する。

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

## スコープ

記憶には3つのスコープがあります：

| スコープ | 説明 | 対象 |
|---------|------|------|
| global | 全体共有 | 全ユーザー・全プロジェクト |
| team | チーム共有 | チームメンバー |
| project | プロジェクト限定 | プロジェクトメンバー |

## 記憶の検索

関連する記憶を検索:

```bash
PROJECT_ID=$(grep "project_id:" .isac.yaml 2>/dev/null | sed 's/project_id: *//' | tr -d '"'"'" || echo "${CLAUDE_PROJECT:-default}")
MEMORY_URL=$(isac-memory-url) || { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }   # ~/.isac/config.yaml の memory_service_url（環境変数 MEMORY_SERVICE_URL が優先）

# Memory Service 接続確認（上記「Memory Service 接続確認」セクション参照）

RESULT=$(isac-curl -s --get "$MEMORY_URL/search" \
  --data-urlencode "query=認証" \
  --data-urlencode "scope=project" \
  --data-urlencode "scope_id=$PROJECT_ID")
COUNT=$(printf '%s\n' "$RESULT" | jq -r '.memories | length')

if [ "$COUNT" = "0" ] || [ -z "$COUNT" ] || [ "$COUNT" = "null" ]; then
    echo "該当する記憶は見つかりませんでした。"
else
    echo "## 🔍 検索結果（${COUNT}件）"
    echo ""
    printf '%s\n' "$RESULT" | jq -r '.memories | to_entries | .[] | "\(.key + 1). [\(.value.type)] \(.value.content | split("\n")[0] | .[0:70]) (ID: \(.value.id))"'
fi
```

## 記憶の保存

作業内容を記録:

見出し（`headline`）は必ず付ける（無いと 422 で断られる。todo だけは任意）。
「何についての記憶か」と「どんなときに要るか」を 80 文字以内の 1 行で書く。答え（事実・数字・手順・結論）は書かない。
×「記憶の本文は 10,000 文字までに決めた」、○「記憶の本文の長さの上限を決めた経緯。上限を変えるときや長い記憶を保存するときに要る」

場面（`scenes`）も付ける（todo は任意）。その記憶が要る場面を、下の表から当てはまるだけ選ぶ（1 個以上。念のための場面は入れない）。何についての記憶かではなく、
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

```bash
PROJECT_ID=$(grep "project_id:" .isac.yaml 2>/dev/null | sed 's/project_id: *//' | tr -d '"'"'" || echo "${CLAUDE_PROJECT:-default}")
MEMORY_URL=$(isac-memory-url) || { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }   # ~/.isac/config.yaml の memory_service_url（環境変数 MEMORY_SERVICE_URL が優先）

# Memory Service 接続確認（上記「Memory Service 接続確認」セクション参照）

RESPONSE=$(isac-curl -s -X POST "$MEMORY_URL/store" \
  -H "Content-Type: application/json" \
  -d "$(jq -n \
    --arg content "記録したい内容" \
    --arg headline "何についての記憶か。どんなときに要るか" \
    --arg scope_id "$PROJECT_ID" \
    --arg category "backend" \
    --argjson tags '["auth", "jwt"]' \
    --argjson scenes '["build"]' \
    '{
      content: $content,
      headline: $headline,
      type: "work",
      importance: 0.5,
      scope: "project",
      scope_id: $scope_id,
      category: $category,
      tags: $tags,
      scenes: $scenes
    }')")

# 保存結果の確認
if printf '%s\n' "$RESPONSE" | jq -e '.id' > /dev/null 2>&1; then
    MEMORY_ID=$(printf '%s\n' "$RESPONSE" | jq -r '.id')
    echo "✅ 記憶を保存しました (ID: $MEMORY_ID)"
    # 警告（分類の付け忘れなど）があれば表示する
    printf '%s\n' "$RESPONSE" | jq -r '.warnings // [] | .[] | "⚠️ \(.)"'
else
    echo "❌ 記憶の保存に失敗しました"
    echo "$RESPONSE"
fi
```

### 分類（category・tags）は必ず付ける

記憶の**主題**（何についての記憶か）で、トップレベルの `category` と `tags` を決めて送る。省略すると、Memory Service が本文に出てくる語から
推定し、主題とずれた分類が付く（応答の `warnings` に出る）。`metadata.category` には入れない（検索に使われるのはトップレベルの欄だけ）。

- `category`: `backend` / `frontend` / `infra` / `security` / `database` / `api` / `ui` / `test` / `docs` / `architecture` / `github` /
  `tooling` / `process` / `operations` / `other` から 1 つ（各値の説明は `/isac-decide` の SKILL.md の表。一覧に無い値は 422 で断られる）
- `tags`: 主題を表す語を 1〜5 つ（英小文字・数字・ハイフン）。本文に出てくるだけの語は付けない

決定は `/isac-decide`、タスクは `/isac-todo`、それ以外の記憶は `/isac-save-memory` を使うと、分類と必要な metadata が付く。

### 記憶タイプ

| タイプ | 説明 | 重要度目安 |
|--------|------|-----------|
| decision | 技術的決定 | 0.7-0.9 |
| work | 作業履歴 | 0.3-0.5 |
| knowledge | ナレッジ・学び | 0.5-0.7 |
| todo | 個人タスク（`/isac-todo` で管理） | 0.5 |

## コンテキスト取得

現在のクエリに関連するコンテキストを取得（プロンプトのたびにフックが注入するものと同じ層）:

`/context` は、クエリに一致した記憶だけを返す。一致が無い層は空で、一致が弱い記憶（既定では、部品の語 1 つだけに一致したもの）も入らない
（関係の薄い記憶を埋め合わせに入れない）。全部の層が空（各層の件数の合計が 0）のときや、広く探したいときは、上の「記憶の検索」（`/search`）を使う。

```bash
PROJECT_ID=$(grep "project_id:" .isac.yaml 2>/dev/null | sed 's/project_id: *//' | tr -d '"'"'" || echo "${CLAUDE_PROJECT:-default}")
MEMORY_URL=$(isac-memory-url) || { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }   # ~/.isac/config.yaml の memory_service_url（環境変数 MEMORY_SERVICE_URL が優先）

# Memory Service 接続確認（上記「Memory Service 接続確認」セクション参照）

RESULT=$(isac-curl -s --get "$MEMORY_URL/context/$PROJECT_ID" \
  --data-urlencode "query=認証の実装")

if ! printf '%s\n' "$RESULT" | jq -e '.global_knowledge' > /dev/null 2>&1; then
    echo "❌ コンテキストの取得に失敗しました"
elif [ "$(printf '%s\n' "$RESULT" | jq '[.global_knowledge, .team_knowledge, .project_decisions, .project_recent, .my_todos] | map(length) | add')" = "0" ]; then
    echo "クエリに一致する記憶はありませんでした（/context は一致しない層を空にする）。広く探すときは /search を使う。"
else
    echo "## 📚 コンテキスト"
    echo ""
    echo "### グローバルナレッジ"
    printf '%s\n' "$RESULT" | jq -r '.global_knowledge // [] | .[] | "- [\(.type)] \(.content | split("\n")[0] | .[0:70])"'
    echo ""
    echo "### プロジェクト決定事項"
    printf '%s\n' "$RESULT" | jq -r '.project_decisions // [] | .[] | "- [\(.type)] \(.content | split("\n")[0] | .[0:70])"'
    echo ""
    echo "### 最近の作業"
    printf '%s\n' "$RESULT" | jq -r '.project_recent // [] | .[] | "- [\(.type)] \(.content | split("\n")[0] | .[0:70])"'
fi
```

## 統計情報

プロジェクトの記憶統計:

```bash
PROJECT_ID=$(grep "project_id:" .isac.yaml 2>/dev/null | sed 's/project_id: *//' | tr -d '"'"'" || echo "${CLAUDE_PROJECT:-default}")
MEMORY_URL=$(isac-memory-url) || { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }   # ~/.isac/config.yaml の memory_service_url（環境変数 MEMORY_SERVICE_URL が優先）

# Memory Service 接続確認（上記「Memory Service 接続確認」セクション参照）

RESULT=$(isac-curl -s "$MEMORY_URL/stats/$PROJECT_ID")

if printf '%s\n' "$RESULT" | jq -e '.total_memories' > /dev/null 2>&1; then
    TOTAL=$(printf '%s\n' "$RESULT" | jq -r '.total_memories')
    echo "## 📊 記憶統計（${PROJECT_ID}）"
    echo ""
    echo "合計: ${TOTAL}件（$(printf '%s\n' "$RESULT" | jq -r '.by_scope | to_entries | map("\(.key): \(.value)件") | join("・")')）"
    echo ""
    echo "### タイプ別"
    printf '%s\n' "$RESULT" | jq -r '.by_type | to_entries | .[] | "  \(.key): \(.value)件"'
else
    echo "❌ 統計情報の取得に失敗しました"
fi
```

## エクスポート

記憶を書き出す（廃止済み・期限切れ・暫定の記憶は含まれない。それらも含めた全体のバックアップは `isac backup`）:

```bash
PROJECT_ID=$(grep "project_id:" .isac.yaml 2>/dev/null | sed 's/project_id: *//' | tr -d '"'"'" || echo "${CLAUDE_PROJECT:-default}")
MEMORY_URL=$(isac-memory-url) || { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }   # ~/.isac/config.yaml の memory_service_url（環境変数 MEMORY_SERVICE_URL が優先）

# Memory Service 接続確認（上記「Memory Service 接続確認」セクション参照）

isac-curl -s "$MEMORY_URL/export/$PROJECT_ID" > memory_backup.json

if [ -s memory_backup.json ]; then
    COUNT=$(jq -r '.memories | length' memory_backup.json 2>/dev/null || echo "不明")
    echo "✅ エクスポート完了: memory_backup.json（${COUNT}件）"
else
    echo "❌ エクスポートに失敗しました"
fi
```

## AI による自動整理の確認（changes / review / audit）

自動要約（[docs/DESIGN_auto_summary.md](../../../docs/DESIGN_auto_summary.md)）が行った記憶の変更を確かめる。
セッション開始時に「AI の記憶整理（24時間）」の 1 行が出たら、ここで中身を見る。承認は求めていないので、見なくても動く。

```
/isac-memory changes [日数]   # 自動で行った変更の一覧（既定は直近 1 日）
/isac-memory review           # 「要確認」の印が付いた記憶の一覧（このプロジェクト）
/isac-memory audit [件数]      # 抜き取りの監査: 置き換え・印付けを無作為に数件見て、正誤を記録する（既定 5 件）
```

### changes — 自動で行った変更の一覧

```bash
MEMORY_URL=$(isac-memory-url) || { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }   # ~/.isac/config.yaml の memory_service_url（環境変数 MEMORY_SERVICE_URL が優先）
DAYS=1   # 引数の日数
SINCE=$(date -u -v-${DAYS}d +%Y-%m-%dT%H:%M:%S 2>/dev/null || date -u -d "${DAYS} days ago" +%Y-%m-%dT%H:%M:%S)
RESULT=$(isac-curl -s --get "$MEMORY_URL/auto-changes" --data-urlencode "since=$SINCE" --data-urlencode "limit=100")
printf '%s\n' "$RESULT" | jq -r '.changes[] | "- \(.at[0:16]) \(.kind) \(.memory_id)\(if .related_id then " → \(.related_id)" else "" end)\(if .audit then " [監査: \(.audit.verdict)]" else "" end)"'
```

種類: `stored`（保存）/ `updated`（同じ話題の記憶の上書き）/ `superseded`（置き換えで古い記憶を廃止。→ の先が新しい記憶）/
`deprecated`（廃止）/ `flagged`（要確認の印）。全体共有（global）への保存・上書きは、`audit_kind` が `global_stored` になる
（全プロジェクトの作業に注入されるので、監査で分けて数える）。中身は `isac-curl -s "$MEMORY_URL/memory/<ID>"`、以前の版は `/memory/<ID>/revisions` で見る。
誤った置き換えは `PATCH /memory/<古いID>/deprecate` に `{"deprecated": false}` で復元できる。

### review — 「要確認」の印が付いた記憶

```bash
PROJECT_ID=$(grep "project_id:" .isac.yaml 2>/dev/null | sed 's/project_id: *//' | tr -d '"'"'" || echo "${CLAUDE_PROJECT:-default}")
MEMORY_URL=$(isac-memory-url) || { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }   # ~/.isac/config.yaml の memory_service_url（環境変数 MEMORY_SERVICE_URL が優先）
RESULT=$(isac-curl -s --get "$MEMORY_URL/search" --data-urlencode "query=*" --data-urlencode "scope_id=$PROJECT_ID" \
  --data-urlencode "review_flag=needs_review" --data-urlencode "limit=100")
printf '%s\n' "$RESULT" | jq -r '.memories[] | "- [\(.type)] \(.summary // .content[0:80]) (ID: \(.id))\n    理由: \(.review_reason // "なし")"'
```

1 件ずつ、今のコードやドキュメントと照らして判断する（その話題で作業しているときに、ついでに見るのでよい）。

- 問題なければ印を外す: `isac-curl -s -X PATCH "$MEMORY_URL/memory/<ID>" -H "Content-Type: application/json" -d '{"review_flag": null}'`
  （確認した時刻が残り、そこから 1 年は経過年数による印は付かない）
- 古ければ廃止する（`PATCH /memory/<ID>/deprecate`）か、新しい記憶で置き換える（`POST /store` の `supersedes`）。決定の更新は `/isac-decide` で

### audit — 抜き取りの監査

自動の置き換え・印付け・全体共有（global）への保存から、まだ監査していないものを無作為に取り出す。global への保存は
「本当にプロジェクトに依らない知見か（プロジェクト固有の内容が混ざっていないか）」と「内容が正しいか」を確かめる。1 件ずつ、古い記憶と新しい記憶（置き換えの場合）を読み比べ、
自動の判断が正しかったかをユーザーに確かめて記録する。誤りの率は、自動化の範囲を広げる・絞る判断に使う（例: 人が書いた知見の
自動の置き換えを始めるのは、置き換えの誤りの率が十分低いと確かめてから）。

```bash
MEMORY_URL=$(isac-memory-url) || { echo "❌ isac-memory-url がありません。isac update を流してください"; exit 1; }   # ~/.isac/config.yaml の memory_service_url（環境変数 MEMORY_SERVICE_URL が優先）
N=5   # 引数の件数
SINCE=$(date -u -v-30d +%Y-%m-%dT%H:%M:%S 2>/dev/null || date -u -d "30 days ago" +%Y-%m-%dT%H:%M:%S)
SAMPLE=$(isac-curl -s --get "$MEMORY_URL/auto-changes/sample" --data-urlencode "since=$SINCE" --data-urlencode "n=$N")
printf '%s\n' "$SAMPLE" | jq -r '.changes[] | "=== \(.change_id)（\(.audit_kind)）===\n古い記憶: \(.memory.content // "（削除済み）")\n\(if .related then "新しい記憶: \(.related.content)\n" else "" end)\(if .memory.review_reason then "印の理由: \(.memory.review_reason)\n" else "" end)"'
printf '%s\n' "$SAMPLE" | jq -r '"未監査の残り: \(.remaining_unaudited) 件"'
```

各件について、ユーザーに「正しかった（correct）／誤りだった（wrong）」を確かめてから記録する（AI が自分で判定して記録しない）:

```bash
isac-curl -s -X POST "$MEMORY_URL/auto-changes/audit" -H "Content-Type: application/json" \
  -d "$(jq -n --arg id "<change_id>" --arg v "correct" --arg note "<任意のメモ>" '{change_id: $id, verdict: $v, note: $note}')"
```

誤りだった置き換えは、上の changes の手順で古い記憶を復元する。最後に集計を見せる:

```bash
isac-curl -s "$MEMORY_URL/auto-changes/audit-stats" | jq -r '"監査済み \(.audited) 件、誤り \(.wrong) 件（誤りの率 \(.error_rate // "-")）", (.by_kind | to_entries[] | "  \(.key): 正 \(.value.correct)・誤 \(.value.wrong)（\(.value.error_rate // "-")）")'
```

## 出力フォーマット

### 検索結果

```
## 🔍 検索結果（3件）

1. [decision] 認証にはJWTを採用する (ID: abc123)
2. [work] 認証機能の実装を完了 (ID: def456)
3. [knowledge] JWT更新時のベストプラクティス (ID: ghi789)
```

### 検索結果なし

```
該当する記憶は見つかりませんでした。
```

### 保存成功時

```
✅ 記憶を保存しました (ID: abc123)
```

### 統計情報

```
## 📊 記憶統計（isac）

合計: 83件（global: 20件・project: 63件）

### タイプ別
  decision: 15件
  work: 30件
  knowledge: 10件
  todo: 28件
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

- `/isac-decide` - 決定の記録
- `superpowers:brainstorming` - 設計を人と詰める（Superpowers）
- `/code-review` - コードのバグ探し（Claude Code の組み込み）
- `/isac-save-memory` - AI分析による保存形式提案
- `/isac-todo` - 個人タスク管理（add/list/done/clear）
- `/isac-suggest` - 状況に応じたSkill提案

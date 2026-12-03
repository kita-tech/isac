# ISAC Memory Service

チーム開発のナレッジを保存・共有するためのサービスです。

## 目次

- [基本概念](#基本概念)
- [記憶の整理（廃止機能）](#記憶の整理廃止機能)
- [セットアップ](#セットアップ)
- [API リファレンス](#api-リファレンス)
- [テスト](#テスト)
- [TypeScript 版（書き直し中）](#typescript-版書き直し中)

---

## 基本概念

### 記憶（Memory）とは？

ISAC における「記憶」とは、開発中に得られた知識や決定事項を保存したものです。

```
例：
- 「APIのレスポンス形式はJSONに統一する」という決定
- 「認証にはJWTを使用する」という技術選定
- 「このバグはキャッシュのクリア忘れが原因だった」という学び
```

### なぜ記憶を保存するのか？

1. **チームでの知識共有**: 誰かが調べたことを全員が活用できる
2. **過去の決定の追跡**: なぜその設計にしたのかを後から確認できる
3. **AI アシスタントの精度向上**: Claude がプロジェクト固有の知識を参照できる

---

## 記憶の整理（廃止機能）

### 問題：古い情報と新しい情報の混在

開発を続けていると、以下のような状況が発生します：

```
古い記憶: 「APIのエンドポイントは /api/v1/users」
新しい記憶: 「APIのエンドポイントは /api/v2/users に変更」
```

両方が検索結果に出てくると、どちらが正しいのかわかりません。

### 解決策：記憶の廃止（Deprecation）

ISAC では、古い記憶を「廃止」することで、この問題を解決します。

```
┌─────────────────┐
│  古い記憶       │
│  deprecated=true│──── superseded_by ────▶ ┌─────────────────┐
│  (非表示)       │                         │  新しい記憶     │
└─────────────────┘                         │  (検索に出る)   │
                                            └─────────────────┘
```

### 廃止の仕組み

| 項目 | 説明 |
|------|------|
| `deprecated` | `true` になると、通常の検索結果から除外される |
| `superseded_by` | 後継の記憶ID。「この記憶の代わりに、こちらを見てね」というリンク |

### 廃止の方法

#### 方法1: 新しい記憶を保存するときに古い記憶を廃止（推奨）

```bash
# POST /store
{
  "content": "APIエンドポイントは /api/v2/users に変更",
  "type": "decision",
  "scope": "project",
  "scope_id": "my-project",
  "supersedes": ["古い記憶のID"]  # ← これを指定すると自動で廃止
}
```

**レスポンス例:**
```json
{
  "id": "新しい記憶のID",
  "superseded_ids": ["古い記憶のID"],
  "skipped_supersedes": []
}
```

#### 方法2: 手動で廃止

```bash
# PATCH /memory/{id}/deprecate
{
  "deprecated": true,
  "superseded_by": "新しい記憶のID"  # 任意
}
```

### 廃止の取り消し（復元）

間違えて廃止した場合は、簡単に復元できます。

```bash
# PATCH /memory/{id}/deprecate
{
  "deprecated": false
}
```

### 廃止済み記憶の確認

履歴を確認したい場合は、検索時に `include_deprecated=true` を指定します。

```bash
# 廃止済みも含めて検索
GET /search?query=API&include_deprecated=true

# 廃止済みも含めてコンテキスト取得
GET /context/my-project?query=API&include_deprecated=true
```

### 権限について

| 操作 | 誰ができる？ |
|------|-------------|
| 自分が作成した記憶を廃止 | 本人 |
| 他人が作成した記憶を廃止 | 管理者（Admin）のみ |
| 廃止済み記憶の復元 | 作成者本人 または 管理者 |

### よくある質問

**Q: 廃止された記憶は削除されるの？**

A: いいえ。廃止は「非表示」にするだけで、データは残っています。いつでも復元できます。

**Q: 同じ記憶を複数回廃止しようとしたらどうなる？**

A: すでに廃止済みの記憶は、`skipped_supersedes` に含まれて報告されます。エラーにはなりません。

**Q: 自分の記憶を他の人が勝手に廃止できる？**

A: いいえ。記憶を廃止できるのは、その記憶を作成した本人か、管理者だけです。

**Q: supersedes に自分自身のIDを指定したらどうなる？**

A: 自己参照は自動的にスキップされます。エラーにはなりません。

---

## バックアップと戻し方

自動要約で AI が記憶を書いたり置き換えたりするので、データベース（Docker ボリューム `isac-memory-data` の `memory.db`）を定期的に写す。

- **自動**: セッション開始時に、最後のバックアップから24時間たっていれば裏で取る（`~/.isac/config.yaml` の `memory_backup_enabled: false` で止める）
- **手動**: `isac backup`（一覧は `isac backup --list`）
- **置き場所**: `~/.isac/backups/memory-YYYYmmdd-HHMMSS.db.gz`（ディレクトリは本人だけが読める 700、ファイルは 600）。既定で新しい14世代を残す（`memory_backup_keep`）
- **取り方**: コンテナの中で SQLite のバックアップ機能を使って整合した写しを作り、取り出して `PRAGMA integrity_check` が ok のものだけを残す
- **ログ**: `~/.isac/logs/memory-backup.log`

**戻し方**（今のデータは上書きされる。先に `isac backup` で今の状態も残しておくこと）:

```bash
gunzip -c ~/.isac/backups/memory-YYYYmmdd-HHMMSS.db.gz > /tmp/restore.db
docker compose -f memory-service/docker-compose.yml stop
docker run --rm -v isac-memory-data:/data -v /tmp:/in python:3.11-slim cp /in/restore.db /data/memory.db
docker compose -f memory-service/docker-compose.yml start
rm /tmp/restore.db
```

## セットアップ

### 開発環境

```bash
cd memory-service
docker compose up -d --build
```

### 本番環境（認証有効）

```bash
cd memory-service
docker compose -f docker-compose.yml up -d --build
```

環境変数:
- `REQUIRE_AUTH=true`: 認証を必須にする
- `ADMIN_API_KEY`: 管理者用APIキー

**待ち受けのアドレス**: `docker-compose.yml` は既定で `127.0.0.1:8100`（このマシン自身からだけ）で待ち受ける。認証なし（`REQUIRE_AUTH=false`）では
API キーを送らない呼び出しがすべて管理者として扱われるため、同じネットワークに公開すると誰でも記憶の読み書き・削除やユーザーの作成ができてしまう。
共有サーバーとして公開するのは、認証を有効にしてからにすること（`ports` を `8100:8000` などに変える）。

---

## API リファレンス

### 記憶の保存

```
POST /store
```

| パラメータ | 必須 | 説明 |
|-----------|------|------|
| `content` | Yes | 記憶の内容 |
| `type` | No | `work`, `decision`, `knowledge`, `todo` のいずれか（デフォルト: `work`） |
| `scope` | No | `global`, `team`, `project` のいずれか（デフォルト: `project`） |
| `scope_id` | No | チームID または プロジェクトID（`team`/`project` スコープの場合に使用） |
| `supersedes` | No | 廃止する記憶IDのリスト |
| `category` | No | カテゴリ（省略時は自動推定） |
| `tags` | No | タグのリスト（指定すればそれだけを使う。省略時は本文から自動抽出） |
| `importance` | No | 重要度（0.0-1.0、デフォルト0.5） |
| `summary` | No | 要約（省略時は自動生成） |
| `metadata` | No | メタデータ（JSON形式） |
| `expires_at` | No | 有効期限（ISO 8601形式、省略時は自動TTL計算。work は30日、決定・知見は期限なし、todo は未完了の間は期限なしで完了にしてから30日） |
| `source` | No | 何が書いたか（`hook:post-edit`、`skill:<スキル名>`、`auto-summary`、`manual`、`import` など。英小文字・数字と `:_-` で64文字まで。後から変更不可） |
| `session_id` | No | 書いた Claude Code のセッションの ID（後から変更不可） |
| `source_ref` | No | 根拠の場所（会話の記録の位置、PR、コミットなど。500文字まで） |
| `provisional` | No | 暫定の記憶か（デフォルト: `false`）。暫定の記憶は `/context` に既定で入らない |
| `key` | No | 呼び出し側が決める識別子（200文字まで）。同じスコープで key が同じ有効な記憶があれば、新しく作らずに上書きする（応答の `created` が `false`）。`supersedes` に既存の記憶自身を入れると、上書きではなく置き換えになる |

### 記憶の検索

```
GET /search?query={検索文字列}&scope_id={プロジェクトID}
```

| パラメータ | 必須 | 説明 |
|-----------|------|------|
| `query` | Yes | 検索キーワード |
| `scope` | No | スコープでフィルタ |
| `scope_id` | No | プロジェクトIDで絞り込み |
| `type` | No | タイプでフィルタ |
| `category` | No | カテゴリでフィルタ |
| `tags` | No | タグでフィルタ（カンマ区切り） |
| `include_deprecated` | No | `true` で廃止済みも含める |
| `source` | No | 出どころで絞り込む |
| `session_id` | No | 書いたセッションで絞り込む |
| `provisional` | No | `true` で暫定だけ、`false` で確定だけ（未指定は両方） |
| `fallback` | No | `false` なら、一致が無いときに空を返す（既定は重要度順の一覧） |
| `review_flag` | No | `needs_review` で「要確認」の印が付いた記憶だけ |
| `limit` | No | 最大件数（デフォルト: 10、最大: 100） |
| `offset` | No | 結果のオフセット（デフォルト: 0） |

クエリは日本語の文でもよい。英数字・カタカナ・漢字の語を取り出して、本文とタグに含まれるかで照合する
（仕組みは [docs/MEMORY_SERVICE.md](../docs/MEMORY_SERVICE.md) の「クエリとの照合」）。一致が無ければ重要度順の一覧を返す。

### コンテキストの取得

```
GET  /context/{project_id}?query=...
POST /context/{project_id}   本文: {"query": "...", "max_tokens": 2000, "session_id": "...", "owner": "...", "debug": false}
```

プロンプトに注入する記憶を、層ごとのトークン予算の中で選んで返す。`owner` を渡すと、その人の未完了の todo のうちクエリに
一致するものを `my_todos` に入れる。`debug: true` で各記憶に `score` と `matched_terms` を付ける。
予算に入りきらない記憶は、書き手が書いた要約に置き換えるか先頭から切り詰めて入れる（`abridged`。全文は `GET /memory/{id}`）。

### 要確認の印とフィードバック

```
POST /memory/{id}/feedback      {"verdict": "stale" | "wrong" | "useful", "reason": "..."}
GET  /auto-changes/summary?since={ISO 8601}&actor=auto-summary
```

`stale` / `wrong` は「要確認」の印を付ける（廃止はしない。`reason` が必須）。印の付いた記憶は `/context` で「⚠️要確認」と表示される。
確認して問題なければ `PATCH /memory/{id}` に `{"review_flag": null}` を送る。決定・知見は期限切れで消えず、保存から1年で印が付く。
人に代わって操作するもの（自動要約など）はヘッダ `X-ISAC-Actor` を付け、`/auto-changes/summary` で件数を数える。
`GET /auto-changes` で変更の一覧、`GET /auto-changes/sample` → `POST /auto-changes/audit` で抜き取りの監査、
`GET /auto-changes/audit-stats` で誤りの率（`/isac-memory changes` / `review` / `audit` が使う）。

### まとめて保存・廃止

```
POST /batch
```

`{"operations": [{"op": "store", "entry": {...}}, {"op": "deprecate", "id": "..."}]}` の形で、最大50件の操作を
1つのトランザクションで行う。どれか1件でも失敗したら全部取り消し、`detail.failed_index` に失敗した操作の番号を返す。

### 記憶の廃止

```
PATCH /memory/{id}/deprecate
```

| パラメータ | 必須 | 説明 |
|-----------|------|------|
| `deprecated` | Yes | `true` で廃止、`false` で復元 |
| `superseded_by` | No | 後継の記憶ID |

### 記憶の更新

```
PATCH /memory/{id}
```

| パラメータ | 必須 | 説明 |
|-----------|------|------|
| `content` | No | 新しいコンテンツ |
| `category` | No | 新しいカテゴリ |
| `tags` | No | 新しいタグ（上書き） |
| `add_tags` | No | 追加するタグ |
| `remove_tags` | No | 削除するタグ |
| `importance` | No | 新しい重要度 |
| `summary` | No | 新しい要約 |
| `metadata` | No | メタデータの更新（既存とマージ）。更新できるのは `status` / `completed_at` / `priority` / `due_date` だけで、それ以外（`owner` や未知のキー）は反映せず応答の `ignored_fields` で知らせる（全部反映できなければ 400）。todo の `status` は `pending` / `done` だけで、`done` にすると30日の期限が付き、`pending` に戻すと外れる |
| `provisional` | No | 暫定かどうか（`false` で確定させる） |
| `source_ref` | No | 根拠の場所 |

更新すると、変える前の版が残り、`revision` が1増える。以前の版は `GET /memory/{id}/revisions` で古い順に取得できる。

**注意**:
- `scope`, `scope_id`, `type`, `source`, `session_id` は変更不可（イミュータブルフィールド）
- これらのフィールドを送信した場合、無視されて `warnings` フィールドで通知されます
- スコープ変更が必要な場合は `POST /store` の `supersedes` を使って新規作成してください

### 個人TODO一覧の取得

```
GET /my/todos?project_id={プロジェクトID}&owner={オーナー}&status={ステータス}
```

| パラメータ | 必須 | 説明 |
|-----------|------|------|
| `project_id` | Yes | プロジェクトID |
| `owner` | Yes | オーナー（git config user.email の値） |
| `status` | No | `pending`（未完了）, `done`（完了）, `all`（全て）。デフォルト: `pending` |

**レスポンス例:**
```json
{
  "project_id": "my-project",
  "owner": "user@example.com",
  "todos": [...],
  "count": 2
}
```

### 記憶の削除

```
DELETE /memory/{id}
```

---

## テスト

### テスト環境の起動

> **注意**: テスト用 `docker-compose.test.yml` のサービス名は `memory-test`（認証なし・ポート 8200）と `memory-test-auth`（認証あり・ポート 8201）です（本番は `memory`）。
> 手動起動時は `-p` フラグでプロジェクト名を分離し、本番コンテナとの干渉を防いでください。

```bash
cd memory-service
docker compose -p isac-memory-test -f docker-compose.test.yml up -d --build
```

### テストの実行

```bash
# 廃止機能のテスト
pytest tests/test_memory_service.py::TestDeprecation -v

# 権限テスト（認証ありのテスト用サービスはポート 8201。向き先が認証なしなら飛ばされる）
ISAC_TEST_URL=http://localhost:8201 pytest tests/test_permission.py -v
```

### テスト環境の停止

```bash
cd memory-service
docker compose -p isac-memory-test -f docker-compose.test.yml down -v
```

---

## TypeScript 版（書き直し中）

Memory Service を TypeScript に書き直し、同じ実装を Docker（Node + SQLite のファイル）と Cloudflare（Workers + D1）で動かす作業の途中
（[設計](../docs/DESIGN_memory_service_ts.md)）。**いま動いているのは Python 版**（`main.py`。`docker-compose.yml` もそのまま）で、
TypeScript 版に切り替えるまで、両方のソースがこのディレクトリに並ぶ。

| 場所 | 中身 |
|------|------|
| `src/core/` | 環境に依らない処理（検索の照合、トークン数、分類、予算内の選択、入力の検証、認証・権限） |
| `src/db/` | DB の差し込み口（`sqlite.ts` = Node の `node:sqlite`、`d1.ts` = Cloudflare D1）とマイグレーションの適用 |
| `src/routes/` | エンドポイント（Python 版にあるものすべて。`store.ts`・`batch.ts`・`update.ts`・`memory.ts`・`search.ts`・`context.ts`、管理と書き出し・取り込みの `admin.ts`、プロジェクト・タグ・統計・todo の `projects.ts`、自動整理の一覧と監査の `auto_changes.ts`。`/health` は `src/app.ts`） |
| `src/entry-node.ts` / `src/entry-worker.ts` | Docker 版・Cloudflare 版の入口 |
| `migrations/` | スキーマ（両方の環境で同じ SQL を当てる） |
| `test/` | 単体テストと、Python 版から作った正解データ（`fixtures/`） |
| `Dockerfile.ts` / `docker-compose.test-ts.yml` | TypeScript 版のイメージと、テスト用のサービス（8300・8301） |
| `wrangler.toml` | Cloudflare 版の設定（`database_id` は自分のアカウントの値に置き換える） |

```bash
# テスト（ホストに node は要らない。リポジトリのルートで）
bash tests/run_all_tests.sh --ts-only

# 手元で動かす（認証なし。ポート 8300）
docker compose -p isac-memory-test-ts -f docker-compose.test-ts.yml up -d --build memory-test-ts
curl http://localhost:8300/health
```

Cloudflare 版は、認証を必ず有効にして動く（`ADMIN_API_KEY` は `wrangler secret put` で入れる）。デプロイの手順は、書き直しの最後に `docs/TEAM_SHARING.md` に書く。

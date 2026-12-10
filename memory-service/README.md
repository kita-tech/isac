# ISAC Memory Service

チーム開発のナレッジを保存・共有するためのサービスです。

## 目次

- [基本概念](#基本概念)
- [記憶の整理（廃止機能）](#記憶の整理廃止機能)
- [セットアップ](#セットアップ)
- [API リファレンス](#api-リファレンス)
- [テスト](#テスト)
- [ソースの構成と開発](#ソースの構成と開発)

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
  "headline": "ユーザー API のエンドポイントの決まり。ユーザー API を呼ぶ・変えるときに要る",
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

**Q: supersedes にはいくつまで指定できる？**

A: 1 回の保存で 50 件までです。超えると 422 エラーになります。

---

## バックアップと戻し方

自動要約で AI が記憶を書いたり置き換えたりするので、データベース（Docker ボリューム `isac-memory-data` の `memory.db`）を定期的に写す。

- **自動**: セッション開始時に、最後のバックアップから24時間たっていれば裏で取る（`~/.isac/config.yaml` の `memory_backup_enabled: false` で止める）
- **手動**: `isac backup`（一覧は `isac backup --list`）
- **置き場所**: `~/.isac/backups/memory-YYYYmmdd-HHMMSS.db.gz`（ディレクトリは本人だけが読める 700、ファイルは 600）。既定で新しい14世代を残す（`memory_backup_keep`）
- **取り方**: コンテナの中の `node`（`node:sqlite` の `backup()`）で SQLite のバックアップ機能を使って整合した写しを作り、取り出して `PRAGMA integrity_check` が ok のものだけを残す
  （作り直していない古い Python 版のコンテナなら、`python3` で同じことをする）。SQLite は WAL モードで開いているので、動いている間に `memory.db` だけを
  `docker cp` などでコピーしても整合した写しにならない。必ず `isac backup` を使う
- **ログ**: `~/.isac/logs/memory-backup.log`

**戻し方**（今のデータは上書きされる。先に `isac backup` で今の状態も残しておくこと）:

```bash
gunzip -c ~/.isac/backups/memory-YYYYmmdd-HHMMSS.db.gz > /tmp/restore.db
docker compose -f memory-service/docker-compose.yml stop
# 前の WAL のファイルを消してから置く（rm -f は必ず実行する。理由は下。ファイルをコピーするだけなので、イメージは何でもよい）
docker run --rm -v isac-memory-data:/data -v /tmp:/in node:24-bookworm-slim \
  sh -c 'rm -f /data/memory.db-wal /data/memory.db-shm && cp /in/restore.db /data/memory.db'
docker compose -f memory-service/docker-compose.yml start
rm /tmp/restore.db
```

**`rm -f` は必ず実行する**。最後の停止が強制終了だったとき（`docker kill`、`docker compose stop` が 10 秒で止まらなかったとき、ホストの電源断）は、
ボリュームに前の `memory.db-wal` が残る。残したまま写しを置くと、起動時に古い WAL が写しに混ざり、バックアップより後の記憶が残る（戻っていない）か、
データベースが壊れる。戻っていない場合は、サービスは普通に起動してエラーも出ないので気づけない。普通に止まれば WAL は残らないが、見分けにくいので常に消す。

**戻した後に確かめる**: 整合性の検査が `ok` を返すことと、バックアップより後に保存した記憶が検索に出ないこと。

```bash
docker exec isac-memory node --no-warnings -e 'const {DatabaseSync}=require("node:sqlite");console.log(JSON.stringify(new DatabaseSync("/data/memory.db",{readOnly:true}).prepare("PRAGMA integrity_check").all()))'    # [{"integrity_check":"ok"}] と出ればよい
```

確かめた範囲（2026-12-04。本物と別名のコンテナとボリュームで実行）:

- ✅ 手順どおりで、バックアップの時点に戻り、戻した後の書き込みも通る（普通に止めた後と、`docker kill` で WAL が残った後の両方）
- ✅ `docker kill` の後に `rm -f` を省くと戻らない（後の記憶がすべて残り、`integrity_check` は ok と出た）
- ✅ チェックポイントの後に残った WAL を写しに重ねると壊れる（`database disk image is malformed`。Python の `sqlite3` で再現。Memory Service では起こしていない）
- ⚠️ `-v /tmp:/in` の部分は別のディレクトリに置き換えて実行した（`/tmp` そのものの共有は未確認。Docker Desktop などでホストの `/tmp` が見えない構成では、見えるディレクトリに替える）

## セットアップ

### 開発環境

```bash
cd memory-service
docker compose up -d --build
```

Node 24 のイメージ（`node:24-bookworm-slim`）でビルドして起動する（ホストに node は要らない）。起動のたびに、`migrations/*.sql` のうち
まだ当てていないものを番号順に当て、検索用の列（`tokens`・`content_norm`・`tags_norm`）が空の記憶を埋めてから受け付ける。
Python 版だった頃のボリューム（`isac-memory-data` の `memory.db`）も、そのまま開ける（初回の起動時に移行する）。

### 本番環境（認証有効）

```bash
cd memory-service
docker compose -f docker-compose.yml up -d --build
```

環境変数:
- `REQUIRE_AUTH=true`: 認証を必須にする
- `ADMIN_API_KEY`: 管理者用APIキー
- `REBUILD_DERIVED_COLUMNS=true`: 起動時に全記憶の検索用の列を作り直す（本文やタグを Memory Service を通さずに書き換えた後に 1 回だけ使い、終わったら外す）
- そのほか（`DATABASE_PATH`・`CORS_ORIGINS`・`RATE_LIMIT_REQUESTS`・`RATE_LIMIT_WINDOW`・`CANDIDATE_WARN_RATIO`・`MIGRATIONS_DIR`・`PORT`）は
  [docs/MEMORY_SERVICE.md](../docs/MEMORY_SERVICE.md) の「環境変数」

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
| `content` | Yes | 記憶の内容（10,000 文字まで。超えると 422。検索用に正規化した後の長さも同じ上限。理由は [docs/MEMORY_SERVICE.md](../docs/MEMORY_SERVICE.md) の「本文（`content`）の長さ」） |
| `type` | No | `work`, `decision`, `knowledge`, `todo` のいずれか（デフォルト: `work`） |
| `scope` | No | `global`, `team`, `project` のいずれか（デフォルト: `project`） |
| `scope_id` | No | チームID または プロジェクトID（`team`/`project` スコープの場合に使用。128 文字まで） |
| `supersedes` | No | 廃止する記憶IDのリスト（50 件まで。ID は 128 文字まで） |
| `category` | No | カテゴリ（主題に合うものを指定することを推奨。省略時は本文の語から自動推定し、応答の `warnings` で知らせる） |
| `tags` | No | タグのリスト（10 個、1 個 50 文字まで。指定を推奨。指定すればそれだけを使う。省略時は本文から自動抽出し、応答の `warnings` で知らせる） |
| `importance` | No | 重要度（0.0-1.0、デフォルト0.5） |
| `summary` | No | 要約（500 文字まで。省略時は自動生成） |
| `headline` | todo 以外は Yes | 見出し（何についての記憶か・どんなときに要るか。答えは書かない。前後の空白を除いて 1〜80 文字の 1 行）。todo 以外の記憶（`key` での上書き・`/batch` の保存も）で無い・空・長すぎ・改行入りは 422。検索の照合には使わない。詳しくは [docs/MEMORY_SERVICE.md](../docs/MEMORY_SERVICE.md) の「見出し（headline）」 |
| `metadata` | No | メタデータ（JSON形式。JSON にして 2,048 バイトまで）。分類は入れない（`metadata.category` / `metadata.tags` は検索に使われず、`warnings` で知らせる） |
| `expires_at` | No | 有効期限（ISO 8601形式・64 文字まで、省略時は自動TTL計算。work は30日、決定・知見は期限なし、todo は未完了の間は期限なしで完了にしてから30日） |
| `source` | No | 何が書いたか（`hook:post-edit`、`skill:<スキル名>`、`auto-summary`、`manual`、`import` など。英小文字・数字と `:_-` で64文字まで。後から変更不可） |
| `session_id` | No | 書いた Claude Code のセッションの ID（後から変更不可） |
| `source_ref` | No | 根拠の場所（会話の記録の位置、PR、コミットなど。500文字まで） |
| `provisional` | No | 暫定の記憶か（デフォルト: `false`）。暫定の記憶は `/context` に既定で入らない |
| `key` | No | 呼び出し側が決める識別子（200文字まで）。同じスコープで key が同じ有効な記憶があれば、新しく作らずに上書きする（応答の `created` が `false`）。`supersedes` に既存の記憶自身を入れると、上書きではなく置き換えになる |

項目の長さの上限を超えると 422。上限の一覧と理由（Cloudflare D1 の書き出しを戻せる大きさに 1 件を収める）は [docs/MEMORY_SERVICE.md](../docs/MEMORY_SERVICE.md) の「項目の長さの上限」。NUL 文字（U+0000）は、どの項目からも除いて保存する。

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
POST /context/{project_id}   本文: {"query": "...", "max_tokens": 2000, "session_id": "...", "owner": "...", "debug": false,
                                    "exclude_ids": [], "record_access": true, "min_score": null, "min_ratio": null, "min_weight": null}
```

プロンプトに注入する記憶を、層ごとのトークン予算の中で選んで返す。クエリに一致した記憶だけを入れ、一致が無い層は空にする
（`/search` と違い、重要度順の一覧で埋め合わせない）。一致の弱い記憶はしきい値（`min_score`・`min_ratio`・`min_weight`。省略・`null` は
サーバーの既定で、`min_weight` 1 だけが当たる。`0` で当てない）で落とす。`exclude_ids` の記憶は外し（GET はカンマ区切り）、
`record_access: false` なら使われた回数を数えない。`owner` を渡すと、その人の未完了の todo のうちクエリに
一致するものを `my_todos` に入れる。`debug: true` で各記憶に `score`・`matched_terms`・`weight` を付ける。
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

`/store`・`/batch`・`PATCH /memory/{id}` は、同じ記憶・同じ key への書き込みが同時に来たら、読み直して 3 回までやり直す。
それでも重なり続けたら 409 を返す（何も書かれないので、もう一度送る）。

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
| `content` | No | 新しいコンテンツ（10,000 文字まで） |
| `category` | No | 新しいカテゴリ |
| `tags` | No | 新しいタグ（上書き。重複は除き、入力の順を保つ。10 個、1 個 50 文字まで） |
| `add_tags` | No | 追加するタグ（1 個 50 文字まで） |
| `remove_tags` | No | 削除するタグ |
| `importance` | No | 新しい重要度 |
| `summary` | No | 新しい要約（500 文字まで） |
| `headline` | 本文を変えるとき | 新しい見出し（80 文字までの 1 行）。todo 以外で本文の値を変えるときは必須（無いと 422）。それ以外は任意で、省略・`null` は変えない |
| `metadata` | No | メタデータの更新（既存とマージ。マージした後が 2,048 バイトを超えて大きくなる更新は 422）。更新できるのは `status` / `completed_at` / `priority` / `due_date` だけで、それ以外（`owner` や未知のキー）は反映せず応答の `ignored_fields` で知らせる（全部反映できなければ 400）。todo の `status` は `pending` / `done` だけで、`done` にすると30日の期限が付き、`pending` に戻すと外れる |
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

HTTP ごしのテスト（pytest。上で起動したテスト用のサービスに向ける）。単体テストは「[ソースの構成と開発](#ソースの構成と開発)」。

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

## ソースの構成と開発

Memory Service は TypeScript（Hono）で書いてあり、Docker 版は Node 24 と Node 標準の SQLite（`node:sqlite`）で動く。
同じソースを Cloudflare Workers + D1 でも動かせる（手順は [docs/TEAM_SHARING.md](../docs/TEAM_SHARING.md)「6. Cloudflare で動かす」）。
v3.0.0 で Python（FastAPI）から書き直した。HTTP API は変えていない。設計と経緯は [docs/DESIGN_memory_service_ts.md](../docs/DESIGN_memory_service_ts.md)。

| 場所 | 中身 |
|------|------|
| `src/app.ts` | アプリ本体（全エンドポイントの登録、`/health`、404・405 とエラーの応答） |
| `src/context.ts` | リクエストの処理で共有する型と道具（設定の読み取り、本文・クエリの検証、利用者の特定） |
| `src/core/` | 実行環境に依らない処理（検索の照合 `text_match.ts`、トークン数 `tokens.ts`、分類 `classify.ts`、予算内の選択 `budget.ts`、入力の検証 `validate.ts`、認証・権限 `auth.ts`、定数 `constants.ts` ほか） |
| `src/db/` | DB の差し込み口（`sqlite.ts` = Node の `node:sqlite`、`d1.ts` = Cloudflare D1）と、起動時のマイグレーションの適用（`migrate.ts`） |
| `src/routes/` | エンドポイント（`store.ts`・`batch.ts`・`update.ts`・`memory.ts`・`search.ts`・`context.ts`、管理と書き出し・取り込みの `admin.ts`、プロジェクト・タグ・統計・todo の `projects.ts`、自動整理の一覧と監査の `auto_changes.ts`、記憶の使われ方の記録と集計の `usage.ts`） |
| `src/entry-node.ts` / `src/entry-worker.ts` | Docker 版・Cloudflare Workers 版の入口 |
| `migrations/*.sql` | スキーマ（両方の環境で同じ SQL を当てる。Docker 版は起動時に番号順に当て、`schema_migrations` 表に記録する） |
| `test/` | 単体テストと、Python 版だった頃の実装から作った正解データ（`fixtures/`） |
| `Dockerfile` | Node 24（`node:24-bookworm-slim`）の 2 段ビルド。1 段目で `src/` を 1 つのファイル（`node.mjs`）にまとめ、2 段目はそれと `migrations/` だけを持つ |
| `docker-compose.yml` / `docker-compose.test.yml` | 通常のサービス（`127.0.0.1:8100`）と、テスト用のサービス（8200 = 認証なし、8201 = 認証あり） |
| `docker-compose.coverage.yml` | カバレッジを測るときだけ `docker-compose.test.yml` に重ねる設定（ソースマップつきのバンドルで起動し、V8 のカバレッジの生データをボリュームに書く） |
| `package.json` / `tsconfig.json` | 依存（`hono`・`js-tiktoken`。開発用に `esbuild`・`typescript`・`wrangler`・カバレッジの集計の `c8`）とビルド・テストのコマンド、型検査の設定 |
| `wrangler.toml` | Cloudflare 版の設定（`database_id` は自分のアカウントの値に置き換える） |

```bash
# 単体テスト（型検査を含む。Docker の中で `npx tsc --noEmit && npm test` を流すので、ホストに node は要らない。リポジトリのルートで）
bash tests/test_service_unit.sh
bash tests/run_all_tests.sh --unit-only     # 同じものを、テスト全体の入口から

# Cloudflare 版のテスト（Docker の中で wrangler dev を起動し、ローカルの workerd + D1 に API テストと権限テストを向ける。アカウントは要らない）
bash tests/test_service_worker.sh
bash tests/run_all_tests.sh --worker-only   # 同じものを、テスト全体の入口から

# カバレッジ（HTTP ごしのテストと単体テストの合算。テスト全体を流し、最後にファイルごとの割合を出す。HTML レポートは無い）
bash tests/run_all_tests.sh --coverage

# 単体テストだけのカバレッジ（Node 標準の機能。速いが、エンドポイントの割合は低く出る）
bash tests/run_all_tests.sh --unit-only --coverage
```

合算は、テスト用のサービスと単体テストに V8 のカバレッジの生データを書かせ、`c8` でソースマップをたどって `src/` の行に戻す
（`tests/test_service_coverage.sh`）。**`c8 report` に `--include` を付けないこと**: `--exclude-after-remap` と一緒に使うと、
除外の判定にファイルの URL が渡ってすべての範囲が捨てられ、全ファイルが 100% と表示される（c8 12.0.0 で確認）。

**スキーマを変えるとき**: `migrations/` に新しい番号のファイル（`NNNN_名前.sql`）を足す。当てた後のファイルは書き換えない（当てた記録は名前で持つので、書き換えても当て直されない）。
本文・タグを書く処理を足すときは、検索用の列（`tokens`・`content_norm`・`tags_norm`）を必ず一緒に書く（`src/core/memory.ts` の `derivedColumns`）。

**SQL の書き方**: `src/routes/` は DB の差し込み口（`src/db/types.ts` の `Db`）だけを使う。Cloudflare D1 に無い機能（読んだ値を見て次の文を決める対話的な
トランザクションなど）は使えない。「読む → 条件付きでまとめて書く → ぶつかったらやり直す」の形で書く（`src/routes/store.ts` の `writeWithRetry`）。

Cloudflare 版は、認証を必ず有効にして動く（`ADMIN_API_KEY` は `wrangler secret put` で入れる）。デプロイ・データの移行・バックアップの手順は [docs/TEAM_SHARING.md](../docs/TEAM_SHARING.md)「6. Cloudflare で動かす」。

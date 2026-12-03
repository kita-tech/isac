# Memory Service を TypeScript に書き直し、Docker と Cloudflare のどちらでも動かす（設計）

状態: **案（レビュー前）**。2026-12-03 作成。

## 1. 何を決めるか

Memory Service（`memory-service/`。Python + FastAPI + SQLite、Docker）を TypeScript に書き直し、**1 つの実装**を次の 2 通りで動かせるようにする。

| 動かし方 | 中身 | 使う場面 |
|---|---|---|
| Docker（既定） | Node + SQLite のファイル | 手元だけで使う。自分のサーバーでチームに共有する |
| Cloudflare | Workers + D1 | サーバーを用意せずにチームで共有する |

HTTP の API は変えない。フック・スキル・`isac-curl`・スクリプトは HTTP で呼ぶだけなので、変更しない（調査で確認。§9）。

### なぜやるか

- チームで共有するにはリモートに置く必要がある。そのためだけにサーバーを用意して運用したくない。
- Cloudflare に載せるには Python のままでは無理（§2）。TypeScript なら載り、照合も今より速い。
- Python 版と TypeScript 版を両方持つと二重実装になる。Docker 版も TypeScript にすれば、実装は 1 つで済み、
  「Docker だけで手元で動く」形（CLAUDE.md の「外部サービスへの依存を増やさない」）も残る。

### やらないこと

- API の追加・変更（記憶の閲覧・ユーザー管理の Web 画面 `isac/web/` は別の設計）。
- 検索の順位の付け方の変更。今の `text_match.py` と同じ結果を返す。
- DB の種類の変更（SQLite のまま。D1 の中身も SQLite）。
- Memory Service への LLM の組み込み（禁止事項のまま）。

## 2. 検証で分かっていること

`spike/cloudflare/`（ブランチ `spike/cloudflare-workers`）で、`/store`・`/context` 相当を作って測った。数字と手順は
[spike/cloudflare/README.md](../spike/cloudflare/README.md)。この設計が前提にする事実だけを挙げる。

| # | 事実 | 確かめ方 |
|---|---|---|
| V1 | ✅ Python Workers には載らない（照合が TypeScript の約 10 倍遅い。`tiktoken` が使えない） | ローカルの Workers 実行環境で計測 |
| V2 | ✅ `text_match.py` の TypeScript への移植は、順位・スコア・一致した語が Python 版と一致する | 15 通り（候補 30 / 300 / 2,000 件 × クエリ 5 種） |
| V3 | ✅ `js-tiktoken` のトークン数は Python の `tiktoken`（cl100k_base）と一致する | 305 件 |
| V4 | ✅ 今の方式（候補を本文ごと全件読んで照合）は、Cloudflare の無料プランの CPU の上限（10 ms）を超える | 本番で計測。108 回中 16 回が失敗 |
| V5 | ✅ 「印だけ読む方式」（§5）は、今の方式と結果が完全に一致し、CPU の中央値が 2.5〜19 ms に下がる | ローカルで 32 通りが一致。本番で 108 回中 107 回成功 |
| V6 | ✅ 同じアプリ本体が、Cloudflare のローカル実行環境と Node + SQLite ファイルの両方で同じ応答を返す | 84 通り（順位・選ばれた記憶・本文が一致。スコアは 1e-9 以内） |
| V7 | ✅ `Math.log` の最後の桁は実行環境（V8 の版）で違うことがある | V6 の 84 通りのうち 48 通りで、スコアの最後の 1 桁が違った |
| V8 | ✅ 「まとめて実行（batch）の途中で条件を確かめ、満たさなければ全体を取り消す」書き方が、両方の環境で動く | ローカルの D1 と Node + SQLite で、成立・不成立の両方を実行 |
| V9 | ✅ Node 22 標準の `node:sqlite` で、SQLite のバックアップ（`backup()`・`VACUUM INTO`）が取れる | Docker の `node:22-bookworm` で実行 |
| V10 | ✅ Cloudflare 上の `/context` の往復は、日本から 105〜340 ms（何もしない応答は 47 ms） | 本番で計測。フックの打ち切り（5 秒）に収まる |

検証用の実装が**省いたもの**（＝この設計で初めて作る部分。⚠️ 未検証）: 認証・権限、`key` での上書き・置き換え・版の履歴、
`/batch`、`/search`、予算内の選択のうち切り詰め・要約への置き換え、マイグレーション、入力の検証とエラーの形。

## 3. 構成

```
memory-service/
├── src/
│   ├── app.ts            ルートの登録（全エンドポイント）
│   ├── routes/           エンドポイントごとの処理（store, context, search, memory, admin, ...）
│   ├── core/             実行環境に依らない処理（text_match, tokens, budget, validate, auth, time, ids）
│   ├── db/
│   │   ├── types.ts      DB の差し込み口（下の Db インターフェース）
│   │   ├── d1.ts         Cloudflare D1 用
│   │   └── sqlite.ts     Node 標準の SQLite（node:sqlite）用
│   ├── entry-worker.ts   Cloudflare 向けの入口
│   └── entry-node.ts     Docker 向けの入口（HTTP サーバー、起動時のマイグレーション）
├── migrations/           スキーマの SQL（0001_*.sql, 0002_*.sql, ...）。両方の環境が同じファイルを使う
├── test/                 単体テスト（node --test）と、Python 版から作った照合の正解データ
├── Dockerfile            Node 22
├── docker-compose.yml    今と同じコンテナ名・ポート・ボリューム
├── wrangler.toml         Cloudflare 向けの設定
└── package.json
```

### 3.1 DB の差し込み口

アプリ本体は次のインターフェースだけを使う。D1 でできることに合わせた、最小の形にする。

```ts
interface Statement { sql: string; params: unknown[] }

interface Db {
  /** 行を返す問い合わせ */
  all<T>(sql: string, params?: unknown[]): Promise<T[]>;
  /** 書き込み 1 文。変更した行数を返す */
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  /** 複数の文を 1 つのトランザクションで実行する。1 つでも失敗したら全部取り消す。各文の結果を返す */
  batch(statements: Statement[]): Promise<{ rows: unknown[]; changes: number }[]>;
}
```

- **対話的なトランザクション（読んだ値を見て次の文を決める）は差し込み口に入れない**。D1 に無いため。Node 側には有るが、
  有る方に合わせて書くと Cloudflare で動かないコードが紛れ込む。
- `boolean` は 1 / 0 に、`undefined` は `null` に直してから渡す（`node:sqlite` は `boolean` を受け取らない。✅ 検証で確認）。
- SQL の文字列は必ず一重引用符で書く。`node:sqlite` は二重引用符の文字列をエラーにする（✅ 確認。Python の `sqlite3` は通す）。
  ⚠️ `main.py` に二重引用符の文字列リテラルが残っていないかは、移植のときに 1 文ずつ確かめる。
- 1 文の bind は 100 個まで（D1 の制限）。同じ値を何度も使う文は、番号付きの `?N` で 1 回だけ渡す（✅ 検証で使った）。

### 3.2 使うライブラリ

| 用途 | 選ぶもの | 理由 |
|---|---|---|
| ルーティング | Hono | Workers と Node の両方で同じコードが動く。依存が小さい。⚠️ 検証では使っていない（素の `fetch` ハンドラで書いた） |
| トークン数 | `js-tiktoken` | ✅ Python 版と数が一致（V3） |
| Node の SQLite | `node:sqlite`（Node 標準） | ネイティブのビルドが要らない。✅ 検証で動作（V6・V9）。⚠️ Node 22 では実験的な扱い（警告が出る）。安定しなければ `better-sqlite3` に替える（差し込み口の中だけの変更） |
| 入力の検証 | 自前の小さな検証関数 | エラーの形を今の API（§7.1）に合わせる必要があり、検証ライブラリの既定の形は使えない。項目は 10 個ほどのモデルで、自前で足りる |
| ビルド | esbuild（Docker 版）、wrangler（Cloudflare 版） | ✅ 検証で使った |

## 4. トランザクションの組み直し

### 4.1 今の実装が頼っているもの

今の Python 版は「読んでから判断して書く」処理を 1 つの接続の中で行うが、**原子性を保証しているのは SQL のトランザクションではない**。
uvicorn が 1 ワーカーで、ハンドラが DB の処理の途中で `await` しないため、リクエストが 1 本ずつ順に処理されている（調査で確認）。
TypeScript 版は DB の呼び出しがすべて `await` になるので、**Docker 版でも**この暗黙の直列化は無くなる。D1 に合わせるためだけでなく、
両方の環境で同じ対策が要る。

### 4.2 基本の形: 読む → 条件付きでまとめて書く → ぶつかったらやり直す

1. 必要な行を読む（`all`）。
2. 読んだ値から、書く文をすべて組み立てる。
3. **「読んだときから変わっていないこと」を確かめる文**を先頭に入れて、`batch` で実行する。
4. 条件を満たさず取り消されたら、1 からやり直す（最大 3 回。それでも駄目なら 409）。

条件を確かめる文（✅ V8）:

```sql
-- 1 件も入らない表。CHECK に反する行を入れようとすると、batch 全体が取り消される
CREATE TABLE _guard (ok INTEGER NOT NULL CHECK (ok = 1));

-- 「id = ?1 の記憶の版が ?2 のまま」でなければ失敗させる
INSERT INTO _guard (ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM memories WHERE id = ?1 AND revision = ?2);
```

### 4.3 処理ごとの組み直し

| 処理 | 今 | TypeScript 版 |
|---|---|---|
| `key` での上書き（`/store`） | 同じ key の有効な記憶を読み、あれば UPDATE、なければ INSERT | 読む → あれば「版が読んだときのまま」を確かめてから、前の版の保存 + UPDATE。なければ INSERT（同時に同じ key が入ったら、今もある一意の部分インデックス `idx_memories_key` が弾く）。どちらもぶつかったらやり直す。**今は `/store` で競合すると 500 になる。やり直しで解消する（意図した変更）** |
| 置き換え（`supersedes`） | 対象を 1 件ずつ読んで権限を確かめ、廃止してから保存 | 対象をまとめて読む → 権限と有無を判定（結果は今と同じく応答に入れる）→ 廃止の UPDATE を保存より先に並べて batch（順序は今と同じ。部分インデックスにぶつからないため） |
| 版の履歴（`save_revision_tx`） | 読んだ版の番号で `INSERT OR REPLACE`、番号 + 1 で更新。同時に 2 つ来ると片方の履歴が黙って消える | 「版が読んだときのまま」の確認を付ける。履歴は `INSERT`（REPLACE しない）。**同時更新で履歴が消えなくなる（意図した変更）** |
| `PATCH /memory/{id}` | 行を読み、タグ・metadata を Python で合成して UPDATE | 読む → 合成 → 版の確認付きで batch。応答用の再読み込みは batch の後 |
| 廃止・復元（`/deprecate`） | 読んで権限を確かめて UPDATE。復元で key が重なると一意インデックスで 409 | 同じ。1 文なので確認の文は要らない（一意インデックスが守る） |
| `/batch`（最大 50 件） | 前の操作の書き込みを、後の操作が同じ接続で読める | §4.4 |
| `/import` | 1 件ずつ INSERT OR REPLACE。失敗した行は飛ばして続ける | 行ごとに検証してから、100 件ずつ batch。検証を通った行だけ入れる。**scope / type が一覧に無い行は入れずに数える（今は入ってしまい、その行を含む読み取りがすべて 500 になる。意図した変更）** |
| アクセス記録（`/context`・`GET /memory/{id}`） | 選んだ記憶の `access_count + 1` | 同じ（相対の加算なので競合しない）。id が多いときは 90 個ずつに分ける |
| 監査ログ（`log_audit`） | 本体のコミットの後に、別の接続で書く | 本体と同じ batch に入れる。**変更と監査ログが必ず一緒に残る（意図した変更）** |

### 4.4 `/batch`: 前の操作の結果を、後の操作が見る

今は、同じ `/batch` の中で「先に保存した記憶を、後の操作が上書き・廃止する」ことができる（同じ key の 2 回目の保存が上書きになる、など）。
D1 では書き込みを途中で読めないので、**アプリの中に「この batch でこれから書く内容」の一時的な写しを持つ**。

1. 全操作が触る記憶（指定された id、同じ key の有効な記憶）を、先にまとめて読む。
2. 操作を順に処理する。読むときは「DB から読んだ行」に「この batch の前の操作が書く予定の内容」を重ねたものを見る。
   検証・権限の判定・版の番号の計算は、この重ねた状態に対して行う。失敗したら、今と同じ `failed_index` 付きのエラーを返す（何も書かない）。
3. 全操作が通ったら、書く文を順に並べ、1 で読んだ行すべてについて「読んだときのまま」の確認を先頭に入れて、1 回の `batch` で実行する。

⚠️ 未検証。この設計で最も手の込んだ部分。既存のテスト（`TestBatch` 系。`failed_index` を見るものが 4 件）が合格の基準になる。
`supersedes` の件数に上限が無いので、1 回の `/batch` が D1 の制限（1 回の batch の文の数・大きさ）を超えないよう、
`supersedes` は 1 操作あたり 50 件までに制限する（**意図した変更**。今は無制限）。

## 5. 検索と注入（`/context`・`/search`）

### 5.1 印だけ読む方式

今は候補（各層最大 2,000 件、`/search` は最大 5,000 件）を本文ごと全件読み、アプリで照合している。これを次の形に変える（✅ V5）。

1. クエリから検索語を取り出す（`text_match` の `extract_terms`。最大 40 語）。
2. DB には、候補ごとに「どの語を含むか」の印だけを返させる。語ごとに 1 文字（`2` = タグに含む、`1` = 本文に含む、`0` = 含まない）を
   並べた文字列と、id・トークン数など順位付けに要る小さな列だけ。本文は返さない。

   ```sql
   SELECT id, tokens,
          (CASE WHEN instr(tags_norm, ?1) > 0 THEN '2' WHEN instr(content_norm, ?1) > 0 THEN '1' ELSE '0' END)
          || (CASE WHEN instr(tags_norm, ?2) > 0 THEN '2' ... END) || ... AS m
   FROM memories WHERE <層の条件> ORDER BY <層の並び> LIMIT ?
   ```

3. アプリで、印から「その語を含む記憶の数」・IDF・スコアを計算して順位を付ける（計算の順序は `rank_detailed` と同じ）。
4. 予算内に入る記憶を選び、**選ばれた記憶の本文だけ**を読む。

順位の付け方は変えない。結果は今の方式と完全に一致する（✅ 32 通り）。

### 5.2 足す列

| 列 | 中身 | 入れるとき |
|---|---|---|
| `tokens` | 本文のトークン数 | 保存・更新のとき（今は読むたびに候補の全件を数え直している。Workers では候補 400 件で 374 ms かかった） |
| `content_norm` | 本文を `normalize`（NFKC + 小文字化）したもの | 同上 |
| `tags_norm` | タグを空白でつないで `normalize` したもの | 同上 |

本文の約 2 倍の容量になる。既存の行は、Docker 版の起動時に埋める（§6）。

### 5.3 予算内の選択

`select_within_budget`（予算を超える記憶を、書き手の要約に置き換えるか、先頭から切り詰める）は今の規則のまま移す。
要約に置き換えるか切り詰めるかの判定には `summary`・`summary_source` が要り、切り詰めには本文が要る。
手順 2 で `summary_source` と要約のトークン数も一緒に返させ、手順 4 で読む本文を「選ばれた記憶 + 切り詰める記憶」にする。
⚠️ 未検証（検証用の実装は「収まらなければ飛ばす」だけの簡略版）。

### 5.4 スコアの最後の桁

`Math.log` の最後の桁が実行環境で違うことがある（✅ V7）。スコアが理論上は同じになる 2 つの記憶（一致した語の組が同じ）は、同じ環境の中では
同じ値になるので、順位（同点は層の並び順）は変わらない。応答に出すスコア（`debug` のときの `score`）は今も小数 4 桁に丸めている。
テストは、スコアを完全一致ではなく許容誤差で比べる。

## 6. スキーマとマイグレーション

### 6.1 今の方式

バージョンの表は無く、プロセスの起動のたびに `init_db()` が「表が無ければ作る」「列の追加を試して、既にあれば例外を無視する」を
実行している。Workers には「起動時」が無く、列の追加を例外で判定する書き方は SQL のファイルにできない。

### 6.2 TypeScript 版

- `migrations/NNNN_名前.sql` に、番号順の SQL を置く。両方の環境が同じファイルを使う。
  - **Cloudflare**: `wrangler d1 migrations apply`（D1 が適用済みの番号を覚える）。デプロイの手順に入れる。
  - **Docker**: 起動時に `entry-node.ts` が、`schema_migrations` 表に無い番号を順に適用する。
- `0001_baseline.sql` は、今の Python 版の最新のスキーマ（調査で洗い出した 7 表と全インデックス）を `IF NOT EXISTS` で作る。
- **Python 版が作った既存の DB（Docker 版だけの話）**: `schema_migrations` が無く `memories` がある DB は、起動時に 1 回だけ
  「足りない列を `PRAGMA table_info` で調べて足す」処理を通してから、`0001` を適用済みと記録する（古い版の Python で止まっていた DB でも開けるように）。
  v1 スキーマ（`project_id` 列の頃）からの移行は移さない。該当する DB は、先に今の Python 版で 1 回起動してもらう。
- `0002` で `tokens`・`content_norm`・`tags_norm`・`_guard` 表・`service_state` 表（§8）を足す。
- **既存の行の埋め直し（Docker 版）**: 起動時に `content_norm IS NULL` の行を 200 件ずつ埋める。数千件なら数秒。
- 起動時に実行していたデータの修正（未完了の todo の期限を外す、決定・知見の期限を外す）は、Python 版で適用済みのはずの 1 回限りの修正なので、
  既存の DB を開く処理の中で 1 回だけ実行する。

### 6.3 Python 版に戻せること

足す列・表はすべて追加だけなので、TypeScript 版が触った DB を Python 版でそのまま開ける（Python 版は列を名前で読む）。
Python 版で書いた行は `content_norm` が空か古くなるので、TypeScript 版に戻したときに全行を埋め直すコマンドを用意する。

## 7. API の互換

合格の基準は、既存の API テスト（`tests/test_memory_service.py`、303 件）が TypeScript 版に対してそのまま通ること。
テストが見ていない細部は、次の方針で決める。

### 7.1 エラーの形

今の API は `detail` に 5 通りの形を返している。クライアント（テスト、`tests/test_todo.sh`、フック）が見ているので、同じ形を返す。

| 形 | 例 | TypeScript 版 |
|---|---|---|
| 入力の検証エラー（422） | `{"detail": [{"type": "missing", "loc": ["body", "content"], "msg": "...", "input": ...}]}` | `detail` を配列で返し、各要素に `type`・`loc`・`msg` を入れる。`type` と `loc` は今と同じ値にする。**`msg` の文面・`input`・`ctx`・`url` は合わせない**（pydantic が作る文面で、テストも見ていない） |
| 文字列の `detail` | `{"detail": "Memory not found"}` | 文面を今と同じにする（テストとスキルが見ている） |
| オブジェクトの `detail` | 本文が長すぎる（`current_length`・`max_length`・`hint`）、PATCH の `ignored_fields` | 同じキーで返す |
| `/batch` の包み | `{"detail": {"failed_index", "op", "error"}}` | 同じ。ただし入れ子の項目の検証エラーは、今と同じく `failed_index` なしの検証エラーの形で返す |
| 想定外の例外（500） | 本文が素のテキスト `Internal Server Error` | JSON で `{"detail": "Internal Server Error"}` を返す（**意図した変更**。JSON を期待するクライアントが壊れないように） |

存在しない経路は 404 `{"detail": "Not Found"}`、メソッド違いは 405 `{"detail": "Method Not Allowed"}`（今と同じ）。

### 7.2 Python と JavaScript で違いが出る所

| 項目 | 今（Python） | TypeScript 版 |
|---|---|---|
| 文字数の数え方 | コードポイント単位（本文の上限 65,536、要約の 100 文字、`max_length`） | コードポイント単位で数える（`Array.from(s).length`）。JavaScript の `length` は絵文字などを 2 と数えるので使わない |
| 時刻の文字列 | `datetime.utcnow().isoformat()`。タイムゾーンなしの UTC で、マイクロ秒まで。**マイクロ秒が 0 のときは小数部ごと省かれる** | タイムゾーンなしの UTC、小数 6 桁で常に出す（`2026-12-03T04:05:06.123000`）。DB の中の時刻は文字列として比べているので、形を揃える必要がある。小数部を省く癖は移さない（比較の結果はほぼ変わらない） |
| 丸め | `round()` は偶数丸め（`score` の 4 桁、`avg_importance` の 2 桁など） | 偶数丸めの関数を用意して使う |
| 空白の除去 | `str.strip()` は `\x1c`〜`\x1f` も空白とみなす | 同じ文字を除く関数を用意する |
| 型のゆるい受け取り | pydantic は `"0.5"` を数値に、`"true"`・`"1"`・`"yes"`・`"on"` を真偽値に変換する。知らない項目は無視する | 同じ変換を検証関数に入れる |
| `null` と「項目なし」の区別 | PATCH の `review_flag: null` は「印を外す」、項目なしは「変えない」 | JSON をそのまま見て区別する |
| タグの重複除去の順（PATCH） | `list(set(...))` で、プロセスごとに順序が変わる。その先頭 10 個を残す | 元の順を保って重複を除く（**意図した変更**。今は残る 10 個が毎回変わりうる） |
| DB の中の JSON | `json.dumps`（日本語が `\uXXXX`、区切りに空白） | `JSON.stringify`（日本語がそのまま、空白なし）。読むときは両方読める。`json_extract` の結果も変わらない |
| id | `uuid4` の先頭 8 桁（16 進）。重複しても再試行しない | 同じ形。主キーの重複で失敗したら、id を作り直してやり直す（§4.2 のやり直しに含める） |
| 正規表現 | カテゴリの自動推定で後読み（`(?<![a-z0-9])`）を使う | JavaScript も後読みに対応している。⚠️ 移植後に、Python 版の出力と突き合わせる（§10.2） |
| 自動のドキュメント | `/docs`・`/redoc`・`/openapi.json` | 出さない（**意図した変更**。使っているクライアントは無い。API の説明は `docs/MEMORY_SERVICE.md`） |
| 末尾のスラッシュ | 307 で転送 | 同じにする |

### 7.3 bind が 100 個を超えうる所

| 所 | 今 | TypeScript 版 |
|---|---|---|
| 読める記憶の絞り込み（`/search`・`/tags`・`/auto-changes/summary`） | 所属するプロジェクトの id を `IN (?, ?, ...)` に並べる。約 90 個以上のプロジェクトに所属すると超える | `scope_id IN (SELECT project_id FROM project_members WHERE user_id = ?)` に書き換える（bind は 1 個） |
| `/context` のアクセス記録 | 選ばれた記憶の id を並べる。`max_tokens` に上限が無く、超えうる | 90 個ずつに分ける。`max_tokens` は 1〜100,000 に制限する（**意図した変更**） |

## 8. プロセスの中に持っている状態

Workers は、リクエストをまたいでメモリの中身が残る保証が無い。今メモリに持っているものを、次のように扱う。

| 今メモリにあるもの | 用途 | TypeScript 版 |
|---|---|---|
| `rate_limit_store` | `/store`・`/batch` の回数制限（既定 60 秒に 100 回） | **Docker 版**: 今と同じくメモリで数える（1 プロセスなので成り立つ）。**Cloudflare 版**: アプリでは数えない。Cloudflare 側の制限（無料プランの 1 日 10 万リクエスト、必要なら Rate Limiting ルール）に任せる。差し込み口（`RateLimiter`）を分け、Cloudflare 版は「常に通す」実装を入れる |
| `_last_aged_check` | 「要確認」の印付けを 1 時間に 1 回、`/context` のついでに実行 | `service_state` 表（`key`・`value`・`updated_at`）に最後の実行時刻を持つ。`/context` で読み（1 行）、1 時間たっていたら実行して更新する |
| `_candidate_pressure` | 候補が上限に近づいたことを `/health` で知らせる（セッション開始フックが読む） | `service_state` 表に書く（上限の 8 割を超えたときだけなので、書き込みはまれ）。`/health` で読む |
| `_candidate_logged_at` | 上の警告ログを 1 時間に 1 回に抑える | `service_state` の更新時刻で判定する |
| `_START_TIME` | `/health` の `uptime_seconds` | Docker 版は今と同じ。Cloudflare 版は 0 を返す（意味を持たない） |
| トークナイザ | 起動時に読み込む | モジュールの読み込み時に 1 回（Workers でも同じ isolate の中では使い回される） |

読み取りの経路での書き込み（今もある）:

- **`users.last_accessed_at`**: ユーザーのキーでの呼び出しのたびに更新している。D1 の書き込みの枠（無料は 1 日 10 万行）を食うので、
  前の更新から 1 時間以上たっているときだけ更新する（**意図した変更**。用途は「最後に使った日」の表示で、1 時間の粗さで足りる）。
- **`access_count`**: `/context` のたびに、選んだ記憶（7〜16 件）を更新する。今のまま残す（1 日 6,000〜14,000 回の `/context` まで無料の枠に収まる）。

## 9. 周りへの影響

調査の結果、フック・スキル・`bin/isac`・`scripts/` は **HTTP だけ**で Memory Service を使っている。Python の実装やコンテナの中身に依存しているのは次の所。

| 所 | 今 | 変更 |
|---|---|---|
| バックアップ（`.claude/hooks/memory-backup.py`） | `docker exec isac-memory python3 -c "sqlite3 ... backup()"` でコンテナの中の Python を使う | コンテナの中の Node で同じことをする（`node:sqlite` の `backup()`。✅ V9）。コンテナ名・パス・出力先は変えない。URL が localhost でないとき（Cloudflare 版・リモートのサーバー）は、今と同じく対象外 |
| 戻し方（`memory-service/README.md`） | `python:3.11-slim` のイメージでファイルをコピー | Node のイメージに替える（コピーするだけなので、どのイメージでもよい） |
| ヘルスチェック（compose 2 本） | `python -c urllib...` | `node -e "fetch(...)"`（✅ Node 22 に `fetch` がある） |
| `tests/test_cli.sh` 19.7 | ヘルスチェックが `"CMD","python"` であることを検査 | `"CMD","node"` に直す |
| `tests/test_text_match.py`（23 件）・`tests/test_migrations.py`（9 件） | `memory-service/*.py` を直接 import | TypeScript の単体テストに移す（§10.2） |
| `tests/test_auto_summary_worker.py` | `main.py` のソースから `MemoryCategory` を正規表現で取り出し、ワーカーの `CATEGORIES` と比べる | `src/core/categories.ts` から取り出すように直す |
| `tests/test_memory_backup.py`（9 件） | `docker exec <c> python3 -c ...` を真似るスタブ | `node` を真似るスタブに直す |
| `--coverage`（`.coveragerc`） | ホストで import したモジュールだけを測る（コンテナの中の `main.py` は測っていない） | Node 標準のカバレッジ（`node --test --experimental-test-coverage`）で単体テストを測る形に替える。⚠️ 未検証 |
| `bin/isac` の表示 | 上限の案内に `memory-service/main.py SEARCH_MAX_CANDIDATES` と書いている | ファイル名を直す |
| `scripts/setup.sh` | `memory-service/` を丸ごとコピーして `docker compose up -d --build` | そのまま動く（Dockerfile が Node になるだけ） |

コンテナ名（`isac-memory`）、ポート（`127.0.0.1:8100`）、ボリューム（`isac-memory-data`）、DB のパス（`/data/memory.db`）、
環境変数（`REQUIRE_AUTH`・`ADMIN_API_KEY`・`DATABASE_PATH`・`CORS_ORIGINS`・`RATE_LIMIT_*`・`CANDIDATE_WARN_RATIO`）は変えない。
既存のボリュームの `memory.db` を、そのまま開く。

## 10. テスト

### 10.1 API テスト（合格の基準）

- `tests/test_memory_service.py`（303 件）は HTTP 越しなので、そのまま TypeScript 版に向ける。
- **2 つの実行環境の両方**で流す。
  - Docker 版: 今と同じ `docker-compose.test.yml`（ポート 8200）。
  - Cloudflare 版: Cloudflare のローカル実行環境（`wrangler dev`。Docker の中で動かす。アカウントは要らない。✅ 検証で使った）を別のポートで起動し、
    同じテストを流す。⚠️ テストの URL が `test_memory_service.py` と `test_eval_context.py` に直書き（8200）なので、環境変数で替えられるようにする。
- `tests/test_permission.py`（11 件。認証ありの権限）は、今はテストの実行に含まれていない（テスト用の compose が `REQUIRE_AUTH=false` のため）。
  Cloudflare 版は認証が必須（§11）なので、**認証ありの構成でも起動して、これを実行に加える**。

### 10.2 単体テストと、Python 版との突き合わせ

- `text_match`・マイグレーション・検証関数・丸めなどは、Node 標準のテスト（`node --test`）で書く。
  ホストに Node は要らない（Docker の中で実行する。今も Workflow のテストは Node が無ければ飛ばす作り）。
- **Python 版を消す前に、正解データを作る**。Python 版の関数（`extract_terms`・`rank_detailed`・`auto_detect_category`・`auto_extract_tags`・
  `create_summary`・`sanitize_control_chars`・`count_tokens`）に、リポジトリのドキュメントから作った入力と境界の入力を通し、
  出力を JSON にして `test/fixtures/` に置く。TypeScript の単体テストは、この正解と一致することを確かめる。
  Python 版を消した後も、移植の正しさを確かめ続けられる。

### 10.3 競合のテスト（新しく書く）

今は起きない競合（§4.1）が起きるようになるので、同じ key への同時の `/store`、同じ記憶への同時の `PATCH` を並行に投げ、
「有効な記憶が 1 件だけ」「版の番号に抜けが無い」「履歴が消えていない」を確かめるテストを足す。

## 11. Cloudflare 版に固有のこと

- **認証を必須にする**。認証なしの既定（`REQUIRE_AUTH=false`）は、キーなしの呼び出しをすべて管理者として扱う。インターネットに出る
  Cloudflare 版では、`REQUIRE_AUTH` が `true` でなければ、すべてのリクエストに 503 と設定の誤りを返す（起動を拒む代わり）。
  `ADMIN_API_KEY` は `wrangler secret` で渡す。
- **管理者キーの比較**を、時間が一定の比較に替える（今は `==`。両方の環境で）。
- **バックアップ**: D1 の Time Travel（無料は 7 日前まで戻せる）に任せる。それより長く残すなら `wrangler d1 export` を定期的に実行する。⚠️ 未検証。
- **Docker 版から Cloudflare 版へのデータの移行**: `/export` → `/import` は、廃止の状態・key・版・出どころなどの列を落とす（調査で確認）ので、
  丸ごとの移行には使えない。SQLite のダンプを `wrangler d1 execute --file` で入れる手順を用意する。⚠️ 未検証。
- **無料プランの枠**（✅ 検証の実測から）:

  | 枠 | 効き方 |
  |---|---|
  | CPU 10 ms / リクエスト | `/context` は候補 1,200 件までなら中央値 10.5 ms 以下。3,000 件・長いプロンプトで 19 ms |
  | D1 の読み取り 500 万行 / 日 | `/context` 1 回で候補の約 2 倍。候補 1,200 件で 1 日約 2,000 回、3,000 件で約 590 回 |
  | D1 の書き込み 10 万行 / 日 | 記憶 1 件の保存で約 3 行、`/context` 1 回で 7〜16 行 |

  超えるようになったら有料プラン（月 5 ドル）にする。⚠️ 認証・権限・本物の予算内の選択を載せたときの CPU は測っていない。
  移植の途中（§12 の段階 2 の終わり）で、本番にデプロイして測り直す。
- **使う側の設定**は今のまま（`MEMORY_SERVICE_URL` と API キー。`isac-curl` が `X-API-Key` を付ける）。

## 12. 進め方

Python 版は、最後の段階まで消さない。各段階は別の PR にする。

| 段階 | やること | 終わりの条件 |
|---|---|---|
| 0 | Python 版から正解データを作る（§10.2）。テストの URL を環境変数で替えられるようにする。認証ありのテストを実行に加える | 今の Python 版で全テストが通る |
| 1 | 土台: 差し込み口（2 種）、マイグレーション、認証・権限、入力の検証とエラーの形、`/health`・`/store`・`GET /memory/{id}`・`/search`・`/context`。`memory-service/` の中に TypeScript のソースと `Dockerfile.ts`・`docker-compose.test-ts.yml` を足す（Python 版の Dockerfile はそのまま） | 対象のエンドポイントの API テストが、Docker 版と Cloudflare のローカル環境の両方で通る。単体テストが正解データと一致する |
| 2 | 残りの書き込み: `key` の上書き・置き換え・版の履歴、`PATCH`、廃止・復元、`/batch`、フィードバック、競合のテスト | 303 件すべてが両方の環境で通る。競合のテストが通る。**本番の Cloudflare にデプロイして CPU 時間を測り直す** |
| 3 | 残りの読み取りと管理: 自動整理の一覧・監査、ユーザー・チーム・メンバー、統計、タグ、todo、プロジェクト、取り込み・書き出し、掃除 | 全テスト（シェルのテストを含む `bash tests/run_all_tests.sh`）が TypeScript 版で通る |
| 4 | 切り替え: Dockerfile を Node に替え、Python のソース・`requirements.txt`・Python 版に依存するテストを消す。バックアップ・ヘルスチェック・ドキュメントを直す。既存の DB を開く処理を、実際の `memory.db` のコピーで確かめる | 全テストが通る。手元の実データのコピーで、切り替えの前後の `/context`・`/search` の応答が一致する |
| 5 | Cloudflare 版の手順書（`docs/TEAM_SHARING.md` に追記）: デプロイ、認証、データの移行、バックアップ | 手順どおりに、空の状態からデプロイして使える |

切り替え（段階 4）の後に問題が出たら、Dockerfile を Python 版に戻す（§6.3。DB はそのまま開ける）。

### 直すドキュメント

`CLAUDE.md`（技術スタック、ディレクトリ構成、コーディング規約に TypeScript を追加、カバレッジ）、`README.md`、
`docs/MEMORY_SERVICE.md`（構成図、技術スタック、スキーマ、デプロイ、バックアップと戻し方、トラブルシューティング、FAQ）、
`docs/TEAM_SHARING.md`、`memory-service/README.md`、`tests/README.md`、`docs/DESIGN_memory_api_v2.md`（トランザクションの記述）、
`.claude/skills/isac-save-memory/SKILL.md`（起動コマンドは変わらないので確認だけ）。

## 13. 意図して変える挙動（まとめ）

API の形は変えないが、次の挙動は今と変わる。どれも今の不具合か、Cloudflare で動かすための制限。

1. 同じ key への同時の `/store` が、500 ではなくやり直しで成功する（§4.3）。
2. 同時の更新で、版の履歴が黙って消えなくなる（§4.3）。
3. 変更と監査ログが、必ず一緒に残る（§4.3）。
4. `/import` が、scope / type が一覧に無い行を入れない（§4.3）。
5. `supersedes` は 1 操作あたり 50 件まで（§4.4）。`max_tokens` は 1〜100,000（§7.3）。
6. 想定外の例外の 500 が JSON になる（§7.1）。
7. PATCH でタグの重複を除くとき、元の順を保つ（§7.2）。
8. `/docs`・`/redoc`・`/openapi.json` が無くなる（§7.2）。
9. `users.last_accessed_at` の更新が、1 時間に 1 回になる（§8）。
10. Cloudflare 版は、回数制限をアプリで行わない。`uptime_seconds` は 0（§8）。認証なしでは動かない（§11）。
11. SQLite を WAL モードで開く（Docker 版。今は既定のロールバックジャーナル）。

## 14. 残る危険と、決めていないこと

| # | 内容 | 扱い |
|---|---|---|
| R1 | `/batch` の「一時的な写し」（§4.4）が、今の挙動を再現しきれない | 段階 2 で、既存のテストに加えて「前の操作の結果を後の操作が使う」組み合わせのテストを足す。再現できない組み合わせが出たら、その組み合わせを 422 で断る（何が断られるかを明記する） |
| R2 | pydantic の検証の細部（型の変換、エラーの `type` の値）を合わせきれない | 正解データ（§10.2）に、検証エラーになる入力も入れる。テストが見ていない差は、見つけ次第この表に追記して、合わせるか決める |
| R3 | `node:sqlite` が実験的な扱いのまま変わる | 差し込み口の中だけの変更で `better-sqlite3` に替えられる |
| R4 | 認証・権限・本物の予算内の選択を載せると、Cloudflare の CPU が無料の枠を超える | 段階 2 の終わりに本番で測る。超えたら有料プランを前提にする（Docker 版には影響しない） |
| R5 | TypeScript が加わり、保守に要る知識が増える（Python・Bash・TypeScript） | フックの Python は残る。Memory Service の本体だけが TypeScript になる。CLAUDE.md のコーディング規約に TypeScript の節を足す |
| R6 | 書き直しの量（`main.py` 約 3,000 行、34 エンドポイント）に対して、得るものが見合うか | 得るもの: サーバーなしでのチーム共有、照合の高速化（今の Python の 10 分の 1 以下）、競合の不具合の解消。見合わないと判断するなら、Python 版のまま VPS に置く（月 4〜6 ドル程度）のが代わりの案 |

**人が決めること**（この設計の推奨は括弧の中）:

- D1: この書き直しを進めるか、Python 版のまま VPS に置くか（進める）。
- D2: §13 の「意図して変える挙動」を受け入れるか（受け入れる）。
- D3: `/docs`（自動の API ドキュメント）を無くしてよいか（よい）。
- D4: Cloudflare 版で回数制限をアプリから外してよいか（よい）。

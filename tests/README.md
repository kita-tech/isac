# ISAC テスト

ISAC の自動テストスイートです。

## 前提条件

- Docker が起動していること（テスト用コンテナはポート 8200 と 8201 で自動起動されます。TypeScript 版のテストは 8300 も使います）
- `jq` がインストールされていること
- （APIテストのみ）`pytest` と `requests` がインストールされていること

```bash
# jq インストール（未インストールの場合）
brew install jq  # macOS
apt-get install jq  # Ubuntu/Debian

# Python依存関係（APIテスト用）
pip install -r tests/requirements.txt
```

> **注意**: テスト用 Memory Service はポート **8200** で起動します。
> 通常運用（ポート 8100）とは分離されているため、テスト中も通常サービスに影響しません。
> 認証あり（`REQUIRE_AUTH=true`）のサービスもポート **8201** で起動します（権限テストが使う）。

> **別の URL のサービスに向ける**: pytest のテストは、環境変数 `ISAC_TEST_URL` で向き先を変えられます
> （例: `ISAC_TEST_URL=http://localhost:8300 pytest tests/test_memory_service.py`）。
> Memory Service の TypeScript 版（[設計](../docs/DESIGN_memory_service_ts.md)）に、同じテストを当てるために使います。

> **手動起動時の注意**: `docker-compose.test.yml` のサービス名は `memory-test`（本番は `memory`）です。
> 手動でテスト用コンテナを起動する場合は、必ず `-p` フラグでプロジェクト名を指定してください。
> `-p` を省略すると、同じディレクトリ内の本番コンテナと干渉する可能性があります。
>
> ```bash
> # 推奨: -p でプロジェクト名を分離
> docker compose -p isac-memory-test -f docker-compose.test.yml up -d --build
>
> # 停止時も同じプロジェクト名を指定
> docker compose -p isac-memory-test -f docker-compose.test.yml down -v
> ```

## テスト実行

### クイックテスト（推奨）

pytest不要。Hookと統合テストのみ実行。

```bash
bash tests/run_all_tests.sh --quick
```

### フルテスト

全テスト（API + Hook + 統合）を実行。

```bash
bash tests/run_all_tests.sh
```

### 個別テスト

```bash
# Hookテストのみ
bash tests/test_hooks.sh

# 統合テストのみ
bash tests/test_integration.sh

# Todoテストのみ
bash tests/test_todo.sh

# APIテストのみ（pytest必要）
pytest tests/test_memory_service.py -v

# 検索の照合（text_match.py）の単体テストのみ（Memory Service の起動は不要）
pytest tests/test_text_match.py -v
```

## テスト内容

### Hookテスト (`test_hooks.sh`)

| テスト項目 | 内容 |
|-----------|------|
| resolve-project.sh | ローカル設定読み込み、Team ID取得、デフォルト動作、Typo検出 |
| sensitive-filter.sh | APIキー検出、パスワード検出、AWS認証情報、DB URL、安全なテキスト |
| on-prompt.sh | コンテキスト出力、警告表示 |
| post-edit.sh | メモリ記録、機密ファイルスキップ、エラーハンドリング |
| isac CLI | help, version, status, projects, init |

### CLIテスト (`test_cli.sh`)

`isac install` / `update` / `init` は `~/.isac` や `~/.claude`（CLAUDE.md・settings.json・statusline）、`~/.claude.json`（MCP 登録）に書き込む。
そのため **CLI テストは全体を一時 HOME で実行する**（冒頭で `HOME` を `mktemp -d` に差し替え、そこに `isac install` してから各テストを流す）。
テストしているブランチの内容が自分の環境に配られることはない。最後のテスト20で、実 HOME の配布物が変更されていないことを確かめる。

- テストに `$HOME` を使う処理を足すときは、一時 HOME を前提に書くこと（実 HOME が必要なら `REAL_HOME` を使い、書き込まない）
- 一時 HOME には `~/.gitconfig` が無いため、git の作者情報は `GIT_AUTHOR_*` / `GIT_COMMITTER_*` で与えている

### 統合テスト (`test_integration.sh`)

| シナリオ | 内容 |
|---------|------|
| プロジェクトセットアップ | .isac.yaml によるプロジェクト解決 |
| 決定事項の記録 | 保存とコンテキストへの反映 |
| 作業履歴の記録 | work タイプの保存 |
| コンテキスト取得 | Hook経由でのメモリ取得 |
| 検索機能 | キーワード検索、タイプフィルタ |
| プロジェクト一覧 | 一覧取得、Typo検出 |
| エクスポート/インポート | データのバックアップと復元 |
| 統計情報 | プロジェクト統計の取得 |

### Todoテスト (`test_todo.sh`)

| テスト項目 | 内容 |
|-----------|------|
| Todo追加 | `type: todo` での記憶保存 |
| Todo一覧取得 | `/my/todos` APIの動作確認 |
| Todo完了 | `metadata.status` の更新 |
| 別ユーザー分離 | オーナー別のフィルタリング |
| 特殊文字 | 日本語、改行、特殊文字の保存・取得 |
| エッジケース | 空文字、重複登録、存在しないID |

### APIテスト (`test_memory_service.py`)

| クラス | 内容 |
|-------|------|
| TestHealthCheck | ヘルスチェックエンドポイント |
| TestMemoryStore | メモリ保存（各スコープ、バリデーション） |
| TestContext | コンテキスト取得 |
| TestProjects | プロジェクト一覧、Typo提案 |
| TestSearch | 検索、フィルタ |
| TestStats | 統計情報 |
| TestExport | エクスポート |
| TestMemoryOperations | 個別メモリの取得・削除 |
| TestImport | インポート |
| TestTodoExpiry | todo の有効期限（未完了は期限なし、完了で30日、未完了に戻すと外れる、明示した期限は保つ） |
| TestProvenance | 出どころ（`source` / `session_id` / `source_ref`）の保存と検証、検索の条件、暫定の記憶を `/context` に入れない（自分のセッションは例外）、変更不可の項目 |
| TestRevisions | 上書きで以前の版が残ること、版の番号、失敗した更新で版が増えないこと、削除で履歴も消えること |
| TestUpsertByKey | key での保存（同じ key は同じ記憶を上書き、再試行で重複しない、スコープごとの key、タイプ違いは 409、廃止済みは生き返らせない、自分自身を supersedes すると置き換え） |
| TestBatch | まとめて保存・廃止（1つのトランザクション、失敗したら全部取り消し、失敗した番号、上限50件、不正な操作） |
| TestContextPost | POST /context（GET と同じ結果、長いクエリ、不正な本文）、`debug` でのスコアと一致した語 |
| TestContextMyTodos | 自分の未完了で一致する todo だけが入る、一致が無ければ入れない、`owner` なしでは入れない、予算の10% |
| TestContextBudget / TestContextBudgetSummary | 予算を超える記憶で層を打ち切らない、書き手の要約への置き換え、先頭からの切り詰め、要約の出どころ（writer / auto） |
| TestReviewFlag | 決定・知見に期限が付かない、フィードバックで要確認の印（廃止はしない）、useful は印なし、検証、PATCH での付け外し、`/context` での返却 |
| TestAutoChangesSummary | `X-ISAC-Actor` ごとの自動操作の件数（保存・上書き・置き換え・まとめて保存・印付け・廃止）、不正な値 |
| TestSearchNoFallback | `/search?fallback=false` は一致が無ければ空を返す |
| TestAutoChangesAudit | 自動の変更の一覧（種類・関係する記憶）、抜き取り（置き換え・印付け・全体共有への保存だけ・中身つき・監査済みは除く）、全体共有への保存は global_stored として分けて数える、監査の記録と集計、不正な change_id、要確認の絞り込み |
| TestPatchMetadataIgnored | PATCH の metadata で更新できないキー（owner・未知のキー）を ignored_fields で知らせる、全部反映できなければ 400 で版も増えない、todo の status の検証 |
| TestContextExcludesEditLogs | 編集の自動記録（source あり・なし）を /context の最近の作業に入れない、include_edit_logs で含める、検索では引ける、ほかの action の work は入れる |
| TestJapaneseSearch | 日本語のクエリでの検索（2文字の語、空白の無い文、重要度の低い一致の見落とし防止、一致なしのフォールバック）と、合成した評価用データでの上位3件の的中 |

### 権限テスト (`test_permission.py`)

認証あり（`REQUIRE_AUTH=true`）のサービス（ポート 8201）に向けて、認証なしの拒否、他人の記憶の廃止・置き換えの拒否、プロジェクトのメンバーでない利用者の拒否などを確かめる。`run_all_tests.sh` が `ISAC_TEST_URL` を 8201 に向けて実行する
（単独で実行するときは `ISAC_TEST_URL=http://localhost:8201 pytest tests/test_permission.py -v`）。

### 正解データのテスト (`test_golden_fixtures.py`)

`memory-service/test/fixtures/golden.json`（Python 版の関数の出力を書き出したもの。TypeScript 版が同じ結果を返すことを確かめるのに使う）が、今の Python 版の出力と一致することを確かめる。Python 版の挙動を変えて食い違ったら、テストの冒頭の手順で作り直してコミットする。
対象: 正規化・検索語の取り出し・順位とスコア・トークン数・カテゴリとタグの推定・要約・制御文字の除去・切り詰め・予算内の選択・入力の検証（通る／断る と、エラーの種類と場所）・Python に固有の挙動（空白の除去、丸め、日時の形式）。
入力（`inputs.json`）は `scripts/make-golden-fixtures.py inputs` で作ったものを固定して使う。テスト用のコンテナの中で動かす（動いていなければ飛ばす）。

### TypeScript 版のテスト (`test_ts_service.sh` → `memory-service/test/*.test.ts`・`test_ts_parity.py`)

Memory Service を TypeScript に書き直している間（[設計](../docs/DESIGN_memory_service_ts.md)）、Python 版のテストと並べて流す。
`run_all_tests.sh` の「1c」（API テストと一緒に流れる。これだけ流すなら `--ts-only`）。ホストに node は要らない（Docker の中で動かす）。

| 項目 | 内容 |
|------|------|
| 単体テスト（`memory-service/test/golden.test.ts`） | 純粋な関数の出力が、Python 版から作った正解データ（`golden.json`）と一致する |
| 単体テスト（`memory-service/test/app.test.ts`） | メモリ上の SQLite でアプリを動かす。認証（キーなし・誤ったキー・Bearer）、権限（メンバーでないプロジェクト・viewer・チーム・他人の記憶）、todo の owner の補完、同じ key への同時の保存、やり直しの上限で 409、DB の差し込み口のエラーの種類と取り消し、Python 版の DB へのマイグレーション、回数制限 |
| 単体テスト（`memory-service/test/tokens.test.ts`） | トークン数の計算（区切りの無い長い本文が Python 版と同じ数で、実用的な時間で数えられる） |
| 単体テスト（`memory-service/test/admin.test.ts`） | 管理と取り込み。API キーは DB にハッシュだけを置く・再発行で古いキーが使えなくなる、外部キーを確かめない（Python 版と同じ）、形の合わない取り込みを飛ばす・取り込んだ記憶が検索に当たる、自動の変更の無作為の抜き取りと監査、期限切れの掃除 |
| 単体テスト（`memory-service/test/write.test.ts`） | 書き込みの操作。同時の PATCH・`/batch` と `/store` の競合で版と履歴が欠けない、`/batch` は失敗したら何も書かない、同じ `/batch` の中で前の操作の結果を後の操作が使う、他人の記憶への操作の拒否、本文・タグを変えたときの検索用の列 |
| 突き合わせ（`test_ts_parity.py`） | Python 版（8200）と TypeScript 版（8300）に同じ記憶を入れ、保存・取得・検索・注入・不正な入力への応答が同じことを確かめる。PATCH・廃止と復元・`/batch`・フィードバック・版の履歴・削除は、一連の操作（約 90 回の要求）を両方に行って応答を比べる。同時の書き込み（TypeScript 版だけ）で版と履歴が欠けないことも見る。管理・一覧・統計・書き出しと取り込み・自動整理の監査・監査ログの中身も、一連の操作（約 130 回の要求）で比べる。id・時刻のように実行ごとに変わる値は比べない。どちらかが動いていなければ飛ばす。別の向き先（Cloudflare のローカル環境など）には `ISAC_PARITY_TS_URL` で向ける |

TypeScript 版のテスト用サービスは `memory-service/docker-compose.test-ts.yml`（プロジェクト名 `isac-memory-test-ts`。認証なし 8300・認証あり 8301）。
`tests/test_ts_service.sh` は、Python 版のために書かれた既存のテスト（API・権限・フック・統合・todo）も TypeScript 版に向けて流す（`ISAC_TEST_URL`・`MEMORY_SERVICE_URL` で向き先を替える）。

### 起動時のデータ移行の単体テスト (`test_migrations.py`)

`memory-service/migrations.py` を sqlite3 のメモリ上の DB で確かめる（未完了の todo の期限、決定・知見の期限、1年たった記憶への印付け）（Memory Service の起動は不要。`--api-only` でも一緒に流れる）。

### 自動要約のワーカーのテスト (`test_auto_summary_worker.py`)

`.claude/hooks/auto-summary-worker.py` を読み込んで確かめる（`--api-only` でも一緒に流れる）。
単体テストは Memory Service も claude も不要（会話の記録の読み取り、間引き、claude -p のフックを止める引数、返事の検証、保存の組み立て、
機密のマスキング、ロックと同時実行の上限、失敗時に処理位置を進めないこと）。結合テストは claude をスタブに差し替え、
テスト用の Memory Service に保存・上書き・確定・拾い直しされることを確かめる（サービスに繋がらなければ飛ばす）。
書くときの突き合わせ（引用の実在の確認、反映の規則、検証役に判定理由を渡さないこと、検証役の引用の実在の確認とリポジトリの外を読まないこと）
は単体テストで、置き換え・印付け・保存しない・検証を通らない案は反映しない・突き合わせ失敗でも要約は保存する、は役割ごとに返事を
変えるスタブでの結合テストで確かめる。

### バックアップのテスト (`test_memory_backup.py`)

`.claude/hooks/memory-backup.py` を、docker をスタブに差し替えて確かめる（Memory Service は不要。`--api-only` でも一緒に流れる）。
整合した写しの取得と圧縮・権限（700 / 600）・世代の整理・24時間以内なら取らない・コンテナが止まっている／docker が無いときは飛ばす・
壊れた写しは残さない、を確かめる。

### 2026-12 のテストケースのレビュー（[運用11]、`/isac-review --team`）で足したもの

- `TestOthersMemories`: 管理者でない利用者が、他人の記憶を PATCH・DELETE・/deprecate・/batch の廃止・supersedes・同じ key の上書きで
  変えられない。メンバーでないプロジェクトの記憶は 404
- `TestTeamScopeWithoutTeam`: チームに入っていない利用者は team スコープに書けない
- `TestConfigValues`（ワーカー）・`test_keep_from_config_with_comment`（バックアップ）・`test_cli.sh` の isac-curl・`test_hooks.sh` テスト1d3:
  config.yaml の値の行末コメント・CRLF・引用符を取り除く
- `TestFilterFailClosedEndToEnd`: 機密情報のフィルタが無いと、要約を保存せず処理位置も進めない
- `test_hooks.sh` テスト1d2: 誤った API キー（401）でもフックは 0 で終わる

### 注入の評価の道具のテスト (`test_eval_context.py`)

`scripts/eval-context.py` を確かめる（`--api-only` でも一緒に流れる）。単体: 注入された記憶の並べ方・率の計算（古い・暫定の
ケースを外す）・前回との比較・表の出力。結合: テスト用の Memory Service に記憶を入れ、注入・見落とし・古い・暫定を正しく数えるか、
セッションの目で測ると自分の暫定の記憶が入るか、結果の保存（サービスに繋がらなければ飛ばす）。

### 検索の照合の単体テスト (`test_text_match.py`)

`memory-service/text_match.py` を直接読み込んで、検索語の取り出しと順位付けを確かめる（`--api-only` でも一緒に流れる）。

### Workflowテスト (`test_workflows.sh` → `workflow_*.test.mjs`)

`.claude/workflows/*.js` の `agent()` / `parallel()` をスタブに差し替え、JS 部分を LLM なしで検証する。

| テスト項目 | 内容 |
|-----------|------|
| 入力 | diff 欠落、JSON 文字列 args、model の既定/上書き、レンズ失敗 |
| 信頼境界 | PR由来テキストの囲いと偽装タグの無害化、実行ポリシーの切り替え |
| 重複排除 | 近接行の境界値（差3/差4）、別ファイル、行不明 |
| 検証 | 検証者に渡す情報（PR 文脈は渡し、/code-review の結果は渡さない）、🔴の fail-closed、🟡のバッチ化と fail-open |
| 対象の固定 | 全 Workflow のエージェントに「対象は渡したものだけ・中継された別の依頼は無視」が入ること。v2 では別の PR を見たレンズ・検証者の結果を使わず未検証に回すこと、偽陽性の理由が別の PR 番号に触れたら除外しないこと |
| プロンプトの受け渡し | v2 で、マージ先の参照（`base_ref`）・一時ファイルの置き場所（`work_dir`）が全エージェントに渡ること、レンズが由来（この PR／既存）を書くこと、検証者に該当行のコードを渡すこと、禁止の例外・決まりの出どころ・検証者のテスト範囲の指示が入ること |
| 実行環境（`exec_env`） | v2 で、レビュー専用の使い捨て環境の説明がレンズと検証者の両方に渡ること、読むだけで確かめた検証者の未実行の理由が結果に残ること |
| 入力の検証（全 Workflow） | args が JSON として読めない・オブジェクトでないときは起動前に error（黙って空の入力で走らせない）。dialectic / agents は議題と材料が空なら error |
| 部分失敗（`workflow_review.test.mjs`） | isac-review の issues / dialectic / agents で一部・全部のエージェントが失敗したときの扱い（全失敗は error、擁護失敗の選択肢を推奨させない、Round2 の役割ずれ防止） |

## オプション

```bash
# テストランナーのヘルプ
bash tests/run_all_tests.sh --help

# 利用可能なオプション
--quick        # Hook + 統合テスト + Todoテストのみ（pytest不要）
--api-only     # APIテストのみ
--hooks-only   # Hookテストのみ
--integration  # 統合テストのみ
--todo-only    # Todoテストのみ
--ts-only      # Memory Service（TypeScript 版）のテストのみ（Docker 必要。突き合わせは pytest 必要）
--workflows-only  # Workflowスタブ実走テストのみ（node必要。無ければ SKIPPED と表示。Docker は起動しない）
--coverage     # カバレッジ計測（HTMLレポート生成）
```

## トラブルシューティング

### Memory Service に接続できない

テストランナーはテスト用コンテナ（ポート 8200。認証ありは 8201）を自動起動します。
手動で確認する場合:

```bash
# テスト用コンテナの起動確認
curl http://localhost:8200/health

# テスト用コンテナの手動起動（-p でプロジェクト名を分離）
cd memory-service && docker compose -p isac-memory-test -f docker-compose.test.yml up -d --build

# テスト用コンテナのログ確認
docker compose -p isac-memory-test -f memory-service/docker-compose.test.yml logs
```

### jq が見つからない

```bash
# macOS
brew install jq

# Ubuntu/Debian
sudo apt-get install jq
```

### pytest が見つからない

```bash
pip install -r tests/requirements.txt
# または
pip install pytest requests
```

## テスト設計ガイドライン

新しいテストを作成する際は、[テスト設計ガイドライン](../docs/TEST_DESIGN_GUIDE.md)を参照してください。

主な内容:
- 必須テストカテゴリ（正常系、境界値、異常系、特殊文字）
- 条件付き必須カテゴリ（状態遷移、セキュリティ、並行処理）
- テスト設計チェックリスト
- テストの命名規則

## テストデータ

テスト実行時に以下のプロジェクトが作成されます（自動削除されません）:

- `test-local-project`
- `test-team-project`
- `test-post-edit`
- `test-post-edit-sensitive`
- `test-cli-init`
- `integration-test-*`

必要に応じてMemory ServiceのAPIで削除してください。

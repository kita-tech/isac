# Worker の secret を GitHub で管理する（短い設計）

## 目的と理由

本番の Worker の secret（Memory Service の `ADMIN_API_KEY`、管理画面の `SESSION_SECRET`・`MEMORY_SERVICE_URL`）を、
手で `wrangler secret put` する手順をなくす。GitHub の Secrets／Variables に値を入れておき、タグでのデプロイ（`.github/workflows/deploy.yml`）が毎回入れる。
値はめったに変えない前提（利用者の言葉: 「手順化したくないから。都度変えるものではないのは理解している」）。

- 目標: Cloudflare を作り直しても、GitHub の設定とタグ 1 つで本番がそろう。本番の値の元は GitHub だけにする
- 目標外: 値の定期的な作り直し（ローテーション）、Service Binding（`MEMORY_SERVICE`）への切り替え
- してはいけないこと: secret の値がログ・リポジトリ・成果物に出ること。値が無い・不正なままデプロイが通り、本番のログインが 500 になること

## 案（案A を選んだ）

- **案A（採用）: デプロイのたびに毎回入れる**。GitHub が唯一の元になり、値を変えたら次のタグで反映される。引き換えに、GitHub の `SESSION_SECRET` を変えると次のデプロイで全員のログインが切れる（めったに変えないので許容）
- 案B: Cloudflare に無いときだけ入れる（`wrangler secret list`）。GitHub の値を変えても反映されず、どちらが正しいか分からなくなるので不採用
- 案C: secret を入れるだけの別ワークフロー。手動で流す手順が残り、目的に合わないので不採用

## 決めたこと

- 置き場所（GitHub のリポジトリ → Settings → Secrets and variables → Actions）:
  | 名前 | 種類 | 入る先 |
  |------|------|--------|
  | `ADMIN_API_KEY` | Secrets | Memory Service（`isac-memory`） |
  | `SESSION_SECRET` | Secrets | 管理画面（`isac-web`） |
  | `MEMORY_SERVICE_URL` | **Variables**（秘密ではない） | 管理画面（`isac-web`）。Cloudflare 側では secret として入れる（Void が `env.ts` の値を `vars` でなく secret で求めるため） |
- 入れ方: `wrangler deploy --secrets-file <JSON>`（デプロイで作る新しい版と一緒に secret を上げる。書いていない secret は消えない。wrangler 4.170.0 の help で確認、⚠️ 本番では未確認）。
  ファイルは JSON にする（`.env` 形式は `$VAR` を展開するため、値に `$` があると壊れる）
- 値の検査は、何も変える前（D1 のスキーマ更新の前）に行い、満たさなければデプロイ全体を止める:
  - 3 つとも空でない
  - `SESSION_SECRET` は 32 文字以上（`web/server/session.ts` と同じ条件）
  - `MEMORY_SERVICE_URL` は `https://` で始まる URL
- 【こちらの判断】ファイルを作る・検査するのは新しいスクリプト `scripts/make-worker-secrets.py` にし、`scripts/make-prod-wrangler.py` と同じ形でテストを付ける（`tests/test_make_worker_secrets.py`）。
  値は環境変数で受け取り（引数に置かない＝プロセス一覧に出さない）、ファイルは `$RUNNER_TEMP` に権限 600 で書き、エラーの文に値を出さない
- 【こちらの判断】`MEMORY_SERVICE_URL` は必須にする（本番は URL で動いており、Service Binding は未確認のため）
- 文書: `docs/TEAM_SHARING.md` の 6.7・6.8（手での `secret put` を「自動デプロイを使うなら GitHub に入れる」に。「ワークフローでは扱わない」の行を改める）、
  `web/README.md`（本番へのデプロイ）、`CLAUDE.md`（技術的決定事項のデプロイの行）、`docs/superpowers/specs/2026-12-05-tag-deploy-design.md` の「Worker 側の secret はそのまま」に、この設計で改めたと注記

## いまの本番からの移り方

- `ADMIN_API_KEY`: いまの値を GitHub の Secrets に入れる（変えなければ影響なし）
- `SESSION_SECRET`: いまの値は控えていない（手順で「控えなくてよい」としていた）ので、新しく作って入れる。最初のデプロイで全員のログインが 1 回切れる
- `MEMORY_SERVICE_URL`: いまの URL（`https://isac-memory.<アカウント>.workers.dev`）を Variables に入れる

## 実装する人に任せること

- ワークフローのステップの分け方、スクリプトの引数の形
- ⚠️ 未確認で、最初のタグで確かめること: `--secrets-file` で既存の同じ名前の secret が上書きされること、管理画面（`dist/ssr/wrangler.json`）のデプロイでも効くこと。可能なら実装中に `wrangler deploy --dry-run --secrets-file` で引数が通ることを確かめる

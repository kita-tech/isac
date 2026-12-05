# タグを打ったら Cloudflare にデプロイする（設計・小さな変更）

## 目的

`v*` のタグを push したら、GitHub Actions が Memory Service（Cloudflare Workers + D1）と管理画面（`web/`）を本番にデプロイする。
今は手元で `wrangler login` して TEAM_SHARING.md 6.2・6.7 の手順を手で流している。個人のプロジェクトなので、
出すかどうかの判断はタグを打つことだけにし、手順は自動にする。

## 目標・目標外

- 目標: `v*` のタグの push（と画面からの手動の実行）で、D1 のスキーマ更新 → Memory Service → 管理画面の順に本番に出る
- 目標外: PR のたびのテスト（別の作業。todo に記録済み）、CI でのテスト、出し直し（ロールバック）の自動化、他の人の Cloudflare への配布
- してはいけないこと: `main` に入っていないコミットが本番に出ること。Secrets の値がログに出ること。スキーマ更新が失敗したのに新しいコードが出ること

## 候補と選んだもの

| 案 | 内容 | 判断 |
|----|------|------|
| 1. `main` へのマージでデプロイ | push to main で毎回 | 最初の案。ユーザーが「タグを打ったとき」に変更 |
| 2. テストを通ってからデプロイ | 前段で run_all_tests.sh | 不採用（CI でテストを通す整備が要る。PR のテストとして別の作業にした） |
| 3. Cloudflare の Git 連携（Workers Builds） | ダッシュボードでつなぐ | 不採用（D1 のスキーマ更新と 2 つの Worker の順番を組み込みにくい） |
| **4. `v*` のタグでデプロイ** | GitHub Actions、タグの push と手動の実行 | **採用** |

## 決めたこと

- **きっかけ**: `push: tags: ['v*']` と `workflow_dispatch`（手動。実行するタグを選ぶ）。`main` へのマージだけでは出さない
- **守り**（AI の判断）: 出すコミットが `origin/main` に含まれていなければ、何も出さずに失敗する（作業ブランチに誤って打ったタグを出さない）
- **順番**（1 つのジョブ。途中で失敗したら後ろは流さない）:
  1. `memory-service/wrangler.toml` から本番用の設定（`wrangler.prod.toml`。CI の中だけに作る）を作り、`database_id` を Secrets の値で置き換える
  2. `wrangler d1 migrations apply DB --remote`
  3. `wrangler deploy`（Memory Service）
  4. `web/` で `npx void prepare` → `npx vite build` → `wrangler deploy -c dist/ssr/wrangler.json`
- **部品**（AI の判断）: `actions/checkout` と `actions/setup-node`（GitHub 公式）だけ。wrangler は `memory-service/package.json` で固定した版を `npm ci` で入れて `npx` で呼ぶ（手元と同じ版。外部の Action に頼らない）。Node は 24（Void が 24.22 以上を求める）
- **Secrets**（GitHub のリポジトリの Secrets。値はリポジトリに置かない）: `CLOUDFLARE_API_TOKEN`（Workers のスクリプトの編集と D1 の編集だけの権限）、`CLOUDFLARE_ACCOUNT_ID`、`D1_DATABASE_ID`
- **Worker 側の secret はそのまま**: `ADMIN_API_KEY`・`SESSION_SECRET`・`MEMORY_SERVICE_URL` はデプロイしても消えないので CI では扱わない
  （→ 2026-12-05 に改めた。GitHub の Secrets／Variables からデプロイのたびに入れる。[2026-12-05-worker-secrets-design.md](2026-12-05-worker-secrets-design.md)）
- **同時の実行**（AI の判断）: `concurrency` で 1 本ずつにする（続けてタグを打ったときに、スキーマ更新とデプロイが重ならない）
- **方針の変更**: TEAM_SHARING.md の「長く有効な API トークンを作ってファイルに置かない」を、「権限を絞った API トークンを GitHub の Secrets にだけ置く（自動デプロイを使うとき）」に改める。手でのデプロイの手順はそのまま残す

## 直す所

- `.github/workflows/deploy.yml`（新規）
- 本番用の設定を作るスクリプト（`database_id` の置き換え。手元の検査ができるよう、ワークフローに直書きせずスクリプトにする。置き場所はビルダーに任せる）と、そのテスト（置き換えができる・`database_id` の行が無い／ID が空なら失敗する）
- 文書: `docs/TEAM_SHARING.md`（6.2・6.7 に自動デプロイの節と、最初に 1 回やること＝トークンの作り方と Secrets の入れ方）、`web/README.md`（本番へのデプロイ）、`CLAUDE.md`（技術的決定事項に 1 行、ディレクトリ構成に `.github/workflows/`）

## 確かめられる範囲

- ここで確かめる: ワークフローの YAML の検査（`actionlint` が使えれば）、設定を作るスクリプトのテスト、`main` に含まれるかの判定を手元の git で再現
- ⚠️ 本番へのデプロイそのものは、Secrets を入れて最初のタグを打つまで確かめられない（文書にも未確認と書く）

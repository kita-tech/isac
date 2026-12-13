# Phase 1 基準の記録（コード変更前）

記録日: 2026-12-14。ブランチ `feat/agent-runtime-p01`。鍵・本番の URL は書かない。

## 1. 環境（Step 1）

- 基準コミット: `git rev-parse origin/main` = `2ea1eac3805382261b38e9c41fdfba5f9e4aa590`（作業ブランチの先頭は `23e8832`）
- `node --version`（手元）: `v26.14.0`
- すべて一時 HOME（`mktemp -d` ＋ `source tests/_isolate.sh` ＋ `isac_test_isolate`）で、この worktree の `bin/` を直接呼んで実行した。接続先はテスト用 Memory Service（`http://localhost:8200`、認証なし）。

| コマンド | 出力（要点） |
|---|---|
| `bin/isac status --no-cache` | `Local: 23e8832 (2026-12-14)` / `Up to date` / `Project: isac (.isac.yaml)` / `Memory Service: Connected` / `Auth: off` / `Memories: 0` `Decisions: 0` |
| `bin/isac-memory-url` | `http://localhost:8200` |
| `bin/isac-curl -s "$(bin/isac-memory-url)/health"` | `{"status":"healthy","service":"isac-memory","version":"3.0.0","auth_required":false,...,"underived_memories":0}` |
| `.claude/hooks/resolve-project.sh`（`docs/x/` サブディレクトリから） | `{"project_id":"isac","source":"local","team_id":"","warning":"","suggestions":[]}`、終了 0 |

## 2. find の件数（Step 2）

テスト用 Memory Service の `isac` プロジェクトに記憶が 0 件だったため、合成の記憶を 3 件入れた（タグ `baseline-p01`、`scope:project`・`scope_id:isac`）。

| 合成記憶 | headline | category | scenes |
|---|---|---|---|
| d7abeccc | 記憶の取得の共通化の設計。共通クライアントを設計するときに要る | architecture | design |
| 339b7504 | 設定読み込みの互換性。config.yaml の読み取りを実装するときに要る | architecture | build |
| d7236a5d | テストの境界値の取り方。テストを書く・レビューするときに要る | other | test, review |

（category `testing` は 422 で拒否されたため `other` にした。）

`POST /context/isac/find`（本文 `{"query":..., "scenes":[...]}`）の結果:

| 場面 | 作業 | scene | extra |
|---|---|---|---|
| design | 記憶の取得を共通化する | 1（d7abeccc） | 1（339b7504） |
| build | 設定読み込みの互換性 | 1（339b7504） | 0 |
| test,review | テストの境界値 | 1（d7236a5d） | 0 |

応答の形は `{"scene":[{id,headline,review_flag,scenes}],"extra":[…]}`。

## 3. テスト（Step 3）

node は `~/.nvm/versions/node/v26.14.0/bin` を PATH に足した。2 つは順に流した。

- `bash tests/run_all_tests.sh --cli-only`: PASSED 301 / FAILED 0（SKIPPED なし）
- `bash tests/run_all_tests.sh --unit-only`: tests 237 / pass 237 / fail 0（型検査を含む。SKIPPED なし）

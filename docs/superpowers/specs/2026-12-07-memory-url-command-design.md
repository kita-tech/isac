# スキル・サブエージェントも config.yaml の接続先を読む（`isac-memory-url`）

2026-12-07。本人と相談して 1 案に決めた。

## 目的

Memory Service の接続先を Cloudflare に変えたとき、`~/.isac/config.yaml` の `memory_service_url` を書き換えるだけで済むようにする。

- 今は、フック・自動要約・`isac` コマンドは「環境変数 `MEMORY_SERVICE_URL` → `config.yaml` → `http://localhost:8100`」の順で読む。
- スキルは `${MEMORY_SERVICE_URL:-http://localhost:8100}` しか見ない。サブエージェント（`memory-classifier`・`memory-editor`・`memory-searcher`）は `http://localhost:8100` を直に書いている。
- そのため、接続先を変えるには、シェルの設定ファイルに環境変数を足してログインし直す必要があった。足し忘れると、スキルだけが手元の Memory Service に書き込む。

## 案

1. **URL を出すコマンド `isac-memory-url` を足し、スキルとサブエージェントが使う**（採用）
2. `isac update` が Claude Code の `settings.json` の `env` に書き込む: `config.yaml` を変えるたびに `isac update` が要り、設定が 2 か所に分かれる
3. 各スキルが `config.yaml` を読む: 同じ処理が 7 つのスキルに重なる

## 作るもの

- `bin/isac-memory-url`:
  - フックと同じ順（環境変数 `MEMORY_SERVICE_URL` → `config.yaml` の `memory_service_url` → `http://localhost:8100`）で URL を 1 行で出す。
  - `config.yaml` の読み方は `isac-curl` の `memory_api_key` と同じ（行末のコメント・引用符・CR を除く）。
  - 末尾の `/` は除く（スキルは `"$MEMORY_URL/health"` のようにつなぐため）。
- `isac update` が `~/.local/bin` にリンクを置く（`isac-curl` と同じ。Claude Code の Bash ツールから見えるように）。
- `isac init` が配る許可に `isac-memory-url` を足す（`MEMORY_URL=$(isac-memory-url)` で確認が出ないように）。
- スキルは `MEMORY_URL=$(isac-memory-url)`、サブエージェントも同じ行を置いて `"$MEMORY_URL/..."` で呼ぶ。
- `tests/test_cli.sh`:
  - コマンドの読み方（環境変数の優先・`config.yaml`・コメントと引用符と CR・既定・末尾の `/`）を確かめる。
  - リンクと許可があることを確かめる。
  - スキル・サブエージェントに `${MEMORY_SERVICE_URL:-` と、URL としての `http://localhost:8100/` が残っていないことを確かめる（素の `curl` の検査と同じ形）。

## 作らないもの

- フックの読み方の置き換え（フックは `~/.isac/hooks` から動き、`~/.local/bin` が PATH に無くても動く必要がある。今のままで `config.yaml` を読む）。
- スキルの表示例の「接続できません（http://localhost:8100）」の書き換え（出力の例で、呼び出しではない）。

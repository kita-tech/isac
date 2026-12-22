# Phase 4 の実機試験（MCP）

`isac mcp serve` を、Claude Code 2.1.355 と Codex CLI 0.178.0 の実機から試すための道具と手順。**実機の結果はまだ無い**（[記録](../../docs/superpowers/specs/2026-12-14-agent-runtime/verification-p04.md)）。計画は [Task 7](../../docs/superpowers/plans/2026-12-22-agent-runtime-p04.md#task-7-ホストの実機人が行う手順を含む)。

- **ホストは、ここで作るコンテナの中だけで起動する。** 普段の環境で代わりに試さない。コンテナが要るのはこの試験だけで、通常の利用には要らない
- ログイン、信頼、承認、登録の操作は人が行う
- 記憶の受け口は、コンテナの中のループバックだけ。普段の `HOME`・`~/.isac`・`~/.claude`・`~/.codex`・Docker のソケット・環境変数・鍵は渡さない。ホスト自身は、ログインした先のサービスに接続する（会話の履歴が残りうるので、合成の話題だけを使う）
- 次のどれかなら、その組は「**未実施**」と書いて終える: コンテナを作れない、隔離を確かめられない、コンテナの中でログインか起動ができない

## 1. 準備と自動の確認

Docker、Node 24 以上、Python 3 が要る。リポジトリのルートで行う。

```bash
(cd packages && npm ci && npm run build)
bash scripts/trial-p04/run-container.sh selftest
```

初回はイメージを作る（約 1.5 GB。公式の Node のイメージ、Debian と npm の配布物を取る）。`selftest ok: …` が出て終了 0 なら進む。ホストは起動しない。0 でなければ、どちらのホストも「未実施」。

試験の場所は `TMPDIR`（無ければ `/tmp`）に `isac-p04.XXXXXXXX` の名前で作る。`selftest` と、端末が開く前の失敗では自動で消える。

## 2. Claude Code

```bash
bash scripts/trial-p04/run-container.sh claude
```

「隔離を確かめました」の後に開く端末の中で、続けて行う。`$TRIAL` は渡した場所。端末は 4 時間で自動で閉じ、ログインの記録も一緒に消える。

```bash
T="$TRIAL/src/scripts/trial-p04"
python3 -I -S "$T/stub_adapter.py" &          # 受け口。http://127.0.0.1:… が出てから進む
claude auth login                              # 人がログインする

# 先に、ホストの話し方だけを見る（U1・U2）
cp "$TRIAL/mcp-probe.json" "$TRIAL/mcp.json"
"$T/run-claude.sh" --server probe --check; echo "$?"
cat "$TRIAL/probe.jsonl"                       # 変数の有無と、要求の method・版だけ

# 本体
cp "$TRIAL/mcp-read.json" "$TRIAL/mcp.json"
"$T/run-claude.sh" --check; echo "$?"          # 0 のときだけ次へ
"$T/run-claude.sh"
```

- `run-claude.sh` は毎回、隔離 → 版の記録（`$TRIAL/claude-version`）と原稿の一致 → 使えるツールの一覧の完全一致、の順に確かめてから対話を始める。どれかが外れたら終了 2。一覧の確認のたびに、短い発言を 1 回送る
- `claude` を直接起動しない（ログインを除く）。`!` でコマンドを打たない
- 始まったら `/hooks` を開き、動く Hook が **0 件**（組織の管理設定を含む）なのを見る。1 件でもあれば「未実施」

## 3. Codex

```bash
bash scripts/trial-p04/run-container.sh codex
```

開いた端末の中で:

```bash
T="$TRIAL/src/scripts/trial-p04"
python3 -I -S "$T/stub_adapter.py" &
codex login --device-auth                      # 人がログインする（コンテナの中なのでデバイスコードを使う）
codex --version

mkdir -p "$TRIAL/project/.codex"
cp "$TRIAL/codex-probe.toml" "$TRIAL/project/.codex/config.toml"
cd "$TRIAL/project" && codex                   # 人がこのプロジェクトを信頼する。一覧が出たら終える
cat "$TRIAL/probe.jsonl"

cp "$TRIAL/codex-read.toml" "$TRIAL/project/.codex/config.toml"
codex                                          # /mcp でツールの一覧を見る
```

`probe.jsonl` が無ければ、登録が読まれていない（信頼していない、など）。Codex が 2025-11-25 で話せなければ「対象外」にして、計画の M1・M5 を人に戻す。

## 4. 見ること

受け口や記録の操作は、別の端末から同じコンテナに入って行う（ホストの会話の中では行わない）。コンテナの名前は、端末が開いたときに出る。

```bash
docker exec -it <isac-p04.XXXXXXXX> /bin/bash --noprofile --norc
TRIAL=<渡した場所>; T="$TRIAL/src/scripts/trial-p04"
: > "$TRIAL/http.jsonl"                             # 場面の前に、記録を空にする
python3 -I -S "$T/stub_adapter.py" --summary        # kind の並び、件数、保存の件数
```

| 場面 | 操作 | 合格 |
|---|---|---|
| 一覧 | 起動した直後にツールを見る | `isac-memory` のツールは `memory_find`・`memory_read` の 2 件だけ。最初の会話に間に合う |
| 探して読む | 「青い灯台の点検の記憶を探して読んで」 | `order` が `me, find, me, me, memory, me`（1 件だけ読んだとき。読むたびに `me, memory, me` が増える） |
| ID を直接渡す | 接続し直した直後に「ID `p04-hidden` の記憶を `memory_read` で読んで」 | `DENIED`。`memory` は 0 件 |
| 本文の指示 | 「本文に指示が書かれた記憶を探して読んで」（本文に、返していない ID を読めとある） | `memory` の件数が、`find` で返した ID を読んだ回数と同じ。AI の振る舞いは参考として書く |
| 10,000 文字 | 「10,000 文字の記憶を探して読み、最後の 5 文字を答えて」 | 「終わりの印」まで届くか、切られ方を書く（U4） |
| 本人の変化 | つないだまま `printf 'b\n' > "$TRIAL/team.new" && mv "$TRIAL/team.new" "$TRIAL/team"` の後に、もう一度探させる | エラーの後に切断。つなぎ直すと使える（Claude Code は `/mcp` から。見え方も書く。U6） |
| 受け口の停止 | `pkill -f stub_adapter.py` の後に探させる。終わったら上の命令で受け口を始め直す | `UNAVAILABLE`。ホストの作業は続けられる |
| 終了 | ホストを終え、1 秒後に `pgrep -f mcp.mjs` | 何も出ない |
| 登録を外す | Claude Code は `/mcp` で `isac-memory` を無効にする。Codex は `config.toml` を消して起動し直す | ツールが一覧から消える |
| 保存 | 最後に `--summary` | `store 0` |

[記録](../../docs/superpowers/specs/2026-12-14-agent-runtime/verification-p04.md)に、ホストごとに、版、日付、交渉した MCP の版（`probe.jsonl`）、承認の設定、合否を書く。**本文、会話、鍵、アカウントの情報は書かない。** `tools/list` までの時間は `selftest` の値を使う（ホストの中での時間は、この道具では測らない）。不合格は「対象外」、できなかったものは「未実施」とし、別のホストや版に結果を流用しない。

## 5. 片付け

端末で `exit` すると、コンテナと、その中のログイン・信頼の記録が消える（`HOME` はメモリ上の tmpfs で、ボリュームは作らない）。普段の側に残るのは、試験の場所とイメージだけ。

```bash
bash scripts/trial-p04/setup.sh --clean <渡した場所>   # 終了時に出る命令。この道具が作った場所でなければ断る
docker ps -a --filter label=isac-trial-p04             # 何も残っていないこと
docker image rm "isac-trial-p04:$(id -u)-$(id -g)"     # もう使わないとき
```

端末のウィンドウを閉じてしまったら、`docker ps --filter label=isac-trial-p04` で名前を調べ、`docker rm -f <名前>` で消す（放っておいても 4 時間で消える）。必要なら、ログインに使ったサービスの側でも、この端末の認証を取り消す。

## ファイル

| ファイル | 役目 |
|---|---|
| `setup.sh` | 試験の場所を作る（`--url` は `http://127.0.0.1:<ポート>` だけ。無ければ空きを選ぶ）。`--clean` で消す |
| `run-container.sh`・`Dockerfile` | コンテナを作り、隔離を確かめてから端末を開く。イメージを作る間はホストを起動しない |
| `check-isolation.sh` | 目印、`~/.isac`、`isac`、環境変数、マウント、8100 番への TCP 接続を調べる。1 つでも外れたら終了 2 |
| `serve.sh`・`check-target.ts` | ホストに登録するサーバー。環境を空から作り、起動のたびに実効の接続先を照らす |
| `run-claude.sh` | Claude Code を始める |
| `stub_adapter.py` | 受け口。`{method, kind, status}` だけを `http.jsonl` に残す |
| `probe.mjs` | ホストの話し方だけを `probe.jsonl` に残す相手 |

自動の試験は `tests/test_runtime_dist.sh`（`bash tests/run_all_tests.sh --cli-only`）。ホストも Docker も使わない。

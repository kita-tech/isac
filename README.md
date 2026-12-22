# ISAC - Intelligent System with Augmented Context

Claude Code CLI + Memory Service による軽量開発支援システム

## 概要

ISACは**複数プロジェクトを切り替えながら開発**でき、**チームでナレッジを共有**できるAIエージェント支援システムです。

## 特徴

- **複数プロジェクト対応**: プロジェクトごとの記憶を管理、`isac init`で初期化
- **チーム共有**: Memory Serviceでチーム全員のナレッジを共有
- **軽量**: Dockerコンテナ1つ（Memory Service）
- **高速起動**: 即座に利用可能
- **セキュリティ**: 機密情報の自動フィルタリング
- **PR レビュー**: `/isac-pr-review` が、組み込みの `/code-review`（バグ探し）に、多レンズ（リポジトリの決まり・PR 説明との照合・経路間の整合・運用・テスト）と独立検証を足す
- **Superpowers と組む**: 設計・計画・実装・コードレビューは Superpowers のプラグイン（必須）と組み込みの `/code-review` に任せ、ISAC は記憶とチーム共有を受け持つ

## クイックスタート

### 1. グローバルインストール

```bash
# ISACをクローン
# → GitHubからISACのソースコードをダウンロードし、ホームディレクトリに配置
git clone <repository> ~/isac

# PATHに追加（必須）
# → 「isac」コマンドをどこからでも実行できるようにする
# → ~/.zshrc はシェル起動時に読み込まれる設定ファイル（bashの場合は ~/.bashrc）
echo 'export PATH="$HOME/isac/bin:$PATH"' >> ~/.zshrc

# 設定を即座に反映
# → 通常はターミナル再起動が必要だが、sourceで即座に反映できる
source ~/.zshrc

# グローバルインストール
# → ~/.isac/ フォルダを作成し、hooks（自動処理）とskills（コマンド）をコピー
# → これにより、どのプロジェクトでもISACの機能が使えるようになる
isac install
```

Superpowers のプラグインも入れる（**必須**。設計の brainstorming・計画の writing-plans・実装の subagent-driven-development などを使う）。
Claude Code の中で次を実行する（claude.ai の組織から同期されている場合は入れなくてよい。`isac init` が入っていて有効かを確かめて知らせる）:

```
/plugin install superpowers@claude-plugins-official
```

### 2. Memory Service起動

```bash
# Memory Serviceのディレクトリに移動
cd ~/isac/memory-service

# Dockerコンテナをバックグラウンドで起動
# → docker compose: 複数のコンテナを管理するツール
# → up: コンテナを起動
# → -d: バックグラウンド実行（ターミナルを占有しない）
# → これにより http://localhost:8100 でMemory Serviceが動作開始
docker compose up -d
```

> **Note**: Memory Service は Node 24 のイメージで動く（ホストに Node は要らない。ホストの Node 24 以上が要るのは `isac memory`・`isac mcp`・`isac init --agent` と、配布版 v1 の Hook・`isac runtime` だけ）。ISAC を更新（`git pull`）した後は、
> **先に `isac update`**（フックを新しくする。古いフックのままだと、新しいコンテナで自動バックアップが取れない）、次に
> `docker compose up -d --build` でイメージを作り直す。データ（Docker ボリューム `isac-memory-data`）はそのまま引き継がれ、
> Python 版だった頃のデータベースも、初回の起動時に自動で移行して開く。

> **Note**: Dockerがインストールされていない場合は、先に[Docker Desktop](https://www.docker.com/products/docker-desktop/)をインストールしてください。

### 3. プロジェクトで使用

```bash
# 開発したいプロジェクトのディレクトリに移動
cd /path/to/your/project

# プロジェクト初期化
# → .isac.yaml、.isac.secrets.yaml.example を作成
# → .claude/ ディレクトリをセットアップ（hooks/skills/agents/workflows のシンボリックリンク）
# → MCPサーバー（notion, context7）を自動登録
# → プロジェクト名を聞かれるので入力（デフォルトは既存.isac.yamlの値 or ディレクトリ名）
isac init

# Claude Code CLIを起動して開発開始
# → ISACのhooksが自動的に動作し、過去の決定事項や作業履歴が参照される
claude
```

## コマンド一覧

| コマンド | 説明 | 使うタイミング |
|---------|------|---------------|
| `isac install` | ~/.isac/ にhooksとskillsをインストール | 初回のみ |
| `isac update` | ISACを更新した後、グローバル設定を最新化。`~/.local/bin` に `isac`・`isac-curl`・`isac-memory-url`・`isac-memory-report` へのリンクも置く（Claude Code の Bash ツールは `~/.zshrc` の PATH を読まないため。既存の実ファイルは上書きしない）。プロジェクトの settings は変えないので、記憶を場面で引く形（場面を選んで見出しを出し、読んだ記憶を報告する）を使うには、各プロジェクトで `isac init` を流し直す（それまでは要約の注入のまま）。手元の Docker 版を使っているときは、Memory Service も作り直す（`memory-service/` で `docker compose up -d --build`。古いままだと、場面で記憶を引けない） | ISACをgit pullした後 |
| `isac init` | プロジェクト初期化。既存プロジェクトで再実行すると、足りないリンクの追加と、許可設定・フック登録のマージだけを行う（非破壊） | 新しいプロジェクトを始めるとき／ISAC に新しいスキル等が増えたとき |
| `isac init --yes` | 確認なしで初期化（CI/CD向け） | 自動化スクリプトで使う |
| `isac init --force` | `settings.json` を作り直して再初期化（既存は `settings.json.isac-bak` に退避）。別の場所を指すリンクも張り替える | 設定をリセットしたいとき |
| `isac init --agent claude\|codex\|claude,codex` | 対象を選んで初期化。`codex` はプロジェクトの `AGENTS.md` に ISAC の区画を入れる（Claude の設定は触らない）。既存の `.isac.yaml` は書き直さない。`--dry-run` で何も書かずに差分だけ見られる（下の「Codex で使う」） | Codex でも同じ記憶を使いたいとき |
| `isac status` | 現在のプロジェクト情報・Memory Service接続状況・バージョン情報を表示 | 状態確認したいとき |
| `isac status --no-cache` | リモート更新チェックのキャッシュを無視して最新取得 | 更新直後に最新状態を確認したいとき |
| `isac projects` | 登録済みの全プロジェクト一覧を表示 | どんなプロジェクトがあるか確認 |
| `isac backup` | Memory Service のデータベースを `~/.isac/backups/` にバックアップ（`--list` で一覧。セッション開始時にも24時間ごとに自動で取る。戻し方は `memory-service/README.md`） | 記憶を守る |
| `isac memory --json [--agent cli\|claude-code\|codex]` | 標準入力の要求（JSON）1 件で、記憶の場面検索（find）・全文取得（read）・保存（save）をし、応答 1 件を標準出力に出す（下の「isac memory」。Node 24 以上と `packages/` のビルドが要る） | Claude の設定・セッションが無い所（Codex・シェル）から記憶を使うとき |
| `isac mcp serve --stdio [--project-dir <絶対パス>]` | 1 つのプロジェクトの記憶の検索と全文取得を、MCP（標準入出力）で渡す（下の「isac mcp」。実機で合格したホストは **Claude Code 2.1.355 だけ**。Node 24 以上と `packages/` のビルドが要る） | MCP に対応したホストから記憶を読むとき。人が直接打つものではなく、ホストが起動する |

### isac init の動作

`isac init` を実行すると、以下が自動的に行われます：

1. **プロジェクトID の決定**
   - 優先順位: コマンド引数 > 既存 `.isac.yaml` の値 > ディレクトリ名
   - 再初期化時は既存の `.isac.yaml` から `project_id` を引き継ぐ

2. **ファイルの作成**

```
プロジェクト/
├── .isac.yaml                 # プロジェクトID設定
├── .isac.secrets.yaml.example # シークレット設定テンプレート（自動生成）
└── .claude/                   # Claude Code CLI設定（自動作成）
    ├── settings.json          # Hooks設定ファイル（JSON形式）
    ├── hooks/                 # ~/.isac/hooks/ へのシンボリックリンク
    ├── skills/                # ~/.isac/skills/ へのシンボリックリンク
    ├── agents/                # ~/.isac/agents/ へのシンボリックリンク（サブエージェント定義）
    └── workflows/             # ~/.isac/workflows/ へのシンボリックリンク（マルチエージェントWorkflow）
```

3. **MCPサーバーの自動登録**
   - `notion`（Notion のページを読む）と `context7`（ライブラリドキュメント参照）を `~/.claude.json` に登録
   - `.isac.secrets.yaml` があれば、そのAPIキーを使用して登録
   - 続けて、Superpowers のプラグインが入っていて有効かを確かめる（無ければ入れ方、無効なら有効にするコマンドを出す。`.claude/` を作る・再同期するときだけ。`claude` が無いときは確かめない）

4. **シークレット管理**
   - `.isac.secrets.yaml.example` をテンプレートとして生成
   - `.gitignore` に `.isac.secrets.yaml` を自動追記
   - プロジェクトごとに `.isac.secrets.yaml` でMCPのAPIキーを管理可能（詳細は [CLAUDE.md](CLAUDE.md) を参照）

5. **Memory Service 接続確認**

6. **既存プロジェクトでの再実行（`.claude/` がすでにある場合）**
   - `~/.isac/` に増えたスキル・Workflow・Hooks・Agents へのリンクを追加する（`isac update` で新しいスキルが入ったときに実行）
   - ISAC から消えた項目を指すリンク切れは削除する
   - `settings.json` には ISAC の許可設定とフックの登録（自動要約のフックを含む）を非破壊でマージする（ユーザー独自の設定・フックは残す）
   - **`.claude/settings.json` が git で管理されている（チームで共有している）リポジトリでは、`.claude/settings.local.json` に書く**。
     ISAC のフックは本人の `~/.isac` へのリンクを呼ぶので、共有の `settings.json` に書いてコミットすると、ISAC を入れていないメンバーの
     Claude Code でフックが見つからないエラーになるため。`settings.local.json` と `.isac.secrets.yaml` は、チームの `.gitignore` ではなく
     本人の手元だけに効く `.git/info/exclude` で git から外す（`.gitignore` が git で管理されていない場合は従来どおり `.gitignore` に書く）
   - **リンクではない実ファイル・ディレクトリ（プロジェクト独自のスキル等）は、`--force` でも削除しない**。ISAC と同名の実ディレクトリがある場合は残して警告する
   - MCP サーバーの再登録は行わない（`--force` 時のみ）

> **Note**: `settings.json` はHooks設定用です。MCPサーバーは `claude mcp add --scope user` で `~/.claude.json` に登録されます（詳細は [CLAUDE.md](CLAUDE.md) を参照）。

> **チーム開発での注意**: `hooks/` と `skills/` はシンボリックリンクなので、Gitにはコミットされません。チームメンバーは各自 `isac init` を実行して自分の環境にリンクを作成してください（`--force` は不要）。

### v1 の配置と制御ファイルの復帰

`isac install` と `isac update` は Node 24 以上と新しいビルドがあると、自己検査した版を `~/.isac/runtime/` に追加し、最後に `current` を切り替えます。`~/.local/bin/isac` がリンクなら `~/.isac/bin/isac` に向けます。実ファイルは残します。この入口は `isac memory --json --session <参照>` を会話に固定した配布版へ、それ以外を `.source_dir` に記録したソースの CLI へ渡します。ソースを移したら新しいソースのルートで `bash bin/isac install` を実行してください。

配布と経路の固定には同じファイルシステム内のハードリンクを使います。Python 3 はこれらの処理には不要です。別の配布が実行中ならメッセージを出して更新を見送ります。配布の鍵を取得できない場合や Hook の定義の複写に失敗した場合は終了値が 0 以外になります。Node や生成物がないときも従来の配布は続きます。古いビルドならソースのルートで `(cd packages && npm ci && npm run build)` を実行してから `isac update` をやり直します。配置の途中で強制終了すると入口と版がそろわない場合があります。再度更新してください。

初回の配置だけで `~/.isac/state/runtime/v1-control` に `on initial` を書きます。導入後に失われた場合、更新しても v1 は停止したままです。`ISAC_GLOBAL_DIR` を指定した場合はその下を確認してください。欠落・破損の原因を調べ、[停止と復帰の手順](docs/superpowers/specs/2026-12-14-agent-runtime/03-hook-typescript.md#固定済みの-v1-を非常停止する提案)でまず `off` にし、版を点検した後、新しい世代 ID で復帰させます。

### v1 を隔離して試す

[限定試行の手順](scripts/trial-p03f/README.md)に従って使い捨ての HOME に配置し、合成データだけで試してください。試行に参加する人が専用のプロジェクトだけを信頼し、許可の組を確認します。通常の `isac init` は試行用の許可を追加しません。新規の会話を従来の経路に戻すには `ISAC_RUNTIME=legacy` を付けて開始します。再開した会話は以前の経路を使い、送信待ちの利用報告は元の版が処理します。

試行と同じ HOME と ISAC_GLOBAL_DIR で `isac runtime status` を実行すると、通信せずに問題のコードと次の操作が分かります。Node 24 以上と配布版が必要です。対象の会話を止めてから、表示された一意な先頭 12 桁か全 64 桁を ID に指定します。

| 操作 | 効果 |
|---|---|
| `isac runtime recover --session ID` | 同じ会話のセッション・経路・起点をまとめて退避 |
| `isac runtime recover --principal ID` | 本人の印の予約を再構築 |
| `isac runtime recover --identity` | 本人と通信失敗のキャッシュを退避し、次の発言で再確認 |
| `isac runtime recover --salt` | 塩を退避して再生成。既存の会話は DENIED |

退避先は `state/runtime/v1/quarantine/recovered-<時刻>/` です。起点の記録だけを消さず、復旧できなければ状態を保存したまま停止します。

### v1 の非常停止と復帰

実行中の Claude と同じ設定ディレクトリで、次の操作を Bash で行います。Node やサービスへの接続は不要です。制御ファイルの欠落・破損時も、まず停止の操作を行ってください。親ディレクトリがリンクになっている場合は、操作前に正しい実ディレクトリに戻してください。

```bash
# 試行環境の v1 を停止する。実行中の Claude と同じ設定ディレクトリを指定する。
d="${ISAC_GLOBAL_DIR:-$HOME/.isac}/state/runtime"
(
  set -eu
  umask 077
  mkdir -p "$d"
  test ! -d "$d/v1-control"
  tmp=$(mktemp "$d/v1-control.XXXXXXXX")
  printf 'off\n' > "$tmp"
  mv "$tmp" "$d/v1-control"
)
```

停止中は新規・再開中の v1 の案内、Stop によるブロック、編集保存、送信、期限処理、要約とバックアップの新規起動を止めます。送信済みの要求や起動済みの子は取り消せません。ターン付き CLI は終了 2（`CONFIG`）となります。従来の会話と単発 CLI は引き続き通信できます。印・送信待ち・配布版は消さずに保全してください。

原因を取り除き、対象版を点検したら次を実行します。毎回新しい世代 ID を作ります。古い会話は休止したままなので、新しい会話で試してください。制御ファイルの削除や `on initial` への書き戻しはしないでください。

```bash
# 停止した環境で点検が終わった後に実行する
d="${ISAC_GLOBAL_DIR:-$HOME/.isac}/state/runtime"
(
  set -eu -o pipefail
  umask 077
  test -f "$d/v1-control"
  test "$(cat "$d/v1-control")" = off
  id=$(LC_ALL=C od -An -tx1 -N16 /dev/urandom | tr -d ' \n')
  [[ "$id" =~ ^[0-9a-f]{32}$ ]]
  tmp=$(mktemp "$d/v1-control.XXXXXXXX")
  printf 'on %s\n' "$id" > "$tmp"
  mv "$tmp" "$d/v1-control"
)
```

復帰後も、停止前の会話とそのターン付き CLI は使えません。元の版の送信役が復帰後に起動すると、停止前の利用報告も処理します。停止期間も期限に含め、最終更新から 8 日以上の分は破棄し、24 時間を超えた未確定分は確定します。再送前に宛先と本人を確認し、送信禁止の分は送りません。

### Hook の経路と再開時の注意

既定は従来の経路（`legacy`）です。配布後、制御が有効なときは新しい会話の開始時（`startup`）に経路とプロジェクトの起点を `~/.isac/state/runtime/routes/` に記録します。`ISAC_RUNTIME=v1` は開発中の試験用です。配布版は発言・編集・Stop・利用報告を処理します。普段の会話では指定しないでください。セッション開始時は手元の本人のキャッシュがあるときだけ接続先のプロジェクトを表示し、更新の知らせにも手元の情報だけを使います。

試行中の Hook が案内する `--session <参照>`（`--session=<参照>` も可）は Node 24 以上で使えます。ソースを移動した後や更新後も、会話を開始した版で `find`・`read`・`report`・`none` を処理します。起点の外や本人が異なる場合は拒否し、経路や版を確認できないときも単発には切り替えません。`save` は単発で実行してください。

試行の確認記録は人が確認した組だけを `$ISAC_GLOBAL_DIR/state/runtime/trial-record.json` に書きます。Hook は読み取り専用です。`ISAC_V1_TURN_CLI=1` と `ISAC_V1_TRIAL_PROFILE` による一意の指定、信頼・起点・版・許可・実行ファイル・操作ごとの書式・Stop 登録の確認がそろわない場合は summary になります。

- 指定が未知の値なら、共通スクリプトが使えるときは従来の経路として扱い、ログが有効なら `UNKNOWN_RUNTIME` を記録します。未導入で共通スクリプトだけがあり、明示的に v1 を選んだ場合は開始時に理由を表示し、記録を作りません。
- 同時に開始した場合は、最初に公開できた記録に従います。起点は `CLAUDE_PROJECT_DIR` の実体パスで照合します。サブディレクトリや同じ起点を指すシンボリックリンクからの再開も同じ扱いです。
- 再開時は環境変数や `current` が変わっても記録に従います。v1 は開始時の版と制御の世代を使います。別の起点、読めない記録、版の消失、非常停止では旧経路に切り替えません。開始時に版や Node を確認できないと `v1-paused` になり、非常停止中を除き自動要約だけが従来どおり動きます。
- 経路の記録は自動で消しません。手で消すと未固定の会話と区別できません。停止中に始めた会話も未固定です。解除後も `ISAC_RUNTIME=v1` のまま再開すると送信しませんが、指定を外すと従来の経路で送信する場合があります。
- 配布先の `hooks/_runtime_route.sh` が読めないと、未導入を確認できて指定が空か `legacy` の場合だけ従来の経路を使います。この条件を満たさない場合はログが有効なら `ROUTE_LIB_UNAVAILABLE` を記録します。導入済みなら `isac update` で共通スクリプトを復旧してください。

### isac memory（Claude 以外から記憶を使う）

Claude Code の設定・セッション・フックが無くても、プロジェクトの記憶を引いて読み、知見を保存できる単発のコマンド。
標準入力に要求（v1 の JSON）を 1 件渡すと、標準出力に応答 1 件と改行だけを出す（ログは標準エラーに 1 行。鍵・本文・検索語は出さない）。
接続先・API キーは `isac-memory-url`・`isac-curl` と同じ順で決め、プロジェクトは今のディレクトリから親へたどった `.isac.yaml` の `project_id`（保存はこれが要る）。
ただし Bash 側のコマンドより厳しく、次のときは送らずに `CONFIG` で止まる: 接続先の URL が `http://`・`https://` でない、利用者名・パスワード・クエリ（`?`）・フラグメント（`#`）を含む。一番近い `.isac.yaml` が読めない・リンク切れ・同じ名前のディレクトリ（親の階層の `.isac.yaml` に進んで、別のプロジェクトに保存しないため）。`~/.isac/config.yaml` も、値を取りに行くとき（環境変数と `.isac.yaml` で決まらないとき）に、読めない・リンク切れ・ディレクトリなら止まる（無いだけなら値なしとして扱う）。

**準備（一度だけ）**: ホストに Node 24 以上を入れ、ISAC のソースでビルドする。コマンドは `npm` を動かさない。ISAC を更新して生成物と合わなくなったら、
`CONFIG`（終了 2）で再ビルドを案内する。Node が無い・古い、ビルドしていないときも `CONFIG` で、ほかの `isac` のコマンドと Claude Code での使い方は今までどおり動く。

```bash
cd ~/isac/packages && npm ci && npm run build   # packages/dist/ に cli.mjs・mcp.mjs などを作る（npm test で型検査とテスト）
```

```bash
# 場面で記憶の見出しと ID を引く（場面: design・build・test・review・release・investigate・operate）
printf '%s\n' '{"v":1,"op":"find","input":{"scenes":["design"],"query":"記憶の取得を共通化する"}}' | isac memory --json --agent codex

# ID で全文を読む
printf '%s\n' '{"v":1,"op":"read","input":{"id":"<ID>"}}' | isac memory --json

# 知見を保存する（type は knowledge か work。headline・category・tags・scenes も必ず付ける。本文・見出しは機密情報のフィルターを通してから送り、フィルターが動かなければ送らない）
printf '%s\n' '{"v":1,"op":"save","input":{"type":"knowledge","content":"…","headline":"…","category":"test","tags":["agent-runtime"],"scenes":["test"]}}' | isac memory --json
```

終了値は 0（成功）、2（入力・設定の誤り・未提供の操作）、3（認証・権限・見つからない）、4（つながらない・回数制限。やり直してよい）、5（そのほかの失敗。
保存の結果が分からない `WRITE_UNKNOWN` は、検索で確かめるまで送り直さない）。`--agent` は記録用（既定 `cli`）。要求と応答の形は
[docs/superpowers/specs/2026-12-14-agent-runtime/interfaces/operations.md](docs/superpowers/specs/2026-12-14-agent-runtime/interfaces/operations.md)。

### isac mcp（MCP で記憶を読む）

`isac mcp serve --stdio` は、記憶の検索 `memory_find` と全文取得 `memory_read` の 2 つのツールを、MCP の標準入出力で渡す。中身は `isac memory` と同じ処理で、結果・権限・エラーの分類も同じ
（MCP だけの違いは [interfaces/operations.md](docs/superpowers/specs/2026-12-14-agent-runtime/interfaces/operations.md) の「実行元 `mcp` と CLI との差」）。

> 実機で合格したホストは **Claude Code 2.1.355 だけ**（2026-12-23、Linux のコンテナの中。[記録](docs/superpowers/specs/2026-12-14-agent-runtime/verification-p04.md)）。**Codex CLI 0.178.0 は対象外**（Codex を終えた 1 秒後もサーバーが残り、終了の条件を満たさなかったため。Codex からは下の「Codex で使う」の `isac memory` を使う）。
> `isac install`・`update`・`init` は、このサーバーを登録しない。使う人が、プロジェクトごとに登録する。

**Claude Code への登録**: 先に、下の「準備」のビルドを済ませる。対象のプロジェクトのディレクトリで流す（`--scope local` は、自分の、そのプロジェクトだけに効く）。パスはどちらも絶対パスにし、API キーは書かない。

```bash
claude mcp add --scope local --transport stdio isac-memory -- <isac の絶対パス> mcp serve --stdio --project-dir <プロジェクトの絶対パス>
```

**切戻し**: 同じディレクトリで登録を外し、`isac memory` を使う。端末に状態を残さないので、ほかの掃除は要らない。

```bash
claude mcp remove isac-memory --scope local
```

> ⚠️ 実機で動かしたのは試験用の起動スクリプトからで、この 2 つのコマンドは公式資料の形に合わせただけ（未検証）。通常の `isac` のリンクからの起動は、自動試験で確かめた。

- **準備**: `isac memory` と同じ（Node 24 以上と、ISAC のソースでのビルド。`packages/dist/mcp.mjs` もここで作られる）。ISAC を更新したらビルドし直し、ホストからつなぎ直す（動いているプロセスは起動したときのコードのまま）。
- **対象のプロジェクト**: 起動した場所（`--project-dir` があればその絶対パス）から親へたどった `.isac.yaml` の `project_id` に固定する。`.isac.yaml` が無ければ起動しない（`isac memory` と違い、`default_project` は使わない）。別のプロジェクトを引くには、別に起動する。
- **読める記憶**: `memory_read` は、同じ接続の `memory_find` が返した ID だけを受ける。つなぎ直したら引き直す。
- **アクセス数**: `memory_read` は記憶を書き換えないが、`isac memory` の `read` と同じく、Memory Service のアクセス数（`access_count`）を増やす。
- **保存**: できない（`memory_store` は未提供。別に承認を得てから作る）。保存は `isac memory` かスキルで行う。
- **つながらないとき**: 起動時に Memory Service で本人を確かめるので、届かなければ起動に失敗する。使っている間に設定・鍵の持ち主・チームが変わったときも、接続を閉じる。直した後の再接続は手で行う（Claude Code は `/mcp` の Reconnect）。
- **止め方**: v1 の非常停止（`v1-control`）の対象外。止めるときは、ホストの登録を外す。
- 対応する MCP の版は 2025-11-25 だけ。標準エラーには、操作名・結果のコード・所要時間だけを出す（検索語・本文・ID・鍵・URL・パスは出さない）。

### Codex で使う（isac init --agent codex）

Codex でも、Claude Code と同じプロジェクトの記憶を引いて、知見を保存できる。Codex は `AGENTS.md` を読むので、そこに ISAC の指示（`isac memory --json --agent codex` の使い方）を入れる。
Claude のスキルが保存した記憶を Codex が読み、Codex が保存した記憶を Claude のスキルが読める（同じ Memory Service・同じプロジェクト ID を使うため）。

**準備**: Node 24 以上を入れ、ISAC のソースでビルドする（上の「isac memory」と同じ。`packages/dist/init.mjs` もここで作られる）。

```bash
cd ~/isac/packages && npm ci && npm run build
```

**使い方**: Codex で使いたいプロジェクトのディレクトリで流す。

```bash
isac init --agent codex --dry-run   # 先に、書くパスと AGENTS.md の差分だけを見る（何も書かず、外部と通信しない）
isac init --agent codex             # AGENTS.md に区画を入れる
isac init --agent claude,codex      # Claude 向けの設定と、AGENTS.md の両方
```

- `--agent` を付けた init は、`claude` だけでも（`--dry-run` でも）Node 24 以上とビルド済みの `packages/dist/init.mjs` が要る（新しく作る `.isac.yaml` の ID を `isac memory` と同じ検査に通し、既存の `.isac.yaml` を同じ読み方で読むため）。Node が無い・古い、生成物が無い、生成物がソースと合わない（ISAC を更新した後にビルドしていない）ときは、何も書かずに終了 2。素の `isac init` は Node を要さない。
- `--dry-run` は、Claude 向けに作るディレクトリ・張るリンク・消す ISAC の古いリンク（`~/.isac/` の中の、もう無い項目を指すリンク切れ）も出す。決め方は実行と同じで、ISAC の外を指す利用者のリンクは消さない。
- 書く前に、Claude 向けに作るディレクトリ（`.claude` と `hooks`・`skills`・`agents`・`workflows`）と書くファイル（設定・`.isac.secrets.yaml.example` など）が使えるか（ディレクトリが通常のファイルになっていないか、書けるか）を確かめ、使えなければパスと理由を出して何も書かずに終了 1（`--dry-run` でも同じ）。
- `.isac.yaml` が無ければ作り、あれば書き直さない。ID は実行したディレクトリの `.isac.yaml` の `project_id` を使う（親のディレクトリのものは使わない。`isac init <ID> --agent codex` で ID を渡したときは、`.isac.yaml` の ID と同じであること）。
- `--agent codex` だけなら、`.claude/`・`~/.claude.json`・`~/.codex/` には触れない。
- 管理するのは `AGENTS.md` の行頭の `<!-- isac:memory:start v1 -->` から `<!-- isac:memory:end -->` までだけ。区画の外は 1 バイトも変えない。2 回目以降は差分が出ないか、区画だけが更新される。
- 次のときは、何も書かずに理由を出して終了する: 片側だけの印・区画が 2 つ以上・区画が手で編集されている・`AGENTS.md` がシンボリックリンクやハードリンク。子ディレクトリの `AGENTS.md`（例 `web/AGENTS.md`）には触れない。
- 区画に入れる指示は、場面（7 つ）と分類の一覧、保存の例を含む。接続先の URL・鍵・ユーザー固有のパスは入れない。

**戻し方**: 区画が手で編集されていなければ、区画と、追記で足した区切りだけを取り除く。区画の後ろに何も足されていなければ、元のバイト列に戻る（元が無かったファイルは消える）。

```bash
node ~/isac/packages/dist/init.mjs agents-md --root . --remove
```

`init.mjs` は、生成物とソースのハッシュが合わないと終了 2 になる（ISAC を更新した後など）。そのときは `~/isac/packages` で `npm run build` を流し直す。

**Codex から Memory Service への接続**: `isac init` は `~/.codex/config.toml` を書き換えない。Codex の sandbox からは Memory Service に届かないことがあるので、接続の設定は各自で行う。
届かないとき、`isac memory` は `UNAVAILABLE` を返し、Codex は記憶を使わずに作業を続ける（`AGENTS.md` の区画にそう書いてある）。

**ファイルシステム全体の読み取り（`":root" = "read"`）と、接続先を限らないネットワークを組み合わせた権限は使わない。** API キーのある `~/.isac/config.yaml` を含め、手元のどのファイルでも読めて、どこへでも送れる設定になるため。
次のように、読むファイルと接続先を絞った名前付きの権限プロファイルを使う（2026-12-14 の実機の試験で、Codex の対話セッションから記憶の検索・全文取得・保存を確かめた構成。TOML の書き方は、同じ日に `codex sandbox` で確かめた。記録は `docs/superpowers/specs/2026-12-14-agent-runtime/verification-p02.md` の §3.1）。

```toml
# ~/.codex/config.toml（プロファイルの名前は自由。ここでは isac）
default_permissions = "isac"   # 対話の codex でこのプロファイルを使う（実機の試験は起動時の -c 指定で確かめた。codex sandbox では -P isac）

[features]
network_proxy = true           # これが無いと、下の domains の制限が効かない

[permissions.isac.filesystem]
":minimal" = "read"
"<Node のインストール先>" = "read"                     # 例: nvm なら ~/.nvm/versions/node/<版>
"<プロジェクトのディレクトリ>" = "read"                 # Codex にファイルを書かせるなら "write"
"~/.isac/config.yaml" = "read"
"<ISAC のソース>/bin" = "read"
"<ISAC のソース>/packages" = "read"
"<ISAC のソース>/templates/agents" = "read"
"<ISAC のソース>/memory-service/src/core" = "read"
"<ISAC のソース>/.claude/hooks/sensitive-filter.sh" = "read"
"<ISAC のソース>/.claude/hooks/sensitive-patterns.json" = "read"
"<ISAC のソース>/docs/superpowers/specs/2026-12-14-agent-runtime/examples/operations.json" = "read"

[permissions.isac.network]
enabled = true

[permissions.isac.network.domains]
"<Memory Service のホスト名>" = "allow"    # 許可するのはこの 1 件だけ
```

- 機密情報の検出の定義は `sensitive-patterns.json`（`sensitive-filter.sh` が読む）。前から使っている人は、上の `sensitive-patterns.json` の行を足す。足すまで、単発の `save`・`find` は `FILTER_FAILED` になる（定義を読めないと、マスクせずに送らない）。
- Codex のシェルの `PATH` に、`<ISAC のソース>/bin` と Node の `bin` を入れる。`NODE_USE_ENV_PROXY=1`（Node がプロキシを通って接続する）も要る（`codex sandbox` では Codex が自分で付けていた）。
- 注意: このプロファイルでも、許可した `~/.isac/config.yaml`（API キーを含む）は Codex から読める。鍵を Codex から隠す設定ではない。
- 確かめたのは Codex CLI 0.177.4・Linux だけ。`codex sandbox` では、許可したホストの `/health` が 200、許可していないホストは届かない（プロキシが 403 を返すか、接続できない）こと、`features.network_proxy` を外すと許可していないホストにも届くこと、許可していないファイルが読めないこと、`~` が展開されることを確かめた。
- ⚠️ 未検証: これより少ない許可で足りるか、macOS・Windows、Codex のほかの版。
- 従来の設定（`-c sandbox_workspace_write.network_access=true`）だけでは、`codex sandbox` では届かなかった。経緯は [docs/superpowers/specs/2026-12-14-agent-runtime/02-codex.md](docs/superpowers/specs/2026-12-14-agent-runtime/02-codex.md) の「Codex の実行環境と接続」。
- 接続できないときは、記憶を使わずに作業を続ける。保存できなかったときは、その旨が伝わる。保存の結果が分からない（`WRITE_UNKNOWN`）ときは、find・read で確かめるまで送り直さない。

### 使用例

```bash
# 状態確認
$ isac status
Project: my-app (.isac.yaml)
Memory Service: Connected
Memories: 15, Decisions: 3

# プロジェクト一覧
$ isac projects
 * my-app (現在)
   another-project
   old-project

# 別プロジェクトで初期化
$ cd /path/to/another-project
$ isac init
```

## アーキテクチャ

```
┌─────────────────────────────────────────────────────┐
│                Claude Code CLI                       │
│  ┌───────────────────────────────────────────────┐  │
│  │ Hooks（~/.isac/hooks/ または .claude/hooks/）   │  │
│  │  - on-session-start.sh: 起動時ステータス表示   │  │
│  │  - on-prompt.sh: 記憶を場面で引く案内（要約も） │  │
│  │  - on-auto-summary.sh: 自動要約のきっかけ      │  │
│  │  - memory-backup.py: 記憶のバックアップ        │  │
│  │  - post-edit.sh: 編集の記録を保存（※）         │  │
│  │  - resolve-project.sh: プロジェクトID解決      │  │
│  │  - sensitive-filter.sh: 機密情報マスキング     │  │
│  ├───────────────────────────────────────────────┤  │
│  │ Skills（~/.isac/skills/ または .claude/skills/）│  │
│  │  - /isac-pr-review: PRレビュー                 │  │
│  │  - /isac-memory: 記憶管理                      │  │
│  │  - /isac-decide: 重要決定の記録                │  │
│  │  - /isac-suggest: Skill提案                    │  │
│  │  - /isac-save-memory: 保存形式提案             │  │
│  │  - /isac-todo: 個人タスク管理                  │  │
│  │  - /isac-later: タスク素早く追加               │  │
│  └───────────────────────────────────────────────┘  │
└──────────────────────┬──────────────────────────────┘
                       │
                       ▼
┌─────────────────────────────────────────────────────┐
│  Memory Service (Docker)                             │
│  ┌─────────────┐ ┌─────────────┐ ┌─────────────┐   │
│  │   Global    │ │    Team     │ │   Project   │   │
│  │  Knowledge  │ │  Knowledge  │ │   Memory    │   │
│  └─────────────┘ └─────────────┘ └─────────────┘   │
│  - 全体共有       - チーム共有     - プロジェクト固有 │
└─────────────────────────────────────────────────────┘
```

> ※ post-edit.sh は自動要約が無効のときだけ編集の記録（「X を編集」）を保存する。この記録はプロンプトに注入する記憶には入れない（検索では引ける）。

> 既定（`isac init` で用意したプロジェクト）では、on-prompt.sh は発言の印と `isac-memory-report find` の呼び方だけを出し、Claude が作業の場面を選んで、場面に合う記憶の見出しと ID を引く
> （要る記憶は全文を読み、使ったかを報告する。同じ会話で出した見出しは、次の `find` では出さない）。用意が無いプロジェクトと `context_mode: summary` では、
> プロンプトに一致した記憶だけを要約で注入する（一致が無い層は空。一致の弱い記憶はしきい値で落とす。同じセッションで一度注入した記憶は、次のプロンプトからは入れない）。仕組みは [docs/MEMORY_SERVICE.md](docs/MEMORY_SERVICE.md) の「データフロー」。

> **Agents / Workflows**: 上記の Skills に加え、`~/.isac/agents/`（サブエージェント定義: memory-classifier ほか）と
> `~/.isac/workflows/`（マルチエージェントWorkflow: `isac-pr-review-issues`）が配布されます。Workflow は `/isac-pr-review` の手順の途中で呼ばれる部品で、直接は呼びません。

## 記憶の階層

| Scope | 内容 | 共有範囲 |
|-------|------|----------|
| Global | 全体で共有すべきナレッジ | 全員 |
| Team | チーム固有のナレッジ | チームメンバー |
| Project | プロジェクトの決定事項・作業履歴 | プロジェクト参加者 |

有効期限はスコープではなく種類で決まる: 決定（decision）と知見（knowledge）は期限で消えず、保存から1年で「要確認」の印が付く
（注入されるときに表示され、その話題で作業した人が確かめる）。作業（work）は30日。todo は未完了の間は期限なし、完了にしてから30日。

## プロジェクト設定

### ローカル設定（推奨）

プロジェクトルートに `.isac.yaml` を作成:

```yaml
# .isac.yaml
project_id: my-project
team_id: my-team  # オプション
```

### グローバル設定

`~/.isac/config.yaml`:

```yaml
# ~/.isac/config.yaml
version: 1

# Memory Service URL
memory_service_url: http://localhost:8100

# Memory Service の API キー（Memory Service で認証を有効にしているとき。このファイルは本人だけが読める 600 にする）
# memory_api_key: isac_xxxxxxxx         # 環境変数 ISAC_MEMORY_API_KEY があればそちらを使う

# デフォルトプロジェクト（オプション）
# default_project: my-project

# Team ID（チームナレッジ共有用）
# team_id: my-team

# 自動要約（作業の区切りごとに、裏で別の Claude が会話の記録を要約して記憶に残す。既定は無効）
# auto_summary_enabled: true
# auto_summary_model: sonnet            # 省略時は Claude Code の既定のモデル
# auto_summary_include_headless: false  # 人の発言が無い会話（claude -p など）も要約するか

# 記憶のデータベースの自動バックアップ（セッション開始時に24時間ごと。既定は有効）
# memory_backup_enabled: false          # 止めるとき
# memory_backup_keep: 14                # 残す世代の数
```

**自動要約**（[docs/DESIGN_auto_summary.md](docs/DESIGN_auto_summary.md)）: 有効にすると、Stop（作業の区切り。編集3回・発言5回・10分のどれかで間引く）、
コンテキストの圧縮の直前、セッションの終わりに、会話の記録の未処理の部分を別の Claude（`claude -p`）が読み、話題ごとの記憶
（`source: auto-summary`）として保存する。対象は人の発言がある会話（ターミナル・Remote Control など）で、`/code-review` の中のようなヘッドレスの `claude -p` の会話は要約しない。プロジェクトに依らないツールや環境の知見（Claude Code・シェル・git の挙動など）は
全プロジェクト共有（global）にし、それ以外はプロジェクトの記憶にする（PR・チケット番号やプロジェクト名を含むものは必ずプロジェクトの記憶）。同じ話題の続きは同じ記憶を育て、セッションの終わりに確定する。人名・顧客の情報・
社内データの中身は書かせない。「PR #N はマージ済み」「次は〜」のような経過の報告も書かせず、今の仕組みとその理由を書かせる（すぐ古くなるため）。まだ決まっていない構想・企画の話も書かせない（注入されると確定した前提として読まれるため。本人の todo に置く）。書くときに既存の記憶と突き合わせ、同じ内容は保存せず、覆った AI の記憶は置き換え、
食い違う人の記憶（決定を含む）には「要確認」の印を付ける（置き換え・印付けは、別の Claude が会話の記録とリポジトリで裏を取ったものだけ）。
ログは `~/.isac/logs/auto-summary.log`（1回あたりのトークン数も記録）。セッション開始時に、直近24時間の自動整理の件数と、要約の回数・入力と出力のトークンの合計が1行で出る（照合の候補が上限に近づいたときも1行で知らせる。`isac status` にも出る）
（`/isac-memory changes` で一覧、`/isac-memory review` で要確認の記憶、`/isac-memory audit` で抜き取りの監査。監査は置き換え・
要確認の印付け・全体共有への保存が対象で、全体共有への保存は全プロジェクトに注入されるので分けて誤りの率を数える）。
有効にした後、既存のプロジェクトでは `isac init` を再実行してフックを登録する。有効にしている間は、post-edit による編集の記録
（「X を編集」）は保存しない（作業の中身は自動要約が書くため）。

## チーム開発での使用

### 共有サーバーモード

手順の全体と、共有する前に知っておくこと（誰がどの記憶を読めるか、`global` の記憶は全員に注入されること、自動要約で会話の
内容が共有されること、機密情報のフィルタが伏せられないもの）は [docs/TEAM_SHARING.md](docs/TEAM_SHARING.md) にまとめてある。

1. Memory Serviceを共有サーバーにデプロイする。**先に認証を有効にしてから**（下の「認証」）、`docker-compose.yml` の待ち受けを
   `127.0.0.1:8100:8000` から公開する形（例 `8100:8000`）に変える。既定はこのマシン自身からしか届かない設定で、認証なしの
   Memory Service はキーを送らない呼び出しをすべて管理者として扱うため、認証なしで公開すると同じネットワークの誰でも記憶の
   読み書き・削除やユーザーの作成ができてしまう
2. 各メンバーの `~/.isac/config.yaml` でURLを設定（フック・スキル・サブエージェント・自動要約・`isac` コマンドのすべてがこの値を読む。環境変数は要らない）:

```yaml
memory_service_url: http://shared-server:8100
team_id: my-team
```

3. 各プロジェクトで同じ `project_id` を使用:

```yaml
# .isac.yaml
project_id: shared-project
team_id: my-team
```

### 誰が何を記録したか

Memory Serviceは各記憶に `created_by` を記録します。
`/admin/audit-logs` APIで監査ログを確認できます。

> 認証が無効（既定の `REQUIRE_AUTH=false`）で API キーも送っていないときは、全員の操作が `anonymous` として記録される。
> チームで共有するなら、認証を有効にし、メンバーごとに API キーを配る（下の「認証」）。

## セキュリティ

### 機密情報フィルター

以下のパターンは自動的にマスキングまたはスキップされます:

- `.env`, `.env.*` ファイル
- `*.pem`, `*.key` ファイル
- `credentials.*`, `secrets.*` ファイル
- APIキー、パスワード、トークンのパターン（AWS・GitHub・Slack・Notion・Context7・Anthropic・OpenAI・Stripe・Google・ISAC の
  Memory Service のキー、秘密鍵、JWT、資格情報入りの URL など）

自動要約は、保存の前に必ずこのフィルタを通す（フィルタが無い・失敗したときは保存しない）。パターン照合なので、顧客名・個人名・
社内の固有名詞のような形の決まっていない機密は伏せられない（[docs/TEAM_SHARING.md](docs/TEAM_SHARING.md)）。

### 認証（オプション。チームで共有するサーバーでは必須）

既定（`REQUIRE_AUTH=false`）では、API キーを送らない呼び出しはすべて管理者として扱われる（手元だけで使う前提）。そのため
`docker-compose.yml` は、このマシン自身からしか届かない `127.0.0.1:8100` で待ち受ける。

Memory Serviceで認証を有効化:

```bash
# docker-compose.yml
environment:
  - REQUIRE_AUTH=true
  - ADMIN_API_KEY=your-admin-key
```

認証を有効にしたら、メンバーごとに次を行う:

```bash
# 1. ユーザーを作り、API キーを受け取る（キーはこのときだけ表示される）
curl -X POST http://shared-server:8100/admin/users -H "X-API-Key: your-admin-key" \
  -H "Content-Type: application/json" -d '{"id": "alice@example.com", "team_id": "my-team"}'   # ID はメールアドレスの形

# 2. 書き込むプロジェクトのメンバーにする（メンバーでないプロジェクトには書けない）
curl -X POST http://shared-server:8100/projects/shared-project/members -H "X-API-Key: your-admin-key" \
  -H "Content-Type: application/json" -d '{"user_id": "alice@example.com", "role": "member"}'
```

3. 本人の `~/.isac/config.yaml` に `memory_api_key: <受け取ったキー>` を書き、`chmod 600 ~/.isac/config.yaml` にする
   （または環境変数 `ISAC_MEMORY_API_KEY`）。ISAC のフック・スキル（`isac-curl`）・自動要約・`isac` コマンドは、キーがあれば
   `X-API-Key` ヘッダを付けて Memory Service を呼ぶ（キーはコマンドラインに載せない）。

## ディレクトリ構成

```
isac/
├── bin/
│   ├── isac                    # メインCLI
│   ├── isac-curl               # Memory Service を呼ぶ curl（API キーがあれば X-API-Key を付ける。スキル・サブエージェントのコード例はすべてこれを使う）
│   ├── isac-memory-url         # Memory Service の URL を出す（環境変数 → config.yaml → 既定の順。スキル・サブエージェントはこれで URL を取る）
│   └── isac-memory-report      # 記憶を場面で引く（find）・見せた記憶のうち、使った・使わなかった・読まなかったものを Claude が報告するコマンド（手元に残し、フックが Memory Service に送る）
├── .claude/
│   ├── settings.json           # Hooks設定（MCPサーバーは~/.claude.jsonで管理）
│   ├── hooks/
│   │   ├── _log.sh             # 共有ログ関数
│   │   ├── _memory.sh          # Memory Service を呼ぶ共通関数（API キーを付ける isac_curl）
│   │   ├── _injected.sh        # 注入した記憶の ID をセッションごとに覚える共通関数（~/.isac/state/context-injected/）
│   │   ├── on-session-start.sh # セッション開始時の軽量ステータス表示（compact/clear/startup で注入の覚え書きを数え直す。場面で引く形のときは記憶の報告の決まりも出す）
│   │   ├── _memory_report.sh   # 記憶の報告の状態を手元に覚える共通関数（~/.isac/state/memory-report/）
│   │   ├── on-prompt.sh        # 記憶の案内（既定は発言の印と find の呼び方だけを出し、記憶は Claude が場面で引く。isac init で用意したプロジェクトでだけで、ほかは一致した記憶を要約で注入。同じセッションで注入済みの記憶は exclude_ids で外す）
│   │   ├── on-stop-memory-report.sh # Stop で記憶の報告を確かめ、無ければ 1 回だけ書き足させる
│   │   ├── memory-report-send.sh # 記憶の報告を Memory Service に送る（裏で動く）
│   │   ├── on-auto-summary.sh  # 自動要約のきっかけ（ワーカーを裏で起動）
│   │   ├── auto-summary-worker.py # 自動要約のワーカー
│   │   ├── memory-backup.py    # 記憶のデータベースのバックアップ（isac backup・自動バックアップ）
│   │   ├── post-edit.sh        # 編集の記録を保存（自動要約が無効のときだけ。注入には使わない）
│   │   ├── resolve-project.sh  # プロジェクトID解決
│   │   ├── sensitive-filter.sh # 機密情報フィルター
│   │   └── sensitive-patterns.json # 機密情報の検出の定義
│   ├── skills/                 # Skill定義（isac-pr-review / isac-memory / isac-decide / isac-suggest /
│   │   │                       #   isac-save-memory / isac-todo / isac-later）
│   │   └── <skill-name>/SKILL.md
│   ├── agents/                 # サブエージェント定義
│   │   ├── memory-classifier.md
│   │   ├── memory-editor.md
│   │   └── memory-searcher.md
│   └── workflows/              # マルチエージェントWorkflowスクリプト
│       └── isac-pr-review-issues.js  # /isac-pr-review の部品（/code-review を補う多レンズ＋独立検証）
├── docs/                       # 設計・ガイド
│   ├── archive/                # 廃止した機能の設計書（経緯として残すだけ。今の動きの根拠にしない）
│   ├── superpowers/            # Superpowers で作った設計（specs/）と計画（plans/）
│   ├── DESIGN_memory_api_v2.md # Memory Service の API の見直し（出どころ・版の履歴・key での保存・/batch）
│   ├── DESIGN_auto_summary.md  # 自動要約と記憶の棚卸し
│   ├── DESIGN_memory_service_ts.md # Memory Service の TypeScript への書き直し（設計と経緯）
│   ├── EVAL_context.md         # 記憶の注入の評価（やり方と測定結果）
│   ├── MEMORY_SERVICE.md
│   ├── TEAM_SHARING.md         # チームで Memory Service を共有する手順
│   └── TEST_DESIGN_GUIDE.md
├── memory-service/
│   ├── docker-compose.yml
│   ├── docker-compose.test.yml
│   ├── Dockerfile              # Node 24（node:24-bookworm-slim）
│   ├── package.json
│   ├── tsconfig.json
│   ├── wrangler.toml           # Cloudflare Workers + D1 で動かすときの設定
│   ├── src/
│   │   ├── app.ts              # アプリ本体（エンドポイントの登録）
│   │   ├── entry-node.ts       # Docker 版の入口（起動時のマイグレーション、HTTP サーバー）
│   │   ├── entry-worker.ts     # Cloudflare Workers 版の入口
│   │   ├── context.ts          # リクエストの処理で共有する型と道具
│   │   ├── core/               # 実行環境に依らない処理（text_match.ts = 検索の照合（日本語対応）、tokens.ts、validate.ts、auth.ts、constants.ts ほか）
│   │   ├── db/                 # DB の差し込み口（sqlite.ts・d1.ts）とマイグレーションの適用（migrate.ts）
│   │   └── routes/             # エンドポイントごとの処理
│   ├── migrations/             # スキーマの SQL（起動時に番号順に当てる）
│   ├── test/                   # 単体テストと正解データ（fixtures/）
│   └── README.md
├── packages/                   # isac memory --json と isac mcp の中身（TypeScript。client/・runtime/・cli/・mcp-server/・test/ ほか。依存とロックファイルはここで閉じる）
│   └── dist/                   # npm run build で作る生成物（cli.mjs・mcp.mjs ほか。git の管理外）
├── scripts/
│   ├── setup.sh
│   ├── eval-context.py         # 記憶の注入の評価（実際のプロンプトで、出てほしい記憶が注入されるか。--report で版ごとに集計）
│   ├── eval-context-cases.py   # 評価のケースを会話の記録から作る
│   ├── eval-context-judge.py   # 注入された記憶の要る／要らないを AI に判定させる（人の見直しも）
│   └── retag-memories.py       # 既存の記憶のカテゴリ・タグを主題で付け直す（plan で案を作り、apply で反映）
├── tests/                      # テストスイート
└── README.md

~/.isac/                        # グローバル設定
├── config.yaml
├── hooks/                      # グローバルHooks
├── skills/                     # グローバルSkills
├── agents/                     # グローバルAgents
├── workflows/                  # グローバルWorkflows
├── backups/                    # 記憶のデータベースのバックアップ（isac backup）
├── state/auto-summary/         # 自動要約の処理位置（セッションごと）
├── state/context-injected/     # セッションごとに注入した記憶の ID（同じ記憶を繰り返し注入しないため。7 日を超えたものは消す）
├── state/memory-seen/          # セッションごとに見出しを出した記憶の ID（find が同じ見出しを繰り返さないため。7 日を超えたものは消す）
├── state/memory-report/        # 記憶の報告の状態（発言ごとの印・選んだ場面・報告。送った後も約 8 日残る）
├── eval/                       # 注入の評価のケース・判定・結果（実データなので本人だけが読める）
└── logs/                       # auto-summary.log・memory-backup.log など
```

## 環境変数

| 変数 | デフォルト | 説明 |
|------|-----------|------|
| `MEMORY_SERVICE_URL` | （なし） | Memory Service の URL（`~/.isac/config.yaml` の `memory_service_url` より優先。どちらも無ければ http://localhost:8100。普段は config.yaml に書けば足りる） |
| `ISAC_GLOBAL_DIR` | ~/.isac | グローバル設定ディレクトリ |
| `ISAC_MEMORY_API_KEY` | （なし） | Memory Service の API キー（`~/.isac/config.yaml` の `memory_api_key` より優先） |
| `MEMORY_MAX_TOKENS` | 2000 | コンテキスト取得時の最大トークン数（1〜100000。範囲の外は、フックが範囲に丸める） |

## テスト

```bash
# クイックテスト
bash tests/run_all_tests.sh --quick

# フルテスト
bash tests/run_all_tests.sh

# Memory Service の単体テストのみ（Docker の中で流す。ホストに node は要らない）
bash tests/run_all_tests.sh --unit-only

# Cloudflare 版（ローカルの workerd + D1）に向けた API テスト・権限テストのみ（Docker と pytest 必要。アカウントは要らない）
bash tests/run_all_tests.sh --worker-only

# CLI テストのみ（isac memory の packages の npm ci・build・test と往復の試験を含む。Node 24 以上が要る）
bash tests/run_all_tests.sh --cli-only
```

## ライセンス

MIT

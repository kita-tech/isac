# ISAC テスト

ISAC の自動テストスイートです。

## 前提条件

- Docker が起動していること（テスト用コンテナはポート 8200・8201・8202 で自動起動されます）
- `jq` がインストールされていること
- （APIテストのみ）`pytest` と `requests` がインストールされていること
- （CLIテスト）Node 24 以上が `PATH` にあること（`packages/` の `npm ci` でパッケージを取りに行くので、ネットワークも要る）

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
> API テストを流すときは、送信役の試験専用の認証ありのサービスもポート **8202** で起動します（下の「送信役の試験」）。
> Cloudflare 版のテスト（下の「Cloudflare 版のテスト」）は、ポート **8210**（認証なし）と **8211**（認証あり）を使います。
> 管理画面のテスト（下の「管理画面のテスト」）は、ポート **8220**（Memory Service）と **5320**（管理画面）を使います。

> **別の URL のサービスに向ける**: pytest のテストは、環境変数 `ISAC_TEST_URL` で向き先を変えられます
> （例: `ISAC_TEST_URL=http://localhost:8787 pytest tests/test_memory_service.py`）。シェルのテストも同じ `ISAC_TEST_URL` です
> （`MEMORY_SERVICE_URL` は見ない。下の「個人の設定から切り離す」）。
> Cloudflare のローカル環境（`wrangler dev`）など、別の環境で動かした Memory Service に同じテストを当てるために使います
> （Cloudflare のローカル環境に向けて流すところまでは、`tests/test_service_worker.sh` が自動で行います）。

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

> **個人の設定から切り離す**: テストは、流す人の ISAC の設定を使わない。本番（Cloudflare など）に向けている人がテストを流しても、
> 本番に書き込まず、本物のキーを送らず、本物の `~/.claude.json` を変えないようにするため。
> - シェルのテスト（`test_hooks.sh`・`test_integration.sh`・`test_todo.sh`）は `tests/_isolate.sh` を読み、接続先を `ISAC_TEST_URL`（無ければ 8200）にし、
>   `ISAC_GLOBAL_DIR` を一時的なディレクトリにし（`~/.isac/config.yaml` の `memory_service_url`・`memory_api_key` を読まない）、
>   記憶の報告の送信役を止め（`ISAC_SKIP_USAGE_SEND=1`）、
>   `ISAC_MEMORY_API_KEY`・`NOTION_API_TOKEN`・`CONTEXT7_API_KEY` を消す。`test_hooks.sh` の `isac init` は一時的な HOME で動かす
>   （`claude plugin list`・`claude mcp add` が本物の `~/.claude.json` を読み書きするため）。`test_cli.sh` は全体を一時 HOME で流し、同じ環境変数を消す
> - pytest のテストは `tests/conftest.py` が、同じ環境変数（と `MEMORY_SERVICE_URL`）を消し、`ISAC_GLOBAL_DIR` を一時的なディレクトリにする
> - テストを足すときは、`~/.isac` やキーの環境変数に頼らない（要るなら、テストの中で一時的なディレクトリに作る）

## テスト実行

### クイックテスト（推奨）

pytest不要。Hookと統合テストのみ実行。

```bash
bash tests/run_all_tests.sh --quick
```

### フルテスト

全テスト（API + Hook + 統合 + 管理画面など）を実行。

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

# Memory Service の単体テストのみ（型検査を含む。Docker の中で流すので node は不要）
bash tests/test_service_unit.sh

# Cloudflare 版（workerd + D1）に向けた API テスト・権限テストのみ（Docker と pytest 必要。node は不要）
bash tests/test_service_worker.sh

# 管理画面（web/）の単体テストと通しのテスト（Playwright）のみ（Docker と node 必要。bash tests/run_all_tests.sh --web-only と同じ）
bash tests/test_web.sh
```

## テスト内容

### Hookテスト (`test_hooks.sh`)

| テスト項目 | 内容 |
|-----------|------|
| resolve-project.sh | ローカル設定読み込み、Team ID取得、デフォルト動作、Typo検出 |
| sensitive-filter.sh | APIキー検出、パスワード検出、AWS認証情報、DB URL、安全なテキスト、定義（`sensitive-patterns.json`）が無い・壊れているときは終了 3・標準出力なし、リンク経由で実体の隣の定義を読む |
| on-prompt.sh | コンテキスト出力、警告表示 |
| 注入の覚え書き（`_injected.sh`） | 同じセッションで同じ記憶を繰り返さない、危険・壊れた・読めない状態ファイル、古いサーバー、POST が失敗して GET に戻るときの `exclude_ids`、一部だけ見せた記憶（本文が長い・要約・`abridged`）への ID と全文の読み方の添え書き、compact/clear/startup での数え直し（resume は残す）、最後の書き換えから 7 日を超えたファイル（`find -mtime +7`）の掃除、stdin の扱い |
| 場面で引かせる案内（`on-prompt.sh`・`context_mode`） | 既定は言葉での索引を出さず、発言の印・鉄則・`find` の呼び方・場面の一覧だけを出す、印が状態の最新と一致、関係する自分の todo は全文で出し、その ID だけを注入の覚え書きに足す（一部だけ見せた・要確認の todo には読み方・確かめ方を添える）、`/context` は todo のためだけに 1 回呼ぶ（アクセスを記録させない・失敗しても案内は出す・遅くても 5 秒以内。`/health` が応答しなくても 5 秒以内）、背景の通知の発言では何も出さず前の発言の印にも触れない（`summary` では今までどおり）、`summary`・環境変数が設定に勝つ・知らない値は `index`、自動要約のワーカーの中では出さない、セッション ID が無い・危険なら何も求めない、`_memory_report.sh` が無い・`find` の関数が無い古いものなら要約の注入で止まらない、`isac status` の発言には出さない、時間、用意（Stop のフックの登録と許可の置き場所の組み合わせ・壊れた settings・`ISAC_CONTEXT_MODE=index` でも用意が無ければ要約・`isac-memory-report` が呼べない（PATH にも `~/.local/bin` にも無い・実行できない）なら要約・プロジェクトが HOME でもフックを数える・`CLAUDE_PROJECT_DIR` が無ければ今のディレクトリ・理由のログ）、前の発言が確定していなければ、報告があるときだけ始めに確定する（reported・forced・報告が無ければ確定せず最新の印から外すだけ・外した印にも後から報告を書ける・確定済みは書き換えない・場面で引く印も・`summary` の発言でも）、作った印がほかの発言の印とぶつかったら作り直す、送信を止めている発言に送らない印を付ける |
| 記憶の報告の状態（`_memory_report.sh`） | 危険なセッション ID・印・記憶の ID の拒否、状態の書き込みと読み取り、同じ印の記録は上書きせず 1 を返す、最新の印を消す、印の発行、古い状態の掃除、場面で引く印（見せた ID が空）の扱い（`is_find`・`found`・`add_found`・`exempt`・`turn_ids`・確定）、並列の `add_found`（印ごとの鍵）、見出しを出した記憶の覚え書き（`seen`。何百件あっても取りこぼさない） |
| Stop の報告の確認（`on-stop-memory-report.sh`） | reported・forced・missing の判定、報告が無ければ 1 回だけ止める（`find` を呼んでいなければ `find` の、呼んでいれば報告の呼び方を出す。止めたかは自分の `.blocked` だけで決める。`stop_hook_active` が true でも自分がまだ止めていなければ止める。一度止めた印は `stop_hook_active` が false でも 2 回止めない）、空の報告・`find` で記憶を出せずに外した印は止めない、古い形の印（索引の ID を持つ）は今までどおり、`unread` を注入の覚え書きに足さない、確定した後の Stop は何もしない、ワーカーの中・空の入力・危険なセッション ID では何もせず 0 |
| 報告の送信（`memory-report-send.sh`） | 偽の Memory Service に向けて、送る中身（状態・結果・選んだ場面と合った記憶。古い形の印は見せた ID すべて）、`none`・`find` を呼ばずに `missing` の発言も送る、二度送らない、確定していない発言は送らず 24 時間たてば `interrupted`、失敗（500・404・401・つながらない・壊れた応答）は残して送り直す、断られた発言は送り直さない、検査から外した印は送らない、422 は 1 件ずつ、接続先の違う発言・壊れた発言は飛ばす、20 件ずつ、前の発言で出した記憶の use・skip も送る、`matched` は 500 件・`items` は 100 件まで、ワーカーの中・`ISAC_SKIP_USAGE_SEND=1` では送らない、応答が遅くても Stop のフックが待たない、セッションの始めの拾い直し、送信役が `~/.isac/hooks` にだけある・どこにも無いとき。最後に本物のテスト用の Memory Service に送って集計に出ることを見る |
| 記憶の報告の決まり（`on-session-start.sh`） | `context_mode` が `index` で、プロジェクトが用意をしているときだけ出す（場面の一覧つき。`summary`・用意の無いプロジェクト・`find` の関数が無い古い `_memory_report.sh`・Memory Service につながらないときは出さない）。見出しを出した記憶の覚え書き（`memory-seen`）を compact・clear・startup で消し、resume では残し、古いものは消す |
| 場面で記憶を引く（`isac-memory-report find`・`unread rest`） | 偽の Memory Service に向けて、出力（見出しと ID・要確認の印・前に出した分の件数）、送る中身（場面・作業内容・セッション）、引数の順・区切り、同じ会話の 2 回目と同じ印の 2 回目、`none`・0 件・失敗（作業を止めず、印を検査から外す。理由と直し方を出し、ログには状態コードだけを残す）、確定した印は断る、誤り（終了 1・直し方と場面の一覧・何も送らない）、特殊文字・長い作業内容・見出しが長いとき（24,000 バイトで止め、続きを次の find で出す）、送信を止めている印、前に出した ID は `use`・`skip` にだけ書ける、`unread rest`、古い形の印・古い `_memory_report.sh`（呼び方の関数が無くても、7 つの場面を出す） |
| post-edit.sh | メモリ記録、機密ファイルスキップ、エラーハンドリング、機密情報のフィルターが失敗した・結果を読めないときは保存しない |
| isac CLI | help, version, status, projects, init |
| 再生試験（`tests/replay/run_replay.py --check`） | 下の「再生試験」。最後に 1 件として流す。`python3` が無ければ失敗（飛ばさない） |

### 再生試験 (`tests/replay/`・`test_replay_harness.py`)

今の Hook の動作を、場面の台本（`tests/replay/scenarios/*.json`）で再生し、基準データ（`tests/replay/golden/<場面>.<配置>.json`）と比べる。
Hook を TypeScript に移す（Phase 3）前に、今の動作を固めておくためのもの。Docker も Memory Service も要らない（ループバックの HTTP スタブだけを使う）。
記録と差の一覧は [docs/superpowers/specs/2026-12-14-agent-runtime/replay-p03a.md](../docs/superpowers/specs/2026-12-14-agent-runtime/replay-p03a.md)。

- `python3 tests/replay/run_replay.py --check` は未導入の状態で再生する。`test_hooks.sh` は CI でも通常・`--legacy`・`--runtime-present` の 3 条件を順に実行する。`--legacy` で従来の経路を明示できる。`--runtime-present` では配布先に共通スクリプトと current を置き、登録に一致しない手順も含め、制御ファイルと期待する会話の記録だけを内容まで照合してから、残りの全状態を同じ基準データと比べる
- 毎回、一時 HOME・一時の `ISAC_GLOBAL_DIR`・一時のプロジェクトを作る。環境変数は引き継がず、本人の `~/.isac`・`~/.claude`・`~/.local/bin` を読まない
- 配置は 2 通り。`direct` はリポジトリの `.claude/hooks/` をそのまま、`linked` は `isac init` と同じく `*.sh` だけをプロジェクトにリンクする
- 印・時刻・ポート・絶対パスは記号（`<TURN1>`・`<TIME>`・`<STUB>`・`<PROJECT>` など）に置き換える。時間は基準データに入れない。Edit / Write の `file_path` は砂場の下ではなく、分類の語を含まない固定の場所（`$FIXED_PROJECT`、基準データでは `<FIXED_PROJECT>`。ファイルは作らない）に置く（`post-edit.sh` は親を含むパス全体でカテゴリを決めるので、一時領域の名前で分類が変わるため）
- 基準データは、出力・HTTP の順と中身・終了値・`state/` の中身・裏で起こした子処理（起動はしないで記録だけ）を手順（`step_id`）ごとに持つ
- `tests/replay/expectations.json` は、各手順の各項目を v1 でも同じ値が要る（`exact`）・同じ意味を確かめる（`semantic`）・意図して変える（`intended`）に分けた一覧。`test_replay_harness.py` が、基準データのすべての手順が分けてあることと、文書の表と一致することを確かめる

```bash
python3 tests/replay/run_replay.py --check                     # 全部（7 場面、13 の場面×配置。30 秒ほど）
python3 tests/replay/run_replay.py --check --scenario turn-flow --layout direct
python3 tests/replay/run_replay.py --update                    # 基準データを作り直す（3 分ほど）
python3 tests/replay/run_replay.py --timing                    # Hook ごとの時間（5 回の中央値と最大。7 分ほど）
python3 -m pytest tests/test_replay_harness.py -q              # 道具自体の試験（1 分半ほど。--pytest-only でも流れる）
```

**基準データの作り直し**: Hook の動作を意図して変えたときだけ `--update` を流す。`--update` は別々の砂場で 2 回再生し、
2 回が一致し、裏の起動の待ちが期限切れにならなかったときだけ書く（一致しなければ差を出して書かない）。
書いた後は `git diff tests/replay/golden/` で、変えたつもりの所だけが変わったかを確かめ、`expectations.json` と文書の表を合わせる
（手順を足した・消したときは、`test_replay_harness.py` が落ちて知らせる）。

**差が出たときの読み方**: `--check` は場面×配置ごとに `OK`・`DIFF`・`NG` の 1 行を出す。`DIFF` の後には、基準データと今回の結果の unified diff が続く。
行の前の `-` が基準データ、`+` が今回。どの手順かは近くの `"step_id"` で分かる。読み方の目安:

- `"stdout"` の文だけが変わった: 案内の文を直した。意図したものなら `--update`
- `"http"`・`"spawns"` の数や中身が変わった: 通信や子処理の回数が変わった。`expectations.json` でその手順の項目が `exact`・`semantic` なら、意図しない変化の疑いが強い
- `<TURN2>` などの記号がずれた: 印の発行の回数や順が変わった（同じ印が別の記号になると、置き換えの段階で止まる）
- `NG … 期限切れ`: 裏の起動が待ちの時間内に終わらなかった（Hook ごとに、Hook のプロセスグループが空になるまで 2 秒まで待つ。`nohup` の差し替えは記録して終わるだけなので、普段はすぐ空になる）。マシンが重いときにも出るので、もう一度流して確かめる
- root で流すと、理由を出して終了 2（再生しない）。root は `chmod` で書けなくした場所にも書けるので、`failures` の書き込み不能の手順が基準データと違ってしまうため。一般の利用者で流す
- `NG … 基準データが無い`: 台本を足した後に `--update` を流していない

### 限定試行の道具

下の配布試験で [3F の道具](../scripts/trial-p03f/README.md)も確認する。外部コマンドを差し替えた拒否試験、合成の発言・秘密の非表示、独立した印の発行、配布版での 4 操作、限定許可、配布物への試行コードの混入を検査する。Hook の直接起動と並行要求の未知パスの秘匿も調べる。Claude の代役は起動引数、再開、一時 HOME、環境変数を確認し、生成された合成のコマンドだけを実行する。Bash の実体と拒否理由の分類、既存の確認記録があるときの事前確認の拒否も検査する。実機の承認待ちや信頼の確認は含まない。

[Phase 4（MCP）の実機試験の道具](../scripts/trial-p04/README.md)も同じ試験で確かめる。ホストと Docker は偽物で、接続はすべて `127.0.0.0/8`。複写は `copy-list.txt` にあるファイルだけであること（追跡していない秘密・リンク・一覧に無いソースを含む生成物の対照つき）、受け口の記録が場面ごとの集計と全期間の保存の件数に分かれ、欠けたら判定不能になること、`run-claude.sh` が接続の成功と `probe` の到達なしに進まないこと、前の合格の印を消せないときと想定外の失敗では終了 2 で止まることを見る。`check-isolation.sh` の中身は、`host.docker.internal` も専用のループバックに替えた写しで流し、ループバックの外への接続と名前解決は始める前に止めて失敗にする。生成物の元になるソースを足して「生成物が古いか…」で落ちたら、再ビルドのほかに `copy-list.txt` を見る。

### 配布用ビルドのテスト (`test_runtime_dist.sh`)

通常の実行と `--cli-only` で、ビルド後に一時 HOME へ複写し、旧 Node での読み込み抑止、本体の読み込み失敗時に通常の Hook が無出力で終了 0 になること、通信・状態保存なしの自己検査、試験用の値の混入を確かめる。
一時 HOME で install / update を実行し、初回判定、停止の維持、版の検証と再利用、各段階の失敗と復元、同時更新も確かめる。root では権限の試験を省略し、`--strict` では失敗にする。
単独で流すときはリポジトリのルートで次を実行する。

```bash
(cd packages && npm ci && npm run build)
node packages/dist/check.mjs "$PWD"
bash tests/test_runtime_dist.sh
```

`check.mjs` は現在のソースと生成物が一致すれば 0（`current`）、古い場合は 3（`stale`）、読めない場合や空のパス、引数の過不足は 2（`unreadable`）を返す。標準出力は括弧内の語と改行だけ。
`dist/runtime/manifest.json` の改行込みの SHA-256 が版の名前になる。
配置前には Node 24 以上を確認してから、複写先で `node hook.mjs --self-test` を流す。古い Node では検査せずに 0 を返すため、終了値だけで版の条件を判断できない。
install・update からの配置と公開、並行更新と中断時の復元を検査する。
配布の鍵では、所有者の点検開始時・PID ファイルの種類確認時・読み込み直前に解放されても標準エラーを出さず再試行することと、回収者ごとの印の公開直後に失敗した場合、旧版の固定名の印と PID が両方残った場合、同時に回収を試みた場合、生存中の所有者や回収者がいる場合を確かめる。
`runtime_route.py` は偽の配布版で経路の固定、競合、停止、破損時の出力・通信・状態を検査する。配布先自体または直下の hooks がリンクなら末尾の / の数によらず共通スクリプトを読まず、runtime がリンクなら v1 の startup で v1-paused を記録することも確かめる。通常の記憶処理とターン付き CLI の転送は別途、配布版で検査する。
Python のない配布と経路の固定、旧 .pin の残留、JSON の置換失敗、リンクを含む起点と HOME、ref の追記、ログ、余分な隠しファイル、発言時の Node 起動回数も検査する。

Task 5 では新規の v1 固定時に Node の版を調べる。固定済みの発言では Bash が `command -v node`、manifest と全ファイル、制御を確認してから記録を touch し、入口を 1 回だけ起動する。Node 23 以下を入口が拒んでも touch は済んでいる。AutoSummary は入口を起動せず touch もしないため、固定済み v1 では Bash が Node の版も確認する。Task 6 で本体に検証を集約するときは起動前の入口の安全確認を残し、本文処理前の版・世代・配布物の再検証と touch の順序を合わせる。AutoSummary の判定と v1-paused での要約継続も維持する。
再ビルドの再現性、入力漏れ、一覧の改変・欠落・余分なファイル、再ビルドでの復旧とリンク先の保護は `packages/test/manifest.test.ts` が確かめる。`mcp.mjs` に束ねる 4 つの依存が `package-lock.json` と違う・無いときに、生成物を変えずにビルドが止まることは `packages/test/mcp-build.test.ts` が、依存の写しで確かめる。

### CLIテスト (`test_cli.sh`)

`isac install` / `update` / `init` は `~/.isac` や `~/.claude`（CLAUDE.md・settings.json・statusline）、`~/.claude.json`（MCP 登録）に書き込む。
そのため **CLI テストは全体を一時 HOME で実行する**（冒頭で `HOME` を `mktemp -d` に差し替え、そこに `isac install` してから各テストを流す）。
テストしているブランチの内容が自分の環境に配られることはない。最後のテスト21で、実 HOME の配布物が変更されていないことを確かめる。

スキルの frontmatter も見る。ISAC のスキル（`.claude/skills/isac-*`）と開発用のスキル（`.claude/skills/` の `isac-` で始まらないもの。例 `fixing-web-ui`）の description が、いつ使うか（「〜ときに使う」）とユーザーの言い回しを含み、YAML で途中で切れないこと。開発用のスキルは、加えて名前がフォルダ名と同じで `isac-` で始まらず、description に手順の要約（brainstorming・撮る）が無いこと。テスト19 で、`isac install`・`update` が `~/.isac/skills/` に配るのが `isac-` で始まるスキルだけであること（以前に配った開発用のスキルが update で消えること）も確かめる。

テスト20は、ステータスライン（`statusline/statusline-command.sh`）を直接動かして、自動要約の表示（`[Summary:ON|OFF]`。フック `on-auto-summary.sh` と同じ判定になること）と Git のブランチの表示を確かめる。

テスト22は、管理画面の起動スクリプト（`web/dev.sh`・`isac web`）を、vite・docker を動かさない乾いた実行（`ISAC_WEB_DEV_DRY_RUN=1`）と、`/health` に答える偽の Memory Service で確かめる（引数の誤り・`web/envs/*.env` の読み方・届かないとき・`web/.env` の `MEMORY_SERVICE_URL` で止まる・`MEMORY_SERVICE_URL` を export しない・止めると vite も止まる・`seed-dev.ts` はリンク越しのパスでも動く・練習用のコンテナが動いていれば消さずに止まる（偽の `docker` で確かめる）・廃止した `prod` は案内を出して止まる・`dev --from-prod` は偽の wrangler・docker・vite で、本番には `d1 export --remote` だけを流し、写しを読み取り専用でコンテナに渡し、見本を入れず、書き出したファイルを成功・失敗のどちらでも残さない）。練習用の Memory Service（`dev`）の本物の起動は確かめない（手順は [web/README.md](../web/README.md)）。

テスト23は、`isac memory --json`（[Phase 1](../docs/superpowers/specs/2026-12-14-agent-runtime/01-client-cli.md)）を確かめる。Node 24 以上が無ければ（無い・古い）SKIP にせず FAIL にする。
`packages/` で `npm ci && npm run build && npm test` を流し（`packages/test/*.test.ts`。失敗したときだけ出力の末尾を出す）、テスト用の Memory Service（`ISAC_TEST_URL`）に一時的なプロジェクト（`p01-test-…`）を作って
`save` → 同じ場面で `find`（サブディレクトリから）→ `read` の往復で ID・本文・revision が一致することを見る。`PATH` に node が無い・Node 23 を名乗る node・`packages/dist` を一時的に退避した（`trap` で必ず戻す）ときは
標準出力の JSON の code が `CONFIG` で終了 2、`PATH` に置いた `bin/isac` へのシンボリックリンク経由・別のディレクトリからでも動く、`config.yaml` の接続先（引用符・行末コメント・末尾の `/` が複数・CRLF）を
`isac-memory-url` と同じに読む（`isac-memory-url` の出した URL で偽の Memory Service を立て、`isac memory` の要求がちょうどそこに 1 回だけ届くことで比べる。パスは要求行のままを記録する。
Python 3.12 以降の `http.server` は先頭の `//` を 1 つにまとめるため）、`isac help` に `memory` が出る、を確かめる。

テスト24は、`isac init --agent codex|claude|claude,codex` と `--dry-run`（Phase 2）を確かめる。`claude`・`npx`・`curl` はスタブにして呼ばれたかを記録し、一時 HOME で流す。
Codex だけのときに `.claude/`・`~/.claude.json`・`~/.codex` を作らない、2 回目で区画が 1 つのまま差分が 0、素の `isac init` を済ませたプロジェクトの `.claude/` と `.isac.yaml` が変わらない、
`--dry-run` が何も書かず外部のスタブを呼ばない、既存の `.isac.yaml` を書き直さない・違う ID や行末コメント付きの ID を断る、`init.mjs` が無い・Node が古いときは何も書かずに終了 2、
複合指定で `AGENTS.md` の事前検査だけが失敗しても Claude 側も何も変えずに終了 1、接続の案内が README の「Codex で使う」を指し、`:root` などの権限の設定を書かず、権限の昇格を求めない、を見る（`init.mjs` を一時的に退避するときは `trap` で必ず戻す）。
続く 24.13〜24.18 は、親のディレクトリの `.isac.yaml` の ID を引き継がない、`project_id` が無い `.isac.yaml` は終了 1、Node 24 未満では `.isac.yaml` がある所の `--agent claude` も終了 2（素の `isac init` は Node なしで通る。`.isac.yaml` が無い所の `--agent claude` も Node が要ることは 24.21）、NBSP などの空白の類を含む ID を断る、書き込みの途中で止まったときに済んだものと残りを正しく出す、`isac help` に `--agent`・`--dry-run` が出る、を見る。24.19 は `--yes` なしで標準入力が端末でないとき、理由を出して終了 1・何も書かないことを見る。
24.20 は `--agent claude` だけでも NBSP を含む新しい ID を断る（終了 1・何も書かない・スタブを呼ばない）。24.21 は、Node 24 未満・`init.mjs` が無い・古い `init.mjs`（埋めたハッシュを書き換える）それぞれで、`--agent claude` の新規・既存と `--agent codex --dry-run` が終了 2・何も書かない・`claude`・`npx`・`curl` を呼ばないことを見る（`init.mjs` は `trap` で必ず戻す）。
24.22 は、`.claude`・`.claude/hooks` が通常のファイル、`.claude/settings.json` がディレクトリ、`.claude` が通常のファイルへのリンクのとき、`--agent claude`・`claude,codex`（`--dry-run` と実行の両方）がパスと理由を出して終了 1・何も書かないこと、素の `isac init` は今までどおり事前の検査をしないことを見る。
24.23 は、`--dry-run` が実行で消す ISAC の古いリンク（`~/.isac/` の中の無くなった項目を指すリンク切れ）と作るディレクトリを出して何も変えないこと、利用者のリンク（ISAC の外を指す。リンク切れ・`isac-` で始まる名前・ISAC の項目と同名のものも）を一覧に入れず実行でも残すこと、実行で消えたリンクとできたディレクトリが `--dry-run` の一覧と同じことを見る。
24.18 の Claude 側の途中で止まる場合は、設定を作る `jq` を失敗させるスタブで起こす（`.claude` を通常のファイルにすると、24.22 の事前の検査で止まるため）。

テスト25は、検出の定義（`sensitive-patterns.json`）が `isac install`・`update` で配られ、`init` したプロジェクトのフィルターがマスクし、定義を消すと終了 3 になること、`/isac-todo`・`/isac-later` の手順がフィルターを通せないときに保存を中止することを確かめる。

テスト23が流す `packages/` の試験には、マスクの互換性（`mask-compat.test.ts`。`sensitive-filter.sh` と TypeScript の比較。基準は `fixtures/mask-golden.json`）と、送信経路の漏れ（`claude-mask.test.ts`）が入る。
MCP（`mcp-*.test.ts`。Phase 4）も同じく入る。部品ごとの試験（ビルド・接続・ツール・関門・サーバー）のほか、`mcp-contract.test.ts` は、同じ受け口に向けた `dist/cli.mjs` と `dist/mcp.mjs` の実プロセスに同じ要求を流し、応答の全体・操作の要求（パスと本文）・`/me` の回数を比べる。
違ってよいのは [operations.md](../docs/superpowers/specs/2026-12-14-agent-runtime/interfaces/operations.md) の「実行元 `mcp` と CLI との差」の D1〜D6 だけで、それぞれを 1 件以上で確かめる。D3（マスク）は、合成の定義を入れたソースの写しを一時の場所でビルドして使う。子プロセスの環境は空から作り、`127.0.0.1` の受け口だけに向ける。
`mask-golden.json` は、定義や sh の動きを意図して変えるときだけ `ISAC_UPDATE_MASK_GOLDEN=1` で作り直し、差分を確かめる。

テスト26は、`isac mcp serve --stdio` の入口（`bin/isac` の分岐・リンク越しの起動・生成物や Node の不足・`install`・`init`・`update` が登録しないこと・`isac help` の行）を、一時の場所と空から作った環境で確かめる。

`npm test` に入れない手動の道具: `packages/test/measure-hook.mjs`（Hook の時間。`ISAC_MEASURE_MASK=test|real`）と `packages/test/compare-mask-search.mjs`（マスク前後の検索の差。[docs/EVAL_context.md](../docs/EVAL_context.md)）。

- テストに `$HOME` を使う処理を足すときは、一時 HOME を前提に書くこと（実 HOME が必要なら `REAL_HOME` を使い、書き込まない）
- 一時 HOME には `~/.gitconfig` が無いため、git の作者情報は `GIT_AUTHOR_*` / `GIT_COMMITTER_*` で与えている

### Claude のスキルと Codex の CLI の往復のテスト (`test_agent_roundtrip.py`)

認証ありのテスト用サービス（8201。`REQUIRE_AUTH=true`）に向けて流す pytest。接続設定は一時 HOME に置き、本人の設定・普段使いの記憶には触れない。
`isac memory --json --agent codex`（Codex 側の使い方）と、Claude のスキルが使う保存の形で、知見 A（Claude 側で保存）を Codex 側が find → read で同じ ID・本文・revision として読めること、
知見 B（Codex 側で保存）を Claude 側が読めること、別のプロジェクトや権限のない利用者には読めないことを確かめる。`packages/dist/cli.mjs`・`dist/mcp.mjs`（ビルド済み）と Node 24 以上が要る。
MCP（`isac mcp serve`）は、本物のサービスに対して、find → read が CLI と同じ本文・revision になること、別のプロジェクトの記憶とメンバーでない利用者には本文が出ないこと、途中で利用者のチームが変わると `DENIED` で接続を閉じること、
途中でプロジェクトのメンバーから外れると、`find` は `DENIED` で閉じ、project の記憶の `read` は `NOT_FOUND` で閉じないことを確かめる。子プロセスの環境は、CLI も MCP も空から作る（`MEMORY_SERVICE_URL`・`ISAC_MEMORY_API_KEY` が設定ファイルより優先されるため）。
`--pytest-only` は、先に `packages/` をビルドしてから流す（`tests/run_all_tests.sh` の `ensure_packages_built`）ので、このオプション単独でも通る。
MCP のホスト（Claude Code・Codex）の実機での確認は、このテストの外（[04-mcp.md](../docs/superpowers/specs/2026-12-14-agent-runtime/04-mcp.md) の「完了判定と戻し方」。結果は [verification-p04.md](../docs/superpowers/specs/2026-12-14-agent-runtime/verification-p04.md)）。
実機の Codex での確認（`AGENTS.md` の自動読み込みなど）は、このテストの外（[02-codex.md](../docs/superpowers/specs/2026-12-14-agent-runtime/02-codex.md) の「完了判定」）。

### 送信役の試験 (`test_agent_drain.py`)

送信役の試験専用のサービス `memory-test-drain`（`tests/docker-compose.agent-drain.yml`。認証あり・ポート **8202**）に向けて流す pytest。
`run_all_tests.sh` が `docker-compose.test.yml` の上に重ねて起動し、権限テストとは別の独立した `pytest` で流す
（`--pytest-only`・`--api-only`・オプションなしに入る。結果は `Agent Drain Tests` の行）。`--coverage` の集計には、このサービスの分を入れない。

このサービスだけ、Node の版を **24.24.0** に固定する（`run_all_tests.sh` の `DRAIN_SERVICE_NODE`）。製品の Dockerfile の `FROM` のタグだけを
置き換えた写しを一時ディレクトリに作ってビルドする。製品の Dockerfile の置き換えの対象の行（`FROM node:24-bookworm-slim`）の数か、
写しで指定の版のタグになった行の数が、`FROM` の行数と違えば起動せずに失敗にする。製品の Dockerfile と、
8200・8201 のサービス（動くタグ `node:24-bookworm-slim`）は変えない。これは試験の環境の指定で、Memory Service の最低対応版を決めたものではない。
版を変えるときは、その版で利用報告の POST が 1 件通ることを先に確かめる。

起動の後にコンテナの中の版を実測し、`ISAC_TEST_SERVICE_NODE`（実測）と `ISAC_TEST_SERVICE_NODE_EXPECTED`（指定）で試験に渡す。
実測が指定と違う・取れない・24.0.0 のときは、ユーザーの作成を含めて**要求を 1 つも送る前に**、
`環境不一致: サービスの Node は …、指定は …（3D の製品の失敗ではない）` の ERROR にする（FAILED・PASSED・SKIPPED にしない）。
ホスト側とサービス側の版は、試験の出力に出る。`pytest tests/test_agent_drain.py` を直接流すときは、この 2 つの環境変数と `ISAC_TEST_URL` を渡す。

版の固定（偽の `docker` で `run_all_tests.sh` の写しを流す）と版の確認のほかに、本物の送信役と編集の記録を、このサービスに向けて確かめる。
`packages/test/fixtures` の試験用の入口（送信役 `drain-test-entry.ts`・Hook `hook-test-main.ts`・送信待ちの状態の投入 `drain-seed-entry.ts`）を
esbuild で一時ディレクトリに束ね、別プロセスで起動する（`packages/` の `npm ci` が要る。`--pytest-only` は先に済ませる）。
`HOME`・`ISAC_GLOBAL_DIR`・`ISAC_BACKUP_DIR` は一時ディレクトリで、`PATH` の先頭の `docker`・`claude` は呼ばれたことを記録するだけの偽物。
接続先は、要求と応答を記録してサービスに渡すループバックの中継（要求の回数と順、422 の時点で何も保存されていないことを見る）。

| 試験 | 確かめること |
|---|---|
| `test_drain_usage_batch` | 4 発言が `GET /usage/daily` に入り、2 回起動しても、同じ発言がもう一度届いても増えない |
| `test_drain_oversized` | 4 場面・matched 500・items 100 の 20 発言は、まとめると 422 で何も保存されず、1 発言ずつ（1 + 20 回）で受理される。送り直しても集計は変わらない |
| `test_drain_team_changed` | Hook が確定した報告は、利用者の所属が変わった後は送らず、戻すと届く |
| `test_edit_store` | 編集の記録が受理され、出どころ・会話・場面・分類・タグが読める |
| `test_edit_store_tags_without_warning` | `a.ts`・`README`・`a.c`・`b.other` で警告が出ず、タグが付く |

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

`isac-memory-report`（`bin/`）の `find` と報告は `test_hooks.sh` が確かめる（上の表）。`test_cli.sh` は、`find` が受ける場面の一覧が Memory Service の `MEMORY_SCENES` と同じ並びであること、報告の基本の動き（検査を通った報告を `reported` で書く、区分の語は何度でも・どの順でも書ける、2 回目の成功で上書き、同じ ID は 1 回とみなす、誤りは断って終了コード 1 にし、その印と全 ID を `unread` に入れた呼び方の例を出す、確定した印は断る、書けなければ前の報告を残して終了 1）を確かめる。`isac update` が `isac init` の流し直しを知らせることも `test_cli.sh` が確かめる。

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
| TestJapaneseSearch | 日本語のクエリでの検索（2文字の語、空白の無い文、重要度の低い一致の見落とし防止、一致なしのフォールバック）、`/context` は一致が無い層を空にする（カテゴリ指定は今どおり入る）、合成した評価用データでの上位3件の的中 |

### 権限テスト (`test_permission.py`)

認証あり（`REQUIRE_AUTH=true`）のサービス（ポート 8201）に向けて、認証なしの拒否、他人の記憶の廃止・置き換えの拒否、プロジェクトのメンバーでない利用者の拒否、自分の todo を API キーのユーザーで決めること（`TestTodoOwner`）、記憶の使われ方の記録と集計の権限（`TestUsage`）などを確かめる。`run_all_tests.sh` が `ISAC_TEST_URL` を 8201 に向けて実行する
（単独で実行するときは `ISAC_TEST_URL=http://localhost:8201 pytest tests/test_permission.py -v`）。

### Memory Service の単体テスト (`test_service_unit.sh` → `memory-service/test/*.test.ts`)

`run_all_tests.sh` の「1c」（API テストと一緒に流れる。これだけ流すなら `--unit-only`）。Docker の中で型検査（`npx tsc --noEmit`）と
`npm test` を流すので、ホストに node は要らない。`--coverage` を付けると、通ったソースの行の割合をファイルごとに出す
（下の「カバレッジ」）。

| ファイル | 内容 |
|------|------|
| `golden.test.ts` | 純粋な関数の出力が、正解データ（`fixtures/golden.json`）と一致する。正規化・検索語の取り出し・順位とスコア・トークン数・カテゴリとタグの推定・要約・制御文字の除去・切り詰め・予算内の選択・入力の検証（通る／断る と、エラーの種類と場所） |
| `text_match.test.ts` | 検索の照合（語の取り出しと順位付け）、Python 版が作った DB を初めて開くときのデータの修正（未完了の todo・決定・知見の期限を外す）、1 年たった記憶への印付け、検索用の列の作り直し |
| `app.test.ts` | メモリ上の SQLite でアプリを動かす。認証（キーなし・誤ったキー・Bearer）、権限（メンバーでないプロジェクト・viewer・チーム・他人の記憶）、todo の owner の補完、同じ key への同時の保存、やり直しの上限で 409、DB の差し込み口のエラーの種類と取り消し、Python 版が作った DB へのマイグレーション、回数制限 |
| `context.test.ts` | `/context` の層の選び方。一致しない層は空（埋め合わせない）、カテゴリ指定、`exclude_ids`（POST と GET・外した分の予算が次に回る・存在しない ID・500 件と 128 文字の境界・特殊文字）、`record_access`、しきい値（`min_score`・`min_ratio`・`min_weight` のちょうどの値、既定の `min_weight` 1、`0` で当てない、`my_todos` とカテゴリ一致には当てない、層ごとの判定、範囲の外は 422） |
| `tokens.test.ts` | トークン数の計算（区切りの無い長い本文も、実用的な時間で正しく数えられる） |
| `write.test.ts` | 書き込みの操作。同時の PATCH・`/batch` と `/store` の競合で版と履歴が欠けない、`/batch` は失敗したら何も書かない、同じ `/batch` の中で前の操作の結果を後の操作が使う、他人の記憶への操作の拒否、本文・タグを変えたときの検索用の列 |
| `review.test.ts` | テストケースのレビュー（設計書 §21）で足したもの。監査ログの絞り込み、`/import` のタグの文字列と辞書でない本文、`/batch` の自動の変更の一覧と回数制限、メンバーの重複、マイグレーションの失敗の取り消し、時刻の繰り上がりと週の形式、真偽値・小数の変換 |
| `gaps.test.ts` | テストの残りの穴（設計書 §21.2 の 10〜13）。`/context` が候補を読んだ直後に記憶が消されたときの 4 つの道（DB の差し込み口を包んで、その瞬間に消す。応答が、初めから無いときと同じになる）。記憶が数千件あっても、DB に送る文の数と本文まで読む行の数が増えないこと（候補の上限も）。Cloudflare の差し込み口（`db/d1.ts`）を D1 と同じ形の偽物で（真偽値の変換、`undefined` を断る、空の batch、失敗の種類、取り消し）。Cloudflare 版の入口（`entry-worker.ts`。認証の強制、`ALLOW_NO_AUTH`、呼び出し元の IP、回数制限を数えない）。Docker 版の入口（`entry-node.ts`）を別のプロセスで起動して、マイグレーション・`REBUILD_DERIVED_COLUMNS`・止める合図（SIGTERM・SIGINT）で DB を閉じて 0 で終わること・受け付けられないリクエストで落ちないこと |
| `usage.test.ts` | 記憶の使われ方の記録（`POST /usage/report`・`GET /memory/{id}?turn=`）と集計（`GET /usage/daily`・`/usage/memories`・`/usage/scenes`。場面ごとの回数 `usage_scene_counts`・`scenes`・`matched`） |
| `find.test.ts` | `POST /context/{project_id}/find`（場面で見出しを引く）。場面に合う記憶と場面の無い記憶の全件、場面の外から言葉で選ぶ `extra`、権限・暫定・todo・編集の自動記録の扱い、`access_count` を増やさない、見出しの無い記憶の代わりの文、範囲の外・知らない場面は 422 |
| `todo_owner.test.ts` | 「自分の todo」の持ち主の決め方（個人の API キー・キーなし・共有の管理者キー） |
| `admin.test.ts` | 管理と取り込み。API キーは DB にハッシュだけを置く・再発行で古いキーが使えなくなる、外部キーを確かめない、形の合わない取り込みを飛ばす・取り込んだ記憶が検索に当たる、自動の変更の無作為の抜き取りと監査、期限切れの掃除 |

正解データ（`memory-service/test/fixtures/golden.json`）は、Memory Service が Python で書かれていた頃の実装の出力を書き出したもの。
TypeScript への書き直し（[設計](../docs/DESIGN_memory_service_ts.md)）で挙動が変わっていないことを確かめるのに使った。今は、後からの変更で
挙動が変わらないことの確認に使う。**意図して挙動を変えるときは、変える項目の期待値を手で直す**（作り直す道具は、Python 版と一緒に消した）。

### Cloudflare 版のテスト (`test_service_worker.sh`)

`run_all_tests.sh` の「1d」（API テストと一緒に流れる。これだけ流すなら `--worker-only`）。Cloudflare 版（Workers + D1）を、
Cloudflare のローカル実行環境（workerd。`wrangler dev`）で起動して、HTTP ごしのテストを向ける。Cloudflare の差し込み口（`src/db/d1.ts`）と
入口（`src/entry-worker.ts`）を、本物の workerd と D1 の上で確かめる。Cloudflare のアカウントは要らず、wrangler は Docker の中
（単体テストと同じビルドの段のイメージ）で動かすので、ホストに node も要らない。D1 のスキーマは、本番と同じく
`wrangler d1 migrations apply` で作る（起動のたびに空から）。

| 起動するもの | 設定 | 流すテスト |
|------|------|------|
| 認証なし（ポート 8210） | `ALLOW_NO_AUTH=true`（手元の検証用） | API テスト（`test_memory_service.py`） |
| 認証あり（ポート 8211） | `REQUIRE_AUTH=false`・`ALLOW_NO_AUTH=1`・`RATE_LIMIT_REQUESTS=1` を渡す（どれも効かないことを見る） | 権限テスト（`test_permission.py`）と、Cloudflare 版に固有の動き（認証を外す設定を渡しても 401、回数制限を数えない、利用者が送った `x-isac-client-ip` を呼び出し元の IP として記録しない） |

最後に、D1 の書き出しを戻せることを確かめる: どの項目も長さの上限まで、1 文字 4 バイトの文字で埋めた記憶（と、その書き換えの履歴・要確認の印）を足し、
上の API テストが書いたデータ（NUL 文字を含む本文の `PATCH` など）ごと `wrangler d1 export` で書き出して、最長の文が D1 の上限（99,999 バイト）以内であること、
空の D1 に入れて記憶・履歴・監査ログの数が元と同じになることを見る（項目の上限は [docs/MEMORY_SERVICE.md](../docs/MEMORY_SERVICE.md) の「項目の長さの上限」。
記憶に列を足したら、この記憶にもその項目を上限まで入れる）。

`--full` を付けると、Memory Service を使うほかのテスト（自動要約・評価・付け直しの pytest、フック・統合・Todo のシェル）も、
認証なしの方に向けて流す（`run_all_tests.sh` からは付けない。時間がかかるため）。ポートは `ISAC_WORKER_TEST_PORT`・
`ISAC_WORKER_TEST_AUTH_PORT` で変えられる。docker・pytest・jq のどれかが無いときは、流さずに終了コード 77 で終わる（`run_all_tests.sh` は SKIPPED と表示する）。

確かめていないもの: 本番の Cloudflare（デプロイした Worker と、リモートの D1）。ローカルの workerd と D1 は本番と同じ実行環境の実装だが、
CPU 時間の上限・D1 の 1 回の batch の文の数の上限などは本番でしか分からない。

### 管理画面のテスト (`test_web.sh` → `web/` の Vitest と `web/e2e/*.spec.ts`)

`run_all_tests.sh` の「1e」（API テストと一緒に流れる。pytest が無くて API テストを飛ばしたときも流す。これだけ流すなら `--web-only`）。

1. 単体テスト（`web/` で `npx vitest run`）と型検査（`npx tsc --noEmit`）。`web/e2e/` は Vitest では流さない（`web/vite.config.ts` の `test.exclude`）
2. 通しのテスト（Playwright）: Memory Service の Cloudflare 版を、上の `test_service_worker.sh` と同じ方法で認証ありで起動し（ポート 8220）、
   テスト用の利用者と記憶を置き、管理画面を vite の dev サーバーで起動して（ポート 5320。`SESSION_SECRET` は起動のたびに作り、
   `web/.env` ではなく環境変数で渡す）、ブラウザで操作する。最後に両方を止める

| 利用者（ID） | 役割 |
|------|------|
| boss（`boss@example.com`） | 全体の管理者 |
| alice（`alice@example.com`） | p1 のメンバー（member） |
| carol（`carol@example.com`） | p1 の admin（全体の管理者ではない） |
| dave（`dave@example.com`） | p2 だけのメンバー |

記憶は p1 に 3 件（特殊文字・改行・絵文字を含む本文を 1 件）、p2 に 1 件。p3 は取り込みの先（空）。テストの中で足す利用者（`erin@example.com`・`boss2@example.com`・`frank@example.com`）もある。

| テスト | 確かめること |
|------|------|
| ログイン | 間違ったキーで「API キーが正しくありません」・クッキーが付かない。正しいキーで入れ、クッキーは HttpOnly で、キーが JavaScript から読める所・HTML に無い |
| キーの再発行 | ログイン中に再発行されると、次の操作（絞り込み）でログイン画面に戻り、新しいキーで入れる |
| 読める範囲 | alice には p2 の記憶が一覧にもキーワード検索にも出ず、詳細の URL を開くと「見つかりません（存在しないか、読む権限がありません）」。dave には同じ URL で出る |
| 管理者のメニュー | alice・carol（p1 の admin）にはナビ・「記憶を作る」・詳細の管理者のボタンが無く、管理者の画面を直接開くと「権限がありません」 |
| 共有の管理者キー | `ADMIN_API_KEY` で入ると帯が出て、自分の管理者ユーザーを作れ、そのキーで入ると帯が出ない |
| ユーザーの作成の ID | メールアドレスの形でない ID（`george`）を入れると、送らずにエラーの文が出て、ユーザーは増えない |
| ユーザーの作成 | キーが一度だけ出る（注意の文言、ストレージ・クッキー・URL に無い、閉じると画面から消え、開き直しても出ない）。そのキーで入れる |
| 廃止 | boss が廃止すると alice の一覧から消え、「廃止済みを含む」で「廃止」の印つきで出る |
| エクスポートとインポート | p1 を書き出して（廃止済みは入らない）p3 に取り込むと p3 に入り、もう一度取り込むと全件が重複で飛ぶ。p1 の記憶（ID・本文・版・廃止の状態）は変わらない |
| Origin | 書き込み（中継の POST・PATCH・DELETE、ログイン、ログアウト）を別の Origin から呼ぶと 403 で、何も変わらない。同じ Origin なら通る |

Playwright は、公式のイメージ（`mcr.microsoft.com/playwright`。版は `web/package.json` の `@playwright/test` と同じ）の中で
`--network host` で動かす（ホストに Chromium の動く共有ライブラリが無くてもよい）。`--trace off`。管理画面のクッキーは `Secure` なので、
`http://localhost` で開く（Chromium は localhost を安全な場所として扱う）。ポートは `ISAC_WEB_TEST_MS_PORT`・`ISAC_WEB_TEST_PORT` で変えられる。
`web/node_modules` が無ければ `npm ci --ignore-scripts` で入れる。docker か node が無いときは、流さずに終了コード 77 で終わる
（node は PATH に無ければ `~/.nvm/nvm.sh` を読み込んで探す。`run_all_tests.sh` は SKIPPED と表示する）。

確かめていないもの: 本番の Cloudflare にデプロイした管理画面（Service Binding で Memory Service を呼ぶ形を含む）。

### カバレッジ (`--coverage` → `test_service_coverage.sh`)

`bash tests/run_all_tests.sh --coverage` は、Memory Service のソース（`memory-service/src/`）のうちテストが通った割合を、
HTTP ごしのテスト（API・権限・フック・統合・Todo・CLI）と単体テストの合算で出す。

1. テスト用のサービス（8200・8201）を、`memory-service/docker-compose.coverage.yml` を重ねて起動する
   （ソースマップつきのバンドル。V8 のカバレッジの生データを、Docker のボリューム `isac-memory-test-coverage` に書く）
2. 単体テストも、同じボリュームに生データを書く
3. すべてのテストの後でサービスを止め（生データは、プロセスが終わるときに書かれる）、`test_service_coverage.sh` が
   `c8` でソースマップをたどって `src/` の行に戻し、ファイルごとの表を出す。ボリュームは最後に消す

表の読み方: `% Lines` は行の割合、`% Branch` は分岐の割合。1 行に収まる分岐（`if (...) return` など）の通っていない側は、
行の割合には出ず、分岐の割合と右端の `Uncovered Line #s` に出る。どのテストも読み込まないファイルは表に出ない。
Cloudflare 版の差し込み口と入口（`db/d1.ts`・`entry-worker.ts`）の割合は、単体テスト（D1 の偽物を渡す `gaps.test.ts`）が通った分で、
workerd の中で動いた分（`test_service_worker.sh`）は入らない。Docker 版の入口（`entry-node.ts`）は、テスト用のサービスの分が入る。
**`--unit-only --coverage` の表（Node 標準のカバレッジ）は、通った行も「通っていない」と出すことがある**（✅ 同じ単体テストの生データを c8 で集計すると
100% になる `routes/context.ts`・`db/d1.ts`・`entry-worker.ts` が、80.65%・88.89%・66.67% と出た。import・コメントの行まで未通過に数える）。
行の単位で確かめるときは、合算の方（`--coverage`）を見ること。`--unit-only --coverage` は、単体テストだけを Node 標準のカバレッジで測る（サービスを起動しない）。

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
壊れた写しは残さない・作り直していない古い（Python の）コンテナでは python3 で写しを作る、を確かめる。

### 2026-12 のテストケースのレビュー（[運用11]、`/isac-review --team`）で足したもの

- `TestOthersMemories`: 管理者でない利用者が、他人の記憶を PATCH・DELETE・/deprecate・/batch の廃止・supersedes・同じ key の上書きで
  変えられない。メンバーでないプロジェクトの記憶は 404
- `TestTeamScopeWithoutTeam`: チームに入っていない利用者は team スコープに書けない
- `TestConfigValues`（ワーカー）・`test_keep_from_config_with_comment`（バックアップ）・`test_cli.sh` の isac-curl と isac-memory-url・`test_hooks.sh` テスト1d3:
  config.yaml の値の行末コメント・CRLF・引用符を取り除く
- `TestFilterFailClosedEndToEnd`: 機密情報のフィルタが無いと、要約を保存せず処理位置も進めない
- `test_hooks.sh` テスト1d2: 誤った API キー（401）でもフックは 0 で終わる

### D1 向けの書き出しのテスト (`test_export_for_d1.py`)

`scripts/export-for-d1.py`（Docker 版のデータベースから、Cloudflare D1 に入れる SQL を作る）を確かめる（Memory Service は不要。`--api-only` でも一緒に流れる）。
特殊文字・改行・NULL を含む行が入れ直しても同じ値になる、列の並びが違う古い DB でも正しい列に入る、検索用の列が埋まっていない DB と
v3.0.0 より前の DB は断る、文の大きさの上限の境界（既定の上限が D1 の受け付ける 99,999 バイトであること）、上限を超えた行の表示（表と主キー。書き換える前の版も）、NUL 文字を除いて知らせる（NUL より後ろの文字が残る。除くと主キーか一意の索引が重なるなら断る。JSON の中のエスケープされた NUL はそのまま）、URI の区切りの文字を含むパス、引数の誤り。

### 本番用の wrangler 設定を作るスクリプトのテスト (`test_make_prod_wrangler.py`)

`scripts/make-prod-wrangler.py`（タグでのデプロイが、`wrangler.toml` の `database_id` を本番の値に置き換えた写しを作る）を確かめる（`--api-only` でも一緒に流れる）。
置き換わるのはその 1 行だけ、大文字の ID は小文字にする、UUID の形でない値（空・改行や引用符入り・長さ違い・前の空白）と `database_id` の行が 0 行・2 行の設定は断る、
環境変数が無ければ終了コード 1 で何も書かない、エラーの出力に値を出さない。

### Worker の secret のファイルを作るスクリプトのテスト (`test_make_worker_secrets.py`)

`scripts/make-worker-secrets.py`（タグでのデプロイが、GitHub の Secrets／Variables の値を検査して `wrangler deploy --secrets-file` に渡す JSON を作る）を確かめる（`--api-only` でも一緒に流れる）。
Memory Service 用（`ADMIN_API_KEY`）と管理画面用（`SESSION_SECRET`・`MEMORY_SERVICE_URL`）に分ける、無い・空の値、`SESSION_SECRET` の長さの境界（31 文字は断り 32 文字は通す）、
`https://` で始まらない・ホストの無い URL、途中に空白・クエリ・フラグメント・範囲外のポート・ユーザー名とパスワード（`user:pw@`）がある URL（管理画面が「URL + パス」で呼ぶと壊れる）、前後の空白・改行、途中の制御文字（C0・DEL・C1・U+2028・U+2029）は断る、`$`・`"`・`\`・日本語を含む値がそのまま JSON に入る、
ファイルの権限が 600（既にあるファイルも）、失敗したら何も書かず終了コード 1、出力に値を出さない、引数の数の誤り。

### /isac-pr-review が /code-review に指示を渡すスクリプトのテスト (`test_code_review_hook.py`)

`.claude/skills/isac-pr-review/code_review_hook.py`（SubagentStart フックの設定と指示を作る `prepare`、届いたかを判定して指摘を取り出す `collect`）を確かめる（Memory Service は不要。`--api-only` でも一緒に流れる）。
実行あり・なしで渡す指示の出し分け（実行なしでは実行環境の説明も再現の指示も渡さない）、空白・引用符入りのパスでもフックのコマンドが動く、2 回流しても前の回の指示が残らない、引数の誤りでは何も作らない、
指示が届いたかを、フックの記録だけで・すべてのサブエージェントで・その PR の目印で判定する、指摘を `result` ではなくサブエージェントの記録から取る、壊れた・空のログで止まらない、拒否されたコマンドを分ける。

### 注入の評価の道具のテスト (`test_eval_context.py`)

`scripts/eval-context.py`・`eval-context-cases.py`・`eval-context-judge.py` を確かめる（`--api-only` でも一緒に流れる）。単体: 注入された記憶の並べ方・率の計算（古い・暫定の
ケースを外す）・前回との比較・表の出力・`/context` に送る本文（常に `record_access: false`、除く ID は新しい方から 500 件、指定の無いしきい値は送らない）。
ケースの作成: 人が打ったプロンプトだけを取り出す（ツールの結果・`isMeta`・`isCompactSummary`・`<` で始まる通知・`entrypoint` が `cli` でなく `origin` も無い headless の指示を除き、`origin` の有る `sdk-cli` は入れる）、会話の順、壊れた行、特殊文字、
セッションを丸ごと上限内で選ぶ、出力の権限（700・600）。AI の判定（`claude -p` はスタブ。本物の呼び出しは偽の `claude` で環境変数と標準入力を確かめる）:
判定の鍵、判定済みの組を 2 回判定しない、答えの読み取り（読めない・知らない判定・ID の欠けや余りは保存しない）、人の判定を上書きしない、見直しの一覧、`--set`。
集計: 出てほしい記憶は版と検索の和、要らない記憶の割合は `unsure` を数えない、繰り返しはセッションごと、何も入らない割合、未判定の組・同じ label の版・古い形（`prompt_key` の無い）の結果があれば断る、
しきい値の選び方（ちょうど 5 ポイントは合格・5.1 ポイントは不合格、候補なし、同点の決め方、基準と `before` と `--sequence` の版は候補にしない）、埋め合わせで落ちる分。
結合: テスト用の Memory Service に記憶を入れ、注入・見落とし・古い・暫定を正しく数えるか、セッションの目で測ると自分の暫定の記憶が入るか、結果の保存、
評価の前後で `access_count` が変わらない（`run_all_tests.sh` と同じ compose のプロジェクト名とファイルでテスト用のコンテナを探し、DB を `docker exec` で読む。サービスが動いているのにコンテナが見つからなければ失敗）、`--sequence` で前に注入した記憶が出ない、しきい値が要求に入る
（サービスに繋がらなければ飛ばす）。

### 記憶の報告の強制の文の試作のテスト (`test_trial_memory_report.py`)

`scripts/trial-memory-report.py`（評価のケースを使い捨ての worktree で `claude -p` に流し、報告の状態を数える試作）を確かめる（`--api-only` でも一緒に流れる）。
`claude` は流さず、ケースの選び方・状態の集計・結果の出力の部分だけを見る。強制の文を決めた結果は
[設計書](../docs/superpowers/specs/2026-12-09-memory-usage-tracking-design.md)の末尾にある。
注意: 2026-12-11 に注入を場面で引く形に変えたので、試作そのものは今の形では動かない（索引を出す形が前提）。テストは、道具の部分が壊れていないかだけを見る。

### 3A の実機試験の道具のテスト (`test_trial_p03a.py`)

`scripts/trial-p03a/`（Phase 3A の実機試験の道具。手順は [scripts/trial-p03a/README.md](../scripts/trial-p03a/README.md)）を確かめる（`--api-only`・`--pytest-only` でも一緒に流れる。Docker は要らない）。
Claude 本体は起動しない（`ISAC_TRIAL_CLAUDE_BIN` で `/bin/true` や偽のコマンドに替える）。WORKDIR の作り方と断る場所、Hook の入口が HOME・`CLAUDE_CONFIG_DIR`・PATH を替えて
終了値・引数・標準入力をそのまま渡すこと、模擬の本人の設定・`~/.local/bin` だけに許可・旧コマンドがある組で旧版の判定が summary になること、呼び先の確認（終了 3・probe）、
旧コマンドの入口と受け口の照合、作り込んだ前提（find 済みの印。印と試行で同じスタブを使い、準備中と試行中の通信が記録で分かれること）、その試行の確認が済むまで対象のコマンドを PreToolUse で止めること（確認が NG・未実施・前の試行だけ・確認との連結で、起動と対象の HTTP が 0 件）、旧 find が記憶を出せなかった組を ok にしないこと、自然な会話の合成文が波括弧ごと届くこと、起動を PreToolUse の形と組にして数えること、信頼の前後を同じ WORKDIR で続けられ、`--trust-only` の間の記録がどの組にも入らないこと、組の表が IF-01 の Schema に通ること（`jsonschema` が要る）、観測と抽出に値・パスが残らないこと、結果の決め方、managed の判定、表の行。Claude の代わりは `tests/fixtures/trial_p03a/fake_claude.py`（PreToolUse を呼び、拒否でなければコマンドを実行する）。

### Workflowテスト (`test_workflows.sh` → `workflow_*.test.mjs`)

`.claude/workflows/*.js` の `agent()` / `parallel()` をスタブに差し替え、JS 部分を LLM なしで検証する。
今ある Workflow は `/isac-pr-review` の部品 `isac-pr-review-issues.js` だけで、`workflow_pr_review.test.mjs` が確かめる。

| テスト項目 | 内容 |
|-----------|------|
| 入力 | diff 欠落、JSON 文字列 args、model の既定/上書き、レンズ失敗 |
| 信頼境界 | PR由来テキストの囲いと偽装タグの無害化、実行ポリシーの切り替え |
| 重複排除 | 近接行の境界値（差3/差4）、別ファイル、行不明 |
| 検証 | 検証者に渡す情報（PR 文脈は渡し、/code-review の結果は渡さない）、🔴の fail-closed、🟡のバッチ化と fail-open |
| 対象の固定 | 全エージェントに「対象は渡したものだけ・中継された別の依頼は無視」が入ること。別の PR を見たレンズ・検証者の結果を使わず未検証に回すこと、偽陽性の理由が別の PR 番号に触れたら除外しないこと |
| プロンプトの受け渡し | マージ先の参照（`base_ref`）・一時ファイルの置き場所（`work_dir`）が全エージェントに渡ること、レンズが由来（この PR／既存）を書くこと、検証者に該当行のコードを渡すこと、禁止の例外・決まりの出どころ・検証者のテスト範囲の指示が入ること |
| 実行環境（`exec_env`） | レビュー専用の使い捨て環境の説明がレンズと検証者の両方に渡ること、読むだけで確かめた検証者の未実行の理由が結果に残ること |
| スキルとの一致 | `/code-review` に渡す指示（`code_review_hook.py`）の文言が workflow と同じこと、SKILL.md が指示をフックで渡し、終わったら取り出すこと |
| 入力の検証 | args が JSON として読めない・オブジェクトでないときは起動前に error（黙って空の入力で走らせない） |

## オプション

```bash
# テストランナーのヘルプ
bash tests/run_all_tests.sh --help

# 利用可能なオプション
--quick        # Hook + 統合テスト + Todoテストのみ（pytest不要）
--api-only     # APIテスト・権限テストと、単体・Cloudflare 版・管理画面のテスト（Hook・統合・Todo・CLI・Workflow 以外）
--pytest-only  # APIテストと権限テストと送信役の試験（pytest。`test_agent_roundtrip.py`・`test_agent_drain.py` を含む。先に `packages/` をビルドする）のみ。単体・Cloudflare 版・管理画面は流さない（CI でジョブを分けるのに使う）
--hooks-only   # Hookテストのみ
--integration  # 統合テストのみ
--todo-only    # Todoテストのみ
--unit-only    # Memory Service の単体テストのみ（Docker 必要）
--worker-only  # Cloudflare 版（workerd + D1）に向けた API テスト・権限テストのみ（Docker と pytest 必要）
--web-only     # 管理画面（web/）の単体テストと通しのテスト（Playwright）のみ（Docker と node 必要）
--workflows-only  # Workflowスタブ実走テストのみ（node必要。無ければ SKIPPED と表示。Docker は起動しない）
--cli-only     # test_cli.sh と test_runtime_dist.sh（packages/ の npm ci・build・test を含む。Node 24 以上が要る）
--strict       # SKIPPED（道具が無くて流せなかったテスト）が 1 つでもあれば失敗にする（CI で使う。ほかのオプションと一緒に付ける）
--coverage     # Memory Service のカバレッジを出す（HTTP ごしのテスト + 単体テスト。--unit-only と一緒なら単体テストだけ）
```

## CI（GitHub Actions）

`main` 向けの PR（作成・push のたび）と `main` への push で、`.github/workflows/test.yml` がテストを流す。
テストの種類ごとのジョブ（`--pytest-only`・`--unit-only`・`--worker-only`・`--web-only`・`--hooks-only`・`--integration`・`--todo-only`・
`--cli-only`・`--workflows-only`。どれも `--strict` を付ける）を同時に流し、合わせてオプションなしの `run_all_tests.sh` と同じテストになる。
まとめのジョブ `all-tests` は、テストのジョブがすべて成功したときだけ成功する。`main` のブランチの保護は `all-tests` だけを必須にしているので
（管理者にも効く）、どれかが落ちた PR はマージできない。

- テストの種類を足したときは、`test.yml` の matrix にオプションを足す（ブランチの保護は直さなくてよい）。`test_cli.sh` のテスト19.10 が、
  matrix にそろっているか・`--strict` が付いているか・`all-tests` があるかを確かめる
- 同じ PR で新しく push すると、前の実行は止まる（`main` への push は止めない）
- PR を `main` の最新に追いつかせることは求めない（ブランチの保護の `strict: false`。使う人が 1 人なので、毎回追いつかせる手間の方が大きい）。
  古い `main` の上で通った PR を 2 つ続けてマージすると、組み合わせで壊れることがあり、それはマージの後の `main` への push の実行で分かる
- `--strict` が失敗にするのは、テストの種類ごとの SKIPPED（道具が無くて流せなかった）だけ。`test_hooks.sh` の中の「⚠ SKIP」
  （検索で見つからない、などで確かめられなかった項目）は、今までどおり失敗にしない
- CI だけで落ちるときは、手元の環境の前提（`~/.isac`・nvm など）に頼っている所を疑う。テストを飛ばす・弱めて通さない

## トラブルシューティング

### Memory Service に接続できない

テストランナーはテスト用コンテナ（ポート 8200。認証ありは 8201、送信役の試験用は 8202）を自動起動します。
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
- `p01-test-*`（`test_cli.sh` のテスト23。`isac memory` の往復の試験）

必要に応じてMemory ServiceのAPIで削除してください。

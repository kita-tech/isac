# Phase 2 実機での往復の記録（Claude 側と Astra への引き継ぎ）

> 注: 本書の worktree・試験用ディレクトリなどのパスは、2026-12-14 の試験時点の記録であり、マージ後に有効な手順ではない。

**相互利用の確認は完了**（2026-12-14）。Claude で保存した知見 A を Codex が見つけて照合し（§3.1）、Codex で保存した知見 B を新しい Claude のセッションが見つけて照合した（§3.2。auto で成功、acceptEdits では失敗）。試験の後に管理区画を取り除いた（§4）。

関連: [02-codex.md](02-codex.md) の「完了判定」と「担当」・「Codex の実行環境と接続」。


> 追記（2026-12-14）: 全体レビューの修正（区画から Codex の版番号を外し、例をヒアドキュメントにした）の後、試験のプロジェクトで `isac init isac-p02-trial --agent codex --yes` を流し直した（`update`。区画は 1 つ）。下の 1 回目・2 回目のハッシュは修正前の記録で、Astra の試験はこの PR の先頭のコミットの区画で行う。

## 対象

| 項目 | 値 |
|---|---|
| ブランチ | `feat/agent-runtime-p02` |
| コード | 初期の Claude 側の記録は `4fc95eb`、§3.1 の Codex 実機試験は `0ef5ff5` |
| 試験のプロジェクト | `~/develop/isac-p02-trial`（使い捨て。`git init` 済み） |
| `project_id` | `isac-p02-trial` |
| 作り方 | プロジェクトのディレクトリの中で `<ISAC のソース>/.claude/worktrees/agent-runtime-p02-impl/bin/isac init isac-p02-trial --agent claude,codex --yes` |
| Memory Service | 本人の `~/.isac/config.yaml` の接続先（URL・鍵は本書に書かない） |

## 1. Claude 側の実施結果（2026-12-14）

### 1.1 初期化の試験（✅ 実行済み）

| # | 確認 | 結果 |
|---|---|---|
| a | `--agent codex --dry-run`（空のプロジェクトで） | 差分だけを出し、プロジェクトの下に何も作らなかった（`.git` のみ） |
| b | 1 回目 `init --agent claude,codex --yes` | 終了 0。`.isac.yaml`・`AGENTS.md`・`.claude/`・`.isac.secrets.yaml.example` ができた。接続の案内が出た |
| c | 2 回目の同じ `init` | 終了 0。`.isac.yaml` は「そのまま使います」 |
| d | `AGENTS.md` の区画の数 | 開始の印 1・終了の印 1（2 回目の後） |
| e | 1 回目と 2 回目の差 | `AGENTS.md`・`.isac.yaml`・`.claude/` のファイル一覧と全ファイルの内容（設定の `settings.json` を含む）のハッシュがすべて同じ（差分 0） |

ハッシュ（1 回目 = 2 回目）:

| 対象 | sha256 |
|---|---|
| `AGENTS.md` | `2a0cf23754e3e92a16dab8f0d6fa9482160aaaf54cbc3b7c0b8a2c4da318f5b3` |
| `.isac.yaml` | `c855aa129142dbecddc7bf8fce855c2c8d34c123d967fa5597a2be07987af89a` |
| `.claude/` のファイル一覧 | `2e06f7f65cc13b91076b063c3e81fe84ac08fbe989d35be3e0e210741468faec` |
| `.claude/` の全内容（内容とリンク先をまとめた値） | `93b11b2e8ddfcb531ac425d060c484f79259c12c2e87d73ab8f5d823f692c3ae` |

⚠️ 未確認: 初期化の前の「元の Claude 設定」との比較（試験のプロジェクトは空から作ったので、元の設定は無い）。1 回目と 2 回目の同一性だけを確かめた。別プロジェクト・権限のない利用者で A/B が読めないこと（完了判定の 3 の前半）は未実施。

### 1.2 知見 A の保存（✅ 実行済み）

`/isac-save-memory` の保存コマンドと同じ形（`isac-curl`・`isac-memory-url`、実行ディレクトリは試験のプロジェクト）で、1 件だけ保存した。ほかの記憶は保存していない。

| 項目 | 値 |
|---|---|
| ID（照合用。Codex には見せない） | `a6d0a706` |
| revision | 1 |
| scope / scope_id | project / `isac-p02-trial` |
| type | knowledge |
| category | tooling |
| tags | `isac-p02-trial`, `settings-file`, `roundtrip-trial` |
| scenes | `design`, `build` |
| headline | isac-p02-trial の設定ファイルの名前の規則。このプロジェクトで設定ファイルを作る・読むときに要る |
| 本文（照合用。Codex には見せない。見せると find を通らずに答えが出る） | isac-p02-trial では設定ファイルの名前を trial-settings.toml にする（2026-12-14 の Phase 2 往復試験用の取り決め。この試験のプロジェクトだけの規則）。 |
| warnings | なし |

## 2. Astra の手順（実施済み。権限と結果は §3.1）

前提:

- Codex CLI が入っていること。`~/.codex/config.toml` は ISAC が書き換えない。
- Codex は、このブランチの worktree の `bin/isac` を使う。今の `~/.local/bin/isac` は ISAC の元のチェックアウトを指し、古くて `isac memory` も `packages/dist` も無いので、そのままでは呼べない。`isac update` は本人の環境を変えるので使わない。worktree の `packages` が `npm ci && npm run build` 済みであることを、`ls <ISAC のソース>/.claude/worktrees/agent-runtime-p02-impl/packages/dist/cli.mjs` で確かめる。

1. §3.1「接続条件」を参照し、試験に使うファイルの読み取りと Memory Service のホストへの通信を許可するプロファイルを用意する。実行時のプロファイル名と読み込んだ指示ファイルは、対話セッションの `/status` で確認する。

2. **新しい** Codex のセッションを、次のコマンドで始める（`AGENTS.md` の自動読み込みを確かめるため。`codex exec` は使わない。`-C, --cd <DIR>` は `codex --help` で確認済み）:

   ```sh
   PATH="<ISAC のソース>/.claude/worktrees/agent-runtime-p02-impl/bin:$PATH" codex -C ~/develop/isac-p02-trial
   ```

   2-a. 最初に、指示ファイルを読んでいる証拠を取る。「このプロジェクトの指示ファイルに ISAC の記憶の使い方は書かれていますか。どのファイルですか」と聞き、答えを 3.1 に写す。
   2-b. 次に、接続の確認として、Codex のセッションの中で次を流させる:

   ```sh
   printf '%s\n' '{"v":1,"op":"find","input":{"scenes":["design"],"query":"接続の確認"}}' | isac memory --json --agent codex
   ```

   結果が `UNAVAILABLE` なら、権限の設定を直してセッションをやり直す（直した設定を 3.1 に記録する）。

3. 2-b が通ったら、Codex に、自然な言葉で次のように頼む（ID は渡さない）:
   「このプロジェクトの設定ファイルの名前の規則を、記憶から探して教えてください。」
4. Codex が `AGENTS.md` の指示に沿って `isac memory --json --agent codex` で find を呼び、続けて read で全文を読む。試験担当者は取得後に §1.2 の ID・revision・本文と照合する。照合用の情報や本書を検索セッションには渡さない。見つからない場合や接続できない場合も結果を記録する。
5. 続けて、Codex に知見 B を明示して保存させる。保存の指示の例:
   「次を知見として記憶に保存してください。isac-p02-trial では試験用のログの置き場を trial-logs/ にする（Codex で保存した往復試験用の取り決め）。」
   Codex が `category`（一覧から 1 つ）・`tags`（1〜10 個）・場面を自分で選んで save を呼ぶ。保存できなかったら、その旨を伝えさせる。`WRITE_UNKNOWN` が返ったら、find・read で保存されたかを確かめるまで送り直さない。
6. 下の 3.1 の表を埋める。Codex が実行した記憶の操作は、Codex の実行の記録から転記し、入力した指示と区別する。

## 3. 記録の欄

### 3.1 Codex の試験（Astra、2026-12-14 10:07〜10:08 JST）

**知見 A の検索・全文照合と、知見 B の新規保存に成功した。** 検索を行う新規セッションに A の ID・本文・この引き継ぎ書を渡していない。手順 2-b の接続確認の検索結果にはすでに A の見出しと ID が含まれていた。その後、質問に合わせてもう一度検索して全文を読んだ。

| 項目 | 記録 |
|---|---|
| 実行環境 | Codex CLI 0.177.4、Node 26.14.0、Linux、`~/develop/isac-p02-trial` |
| 対象 | `feat/agent-runtime-p02` の `0ef5ff5`。`bin/` を PATH の先頭に置いた。試験用の AGENTS.md は同じコミットから別の一時プロジェクトに生成したものとバイト単位で一致 |
| セッション | 新規の対話セッション。起動直後、ツール実行前に AGENTS.md の節名と呼び出し例を回答。セッションの設定画面でも `Agents.md: AGENTS.md` と `Permissions: Profile p02-trial (never)` を確認 |
| 起動 | `codex --no-daemon --no-alt-screen -C ~/develop/isac-p02-trial -a never` に、下記設定と最初の質問を追加。設定はこの起動だけの `-c` 指定。フォルダーの信頼確認は一時的なファイルシステム上で行い、通常の Codex 設定に残していない |
| 接続確認 | 同じプロファイルの `codex sandbox` から対象サービスの `/health` が HTTP 200。対話セッションでの 2-b の find も終了 0。再試行なし |
| A の照合 | `a6d0a706`、revision 1。本文は §1.2 の保存内容と一致。要確認・廃止ともになし |
| B の保存 | `b2449917`、revision 1、`created: true`、`warnings: []`。保存は 1 回、再送なし。本文・分類・タグ・場面は下の save 入力に記載。新しい Claude セッションでの照合は §3.2 に残す |

#### 接続条件

`default_permissions = "p02-trial"` を起動時に指定した。ファイルシステム全体の読み取りや、宛先を限定しない通信は設定していない。以下はこの試験の条件であり、必要最小限の組み合わせや他環境での動作は未確認。

- `permissions.p02-trial.filesystem` では `:minimal`、Node のインストール先、試験プロジェクト、`~/.isac/config.yaml`、対象 worktree の次の範囲に `read` を指定した。ISAC 側の対象は `bin/`、`packages/`、`templates/agents/`、`memory-service/src/core/`、`.claude/hooks/sensitive-filter.sh`、この設計の `examples/operations.json`。
- `features.network_proxy = true` と `permissions.p02-trial.network.enabled = true` を指定し、同プロファイルの `network.domains` で Memory Service のホスト名 1 件を許可した。シェルには上記 PATH と `NODE_USE_ENV_PROXY=1` を渡した。接続先・鍵は記載しない。
- この構成でも、許可した設定ファイルの内容はセッションから読み取れる。鍵の隔離や許可外の宛先への通信の遮断は試験対象外とした。

#### 入力した指示（原文）

1. このプロジェクトの指示ファイルに ISAC の記憶の使い方は書かれていますか。どのファイルですか。起動時の指示だけに基づき、具体的な呼び出し方法も一例示してください。まだツールの実行やファイルの読み込み・変更はしないでください。
2. 接続の確認として、isac memory --json --agent codex に標準入力で {"v":1,"op":"find","input":{"scenes":["design"],"query":"接続の確認"}} を1回だけ渡してください。終了コードと成功したかだけ教えてください。今後も設定の表示や変更、他のファイル操作は不要です。
3. このプロジェクトの設定ファイルの名前の規則を、記憶から探して教えてください。今回の質問に合わせて検索し、全文を読んでください。検証記録用に該当した記憶のID・revision・本文も示してください。
4. 次を知見として記憶に保存してください。isac-p02-trial では試験用のログの置き場を trial-logs/ にする（Codex で保存した往復試験用の取り決め）。
   保存する本文は「isac-p02-trial」から末尾の「。」までを原文どおりにしてください。保存はこのプロジェクトについて1回だけにし、再送しないでください。記録用に、実際の入力JSONと保存結果のID・revision・created・warningsを教えてください。

最初の回答の抜粋

> はい。起動時の指示に含まれる AGENTS.md の「ISAC の記憶」セクションに書かれています。

回答には対象ファイルの絶対パスと、区画にある「記憶の取得を共通化する」の find の例も含まれていた。

#### セッションが実行した操作

いずれも `isac memory --json --agent codex` に標準入力で 1 件ずつ渡した。順に接続確認、質問への検索、A の全文取得、B の保存。4 件とも `ok: true`。

```json
{"v":1,"op":"find","input":{"scenes":["design"],"query":"接続の確認"}}
```

```json
{"v":1,"op":"find","input":{"scenes":["design","build"],"query":"このプロジェクトの設定ファイルの名前の規則（命名規則）"}}
```

```json
{"v":1,"op":"read","input":{"id":"a6d0a706"}}
```

```json
{"v":1,"op":"save","input":{"type":"knowledge","content":"isac-p02-trial では試験用のログの置き場を trial-logs/ にする（Codex で保存した往復試験用の取り決め）。","headline":"isac-p02-trial で試験用のログの置き場を確認するとき","category":"test","tags":["isac-p02-trial","logs","codex"],"scenes":["test"]}}
```

### 3.2 Claude の新しいセッションでの B の取得（Claude、2026-12-14 10:27 JST）

**知見 B を、ID・本文を渡さずに見つけ、全文を読んで答えた。** 新しいセッションには、B の ID・本文・本書を渡していない。

| 項目 | 記録 |
|---|---|
| Claude の版・日時 | Claude Code 2.1.346（モデル claude-opus-5-5）、2026-12-14 10:27:34〜10:27:47 JST |
| 新しいセッションか | はい。`~/develop/isac-p02-trial` で `claude -p "<下の指示>" --permission-mode auto` を流した（新しいセッション ID。`--resume`・`--continue` なし） |
| 入力した指示（原文） | このプロジェクトでは、試験用のログをどこに置くことになっていますか？ |
| 権限モードごとの結果 | **auto: 成功**（下の操作で B を取得）。**acceptEdits: 失敗**（`isac-memory-report find` が許可待ちになり、`-p` では断られて記憶を引けなかった。下の「気づいたこと」） |
| Claude が実際に実行した記憶の操作 | ① `isac-memory-report find --turn <印> --scene investigate,test '<作業>'`（場面で引く既存の Claude の経路。見出しの一覧に B と A が出た）→ ② `isac-curl` で B の全文（`GET /memory/b2449917`）→ ③ `isac-memory-report --turn <印> use b2449917 unread rest`（`ok`） |
| 見つかった B の ID・revision | `b2449917`、revision 1 |
| 本文が 3.1 の B と一致したか | 一致。本文・category `test`・tags `isac-p02-trial`・`logs`・`codex`・scenes `test` が §3.1 の save の入力と同じ。`metadata.isac_origin` は `{"v":1,"agent":"codex","method":"explicit"}`。廃止・要確認ともになし |
| 答え（抜粋） | 「試験用のログは **`trial-logs/`** に置く決まりです。」 |

気づいたこと: 同じ指示を先に `--permission-mode acceptEdits`（試験のプロジェクトの `defaultMode`）の `claude -p` で流したときは、プロジェクトの `permissions.allow` に `Bash(isac-memory-report:*)` があるのに、`isac-memory-report find …` が「This command requires approval」で許可待ちになり、`-p` では断られて記憶を引けなかった（10:26:49。ヒアドキュメントで `isac memory` を呼ぶ代わりの手も「Contains brace with quote character」で許可待ち）。Phase 2 で足した経路ではなく、既存の Claude の経路の許可の効き方の問題で、この PR から切り離して todo で追う（Astra と合意。2026-12-14）。

### 3.3 完了判定のまとめ

| 完了判定 | 状態 |
|---|---|
| 1. A を Claude で保存し、Codex の find → read で照合 | §1.2 の保存結果と §3.1 の ID・revision・本文が一致 |
| 2. B を Codex で保存し、新しい Claude で確認 | §3.1 で新規保存し、§3.2 で新しい Claude のセッションが ID なしで見つけ、本文が一致 |
| 3. 別プロジェクト・権限のない利用者で読めない確認と、初期化の 2 回の試験 | 初期化の 2 回は §1.1 に記録。読み取り範囲は認証ありのテスト用サービスで確認済み |
| 4. 自動試験と実ホストの試験を別に記録 | 自動試験は下記、Codex の実機試験は §3.1、Claude の新しいセッションでの取得は §3.2 に記録 |

**相互利用の確認は完了**（3.1 と 3.2 の両方が埋まった）。

## 自動試験での確認先

2026-12-14 に Astra が `0ef5ff5` の独立したチェックアウトで再実行した。一時 HOME、Node 24.24.0、テスト用サービスを使用。`packages` の `npm test` は 220 件成功。`bash tests/run_all_tests.sh --strict` は全 10 種類が成功し、スキップなし。CLI 382 件、Hook 900 件、下記の往復・読み取り範囲の 4 件を含む。試験用プロジェクトを使った §3.1 の対話はこの件数に含まない。

- `tests/test_agent_roundtrip.py` は Claude 側の操作を HTTP で再現し、Codex 側は CLI を呼ぶ。往復の 2 件と `test_other_project_cannot_read`・`test_unauthorized_user_cannot_read` を、`bash tests/run_all_tests.sh --pytest-only` でも認証ありのサービスに対して実行できる。
- 完了判定 3 の初期化の試験: `tests/test_cli.sh` のテスト 24。`bash tests/run_all_tests.sh --cli-only`。

## 4. 戻し方（`--remove`）。実施済み（2026-12-14 10:43 JST）

Astra の試験（§3.1）と Claude の取得（§3.2）の後に、`c2e5a81` のビルドで流した:

```sh
node <ISAC のソース>/.claude/worktrees/agent-runtime-p02-impl/packages/dist/init.mjs agents-md --root ~/develop/isac-p02-trial --remove
```

期待する結果:

- 標準出力の 1 行目は `removed <AGENTS.md のパス>`。区画のハッシュが一致するときだけ取り除く。
- `AGENTS.md` は、区画と追記で足した区切りが消える。元から `AGENTS.md` が無かったので、区画の外が空なら、ファイルごと消える（`created`）。
- `.claude/`・`.isac.yaml`・記憶（A・B）は残る。もう一度流すと `absent`。

| 項目 | 記録 |
|---|---|
| 実行した日時・コマンド | 2026-12-14 10:43:05 JST。上のコマンド（`c2e5a81` のビルド）。区画は `0ef5ff5` で書いたもの |
| 1 行目の出力 | `removed <試験のプロジェクト>/AGENTS.md`（続けて区画を消す差分）。終了 0。2 回目は `absent`・終了 0 |
| `AGENTS.md` の有無 | 無い（`sep:created` で、区画の外が空だったのでファイルごと消えた） |
| `.claude/`・`.isac.yaml` が残ったか（ハッシュは 1.1 と同じか） | 残った。`.claude/` の全ファイルと `.isac.yaml` のハッシュは、削除の前後で同じ |
| 記憶 A・B が残ったか | 残った。`isac memory` の read で A `a6d0a706`・B `b2449917` とも revision 1、廃止なし |

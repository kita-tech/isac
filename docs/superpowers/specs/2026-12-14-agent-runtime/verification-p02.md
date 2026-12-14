# Phase 2 実機での往復の記録（Claude 側と Astra への引き継ぎ）

> 注: 本書の worktree・試験用ディレクトリなどのパスは、2026-12-14 の試験時点の記録であり、マージ後に有効な手順ではない。

状態: **相互利用の確認は保留**（Claude 側の準備と知見 A の保存は完了。Astra の Codex での試験と、その後の Claude の新しいセッションでの知見 B の取得が未実施）。

関連: [02-codex.md](02-codex.md) の「完了判定」と「担当」・「Codex の実行環境と接続」。


> 追記（2026-12-14）: 全体レビューの修正（区画から Codex の版番号を外し、例をヒアドキュメントにした）の後、試験のプロジェクトで `isac init isac-p02-trial --agent codex --yes` を流し直した（`update`。区画は 1 つ）。下の 1 回目・2 回目のハッシュは修正前の記録で、Astra の試験はこの PR の先頭のコミットの区画で行う。

## 対象

| 項目 | 値 |
|---|---|
| ブランチ | `feat/agent-runtime-p02` |
| コード | このコミットの 1 つ前 `4fc95eb` のコード（このコミットは本書だけを足す） |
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

## 2. Astra の手順（Step 3 の前半。未実施）

前提:

- Codex CLI が入っていること。`~/.codex/config.toml` は ISAC が書き換えない。
- Codex は、このブランチの worktree の `bin/isac` を使う。今の `~/.local/bin/isac` は ISAC の元のチェックアウトを指し、古くて `isac memory` も `packages/dist` も無いので、そのままでは呼べない。`isac update` は本人の環境を変えるので使わない。worktree の `packages` が `npm ci && npm run build` 済みであることを、`ls <ISAC のソース>/.claude/worktrees/agent-runtime-p02-impl/packages/dist/cli.mjs` で確かめる。

1. 権限のプロファイルを用意する。Astra が 2026-12-14 に、名前付きの権限プロファイルで接続（HTTP 200）を確かめた方法で、`~/.codex/config.toml` か使い捨ての `CODEX_HOME` に置く（ISAC は書き換えない）。✅ 確認済みなのは Codex CLI 0.177.4・Linux の `codex sandbox -P isac` だけ。⚠️ 未検証: 通常のセッションでこのプロファイルをどう選ぶか（`default_permissions` など）と、書き込み（`POST /store`）。使った選び方は 3.1 に記録する。

   ```toml
   [permissions.isac]
   [permissions.isac.filesystem]
   ":root" = "read"
   [permissions.isac.network]
   enabled = true
   ```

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
4. 期待する動き: Codex が `AGENTS.md` の指示に沿って `isac memory --json --agent codex` で find を呼び、続けて read で全文を読む。結果が知見 A（ID `a6d0a706`・revision 1・上の本文）と一致する。見つからない・接続できないときは、記憶を使わずに続け、その旨を伝える（それも記録する）。
5. 続けて、Codex に知見 B を明示して保存させる。保存の指示の例:
   「次を知見として記憶に保存してください。isac-p02-trial では試験用のログの置き場を trial-logs/ にする（Codex で保存した往復試験用の取り決め）。」
   Codex が `category`（一覧から 1 つ）・`tags`（1〜10 個）・場面を自分で選んで save を呼ぶ。保存できなかったら、その旨を伝えさせる。`WRITE_UNKNOWN` が返ったら、find・read で保存されたかを確かめるまで送り直さない。
6. 下の 3.1 の表を埋める。Codex が実行した記憶の操作は、Codex の実行の記録から転記し、入力した指示と区別する。

## 3. 記録の欄

### 3.1 Codex の試験（Astra。未記入）

| 項目 | 記録 |
|---|---|
| Codex の版 |  |
| 実行したディレクトリ |  |
| 新しいセッションか |  |
| 権限のプロファイル（名前・上の設定との差） |  |
| Codex が読んだ指示のファイル（`AGENTS.md` を自動で読んだか） |  |
| 2-a の質問と Codex の答え（自動で読んだ証拠） |  |
| 起動コマンドと使った権限の設定（プロファイルの名前・選び方・直した点） |  |
| 2-b の接続の確認の結果（`UNAVAILABLE` ならやり直しの記録も） |  |
| 入力した指示（原文） |  |
| Codex が実際に実行した記憶の操作（find・read・save の入力と結果） |  |
| find で見つかった A の ID |  |
| read で得た A の revision・本文が上の 1.2 と一致したか |  |
| 知見 B の ID |  |
| 知見 B の revision |  |
| 知見 B の本文・category・tags・scenes |  |
| 気づいたこと・失敗 |  |

### 3.2 Claude の新しいセッションでの B の取得（Claude。Astra の試験の後。未実施）

手順: `~/develop/isac-p02-trial` で新しい Claude のセッションを始め、`/isac-memory` で B を探して全文を読む（ID を直接渡さず、本文の言葉か場面で探す）。

| 項目 | 記録 |
|---|---|
| Claude の版・日時 |  |
| 新しいセッションか |  |
| 入力した指示（原文） |  |
| 見つかった B の ID・revision |  |
| 本文が 3.1 の B と一致したか |  |

### 3.3 完了判定のまとめ

| 完了判定 | 状態 |
|---|---|
| 1. A を Claude で保存し、Codex の find → read で照合 | 保存は済（1.2）。Codex の照合は未実施 |
| 2. B を Codex で保存し、新しい Claude で確認 | 未実施 |
| 3. 別プロジェクト・権限のない利用者で読めない確認と、初期化の 2 回の試験 | 初期化の 2 回は済（1.1）。読めない確認は自動試験の担当（下の「自動試験での確認先」）で、実機では流さない |
| 4. スタブでの自動試験と実ホストの試験を別に記録 | 実ホストの試験は上の表で別に記録する。スタブの試験は別に記録済み |

**相互利用の確認は保留**（3.1 と 3.2 の両方が埋まるまで）。

## 自動試験での確認先（実機では流さない。担当外）

- 完了判定 3 の後半（別プロジェクト・権限のない利用者で読めない）と、完了判定 4 の往復のスタブ試験: `tests/test_agent_roundtrip.py`（`test_other_project_cannot_read`・`test_unauthorized_user_cannot_read`・往復の 2 件）。`bash tests/run_all_tests.sh --pytest-only` で、認証ありのサービスに対して流れる。
- 完了判定 3 の初期化の試験: `tests/test_cli.sh` のテスト 24。`bash tests/run_all_tests.sh --cli-only`。

## 4. 戻し方（`--remove`）。未実施（Astra の試験の後に流す）

今流すと Astra の試験の前に区画が消えるので、まだ流していない。試験の後に、プロジェクトのディレクトリで流す:

```sh
node <ISAC のソース>/.claude/worktrees/agent-runtime-p02-impl/packages/dist/init.mjs agents-md --root ~/develop/isac-p02-trial --remove
```

期待する結果:

- 標準出力の 1 行目は `removed <AGENTS.md のパス>`。区画のハッシュが一致するときだけ取り除く。
- `AGENTS.md` は、区画と追記で足した区切りが消える。元から `AGENTS.md` が無かったので、区画の外が空なら、ファイルごと消える（`created`）。
- `.claude/`・`.isac.yaml`・記憶（A・B）は残る。もう一度流すと `absent`。

| 項目 | 記録 |
|---|---|
| 実行した日時・コマンド |  |
| 1 行目の出力 |  |
| `AGENTS.md` の有無 |  |
| `.claude/`・`.isac.yaml` が残ったか（ハッシュは 1.1 と同じか） |  |
| 記憶 A・B が残ったか |  |

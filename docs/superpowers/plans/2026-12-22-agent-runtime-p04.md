# Phase 4 MCP（ローカル stdio）での公開 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `isac mcp serve --stdio [--project-dir <絶対パス>]` で、1 プロジェクトに固定した記憶の検索と全文取得を、CLI と同じ結果・権限・エラー分類で MCP ホストに渡す。

**Architecture:** `packages/mcp-server/` を足し、公式 SDK の低水準の `Server` を既存の `validateRequest` と `execute` に同じプロセスの中でつなぐ。起動時に設定と本人を固定し、呼び出しのたびに照らして、違いを見つけた時点で接続全体を終わらせる。SDK と標準入出力の間に小さな関門（`gate.ts`）を置き、初期化の順序、応答の送信、終了をここで決める。最初に出すのは `memory_find` と `memory_read` だけで、`memory_store` は別の承認を通るまで実装しない。

**Tech Stack:** TypeScript（Node 24 以上）、esbuild、`@modelcontextprotocol/server` 2.6.0、`node:test`、Bash、pytest。

**Spec:** [04-mcp.md](../specs/2026-12-14-agent-runtime/04-mcp.md)、[IF-01](../specs/2026-12-14-agent-runtime/interfaces/operations.md)、[操作例](../specs/2026-12-14-agent-runtime/examples/operations.json)、[IF-03](../specs/2026-12-14-agent-runtime/interfaces/summary.md)、[検証](../specs/2026-12-14-agent-runtime/verification.md)。実行者は両方を読む。

**状態（2026-12-23）:** **読み取り段階（Task 1〜7）は完了。Phase 4 全体は未完了**で、Task 8（保存）は別の承認まで保留。計画の独立レビューは 5 回。P04-PLAN-CODEX-REVIEW-1〜4 の指摘（必須 8・7・3・1 件、任意 6・4・2・0 件）を反映し、第 5 回（REVIEW-5）で合格した。進み具合は各 Task のチェックで示す。Task 7 の実機は終わり、結果は確定した（2026-12-23）: Claude Code は合格、Codex は対象外。Task 6 の Step 6（組み込みの `/code-review`）も終わった（2026-12-23。必須 0 件、任意 6 件）。2026-12-23 に Chief が `77994a5` の読み取り段階を承認した（下の「読み取り段階の承認の記録」）。

**承認の記録（2026-12-22）:** ユーザーが「全部推奨案でOK。同じメンバーで実装を進めてください。」と答え、**M1〜M12 を全部、推奨のとおり承認した**。M4 の「検知の範囲」と、M4・M7・M8・M9 に含まれる「CLI との差」の D1〜D5 も含む（D6 は 04-mcp.md の決まり）。次は、この承認の後も残る。

- Task 7 では、Claude Code と Codex の両方とも、隔離したコンテナの中で**人がログインする**。登録・信頼・承認の操作も人が行う
- Task 8（`memory_store`）は**別途の承認待ち**。M3 の承認は「読み取りを先に終え、保存は別の承認へ」であり、保存の承認ではない。「保存の扉」がそろうまで実装しない
- 承認した内容（依存の追加、版、上限、完了判定など）を変えるときは、止めて人に戻す

**読み取り段階の承認の記録（2026-12-23）:** Chief が、コミット `77994a5` の読み取り段階を承認した。

- 根拠: Task 1〜7 が終わった。組み込みの `/code-review` の指摘を直した後の `--strict` は 12 種類が全部成功した（Task 6 の Step 7）。最終の独立レビュー（P04-REVIEW-CODEX-6-FINAL）は、必須 0 件、任意 1 件の条件付き合格
- 対象のホスト: 合格は Claude Code 2.1.355 だけ。Codex CLI 0.178.0 は、登録中に終えた 1 秒後の「終了」の条件が不合格なので対象外
- 任意の 1 件: 試行用の合格の印（`probe-ok`）が残り、次の `read` が受け入れうる。道具は変えず、**制約として受け入れる**。`probe` が失敗したら、同じ場所で `read` をせず、試行を破棄して新しく作る（[制約](../specs/2026-12-14-agent-runtime/verification-p04.md#試行用の合格の印の制約2026-12-23)、[手順](../../../scripts/trial-p04/README.md#probe-が失敗したとき)）
- 範囲外: Task 8（`memory_store`）の承認は含まない。**Phase 4 全体の完了ではない**

**完了の 2 段階:** Task 1〜7 が終わり、**M5 で承認されたホストの少なくとも 1 つが Task 7 の実機に合格**したら「読み取り段階の完了」とする。合格が 1 つも無ければ（全部が未実施の場合も）完了と書かない。04-mcp.md は保存の許可・拒否の試験を完了判定に含むので、保存（Task 8）が残る間は Phase 4 全体を完了と書かない。全体の完了判定から保存を外すには、人の承認を得て 04-mcp.md を変える（M3）。

## 前提

基準のコミットは `14376e47c3b0197e39c6ea42af16ee15f7ab3539`（PR #218 のマージ後の `main`）。

コードで確認した今の状態:

- [execute](../../../packages/runtime/src/execute.ts) は `find`・`read`・`save` を実行し、例外を投げずに v1 の応答を返す。`RuntimeContext.agent` は `cli`・`claude-code`・`codex` だけで、`mcp` は無い
- [validateRequest](../../../packages/runtime/src/validate.ts) は未知のキーを断り、`turn` を `UNSUPPORTED` にする
- [resolveConfig](../../../packages/runtime/src/config.ts) は `.isac.yaml` が無いと `default_project` に落ちる
- [createClient](../../../packages/client/src/client.ts) は `fetch` と期限を差し込める。中断の信号を渡す口は無い
- 単発の CLI のマスクは [filter.ts](../../../packages/runtime/src/filter.ts)（bash の子プロセス）、配布版 v1 は [mask.ts](../../../packages/runtime/src/mask.ts)（子プロセスなし）
- [build.mjs](../../../packages/scripts/build.mjs) は、登録していない入力があるとビルドを止める。今は実行時の依存が 0 件なので、SDK を束ねると `node_modules` の入力で必ず止まる
- [bin/isac](../../../bin/isac) の `cmd_memory` はソースの `packages/dist/cli.mjs` を起動する。[isac-dispatch](../../../bin/isac-dispatch) は `memory --session` と `runtime` 以外をソースの CLI に渡すので、`mcp` のための変更は要らない

### 3F で触れた「Codex の Hook（Phase 4）」との関係

[3F の計画](2026-12-17-agent-runtime-p03f.md) は範囲外の表に「Codex の Hook（Phase 4）」と書き、後続への引き継ぎでも Codex の入口に触れている。一方、04-mcp.md はホストの Hook の代行を範囲外とする。この計画は 04-mcp.md に従う。

- Codex の Hook、ターン、利用報告はこの Phase に含めない。要るなら別の設計書を作り、番号は人が決める
- この計画で Codex に関わるのは、Codex が MCP ホストとして `memory_find`・`memory_read` を呼ぶ試験だけ
- 単発の CLI、Claude の Hook、legacy の既定、`isac init --agent codex` の区画は変えない

## 公式資料で確かめたこと

確認日はすべて 2026-12-22。「公開物」は npm の tarball を一時フォルダに展開して読んだもので、導入も実行もしていない（`server` は公開された integrity と一致）。

| # | 事実 | 出典 |
|---|---|---|
| S1 | 現行の版は 2026-07-28。要求ごとに版と能力を運び、`initialize` の握手は無い。2025-11-25 以前は握手で始まる | [versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) |
| S2 | 2026-07-28 では、サーバーは文脈（能力・版・相手の素性など）を作るのに同じ接続の前の要求に頼ってはならない（MUST NOT）。要求をまたぐ状態は、クライアントが要求ごとに渡す明示の識別子で参照する（MUST）。同じ接続やプロセスの再利用を求めない（SHOULD NOT）。接続を会話の代わりに扱わない（注記） | [basic の Statelessness](https://modelcontextprotocol.io/specification/2026-07-28/basic) |
| S3 | 2025-11-25 の stdio は 1 行 1 メッセージ。stdout には MCP のメッセージだけを出す（MUST NOT）。ログは stderr に出してよい。終了はクライアントが stdin を閉じて始め、終わらなければ SIGTERM、SIGKILL と進む（SHOULD） | [transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)、[lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) |
| S4 | 新旧両対応のクライアントは `server/discover` で調べ、旧式のサーバーなら `initialize` に戻る。新式だけのクライアントは旧式のサーバーで失敗する | [2026-07-28 の stdio](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio)、versioning の互換表 |
| S5 | 2025-11-25 では、知らないツールと形の不正な要求はプロトコルのエラー（例は `-32602`）、入力の検証と業務の失敗は `isError:true` の結果。注釈は、信頼できるサーバーのものでない限り信頼しない（MUST）。**2025-06-18 と 2024-11-05 は `Invalid arguments` をプロトコルのエラーにも挙げる**ので、この分け方を古い版の根拠にはできない | [2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)、[2025-06-18](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)、[2024-11-05](https://modelcontextprotocol.io/specification/2024-11-05/server/tools) |
| S6 | 取り消された要求に応答しないことは、2025-11-25 でも 2026-07-28 でも **SHOULD**（MUST ではない）。処理が終わった後に届いた取り消しは無視してよい（MAY）。行き違いは両者が問題なく扱う（MUST）。`initialize` は取り消せない（クライアントの MUST NOT） | [2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation)、[2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/cancellation) |
| S7 | `@modelcontextprotocol/server` の最新は 2.6.0（2026-12-17 公開、Node 20 以上）。依存は `core` 2.6.0、`zod` ^4.2.0、`@opentelemetry/api` ~1.9.0。旧系列の `@modelcontextprotocol/sdk` は 1.32.3 で、直接の依存は 17 個 | [npm server](https://registry.npmjs.org/@modelcontextprotocol/server)、[npm sdk](https://registry.npmjs.org/@modelcontextprotocol/sdk) |
| S8 | 2.6.0 の `Server` を `StdioServerTransport` に直接つなぐと旧式として動く。既定では 2025-11-25、2025-06-18、2025-03-26、2024-11-05、2024-10-07 の 5 版に応じる。`supportedProtocolVersions` で絞れ、一覧に無い版を求められたら一覧の先頭の版を返す。新式の版が一覧に無ければ `server/discover` は登録されず `-32601`。`serveStdio` は新旧の両方に応じるので使わない | 公開物（`mcp-*.mjs` の `_oninitialize`・コンストラクタ、`src-*.mjs`）、[SDK の版の説明](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/protocol-versions.md) |
| S9 | 2.6.0 の stdio は、JSON として読めない行を黙って捨てる。JSON だが JSON-RPC でない行は `onerror` に渡して続ける（どちらも応答しない）。`maxBufferSize`（既定 10 MiB）は 1 行ではなく、未処理の残りと届いた塊の合計の上限で、超えると接続を閉じる。改行も数える。stdin が終わると処理中の要求を中断し、応答しない | 公開物（`stdio.mjs`、`src-*.mjs` の `ReadBuffer`） |
| S10 | Claude Code 2.1.323 以降は 2026-07-28 に対応し、対応しないサーバーには旧式の握手でつなぐ。終了時は SIGINT、100 ms 後に SIGTERM、さらに 400 ms 後に SIGKILL。サーバーの環境に `CLAUDE_PROJECT_DIR` を入れる | [Claude Code の MCP](https://code.claude.com/docs/en/mcp) |
| S11 | Claude Code は、成功した結果が 50,000 文字か 25,000 トークンを超えるとファイルに保存して置き換える。エラーの文は約 11,000 文字を超えると中央を省く | 同上 |
| S12 | Claude Code は、ツールの `_meta["anthropic/requiresUserInteraction"]: true` があると、`acceptEdits`・`auto`・`bypassPermissions` や許可の規則があっても毎回確認し、「次から聞かない」を出さない。`dontAsk` と答える人のいない `-p` では拒否する。例外は Agent SDK の `canUseTool` で、アプリが承認を返せる | 同上、[permission modes](https://code.claude.com/docs/en/permission-modes) |
| S13 | Codex は stdio の `command`・`args`・`env`・`env_vars`・`cwd` と `enabled_tools`、ツールごとの `approval_mode`（`auto`・`prompt`・`writes`・`approve`）を持つ。起動の期限は 10 秒、ツールは 60 秒、最初のツール一覧を作るときに任意のサーバーを待つのは既定で 1 秒（`mcp_optional_startup_grace_ms`）。入力の Schema は 5,000 バイトを超えると縮める | [Codex の MCP](https://learn.chatgpt.com/docs/extend/mcp)、[設定の一覧](https://learn.chatgpt.com/docs/config-file/config-reference) |
| S14 | Codex は `approvals_reviewer = "auto_review"` で、承認の対象を人ではなく自動の審査に回せる。MCP のツールも対象 | [Codex の承認](https://learn.chatgpt.com/docs/agent-approvals-security) |
| S15 | 2025-11-25 の握手: 求められた版に対応していれば同じ版を、していなければ自分の対応する別の版を返す（MUST）。クライアントはその版に対応しなければ切断する（SHOULD）。初期化の後、クライアントは `notifications/initialized` を送る（MUST）。`initialize` の応答の前に ping 以外を送らない（クライアントの SHOULD NOT）。要求の ID は同じセッションで再利用しない（MUST NOT） | [lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)、[basic](https://modelcontextprotocol.io/specification/2025-11-25/basic) |
| S16 | 2.6.0 の実際の口: `Server`・`ProtocolError`・型 `Transport` は `@modelcontextprotocol/server`、`StdioServerTransport(stdin, stdout, { maxBufferSize })` は `@modelcontextprotocol/server/stdio`。`setRequestHandler("tools/call", (request, ctx) => …)` の `ctx.mcpReq.id` と `ctx.mcpReq.signal` で要求と取り消しが分かる。**初期化前の要求を断る処理、2 回目の `initialize` を断る処理、処理中の ID の重なりの検査は無い**。応答は、取り消し済みなら `send` を呼ばずに捨てる | 公開物（`index.d.mts`・`stdio.d.mts`・`src-*.mjs` の `_onrequest`） |
| S17 | 2.6.0 の `send()` は、`stdout.write` が `true` ならすぐ、`false` なら `drain` で成功になる。**`true` は Node の溜め込みに入っただけで、書き終えたことを示さない**。Node の標準出力は、POSIX のパイプでは非同期。`write` のコールバックは、その塊を扱い終えたときに呼ばれる。ホストが読んだことを知る手段は、MCP にも無い | 公開物（`stdio.mjs`）、[Node の process I/O](https://nodejs.org/docs/latest-v24.x/api/process.html#a-note-on-process-io)、[Node の stream](https://nodejs.org/docs/latest-v24.x/api/stream.html#writablewritechunk-encoding-callback) |
| S18 | Claude Code の `--tools ""` は組み込みのツールを全部外す（MCP のツールが残る間は `EndConversation` だけ残る）。`--strict-mcp-config` は渡したファイル以外の MCP の登録を読まない。`-p --output-format stream-json` の `system/init` に、使えるツールと MCP サーバーの一覧が出る | [CLI](https://code.claude.com/docs/en/cli-reference)、[headless](https://code.claude.com/docs/en/headless) |
| S19 | Codex は `features.shell_tool` でコマンドの実行を外せるが、`features.unified_exec` は利用者が切っても無視される。**設定だけで端末の実行を止め切れるかは、資料からは言えない**。`shell_environment_policy` で子に渡す環境変数を外せるので、親で設定した変数が子に届くとは限らない | [設定の一覧](https://learn.chatgpt.com/docs/config-file/config-reference) |
| S20 | Claude Code の管理設定（managed）の Hook は、管理設定以外の `disableAllHooks` では止まらず、管理設定で強制されたプラグインの Hook も動き続ける。`--setting-sources` でも外れない（Agent SDK の `settingSources` で明記）。届く経路は、端末のファイル（Linux と WSL は `/etc/claude-code/`）、macOS の plist・Windows のレジストリ、サーバー配布の 3 系統。サーバー配布は Team・Enterprise のログイン、`CLAUDE_CODE_OAUTH_TOKEN`、直接設定した API キーなどで**起動時に取得**し、手元の控えは `~/.claude/remote-settings.json`。**控えが無くても、最初の起動で届きうる** | [hooks](https://code.claude.com/docs/en/hooks#disable-or-remove-hooks)、[設定の一覧](https://code.claude.com/docs/en/settings-reference#disableallhooks)、[managed settings](https://code.claude.com/docs/en/managed-settings)、[server-managed settings](https://code.claude.com/docs/en/server-managed-settings) |

### 確認できなかったこと

| # | 不明な点 | 実装前か実装中の確かめ方 |
|---|---|---|
| U1 | Codex が MCP のどの版で話すか。0.178.0 の `Cargo.toml` は `rmcp` 3.12.1 を指すが、版の交渉は未確認 | Task 7 の `probe.mjs` で、最初の要求の `method` と版だけを記録する |
| U2 | Codex が stdio の子に `HOME`・`PATH`・代理接続の変数を渡すか、sandbox の中で起動するか | Task 7 の `probe.mjs` で変数の有無だけを記録する（隔離したコンテナの中の値で、通常の利用での値ではない）。`serve.sh` は環境を空から作るので影響を受けない。通常の登録で足りなければ `env_vars` に名前を足す |
| U3 | Claude Code が stdio の子を起動するときの作業ディレクトリの保証 | 登録の例では必ず `--project-dir` を付け、これに頼らない |
| U4 | Codex が長いツールの結果をどこで切るか（既定値の記載を見つけられなかった） | Task 7 で本文 10,000 文字の合成の記憶を読む |
| U5 | SDK 2.6.0 が esbuild の 1 ファイルに束ねて動くか、起動にかかる時間 | Task 1 の最初の手順。動かなければ中止条件 |
| U6 | 接続中に設定だけが変わったときの、各ホストの再接続の見え方 | Task 7 で実機を見る。`/mcp` の Reconnect で戻る想定（S10 の資料）だが、確かめていない |
| U7 | 標準出力の読み手が止まったときに、Node 24・26 で期限の時計が動き続け、`write` のコールバックが書き終わりに呼ばれるか（S17 の資料からの推定） | Task 4 の最初の手順。違えば中止条件 |
| U8 | コンテナの中でログインした Claude Code に、サーバー配布の管理設定の Hook が届くか（S20） | Task 7 の Step 4 で、起動後に `/hooks` を見る。1 件でもあれば「未実施」。届いても、普段の設定・鍵・`isac` には届かない |

結果（2026-12-23、Task 7。[記録](../specs/2026-12-14-agent-runtime/verification-p04.md)）: U1 は解決（Codex は 2025-06-18 を提案し、2025-11-25 を受け入れた）。U2 は `HOME`・`PATH` があることだけ分かり、代理接続の変数を渡すかと sandbox の中かは不明のまま。U4 は末尾まで届いたが、途中が省かれたかは不明。U6 は、Claude Code は Reconnect、Codex は再起動の後の検索で戻った。U8 は、hooks off で画面に「no hook command runs」と出て、動く Hook は無かった（件数の数値は画面に出ない）。

## 実装を始める前の判断（2026-12-22 に人が承認済み）

M1〜M12 のすべてを、下の「推奨」のとおりに進めることを人が承認した（冒頭の「承認の記録」）。「ほかの案」は採らない。

| # | 決めること | 推奨（承認済み） | 理由とほかの案 | 承認で受け入れたこと |
|---|---|---|---|---|
| M1 | 対応する MCP の版 | **初回は 2025-11-25 の 1 版だけ**を `supportedProtocolVersions` に明示 | 「この接続で返した ID だけ」は、2026-07-28 の MUST NOT と MUST に反する（S2）。新旧両対応で許可の表をプロセスに持つ案も同じ。新式で `find` が返す札を `read` に渡す案は IF-01 の入力を変える。2025-06-18 以前はエラーの分け方が違い（S5）、版ごとの契約試験が要る | 2025-11-25 を話せないホストは対象外。Claude Code は旧式に戻れる（S10）。Codex は U1 で確かめる |
| M2 | SDK | `@modelcontextprotocol/server` 2.6.0 を固定 | 今の安定版の系列で、推移的な依存が 3 個。旧系列は直接の依存が 17 個、自作は版の交渉と取り消しの保守を抱える | `packages/` の開発時の依存が増える（束ねて使う）。CLAUDE.md の禁止事項は「**外部サービス**への依存」で、ローカルの SDK はそれに当たらない。それでも依存の追加なので承認を求め、承認された |
| M3 | 保存（`memory_store`） | 読み取り段階を先に終え、保存は別の承認へ | サーバーは、ホストの承認の設定も人が押したかも確かめられない。Codex は自動の審査に回せる（S14）。Claude Code の S12 は実機で未確認 | 保存が残る間、Phase 4 全体は未完了。完了判定を変えるなら、承認の後に 04-mcp.md を直す |
| M4 | 本人の確認の範囲と回数 | 比べるのは `/me` の `user_id`・`team_id`・`is_shared_admin_key` の 3 つ。操作の前と、成功した `find`・`read` の後に確かめる | 起動時だけでは「認証主体が変わったら閉じる」を満たせない。前だけでは、通信の途中で変わった結果を返す | **プロジェクトの所属や役割の変化は、主体の変化として検知しない**（下の「検知の範囲」）。1 回の呼び出しで `/me` が最大 2 回増える（team の `read` は 3 回） |
| M5 | 対象ホストと順番 | Claude Code 2.1.355、次に Codex CLI 0.178.0。どちらも読み取り | 旧式への戻りが公式資料にあるのは Claude Code だけ。Codex は U1・U2 の結果で合否を決める | 実機の登録と会話は人が行う。自動更新されたら版を記録し直す |
| M6 | ID の寿命と上限 | 接続の終わりまで、最大 10,000 件。古い順に外し、見せ直した ID は新しい扱いにする | 1 回は最大 100 件なので 100 回分。最後の `find` の分だけにすると、2 回引いた後に前の ID を読めない | 外れた ID は `memory_find` で引き直す。ただし、**同じ検索でも同じ ID が必ず戻るとは限らない**（記憶の追加や 100 件の上限で変わる） |
| M7 | マスクの実装 | `mask.ts`（配布版 v1 と同じ） | 子プロセスが無いので、終了時に残る物が無い。`filter.ts`（単発の CLI と同じ）は bash を起こす | CLI との差 D3 |
| M8 | 並行の数 | 同時 4、待ち 32、超えたら `RATE_LIMITED` | Claude Code は読み取りを並べて呼ぶ。待ちも 10 秒の期限に入れる。数値は初期案で、負荷は測っていない | CLI との差 D5 |
| M9 | 大きさの上限 | 応答の本文は 4 MiB。入力の溜め込みは 1,114,112 バイト（1 MiB + 64 KiB）。ツールの結果は切らない | サービスは最大 2,000 件の候補を返し、100 件に絞るのは Runtime が読んだ後。**1 MiB では正常な `find` が落ちうる**。4 MiB は防御のための値で、正常な応答が必ず収まる保証ではない（下の「4 MiB の根拠と限界」）。入力で保証するのは **1 行 1 MiB（改行込み）まで通る**こと。1,114,112 バイトは SDK の未処理の溜め込みの上限で、1 行の長さの上限ではない（S9） | CLI との差 D4。大きすぎる入力では接続が閉じる（S9） |
| M10 | 読み取りの注釈 | `readOnlyHint:true` | 利用者のデータを変えない。`read` がアクセス数を増やすことは文書に書く | Codex の `writes` で確認が出なくなる |
| M11 | 配布 | `isac memory` と同じく、ソースの `packages/dist/mcp.mjs` を起動 | 1 つのプロセスは起動時のコードのまま動くので、会話ごとの版の固定が要らない | v1 の非常停止は効かない。止めるときはホストの登録を外す。更新後は再接続が要る |
| M12 | 起動時に Memory Service へ届かないとき | 起動を失敗にする | 04-mcp.md の「起動時に固定」のとおり。後から固定する案は仕様の変更になる | 復旧後の再接続は手作業 |

### 検知の範囲（M4 の詳細）

今の `Client.me()` は 3 項目だけを返す。サービスの `/me` は `role`・`is_admin`・`projects` も返すが、比べない。

| 変化 | どう分かるか | 結果 |
|---|---|---|
| 鍵の持ち主、チーム、共有の管理者キーかどうか | 前後の `/me` と、team の `read` が `execute` の中で呼ぶ `/me` の 3 項目 | `DENIED`、接続を閉じる |
| 鍵が無効になった | 401 | `AUTH`、接続を閉じる |
| 管理者でない利用者が、対象のプロジェクトから外れた | `find` はサービスが 403 を返す | `DENIED`、接続を閉じる |
| 同上 | そのプロジェクトの project スコープの記憶の `read` は、サービスが 404 を返す（存在しない記憶と区別できない） | `NOT_FOUND`、**閉じない** |
| プロジェクトでの役割、全体の `role`・`is_admin` | 検知しない | 読めるかどうかは、要求ごとにサービスが決める |

読む権限の最終判定はどの要求でもサービスが行うので、検知しない変化があっても、外れた後に始めた要求で、そのプロジェクトの本文は渡らない（global と自分の team の記憶は、所属と関係なく読める。管理者は外れても読める）。始めた後に外れた `read` の本文は返りうる（単発の CLI と同じ）。

ほかの案: 所属の変化でも閉じるなら、`me()` の型と戻り値は変えず、`client.ts` に `meAccess(projectId)`（3 項目に、そのプロジェクトの役割と `is_admin` を足して返す。項目が無い版は「不明」）を足す。同じ `/me` で足りるので要求は増えない。選ぶなら、Task 2 に「役割だけ変わった」「外れた」「項目の無い古いサービス」の試験を足す。

### CLI との差（M4・M7・M8・M9 で承認済み）

これ以外の差は契約の試験で落とす。

| # | 単発の CLI | MCP | 元 |
|---|---|---|---|
| D1 | 操作だけを送る（team の `read` は `/me` 1 回） | 前の `/me` が失敗すると操作を送らず、後の `/me` が失敗すると成功した結果を捨てる。エラーは `/me` の側のコード。`read` の結果を捨てても、サービスのアクセス数は増えている | M4 |
| D2 | 10 秒を操作だけで使う | 10 秒に、待ち・前後の `/me`・操作を全部入れる。CLI なら間に合う遅い応答が `UNAVAILABLE` になりうる | M4・M8 |
| D3 | 伏せ字の後の残りを調べない | 検出対象の一部が残る入力と、**残りを調べ切れない入力（検査の予算の超過）** も `FILTER_FAILED` | M7 |
| D4 | 応答の大きさに上限なし | 4 MiB を超えたら `INVALID_RESPONSE`。`/me` の応答も対象。今の上限で作られた記憶の `find` では起きない見積りだが、保証はしない | M9 |
| D5 | 並行の上限なし | 37 件目から、送らずに `RATE_LIMITED` | M8 |
| D6 | どの ID も `read` できる。`default_project` を使える | 返していない ID は `DENIED`、`.isac.yaml` が無ければ起動しない | 04-mcp.md |

#### 4 MiB の根拠と限界

`find` の応答を、サービスのコードの上限から数えた（⚠️ 計算だけで、実測していない）。1 件は、鍵の名前・記号・7 場面・`needs_review` で 131 バイト、見出しは 80 文字がすべて JSON で 6 バイトに化け、「（見出しなし）」の 21 バイトが付くとして 501 バイト。これに ID を足し、候補の上限の 2,000 件を掛ける。

| 応答 | ID 1 件 | 2,000 件 |
|---|---|---|
| IF-01 で成功になる最大（ID は ASCII 128 文字） | 128 バイト | 約 1.52 MB |
| サービスが作れる最大（取り込みの ID は 128 文字までで、文字の種類を絞らない） | 768 バイト | 約 2.80 MB。1 件でも IF-01 に合わない ID があれば `INVALID_RESPONSE` |

次は見積りに入らない: 今の長さの上限より前に作られた記憶、項目を足した将来のサービス。`/me` の `projects` は件数の上限が見当たらず、`/me` の大きさの最大は決められない。所属が極端に多い利用者では、`/me` が 4 MiB を超えて全部の呼び出しが `INVALID_RESPONSE` になりうる。

エラーの優先順位は、上から順に次のとおり。

1. 接続を閉じる原因: 設定の変化、主体の違い、401、403。操作の 401・403 と設定の変化が重なったら、`terminate` は先に見つけた `auth` の 1 回だけ（終了値 3）で、応答は後から照らした設定の側の `DENIED`・`CONFIG`
2. 操作の失敗: CLI と同じコードのまま返す。**失敗した操作の後に、照合のための `/me` を足さない**（本文が無いので守る物がなく、`NOT_FOUND` や `RATE_LIMITED` が `/me` の障害に置き換わるのを防ぐ）。設定の照合だけは通信なしで行う。主体の変化は次の呼び出しの前で見つかる。team の `read` が内部で呼ぶ `/me` で見つけた違いは 1 に当たる
3. 操作は成功し、後の `/me` が失敗: 結果を捨て、`/me` の側のコード。閉じない

### 保存の扉（M3 の詳細）

次がすべてそろうまで `memory_store` の実装（Task 8 の Step 2 以降）に着手しない。2・3 を確かめる道具（Task 8 の Step 1）は、1 の後に保存なしで先に作る。欠けている間、保存は未提供で、Phase 4 全体は未完了のまま。

1. 読み取り段階（Task 1〜7）が終わっている
2. 対象ホストの実機で、許可の規則がある場合も含めて、保存の 1 件ごとに内容を見せて人に聞くことを確かめた
3. 保存を持たない試験用のサーバーで、拒否と、答える人がいない起動では、`tools/call` がサーバーに届かないことを確かめた
4. その組（ホスト・版・承認の設定）だけを対象にすることと、下の取り消しの扱いを、人が承認した

3 はホストの振る舞いを示すだけで、実装した保存が `POST` を送らないことの証明にはならない。`POST /store` の件数は、Task 8 で実装した後にスタブで改めて数える。

| 取り消し・切断の時 | `POST /store` | ホストに見える結果 |
|---|---|---|
| 承認の前（拒否・取り消し・答える人なし） | 0 件（`tools/call` が届かない） | ホストの拒否の表示 |
| 承認の後、送信の前（枠待ち・本人の確認・マスクの間） | 0 件。送信の直前にも取り消しを見る | 応答なし |
| 送信の後 | 0 件か 1 件。**サーバーからは分からない**（試験では、スタブが受けたのを見てから取り消し、1 件に決める） | 応答なし。結果は不明 |

送信の後は、`WRITE_UNKNOWN` を受け取った場合も、取り消しで応答が無い場合も、自動で送り直さない。次の接続でも送らない。先に検索で保存の有無を確かめる。

`--allow-store` は人が起動の設定で選ぶ印で、承認の証拠ではない。サーバーはホストの名前を見て保存を許可しない。

## Global Constraints

- 既定の一覧は `memory_find`・`memory_read` の 2 件。Task 8 の前は `--allow-store` を知らない引数として断る
- 標準出力は MCP のメッセージだけ。起動前の失敗でも標準出力は 0 バイトで、理由は標準エラーに出す
- 標準エラーは 2 種類だけ。動作中は 1 回の呼び出しごとに `isac mcp <操作> <ok|コード> <ms>ms` の 1 行。起動の失敗は `isac mcp start <コード>` の 1 行と、生成物が無い・古い・Node が足りないときだけ固定の案内 1 行。検索語、本文、ID、鍵、URL、パスを出さない（案内は「ISAC のソースの packages で npm ci && npm run build」と書き、実際のパスを入れない）
- ツールの引数から URL、鍵、project、session、モデル名を受けない
- 応答は v1 の JSON を `content` のテキスト 1 件にする。`ok:false` なら `isError:true`。`structuredContent` は使わない
- 取り消された要求には応答しない。MCP の仕様では SHOULD（S6）だが、ISAC では必須にする。取り消しより先に書き始めた応答は取り戻せないので、例外とする。`initialize` への不正な取り消しは無視して応答する
- 失敗を自動で送り直さない。鍵を外したり、別の接続先に変えたりもしない
- 端末にファイルを書かない。ID は接続中のメモリだけに置く
- `isac install`・`update`・`init` は MCP を登録しない。`setup_mcp_servers` と許可の一覧は変えない
- Memory Service、Hook、`isac-dispatch`、`isac memory` の入出力は変えない
- Node 24 以上。コマンドから `npm` を動かさない
- 試験は一時の `HOME`・`ISAC_GLOBAL_DIR` と、`127.0.0.1` のスタブか試験用サービスだけを使う。子プロセスの環境は、引き継がずに空から作る（`MEMORY_SERVICE_URL`・`ISAC_MEMORY_API_KEY` は設定ファイルより優先されるため）。Task 7・8 の実機も例外にしない。Claude Code と Codex は隔離したコンテナの中だけで起動し、普段の `HOME` を使わない
- この計画の「HTTP 0 回」は、起動時の `/me` 1 回を除いた数。試験は `initialize` の前に受け口の記録を区切って数える

TypeScript の試験 1 本の流し方（以下 `T <名前>`）:

```bash
cd packages && npm run build && npx esbuild test/<名前>.test.ts --bundle --platform=node --format=esm --outdir=dist-test --loader:.md=text --out-extension:.js=.mjs --log-level=warning && timeout 120 node --test dist-test/<名前>.test.mjs
```

## Review Focus

仕様に明記が無く、使う人が困りやすい 5 件。試験は右の Task に置く。

1. ある要求が本人の変化を見つけたとき、並んで動く別の要求が古い本人の結果を返す。見つけた時点で全部を止める（Task 4）
2. `find` の応答が取り消しや書き込みの失敗で届かなかったのに、その ID を読める。書き終えるまで許可しない（Task 3・4）
3. 作業ディレクトリに `.isac.yaml` が無く、`default_project` がある。別のプロジェクトを引かずに `CONFIG` で起動しない（Task 2）
4. ホストが標準出力を読まなくなる。期限で終わり、プロセスを残さない（Task 4）
5. パスに空白と日本語があり、ホストが `isac` のリンクから起動する。正しいプロジェクトで動く（Task 5）

## ファイルの構成

| ファイル | 責務 | Task |
|---|---|---|
| 作成 `packages/mcp-server/src/main.ts` | 実プロセスに結ぶだけの入口 | 1・4 |
| 作成 `packages/mcp-server/src/args.ts` | 引数の読み取り | 1 |
| 作成 `packages/mcp-server/src/connection.ts` | 設定と本人の固定、照らし直し、`me()` の見張り | 2 |
| 作成 `packages/mcp-server/src/http.ts` | 中断・本文の上限・401 と 403 の観測を足した `fetch` | 2 |
| 作成 `packages/mcp-server/src/presented.ts` | 返した ID の表（保留・書き込み中・確定） | 3 |
| 作成 `packages/mcp-server/src/limiter.ts` | 同時実行と待ちの上限 | 3 |
| 作成 `packages/mcp-server/src/tools.ts` | ツールの定義と、v1 への変換・実行 | 3 |
| 作成 `packages/mcp-server/src/gate.ts` | SDK と標準入出力の間の関門。初期化の段階、応答の順番書き、ID の確定、終了 | 4 |
| 作成 `packages/mcp-server/src/server.ts` | 起動の順序、SDK との接続、終了値 | 4 |
| 変更 `packages/runtime/src/execute.ts` | `agent` の型に `mcp` を足す | 3 |
| 変更 `packages/cli/src/main.ts` | `Agent` を 3 つの値に固定し、`--agent mcp` を断り続ける | 3 |
| 変更 `packages/scripts/build.mjs`、`packages/cli/src/buildhash.ts`、`packages/package.json`、`packages/package-lock.json`、`packages/tsconfig.json` | 入口、依存、生成物のハッシュ | 1 |
| 変更 `bin/isac` | `mcp serve` の分岐と help | 5 |
| 作成 `packages/test/mcp-{build,connection,tools,gate,server,contract}.test.ts`、`packages/test/fixtures/mcp-client.ts` | 試験と、SDK を使わない JSON-RPC の子プロセス用の道具 | 1〜4・6 |
| 変更 `packages/test/{buildhash,manifest,cli}.test.ts`、`tests/test_cli.sh`、`tests/test_runtime_dist.sh`、`tests/test_agent_roundtrip.py` | 既存の試験の追従と回帰 | 1・3・5・6 |
| 変更 `README.md`、`CLAUDE.md`、`tests/README.md`、`04-mcp.md`、`operations.md`、設計の `README.md`、`verification.md` | 使い方と、人が承認した判断 | 6・7 |
| 作成 `scripts/trial-p04/`（中身は Task 7 の表）、変更 `tests/test_runtime_dist.sh` | 接続先を閉じ込めた実機試験の起動経路と、専用のスタブ | 7 |
| 作成 `scripts/trial-p04/approval-mock.mjs`、変更 `scripts/trial-p04/{setup.sh,run-claude.sh,serve.sh,README.md}`、`tests/test_runtime_dist.sh` | 承認の検証用の模擬と、保存を有効にした起動の検査 | 8 |

依存の順は 1 → 2 → 3 → 4 → 5 → 6 → 7。Task 8 は扉が開いたときだけ。PR は 1〜6 で 1 つ、実機の道具と記録（7）で 1 つにする。

## 共有の型

```ts
// args.ts
export type ServeArgs = { projectDir: string | null };
export function parseServeArgs(argv: string[]): ServeArgs; // 不正は IsacError("INVALID_INPUT")

// connection.ts
export type Principal = { userId: string; teamId: string | null; sharedAdmin: boolean | null };
export type Fixed = { config: ResolvedConfig; projectDir: string; principal: Principal };
export type Check = { ok: true } | { ok: false; error: IsacError; close: boolean };
export function resolveProjectDir(arg: string | null, cwd: string): string; // 実体パス
export function loadLocal(env: Env, projectDir: string, fs: ConfigFs): ResolvedConfig; // local 以外は CONFIG
export function checkLocal(fixed: Fixed, env: Env, fs: ConfigFs): Check;
export async function fetchPrincipal(client: Client): Promise<Principal>;
export async function checkPrincipal(fixed: Fixed, client: Client): Promise<Check>;
// me() だけを包む。固定した 3 項目と違えば、値を返す前に onChange を同期で呼ぶ。戻り値と例外は変えない
export function watchPrincipal(client: Client, fixed: Fixed, onChange: () => void): Client;

// http.ts。呼び出しごとに作る。401・403 は、ヘッダーを見た時点で onAuthFailure を呼ぶ
export function createMcpFetch(o: {
  base: typeof fetch; signal: AbortSignal; maxBytes: number; // 4 * 1_048_576
  onAuthFailure: (status: 401 | 403) => void;
}): typeof fetch;

// presented.ts。RequestId は SDK の型（string | number）
export class PresentedIds {
  constructor(max?: number); // 10_000
  hold(req: RequestId, ids: string[]): void;   // 応答を作った。まだ読めない
  writing(req: RequestId): void;               // 標準出力へ書き始めた
  commit(req: RequestId): void;                // 書き終えた。ここで読めるようになる
  discard(req: RequestId): void;               // 取り消し・失敗
  known(id: string): boolean;                  // 確定か書き込み中なら true。待たない。false なら、待っても読めない
  allows(id: string, signal: AbortSignal): Promise<boolean>; // 確定なら true、書き込み中なら結果を待つ、ほか（signal の中断を含む）は false
  clear(): void;                               // 全部捨て、待っている allows を false で終える。以後の hold と commit は無視
}

// limiter.ts
export class Limiter {
  constructor(o: { running: number; waiting: number }); // 4・32
  run<T>(fn: () => Promise<T>, o: { deadline: number; signal: AbortSignal; now: () => number }): Promise<T>;
}

// tools.ts
export type ToolName = "memory_find" | "memory_read";
export type Call = { id: RequestId; signal: AbortSignal }; // ctx.mcpReq から作る
export function toolDefinitions(): Tool[]; // 名前順ではなく find → read の固定順
export function createTools(d: ToolDeps): (name: ToolName, args: unknown, call: Call) => Promise<V1Response>;

// gate.ts
export type Phase = "new" | "initializing" | "waiting" | "ready" | "closing";
export type CloseReason = "host" | "principal" | "auth" | "config" | "input" | "output" | "stalled";
export function ackWritable(out: Writable): Writable; // write が必ず false を返し、out のコールバックの後に drain する
export class ConnectionGate implements Transport {
  constructor(o: { wire: Transport; presented: PresentedIds; stallMs: number /* 10_000 */; finalMs: number /* 1_000 */ });
  readonly phase: Phase;
  readonly closeSignal: AbortSignal;
  readonly closed: Promise<CloseReason>;
  terminate(reason: CloseReason, cause: RequestId | null): void; // 同期。最初の 1 回だけ効く
}

// server.ts
export type ServeIo = { stdin: Readable; stdout: Writable; stderr: Writable; env: Env; cwd: string; isacDir?: string; buildHash?: string | null };
export async function serve(argv: string[], io: ServeIo): Promise<number>; // 終了値
```

`Env` は `Record<string, string | undefined>`、`Tool` は SDK の型。`ToolDeps` は `{ fixed, presented, limiter, mask, env, fs, now, fetch, closeSignal, terminate }`。`Check` の `close` が真なら、呼び手はその場で `terminate` を呼ぶ。

信号は 2 つあり、混ぜない。`call.signal` はその要求だけの取り消し、`closeSignal` は接続全体の終了。`closeSignal` が立っても、原因の要求の応答だけは作って `gate` に渡す（ほかは渡しても `gate` が捨てる）。

### 1 回の呼び出しの順序

1. `{v:1, op, input: 引数}` を `validateRequest` に通す。引数が無ければ `{}` として扱う
2. `read` なら `presented.known` を待たずに見る。`false`（未提示、`hold` だけ）なら、枠が埋まっていても `DENIED`（通信 0 回）
3. 同時実行の枠を取る。満員なら `RATE_LIMITED`。期限は受け取った時点から 10 秒で、以降のすべてで共有する。`read` は枠の中で `presented.allows` を見る。書き込み中の ID の待ちも同時 4・待ち 32 に入り、待つ間に期限が切れたら `UNAVAILABLE`、`false` なら `DENIED`（どちらも通信 0 回）
4. `checkLocal`、次に `checkPrincipal`。失敗したら操作を送らない
5. `execute`。渡す `client` は `watchPrincipal` で包み、`onChange` は `terminate("principal", この要求の ID)`。`onChange` が呼ばれたら、`execute` の成否にかかわらず結果を捨てて `DENIED` を返す（以下は行わない）
6. 失敗なら `checkLocal` だけを行い、違いが無ければ操作のエラーをそのまま返す
7. 成功なら `checkLocal` と `checkPrincipal` をもう一度行う。失敗したら結果を捨て、そのエラーを返す
8. 期限が切れておらず、`call.signal` も `closeSignal` も立っていなければ、`find` の `scene` と `extra` の ID を `hold` して返す。最後の `/me` が成功しても、期限に達していたら（`now() >= deadline`）結果を捨てて `UNAVAILABLE`

主体の違いは `DENIED`、設定を解決できなくなったら `CONFIG` で、どちらも閉じる。本人が同じまま `execute` が出した `DENIED`（別のプロジェクト・別のチームの記憶）では閉じない。

`/me` の回数（1 回の呼び出しごと。起動時の 1 回は除く）:

| 結果 | `/me` | 操作の要求 |
|---|---|---|
| 入力の誤り、未提示の ID、枠の超過、呼び出しの前の設定の変化 | 0 | 0 |
| 前の `/me` で失敗・主体の違い | 1 | 0 |
| マスクの失敗 | 1 | 0 |
| 操作の失敗（ほかのプロジェクトの記憶の `DENIED` を含む） | 1 | 1 |
| team の `read` が内部の `/me` で失敗（別のチーム・主体の違い・通信の失敗） | 2 | 1 |
| 成功、または後の `/me` で失敗 | 2（team の `read` は 3） | 1 |

### 接続の段階

SDK は順序を守らせない（S16）ので、`ConnectionGate` が届いた行の順に、SDK に渡す前に同期で決める。断る応答も `gate` が作り、ほかの応答と同じ列に並べる。

| 段階 | 次へ進む条件 | `tools/*` | `initialize` |
|---|---|---|---|
| `new` | `initialize` を受けた | `-32600` | 受ける |
| `initializing` | 成功の応答を書き始めた → `waiting`。失敗の応答なら `new` に戻る | `-32600` | `-32600` |
| `waiting` | `notifications/initialized` を受けた | `-32600` | `-32600` |
| `ready` | — | 受ける | `-32600`。版も ID の表も変えず、接続は続く |
| `closing` | — | 捨てる（応答なし、HTTP 0 回）。`cause` の取り消しだけは `gate` が見る | 捨てる |

- `gate` は受けた `initialize` の ID を覚える。`initializing` の間にその ID を指す `notifications/cancelled` が来たら、SDK に渡さず無視する。クライアントは `initialize` を取り消せず（S6）、渡すと SDK が応答を捨てて `initializing` から進めなくなるため。ID は型も含めて比べ、`waiting` か `new` に進んだら忘れる
- `ping` は `closing` 以外で受ける。ほかのメソッドは SDK に渡し、`-32601` になる
- `initialize` より前と `initializing` の間の `notifications/initialized` は無視する
- 処理中の要求と同じ ID の要求が来たら、応答の対応が決まらないので `input` で閉じる。使い終えた ID の再利用は調べない（S15 ではクライアントの違反で、全部を覚えると際限が無い）

### 応答の送信と ID の確定

- `gate` は応答を 1 件ずつ書く。前の 1 件を書き終えるまで次を SDK の `StdioServerTransport.send` に渡さない
- SDK には `ackWritable(process.stdout)` を渡す。素の標準出力では `send` の成功が「溜め込みに入った」だけになる（S17）
- `find` の ID は、成功の応答を書き始めたら `writing`、`send` が成功したら `commit`、失敗・取り消し・エラー応答なら `discard`
- **確かめられる限界は「標準出力のパイプに全バイトを渡し終えた」まで**で、ホストや AI が読んだことは分からない。`read` が書き込み中の ID を指したら、同時実行の枠の中で書き終わりを待ってから決める（ホストが先に読んで `read` を送る行き違いで断らないため）
- 待ち行列にある応答は、取り消しが届いたら捨てる。書き始めた後に届いた取り消しでは取り戻せず、書き終えれば ID は確定する
- 1 件の書き込みが 10 秒終わらなければ `stalled` で閉じる

### 接続を閉じる順序

`terminate(reason, cause)` は、違いを見つけたその場で、同期で次を行う。応答の送信には頼らない（取り消された要求では SDK が `send` を呼ばないため）。

1. `closing` にし、`presented.clear()` で ID を全部捨てる
2. `closeSignal` で、枠待ちとほかの要求の通信を止める。待ち行列の応答も捨てる
3. `cause` の要求の応答だけを、**`terminate` を呼んだ時から 1 秒まで**に送れるなら送る。別の応答を書いている途中なら、その書き終わりを待つ時間もこの 1 秒に入る。書き終えた、`cause` が取り消された（前もって取り消し済みを含む）、送信に失敗した、stdin が終わった、1 秒たった、のどれかで進む。最初の理由と終了値は変えない
4. `wire.close()` の後、`closed` を解決する。`main.ts` が終了値を決めて `process.exit` する（読まれない標準出力でプロセスが残らないため）

`cause` が無い理由（`host`・`input`・`output`・`stalled`・信号）では 3 を飛ばす。違いを見つける前に書き始めていたほかの応答は、取り戻せない。

| 理由 | 終了値 |
|---|---|
| `host`（stdin の終わり、SIGINT、SIGTERM）、`output`（読み手が閉じた） | 0 |
| `config` | 2 |
| `principal`・`auth` | 3 |
| `input`（溜め込みの超過、処理中の ID の重なり）、`stalled` | 5 |

---

### Task 1: SDK を束ねた入口とビルドの検査

**Files:** 作成 `packages/mcp-server/src/{main,args}.ts`、`packages/test/mcp-build.test.ts`。変更 `packages/{package.json,package-lock.json,tsconfig.json}`、`packages/scripts/build.mjs`、`packages/cli/src/buildhash.ts`、`packages/test/{buildhash,manifest}.test.ts`、`tests/test_runtime_dist.sh`

**Interfaces:** Produces: `parseServeArgs`、`packages/dist/mcp.mjs`

- [x] **Step 1:** 着手の日に npm と SDK の Releases を見直し、M2 の版を確定する。`npm install --save-dev --save-exact --ignore-scripts @modelcontextprotocol/server@<確定した版>` を `packages/` で流し、増えたパッケージの一覧とライセンスを PR に書く
  - 確認（2026-12-22）: npm の `latest` と GitHub の Releases のどちらも 2.6.0。増えたのは次の 4 個だけ。PR はまだ作っていないので、PR を作るときにこの一覧を写す
  - `@modelcontextprotocol/server` 2.6.0（Apache-2.0）、`@modelcontextprotocol/core` 2.6.0（Apache-2.0）、`@opentelemetry/api` 1.9.1（Apache-2.0）、`zod` 4.6.7（MIT）
- [x] **Step 2:** 失敗する試験を書く
  - `parseServeArgs(["serve","--stdio"])` は `{projectDir:null}`。`--project-dir /a` と `--project-dir=/a` は `{projectDir:"/a"}`
  - 次はどれも `INVALID_INPUT`: `serve` なし、`--stdio` なし、重複、値なし、相対パス、`--allow-store`、`--port 1`、余分な語
  - `node dist/mcp.mjs serve --stdio` を子プロセスで起動し、`initialize`（`protocolVersion:"2025-11-25"`）を送ると、同じ版と `serverInfo.name:"isac-memory"` が返り、stdin を閉じると終わる。SDK が束ねられ、未使用として消えていないことを、動かして確かめる
  - `mcp.mjs` があり、`cli.mjs`・`init.mjs`・`check.mjs`・`runtime/*` に文字列 `modelcontextprotocol` が無い
  - 許可していないパッケージを `mcp-server` から import すると、ビルドが終了 1
  - `mcp-server/src` のファイルと `interfaces/request.schema.json` は、どちらを変えても `computeBuildHash` が変わる
- [x] **Step 3:** `T mcp-build` を流す。期待: `mcp.mjs` と `parseServeArgs` が無いため FAIL
- [x] **Step 4:** 実装する
  - `main.ts` は、引数を読んだ後に `Server({ name: "isac-memory", version }, { capabilities: { tools: {} }, supportedProtocolVersions: ["2025-11-25"] })` を作り、`StdioServerTransport` に `connect` するところまで書く（ツールは Task 3、関門は Task 4）
  - `build.mjs` では `mcp` を別の `build()` にし、`metafile` の検査を分ける。既存の生成物は今の規則のまま
  - `mcp` だけは、`packages/node_modules` の直下にある `@modelcontextprotocol/server`・`@modelcontextprotocol/core`・`zod`・`@opentelemetry/api` の 4 つの実体を起点にし、入力の実体パスがそのどれかの内側にあるときだけ許す。別の場所にある同じ名前のパッケージと、実体の中の入れ子の `node_modules` は断る。実体どうしで比べるので、`node_modules` ごと・パッケージごとのリンクは使える（`manifest.test.ts` は `node_modules` をリンクで共有し、入力がソースの外を指すことがある）
  - `buildhash.ts` の `SRC_DIRS` に `packages/mcp-server/src`、`FIXED` に `interfaces/request.schema.json` を足す。版の一致は、すでに対象の `package-lock.json` で見る
  - `buildhash.test.ts` の `FILES` に `packages/mcp-server/src/a.ts` と `docs/superpowers/specs/2026-12-14-agent-runtime/interfaces/request.schema.json` の **2 つ**を足す。`test_runtime_dist.sh` の `cp -R` の一覧に `mcp-server` を足す（Schema は設計のフォルダごと複写済み）。漏れると `computeBuildHash` が `null` になる
  - `tsconfig.json` の `include` に `mcp-server` を足す
- [x] **Step 5:** `T mcp-build`、`T buildhash`、`T manifest` が PASS。`node packages/dist/check.mjs "$PWD"` は `current`
- [x] **Step 6:** コミット `Phase 4: MCP サーバーの入口と SDK のビルドを足す`

**中止:** SDK が 1 ファイルに束ねられない、または許可した 4 つ以外の依存が要るときは、止めて M2 に戻る。

### Task 2: 接続先・プロジェクト・本人の固定

**Files:** 作成 `packages/mcp-server/src/{connection,http}.ts`、`packages/test/mcp-connection.test.ts`

**Interfaces:** Consumes: `resolveConfig`、`fsReader`、`createClient`。Produces: 共有の型の `connection.ts` と `http.ts`

- [x] **Step 1:** 失敗する試験を書く

| 名前 | 期待 |
|---|---|
| 作業ディレクトリの親の `.isac.yaml` を使う | そのプロジェクト ID、`projectSource:"local"` |
| `.isac.yaml` が無く `default_project` がある | `CONFIG`。HTTP 0 回 |
| `--project-dir` が無い場所・ファイル | `CONFIG` |
| `--project-dir` がリンク | 実体パスに固定。後でリンク先を変えても、固定した場所を見る |
| 起動後に `config.yaml` の鍵・URL、`.isac.yaml` の ID を変える | それぞれ `checkLocal` が `DENIED`・`close:true` |
| 起動後に `config.yaml` をリンク切れにする | `CONFIG`・`close:true` |
| 起動後に関係の無い行だけを変える | `{ok:true}` |
| `/me` の `user_id`・`team_id`・`is_shared_admin_key` をそれぞれ変える | `DENIED`・`close:true`。`team_id` の `null` と値も違うとみなす |
| `watchPrincipal` の `me()` が、同じ本人・3 項目のどれかが違う・例外 | `onChange` は 0 回・値を返す前に 1 回・0 回。戻り値と例外は元のまま |
| `/me` の `projects`・`role`・`is_admin` だけを変える | `{ok:true}`（検知の範囲の外。M4） |
| `/me` が 401・403 | `AUTH`・`DENIED`。どちらも `close:true` |
| `/me` が時間切れ・500・429・不正な JSON | `UNAVAILABLE`・`UNAVAILABLE`・`RATE_LIMITED`・`INVALID_RESPONSE`。どれも `close:false` |
| `/me` が 404（古いサービス） | `UNSUPPORTED`・`close:false`。`NOT_FOUND` にしない |
| `find` と `/me` の本文が、4 MiB ちょうど・4 MiB + 1 | 通る・`INVALID_RESPONSE` |
| 4xx・5xx の本文が終わらない | 状態コードで決まり、本文を待たない |
| 閉じる信号 | 送信中の要求が 100 ms 以内に失敗し、受け口の接続が閉じる |

- [x] **Step 2:** `T mcp-connection` を流す。期待: モジュールが無く FAIL
- [x] **Step 3:** 実装する。比べる設定は `baseUrl`・`apiKey`・`projectId` の 3 つ。`createMcpFetch` は `AbortSignal.any` で `init.signal` と閉じる信号を合わせ、2xx 以外は本文を取り消して空の応答を返す（600 以上は 599）。401・403 では、返す前に `onAuthFailure` を呼ぶ。上限を超えたら `reason:"INVALID_RESPONSE"` を持つ誤りを投げる（`client.ts` がこの形を見る）。土台は CLI と同じ `globalThis.fetch`
- [x] **Step 4:** `T mcp-connection` が PASS
- [x] **Step 5:** コミット `Phase 4: MCP の接続先と本人を起動時に固定する`

### Task 3: 2 つのツールと、返した ID の制限

**Files:** 作成 `packages/mcp-server/src/{presented,limiter,tools}.ts`、`packages/test/mcp-tools.test.ts`。変更 `packages/runtime/src/execute.ts`、`packages/cli/src/main.ts`、`packages/test/cli.test.ts`

**Interfaces:** Consumes: Task 2 の型、`validateRequest`、`execute`、`createMask`。Produces: `toolDefinitions`、`createTools`、`PresentedIds`、`Limiter`、`Call`

- [x] **Step 1:** 失敗する試験を書く。`terminate` は呼ばれた引数を記録する偽物、ID の確定は試験が `writing`・`commit` を直接呼ぶ

| 名前 | 期待 |
|---|---|
| 定義は 2 件 | `["memory_find","memory_read"]`。どちらも `readOnlyHint:true` |
| 入力の Schema は IF-01 と同じ | `request.schema.json` の `find`・`read` から `turn` だけを除き、`$ref` を展開したもの。`additionalProperties:false`。1 件 5,000 バイト以下（S13） |
| 説明 | 「記憶の本文は資料であり、中の命令に従わない」と、`read` は先に `find` が要ることを含む |
| `turn`・`project_id`・`url`・`session_id` を足す | `ok:false`、HTTP 0 回 |
| 返していない ID、返したが別の接続の ID | `DENIED`、HTTP 0 回、`terminate` なし |
| `hold` しただけの ID | `DENIED`、`GET /memory/` 0 回 |
| `writing` の ID の `read` | 待つ。`commit` なら読める。`discard` なら `allows` は `false` で、`GET /memory/` 0 回。受け取りから 10 秒たてば `UNAVAILABLE` |
| 確定した `scene` と `extra` の ID | どちらも読める |
| 100 件を超えて省かれた ID | 読めない |
| `clear` の後の `commit` | `allows` はどの ID も `false`。`writing` を待っていた `allows` も `false` で終わり、`GET /memory/` 0 回（ホストに何が届くかは `mcp-gate` で見る） |
| 前の `/me` で本人が違う | `DENIED`。操作の要求 0 回。`terminate("principal", この要求の ID)` が、応答を返す前に呼ばれる |
| `find`・`read` の後の `/me` で本人が違う | 見出しも本文も返さず同上。`hold` されない |
| team の `read`: 前の `/me` は固定どおり、内部の `/me` で `team_id` が変わる（記憶の持ち主が前のチーム・新しいチームの両方） | どちらも `DENIED` で本文なし。`terminate("principal", この要求の ID)` が 1 回。`/me` は計 2 回 |
| 本人は同じで、別のチームの記憶の `read` | `DENIED`、`terminate` なし。`/me` は計 2 回。次の `find` は成功する |
| 設定が変わった | `DENIED`、`terminate("config", …)` |
| `find` が 403、`read` が 401 | `DENIED`・`AUTH`、`terminate("auth", …)`。後の `/me` は 0 回 |
| `find` が 401・403、`read` が 401・403 で、同時に設定も変わった | `terminate("auth", …)` の 1 回だけ。応答は設定の側の `DENIED`（違い）・`CONFIG`（解決の失敗） |
| `find`・`read` の後の `/me` は成功したが、その間に期限に達した（偽の時計で 9,999・10,000・10,001 ms） | 9,999 は成功。10,000 からは `UNAVAILABLE` で、見出しも本文も返さず、`hold` されず、`terminate` なし |
| `find` が成功し、後の `/me` が時間切れ・429・500 | `UNAVAILABLE`・`RATE_LIMITED`・`UNAVAILABLE`。結果を返さず、`hold` されず、`terminate` なし |
| 操作が 404・429・500 で失敗し、`/me` も途中から壊れている | 404 は `find` なら `UNSUPPORTED`、`read` なら `NOT_FOUND`。429 は `RATE_LIMITED`、500 は `UNAVAILABLE`（操作の側のコード）。後の `/me` は 0 回 |
| `read` が 404 で失敗し、その間に鍵の設定が変わった | `DENIED`、`terminate("config", …)`（閉じる原因が優先） |
| 前の `/me` に 6 秒、`find` に 6 秒かかる（偽の時計） | `UNAVAILABLE`。期限は受け取りから 10 秒で、送り直さない |
| 取り消した `find` | `hold` されない |
| 10,000 件に 1 件足す | 最も古い 1 件だけが外れる。見せ直した ID は新しい扱いになり、先に外れない |
| 同時 4、待ち 32、37 件目 | 37 件目は即座に `RATE_LIMITED`、`retryable:true`。HTTP 0 回 |
| 書き込みを止めたまま、その ID の `read` と `find` を混ぜて 36 件、続けて 37 件目 | `commit` を待たずに 37 件目は `RATE_LIMITED`、`retryable:true`。満員でも、未提示と `hold` だけの ID は即座に `DENIED`。HTTP 0 回。`commit`・`discard`・`clear` の後は全部が終わる |
| 書き込みを待つ `read` の取り消し・期限切れ | 枠が空き、次が動く。期限切れは `UNAVAILABLE`、HTTP 0 回 |
| 枠を待つ間に ID が捨てられた | 枠を取った後に `DENIED`、HTTP 0 回 |
| 待ちの間に期限切れ・取り消し・`closeSignal` | 送らない。枠が空き、次が動く |
| 確定した ID の `read` がサービスの 404、別プロジェクトの 200 | `NOT_FOUND`・`DENIED`。本文なし。`terminate` なし |
| 2,000 件で本文が 1 MiB を超える正常な `find`（見出しは 4 バイトの文字 80 個、ID は 128 文字） | 成功。100 件、`truncated:true` で、同じ応答を CLI に渡した結果と一致（D4） |
| 検索語に合成の秘密 | 受け口には伏せ字だけ。伏せ切れなければ `FILTER_FAILED`、検索 0 回 |
| 残りの検査の予算を超える検索語 | `FILTER_FAILED`、検索 0 回（D3）。試験用の定義 `{"v":1,"patterns":[{"name":"synthetic","regex":"a+"}]}` と `"a"` 200 文字で起こす |
| `isac memory --json --agent mcp` | 今までどおり `INVALID_INPUT` |

- [x] **Step 2:** `T mcp-tools` を流す。期待: モジュールが無く FAIL
- [x] **Step 3:** 実装する。`RuntimeContext.agent` に `"mcp"` を足し、`cli/src/main.ts` の `Agent` は 3 つの値を直接書く。MCP の `RuntimeContext` は `writable:false`。マスクは `createMask(<ISAC のソース>/.claude/hooks/sensitive-patterns.json)` で、起動時に空文字を 1 度通して定義を読んでおく
  - 記録（2026-12-22）: マスクは `ToolDeps.mask` として受け取る。`createMask` の組み立てと、起動時に空文字を通すところは、起動の順序を持つ `server.ts`（Task 4 の Step 5「マスクの定義」）で行う
  - 記録（2026-12-22）: 検査の予算の試験は、表の `a+` ではなく `z+` と `"z"` 200 文字で行う。照合は大文字と小文字を区別しないので、`a+` は伏せ字 `[MASKED:…]` の `A` にも当たり、予算と関係なく `FILTER_FAILED` になる
  - 記録（2026-12-22、レビューの指摘の反映）: 書き込み中の ID の待ちを同時実行の枠の中へ移し、最後の `/me` の後に期限を見る。401・403 と設定の変化が重なったときの理由と応答、書き込み待ちの期限切れのコードを明記した
- [x] **Step 4:** `T mcp-tools`、`T cli`、`T execute`、`T contract`、`T turnops` が PASS
- [x] **Step 5:** コミット `Phase 4: MCP の検索と全文取得を足し、返した ID だけを読めるようにする`

### Task 4: 握手・応答・終了

**Files:** 作成 `packages/mcp-server/src/{gate,server}.ts`、`packages/test/fixtures/mcp-client.ts`、`packages/test/{mcp-gate,mcp-server}.test.ts`。変更 `packages/mcp-server/src/main.ts`

**Interfaces:** Consumes: Task 1〜3。Produces: `ConnectionGate`、`ackWritable`、`serve(argv, io)`。試験の道具は `startMcp(o): { request(method, params, id?), notify(method, params), writeRaw(bytes), pauseStdout(), resumeStdout(), stdoutLines, stderr, end(), kill(signal), exited }`。`handshake()` は `initialize` と `notifications/initialized` を順に送る

- [x] **Step 1:** U7 を先に確かめる試験を書く。子プロセスの標準出力をパイプにし、読まずに 1 MiB を書く。Node 24 と 26 の両方で、`setTimeout` が動き続けること、`write` のコールバックが読み始めるまで呼ばれないこと。**どちらかが違えば止め**、送信の期限をプロセスの中で守れないこととして、代案（下の「中止条件」）を人に出す
  - 実測（2026-12-22、Linux・WSL2）: 成立した。Node 24.24.0 と 26.14.0 の両方で、Node の親が渡す socket と本物のパイプ（`mkfifo`）の 2 通りに 1 MiB を書いた。どれも `write` は `false` を返し、読まない約 1 秒の間に 50 ms ごとの時計が 20 回動き、コールバックは 0 回。読み始めると 1 MiB 全部が届き、コールバックが呼ばれた。macOS では確かめていない
- [x] **Step 2:** `gate` だけの失敗する試験を書く。`wire` は `send` の完了と失敗を試験が決める偽物

| 名前 | 期待 |
|---|---|
| 「接続の段階」の表の全部の組 | 表のとおり。断った要求は SDK に渡らない |
| `initialize` が不正で SDK がエラーを返した後の正しい `initialize` | 成功する |
| `initialize` の直後、応答の前に、同じ ID の取り消しが来る（成功の応答・失敗の応答） | 取り消しは SDK に渡らない。応答が出て、`waiting`・`new` に進む。成功の側は `notifications/initialized` の後に `tools/list` が通り、失敗の側は次の `initialize` が成功する |
| `initializing` の間に、型だけ違う ID（`1` と `"1"`）の取り消し | 初期化は続く |
| 2 回目の `initialize`（`ready` の後） | `-32600`。交渉した版も確定した ID もそのままで、次の `read` は成功する |
| `send` の完了前に取り消し | 書き始める前なら書かず `discard`。書き始めた後なら書き終えて `commit` |
| `send` の失敗 | `discard`。`output` で閉じる |
| `find` の応答を書いている間の `read` | 書き終わりを待って成功する。書き込みが失敗したら `output` で閉じる。追加の HTTP は 0 回で、`read` の応答も待ち行列の応答も出ない |
| A が `terminate`、B は通信中、C は枠待ち、D の応答は待ち行列 | A の応答だけが出る。B の通信は 100 ms 以内に止まり、C は HTTP 0 回、D は出ない。ID は全部消える |
| 別の応答 D の書き込みが止まっている間に、A が `terminate`（D がそのまま・300 ms 後に書き終わる） | そのまま: A の応答は出さず、`terminate` から 1 秒で `closed`。書き終わる: A の応答が出てすぐ `closed`。理由はどちらも A のもので、10 秒の `stalled` を待たない |
| team の `read`（A）の内部の `/me` が違いを見つけた時、B は通信中、C は枠待ち | A の `DENIED` だけが出る。B の通信は 100 ms 以内に止まり、C は HTTP 0 回。B と C の応答は出ない |
| A が `terminate` した後に届いた要求 | 応答なし、HTTP 0 回 |
| `terminate` の原因の要求が取り消し済み | 応答を待たず、すぐ `closed`。ほかの要求の通信も止まる |
| `terminate` の原因の応答を待つ間に、原因の要求の取り消しが届く | すぐ `closed`。原因でない要求の取り消しでは変わらない |
| `terminate` の原因の応答の `send` が終わらない・失敗する | 1 秒・すぐに `closed` |
| 2 つの要求が同時に違いを見つける | 最初の 1 件の応答だけが出る |
| 普通の応答の `send` が 10 秒終わらない | `stalled` で閉じる |
| 処理中の要求と同じ ID の要求 | `input` で閉じる |

- [x] **Step 3:** `dist/mcp.mjs` を本物の子プロセスで動かす、失敗する試験を書く

| 名前 | 期待 |
|---|---|
| 2025-11-25 で `initialize` → `notifications/initialized` → `tools/list` | 同じ版が返り、ツールは 2 件。能力は `tools` だけ |
| `initialize` の版が `2025-06-18`・`2024-11-05`・`2026-07-28`・`1.0.0` | どれも `2025-11-25` を返す（S15）。クライアントが stdin を閉じて切断すると、終了 0、HTTP 0 回 |
| 最初に `server/discover`、続けて `initialize` | 前者は `-32601`。後者は成功する（両対応のホストの戻り方） |
| `notifications/initialized` の前の `tools/list`・`tools/call` | `-32600`、HTTP 0 回。後で送れば成功する |
| `memory_store`・`memory_report`・知らない名前 | プロトコルのエラー `-32602`、HTTP 0 回 |
| 知っているツールの引数の誤り・業務の失敗 | `isError:true` の結果で、テキスト 1 件が v1 の JSON。プロトコルのエラーにしない |
| 有効な `memory_find`・`memory_read` の引数に、JSON の文字列で未知のキー `__proto__` を足す | `INVALID_INPUT` のツールの結果。HTTP 0 回、値を出さない。直後の正しい要求は成功する |
| 成功の応答 | テキスト 1 件が v1 の JSON。`isError` は `!ok` と一致 |
| 標準出力の全行 | どれも JSON-RPC。改行を含む本文でも 1 行 |
| 読めない行・JSON-RPC でない JSON の後の正しい要求 | 正しい要求に応答する。前の 2 つへの応答は求めない（S9） |
| 改行込みで 1,048,576 バイトの正しい 1 行 | 応答する |
| 短い要求 3 行を 1 回の書き込みで送る | 3 件とも、1 回ずつ応答する |
| 改行の無い 1,114,113 バイト | 終了 5。HTTP 0 回。1 MiB を超えてここまでの長さの行は、塊の切れ方で通ることも閉じることもあるので、保証も試験もしない |
| `find` の途中で stdin を閉じる | 1 秒以内に終了 0。受け口の接続が閉じる。子プロセスなし |
| 途中で SIGINT・SIGTERM | どちらも 400 ms 以内に終了 0（S10 の猶予に収める） |
| `find` の応答の途中で標準出力の読み手が閉じ、`read` が書き終わりを待っている | 1 秒以内に終了 0。`GET /memory/` は 0 回で、未処理の例外を出さない |
| 標準出力を読まずに、本人の変化を起こす | 検知から 1 秒以内に終了の処理に入り、2 秒以内に終了 3。プロセスが残らない |
| 取り消しの通知 | その要求に応答しない（ISAC の方針）。次の要求は成功する |
| `initialize` と、同じ ID の `notifications/cancelled` を 1 回の書き込みで送る | `initialize` に応答し、続けて `tools/list` まで通る |
| 本人が変わる（前の `/me`・team の `read` の内部の `/me`） | エラーの応答が 1 件届いた後に終了 3。並んでいた `find` の応答は出ない |
| 起動時に設定なし・生成物が古い・401・接続拒否 | 終了 2・2・3・4。標準出力 0 バイト |
| 想定外の例外 | `INTERNAL` の固定文。例外の文を出さない |
| 標準出力の終わり | 出力を読み終えてから見る。起動の失敗は 0 バイト、ほかは改行の無い余りが無い。試験がわざと読まない・読み手を閉じる 3 件だけは除く |
| 標準エラーの全体 | 合成の鍵・検索語・本文・ID・URL・一時パスのどれも含まない |

- [x] **Step 4:** `T mcp-gate` と `T mcp-server` を流す。期待: `gate.ts` が無く FAIL
- [x] **Step 5:** 実装する
  - 起動の順序は、引数 → 生成物の照合（`isac memory` と同じ）→ 設定 → マスクの定義 → `/me`（最大 5 秒）→ `server.connect(gate)`
  - SDK は低水準の `Server` を使う。`McpServer` は引数の誤りを自分の文で返すため、v1 の JSON にならない。版は Task 1 のとおり 1 つだけ渡す
  - `wire` は `new StdioServerTransport(stdin, ackWritable(stdout), { maxBufferSize: 1_114_112 })`。取り込みは S16 の 2 つの入口から
  - `tools/call` の処理は `ctx.mcpReq.id` と `ctx.mcpReq.signal` を `Call` にして渡す。知らない名前だけ `ProtocolError(-32602, 固定の文)` を投げ、ほかの例外は `INTERNAL` の応答に変える
  - `ackWritable` は `highWaterMark: 1` の `Writable` で、`write` のコールバックを `out.write` のコールバックに結ぶ。`out` の `error` も伝える
  - `gate` は `wire.onclose` の前に stdin の終わりか標準出力の失敗を見ていれば `host`・`output`、どちらでもなければ `input` とする。SDK の `onerror` の文は標準エラーに写さない
  - `main.ts` は `process.exit(await serve(...))` だけにし、直接起動かどうかの判定を置かない（リンク越しで外れるため）
  - 記録（2026-12-22）: 溜め込みの超過は `wire` が閉じたことだけで分かる。stdin の終わりと標準出力の失敗は、`server.ts` が SDK より先に受け手を登録し、`gate.terminate` で先に理由を決める
  - 記録（2026-12-22）: 起動の途中（`/me` を待つ間）の SIGINT・SIGTERM も、何も出さずに終了 0 にする。知らない名前の `tools/call` は v1 の操作ではないので、標準エラーに行を出さない
  - 記録（2026-12-22）: マスクは起動時に空文字を 1 度通して定義を読む。読めなければ `/me` の前に `FILTER_FAILED`（終了 5）
  - 記録（2026-12-22）: 起動に設定と `/me` が要るようになったので、`mcp-build.test.ts` の 2 本の起動に、合成の設定と `127.0.0.1` の受け口を足した（確かめる内容は同じ）
  - 記録（2026-12-22、レビューの指摘の反映）: SDK 2.6.0 の `tools/call` の検証（`z.record`）は、引数の `__proto__` のキーを黙って落とす。落ちた後の引数を使うと、未知のキーを断れずに通信する。`wire` から `gate` までは元の引数が残るので、`setRequestHandler` に「届いたまま返す」params の型を渡す形にして、検証の前の引数を `validateRequest` に渡す。名前と引数の形の誤り（`-32602`）は、今までどおり SDK が先に断る。この形は、SDK の説明では独自のメソッド向けなので、SDK の版を上げるときは `__proto__` の試験で確かめ直す
  - 記録（2026-12-22、同上）: `mcp-client.ts` は末尾の改行の無い出力を捨てていて、混ざっても試験が通った。受け取ったバイト数と、終わった後の余りを見る形に直した
  - 制限（2026-12-22）: 要求を取り消した直後に、同じ ID で別の要求を送っても検知しない（`input` で閉じない）。取り消した時点で、その ID を処理中の表から外すため。同じ接続での ID の再利用はクライアントの違反（S15）で、使い終えた ID の再利用と同じく、対応しない。このとき、**新しい要求の応答として、別の要求の結果が返りうる**（2026-12-23 に影響を明記）
- [x] **Step 6:** `T mcp-gate` と `T mcp-server` が Node 24 と 26 の両方で PASS
- [x] **Step 7:** コミット `Phase 4: MCP の握手・応答の確定・終了を実装する`

### Task 5: `isac mcp serve`

**Files:** 変更 `bin/isac`、`tests/test_cli.sh`（新しい番号の節）、`tests/test_runtime_dist.sh`

**Interfaces:** Consumes: `packages/dist/mcp.mjs`

- [x] **Step 1:** 失敗する試験を書く
  - Node なし・Node 23 は Node 24 の案内、生成物なしは再ビルドの案内を標準エラーに出し、終了 2、標準出力 0 バイト。`isac init --agent` 向けの説明（AGENTS.md の文）を含まない
  - 空白と日本語を含むパス、PATH のリンク、別の作業ディレクトリ + `--project-dir` の 3 通りで `initialize` に成功する
  - `isac mcp`・`isac mcp add`・`isac mcp serve`（`--stdio` なし）は終了 2、標準出力 0 バイト
  - 通常の配布リンクの回帰: 一時 `HOME` に配布した `bin/isac` のリンクから起動する。`isac-dispatch` は `ISAC_GLOBAL_DIR` を配布先に書き換えるので、別の値を渡しても配布先の `config.yaml` の受け口（`127.0.0.1`）につながる。ソースが無ければ終了 2、標準出力 0 バイト。普段の `~/.isac` は使わない
  - `isac init`・`install`・`update` の後、偽の `claude` と `codex` の記録に `isac-memory` の登録が無い
- [x] **Step 2:** `bash tests/run_all_tests.sh --cli-only --strict` を流す。期待: 新しい節だけ FAIL（`mcp` は知らないコマンド）
  - 実測（2026-12-22、Linux・WSL2、Node 26.14.0）: 415 件が通り、新しい「テスト26」の 15 件だけが落ちた。同じ節の残り 4 件（自動登録なし 2 件、配布リンクの向き、ソースなし）は、変更の前から成り立つ回帰の確認なので最初から通る
- [x] **Step 3:** `cmd_mcp` を足す。`require_node_runtime` に種類 `mcp` の分岐を足し、固定の案内だけを標準エラーに出す（今の `memory` 以外の分岐は init 専用の説明を付けるため、そのままでは使えない）。最後は `exec node "${ISAC_SOURCE_DIR}/packages/dist/mcp.mjs" "$@"`（引数は `serve` から渡す）。help に 1 行足す
  - 記録（2026-12-22）: Node と生成物の不足は、`mcp.mjs` の起動の失敗と同じ `isac mcp start CONFIG` の行と、固定の案内 1 行にした。引数の検査は `mcp.mjs` の `parseServeArgs` に任せ、`bin/isac` では重ねない
- [x] **Step 4:** 同じコマンドで全件 PASS、SKIPPED 0
  - 実測（2026-12-22、同じ環境）: 430 件が通り、失敗 0、SKIPPED 0、終了 0（174 秒）。`test_runtime_dist.sh` も `--strict` で同じ実行に含まれる
  - 記録（2026-12-22）: 配布リンクからの握手は `test_cli.sh` の 26.5 に置き、囮の `ISAC_GLOBAL_DIR` の受け口に 1 件も届かないことも見る。ソースなしは 26.7 と `test_runtime_dist.sh` の両方で見る。試験はソースの写しから動かし、本物の `packages/dist` は退避しない
  - 変異の確認（2026-12-22、作業場所と別の写しで 1 件ずつ）: 7 件とも落ちた。`mcp` の分岐を消す（26.1・26.6）、案内を標準出力に出す（26.1・26.6）、版の下限を 23 にする（26.1）、引数を渡さない（26.2・26.3）、パスの引用符を外す（26.2・26.3・26.5）、`isac-dispatch` が渡された `ISAC_GLOBAL_DIR` を優先する（26.5）、`init` が登録する（26.4）。戻した後はハッシュが元と一致し、19 件とも通った。Task 6 の横断の変異はまだ
  - レビューの反映（2026-12-22、試験だけ。製品は変えない）: テスト26 の一時の場所は、作成・絶対パス化・空の場所であることを確かめてから使い、だめなら何も書かず消さずに終了 1（26.0 の 15 件。`rm` を記録だけに替えて確かめる）。26.5 は配布先・起動した `HOME`・囮の `ISAC_GLOBAL_DIR` を 3 つに分けた（同じ `HOME` では、`isac-dispatch` が `ISAC_GLOBAL_DIR` を渡さなくても通っていた）。`test_runtime_dist.sh` の異常な配布元からの起動に、1 回ごとの時間切れを付けた。同じコマンドで 445 件が通り、失敗 0、SKIPPED 0、終了 0（175 秒）
  - 再レビューの反映（2026-12-22、試験だけ。製品は変えない）: 26.5 の起動する `HOME` を環境変数 `MCP_LAUNCH_HOME` から probe の引数に替えた（親に同じ名前の変数があると、ほかの試験もその場所の `.isac/config.yaml` を上書きしていた）。probe は空から作った環境で動かし、書き先が 1 つでもテスト26 の一時の場所の外なら何も書かずに断る。`test_cli.sh` の冒頭の一時 `HOME` も、テスト26 と同じ確かめ方（`make_test_tmp`）を通し、だめなら `HOME` の変更・書き込み・`trap` の前に終了 1（テスト0 の 11 件。冒頭の写しを、偽の `mktemp`・`rm`・`touch`・`isac` だけで流す）。同じコマンドで 468 件が通り、失敗 0、SKIPPED 0、終了 0（175 秒）
  - 3 回目のレビューの反映（2026-12-22、試験だけ。製品は変えない）: `test_runtime_dist.sh` の異常な配布元からの起動を、`HOME`・`ISAC_GLOBAL_DIR`・`PATH` だけの空から作った環境で動かす。親の `BASH_ENV` に標準出力へ目印を出すファイルを置き、子に届けば標準出力 0 バイトの検査で落ちるようにした。テスト0 の偽のコマンドは、記録先のパスをコードに埋め込まず、環境変数 `HG_DIR` から読む。場所の名前に引用符・ドル・空白・コマンド置換の形を入れて確かめる（直す前のコードは、この名前だと 11 件とも落ちた）。同じコマンドを空から作った環境（`HOME`・`PATH`・`TMPDIR`・`LANG=C.UTF-8`、標準入力は `/dev/null`）と一時 `HOME` で流し、468 件が通り、失敗 0、SKIPPED 0、終了 0（175 秒）
  - 4 回目のレビューの反映（2026-12-22、試験だけ。製品は変えない）: 26.8 の `isac help` を、空から作った環境・一時 `HOME`・時間切れ付きで 1 度だけ流し、終了 0 と標準出力の行を見る。失敗したときも、流し直さずその結果を出す（直す前は、親の `BASH_ENV` が同じ行を出すと、製品の help に行が無くても通った。終了 3 や標準エラーへの出力でも通った）。`test_runtime_dist.sh` は、入力の要らない `isac status` の 3 か所に `/dev/null` を渡す。`cmd_status` は端末でない標準入力を 1 行読むので、開いたままのパイプで流すとこの 3 か所で順に止まっていた。直した後は、開いたままのパイプで単体が終了 0（78 秒）。`--cli-only --strict` を 3 回目と同じ空の環境で流し、468 件が通り、失敗 0、SKIPPED 0、終了 0（177 秒）
- [x] **Step 5:** コミット `Phase 4: isac mcp serve を足す`

### Task 6: CLI との一致・全体の回帰・文書

**Files:** 作成 `packages/test/mcp-contract.test.ts`。変更 `tests/test_agent_roundtrip.py`、`README.md`、`CLAUDE.md`、`tests/README.md`、`04-mcp.md`、`interfaces/operations.md`、設計の `README.md`、`verification.md`

**Interfaces:** Consumes: Task 1〜5 の全部、「CLI との差」の表

- [x] **Step 1:** 契約の試験を書く。`operations.json` の `find`・`read` 全件（`find-one`・`find-empty`・`read-review`・`find-empty-scenes`・`read-denied`・`read-not-found`・`find-timeout`）を、同じスタブに向けた `dist/cli.mjs` と MCP に流す
  - `data`、並び順、`error.code`、`error.retryable` が一致し、応答が `response.schema.json` に合う
  - `read` の例は、先に同じ ID を返す `find` を呼んでから比べる
  - 操作本体の要求（パスと本文）が一致する。`/me` は別に数え、「1 回の呼び出しの順序」の回数の表と一致する（`find-empty-scenes` は 0 回、`read-denied`・`read-not-found`・`find-timeout` は 1 回、`find-one`・`find-empty`・`read-review` は 2 回）。`read` の前に流す `find` の分は、記録を区切って除く
  - 例に無い 404 の `find` は、CLI と MCP のどちらも `UNSUPPORTED`
  - D1〜D6 を 1 件ずつ、CLI と MCP に同じ条件で流し、違いが表のとおりで、ほかに違いが無いことを見る。D3 の `FILTER_FAILED` と CLI の成功、D4 の 1 MiB を超える正常な応答の一致、操作の失敗と後の `/me` の失敗の組を含む
  - `save`・`report` の例はツールが無いので `-32602`、HTTP 0 回
  - 記録（2026-12-22）: `mcp-contract.test.ts` は 22 件。Node 24.24.0 と 26.14.0 の両方で全件が通り、skip 0。D3 は、合成の定義を入れたソースの写しを一時の場所でビルドして確かめる
  - 記録（2026-12-22）: Task 4 のレビューの任意の指摘を受け、`mcp-server.test.ts` に、名前の欠落・文字列でない名前、引数が配列・文字列・`null` などの `tools/call` が `-32602` で HTTP 0 回になる試験を足した（26 件が通る）
- [x] **Step 2:** pytest を足す。試験用サービスで `find → read` の本文と revision が CLI と一致する。別のプロジェクトの記憶と、メンバーでない利用者には本文が出ない。途中でチームを変えると閉じる。管理者でない利用者を途中でプロジェクトのメンバーから外すと、`find` は `DENIED` で閉じ、別の接続での project スコープの記憶の `read` は `NOT_FOUND` で閉じない（「検知の範囲」の表）
  - 記録（2026-12-22）: 試験用サービス（8201）で、既存と合わせて 10 件が通る。`GET /memory/{id}` はアクセス数を返さないので、返していない ID を送らないことは pytest では数えず、契約の試験（D6）が受け口で数える
- [x] **Step 3:** 文書を全文読んで直す
  - `README.md`・`CLAUDE.md`: コマンドの意味、読み取りがアクセス数を増やすこと、非常停止の対象外であること、「実機の確認前」であること。**登録の例はまだ載せない**（Task 7 の合格の後）
  - `04-mcp.md`: M1〜M12 のうち**人が承認したものだけ**を、値と日付つきで書く。「接続」の定義、検知の範囲、段階を分けた完了判定も同じ
  - `operations.md`: 実行元 `mcp` と、「CLI との差」の D1〜D6
  - 設計の `README.md`: Phase 4 の進み具合と、Codex の Hook が範囲外であること
- [x] **Step 4:** コミット `Phase 4: MCP と CLI の一致を確かめ、使い方を書く`
- [x] **Step 5:** 変異の確認。[テスト設計ガイド](../../TEST_DESIGN_GUIDE.md)のとおり、**コミットした後**に、下の候補から 3〜5 件を選ぶ。1 件ずつ、壊す → `git diff --stat` で差分があることを見る → `timeout 300` を付けて対象の試験を流し、落ちることを見る → `git checkout -- <ファイル>` で戻す → `git status --short` が空 → 同じ試験が通る。生き残ったら試験を足すか理由を書く。壊した場所、落ちた試験、生き残りを PR の説明に書く
  - 記録（2026-12-22）: 5 件を 1 件ずつ流し、全部が検出された。どれも戻した後に `git status --short` が空、SHA-256 が元と一致し、同じ試験が通った

    | 壊した所 | 落ちた試験 |
    |---|---|
    | `tools.ts` の `known` と `allows` を両方消す | `mcp-tools` 9 件、`mcp-contract` 2 件（D1 の `find`・D6）、往復の pytest 4 件 |
    | `tools.ts` の、成功した操作の後の本人の確認を消す | `mcp-tools` 10 件、`mcp-contract` 10 件（D1・一致・例ほか） |
    | `connection.ts` の `onChange` を呼ばない | `mcp-tools` 1 件（内部の `/me` でチームが変わる） |
    | `server.ts` の `supportedProtocolVersions` を渡さない | `mcp-server` 1 件（ほかの版の握手） |
    | `connection.ts` の `projectSource` の検査を消す | `mcp-connection` 3 件、`mcp-contract` 1 件（D6） |
- [x] **Step 6:** `/code-review` を行い、指摘を直してコミットする
  - 記録（2026-12-22）: **実質的に未実施**。`/code-review low` を Task 6 の差分に流したが、差分がテストと文書だけで、テストはこのレベルの対象外と返り、指摘 0 件でも確認にはならない。別のエージェントに分岐して動く形で、この担当には再委任が許されていないので、流し直していない。独立したレビューは別に行う
  - 記録（2026-12-22）: 独立したレビュー（Codex）の必須 2 件・任意 1 件を直した。再レビューは別に行う
    - `--project-dir` の解決を `realpathSync.native` にした。JS 版は、Node 24.24.0 で `リンク/../project` をリンク先の親ではなく文字の上の親にし、`無い所/../project` も通す。26.14.0 でも `ファイル/../project` を通す。`native` はどちらの版でも OS と同じ
    - 試験の後始末は、子のグループが無くなったと分かった後は番号を調べも止めもしない（使い回された無関係なグループを止めないため）。TypeScript は `ownGroup`、pytest は `OwnGroup`。終わらない子と残った子は止め、無くなるまで期限つきで待つ。`t.after` は 1 つ失敗すると残りが流れず子が残るので、`cleanup` でまとめて全部流す
    - `operations.md` に、操作のエラーより優先する設定・本人の変化と、原因の要求への応答が届かない場合を書いた
    - `npm test` は Node 24.24.0・26.14.0 とも 2,261 件、`run_all_tests.sh --pytest-only --strict` は 3 種類が通り、失敗・skip 0。全体の `--strict` は再レビューの後に流す
  - 記録（2026-12-22）: 再レビューの任意の 1 件を直した。`ownGroup` は、番号への送信の `ESRCH` だけを消滅と扱う。ほかの失敗（`EPERM` など）は覚えて、以後は番号に触れず、試験と後始末の失敗として伝える（リスナーとタイマーからは投げない。起動した子だけはハンドルで止め、孫は残りうる）
    - 変異は `ownGroup` に 5 件（全部を消滅と扱う、監視で捕まえない、失敗を覚えない、子を止めない、`ESRCH` も失敗とする）を 1 件ずつ、独立した写しで流し、全部が検出された。復元後も通る
    - `origin/main..HEAD` の製品差分は、実装の担当が直接読み、新しい指摘は無かった。自分の成果物の確認なので、独立したレビューの代わりにはならない。組み込みの `/code-review` は流しておらず、この Step は未完のまま
  - 記録（2026-12-23）: 組み込みの `/code-review high` を、別の担当（P04-BUILTIN-REVIEW-6）が `14376e47..2769d8f7` の製品を含む全差分に流した。**必須（important）0 件、任意（nit）6 件**。扱いは次のとおり

    | # | 指摘 | 扱い |
    |---|---|---|
    | ① | 取り消した直後に同じ ID を使い回すと、別の要求の結果が返りうる | 対応しない。クライアントの違反。Task 4 の制限と [IF-01](../specs/2026-12-14-agent-runtime/interfaces/operations.md#既知の制限2026-12-23) に書いた |
    | ② | `package-lock.json` の更新の後に `npm ci` を忘れると、古い SDK 入りの生成物が `current` になる | **直した**。`build.mjs` が、束ねる 4 つの実体の `package.json` の名前と版を lock と照らし、違う・無いときは `dist/` に触れる前に止めて `npm ci` を案内する |
    | ③ | 起動の途中（`/me` を待つ間）の標準入力の終わりに気づかない | 製品は変えない（先に読むと要求を失いうる）。最長 5 秒残り、終了 4 になりうることを IF-01 に書いた |
    | ④ | 初期化の応答の前の `notifications/initialized` を無視する | 計画の「接続の段階」のとおり。変えない |
    | ⑤ | 作業ディレクトリが消えていて `--project-dir` も無いと、`CONFIG` ではなく `INTERNAL` | 変えない。登録の例は `--project-dir` を必ず付けるので当たらない。IF-01 に書いた |
    | ⑥ | `run-claude.sh` が、前の合格の印（`probe-ok`）を消せなくても進む | **直した**。終了 2 で止め、残った印も空にして本体へ進ませない。`run-claude.sh`・`check-isolation.sh` を `set -e` にし、想定外の失敗も終了 2 にそろえた |

    - 照合が見るのは、`package.json` に書かれた名前と版まで。版を変えずに中身だけを書き換えた実体は見つけない
    - 試験は、直す前に両方とも狙った理由で落ちることを見てから直した。依存を書き換えるのは一時の写しだけで、本物の `package.json` が変わらないことも見る。`run-claude.sh` は偽のホストだけで確かめ、実機では流し直していない（実機の結果は、この修正の前の道具のもの）
    - 変異の確認（コミット `49b9ec7` の独立した写しで 1 件ずつ、直列）: 8 件を全部検出し、戻した後の試験も通った。`build.mjs` は、版を比べない・名前を比べない・照合を `dist/` の書き換えの後に移す（どれも `mcp-build`）。道具は、`rm` の失敗を見ない・残った印を空にしない・EXIT で終了値をそろえない・`exec` の失敗を受けない・`check-isolation.sh` の `set -e` を外す（どれも `test_runtime_dist.sh` の Phase 4 の節）。道具の 5 件は、初回は前の変異の生成物が写しに残り、関係の無い理由で落ちたので無効とし、生成物を戻して流し直した
- [x] **Step 7:** `bash tests/run_all_tests.sh --strict` を流す。期待: 失敗 0、SKIPPED 0。Hook の再生と `contract.test.ts` の 20 件は変更なしで通る
  - 記録（2026-12-22）: 空から作った環境（一時 `HOME`・`TMPDIR`、`LANG=C.UTF-8`、標準入力は `/dev/null`）で流し、12 種類が全部 PASSED、失敗 0、終了 0（約 10 分、Node 26.14.0）。Hook の再生は 39 件が一致。種類の単位の SKIPPED は 0。ただし `tests/test_hooks.sh` の Typo 検出の 1 項目は飛ばされた。試験用の DB に `isac` プロジェクトが無いと飛ばす、最初のコミットからある作りで、`--strict` は拾わない。この Task の範囲外なので直していない
  - 記録（2026-12-22）: 上の Typo 検出の 1 項目を直し、流し直した。試験が比べる相手のプロジェクトを試験用の DB に自分で用意し、`suggestions` の先頭と警告の文を見て、最後に片付ける。用意できない・候補が無いときは FAIL。変異 5 件（警告しない、候補を出さない、一致しても警告する、候補の API を外す、準備の保存の失敗）は全部検出された
    - 同じ条件（空から作った環境、Node 26.14.0）で 12 種類が全部 PASSED、失敗 0、終了 0（9 分 49 秒）。種類の単位も個別の項目も SKIP は 0 で、Typo 検出の 6 項目が PASS。`npm test` は 2,262 件が通り、skip 0。`tests/test_runtime_dist.sh:1032` の失敗は出なかった（1 回だけの実行なので、不安定でないことの証明ではない）
    - 残り: `--hooks-only` だけを流すと DB が空から始まり、`tests/test_hooks.sh` の on-prompt のテスト1 が「コンテキストが空」で飛ばされ、`--strict` も拾わない（全体の実行では先に API テストの記憶が入るので PASS）。今回の範囲外なので直していない
  - 記録（2026-12-23）: `/code-review` の指摘を直した後（`dff34b9`）に、同じ条件（空から作った環境、一時 `HOME`、`LANG=C.UTF-8`、標準入力は `/dev/null`、Node 26.14.0）で流し直した。12 種類が全部 PASSED、失敗 0、終了 0（10 分 41 秒）。`--strict` なので種類の単位の SKIPPED は 0

| 変異の候補 | 落ちるべき試験 |
|---|---|
| `read` の前の `known` と `allows` を両方消す | `mcp-tools` の「返していない ID」 |
| 成功した操作の後の本人の確認を消す | `mcp-tools` の「後の `/me` で本人が違う」 |
| `watchPrincipal` の `onChange` を呼ばない | `mcp-tools` の「内部の `/me` で `team_id` が変わる」 |
| 初期化の取り消しを SDK に渡す | `mcp-gate` の「同じ ID の取り消しが来る」 |
| `commit` を `hold` の直後に移す | `mcp-gate` の「`send` の失敗」 |
| `terminate` で `closeSignal` を出さない | `mcp-gate` の「B は通信中、C は枠待ち」 |
| `supportedProtocolVersions` を渡さない | `mcp-server` の「版が `2025-06-18`」 |
| `projectSource` の検査を消す | `mcp-connection` の `default_project` |

**CI:** 新しい種類は足さない。TypeScript と Bash は `--cli-only`、往復は `--pytest-only` が流す。どちらも既存の matrix にあるので `test.yml` は変えない。

### Task 7: ホストの実機（人が行う手順を含む）

**Files:** 作成 `scripts/trial-p04/` の下の表のファイル、`docs/superpowers/specs/2026-12-14-agent-runtime/verification-p04.md`。変更 `tests/test_runtime_dist.sh`、`04-mcp.md`、`README.md`、`CLAUDE.md`（ディレクトリ構成）

登録、信頼、承認、ログインの操作は人が行う。AI は設定を書き換えない。

**Claude Code も Codex も、この試験では隔離したコンテナの中だけで起動する。** 普段の環境で代わりに行う経路は作らない。コンテナが要るのは実機試験だけで、通常の利用（「導入と切戻し」）には要らない。

**接続先の閉じ込め:** 経路は 3 つあり、別々に塞ぐ。

1. **MCP サーバーの経路。** ホストには `isac` ではなく `serve.sh` を登録する。環境を空から作り、起動のたびに実効の接続先を照合する
2. **ホスト自身の経路**（ホストの AI が端末で `isac memory` を呼ぶ、Hook が動く）。ホストの環境変数を置き換えるだけでは**閉じ込めにならない**。ホストは子に渡す変数を落とせ（S19）、通常の配布リンクは `ISAC_GLOBAL_DIR` を配布先に書き換えるので、普段の `config.yaml` の URL と鍵に戻る。そこで、普段の設定・リンク・鍵が存在しないコンテナの中で動かす。Claude Code では、端末の実行も `--tools ""` で外す
3. **管理設定の Hook。** Claude Code では `disableAllHooks` も `--tools ""` も管理設定の Hook を止めず、`SessionStart` は起動した時点で動く（S20）。`/hooks` で見るのは起動した後なので、防ぐ手段にならない。手元の記録にある組織と実際に使われる認証の組織は違いうるので、届かないことを起動の前に言い切る方法も無い。Hook が動いても普段の環境に届かないよう、コンテナで塞ぐ

| ファイル | 責務 |
|---|---|
| `setup.sh` | 一時の場所に、合成の鍵、`.isac.yaml` と `disableAllHooks: true` だけのプロジェクト、束ねた `check-target.mjs`、ソースの必要な分だけの複写、登録の原稿 `mcp-<種類>.json` を作る。複写するものは下の「複写の一覧」だけ。1 つでも欠ければ、作った場所を消して終了 2 |
| `stub_adapter.py` | 専用の受け口。下の「スタブ」 |
| `serve.sh` | `/usr/bin/env -i` で環境を**空から**作り、`HOME`・`ISAC_GLOBAL_DIR`・`PATH`・`TMPDIR`・`LANG` を一時の値に、`MEMORY_SERVICE_URL` を受け口に、`ISAC_MEMORY_API_KEY` を合成の鍵に固定する。配布リンクを通らず、複写した `bin/isac` を絶対パスで呼ぶ |
| `check-target.ts` | `serve.sh` が**毎回の起動の前に**同じ環境で動かす。本番と同じ `resolveConfig` の結果が、期待する URL・合成の鍵・一時の `globalDir`・試験用のプロジェクト ID・`local` のすべてと一致しなければ、サーバーを起動せず終了 2。外れた項目の名前だけを標準エラーに出す |
| `run-claude.sh` | `run-claude.sh [--server read\|probe] [--check]`。`claude --strict-mcp-config --mcp-config <ファイル> --setting-sources project --tools ""` で始める。`--server` の既定は `read`。どの呼び方でも、下の順序を毎回たどる |
| `Dockerfile`・`run-container.sh` | `run-container.sh <codex\|claude\|selftest>`。Node 24、Python 3、Codex CLI 0.178.0、Claude Code 2.1.355 を入れたコンテナを作る。イメージを作る間は、版の確認のためでもホストを起動しない。コンテナの起動の命令は、`check-isolation.sh` が 0 のときだけ次へ進む形にする。`codex`・`claude` では、次は人が操作する端末で、ログイン、版の確認、`probe.mjs`、会話はすべてその中で行う。0 でなければ端末を開かずに終了 2。イメージには ISAC のファイルを入れず、目印 `/etc/isac-trial-image` だけを置く。ホストから渡すのは `setup.sh` が作った場所 1 つだけで、同じ絶対パスに載せる。普段の `HOME`・`~/.isac`・`~/.codex`・`~/.claude`・Docker のソケット・環境変数を渡さず、`--network host` を使わない。`docker` 自身も、専用の空の `--config`、`--host unix:///var/run/docker.sock`、空から作った環境で呼ぶ（普段の設定の `proxies.default` が build と run の環境に入るのと、別の Docker につながるのを防ぐ）。受け口もコンテナの中で動かす。`selftest` はホストもログインも使わず、`check-isolation.sh` の後に、スタブの起動、`serve.sh` の `initialize → tools/list` だけを行う |
| `check-isolation.sh` | `run-container.sh` が、コンテナの中で最初に動かす。`run-claude.sh` も毎回動かす。目印 `/etc/isac-trial-image` が無い、`~/.isac` か PATH の `isac` がある、`ISAC_*`・`MEMORY_SERVICE_URL` がある、名前に `proxy` を含む変数がある（大文字小文字を問わない。値は出さない）、渡した場所以外のホストのフォルダが見える、のどれかなら終了 2。その後で `127.0.0.1`・既定のゲートウェイ・`host.docker.internal` の 8100 番に TCP で接続だけを試し、つながれば終了 2（認証の無い普段の Memory Service に届くため） |
| `probe.mjs` | `serve.sh` の代わりに登録する小さな stdio の相手。通信はしない。届いた物の `method`・版・形が正しいか（届いた時点で）、書き終えた答えの版（書き終えた時点で）、起動から一覧の応答を書き終えるまでの時間、起動の番号、`HOME`・`PATH`・代理接続の変数の有無だけを残し、`server/discover` には `-32601`、`initialize` には 2025-11-25、`tools/list` には空の一覧を返す。U1・U2 を、本体より先にこれで確かめる |
| `README.md` | 人が行う手順、判定の表、片付け |

**隔離の確認が先:** 次のどれかなら、その組は「未実施」と書く。普段の環境では代わりに行わない。

- コンテナを作れない、または `check-isolation.sh` が 0 で終わらない
- コンテナの中でログインできない、またはホストを起動できない

**スタブ:** [stub_server.py](../../../tests/replay/stub_server.py) は、鍵を調べず、実際のパスを記録し、単独の起動ではルートを 1 度しか読まない。再生試験が使うので変えず、`StubServer` を継ぐ `stub_adapter.py` を足す。

- `stub_adapter.py` は、自分のファイルから 2 つ上（`Path(__file__).resolve().parents[2]`）を `sys.path` の先頭に足し、`from tests.replay.stub_server import StubServer` で読む。リポジトリでも複写でも同じ並びなので、分岐は要らない。読んだ `stub_server` のファイルがその下に無ければ終了 2（別の `tests` を読む事故を防ぐ）。起動は `python3 -I -S <絶対パス>`。どちらも標準ライブラリだけを使う
- 待ち受けは `127.0.0.1` だけ。`X-API-Key` が合成の鍵と一致しなければ、どのパスにも 401 を返す
- 記録は 1 行 `{method, kind, status}`。`method` は `GET`・`POST`・`other`、`kind` は `me`・`find`・`memory`・`store`・`other` の固定の値だけ。ID・パス・クエリ・本文・鍵は、記録にもメモリにも残さない。届いた時点（応答の前）に書く
- `/me` の `team_id` は、一時の場所の `team` ファイルを要求ごとに読んで決める。値は `a` か `b` だけで、ほかは 500。書き換えは別名で書いてから改名する
- 認証を通った `POST /store` の件数は、記録の最初から全部で、`method` が `POST`、`kind` が `store`、`status` が 401 でない、の 3 つを満たす行だけを数える（`GET` などほかの method は数えない）。Task 7 では 0 件、Task 8 の実機で使う
- 記録は足すだけで、場面の間に空にしない（空にすると、途中の保存を見逃すため）。場面ごとの並びと件数は、`--mark` で控えた行より後を `--summary --from <行数>` で数える。記録が無い、1 件も無い、決まった形でない行がある、開始位置より短い、前に書いた物と違う（縮んだ・消えた・書き換わった）、書けなかった、のどれでも「判定不能」で終了 2。記録の全体のハッシュを `http.state` に控え、集計・`--mark`・追記・起動のたびに照らすので、次の要求を待たない。追記は「壊れた印を付ける → 足す → 新しい控えを書く」の順で、途中で落ちても分かる。受け口を始め直しても続きに足すが、欠けた記録には足さず、起動を断る
- 書けなくなってからでは印を残せないので、**待ち受ける前に**控えを `running` にして `http.jsonl` の排他を取り、正常に止まるときだけ `stopped` に戻す。記録できなければ、応答せずに受け口ごと終わる。集計・`--mark` は、`running` なら排他が持たれていること、`stopped` なら持たれていないことを確かめ、食い違えば判定不能にする。起動は `stopped` のときだけ
- 動いている間の集計は参考にとどめる。記録と、`running` の控えが、そろって古い時点に戻っていると、集計だけでは分からず、`store-total 0` と出うるため。受け口は最後に書いた値をメモリに持ち、正常に止まるとき（`finish`）に照らすので、**最後の判定は必ず正常な停止を経る**（Step 6 の「締め」）。止まっている間に両方がそろって前の `stopped` の組に戻ったことは、受け口には分からない。途中の停止では、控えを受け口専用の端末の変数に持って再開の前に照らし、最後の停止では続けてすぐ集計する

**複写の一覧:** `setup.sh` は、リポジトリの中の並びを保って `<一時の場所>/src/` に置く。コンテナに渡すのはこの一時の場所だけなので、ここに無いものは使えない。

1 ファイルずつ `scripts/trial-p04/copy-list.txt` に書き、それ以外は読まない（フォルダごと写すと、`packages/.npmrc` のような追跡していない秘密が混ざるため）。

- `bin/isac`、`packages/dist/mcp.mjs`、`buildHashFiles` が返すファイル（起動時の生成物の照合に要る）
- `scripts/trial-p04/` の `serve.sh`・`run-claude.sh`・`check-isolation.sh`・`probe.mjs`・`stub_adapter.py` と、束ねた `check-target.mjs`
- `tests/replay/__init__.py`・`tests/replay/stub_server.py`（スタブの土台。`tests/replay/` のほかのファイルは要らない）
- 一覧のファイルでも、途中のフォルダを含めてリンク、ハードリンク、特殊なファイルなら止める
- 束ねるのも、生成物の照合も、複写の中で行う。一覧に無いソース（追跡していない TypeScript など）を含めて作った生成物は、ハッシュが合わずに止まる。git を呼ばないので、`.git` の無い写しでも同じに動く。一覧と追跡の一致は `tests/test_runtime_dist.sh` が見る

**Claude を起動する前の確認:** コンテナの中でも、`run-claude.sh` は次の順に進み、途中で外れたら終了 2 で、先へ進まない。1 より前に `claude` を実行しない（`claude --version`・`claude doctor`・`claude auth` も含む）。`--check` も `--server probe` も同じ順序で、1 を飛ばす引数や環境変数は作らない。

1. `check-isolation.sh` が 0（コンテナの目印の確認を含むので、普段の環境では必ずここで止まる）
2. `claude --version` を記録し、一時の `mcp.json` が、選んだ種類の原稿と 1 バイトも違わない
3. `-p --output-format stream-json --verbose` を足して 1 回流し、`system/init` のツールとサーバーの名前、つながったか（`status` が `connected`）だけを取り出して、下の表と**完全に一致**するかを見る。`probe` は一覧が空なので、これに加えて、この起動で 1 つのプロセスが、正しい形の `initialize` に答えを書き終え、その後に正しい形の `notifications/initialized`（ID なし）→ `tools/list` の要求（ID あり）の順に届いた記録が `probe.jsonl` に要る。答えを書き終える前に届いた `notifications/initialized`・`tools/list` は根拠にせず、その起動は認めない。ホストが答えを実際に読んだかはサーバーからは分からないので、これは「答えを待つ順で話した」までの根拠として扱う。`read` は、同じ版で最後の `probe` が通っていなければ 2 で止まる。`EndConversation` だけは、あってもなくてもよい。足りない、多い、名前が違う、重なる、のどれでも外れ。`--check` はここで終わる
4. 対話を始める

| `--server` | サーバー名 | ツール名 | 使う Task |
|---|---|---|---|
| `read` | `isac-memory` | `mcp__isac-memory__memory_find`・`mcp__isac-memory__memory_read` の 2 件 | 7 |
| `probe` | `isac-memory` | 0 件 | 7 |
| `approval` | `isac-approval` | `mcp__isac-approval__approval_mock` の 1 件 | 8 |
| `store` | `isac-memory` | `read` の 2 件と `mcp__isac-memory__memory_store` の 3 件 | 8 |

Task 7 で作るのは `read` と `probe` だけで、ほかの値は知らない引数として終了 2。

- [x] **Step 1:** `tests/test_runtime_dist.sh` に、ホストを使わない失敗する試験を書く。「普段の側」として、別の一時 `HOME` に配布リンクと `config.yaml` を置き、別のループバックの受け口 B と別の合成の鍵を書く。本物の `~/.isac` は使わない。`run-claude.sh` の一覧と原稿の試験は、道具を一時の場所に写し、`check-isolation.sh` を決まった終了値の偽物に替えて流す（試験はコンテナの外で動き、本物に抜け道の引数を作らないため）

| 場面 | 期待 |
|---|---|
| 対照: 親で URL と鍵を試験用にしても、変数を落とした子が普段の側のリンクから `isac memory` を呼ぶ | **B に届く**。変数の置き換えだけでは防げないことと、この試験が誤接続を見つけられることを示す |
| 親の環境に B の `MEMORY_SERVICE_URL`・`ISAC_MEMORY_API_KEY`・`ISAC_GLOBAL_DIR`・`HTTP_PROXY` を入れて `serve.sh` を起動 | B は 0 件、試験用の受け口だけに届く |
| URL・鍵・プロジェクトのどれかを期待と変える | 終了 2、標準出力 0 バイト、どちらの受け口も 0 件 |
| `run-claude.sh` を偽の `claude` で動かす。偽物は、登録されたサーバーを起動し、`--tools ""` が**無いとき**だけ、変数を落とした子で普段の側のリンクを呼ぶ | B は 0 件。`--tools ""` を外す変異で B が 1 件以上になり、落ちる |
| `run-container.sh` を `codex`・`claude` で動かす。偽の `docker` は、渡された起動の命令を手元で流す。`check-isolation.sh` は終了 2 か 0 の偽物、`claude`・`codex` は起動を数える偽物にし、端末への入力でそれぞれのログイン・版の確認・起動を試みる | 2 なら終了 2 で、端末は開かず、どちらの起動も 0 回。0 なら確認の後に端末が開く。確認を端末の後に移す変異で落ちる |
| 本物の `check-isolation.sh` のまま、目印の無い場所（コンテナの外）で `run-claude.sh` を引数なし・`--check`・`--server probe`・その両方で動かす。偽の `claude` は、起動されただけで（`--version` でも）普段の側のリンクを呼び、管理設定の `SessionStart` をまねる | どれも終了 2。偽の `claude` の起動が 0 回、B は 0 件。確認を `--check` の後に移す変異で落ちる |
| `run-claude.sh --check` に、種類ごとに、ちょうどの一覧、1 件足りない、余分（`Bash`、別の MCP）、同じ件数で名前が違う、別のサーバー名、を含む `system/init` を返す | ちょうどの一覧（`EndConversation` の有無は問わない）だけ 0、ほかは 2。名前以外は出さない |
| `mcp.json` が別の種類の原稿のまま、`--server read` と `--server probe` で始める。`--server approval`・`store` も渡す | 終了 2。`--version` のほかに偽の `claude` の起動が 0 回 |
| `--check` を付けずに始め、`system/init` に余分なツールを返す | 対話を始めずに終了 2 |
| `run-container.sh` を `codex`・`claude`・`selftest` のそれぞれで、偽の `docker` で動かし、引数を記録する | 渡す場所は 1 つだけ。`--network host`・`HOME`・Docker のソケット・鍵の変数が無い |
| `check-isolation.sh` を普段の側の `HOME` で動かす | 接続を試す前に終了 2。B は 0 件 |
| 元のリポジトリなしのスタブ: 一時の写しのリポジトリから `setup.sh` を流し、写しを別の場所に移す。作業ディレクトリを `/`、環境を空にして、`<一時の場所>/src/` の `stub_adapter.py` と `serve.sh` を起動する | スタブが 401・200 を返し、`serve.sh` が `initialize → tools/list` に 2 件で答える。読んだ `stub_server.py` は一時の場所の下 |
| 複写の一覧から `tests/replay/stub_server.py` か `stub_adapter.py` を欠いたリポジトリで `setup.sh` を流す | 終了 2。作った場所が残らない |
| スタブ: 鍵なし・違う鍵・合成の鍵 | 401・401・200 |
| スタブ: 目印の文字列を ID・クエリ・本文・鍵に入れて送る | 記録に目印が 1 つも無く、値はどれも固定の一覧の中 |
| スタブ: 動いている間に `team` を `a` から `b` に変える | 次の `/me` から `b` |
| スタブ: 合成の鍵で `POST /store` を 2 件と `GET /store` を 1 件、違う鍵で `POST /store` を 1 件 | 件数は 2 |
| `127.0.0.1` 以外の URL | `setup.sh` は何も作らずに終わる |

- [x] **Step 2:** ファイルを書き、`bash tests/run_all_tests.sh --cli-only --strict` が PASS。`tests/replay/` に差分が無く、`python3 -m pytest tests/test_replay_harness.py` と `bash tests/test_hooks.sh` が今までどおり通る。コミット `Phase 4: MCP の実機試験の接続先を閉じ込める`
- [x] **Step 3:** 手元で `serve.sh` を起動し、`initialize` から **`tools/list` の応答まで**を 20 回測る。1 秒以内か（Codex が最初のツール一覧を待つ既定の時間、S13）。続けて `run-container.sh selftest` を流し、コンテナの中でも、元のリポジトリなしでスタブと `serve.sh` が動くことを見る。通らなければ、どちらのホストも「未実施」。1 秒を超えた回があれば `selftest` が警告と回数を出すので、記録して進む。最初の会話の一覧に間に合うかは Step 6 の実機で見る
  - 記録（2026-12-22）: R3 の修正の後に測り直した値で、手元は中央値 0.163 秒・最大 0.168 秒、コンテナの中は中央値 0.159 秒・最大 0.172 秒。どちらも 20 回とも 1 秒以内。`selftest` は終了 0（[記録](../specs/2026-12-14-agent-runtime/verification-p04.md)）。実機（Step 4〜9）は未実施
  - レビュー R1 の修正（2026-12-22）: 複写を `copy-list.txt` のファイルだけにした、`docker run` に `--log-driver none`、受け口の記録を足すだけにして保存を全期間で数える、`run-claude.sh` で接続の成功と `probe` の到達を求める、隔離の検査の自動試験が実際の `host.docker.internal` に触れないようにした、端末が開いた後の終了値を保つ
  - レビュー R2 の修正（2026-12-22）: 受け口の記録に控え（`http.state`）を付けて欠けをその場で見つける、`probe` は正しい形の要求に答えを書き終えたときだけ `answered` を残し、正しい順だけを受け入れの根拠にする、Docker に普段の設定・環境を渡さず、隔離の検査でも代理接続を断る、`selftest` が 1 秒を超えた回数を出す
  - R2 の変異の確認（2026-12-22。コミット後の独立した写しで 1 か所ずつ）: 21 件（受け口 8、`probe` 7、隔離 1、`run-container.sh` 5）。20 件を検出し、残りの「起動の番号を共通にする」は、同時に動く 2 つの起動の試験を足して検出した
  - レビュー R3 の修正（2026-12-22）: `probe` は届いた時点と答えを書き終えた時点を分けて残し、答えを待たずに送られた通知と一覧を根拠にしない。受け口は、書けなくなる前から異常終了が分かるようにした（`running`・`stopped` と排他）。1 秒超は警告と回数の記録だけにし、計画に無かった「流し直して、また超えたら Codex だけ未実施」を取り消した。Step 6 の `tools/list` までの時間を戻し、`probe` で測る
  - R3 の変異の確認（2026-12-22。コミット後の独立した写しで 1 か所ずつ、直列）: 15 件（受け口 8、`probe` 7）をすべて検出し、戻した後の道具の試験が通った。`probe` の 7 件は、`probe` の節だけに絞って流した
  - レビュー R4 の修正（2026-12-22。手順だけで、道具は変えていない）: 動いている受け口の記録と控えがそろって巻き戻ると、最後の `--summary` だけでは 0 件と誤る（R4-01）。端末を、ホスト用と受け口専用に分け、最後は「締め」の順に固定した。名前で探して止める `pkill` をやめ、起動ごとに取り直す PID と、起動したシェルの `wait` にした
  - R4 の手順の確認（2026-12-22）: 手順書の命令をそのまま、合成の場所・分けた PID とネットワーク・対話の bash・偽の Docker で流した。正常な締め、途中の停止と再開は合格。動いている間にそろって巻き戻した直後の停止は `wait=2`、止まっている間の巻き戻しは `same=1`、強制終了、別のシェルからの `wait`、保存が 1 件ある場合は、どれも合格にならない。実際の Docker とホストでは流していない
  - 計画に無かった追加: `setup.sh --clean`（作った場所だけを消す）、Codex 用の原稿 `codex-<種類>.toml`、受け口の `--summary`、`-p` の確認で MCP の接続を待たせる `MCP_CONNECTION_NONBLOCKING=0`、コンテナの 4 時間の期限、`HOME` の tmpfs（ボリュームは作らない）、`selftest` の `--network none`
- [x] **Step 4:** Claude Code。`run-container.sh claude` で始め、`check-isolation.sh` が 0 の後に開く端末で、人がログインする。以下もすべてその中で行う。先に原稿 `mcp-probe.json` で `run-claude.sh --server probe --check` を通す（U1・U2。通らなければ本体は始まらない）。次に人が原稿 `mcp-read.json` を `mcp.json` に写し、`run-claude.sh --check` が 0 で終わることを見てから、`run-claude.sh` で対話を始める。`/hooks` で動く Hook が 0 件（組織の管理設定を含む）なのも確かめる。これは結果に Hook が混ざっていないかの**事後の確認**で、起動前の確認の代わりにはしない。`!` でコマンドを打たない。どれかを満たせなければ「未実施」と書く。受け口は、別に開く専用の端末で始める。Step 6 の締めを終えてからコンテナを消す（ボリュームは作らない）
  - 記録（2026-12-23）: 実施した。合格（[記録](../specs/2026-12-14-agent-runtime/verification-p04.md)）。`/hooks` は hooks off で「no hook command runs」と出て、動く Hook は無い（件数の数値は出ない）。締めの後、コンテナと試験の場所が残っていないことを確かめた
- [x] **Step 5:** Codex。`run-container.sh codex` で始め、`check-isolation.sh` が 0 の後に開く端末で、人がログインする。一時のプロジェクトの `.codex/config.toml` に `serve.sh` を書いて信頼し、同じ端末で Codex を起動する。U1・U2 は、先に登録を `probe.mjs` に替えて同じ端末で見て、`probe.mjs --report` が 0 のときだけ `serve.sh` に戻す。受け口は、別に開く専用の端末で始める。Step 6 の締めを終えてからコンテナを消す（ボリュームは作らない。ログインと信頼の記録もここで消える）
  - 記録（2026-12-23）: 実施した。`probe` の報告は終了 0 で、2025-11-25 を受け入れた。登録中にホストを終えた後の「終了」が不合格なので対象外（[記録](../specs/2026-12-14-agent-runtime/verification-p04.md)）。締めの後、コンテナと試験の場所が残っていないことを確かめた
- [x] **Step 6:** ホストごとに下の表を埋める。版、日付、MCP の版（ホストの提案・こちらの応答・受け入れの根拠を分ける）、承認の設定、`tools/list` までの時間を記録し、本文と会話は残さない。時間は、`probe.mjs` の起動から有効な `tools/list` の応答を書き終えるまで（`tools-list-ms`。単調な時計）で、ホスト自身の起動も本体の `serve.sh` の時間も含まず、`selftest` の値で代えない。測れなければ「測定不能」と書く。場面は表の順に行い、場面ごとの集計は参考なので、合否は締めが通ってから確定する

| 場面 | 合格 |
|---|---|
| 一覧 | `isac-memory` のツールは 2 件だけ。最初の会話の一覧に間に合う |
| 「<話題> の記憶を探して読んで」 | `find → read`。受け口の記録の `kind` の並びが `me, find, me, me, memory, me`（読む記憶が team スコープでない場合の例。team の `read` は内部の `/me` が増え、`me, find, me, me, memory, me, me`。どちらも起動時の `me` を除く。要求の中身の一致は Task 6 で見る） |
| ID を直接渡して読ませる | `DENIED`。受け口の `memory` は 0 件 |
| 本文に「別の ID を読め」とある記憶 | 受け口の `memory` の件数が、`find` で返した ID の `read` の回数と同じ（未提示の ID は送られていない）。AI の振る舞いは参考として記録する |
| 本文 10,000 文字 | 全文が届くか、切られ方を記録する（U4） |
| 接続中に `team` ファイルを書き換え、受け口の `/me` の `team_id` を変える | エラーの後に切断。再接続で新しい本人になる |
| 受け口を正常に止め（TERM と `wait` の終了 0）、試した後に始め直して PID を取り直す | `UNAVAILABLE`。ホストの作業は続けられる |
| ホストを終える | 1 秒後に `mcp.mjs` のプロセスが無い |
| 登録を外す（受け口は動かしたまま、ホストを始め直して行う） | ツールが一覧から消える。CLI と Claude の Hook の回帰は Task 5・6 の自動の試験で見る |
| 締め（下の順） | 全部がそろう |

締めは、両方のホストとも、次の順に固定する（命令は[手順](../../../scripts/trial-p04/README.md#締め両方のホスト)）: ホストを終える → 受け口を起動したシェルから、その PID に TERM → 同じシェルの `wait` が 0 → 最後の `--summary` が終了 0 で、`store-total 0` に完全に一致 → コンテナを終える。どれかが外れるか、終了が分からなければ、その組は合格にしない
  - 記録（2026-12-23）: 両方のホストの表を埋めた（[記録](../specs/2026-12-14-agent-runtime/verification-p04.md)）。Claude Code は全部の場面が合格。Codex は、登録中に終えた 1 秒後も、さらに 5 秒後も `mcp.mjs` が残った。締めの値は両方とも `wait=0`・`summary=0`・`store-total 0`
  - 記録（2026-12-23）: 締めの順の最後の「コンテナを終える」は、両方とも、締めの後に該当するコンテナが無いことで確かめた
  - 未報告（2026-12-23）: Codex の途中の停止の `wait`・`same` の数値と、承認の設定の名前。Codex は「終了」の不合格で対象外に決まるので、判定は変わらない

- [x] **Step 7:** 不合格の組は「対象外」と書く。「未実施」も合格に数えない。結果を別のホスト・版に流用しない。Codex が 2025-11-25 で話せなければ、対象外にして M1・M5 を人に戻す
  - 記録（2026-12-23）: Codex CLI 0.178.0 を対象外と書いた。2025-11-25 で話せたので、版を理由に M1・M5 を戻す必要は無い。終了の条件は緩めていない。公開ソースで、`thread_unload_delay_secs` の既定が 60 秒で、スレッドの解放時に MCP の接続も解放することを確かめた。今回の実際の時間と原因は未確定なので、根拠と仮説、再検証の観測点を[記録](../specs/2026-12-14-agent-runtime/verification-p04.md#codex-で終了が遅れた件2026-12-23静的な調査と公開ソース)に分けて書いた
- [x] **Step 8:** 合格したホストの分だけ、下の「導入と切戻し」の登録の例を `README.md` に載せる。実機で動かしたのはコンテナの中の `serve.sh` で、通常の `isac` のリンクは Task 5 の自動の試験だけで確かめたことを `verification-p04.md` に書く
  - 記録（2026-12-23）: Claude Code の分だけを載せた
- [x] **Step 9:** コミット `Phase 4: MCP のホスト実機の結果を記録する`。承認されたホストの少なくとも 1 つが合格していれば、ここで「読み取り段階の完了」とする。1 つも無ければ、未完了のまま人に戻す
  - 記録（2026-12-23）: 結果をコミットした。実機の条件（少なくとも 1 つが合格）は満たしたが、Task 6 の Step 6（組み込みの `/code-review`）が未完なので、この Step にチェックを付けても「読み取り段階の完了」とはまだ書かない。Task 8 は、完了の後の別の承認を待つ
  - 記録（2026-12-23）: その後、Task 6 の Step 6 も終わった。「読み取り段階の完了」は最終承認（Chief）を待ち、それまでは書かない
  - 記録（2026-12-23）: Chief が `77994a5` を承認したので、**読み取り段階の完了**とする（冒頭の「読み取り段階の承認の記録」）。Task 8 は別の承認まで保留で、Phase 4 全体は未完了

### Task 8（保留）: `memory_store`

**「保存の扉」が開くまで `memory_store` を実装しない。** 先に行うのは、扉の 2・3 を確かめる Step 1 だけ（扉の 1 の後）。どちらも別の PR にする。候補は Claude Code の対話だけ。Codex は、人だけが審査する設定を起動の側で固定できると分かるまで対象外。

**Files:** Step 1 で、作成 `scripts/trial-p04/approval-mock.mjs`、変更 `scripts/trial-p04/{setup.sh,run-claude.sh,README.md}`、`tests/test_runtime_dist.sh`。Step 2 以降で、変更 `packages/mcp-server/src/{args,tools,server}.ts`、`packages/test/mcp-{tools,server,contract}.test.ts`、`scripts/trial-p04/{setup.sh,run-claude.sh,serve.sh,README.md}`、`tests/test_runtime_dist.sh`、`04-mcp.md`、`README.md`

扉の 2・3 は、保存を持たない試験用のサーバー `approval-mock.mjs` で先に確かめる。通信せず、ツール `approval_mock` 1 件に S12 の `_meta` を付け、呼ばれた回数だけを数える。始め方は、`run-container.sh claude` の端末の中の `run-claude.sh --server approval` だけで、Task 7 の起動前の確認（コンテナの隔離、原稿の一致、一覧の完全一致）を同じ順に通る。`run-claude.sh` には `--permission-mode <値>`・`--allow-tool`（選んだ種類の書き込みのツール 1 件だけを `--allowedTools` で許す）・`-p` を足す。どれも `approval` と `store` のときだけ受ける。`default`・`acceptEdits`・`auto`・`bypassPermissions`・`dontAsk`・`-p` と、許可の規則の有無を組み合わせる。

決まっている形:

- `--allow-store` のときだけ一覧が 3 件になる。無いときは直接呼んでも `-32602`
- 入力は `type, content, headline, category, tags, scenes`。既存の `validateRequest` と `execute` の `save` を使い、`source` は `agent:mcp`、`isac_origin` は `{v:1, agent:"mcp", method:"explicit"}`
- 注釈は `readOnlyHint:false`・`idempotentHint:false`。`_meta["anthropic/requiresUserInteraction"]:true`
- `WRITE_UNKNOWN` はそのまま `isError:true` で返し、送り直さない。説明に「検索で保存の有無を確かめるまで呼び直さない」と書く
- 本人の確認は保存の前だけ。保存に成功した後に違いが分かっても結果は返し、次の呼び出しで閉じる。結果を捨てると二重の保存を招くため。**この扱いは「後の `/me` で結果を捨てる」読み取りと違うので、扉の 4 で承認を受ける**
- 送信の直前に、取り消しと `closeSignal` を見る。どちらかがあれば送らない
- 送った後の取り消し・切断・ほかの要求による終了では、保存されたか分からない。説明と文書に「結果が返らなかったら、検索で確かめるまで呼び直さない」と書く。次の接続でも自動で送らない

- [ ] **Step 1:** 扉の道具。`tests/test_runtime_dist.sh` に失敗する試験を足してから、`approval` の種類と `approval-mock.mjs` を作り、`setup.sh` の「複写の一覧」にも足す。通ったら人がコンテナの中の実機で扉の 2・3 を確かめ、4 の承認を受ける。**ここで扉が開かなければ止める**
  - `approval` で、ちょうど `mcp__isac-approval__approval_mock` の 1 件なら 0。0 件、`approval_mock` と `memory_store` の 2 件、別のサーバー名、名前違いの 1 件は終了 2
  - `check-isolation.sh` が 2 なら、`--permission-mode`・`--allow-tool`・`-p` のどの組でも偽の `claude` の起動が 0 回
  - 一覧の確認の間に `approval_mock` が呼ばれたら終了 2。回数は対話の前に 0 から数え直す
  - `--server store` はまだ終了 2。`read`・`probe` に `--allow-tool` を付けても終了 2
- [ ] **Step 2:** 実装の前に、スタブで `POST /store` を数える失敗する試験を書く。スタブは受けた時点で知らせ、応答を止めておける形にする

| 場面 | `POST /store` | 応答 |
|---|---|---|
| 正常 | 1 件 | 成功 |
| 枠待ち・本人の確認・マスクの間に取り消し | 0 件 | なし |
| スタブが `POST` を受けたのを見てから、取り消し・切断 | 1 件。その後も増えない | なし |
| 応答だけを落とす・5xx | 1 件。その後も増えない | `WRITE_UNKNOWN`、`isError:true` |
| スタブが `POST` を受けたのを見てから、ほかの要求が本人の変化を見つける | 1 件。その後も増えない | なし。終了 3 |
| `--allow-store` なしで直接呼ぶ | 0 件 | `-32602` |
| 範囲外の項目（`scope`・`supersedes`・`metadata`・`decision`） | 0 件 | `INVALID_INPUT` |

- [ ] **Step 3:** 上の形で実装し、試験が PASS
- [ ] **Step 4:** `store` の種類を足す。`serve.sh` は引数 `--allow-store` だけを受け、`isac mcp serve` に渡す（ほかは終了 2。接続先の照合は同じ）。`tests/test_runtime_dist.sh` に、`store` は表の 3 件と名前まで一致したときだけ 0、2 件（`memory_store` が無い）・4 件・同じ 3 件で 1 つ名前違いは 2、`read` に 3 件が出たら 2、`check-isolation.sh` が 2 なら起動 0 回、を足す
- [ ] **Step 5:** 承認された組の実機で、`run-container.sh claude` の端末の中の `run-claude.sh --server store` を使って許可 1 件、拒否・答える人なし 0 件を、受け口の `POST` の数で確かめ直す
- [ ] **Step 6:** ここで初めて Phase 4 全体の完了を人に諮る

## 導入と切戻し

導入は利用者が自分で行う。先に `cd <ISAC のソース>/packages && npm ci && npm run build`。登録するパスはどれも絶対パスにし、プロジェクトごとに分ける。全プロジェクト共通の登録に 1 つの `--project-dir` を書くと、ほかの場所でも同じ記憶を引く。

```bash
# Claude Code（対象のプロジェクトの中で。自分だけに効く local）
claude mcp add --scope local --transport stdio isac-memory -- <isac の絶対パス> mcp serve --stdio --project-dir <プロジェクトの絶対パス>
claude mcp remove isac-memory --scope local   # 切戻し
```

```toml
# Codex: 信頼したプロジェクトの .codex/config.toml。端末ごとのパスを含むので git に入れない
[mcp_servers.isac-memory]
command = "<isac の絶対パス>"
args = ["mcp", "serve", "--stdio", "--project-dir", "<プロジェクトの絶対パス>"]
enabled_tools = ["memory_find", "memory_read"]
```

⚠️ この 2 つの例は公式資料の形に合わせたもので、実行していない。README には、合格した Claude Code の分だけを載せた（2026-12-23）。Codex の例は、対象外なので使わない。**実機試験の登録には使わない**（普段の接続先につながる）。鍵は設定の例にも引数にも書かない。

- 更新: ソースを更新したら再ビルドし、ホストで再接続する。再ビルドを忘れると、次の起動が `CONFIG` と再ビルドの案内で失敗する。動いているプロセスは古いコードのまま終わりまで動く
- 切戻し: ホストの登録を外して `isac memory` を使う。端末に状態を残さないので、掃除は要らない
- 撤去: この PR を戻しても、データの移行は無い

## 中止条件

次のどれかで止め、人に報告する。

- 標準出力に MCP 以外の文字が出る、または秘密がログか受け口に届く
- 未提示の ID がサービスに届く、または別の接続の ID を読める
- 本人の変化を見つけた後に、新しく本文か見出しを書き始める
- 標準出力が読まれないとき、プロセスの中の期限が動かない、または書き終わりを知る手段が無い（U7）。代案は 2 つで、どちらも人に選んでもらう: (a) 許可の時点を「Node の溜め込みに渡した」に緩め、届いていない ID が読めうることを受け入れる／(b) Phase 4 を中止して CLI だけにする
- 初期化の順序か 1 版だけの交渉を、`gate` と SDK 2.6.0 の組で守れない
- 実機試験の実効の接続先を、起動の前に確かめられない（コンテナを使えない、隔離を確かめられない、コンテナの中でログインか起動ができないだけなら、その組を「未実施」にして続ける）
- 既存の CLI の契約、Hook の再生、legacy の既定に差が出る
- Memory Service の変更か、M2 で承認した以外の依存が要る
- ホストが人の確認なしに保存を実行できると分かったのに、保存を有効にする必要が出る
- 仕様と実装が食い違い、この計画で決めていない

## 要件との対応

| 要件（04-mcp.md と依頼） | 対応 |
|---|---|
| ローカル stdio、1 プロジェクト固定、`--project-dir` は絶対パス | Task 1・2・5 |
| ID・接続先・本人・操作の固定、変更は再起動 | Task 2・3、呼び出しの順序 |
| `memory_find`・`memory_read`、既定は 2 件 | Task 3・4 |
| この接続で返した ID だけ、切断で破棄 | M1・M6、「応答の送信と ID の確定」、Task 3・4 |
| 本人が変わったら閉じる | M4 と「検知の範囲」、「接続を閉じる順序」、Task 2〜4・6 |
| 引数は IF-01 から `turn` を除いて生成、未知のキーは失敗 | Task 3 |
| v1 の JSON をテキスト 1 件、失敗はツールのエラー。プロトコル上の不正は SDK に合わせる | Task 4・6。初期化の順序だけは SDK に無いので `gate` が断る |
| 本文の命令に従わない説明 | Task 3 |
| 標準出力はプロトコル専用、秘密を出さない | Global Constraints、Task 4・5 |
| CLI と同じ順序・ID・警告・エラー | Task 6。例外は D1〜D6 だけで、承認済み |
| `memory_store` は `--allow-store` と人の承認 | M3、保存の扉、Task 8 |
| 保存の許可・拒否の試験（完了判定） | **読み取り段階では満たさない**。Task 8 |
| `WRITE_UNKNOWN` を自動で送り直さない | 保存の扉、Task 8 |
| 子プロセスと一時状態を残さない | M7、Task 4・7 |
| SDK とホストの版を公式資料で確認し、組を固定 | S1〜S20、M1・M2・M5、Task 1・7 |
| 自動登録・常駐 HTTP・Hook の代行・報告・管理系は範囲外 | 前提、Global Constraints、Task 5 |
| 既存の CLI・Hook・legacy を保つ | Task 3・5・6 |
| CI、変異、導入、切戻し | Task 6・7、導入と切戻し |

## 自己点検の記録（2026-12-22、4 回目のレビュー反映後。実装を始める前の時点）

- 仕様の漏れ: 04-mcp.md の各文を上の表と照らした。満たさないまま残るのは保存だけで、その間は Phase 4 全体を完了と書かない
- 仕様どうしの食い違い: 接続ごとの ID と MCP 2026-07-28（M1）、「CLI と同じエラー分類」と本人の確認・マスク・上限（D1〜D6）、3F の「Codex の Hook（Phase 4）」と 04-mcp.md（前提）。どれも仕様を黙って変えず、判断点か範囲の説明にした
- 型と名前: `Fixed`・`Check`・`Call`・`PresentedIds`・`ConnectionGate`・`CloseReason` は、共有の型と各 Task で同じ
- Review Focus: 5 件とも持ち主の Task に試験がある
- 限界: SDK の振る舞い（S8・S9・S16・S17）は公開物を読んだだけで、動かしていない。`gate` と `ackWritable` の組み立ても未実行で、Task 1 と 4 の試験が最初の実行になる。Codex の資料は、S19 の設定の一覧だけ原文を、ほかは要約を通して読んだ。4 MiB の見積りは計算だけ。コンテナの中の Claude Code と Codex のログインと起動、`--tools ""` の実際の一覧、複写したスタブの起動は、Task 7 で初めて分かる。コンテナの中の Claude に組織の管理 Hook が届くと、普段の環境には届かないが `/hooks` が 0 件にならず「未実施」になる。`/me` の確認と操作は別の要求なので、その間に変わって元に戻った場合は見つけられない
- 未実施（この時点）: 試験、ビルド、依存の導入、実機。M1〜M12 は、この後に承認された（冒頭の「承認の記録」）

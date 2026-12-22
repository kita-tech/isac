# IF-01　記憶操作 v1 と Memory Service の対応

[目次](../README.md) · Phase 1 で `find/read/save`、Phase 3 でターン付き操作と `report`・`none` を追加する。v1 は端末側の契約。HTTP 側は [app.ts](../../../../../memory-service/src/app.ts) の既存経路を使う。

## 呼び出し

`isac memory --json [--agent cli|claude-code|codex]` の標準入力に UTF-8 の [要求](request.schema.json) を 1 件だけ渡す。先頭の BOM（U+FEFF）1 つは除いて受理する（2026-12-14 確定）。空の入力・2 件以上の JSON は `INVALID_INPUT`。既定は `cli`。改行を含む本文は JSON エンコードする。標準出力は [応答](response.schema.json) 1 件と改行だけ。ログは標準エラーに出し、値の代わりに操作名・エラーコード・所要時間を使う。起動前の依存不足も Bash 側で同じエラー形式にする。

```bash
printf '%s\n' '{"v":1,"op":"find","input":{"scenes":["design"],"query":"記憶の取得を共通化する"}}' |
  isac memory --json --agent codex
```

```json
{"v":1,"ok":true,"op":"find","data":{"scene":[{"id":"m1","headline":"接続先は端末の設定から決める","review_flag":null,"scenes":["design"]}],"extra":[],"truncated":false}}
```

内部の `execute(context, request) → Promise<Response>` は標準入出力を扱わない。context には信頼する起動元が解決したプロジェクト、接続設定、実行元、書き込み可否、期限と任意のセッション参照を渡す。MCP も同じ関数を、実行元 `mcp` で呼ぶ（[下の差](#実行元-mcp-と-cli-との差2026-12-22-確定)）。`--agent` は記録用で、権限の根拠にはしない。`isac memory --agent mcp` は `INVALID_INPUT` で断る。

- v1 の入力は未知のキー・型違い・未知の版を拒否。空白だけの文字列、サイズ、操作の解禁時期、状態との整合は Schema の後に検査する。v1 の追加操作は既存の受け手に送らない。必須項目や意味の変更は v2 にする。
- 正常応答の `op` は要求と一致させる。HTTP 成功でも必須項目がなければ異常。HTTP 側の追加項目は無視し、公開する項目だけを投影する。例は [operations.json](../examples/operations.json) にある。
- 単発操作は最大 10 秒。Hook からの呼び出しは [IF-02](events.md) の短い期限が優先。残り時間を子処理にも渡す。エラー時の暗黙の別接続先への再送は禁止。

### Phase 3 で追加する呼び方（案）

`isac memory --json --session <参照> --agent claude-code` に同じ形式の要求を渡す。参照は [IF-02](events.md) の 64 桁の小文字 16 進。`--agent` の省略時は経路の記録から実行元を決め、指定があれば一致を確認する。初期段階では Claude だけがこの参照を発行する。[入口の選択](../03-hook-typescript.md#5-配布版の固定切り戻し) は標準入力を消費しない。

| 入口 | find / read | report / none | save |
|---|---|---|---|
| 単発（現行） | `input.turn` なし。ありは `UNSUPPORTED` | report は `UNSUPPORTED`、none は `INVALID_INPUT` | 現行の明示保存 |
| 単発（Phase 3） | 同上 | 両方 `UNSUPPORTED` | 同上 |
| `--session` あり（Phase 3） | `input.turn` 必須 | `input.turn` 必須。端末内だけで完結 | `UNSUPPORTED`。単発へ転送しない |

- 引数の欠落・重複・不正な参照形式は `INVALID_INPUT`。形式が正しくても経路・固定版・対応形式が使えなければ `CONFIG`。配布物の確認後、操作の提供可否、入力、セッション、印を検査する。必要な印の欠落・書式違反は `INVALID_INPUT`。
- 接続先・鍵・プロジェクト・agent・本人の不一致は `DENIED`。印の不整合は `CONFLICT` で、別の印や最新の印で補わない。排他の時間切れは `CONFLICT` と `error.reason:"LOCK_TIMEOUT"`、確定に必要な状態の書き込み失敗は `INTERNAL`。印の検査は、操作の開始時と通信後の取り直しで規則を分ける（2026-12-15、Astra レビュー #207 の判断 1）。
- **開始時の規則**　操作の開始時（通信の前の照合）に、照合済みセッション内で印が未発行・確定済み・免除済み（検索失敗による免除）・期限切れなら `CONFLICT`（`reason` も `report_required` も付けない）。免除が決まってから始めた find・read・report・none はここで断り、HTTP は 0 回。状態も変えない。
- **印の有効期限**　最後の更新（発言・操作による状態の更新）から 8 日以上の印は期限切れ（ちょうど 8 日で期限切れ。巡回の破棄と同じ境界。2026-12-15、Astra 再レビュー #207 の A1）。巡回がまだ消していなくても、find・read・report・none は開始時に `CONFLICT` で断り、更新日時を延ばさない（期限切れの印への `none`・`report` で期限を延ばし直せない）。実際の破棄と件数の記録は巡回だけが行う。Stop と区切りの扱いは [IF-02 の遷移表](events.md#遷移表)。24 時間は巡回で確定するための別の基準で、期限内の遅延報告と確定前の再提出は今までどおり受ける。
- **通信後の取り直しの規則**　開始時の照合を通った（受理済みの）find と read は、通信の後に排他を取り直して次のとおり扱う。
  - 開始時に照らした印と同じ発行（発行時刻と発言が同じ）で、取り直した時点で最後の更新から 8 日未満のときだけ結果を当てる（read なら本文を返す）。印が無い・確定済み・期限切れ・同じ 8 桁で作り直された印には、成功も失敗も当てずに `CONFLICT` とする（`report_required` を付けず、状態を変えない。read は本文を返さない）。通信中に後の発言が来て最新の印でなくなっただけなら、同じ発行で期限内なので結果を当てる。
  - read は、取り直した時点でも開始時の規則（未発行・確定済み・検索失敗による免除・期限切れなら `CONFLICT`）を満たすときだけ本文を返す。下の並行した find の例外は read には広げない（通信中に並行した find の失敗で免除になった印には、本文を返さない）。
  - find の成功は、同じ印の並行した find の失敗だけで免除になっていても、その免除を置き換える。候補をマージして `report_required:true` を返す（候補を失わない）。この印の累積候補が 0 件の成功は空報告として扱い、`report_required:false`。成功と失敗が逆の順に終わっても、印の最後の状態は同じになる。
  - find の失敗は下の「検索失敗時」のとおり。先に返った失敗の `report_required` はその時点の値で、後の成功が開き直すと報告が要る状態に変わる（後の成功が返す true が新しい値）。両方とも失敗なら免除のままで、以後の操作は開始時の規則で `CONFLICT` になる。
- **ターン付き find の成功時だけ** `data.seen_count`（0 以上の整数）を必ず返す。今回の一致のうち、表示前に既出だった ID の数。`scene` → `extra` の重複を除き、表示予算を超えた後の既出分も数える。新しく表示した ID、予算で送らなかった新規 ID、今回一致しなかった ID は含めない。`truncated` は予算で省いた新規分の有無だけを示す。
- **ターン付き find と none の成功時**は `data.report_required` を必須とする。要否は更新後の印全体から決める。再検索が 0 件でも以前の候補があれば `seen_count:0, report_required:true` になり得る。[IF-02 の例](events.md#表示予算と報告の有無) と [要求と組にした検査](../verification.md) を参照。単発の find には両項目を追加しない。
- 例として、一致した 2 件が既出で、どちらも未読なら、次の成功応答を受けて `{"v":1,"op":"report","input":{"turn":"abcd1234","use":[],"skip":[],"unread":"rest"}}` を渡せる。`none` で候補を消すことはできない。

```json
{"v":1,"ok":true,"op":"find","data":{"scene":[],"extra":[],"truncated":false,"seen_count":2,"report_required":true}}
```

#### 報告要否の読み方

`report_required` は「この印に今から利用報告を提出する必要があるか」を返す。`none` の `recorded` は今回空報告を書いたかを表す。以前に提出した報告もあるため、この二つは単純な反転にならない。

| 直前の状態 | none 成功時の recorded | none 成功時の report_required | find の HTTP が時間切れになり、状態を確認できたときの error.report_required |
|---|---|---|---|
| 初回で候補なし（空報告も報告もない） | true | false | false（免除済み） |
| 候補なし・空報告済み（前の `none`、または候補 0 件の find による自動の空報告） | false | false | false（空報告を維持） |
| 候補なし・以前の発言で見せた ID を use / skip で明示報告済み | false | false | false（報告を維持） |
| 候補あり・報告前 | false | true | true |
| 候補あり・報告済み | false | false | false（報告を維持） |

- `none` が `recorded:true` を返すのは、空報告を今回初めて書いた場合だけ。既に空報告や明示の報告があれば状態を変えず `recorded:false, report_required:false`（2026-12-15、判断 2）。
- 空報告の印は報告ありとして確定する（Stop・区切り・巡回で、一度も止めていなければ reported、止めた後なら forced）。以前の発言で見せた ID の明示報告は、確定後も利用報告の `items` に残る（use は used、skip は skipped）。

- **検索失敗時**　照合済みのターン付き find が `UNAVAILABLE / RATE_LIMITED / FILTER_FAILED / INVALID_RESPONSE` で失敗した場合は、排他下で状態を読み直す。有効な報告や免除を確認できたら `error.report_required:false`、未報告の候補が残れば true を返す。初回失敗で免除を記録できなかったときは `INTERNAL` とし、要否を推測しない。通信の前の本人の確認（下の「本人の確認」）で本人が分からなかった（`/me` がつながらない・応答が不正など）ときの `UNAVAILABLE` も、この検索失敗に含める（2026-12-15、3C の /code-review。サービスが落ちている間に Stop が find を求め続けないため。3B の検索失敗と同じ扱い）。
- **排他の時間切れ**　通信前でも通信後の再取得でも `CONFLICT`（終了 5、`retryable:false`）に `error.reason:"LOCK_TIMEOUT"` を必ず付ける。`error.report_required` を付けない。ロックを取れなかった処理は見出しを返さず、印の免除・確定・報告の変更を行わない。通信前なら検索は 0 回、通信後なら結果を捨てて再送しない。HTTP の時間切れと重なっても、状態を確認できないためこちらを優先する。待った後に鍵を取れても、全体の期限を過ぎていれば時間切れとする（通信後の取り直しも同じ。検索が期限内に戻っても結果を当てない）。待たずに取れる鍵は、期限の後でも 1 回だけ試せる（HTTP の時間切れの後に状態を確かめて要否を返せるのはこのため）。見出しを出力した後の表示の記録（`seen` への反映）が時間切れになったときは、表示の履歴を保存しない。次の find で同じ見出しがもう一度出ることは許す。
- **再度の操作**　`LOCK_TIMEOUT` はターン付き操作のローカル排他に限る。`retryable:false` は失敗した要求をその場で繰り返さないことを示す。その後の Stop が排他下で同じ印の未確定状態を確認して find / report を求めたときは、その指示に沿って新たに操作してよい。既存の 409、未発行・免除済み・確定済みの `CONFLICT` には `reason` を付けず、同じ印で再開しない。単発操作にはこの項目を追加しない。
- **項目がないとき**　単発、別操作の失敗、認証・照合失敗、入力不正、状態不明には付けない。省略を false と解釈しない。別の印に報告せず、前回までの有効な案内を優先する。終了値と `retryable` は従来どおり。同じ印が免除済みならその印で再試行しない。
[排他の時間切れ](events.md#排他と異常終了からの復旧) の例

```json
{"v":1,"ok":false,"error":{"code":"CONFLICT","reason":"LOCK_TIMEOUT","message":"印の状態を確認できませんでした","retryable":false}}
```

前回の候補が未報告のまま再検索が時間切れになると、次の応答を返す。HTTP への再送を待たずに元の印へ report を提出できる。

```json
{"v":1,"ok":false,"error":{"code":"UNAVAILABLE","message":"検索が時間切れになりました","retryable":true,"report_required":true}}
```

[コマンドの比較](../verification-p03.md#コマンドと権限の確認) で試す引数形式は試験用の候補。公開 IF は引き続き標準入力の JSON とし、未確認の構文を案内しない。非常停止中のターン付き操作は `CONFIG`（終了 2、通信なし）とする。

### Phase 3C で決めたこと（2026-12-15）

[03-hook-typescript.md §9](../03-hook-typescript.md#9-phase-3c-で確定した判断2026-12-15) の決めること 9・15 と食い違い 4・5・8 による。3C のターン付き CLI は試験用の入口（`runTurnCli`）で、配布の `dist/cli.mjs` は今までどおり `--session` を `INVALID_INPUT` で断る（決めること 7）。

- **解決の誤りの分け方**（食い違い 5）　正しい形式の参照から、経路・版・セッション・起点を解決できなければ `CONFIG`（終了 2。例: 「参照のセッションが見つかりません」「参照のセッションの起点が分かりません」）。排他の判定のキャッシュが無い・合わない・`ok:false` のときも、判定をせずに `CONFIG`「排他を確かめられていません」。照合済みのセッションの中の未発行・期限切れ・確定済みの印は `CONFLICT`（終了 5）。引数の不正は `INVALID_INPUT`、照合の不一致は `DENIED`、壊れて隔離したものは `INTERNAL`。読めない新しい形式（版が 1 でない数）のセッションか、その会話の経路・本人の予約がある場合は、何も移さず書かずに `CONFIG`「印の状態が新しい版の形式です。ISAC を更新してください」（開始時は、経路・本人の予約だけが新しい形式の場合も鍵を取らず HTTP 0 回で、鍵が混んでいても `CONFLICT` にしない。通信の後の取り直しで分かったときは結果を当てない。3F、2026-12-17）。開始時の照合で状態のセッションが消えていた場合も `CONFIG`。
- **起点での解決**（決めること 9）　ターン付き CLI は、セッションに保存した起点（`SessionState.origin`。起点の実体パス）で設定とプロジェクトを解決し、保存した照合値と照らす。起点の下の別の `.isac.yaml` で解決し直さない。鍵の中で照合するたびに同じ起点で解決し直し、接続先・鍵・project が操作の開始時から変わっていれば `DENIED`、解決できなければ `CONFIG`（どちらも状態を変えない。2026-12-16）。今の作業場所の実体パスが起点の下でなければ `DENIED`。`.isac.yaml` が壊れたリンク・読めないときは `CONFIG` で、親のフォルダに戻らない。
- **印の検査の順**　開始時の検査は、印が無ければ `CONFLICT`「この印は発行されていません」、次に印の発行時の所属と保存した照合値の所属を照らし（違えば `DENIED`）、report・none ではキャッシュの本人と所属も照らし（違えば `DENIED`。2026-12-16、PR #210 のレビュー D1）、その後に確定済み・免除済み・期限切れの `CONFLICT` を見る。そのため、所属が変わった後の確定済みの印への操作は `DENIED` を返す（「この印は確定済みです」より先）。
- **作り直された印**（食い違い 4）　通信後の取り直しで、同じ 8 桁で作り直された別の発行だったときは `CONFLICT`「操作開始時と異なる印です」（`reason` も `report_required` も付けない）。確定済み・期限切れの文は変えない。
- **本人の確認**（決めること 15）　find・read は、鍵を放した状態で本人を確かめ（本人のキャッシュが新しければそれを使い、無い・期限切れなら `/me`）、保存した本人と印の所属と照らしてから通信する。本体を送る直前（`/me` とマスクの後。2026-12-16）と、通信の後と、鍵を取り直した後に、設定と本人のキャッシュ（無効化の世代を含む）が本人を確かめたときと同じかを照らし、違えば、送る前なら送らず、後なら本文・見出しを返さず `DENIED`（`seen` にも足さない）。鍵を取り直したときに設定を解決できなければ `CONFIG`。team の記憶の read は、本文を取った後に必ず `/me` を呼び（新しいキャッシュも通信失敗の記録も使わない）、本人と今の所属が違えば本文を返さない。本人が分からなければ `UNAVAILABLE`（本文・見出しを返さない）。read は状態を変えない。find は上の「検索失敗時」と同じく免除と `report_required` を返す（照らす本人が無いので、鍵を取り直した後は report・none と同じくキャッシュの本人と所属だけを照らし、保存と違えば `DENIED` で免除しない。設定も鍵の中で確かめ直し、待つ間に変わっていれば `DENIED`（承認: Astra 2026-12-16、再レビュー。印は open のまま）、解決できなければ `CONFIG` で、免除も `report_required` も無い。2026-12-16）。report・none は HTTP 0 回で、設定を鍵の中で解決し直し（上の「起点での解決」）、キャッシュ（`fresh`・`expired`）の本人か所属が保存と違えば `DENIED`（状態を変えず、キャッシュも無効にしない）、分からなければ受ける。所属なし（`null`）は 1 つの値として比べ、「分からない」とは区別する（2026-12-16、PR #210 のレビュー D1）。キャッシュがまだ新しい所属を知らない間は、report・none を受ける。
- **401 と 403**　`/me`・find・read の 401 は `AUTH`、403 は `DENIED`（どちらも終了 3、本文を含めない）。どちらも本人のキャッシュを無効にし、無効化は 1 回の操作で 1 回だけ行う。Adapter の送り口（`createTransport`）は、400 以上ならどれもヘッダーが届いた時点で決めて本文を待たないので、本文が途中で切れても届かなくても同じコードになる（401・403 以外ではキャッシュを無効にしない。2026-12-16、PR #210 のレビュー A とその続き）。`globalThis.fetch` を使う呼び出しも同じコードを返すが、読まなかった本文のためにプロセスの終了が遅れうる（[3F への引き継ぎ](../verification-p03.md#3c-からの引き継ぎ3f)）。ローカルの照合の `DENIED` では無効化しない。無効化をどこにも記録できなかったときも、返す誤りは同じ（[§9.6 の既知の限界](../03-hook-typescript.md#96-3c-の既知の限界)）。
- **通信失敗の記録**　ターン付きの find・read は、Hook の通信失敗の記録（30 秒）があっても通信し、成功したら記録を消す（[§4 のキャッシュ](../03-hook-typescript.md#キャッシュ初期案6-の実測で調整する)）。
- **`X-Team-Id`**　送らない（食い違い 8）。鍵は `X-API-Key` だけで送る（下の「鍵」）。

## 接続と対象の解決

| 項目 | 優先順と規則 |
|---|---|
| 設定ディレクトリ | `ISAC_GLOBAL_DIR` → `$HOME/.isac`。以下のユーザー設定はその直下の `config.yaml` |
| URL | `MEMORY_SERVICE_URL` → `memory_service_url` → `http://localhost:8100`。[isac-memory-url](../../../../../bin/isac-memory-url) と照合。末尾の / を除き、各パス変数を個別にエンコード |
| 鍵 | `ISAC_MEMORY_API_KEY` → `memory_api_key`。あれば `X-API-Key`。なければヘッダーなし。認証エラーでも鍵を取り外して再試行しない |
| プロジェクト | 新 CLI は最寄りの親を含む `.isac.yaml` の `project_id` → `default_project`。保存にはローカル定義を必須とする。明示設定の破損・空欄・未解決は `CONFIG`。Claude のターン操作は、SessionStart と同じプロジェクトの起点から再解決して照合する。既存 Claude 経路は [resolve-project.sh](../../../../../.claude/hooks/resolve-project.sh) のローカル → `CLAUDE_PROJECT` → グローバル → 既定の動作を維持 |
| 検証 | 新 CLI は [bin/isac](../../../../../bin/isac) の `validate_project_id` に合わせ、1〜64 文字、空白・制御文字・スラッシュ類や先頭末尾のドットとハイフンを拒否。リポジトリのファイルから接続先・鍵・実行コマンドを採用しない |

認可の最終判定はサービスに任せる。`GET /me` で得た `user_id` と `team_id` は状態の分離・表示範囲の確認に使える。代理で他者の ID を指定させない。認証なしの試験は専用の接続先を使う。鍵・本文・検索語・会話を診断ログや例外に含めない。

## 操作ごとの変換

| 操作 | 入力から HTTP への変換 | 結果と注意点 |
|---|---|---|
| `find` | `POST /context/{project_id}/find` に `scenes, query, extra`。ターン付きなら照合済みの `session_id` を追加 | [find.ts](../../../../../memory-service/src/routes/find.ts) の `scene` → `extra` の順。ID が重複したら先頭を優先。単発の返却は合計 100 件。重複除去後の extra 全件の枠を先に確保し、残りは scene の先頭から採る。省略時は `truncated:true` を返し、呼び手には場面を絞るよう案内する。ターン付きは IF-02 の表示予算を適用。アクセス数は増やさない |
| `read` | `GET /memory/{id}`。ターン付きだけ `?turn=xxxxxxxx` を付ける | [memory.ts](../../../../../memory-service/src/routes/memory.ts) は読み取りでアクセス数を増やす。サービスは存在しない記憶と読めない記憶をどちらも 404 で返すので、404 は `NOT_FOUND`。`DENIED` は下記のクライアント側のスコープ判定で外したとき（管理者キーなどでサービスが返した範囲外の記憶）に出す。ID 一致を確認し、`id,type,content,headline,revision,review_flag,deprecated` を返す。廃止・要確認は明示する |
| `save` | `POST /store` に `type,content,headline,category,tags,scenes` と固定の `scope:"project", scope_id:解決したID, source:"agent:<agent>"` を送る。監査ログ用に `X-ISAC-Actor: agent:<agent>` も付ける（サービスの `actorOf` が `^[a-z0-9:_-]{1,64}$` だけを採る）。出自は [IF-03](summary.md) 参照 | [store.ts](../../../../../memory-service/src/routes/store.ts) の `id,created,revision,warnings` を返す。新規のみ。`key, supersedes, provisional, metadata` の呼び出し元からの指定は不可。`metadata` は Runtime が `{"isac_origin":{"v":1,"agent":"<agent>","method":"explicit"}}` だけを生成して送る（2026-12-14 確定。`source`・`X-ISAC-Actor` と併用）。`created:false` は契約違反として要調査 |
| `report` | `turn,use,skip,unread` を端末の未確定ターンへ記録。操作時に HTTP 送信しない | `{turn,recorded:true}` を返す。確定後に [IF-02](events.md) が `POST /usage/report` へ変換する |
| `none` | `{"v":1,"op":"none","input":{"turn":"abcd1234"}}`。この発言では記憶を引かないと明示する（旧 `isac-memory-report find --scene none` の置き換え）。端末の状態だけを変え、HTTP には送らない | `{turn,recorded,report_required}` を返す。候補のない未確定の印にだけ空報告を記録する。既出分を含め候補があれば状態を変えない。確定済みの印は `CONFLICT`。[IF-02](events.md) の遷移表を参照 |

`read` では他プロジェクトの本文をホストに返さない。project は `scope_id` 一致、team は現在の `/me.team_id` 一致（単発の read で `GET /me` を呼ぶのは team の記憶だけ）、global はサービスで読み取り可能なもの。単発は暫定を除外。ターン付きはサービスの `session_id` が照合済みの ID と一致する暫定だけを許す。欠落時も本文を返さない。想定外のスコープは拒否。直接 GET はクライアントで除外してもサービス側のアクセス数が増え得る。MCP での ID 制約は [Phase 4](../04-mcp.md) を参照。

### 実行元 `mcp` と CLI との差（2026-12-22 確定）

`isac mcp serve --stdio` のツール `memory_find`・`memory_read` は、引数を `find`・`read` の `input`（`turn` を除く）として、単発の CLI と同じ検査と `execute` に通す。応答は v1 の JSON をテキスト 1 件で返し、`ok:false` なら `isError:true` を付ける。知らないツール名（`memory_store`・`memory_report` を含む）と、名前・引数の形の誤りは、v1 の応答ではなく JSON-RPC の `-32602` になる。

単発の CLI と違うのは次の 6 つだけで、ほかの違いは `packages/test/mcp-contract.test.ts` が落とす。

| # | 単発の CLI | MCP |
|---|---|---|
| D1 | 操作だけを送る（team の `read` は `/me` 1 回） | 操作の前に `/me` で本人を確かめ、失敗したら操作を送らない。成功した操作の後にも確かめ、失敗したら結果を捨てる。どちらもエラーは `/me` の側のコード。結果を捨てた `read` でも、サービスのアクセス数は増えている。操作が失敗したときは、後の `/me` を足さず操作のエラーを返す。ただし、次の 2 つは操作の成否より優先する: 操作の間に接続先・鍵・プロジェクトの設定が変わった（`DENIED`。設定を解決できなくなったら `CONFIG`）、team の `read` の中の `/me` で本人が変わっていた（`DENIED`） |
| D2 | 10 秒を操作だけで使う | 10 秒に、枠の待ち・前後の `/me`・操作を全部入れる。CLI なら間に合う遅い応答が `UNAVAILABLE` になりうる |
| D3 | 伏せ字の後の残りを調べない（`sensitive-filter.sh`） | 検出対象の一部が残る入力と、残りを調べ切れない入力も `FILTER_FAILED`（`mask.ts`） |
| D4 | 応答の大きさに上限なし | 4 MiB を超えた応答は `INVALID_RESPONSE`（`/me` も対象） |
| D5 | 並行の上限なし | 同時 4・待ち 32 を超えた呼び出しは、送らずに `RATE_LIMITED` |
| D6 | どの ID も `read` できる。`default_project` を使える | この接続の `find` で返していない ID は、送らずに `DENIED`。`.isac.yaml` が無ければ起動しない（`CONFIG`） |

本人・設定の変化、401、403 では、原因の要求への応答を書いた後に接続を閉じる。同じ接続で処理中・待ちのほかの要求には応答しない（書き始めていた応答だけは最後まで書く）。次の場合は、原因の要求への応答も届かないまま閉じる。

- その要求が取り消されていた（閉じ始める前でも後でも）
- 標準出力が詰まるなどして、閉じ始めてから 1 秒の猶予の間に書き終わらない
- 書き終わる前に、標準出力の読み手がいなくなった、標準入力が閉じた、または入力の溜め込みの上限を超えた

閉じ始めた後に起きたことでは、終了値は変わらない（先に決まった理由の値のまま）。プロセスの終了値は、標準入力の終わり・信号・読み手の切断が 0、設定が 2、本人・認証が 3、入力の超過と出力の停止が 5。

#### 既知の制限（2026-12-23）

組み込みの `/code-review` の指摘のうち、製品を変えずに残したもの。

- **要求の ID の使い回し**: 要求を取り消した直後に、同じ接続で同じ ID の別の要求を送ると、新しい要求の応答として別の要求の結果が返りうる。サーバーは検知しない。同じ接続で ID を使い回さないこと（MCP 2025-11-25 の MUST NOT）。
- **起動の途中の標準入力の終わり**: 上の「標準入力の終わりが 0」は、起動が済んだ後の決まり。起動時の `/me` を待つ間は標準入力を読まないので、標準入力だけが閉じても気づかない。`/me` の期限の最長 5 秒まで残り、届かないまま期限が来れば終了 4（`UNAVAILABLE`）になる。先に読むと、届いていた要求を失いうるので変えない。信号（SIGINT・SIGTERM）なら、この間でもすぐ終了 0 になる。
- **作業ディレクトリが消えている**: `--project-dir` を付けずに、消えた作業ディレクトリから起動すると、`CONFIG` ではなく `INTERNAL`（終了 5）になりうる。`--project-dir` に絶対パスを渡す登録では起きない。

### 入力の境界

- [constants.ts](../../../../../memory-service/src/core/constants.ts)・[validate.ts](../../../../../memory-service/src/core/validate.ts) に合わせる。文字数は Unicode コードポイント、メタデータは JSON 化した UTF-8 バイトで測る。
- `find` は `MEMORY_SCENES`（`design, build, test, review, release, investigate, operate`）のうち重複なく 1 つ以上。`query` 1〜20,000 文字、`extra` 0〜50、既定 10。場面を選ばない発言は `find` に `none` を混ぜず、別の操作 `none`（上の表）を使う。`none` は API に送らない。
- `save` は利用者が保存を意図した `knowledge/work` のみ。本文 1〜10,000 文字、見出しは前後空白除去後 1〜80 文字で改行不可。`scenes` は空配列も許し、サーバーの警告を返す。`decision` は既存の人による `/isac-decide` に限定。
- `save` の `category` と `tags` は必須（2026-12-14 確定。CLAUDE.md の「保存には category と tags を必ず付ける」に合わせる）。分類は呼び出し元の AI が決め、Runtime は検証だけをする。Runtime に分類の推定（本文の語から選ぶなど）を入れない。`category` は `MEMORY_CATEGORIES` の 1 つ。`tags` は 1〜10 個で、各タグは前後の空白（サービスの `pyStrip` と同じ文字の集合）を除いて 1〜50 文字、検索用に正規化（NFKC・小文字）した後も 50 文字以下（サービスの `tagsTooLong`）。空白除去後に空になるタグと、空白除去後に重なるタグは送信前に拒否する（サービスは黙って落とし、全部落ちると本文から自動で拾うため）。送るのは空白を除いた値。
- 場面・分類・各種上限の正は [constants.ts](../../../../../memory-service/src/core/constants.ts)。クライアント側の定義と [要求の JSON Schema](request.schema.json) が constants.ts と食い違ったら落ちるテストを置く。
- 新しい経路は検索語、保存本文・見出しを [sensitive-filter.sh](../../../../../.claude/hooks/sensitive-filter.sh) と同等に処理。フィルターの失敗（非 0 終了・時間切れ）・不正 JSON・`filtered` が文字列でない・`masking_error` が無いか真偽値でない・`masking_error:true`・空でない入力が空（空白だけを含む）に変換された、のどれも `FILTER_FAILED` で送信前に失敗（2026-12-14 確定。マスクできたか分からない値を送らない）。変換後にも長さを検査し、超えたら `INVALID_INPUT`。将来の新経路のために既存 Hook の振る舞いは変えない。
- 検出パターンの定義は [sensitive-patterns.json](../../../../../.claude/hooks/sensitive-patterns.json) の 1 か所で、`sensitive-filter.sh` と TypeScript のマスク（[mask.ts](../../../../../packages/runtime/src/mask.ts)。配布版 v1 と MCP が使う）が同じファイルを読む。定義が読めない・形が不正なときも `FILTER_FAILED`（sh は標準出力なし・終了 3）。
- TypeScript のマスクは、置き換えの後に検出対象の一部が残る場合と、残りを調べ切れない場合も `FILTER_FAILED` にする（2026-12-17 確定）。長さ 0 の一致を返す定義も `FILTER_FAILED`。単発の CLI は sh を使うので、この検査は無い（MCP との差 D3）。
- `turn` は端末で発行した 8 桁の小文字 16 進。数値の推測だけで操作を許可せず、呼び出し元のセッション・プロジェクト・接続先と照合。単発 CLI では省略する。Phase 3 以降も対応するセッションなしの指定は拒否する。
- `report`・`none` はターン付きの操作で、Phase 3 で `isac memory --json --session <参照>` から使えるようにする。Phase 3 では、`--session` の無い呼び出しは入力の正しさに関わらず `UNSUPPORTED`（終了 2）。Phase 1 の実装（PR #197）は `report` を `UNSUPPORTED`、`none` を知らない操作として `INVALID_INPUT`（どちらも終了 2・送信なし）で断る。この違いは Phase 3 で `UNSUPPORTED` にそろえる。ターン付きの操作の例は [operations-turn.json](../examples/operations-turn.json) に置く（[operations.json](../examples/operations.json) は単発の操作の例で、Phase 1 の契約テストが全件を読む）。

## 失敗の契約

```json
{"v":1,"ok":false,"error":{"code":"DENIED","message":"この操作は許可されていません","retryable":false}}
```

| CLI 終了 | code | 条件と扱い |
|---|---|---|
| 0 | 成功 | 該当 0 件も正常 |
| 2 | `INVALID_INPUT / CONFIG / UNSUPPORTED` | 形式・422 / 設定不備 / 未提供機能。入力や環境の修正が必要 |
| 3 | `AUTH / DENIED / NOT_FOUND` | 401 / 403 または範囲外 / 404。本文を含めない |
| 4 | `UNAVAILABLE / RATE_LIMITED` | 読み取りの通信障害・5xx / 429。`retryable:true`。自動再試行はしない |
| 5 | `CONFLICT / FILTER_FAILED / INVALID_RESPONSE / WRITE_UNKNOWN / INTERNAL` | 409・状態競合 / マスク不能 / 不正応答 / 保存結果不明 / その他の失敗 |

上記以外の 400 系は `INVALID_INPUT`。終了 4 以外は `retryable:false`。特に `save` の送信後にタイムアウト・5xx・応答破損なら `WRITE_UNKNOWN` を優先し、検索で保存の有無を確認するまで再送しない。`key` は同じ有効記憶を改訂する仕組みで、再送を無害にする保証はない。旧 Hook の終了コードや `isac-memory-report` の表示は Adapter が維持する。

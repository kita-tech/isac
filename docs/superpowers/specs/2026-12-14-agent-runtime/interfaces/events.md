# IF-02　Adapter、イベント、ターンの管理

[目次](../README.md) · [Phase 3](../03-runtime.md) · [IF-01](operations.md) · [試験用のイベント列](../examples/turns.json)

Claude での処理の配置と、同じイベントに複数の登録がある場合の役割分担は [Hook の移行設計](../03-hook-typescript.md) に従う。Claude のフックの入口（配布した版の `hook.mjs claude <event>`）はホスト専用で、公開操作ではない（`isac` コマンドの振り分けからは呼べず、許可の一覧・AI への案内に載せない）。以下の Effect はイベント全体の結果を表す。移行中に入口が複数あっても、各副作用を実行する担当は一つに限る。

## ホストの機能と入力

Adapter は登録時の機能とイベント時点の利用可否を合わせて、呼び出しごとに context へ渡す。未確認の項目は false。ホストが実際に提供できる情報だけを渡し、利用者の発言で機能をオンにできないようにする。

```ts
type Capabilities = {
  sessionStart: boolean
  userMessage: boolean
  toolEvents: boolean
  transcript: boolean
  turnEnd: boolean
  turnCommands: boolean
  blockCompletion: boolean
  contextInjection: boolean
}

type EventBody =
  | { kind: "session_started", reason: "startup" | "clear" | "compact" | "resume" }
  | { kind: "user_message", text: string, origin: "human" | "notification", statusRequested?: true }
  | { kind: "file_changed", tool: "Edit" | "Write", path: string }
  | { kind: "turn_ended", stopHookActive: boolean }
  | { kind: "context_compacting" }
  | { kind: "session_ended" }

type EventV1 = {
  v: 1
  agent: string
  sessionId: string
  projectId: string
  occurredAt: string
  eventId?: string
  transcriptRef?: string
  body: EventBody
}

// ContextItem は表示を許した本文、Todo は本人の関連項目。
type Guidance =
  | { mode: "index", sessionRef: string, turn: string, todos: Todo[], reviewCount: number | null }
  | { mode: "todos", todos: Todo[] }
  | { mode: "summary", memories: ContextItem[], todos: Todo[] }

type Effect = {
  guidance?: Guidance
  block?: { turn: string, reason: "find" | "report" }
  enqueue: ("usage" | "summary" | "backup")[]
}
```

- 内部入口は `handle(context, event) → Promise<Effect>`。CLI の公開操作からは呼べない。`occurredAt` は UTC の ISO 8601。`sessionId` はホストの識別子、`projectId` は解決済み。`transcriptRef` は検証済みの会話ログ参照で、要約ワーカーだけに渡す。ログ本文やプロンプトを永続イベント列にしない。
- ホストが安定した `eventId` を提供できればセッション内で同一イベントの副作用を再実行しない。ID がなければ本文のハッシュで異なる発言を統合しない。Stop の再入は下表で制限する。未知の版・種別・不正な ID は記憶処理をスキップしてホストを続行する。
- `guidance` はホストが案内に変換する。未指定なら記憶の案内なし。接続表示や更新通知は Adapter が扱う。`block` を返せるのは対応するホストだけ。Claude Adapter は `{"decision":"block","reason":"…"}` に変換し具体的なコマンドを載せる。`enqueue` はアダプターがバックグラウンド起動し、標準入出力を切り離す。Hook 全体は 5 秒以内、ホストの上限が短ければそちらを優先する。

| 対応段階 | 要件 | 動作 |
|---|---|---|
| 単発 | CLI または MCP のみ | 明示した find/read/save。自動報告・要約なし |
| 自動案内 | 有効な sessionId、userMessage、contextInjection | summary で要約を提示。自動報告の前提がなければ印を作らない |
| ターン付き | 自動案内に加え turnEnd、印の受け渡し、実行確認済みの turnCommands | index で案内。blockCompletion が false なら不足時も止めない |
| 追加機能 | toolEvents または transcript | 編集記録と要約を個別に許可。両方なくても記憶操作は可能 |

Claude Adapter は [試行条件](../03-hook-typescript.md#ターン付きの案内を出す条件提案) と現在の権限モードを UserPromptSubmit と Stop の両方で照合し、`turnCommands` を再計算する。コマンドの書き方とモード名は Adapter が管理し、共通 Runtime は可否だけを受け取る。印には案内時の組を再照合するための識別子を紐付ける。別の確認済みモードに切り替わった場合も、元の印への block は行わない。

[非常停止](../03-hook-typescript.md#固定済みの-v1-を非常停止する提案) はこの判定に先立つ。停止時は `handle` に渡さず、summary への切替・確定・送信も行わない。

### イベント変換の例

Claude の UserPromptSubmit で通常の発言が届いた例。エージェント名は Adapter が、プロジェクト ID は設定解決処理が入れる。

```json
{"v":1,"agent":"claude-code","sessionId":"s1","projectId":"demo","occurredAt":"2026-12-14T00:00:00Z","body":{"kind":"user_message","text":"設定の優先順を見直したい","origin":"human"}}
```

この発言の印を `abcd1234` とする。find 済み、未報告、停止可能なホストで初めて Stop が届いたとき、報告処理が返す内容は次の形になる。

```json
{"block":{"turn":"abcd1234","reason":"report"},"enqueue":[]}
```

## 状態の所有者

`$ISAC_GLOBAL_DIR/state/runtime/v1/` 配下に新しい状態を置く。旧 `memory-report/`・`memory-seen/`・`context-injected/` は旧処理だけが更新する。[経路の記録](../03-hook-typescript.md#5-配布版の固定切り戻し) は本人照合の前に選べる。照合後のセッション参照 `sessionRef` は、正規化済みの接続先、認証主体、projectId、agent、sessionId の順の文字列配列を `JSON.stringify` し、UTF-8 の SHA-256 を小文字 16 進で表す。認証主体は `user:<user_id>` または `anonymous`。認証時は `/me` で本人を確認し、送信時にも照合する。本人不明なら保留。認証なしはその接続先専用の匿名区分。生の API キーは保存しない。

- HTTP の `session_id` は既存 Claude では元の ID を維持し、他ホストは `agent-` と上記ハッシュを連結する（最大 128 文字）。検索・報告・暫定要約は必ず同じ値。セッション参照や印を認可に使わない。
- セッションごとに `latest, seen, injected, turns` を保存。turn は小文字 16 進 8 桁をランダム生成し、同じ接続先・本人の手元に残る印と衝突したら取り直す。利用報告の重複判定には session_id も入るが、[全文の読み取り記録](../../../../../memory-service/src/routes/usage.ts) は user_id・turn・memory_id だけで照合する。別の端末との衝突までは防げない。印の予約は、持ち主のセッションに印が確かに無いときだけ掃除で外す。持ち主のセッションに隔離したファイルが残る間は、同じ参照で作り直した後も、その持ち主の予約を外さない（隔離前の印を別のセッションが再び使わないため。作り直した後に発行した印の予約も外れない。扱いは 3F で見直す）。各 turn が持つのは作成日時、選択場面、候補 ID と一致場面、検索実施の有無、報告、停止済みフラグ、確定状態、送信状態。検索語と本文を残さない。
- 新経路での Claude の案内にはセッション参照と印を渡す。専用の `isac memory --json --session <参照> --agent claude-code` がセッションを解決し、IF-01 の `input.turn` と照合する。`--session` は Phase 3 の追加。旧 `isac-memory-report --turn` は旧状態だけを読む。両方を同じ発言に案内しない。
- 所有者だけが読めるディレクトリ・ファイルにする。セッション単位で排他し、同じディレクトリの一時ファイルから置換。一時ファイルには最後まで書いて（短い書き込みは続きを書き足す）から置換する。書き切れなければ置換せず、一時ファイルを消して `INTERNAL` とし、前の状態を残す（異常終了の模擬では一時ファイルを残す）。印の発行で書き切れなければ印を案内しない。塩・排他の判定のキャッシュも同じ書き方にする。通信中はロックを放し、戻ったら確定状態を読み直して差分だけをマージする。タイムアウト・破損・書き込み失敗時は止めない。状態を永続化できなければ報告を強制しない。

### 排他と異常終了からの復旧

- 3B では [Node の `node:sqlite`](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html) を排他にだけ使う。各プロセスが同一のローカルファイル `state/runtime/v1/locks/<sessionRef>.sqlite` を開き、[`BEGIN IMMEDIATE`](https://www.sqlite.org/lang_transaction.html#deferred_immediate_and_exclusive_transactions) に成功してからセッションを読み直す。find・read・report・none・Stop・確定・巡回・掃除に同じ排他を使う。経路の照合も更新する場合は、経路の索引に対応する別のロックを先に取り、常に経路 → セッションの順とする。複数セッションを同時にロックしない。
- 更新対象は引き続き JSON。印の確定と送信待ちは一つのファイルにまとめ、置換の前後で異常終了しても旧状態か新状態を読み直せるようにする。SQLite のロールバックで JSON は戻らない。通信・状態表示・子処理の起動前に `finally` で取得済みのロックを逆順に解放する（取得成功時の `ROLLBACK` と接続の close）。失敗した取得でも接続は閉じる。
- [OS のファイルロック](https://sqlite.org/atomiccommit.html) が有効なローカル領域で使う。保持プロセスが異常終了しても、次の処理が同じファイルで取得を試みる。ファイルが残ること自体は正常。ファイルの時刻・PID による横取り、削除・置換を禁止し、8 日の状態掃除でもロック用ファイルは残す。ロック用ファイルは無いときだけ `"wx"`（0600）で作り、既にあれば開かずにそのまま SQLite に渡す。同じプロセスで同じファイルの別の記述子を閉じると、SQLite が持つ POSIX の鍵も外れるため（[SQLite の説明 §2.2](https://www.sqlite.org/howtocorrupt.html)）。ロック機能を使えない構成では v1 を有効にしない。
- `SQLITE_BUSY` だけを短い間隔で待ち直す。両方のロックが要る場合にセッション側の取得が競合したら、先に取った経路のロックも解放してからやり直す。1 回の操作のロック待ちの合計は 2 秒と呼び出しの残り時間の短い方まで。待った後に鍵を取れても、状態を変える前に全体の期限を見直し、過ぎていれば時間切れとする。待たずに取れる鍵は、期限の後でも 1 回だけ試せる。Hook では、待って取れた直後に期限を過ぎていれば、印を出さず、Stop の対象にせず、案内も返さない（summary も注入しない）。巡回は 1 セッションの競合で他のセッションの処理を妨げないようにする。時間切れは CLI で [CONFLICT と LOCK_TIMEOUT](operations.md#報告要否の読み方)、Hook は停止せず終了 0、巡回は該当分を保留する。破損・読み書きの失敗を競合と混同しない。ロックを取れないときも排他なしで更新しない。
- 失敗ごとに診断へ操作名、取得段階（通信前・再取得・Stop・巡回など）、理由、件数 1 だけを出す。最後に 1 回記録し、待機中の試行を重複計上しない。印、本人、パス、検索語を残さない。ログが書けない場合も処理結果を変えない。

### Stop が対象にできる印

本人不明でも旧主体の状態を参照せずに停止を抑止できるよう、経路ごとに現在の発言を識別する値を持つ。人の発言・startup・clear のたびに本人照合より先に新しい値に替え、案内する印にもその値を保存する。compact / resume と背景通知では替えない。表示用の世代や非常停止の世代とは別に扱う。

Stop はその時点の経路・本人を照合し、値が一致する `latest` だけを扱う。不一致・確認不能なら停止も確定もせず、古い未確定分は遅延報告と巡回の対象に残す。印の発行前に経路側の更新に失敗した場合も、新しい印は出さない。経路とセッションの両方に一切書けず、次の Stop までに復旧した場合は、以前の値だけでは発言の入れ替わりを検出できない。3B ではこの障害を印だけの保存失敗と分けて再現し、結果を記録する。

**発言の区切りは 2 段で行う**（人の発言・startup・clear。2026-12-15、Astra レビュー #207）。セッションの鍵だけが混んでいても、前の印で Stop が止まらないようにするため。

1. 経路の鍵だけを取り、経路の発言を新しい値に替えて Stop の対象（`stopTurn`）を外す。経路に書けなければ、そのときの経路の値を目印に残す。経路の鍵を取れなければ区切りなし。
2. 経路 → セッションの順に鍵を取り、経路がまだ 1 段目の値のとき（同じ発言のとき）だけ、セッション側で直前の印を確定・切り離す。経路に書けなかった場合も、ここでセッション側を切り離す。

- 2 段目までに後の発言が割り込んだら、前の処理は後の印を外さず、案内も通信もしない。startup / clear で割り込みを見つけたときは、表示の集合（`seen`・`injected`・表示用の世代）だけを空にする。後の発言の印に足した表示の履歴も消えるので、同じ見出しが重ねて出ることがある（止まりはしない）。
- 2 段目が時間切れなら、前の印は `latest`・open のまま残る。経路の `stopTurn` は外れているので Stop はその印で止まらず、確定は次の区切りか 24 時間の巡回まで遅れる（報告は失われない）。この発言では印を出さない。
- 2 段目でセッションの読み取りが例外になったときも、index は印を出さず `/context` を送らない。
- **既知の限界**　次の場合は、経路とセッションの両方に書けない場合（[3B の結果](../verification-p03.md#3b-の結果2026-12-15) の both-unwritable）と同じく、復旧後の Stop が前の印で止まりうる。
  - 1 段目で経路に書けず（前の印が経路の `stopTurn` に残る）、2 段目でもセッションの鍵が混む（both-unwritable の仲間）。
  - 経路への書き込みだけが一時的に失敗している間は、1 段目の目印が前の発言の値になる。そのため、割り込んだ後の発言と前の発言の 2 段目が、どちらも同じ発言と判定されうる。経路に書けない間は印を発行できないので Stop の対象にはならず、経路が途中で書けるように戻った場合だけ起きる狭い条件。
  - 失敗で免除された印の Stop（下の遷移表）でセッションに書けないと、何もせずに戻って `latest` が残る。その後に受理済みの find の成功でその印が開き直されると、過去の印で block されうる。
  - 根拠: どれも独立したレビューでコードを読んで確かめた（試験なし） ⚠️未検証。

### 状態を更新するときの順序

1. 問い合わせ前に経路・主体・印を検査。通信後に同じセッションの排他を取り直す。確定済みや別の主体になっていたら、取得した本文や候補を返さない。二つの find が並行したときは先に保存した側の既出と候補を読み直す。取り直しでは、問い合わせ前と同じ発行の印か（発行時刻と発言）も確かめる（[IF-01](operations.md) の「通信後の取り直しの規則」）。
2. 端末での確定と送信待ちへの登録を一つの更新にする。確定内容を保存できてから送信役を起こす。起動に失敗しても次の巡回で確定内容を取り出せること。送信禁止の印は確定だけを行う。
3. 印と候補を保存してから案内・見出しを出す。見出しの出力に成功してから `seen` に足す。出力途中で落ちても未表示の見出しを永久に除外しない。並行表示による重複は許し、候補の重複と消失は防ぐ。
4. Stop は最新の印だけを見る。停止済みを保存できた一回だけ block を返す。人の発言だと判別したらマスクや通信の前に直前の停止対象を外し、新しい印を保存できたときだけその印を対象にする。書き込み障害などで最新の印だと確認できない場合は停止を抑止する。失敗した CLI は [IF-01](operations.md) のエラー、Hook は印の案内・停止なしで終了 0。発行時の書き込み失敗に限り、下記の条件で本人の todo を表示できる。

## 遷移表

| きっかけ | 更新と出力 |
|---|---|
| `session_started` | startup / clear は直前の報告があれば通常どおり確定し、未報告なら開いたまま `latest` だけ外す。次の発言まで Stop は止めない。compact / resume は `latest` と停止済みフラグを保持し、Stop の規則を継続する。resume 以外で `seen` と `injected` をリセット。全理由で未送信分を保持し、要約は起動しない |
| `user_message` | index / summary のどちらでも背景通知は最新の印を変えず、通信・案内なしで終了する。人の発言なら直前の報告があれば確定し、未報告なら開いたまま latest だけ外す。空の発言はここで終える。以降は[発言時の案内](#発言時の案内)に従う |
| `find` 成功 | `scene` → `extra` の順で重複を除く。既出の見出しは非表示だが一致情報には加える。未表示分は見出し行ごとに UTF-8 合計 24,000 バイトまで。あふれた ID は次回へ残す。候補がある印で検索が成功したら、追加 0 件でも旧報告を外して `report_required:true` を返す。通信失敗時も既に提示した ID の報告は残す |
| `find` が空 | この印に候補がなければ空報告を記録し `report_required:false`。過去の検索で候補があれば上の成功規則に従う。IF-01 の `none` 操作（旧 `--scene none` 相当）は候補がある場合に報告も含めて状態を保ち、今回空報告を記録したかを `recorded`、報告がまだ必要かを `report_required` で返す |
| `find` の排他が時間切れ | 通信前も再取得時も状態を変えず `CONFLICT` と `reason:"LOCK_TIMEOUT"`。免除を書かず、報告要否も返さない。Stop 自身がロックを取れなければ終了 0。取得できた Stop はその時点の最新の印を通常どおり検査する |
| `find` 失敗 | 通信障害やマスク失敗は空の成功と区別する。初回で候補も報告もなければ検査・送信を免除。以前の候補や有効な報告（空報告も含む）があれば維持し、[IF-01](operations.md#報告要否の読み方) の条件で残っている報告の要否を返す。免除の後に始めた操作は通信前に `CONFLICT`。既に受理した同じ印の並行 find が成功したら、同じ発行で未確定なら免除を置き換えて候補を残す（[IF-01](operations.md) の「通信後の取り直しの規則」）。後の発言・clear・Stop の後に開き直った印は `latest` に戻さず、Stop の対象にしない。報告は元の印で受け、24 時間を超えた巡回で確定する（報告がなければ interrupted、空の成功なら空報告として reported） |
| `report` | 検索後かつ未確定の印にのみ記録。確定前は再提出可。新しい発言が来ていても元の印で受ける |
| `turn_ended`、報告あり | 一度停止済みなら forced、それ以外は reported。確定して latest がこの印なら外し、送信を予約 |
| 同、報告なし | 停止対応かつ `turnCommands:true` で未停止なら停止済みを永続化して一度だけ block。検索前は find、検索後は report を案内。再入、停止非対応、または `turnCommands:false` なら missing で確定し latest を外す。失敗で免除された印が latest で、経路の印と一致するときは、確定・block・送信予約をせずに latest だけを外して保存する（受理済みの find が後で成功して開き直しても、終わった発言の印で止めないため）。その印へ遅れて届いた報告は、24 時間を超えた巡回で reported として送る（送信は遅れる）。確定済み・印なしは何もしない |
| 前の発言が未確定のまま 24 時間超 | 次の送信処理でロック下に再確認。報告があれば通常の確定、なければ interrupted。後から届いた報告で確定状態を上書きしない |
| `file_changed` | 自動要約が無効で、編集の適用が確認されたファイルだけ、既存の除外・マスクを通して work に記録 |
| `turn_ended / context_compacting / session_ended` | Phase 3 は要約用の既存登録だけが起動を判断し、報告の `enqueue` に summary を含めない。Phase 5 で [IF-03](summary.md) の条件を使う。`stopHookActive` は要約の抑制に利用。報告で既に止めたかは印の状態から判断する |

検索のない発言を明示する場合は、Phase 3 で足すターン付きの操作 `{"v":1,"op":"none","input":{"turn":"<印>"}}` を `isac memory --json --session <参照>` に渡す（[IF-01](operations.md) の `none`。操作は標準入力の JSON で指定し、位置引数の操作名は使わない。`--session` の無い呼び出しでは `UNSUPPORTED`）。ローカルの状態だけを変え、HTTP や公開 MCP には追加しない。案内には呼び方を明記する。

### 発言時の案内

1. **状態の区切り**　人の発言と startup / clear では、以前の印で新たに停止しない。未報告の印には明示した印で遅れて報告できる。遅延報告の再提出を許すため、対象から外れた未確定の印は遅延報告を受けた時点では確定せず、最後の更新（報告の提出を含む）から 24 時間を超えた後の巡回で確定・送信する。ちょうど 24 時間は未確定のまま。停止済みかどうかで forced / reported を分ける。`latest` に戻さない。通信中に後続の発言やリセットがあれば、古い結果で最新の印や表示用の集合を上書きしない（find の表示用の世代は[表示予算と報告の有無](#表示予算と報告の有無)、区切りの割り込みは[Stop が対象にできる印](#stop-が対象にできる印)）。
2. **状態表示**　Claude Adapter は人の `isac status` を検出して `statusRequested:true` を渡す。直前の停止対象を外した後、`handle` は排他を解いて Adapter が渡した `context.showStatus()` を残り時間内で 1 回だけ呼び、完了を待つ。引数はなく、Adapter が固定の `status` を実行し、認証失敗がなければ成功時の出力を案内より先に表示する。index はこれだけで終了し、`/context`・印・停止なし。summary は起動先がなくても通常のマスクと注入を続ける。401 / 403 または全体の期限切れでは両方式とも出力を捨て、以後の通信を見送る。[起動元と期限](../03-hook-typescript.md#状態表示の呼び出し) は Adapter が管理する。
3. **検索の準備**　通常の index は `record_access:false` の POST。案内する印とセッション参照は保存成功後に渡す。summary は関連記憶と本人の todo を表示し、印を作らない。下表は記憶の案内に適用する。状態表示の CLI に発言や検索語を渡さない。
4. **要確認**　正常な `/context` の `global_knowledge, team_knowledge, project_decisions, project_recent` にある `review_flag:"needs_review"` の ID を重複なく数える。index の `reviewCount` は確認して該当なしなら 0、時間切れで確認できなければ null。正なら「関連する記憶に要確認が N 件あります」と知らせる。件数だけでは本文・見出しを見せたことにせず、`seen, injected, matched` に足さない。summary は表示した項目に要確認を付ける。`my_todos` は両方式とも該当する行に表示し、記憶の件数には含めない。

| 条件 | index | summary |
|---|---|---|
| マスク失敗、接続不能、全体の期限切れ | 印も案内もなし | 注入なし |
| 本人不明、`/me` または `/context` の 401 / 403 | 印・案内・停止なし | 注入なし。互換 GET も試さない |
| `/context` の POST が 405 | GET も新しい印もなし。停止しない | マスク済みの同じ検索語で [URL 上限](../03-hook-typescript.md#機密情報のマスクを-typescript-に移す)（2,048 バイト）以内なら 1 回だけ GET。成功時だけ注入 |
| `/context` だけ時間切れ | 期限内に到達と本人を確認できれば印を案内。todo・要確認の表示なし（`reviewCount:null`） | 注入なし |
| index の印の保存だけ失敗 | 検証済みの当該応答に本人の todo があれば `mode:"todos"` でその行だけを表示。空なら案内なし | 該当なし |

- 本人の判定は [詳細設計 §4](../03-hook-typescript.md#4-発言ごとの通信と時間制限) に従う。401 / 403 は本人情報のキャッシュを捨て、未送信分を保留。匿名への切替や別の鍵での再試行はしない。405 は POST 非対応と扱い、接続失敗のキャッシュに入れない。
- summary も、返す前に照合値（本人・所属・設定）を取り直して比べる（通常の POST でも、405 の後の互換 GET でも。2026-12-15、Astra レビュー #207）。さらに、区切りを経路に記録できていること、返す前の排他の中で経路の発言が同じであることを確かめる。照合値が合わない・不明、または今の発言だと確かめられないときは、案内も `injected` の更新もしない。照合値の取り直しは 3C で有効なキャッシュを使ってよく、毎回の追加 HTTP を前提にしない。
- summary の履歴の記録の結果は 4 つに分ける。recorded（足せた・足すものがない）と unsaved（照合と発言は確かめられたが、履歴だけを保存できない）は案内する。stale（発言が替わった・経路がない）と unverified（鍵を取れない・経路を読めない）は案内しない。経路の鍵を取れない・経路に書けないときも summary は注入しない（今の発言だと確かめられないため。そのぶん summary の可用性は下がる）。
- `mode:"todos"` は前の停止対象がないと確認でき、本人・対象・応答が有効な場合に限る。追加通信・古い値の再利用・検索や報告の指示・新しい印の保存・停止は行わない。表示履歴を保存できず次回同じ todo が出ることは許容する。

### 利用報告の規則

- 見出しを見せた ID は `seen`、本文を注入した ID と確定した use/skip は `injected` に保持。現行の `exclude_ids` は最大 500 件。両集合を混同しない。
- この印の候補を use / skip / unread のどれか 1 つで覆う。`unread:"rest"` は残り全部。過去の発言で提示済みの ID は use / skip にも使える。未知 ID、区分の重複、未分類は状態を変えず拒否する。
- `matched` は選択場面との積集合。場面のない項目は `["none"]`、場面外の候補は `["extra"]`。同じ ID を再検索したら和集合を取り、通常の場面に一致したら extra を除く。

### 表示予算と報告の有無

[既存の見出し行](../../../../../bin/isac-memory-report) と同じ数え方を使う。見出し中の連続する CR・LF を空白一つにし、`- <見出し> (id: <ID>)` に `needs_review` のときだけ ` ⚠️要確認` を付け、末尾 LF を含む UTF-8 バイト数を足す。JSON のエスケープは数えない。ちょうど 24,000 は含める。最初の超過以降は新規分をすべて次回に回す。既出分は引き続き候補に含める。

通信後に排他を取り直し、最新の `seen` と重複除去後の全一致 ID の積集合の大きさを `seen_count` にする。今回の出力完了を反映する前に数える。既出分は予算を使わず `matched` に残す。未表示の新規分は `matched` にも `seen` にも入れない。

| 成功した find の後 | 今回返す見出し | seen_count | report_required | truncated |
|---|---|---|---|---|
| 初回で一致なし | なし | 0 | false | false |
| 同じ印の初回が空、再検索で新規 1 件 | 1 件 | 0 | true（空報告を外す） | false |
| 一致した 2 件とも既出 | なし | 2 | true | false |
| 前の find に候補あり、今回は一致なし | なし | 0 | true | false |
| 新規 2 件のうち 1 件が予算超過、その後に既出 1 件 | 1 件 | 1 | true | true |

`seen` の更新は、標準出力への書き込みを担当する CLI から Runtime に完了を通知する。`execute` の返却時点で出力成功とみなさない。通知が遅れて compact / clear 済みの集合を復元しないよう、表示時の世代が一致するときだけ反映する。find の表示時の世代は、開始時（通信の前の照合）に取った値とする。通信中に clear・compact をまたいだ結果は、見出しを返しても `seen` に足さない（次の find で同じ見出しがまた出る）。compact の後に新しく始めた find の結果と、resume だけの場合は足す。印には発行時の表示用の世代を残す。古い印への遅延報告の受理（下の `injected`）は、この find の世代とは別に扱う。確定時の use / skip は世代が一致する場合だけ `injected` に加える。resume だけなら追加し、compact / startup / clear をまたいだら追加しない。報告自体はどの場合も元の印に残す。

## HTTP への変換

[現行送信処理](../../../../../.claude/hooks/memory-report-send.sh) と [受信処理](../../../../../memory-service/src/routes/usage.ts) に対応。次はターン確定後の `POST /usage/report` の例。

```json
{"turns":[{"turn":"abcd1234","session_id":"s1","project_id":"demo","shown_at":"2026-12-14T00:00:00Z","status":"reported","scenes":["design"],"matched":[{"memory_id":"m1","scenes":["design"]},{"memory_id":"m2","scenes":["extra"]}],"items":[{"memory_id":"m1","outcome":"used"}]}]}
```

[複数の印を一緒に送る例](../examples/turns.json) の `usage-batch` は、同じ接続先・本人の次の 4 発言を 1 要求にする。`missing` と `interrupted` でも実際の候補と場面は保ち、use / skip を推定しない。受信側が場面別に集計するのは `reported` と `forced` のみ。

| status | 確定の理由 | scenes・matched | items |
|---|---|---|---|
| reported | 停止前に報告あり | 検索した場面と候補 | 報告の use / skip |
| forced | 一度停止した後に報告あり | 同上 | 同上 |
| missing | 報告なしで Stop が再入、または停止不可 | 検索前なら両方 `[]`。検索後なら保持 | `[]` |
| interrupted | 最終更新から 24 時間を超え、巡回時も報告なし | missing と同じ | `[]` |

- 送信時刻と区別し `shown_at` には案内時刻を使う。試験の日時は試験時計に置換する。新形式の `items` は use → used、skip → skipped の順に先頭 100 件。未読は matched に残す。`matched` は先頭 500 件。省略件数を診断に残す。両方空でも `matched:[]` を明示する。1 要求は最大 20 発言、サーバーの変換後上限 1,000,000 バイトに注意する。
- 同じ接続先・認証主体だけをまとめる。送信禁止設定 `ISAC_SKIP_USAGE_SEND=1` は発言作成時点でも記録し、他プロジェクトの送信処理からも外す。HTTP 200 でも `results` を session_id と turn で照合し、accepted は送付済み、rejected は再送対象外、欠落は保留。422 は 1 発言ずつ切り分け、単独でも 422 のものだけを除外する。
- 障害時は同じ確定内容のまま次回に再送する。利用者・session_id・turn が同じなら最初の受理が残るので、同じ印の分割送信や修正再送はしない。宛先・本人の不一致では送信を保留し、旧版相当の保管期間（最後の発言・操作による状態更新から 8 日以上）で破棄件数を記録して掃除する。再送・巡回・自動確定で保管期限を延ばさない。

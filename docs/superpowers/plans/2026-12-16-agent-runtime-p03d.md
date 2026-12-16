# Phase 3D 編集の記録・利用報告の送信・バックアップ 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 確定した利用報告を本物の送信役で送り、編集の記録を v1 の Hook で保存し、期限の来たバックアップを起動する。要約用の既存の登録と同時に動いても、各副作用を起こす担当を一つに保つ。

**Architecture:** 送信役は Hook とは別のプロセスで、Hook が標準入出力を切り離して起動する。`packages/runtime/src/turn/drain.ts` が巡回（24 時間の確定・8 日の破棄・予約の掃除）と送信の順序を、`packages/adapters/claude/src/drain.ts` が設定・本人・無効化の世代・通信を受け持つ。編集の記録（`packages/runtime/src/edit.ts` と Adapter）は印の状態を書かず、会話の起点を確かめるときだけ経路の鍵を取って読む。印には「案内を標準出力に書けた」ことを残し、それが無い印は送らない。

**Tech Stack:** TypeScript（strict）、esbuild 0.28.2、Node 24 以上の `node:test`・`node:sqlite`・`node:child_process`。依存は増やさない。

**計画の状態:** Astra のレビュー（PR #211、`50dca86`、2026-12-16。「計画の修正を依頼」）の 12 判断と A〜E、Codex の指摘 3 件（`4d54946`）を反映した版。Astra の再レビュー（`fc31649`）はマージを推奨し、PR #211 はマージ済み。再レビューの任意の改善 4 件は、この後の文書の修正で反映した。実装は別の PR で行う。指摘ごとの対応先は「[Astra レビューの指摘と対応先](#astra-レビュー50dca86の指摘と対応先)」と「[Codex の指摘](#codex-の指摘4d54946)」の表。

**Spec:** `docs/superpowers/specs/2026-12-14-agent-runtime/`
- [verification-p03.md「3D」と 3B・3C からの引き継ぎ](../specs/2026-12-14-agent-runtime/verification-p03.md#3d編集非同期処理再送)
- [03-runtime.md §2](../specs/2026-12-14-agent-runtime/03-runtime.md#2-小さく分けて進める順序)
- [03-hook-typescript.md](../specs/2026-12-14-agent-runtime/03-hook-typescript.md) §3（イベントの表・登録の重複を防ぐ）・§4（キャッシュ・時間と障害）・§5（切り戻しの 2〜4）・§9.6
- [interfaces/events.md](../specs/2026-12-14-agent-runtime/interfaces/events.md)（遷移表・利用報告の規則・HTTP への変換）

## 前提

- **基準:** `origin/main` の `8271d42`（#210 のマージ。Phase 3C を含む）。
- **今あるもの:** `buildUsageRequests`（本文の組み立て）、`sweep`（1 セッションの巡回の計算）、`pruneReservations`。`sweep` と `pruneReservations` を呼ぶ製品のコードはまだ無い。送信済みを表す状態も無く、再生の模型（`scenario-world.ts`）が覚えている。`HookIo.spawnBackground` は試験で記録するだけ。
- **計画の前に確かめた事実:**
  - ✅検証済: `Object.entries(matched)` は整数に見えるキーを先に並べる。`abcd1234, 12345678, 00000012, 2` の順に入れると `2, 12345678, abcd1234, 00000012` になる。記憶の ID は 16 進 8 桁なので、数字だけの ID は実際に起こる。
  - ✅検証済: 20 発言・matched 500・items 100・4 場面・8 桁の ID の本文は 777,651 バイト（Astra の追試の 777,591 とほぼ同じ）。1 発言だけなら、128 文字の ID と全 9 場面で matched 500・items 100（8 桁の ID）でも 123,381 バイト。
  - コードで確認: 本人のキャッシュと無効化の世代は（接続先・鍵の指紋・プロジェクト）の組ごと。通信失敗の記録は（接続先・鍵の指紋）ごと（`identity.ts` の `cacheFiles`）。
  - コードで確認: 無効にした本体は次の人の発言で消される（`sweepStaleBody`）。その後 `/me` に失敗すると、状態は `revoked` ではなく `absent` になる。
  - 公式文書で確認（[code.claude.com/docs/en/hooks](https://code.claude.com/docs/en/hooks#posttooluse)）: 同じイベントに合う Hook は並列に動く。失敗は別の `PostToolUseFailure`。Write の成功例の `tool_response` は `filePath` と `type` のあるオブジェクトで、`success` は無い（Astra の確認）。managed の一部では失敗時も PostToolUse が発火し、その応答は文字列（同）。対象の版の実機での Edit / Write の形は ⚠️未検証（3F）。
- **Astra の追試で確かめられた事実**（3C の部品で計画の条件を再現したもの。3D の実装の結果ではない）:
  - 同じ URL と鍵のプロジェクト A・B で A だけを無効にすると、A は `revoked`、B は `fresh`。この後の観測は次の 2 つ（順に行う）。
    - **無効化の後の強制照合:** A の `resolveIdentity(force:true)` に進むと `/me` が 1 回呼ばれ、A が `fresh` に戻る。
    - **再び無効化して掃除:** 戻った A をもう一度無効にして古い本体を掃除すると、A は `absent`、B は `fresh` のまま。
  - 印を発行して表示を確かめずに Stop → none → Stop と進めると、最初の Stop が find を促し、none を受理して `forced` / `queued` になる。
  - 閉じたパイプに `stdout.write` のコールバックだけで書くと、未処理の `error` イベントで終了 1。書く前に `error` のリスナーも置けば終了 0（Node 24.0.0・24.24.0・26.14.0）。
  - `peekSession` は、ファイル名と中の `sessionRef` が違っても、`updatedAt` が `"bad"` でも `ok` を返す。後者は期限切れにならず、本文も組み立てられる。`sweep().expired` は送信済み・送信禁止も含む全削除件数。
  - まとめた 777,591 バイトの要求は 422 で DB への保存 0。切り分けた 20 件はすべて受理され、同じ 1 件を送り直しても集計は変わらない。
  - `POST /store` に `tags:[]` を送ると、README はタグの自動推定、a.c は空のままの警告が出る。`["file-edit"]` なら警告なし。
  - `memory-backup.py` は、最後の写しから 86,399 秒なら Docker の呼び出し 0 回、86,400 秒なら `inspect` に進む。コンテナが止まっていてもログは書かれる。

## 範囲と範囲外

| 範囲（3D） | 範囲外（担当） |
|---|---|
| 送信役（巡回・予約の掃除・本人の再照合・送信・結果の反映）と起動 | `hook.mjs drain` の生成と配布、非常停止の確認、版ごとの drain、legacy と v1 の送信待ちの併存（3F） |
| 印の「案内を出せた」の記録と、送信の対象の判定 | 見せていない印での誤った停止への対処（3F で有効化する前に解決する） |
| PostToolUse（Edit / Write）の編集の記録 | 本物のマスク（3E。3D は試験用のマスク）、対象の版の実機での Edit / Write（3F） |
| PreCompact・SessionEnd が呼ばれても副作用 0 であること | 要約のワーカーの移植と起動の判断（Phase 5） |
| SessionStart からのバックアップと送信役の起動 | SessionStart の接続表示・更新通知・`/projects/suggest`（3F） |
| 送信・編集・要約・バックアップの再生の比較 | 古い状態ファイルの掃除、`isac status` への未送信・破棄の件数の表示（3F） |

製品への配布と、旧 Hook・Memory Service の変更は 3D に足さない。

**別件（この計画では扱わない）:** Memory Service 自体を Node 24.0.0 で動かすと、同じ 1 件の利用報告が HTTP 500・DB の保存 0 になる（`memory-service/src/db/sqlite.ts` の位置引数の渡し方。Astra の追試）。サービスの対応範囲の問題として別に扱う。3D では、**ホスト側**（Hook・送信役）の Node 24.0.0 の試験を維持し、サービス側は試験専用のコンテナを 24.24.0 に固定し、実測して記録する（Task 9）。500 を 422 と同じに切り分けない（Task 4）。

## 決めること（Astra の判断を反映した方針）

1. **案内を出せたことの記録**（3B の「発行を終えていない印」、3C の「表示を確認できない印」。判断: 修正）
   - `TurnRecord` に任意の項目 `shown?: true` を足す。**`shown` を付ける入口は、index の案内の標準出力が正常に完了した後の `afterWrite()` だけ**とする（ターン付き CLI の `afterWrite` と同じ形）。`shown` の無い印は送らない。発行の保存の途中で落ちた印、出力の直前に止めた印、書き込みに失敗した印のどれも `shown` が付かないので、2 つの引き継ぎを 1 つの項目で満たす。
   - `shown` は出力できたことだけを表し、Claude が実際に読んだことは保証しない。
   - ターン付きの find・report・none の成功では `shown` を付けない。見せていない印で Stop が止まると、その理由の文からも印を知れるため、操作は表示の証拠にならない。
   - 遅れた `afterWrite` と送信の結果の反映は、`sessionRef`・`turn`・`createdAt`・`utterance` が一致する同一の発行だけに適用する。
   - 巡回と Stop は今までどおり確定する（`send:"queued"`）。`shown` は送る直前に見る。確定の後に `shown` が付いても、確定の状態と `updatedAt` は変えず、次の回で送る。付かないまま 8 日たてば消す。
   - **過少に数えることを許す:** 出力の成功の後・記録の前に落ちた印と、記録の排他が時間切れになった印は、見せていても数えない。
   - 見せていない印で Stop が止まる問題そのものは、3F で有効にする前に解決する（§9.6）。
2. **送信の結果の状態**（判断: 承認）
   - `send` の値に `"sent"`・`"rejected"` を足す。`v` は 1 のままにする（v1 の状態はまだ配っておらず、古い読み手がいないため）。終端の状態は上書きせず、反映では `updatedAt` を変えない（保管期限を延ばさないため）。送った印は 8 日の破棄まで残す（遅れた操作に `CONFLICT` を返すため）。
3. **送ってよい本人と認証情報**（3C の引き継ぎ: 再照合・401 / 403 の直後。判断: 修正）
   - **起動元と送信対象を別々に判定する。** 起動元は、送信役を起こした Hook の今の設定（接続先・鍵の指紋・プロジェクト）。
   - **(a) 巡回だけの起動:** `/context`（互換 GET を含む）か状態表示で 401・403 を受けた Hook は、その回は巡回だけを頼む（`--sweep-only`）。子が起きる前に別の発言が成功しても、その子は HTTP 0 回。**無効化を記録できなければ、その呼び出しから送信役を起こさない。**
   - **(b) 起動元:** 通常の起動でも、`/me` の前に、起動元の現在のキャッシュが `fresh` か `expired` であることを求める（`revoked`・`invalid`・`absent` は HTTP 0 回）。`absent` も断るのは、無効にした本体が掃除されると `absent` に見えるため。
   - **(c) 対象ごと:** 今の接続先・今の鍵の指紋・**その印のプロジェクト**のキャッシュも `fresh` か `expired` であること。A から起動して B だけが無効なら、A は送り B は保留する。
   - **(d) 本人:** キャッシュに頼らず呼んだ `/me`（匿名なら `/health` の `auth_required:false`）の本人がセッションの `binding.principal` と、所属が印の `team` と同じ。`team:null` は「所属なし」として比べる（項目が無い 3B の形だけ `binding.teamId` を使う）。`binding.url` が今の接続先と同じ。
   - **(e) 解除しない:** 送信役が自分で無効を解除する経路を作らない。本人の確認は、読んだときの世代が今も同じときだけ始め、保存も同じ世代のときだけ通す（`ResolveOptions.expectGen`）。人の発言で照合に成功した後に再開する。
   - **(f) 回数:** 1 回の起動に本人の確認は最大 1 回。匿名の `/health` も同じ。
   - **(g) 各 POST の直前**（422 の個別送信も含む）に、設定、起動元と対象の無効化の世代、本人と所属、8 日の期限、残り時間を手元で照らす（HTTP 0 回）。対象を集めたときの判定だけで済ませない。無効化の後に同じ本人・所属で作り直されていても、世代が違えば古い確認を使わない。対象のキャッシュの本人・所属が `/me` と違う値に書き換わっていても保留する。起動元がずれたら打ち切り、対象だけがずれたらその印を要求から外す。**照らすのは、(i) の保留印をすべて取り終えた後**（取得は非同期で、後の分を待つ間に先の分が変わりうるため）。照合から HTTP の開始までに待ちを挟まない。`/me` の直前も同じ。
   - **(h) 401・403 の後**は、その回の残りを打ち切る。`/me` なら起動元を、POST なら起動元とその要求に含めたプロジェクトを無効にし、次の自動送信で使わせない。起動元に送る印が無くても、起動元は無効にする。起動元でも要求の対象でもないプロジェクトは変えない。1 つの無効化が `failed` でも、残りの無効化を続ける。
   - **(i) 送信中の保留印**（無効化に失敗した分も次の自動送信で使わせないため）: `/me` の前は起動元に、各 POST の前は起動元とその要求に含めるプロジェクトに、保留印を書く。**1 つでも取れなければ、取った自分の印を消し、その通信をしないで打ち切る**（残りは次の回）。
     - 置き場は `state/runtime/v1/drain-hold/<本体と同じ sha>.<印ごとの乱数>.json`。中身は、通信中の `{"v":1,"kind":"sending","until":<時刻>}` か、401・403 を受けた後の `{"v":1,"kind":"failed"}`。`until` は、その送信役の全体の期限（60 秒）を状態の時計に直した値に 5 秒を足したもの。印は書き換えず、`failed` は別の名前で新しく作る。
     - **止める条件は、印があることだけ。** 本体の版・世代・`until` が過ぎたかは見ない。通信中に Hook が `/me` で本体を書き直しても、印は効いたまま残る。印があるプロジェクト（読めない・壊れた印を含む）は、起動元にも対象にも使わない。
     - 応答が 401・403（`resolveIdentity` の `revoke-failed` を含む）なら、`failed` の印を書いてから自分の `sending` を消し、その後に無効化を試す。`failed` を書けなければ `sending` を残す。ほかの結果（成功・422・5xx・時間切れ・接続の失敗）なら自分の印だけを消す。
     - **解くのは、失敗が確定した後に始めた、人の発言の側の照合の成功だけ。** Hook とその発言のターン付き CLI の `resolveIdentity` は、`/me`（匿名なら `/health`）を送る**前に**解いてよい印の名前を控え、成功して本体が `saved` か `same` になった後に、控えた名前だけを消す。解いてよいのは、`failed` と、`until` を過ぎた `sending`（途中で落ちた・`failed` を書けなかった分。いつ失敗したか分からないので、通信が続きえない時刻まで待つ）。照合の途中に増えた印は控えに無いので残る。新しいキャッシュで `/me` を省いた発言と、送信役の照合（`expectGen` あり）では解かない。
     - 印は送信役だけが見て、Hook の通信は止めない。
   - 別のプロジェクトの正常な独立した起動までは止めない。A の無効化は、B から起きた送信役が B の分を送ることを妨げない。
   - 鍵の指紋が発行時と違うことは許す（同じ本人・所属で鍵を替えた人の分を送れるようにするため）。起点の一致は求めない（同じ本人の別プロジェクトの分も送る。legacy と同じ）。どの保留でも照合値を書き換えない。
   - `ISAC_SKIP_USAGE_SEND=1` の送信役は HTTP 0 回（巡回はする）。作成時に禁止した印は `send:"skip"` のまま、どの送信役からも送らない。
4. **巡回の範囲**（判断: 条件付き承認）
   - 24 時間の確定と 8 日の破棄は、本人を問わず手元のすべてのセッションに行う。8 日以上を先に処理し、24 時間を**超えた**ものを確定する。
   - **送信役用の読み取り `readForDrain`** で、持ち主・時刻・状態の整合まで確かめる（Task 3）。未知の形・不整合・読めないファイルは、そのファイルの送信・変更・隔離・予約の解除をせず、ほかの正常な分を続ける。結果の反映でも同じ規則で読み直す。3C の一般の読み取り（`readSession`・`peekSession`）は変えない。
   - 排他は 1 セッション 50 ms まで待ち、取れなければ飛ばす。**送信の候補は、巡回で鍵を取れたセッションから、その鍵の中で集める。** 飛ばした分を後から読み直して拾わない。
   - 予約の掃除は手元の巡回に含め、送信禁止・候補なし・オフライン・巡回だけの起動でも行う。対象は、実在する予約の一覧（`principals/`）からも挙げる（発行の途中で落ちて、セッションが一度も保存されなかった場合があるため）。持ち主の確認、隔離が残る間の保留、本人 → セッションの鍵の順は守る。期限に達した・ワーカーの中・排他を使えないときは進めない。
5. **大きすぎる要求**（変換後の上限 1,000,000 バイト。判断: 承認）
   - 送る前の見積もりはせず、複数の発言の要求が 422 なら 1 発言ずつ送り直す。個別でも 422 なら `rejected`。初めから 1 発言の要求が 422 なら、POST 1 回で `rejected`。20 件を切り分けると最大 21 POST（1 + 20）。
   - 422 以外の失敗（401・403・404・405・413・429・5xx・時間切れ・形の違う 200）は切り分けず、その回の送信を打ち切って残りを保留する。401・403 は決めること 3 (h) のとおり無効にする。
6. **結果の照合**（判断: 承認）
   - `results` を `session_id` と `turn` の組で照らす。欠けた印・同じ組に accepted と rejected の両方がある印は保留し、送っていない組は無視する。壊れた 200 は全件保留。1 要求に同じ組を 2 つ入れない（後の方は次の回に残す）。反映と再送にも、決めること 1 の同一発行の照合、3 (g)、4 の読み取りを適用する。
7. **送る順と量**（判断: 承認）
   - 古い順に 20 発言ずつ、全体 60 秒の中で送る。1 要求の期限は、残り時間と 20 秒の短い方。期限で残った分は次の回に送る。1 回の起動で同じ印は 1 度だけ試す（422 の切り分けを除く）。
   - 再送で同じに保つ単位は、**個々の発言の内容**。どの発言を 1 つの要求にまとめるかは、回ごとに変わってよい。
   - 送信役どうしの排他は置かない。同時に 2 つ動くと同じ発言が 2 回届きうるが、サーバーが最初の受理だけを残す。
8. **送信役を起こすとき**（判断: 条件付き承認）
   - 確定して送信待ちに入ったとき（3C のまま）と、SessionStart の 4 種すべて（legacy と同じ）。**1 イベントにつき最大 1 回。** startup / clear の後半で直前の報告を確定し、`Effect.enqueue` と SessionStart の両方に当たっても 1 回にまとめ、確定を保存した後に起こす。
   - SessionStart では送信待ちの有無を Hook で調べない（全セッションを読むと 5 秒の予算を使うため）。送信役が調べ、対象が無ければ HTTP 0 回で終わる。SessionEnd・PreCompact・PostToolUse では起こさない。
   - 次の人の発言で確定して起こす差（R184）は、承認済みのまま変えない。
9. **編集の記録を保存する条件**（判断: 承認）
   - PostToolUse で `tool_name` が `Edit` か `Write` の、成功したとき。`tool_response` が文字列、または `success:false`・`is_error:true` を含むなら保存しない。`PostToolUseFailure` は扱わない。Write の公式例（`success` の無いオブジェクト）は成功として扱う。`tool_response` の無い入力は、試験用の欠落として許す（再生の台本にも無い）。
   - 自動要約の有効・無効は `ISAC_AUTO_SUMMARY`（空なら無視）→ `config.yaml` の `auto_summary_enabled` の**最初の行**。値が `1`・`true`・`yes` なら保存 0 回。要約の登録（`on-auto-summary.sh`）と同じ判定にし、二重の記録も記録漏れも出さない（legacy の `post-edit.sh` は同じキーが 2 行あると判定が割れる）。
   - 除外するファイル名は legacy と同じ。**マスクより先に、元のファイル名で判定する。**
10. **編集の記録の通信**（判断: 条件付き承認）
    - 成功時だけ `POST /store` を最大 1 回（legacy は `/health` 2 回と `/projects/suggest` を足した 4 回）。`/me` などの別の通信はしない。期限は残り時間と 3 秒の短い方。結果が分からなくても再送せず、手元にも残さない。401・403 ではキャッシュを無効にする。`revoked` と通信失敗の記録がある間は 0 回。
    - **会話の起点を確かめる。** 経路と起点の記録（`origins/`）を、経路の鍵を取って読む。どちらかが今の起点と食い違う、またはあるのに読めないなら保存 0 回。どちらも無い初回は、それだけでは断らず、今の有効な設定を使う。確かめるために起点を新設・修復・隔離しない。鍵は HTTP の前に放す。排他を使えない・鍵を取れないときも 0 回。
    - **マスク:** 除外の判定の後、**絶対パス全体に 1 回**マスクを掛け、ファイル名・拡張子・ディレクトリ・本文・見出し・分類は、すべてマスク後の値から作る（**legacy との差**: legacy はファイル名をマスクせずに送る）。マスクの失敗・空・不正なパスなら 0 回。
    - **途中の変化:** マスクや git の email の取得の間に、接続先・鍵・起点・プロジェクト・自動要約の有効化・無効化の世代のどれかが変われば 0 回。
    - **タグ:** legacy が `tags:[]` を送る種類にも、必ず 1 つ以上を付ける（CLAUDE.md の「保存には `category` と `tags` を必ず付ける」を優先する。**legacy との意図した差**）。`c`・`h` は `c`、`cpp`・`hpp`・`cc`・`cxx` は `cpp`、拡張子なし・知らない拡張子は `file-edit`。
    - `metadata.user` と `metadata.team_id` に手元の本人・所属を使うのは、キャッシュが有効な `fresh` のときだけ。`user` は個人の鍵なら `user_id`、ほかは起点の git の email、無ければ `USER`、それも無ければ `unknown`。`team_id` は所属、使えなければ空文字（legacy は設定ファイルの `team_id`）。metadata は認可の根拠にしない（権限はサーバーが鍵で判定する）。
    - **残る挙動:** 無効にした本体が掃除されてキャッシュが `absent` に見える間は、初回と同じ扱いで編集 1 回につき最大 1 回 `/store` を送るので、同じ鍵で 401 を受け続けうる（再送・送信役の通信・キャッシュの復帰は起きない）。
    - `metadata` が 2,048 バイトを超えるなら送らない（サーバーが 422 で断る値のため。診断に理由を残す）。
11. **バックアップの起動**（判断: 承認）
    - SessionStart の 4 種で、`memory_backup_enabled` が `false` でなく、`ISAC_SKIP_BACKUP` が `1` でなく、`$ISAC_GLOBAL_DIR/hooks/memory-backup.py` があるとき、`python3 <それ> --if-older-than-hours 24 --quiet` を 1 回起こす。**24 時間未満でも Python は 1 回起動し、その中で Docker の呼び出しが 0 回になる。** ちょうど 24 時間は `inspect` に進む。Python の起動の数と Docker の呼び出しの数を分けて確かめる。
    - legacy は `/health` が通ったときだけ起こす。3C で SessionStart を HTTP 0 回にしたので、この条件は外す（**legacy との差**）。コンテナが動いていなければ Python 側は写しを作らず、ログだけを書く。
    - 排他の判定・本人・送信役の起動とは独立に起こす（印の状態を使わないため）。設定を解決できない・マスクの差し替え口が無い場合は、v1 を始めないので起こさない。
    - 3D が保証するのは、イベントごとの起動の数。並行する別の SessionStart どうしで写しを 1 個にすることは、今の Python にも無く、保証しない。
12. **破棄の記録**（判断: 条件付き承認）
    - **未送信のまま失った件数**と、通常の保管期限による整理を分ける。失った件数に数えるのは、`shown` があり、送信禁止でなく、未確定の送信対象（`open` と、空報告の `exempt`）か `queued` の印。失敗による免除・未表示・`skip`・`sent`・`rejected` は数えない。**書き戻しに成功した後だけ**加える。
    - 失った件数が正の回だけ、`$ISAC_GLOBAL_DIR/logs/runtime-usage.log`（0600）に `{"at","reason":"expired","count"}` を 1 行足す。印・本人・パスは残さない。保留の件数は診断にだけ出す。表示と古いログの掃除は 3F。

## Global Constraints

- **変えないもの**: `.claude/hooks/`、`bin/`、`memory-service/`、`tests/replay/golden/`、`tests/replay/scenarios/`。単発の CLI の出力の形と、公開の save の入力（source・任意の metadata を足さない）。`tests/replay/expectations.json` は、理由の誤り（R091・R094・R097）の文だけを直す（Task 8）。
- **利用者に配らない**: `packages/scripts/build.mjs` の生成物を増やさない。利用者の Hook の登録を変えない（既定は legacy）。送信役の入口は試験用に束ねる。
- **試験の隔離**: 一時ディレクトリを `HOME`・`ISAC_GLOBAL_DIR`・`ISAC_BACKUP_DIR` にする。本人の `~/.isac`・`~/.claude`・`~/.codex`・`~/.local/bin` に触れない。接続先は偽の fetch・ループバックのスタブ・試験用の Memory Service だけ。本物の `docker`・`claude` を起こさない（`PATH` の先頭に記録するだけの偽物を置く）。
- **要約のワーカーの隔離**: `on-auto-summary.sh` は、隣にある本物の `auto-summary-worker.py` を優先するので、一時 HOME だけでは隔離できない。**シェルだけを隔離先へコピーし**、その隣と `$ISAC_GLOBAL_DIR/hooks/` の両方に、引数を記録するだけの偽のワーカーを置いて使う。リポジトリの中のシェルを直接起動しない。
- **3B・3C の決まりを保つ**: 鍵は経路 → 本人 → セッションの順。`withLocks` を入れ子にしない。通信・子の起動の前にすべての鍵を放す。期限は `lock.now` の時計、状態の時刻は `now`。
- **Hook の決まり**: どの失敗でも終了 0。標準出力は Claude に見せる文か Stop の JSON だけ。`ISAC_AUTO_SUMMARY_WORKER=1` なら、Hook も送信役も何もしない。全体で 5 秒以内、SessionEnd は 1.5 秒以内。
- **裏の子**: `detached:true`・`stdio:"ignore"`・`unref()`。鍵・本文・セッション参照を引数に入れない。起動の失敗は結果を変えない。
- **送る内容は変えない**: 確定した発言の内容は、何度送り直しても同じ。**1 つの印を複数の発言に分割して送ること**と、修正しての再送をしない。20 発言の要求を 1 発言ずつに送り直すことは、印の分割には当たらない。
- **診断・ログに残してよいもの**: 操作名・段階・理由・件数・日時だけ。
- **コミット**: 末尾に `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## Review Focus

1. A の認証に失敗し、別のプロジェクト B の送信待ちがある → B が `fresh` でも、A から起きた送信役は `/me` も呼ばない（Task 4 `drain-origin-revoked-other-queued`・`drain-sweep-only`、Task 7 `context-auth-sweep-only`）。
2. 壊れた・未知の形式・持ち主や時刻が合わないセッションが混ざっている → 送信も隔離も変更もせず飛ばし、ほかのセッションは送る（Task 3 `drain-read-owner`・`drain-read-times`・`sweep-skips-unreadable`、Task 4 `drain-corrupt-mixed`）。
3. 200 の本文が JSON でない・`results` が無い・配列でない → 1 件も送付済みにせず保留する（Task 2 `usage-response-shapes`、Task 4 `drain-malformed-200`）。
4. サーバーが受理した後、手元の排他が取れず反映できない → 次の回に同じ内容を送り、二重に数えない（Task 4 `drain-mark-locked`）。
5. 標準出力が閉じている（EPIPE）・書き込みの途中で落ちる → `shown` を付けず、Hook は終了 0（Task 1 `shown-epipe`）。
6. 別の起点に固定した会話の `session_id` で編集が来る → 保存 0 回（Task 6 `edit-origin-mismatch`）。
7. ファイル名に改行・引用符・絵文字・U+2028 が入る、拡張子が無い、パスの区切りをまたいで検出対象がある → 見出しは 80 コードポイント以内の 1 行で、元の値はどの項目にも出ない（Task 5 `edit-name-corpus`・`edit-mask-all-fields`）。

## 受け入れ表との対応

| 受け入れ条件・引き継ぎ | Task |
|---|---|
| 編集: 要約が有効なら 0 回、無効で成功時だけ保存、項目の照合 | 5・6 |
| 編集: 除外ファイル・失敗・再入は 0 回、応答を失っても再送しない | 5・6 |
| 要約の二つの設定元、登録順の入れ替え、`stop_hook_active`、ワーカー内 | 6・8 |
| バックアップの 24 時間境界、登録数と起動回数、SessionStart の要約起動 0 回 | 7・8 |
| B3: 4 発言の本文、混在した結果の照合、送信禁止を作成時・送信時に別々に指定 | 4 |
| B3: 報告 20 / 21、items 100 / 101、matched 500 / 501、バイト上限 | 2・4・9 |
| B3: 結果の欠落・順序逆転・一部拒否・422・受理後切断、受理は一意 | 2・4・9 |
| 3C: 本物の送信役の起動、PostToolUse・PreCompact・SessionEnd | 6・7 |
| 3C: `/me` の再照合、本人が分からなかった間の報告の保留 | 4 |
| 3C: `/context` の 401・403 と確定の重なり | 4・7 |
| 3B・3C: 発行を終えていない・表示を確認できない印 | 1・4 |
| 3B: 変換後の上限の 422 の切り分け | 4・9 |
| 3B: 再生の flush を本物の巡回と送付済みの状態に置き換える | 4 |
| 3B: `matched` の並び、`items` の重複 | 2 |

## Astra レビュー（50dca86）の指摘と対応先

レビューは 2026-12-16、対象は `50dca86`、基準は `8271d42`。試験名は、下の各 Task で書く予定の名前と同じ（まだ実装していない）。

### A〜E の指摘

| 指摘 | 計画での対応 | Task | 試験名 |
|---|---|---|---|
| A-1 `/context`・互換 GET・状態表示の 401・403 の後は巡回だけ。子が起きる前に別の発言が成功しても HTTP 0 回 | 決めること 3 (a)。`--sweep-only` で起こす | 4・7 | `drain-sweep-only`・`context-auth-sweep-only`・`context-auth-then-success` |
| A-2 無効化を記録できなければ、通信する子を起こさない | 3 (a)。送信役を起こさない | 7 | `revoke-failed-no-spawn` |
| A-3 通常の起動でも、`/me` の前に起動元が `fresh` / `expired` であること（A の認証失敗＋B の送信待ち、掃除後の `absent`） | 3 (b) | 4 | `drain-origin-state`・`drain-origin-revoked-other-queued`・`drain-origin-swept-absent` |
| A-4 対象ごとに接続先・鍵の指紋・プロジェクトの状態を見る（B のみ失効なら A は送り B は保留） | 3 (c) | 4 | `drain-other-project-revoked` |
| A-5 送信役が自分で無効を解除しない。人の操作で照合に成功した後に再開する | 3 (e)。`ResolveOptions.expectGen` | 4 | `identity-expect-gen`・`drain-origin-regenerated`・`drain-resume-after-human` |
| A-6 本人確認は 1 回の起動に 1 回。匿名の `/health` も同じ | 3 (f) | 4 | `drain-identity-once`・`drain-anonymous` |
| A-7 各 POST の直前（422 の個別送信を含む）に、設定・世代・本人・所属・8 日・残り時間を照らす。作り直された無効化も見分ける | 3 (g)。照らすのは保留印を取り終えた後 | 4 | `drain-me-race`・`drain-422-generation`・`drain-config-changed`・`drain-target-identity-changed`・`drain-expire-before-send`・`drain-deadline`・`drain-hold-recheck` |
| A-8 401・403 の後は打ち切り、起動元と要求に含めたプロジェクトを次の自動送信で使わせない（起動元が送信対象でない場合、無効化の一部が `failed` の場合を含む） | 3 (h)・(i)。限界は Task 4 の「保証の限界」 | 4 | `drain-me-auth`・`drain-post-auth`・`drain-post-auth-origin-not-target`・`drain-revoke-partial-failed`・`drain-hold-release`・`drain-hold-write-failure`・`drain-hold-unreadable`・`drain-hold-race`・`drain-hold-human-overlap`・`drain-hold-crash`・`drain-hold-fail-write` |
| A-9 別プロジェクトの正常な独立した起動は止めない | 3 の本文 | 4 | `drain-independent-launch` |
| B-1 `shown` を付ける入口は index の出力の完了後の `afterWrite` だけ。過少集計を許す | 決めること 1 | 1 | `shown-after-write`・`shown-not-called`・`shown-crash-stages`・`shown-locked` |
| B-2 find・report・none の成功を表示の証拠にしない。Stop → none → Stop の後に巡回しても利用報告 0 件 | 決めること 1。`shown-by-operation` の期待を反転 | 1・4 | `shown-by-operation`・`drain-unshown-stop-none` |
| B-3 `sessionRef`・`turn`・`createdAt`・`utterance` が一致する同一発行だけに適用。送信用の参照にも `utterance`、本文には含めない | 決めること 1。`IssuedRef` | 1・2・4 | `shown-other-issue`・`usage-apply-idempotent`・`usage-ref-private`・`drain-mark-recheck` |
| B-4 確定後に `shown` が付いても状態・`updatedAt` を変えず、次の回で送る | 決めること 1 | 1・4 | `shown-after-finalize`・`drain-shown-late` |
| B-5 閉じたパイプで、`error` のリスナーも置き、終了 0・`afterWrite` 0 回 | `writeStdout` | 1 | `shown-epipe` |
| B-6 `turn-transition.test.ts` の本文の検査は、表示を明示してから保つ | Task 2 の対象に追加 | 2 | `report-after-empty-find`（既存を変更） |
| B-7 `scenario-world.ts` の flush と send の両方を実物の処理に通す | Task 4 Step 4 | 4 | `response-lost`（既存を変更）・`scenario-drain-real` |
| C-1 ファイル名・中の参照・binding から計算した参照、キーと値、時刻、状態と `send`・`skipUsage` の整合を確かめ、通常ファイルだけを開く | 決めること 4。`readForDrain` | 3 | `drain-read-owner`・`drain-read-times`・`drain-read-turn`・`drain-read-nonregular` |
| C-2 未知・不整合・読めないファイルは送信・変更・隔離・予約解除をせず、ほかを続ける | 決めること 4 | 3・4 | `sweep-skips-unreadable`・`prune-no-quarantine`・`drain-corrupt-mixed` |
| C-3 結果の反映でも同じ規則で読み直す | 決めること 6 | 4 | `drain-mark-recheck` |
| C-4 鍵を取れずに飛ばした分を、後の収集で拾わない | 決めること 4。候補は `sweepSessions` が返す | 3・4 | `sweep-locked-other`・`drain-skipped-not-collected` |
| C-5 1 件の読み書き・反映の失敗で、ほかの受理結果を捨てない | Task 3・4 の実装の決まり | 3・4 | `sweep-write-failure`・`drain-mark-failure-isolated` |
| C-6 予約の掃除を手元の巡回に含め、送信禁止・候補なし・オフラインでも行う | 決めること 4 | 4 | `drain-prune-local` |
| C-7 予約の一覧からも対象を挙げる。持ち主の確認・隔離中の保留・鍵の順序は維持。期限・再入・排他なしでは進めない | 決めること 4。`listPrincipalKeys` | 3・4 | `prune-owner-absent`・`prune-quarantined-owner`・`prune-deadline`・`drain-worker`・`drain-lock-unsupported` |
| C-8 通常の整理と未送信の損失を分ける。書き戻し成功後だけ加算。二重巡回 | 決めること 12。`isUnsentLoss` | 3・4 | `sweep-lost-count`・`sweep-write-failure`・`sweep-twice`・`drain-expired-log` |
| D-1 成功時だけ `POST /store` を最大 1 回。別の通信や自動再送は不要 | 決めること 10 | 6 | `edit-once`・`edit-no-retry`・`edit-held` |
| D-2 起点の記録・経路と食い違う、あるのに読めないときは 0 回。初回は拒否しない。新設・修復しない。鍵は HTTP の前に放す | 決めること 10。`checkEditOrigin` | 6 | `edit-origin-mismatch`・`edit-origin-unreadable`・`edit-origin-first`・`edit-origin-readonly` |
| D-3 除外は元のファイル名で先に判定。絶対パス全体のマスクから全項目を作り、失敗・空・不正なら送らない | 決めること 9・10 | 5・6 | `edit-excluded`・`edit-exclude-before-mask`・`edit-mask-all-fields`・`edit-mask-path-invalid`・`edit-mask-failure` |
| D-4 マスクや email の取得の間の変化で中止 | 決めること 10 | 6 | `edit-config-changed` |
| D-5 metadata の本人・所属は有効な `fresh` のときだけ。認可の根拠にしない | 決めること 10 | 6 | `edit-user-team` |
| D-6 タグが空になる種類に `c` / `cpp` / `file-edit`。全項目一致から意図した差を外し、R210・R213 は維持 | 決めること 10 | 5・8・9 | `edit-legacy-parity`・`edit-tags-nonempty`・`replay-v1-edit`・`test_edit_store`・`test_edit_store_tags_without_warning` |
| D-7 文字列・明示的な失敗・`PostToolUseFailure` を除外し、欠落は許す。Write の公式例を追加。実機は 3F | 決めること 9 | 6 | `edit-response-shapes`・`edit-not-applied` |
| E-1 startup / clear で確定と SessionStart の両方に当たっても usage は 1 回。確定の永続化後。起動失敗、R184 | 決めること 8 | 7・8 | `start-one-usage`・`start-spawns`・`spawn-missing-binary`・`replay-v1-accepted-diffs`（既存を維持） |
| E-2 R094 の理由の誤り（同じ扱いの R091・R097 を含む）を、`expectations.json` と `replay-p03a.md` でそろえる。台本と golden は維持 | Task 8 Step 2 | 8 | `replay-v1-backup-reasons` |
| E-3 24 時間未満でも Python は 1 回、Docker 0 回。ちょうど 24 時間は inspect。停止時もログ | 決めること 11 | 7 | `backup-age`・`backup-stopped` |
| E-4 並行する別の SessionStart での写し 1 個は保証しない。イベントごとの起動数を保証する | 決めること 11 | 7 | `start-backup-conditions` |
| E-5 要約のシェルだけを隔離先へコピーし、隣と global のワーカーを記録専用にする | Global Constraints | 6・8 | `edit-auto-summary`・`reg-isolated` |
| E-6 登録の数・Hook の呼び出し・ワーカーの起動を別々に数える | Task 8 Step 1 | 8 | `reg-stop`・`reg-compact-end`・`reg-start`・`reg-edit`・`reg-worker` |
| E-7 PreCompact と SessionEnd の v1 は「呼ばれても副作用 0」と書く | 範囲の表、Task 6 | 6・8 | `compact-end-noop`・`reg-compact-end` |
| 追試 個別送信は印の分割に当たらない。20 件で 1 + 20 回、再送しても集計は不変 | 決めること 5・7 | 4・9 | `drain-422-max`・`test_drain_oversized` |
| 追試 ホスト側 Node 24.0.0 の試験は維持し、サービス側の版を前提として決めて記録。前提外は製品の失敗と分け、成功にも skip にもしない。500 を切り分けない | 範囲外の「別件」、Task 9 の環境の前提。ホスト側の 3 版の試験は Task 10 Step 1 の手順（個別の試験名なし） | 4・9 | `drain-stop-codes`・`test_service_node_requirement`・`test_drain_usage_batch` |

### Codex の指摘（4d54946）

| 指摘 | 計画での対応 | Task | 試験名 |
|---|---|---|---|
| 1 B への POST の間に Hook の `/me` が B の本体を書き直すと、版に結んだ保留が、403 と無効化の失敗の後に解ける | 決めること 3 (i)。版での解除をやめ、失敗の確定の後に始めた人の発言の側の照合の成功だけで解く。途中で落ちた・`failed` を書けない場合は `until` まで待つ | 4 | `drain-hold-human-overlap`・`drain-hold-release`・`drain-hold-crash`・`drain-hold-fail-write` |
| 2 保留印の取得は鍵を待つので非同期になる。A の取得の後、B を待つ間に A が失効しうる | 3 (g)・(i)。`hold` を `Promise` にし、全部を取った後に自分の印だけを除いて照らし直してから HTTP | 4 | `drain-hold-recheck`・`drain-hold-recheck-me` |
| 3 `node:24-bookworm-slim` は動くタグなので、24.24.0 の指定と食い違うと CI が落ちる | Task 9 の環境の前提。送信役の試験専用のコンテナだけを 24.24.0 に固定する。製品の Dockerfile・既存の試験用のサービスは変えない | 9 | `test_service_node_requirement`・`test_drain_usage_batch` |

### 12 項目の判断

| # | 判断 | 反映した内容 | Task | 主な試験名 |
|---|---|---|---|---|
| 1 | 修正 | `afterWrite` の成功だけで `shown`。過少集計を許す | 1・2・4 | `shown-after-write`・`shown-by-operation`・`usage-unshown-excluded`・`drain-unshown-stop-none` |
| 2 | 承認 | `sent` / `rejected` を足し `v:1`。終端を上書きせず `updatedAt` を延ばさない | 2・3 | `usage-apply-idempotent`・`sweep-no-extend` |
| 3 | 修正 | 起動元と対象を分ける。今の鍵で本人と発行時の所属を照らす。鍵の変更は許す。`team:null` を尊重 | 4・7・9 | `drain-identity-mismatch`・`drain-key-rotated`・`drain-origin-state`・`drain-other-project-revoked`・`context-auth-sweep-only`・`test_drain_team_changed` |
| 4 | 条件付き承認 | 全員分を手元で巡回。8 日以上を先、24 時間超で確定 | 3 | `sweep-boundaries`・`sweep-skips-unreadable`・`prune-owner-absent` |
| 5 | 承認 | 422 の複数発言だけ個別に。単独の 422 は POST 1 回で `rejected`。最大 21 POST | 4・9 | `drain-422-split`・`drain-422-single`・`drain-422-max`・`drain-stop-codes`・`test_drain_oversized` |
| 6 | 承認 | `session_id` と `turn` の組。欠落・矛盾は保留、未知は無視、壊れた 200 は全件保留 | 2・4 | `usage-match-results`・`usage-response-shapes`・`drain-mixed-results`・`drain-malformed-200` |
| 7 | 承認 | 古い順・20 件・60 秒・残りと 20 秒の短い方。全体の排他なし。内容の単位は個々の発言 | 2・4 | `usage-limits`・`drain-deadline`・`drain-concurrent`・`drain-lost-response` |
| 8 | 条件付き承認 | 確定時と SessionStart 4 種。1 イベント最大 1 回 | 7 | `start-spawns`・`start-one-usage` |
| 9 | 承認 | Edit / Write の成功時。設定の優先順は `on-auto-summary.sh` と一致 | 6 | `edit-response-shapes`・`edit-not-applied`・`edit-auto-summary` |
| 10 | 条件付き承認 | `/store` 最大 1 回。結果不明でも再送しない | 5・6・9 | `edit-once`・`edit-no-retry`・`edit-origin-mismatch`・`edit-tags-nonempty`・`test_edit_store` |
| 11 | 承認 | `/health` の条件を外す。Python の起動と Docker の実行を分けて確認 | 7 | `start-backup-conditions`・`backup-age`・`backup-stopped` |
| 12 | 条件付き承認 | 0600。未送信の損失があったときだけ 1 行。通常の掃除は数えない | 3・4 | `sweep-lost-count`・`drain-expired-log` |

---

### Task 1: 案内を出せたことの記録

**Files:**
- Create: `packages/adapters/claude/src/stdout.ts`
- Modify: `packages/runtime/src/turn/model.ts`・`transition.ts`・`store.ts`・`handle.ts`、`packages/adapters/claude/src/hook.ts`
- Modify: `packages/test/fixtures/hook-test-main.ts`（`writeStdout` で書き、成功のときだけ `afterWrite` を待つ）・`scenario-world.ts`（index の案内を出した後に記録する）
- Test: `packages/test/turn-shown.test.ts`（新規）、`claude-hook.test.ts`・`claude-process.test.ts`（追加）

**Interfaces:**
- Produces:
  - `TurnRecord.shown?: true`（`isTurn` は「無い」か `true` だけを受ける。`false`・`null` は壊れた形）
  - `type IssuedRef = { sessionRef: string; turn: string; createdAt: string; utterance: string }`（同一の発行を表す内部の参照。本文・引数・診断に出さない）
  - `sameIssue(s: SessionState, r: IssuedRef): TurnRecord | null` — 4 つがすべて一致する印だけを返す
  - `confirmGuidance(s: SessionState, r: IssuedRef): SessionState` — 同一の発行に `shown` を付ける。違う・付いていれば同じオブジェクトを返す。確定済みの印にも付け、状態・`updatedAt` を変えない
  - `HandleResult.issued?: IssuedRef`（`Effect` は変えない）
  - `recordGuidanceShown(ctx: Pick<HandleContext, "paths" | "lock" | "maxWaitMs" | "diag" | "deadline">, issued: IssuedRef): Promise<boolean>` — セッションの鍵だけを取る
  - `runHook(...): Promise<{ stdout: string; exitCode: 0; afterWrite?: () => Promise<void> }>` — index の案内を出すときだけ `afterWrite` がある。例外を投げない
  - `writeStdout(stream: NodeJS.WritableStream, text: string): Promise<boolean>` — **書く前に** `error` のリスナーを置き、コールバックがエラー無しで終わったときだけ `true`。失敗しても投げず、未処理の `error` を残さない

- [ ] **Step 1: 失敗する試験を書く**
  - `shown-after-write`: index の案内で、`runHook` から戻った時点では `shown` が無く、`afterWrite()` の後に `true`。`updatedAt`・`latest`・経路は変わらない
  - `shown-not-called`: `afterWrite` を呼ばなければ付かない。summary・todo だけ・Stop の block・出力なしでは `afterWrite` が無い
  - `shown-crash-stages`: 発行の予約の後・セッションの後・経路の書き込み失敗・出力の直前の設定の変更の 4 段階で、残った印に `shown` が無い
  - `shown-other-issue`: 同じ 8 桁の印で `createdAt` だけが違う・**`createdAt` も同じで `utterance` だけが違う**・`sessionRef` が違う場合の、どれにも付けない
  - `shown-after-finalize`: 先に Stop が `missing` で確定した印にも付き、`status`・`finalizedAt`・`send`・`updatedAt` は変わらない
  - `shown-by-operation`: 見出しのある find・空の find・report・none の**どの成功でも付かない**。find の通信失敗・`CONFLICT`・`DENIED`・read でも付かない。先に付いていれば、どの操作の後も残る
  - `shown-locked`: 別プロセスがセッションの鍵を持つと、時間切れの診断を 1 件残し、付かず、終了 0
  - `shown-epipe`（プロセス）: 読み手を先に閉じて起動すると、終了 0・標準エラーに未処理の例外なし・`afterWrite` 0 回で、`shown` が付かない
  - `shown-shape`: `shown:false`・`null`・`"true"` は壊れた形として扱う
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`。Expected: 追加した試験が FAIL
- [ ] **Step 3: 実装する** — `applyFind`・`applyReport`・`applyNone` は `shown` に触れない。`afterWrite` の鍵の待ちは 200 ms と呼び出しの期限の短い方
- [ ] **Step 4: 通ることを確かめる** — Run: `cd packages && npm test`。Expected: 全件 PASS、skip 0
- [ ] **Step 5: コミット** — `Runtime: 案内を標準出力に書けた印に shown を残す`

### Task 2: 送信の本文・結果・Client

**Files:**
- Modify: `packages/runtime/src/turn/usage.ts`・`model.ts`・`store.ts`、`packages/client/src/client.ts`
- Test: `packages/test/turn-usage.test.ts`・`client.test.ts`（追加と期待の変更）、`packages/test/turn-transition.test.ts`（249〜268 行の `report-after-empty-find`。確定した状態に `confirmGuidance` で表示を明示してから `buildUsageRequests` に渡し、既存の本文の検査を保つ）

**Interfaces:**
- Consumes: Task 1 の `shown`・`IssuedRef`・`sameIssue`
- Produces:
  - `TurnRecord.send: "none" | "queued" | "skip" | "sent" | "rejected"`
  - `buildUsageRequests` は `send === "queued"` かつ `shown === true` の印だけを扱う。`matched` は `candidates` の順に並べ、`candidates` に無いキーを後ろに足す。`items` は同じ `memory_id` の最初の 1 つだけ。1 要求に同じ（`session_id`, `turn`）を 2 つ入れない
  - `UsageRequest.refs: (IssuedRef & { projectId: string })[]`（`body.turns` と同じ順。送らない）
  - `type UsageResult = { turn: string; session_id: string; result: "accepted" | "rejected" }`
  - `matchUsageResults(req: UsageRequest, results: UsageResult[]): { ref: UsageRequest["refs"][number]; result: "accepted" | "rejected" | "held" }[]`
  - `applyUsageResult(s: SessionState, r: { ref: IssuedRef; result: "accepted" | "rejected" }): SessionState` — 同一の発行で `queued` のときだけ変える。終端（`sent`・`rejected`・`skip`）を上書きせず、`updatedAt` は変えない
  - `Client.reportUsage(body: { turns: UsageTurnBody[] }): Promise<{ kind: "ok"; results: UsageResult[] } | { kind: "unprocessable" }>` — 422 だけを `unprocessable` にし、ほかの失敗は今までどおり `IsacError`

- [ ] **Step 1: 失敗する試験を書く**
  - `report-after-empty-find`（既存を変更）: 表示を明示した確定済みの印で、今までの本文の検査が通る。表示を明示しなければ本文は 0 件
  - `usage-unshown-excluded`: `shown` の無い確定済みの 4 状態は本文に入らない
  - `usage-matched-order`: 候補 `["abcd1234","12345678","00000012"]` の順のまま並ぶ。501 件で、501 番目の候補だけが落ちる（数字だけの ID を混ぜる）
  - `usage-item-dup`・`usage-key-dup`: 同じ `memory_id` の重複は最初の 1 つ。同じ組の 2 つ目は次の要求に残す
  - `usage-limits`: 発言 20 / 21 で要求 1 / 2（古い順）、items 100 / 101・matched 500 / 501 で省略 0 / 1
  - `usage-ref-private`: `refs` と本文の順が同じで、本文の JSON に `utterance`・`sessionRef`・`createdAt` のキーも発言の値も無い
  - `usage-match-results`: 逆順・欠落・知らない組・accepted と rejected の両方
  - `usage-apply-idempotent`: 2 回当てても同じで、`sent` に `rejected` を当てても変わらない。`createdAt` か `utterance` の違う発行・`skip`・`none` には当てない。`updatedAt` は変わらない
  - `usage-response-shapes`: 200 で JSON でない・`results` が無い・配列でない・行の型や `result` の値が違う → 例外。422 → `unprocessable`。401・403・413・500・503 → 例外
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — Run: `cd packages && npm test`。Expected: 全件 PASS。`shown` を足したために期待や準備を変えた既存の試験（`report-after-empty-find` ほか）を、PR の説明用に控える
- [ ] **Step 5: コミット** — `Runtime: 利用報告の結果の状態と、候補の順を保つ本文`

### Task 3: 手元の巡回と予約の掃除

**Files:**
- Create: `packages/runtime/src/turn/drain.ts`
- Modify: `packages/runtime/src/turn/store.ts`（`listSessionRefs`・`listPrincipalKeys`・`readForDrain`・`peekPrincipal`）・`transition.ts`（`isUnsentLoss`）・`handle.ts`（`pruneReservations` の持ち主と予約の読み取り）
- Test: `packages/test/turn-drain.test.ts`（新規）

**Interfaces:**
- Produces:
  - `listSessionRefs(p: StatePaths): string[]`・`listPrincipalKeys(p: StatePaths): string[]` — `<64 桁の 16 進>.json` だけ。ディレクトリが無ければ `[]`
  - `readForDrain(p: StatePaths, ref: string, now: number): { kind: "ok"; value: SessionState } | { kind: "absent" } | { kind: "unusable" }` — 動かさず、隔離せず、例外を投げない。`O_NOFOLLOW`・`O_NONBLOCK` で開いて通常ファイルだけを読み、`checkSession` に加えて次を確かめる
    - ファイル名の参照 = 中の `sessionRef` = `sessionRef({ url, principal, projectId, agent, sessionId: httpSessionId })`（`binding` から計算）
    - `turns` のキーが値の `turn` と同じで、8 桁の 16 進
    - `createdAt`・`updatedAt`・`finalizedAt` が `toISOString()` と往復で同じ形で、`createdAt ≤ updatedAt ≤ finalizedAt`、どれも `now` より未来でない
    - `open`・`exempt` は `finalizedAt:null` かつ `send:"none"`。確定済みの 4 状態は `finalizedAt` があり、`skipUsage:true` なら `send:"skip"`、`false` なら `queued`・`sent`・`rejected` のどれか
  - `peekPrincipal(p: StatePaths, key: string)` — `readPrincipal` の、隔離しない版
  - `isUnsentLoss(t: TurnRecord): boolean` — `shown` があり `skipUsage` でなく、`open`・空報告の `exempt`・`queued` のどれか
  - `type DrainContext = { paths: StatePaths; now(): number; lock: HandleContext["lock"]; deadline: number; diag: LockDiag; skipUsage: boolean; faults?: StoreFaults }`
  - `sweepSessions(ctx: DrainContext): Promise<{ sources: UsageSource[]; finalized: number; expired: number; lost: number; skipped: number }>` — `sources` は、鍵を取れて読み書きに成功したセッションの、送信の候補（`queued` かつ `shown`）だけ。`expired` は全削除件数、`lost` はそのうち `isUnsentLoss` の件数
  - `pruneAllReservations(ctx: DrainContext): Promise<{ removed: number }>` — `listPrincipalKeys` のそれぞれに `pruneReservations`
  - 定数 `SWEEP_LOCK_WAIT_MS = 50`

時計が戻るなどで時刻の順が合わなくなったセッションは、送らずに残る（過少に数える側）。掃除は 3F の古い状態ファイルの掃除で扱う。

- [ ] **Step 1: 失敗する試験を書く**
  - `drain-read-owner`: 正しい内容を別の参照の名前で置く・中の `sessionRef` だけを変える・`binding` の接続先／本人／プロジェクト／agent だけを変える・`httpSessionId` だけを変える → どれも `unusable`。`keyFingerprint` と `teamId` だけの違いは `ok`
  - `drain-read-times`: `updatedAt:"bad"`・日付だけ・順の逆転・1 ms 未来・`finalizedAt` の欠落 → `unusable`。すべて同じ時刻は `ok`
  - `drain-read-turn`: キーと `turn` の違い・8 桁でない印・`open` で `queued`・`skipUsage:true` で `queued`・確定済みで `none` → `unusable`
  - `drain-read-nonregular`: シンボリックリンク・FIFO・ディレクトリ・読めない権限 → 待たずに `unusable`
  - `sweep-boundaries`: 更新から 24 時間ちょうどは開いたまま、1 ms 後に確定。8 日の 1 ms 前は残り、ちょうどで消える。8 日を過ぎた未確定は、確定せずに消える
  - `sweep-no-extend`: 巡回・確定・結果の反映で印の `updatedAt` が変わらない
  - `sweep-skips-unreadable`: 壊れた JSON・`v:2`・読めないファイル・`drain-read-owner` と `drain-read-times` の例を混ぜても、バイト列も場所も変わらず、`skipped` に数え、`sources` に入らず、ほかは処理する
  - `sweep-locked-other`: 1 つの鍵を別プロセスが持っても、ほかのセッションを処理し、全体が 1 秒以内に終わる。持たれたセッションの `queued` は `sources` に入らない
  - `sweep-write-failure`: 1 件の書き戻しが失敗（`failWrite`）→ その分は `lost`・`finalized`・`sources` に入らず、ほかの分は処理と件数が残る
  - `sweep-lost-count`: 8 日を過ぎた `open`・空報告の `exempt`・`queued`（`shown` あり）は `lost` 3。失敗免除・未表示・`skip`・`sent`・`rejected` を足しても `expired` だけが増える
  - `sweep-twice`: 続けて 2 回・2 プロセスで同時に巡回しても、`lost` と `finalized` の合計は 1 回分
  - `sweep-vs-report`: 鍵を待つ間に報告が届いた印は `reported` になり、`interrupted` で上書きしない
  - `prune-owner-absent`: 予約だけがありセッションのファイルが無い → 予約を外す。期限で印が消えたセッションの予約も外す。印が残る予約は外さない
  - `prune-no-quarantine`: 持ち主が `v:2`・持ち主の合わない内容・予約の索引が壊れている → 予約を外さず、どのファイルも動かさない
  - `prune-quarantined-owner`: 持ち主の隔離ファイルが残る間は、作り直した後も外さない
  - `prune-deadline`: 期限に達したら次の持ち主へ進まず、外した分だけを数える
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 3: 実装する** — 鍵を取った後に `readForDrain` で読み直し、`sweep` の結果が変わったときだけ `writeSession`。件数は書き戻しの成功の後に足す。1 件ごとに失敗を閉じ込め、1 つ始める前ごとに期限を見る。予約の掃除は今の `pruneReservations` の鍵の順（本人 → セッション）と `hasQuarantined` の保留を保つ
- [ ] **Step 4: 通ることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 5: コミット** — `Runtime: 全セッションの巡回と予約の掃除（持ち主・時刻の照合つき）`

### Task 4: 送信役

**Files:**
- Modify: `packages/runtime/src/turn/drain.ts`、`packages/adapters/claude/src/identity.ts`（`ResolveOptions.expectGen`・保留印の取得・確認と、人の発言の側での解除）
- Create: `packages/adapters/claude/src/drain.ts`、`packages/test/fixtures/drain-test-main.ts`
- Modify: `packages/test/fixtures/scenario-world.ts`（`flush` と `send` の両方を `drainUsage` に置き換え、`acked` を消す）
- Test: `packages/test/turn-drain.test.ts`、`claude-drain.test.ts`（新規）、`claude-identity.test.ts`・`turns-scenarios.test.ts`

**Interfaces:**
- Consumes: Task 2 の `buildUsageRequests`・`matchUsageResults`・`applyUsageResult`・`Client.reportUsage`、Task 3 の `sweepSessions`・`pruneAllReservations`・`readForDrain`、3C の `identityStore`・`resolveIdentity`（`force:true`）・`createTransport`・`resolveHookConfig`・`readLockSupport`
- Produces:
  - `ResolveOptions.expectGen?: string` — 世代がこの値と違えば、世代を作らず HTTP 0 回で `unknown: conflict`。保存もこの世代のときだけ通る
  - `IdentityStore.hold(until: number): Promise<Hold | null>`、`type Hold = { name: string; release(): void; fail(): boolean }` — 本人のキャッシュの鍵（`withCacheLock`）の下で、本体が `fresh` / `expired` で印が 1 つも無いことを確かめ、`sending` の印を書く。どれかが違う・鍵の取得や書き込みの失敗なら `null`。`release` は自分の印だけを消す。`fail` は `failed` の印を新しい名前で書き、書けたら自分の `sending` を消す（書けなければ `false` で、`sending` が残る）。通信中は鍵を保持しない
  - `IdentityStore.held(own?: ReadonlySet<string>): boolean` — `own` の名前を除いて、このプロジェクトの印があるか。`drain-hold/` を読めない（無いのは除く）・印が壊れている・一覧にあった印が読むときに消えていた場合も `true`（`failed` への切り替わりと重なりうるため）。書きかけの一時ファイル（`.` で始まる）は数えない
  - `IdentityStore.releasableHolds(now: number): string[]`・`dropHolds(names: string[]): void` — 解いてよい印（`failed` と、`until < now` の `sending`）の名前と、その名前だけの削除。読めない・壊れた印は入れない。消せなければ残る。`resolveIdentity` が `expectGen` の無いときだけ使う（決めること 3 (i)）。呼び出し側（Hook・ターン付き CLI）の変更は要らない
  - `type HoldSet = { names: ReadonlySet<string>; keep(projects: string[]): void; release(): void }` — 1 要求分の保留印。`keep` は、挙げたプロジェクトと起動元のほかの自分の印を消す
  - `type DrainPorts = { url: string; originGen(own?: HoldSet): string | null; targetGen(projectId: string, own?: HoldSet): string | null; identity(expectGen: string): Promise<Identity | null>; offline(): boolean; configUnchanged(): boolean; originMatches(i: Identity): boolean; targetMatches(projectId: string, i: Identity): boolean; hold(projects: string[]): Promise<HoldSet | null>; send(body: UsageRequest["body"], holds: HoldSet): Promise<{ kind: "ok"; results: UsageResult[] } | { kind: "unprocessable" } | { kind: "stop" }> }`
    - `originGen`・`targetGen` は、キャッシュが `fresh` か `expired` で、`own` のほかに保留印が無いときだけ世代を返す。`identity`・`send` のほかは HTTP 0 回
    - `hold` は、起動元と `projects` の重複を除き、起動元から 1 件ずつ取る（鍵は 1 件ごとに放す）。1 件でも取れなければ、取った分を消して `null`
    - `identity` は起動元の印の取得・取得後の照合・後始末を、`send` は印の後始末と 401・403 の無効化を、Adapter の中で行う（`identity` は `null`、`send` は `stop` を返す）
  - `drainUsage(ctx: DrainContext, ports: DrainPorts | null): Promise<{ finalized: number; expired: number; lost: number; pruned: number; sent: number; rejected: number; held: number; requests: number }>` — `ports:null` は巡回だけ
  - `runDrain(io: DrainIo): Promise<void>`（`DrainIo` は `HookIo` のうち `env`・`fs`・`originFs`・`salt`・`now`・`clock`・`fetch`・`diag` と `sweepOnly: boolean`・`appendLog(line: string): void`）
  - 定数 `DRAIN_DEADLINE_MS = 60_000`・`USAGE_REQUEST_MS = 20_000`

順序:
1. 再入の確認 → 設定 → 排他の判定が `ok` と記録済みか（送信役は判定をしない）。どれかが欠ければ何もしない
2. 手元の処理: `sweepSessions` → `pruneAllReservations` → 失った件数が正ならログ 1 行
3. 巡回だけの起動・送信禁止なら終わり → 起動元が `fresh` / `expired` でないか、保留印があれば（`until` を過ぎていても）終わり。世代を控える
4. `sources` から、接続先と対象のキャッシュで絞り、対象の世代を控える → 無ければ終わり（HTTP 0 回）→ 通信失敗の記録があれば終わり
5. 起動元の保留印を取る（取れなければ終わり）→ **取った後に**、残り時間・設定・通信失敗の記録・起動元の世代・自分のほかの保留印を照らし直す（違えば自分の印を消して終わり）→ 控えた起動元の世代で本人を 1 回確かめる → 本人・所属で絞る
6. 20 発言ずつ送る。**各 POST**（個別の送り直しも含む）を次の順で行う
   1. 起動元と対象を手元で照らし、使えない対象の印を外す → 残った分の保留印を取る（取れなければ打ち切り）
   2. **すべて取った後に**、`hold` が返した自分の印だけを除いて、残り時間・設定・通信失敗の記録・起動元の世代と本人・所属・対象の世代と本人・所属・ほかの保留印を照らし、印を `readForDrain` で読み直して同一の発行・`queued`・`shown`・8 日未満を確かめる。起動元・設定・通信失敗・時間の不一致は、自分の印を全部消して打ち切る。対象・印の不一致はその印だけを外し、使わなくなったプロジェクトの保留印を `keep` で消して、残りの印で本文を作り直す（本文は減るだけなので、取り直しは要らない）。残りが無ければ自分の印を消して次の要求へ
   3. 照合と本文の作り直しは同期で行い、`await` を挟まずに `send` を呼ぶ。401・403 なら、起動元と全部の対象に `fail` を呼んでから無効化を順に試す（どちらも 1 つの失敗で止めない）
7. 結果は 1 セッションずつ鍵を取り、`readForDrain` で読み直して反映する。反映は通信しないので、その後に無効化されていても受理の結果は残す。1 件の失敗でほかの反映を止めない

- [ ] **Step 1: 失敗する試験を書く**（HTTP の回数と順、保留の件数、キャッシュの本体と世代のファイルのバイト列を必ず照らす）
  - 正常系と本人
    - `drain-usage-batch`: 例 `usage-batch` の 4 発言が `/me` 1 回と POST 1 回で届き、本文が例と同じ。4 件とも `sent`
    - `drain-identity-once`: 21 発言・3 プロジェクト・422 の切り分けがあっても `/me` は 1 回
    - `drain-anonymous`: 鍵なしでは `/health` 1 回（`/me` 0 回）で送る。`auth_required:true` なら POST 0 回
    - `drain-identity-mismatch`: 本人が違う・所属が違う（`t1` → `t2`、`null` → `t1`、`t1` → `null`）・接続先が違う → `/usage/report` 0 回、印も照合値も変わらない。`null` どうしは送る
    - `drain-key-rotated`: 同じ本人・所属で鍵だけが違い、今の鍵のキャッシュが有効 → 送る
  - 起動元と対象の無効化
    - `identity-expect-gen`: 世代が `expectGen` と違う・無い → HTTP 0 回で、世代のファイルを作らない。`/me` の間に世代が変わる → 保存しない
    - `drain-sweep-only`: 巡回だけの起動では、起動元・対象がどちらも `fresh` に戻っていても HTTP 0 回。確定・破棄・予約の掃除は行う
    - `drain-origin-state`: 起動元が `revoked`・`invalid`・`absent` のそれぞれで HTTP 0 回、`fresh`・`expired` では送る
    - `drain-origin-revoked-other-queued`: 同じ URL と鍵の A・B で A だけを無効にし、B に送信待ちを置いて A から起動 → `/me` 0 回・POST 0 回、A は `revoked` のまま、B の印は `queued`
    - `drain-origin-swept-absent`: 上の例で A の古い本体を掃除した後（`absent`）も同じ
    - `drain-other-project-revoked`: 正常な A から起動し、B だけが `revoked`（と `absent`）→ A の印は送り、B の印は保留
    - `drain-independent-launch`: A が無効でも、正常な B から起動すれば B の印は送り、A の印は保留
    - `drain-resume-after-human`: 無効の後の送信役は 0 回。次の人の発言で `/me` が通った後の送信役で届く
    - `drain-me-race`: `/me` の応答を待つ間に B が失効する → A だけを送る。B が失効して同じ本人・所属で作り直された場合も、その回は B を送らない
    - `drain-origin-regenerated`: 起動元が `/me` の直前・途中に失効する・作り直される → POST 0 回。送信役は本体を書き戻さない
    - `drain-target-identity-changed`: `/me` の後に B のキャッシュの所属だけが変わる → B を保留
    - `drain-me-auth`: `/me` の 401・403 → POST 0 回、起動元を無効にし、次の送信役も 0 回
    - `drain-post-auth`: A・B の印を含む POST の 401・403 → 残りの要求 0 回、A と B の両方が `revoked`、全件 `queued`。次に A・B から起きた送信役も HTTP 0 回。要求に含めていない C は変わらない
    - `drain-post-auth-origin-not-target`: 起動元 A に送る印が無く、B に 20 件（古い）・C に 1 件（新しい）を置く。POST は B だけの 1 回で 401（と 403）→ A と B が `revoked`、C の本体と世代はバイト列も同じ、残りの要求 0 回、21 件とも `queued`。次の回は、A・B から起こすと HTTP 0 回、C から起こすと `/me` 1 回と POST 1 回で C の 1 件だけが届き、B は `queued`
    - `drain-revoke-partial-failed`: 上の例で、世代の置換と削除の失敗を A だけ・B だけ・両方に注入する（`faults.failGenReplace`・`failGenUnlink`）→ 失敗していない側は `revoked`、失敗した側は `fresh` のまま `failed` の保留印が残る。注入を外して A・B・C から起こしても、A・B は HTTP にも要求にも使われず `queued`。POST の代わりに `/me` が 401 で無効化に失敗する場合（`revoke-failed`）も、次の回は HTTP 0 回
    - `drain-hold-release`: 上の失敗の後、新しいキャッシュで `/me` を省いた発言では届かない。キャッシュが切れた後の発言の `/me` が成功すると（保存が `saved` でも `same` でも）印が消え、次の送信役で届く。その `/me` が 401・500・時間切れ・保存の競合なら残る。ターン付き CLI の `/me` の成功でも消える。成功・422・500・時間切れの POST の後は、自分の保留印が残らない。別のプロジェクトの印は消さない
    - `drain-hold-human-overlap`: 起動元 A から B への POST の応答を待つ間に、B の Hook の `/me` が成功して本体の版を更新する → POST が 403 → B の無効化が失敗（`failGenReplace`・`failGenUnlink`）→ B は新しい版の `fresh` でも保留のまま。A・B・C から起こしても B の印を含む POST は 0 回、B からは `/me` も 0 回。Hook の `/me` を 403 より前に始めて後に終える場合も同じ。その後に始めた `/me` の成功で初めて届く
    - `drain-hold-crash`（プロセス）: POST の送信の後・403 の受信の後で `failed` を書く前、のそれぞれで SIGKILL → `sending` が残る。`until` の前後とも、次の送信役は HTTP 0 回（時間だけでは解けない）。`until` の前（ちょうどを含む）に始めた人の `/me` の成功では残り、後に始めた成功で消える
    - `drain-hold-fail-write`: 403 の後の `failed` の書き込みと無効化がどちらも失敗する → `sending` が残り、`drain-hold-crash` と同じに扱う。人の照合の成功の後に印の削除が失敗すれば、保留のまま
    - `drain-hold-recheck`: A の印を取った後、B の鍵を待つ間に変化を起こす（`faults.beforeHold` で順を固定する）。起動元 A・対象 A と B で A が失効 → POST 0 回、自分の印は残らず、全件 `queued`。起動元 C・対象 A と B で A が失効 → A の印を外し、B だけの POST 1 回（A の発言が本文に無い）。待つ間に、設定の変更・通信失敗の記録・60 秒の期限・起動元の作り直し（同じ本人・所属で世代だけ違う）→ POST 0 回。B の所属の変更・B の印の 8 日の到達 → その分だけ外す。変化が無ければ、自分の印に止められずに送る
    - `drain-hold-recheck-me`: 起動元の鍵を待つ間に、起動元の失効・設定の変更・期限の到達 → `/me` 0 回、自分の印は残らない
    - `drain-hold-write-failure`: 保留印の書き込みを失敗させる → `/me` の前なら HTTP 0 回、POST の前なら POST 0 回で、全件 `queued`。2 件目のプロジェクトだけが書けない場合は、1 件目の自分の印も消える。無効化の失敗を同時に注入しても同じ
    - `drain-hold-race`: 2 つの送信役が事前確認を通過した後、先行側が保留印を取得。後続側は取得時の再確認で止まり、同じプロジェクトの `/me`・POST・本人の書き戻しは 0 回。途中まで取得した他の印だけを取り消し、先行側の 401・無効化失敗後も保留を解除しない
    - `drain-hold-unreadable`: 壊れた印・読めない `drain-hold/` → そのプロジェクトは起動元にも対象にもしない。人の照合の成功でも消えない。一時ファイルだけなら止めない
    - `drain-config-changed`: `/me` の後に接続先・鍵・プロジェクトを変える → POST 0 回
  - 422・期限・失敗
    - `drain-422-split`: 3 件のうち 1 件だけが単独でも 422 → POST は 4 回、2 件 `sent`・1 件 `rejected`。切り分けの途中の 500 で打ち切り、残りは `queued`
    - `drain-422-single`: 初めから 1 件の要求が 422 → POST 1 回で `rejected`
    - `drain-422-max`: 20 件のまとめが 422 → POST 21 回で 20 件 `sent`。個別の本文の中身は、まとめたときの各発言と同じ
    - `drain-422-generation`: 個別送信の 1 件目の後に、起動元の世代が変わる → 2 件目以降 0 回。対象 B の世代だけが変わる → B の分だけ送らず、A の分は続ける
    - `drain-stop-codes`: 404・405・413・429・500・503・時間切れ・3xx → 20 件でも POST 1 回で終わり、全件 `queued`（**500 を 422 のように切り分けない**）
    - `drain-malformed-200`: Review Focus 3 の 3 種で全件 `queued`
    - `drain-offline`: 通信失敗の記録がある 30 秒は 0 回。`/me` の接続失敗で記録する
    - `drain-deadline`: 1 要求の期限は残りと 20 秒の短い方。60 秒に達したら次の要求を始めず、残りは `queued`
    - `drain-expire-before-send`: 起動の後、POST の前（個別送信の途中も）に 8 日に達した印を送らない
  - 照合と反映
    - `drain-mixed-results`: accepted・rejected・欠落・逆順・未知の組を混ぜ、印ごとに `sent`・`rejected`・`queued`。次の回は欠落した 1 件だけを、同じ内容で送る
    - `drain-lost-response`: 受理の後に接続を切る → 次の回に各発言を同じ内容で送り（間に増えた発言があり、まとまりが変わっても同じ）、スタブの受理は印ごとに 1 件
    - `drain-mark-locked`: 受理の後に別プロセスが鍵を持つ → `queued` のまま。次の回で `sent`、受理は 1 件
    - `drain-mark-recheck`: 応答を待つ間に、ファイルが持ち主の合わない内容・`utterance` の違う発行に置き換わる → 反映せず、バイト列も変わらない
    - `drain-mark-failure-isolated`: 3 セッションのうち 1 つの反映の書き込みが失敗 → ほかの 2 つは `sent`
    - `drain-concurrent`: 送信役 2 つが同じ印を送る場合、重複して数えず受理は印ごとに 1 件。別のケースとして、双方が送信を見送る順も固定して試す。起点の違う送信役 A（プロジェクト P）・B（プロジェクト Q）が、同じ候補（P と Q の印）を集める。両方が収集と `/me` を終えた後、POST の前に A が P、B が Q の保留印を取り、次に A が Q、B が P を取りに行く（2 件目の取得直前の `faults.beforeHold` で双方が最初の印を取るまで待つ。2 件目の取得に失敗して鍵を放した後、自分の印を消す前に、試験用の `faults.beforeHoldCleanup` で双方の失敗が揃うまで待つ。どちらの待機にも時間制限を設ける）→ 互いに取れず双方が見送り、POST 0 回・受理 0 件、全件 `queued`、保留印は残らない。次に送信役を 1 つだけ起動すると、印ごとに 1 件ずつ受理される
  - 対象の選び方
    - `drain-skip-matrix`: 作成時の禁止 × 送信時の禁止の 4 通り。作成時だけの印は、別プロジェクトの送信役からも送らない。送信時の禁止では巡回だけ行い HTTP 0 回で、解除すると届く
    - `drain-unshown-stop-none`: 発行して `afterWrite` を呼ばず、Stop（find を促す）→ none → Stop（`forced`・`queued`）→ 巡回 → 利用報告 0 件・HTTP 0 回
    - `drain-shown-late`: 確定の後に `afterWrite` が済んだ印は、次の回で送る
    - `drain-nothing`: 対象が無ければ HTTP 0 回。`shown` の無い印だけでも 0 回
    - `drain-skipped-not-collected`: 巡回で鍵を取れず飛ばしたセッションは、その直後に鍵が空いても、その回は送らない
    - `drain-corrupt-mixed`: 持ち主の合わない・時刻の壊れた・`v:2` のファイルを混ぜても、正常な印だけを送り、壊れた分のバイト列は変わらない
    - `drain-prune-local`: 送信禁止・候補なし・通信失敗の記録あり・巡回だけの起動のそれぞれで、持ち主の無い予約が外れ、HTTP 0 回
    - `drain-expired-log`: 未送信の損失 2 件で 1 行（`count:2`、0600）。送信済み・`skip`・未表示だけの破棄、書き戻しの失敗、2 回目の巡回では 0 行。ログと診断に印・本人・パス・鍵・URL が無い
    - `drain-worker`・`drain-lock-unsupported`: 状態も予約も HTTP も変わらない
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: `scenario-world.ts` を置き換える** — `flush` と `send` の**両方**が本物の `drainUsage` を呼び、違いは受け手の応答（受理・受理の後の切断）だけにする。受理の数は受け手、送付済みは状態の `send` で数える。例 `turns.json` の期待は変えない
  - `response-lost`（既存）: `send` の受理後の時間切れの後も `queued` で、次の `send` で `sent`、受理は 1 件
  - `scenario-drain-real`: `scenario-world.ts` に `acked` も、自前の `sweep`・`buildUsageRequests` での送信も残っていない。`flush` と `send` がどちらも `drainUsage` を通る
- [ ] **Step 5: 通ることを確かめる** — Run: `cd packages && npm test`。Expected: 全件 PASS、skip 0
- [ ] **Step 6: コミット** — `Adapter: 利用報告の送信役（起動元と対象の照合・422 の切り分け・結果の反映）`

**保証の限界（保留印）:** 保留印の消失・残留と、送信役の外で発生した失敗を区別する。

- 起点の違う送信役が同時に動くと、保留印を取り合って双方がその回を見送ることがある（`drain-concurrent`）。印は `queued` のまま、次の起動で送る
- 無効化も保留印も書けない状態では、通信の前に止まる。`sending` を書けた後に書けなくなっても、その印が残る。印が後から失われた場合（手での削除、電源断で書き込みが残らないなど。⚠️未検証）は抑止も失われる
- 通信中の強制終了で `sending` が残ると、認証失敗がなくても、`until`（長くて約 65 秒）を過ぎてから始めた人の発言の側の照合が成功するまで、送信が遅れる。キャッシュが新しい間は `/me` を呼ばないので、失敗の後の解除にも最長 5 分と次の発言までかかりうる。8 日を超えて続けば破棄される（過少に数える側）
- `until` は状態の時計で比べる。時計が戻れば解除が遅れ、大きく進めば通信中の `sending` が早く解けうる。その場合も、401・403 を受ければ `failed` を新しく書くので、抑止が失われるのは `failed` の書き込みと無効化も失敗したときだけ
- 印の破損・読み取り不能は、手で消すまで保留する（掃除は 3F）
- Hook の側（`/context`・状態表示）の 401・403 で無効化に失敗した場合は、その回に送信役を起こさないだけで、保留印は無い。後の送信役が `/me` を通れば POST を 1 回送りうる（そこで 401・403 なら `failed` の印が残る）

---

### Task 5: 編集の記録の組み立て

**Files:**
- Create: `packages/runtime/src/edit.ts`
- Modify: `packages/client/src/client.ts`
- Test: `packages/test/edit-record.test.ts`（新規）、`client.test.ts`

**Interfaces:**
- Produces:
  - `isExcludedFile(filename: string): boolean`（**マスク前**のファイル名を渡す）
  - `type EditStoreBody = { content: string; headline: string; type: "work"; importance: 0.3; scope: "project"; scope_id: string; category: string; tags: [string, ...string[]]; scenes: ["build"]; source: "hook:post-edit"; session_id: string; metadata: { file: string; filename: string; extension: string; directory: string; action: "edit"; user: string; team_id: string } }`
  - `buildEditRecord(i: { maskedPath: string; projectId: string; sessionId: string; user: string; teamId: string | null }): { ok: EditStoreBody } | { skip: "invalid-path" | "metadata-limit" }`（マスク後のパスが空・絶対パスでない・ファイル名が空・対になっていないサロゲートなら `invalid-path`、`metadata` が 2,048 バイトを超えれば `metadata-limit`）
  - `Client.storeEdit(body: EditStoreBody): Promise<StoreResult>`（`store` の入力は変えない）

- [ ] **Step 1: 失敗する試験を書く**
  - `edit-legacy-parity`: 下の一覧を、本物の `.claude/hooks/post-edit.sh`（一時 HOME・ループバックのスタブ）と `buildEditRecord` の両方に通し、`POST /store` の本文を照らす。**legacy のタグが空でない種類は全項目が一致**する。legacy が `tags:[]` を送る種類（`c h cpp hpp cc cxx`・拡張子なし・知らない拡張子）は、**`tags` だけを意図した差として外し**、ほかの全項目が一致する。`tags` が空になる種類の一覧は試験に書き、増減すれば落ちる。拡張子は `py js ts tsx jsx vue go rs rb java kt kts swift php sql css scss sass less html htm md yaml yml json sh c h cpp hpp cc cxx` と `Dockerfile`・拡張子なし・知らない拡張子。ディレクトリは分類の `case` の各行と、2 行に当たるもの（先の行が勝つ）
  - `edit-tags-nonempty`: `a.c`・`a.h` → `["c"]`、`a.cpp`・`a.hpp`・`a.cc`・`a.cxx` → `["cpp"]`、`README`・`Makefile`・`b.other` → `["file-edit"]`。上の一覧のどれでも `tags` が空にならない
  - `edit-name-corpus`: 空白・引用符・波括弧・改行・タブ・U+0085・U+2028・U+2029・絵文字。見出しが 80 コードポイントちょうど・81（先頭を削って `…`）。改行を含む名前は、シェルの `$(…)` が末尾の改行を落とす差があれば、差として一覧に書く
  - `edit-excluded`: `.env`・`.env.local`・`a.pem`・`a.key`・`credentials.json`・`secrets.yaml`・`my-secret.txt`・`aws_credential_x` は除外。`.environment`・`key.ts`・`monkey` は除外しない
  - `edit-mask-all-fields`: 検出対象がディレクトリ・ファイル名・拡張子・区切りをまたぐ位置にあるとき、本文の JSON 全体に元の値が無い
  - `edit-mask-path-invalid`: マスク後の値が空・相対パス・`/`・`/a/`・対になっていないサロゲート → `invalid-path`
  - `edit-metadata-limit`: 2,048 バイトちょうどは送り、2,049 は `metadata-limit`（日本語のパスで数える）
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 3: 実装する** — 分類とタグは `post-edit.sh` の `case` の順をそのまま表にし、空になる種類だけ上のタグを足す
- [ ] **Step 4: 通ることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 5: コミット** — `Runtime: 編集の記録の組み立て（legacy と同じ分類、タグは必ず付ける）`

### Task 6: PostToolUse・PreCompact・SessionEnd

**Files:**
- Modify: `packages/adapters/claude/src/input.ts`・`config.ts`・`hook.ts`、`packages/runtime/src/turn/handle.ts`（`checkEditOrigin`）・`store.ts`（`peekRoute`）
- Create: `packages/adapters/claude/src/edit.ts`
- Test: `packages/test/claude-input.test.ts`・`claude-edit.test.ts`（新規）・`claude-process.test.ts`

**Interfaces:**
- Consumes: Task 5 の `isExcludedFile`・`buildEditRecord`・`Client.storeEdit`、3C の `readOriginRecord`・`lockSupportFor`・`identityStore`・`RouteContext`
- Produces:
  - `parseHookInput` が 3 つのイベントを返す: `{ kind: "file_changed", tool, path }`・`{ kind: "context_compacting" }`・`{ kind: "session_ended" }`。`Edit`・`Write` 以外と失敗の応答は `skip:"unsupported-event"`、パスが空・文字列でない・絶対パスでない・対になっていないサロゲートは `skip:"invalid-input"`
  - `HookConfig.autoSummary: boolean`・`HookConfig.backupEnabled: boolean`
  - `peekRoute(p: StatePaths, index: string): { kind: "ok"; value: RouteState } | { kind: "absent" } | { kind: "unusable" }`（隔離しない）
  - `checkEditOrigin(rc: RouteContext): Promise<"ok" | "mismatch" | "unavailable">` — 経路の鍵の中で `peekRoute` と `readOriginRecord` を読むだけで、何も書かない。両方とも無ければ `ok`。どちらかの起点が今と違えば `mismatch`。あるのに読めない、起点の値を持たない経路しか無い、鍵を取れない場合は `unavailable`
  - `recordEdit(io: HookIo, cfg: HookConfig, event: EventV1, deadline: number): Promise<void>`
  - 定数 `EDIT_STORE_MS = 3_000`

順序: 再入 → 入力（失敗の応答）→ 元のファイル名で除外 → 設定 → 自動要約が有効なら終わり → 排他の確認（`lockSupportFor`）→ キャッシュの状態と無効化の世代を控える（`revoked`・通信失敗の記録なら終わり）→ マスク → 本人か git の email → 本文 → `checkEditOrigin`（鍵を放す）→ **直前の照合**（設定・鍵・起点・プロジェクト・自動要約・無効化の世代・通信失敗の記録が控えたときのまま）→ `POST /store`。どこで止まっても保存 0 回。

- [ ] **Step 1: 失敗する試験を書く**
  - `edit-once`: 成功で HTTP は `POST /store` の 1 回だけ、出力なし。セッション・経路・予約・起点の記録・隔離のファイルは増えず変わらない（塩・排他の判定・鍵のファイルを除く）
  - `edit-response-shapes`: Write の公式例（`filePath` と `type` があり `success` が無いオブジェクト）・Edit の同じ形・`tool_response` の欠落 → 保存 1 回。文字列・`success:false`・`is_error:true` → 0 回
  - `edit-not-applied`: `PostToolUseFailure`・`Read`・`MultiEdit`・除外ファイル・ワーカー内 → HTTP 0 回
  - `edit-auto-summary`: 環境変数（`1`・`true`・`yes`・`0`・空・`TRUE`）× 設定（`true`・`false`・無し・2 行）で、保存の有無が、**隔離先へコピーした** `on-auto-summary.sh stop` が偽のワーカーを起こすかどうかのちょうど逆になる
  - `edit-exclude-before-mask`: `credentials.json` を、マスクが別の名前に変える設定でも 0 回で、マスクの呼び出しも 0 回
  - `edit-origin-mismatch`: 起点 A に固定した `session_id` の編集が起点 B から来る（経路だけ・起点の記録だけ・両方に A がある 3 通り）→ 保存 0 回。B の設定は開始時と直前で同じ
  - `edit-origin-unreadable`: 経路か起点の記録が壊れている・未知の版・リンク・読めない → 0 回で、バイト列も場所も変わらない
  - `edit-origin-first`: どちらの記録も無い会話 → 1 回保存し、記録は作られない
  - `edit-origin-readonly`: 経路の鍵を別プロセスが持つ・排他が使えない → 0 回。`POST /store` の間に別プロセスが経路の鍵を取れる
  - `edit-no-retry`: 受理後の切断・500・時間切れ・422 → 1 回だけ。次の編集・送信役・SessionStart でも前の分を送らない
  - `edit-held`: `revoked`・通信失敗の記録 → 0 回。401・403 → 1 回で無効にする
  - `edit-mask-failure`: マスクの例外・空・相対パスの戻り値 → 0 回。診断に元の値が無い
  - `edit-config-changed`: マスクの間と git の email の取得の間のそれぞれで、接続先・鍵・起点・プロジェクト・自動要約の有効化・無効化の世代が変わる → 0 回
  - `edit-user-team`: 個人の鍵・匿名・共有の管理者キー × `fresh`・`expired`・`absent` で、決めること 10 の値（本人と所属を使うのは `fresh` だけ）
  - `compact-end-noop`: PreCompact・SessionEnd は、**呼ばれても**、要約の有効・無効に関わらず、出力・HTTP・起動・状態の変更が 0。プロセスの起動から終了まで 1.5 秒以内
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 3: 実装する** — PreCompact・SessionEnd は設定の解決より前に終える。編集は `handle` を通さず、上の順序で行う
- [ ] **Step 4: 通ることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 5: コミット** — `Adapter: 編集の記録を保存し、PreCompact・SessionEnd では何もしない`

### Task 7: 裏の起動（送信役とバックアップ）

**Files:**
- Create: `packages/adapters/claude/src/spawn.ts`
- Modify: `packages/adapters/claude/src/hook.ts`、`packages/test/fixtures/hook-test-io.ts`
- Test: `packages/test/claude-spawn.test.ts`（新規）・`claude-hook.test.ts`・`claude-process.test.ts`

**Interfaces:**
- Consumes: Task 4 の `drain-test-main.ts`、Task 6 の `HookConfig.backupEnabled`
- Produces:
  - `HookIo.spawnBackground(kind: "usage" | "usage-sweep" | "backup"): void`（`usage-sweep` は巡回だけの送信役）
  - `backgroundCommand(kind, o: { execPath: string; drainEntry: string; globalDir: string }): { file: string; args: string[] }` — usage は `[drainEntry, "drain"]`、usage-sweep は `[drainEntry, "drain", "--sweep-only"]`、backup は `python3` と `[<globalDir>/hooks/memory-backup.py, "--if-older-than-hours", "24", "--quiet"]`
  - `spawnDetached(cmd: { file: string; args: string[] }, o: { env: NodeJS.ProcessEnv; cwd: string }): void`（`cwd` は `globalDir`。`error` を受けて捨てる）

起こす所は 1 イベントに 1 か所:
- 人の発言: 確定があれば usage。その発言の `/context`・互換 GET・状態表示が 401・403 なら usage-sweep。**無効化を記録できなければ 0 回**（状態表示の無効化の失敗も含む。今の `hook.ts` は `comm.state.aborted` しか見ない）
- Stop: 確定があれば usage
- SessionStart: 後半の処理の成否・`Effect.enqueue` の有無に関わらず、処理が終わった後（確定の保存の後）に usage を 1 回。バックアップは設定を解決した直後に、独立して起こす

- [ ] **Step 1: 失敗する試験を書く**
  - `start-spawns`: startup・resume・clear・compact のそれぞれで usage 1 回。本人のキャッシュが無い・起点が違う・鍵を取れない場合も同じ。要約は 0 回
  - `start-one-usage`: **startup と clear のそれぞれ**で、後半が報告済みの印を確定する（`Effect.enqueue` も usage を返す）→ 起動は合計 1 回で、起動の時点で印はディスク上で確定している。起こす処理が例外を投げても、終了 0 で 2 回目を試さない
  - `start-backup-conditions`: Python のファイルがあるときだけイベントごとに 1 回。`memory_backup_enabled: false`・`ISAC_SKIP_BACKUP=1`・ファイルなし → 0 回。usage の起動が失敗しても 1 回
  - `start-skip-none`: ワーカー内・設定の誤り・マスクなし → どちらも 0 回
  - `start-lock-unsupported`: 排他が使えない → バックアップ 1 回、usage 0 回
  - `spawn-detached`（プロセス）: 子が 3 秒動いても Hook の終了が待たされず、子の標準入出力が Hook のものでない。子の引数に鍵・URL・参照・発言が無い。終わりに子が残っていない
  - `spawn-missing-binary`: 起動先が無くても終了 0・標準出力は同じで、確定は残る
  - `context-auth-sweep-only`: 前の報告を確定する発言で、`/context`・互換 GET・状態表示のそれぞれが 401（と 403）→ usage-sweep 1 回・usage 0 回。起きた送信役の HTTP は 0 回、印は `queued`。`/me` の 401 では確定も起動も 0 回
  - `context-auth-then-success`: 上の子が動き出す前に、次の発言の `/me` と `/context` が成功してキャッシュが `fresh` に戻る → 先の子は HTTP 0 回のまま。その後の通常の起動で届く
  - `revoke-failed-no-spawn`: `/context` と状態表示の 401 で、世代の置換も削除も失敗する → usage・usage-sweep とも 0 回
  - `backup-age`: 本物の `memory-backup.py` を偽の `docker` で流す（写しの置き場は一時ディレクトリ、`time.time` を固定）。86,399 秒 → **Python 1 回・`docker` 0 回**。ちょうど 86,400 秒 → Python 1 回・`docker inspect` 1 回
  - `backup-stopped`: 24 時間以上で、偽の `docker inspect` が停止中を返す → `inspect` の後は呼ばれず、写し 0 個、`memory-backup.log` に 1 行
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 5: コミット** — `Adapter: 送信役とバックアップを裏で起動する（1 イベントに 1 回）`

### Task 8: 要約の登録との同時実行と、再生の比較

**Files:**
- Modify: `packages/test/fixtures/replay-v1.ts`・`replay-v1-adapt.ts`、`packages/test/replay-v1.test.ts`
- Modify: `tests/replay/expectations.json`（R091・R094・R097 の `reason` だけ）、`docs/superpowers/specs/2026-12-14-agent-runtime/replay-p03a.md`（同じ 3 行と、見つかった差の表）
- Create: `packages/test/claude-registrations.test.ts`

**Interfaces:**
- Consumes: Task 4〜7 のすべて。**隔離先へコピーした** `on-auto-summary.sh` と、隣と global の両方に置いた、引数を記録するだけの偽のワーカー

- [ ] **Step 1: 同時実行の試験を書く** — v1 の Hook（束ねた入口）と、コピーした `on-auto-summary.sh` を、v1 が先・要約が先・並列の 3 通りで動かす。**登録の数・Hook の呼び出しの数・ワーカーの起動の数を、別々の記録で数える**
  - `reg-isolated`: 使うシェルが一時ディレクトリの中のコピーで、バイト列は本物と同じ。隣と global のワーカーはどちらも偽物。全部の試験の後、本物の `auto-summary-worker.py` を指す起動の記録が 0
  - `reg-stop`: 報告なし・報告済み・`stop_hook_active:true`・要約無効の各場合で、ワーカーの起動が 1・1・0・0 回。v1 の block と確定は 3 通りで同じ。v1 からのワーカーの起動は 0 回
  - `reg-compact-end`: PreCompact・SessionEnd で、要約の Hook の呼び出し 1 回ずつ・ワーカー 1 回ずつ。v1 は呼ばれても副作用 0
  - `reg-start`: SessionStart で、要約の Hook の呼び出しは登録の数だけあり、ワーカーの起動は 0 回。usage 1 回、バックアップ 1 回
  - `reg-edit`: 要約が有効なら保存 0 回、無効なら 1 回（ワーカーの起動は PostToolUse では常に 0 回）
  - `reg-worker`: ワーカー内では全イベントで起動・保存・送信 0 回
- [ ] **Step 2: 再生の範囲を広げる** — `OUT_OF_SCOPE` から理由が「3D」の行（`summary-and-edit` の 19、送信の 6）をすべて外し、SessionStart の `spawns` も比べる。残る理由は 3F だけ
  - `replay-v1-scope-3d`: `OUT_OF_SCOPE` に理由が「3D」の行が無い
  - `replay-v1-usage`: 起動の対応（`memory-report-send.sh` ↔ 送信役）と、`turns` を（`session_id`, `turn`）で並べた本文を照らす。`/me`・`/health` の追加は本人の再照合として別に数える
  - `replay-v1-edit`: 台本の編集の手順（R210・R213 ほか）で、`/store` の本文の全項目を照らす。`/health`・`/projects/suggest` が無いことは「通信削減」の差。台本のファイルの種類ではタグの差が出ない
  - `replay-v1-backup-reasons`: `memory-backup.py` の起動を引数まで照らす。R091（`backup-placed`）は台本が `memory-backup.py` を置いた手順（Python の起動は 1 回）、R094（`backup-skipped`）は台本の環境変数が `ISAC_SKIP_BACKUP=1`、R097（`backup-disabled`）は設定が `memory_backup_enabled: false` で、`expectations.json` の `reason` と `replay-p03a.md` の行がその条件を書いている
  - **理由の誤りを直す**: R094 の「24 時間たっていなければ起こさない」は誤りで、この手順は `ISAC_SKIP_BACKUP=1` だから起こさない。隣の R097 の理由（「`ISAC_SKIP_BACKUP=1` なら起こさない」）も、台本では `memory_backup_enabled: false` の手順なので、あわせて直す（この計画の修正で見つけた分）。R091 の「道具があり 24 時間たっていればバックアップを 1 回起こす」も、同じ理由の誤りとして直す。道具（`memory-backup.py`）があり、無効にする指定が無ければ Python を 1 回起こす。24 時間は起動の条件ではなく、Python の中で Docker を呼ぶかの条件。24 時間の境界は台本では試さず、`backup-age` で試すことを添える。台本・golden・分類（`class`）は変えない
  - `replay-v1-accepted-diffs`（既存）: 承認済みの差は R184 の 1 件のまま
  - 見つかった差は、承認されるまで `ACCEPTED_DIFFS` に入れず、`replay-p03a.md` に表で書いて Astra に確認する
- [ ] **Step 3: 通ることを確かめる** — Run: `cd packages && npm test`、`bash tests/test_hooks.sh`（legacy の再生の `--check`）。比較が効いていることを、送信役の起動を 2 回にする・`importance` を 0.4 にする変異で確かめて戻す
- [ ] **Step 4: コミット** — `テスト: 要約の登録との同時実行と、送信・編集・バックアップの再生の比較`

### Task 9: 本物の Memory Service での確認

**Files:**
- Create: `tests/test_agent_drain.py`（`tests/test_agent_roundtrip.py` と同じく、認証ありの試験用の Memory Service とビルド済みの packages を使う）
- Create: `tests/docker-compose.agent-drain.yml`（送信役の試験専用のサービス `memory-test-drain`。8202 番）
- Modify: `tests/run_all_tests.sh`（下の「サービスの版の固定」）、`tests/README.md`（8202 番・固定した版・`--pytest-only` に入る試験）

- [ ] **Step 1: 試験を書く** — 試験の中で送信役と Hook の試験用の入口を esbuild で一時ディレクトリに束ね、別プロセスで起動する（一時 HOME、試験で作ったユーザーの鍵）。**ホスト側とサービス側の Node の版を別々に記録し、試験の出力に書く。**
  - **環境の前提（試験の前に決める）:** `test_agent_drain.py` が使うサービスだけを、試験専用のコンテナで Node **24.24.0** に固定する。これは試験環境の指定で、最低対応版は未確定。`memory-service/`（Dockerfile・compose・ソース）は変えず、既存の試験用のサービス（8200・8201。動くタグ `node:24-bookworm-slim`）と、それを使う試験もそのままにする。24.0.0 のサービスは別件で、ここでは試さない。ホスト側の 24.0.0 の試験は Task 10 で維持する
  - **サービスの版の固定**（`run_all_tests.sh`。`RUN_API` のときだけ）:
    1. 定数 `DRAIN_SERVICE_NODE="24.24.0"` を 1 か所に置く。一時ディレクトリに、製品の Dockerfile の `FROM` のタグだけを置き換えた写しを作り、`ISAC_TEST_DRAIN_DOCKERFILE` で compose に渡す。置き換わった行が `FROM` の行数と同じでなければ、起動せずに失敗にする（製品の Dockerfile の書き方が変わったときに、固定が黙って外れないようにするため）

       ```bash
       sed -E "s/^FROM node:24-bookworm-slim( |\$)/FROM node:${DRAIN_SERVICE_NODE}-bookworm-slim\1/" \
         "$PROJECT_DIR/memory-service/Dockerfile" > "$ISAC_TEST_DRAIN_DOCKERFILE"
       ```

    2. `COMPOSE` に `-f "$PROJECT_DIR/tests/docker-compose.agent-drain.yml"` を足す（相対パスの基準は、先頭の `-f` がある `memory-service/`）。`memory-test-drain` は `build.context: .`・`build.dockerfile: ${ISAC_TEST_DRAIN_DOCKERFILE:?}`・`127.0.0.1:8202:8000` で、ほかは `memory-test-auth` と同じ環境変数とヘルスチェック、専用のコンテナ名とボリュームにする。`TEST_SERVICES` と事前の pull に足し、8201 と同じく `auth_required: true` まで待つ。後始末は今の `down -v` が消すので、写しの Dockerfile はその後に消す
    3. 起動の後に `docker exec isac-memory-test-drain node -p process.versions.node` で実測し、`ISAC_TEST_SERVICE_NODE`（実測）・`ISAC_TEST_SERVICE_NODE_EXPECTED`（定数）・`ISAC_TEST_URL=http://localhost:8202` を付けて、`test_agent_drain.py` を独立した `pytest` で流す（結果も 1 行分ける）。CI も同じ `--pytest-only` のジョブで通るので、`test.yml` は変えない。`--coverage` の集計にはこのサービスの分を入れない
    - 確かめたこと: ✅ `node:24.24.0-bookworm-slim` は取得元にある（amd64・arm64）。✅ 上の `sed` は今の Dockerfile の 2 行だけを変える。✅ 同じ形の compose を `docker compose config` で重ねて解釈できる。⚠️ ビルドと起動は未検証（実装のときに確かめる）
    - 版を変えるときは、その版で同じ単独の POST の正常動作を先に確かめてから、定数を変える
  - **最初の要求の前の確認:** `test_agent_drain.py` の中に、版を照らす専用の fixture `drain_service_version`（`scope="session"`・`autouse=True`）を置く。この試験は独立した `pytest` で流すので、ほかの試験には効かない。`tests/conftest.py` の `test_users` は `scope="session"` でユーザーを作る HTTP を送るため、module の fixture では版の確認が後になる。順序は autouse と scope に任せず、依存でも固定する: このファイルで `admin_client` を同じ名前の session の fixture（元の `admin_client` を受け取って返す）で上書きし、`drain_service_version` に依存させる（`drain_service_version` → `admin_client` → `test_users` → 各試験の準備。✅ 既存の `conftest.py` を使った最小例で、版一致時はユーザー作成の模擬 POST が 2 回、不一致時は 0 回。⚠️ 実装後の通し試験は Step 2 で行う）。版を照らす値は環境変数だけで、HTTP は使わない。24.0.0・版不明・指定版との不一致なら、`環境不一致: サービスの Node は <実測版>、指定は <指定版>（3D の製品の失敗ではない）` で fixture を失敗にする（pytest の ERROR。試験本体の FAILED と分かれる。PASSED にも SKIPPED にもしない）
  - `test_service_node_requirement`（判定の関数だけを試し、サービスを使わない）: 指定も実測も `24.24.0` なら可、どちらも `26.14.0` でも可。実測が指定と違う・どちらも `24.0.0`・空・形の違う値は環境不一致
  - `drain-service-version-first`（手順で確かめる。Step 2）: 版が不一致の実行で、ユーザーの作成を含めて HTTP が 0 件
  - `test_drain_usage_batch`: 4 発言が `GET /usage/daily` に入り、2 回起動しても増えない
  - `test_drain_oversized`: 4 場面・matched 500・items 100・20 発言。まとめた要求は 422 で保存 0、1 発言ずつで 20 件とも受理される（要求は 1 + 20 回）。先頭の 1 件を送り直しても集計が変わらない
  - `test_drain_team_changed`: 報告の確定の後に利用者の所属を変えると送らず、戻すと届く
  - `test_edit_store`: 編集の記録が受理され、`source`・`session_id`・`scenes`・分類・タグが読める
  - `test_edit_store_tags_without_warning`: `a.ts`・`README`・`a.c`・`b.other` のどれでも応答の `warnings` が空で、タグが `javascript`・`file-edit`・`c`・`file-edit`
- [ ] **Step 2: 流す** — Run: `bash tests/run_all_tests.sh --pytest-only --strict`。Expected: 全件 PASS、SKIPPED 0。先に、送信役の `/me` の照合を外す変異で `test_drain_team_changed` が落ちることと、`run_all_tests.sh` が渡す `ISAC_TEST_SERVICE_NODE_EXPECTED` だけを一時的に `24.0.0` にすると、環境不一致の ERROR（終了値 0 でない）になることと、ユーザーの作成（`POST /admin/users`）を含めて要求が 1 つも送られないことを確かめて戻す。HTTP の 0 件は、`ISAC_TEST_URL` を受けた要求を数えるだけのループバックのスタブに向けて確かめる（`drain-service-version-first`。`pytest tests/test_agent_drain.py` を直接流す）
- [ ] **Step 3: コミット** — `テスト: 送信役と編集の記録を本物の Memory Service で確かめる`

### Task 10: 文書・変異の確認・全体の試験

**Files:**
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/` の `verification-p03.md`（「3D の結果」と 3E・3F への引き継ぎ）・`interfaces/events.md`（`shown`・`send` の値・結果の照合・保留の条件・巡回だけの起動）・`03-hook-typescript.md`（§3・§4 の差、§9.6 の更新、確定した決めること）・`replay-p03a.md`（比較の範囲と差）・`README.md`（進捗の 1 行）
- 読む: `CLAUDE.md`・`docs/TEST_DESIGN_GUIDE.md`（全文。直す所があれば直す）

- [ ] **Step 1: 結果を書く** — ✅検証済・⚠️未検証 を付ける。**ホスト側** Node 26・24.24.0・24.0.0 での `packages` の試験、サービス側の Node の版（環境不一致で止まった実行は、製品の試験の結果に数えない）、HTTP の回数の表、`afterWrite` を足した後の Hook の時間の再計測（`measure-hook.mjs`）、macOS は未検証
- [ ] **Step 2: 変異の確認** — 1 か所ずつ壊し、関係する試験が時間切れ付きで落ちることを確かめて戻す
  1. `buildUsageRequests` の `shown` の条件を外す（`usage-unshown-excluded`・`drain-unshown-stop-none`）
  2. 標準出力に書く前に `shown` を付ける（`shown-after-write`・`shown-epipe`）
  3. none の成功で `shown` を付ける（`shown-by-operation`・`drain-unshown-stop-none`）
  4. `sameIssue` から `utterance` の照合を外す（`shown-other-issue`・`usage-apply-idempotent`）
  5. `writeStdout` の `error` のリスナーを外す（`shown-epipe`）
  6. 送信役の `/me` をキャッシュで済ませる（`drain-identity-mismatch`）
  7. 起動元の状態の確認を外す（`drain-origin-revoked-other-queued`・`drain-origin-swept-absent`）
  8. `--sweep-only` を無視する（`drain-sweep-only`・`context-auth-then-success`）
  9. `expectGen` を渡さない（`drain-origin-regenerated`）
  10. POST の直前の世代の照合を、個別送信だけ外す（`drain-422-generation`）
  11. 印の `team` の代わりに `binding.teamId` を使う（`drain-identity-mismatch`）
  12. 結果の欠落を受理とみなす（`drain-mixed-results`）・422 で全件を `rejected` にする（`drain-422-split`）・500 でも切り分ける（`drain-stop-codes`）
  13. 反映で `updatedAt` を進める（`sweep-no-extend`・`usage-apply-idempotent`）
  14. 巡回で 24 時間の `>` を `>=` にする・8 日より先に確定する（`sweep-boundaries`）
  15. `readForDrain` の代わりに `peekSession` を使う（`drain-read-owner` は直接、`sweep-skips-unreadable`・`drain-corrupt-mixed` は経路ごと）
  16. 予約の掃除を、送信禁止の判定の後に移す（`drain-prune-local`）
  17. ログの件数に `expired` を使う（`drain-expired-log`）
  18. ファイル名をマスク前の値から作る（`edit-mask-all-fields`）・`checkEditOrigin` を飛ばす（`edit-origin-mismatch`）・`file-edit` を外す（`edit-tags-nonempty`）
  19. `WRITE_UNKNOWN` で 1 回やり直す（`edit-no-retry`）
  20. SessionStart で `Effect.enqueue` の分も起こす（`start-one-usage`）
  21. `stop_hook_active` を v1 の停止の判定に使う（`reg-stop`）
  22. 子の標準出力を引き継ぐ・`unref` を外す（`spawn-detached`）
  23. 最初の無効化が `failed` なら残りをやめる（`drain-revoke-partial-failed`）・401・403 でも保留印を消す、保留印の確認を外す（`drain-revoke-partial-failed`）・保留印を書けなくても送る（`drain-hold-write-failure`）
  24. 保留印を本体の版と結び、版が変われば解く（`drain-hold-human-overlap`）・解いてよい印を `/me` の後に集める（`drain-hold-human-overlap` の重なる場合）・`until` を過ぎた `sending` を照合なしで解く（`drain-hold-crash`）
  25. 保留印を取った後の照合を外す（`drain-hold-recheck`・`drain-hold-recheck-me`）・自分の印を除かない（`drain-hold-recheck` の変化の無い場合）
- [ ] **Step 3: 全体の試験** — `/code-review` の指摘を確かめて直した後に `bash tests/run_all_tests.sh --strict`。SKIPPED 0
- [ ] **Step 4: 範囲の確認** — `git diff --stat origin/main -- .claude/hooks bin memory-service tests/replay/golden tests/replay/scenarios packages/scripts/build.mjs` が空。`tests/replay/expectations.json` の差は R091・R094・R097 の `reason` だけ。`git log --oneline origin/main..HEAD` が 3D のコミットだけ
- [ ] **Step 5: PR を作る** — この計画とは別の PR にする。変異の結果、期待を変えた既存の試験と理由、legacy との差を説明に書く

## 後続のフェーズへの引き継ぎ

| 先 | 内容 |
|---|---|
| 3E | 編集の記録のマスクを本物にし、ファイル名だけに当たる検出対象（パス全体では当たらないもの）が無いことを確かめる |
| 3F | `hook.mjs drain` の生成・配布と、版ごとの drain。非常停止の確認を、巡回・`/me`・各 POST・編集の保存・裏の起動の直前に足す |
| 3F | **有効にする前に**、見せていない印（`shown` の無い印）で Stop が止まる問題を解決する。`shown` を Stop の条件に使えるかを検討する |
| 3F | `isac status` に未送信・保留・破棄の件数を出す。`runtime-usage.log` の掃除。印の無くなったセッション・送信役が読めずに飛ばし続けるセッションのファイルの掃除。残った保留印（`drain-hold/`）の掃除 |
| 3F | 対象の版の実際の Claude で、Edit・Write の `tool_response` の形（managed での失敗時の発火を含む）と、標準出力を書いた後の記録にかかる時間を確かめる |
| 別件 | Memory Service を Node 24.0.0 で動かしたときの利用報告の 500（`memory-service/src/db/sqlite.ts`）。サービスの対応範囲を決める |

## 自己点検の記録

- 仕様の照合: 受け入れ表 3D の 3 項目、3C からの引き継ぎ 4 項目、3B からの引き継ぎ 4 項目を「受け入れ表との対応」で Task に結んだ。
- レビューの照合: Astra のレビュー（`50dca86`）の A〜E と 12 判断を「Astra レビューの指摘と対応先」で Task と試験名に結んだ。表の試験名がすべて Task の本文にあることを、名前の突き合わせで確かめた。
- 仕様に無い決定: 「決めること」の 12 項目。legacy との差は 9・10・11 に書いた。
- 型の照合: `shown`・`IssuedRef`（Task 1）→ `buildUsageRequests`・`applyUsageResult`（Task 2）→ `sweepSessions` の `sources`（Task 3）→ `drainUsage`（Task 4）、`expectGen`（Task 4）→ `DrainPorts.identity`（Task 4）、`--sweep-only`（Task 7）→ `DrainIo.sweepOnly`（Task 4）、`HookConfig` の追加（Task 6）→ バックアップ（Task 7）。
- 追加の 2 指摘（A-8 の起動元が対象外の場合と無効化の一部失敗、Task 9 のサービスの版）を 3 (h)・(i)、Task 4・9・10、対応表に反映した。保留印（3 (i)）は、この反映で加えた提案で、`fc31649` の再レビューを経た。
- Codex の 3 指摘（`4d54946`）を 3 (g)・(i)、Task 4・9・10、対応表に反映した。保留印の解除の条件（`failed` と `until`）は、この反映で加えた提案で、`fc31649` の再レビューを経た。
- この計画の試験は、どれもまだ書いても流してもいない。3C の部品での追試の結果は「前提」に分けて書いた。

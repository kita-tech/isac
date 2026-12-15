# Phase 3C Claude Adapter と通信 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Claude の Hook 入力（SessionStart・UserPromptSubmit・Stop）を IF-02 のイベントに変換する Claude Adapter を作る。Adapter は 3B の `handle` に、本人・`/context`・状態表示・マスクの差し替え口を本物の通信で渡し、Effect を Claude への出力に戻す。ターン付きの CLI（`--session`）も試験用の入口で `executeTurn` につなぐ。[受け入れ表の 3C](../specs/2026-12-14-agent-runtime/verification-p03.md#3cclaude-adapter-と通信) と「3B からの引き継ぎ（3C）」を、合成した入力・HTTP スタブ・試験用のマスクで満たす。

**Architecture:** `packages/adapters/claude/src/` に Adapter を置く（[03-hook-typescript.md §8](../specs/2026-12-14-agent-runtime/03-hook-typescript.md#8-確定した判断2026-12-14) で確定）。
- 入力の変換（`input.ts`）と設定の解決（`config.ts`）は、Claude の生 JSON を Runtime に渡さない境界。
- 通信（`transport.ts`・`identity.ts`・`context.ts`）は、接続の時間切れ・本人のキャッシュ・通信失敗のキャッシュ・`/context` の本文と応答の変換を受け持つ。
- 試行条件（`trial.ts`）は、権限モードなどの組から `turnCommands` と組の識別子を、発言時と Stop 時にそれぞれ計算する。
- 状態表示（`status.ts`）は、固定の `status` を別のプロセスグループで同期的に起動し、期限で止めて回収する。
- 本体（`hook.ts`）は上をつなぎ、`handle` を呼んで出力（`render.ts`）を返す。
- ターン付き CLI（`packages/cli/src/turn.ts`）は `--session` を読み、起点から設定を解決して `executeTurn` を呼ぶ。

3C も試験専用。Adapter とターン付き CLI は関数として試験から呼ぶ。プロセスでの確認は、試験が esbuild で一時ディレクトリに束ねた試験用の入口で行う。`build.mjs` の生成物と配布は 3F で行う（[03-runtime.md §2](../specs/2026-12-14-agent-runtime/03-runtime.md#2-小さく分けて進める順序)）。

**Tech Stack:** TypeScript（strict）、esbuild 0.28.2、Node 24 以上の `node:test`・`node:sqlite`・`node:http`・`node:child_process`。

**計画の状態:** Astra 条件付き承認（a8e3343）＋条件の反映（このコミット）。条件を反映した後は計画の再レビューを要さず、3C の実装を別の PR で始めてよい（Astra 2026-12-15、`~/.cache/isac-reviews/pr209-a8e3343.HI9k3Ktz/review.md`）。実装の PR で追試を受ける。

**Spec:** `docs/superpowers/specs/2026-12-14-agent-runtime/`
- [03-runtime.md](../specs/2026-12-14-agent-runtime/03-runtime.md) §1・§2・§4（B5〜B9）
- [03-hook-typescript.md](../specs/2026-12-14-agent-runtime/03-hook-typescript.md) §3（状態表示の呼び出し・ターン付きの案内を出す条件）・§4（通信と時間・キャッシュ）・§5（経路の選択と固定の 5）・§6（計測方法）
- [interfaces/events.md](../specs/2026-12-14-agent-runtime/interfaces/events.md)（IF-02。ホストの機能と入力・状態の所有者・Stop が対象にできる印・発言時の案内）
- [interfaces/operations.md](../specs/2026-12-14-agent-runtime/interfaces/operations.md)（IF-01。Phase 3 で追加する呼び方・接続と対象の解決）
- [verification-p03.md「3C」と「3B からの引き継ぎ（3C）」](../specs/2026-12-14-agent-runtime/verification-p03.md#3cclaude-adapter-と通信)
- [replay-p03a.md](../specs/2026-12-14-agent-runtime/replay-p03a.md)（§3 の分け方、「v1 で意図した状態の差（find-locked 以降）」）

## 前提

- **基準:** `origin/main` の `edcbb7f`（#207 のマージ。Phase 3B を含む）。
- **3B の状態:** `packages/runtime/src/turn/` に状態遷移・永続化・排他・ターン付き操作・`handle`・利用報告の組み立てがある。`handle` の差し替え口（`HandlePorts`）は試験と再生の世界（`packages/test/fixtures/scenario-world.ts`）だけが実装している。配布版の CLI（`dist/cli.mjs`）は `--session` を `INVALID_INPUT` で断る。
- **Astra の #207 の承認で受けた引き継ぎ 2 件**（`~/.cache/isac-reviews/pr207-d19e937.xzeXL4l2/` の review.md・probe.ts）:
  1. A の clear の 2 段目が鍵の混雑で時間切れ → 同じ sessionId で、本人と鍵の指紋が違う B が startup か clear → A に戻す。今は経路あたり 1 件の `pendingReset`（`handle.ts` の `renewRoute`）が B 宛てに置き換わり、A の表示の履歴のリセットが失われる（probe の出力: B の startup・clear の後は A の世代 0、seen_count 1、m1 が出ない。B が無い場合と B の人の発言だけの場合は世代 1、seen_count 0、m1 が出る）。Adapter が本人の変化を経路の更新の前に断る場合も、「A に戻して m1 がまた出る」まで試験する。同じ経路で別の sessionRef の再利用を許すなら、リセットの予定を sessionRef ごとに持つ。
  2. CLI を公開する前に、同じ 8 桁で別の発行になった印の `CONFLICT` の文を「この印は確定済みです」から「操作開始時と異なる印です」に変える（本文は今までどおり返さない）。
- **前のフェーズからの制約:** 3B の制約（Node 24 以上、`node:sqlite` の排他、鍵は経路 → 本人 → セッションの順、`withLocks` を入れ子にしない、期限は `ctx.lock.now` の時計）。実際の発言は送らない（合成した入力と試験用のマスク）。利用者の Hook は 3F まで切り替えない（既定は legacy）。

## 範囲と範囲外

| 範囲（3C） | 範囲外（担当） |
|---|---|
| SessionStart・UserPromptSubmit・Stop の変換と `handle` の呼び出し、出力の組み立て | PostToolUse・PreCompact・SessionEnd、送信役の起動、バックアップ（3D。3C の Adapter は `enqueue` を差し替え口に渡すだけ） |
| 本人のキャッシュ・通信失敗のキャッシュ・接続の時間切れ・`/context`・互換 GET・URL の上限の判定 | TypeScript のマスク（3E。3C は差し替えたマスクだけ。既定のマスクを持たない） |
| 状態表示の子の起動・停止・回収と、受け口の取り決め（照合済みの値を受ける試験用の受け口で確かめる） | 本物の `bin/isac status` の標準入力の受け口と、旧 CLI にこの入力を送らないことの試験、`$ISAC_GLOBAL_DIR/bin/isac`（振り分け）、`hook.mjs`・`turn.mjs` の生成と配布、Hook の登録の読み取り、確認記録のファイル、非常停止（3F） |
| 試行条件の組と `turnCommands` の計算、印への組の識別子の記録 | SessionStart の接続表示・更新通知（3F。決めること 12） |
| `probeLockSupport` を呼ぶ時期 | 実機の Claude での確認（3F） |
| legacy の基準データとの再生比較（発言・Stop・ターン付き操作の手順。台本は試験コードの中の対応表で補う）、旧版（00cc84f）の応答の契約 | 編集・要約・バックアップの手順の比較（3D） |

## 決めること（確定: Astra 2026-12-15、PR #209 のレビュー）

計画の段階で仕様が決めていなかった点。2026-12-15 に Astra が PR #209（adb46bb）のレビューで 15 項目すべてに判断を出した（`~/.cache/isac-reviews/pr209-adb46bb.ktTRdGss/review.md`。以下「レビュー」）。各項目は **確定（Astra 2026-12-15）** の形で書く。仕様の決め方と違うものには **「仕様の変更」** と書き、変える前の仕様の文を引く。**仕様の文書はまだ変えていない。** Task 15 で IF-01・IF-02・03-hook-typescript.md・verification-p03.md に写す（「仕様の変更」の印もそのまま写し、日付と理由を残す）。

1. **同じ sessionId での本人の変化と発言の区切り**（引き継ぎ 1・3B からの引き継ぎ「本人の変化」・レビュー A）
   - **確定（Astra 2026-12-15）:** 本人ごとの sessionRef と、発行時の Stop の対象の付け替えを採用する。経路の区切りと表示のリセットはレビュー A に従う。
   - **参照:** Adapter は、照合済みの本人（新しいキャッシュか `/me`）から `ctx.session.ref` と `principalKey` を作る。本人・接続先を替えた人は新しい参照の新しい状態で案内を受ける。旧参照への別人の操作は `DENIED`。
   - **起点の照合（再レビュー 1）:** `routeIndex`（agent・sessionId）と sessionRef（URL・本人・projectId・agent・sessionId）には起点が入らない（`ids.ts`）。同じ sessionId で起点だけが違う呼び出しは、同じ経路・同じ参照に当たる（前の版の「別の経路・別の状態になる」は誤り。追試: 3B の handle に originHash だけ違う 2 組を渡すと、別の起点の clear・startup・人の発言が元の `stopTurn` と表示の履歴を外した）。そこで:
     - 経路に起点を固定する（`RouteState.originHash`。3F の経路の固定記録〔03-hook-typescript.md §5 の索引〕の代わりに、3C はこの項目で模擬する）。
     - 経路の鍵の中で、更新の前に、固定した値と、起点の実体パスから得た今の値（`HookConfig.originHash`）を照らす。区切りの前半（`beginBoundary`）・Stop（`turnEnded`）・発行（`issue`）・summary の記録のすべてで照らす。compact / resume はセッションの鍵の中で、保存した `binding.originHash` と照らす。
     - 新しく起点を決める場合（経路のファイルが無い）は、今の値を書く。既存の記録がある場合は、その値を正とする。3B の形の経路（`originHash` が無い）は、`sessionRef` が null なら新しく起点を決める場合として今の値を書く。`sessionRef` が結ばれていれば、経路の鍵だけの前半ではセッションを読まず「確かめられない」として扱う。このような経路は**休止**として扱い、自動の復旧を前提にしない（条件付き承認の回答 2。前半で終わるので発行・summary の記録には届かず、Stop も本人のキャッシュが無ければ呼ばれない。3B の状態は試験だけにあるので、3C で移行の仕組みを増やさない）。起点を補うのは、経路 → セッションの鍵を持つ処理（Stop）が、旧い経路が指すセッションの保存した `binding.originHash` と今の起点を照らせたときだけで、補ったその Stop では過去の印を block も確定もしない（`originHash` を書き足して終える）。
     - 違う・確かめられない場合は、経路もセッションも変えず、呼び出し元の値で上書きしない。そのイベントは HTTP・表示・block とも 0 件で、診断に `reason:"ORIGIN_MISMATCH"` を 1 件残す。元の起点での後の処理は、正しい印で Stop できる。
   - **区切りの前半（本人が分かる前）:** 入力の妥当性・起点・経路・停止の条件（`ISAC_AUTO_SUMMARY_WORKER`・マスクの有無）・排他の可否（決めること 3）を確かめたら、人の発言と startup / clear は、本人を確かめる前に 3B の `markUtterance` を前半として呼び、経路の鍵だけで発言の値を替えて `stopTurn` を外す。背景の通知と不正な入力は対象外。本人を取れなくてもこの記録は残す。前半の結果（発言を識別する値と経路の目印）と、共通の待ち予算（`LockBudget`）を後半の `handle` に渡す。`handle` は渡された値があれば前半を省き、二重に区切らない。鍵を持ったまま `/me` を呼ばない。
   - **区切りの後半（照合の後）:** `handle` の 2 段目（`confirmUtterance`）は、経路の値がまだ前半の値のときだけセッション側を当てる。通信（`/me`）の間に後の発言が経路を進めていたら、古い発言の処理はそこで終える（案内・印・セッションの変更なし）。本人が分からないまま、別の本人のセッションを確定しない（本人不明なら後半を呼ばない）。
   - **経路の `sessionRef`:** 印の発行（`issue`）で今の参照に付け替える（3B のまま。最後に印を発行した参照だけが Stop の対象を持つ）。前半では付け替えない。
   - **会話全体のリセット:** /clear と startup は、同じ起点・agent・sessionId の会話のすべての参照の表示の履歴に効かせる。経路に最後のリセットを示す値を 1 件（`resetAll: string`、前半の発言の値）置く。各セッションは、`resetApplied` がこの値と違うときだけ、次の照合済みの処理（2 段目・発行・summary の記録・Stop）で、自分の `seen`・`injected` を空にして表示の世代を進める。全員の状態を読み回さない。新しく作るセッションは当て済みとして始める（3B の `freshSession` と同じ）。3B の `pendingReset: {sessionRef, id}` は、対象を限ったまま読み（その参照にだけ当てる）、次にリセットを書くときに `resetAll` に置き換える。参照ごとの表（前の版の `pendingResets`）は採らない（未登録の参照や、上限で追い出された参照が漏れるため）。resume は履歴を保ち、compact は最新の印を外さない（3B のまま）。
   - **影響する Task:** 2・10・12。
2. **鍵の交換と所属の変更**（レビュー B）— **仕様の変更**（03-hook-typescript.md §4 のキャッシュの表と IF-02 は、鍵の設定が変わったら古い状態を流用しないとする。sessionRef は鍵を含まないので、同じ参照の状態の照合値だけを替える）
   - **確定（Astra 2026-12-15）:** 同じ本人・同じ所属での鍵の交換を採用する。所属の変更と summary はレビュー B に従う。
   - **鍵だけの交換:** 新しい鍵で `/me` を確かめ（新しい鍵のキャッシュは鍵ごとなので、旧鍵の値は使わない）、発言と設定を照らし直した後、排他の中で照合値の `keyFingerprint` を付け替える。印の発行（`issue`）と summary の記録（`recordSummary`）の両方で付け替える（前の版では summary で付け替えず、`recordSummary` が照合の不一致で `unsaved` になり、同じ内容を繰り返し見せていた。レビューの baseline.log「summary after key change」）。付け替えた後は、旧鍵で古い印を更新させない（指紋の不一致で `DENIED`）。新しい鍵での遅延の report / none は受ける。
   - **所属（teamId）の変更:** 鍵の交換と分ける。同じ本人で所属が変わったら、照合値を付け替えて新しい表示の世代を始める（`seen`・`injected` を空にし、`displayGen` を進める）。印には発行時の所属（`TurnRecord.team`）を残し、`team` が今の照合値の所属と違う印への操作は照合の不一致（`DENIED`）にする。旧い印で新しい所属の検索・全文の取得を許さない。送信待ちの印の照合の条件（`team`）は付け替えで書き換えない。
   - **旧い印の所属の固定（再レビュー 3）:** 3B の印には `team` が無い。照合値の `teamId` を変える前に、`team` が**欠けている**（項目が無い）既存の印すべて（送信待ちを含む）に、旧い `binding.teamId` を書き込み、照合値の変更と同じ排他・同じ書き込みで保存する。明示の `team: null` は「所属なし」の意味なので上書きしない。欠落と null を `??` でまとめない（`"team" in t` か `t.team === undefined` で見分ける）。固定の後に読むときも、`team === undefined` のときだけ `binding.teamId` を使う。
   - **要求を組む段階での区別:** `issue`・`recordSummary` は通信の後に走るので、それより前に組む `/context` の本文でも所属の変化を見る。Adapter は、照合済みの本人の `teamId` が保存した照合値の `teamId` と違えば、`exclude_ids` に旧い所属の `injected` を送らない（空として扱う）。鍵だけの交換では表示の履歴（`seen`・`injected`・`displayGen`）を保つ。
   - **付け替えない場合:** 本人・接続先・起点・agent・projectId のどれかが違えば付け替えない（`DENIED` を 1 件診断に残し、印を出さない）。
   - **開いたままの印:** 3B の巡回で、未報告の印は 24 時間を超えると `interrupted`、8 日以上で破棄される。発言だけでは `expired` に進まない（前の版の「8 日で expired」は誤り。baseline.log「3B sweep」）。
   - **3D の再照合:** 送信の前に `/me` を呼び、本人が照合値と同じで、所属が印の `team` と同じときだけ送る。違えば送らずに保留する（照合値を黙って上書きしない）。
   - **影響する Task:** 3・6・12。
3. **`probeLockSupport` を呼ぶ時期**（3B からの引き継ぎ。仕様は「初回の利用前」）
   - **確定（Astra 2026-12-15）:** (b) を採用する。どのイベントでも、判定のキャッシュ（`state/runtime/v1/lock-support.json`）が無い・`locksDir` の realpath か `st_dev` が違うときは、そのイベントで 1 回だけ判定する。前回が `ok:false` なら startup のときだけ判定し直す。判定できなければ（`ok:false`・時間切れ・判定しないイベントでキャッシュが合わない）、そのイベントは出力も通信もしない（legacy に回さない）。
   - 全体の期限（`deadline`、`ctx.lock.now` の時計）を `probeLockSupport` に渡し、段階ごとの期限を `min(400, deadline − now)` にして、合計 1,500 ms を超えない（`ProbeOptions` に任意の `deadline` を足す。3B の呼び方は変わらない）。
   - ターン付き CLI も、判定のキャッシュが `ok:true` で realpath・`st_dev` が合うときだけ動く。合わなければ判定をせず `CONFIG`「排他を確かめられていません」（終了 2）。
   - **影響する Task:** 10・11・13。
4. **本人と通信失敗のキャッシュ**
   - **確定（Astra 2026-12-15）:** 本人は URL・鍵の指紋・project ごとに 5 分。接続の確立の失敗だけ、URL・鍵の指紋ごとに 30 秒で共有する（**仕様の変更**: 仕様は「接続先・鍵のハッシュ・プロジェクトの組ごとに分ける」。接続できないのは接続先の性質で、プロジェクトごとに 1 秒の時間切れを繰り返さないため）。応答が遅いだけ・HTTP のエラー・405 は失敗として残さない。
   - 置き場は `state/runtime/v1/cache/identity-<sha256(JSON.stringify([url, keyFingerprint, projectId]))>.json` と `cache/offline-<sha256(JSON.stringify([url, keyFingerprint]))>.json`（0600）。境界は「ちょうどで期限切れ」（`now - fetchedAt >= 300_000`、`>= 30_000`）。
   - **キャッシュの状態を分ける:** `fresh`（5 分以内）・`expired`（通常の期限切れ）・`revoked`（401 / 403 で無効にした・本体の世代が今の無効化の世代と違う）・`invalid`（壊れている・形が違う・取得時刻が未来）・`absent`。HTTP を使わないローカルの処理（Stop・report / none・SessionStart の後半）が使えるのは `fresh` と `expired` だけ。`revoked`・`invalid` は `expired` と同じに扱わない（本人不明）。
   - **キャッシュ専用の鍵（再レビュー 2。採用）:** 3B の `LockSet`・`ORDER` は route・principal・session の 3 種類だけで、`lockFile` に種類を足しても排他は効かない（追試: 型の外から `cache` として渡すと待たずに本体が走った）。`lock.ts` に専用の `withCacheLock(paths, key, o: { maxWaitMs: 50; deadline }, fn)` を作る（同じ SQLite の `BEGIN IMMEDIATE`。待ちは `min(50, 残り)` ms）。ほかの鍵（`withLocks`）を持っている間に呼ぶと例外、`withCacheLock` の中で `withLocks` を呼んでも例外（同じプロセスの中で持っている鍵を数えて断る）。`save`・`revoke` は非同期にし、型を `Promise` にして呼び出しをすべて `await` にそろえる。
   - **無効化の世代（再レビュー 2、条件付き承認の条件 2）:** 無効化は鍵を取れなくても必ず効かせる。無効化の世代は、`cache/` と別に書ける場所の専用ファイル `state/runtime/v1/identity-gen-<同じ sha>.json` に、一意の値（乱数 128 ビット）で持つ。本体には、保存したときの世代（`gen`）と版（`ver`。保存のたびに新しい乱数）を書く。本体の `gen` が今の世代と違えば、読み・書き・採用のすべてで断る（`revoked`）。
     - **確立:** `/me` を始める前に世代を確立する。世代のファイルが無ければ、一意の新しい世代を排他的な作成（`O_EXCL` の一時ファイルを `link`）で作る。作成が競合したら、先に作られた世代を読み直して使い、上書きしない。世代のファイルが欠けている・壊れている・読めないときは、既存の本体を使わない（`revoked` と同じ）。初期化し直すときも一意の新しい世代を使う。
     - **`revoke()`:** (1) 世代のファイルを、新しい一意の値の一時ファイル（同じ `v1/` の中）から置換で原子的に切り替える。(2) (1) に失敗したら、世代のファイル自体を消して失効させる（欠落は本体を使えない状態なので、無効化として効く）。本体を消せたことだけでは無効化の成功としない（本体の無い状態に戻ると、本体の無い状態で始めた遅い `/me` の照合が一致してしまうため。Astra の最小モデルで再現）。
     - **本体の削除は掃除だけ:** 本体は `withCacheLock` の中で、本体の `gen` が今の世代と違うときだけ消す。世代を切り替えた後に別の `/me` が書いた有効な本体（`gen` が今の世代）を、遅い掃除で消さない。
   - **無効化の記録に失敗したとき:** `cache/` だけが書けない場合は、世代のファイルの置換で無効化が効く（古い本体は残っても使えない。Astra の追試で、`cache/` だけを 0500 にすると本体の置換と削除はどちらも EACCES で、古い値を採用した Stop がセッションの保存にも block にも成功した。前の版の「セッションの記録に失敗する見込み」は保護にならない）。世代の置換も世代のファイルの削除もできない（どこにも失効を残せない）場合だけを、**3C の既知の限界**とする。
     - その呼び出しは利用を中止する。Hook は出力なし・後の通信なし、診断に `reason:"REVOKE_FAILED"`。ターン付き CLI は受け取った HTTP に応じて `AUTH`（401）・`DENIED`（403）の JSON を返し、本文を返さない。
     - 記録できない事実を別のプロセスは知ることができないので、状態の置き場が書けるようになるまで、別のプロセスが旧いキャッシュ（`fresh`・`expired`）を使いうる。この範囲を verification-p03.md の 3C の結果と 3F への引き継ぎに書く（3F で、再利用の前に無効化して本人を確かめ直す復旧の方法を決める）。
   - **保存の条件:** `/me` を呼ぶ前に、無効化の世代と本体の版を読んでおく。保存は `withCacheLock` の中で、無効化の世代と本体の版の両方が読んだときと同じときだけ書く。取れなければ保存しない。保存できなかった応答（同じ世代から始まった別の `/me` が先に書いた・無効化された）は、その呼び出しでも使わず本人不明とする。ただし `same` は、**世代が読んだときと同じ**で、本体の版だけが進み、先に保存された有効な本人・所属が今回の応答と同じときだけ許す（強制の `/me` による同じ本人・同じ所属の正当な更新を断らない）。世代が変わっていれば、値が同じでも `rejected`。
   - **発言の開始時の世代（条件付き承認の条件 1）:** Hook の 1 回の呼び出しとターン付き操作は、本人を使い始めたときの世代（`startGen`）を固定する。世代が変わった・確かめられないときは、同じ本人を取り直していても古い処理を打ち切る（先に行った区切りの前半は保つ）。3B の `sameBinding` は値だけを比べるので、401 の後に同じ本人を取り直した場合を区別できないため。照らす場所はどれもローカル（世代のファイルを読むだけ。キャッシュの鍵を入れ子にせず、HTTP を足さない）:
     - 通信の後の `binding()`（`handle` の 2 回目の照合）。世代が違えば `"unknown"` を返す（読み直した値を返さない）。
     - `issue`・`recordSummary` が状態の鍵を取り直して**書く前**（`HandleContext.genValid()`）。違えば書かない（印・`stopTurn`・`injected` を残さない）。
     - 最後の出力の前（Hook）と、ターン付き操作で鍵を取り直した後（find・read は本文を返さず `DENIED`）。
   - **Stop の対象の世代:** 書いた後から出力までの間に無効化された場合に備えて、経路の Stop の対象に発行時の世代を添える（`RouteState.stopGen`）。`turnEnded` は、`stopGen` が今の世代と違えば block しない（見せていない印で止めない）。古い処理は経路の発言の値（`issue` の `route.utterance === utterance`）で弾かれるので、後の発言の `stopTurn` を消さない。
   - **一時ファイル:** 書き手ごとに一意の名前（pid と乱数）の一時ファイルから置換し、失敗したら自分の一時ファイルだけを消す。3B の `store.ts` の `sweepTemp` は他の書き手の一時ファイルも消すので流用しない。3C では、ふつうの失敗のときに自分の一時ファイルだけを消す。異常終了で残った一時ファイルの掃除は 3F の巡回に回す。世代のファイル（`identity-gen-*`）は掃除の対象にしない（条件付き承認の回答 4）。
   - **影響する Task:** 6・12。
5. **Stop・report / none での本人**（レビュー B）— **仕様の変更**（03-hook-typescript.md §4 のキャッシュの表は `/me` の結果を「期間切れ」で捨てるとする）
   - **確定（Astra 2026-12-15）:** Stop は HTTP 0 回。既知の同じ本人と設定を照合できる通常の期限切れ（`expired`）だけを許す。`revoked`・`invalid`・`absent` なら本人不明として、止めず確定もしない。
   - ターン付きの report / none も HTTP 0 回で、参照と今のローカルの設定を照らす。キャッシュ（`fresh`・`expired`）の本人が保存と違えば `DENIED`。本人が分からなければ（`revoked`・`invalid`・`absent`）報告はローカルに受け、送信は 3D の送信前の照合まで保留する（3C は記録だけ）。
   - 発言時の照合は仕様どおり期限で取り直す。
   - **影響する Task:** 4・6・10・11。
6. **状態表示の子と受け口の取り決め**（レビュー E）
   - **確定（Astra 2026-12-15）:** 3C は呼び出しの取り決めと試験用の受け口を確かめる。本物の CLI との連携だけ 3F。
   - **受け口の取り決め（3C で確定）:** 起動先は `$ISAC_GLOBAL_DIR/bin/isac`、引数は `status` だけ。標準入力に 1 行の JSON `{"v":1,"url":<照合済みの接続先>,"project_id":<照合済み>,"auth":"key"|"anonymous","api_key":<鍵か null>,"remaining_ms":<整数>}`。終了値は 0 = 成功（標準出力を表示）、2 = 入口だけ・ソースだけが無い（表示を省き、summary は続ける）、3 = 認証の失敗、それ以外 = 失敗（表示を省く）。環境は `PATH`・`HOME`・`LANG`・`LC_ALL` と `GIT_TERMINAL_PROMPT=0` だけ（`ISAC_MEMORY_API_KEY`・`MEMORY_SERVICE_URL` を渡さない）。
   - **起動と回収:** `detached:true, shell:false`、同期で待つ、`unref()` を使わない。成功の条件は、先頭のプロセスの終了・標準出力の EOF・**プロセスグループが消えたこと**（`process.kill(-pgid, 0)` が ESRCH）の 3 つ。グループが消えるのを 200 ms まで待ち、残っていれば SIGTERM → 100 ms → SIGKILL → もう一度 200 ms まで確かめる。残れば `unreaped` として失敗にし、表示を捨てる。期限は呼び出しの期限から終了の余裕 300 ms を引いた時刻。止めた後の EOF は 200 ms まで待つ。標準出力は 64 KiB を超えたら表示を省く。
   - **結果の伝え方:** `showStatus` は `{ ok; authFailed; outcome: "ok" | "source-missing" | "auth" | "failed" | "timed-out" | "unreaped" }` を返す（3B の型に `outcome` を足す）。`timed-out`・`unreaped` なら、全体の期限の前でも残りの通信を 0 回にする（3B は `ok:false, authFailed:false` で summary が `/context` を呼んでいた。baseline.log「3B status failed」）。`source-missing` なら通常の summary を続ける。保留した表示は、通信の後の再照合で本人・経路が変わっていれば捨てる。
   - **影響する Task:** 1・8・10・13。
7. **試験用の入口と生成物**
   - **確定（Astra 2026-12-15）:** 試験用の束ね方、`tsconfig.json`・`buildhash.ts` への追加に賛成。配布の CLI の引数は変えない。Adapter は `runHook(name, io)`、ターン付き CLI は `runTurnCli(argv, io)` の関数にする。`build.mjs` には足さず、`dist/cli.mjs` は今までどおり `--session` を `INVALID_INPUT` で断る。プロセスでの試験は、試験用の入口（`packages/test/fixtures/hook-test-main.ts`）を esbuild で一時ディレクトリに束ねて起動する。
   - **影響する Task:** 5・13。
8. **試行条件の組の項目と記録の形**（Stop で発行時の組を照らすことは仕様で決まっている: [03-hook-typescript.md §3「ターン付きの案内を出す条件」の 5](../specs/2026-12-14-agent-runtime/03-hook-typescript.md#ターン付きの案内を出す条件提案)）
   - **確定（Astra 2026-12-15）:** 3C は 3 つの項目の合成データでよい。組（`ComboKey`）は `permissionMode`・案内のコマンドの書き方（`heredoc` か `pipe`）・入口の表記（`path` か `absolute`）。`comboId` は `SHA-256(JSON.stringify([permissionMode, style, entry]))` の先頭 16 桁。3F は、版・許可・実際のパスなどを含む確認済みの組の全体を識別する（3F への引き継ぎ）。
   - **明示の summary:** `contextMode:"summary"` は、条件がそろっていても `turnCommands:false`・`combo:null`・`mode:"summary"`（Task 7 の規則と試験の両方でこの形に統一する）。
   - **Stop での照合:** 印の `combo` が空でない文字列で、今の `ctx.combo` と同じときだけ止める。古い印の `combo` が無い場合と、今の値が null の場合は、null どうしが一致しても止めない。
   - **影響する Task:** 3・7。
9. **セッションの起点の保存**
   - **確定（Astra 2026-12-15）:** `SessionState.origin`（起点の実体パス）の保存を承認する。`HandleContext.origin` を足し、`newSession` がその値を書く（3B の `newSession` への受け渡し）。ターン付き CLI は、起点が分からなければ `CONFIG`（終了 2）。起点の下の別の `.isac.yaml` で解決し直さない（保存した起点で解決する）。
   - **読み方:** 3B の `readSession` は壊れたファイルを隔離する副作用があるので、CLI の排他の前の読み取りには使わない。副作用の無い `peekSession`（`store.ts` に足す。`ok`・`absent`・`corrupt` を返し、ファイルを動かさない）で起点と agent を読み、照合と隔離は排他の中の `readSession` に任せる。
   - **影響する Task:** 1・11。
10. **時間の配分**
    - **確定（Astra 2026-12-15）:** 4,500 ms と 500 ms の配分を初期値として承認する。呼び出しの期限は起動から 4,500 ms（出力と終了に 500 ms を残す）。排他の判定は合計 1,500 ms まで。接続の確立は 1,000 ms。`/me` は 1,000 ms まで。鍵なしの `/health` は 500 ms まで。index の `/context` は `min(3,000, 残り − 600)` ms。summary の `/context` は `残り − 600` ms、互換 GET は `残り − 300` ms。`git config user.email` は 300 ms まで。待ち時間の残りが 0 以下なら新しい処理（通信・子の起動）を始めない。プロセスの時間は、子（状態表示・git）の終了まで含めて測る。
    - **影響する Task:** 6・10・13。
11. **`owner` の送り方** — **仕様の変更**（03-hook-typescript.md §4 の 3「本人の todo 用の `owner`（従来の git user.email があるとき）…を維持する」）
    - **確定（Astra 2026-12-15）:** 個人の鍵は `/me` の `user_id` を送る。匿名と共有の管理者キーは、起点の git の email（起点を作業場所にした `git config user.email`）があるときだけ送る。現行のサービスで確かめた（service-now.log: `owner` を省くと todo 0 件、個人の鍵は送った `owner` が別でも本人の分、共有の管理者キーと匿名は送った `owner` の分）。
    - **共有の判定が無い版:** `/me` に `is_shared_admin_key` が無い版では false と決め打ちしない。`sharedAdmin: null`（不明）として、匿名・共有の管理者キーと同じく git の email を送る（legacy と同じ動き。個人の鍵ならサーバーは送った値を使わないので、選ばれる todo は変わらない）。値が真偽値でも null でもなければ `INVALID_RESPONSE`。
    - **影響する Task:** 6・10・14。
12. **SessionStart の範囲** — **仕様の変更**（03-hook-typescript.md §4 の 1・2 は接続状況の確認と `/health` を SessionStart で行うとする）
    - **確定（Astra 2026-12-15）:** 3C の SessionStart は HTTP 0 回でよい。本人が分からなくても、startup / clear は決めること 1 の区切りの前半（`stopTurn` を外し、`resetAll` を書く）を行う。後半（セッション側）は、キャッシュの本人（`fresh`・`expired`）があるときだけ。compact / resume は前半が無く、キャッシュの本人があるときだけセッション側を当てる。接続表示・更新通知・`/projects/suggest` の扱いは 3F（引き継ぎに書く）。バックアップは 3D。
    - **影響する Task:** 10・14。
13. **案内の文とコマンドの書き方**
    - **確定（Astra 2026-12-15）:** 検証済みの書式だけを案内する。案内の文の定数は `render.ts` の 1 か所に置き、ヒアドキュメントとパイプの 2 つの書き方を出せるようにする。`absolute` は、実際の固定の入口の絶対パスを `render` に渡して文に入れる（空白を含むパスでもシェルで 1 つの引数になるように引用する。試験する）。記録に無い書き方は出さない（`turnCommands:false` で summary）。文の最終の確定は 3F の実機の確認の後。
    - **影響する Task:** 9。
14. **接続の時間切れの実装**
    - **確定（Astra 2026-12-15）:** `node:http`・`node:https` を使う案を承認する。接続の確立（1,000 ms）と応答の待ちを別に区切り、どちらで失敗したか（`connect` か `response`）を呼び出し元に返す。keep-alive を使わない（`agent:false`）。リダイレクトは失敗にする。タイマーとソケットを、成功・失敗・期限切れのどれでも片付ける。`createClient` は期限を作るときに受け取るので、Adapter は呼び出しの期限ごと（`/me` 用）に Client を作る。
    - **`/health`:** Client には足さず、Adapter の `identity.ts` に期限付きの `health()` を作る（単発の CLI の Client の型を広げないため）。
    - **到達の判断:** `/context` の到達は、その要求の接続が確立したかで決める。接続の確立に失敗したら、直前の `/me` が成功していても印を出さない。接続した後に応答だけが遅い場合でも、本人のキャッシュで `/me` を省いた発言では「接続した後に何も応答しない」（全体の無応答）と区別できない（再レビューの IF の食い違い）。verification-p03.md L221 を保つため、**本人のキャッシュを使い、同じ発言でサービスからまだ応答を得ておらず、index の `/context` が接続の後に時間切れになったときだけ**、§4 の短い `/health` を 1 回だけ呼ぶ（期限は残り時間と 500 ms の短い方。条件付き承認の回答 3）。到達の根拠は**有効な成功応答**（200 で、`auth_required` が真偽値の JSON）だけで、それがあれば到達済みとして案内する。確かめられなければ案内しない。同じ発言で `/me` が応答していれば `/health` は呼ばない。接続の確立の失敗・401 / 403 の後は呼ばない。通常の発言では追加の通信は無い。
    - **影響する Task:** 6・13。
15. **ターン付き操作での本人の確認**（3B の `loadVerified` は `LOCAL_KEYS` だけを照らし、本人を照らさない。レビュー B）
    - **確定（Astra 2026-12-15）:** 状態を確かめる前後で固定の値だけを照らさない。期限切れでもよいローカルの報告と、本文・見出しを返す操作を分ける。
    - **find / read（本文・見出しを返す）:** `turnops.ts` を変える。(1) 排他の中で、ローカルの照合値と印の状態を先に照らし、合わなければ通信 0 回で断る。(2) 鍵を放してから本人を確かめる（`fresh` のキャッシュか `/me`。`expired`・`revoked`・`invalid`・`absent` なら `/me`）。本人が分からなければ `UNAVAILABLE`。401 / 403 ならキャッシュを無効にし、IF-01 と `client.ts` のとおり 401 は `AUTH`、403 は `DENIED` を返す（`/me` でも find・read の本体でも同じ。1 つの値に丸めない）。ローカルの照合の `DENIED` ではキャッシュを無効にしない。保存の本人・印の `team` と違えば `DENIED`（通信 0 回で本文を取らない）。(3) 通信の後に、設定を解決し直し（起点で）、本人のキャッシュの世代と値を読み直して、通信の前と違えば本文を返さず `DENIED`。(4) team の記憶の read は、本文を取った後に必ず `/me` を呼ぶ（5 分以内のキャッシュも通信失敗の記録も使わない）。本人・所属が違えば本文を返さない。principal が分からないまま照合を省くことはしない。
    - **report / none（ローカルだけ）:** HTTP 0 回。参照と今のローカルの設定を照らし、キャッシュ（`fresh`・`expired`）の本人が保存と違えば `DENIED`。分からなければ受けて送信を保留する（決めること 5）。
    - **形:** `TurnContext` の `me()` を `identity(o: { force: boolean }): Promise<Identity | "unknown" | { auth: 401 | 403 }>` に、`binding()` の横に `localIdentity(): Identity | "unknown"`（HTTP 0 回）と `stillValid(): boolean`（設定の解決し直しと、処理の開始時の無効化の世代・本人の値の比較。決めること 4）を足す。鍵を取り直した後にも `stillValid()` を呼ぶ（排他の中の HTTP は 0 回）。照合は `turnops.ts` の 1 か所に置く（`turn.ts` で前もって照らすと、排他の外で状態をもう 1 回読み、`DENIED` の文が重複する）。
    - **影響する Task:** 4・11・12。

### PR 本文の確認事項 5 点への回答（確定: Astra 2026-12-15、再レビュー）

| 項目 | 確定 |
|---|---|
| `display-reset-other-ref` の期待の反転 | 承認。同じ起点・agent・sessionId に限り、B の次の照合済みの処理で 1 回当てる。旧 `pendingReset` を A にだけ当てる `reset-legacy-pending` は残す |
| キャッシュ専用の鍵 | 他の鍵と同時に取らない方式と、待ち 50 ms までを承認。無効化の競合は決めること 4 を満たす |
| `TurnContext.me` の置き換え | `identity`・`localIdentity`・`stillValid` に分けてよい。鍵を取り直した後の確認、401 / 403 の区別、既存の試験（`scenario-world.ts`）の更新を加える |
| KILL の後も消えない試験 | その分岐だけ模擬でよい。標準出力を開いた孫・閉じた孫と、TERM を無視する子は実プロセスで試験する |
| 本人不明と `latest` | 残してよい。先に経路の `stopTurn` を外し、本人を確かめるまで別人のセッションを確定しない。本人が戻っても古い印で Stop を復活させない。既存の巡回と期限を保つ |

### 懸念 4 点への回答（確定: Astra 2026-12-15、条件付き承認 a8e3343）

| 懸念 | 確定 |
|---|---|
| 無効化の二重失敗 | 決めること 4 のとおり。`cache/` だけの障害で古い本人を使い続ける経路は防ぐ。すべての記録の手段を失った場合だけを 3C の既知の限界として記録する |
| 3B の形で起点が分からない経路 | 休止。自動の復旧を前提にしない。起点を補うのは旧い経路が指すセッションの保存値と照らせたときだけで、補った Stop では過去の印を block も確定もしない。旧 `pendingReset` の互換の試験は起点を確かめた条件で行う |
| `/health` の追加 | 承認。キャッシュを使い・この発言で応答が無く・index の `/context` が接続の後に時間切れのときだけ最大 1 回。残り時間と 500 ms の短い方で打ち切り、到達の根拠は有効な成功応答 |
| 一時ファイルの掃除 | 3F に回してよい。3C はふつうの失敗のときに自分の一時ファイルだけを消す。世代のファイルは掃除の対象外 |

## 仕様の食い違い（確定: Astra 2026-12-15）

| # | 食い違い・すき間 | 確定（Astra 2026-12-15） | 3C での扱い |
|---|---|---|---|
| 1 | IF-02 は「本人照合より先に経路の値を替える」とし、3B の引き継ぎは「`/me` から参照を作る」とする | 前の版の計画では未解消。本人の取得の前に第 1 段を記録する | 決めること 1 の区切りの前半。Task 2・10・12 |
| 2 | sessionRef は鍵の指紋を含まないが、保存する照合値は含む | 条件付きで承認。鍵と所属の変更を区別する | 決めること 2。Task 3・12 |
| 3 | `bin/isac status` の標準入力の受け口は 3C の受け入れ表にあるが、3C は `bin/` を変えない | 3C で呼び出しの取り決めと試験用の受け口を確かめる。本物の CLI との連携だけ 3F | 決めること 6。Task 8。verification-p03.md で本物の試験を 3F の行に移す（Task 15） |
| 4 | verification-p03.md 193〜194 行目の作り直された印の文 | 作り直された印は「操作開始時と異なる印です」。確定済みの文は変えない | Task 1・15 |
| 5 | IF-01 は経路が使えなければ `CONFIG`、3B はセッションが無ければ `CONFLICT` | 正しい形式の参照から、経路・版・セッション・起点を解決できなければ `CONFIG`（終了 2）。照合済みのセッションの中の未発行・期限切れ・確定済みの印は `CONFLICT`（終了 5）。引数の不正は `INVALID_INPUT`、照合の不一致は `DENIED`、壊れて隔離したものは `INTERNAL`。`turn.ts` の解決だけでなく、`loadVerified` のセッションが消えていた場合も合わせる | Task 1（`loadVerified` の `absent` を `CONFIG`）・Task 11 |
| 6 | 予定を対象の参照にだけ当てる決まりと、/clear の意味が合わない | 同じ会話の全参照で表示の履歴をリセットする。各参照の次の確認のときに 1 回当てる | 決めること 1 の `resetAll`。Task 2・12 |
| 7 | Stop で `/me` を呼んでよいか | Stop で `/me` は呼ばない | 決めること 5 |
| 8 | legacy は `X-Team-Id` を送るが、サービスは読まない | `X-Team-Id` は送らず、IF に書く。再生の golden にはヘッダーが無いので、HTTP のスタブで POST・GET の両方のヘッダーを別に確かめる。`X-API-Key` の有無と、鍵が別のヘッダーに移っていないことも確かめる | Task 6 の `headers-*`・Task 13。Task 15 で IF-02 に書く |

## Global Constraints

- **変えないもの**: 既存の Hook（`.claude/hooks/`）、`bin/`、Memory Service の REST と DB（`memory-service/`）、legacy の再生の基準データ（`tests/replay/golden/`）と台本（`tests/replay/scenarios/`）。単発の `find/read/save` の出力の形。`dist/cli.mjs` の引数（`--session` は今までどおり `INVALID_INPUT`、「使える引数は --json と --agent だけです」）。製品側の応答の検証（`client.ts` の行の検査）は、決めること 11 の `is_shared_admin_key` を除いて緩めない。
- **利用者に配らない**: `build.mjs` の生成物を増やさない。利用者の Hook の登録を変えない（既定は legacy）。
- **実際の発言を送らない**: 試験の発言は合成した文だけ。マスクは試験用（`SYNTH-SECRET-[0-9a-f]{8}` を `[MASKED:test]` に置き換える）。Adapter は既定のマスクを持たず、差し替え口が無ければ v1 を始めない。
- **試験の隔離**: 一時ディレクトリを `HOME` と `ISAC_GLOBAL_DIR` にする。本人の `~/.isac`・`~/.claude`・`~/.codex`・`~/.local/bin` に触れない。接続先はループバックのスタブか偽の fetch だけ。別プロセスの試験は、終わりに子・孫が残っていないことを、受け口のスクリプトが書いた PID・PGID で確かめる（`statusEnv` が `ISAC_TEST_RUN` を落とすので、`/proc` の環境変数の検索だけには頼らない）。
- **Node と依存**: Node は 24 以上。runtime・Adapter の依存は増やさない。
- **3B の決まりを保つ**: 鍵は経路 → 本人 → セッションの順でだけ取る。`withLocks` を入れ子にしない。通信・子処理の前にすべての鍵を放す。全体の期限は `ctx.lock.now` の時計で見る。状態の場所・形（`$ISAC_GLOBAL_DIR/state/runtime/v1/`、ディレクトリ 0700・ファイル 0600）は 3B のまま（足すのは任意の項目と経路の `resetAll`。3B の `pendingReset` も読む）。キャッシュ専用の鍵（決めること 4）は単独でだけ取る。
- **Hook の決まり**: どの失敗でも終了 0。標準出力は Claude に見せる文か Stop の JSON だけ（診断を混ぜない）。入力が読めなければ出力しない。`ISAC_AUTO_SUMMARY_WORKER=1` なら何もしない。`ISAC_SKIP_USAGE_SEND=1` は `ctx.skipUsage` に写す。全体で 5 秒以内（決めること 10）。
- **入力の判定**:
  - session_id は `^[A-Za-z0-9_-]{1,128}$`。合わなければ何もしない。
  - 背景の通知は、発言が `<task-notification>` か `Another Claude session sent a message` で始まるもの（legacy の `on-prompt.sh` と同じ）。index でも summary でも、通信・案内・状態表示は 0 回で、経路にも前の印にも触れない。
  - 状態表示は、CR・LF を含まず `/^[ \t]*isac[ \t]+status[ \t]*$/i` に一致する人の発言だけ。
- **通信の値**:
  - 通常の index は `POST /context/{project_id}` 1 回。本人の再確認が要るときは `/me`（鍵なしなら `/health`）を足して 2 回まで。
  - `/context` の本文: `query`（マスクした後に先頭 20,000 コードポイント）、`max_tokens`（`MEMORY_MAX_TOKENS`。既定 2,000、1〜100,000 に丸め、数字以外は 2,000）、`session_id`、`exclude_ids`（`injected` の新しい方から 500 件。空なら送らない）、index だけ `record_access:false`、`owner`（決めること 11）。
  - 要求のヘッダー: `accept`、鍵があるときだけ `X-API-Key`。`X-Team-Id` は送らない。鍵をほかのヘッダー・URL に入れない。
  - 互換 GET は summary の POST が 405 のときだけ 1 回。引数は `query`・`max_tokens`・`session_id`・`exclude_ids`（`owner` は入れない。旧版で効かず、メールアドレスを URL に出さないため）。全項目を含むエンコード済みの絶対 URL が UTF-8 で 2,048 バイト以下のときだけ送る。404・401・403・5xx・時間切れでは送らない。index では送らない。
  - 401 / 403（`/me`・`/context`・互換 GET・状態表示・ターン付きの find / read のどれでも）は本人のキャッシュを無効にし（決めること 4 の無効化の世代）、以後の通信をしない。ターン付き操作が返すコードは 401 が `AUTH`、403 が `DENIED`（IF-01）。ローカルの照合の `DENIED` ではキャッシュを無効にしない。エラーの本文を出力に出さない。
  - 通信失敗のキャッシュは Hook の自動の通信だけを止める。ターン付き CLI の明示の操作は読まない（成功したら記録を消す）。単発の CLI は記録を読みも書きもしない。
- **応答の互換**（レビュー D）: 互換 GET の応答だけ、旧版（00cc84f）の省略を許す。`my_todos` が無ければ空の配列、行の `headline`・`review_flag` が無ければ null。値の型が違えば失敗。POST の応答と現行版の形は省略を許さない。
- **エラーの文**: 同じ 8 桁で別の発行になった印は `CONFLICT`「操作開始時と異なる印です」（本文を返さない）。確定済みの印は今までどおり「この印は確定済みです」、期限切れは「この印は期限切れです」。参照からセッションを解決できなければ `CONFIG`（食い違い 5）。
- **診断に残してよいもの**: 操作名・段階・理由・件数だけ。印・本人・パス・検索語・本文・鍵・URL を残さない。
- **コミット**: 末尾に `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## Review Focus

1. Hook の標準入力が想定外の形（JSON でない、`prompt` が文字列でない、1 MiB を超える、UTF-8 でない、`session_id` が無い）→ 終了 0・出力なし・状態も通信も変わらない。経路の前半も行わない（Task 5 `input-malformed`、Task 10 `malformed-no-boundary`）。
2. `/context` が 200 でも本文の形が違う（層が配列でない、`my_todos` の行に `id` が無い）→ 両方式で案内なし・印なし。互換 GET では旧版の省略だけを補う（Task 6 `context-invalid-body`・`compat-old-shape`）。
3. 本人のキャッシュのファイルが壊れている・取得時刻が未来・無効にした後に古い `/me` が戻る → `invalid`・`revoked` として扱い、ローカルの処理で使わず、古い値を復活させない（Task 6 `identity-cache-states`・`identity-no-resurrect`）。
4. 状態表示の子が大量に出力する・出力を閉じた孫が動き続ける → 表示を省き、グループが消えたことを確かめてから戻る。回収できなければ残りの通信 0 回（Task 8 `status-closed-grandchild`、Task 10 `b9-status-unreaped`）。
5. `CLAUDE_PROJECT_DIR` が無い・ディレクトリでない・リンク切れ → v1 を始めず、終了 0・出力なし（Task 5 `origin-missing`）。
6. 経路の `resetAll` と旧 `pendingReset` が壊れている・両方ある → 経路を隔離して新しく始め、例外にしない（Task 2 `reset-shape`）。

## 作業単位と検証の分け方

| 単位 | Task | 単独で確かめる方法 |
|---|---|---|
| Runtime の手直し | 1〜4 | 3B の試験の書き換えと追加。`handle`・`executeTurn` を直接呼ぶ |
| 入力と設定 | 5 | 合成した Hook の入力の表形式の試験 |
| 通信 | 6 | 偽の fetch と、ループバックの `node:http` のスタブ（現行の形と旧版の形） |
| 試行条件 | 7 | 純粋関数の表形式の試験 |
| 状態表示 | 8 | 照合済みの値を確かめる受け口のスクリプトと、プロセスグループの確認 |
| 案内の文 | 9 | `Guidance` の値から文を作る純粋関数の試験 |
| Adapter の本体 | 10 | `runHook` と偽の fetch。一時領域の本物の状態と排他 |
| ターン付き CLI | 11 | `runTurnCli` と偽の fetch。操作例の照合 |
| 本人の変化・鍵と所属 | 12 | `runHook` と `runTurnCli` を組み合わせた手順 |
| プロセスでの確認 | 13 | 束ねた試験用の入口を別プロセスで起動し、時間・子・標準入出力・ヘッダーを見る |
| 再生比較 | 14 | 試験コードの中の対応表で台本を補い、legacy の基準データと v1 の期待値に照らす |
| 文書と仕上げ | 15 | 文書の更新、変異の確認、全体の試験 |

## 受け入れ表との対応

| 受け入れ表・引き継ぎ（verification-p03.md） | Task |
|---|---|
| B5・B8 要確認の数え方・summary の印・todo だけ・該当なし・本人不明・復旧後に古い印で止めない | 9・10 |
| B6・B7 両方式の 405・401・403・本人不明、互換 GET の条件、GET の 401 / 403、index の 405 の次の発言 | 6・10 |
| B9 状態表示の条件（入口あり・なし・ソースだけ欠落）、文の一致、起動 1 回、出力の順、通信の分離 | 8・9・10 |
| B9 起動直前の設定の書き替え、認証失敗後の通信 0 件、TERM を無視する孫、5 秒以内 | 8・10・13 |
| index が使えない・Stop 未登録・実行可否が不明・summary の明示で印なし。背景通知。マスク・接続の失敗で前の印で止めない。試験用マスク | 7・10 |
| 発言時と Stop 時の権限モードの変更 | 3・10 |
| 通信の数（1 回、`/me` を足して 2 回）、owner・exclude_ids・session_id・max_tokens・record_access・todo、初回と継続 | 6・10 |
| 本人の保持期限の前後、401 / 403、接続不能の直後と期限後、明示検索は抑制されない、context だけ遅い・全体が無応答、5 秒未満 | 6・11・13 |
| 計測方法（通常・通知・遅延・オフライン、出力と終了、子と標準入出力が残らない） | 13 |
| 旧版の追試（00cc84f の応答） | 6・13（レビュー D） |
| 引き継ぎ: プロセスグループの ESRCH・`GIT_TERMINAL_PROMPT=0` | 8 |
| 引き継ぎ: `probeLockSupport` を呼ぶ時期 | 10（決めること 3） |
| 引き継ぎ: `replay-find-locked-chain` の差だけを状態の差として認める | 14 |
| 引き継ぎ: `--session` の CLI への接続 | 11 |
| 引き継ぎ: 本人の変化を `DENIED` として出す | 2・4・12（決めること 1・15） |
| 引き継ぎ: 鍵の付け替え | 3・12（決めること 2） |
| 引き継ぎ: `Todo`・`ContextItem` を `/context` の応答に合わせる | 6 |
| 引き継ぎ: 互換 GET の URL の上限は Adapter の `compatGet` | 6 |
| 引き継ぎ: detach・sessionStarted の前に event と ctx を照らす | 1 |
| 引き継ぎ: `identityCached` を本物の Adapter で確かめる | 12 |
| 引き継ぎ: summary の照合値の取り直しはキャッシュで、毎回の追加 HTTP にしない | 6・10 |
| 引き継ぎ: 書けなくする場所をそろえて legacy と比べる（R305 は「経路は書けて、セッションと予約に書けない」） | 14 |
| Astra #207 承認の引き継ぎ 1（本人の変化とリセットの予定） | 2・12 |
| Astra #207 承認の引き継ぎ 2（作り直された印の文） | 1 |
| Astra #209 レビュー A〜E | 「レビュー A〜E の対応」の表 |

## レビュー A〜E の対応

| 指摘 | 満たす Task と試験 |
|---|---|
| A 区切りの前半を本人より先に・逆順の完了・会話全体のリセット | Task 2 `boundary-before-identity`・`slow-identity-reordered`・`reset-all-*`、Task 10 `a-switch-b-me-fails-cache-empty`・`a-switch-b-me-fails-cached`・`slow-me-reordered`、Task 12 `clear-by-b-resets-a` |
| B 本人・鍵・所属の区別、find / read の前後の照合、ローカルの処理、復活の防止 | Task 3 `rebind-*`・`team-change-*`、Task 4 `turnops-identity-*`、Task 6 `identity-cache-states`・`identity-no-resurrect`、Task 12 `key-rotation-*`・`team-change-*` |
| C 再生の対応表・intended の期待値・`skipUsage` | Task 14 `replay-v1-adapt-table`・`replay-v1-intended-*`、Task 10 `skip-usage-send` |
| D 旧版の応答・`compatUrl` の `session_id`・`/me` の 404・`health()` | Task 6 `compat-old-shape`・`compat-url-limit`・`identity-me-404`・`transport-connect-vs-response`、Task 13 `process-old-service-summary` |
| E 子孫の回収・期限切れの伝え方・受け口の取り決め | Task 8 `status-open-grandchild`・`status-closed-grandchild`・`status-term-ignored`・`status-contract`、Task 10 `b9-status-timed-out`・`b9-status-unreaped` |

### 再レビュー（de0f5ad）の対応

| 指摘 | 満たす Task と試験 |
|---|---|
| 1 起点の照合 | Task 2 `origin-mismatch-boundary`・`origin-legacy-route`・`origin-control-reset`、Task 3 `origin-mismatch-stop-issue`、Task 10 `origin-switch-hook` |
| 2 キャッシュの鍵・無効化の競合 | Task 1 `cache-lock-exclusive`・`cache-lock-no-mix`、Task 6 `revoke-while-locked`・`me-two-success-reversed`・`revoke-during-lock-wait`・`revoke-record-failed`、Task 10 `stale-after-reacquire-hook`、Task 11 `stale-after-reacquire-read` |
| 3 旧い印の所属の固定 | Task 3 `team-pin-missing`・`team-pin-null`・`team-pin-queued`・`key-only-keeps-history`、Task 10 `team-change-first-context` |
| 認証エラーの区別 | Task 4 `turnops-auth-codes`、Task 6 `auth-401-403`、Task 11 `turn-cli-auth-codes` |
| 全体の無応答 | Task 6 `context-silent-vs-slow`、Task 10 `silent-vs-slow-hook`、Task 13 `process-unresponsive`・`process-context-slow` |
| 再生の対応・比較の分類 | Task 14 `replay-v1-adapt-table`・`replay-v1-classes`・`replay-v1-turn-flow-chain` |
| 既存の試験の追従 | Task 1・3・4 の Step 3（`scenario-world.ts` の L188・L429・L487） |
| 状態表示の成功の条件 | Task 8 `status-closed-grandchild`・`status-late-reap`・`status-wait-capped` |

### 条件付き承認（a8e3343）の条件の対応

| 条件 | 満たす Task と試験 |
|---|---|
| 1 案内を捨てる発言を残さない | Task 3 `gen-check-before-write`・`stop-gen-mismatch`、Task 10 `stale-after-reacquire-hook`（index・summary × `/context` の最中・状態の鍵を待つ間） |
| 2 無効化の記録の失敗の境界 | Task 6 `gen-file-init-race`・`gen-file-missing`・`save-same-gen-only`・`revoke-slow-me-no-body`・`revoke-cache-dir-unwritable`・`revoke-nothing-writable`・`cleanup-keeps-new-body`、Task 10 `revoke-failed-hook`、Task 11 `revoke-failed-cli` |
| 3 起点の分からない 3B の経路・`/health`・一時ファイル | Task 2 `origin-legacy-dormant`・`reset-legacy-pending`、Task 3 `origin-fill-no-block`、Task 6 `context-silent-vs-slow`・`health-valid-success`、Task 13 `process-unresponsive`・`process-context-slow`（キャッシュあり・なし）、Task 6 `identity-temp-files` |
| 4 試験の補足 | Task 6 `owner-my-todos-stub`（`my_todos:[]`）、Task 14 `replay-v1-todo-kept` |

---

### Task 1: Runtime の手直し（文・状態の項目・event の照合・解決の誤りの区分・状態表示の結果）

**Files:**
- Modify: `packages/runtime/src/turn/turnops.ts`（`checkIssuance` の文。`loadVerified` のセッションが無い場合を `CONFIG` に。食い違い 5）
- Modify: `packages/runtime/src/turn/model.ts`（`SessionState.origin?`、`TurnRecord.combo?`・`TurnRecord.team?`）
- Modify: `packages/runtime/src/turn/store.ts`（`checkSession` が新しい任意の項目を受ける。副作用の無い `peekSession`。`lockFile` の種類に `"cache"`）
- Modify: `packages/runtime/src/turn/lock.ts`（`withCacheLock`。決めること 4。`withLocks` との併用を断る）
- Modify: `packages/test/fixtures/scenario-world.ts`（L188 の `HandleContext` に `origin`、L429 の `showStatus` に `outcome`）
- Modify: `packages/runtime/src/turn/handle.ts`（`dispatch` の先頭で event と ctx を照らす。`HandleContext.origin` を `newSession` に渡す。`showStatus` の結果の `outcome`）
- Test: `packages/test/turnops.test.ts`・`packages/test/turn-find-race.test.ts`（文と区分の書き換え）、`packages/test/turn-store.test.ts`・`packages/test/turn-handle.test.ts`（追加）

**Interfaces:**
- Produces:
  ```ts
  // model.ts（形式は v1 のまま。無ければ undefined）
  type SessionState = { /* 3B の項目 */ origin?: string };                                  // 起点の実体パス（決めること 9）
  type TurnRecord = { /* 3B の項目 */ combo?: string | null; team?: string | null };       // 発行時の組の識別子と所属（決めること 2・8）
  // store.ts
  function peekSession(p: StatePaths, ref: string): { kind: "ok"; value: SessionState } | { kind: "absent" } | { kind: "corrupt" };  // ファイルを動かさない
  function lockFile(p: StatePaths, kind: "route" | "principal" | "session" | "cache", id: string): string;
  // turnops.ts
  export const REISSUED_MESSAGE = "操作開始時と異なる印です";
  // handle.ts
  type HandleContext = { /* 3B の項目 */ origin: string };
  type StatusOutcome = "ok" | "source-missing" | "auth" | "failed" | "timed-out" | "unreaped";
  type HandlePorts = { /* 3B の項目 */ showStatus?(): Promise<{ ok: boolean; authFailed: boolean; outcome: StatusOutcome }> };
  ```
- `dispatch` は、`event.sessionId !== ctx.session.httpSessionId` か `event.projectId !== ctx.session.projectId` なら、鍵を取らず ports も呼ばずに `{enqueue:[]}` を返す。
- `userMessage` の状態表示: `outcome` が `auth`・`timed-out`・`unreaped` なら残りの通信 0 回で終える。`source-missing`・`failed` は summary を続ける（index は 3B どおりそこで終える）。

- [ ] **Step 1: 失敗する試験を書く・直す**
  - `turnops.test.ts` の `read-reissued・read-crossing-expiry` の 3 件と作り直しの 1 件、`turn-find-race.test.ts` の `reissued-later`・`reissued-other-utterance` の期待の文を `"操作開始時と異なる印です"` にする。応答に `data` が無いことも確かめる。確定済みの印（operations-turn.json の 2 件）は「この印は確定済みです」のまま。
  - `turnops-session-absent-config`: 参照のセッションが無い → find・read・report・none のどれも `CONFIG`（終了 2）、HTTP 0 回。印が無い・期限切れ・確定済み（セッションはある）は `CONFLICT`（終了 5）のまま。
  - `store-optional-fields`（turn-store）: `origin`・`combo`・`team` が文字列・null（`combo`・`team`）・無し → 読める。数値 → 隔離。
  - `peek-session-no-side-effect`: 壊れたセッションのファイルに `peekSession` → `corrupt`、ファイルは元の場所のまま、隔離のファイルを作らない。
  - `event-ctx-mismatch`（turn-handle）: sessionId か projectId が ctx と違う人の発言・startup・Stop → `rawState` が前後で同じ、ports の呼び出しは 0 回、鍵のファイルを作らない。
  - `new-session-origin`: 新しいセッションの状態に `ctx.origin` が入る。
  - `status-outcome-stops-comm`: summary で `showStatus` が `timed-out`・`unreaped`・`auth` → `/context` 0 回・案内なし。`source-missing`・`failed` → `/context` 1 回・注入あり。
  - `cache-lock-exclusive`（turn-lock）: 別の接続が同じキャッシュの鍵を持つ間、`withCacheLock` は本体を走らせず、`50 ms` + 許容の時間内に `LockTimeout`。放した後は取れる。残りが 20 ms なら 20 ms で諦める。
  - `cache-lock-no-mix`: `withLocks` の中で `withCacheLock` → 例外（本体は走らない）。`withCacheLock` の中で `withLocks` → 例外。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — 文は定数を使う。`checkIssuance` 以外の「確定済みです」は変えない。`scenario-world.ts` の L188・L429 を新しい型に合わせる（再生の期待値は変えない）。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 作り直された印の文と解決の誤りの区分を直し、状態に起点・組・所属を足す"`

### Task 2: Runtime の手直し（区切りの前半を分ける・会話全体のリセット）

**Files:**
- Modify: `packages/runtime/src/turn/model.ts`（`RouteState.resetAll?`）
- Modify: `packages/runtime/src/turn/store.ts`（`checkRoute` が `resetAll` と 3B の `pendingReset` を受ける。両方あれば隔離）
- Modify: `packages/runtime/src/turn/handle.ts`（`beginBoundary` を公開、`handle` が前半の結果を受ける、`renewRoute`・`pendingResetOf`・`freshSession`）
- Test: `packages/test/turn-handle.test.ts`・`packages/test/turn-store.test.ts`（追加と `display-reset-other-ref` の書き換え）、`packages/test/turn-identity-switch.test.ts`（新規）

**Interfaces:**
- Consumes: Task 1。
- Produces:
  ```ts
  // model.ts
  type RouteState = { /* 3B の項目（pendingReset は読むだけ） */ resetAll?: string; originHash?: string; stopGen?: string };   // 最後の startup / clear の値、固定した起点、Stop の対象の発行時の無効化の世代（決めること 1・4）
  // handle.ts
  type RouteContext = Pick<HandleContext, "paths" | "routeIndex" | "lock" | "maxWaitMs" | "diag" | "deadline" | "now"> & { originHash: string };
  type Boundary = { utterance: string | null; mark: RouteMark; routeUsable: boolean; budget: LockBudget; kind: "user_message" | "startup" | "clear" };
  /** 区切りの前半。経路の鍵だけで発言の値を替え、stopTurn を外す（startup / clear なら resetAll も書く）。本人を使わない */
  function beginBoundary(rc: RouteContext, kind: Boundary["kind"]): Promise<Boundary | { kind: "origin-mismatch" } | null>;
  function handle(ctx: HandleContext, ports: HandlePorts, event: EventV1, o?: { boundary: Boundary }): Promise<Effect>;
  ```
- `handle` は `o.boundary` があれば、人の発言・startup / clear の前半（`markUtterance`）を省き、その値と待ち予算で後半（`confirmUtterance`）から始める。`boundary.kind` が event と合わなければ何もしない。前半が null（鍵の時間切れ）なら 3B どおり何もしない。
- 起点の照合（決めること 1）: `beginBoundary` は経路の鍵の中で、`renewRoute` の前に経路の `originHash` と `rc.originHash` を照らす（3B の形の経路の扱いは決めること 1 のとおり。前半ではセッションを読まない）。違う・確かめられない → 何も書かず `{kind:"origin-mismatch"}`。経路が無い → 今の値で作る。
- `renewRoute` は経路の `sessionRef` を変えない（3B のまま）。経路の `originHash` は書いた後に変えない。startup / clear では `resetAll` を新しい発言の値にし、3B の `pendingReset` を消す。人の発言では両方を引き継ぐ。
- 当て方: 経路 → セッションの鍵を持つ処理は、`resetAll` があり `resetApplied` と違えば `applyPendingReset(s, resetAll)`。`resetAll` が無く 3B の `pendingReset` があれば、今までどおりその参照にだけ当てる。`freshSession` はどちらの値も当て済みとして始める。

- [ ] **Step 1: 失敗する試験を書く**
  - `boundary-before-identity`: 印 `a1` の後、`beginBoundary` だけを呼ぶ（`handle` を呼ばない。本人不明の模擬）→ 経路の `utterance` が新しい値、`stopTurn` が null、`sessionRef` は前のまま。A のセッションのファイルは前後で同じ（確定・切り離しをしない）。続く A の Stop → block なし。
  - `boundary-handed-once`: `beginBoundary` の結果を渡した `handle` は経路の `utterance` を 2 回替えない（`handle` の後の値が前半の値と同じ）。待ち予算は 1 つ（前半で使った時間だけ後半の待ちが短い）。
  - `slow-identity-reordered`: 発言 1 の前半 → 発言 2 の前半と `handle`（印 `t2` を発行）→ 発言 1 の `handle`（遅い `/me` の模擬）→ 発言 1 は何も出さず、`t2` が `latest`、経路の `stopTurn` は `t2`。発言 1 の前半と発言 2 の間の Stop → block なし。
  - `reset-all-other-ref`（Astra の確認 3）: A が m1 を見せて報告（A 自身は clear しない）→ B の clear → A の人の発言 → A の `displayGen` が 1 つ進み、`seen:[]`、find が m1 を返し `seen_count:0`。
  - `reset-all-once`: 同じ `resetAll` は 1 回だけ当てる（A の 2 回目の発言で履歴は消えない）。新しく作った C のセッションには当てない。
  - `reset-legacy-pending`（再レビューで残すことが確定。起点を確かめた条件で行う: 経路に `originHash` があり今の起点と同じ）: 3B の形 `pendingReset:{sessionRef: A, id}` の経路 → A にだけ当て、B には当てない。次の clear で `resetAll` に置き換わり `pendingReset` が消える。
  - `origin-mismatch-boundary`（再レビュー 1）: 起点 O1 で印 `a1`（m1 を見せた）→ 同じ sessionId・同じ本人で起点 O2 の人の発言・startup・clear → どれも `{kind:"origin-mismatch"}`、経路とセッションのファイルは前後でバイトまで同じ、ports の呼び出し 0 回。続く O2 の Stop → block なし・状態は同じ。続く O1 の Stop → `a1` で 1 回 block。
  - `origin-legacy-route`: `originHash` の無い 3B の形の経路で `sessionRef` が結ばれている → 前半は「確かめられない」で何も書かない（呼び出し元の値で上書きしない）。`sessionRef` が null の 3B の経路 → 今の起点を書いて区切る。
  - `origin-legacy-dormant`（条件付き承認の回答 2）: `originHash` が無く `sessionRef` が結ばれた 3B の経路に、未報告の印 `a1` → 人の発言・clear を見送った（経路は変わらない）後、Stop → `a1` で block しない・確定もしない（古い印を復活させない）。人の発言を 3 回続けても経路は休止のまま。
  - `origin-control-reset`（対照）: 同じ起点 O1 で本人だけが違う B の clear → `resetAll` が書かれ、A の次の照合済みの処理で A に当たる。
  - `reset-shape`（Review Focus 6、turn-store）: `resetAll` が数値・空文字、`pendingReset` と `resetAll` の両方 → 経路を隔離。
  - `route-rebound-at-issue`: A が発行（経路は A）→ B が発行 → `route.sessionRef` が B、`stopTurn` が B の印。A の Stop → block なし。B の Stop → 1 回だけ block。
  - `display-reset-other-ref`（既存の書き換え）: B が先に発行し、A の clear → `resetAll` が書かれ、B の次の照合済みの処理で B にも当たる（同じ会話の全参照に効かせるため、期待を「B には当てない」から「B にも 1 回当てる」に変える）。PR の説明に、前の期待を変えた理由（食い違い 6 の確定）を書く。
  - `identity-switch-pending-reset`（turn-identity-switch、Astra の #207 の probe.ts の 4 通り）: A が m1 を見せて報告 → A の clear の 2 段目を時間切れにする → B の「なし／人の発言／startup／clear」→ A の人の発言と find。4 通りとも A の `displayGen` が clear の分だけ進み、`seen:[]`、find が m1 を返し `seen_count:0`。B の startup・clear の場合は B にも当たる。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`。`identity-switch-pending-reset` の startup・clear と `reset-all-other-ref` が、修正前は落ちること。
- [ ] **Step 3: 実装する** — 既存の試験で 3B の `pendingReset` の形を直接読むものを書き換え、PR の説明に列挙する。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 区切りの前半を本人の照合から分け、startup と clear を会話の全参照に効かせる"`

### Task 3: Runtime の手直し（照合値の付け替え・所属の変更・Stop の組）

**Files:**
- Modify: `packages/runtime/src/turn/transition.ts`（`issueTurn` に組と所属、`reconcileBinding`）
- Modify: `packages/runtime/src/turn/handle.ts`（`HandleContext.combo`、`turnEnded`、`issue`、`recordSummary`）
- Modify: `packages/runtime/src/turn/turnops.ts`（印の `team` と照合値の所属が違えば `DENIED`）
- Test: `packages/test/turn-transition.test.ts`・`packages/test/turn-handle.test.ts`・`packages/test/turnops.test.ts`（追加）

**Interfaces:**
- Consumes: Task 1 の `TurnRecord.combo`・`team`、Task 2。
- Produces:
  ```ts
  // transition.ts
  function issueTurn(s: SessionState, turn: string, utterance: string, skipUsage: boolean, now: number, o?: { combo?: string | null; team?: string | null }): SessionState;
  /** 保存した照合値と今の照合値を比べる（決めること 2） */
  function reconcileBinding(s: SessionState, current: SessionBinding, now: number):
    | { kind: "same"; state: SessionState }
    | { kind: "key-rotated"; state: SessionState }    // keyFingerprint だけを付け替えた
    | { kind: "team-changed"; state: SessionState }   // teamId（と keyFingerprint）を付け替え、新しい表示の世代を始めた
    | { kind: "mismatch" };                            // url・originHash・agent・projectId・principal のどれかが違う
  // handle.ts
  type HandleContext = { /* 3B の項目 */ combo?: string | null };
  ```
- `reconcileBinding` は `teamId` を変える前に、`team` が欠けている印（`t.team === undefined`）すべてに旧い `binding.teamId` を書き、明示の null は変えない（決めること 2）。結果の状態を、照合値の変更と同じ 1 回の書き込みで保存する。
- `issue`・`recordSummary`・`turnEnded` は、経路の鍵の中で経路の `originHash` とセッションの `binding.originHash` を今の値と照らし、違えば何もしない（決めること 1）。 compact / resume はセッションの鍵の中で `binding.originHash` を照らす。試験は `origin-mismatch-stop-issue` に compact・resume も入れる。
- 世代（決めること 4）: `HandleContext` に `genValid(): boolean`（世代のファイルを読んで `startGen` と照らす。HTTP 0 回・キャッシュの鍵なし）を足す。`issue`・`recordSummary` は状態の鍵を取った後、書く前に `genValid()` を照らし、false なら書かない。`issue` は経路に `stopGen`（`startGen`）を書く。`turnEnded` は、経路の `stopGen` が今の世代（`genValid()` と同じ読み方）と違えば block しない。
- 3B の形の経路の起点の補い（決めること 1）: `turnEnded` は、経路に `originHash` が無く、結ばれたセッションの `binding.originHash` が今の値と同じときだけ `originHash` を書き足し、その呼び出しでは block も確定もしない。
- `issue` と `recordSummary` は、排他の中で `reconcileBinding` を当て、`mismatch` なら発行・記録をしない（3B どおり）。`key-rotated`・`team-changed` なら状態を書いてから続ける。
- `turnEnded` が `onStop` に渡す `turnCommands` は、`ctx.capabilities.turnCommands` で、`latest` の印の `combo` が空でない文字列で `ctx.combo` と同じときだけ true（決めること 8）。
- `executeTurn` は、印の `team`（`undefined` のときだけ保存した `binding.teamId`。null は null のまま）が今の `binding.teamId` と違えば `DENIED`。

- [ ] **Step 1: 失敗する試験を書く**
  - `combo-recorded`（turn-transition）: `issueTurn(..., {combo:"c1", team:"t1"})` の印の `combo` が `"c1"`、`team` が `"t1"`。省略なら null。
  - `combo-stop-mismatch`（turn-handle）: 組 `c1` で発行して検索した未報告の印に、`ctx.combo` が `c2`・`null` の Stop → block なし、印は `missing`、`latest` は null。続けて `c1` に戻した Stop → block なし・状態は変わらない。報告済みなら `reported` に確定。
  - `combo-stop-null-pair`: `combo` の無い印（3B の形）に `ctx.combo:null` の Stop → block なし（null どうしで止めない）。
  - `combo-stop-match`: 同じ組なら 3B と同じく 1 回だけ block。
  - `rebind-key-rotation`: 開いた印 `aaaa0001` があるセッションに、鍵の指紋だけが違う照合値で人の発言 → 新しい印を発行し、保存した `binding.keyFingerprint` が新しい値。旧い指紋の `binding()` での report は `DENIED`、新しい指紋では `aaaa0001` への遅延報告が `recorded:true`。
  - `rebind-summary`: 同じ条件で summary の発言 → 照合値を付け替え、`recordSummary` が `recorded`（`injected` に m1）。同じ内容の 2 回目の発言で m1 を `exclude_ids` に入れる（繰り返し見せない。baseline.log「summary after key change」の逆）。
  - `team-change-new-gen`: 同じ本人で teamId が `t1` → `t2` の人の発言 → 照合値の teamId が `t2`、`displayGen` が 1 つ進み `seen`・`injected` が空。`team:"t1"` の旧い印への find・read・report は `DENIED`。新しい印の `team` は `t2`。送信待ちの旧い印の `team` は `t1` のまま。
  - `team-change-summary`: summary でも同じく新しい世代を始める。
  - `team-pin-missing`（再レビュー 3）: `team` の無い 3B の形の印 `a1`（照合値は t1）→ t2 への付け替え → 保存された `a1.team` が `"t1"`。`a1` への find・read・report・none は `DENIED`。
  - `team-pin-null`: 明示の `team:null` の印 → t2 への付け替えの後も `null` のまま、操作は `DENIED`。`??` で書いた変異（Task 15 の 5）で落ちる。
  - `team-pin-queued`: `team` の無い送信待ちの印（`send:"queued"`）→ 付け替えの後に `team:"t1"`、`send` は変わらない。
  - `key-only-keeps-history`: 鍵だけの交換 → `seen`・`injected`・`displayGen` が前のまま。印の `team` も変わらない。
  - `gen-check-before-write`（条件付き承認の条件 1）: `issue`・`recordSummary` の状態の鍵を待つ間に世代が変わる（同じ本人・所属の照合値のまま）→ 印・`stopTurn`・`injected` を書かない。Astra の追試の対照（書く前の確認あり）と同じく、`stopTurn` は null、`injected` は空。
  - `stop-gen-mismatch`: 印を発行して経路に `stopGen` を書いた後、出力の前に世代が変わる → 続く Stop は block しない。後の発言が発行した印の Stop は、今の世代なので 1 回 block。
  - `origin-fill-no-block`: 3B の形の経路で、結ばれたセッションの起点が今と同じ → Stop は `originHash` を書き足し、block も確定もしない。次の発言からは通常どおり。起点が違えば書き足さない。
  - `origin-mismatch-stop-issue`（再レビュー 1）: 経路の起点 O1 に対して、起点 O2 の Stop・発行・summary の記録 → 状態を変えず、block も印もない。
  - `rebind-refused`: 本人・接続先・起点のどれかが違えば付け替えず、印を出さない。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — `scenario-world.ts` の `HandleContext` に有効な `combo`（`turnCommands` が true の手順だけ値）を入れる。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 鍵の交換と所属の変更を分けて照合値を付け替え、Stop で発行時の組を照らす"`

### Task 4: Runtime の手直し（ターン付き操作の本人の確認）

**Files:**
- Modify: `packages/runtime/src/turn/turnops.ts`（`TurnContext` の `identity`・`localIdentity`・`stillValid`、`loadVerified`、find・read・report・none の照合の順）
- Modify: `packages/test/fixtures/scenario-world.ts`（L487 の `me` を `identity`・`localIdentity`・`stillValid` の差し替え口に替える）
- Test: `packages/test/turnops.test.ts`・`packages/test/turn-find-race.test.ts`（追加）

**Interfaces:**
- Consumes: Task 1・3。
- Produces:
  ```ts
  type Identity = { principal: string; userId: string | null; teamId: string | null; sharedAdmin: boolean | null };
  type TurnContext = RuntimeContext & { /* 3B の項目から me() を除く */
    /** HTTP 0 回。本人のキャッシュの fresh・expired だけを値にする（決めること 4・5） */
    localIdentity(): Identity | "unknown";
    /** fresh のキャッシュか /me。force なら必ず /me（team の read の後） */
    identity(o: { force: boolean }): Promise<Identity | "unknown" | { auth: 401 | 403 }>;
    /** 設定を起点で解決し直し、本人のキャッシュの世代と値が通信の前と同じか */
    stillValid(): boolean;
  };
  ```
- find / read: 排他の中でローカルの照合値と印を照らす → 鍵を放して `identity({force:false})` → 保存の本人・印の `team` と照らす（違えば `DENIED`、分からなければ `UNAVAILABLE`、`{auth:401}` は `AUTH`、`{auth:403}` は `DENIED`）→ 通信（本体の 401 は `AUTH`、403 は `DENIED`）→ `stillValid()` と、team の read なら `identity({force:true})` で照らし直す（違えば本文を返さず `DENIED`）→ 排他の中で結果を記録（鍵を取り直した後にも `stillValid()` を照らし、違えば本文を返さない）。
- report / none: 排他の中でローカルの照合値と `localIdentity()` を照らす（違えば `DENIED`、分からなければ受けて記録だけ）。HTTP 0 回。

- [ ] **Step 1: 失敗する試験を書く**
  - `turnops-identity-local-first`: 印が無い・ローカルの照合値が違う → `identity` を呼ばず（0 回）、HTTP 0 回で断る。
  - `turnops-identity-find`: `identity` が保存と違う本人 → `DENIED`、find の HTTP 0 回。`unknown` → `UNAVAILABLE`。
  - `turnops-auth-codes`（再レビューの IF の食い違い）: `identity` が `{auth:401}` → `AUTH`、`{auth:403}` → `DENIED`。find・read の本体の 401 → `AUTH`、403 → `DENIED`。どれもキャッシュの無効化の差し替え口が 1 回呼ばれる。ローカルの照合の `DENIED`（印の `team` の違い・指紋の違い）では 0 回。
  - `turnops-stale-after-relock`: 通信の後、鍵を取り直すまでの間に `stillValid()` が false に変わる → 本文を返さず、`seen` に足さない。
  - `turnops-identity-changed-during`: find・read の通信中に、本人のキャッシュの世代が進む・設定の接続先が変わる → 本文・見出しを返さず `DENIED`、`seen` に足さない。
  - `turnops-team-read-forced-me`: team の記憶の read → 本文を取った後に `identity({force:true})` が 1 回。新しいキャッシュがあっても呼ぶ。所属が違えば本文を返さない。
  - `turnops-identity-report-local`: report・none は `identity` を 0 回、HTTP 0 回。`localIdentity` が違う本人 → `DENIED`。`unknown` → 受けて `recorded:true`。
  - `turnops-identity-no-null-skip`: `localIdentity` が `unknown` の find → 照合を省かず `identity` を呼ぶ。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — 照合は `turnops.ts` の 1 か所に置き、`DENIED` の文は `deniedBinding()` を使う。単発の CLI の `execute.ts` は変えない。`scenario-world.ts` の L487 を新しい差し替え口に替え、3B の再生の期待値は変えない（再生を実通信に変える必要は無い）。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: ターン付きの find と read で本人を通信の前後に照らし、report と none はローカルで照らす"`

### Task 5: Adapter の骨組み（入力の変換と設定の解決）

**Files:**
- Create: `packages/adapters/claude/src/input.ts`
- Create: `packages/adapters/claude/src/config.ts`
- Modify: `packages/runtime/src/config.ts`（`CLAUDE_PROJECT` を `projectSource:"claude"` で表す選択肢）
- Modify: `packages/cli/src/buildhash.ts`（`["packages/adapters/claude/src", ".ts"]`）、`packages/tsconfig.json`（`include` に `adapters`）
- Test: `packages/test/claude-input.test.ts`、`packages/test/buildhash.test.ts`・`packages/test/config.test.ts`（追記）

**Interfaces:**
- Produces:
  ```ts
  // input.ts
  type ClaudeHookName = "SessionStart" | "UserPromptSubmit" | "Stop" | "PostToolUse" | "PreCompact" | "SessionEnd";
  type ParsedInput =
    | { kind: "event"; event: EventV1; permissionMode: string | null }
    | { kind: "skip"; reason: "invalid-input" | "invalid-session-id" | "unsupported-event" | "worker" };
  function parseHookInput(name: ClaudeHookName, stdin: string, o: { projectId: string; now(): number; env: NodeJS.ProcessEnv }): ParsedInput;
  function isNotification(prompt: string): boolean;
  function isStatusRequest(prompt: string): boolean;
  // config.ts
  type HookConfig = {
    origin: string; originHash: string; baseUrl: string; apiKey: string | null; keyFingerprint: string;
    projectId: string; projectSource: "local" | "claude" | "global"; globalDir: string; maxTokens: number;
    contextMode: "index" | "summary"; skipUsage: boolean;   // ISAC_SKIP_USAGE_SEND === "1"
  };
  function resolveHookConfig(env: NodeJS.ProcessEnv, fs: ConfigFs, salt: (paths: StatePaths) => Buffer): HookConfig | { skip: "no-origin" | "config" };
  // runtime/src/config.ts
  function resolveConfig(env, cwd, fs, o?: { claudeProject?: boolean }): ResolvedConfig;
  ```
- 変換: UserPromptSubmit → `user_message`（`origin` は `isNotification` で決める。人の発言で `isStatusRequest` なら `statusRequested:true`）、Stop → `turn_ended`、SessionStart → `session_started`（`source` が startup / resume / clear / compact 以外なら skip）。PostToolUse・PreCompact・SessionEnd は `unsupported-event`。`agent` は `"claude-code"`。
- 設定: 起点は `CLAUDE_PROJECT_DIR` の実体パス、`originHash` はその SHA-256。プロジェクトは起点の `.isac.yaml` → `CLAUDE_PROJECT` → `default_project`。`contextMode` は `ISAC_CONTEXT_MODE` → `config.yaml` の `context_mode`、知らない値は `index`。

- [ ] **Step 1: 失敗する試験を書く**
  - `input-events`: 3 種類のイベントの代表の入力 → 期待の `EventV1`（`permission_mode` があれば `permissionMode`、無ければ null）。
  - `input-notification`: `<task-notification>…`・`Another Claude session sent a message…` → `origin:"notification"`。途中に含むだけなら human。
  - `input-status`: `isac status`・`ISAC STATUS`・`\tisac\tstatus  ` → `statusRequested:true`。`isac statuses`・`isac status --no-cache`・`例\nisac status`・`isac status\r` → 通常の発言。
  - `input-malformed`（Review Focus 1）: JSON でない・`prompt` が数値・`session_id` が無い・129 文字や `../x`・UTF-8 でない → skip。
  - `input-worker`: `ISAC_AUTO_SUMMARY_WORKER=1` → `worker`。
  - `origin-missing`（Review Focus 5）: `CLAUDE_PROJECT_DIR` が無い・ファイル・リンク切れ → `{skip:"no-origin"}`。
  - `config-project-order`・`config-max-tokens`（未設定 2,000、`"0"` → 1、`"100001"` → 100,000、`"abc"` → 2,000、`"0002"` → 2）・`config-context-mode`。
  - `config-skip-usage`: `ISAC_SKIP_USAGE_SEND=1` → `skipUsage:true`、`"0"`・未設定 → false。
  - `buildhash-adapters`: `buildHashFiles` に `packages/adapters/claude/src/input.ts` が入る。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`。`npm run build` の後に既存の `cli.test.ts` も通ること。
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: Claude の Hook の入力をイベントに変換し、起点から設定を解決する"`

### Task 6: 通信（接続・本人のキャッシュ・/health・/context・互換 GET・旧版）

**Files:**
- Create: `packages/adapters/claude/src/transport.ts`
- Create: `packages/adapters/claude/src/identity.ts`（本人のキャッシュ・`health()`・`resolveIdentity`・`ownerFor`）
- Create: `packages/adapters/claude/src/context.ts`
- Modify: `packages/client/src/client.ts`（`me()` が `is_shared_admin_key: boolean | null` も返す。無ければ null、真偽値でも null でもなければ `INVALID_RESPONSE`）
- Modify: `packages/runtime/src/turn/model.ts`（`Todo`・`ContextItem` を `/context` の応答に合わせる）
- Modify: `packages/runtime/src/turn/handle.ts`（`ContextResult` に `{ kind: "invalid" }`。`timeout` の `reachable` は接続の確立で決める）
- Modify: `packages/runtime/src/turn/store.ts`（一時ファイルから置換する書き込みを `writeFileAtomic(path, text)` として公開。一意の一時ファイル名、`sweepTemp` を呼ばない）
- Create: `packages/test/fixtures/memory-stub.ts`（現行の形と旧版 00cc84f の形を返す偽の fetch。`my_todos` は `myTodosFilter` と同じ規則。要求のヘッダーを記録）
- Test: `packages/test/claude-comm.test.ts`、`packages/test/client.test.ts`（追記）

**Interfaces:**
- Consumes: Task 5 の `HookConfig`、Task 4 の `Identity`。
- Produces:
  ```ts
  // transport.ts（決めること 14）
  type TransportError = Error & { phase: "connect" | "response" };
  function createTransport(o: { connectTimeoutMs: number; connect?: (opts: object) => import("node:net").Socket }): typeof fetch;   // 失敗は TransportError
  // identity.ts（決めること 4・5・11・14）
  export const IDENTITY_TTL_MS = 300_000, OFFLINE_TTL_MS = 30_000, CONNECT_TIMEOUT_MS = 1_000;
  type CacheState = "fresh" | "expired" | "revoked" | "invalid" | "absent";
  type CacheStamp = { gen: string; ver: string | null };          // 無効化の世代と本体の版（決めること 4）
  type IdentityStore = {
    read(now: number): { state: CacheState; identity: Identity | null; stamp: CacheStamp };
    /** withCacheLock の中で stamp が同じときだけ書く。書けなければ、先に書かれた値が本人・所属とも同じときだけ "same" */
    save(i: Identity, now: number, stamp: CacheStamp): Promise<"saved" | "same" | "rejected">;
    /** 世代のファイルを置換で切り替え、失敗したら世代のファイルを消す。どちらもできなければ "failed"（本体の削除は成功に数えない） */
    revoke(): Promise<"revoked" | "failed">;
    /** withCacheLock の中で、gen が今の世代と違う本体だけを消す */
    sweepStaleBody(): Promise<void>;
    genNow(): string | null;                                      // HTTP 0 回で今の無効化の世代を読む（欠落・破損・読めなければ null = 本体を使わない）
    establishGen(): Promise<string | null>;                       // /me の前に世代を確立する（無ければ O_EXCL で作る。競合したら先の値）
    offline(now: number): boolean; markOffline(now: number): void; clearOffline(): void;
  };
  function identityStore(paths: StatePaths, cfg: HookConfig): IdentityStore;
  function health(transport: typeof fetch, baseUrl: string, deadline: number, clock: () => number)
    : Promise<{ kind: "ok"; authRequired: boolean } | { kind: "unreachable" } | { kind: "slow" } | { kind: "invalid" }>;
  function resolveIdentity(store: IdentityStore, cfg: HookConfig, o: { now(): number; clock(): number; deadline: number; fetch: typeof fetch; force?: boolean })
    : Promise<{ kind: "ok"; identity: Identity; fetched: boolean; gen: string } | { kind: "unknown"; reason: "unreachable" | "slow" | "unsupported" | "invalid" | "offline" | "conflict" | "revoke-failed" } | { kind: "auth"; status: 401 | 403 }>;
  function toBinding(cfg: HookConfig, i: Identity): SessionBinding;
  function ownerFor(i: Identity, gitEmail: () => Promise<string | null>): Promise<string | null>;   // 個人の鍵は userId、匿名・共有・不明は git の email
  // context.ts
  function contextBody(o: { query: string; maxTokens: number; sessionId: string; owner: string | null; injected: string[]; mode: "index" | "summary" }): Record<string, unknown>;
  function parseContext(j: unknown, o: { compat: boolean }): ContextResult;   // compat のときだけ旧版の省略を補う
  function compatUrl(baseUrl: string, projectId: string, q: { query: string; maxTokens: number; sessionId: string; exclude: string[] }): string | null;  // 全項目込みで 2,048 バイトを超えれば null
  ```
- 本人: 鍵があれば `GET /me`（`min(呼び出しの期限, 今 + 1,000)` の期限の Client を、そのたびに作る）。404 などで `/me` に対応していなければ `unknown:"unsupported"`（鍵を外して試さない）。鍵が無ければ `health()` の `auth_required:false` のときだけ匿名。401 / 403 は `await revoke()` して `{kind:"auth", status}`（呼び出し元が 401 を `AUTH`、403 を `DENIED` にする）。`save` が `rejected` なら `unknown:"conflict"`。接続の確立に失敗したら `markOffline`、どこかで成功したら `clearOffline`。応答が遅いだけなら失敗として残さない。
- `/context`: 接続の確立に失敗 → `unreachable`（直前の `/me` が成功していても印なし）。接続した後の時間切れ → 同じ発言でサービスの応答を得ていれば `timeout, reachable:true`。得ていなければ（キャッシュで `/me` を省いた）index に限り `health()` を残り時間の中で 1 回呼び、応答があれば `reachable:true`、無ければ `reachable:false`（決めること 14）。

- [ ] **Step 1: 失敗する試験を書く**（偽の fetch は要求の method・path・本文・ヘッダーを記録する）
  - `client-me-shared-admin`（client.test）: `is_shared_admin_key:true` → true、無し → null、`"yes"` → `INVALID_RESPONSE`。単発の find・read・save の出力は変わらない。
  - `comm-index-fresh`: 新しいキャッシュ → 要求は `[POST /context/demo]` だけ。本文は `query`（マスク後）・`max_tokens:2000`・`session_id:"s1"`・`record_access:false`。`injected` が空なら `exclude_ids` を送らない。
  - `comm-index-expired`: キャッシュの期限切れ → `[GET /me, POST /context/demo]`。2 回目の照合値はキャッシュから取る。
  - `comm-summary`: summary → `record_access` を送らない。`/context` の後の照合値の取り直しで HTTP は増えない。
  - `comm-anonymous`: 鍵なし・期限切れ → `[GET /health, POST /context]`。`auth_required:true` で鍵なし → 本人不明で POST 0 回。
  - `headers-post-get`（食い違い 8）: 鍵あり → POST・互換 GET とも `X-API-Key` だけ、`X-Team-Id` なし、鍵の値がほかのヘッダー・URL に無い。鍵なし → `X-API-Key` なし。
  - `identity-ttl`: 取得から 299,999 ms は使う、300,000 ms で取り直す。
  - `identity-cache-states`（Review Focus 3）: 途中で切れた JSON・形が違う → `invalid`、取得時刻が未来 → `invalid`、`revoke()` の後 → `revoked`。どれも `read()` が値を返さず、発言では 1 回だけ取り直して上書きする。
  - `identity-no-resurrect`: `/me` #1 を始める → その間に `/context` の 401 で `revoke()` → `/me` #1 が成功で戻る → `save` が `rejected`、#1 の呼び出しは本人不明、キャッシュは `revoked` のまま。キャッシュの鍵を別の接続で持っている間の `save` も `rejected`（50 ms で諦める）。
  - `revoke-while-locked`（再レビュー 2）: 別の接続がキャッシュの鍵を 50 ms を超えて持つ間に `revoke()` → `"revoked"`（無効化の世代は切り替わり、本体は残る）。直後の `read()` は `revoked`、その値で Stop は block しない。鍵を放した後に、無効化の前から待っていた遅い `/me` が戻る → `rejected`、古い値は保存も採用もされない。
  - `me-two-success-reversed`: 同じ世代から `/me` A（所属 t1）と B（所属 t2）を始め、B が先に戻って保存 → A が後で戻る → `rejected`、A の呼び出しは本人不明（t1 を使わない）、キャッシュは t2。A も t2 を返した場合は `same` で使える。
  - `revoke-during-lock-wait`: `save` がキャッシュの鍵を待つ間に `revoke()` → 鍵を取った後に世代が違うので書かない。
  - `revoke-record-failed` を 3 つに分ける（条件付き承認の条件 2）:
    - `revoke-slow-me-no-body`: 本体の無い状態（世代 g0）で `/me` A を始める → 別の成功が本体を書く → 401 で世代の置換が失敗し、世代のファイルの削除で失効 → A が遅れて戻る → `rejected`（世代が g0 と違う）、A は使われない。次の Stop は block しない。
    - `revoke-cache-dir-unwritable`: `cache/` だけを 0500 にして 401 → 世代の置換で `"revoked"`（本体は残る）。別プロセスの `read()` は `revoked`、旧い `/me` は `rejected`、次の Stop は block しない。
    - `revoke-nothing-writable`: `v1/` も 0500 にする（世代の置換も削除もできない）→ `"failed"`。この呼び出しは中止され、試験はその保証（出力 0 件・後の通信 0 回・診断 `REVOKE_FAILED`）だけを確かめる。後のプロセスが旧いキャッシュを使いうることは既知の限界として記録する（試験では保証しない）。
  - `gen-file-init-race`: 世代のファイルが無い状態で 2 つの処理が同時に確立 → 一方が作り、他方は作られた値を読み、上書きしない。
  - `gen-file-missing`: 世代のファイルが欠けている・壊れている・読めない（0000）→ 既存の本体は `revoked` 扱いで使わない。発言では新しい一意の世代で確立し直してから `/me`。
  - `save-same-gen-only`: 同じ世代で別の `/me` が同じ本人・所属を先に保存 → `same`。世代が変わった後に同じ値の保存 → `rejected`。
  - `cleanup-keeps-new-body`: 世代の切り替えの後に別の `/me` が今の世代で本体を書く → 遅れて走った `sweepStaleBody` はその本体を消さない。旧い世代の本体だけを消す。
  - `cache-await`: `save`・`revoke` の戻り値を待たずに次へ進む呼び出しが無いこと（型の検査と、遅い `save` の後に `read()` が新しい値を返すこと）。
  - `identity-temp-files`: 書き込みの失敗の後に自分の一時ファイルが残らない。他の書き手の一時ファイル（別の名前）と世代のファイルは消さない。
  - `identity-me-404`（レビュー D）: 鍵あり・`/me` が 404 → `unknown:"unsupported"`、`/health` も鍵なしの要求も 0 回。
  - `offline-ttl`: 接続の確立の失敗の後、29,999 ms までは自動の通信 0 回、30,000 ms で試す。成功で記録を消す。応答が遅いだけ・500 の後は記録しない。
  - `offline-shared-across-projects`: プロジェクト demo で接続に失敗 → 同じ接続先と鍵の other でも 30 秒は自動の通信 0 回。本人のキャッシュは別。
  - `auth-401-403`: `/me`・`/context`・互換 GET の 401 / 403 → キャッシュが `revoked`、以後の要求 0 回、戻り値に本文を含めない。`/me` の戻り値は 401 と 403 で `status` が違う（1 つの値に丸めない）。
  - `index-405-then-post`: index の 405 → GET 0 回、次の発言はまた POST する。
  - `summary-405-compat`: summary の 405 → マスク後の同じ検索語で GET 1 回。404・401・403・500・時間切れの後の GET は 0 回。
  - `compat-url-limit`: `query`・`max_tokens`・`session_id`・`exclude_ids` をすべて含め、日本語・空白・予約文字（`&=#%+`）で URL が 2,047 / 2,048 / 2,049 バイト → GET 1 / 1 / 0 回。`session_id` が URL にあり、`owner` が無い。
  - `compat-old-shape`（レビュー D）: 互換 GET の 200 が旧版の形（`global_knowledge`・`team_knowledge`・`project_decisions`・`project_recent`・`total_tokens` だけ、行に `headline`・`review_flag` が無い）→ `my_todos` は空、`headline`・`review_flag` は null で `ok`。行の `headline` が数値 → `invalid`。同じ形の POST の 200 → `invalid`（省略は互換 GET だけ）。
  - `query-cut`・`exclude-ids-500`（前の版のまま）。
  - `owner-by-identity`（決めること 11）: 個人の鍵 → `owner` は `user_id`、git の差し替え口は 0 回。匿名・共有の管理者キー・`sharedAdmin:null` → git の差し替え口の値（起点を作業場所にして取る）。git が null → `owner` を送らない。
  - `owner-my-todos-stub`: `memory-stub.ts` の規則（service-now.log と同じ結果になることを試験の中で表にして確かめる）で、個人の鍵・git のメールアドレスなし → t1 が返る。匿名・git なし → `owner` を送らず、現行のサーバーと同じく `my_todos:[]`。
  - `context-invalid-body`（Review Focus 2）: 200 で `my_todos` が文字列 → `{kind:"invalid"}`。
  - `context-review-ids`: 4 層の要確認の ID を重複なく数え、`my_todos` の要確認は数えない。
  - `transport-connect-vs-response`: 接続が 1,000 ms 確立しない → `phase:"connect"`。接続した後に応答が無い → `phase:"response"`。リダイレクト → 失敗。どの場合も、試験の終わりに開いたソケット・タイマーが無い。
  - `health-valid-success`: `/health` が 200 で本文が壊れている・`auth_required` が無い・500 → 到達とみなさない。期限は残り時間と 500 ms の短い方（残り 200 ms なら 200 ms で打ち切る）。
  - `context-silent-vs-slow`（再レビューの IF の食い違い。キャッシュあり・なしの 2 通りずつ）: (a) 接続は受けるが何も応答しないサービス、(b) `/context` だけが遅いサービス。キャッシュあり: (a) は `/health` も応答せず `reachable:false`、(b) は `/health` が応答して `reachable:true`。どちらも `/health` は 1 回だけ。キャッシュなし: (a) は `/me` が応答せず本人不明（`/context` 0 回）、(b) は `/me` が応答したので `/health` 0 回で `reachable:true`。接続の確立の失敗・401 / 403 の後は `/health` 0 回。
  - `context-connect-fail-after-me`: `/me` が成功した直後に `/context` の接続が失敗 → `unreachable`（index でも印なし）。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — `/context` の要求は `context.ts` が `transport` で直接送り、`parseContext` で検証する。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 接続・本人のキャッシュ・/context・互換 GET と旧版の応答を Adapter に足す"`

### Task 7: 試行条件と turnCommands

**Files:**
- Create: `packages/adapters/claude/src/trial.ts`
- Test: `packages/test/claude-trial.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type CommandStyle = "heredoc" | "pipe";
  type ComboKey = { permissionMode: string; style: CommandStyle; entry: "path" | "absolute" };
  type TrialRecord = { v: 1; combos: ComboKey[] };      // 3C は差し替え口から受け取る（ファイルの形は 3F）
  function comboId(k: ComboKey): string;
  type CapabilityInputs = {
    optIn: boolean; trial: TrialRecord | null; permissionMode: string | null; style: CommandStyle; entry: "path" | "absolute";
    entryPresent: boolean; stopRegistered: boolean | null; lockSupported: boolean; contextMode: "index" | "summary"; sessionId: boolean;
  };
  function capabilitiesFor(i: CapabilityInputs): { capabilities: Capabilities; mode: "index" | "summary"; combo: string | null };
  ```
- `turnCommands` は、`contextMode === "index"`・`optIn`・`entryPresent`・`stopRegistered === true`・`lockSupported`・`permissionMode !== null`・確認記録に今の組がある、のすべてのときだけ true。`mode` は `turnCommands && turnEnd` のときだけ index。`combo` は `turnCommands` が true のときだけ値。明示の summary は `turnCommands:false`・`combo:null`・`mode:"summary"`（決めること 8）。

- [ ] **Step 1: 失敗する試験を書く**
  - `trial-match`: 記録にある組 → `turnCommands:true`・`mode:"index"`・`combo` が `comboId` と同じ。
  - `trial-mode-missing`: `permissionMode:null` → false・summary・`combo:null`。
  - `trial-unknown-mode`: 記録に無いモード・書き方・入口の表記 → false。
  - `trial-optin-required`: `optIn:false` → false。
  - `summary-explicit`: `contextMode:"summary"` → 条件がそろっても `turnCommands:false`・`combo:null`・summary。
  - `stop-unregistered`・`entry-absent`・`lock-unsupported` → summary。
  - `combo-id-stable`: 同じ組で同じ値、項目の順を変えた入力でも同じ値、別の組で別の値、16 桁の小文字 16 進。
- [ ] **Step 2〜4** — `cd packages && npm test` で失敗 → 実装 → 通過。
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 試行条件の組から turnCommands と組の識別子を計算する"`

### Task 8: 状態表示の子（起動・停止・回収・受け口の取り決め）

**Files:**
- Create: `packages/adapters/claude/src/status.ts`
- Create: `packages/test/fixtures/status/`（`contract.sh`〔標準入力の JSON を期待値と照らし、違えば終了 4〕・`ok.sh`・`auth.sh`・`source-missing.sh`・`open-grandchild.sh`・`closed-grandchild.sh`・`term-ignore.sh`・`flood.sh`。どれも自分と孫の PID・PGID をファイルに書く。合成の出力だけ）
- Test: `packages/test/claude-status.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type StatusRequest = { url: string; projectId: string; auth: "key" | "anonymous"; apiKey: string | null; remainingMs: number };
  type StatusResult = { outcome: StatusOutcome; output: string; pgid: number | null };   // StatusOutcome は Task 1
  function runStatusChild(file: string, req: StatusRequest, o: {
    deadline: number; now(): number; env: NodeJS.ProcessEnv;
    termGraceMs?: number /* 100 */; endMarginMs?: number /* 300 */; closeWaitMs?: number /* 200 */;
    groupWaitMs?: number /* 200 */; maxOutputBytes?: number /* 65_536 */;
  }): Promise<StatusResult>;
  function statusEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  ```
- 起動は `spawn(file, ["status"], { detached: true, shell: false, stdio: ["pipe", "pipe", "ignore"], env: statusEnv(...) })`。`unref()` は使わない。標準入力に決めること 6 の JSON を 1 行書いて閉じる。
- 完了: `ok` は、期限（`deadline - endMarginMs`）の内に、先頭のプロセスの正常な終了（終了 0）・標準出力の EOF・グループの消滅（10 ms ごとに `process.kill(-pgid, 0)` を見て ESRCH）を**すべて**確かめられたときだけ。先頭が終わってもグループが残れば `groupWaitMs` まで待ち、まだ残れば SIGTERM → `termGraceMs` → SIGKILL → もう一度確かめる（ここまでを期限の内に終えれば、先頭の終了値に従う）。期限に達した後で回収できたら `timed-out`、回収を確かめられなければ `unreaped`。`timed-out`・`unreaped` はどちらも出力を捨て、後の通信は 0 回（Task 1）。`groupWaitMs`・`termGraceMs`・`closeWaitMs` のどの待ちにも、全体の期限（`deadline`）を上限として当てる。起動の失敗・不正な PID ではシグナルを送らない。待ち時間の残りが 0 以下なら起動しない（`failed`）。

- [ ] **Step 1: 失敗する試験を書く**
  - `status-contract`: `contract.sh` に照合済みの値（接続先・project_id・`auth`・鍵・残り時間）を渡す → 終了 0。値を 1 つずつ変えた要求 → 受け口が終了 4 で `failed`。引数は `["status"]` だけ、環境に `GIT_TERMINAL_PROMPT=0` があり `ISAC_MEMORY_API_KEY`・`MEMORY_SERVICE_URL` が無い。
  - `status-exit-codes`: 終了 0 → `ok` と出力、3 → `auth`・出力なし、2 → `source-missing`・出力なし、1 → `failed`。
  - `status-open-grandchild`: 先頭がすぐ終わり、TERM を無視する孫が標準出力を開いたまま残る → 期限で止まり `timed-out`、戻った後に記録した PGID で `process.kill(-pgid, 0)` が ESRCH、孫の PID も ESRCH。経過は期限 + 600 ms 以内。
  - `status-closed-grandchild`（レビュー E。実プロセス）: 先頭が出力を書いて終わり、標準入出力を閉じた孫が動き続ける → 先頭の終了と EOF の後もグループが残るので、200 ms 待ってから TERM。孫が TERM で終わり、ここまでが期限の内なら `ok`（出力あり）。戻った後に記録した孫の PID と PGID が ESRCH。
  - `status-late-reap`: 同じ孫が TERM を無視し、KILL で消えたのが期限の後 → `timed-out`・出力なし。
  - `status-unreaped-sim`（模擬はこの分岐だけ）: `process.kill` の差し替えで KILL の後もグループが残る → `unreaped`・出力なし。
  - `status-wait-capped`: 全体の期限が先頭の終了の 50 ms 後 → `groupWaitMs`（200 ms）を待たず、期限で止めて `timed-out`。経過は期限 + 許容の時間内。
  - `status-term-ignored`（実プロセス）: 先頭が TERM を無視 → 100 ms 後に KILL、同じく ESRCH。期限で止めたので `timed-out`。
  - `status-spawn-fail`: 存在しないファイル → `failed`、`pgid:null`、シグナル 0 回。
  - `status-output-cap`（Review Focus 4）: 1 MiB の出力・NUL を含む出力 → 64 KiB を超えたら `failed`・出力なし、期限内に回収。
  - `status-no-budget`: 残りが 0 以下 → 起動 0 回・`failed`。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`。`claude-status.test.ts` を 10 回続けて流して 10 回とも通ること。
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 状態表示の子をプロセスグループで起動し、グループが消えるまで確かめて回収する"`

### Task 9: 案内の文（render）

**Files:**
- Create: `packages/adapters/claude/src/render.ts`
- Test: `packages/test/claude-render.test.ts`

**Interfaces:**
- Consumes: 3B の `Guidance`・`GUIDANCE_TEXT`、Task 7 の `CommandStyle`。
- Produces:
  ```ts
  export const RENDER = { /* 案内・Stop の理由・要確認の文の定数（決めること 13） */ };
  type EntryText = { kind: "path" } | { kind: "absolute"; file: string };   // absolute は実際の固定の入口の絶対パス
  function renderIndex(g: Extract<Guidance, { mode: "index" }>, style: CommandStyle, entry: EntryText): string;
  function renderTodos(g: Extract<Guidance, { mode: "todos" }>): string;
  function renderSummary(g: Extract<Guidance, { mode: "summary" }>): string;
  function renderBlock(b: { turn: string; reason: "find" | "report" }, sessionRef: string, style: CommandStyle, entry: EntryText): string;
  function composeOutput(statusOutput: string | null, guidance: string | null): string;
  ```
- 案内の文には、`isac memory --json --session <ref> --agent claude-code`（`absolute` では入口の絶対パスを引用して入れる）、印、find・read・report・none の例を、`style` の書き方で入れる。

- [ ] **Step 1: 失敗する試験を書く**
  - `render-index-heredoc`・`render-index-pipe`: 定数どおりの文。記憶の見出し・本文を含めない。`reviewCount:null` なら要確認の文なし、1 なら「関連する記憶に要確認が 1 件あります」。
  - `render-absolute-space`: 入口が `/tmp/a b/isac`（空白入り）→ 文の中のコマンドを `bash -n` で構文の確認に通し、`sh -c` で引数を表示する試験用のスクリプトに置き換えて実行すると、パスが 1 つの引数として渡る。
  - `render-todos`・`render-summary-review`（m1 の行に ⚠️要確認）。
  - `render-block`: 1 行の JSON で `decision:"block"`、`reason` に `--session <ref>` と印。改行・引用符を含む値でも JSON として読める。
  - `compose-order`: 状態表示が先、案内が後。片方が null・空なら残りだけ。
- [ ] **Step 2〜4** — `cd packages && npm test` で失敗 → 実装 → 通過。
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 案内と Stop の出力の文を組み立てる"`

### Task 10: Adapter の本体（runHook・区切りの前半・ctx.session・排他の確認）

**Files:**
- Create: `packages/adapters/claude/src/hook.ts`
- Create: `packages/adapters/claude/src/probe.ts`（判定のキャッシュの読み取りと、決めること 3 の時期の判断）
- Modify: `packages/runtime/src/turn/lock.ts`（`ProbeOptions.deadline?`。段階ごとの期限を `min(timeoutMs, deadline − now)` にする）
- Test: `packages/test/claude-hook.test.ts`、`packages/test/turn-lock.test.ts`（追記）

**Interfaces:**
- Consumes: Task 1〜9、3B の `probeLockSupport`。
- Produces:
  ```ts
  type HookIo = {
    stdin: string; env: NodeJS.ProcessEnv; fs: ConfigFs;
    now(): number; clock(): number;
    fetch: typeof fetch;                            // 試験は偽の fetch。既定は createTransport
    mask(text: string): Promise<string>;            // 必須。無ければ v1 を始めない
    random8(): string;
    trial(): TrialRecord | null; stopRegistered(): boolean | null; entryPresent(): boolean;
    style: CommandStyle; entry: EntryText;
    statusFile: string | null;
    gitEmail(cwd: string): Promise<string | null>;
    probe(locksDir: string, deadline: number): Promise<ProbeResult>;
    spawnBackground(kind: "usage"): void;           // 3D で送信役。3C は記録だけ
    diag(d: { op: string; reason: string; count: 1 }): void;
  };
  function runHook(name: ClaudeHookName, io: HookIo): Promise<{ stdout: string; exitCode: 0 }>;
  // probe.ts
  function lockSupportFor(name: ClaudeHookName, source: string | null, paths: StatePaths, io: Pick<HookIo, "probe" | "clock">, deadline: number): Promise<boolean>;
  ```
- 流れ（UserPromptSubmit）:
  1. 入力の変換（Task 5）。skip・背景の通知・`io.mask` が無い → 何もしない（経路にも触れない）。
  2. 設定・排他の確認（`lockSupportFor`。判定できなければ何もしない）・試行条件（Task 7）。
  3. 区切りの前半 `beginBoundary(rc, "user_message")`（決めること 1。`rc.originHash` は `HookConfig.originHash`）。null・`origin-mismatch` なら終える（HTTP 0 回）。
  4. 鍵を持たずに本人を確かめる（`resolveIdentity`。新しいキャッシュか `/me`）。`unknown`・`auth` なら終える（前半の記録は残る。後半を呼ばない）。このときの無効化の世代を `startGen` として持つ。
  5. 本人から `ctx.session`（`ref`・`principalKey`）、`ctx.origin`・`ctx.combo`・`ctx.skipUsage`（`HookConfig.skipUsage`）を作り、`handle(ctx, ports, event, { boundary })`。
  6. 出力の前に `genNow() === startGen` を照らし、違えば出力 0 件（決めること 4）。Effect を `render.ts` で出力にする。`/context` の本文の `exclude_ids` は、本人の `teamId` が保存した照合値の `teamId` と違えば送らない（決めること 2）。summary で後から 401 / 403 が分かった・通信の後の再照合で本人・経路が変わったら、保留した状態表示の出力も捨てる。
  7. `enqueue` に `"usage"` があれば `spawnBackground("usage")`。
- SessionStart（HTTP 0 回）: startup / clear は、本人と関係なく前半 `beginBoundary(rc, source)` を行う。後半は本人のキャッシュ（`fresh`・`expired`）があるときだけ、その参照で `handle(..., { boundary })`。compact / resume はキャッシュの本人があるときだけ `handle`。
- Stop（HTTP 0 回）: 本人のキャッシュ（`fresh`・`expired`）があるときだけ、その参照で `handle`。`ctx.combo` は今の組。
- ports: `binding()` は 1 回目に手順 4 の結果を返し、2 回目以降（通信の後の取り直し）はキャッシュを読む（HTTP を足さない）。世代が `startGen` と違う・確かめられない・`revoked` なら `"unknown"`（同じ本人を取り直していても、読み直した値を返さない。決めること 4）。`ctx.genValid` は Task 3 のとおり。`showStatus` は入口があるときだけで、本人不明・通信の抑制中では起動しない。`compatGet` は summary だけ。

- [ ] **Step 1: 失敗する試験を書く**（一時 HOME、`memory-stub.ts`、試験用のマスク）
  - 区切り（レビュー A。経路のファイルを直接読んで `utterance`・`stopTurn` を確かめる）:
    - `a-switch-b-me-fails-cache-empty`: 鍵 A で印 `a1`（未報告）→ 鍵 B に替え、B のキャッシュは空、`/me` が接続できない → 経路の `utterance` が変わり `stopTurn` が null、A のセッションのファイルは前後で同じ → 鍵 A に戻して Stop → 出力なし。
    - `a-switch-b-me-fails-cached`: 先に B に 1 回発言させてキャッシュを作り、期限切れにする → 鍵 A で印 `a1` → 鍵 B の発言で `/me` が接続できない → 同じく経路が進み `stopTurn` が null、A・B のセッションのファイルは前後で同じ → 鍵 A の Stop → 出力なし。
    - `slow-me-reordered`: 発言 1 の `/me` を止めておき、その間に Stop（出力なし）と発言 2（印 `t2`）→ 発言 1 の `/me` を戻す → 発言 1 は出力なし、`t2` が Stop の対象のまま。
    - `malformed-no-boundary`: 不正な入力・背景の通知 → 経路のファイルは前後で同じ。
    - `session-start-boundary`: 本人のキャッシュが無い clear → 経路の `stopTurn` が null、`resetAll` が新しい値、HTTP 0 回。キャッシュがあれば、その参照のセッションに当たる。compact・resume は経路に触れない。
  - 起点（再レビュー 1）:
    - `origin-switch-hook`: 起点 O1 で印 `a1` → 同じ sessionId で `CLAUDE_PROJECT_DIR` を O2 にした人の発言・startup・clear・Stop → HTTP 0 回、出力なし、経路とセッションのファイルは前後で同じ。O1 に戻した Stop → `a1` で 1 回 block。
  - 所属と無効化（再レビュー 2・3）:
    - `team-change-first-context`: `injected:["m1"]` を持つセッション（所属 t1）に、`/me` が t2 を返す人の発言 → `/context` の本文に `exclude_ids` が無い。印の発行で `team` の固定と新しい世代が保存される。
    - `stale-after-reacquire-hook`（条件付き承認の条件 1）: index と summary のそれぞれで、次の 2 か所に「別の処理の 401 → 同じ本人・同じ所属を `/me` で取り直して保存」を挟む: (a) 発言 1 の `/context` の最中、(b) 発言 1 の `issue`・`recordSummary` が状態の鍵を待つ間（鍵を別の接続で持っておく）。4 通りとも、発言 1 の出力 0 件（状態表示の保留も捨てる）、新しい印 0 件、発言 1 の応答からの `injected` の追加 0 件、古い値の再保存なし。続く Stop は block しない。summary では、次の発言の `/context` の `exclude_ids` に m1 が入らない。先に行った区切り（経路の `utterance` の更新）は残っている。
    - `revoke-failed-hook`: 世代の置換も削除もできない状態の 401 → 出力 0 件、その呼び出しの後の通信 0 回、診断 `REVOKE_FAILED`。
  - `silent-vs-slow-hook`: Task 6 の `context-silent-vs-slow` の 4 通りを `runHook` の index で → (a) は案内なし、(b) は案内あり。どれも 5,000 ms の内。
  - B5〜B9 の表（events.md「発言時の案内」）の各行を `runHook` で 1 試験にする:
    - `b5-unwritable-todos`: 経路は書けて、セッションと予約に書けない（ディレクトリを 0500 にする）→ todo の t1 の行だけ、コマンドなし。Stop の前にディレクトリを 0700 に戻し、戻したことを試験の中で `accessSync(W_OK)` で確かめてから Stop → 出力なし。
    - `b5-no-todo`、`b5-identity-unknown`、`b6-index-405`、`b6-summary-405`、`b7-index-401`、`b7-summary-403`。
    - `b8-index-review`（「関連する記憶に要確認が 1 件あります」、m1 の見出しと本文が標準出力に無い、`seen`・`injected`・`matched` に m1 が無い）、`b8-summary-review`、`index-review-unknown`（接続した後に `/context` だけが時間切れ → 案内あり、要確認の文なし）。
  - `b9-status-*`: 入口あり（index は状態表示だけで `/context` 0 回・印なし、summary は状態表示の後にマスクと注入）、入口なし（summary・起動 0 回）、ソースだけ欠落（起動 1 回・表示なし・summary は続ける、index は `/context` 0 回）。文の一致の条件は Task 5 のとおり。起動は 1 回まで。出力は状態表示が先。
  - `b9-status-timed-out`・`b9-status-unreaped`（レビュー E）: summary で状態表示が `timed-out`・`unreaped` → `/context` 0 回・出力なし（全体の期限の前でも）。
  - `b9-status-auth`: 状態表示の 401 → `/context` 0 回、本人のキャッシュが `revoked`。summary の `/context` が 401 なら状態表示の出力も出さない。
  - `b9-status-config-rewrite`: 本人の取得の後、起動の直前に `config.yaml` の接続先とプロジェクトを書き替える → 受け口の標準入力は照合済みの値（`contract.sh` が終了 0）。
  - `b9-status-identity-changed`: 状態表示の出力を保留している間（summary の `/context` 中）に本人のキャッシュの世代が進む → 状態表示も案内も出さない。
  - `notification-both-modes`: index・summary とも、HTTP 0 回・出力なし・状態表示 0 回、経路と前の印は変わらない。
  - `new-message-failures-no-old-stop`: 印のある発言の後、新しい人の発言でマスクの失敗・接続の失敗 → 続く Stop は block なし。
  - `no-turn-conditions`・`mode-change-message`・`mode-change-stop`（前の版のまま）。
  - `stop-identity-cache`（決めること 5）: キャッシュが `expired` でも Stop は HTTP 0 回で block を返す。`revoked`・`invalid`・`absent` → block も確定もない。
  - `comm-first-and-continued`: 新しいセッションの最初の発言（`/me` + POST）と、続く発言（POST だけ）。
  - `my-todos-personal-key`（決めること 11）: 個人の鍵・git のメールアドレスなし → 案内に t1 の行がある。
  - `old-service-summary`（レビュー D）: 鍵なし・`auth_required:false`・旧版の形のスタブで summary → `POST 405 → GET 200` で、合成した記憶 1 件の本文が標準出力に出る。index なら GET 0 回・案内なし。鍵ありで `/me` が 404 → 出力なし・鍵なしの要求 0 回。
  - `skip-usage-send`（レビュー C）: `ISAC_SKIP_USAGE_SEND=1` で発行した印 → 報告して次の発言で確定するとき、`ISAC_SKIP_USAGE_SEND` を外していても `send:"skip"`、`spawnBackground("usage")` 0 回。外して発行した印は 1 回。
  - `no-real-utterance`: 発言に `SYNTH-SECRET-0123abcd` を含める → 要求の本文・URL、状態のファイル、診断、標準出力のどこにも現れない。
  - `mask-required`・`enqueue-usage`・`deadline-overall`（前の版のまま）。
  - `probe-timing`（決めること 3）: 判定のキャッシュが無い → 最初のイベント（どれでも）で `probe` 1 回、次から 0 回。realpath か `st_dev` が違う → 次のイベントで 1 回。前回 `ok:false` → UserPromptSubmit・Stop は 0 回で何もしない、次の startup で 1 回。
  - `probe-overall-deadline`（turn-lock）: `deadline` を渡すと、どの段階も応答しない保持者でも、合計が `deadline − 開始` + 100 ms 以内で `ok:false`。Adapter から呼ぶと合計 1,500 ms を超えない。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: Claude の Hook を handle につなぎ、本人より先に区切り、排他の確認の時期を決める"`

### Task 11: ターン付き CLI（試験用の入口）

**Files:**
- Create: `packages/cli/src/turn.ts`
- Modify: `packages/cli/src/main.ts`（`readStdin` を切り出して共有する。振る舞いは変えない）
- Test: `packages/test/turn-cli.test.ts`、`packages/test/cli.test.ts`（変えないことの確認と `oneshot-cli-ignores-offline` の追記）

**Interfaces:**
- Consumes: Task 1・4・6、Task 10 の `runHook`（試験で本物のセッションを発行するため）、3B の `executeTurn`・`commitShown`。
- Produces:
  ```ts
  type TurnCliIo = CliIo & { mask(text: string): Promise<string>; fetch?: typeof fetch; now?(): number };
  type TurnCliResult = CliResult & { afterWrite?: () => Promise<void> };
  function parseTurnArgs(argv: string[]): { session: string; agent: "cli" | "claude-code" | "codex" | null };
  function runTurnCli(argv: string[], io: TurnCliIo): Promise<TurnCliResult>;
  ```
- 引数: `--json`（必須）、`--session <64 桁の小文字 16 進>` か `--session=<…>`（1 回だけ）、`--agent`（任意）。欠落・重複・形式違いは `INVALID_INPUT`（終了 2、HTTP 0 回）。
- 解決の順（食い違い 5・決めること 9。起点の照合は保存した起点を正とし、今の作業場所がその下にあることだけを見る）: 標準入力を読む → `peekSession` で参照のセッションを読む（無い・起点が無い → `CONFIG`、壊れている → 排他の中の `readSession` に任せて `INTERNAL`）→ 判定のキャッシュ（決めること 3。合わなければ `CONFIG`）→ 今の作業場所の実体パスが `origin` の下か（違えば `DENIED`）→ 保存した起点で設定を解決（`claudeProject:true`。起点の下の別の設定で解決し直さない）→ `--agent` の照合 → `TurnContext`（`localIdentity`・`identity`・`stillValid` は Task 6 の `identityStore`・`resolveIdentity` と設定の解決し直し）→ `executeTurn`。期限は単発と同じ 10 秒。通信失敗のキャッシュは読まない。ターン付きの find / read の 401 / 403 はキャッシュを `revoked` にする。
- `shown` があれば `afterWrite` で `commitShown` を呼ぶ。

- [ ] **Step 1: 失敗する試験を書く**
  - `turn-cli-args`: `--json` なし、`--session` の重複、`--session` と `--session=` の重複、63 桁・大文字・65 桁、値の欠落 → `INVALID_INPUT`（終了 2）、HTTP 0 回。
  - `turn-cli-contract`: operations-turn.json の 21 件と operations.json の `report-local`・`report-overlap`・`report-closed` の 3 件を、`runHook` で発行した本物のセッションに対して流す → `response` と `exit` が例どおり、response.schema.json で検証。
  - `turn-cli-resolve-errors`（食い違い 5）: 形式は正しいが無い参照 → `CONFIG`（終了 2）。起点の無いセッション → `CONFIG`。判定のキャッシュが無い → `CONFIG`。壊れたセッション → `INTERNAL`、`peekSession` の段階ではファイルを動かさない。
  - `turn-cli-origin`: 起点の下のサブディレクトリ → 通る（そこに別の `.isac.yaml` があっても起点の設定を使う）。起点の外 → `DENIED`。
  - `turn-cli-agent`: `--agent codex` → `DENIED`。省略 → `claude-code`。
  - `turn-cli-identity`: キャッシュが `expired` で保存と違う本人 → report は `DENIED`・HTTP 0 回。find は `/me` を呼び、違えば `DENIED`。キャッシュが `revoked` → report は受ける、find は `/me`。
  - `turn-cli-auth-codes`: `/me` の 401 → `AUTH`（終了 3）、403 → `DENIED`（終了 3）。find・read の本体の 401 → `AUTH`、403 → `DENIED`。どれもキャッシュが `revoked`。ローカルの照合の `DENIED` ではキャッシュは変わらない。
  - `revoke-failed-cli`: 世代の置換も削除もできない状態で find の本体が 401 → `AUTH` の JSON、403 → `DENIED`、どちらも本文なし。
  - `stale-after-reacquire-read`（再レビュー 2）: read の本文の取得中に、別の処理が 401 で無効化 → 同じ本人を取り直して保存 → read が鍵を取り直した後の照合で、本文を返さず `DENIED`、`seen` に足さない、古い値の再保存なし。
  - `turn-cli-reissued-message`・`turn-cli-commit-after-write`・`turn-cli-save-unsupported`（前の版のまま）。
  - `explicit-ops-ignore-offline`: 通信失敗の記録がある間も、ターン付きの find は通信し、成功で記録を消す。
  - `oneshot-cli-ignores-offline`（cli.test）: 通信失敗の記録がある一時 HOME で、単発の `runCli` の find・read・save が通信する。記録のファイルは変わらない。
  - `dist-cli-still-refuses-session`（cli.test の既存の `cli-none-unsupported`）: 変えない。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: --session のターン付き CLI を試験用の入口で Adapter の状態につなぐ"`

### Task 12: 本人の変化・鍵と所属の変更（Adapter と CLI の通し）

**Files:**
- Test: `packages/test/claude-identity.test.ts`（新規。`runHook` と `runTurnCli` を組み合わせる）

**Interfaces:**
- Consumes: Task 2〜4・6・10・11。製品のコードは足さない。
- `identity-cached-replay` は、turns.json の `index-401`・`summary-403`・`status-unauthorized` の手順を `runHook` の入力と `memory-stub.ts` に変える小さな変換を試験の中に置いて流す（`scenario-world.ts` は変えない）。

- [ ] **Step 1: 失敗する試験を書く**
  - `clear-by-b-resets-a`（レビュー A）: 鍵 A で m1 を見せて報告（A は clear しない）→ 鍵 B の clear → 鍵 A に戻して人の発言 → `runTurnCli` の find が m1 を返し `seen_count:0`。
  - `identity-switch-back-to-a`（引き継ぎ 1）: A の clear の 2 段目を時間切れにした後、B の「なし／人の発言／startup／clear」の 4 通り → 鍵 A に戻した find が m1 を返し `seen_count:0`。B の人の発言の場合は B の新しい状態で案内と印がある。
  - `identity-switch-old-turn`: A が未報告の印を出す → B が発行 → 鍵 A に戻して `/context` が 503 の発言 → Stop は出力なし。
  - `identity-switch-cli-denied`: A の参照と鍵 B のターン付き CLI → `DENIED`（終了 3）、HTTP 0 回。
  - `identity-same-key-other-principal`: 同じ鍵で `/me` が u1 → u2 に変わる → 次の発言は u2 の新しい参照で案内あり。A の参照の report → `DENIED`・HTTP 0 回、find → `DENIED`・find の HTTP 0 回。
  - `first-unreachable-then-guidance`: 新しいセッションの最初の発言で `/context` が 503 → 案内なし・`route.sessionRef` は null。2 回目 → 案内と印。最初の発言で `/me` に接続できない場合は、30,000 ms 後の発言で案内と印。
  - `key-rotation-rebind`: 同じ本人・所属で鍵を替える → 次の発言で印が出る。古い開いた印への遅延報告は新しい鍵の CLI で `recorded:true`、古い鍵の CLI は `DENIED`。
  - `key-rotation-summary`: 鍵を替えた後の会話が summary → 照合値を付け替え、m1 を繰り返し見せない。古い印は新しい鍵で報告できる。
  - `team-change-old-turn`: 同じ本人で所属だけ変わる → 新しい表示の世代で案内。旧い印の find・read → `DENIED`。新しい印の team の read は今の所属で照らす。
  - `identity-cached-replay`: `index-401`・`summary-403`・`status-unauthorized` を `runHook` で流す → 本人のキャッシュが `revoked`（`identityCached:false`）。標準出力・要求の数・状態は turns.json の期待のまま。
- [ ] **Step 2: 失敗を確かめる** — 試験を足した直後に、Task 10 の手順 3（区切りの前半）を本人の確認の後に移す変異と、Task 2 の `resetAll` を参照ごとに限る変異を 1 つずつ入れ、`a-switch-*`・`clear-by-b-resets-a` が落ちることを確かめて戻す（先の Task で製品のコードが入っているので、試験は最初から通りうるため）。
- [ ] **Step 3: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 4: コミットする** — `git commit -m "Phase 3C: 本人の変化と鍵・所属の変更を Adapter と CLI の通しで確かめる"`

### Task 13: プロセスでの確認（時間・子・標準入出力・ヘッダー）

**Files:**
- Create: `packages/test/fixtures/hook-test-main.ts`
- Create: `packages/test/fixtures/stub-server.ts`（ループバックの `node:http` のスタブ。現行の形・旧版 00cc84f の形、正常・`/context` だけ遅い・全体が無応答・停止中。受けたヘッダーを記録する）
- Create: `packages/test/measure-hook.mjs`（計測。`npm test` には入れない）
- Test: `packages/test/claude-process.test.ts`

**Interfaces:**
- Consumes: Task 8・10。
- `hook-test-main.ts` は `node <束ねた入口> claude <Event>` で起動し、標準入力から Hook の入力を読む。試験用の値は環境変数で渡すファイルから読む。製品のコードには試験用の分岐を入れない。

- [ ] **Step 1: 失敗する試験を書く**（残ったプロセスは、受け口のスクリプトが書いた PID・PGID と、Hook の子の PID で確かめる。Linux だけ。macOS は ⚠️未検証として記録）
  - `process-normal`: 案内あり、終了 0、5,000 ms 未満。スタブが受けた POST に `X-Team-Id` が無い。
  - `process-notification`: HTTP 0 回、出力なし。
  - `process-context-slow`: `/context` だけ 10 秒遅い。キャッシュなし（`/me` が応答する）・キャッシュあり（`/health` が有効な成功応答を返す）の 2 通りで、どちらも案内あり。子の終了まで含めて 5,000 ms 未満。
  - `process-unresponsive`: 接続は受けるが何も返さない。キャッシュなし・キャッシュあり（`/health` も応答しない）の 2 通りで、どちらも案内なし。子の終了まで含めて 5,000 ms 未満。
  - `process-offline`: 閉じたポート → 案内なし。続けて 30 秒以内の 2 回目は HTTP 0 回。
  - `process-old-service-summary`（レビュー D）: 旧版の形のスタブ・鍵なし・summary → POST 405 → GET 200 → 合成した記憶の本文が出る。GET の URL に `session_id` があり `owner` が無い。
  - `process-first-probe`: 判定のキャッシュが無い状態の最初の UserPromptSubmit → 判定と案内を合わせて 5,000 ms 未満。
  - `process-status-grandchild`: 受け口が出力を開いたまま TERM を無視する孫を残す／出力を閉じた孫を残す → どちらも Hook は 5,000 ms 未満で終わり、記録した PGID が ESRCH。
  - `process-exit-after-output`: 最後の出力のバイトから終了まで 300 ms 以内。
  - `process-stop-block`: Stop の出力が 1 行の JSON。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`。`claude-process.test.ts` を 5 回続けて流して 5 回とも通ること。
- [ ] **Step 5: 計測する** — `node packages/test/measure-hook.mjs` で、通常・既出あり・通知・遅延・オフラインを、1 回の予備の後に各 20 回流す。中央値・最大値・経路別の HTTP の数・子の数・終了値を記録する。時間は子（状態表示・git）の終了まで含める。初回と継続を分ける。legacy は `python3 tests/replay/run_replay.py --timing` の値を並べる。マスクが試験用であることを明記する。
- [ ] **Step 6: コミットする** — `git commit -m "Phase 3C: 束ねた入口を別プロセスで起動し、時間・子・標準入出力・ヘッダーを確かめる"`

### Task 14: legacy の基準データとの再生比較

**Files:**
- Create: `packages/test/fixtures/replay-v1-adapt.ts`（台本を v1 で流せるように補う対応表。試験コードの中だけ）
- Create: `packages/test/fixtures/replay-v1.ts`（`tests/replay/scenarios/*.json` を、対応表で補ってから `runHook`・`runTurnCli` で流し、基準データの記号に置き換える）
- Create: `packages/test/replay-v1.test.ts`
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/replay-p03a.md`（「3C の v1 の再生の結果」の表）

**Interfaces:**
- Consumes: Task 10・11。読むのは `tests/replay/scenarios/*.json`・`tests/replay/golden/*.direct.json`・`tests/replay/expectations.json`（変えない）。
- **対応表**（レビュー C。キーは `(台本, 手順)`。対象を限り、表に無い手順は補わない）:
  - `permission_mode`: 3A の台本は UserPromptSubmit 31 件・Stop 21 件のすべてで無い（baseline.log）。確認済みの組で index を再現する手順にだけ、合成のモード・試行記録・Stop の登録・入口を補う。表に無い手順は欠けたまま流し、summary になることを確かめる。
  - find のスタブの行: `review_flag` が無い → null を補う（6 台本。補わなければ `INVALID_RESPONSE`）。
  - `/context` の既定の応答: 7 台本すべてで `project_decisions[0].headline` も無い（再レビューの追試）。現行の POST 用の試験データとして `headline:null` を補う。`my_todos` の行も、Adapter が使う検証の項目（`id`・`content`、要確認の数え方に使う `review_flag`）に合わせて補う。`my_todos` は台本の合成済みの todo を保つ（空の配列に替えない）。3A の direct の記録には、`POST /context/replay` に `owner` が無く既定の todo の文が出る手順が 21 件あり（R305 の failures の unwritable-prompt を含む。条件付き承認の追試）、一律に空にすると todo だけの試験が消えるため。`owner` の有無で `my_todos` が変わる規則（匿名で git の email が無ければ `my_todos:[]`）は、再生ではなく Task 6 の `owner-my-todos-stub` で分けて試す。対応表には、この 21 件で todo を保つ理由（「owner の規則は Task 6」）を書く。turn-flow の read の行: `scope`・`scope_id`・`type`・`revision`・`review_flag`・`deprecated`・`provisional` を補う。
  - R132〜135 の `isac-curl` による read を、ターン付きの read に対応させる。
  - `/context` の既定の応答（5 層のうち 2 層だけ）: 現行のサーバー用のスタブとして、無い層を空の配列で補う。
  - 意図した異常の応答（形の違う本文・HTTP のエラー）、既存の golden、製品側の検証は変えない。補うたびに、対応表の行に理由（「3A の台本の省略」）を書く。
- 対象は、UserPromptSubmit・Stop の手順と、legacy の `isac-memory-report` の手順（ターン付き操作に置き換える）。SessionStart は状態だけを比べる。
- 比べ方は expectations.json の class ごと。
  - exact: 記号に置き換えた後の完全一致。
  - semantic: 項目ごとの射影の一致。`http` は要求の method・path・数と、本文の `session_id`・`exclude_ids`・`max_tokens`・`record_access`。`owner` は値も有無も比べない（legacy の上の 21 件は `owner` が無く、v1 は決めること 11 で送るため。規則は Task 6）。ヘッダーは golden に無いので比べない（Task 6・13 で別に確かめる）。`stdout` は印の有無と数・見せた ID・要確認の印。`state` は印ごとの確定の区分・`seen`・`injected`。
  - intended: legacy との一致は求めないが、**v1 側の期待値で検査する**。理由の文字列だけで合格にしない。
  - **分類の訂正（再レビュー）:** expectations.json の分類は変えない。R006（session-lifecycle の prompt-1、http）と R327（failures の find-locked、http）は intended、R008（session-lifecycle の find-1）は semantic、R290（failures の stop-locked）は exact。前の版で R008・R290 を intended に並べたのは誤り。分類に加えて、次の追加の検査を置く。
    - R006（intended）: v1 の `POST /context` の本文（`query`・`max_tokens`・`session_id`・`record_access:false`、`exclude_ids` の有無）。
    - R327（intended）: find の HTTP が 0 回。
    - R008（semantic に加えて）: ターン付き find の要求の `scenes`・`query`・`session_id`。R008 の後は report-1（R011）。
    - R290（exact に加えて）: Stop が block を返さない（`holdSessionLockThrough:"stop-locked"` を再現したうえで）。
    - find → read → report の順は、turn-flow の R129（find-hits）→ R132（read）→ R136（report-1）で確かめる。
    - そのほかの intended の行も、理由が 3A 表の「v1 で認める差」の語句か、replay-p03a.md の「v1 で意図した状態の差（find-locked 以降）」の行を引き、v1 の期待値（出力・要求・状態のどれか）を 1 つ以上持つ。
- 状態の差として認めるのは、find-locked 以降の表の行だけ。
- `steps[].v1` の指示（R112 の `statusCli:"source-missing"`、R287・R290 の `holdSessionLockThrough:"stop-locked"`）を再現する。できなければ試験を落とす。
- `ISAC_SKIP_USAGE_SEND=1` の手順は `ctx.skipUsage` に写す。turn-flow-skip と R303 で、`send:"skip"`・usage の起動 0 回を確かめる。
- 書けなくする場所は「経路は書けて、セッションと予約に書けない」にする（R305 は todo だけ）。

- [ ] **Step 1: 失敗する試験を書く**
  - `replay-v1:<scenario>:<step>`: 対象の手順ごとに上の比べ方で一致。
  - `replay-v1-adapt-table`: 対応表の各行が実在する手順を指し、補う項目が台本に無いこと（すでにある値を上書きしない）。対応表に無い find・read のスタブを製品の検証に通すと `INVALID_RESPONSE` のままであること（製品側を緩めていない）。
  - `replay-v1-intended-checked`: intended の行ごとに v1 の期待値があり、R006・R327 の上の条件を満たす。
  - `replay-v1-todo-kept`: `owner` の無い 21 件の手順で、v1 の出力に合成済みの todo の行が出る（todo だけの試験が残る）。R305 は todo だけで、コマンドなし。
  - `replay-v1-classes`: R006・R327 が intended、R008 が semantic、R290 が exact のまま比べられ、R008 の送信の項目と R290 の block なしの追加の検査が通る。
  - `replay-v1-turn-flow-chain`: R129 → R132 → R136 の順に find・read・report が流れ、それぞれ semantic で一致。
  - `replay-v1-skip-usage`: turn-flow-skip と R303 で `send:"skip"`、usage の起動 0 回。
  - `replay-v1-scope`: 比べない手順の一覧を明示し、両方向で照らす。一覧の理由は「3D」「3F（決めること 12）」のどちらか。
  - `replay-v1-directives`・`replay-v1-unwritable-alignment`（前の版のまま）。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — 解釈できない手順・キー・指示は例外にする（黙って読み飛ばさない）。
- [ ] **Step 4: 文書を足す** — replay-p03a.md に、比べた手順の数（exact・semantic・intended ごと）、対応表で補った項目と理由、範囲外にした手順と理由、`owner` の値とヘッダーを比べない理由を書く。`python3 -m pytest -q -p no:cacheprovider tests/test_replay_harness.py` が通ること。
- [ ] **Step 5: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 6: コミットする** — `git commit -m "Phase 3C: 対応表で補った台本で、legacy の基準データと v1 の案内・Stop・ターン付き操作を比べる"`

### Task 15: 文書・変異の確認・全体の試験

**Files:**
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md`（「3C の結果」、3D・3E・3F への引き継ぎ、193〜194 行目の文の記述、状態表示の本物の受け口の試験を 3F の行に移す）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/interfaces/events.md`・`interfaces/operations.md`（確定した決めることと食い違いの回答。作り直された印の文。解決の誤りの区分。`X-Team-Id` を送らないこと。会話全体のリセット）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/03-hook-typescript.md`（「仕様の変更」の決めること 2・4・5・11・12 と、状態表示の受け口の取り決め）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/README.md`（進捗の 1 行）
- 読む: `CLAUDE.md`（ディレクトリ構成に `packages/` の説明が要るかを全文で確かめる）

- [ ] **Step 1: 結果を書く**（✅検証済 か ⚠️未検証 のラベルを付ける）
  - 基準コミット、Node の版（26 と 24 系）、追加した試験の数。
  - 通信の数の表（通常・期限切れ・匿名・405・401 / 403・オフライン・旧版、初回と継続）。
  - Task 13 の計測（試験用のマスクであること）。プロセスの試験の繰り返しの回数と結果。
  - 再生比較で比べた手順の数、対応表で補った項目、範囲外にした手順。
  - 決めること 15 項目と食い違い 8 件を「確定（Astra 2026-12-15）」として写す。「仕様の変更」の項目は、仕様の該当の節に「仕様の変更（3C、2026-12-15）」と理由を付ける。
  - verification-p03.md 193〜194 行目の「この印は確定済みです」「直していない」を、「操作開始時と異なる印です」に直す。
  - macOS は未検証。
  - 3C の既知の限界（決めること 4）: 世代の置換も削除もできない場合、その呼び出しは中止するが、状態の置き場が書けるようになるまで、別のプロセスが旧いキャッシュを使いうる。
- [ ] **Step 2: 後続のフェーズへの引き継ぎを書く**（下の表を verification-p03.md の各節に写す）。
- [ ] **Step 3: 変異の確認**（CLAUDE.md・docs/TEST_DESIGN_GUIDE.md「変異の確認」）。次の 17 か所を 1 つずつ壊し、関係する試験が時間切れ付きで落ちることを確かめてから戻す。
  1. `turnEnded` で組の比較を外す（`combo-stop-mismatch`・`mode-change-stop`）。null どうしを一致とみなす（`combo-stop-null-pair`）。
  2. `runStatusChild` でグループではなく先頭の PID にだけシグナルを送る（`status-open-grandchild`）。グループの消滅を確かめずに成功にする（`status-closed-grandchild`）。
  3. 本人のキャッシュの境界を `>=` から `>` にする（`identity-ttl`）。
  4. 互換 GET を index でも送る（`b6-index-405`・`index-405-then-post`）。
  5. `reconcileBinding` で本人の違いも付け替える（`rebind-refused`・`identity-switch-cli-denied`）。所属の変更で表示の世代を進めない（`team-change-new-gen`）。所属を変えた後に印の `team` を補う・`??` で欠落と null をまとめる（`team-pin-missing`・`team-pin-null`）。
  6. `checkIssuance` の文を「この印は確定済みです」に戻す（`turn-cli-reissued-message` と Task 1 の書き換えた試験）。
  7. `afterWrite` を待たずに `commitShown` を呼ぶ（`turn-cli-commit-after-write`）。
  8. 成功しても通信失敗の記録を消さない（`offline-ttl`・`explicit-ops-ignore-offline`）。
  9. 区切りと経路（決めること 1）。次の 3 つを別々に壊す。
     - (a) Adapter が区切りの前半を本人の確認の後に行う（`a-switch-b-me-fails-cache-empty`・`a-switch-b-me-fails-cached`・`slow-me-reordered`）。
     - (b) `issue` で経路の `sessionRef` を今の参照に付け替えず、前の値を残す（`route-rebound-at-issue`・`first-unreachable-then-guidance`）。発行が経路を無条件に上書きすることが正しいのは、最後に印を発行した参照だけが Stop の対象を持つためで、(b) が生き残るなら、この前提を試験が押さえていない。
     - (c) `resetAll` を書いた参照にだけ当てる（`reset-all-other-ref`・`clear-by-b-resets-a`・`display-reset-other-ref`）。
  10. find・read の通信の後の `stillValid()` の照合を外す（`turnops-identity-changed-during`）。team の read の後の `/me` をキャッシュで済ませる（`turnops-team-read-forced-me`）。
  11. `ownerFor` で個人の鍵でも git のメールアドレスを使う（`owner-by-identity`・`my-todos-personal-key`）。
  12. `save` で世代を比べない（`identity-no-resurrect`）。`invalid` を `expired` と同じに扱う（`identity-cache-states`・`stop-identity-cache`）。
  13. `showStatus` の `timed-out` を `failed` と同じに扱う（`b9-status-timed-out`・`status-outcome-stops-comm`）。`parseContext` で POST にも旧版の省略を許す（`compat-old-shape`）。
  14. 経路の `originHash` の照合を外す（`origin-mismatch-boundary`・`origin-switch-hook`）。
  15. `revoke` で、鍵を取れなければ何もしない（`revoke-while-locked`）。本体の削除を無効化の成功に数える（`revoke-slow-me-no-body`）。書く前の `genValid()` を外す（`gen-check-before-write`）。`turnEnded` の `stopGen` の照合を外す（`stop-gen-mismatch`）。`save` で本体の版を比べない（`me-two-success-reversed`）。出力の前の `startGen` の照合を外す（`stale-after-reacquire-hook`）。
  16. 403 を `AUTH` にする（`turnops-auth-codes`・`turn-cli-auth-codes`）。全体の無応答の `/health` を外す（`context-silent-vs-slow`）。
  17. グループの消滅を待たずに `ok` にする・期限の後の回収を `ok` にする（`status-closed-grandchild`・`status-late-reap`）。

  生き残った変異は試験を足すか理由を書き、結果を PR の説明に書く。
- [ ] **Step 4: 全体の試験** — `/code-review` で指摘を確かめ、直した後に `bash tests/run_all_tests.sh --strict` を流す。SKIPPED が 0 であること。
- [ ] **Step 5: 範囲の確認** — `git fetch origin && git log --oneline origin/main..HEAD` に 3C 以外のコミットが無いこと。`git diff --stat origin/main -- .claude/hooks bin memory-service tests/replay/golden tests/replay/scenarios` が空。`packages/scripts/build.mjs` に差分が無い。
- [ ] **Step 6: コミットして PR を作る** — 説明には、verification.md「PR または次回セッションに残す項目」の 7 項目と、変異の確認の結果、既存の試験の期待を変えたもの（`display-reset-other-ref` ほか）と理由を書く。

## 後続のフェーズへの引き継ぎ

| 段階 | 引き継ぐこと |
|---|---|
| 3D | Adapter の `spawnBackground("usage")` を送信役の起動にする。PostToolUse・PreCompact・SessionEnd の変換と、要約用の登録との担当の分け方 |
| 3D | 送信の前の再照合: キャッシュに頼らず `/me` を呼び、本人が照合値と同じで、所属が印の `team` と同じときだけ送る。違えば保留し、照合値を書き換えない（決めること 2）。本人未確認で受けた報告（決めること 5）もここで照らす |
| 3E | Adapter の `io.mask` に TypeScript のマスクを入れる。互換 GET の URL の上限を実際のマスクで試し直す。Task 13 の計測を実際のマスクで繰り返す |
| 3F | `hook.mjs`・`turn.mjs` の生成と配布。`$ISAC_GLOBAL_DIR/bin/isac status` の本物の受け口（決めること 6 の取り決めに従う）と、旧 CLI にこの入力を送らないことの試験。確認記録のファイルの形と、版・許可・実際のパスを含む組の全体の識別（決めること 8）。Hook の登録の読み取り。案内の文の確定（決めること 13）。SessionStart の接続表示・更新通知・`/projects/suggest`（決めること 12）。`probeLockSupport` の配布時の動作。キャッシュの残った一時ファイルの掃除（世代のファイルは対象外。決めること 4）。無効化をどこにも記録できなかった後の復旧（再利用の前に無効化し、本人を確かめ直す方法。3C の既知の限界） |
| 3F | 経路の索引（`state/runtime/refs/`）を作るなら、起点の解決（`SessionState.origin`）との関係を決める（決めること 9） |
| 3F | 実機の Claude で、対話中の権限モードの切り替えと `permission_mode` の届き方を確かめ、Task 7・10 の合成の試験と分けて記録する |

## 自己点検の記録

- 受け入れ表の 3C の 9 項目、3B からの引き継ぎの 13 項目、Astra の #207 の引き継ぎ 2 件、#209 のレビュー A〜E は、「受け入れ表との対応」と「レビュー A〜E の対応」で Task と試験に結んだ。
- 型の名前: `Boundary`・`beginBoundary`・`RouteState.resetAll`（Task 2）、`reconcileBinding`・`TurnRecord.team`・`combo`（Task 1・3）、`Identity`・`localIdentity`・`identity`・`stillValid`（Task 4）、`CacheState`・`identityStore`・`resolveIdentity`・`health`・`ownerFor`（Task 6）、`StatusOutcome`（Task 1・8）、`EntryText`・`composeOutput`（Task 9）、`lockSupportFor`（Task 10）を、後の Task で同じ名前で使う。
- 作る順: 各 Task の Consumes は、それより前の Task だけを指す。Task 12 は製品のコードを足さないので、Step 2 で変異を入れて落ちることを確かめる。
- 「仕様の変更」の決めること（2・4・5・11・12）は、Task 15 で仕様に写すときにも印を残す。
- 決めることの前の版からの主な変更: 1（参照ごとの表をやめ `resetAll`、区切りの前半を本人より先に）、2（鍵と所属を分け、summary でも付け替える。「8 日で expired」を巡回の動きに直した）、14（この版の時点では、時間切れの後の `/health` をやめ、接続の確立で到達を決めた。**この記述は 2 回目の点検の時点の履歴で、今の条件ではない**。今の `/health` の条件は決めること 14〔キャッシュを使い・この発言で応答が無く・index の `/context` が接続の後に時間切れのときだけ 1 回〕）、15（principal が無いときに照合を省く案をやめた）。
- 仕様の文書は変えていない。Task 15 で写す。

### 3 回目の点検（Astra の再レビュー de0f5ad の後）

- 起点: 決めること 1 の誤り（起点で経路が分かれる）を直し、経路に `originHash` を固定して経路の鍵の中で照らす形にした。前半（経路の鍵だけ）・Stop・発行・summary の記録・compact / resume の照らす場所と、3B の形の経路の扱いを、決めること 1 と Task 2・3 で同じ書き方にした。
- キャッシュ: `lockFile` に種類を足すだけでは排他が効かないので、`withCacheLock` を Task 1 の Files に入れた。無効化は鍵の要らない別ファイルの世代で効かせ、保存は世代と版の両方を照らす。`save`・`revoke` は `Promise`。
- 所属: 欠落と null を分け、付け替えの前に固定する。要求を組む段階（`exclude_ids`）でも所属の変化を見る。
- 認証: `auth-failed` の 1 つの値をやめ、401 / 403 を最後まで分けた（型と手順に `auth-failed` が残っていないことを grep で確かめた）。
- 再生: 分類を expectations.json に合わせて直し、追加の検査は残した。
- 変異の確認は 17 か所。

### 4 回目の点検（Astra の条件付き承認 a8e3343 の条件を反映した後）

- 世代: 発言の開始時の世代を、通信の後の `binding()`・書く前の `genValid()`・最後の出力の前の 3 か所で照らし、Stop の対象に `stopGen` を添えた。どれもローカルで、キャッシュの鍵を入れ子にせず HTTP を足さない。
- 無効化: 世代のファイルを `v1/` の直下に移し、本体の削除を無効化の成功に数えない。`same` は同じ世代のときだけ。どこにも記録できない場合だけを既知の限界として、Task 15 と 3F の引き継ぎに書いた。
- 3B の形の経路は休止とし、補った Stop では block も確定もしない。
- 再生では合成済みの todo を保ち、`owner` の規則は Task 6 に分けた。golden と比較の分類は変えていない。

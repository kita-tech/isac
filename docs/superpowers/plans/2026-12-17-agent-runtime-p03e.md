# Phase 3E マスクと検索の差 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** v1 が使う機密情報のマスクを TypeScript に移し、旧版の `sensitive-filter.sh` との差を比べ、全送信経路で検出対象が一部も漏れないこと・失敗時に送らないこと・検索への影響・性能を確かめる。

**Architecture:** 検出パターンを 1 つのデータファイル `.claude/hooks/sensitive-patterns.json` に移し、`sensitive-filter.sh` と `packages/runtime/src/mask.ts` が同じファイルを読む。TypeScript は子プロセスを起こさず、UTF-8 のバイト列を latin1 の文字列にした形に正規表現を当てる（perl と同じバイト単位の意味にするため）。**旧版との比較と送信の可否は分ける**: 置き換えの結果は sh と同じにし、検出対象の一部が残るときは送る前に `FILTER_FAILED` にする。3E の部品は試験だけで使い、配布する入口への配線は 3F で行う。

**Tech Stack:** TypeScript（strict）、esbuild 0.28.2、Node 24 以上の `node:test`、Bash（3.2 でも動く書き方）・perl・jq。依存は増やさない。

**Spec:** `docs/superpowers/specs/2026-12-14-agent-runtime/`
- [verification-p03.md「3E」と 3C・3D からの引き継ぎ](../specs/2026-12-14-agent-runtime/verification-p03.md#3eマスクと検索の差)
- [03-runtime.md §2](../specs/2026-12-14-agent-runtime/03-runtime.md#2-小さく分けて進める順序)
- [03-hook-typescript.md §3「機密情報のマスクを TypeScript に移す」](../specs/2026-12-14-agent-runtime/03-hook-typescript.md#機密情報のマスクを-typescript-に移す)・§5・§6
- [interfaces/operations.md](../specs/2026-12-14-agent-runtime/interfaces/operations.md)（`FILTER_FAILED`・検索失敗時）・[interfaces/events.md](../specs/2026-12-14-agent-runtime/interfaces/events.md)（発言時の案内・編集の記録）
- [docs/EVAL_context.md](../../EVAL_context.md)

## 前提

- **基準:** `origin/main` の `aa27b32`（#216 のマージ。Phase 3D を含む）。
- **今あるもの:**
  - 単発の CLI は `packages/runtime/src/filter.ts` の `maskText` が sh を子プロセスで呼ぶ（時間切れは SIGKILL して `FILTER_FAILED`）。
  - v1 の部品は差し込み口だけを持つ: `HandlePorts.mask`（`turn/handle.ts`）、`TurnContext.mask`（`turn/turnops.ts`）、`HookIo.mask`（`adapters/claude/src/hook.ts`・`edit.ts`）、`TurnCliIo.mask`（`cli/src/turn.ts`）。試験では `SYNTH-SECRET-[0-9a-f]{8}` を置き換える試験用のマスクを渡している。
  - 「マスク → 20,000 コードポイントで切る」の順は `context.ts` の `contextBody`・`compatUrl` が持つ。互換 GET の 2,048 バイトの判定も `compatUrl` にある。`/context` の要求は、期限を過ぎていれば送らない（`sendContext`・`client.ts`）。
  - 編集の記録は `recordEdit` が絶対パス全体に `io.mask` を 1 回掛けてから組み立てる。
  - 発言時のマスク失敗は、`handle.ts` が黙って終える（診断が無い）。
- **実験で確かめた事実**（合成データとこのリポジトリの文章。perl 5.40.1・bash 5.3.9・jq 1.8.1・Node 26.14.0。試作は scratchpad にあり、リポジトリには入れていない）:
  - ✅検証済: 現行のパターン 38 件を latin1 の文字列に `i` フラグ（`u` なし）で当てると、合成 29 件で sh と `filtered`・`detected`・`masking_error` が一致した。UTF-16 の文字列に当てると、`password=ああ` と `password=😀` を**見逃す**。
  - ✅検証済: `[[:space:]]` は `[\t\n\x0B\f\r ]` と置き換える（JavaScript の `\s` は NBSP・全角空白も含むので使わない）。
  - ✅検証済: sh は入力の NUL と末尾の改行を落とす（`$(cat)`）。`secret=ntn_a` は `masking_error:true` になる。200,000 バイトの入力で失敗し（終了 126）、100,000 バイトは通る。1 回は短い 1 行で約 207 ms。
  - ✅検証済: **現行の正規表現を同じプロセスで当てると、入力の長さの 2 乗の時間がかかる形がある**（40,000 バイトの `aaaa…` で `url_credentials` が 1,062 ms、`eyJeyJ…` で `jwt` が 347 ms、BEGIN の行を 1 MiB で 2,955 ms）。同じプロセスの正規表現は時間切れで止められない。下の「決めること 3」の書き換えは現行と同じ結果で、線形になる。
  - ✅検証済: **現行の sh は、検出対象の一部を残して `masking_error:false` を返すことがある。** 先に当たるパターンや同じパターンの先の一致が、次の一致の頭を食うため。例: `Authorization: Bearer <JWT>` は `bearer_token` が JWT の 1 区画目だけを置き換え、**payload と署名が残る**。ほかに、`aws_secret`（40 文字ちょうど）の直後の GitHub のトークン、`secret_secret_…`、`AKIA…AKIA…`、区画が 4 つ以上の JWT。
  - ✅検証済: 「決めること 9」の残りの検査を試作した。上の 5 例を検出し、通常の 9 例（`password=ghp_…`・`secret=ghp_…`・`Bearer <英数字>`・PEM・資格情報入り URL など）は検出しない。置き換えの結果はその 14 例で sh と同じ。一致の内側だけを走査する方法は、無作為の 100,000 件で全位置の総当たりと同じ。悪い入力 29 種の 1 MiB で、マスクと検査の合計は最大 226 ms。このリポジトリの 13,167 段落のうち検出 104、残りありは 1（Bearer と JWT を書いた行で、実際に残っていた）。
  - ✅検証済: END の無い秘密鍵は、見出しの行だけが置き換わり、本体が残る（パターンが本体を対象にしていない。[未決事項 2](#未決事項)）。
  - ✅検証済（偽の curl で送る本文を採取）: **legacy の `post-edit.sh` は、フィルターが成功しても `content`・`headline`・`metadata.filename`・`metadata.directory` に元の名前を送る**（置き換わるのは `metadata.file` だけ）。フィルターが終了 3・出力なしなら `metadata.file` も元のパスになる（149 行目の `|| echo '{"is_sensitive":false}'`）。
  - ✅検証済: 決めること 2 の 2 段のリンクの解決、`keep_prefix` の perl の置き換えの式、Task 1 Step 8 の分岐（合成パスと偽のフィルターで、終了 3・JSON でない出力・`is_sensitive` なし・`filtered` なしは送信 0 回、通常は 1 回）は動く。
  - ✅検証済（scratchpad に写した `packages/` に `TurnCliIo.clock` を足し、恒等のマスクと偽のサービスで実走）: マスクで期限の時計を進めると、index・summary の `/context` は 0 回（本人照合の `GET /me` はマスクより先なので 1 回出る）、編集の `/store` は 0 回（進めない対照は 1 回）、ターン付き find は要求 0 回で `UNAVAILABLE`・終了 4・`report_required:false`。summary の POST が 405 を返すときに時計を進めると POST 1 回・GET 0 回（進めない対照は GET 1 回）。
  - コードで確認: ターン付き CLI（`cli/src/turn.ts`）の期限の時計は `Date.now` に固定で、差し込めない。
  - コードで確認: `/context` の `debug:true` は記憶ごとに `matched_terms` を返すが、`scripts/eval-context.py` の保存結果には入らない。`/search` と find は一致した語を返さない。find の `scene` は発言の言葉に依存しない。
  - コードで確認: プロジェクトの `.claude/hooks/sensitive-filter.sh` は `~/.isac/hooks/` へのリンクで、`isac init` は `*.sh` しかリンクしない。`isac install`・`update` は `*.sh`・`*.py` しかコピーしない。
  - コードで確認: 定義が無いときの呼び出し元は、`filter.ts`・自動要約のワーカー・`isac-pr-review` は保存しない。**`post-edit.sh`・`isac-todo`・`isac-later` は原文を保存する。**
  - コードで確認: `POST /context/{id}/find` は、選んだ場面に合う記憶と場面の無い記憶を `scene` に入れ、残りだけを `extra` にする（`routes/find.ts`）。`scripts/eval-context.py` は `/search` が 200 でなくても結果を欠いたまま続ける。

## 実装を始める前の判断（人が決める）

**A・B は採用済み（2026-12-17、ユーザー確定）。** A は「例外として `post-edit.sh` の失敗時だけを直す（保存せず終了 0）」、B は「検出対象の一部が残れば `FILTER_FAILED` にして送らない」。下の表の「推奨」の列が採用した内容で、「選ばない場合」は不採用。


| # | 判断 | 推奨 | 選ばない場合 |
|---|---|---|---|
| A | **定義欠落と legacy の `post-edit.sh` の衝突。** 定義を外のファイルに移すと、「定義が無くて sh が失敗する」が新しく起こり、legacy の `post-edit.sh` は失敗を「機密なし」と扱って元のパスを保存する。「legacy は変えない」と両立しない。 | **例外として `post-edit.sh` の失敗時だけを直す**（保存せず終了 0。成功時の動きと再生の基準データは変えない）。回帰試験は Task 1 Step 6。 | (a) sh が定義欠落でも終了 0 で伏せ字だけを返す: 自動要約と `isac-pr-review` が伏せ字を本文として保存し、内容を失う。(b) `post-edit.sh` を変えられないなら、定義の外出しをマージせず 3E を保留する。 |
| B | **残りを検出したときは送らない。** `Bearer <JWT>` を含む発言では、案内が出ず、`/context` も送らない。編集のパス・ターン付き find も同じく送らない。 | **`FILTER_FAILED` にする**（決めること 9）。置き換えの結果を sh とそろえたまま、漏れを止められる。 | 全パターンの範囲の和を伏せて送る: 案内は出るが、結果が sh と違う入力ができ、基準の出力と仕様（03-hook-typescript §3 の一致の条件）の扱いを決め直す。 |

判断 A で直しても、legacy の `post-edit.sh` が成功時にも元の名前を送る**既存の漏れ**は残る。3E では直さず、別の課題にする（[未決事項 1](#未決事項)）。

## 範囲と範囲外

| 範囲（3E） | 範囲外（担当） |
|---|---|
| 定義ファイル、sh の読み替え、install / update のコピー、定義欠落時の失敗、`post-edit.sh` の失敗時（判断 A） | `runtime/<hash>/` への定義の配置、一覧とハッシュ（`buildhash.ts` の対象への追加を含む）、版の固定（3F） |
| TypeScript のマスク、現行との互換性試験、残りの検査 | 配布する入口 `hook.mjs`・`turn.mjs` で `createMask` を渡す配線（3F） |
| v1 の全経路の漏れ・失敗の試験 | sh を使う経路（legacy、単発の CLI、スキル、自動要約）の残りの修正（未決事項 1） |
| 互換 GET の 2,047 / 2,048 / 2,049 バイトの再試験 | 対象の中継がある場合の状態コードとログの確認（3F） |
| 合成データでの検索の ID・順位の比較、性能の再測定 | 実データでの評価、既定化の判断（Phase 6） |

legacy の `on-prompt.sh`、Memory Service、再生の基準データは変えない。`post-edit.sh` は判断 A の失敗時の分岐だけを変える。

## 決めること

各項目は推奨案。実装 PR のレビューで人が確かめる。

1. **定義の形。** `.claude/hooks/sensitive-patterns.json`。順序は現行の `PATTERNS` のまま（重なりの結果が順に依るため）。
   ```json
   {"v":1,"patterns":[
     {"name":"password","regex":"password[\\t\\n\\x0B\\f\\r ]*[=:]…"},
     {"name":"private_key","block":{"begin":"-----BEGIN …-----","end":"-----END …-----"}},
     {"name":"url_credentials","keep_prefix":true,"regex":"…"}
   ]}
   ```
   - 各項目は `regex` か `block` のどちらか一方。`name` は `[a-z0-9_]+`（同じ名前は重ねてよい）。
   - 正規表現は ASCII だけ、改行の文字なし。使える `\` の後は `t n f r x.. b . + / - \`。`[[:`・`\s`・`\S`・`\w`・`\v`・所有量指定子・名前付きグループ・埋め込みフラグは使わない（perl と JavaScript で意味が変わるため）。固定の 1 文字幅の後読み `(?<![…])` は使ってよい。
   - 大文字小文字は常に区別しない。
2. **定義の場所と欠落。** sh は、自分のリンクを最後までたどった先のディレクトリの定義を読む（`readlink -f` は macOS に無いので使わない）。
   ```bash
   src="${BASH_SOURCE[0]}"
   while [ -L "$src" ]; do
       dir=$(cd -P "$(dirname "$src")" && pwd)
       src=$(readlink "$src")
       case "$src" in /*) ;; *) src="$dir/$src" ;; esac
   done
   ```
   - 定義が読めない・`v` が 1 でない・項目が 0 件・項目の形が不正・perl が正規表現を扱えない場合は、**標準出力に何も出さず、終了 3**（標準エラーに理由だけ。入力は出さない）。呼び出し元が保存しないことを、呼び出し元ごとに確かめる（`post-edit.sh` は判断 A、`isac-todo`・`isac-later` は `is_sensitive` が `true` でも `false` でもなければ中止）。
   - `install`・`update` は `*.json` を `*.sh` より**先に**コピーする。
   - **影響:** Codex の権限プロファイルで sh の 1 ファイルだけを読み取り可にしている利用者は、定義ファイルの行を足すまで単発の `save`・`find` が `FILTER_FAILED` になる。README の例を直し、PR の説明と更新の知らせに書く。
3. **線形にする 3 つの書き換え。** 結果は現行と同じに保ち、sh と TypeScript の両方が新しい形を読む。
   - `url_credentials`（`keep_prefix`）: `(?<![a-z0-9+.-])([0-9+.-]*)[a-z][a-z0-9+.-]*://[^/\t\n\x0B\f\r :@]+:[^/\t\n\x0B\f\r @]+@`
   - `jwt`（`keep_prefix`）: `(?<![A-Za-z0-9_-])((?:(?!eyJ)[A-Za-z0-9_-])*)eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`
   - `private_key` のブロックは `block` にする。sh は `begin + [\s\S]*? + end` を perl に当てる。TypeScript は「BEGIN を探す → その後の最初の END を探す → 置き換えて続きから」の走査（END が無ければ打ち切る）。
   - `keep_prefix` の置き換えは、捕捉 1 を残してから `[MASKED:name]` を付ける。
4. **TypeScript の置き換えの順**（sh と同じにする）: NUL を除く → 末尾の改行の連なりを外す → UTF-8 → latin1 → 各パターンを**元の**文字列で検出し、当たったものだけを順に置き換える → 全パターンで残りを確かめ、当たれば `masking_error:true` にしてもう一度置き換え、なお当たれば全体を `[MASKED:masking-failed]` → latin1 → UTF-8。`detected` は重複を除いて昇順。置き換えのたびに、残った文字の元の位置を持ち回る（決めること 9 で使う）。
5. **失敗はすべて `FILTER_FAILED`。** 定義の欠落・不正、`masking_error:true`、**残りの検出（決めること 9）**、空でない入力が空白だけになった、正規表現の実行の例外、長さ 0 の一致（定義の誤り。`block` は `begin`・`end` のどちらか。同期の繰り返しが止まらなくなるのを防ぐ）。メッセージと診断に本文を入れない。定義は呼び出しごとに読めるまで読み直し、成功した結果だけを覚える。
6. **時間の扱い。** sh は呼び出し側の時間切れで止め、`FILTER_FAILED`・送信 0 回。TypeScript の同期の正規表現は途中で止められないので、入力の上限（Hook の入力と CLI の標準入力は 1 MiB）と線形性で抑え、**マスクの後に全体の期限を過ぎていれば送信 0 回**にする。どのパターンの悪い入力でも 1 MiB で 1,000 ms 未満であることを試験で固定する。
7. **発言時のマスク失敗の診断。** `handle.ts` で `ctx.diag({op:"user_message", stage:"before-request", reason:"MASK_FAILED", count:1})` を 1 回出す。`lock.ts` の `LockDiag` の `reason` に `"MASK_FAILED"` を足す。
8. **編集のパス。** 絶対パス全体を 1 回だけマスクする今の形を保つ（events.md）。ファイル名だけの追加のマスクは足さない。パターンに `^`・`$` が無く、`/` の直後と文字列の先頭で `\b`・後読みの結果が同じことを、全パターンの試験で固定する。
9. **残りの検査（送信の門）。** 旧版との比較（`maskDetailed` の `filtered`・`detected`・`masking_error`）とは別の項目 `residue` にする。
   - 消えるべき位置: 元の文字列に対して、各パターンの (a) sh と同じ左から重ならない一致と、(b) その一致の内側の各位置から固定（`y` フラグ）で当てた一致（範囲が伸びたら伸びた所まで続ける）。`keep_prefix` の捕捉 1 は除く。`block` は (a) だけ（内側の BEGIN は同じ END で終わる）。
   - (b) の一致の長さの合計が `16 × バイト数 + 4096` を超えたら `residue: "budget"`。2 乗の時間を避け、調べ切れないときは送らない。
   - 置き換えの後に残った文字の元の位置が 1 つでも消えるべき位置なら `residue: "overlap"`。
   - `createMask` は `masking_error` か `residue` があれば `FILTER_FAILED`。

## Global Constraints

- Node 24 以上。`packages/` の依存は増やさない。
- v1 の発言・検索語・編集の情報は TypeScript のマスクを通す。配布先でソース側のフィルターを呼ばない（`mask.ts` は子プロセスを起こさない）。
- **v1 の全送信経路で、検出対象は一部（8 文字以上の断片）も出さない。** 残りの門と全経路の断片検査が通るまで、3E を合格にしない。
- 発言全体をマスクし、その後に先頭 20,000 コードポイントに切る。POST と互換 GET は同じ値。
- マスクに失敗したら `/context` を送らない。印・案内・停止なし。Hook は終了 0。GET への迂回なし。
- 互換 GET は summary の POST が 405 のときだけ 1 回。全引数を含むエンコード済み絶対 URL が 2,048 バイト以下。超過時の切り詰め・分割・原文での再送は 0 回。端末の診断に URL を残さない。
- 試験・評価・計測は合成データだけ。試験の「秘密値」は、秘密の検査に当たらないよう接頭辞と本体を連結して作る。
- 実際の `~/.isac`・本番の Memory Service を使わない（一時 `HOME`・`ISAC_GLOBAL_DIR`、ループバックの使い捨てのサービスだけ）。
- テストは worktree の間で同時に流さない（Docker のポートとコンテナを共有する）。

## Review Focus

1. `Authorization: Bearer <JWT>` の貼り付け: payload と署名をどの経路にも送らない（Task 2 `residue-overlap`、Task 3 `overlap-no-send`）。
2. 定義の無い端末（更新の途中・権限不足）: どの呼び出し元も原文を保存しない（Task 1）。
3. 日本語・絵文字を含む値（`password=ああああ`）: バイト単位で数えてマスクする（Task 2 `ts-golden`・`ts-shell-random`）。
4. 長い貼り付け（1 MiB のログ・base64・URL の連続）: 時間内にマスクが終わる（Task 2 `mask-worst-case`、Task 5）。
5. 20,000 コードポイントの境目をまたぐ値: 前半だけが送られない（Task 2 `mask-cut-compat`、Task 3 `mask-before-cut`）。

## 受け入れ表との対応

| 受け入れ条件（verification-p03.md「3E」と引き継ぎ） | Task |
|---|---|
| 合成の検出対象・複数行・改行の違い・全角・絵文字・長い入力を両実装に通して比べる | 1・2 |
| 切り詰め位置をまたぐ値を両実装に通す | 1・2（比較）・3（送信） |
| 旧版との時間切れ時の扱い | 2（sh）・3（TS の期限超過） |
| 定義の配布漏れも失敗にする | 1・2 |
| index・summary の POST、互換 GET、ターン付き find、編集保存で、本文・URL・診断・状態に元の値が出ない。失敗時は原文を送らず、案内・印・停止なし | 3・4 |
| POST を省いた場合と 401 / 403 / 5xx・時間切れで GET 0 回 | 3 |
| 互換 GET の URL 2,047 / 2,048 / 2,049 バイト。日本語・空白・予約文字と他の引数。端末ログに URL なし。サーバー・中継に残り得る検索語の確認 | 3・7 |
| `io.mask` を本物の TypeScript のマスクにする（3C） | 3 |
| 編集の記録のマスク。ファイル名・ディレクトリ・分類をマスク後から作る。ファイル名だけに当たる検出対象の確認（3D） | 4 |
| 同じ試験用データでマスク前後の ID と順位を比較し、説明できない差を記録 | 6 |
| 実際のマスク込みで時間計測を繰り返す | 5 |

## ファイルの構成

| ファイル | 役割 |
|---|---|
| Create `.claude/hooks/sensitive-patterns.json` | 検出パターンの唯一の定義 |
| Modify `.claude/hooks/sensitive-filter.sh` | 定義を読む。欠落は終了 3 |
| Modify `.claude/hooks/post-edit.sh` | フィルターが失敗したら保存しない（判断 A） |
| Modify `bin/isac`、`.claude/skills/isac-todo/SKILL.md`、`.claude/skills/isac-later/SKILL.md` | 定義のコピー、失敗時に保存を中止 |
| Create `packages/runtime/src/mask.ts` | TypeScript のマスクと残りの検査 |
| Modify `packages/runtime/src/turn/handle.ts`、`turn/lock.ts` | `MASK_FAILED` の診断 |
| Modify `packages/cli/src/turn.ts` | 期限の時計の差し込み口 `TurnCliIo.clock`（試験用の入口だけ。`dist/cli.mjs` にはつながらない） |
| Create `packages/test/fixtures/mask-corpus.ts`、`fixtures/mask-golden.json` | 合成の入力と、変更前の sh の出力 |
| Create `packages/test/mask-compat.test.ts`、`claude-mask.test.ts` | 互換・残り・性能の上限・全経路の漏れ |
| Modify `scripts/eval-context.py`、`tests/test_eval_context.py` | `/search` の失敗をケースの失敗にする。`matched_terms` を ID ごとに保存する |
| Create `packages/test/compare-mask-search.mjs` | 検索の ID・順位の比較（手動） |
| Modify `packages/test/fixtures/hook-test-io.ts`、`measure-hook.mjs` | 本物のマスクでの計測 |

`filter.ts`（単発の CLI の経路）は変えない。

---

### Task 1: パターンの定義ファイル、sh、呼び出し元

**Files:**
- Create: `.claude/hooks/sensitive-patterns.json`、`packages/test/fixtures/mask-corpus.ts`、`packages/test/fixtures/mask-golden.json`、`packages/test/mask-compat.test.ts`
- Modify: `.claude/hooks/sensitive-filter.sh`、`.claude/hooks/post-edit.sh`、`bin/isac`（`cmd_install`・`cmd_update` のコピー）、`.claude/skills/isac-todo/SKILL.md`、`.claude/skills/isac-later/SKILL.md`、`README.md`（Codex の権限の例、ディレクトリの一覧）
- Test: `tests/test_hooks.sh`（フィルターと post-edit の節）、`tests/test_cli.sh`

**Interfaces:**
- Produces: `sensitive-patterns.json`（決めること 1）。sh の出力の形は変えない（`{filtered, detected, is_sensitive, masking_error}`）。
- Produces（`mask-corpus.ts`）:
  - `MASK_CASES: ReadonlyArray<{ id: string; text: string }>`
  - `SAMPLES: ReadonlyArray<{ id: string; name: string; match: string; secret: string }>`（**定義 1 件につき 1 件で、定義と同じ順**。`SAMPLES[i]` は `patterns[i]` に対応し、`name` も一致する。`id` は一意で、同じ名前の定義は `database_url-postgres`・`-mysql`・`-mongodb`、`private_key-block`・`-header`、`github_token-ghp`・`-gho`・`-ghu`・`-ghs`・`-ghr`・`-pat`、`slack_token-xoxb`・`-xoxp`・`-xoxa`・`-xoxr`、`notion_token-ntn`・`-secret`、ほかは `name` のまま。`match` は `secret` を含み、その定義が当たる最小の文字列で、定義が許す限り `/`・改行を含めない。`secret` は 12 文字以上で、ほかの文に現れない並び。`private_key-header` だけは見出しの行そのものを `secret` にする）
  - `PATH_SAMPLES: typeof SAMPLES`（`match` に `/`・改行・NUL の無い全件。外れる `id` は `database_url-postgres`・`database_url-mysql`・`database_url-mongodb`・`slack_webhook`・`url_credentials` の 5 件だけ）
  - `OVERLAP_CASES: ReadonlyArray<{ id: string; text: string; targets: string[]; residue: "overlap" | "budget" }>`（`targets` は漏らしてはいけない値）
  - `BOUNDARY_CASES: ReadonlyArray<{ id: string; text: string; targets: string[] }>`

- [x] **Step 0: 判断 A・B が決まっていることを確かめる。** A・B は採用済み（2026-12-17、ユーザー確定）。
- [ ] **Step 1: 合成の入力を作る。**
  - `MASK_CASES`: `tests/test_hooks.sh` のフィルターの節の入力（誤検出しない 5 文を含む）、`SAMPLES` の全 38 件を 1 件ずつ文に挟んだもの（ケースの `id` に試料の `id` を含める）、複数行の PEM（LF・CRLF・END なし・BEGIN の入れ子・2 ブロック）、改行の違い（LF・CR・CRLF・末尾の連なり）、全角の値と全角の `＝`、NBSP・全角空白・`\x0B`・`\x85`、日本語・絵文字の値、NUL 入り、`ſecret=`（U+017F）・`api_Key`（U+212A）、`sk-` の直前が日本語・英字、`secret=ntn_a`、置換文字列の記号（`password=$&$1abc`）、URL と JWT の直前に英数字が続く形、空・空白だけ・改行だけ、90,000 バイトの長文（末尾と中央に値）。`OVERLAP_CASES`・`BOUNDARY_CASES` の入力も含める。
  - `OVERLAP_CASES`: `Bearer <JWT>`、`aws_secret_access_key=`＋40 文字の内側から始まる GitHub のトークン（パスの形 `/t/…/ghp_…`）、`secret_secret_…`、`AKIA…AKIA…`、区画が 4 つ以上の JWT、`"password=".repeat(2_000)`（`budget`。sh にも通せる長さ）。
  - `BOUNDARY_CASES`: `"あ".repeat(n) + 区切り + match` で、20,000 コードポイントの境目が値の途中・キーと値の間・値の直後に来る形。`password`・GitHub のトークン・絵文字を含む値（サロゲート対が境目に来る形）の各 3 通り。
- [ ] **Step 2: 失敗するテストを書く（`shell-golden`）。** 全件を本物の sh に標準入力で渡し、`mask-golden.json` の `{[id]: {filtered, detected, masking_error}}` と `assert.deepEqual` する。子プロセスは 10 秒で止める。`ISAC_UPDATE_MASK_GOLDEN=1` のときは比べずに書き出す。10,000 文字を超える `filtered` は SHA-256 で持つ。
- [ ] **Step 3: 変更前の sh から基準を作る。** sh を変える前に流す。

```bash
cd packages && npx esbuild test/mask-compat.test.ts --bundle --platform=node --format=esm --outfile=dist-test/mask-compat.test.mjs && ISAC_UPDATE_MASK_GOLDEN=1 node --test dist-test/mask-compat.test.mjs
```

Expected: `mask-golden.json` ができる。環境変数を外して流し直すと `shell-golden` が PASS。`git diff --exit-code -- ../.claude/hooks/sensitive-filter.sh` が終了 0（旧版から作った証拠）。
- [ ] **Step 4: 欠落の失敗するテストを書く（`tests/test_hooks.sh`）。** 一時ディレクトリに sh と定義をコピーして確かめる。
  - 定義あり: `password=…` がマスクされる。
  - 定義なし・壊れた JSON・`patterns:[]`・`v:2`・不正な正規表現（`(`）: 終了 3、標準出力は空、標準エラーに入力の値が無い。
  - リンク経由（絶対リンク → 相対リンクの 2 段。定義は実体の隣だけ）: マスクされる。
- [ ] **Step 5: 落ちることを確かめる。** `timeout 900 bash tests/run_all_tests.sh --hooks-only`。Expected: 欠落・不正の 5 件が FAIL（「定義あり」とリンク経由は PASS）。
- [ ] **Step 6: `post-edit.sh` の失敗するテストを書く（判断 A）。** hooks ディレクトリを一時ディレクトリにコピーし、試験ごとのプロジェクト ID で流す。パスは `/synthetic/password=<secret>/app.py`。件数は `/search?fallback=false&scope_id=<id>&query=app.py` で数える。
  - 対照（定義あり）: 保存 1 件、`metadata.file` に `[MASKED:password]`。
  - 定義なし・壊れた定義・`sensitive-filter.sh` を「終了 3・出力なし」「終了 0・JSON でない出力」「`is_sensitive` の無い JSON」の偽物に差し替え: **保存 0 件**、`post-edit.sh` は終了 0。
  - Expected（直す前）: 保存 0 件の 5 件が FAIL。
- [ ] **Step 7: 定義ファイルを作り、sh を読み替える。** 38 件を順のまま移し、決めること 3 の 3 つを新しい形にする。sh は `jq -r` で 1 項目 3 行（name・keep・正規表現。`block` は `begin + "[\\s\\S]*?" + end`）を `while IFS= read -r` で読む（`mapfile` は Bash 3.2 に無い。`@tsv` は `\` を二重にするので使わない）。置き換えは次の式。検出の perl は、正規表現の誤りを「当たらない」と扱わない（終了値 0・1 以外は終了 3）。

```bash
REGEX="$1" NAME="$2" KEEP="$3" perl -0777 -pe 's/$ENV{REGEX}/($ENV{KEEP} eq "1" ? $1 : "") . "[MASKED:$ENV{NAME}]"/gie'
```

- [ ] **Step 8: `post-edit.sh` の呼び出しを直す**（`sensitive-filter.sh` を呼ぶ `if` の中だけ）。

```bash
FILTER_RESULT=$(printf '%s\n' "$FILE_PATH" | bash "$SCRIPT_DIR/sensitive-filter.sh" 2>/dev/null) || exit 0
case "$(printf '%s\n' "$FILTER_RESULT" | jq -r '.is_sensitive' 2>/dev/null)" in
    true) FILE_PATH=$(printf '%s\n' "$FILTER_RESULT" | jq -er '.filtered' 2>/dev/null) || exit 0 ;;
    false) ;;
    *) exit 0 ;;
esac
```

- [ ] **Step 9: 通ることを確かめる。** `shell-golden`（環境変数なし）と `timeout 900 bash tests/run_all_tests.sh --hooks-only`。Expected: 全件 PASS。**`mask-golden.json` は変えない**（差が出たら定義を直す）。定義を足した配置でも変更前の sh が単独で動くことを 1 回確かめる（`git show aa27b32:.claude/hooks/sensitive-filter.sh` を定義の隣に置く。結果は verification-p03 に書く）。
- [ ] **Step 10: 配る側の失敗するテストを書く（`tests/test_cli.sh`）。** 一時の `HOME`・`ISAC_GLOBAL_DIR` で次を確かめる。
  - `isac install` と `isac update` の後に `$ISAC_GLOBAL_DIR/hooks/sensitive-patterns.json` がある。
  - `isac init` したプロジェクトの `.claude/hooks/sensitive-filter.sh`（リンク）がマスクする。
  - `$ISAC_GLOBAL_DIR/hooks/` の定義を消すと、終了 3・標準出力なし。
  - `isac-todo`・`isac-later` の SKILL.md の手順に、`true` でも `false` でもないときに中止する分岐がある。
- [ ] **Step 11: `bin/isac` と 2 つのスキルを直す。** `install`・`update` で `*.json` のコピーを `*.sh`・`*.py` より前に足す。スキルは `IS_SENSITIVE` が `true`・`false` 以外なら「フィルターを通せないので保存を中止しました。」を出して `exit 1`。
- [ ] **Step 12: README を直す。** Codex の権限の例に `"<ISAC のソース>/.claude/hooks/sensitive-patterns.json" = "read"` を足し、前から使っている人は行を足すと書く。
- [ ] **Step 13: 確かめてコミット。**

```bash
bash tests/run_all_tests.sh --hooks-only && bash tests/run_all_tests.sh --cli-only && python3 tests/replay/run_replay.py --check
git add .claude/hooks/sensitive-patterns.json .claude/hooks/sensitive-filter.sh .claude/hooks/post-edit.sh bin/isac .claude/skills/isac-todo/SKILL.md .claude/skills/isac-later/SKILL.md README.md tests/test_hooks.sh tests/test_cli.sh packages/test
git commit -m "Phase 3E: マスクの定義を 1 つのファイルに移し、失敗時に保存しない"
```

Expected: すべて終了 0（再生の基準データは変わらない）。`tests/test_auto_summary_worker.py`（`--pytest-only` か CI の該当ジョブ）も通る。

---

### Task 2: TypeScript のマスク、残りの検査、互換性試験

**Files:**
- Create: `packages/runtime/src/mask.ts`
- Modify: `packages/test/mask-compat.test.ts`

**Interfaces:**
- Consumes: 定義ファイル、`mask-corpus.ts` の 4 つ、`mask-golden.json`。
- Produces:

```ts
export type MaskResult = {
  filtered: string; detected: string[]; is_sensitive: boolean; masking_error: boolean; // sh と同じ
  residue: "overlap" | "budget" | null;                                                // 送信の可否だけに使う
};
export type MaskPatterns = ReadonlyArray<CompiledPattern>; // 中身は公開しない
export function parsePatterns(json: unknown): MaskPatterns;               // 不正は IsacError("FILTER_FAILED")
export function maskDetailed(text: string, patterns: MaskPatterns): MaskResult; // 末尾の改行と NUL は落ちる
export function createMask(definitionPath: string): (text: string) => Promise<string>; // filter.ts の maskText の後処理に residue を足す
```

- [ ] **Step 1: 失敗するテストを書く。**
  - `ts-golden`: `MASK_CASES` の全件で `{filtered, detected, masking_error}` が `mask-golden.json` と一致し、`is_sensitive === detected.length > 0`。
  - `ts-shell-random`: 固定の種で、各パターンの部品（接頭辞・区切り・空白・改行・日本語・絵文字）をつないだ入力 100 件を sh と比べる。違えば入力の番号だけを出す。
  - `residue-overlap`: `OVERLAP_CASES` の全件で `residue` が指定の値、`createMask` が `FILTER_FAILED`（`e.message` に `targets` の断片が無い）。通常の形（`password=ghp_…`・`secret=ghp_…`・`credential = api_key=…`・`Bearer <英数字>`・PEM・資格情報入り URL・`password=password=…`）は `residue === null`。
  - `residue-brute-equivalent`: テスト内に全位置から当てる総当たりを持ち、固定の種の 20,000 件で、`budget` でない入力の `residue === "overlap"` の有無が一致する。
  - `samples-cover-definitions`: `SAMPLES` の件数が定義の件数と同じで、全 `i` で `SAMPLES[i].name === patterns[i].name`、`id` に重複が無い。`PATH_SAMPLES` から外れた `id` が Task 1 の 5 件と一致する。各 `i` で次の 2 つを確かめる（失敗のメッセージには `id` だけを出す）。(a) `patterns[i]` だけを持つ定義（`parsePatterns({v:1,patterns:[定義 i]})`）の `maskDetailed(match)` で、`detected` が `[name]`、`filtered` に `secret` が無い（同じ名前の別の定義が当たって通ることを防ぐ）。(b) 全定義の `createMask(match)` の出力に `secret` が無く `[MASKED:name]` がある（先に並ぶ別の名前が当たる組は、期待する名前を `id` ごとの表で持つ）。
  - `mask-cut-compat`: `BOUNDARY_CASES` の全件で、sh の出力と `createMask` の出力をそれぞれ `contextBody` に通した `query` が一致し、20,000 コードポイント以下で、`targets` の断片が無い。
  - `definition-rules`: 全正規表現が決めること 1 の制限を満たし、`RegExp(…, "gi")` にできる。
  - `linear-forms-equivalent`: 変更前の `url_credentials`・`jwt`・PEM ブロックをテストに定数で持ち、固定の種の短い入力 20,000 件ずつで置き換えの結果が一致する。
  - `mask-failed-closed`: 定義のパスが無い・壊れた JSON・`patterns:[]` で `createMask` が `FILTER_FAILED`。定義を置いた後の同じ関数の呼び出しは成功する。`secret=ntn_a` は `FILTER_FAILED`。
  - `mask-trailing-and-nul`: `createMask` は `"abc\n\n"` を保ち、`"pass\0word=abcd1234"` をマスクし、空と空白だけはそのまま返す。
  - `sh-timeout-no-send`: `sleep 5` する偽のフィルターを `maskText`（`timeoutMs: 200`）で呼ぶ `execute` の find と save で、`FILTER_FAILED`、スタブへの要求 0。
  - `mask-worst-case`: 定義ごと（全 38 件）の接頭辞・`a`・`eyJ`・`-----BEGIN PRIVATE KEY-----\n`・`a://`・`secret_` を 1,048,576 バイトまで並べた各入力で、`createMask` が 1,000 ms 未満で終わる（成功でも `FILTER_FAILED` でもよい）。
- [ ] **Step 2: 落ちることを確かめる。** `cd packages && npm test`。Expected: `mask.ts` が無いので束ねる段階で失敗。
- [ ] **Step 3: `mask.ts` を書く。** 順は決めること 4・9。正規表現は latin1 の文字列に `gi`（内側の走査は `iy`。`u`・`v` なし）。置き換えは関数で行う（`$` の解釈を避ける）。位置の持ち回りは配列への追加で行う（`concat` の繰り返しは 2 乗になる ✅検証済）。`createMask` は `readFileSync` で読み、成功した `parsePatterns` だけを覚える。
- [ ] **Step 4: 通ることを確かめる。** `cd packages && npm ci && npm run build && npm test`。Expected: fail 0、skipped 0。
- [ ] **Step 5: コミット。** `git add packages/runtime/src/mask.ts packages/test && git commit -m "Phase 3E: TypeScript のマスクと残りの検査"`

---

### Task 3: 発言・検索語の全経路

**Files:**
- Create: `packages/test/claude-mask.test.ts`
- Modify: `packages/test/fixtures/hook-test-io.ts`、`packages/runtime/src/turn/handle.ts`、`packages/runtime/src/turn/lock.ts`、`packages/cli/src/turn.ts`

**Interfaces:**
- Consumes: `createMask`、`SAMPLES`、`OVERLAP_CASES`、`memoryStub`、`runHook`、`runTurnCli`。
- Produces: `HookTestConfig.maskDefinitions?: string | null`（あれば `createTestHookIo` の `mask` は `createMask(それ)`。無ければ今の試験用のマスク）。
- Produces: `TurnCliIo.clock?(): number`（期限の時計。省略時は `Date.now`。状態に残す時刻の `now` とは別）。`turn.ts` の中の期限の計算、`peekVerified` の鍵の待ち（引数で渡す）、`identityStore`、`resolveIdentity`、`createClient`、`lock.now` のすべてがこの 1 つを使う。標準エラーの所要時間（`t0`）は `Date.now` のまま。
- Produces（試験内）: `assertNoLeak(secrets: string[], seen: { requests: StubRequest[]; diags: string[]; outputs: string[]; dirs: string[] }): void` — 各値の**すべての 8 文字の断片**（8 文字未満なら全体）が、要求の本文・URL（エンコード前後）・ヘッダー、診断、標準出力・標準エラー、ディレクトリ以下の全ファイルに無い。

- [ ] **Step 1: 失敗するテストを書く。**
  - `index-post-masked` / `summary-post-masked`: POST の本文の `query` に `[MASKED:` があり、`assertNoLeak`。
  - `summary-405-get-masked`: GET は 1 回、`query` は同じ呼び出しの POST の `query` と一致、`assertNoLeak`。
  - `get-never-on-failure`: POST が 401・403・404・500・時間切れ、`/me` が 401（POST を省く）の各場合で GET 0 回。
  - `overlap-no-send`: `OVERLAP_CASES` の全件を index・summary（405 を返すスタブを含む）・ターン付き find に流し、`/context`・find の要求 0、`assertNoLeak`。発言は出力・印・停止なし、find は `FILTER_FAILED`・終了 5。
  - `mask-fail-closed-hook`（index・summary）: 定義のパスを無い所にすると、`/context` の要求 0、出力なし、セッションに印なし、続く Stop が止めない、終了 0、診断に `user_message MASK_FAILED` が 1 件。前の発言で出した印も Stop で止まらない。
  - `ts-deadline-after-mask`: 本物のマスクを包み、結果を返す前に期限の時計を 60,000 ms 進める。Hook は `createTestHookIo` の `clock` に `() => Date.now() + skew` を渡して `io.mask` を包み、ターン付き find は `runTurnCli` に同じ `clock` と包んだ `mask` を渡す。本人のキャッシュ・印・排他の判定は、進める前の呼び出しで作っておく。期待は経路ごと:
    - index・summary の発言: `/context` の POST 0 回・GET 0 回、案内・印なし。
    - 編集の記録: `/store` 0 回。
    - ターン付き find: find の要求 0 回、`UNAVAILABLE`（「検索が時間切れになりました」）・終了 4・`report_required:false`。
    - 対照（時計を進めない）: POST 1 回・`/store` 1 回・find 1 回。0 回の期待が空振りでないことを確かめる。
  - `ts-deadline-after-405`（summary だけ）: マスクは進めず、偽のサービスが **POST に 405 を返す時点で**時計を 60,000 ms 進める（`memoryStub` の `on` の中で `skew` を足してから `json({}, 405)` を返す）。POST 1 回と GET 0 回を別々に検査し、案内なし。対照（進めない）は POST 1 回・GET 1 回。
  - `mask-before-cut`: `"あ".repeat(19_987) + " password=" + secret`（先に切ると値が 3 文字だけ残り、検出されない）。送った `query` は 20,000 コードポイントで、値の先頭 3 文字を含まない。
  - `compat-url-limit-real-mask`: 値（`password=…`）、日本語、空白、`&=#%+?`、`session_id`・`exclude_ids` を含む発言で、**マスク後**の URL が 2,047 / 2,048 / 2,049 バイトになるように詰め、GET 1 / 1 / 0 回。2,049 のとき POST は 1 回のまま、診断に `query=` が無い。
  - `turn-find-masked`: find の要求の `query` がマスク済みで `assertNoLeak`。定義が無ければ find の要求 0（本人照合の `/me` は数えない）・`FILTER_FAILED`・終了 5・`report_required` は IF-01「検索失敗時」のとおり。
  - `no-leak-whole-turn`: find → report → Stop → 送信役（`ISAC_SKIP_USAGE_SEND` なし）まで通して `assertNoLeak`。
- [ ] **Step 2: 落ちることを確かめる。** `cd packages && npm test`。Expected: `maskDefinitions` と `TurnCliIo.clock` が無いので型検査が失敗。足した後は `MASK_FAILED` の診断の行が FAIL。
- [ ] **Step 3: 差し込み口と診断を足す。** 決めること 7 の診断と、`TurnCliIo.clock`（`const clock = io.clock ?? Date.now;`）。期限の 2 つの試験は、今の製品コードに時計を足すだけで通る（前提の ✅検証済。本物のマスクでの結果は Step 4 で確かめる）。落ちた経路があれば、その経路の送る直前に期限の確認を足す。
- [ ] **Step 4: 通ることを確かめる。** `cd packages && npm test`（3C・3D の試験と再生比較を含めて fail 0）。漏れの試験が落ちたら、漏れの経路を直す（テストは弱めない）。
- [ ] **Step 5: コミット。** `git add packages && git commit -m "Phase 3E: 本物のマスクで発言と検索語の全経路を確かめる"`

---

### Task 4: 編集のパスとファイル名

**Files:**
- Modify: `packages/test/claude-mask.test.ts`
- 製品のコードは、テストが落ちたときだけ `packages/adapters/claude/src/edit.ts`・`packages/runtime/src/edit.ts`

**Interfaces:**
- Consumes: Task 3 の道具、`recordEdit`（`PostToolUse` 経由）。

- [ ] **Step 1: テストを書く**（自動要約は無効）。
  - `edit-sample-as-filename`: `PATH_SAMPLES` の全件で、`match` を `/synthetic/proj/dir/<match>.py` にする。保存は 0 回か 1 回で、`assertNoLeak`。1 回なら `metadata.filename`・`content`・`headline` に `[MASKED:`。除外名に当たるものは 0 回。
  - `edit-sample-as-dirname`: `PATH_SAMPLES` の全件で、`match` をディレクトリ名にして `assertNoLeak`。
  - `edit-basename-superset`: `PATH_SAMPLES` の全件で、ファイル名（`<match>.py`）と絶対パスを比べ、`maskDetailed(ファイル名).detected` が空でなく、`maskDetailed(絶対パス).detected` に含まれる。
  - `edit-mask-consumes-tail`: `/synthetic/password=abcd/app.py` は、`metadata.file === "/synthetic/[MASKED:password]"`、`metadata.filename === "[MASKED:password]"`、`directory === "/synthetic"`、`tags` は `["file-edit"]`。
  - `edit-headline-cut-after-mask`: 見出しが切り詰められる長いファイル名の切れ目に `id` が `github_token-ghp` の試料の `match` を置き、`assertNoLeak`。
  - `edit-overlap-no-send`: `OVERLAP_CASES` のうちパスの形にできるもの（改行なし）で、`/store` 0 回、診断 `edit MASK_FAILED`、`assertNoLeak`。
  - `edit-mask-fail`: 定義が無ければ `/store` 0 回、診断 `edit MASK_FAILED`、終了 0。
- [ ] **Step 2: 流す。** `cd packages && npm test`。Expected: PASS（今の `recordEdit` は全体を 1 回マスクし、失敗なら保存しない）。
- [ ] **Step 3: コミット。** `git add packages/test && git commit -m "Phase 3E: 編集のパスとファイル名のマスクを確かめる"`

---

### Task 5: 性能の再測定

**Files:**
- Modify: `packages/test/measure-hook.mjs`、`packages/test/fixtures/hook-test-io.ts`（Task 3 の `maskDefinitions` を使う）

- [ ] **Step 1: 計測を足す。** `node test/measure-hook.mjs [回数] [経路の絞り込み]` に環境変数 `ISAC_MEASURE_MASK=test|real`（既定 `real`）を足し、見出しの行にどちらかを出す。`real` は試験の設定 `maskDefinitions` に `.claude/hooks/sensitive-patterns.json` の絶対パスを入れ、`test` は入れない。経路を 4 つ足す（どれも継続の経路。`prepare` で通常の発言を 1 回流して本人のキャッシュを作る。本人照合はマスクより先に走るので、合否は HTTP の総数ではなく `/context`・`/store` の件数で見る）。経路ごとに、マスクの種類別の 1 回あたりの期待値を持たせ、1 回でも違えば表を出した後に終了 1。

| 足す経路 | 試験用のマスク（`test`） | 本物のマスク（`real`） |
|---|---|---|
| 20,000 文字の日本語の発言 | `/context` 1・案内あり | `/context` 1・案内あり |
| 900,000 バイトの残りのない入力（`a`・`eyJ`・BEGIN の行を混ぜる） | `/context` 1・案内あり | `/context` 1・案内あり |
| 900,000 バイトの `password=` の連続 | `/context` 1・案内あり（試験用のマスクは `SYNTH-SECRET-…` を置き換えるだけで失敗しない） | **`/context` 0・案内なし** |
| `PostToolUse` の編集 | `/store` 1・案内なし | `/store` 1・案内なし |

- [ ] **Step 2: 同じ端末で続けて測る。**

```bash
cd packages && ISAC_MEASURE_MASK=test node test/measure-hook.mjs 20 && ISAC_MEASURE_MASK=real node test/measure-hook.mjs 20
```

Expected: 両方とも終了 0（経路ごとの期待値が全回一致）。どの経路も子の終了値 0、残ったグループ 0、最大が 5,000 ms 未満。通常の経路の中央値の差は記録する（合否の線は置かない）。`password=` の連続は 2 つの版で通る道が違うので、差を比べない。差が 10 ms を超えたら定義の読み込みの時間を分けて原因を調べる。
- [ ] **Step 3: sh の時間も記録する。** 定義を読む sh の短い 1 行を 10 回測り、変更前（`git show aa27b32:.claude/hooks/sensitive-filter.sh` を一時ディレクトリに置く）と並べる。単発の CLI の時間切れに影響する差が無いこと。
- [ ] **Step 4: コミット。** `git add packages/test && git commit -m "Phase 3E: 本物のマスクで Hook の時間を測る"`

---

### Task 6: 検索の ID と順位の差

**Files:**
- Modify: `scripts/eval-context.py`、`tests/test_eval_context.py`
- Create: `packages/test/compare-mask-search.mjs`（`npm test` には入れない）

**Interfaces:**
- Consumes: `createMask`（`measure-hook.mjs` と同じく esbuild で束ねる）。
- Produces: `evaluate_case` は、`/search` が 200 でなければ `{"name", …, "error": "/search が <status>"}` を返す（`/context` の失敗と同じ形）。
- Produces: `evaluate_case` の結果に `matched_terms: {[id]: string[]}`（`injected_ids` の全件。`/context` の `debug:true` の応答の値）を足す。`--save` の保存結果にそのまま入る。
- Produces: `node test/compare-mask-search.mjs --url http://127.0.0.1:8200` が Markdown の表を出す。終了 0＝比較できて対照の差なし、1＝対照に差、2＝比較できなかった（ループバックでない URL を含む）。

- [ ] **Step 1: 失敗するテストを書く。** どちらも `http_json` を差し替え、サービスを起動しないで流せる形にする。
  - `test_search_failure_is_error`: `/context` は 200、`/search` は 500。結果に `error` があり、`injected_ids` が無い。2 本目の `/search`（全体共有）だけが失敗する場合も同じ。
  - `test_matched_terms_saved`: `/context` が 2 つの層に記憶を 1 件ずつ、違う `matched_terms` で返す。`E.main(["--cases", <file>, "--save", "--label", "raw"])` が終了 0 で、保存したファイルの `results[0].matched_terms` が ID ごとの値と一致する。
- [ ] **Step 2: 落ちることを確かめ、`evaluate_case` を直して通す。** `python3 -m pytest tests/test_eval_context.py -k "search_failure or matched_terms"`。Expected: 直す前は 2 件とも FAIL、後は PASS。
- [ ] **Step 3: 道具を書く。**
  - 使い捨てのプロジェクト ID（`mask-eval-<乱数>`）に合成の記憶を 20 件以上入れる。秘密と関係の無い話題、認証・トークン・`password`・`masked` の語を持つ記憶、値と同じ文字列を含む記憶。場面は `["build"]` を半分、**`["operate"]` を 5 件以上**（話題の語を持つものを含む）にする。
  - 合成の発言を 20 件以上作る。秘密なし（対照）、`SAMPLES` の全件（`id` ごと）の `match` と話題の語を混ぜた発言、誤検出が起きる発言（`aws_secret_access_key` の名前だけ）、長い発言。`OVERLAP_CASES` は入れない（送らないので比べない）。
  - 長い発言は 2,000 コードポイントを超えさせ、ASCII を主にする。日本語だけだと `GET /search` の URL が Node の標準の上限（16,384 バイト）を超えて 431 になる。道具は、原文とマスク後の全発言で、先頭 2,000 コードポイントの URL エンコード後の長さが 12,000 バイト以内かを先に確かめ、超えれば終了 2。
  - 原文の版とマスク後の版の 2 つのケースファイルを一時ディレクトリに作り、`ISAC_GLOBAL_DIR=<一時> MEMORY_SERVICE_URL=<url> python3 scripts/eval-context.py --cases <file> --save --label raw|masked` を流す（子の環境から `ISAC_MEMORY_API_KEY` を外す）。版を流す順を入れ替えて 2 回行い、同じ結果になることを確かめる。
  - `POST /context/{id}/find` は両方の版で **`scenes:["build"]`**、`extra:10` で呼ぶ（全場面を選ぶと全件が `scene` に入り、`extra` が常に空になる）。
  - **失敗を差ゼロにしない:** 次のどれかで表を出さずに終了 2 — `eval-context.py` の終了値が 0 でない、保存結果が無い、ケース数が入力と違う、どれかのケースに `error` がある、`injected_ids` のどれかに空でない `matched_terms` が無い、find が 200 でない・形が不正。
  - **対照:** 秘密なしの対照に、`build` の記憶が `scene`、`operate` の記憶が `extra` に出る発言を入れ、両方の版で `extra` が空なら終了 2（比べられていない）。秘密なしの対照に 1 件でも差があれば終了 1。
  - ケースごとに `injected_ids`・`search_ids`・`scene`・`extra` の ID と順位を比べる。違いは ID ごとに、保存結果の `matched_terms` で分ける。「消えた語」は、原文の版の語のうち、マスク後の発言を NFKC・小文字にした文字列に含まれないもの。「タグの語」は、マスク後の版の語のうち原文の版の語に無く、`[MASKED:名前]` の語（`masked`・名前・名前を `_` で分けた部分）であるもの。片方の版にだけある ID は、その版の側だけを見る。
    - `injected_ids` の差: 消えた語があれば「消えた語」、タグの語があれば「タグの語」（両方なら両方）。どちらも無く、同じケースの別の ID がこの 2 つに分類されていれば「枠の入れ替わり」。それ以外は「説明できない」。
    - `search_ids`・`extra` の差: `/search` と find は一致した語を返さない。発言が 2,000 コードポイント以下で、同じケースの同じ ID に `injected_ids` の区分があれば「<区分>（context の語から）」、無ければ「説明できない」。
    - `scene` の差: 発言の言葉に依存しないので、常に「説明できない」。
- [ ] **Step 4: 使い捨てのサービスで流す**（ほかのテストを流していないときに）。

```bash
docker compose -p isac-memory-test -f memory-service/docker-compose.test.yml up -d --build --wait memory-test
(cd packages && node test/compare-mask-search.mjs --url http://127.0.0.1:8200)
(cd packages && node test/compare-mask-search.mjs --url http://127.0.0.1:1); echo $?
docker compose -p isac-memory-test -f memory-service/docker-compose.test.yml down -v
```

Expected: 1 回目は終了 0、対照の差 0、対照の `extra` が 1 件以上、表にケースごとの前後の ID・順位と区分が出る。2 回目（つながらない URL）は終了 2。「説明できない」は 1 件ずつ原因を調べて記録する。差の大小の判断は人が行う（03-hook-typescript §3）。
- [ ] **Step 5: コミット。** `git add scripts/eval-context.py tests/test_eval_context.py packages/test/compare-mask-search.mjs && git commit -m "Phase 3E: マスク前後の検索の差を比べる"`

---

### Task 7: 変異の確認・文書・全体の試験

**Files:**
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md`（3E の結果と 3F への引き継ぎ）、`03-hook-typescript.md`（3E で確定した判断）、`README.md`（同じフォルダの目次の状態）、`interfaces/operations.md`（定義の場所、残りがあるときの `FILTER_FAILED`）、`CLAUDE.md`（ディレクトリ構成）、`docs/MEMORY_SERVICE.md`（検出パターンの節）、`docs/EVAL_context.md`（比較の道具、`/search` の失敗の扱い）、`tests/README.md`

- [ ] **Step 1: 変異の確認（5 か所）。** コミット済みの状態で始め、1 つずつ壊して時間制限付きで流す。

| # | 壊し方 | 流すもの | 落ちるはずの試験 |
|---|---|---|---|
| 1 | `createMask` で `residue` を見ない | `cd packages && timeout 600 npm test` | `residue-overlap`・`overlap-no-send`・`edit-overlap-no-send` |
| 2 | `mask.ts` の latin1 の変換を外す | 同上 | `ts-golden`（`password=ああ`） |
| 3 | `handle.ts` で、20,000 コードポイントに切ってから `ports.mask` に渡す | 同上 | `mask-before-cut` |
| 4 | `handle.ts` のマスクの `catch` で原文を使う | 同上 | `mask-fail-closed-hook` |
| 5 | `post-edit.sh` の `FILTER_RESULT=$(…)` の行（Task 1 Step 8 の 1 行目）の `\|\| exit 0` を、`\|\| FILTER_RESULT='{"is_sensitive":false}'` にする（失敗を「機密なし」として保存に進ませる。`\|\| echo …` は代入の外なので `FILTER_RESULT` が空のまま `*) exit 0` で終わり、壊したことにならない） | `timeout 900 bash tests/run_all_tests.sh --hooks-only` | Task 1 Step 6 の「定義なし」「壊れた定義」「終了 3」の行（保存 0 件の期待が 1 件になる） |

  **判定:** 出力に、指定の試験の名前の失敗（`not ok … <名前>`、または `✗ FAIL` の行）があるときだけ「検出した」と数える。終了値だけ（124 を含む）では数えない。時間切れで指定の試験の結果が出ていなければ判定不能とし、対象の試験ファイルに絞って（これも `timeout` 付きで）流し直す。戻し方は 1 件ごとに `git restore <壊したファイル>` → `git diff --exit-code` が終了 0。`git stash` は使わない。全部の後に `cd packages && timeout 600 npm test` が fail 0（`dist-test/` を組み直す）。生き残った変異はテストを足すか理由を書き、結果の表を PR の説明に書く。
- [ ] **Step 2: 文書を直す。** 対象のファイルは全文を読んでから直す。verification-p03 には、実行した版・コマンド・件数、判断 A・B の結果、sh と TypeScript の違い（送らない入力の型）、検索の差の表と説明できない差、時間の表、残った制限（下の未決事項）、実データと実際の Claude は ⚠️未検証、を書く。
- [ ] **Step 3: 全体の試験。** `bash tests/run_all_tests.sh --strict`。Expected: 終了 0、FAILED と SKIPPED が 0。あわせて、ホストの Node 24.0.0 と 26 で `cd packages && npm test` が fail 0。
- [ ] **Step 4: `/code-review` を流し、指摘を直してから Step 3 をもう一度。** コミットして PR を作る（マージは人）。`git log --oneline origin/main..HEAD` が 3E のコミットだけであること。

---

## 未決事項

1. **sh を使う経路の漏れ（3E の門の外。今も起きる）。** (a) sh の置き換えの残り: legacy の `post-edit.sh`、単発の CLI の `save`・`find`、`isac-todo`・`isac-later`・`isac-pr-review`、自動要約。(b) legacy の `post-edit.sh` が、成功時にも元のファイル名・ディレクトリを `content`・`headline`・`metadata` に送る。**推奨は、3E とは別の課題にして先に直す**（sh に同じ残りの検査を足すか、全パターンの範囲の和を伏せる。`post-edit.sh` はマスク後のパスから名前を作る）。
2. **END の無い秘密鍵の本体は残る**（パターンが対象にしていない。残りの検査では分からない）。`BEGIN` だけで `END` が無い入力も v1 で送らない形にするかは人が決める（話題として見出しの行を書いた発言も送らなくなる）。
3. **互換 GET の検索語がログに残り得る。** マスクは名前・メールアドレス・内部のホスト名などを隠さない。互換 GET が使われるのは POST に 405 を返す旧版（FastAPI）か中継があるときで、そのアクセスログは URL の query を残し得る（⚠️未検証。3F で対象の中継があれば合成の発言で確かめる）。現行の `memory-service/wrangler.toml` は `invocation_logs = true`・`redact_query_string = false` だが、現行のサービスは POST に対応するので GET に回らない。
4. **検索の差の許容の線。** 数値が出てから人が決める。`secret_…`（notion_token）の誤検出は `aws_secret_access_key` のような名前にも当たる ✅検証済。3E では直さない。
5. **Codex の権限プロファイル**（決めること 2 の影響）。定義を sh の中に残す案は、仕様の「1 つのデータファイル」に反するので取らない。
6. **macOS**（Bash 3.2・BSD の `readlink`・古い perl）は ⚠️未検証。CI に無ければ、手元の macOS か Bash 3.2 のコンテナで確かめて PR に書く。

## 後続のフェーズへの引き継ぎ（3F）

- 配布する版に `sensitive-patterns.json` を置き、一覧とハッシュ（`buildhash.ts`）の対象に入れる。`hook.mjs`・`turn.mjs` はそのパスで `createMask` を作る。定義を消した版・変えた版の受け入れ試験（3F の表）を行う。
- 配布した版がソースの sh と定義を読まないこと。
- `packages/test` の本物のマスクの差し込み（`maskDefinitions`）を、配布の入口の試験にも使う。

## 自己点検の記録

- 受け入れ表の 3E の 4 行と、3C・3D の引き継ぎ（`io.mask`・URL の上限・時間の再測定・編集のパス・ファイル名単独）は「受け入れ表との対応」の Task にある。
- 型と名前: `createMask`・`maskDetailed`・`parsePatterns`・`MaskResult.residue`（Task 2）、`maskDefinitions`・`TurnCliIo.clock`・`assertNoLeak`（Task 3）、`MASK_CASES`・`SAMPLES`・`PATH_SAMPLES`・`OVERLAP_CASES`・`BOUNDARY_CASES`（Task 1）を後の Task が同じ名前で使う。
- この計画の作成では、製品・テストのコードを変えていない。リポジトリの指定の試験は流していない。✅検証済の項目は scratchpad の試作・写しと合成データなどでの確認で、実装の結果ではない。

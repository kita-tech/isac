# Phase 3 の開始時点で確認したこと

[Phase 3](03-runtime.md) · [Phase 1 の基準](baseline-p01.md) · [Phase 2 の実機記録](verification-p02.md) · [受け入れ試験](verification-p03.md)

2026-12-14、`main` の `1e811de`。以下は現行コードと既存記録の調査結果。v1 の速度や移行の成功はまだ評価できない。

## 実測

Linux、Node 24.24.0、一時 HOME、専用の一時プロジェクト `demo`。実際の鍵・設定は使わず、HTTP はループバック上のスタブだけを使用した。各条件で予備 1 回を除く 20 回。親プロセスから起動して、標準出力・標準エラーの読み取りと終了を待つまでを単調時計で測った。

| 現行処理 | 中央値 | 最大 | 1 回あたりの HTTP |
|---|---:|---:|---|
| UserPromptSubmit、index | 159.7 ms | 169.1 ms | health 2、projects/suggest 1、context 1 |
| 同じ Hook、背景通知 | 18.4 ms | 20.0 ms | 0 |
| 単発 CLI、Codex の find | 266.0 ms | 275.8 ms | context/demo/find 1 |
| Node の起動と標準入力の JSON 解析 | 21.4 ms | 23.8 ms | 0 |

- `bin/` を PATH の先頭に置き、プロジェクトには `project_id: demo` とリポジトリの [.claude/settings.json](../../../../.claude/settings.json) のコピーを配置。自動要約・バックアップ・更新確認・報告送信は無効。発言ごとに別の session_id を使用。
- `bash` から [on-prompt.sh](../../../../.claude/hooks/on-prompt.sh) を直接起動。通常の発言は「設定ファイルの優先順位を確認する」、通知は `<task-notification>sample`。認証なし・登録済み・関連 todo なし。通常時に 4 要求、`record_access:false` と find の案内を確認した。
- 単発 CLI は同じ文を query、場面を design とし、空の scene・extra を受け取った。単発にはソース照合と [Bash フィルターの呼び出し](../../../../packages/runtime/src/filter.ts) も含む。Hook はこの検索を実行しない。表の別の行どうしを速度改善の根拠にはしない。
- 同じ環境で `--session` を付けた none は引数の `INVALID_INPUT`、単発の none は `INVALID_INPUT`、単発の report は `UNSUPPORTED`。いずれも終了 2、HTTP 0 件。既存の packages のテストは 222 件、設計資料の操作例は変更前の 27 件が成功した。

## 現行の実装から変える箇所

| 確認した事実 | Phase 3 で必要な対応 |
|---|---|
| [execute](../../../../packages/runtime/src/execute.ts) が find の重複除去と単発 100 件の上限を扱う。[Client](../../../../packages/client/src/client.ts) の read は provisional を残し session_id を落とす。[サービスの返却値](../../../../memory-service/src/core/memory.ts) には両方ある | 件数制限の前に分け、未加工の HTTP 応答を Adapter に渡さない。暫定の照合用 session_id を Client 内で保持する |
| [単発 CLI](../../../../packages/cli/src/main.ts) と [init](../../../../packages/init/src/main.ts) は起動時にソースを照合。[ハッシュ対象](../../../../packages/cli/src/buildhash.ts) に Phase 2 の雛形と operations.json が入った。ビルドは [2 本の入口](../../../../packages/scripts/build.mjs) を作る | 配布した Hook とターン用 CLI は利用中のソースと切り離す。単発と init は今の照合を残し、update 後の再ビルド案内を用意する |
| [install / update](../../../../bin/isac) は Hook の sh・py をコピーし、コマンドをソースへリンクする。Phase 2 実機では PATH の先頭に対象 worktree の bin を置いた | 配布版とソース版の両方から同じ固定版へ到達させる。マスク定義を別ファイルにするなら既存のコピー対象では配れない |
| [実機 §3.2](verification-p02.md) では旧コマンドが auto で成功し、acceptEdits の非対話実行で許可待ちになった | 設定の文字列だけで利用可能とは判断できない。原因と新コマンドの成否は未確認。モード変更を自動で行わない |
| [フックの遅延試験](../../../../tests/test_hooks.sh) は context だけが遅い場合に索引の案内を要求し、全体が無応答なら何も出さないことを要求する | 到達を確認できた場合に限り案内を維持し、障害時の追加通信を通常時と分けて測る |
| [on-auto-summary.sh](../../../../.claude/hooks/on-auto-summary.sh) の session-start は何もしない。[post-edit.sh](../../../../.claude/hooks/post-edit.sh) は自動要約が有効なら保存を省く | 登録数とワーカー起動数を分けて比較する。要約と編集記録の重複を避ける |
| [利用報告の受理](../../../../memory-service/src/routes/usage.ts) は利用者・session_id・turn の組で重複を除く。結果には project_id がない | 送信待ちを別プロジェクトに付け替えない。同じ確定内容を再送し、各結果を session_id と turn で照合する |

## 初回レビュー後の追加確認

- `git ls-tree 1e811de .claude/hooks/` では、SessionStart、発言、編集、Stop、要約の入口がすべて `100755` の実ファイル。[settings.json](../../../../.claude/settings.json) からプロジェクト内のファイルを直接起動する。[リンク同期](../../../../bin/isac) では同名の実ファイルを置換しない。
- 一時 HOME で [既存のスタブ](../../../../tests/test_hooks.sh) と [旧コマンド](../../../../bin/isac-memory-report) を組み合わせ、同じ印で「0 件 → 2 件」を実行した。最初に空報告ができ、2 件を取得すると取り消された。未報告での none と再検索失敗（HTTP 500）では報告を求める案内が出た。報告後に両方を繰り返すと提出済みの内容は変わらず、案内も出なかった。別の印の初回失敗では検査・送信を免除した。
- [Phase 2 の実機記録](verification-p02.md) にある二つの許可待ちの原因は未確定。今回の確認では実 Claude を起動していない。権限モードの通知とコマンドの実行可否は [3A と 3F](verification-p03.md#コマンドと権限の確認) で記録する。

## 再レビュー後の設定確認

- 手元の Claude Code 2.1.346 で `claude --help` と `claude --setting-sources project,local --version` を確認。設定元の指定が可能。実セッションで読み込む設定や managed の影響は未確認。
- [isac_context_mode](../../../../.claude/hooks/_memory_report.sh) を模擬の HOME だけで呼んだ。試験プロジェクトに Stop 登録を置き、本人役の設定と bin にだけ許可と旧コマンドを置くと index。空の `CLAUDE_CONFIG_DIR` で summary（許可なし）、プロジェクトに許可を追加すると index、空の HOME に切り替えると summary（コマンドなし）、試験用 bin を PATH に足すと index になった。Claude 本体への設定元指定だけでは旧 Hook 自身の読み取りを分離できない。

## 引き継いだ課題

| 既存の todo | 扱い |
|---|---|
| `01951d9f` | acceptEdits の原因調査は別件。3A と 3F で「実行できないなら停止を強制しない」を試す。3A の観測は [コマンドと権限の確認](verification-p03.md#コマンドと権限の確認) に記録する。3A の道具の準備中に、`-p` では信頼していないワークスペースの `permissions.allow` が無視されることを確かめた（[3A の道具の README](../../../../scripts/trial-p03a/README.md#信頼)）。3A の実機の試験（2026-12-14）で、信頼していないプロジェクトでは `-p` が project の `permissions.allow` を無視し、信頼した後は同じ許可で旧コマンドが通ることを、同じプロジェクトの前後で確かめた ✅（[3A の実機の記録](verification-p03.md#3a-の実機の記録2026-12-14)）。許可待ちの原因の有力な説明だが、Phase 2 の試験プロジェクトが当時信頼されていなかったかは記録が無く、確かめられない ⚠️未確認 |
| `c7978edc` | 3F でソースの bin が PATH の先頭にあるケースを必須にする |
| `cd07b28a` | 3F で配布更新とソースの再ビルド案内を区別する。先に別 PR が入れば重複実装しない |
| `4d7889bd` | 旧 3 コマンドの配布見直しは Phase 6。今は互換経路を残す |

この表は設計上の扱いを示す。todo の完了処理、試験用記憶の再作成、既存利用者の設定変更は行わない。

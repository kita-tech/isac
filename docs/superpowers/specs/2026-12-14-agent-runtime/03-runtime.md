# Phase 3　既存の Claude Hook から Runtime を切り出す

[目次](README.md) · 前提は [Phase 1](01-client-cli.md) と [Phase 2](02-codex.md) · [IF-02](interfaces/events.md)

**目的**　記憶の検索、利用報告、復旧のルールを複数の入口から使えるようにする。従来の Hook による案内、停止回数、todo、要約とバックアップの起動条件を保つ。

## 実装言語と配置

[Claude Hook の処理を TypeScript に移す](03-hook-typescript.md) に、配置、Phase 1 との共有範囲、二重起動の防止、性能比較、切り戻しの手順をまとめた。Phase 3 の v1 では Adapter と Runtime に TypeScript を使い、Bash は起動と経路選択に絞る。Python の自動要約とバックアップは継続する。Runtime の生成物の版の固定（セッション開始時）、`/me` と通信の失敗のキャッシュ、機密情報のフィルターの移行、切り戻した後の送信待ちの扱いも同じ文書に置く。

## 分割する場所

| 現行の入口 | Adapter に残す処理 | 共通処理にするもの |
|---|---|---|
| [on-session-start.sh](../../../../.claude/hooks/on-session-start.sh) | Claude の source 変換、更新通知、既存バックアップの呼び出し | セッションの開始・再開、状態の初期化 |
| [on-prompt.sh](../../../../.claude/hooks/on-prompt.sh) | ツール通知の見分け、ホスト用の案内文、`isac status` の表示 | context_mode の選択、関連 todo、検索済み ID、前の印の扱い |
| [post-edit.sh](../../../../.claude/hooks/post-edit.sh) | Edit / Write の成功、パスの取り出し | 記録対象の判定、マスク、作業履歴の保存 |
| [on-stop-memory-report.sh](../../../../.claude/hooks/on-stop-memory-report.sh) | Claude の block JSON と次の手順の表示 | 報告の照合、1 回制限、確定 |
| [_memory_report.sh](../../../../.claude/hooks/_memory_report.sh)・[_injected.sh](../../../../.claude/hooks/_injected.sh) | 旧経路の互換処理 | 既出・注入済み集合、ロック、保管期限、送信待ち |
| [on-auto-summary.sh](../../../../.claude/hooks/on-auto-summary.sh) | ログの場所、Claude 固有の再帰防止 | 起動対象かの判定。ワーカーの分離は [Phase 5](05-summary.md) |

## 切替の手順

1. **先に比較試験を作る。** [settings.json](../../../../.claude/settings.json) のイベントを隔離して流す。固定した時計、乱数、HTTP スタブで旧 Hook の標準出力・終了値・HTTP 要求・状態を記録する。実サービスに新旧両方から書かない。
2. **状態処理を作る。** `packages/runtime/` で IF-02 の遷移を純粋な状態計算とファイル処理に分割する。[イベント例](examples/turns.json) の失敗ケースを先に書く。CLI のターン付き操作をここで解禁する。
3. **変換だけを接続する。** `packages/adapters/claude/` から共通イベントを渡し、結果を既存の出力に戻す。いまの `.claude/hooks/` は入口として維持する。`bin/isac` の install / update / init、シンボリックリンク、配布後の実行パスを一緒に確認する。設定への重複登録は避ける。
4. **対象を限定して試す。** 提案する `ISAC_RUNTIME=legacy|v1` の既定は legacy。新規セッション開始時にだけ選び、セッションとプロジェクトをキーに経路を記録する。既存・resume・記録なしは legacy を優先する。新処理の途中で失敗しても同じイベントを旧処理で再実行しない。
5. **案内と報告を一緒に切り替える。** v1 用の案内には IF-02 の呼び方だけを載せる。旧コマンドを許可しているだけでは v1 準備済みとしない。ターン操作が使えない設定では summary に落とす。任意の保存まで無条件に許可する権限は追加しない。

## 互換性の確認点

- 現行の index は Stop の登録と報告の準備が前提。明示的な summary 指定を優先する。index でも `/context` から本人の todo を案内する。新旧で記憶本文・要確認・todo の表示を比較する。
- `SessionStart` と `PreCompact` を取り違えない。Stop で報告待ちになっても要約の二重実行を防ぐ。編集履歴と要約からの保存が元と同じ回数かを数える。
- `ISAC_AUTO_SUMMARY_WORKER=1` なら Hook が記録を増やさない。サービス停止、Node 不在、状態ファイル破損で Claude の応答を妨げない。単発 CLI の失敗を Hook の失敗終了に直結させない。
- 自動化の可否が未確認の Codex には段階 1 の操作だけを残す。登録済み機能の組み合わせは [IF-02](interfaces/events.md) に従う。

**完了**　[Hook テスト](../../../../tests/test_hooks.sh)、CLI 試験、イベント再生、実 Claude の新規と resume で比較。コマンド名・状態の場所など意図した差だけを記録する。通常時と接続待ちの両方で Hook の時間制限を満たす。

**戻し方**　新規セッションを legacy に戻す。既存の v1 セッションと確定済みの送信待ちは対応する版で処理し、旧形式へのコピーは行わない。状態破損ならそのセッションの新処理だけを停止し、新規で再開する。

# ISAC の記憶を複数の AI で使うための開発目次

2026-12-23 更新 · **Phase 3A の比較試験まで main に統合済み。Phase 3B（ターン付き操作と状態。試験専用）を実装し、[結果と 3C・3D・3F への引き継ぎ](verification-p03.md#3b-の結果2026-12-15) を残した。Phase 3C（Claude Adapter と通信。試験専用）を実装し、[結果と 3D・3E・3F への引き継ぎ](verification-p03.md#3c-の結果2026-12-15) と [確定した判断](03-hook-typescript.md#9-phase-3c-で確定した判断2026-12-15) を残した。Phase 3D（編集、非同期処理、再送。試験専用）の送信役・編集の記録・裏の起動を実装し、登録の同時実行・再生比較も統合して、[結果](verification-p03.md#3d-の結果task-8-の統合後2026-12-17)、[3E・3F への引き継ぎ](verification-p03.md#3d-からの引き継ぎ3e)、[確定した判断](03-hook-typescript.md#10-phase-3d-で確定した判断) を残した。Phase 3E（マスクと検索の差。試験専用）のマスクの定義の共有・TypeScript のマスク・全送信経路の試験を実装し、[結果と 3F への引き継ぎ](verification-p03.md#3e-の結果2026-12-17) と [確定した判断](03-hook-typescript.md#11-phase-3e-で確定した判断) を残した。検索の差の実走と 20 回の時間の計測は未実測。**

**Phase 4 は読み取り段階が完了した（2026-12-23。Chief が承認）。全体は未完了。** `isac mcp serve --stdio` の `memory_find`・`memory_read` が CLI と一致することを自動試験で確かめた（[計画と記録](../../plans/2026-12-22-agent-runtime-p04.md)、[確定した判断](04-mcp.md#確定した判断2026-12-22)）。ホストの実機（2026-12-23）は Claude Code 2.1.355 が合格、Codex CLI 0.178.0 は対象外（[記録](verification-p04.md)、[試験の道具](../../../../scripts/trial-p04/README.md)）。組み込みの `/code-review` も終わり（必須 0 件）、最終の独立レビューは条件付き合格（必須 0 件。任意 1 件は[試験の道具の制約](verification-p04.md#試行用の合格の印の制約2026-12-23)として受け入れた）。保存（`memory_store`）は未実装で、別の承認まで保留。Codex の Hook は Phase 4 の範囲に含めない。

[Phase 1 の記録](baseline-p01.md) と [Phase 2 の実機記録](verification-p02.md) を基に、#201 マージ後の `1e811de` で [実装と性能を再確認](baseline-p03.md) した。次に読むのは [Phase 3 の判断と確認事項](03-runtime.md)、[Hook 詳細設計](03-hook-typescript.md)、[受け入れ試験](verification-p03.md)。

最初の到達点は、Claude Code と Codex が同じプロジェクトで、お互いの残した知見を ID で読み直せること。既存の Claude 利用者は設定を変えずに開発を続けられる。ここでの Astra は Codex 上の対話相手を指し、実装上の識別子は `codex` に統一する。

## Claude Code での始め方

1. [CLAUDE.md](../../../../CLAUDE.md) の開発フローと、この目次、対象フェーズ、そこからリンクされた IF（インターフェース）を読む。実装ブランチにこの資料があることを確認する。
2. [確認事項](#確認事項)のうち対象範囲に影響する提案を人と詰める。仕様が変わったら IF・例・試験も一緒に直す。AI の提案を `decision` として自動保存しない。
3. Superpowers の writing-plans で `docs/superpowers/plans/YYYY-MM-DD-agent-runtime-pNN.md` を作る。設計書の作業順を、変更ファイル・失敗するテスト・実装・確認コマンド単位に分ける。実装はフェーズ内で小さな PR に分けてよい。
4. [検証と引き継ぎ](verification.md) に沿って結果を残す。未検証の機能を有効にしない。次のフェーズに進む前に、前提となる変更が作業ブランチにあることを確認する。

Phase 3B に進む前のレビュー依頼文

> [3A の再生記録 §6](replay-p03a.md#6-3b-の前に反映するもの) と [契約案](03-runtime.md#4-3a-の結果を受けた契約案) を照らし、IF-01・IF-02・応答 Schema・試験例・比較条件の整合をレビューしてください。特に古い印での停止、排他が戻った後の扱い、報告がない発言の送信を確認してください。3B の計画は設計の合意後に別 PR で作成してください。

## フェーズ一覧

| 順番 | 設計書 | 着手に必要なもの | 完了を示す結果 |
|---|---|---|---|
| 1 | [共通クライアントと CLI](01-client-cli.md) | 現行 API | Claude 未導入でも検索・全文取得・明示保存が通る |
| 2 | [Codex との相互利用](02-codex.md) | 1 | 両方向で同じ記憶 ID と本文を確認できる |
| 3 | [Runtime と Claude Hook の分離](03-runtime.md)・[TypeScript 移行設計](03-hook-typescript.md) | 1、2 の利用結果 | 同じイベント列で従来の案内・報告・復旧を再現できる |
| 4 | [MCP での公開](04-mcp.md) | 3 の操作 IF | CLI と同じ検索結果、権限、障害時の扱いになる |
| 5 | [会話ログと要約モデルの分離](05-summary.md) | 3 の状態・イベント IF | Claude の既存要約を維持し、別形式の試験ログでも処理できる |
| 6 | [横断評価と段階移行](06-evaluation.md) | 2〜5 の成果 | 比較結果と切り戻し実績から有効化範囲を選べる |

4 と 5 は独立して進められる。基準の記録はフェーズごとに残し、[Phase 6](06-evaluation.md) の横断評価データは別 PR で固定する。2 まででも実用になる。後続のために Claude 以外の Hook や自動要約を先に要求しない。

## IF とテストデータ

| 資料 | 参照する場面 |
|---|---|
| [IF-01 操作・CLI・HTTP 対応](interfaces/operations.md) | 設定の優先順、認証、操作、応答、失敗時の処理 |
| [要求の JSON Schema](interfaces/request.schema.json)・[応答の JSON Schema](interfaces/response.schema.json) | v1 の形式を固定し、入力の取り違えを検出する |
| [既存の操作例](examples/operations.json)・[Phase 3 追加分](examples/operations-turn.json) | 同じデータを CLI、Runtime、MCP の試験に使う |
| [IF-02 イベント・状態・利用報告](interfaces/events.md) | Hook 変換、重複・中断・送信失敗の処理 |
| [イベント列の例](examples/turns.json) | Stop の再入、順序の逆転、通信不能を再現する |
| [IF-03 会話・モデル・保存元](interfaces/summary.md) | 会話の差分、処理位置、モデル出力の検証、出自の記録 |
| [検証と引き継ぎ](verification.md) | 実装時の回帰試験、PR の記録、戻し方 |

## 責務の境界

```mermaid
flowchart TD
  C[Claude Code] --> A[Claude Adapter]
  X[Codex の共通指示] --> L[CLI]
  H[対応ホスト] --> M[MCP stdio]
  A --> R[ISAC Runtime]
  L --> R
  M --> R
  R -->|Phase 5| S[要約ワーカー]
  S --> P[選択したモデル]
  R --> K[HTTP クライアント]
  S --> K
  K --> B[Memory Service]
  W[既存の Web 管理画面] --> B
  B --> D[(SQLite または D1)]
```

- Adapter はイベントと表示形式を変換し、使える機能を宣言する。CLI と MCP は同じ操作を呼ぶ入口。Claude 固有の PR レビューや Superpowers には手を入れない。
- Runtime は端末上のライブラリと必要時の短命なプロセスで動く。Phase 3 でターン管理と利用報告を担い、要約の起動判断は Phase 5 まで既存の登録に残す。新しい常駐デーモンは置かない。
- Memory Service がデータ・アクセス権・可視範囲を管理する。既存の Node / Workers 共通 API を使う。モデル実行、エージェント別テーブル、DB 移行はこの計画に含めない。
- 共有する単位は権限のある記憶。会話ログ、未送信の報告、セッションの作業状態は端末に残す。AI ごとに別の利用者を作る必要はない。

## 確認事項

| 時点 | 提案 | 判断の材料 |
|---|---|---|
| 1 | 新機能に限りホスト上の Node 24 以上とビルド済み JS を使う（**2026-12-14 確定**。CI の 24 と手元の 26 で確認） | 既存の Docker 利用者にホスト Node を一律に要求しない。配布物の更新方法を [Phase 1](01-client-cli.md) で検証 |
| 1 | `save` の `category`・`tags` を必須にし、分類は呼び出し元の AI、検証は Runtime（**2026-12-14 確定**） | CLAUDE.md の保存の決まり。Runtime に分類の推定を入れない。constants.ts を正として定義の食い違いをテストで検出 |
| 1 | Phase 6 の本格的な評価データは別 PR。Phase 1 では基準コミット・既存 CLI の入出力・代表的な検索条件・テスト結果を残す（**2026-12-14 確定**） | Phase 1 の PR を小さく保つ |
| 2 | `--agent codex` でプロジェクトの `AGENTS.md` に管理区画を追加。`~/.codex/config.toml` は書き換えず、接続の設定を案内する。行末コメント付きの `project_id` は Phase 1 と同じく断る（**2026-12-14 確定**） | チームに共有されるファイルなので差分を確認できること。CLI だけでも使える。ホストの権限は各ホストと利用者に委ねる。[Phase 2](02-codex.md) |
| 3 | Claude の切替は初期値を旧処理にし、新規セッション単位で試す | 実行時間、既存の利用報告の継続性、旧版へ戻せること |
| 3 | Runtime・Adapter・CLI・MCP は TypeScript、Bash は入口と振り分け、要約・バックアップ・評価は当面 Python、非常駐から始める。Runtime の版はハッシュ単位でセッション開始時に固定する。v1 は `/context` に送る発言を必ずマスクする（**2026-12-14 確定**） | [Hook の移行設計](03-hook-typescript.md) §8。性能の数値は初期案で、実測で調整する |
| 4・5 | MCP は読み取りから開始（**2026-12-22 確定**。[M1〜M12](04-mcp.md#確定した判断2026-12-22)。保存は別の承認）。会話を別モデルに渡す設定は明示選択 | 利用者が許可した範囲と、検証に使えるホストを確認 |
| 6 | 実測を見て既定値を決める | 重大な回帰があれば対象機能を無効のまま残す |

未実装フェーズの新コマンド・設定名・型・ディレクトリは実装候補。現行の仕様はリンク先のコードで確認する。判断が確定した時点で日付と根拠を該当設計書に残す。

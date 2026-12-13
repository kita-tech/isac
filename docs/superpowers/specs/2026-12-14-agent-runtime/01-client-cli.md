# Phase 1　共通クライアントと単発 CLI

[目次](README.md) · [IF-01](interfaces/operations.md) · [検証](verification.md)

**目的**　Claude の設定・セッション・プラグインがない端末で、利用者が指定した知見を保存し、場面検索からその全文を読めるようにする。ここではターンや利用報告を作らない。

## 現行との接点

[bin/isac](../../../../bin/isac) は Bash のディスパッチャー。既存の [isac-curl](../../../../bin/isac-curl) と [isac-memory-url](../../../../bin/isac-memory-url) が接続方法を決める。[isac-memory-report](../../../../bin/isac-memory-report) は Hook が作った印を必要とする。単発 CLI のために偽の印や Claude のセッションは作らない。

## 作業順

1. **現状を固定する。** 基準コミット、テスト用の設定での既存コマンド（`isac status`・`isac-memory-url`・`isac-curl`・`resolve-project.sh`）の入出力、代表的な検索条件（場面と作業内容の組）とその結果、既存テストの結果を記録する。[Phase 6](06-evaluation.md) の本格的な評価データ（課題 A〜F の記憶集合と採点基準）は別の PR で作る（2026-12-14 確定）。ルートに `package.json` は無く、`memory-service/`・`web/` は独立した依存関係を持つ（確認済み）。
2. **通信を分ける。** `packages/client/` に `find, read, store, me` と HTTP エラー変換を置く。fetch・時計・接続設定を注入可能にし、CLI 引数や Hook 名を参照させない。[検証モデル](../../../../memory-service/src/core/validate.ts) と契約テストで合わせる。サーバーの DB コードは配布しない。場面・分類・上限は [constants.ts](../../../../memory-service/src/core/constants.ts) を正とし、クライアントの定義・JSON Schema との食い違いをテストで検出する。
3. **操作を実装する。** `packages/runtime/` に IF-01 の `execute` とマスク・スコープ確認を置く。単発の `find/read/save` だけを許す。`save` の `category`・`tags` は必須で、Runtime は検証だけをする（分類の推定はしない。[IF-01](interfaces/operations.md#入力の境界)）。`report` とターン付き要求は `UNSUPPORTED`。Phase 3 で同じ関数に状態管理を足す。
4. **CLI を接続する。** `packages/cli/` が標準入力・出力と終了値を変換する。`bin/isac` の help と分岐に `memory --json` を追加し、この分岐でだけ新ランタイムを探す。既存の `install/update/init/status`、Hook、スキル、REST、DB は変更しない。
5. **配布を確認する。** 開発用に `packages/` 配下だけで依存とロックファイルを管理し、`npm ci` → `npm run build` → `npm test` がそこで完結する構成を提案（2026-12-14 確定。この構成で実装し、esbuild で `packages/dist/cli.mjs` 1 本にまとめる。`tests/test_cli.sh` のテスト23が流す）。新機能はホストの Node 24 以上で `packages/dist/cli.mjs` を起動する（CI の 24 と手元の 26 で確かめる。2026-12-14 確定）。フィルターは ISAC のソースを起点に絶対パスで解決する。カレントディレクトリに依存させない。

初期の配布は利用者が ISAC のソースで上記ビルドを一度行う方式。コマンドから npm を自動実行しない。生成物にソース・ロックファイルのハッシュを含め、更新後に不一致なら再ビルド方法を案内する。Node 未導入・未ビルドでも既存の Claude 開発が動くことを試す。正式配布のバンドル方法はその結果で判断する。

## 受け入れ試験

| 入力・操作 | 期待する観測結果 |
|---|---|
| テスト用プロジェクトに `save-new` 相当の固有の本文を保存し、同じ場面で find → read | 保存結果と検索結果の ID が同じ。read の本文・revision が一致。`usage/report` は 0 回 |
| 設定ファイルと環境変数に別々のテスト URL、サブディレクトリで実行 | 環境変数側のスタブだけに要求。親のプロジェクト ID を一度だけエンコード |
| [操作例](examples/operations.json) の Phase 1 部分と `query` 20,000/20,001、見出し 80/81 文字 | 文字数の境界・終了値・JSON が一致。不正入力とフィルター異常では送信なし |
| 保存の応答だけを落とす、403、旧サーバーで find が 404 | 保存呼び出しは 1 回。結果不明と権限・未提供経路を区別する。別 URL に送らない |
| read でスタブが 404、read でスタブが別プロジェクトの記憶を 200 で返す | 前者は `NOT_FOUND`、後者はクライアント側のスコープ判定で `DENIED`。どちらも本文を出さない |
| save で `category`・`tags` の欠落、一覧外の分類、空白だけのタグ、空白除去後に重なるタグ、正規化後 51 文字のタグ | `INVALID_INPUT`（終了 2）。サービスへの送信 0 回 |
| constants.ts の場面・分類・上限を 1 つ変える | 定義の一致を見るテストが落ちる |
| Node 24 と 26 | 同じテストが通る。Node 23 以下では `CONFIG` |
| Node なし、PATH のリンク経由、既存コマンド | 新操作の依存不足は `CONFIG`。旧コマンドは従来どおり |

**完了**　隔離したサービスで往復試験が通り、[既存 CLI テスト](../../../../tests/test_cli.sh) が通る。新しいビルド方法とコマンドを README・CLAUDE.md に記載する（2026-12-14 記載済み）。**戻すとき**は新分岐を使わない。既存データを削除する必要はない。

# todo の持ち主を API キーのユーザーで決める（短い設計）

2026-12-10

## なぜ

- todo の一覧は `metadata.owner`（追加した環境の `git config user.email`）だけで絞る。git のアドレスは PC やリポジトリごとに変わりうるので、
  同じ人が同じ API キーで追加した todo でも、一覧に出ないことがある（実例: `3c941c42`。`owner` は会社のアドレス、`created_by` は本人）。
- 完了・編集の権限は、すでに `created_by`（API キーのユーザー）で見ている。一覧だけがずれている。

## ゴール・ゴールでないこと・やってはいけないこと

- ゴール: API キーで個人を特定できるなら、どの環境で追加した自分の todo も一覧と注入に出る。既存の todo も、作り直さずに出る。
- ゴールでないこと:
  - 記憶の閲覧権限の変更。プロジェクトの記憶（他人の todo を含む）は、今までどおりメンバーなら検索や ID で読める。
  - 既存の todo の `owner` の書き換え。
- やってはいけないこと: 認証なし（ローカル）の動きを変えること。

## 作り方の候補

| | A: サーバーで決める（人が選んだ） | B: スキルとフックで決める |
|---|---|---|
| 仕組み | 呼ぶ側は今までどおり git のアドレスを送り、サーバーが使うかどうかを決める | 呼ぶ側が認証の有無を調べ、認証ありなら `owner` を送らない |
| 良い点 | 判定が 1 か所。スキルを更新していない PC でも直る | 送った `owner` がそのまま効く |
| 欠点 | 認証ありでは、`owner` に他人を指定しても自分の todo が返る（今のスキルに、その使い方は無い） | 同じ判定が 3 か所に要り、サーバーの変更も要る |

## 決めたこと（人）

| 呼び方 | 「自分の todo」 |
|---|---|
| 個人の API キーあり | `created_by` か `metadata.owner` が API キーのユーザーのもの。送られた `owner` は使わない |
| 認証なし・キーなし（`anonymous`） | `metadata.owner` が、送られた `owner`（git のアドレス）のもの（今までどおり） |
| 共有の `ADMIN_API_KEY`（`admin`） | 同上 |

新しい todo の `metadata.owner` も、個人を特定できれば、送られた値ではなく API キーのユーザーにする。

## こちらで決めたこと

- **個人を特定できるか**の判定は `core/auth.ts` の 1 か所に置く（`anonymous` と共有の管理者キー以外）。ロールが `admin` の個人のキーは「特定できる」。
  `store.ts` の `enforceTypeMetadata` が持つ同じ判定も、これに置き換える。
- **`GET /my/todos`**: `owner` は必須のまま（今の呼び出し側はみな送っており、認証なしでは要る）。応答の `owner` は、実際に絞り込みに使った値。
- **`POST /context`・`GET /context`**: `my_todos` の層を作るのは、今までどおり `owner` が送られたときだけ（層の有無でほかの層の予算が変わるため）。中身の絞り込みだけを変える。
- **`POST /store`・`/batch`**: `owner` を黙って置き換える（警告は出さない。`/isac-todo` は毎回送るので、毎回出てしまう）。
- **取り込み（`/import`・`/projects/{project_id}/import`）と `PATCH` は変えない**。
- スキル・フックのコードは変えない。`/isac-todo` の SKILL.md の「owner は後から変えられない」の節だけ、認証ありでは当てはまらないと書き直す。

## 変える所

- `memory-service/src/core/auth.ts`・`routes/projects.ts`（`getMyTodos`）・`routes/context.ts`（`my_todos`）・`routes/store.ts`（`enforceTypeMetadata`）
- 文書: `docs/MEMORY_SERVICE.md`（owner の補完・`/my/todos`・`/context` の `owner`・ユーザー ID の大文字小文字の節）、`/isac-todo` の SKILL.md、`CLAUDE.md`（技術的決定事項）

## テスト

- 認証あり: git のアドレスと `owner` が食い違う todo が出る／`owner` だけが本人の todo も出る／他人の todo は、`owner` に他人を指定しても出ない／
  別プロジェクト・完了済み・廃止済みは今までどおり除く／保存で `owner` が置き換わる／ロールが `admin` の個人キーでも自分の todo だけ
- 認証なし・共有の管理者キー: 送られた `owner` で絞る・保存で `owner` をそのまま残す（今までどおり）
- `/context` の `my_todos` も、認証あり・なしの両方
- 変異の確認: `created_by` の条件を外す、`owner` の条件を外す、共有の管理者キーを個人扱いにする、など

## 反映

本番（Cloudflare）のデプロイの後に効く。データの移行はしない。

ただし、**`created_by` も `owner` も API キーのユーザーでない todo は、出なくなる**（手元から移した `anonymous` の todo や、共有の管理者キーで
保存した todo で、`owner` が API キーのユーザーと違う git のアドレスのもの。今までは、その git のアドレスの環境でだけ出ていた）。
検索や ID では読めるので、要るものは自分のキーで `/isac-todo add` し直し、古い方を管理者が完了にする。

# ISAC Memory Service 詳細ドキュメント

> このドキュメントは10人の専門家による議論を経て作成されました。
> 最終更新: 2026-12-10 | バージョン: 3.0.0

---

## 目次

1. [概要](#概要)
2. [アーキテクチャ](#アーキテクチャ)
3. [データモデル](#データモデル)
4. [メモリタイプの決定方法](#メモリタイプの決定方法)
5. [スコープと階層構造](#スコープと階層構造)
6. [ユースケース](#ユースケース)
7. [API リファレンス](#api-リファレンス)
8. [デプロイメント](#デプロイメント)
9. [セキュリティ](#セキュリティ)
10. [運用ガイド](#運用ガイド)
11. [トラブルシューティング](#トラブルシューティング)
12. [FAQ](#faq)

---

## 概要

### Memory Serviceとは？

Memory Serviceは、ISACシステムの中核を担う**長期記憶管理サービス**です。AIエージェント（Claude Code CLI）が過去の決定事項、作業履歴、組織のナレッジを記憶・検索できるようにします。

```
┌─────────────────────────────────────────────────────────────┐
│                     Claude Code CLI                          │
│  「前回どんな決定をしたっけ？」                              │
│  「このプロジェクトの技術スタックは？」                      │
└───────────────────────────┬─────────────────────────────────┘
                            │
                            ▼
┌─────────────────────────────────────────────────────────────┐
│                    Memory Service                            │
│  ┌─────────┐  ┌─────────┐  ┌─────────┐                     │
│  │ 決定事項 │  │作業履歴 │  │ナレッジ │  ← 3種類の記憶     │
│  └─────────┘  └─────────┘  └─────────┘                     │
│                                                              │
│  ┌─────────┐  ┌─────────┐  ┌─────────┐                     │
│  │ Global  │  │  Team   │  │ Project │  ← 3つのスコープ    │
│  └─────────┘  └─────────┘  └─────────┘                     │
└─────────────────────────────────────────────────────────────┘
```

### なぜ必要か？

**田中（プロダクトマネージャー）の視点**:
> 「開発が進むにつれ、『なぜこの設計にしたのか』『前回何を決めたか』が分からなくなる。
> Memory Serviceがあれば、AIが過去の文脈を理解した上で提案してくれる」

**山田（シニアエンジニア）の視点**:
> 「新メンバーが入ってきたとき、プロジェクトの経緯を説明するのが大変。
> Memory Serviceに蓄積された決定事項を見れば、キャッチアップが格段に速くなる」

### 主な特徴

| 特徴 | 説明 |
|------|------|
| **階層化された記憶** | Global → Team → Project の3階層で情報を整理 |
| **自動TTL管理** | 記憶の種類に応じて自動的に有効期限を設定 |
| **トークン予算管理** | LLMのコンテキスト制限を考慮した記憶の取捨選択 |
| **マルチテナント対応** | 複数チーム・プロジェクトを1つのサービスで管理 |
| **認証・認可** | APIキーベースの認証とロールベースのアクセス制御 |
| **監査ログ** | 誰がいつ何を記録したかを追跡可能 |

---

## アーキテクチャ

### システム構成図

```
┌─────────────────────────────────────────────────────────────────────┐
│                           ユーザー環境                               │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐                 │
│  │ プロジェクトA │  │ プロジェクトB │  │ プロジェクトC │                 │
│  │  .isac.yaml │  │  .isac.yaml │  │  .isac.yaml │                 │
│  └──────┬──────┘  └──────┬──────┘  └──────┬──────┘                 │
│         │                │                │                        │
│         ▼                ▼                ▼                        │
│  ┌─────────────────────────────────────────────────────────┐      │
│  │                   Claude Code CLI                        │      │
│  │  ┌─────────────────────────────────────────────────┐    │      │
│  │  │ Hooks                                            │    │      │
│  │  │  • on-prompt.sh   → 発言の印を出す（要約の注入では取得）│    │      │
│  │  │  • on-auto-summary.sh → 自動要約（裏で要約・保存）│    │      │
│  │  │  • post-edit.sh   → 作業履歴保存                │    │      │
│  │  │  • memory-report-send.sh → 記憶の使われ方を送る │    │      │
│  │  └─────────────────────────────────────────────────┘    │      │
│  └───────────────────────────┬─────────────────────────────┘      │
│                              │ HTTP REST API                       │
└──────────────────────────────┼─────────────────────────────────────┘
                               │
                               ▼
┌─────────────────────────────────────────────────────────────────────┐
│                    Docker Container                                  │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │                   Memory Service                             │   │
│  │                   (Hono + Node.js)                           │   │
│  │                                                              │   │
│  │  ┌────────────┐  ┌────────────┐  ┌────────────┐            │   │
│  │  │ Store API  │  │ Search API │  │ Context API│            │   │
│  │  └────────────┘  └────────────┘  └────────────┘            │   │
│  │                         │                                    │   │
│  │                         ▼                                    │   │
│  │  ┌──────────────────────────────────────────────────┐      │   │
│  │  │              SQLite Database                      │      │   │
│  │  │  ┌──────────┐ ┌──────────┐ ┌──────────┐         │      │   │
│  │  │  │ memories │ │  users   │ │audit_logs│         │      │   │
│  │  │  └──────────┘ └──────────┘ └──────────┘         │      │   │
│  │  └──────────────────────────────────────────────────┘      │   │
│  └─────────────────────────────────────────────────────────────┘   │
│                              │                                      │
│                              ▼                                      │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │           Docker Volume: isac-memory-data                    │   │
│  │                    /data/memory.db                           │   │
│  └─────────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────┘
```

### 技術スタック

| レイヤー | 技術 | 選定理由 |
|---------|------|----------|
| **言語** | TypeScript（Node.js 24） | 型安全。同じソースを Docker と Cloudflare Workers の両方で動かせる |
| **フレームワーク** | Hono | Node と Workers の両方で同じコードが動く。依存が小さい |
| **HTTP サーバー** | Node 標準の `node:http` | 追加の依存が要らない（`src/entry-node.ts`） |
| **データベース** | SQLite（Node 標準の `node:sqlite`。WAL モード） | 軽量、設定不要、ACID準拠。ネイティブのビルドが要らない |
| **トークンカウント** | cl100k_base（`js-tiktoken` の表 + 自前の結合） | OpenAI互換の正確なトークン計算（Python 版だった頃の tiktoken と同じ数） |
| **コンテナ** | Docker（`node:24-bookworm-slim`） | 環境の一貫性、デプロイの容易さ |

> v3.0.0（2026-12）で、Python（FastAPI + Uvicorn + tiktoken）から TypeScript に書き直した。HTTP API（エンドポイント・リクエスト・レスポンスの形）は
> 変えていない。既存の `memory.db` はそのまま開ける（「[デプロイメント](#デプロイメント)」の「起動時のマイグレーション」）。
> 挙動が変わった所は「[v3.0.0 で変わった挙動](#v300-で変わった挙動)」、設計と経緯は [DESIGN_memory_service_ts.md](DESIGN_memory_service_ts.md)。
> FastAPI が自動で出していた `/docs`（Swagger UI）・`/redoc`・`/openapi.json` は無くなった（API の説明はこのドキュメント）。

**ソースの構成**（`memory-service/`。詳しくは [memory-service/README.md](../memory-service/README.md) の「ソースの構成と開発」）:

| 場所 | 中身 |
|------|------|
| `src/app.ts` | アプリ本体（全エンドポイントの登録、`/health`） |
| `src/routes/` | エンドポイントごとの処理 |
| `src/core/` | 実行環境に依らない処理（検索の照合 `text_match.ts`、トークン数 `tokens.ts`、入力の検証 `validate.ts`、認証・権限 `auth.ts`、定数 `constants.ts` ほか） |
| `src/db/` | DB の差し込み口（`sqlite.ts` = Node の `node:sqlite`、`d1.ts` = Cloudflare D1）と、起動時のマイグレーション（`migrate.ts`） |
| `src/entry-node.ts` / `src/entry-worker.ts` | Docker 版・Cloudflare Workers 版の入口 |
| `migrations/*.sql` | スキーマ（起動時に番号順に当てる） |

同じソースを Cloudflare Workers + D1 でも動かせる（`src/entry-worker.ts`・`wrangler.toml`）。手順は [TEAM_SHARING.md](TEAM_SHARING.md)「6. Cloudflare で動かす」。

**佐藤（DevOpsエンジニア）のコメント**:
> 「SQLiteを選んだのは意図的。PostgreSQLやRedisは運用コストが高い。
> ISACの規模（チーム〜数十人）ならSQLiteで十分。必要になったら移行すればいい」

### なぜ MCP ではなく REST API か？

Claude Code は Plugin システムで MCP サーバーをバンドル配布できます。Memory Service も MCP サーバー化すれば Plugin に統合できるように見えますが、**意図的に REST API（HTTP）を維持**しています。

| アクセス元 | MCP ツール | curl（REST API） |
|-----------|-----------|-----------------|
| メイン会話 | OK | OK |
| フォアグラウンド サブエージェント | OK | OK |
| **バックグラウンド サブエージェント** | **使用不可** | OK |
| **Hooks（シェルスクリプト）** | **使用不可** | OK |
| 外部スクリプト / CLI | 使用不可 | OK |

**根拠**:

1. **バックグラウンドサブエージェントの制約**: Claude Code 公式ドキュメントに「MCP tools are not available in background subagents」と明記されている。決定した当時、ISAC の `/isac-autopilot` はサブエージェントで Phase 0〜4 を実行していたため、MCP 化すると記憶にアクセスできなくなった（`/isac-autopilot` は 2026-12-05 に廃止。今は Superpowers の subagent-driven-development などがサブエージェントで作業を進めるので、同じ理由が当てはまる）
2. **Hooks からのアクセス**: `on-prompt.sh`、`post-edit.sh` 等の Hooks はシェルスクリプトで実行される。MCP は LLM のツールコール経由でのみ利用可能なため、Hooks から直接呼べない
3. **プログラマティックアクセス**: REST API なら `curl` 一つであらゆるコンテキストからアクセスできる。MCP は「LLM がツールとして呼ぶ」ユースケース向けであり、プログラマティックアクセスには不向き
4. **クラウド移行時の互換性**: 将来クラウド DB に移行する際も、REST API インターフェースを維持すれば既存の Hooks・Skills・CLI はすべてそのまま動作する

**Plugin との関係**: Skills / Hooks / 外部 MCP（Notion, Context7）は Plugin 化の対象だが、Memory Service は REST API サーバーとして独立運用する（ハイブリッド構成）。

> 決定日: 2026-02-12 | Memory Service 決定 ID: 20faa1c6

### データフロー

```
1. ユーザーがプロンプト入力
       │
       ▼
2. on-prompt.sh が発火
       │
       ├──→ resolve-project.sh でプロジェクトID取得
       │
       ▼
3. 注入の形（context_mode）で分かれる
       │
       ├─ index（既定。プロジェクトが索引の用意をしているとき）:
       │    on-prompt.sh は発言の印と find の呼び方だけを出す（記憶は出さない）。
       │    Claude が作業を 1〜2 行にまとめ、通りそうな場面を選んで isac-memory-report find を呼ぶ
       │    → POST /context/{project_id}/find が、場面に合う記憶の見出しと ID を返す
       │    → Claude が要る記憶の全文を GET /memory/{id}?turn=<印> で読み、isac-memory-report で use・skip・unread を報告する
       │
       └─ summary（設定した・索引の用意が無いとき）:
            Memory Service の /context API をコール（POST。プロンプト全文・セッションID・git の user.email と、
            このセッションで注入済みの記憶の ID（exclude_ids）を渡す）
            │   どの層も、クエリに一致した記憶だけを取る（一致が無い層は空。弱い一致はしきい値で落とす）
            ├──→ Global Knowledge を取得（15%）
            ├──→ Team Knowledge を取得（15%）
            ├──→ Project Decisions を取得（30%）
            ├──→ Recent Work を取得（30%。owner を渡さないときは 40%）
            └──→ 自分の未完了の todo のうち関係するものを取得（10%）
            │
            トークン予算内で記憶を選択（exclude_ids の記憶は外し、空いた予算は次の記憶に回す。
            入りきらない記憶は、書き手の要約に置き換えるか先頭から切り詰める）。
            コンテキストとして Claude Code CLI に注入し、注入した記憶の ID を手元のファイルに足す
       │
       ▼
4. AIが過去の文脈を理解した上で回答
       │
       ▼
5. ファイル編集があれば post-edit.sh が発火
       │
       ▼
6. Memory Service の /store API で作業履歴を保存
       │
       ▼
7. 場面で引いた発言（index）では、返答の後に memory-report-send.sh が裏で、選んだ場面と合った記憶・読んだ記憶を /usage/report に送る
   （「記憶の使われ方の記録と集計」）。summary の発言は送らない
```

index では、自分の未完了の todo のうち関係するものだけは、`on-prompt.sh` が `/context` から取って全文で出す（`record_access: false`）。

**同じセッションで注入した記憶は、繰り返さない**（summary と、index の todo）: `on-prompt.sh` は、注入した記憶の ID（5 つの層の `id`）を、
セッションごとの手元のファイル `~/.isac/state/context-injected/<session_id>`（1 行に 1 つ。`.claude/hooks/_injected.sh`）に足し、
次のプロンプトでは、その ID を `/context` の `exclude_ids` に渡す（新しい 500 件まで。Memory Service にはプロンプトごとに書かない）。

- セッション ID が無い入力と、英数字・`_`・`-` だけの 1〜128 文字以外のセッション ID（`/` や `..`・空白を含むなど）は覚えない（ファイルを作らず、毎回注入する）。
  ファイルが読めない・壊れている（ID の形に合わない行は捨てる）ときは、覚えていないものとして続ける。古いサーバーが `exclude_ids` を無視しても、注入は止まらない。POST が失敗して GET に戻るときも、`exclude_ids` をカンマ区切りで送る
- 一部だけ見せた記憶には ID を添える: フックが見せるのは、要約（無ければ本文の先頭 100 文字。「最近の関連作業」は 80 文字）だけ。
  見せた文が本文の全部でない記憶（前後の空白の違いは見ない）と、`/context` が本文を短くした記憶（`abridged`）には `(id: …)` を添え（ID の無い記憶には添えず、読み方の行も出さない）、全文の読み方（`isac-curl "<MEMORY_URL>/memory/{id}"`）を 1 行添える。
  同じセッションでは二度と注入しないので、後で続きが要っても全文を読めるようにするため。全文を見せた記憶には添えない
- 覚え書きの数え直し: `on-session-start.sh`（SessionStart）が、入力の `source` が `compact`（圧縮の後）・`clear`・`startup` のときに、そのセッションのファイルを消す。
  `resume`（会話を開き直したとき。前の注入は会話に残っている）と、`source` の無い入力では消さない。また、セッション開始のたびに、
  最後に書き換えてから 7 日を超えたファイル（`find -mtime +7`。日数は切り捨てて数えるので、実際には 8 日以上たったもの）を消す
- index では、`isac-memory-report find` が、見出しを出した記憶の ID をセッションごとの手元のファイル `~/.isac/state/memory-seen/<session_id>` に足し、同じ会話の次の `find` では見出しを出さない（「ほか N 件は、この会話で前に出した」と件数だけ出す）。
  全文を読んだ記憶（報告の `use`・`skip`）は、報告が確定したときに `context-injected` にも足す。`on-session-start.sh` が、`context-injected` と同じ条件（`compact`・`clear`・`startup`）で消し、7 日を超えたものも消す
- 設計は [superpowers/specs/2026-12-05-context-precision-design.md](superpowers/specs/2026-12-05-context-precision-design.md)

---

## データモデル

### データベーススキーマ

スキーマの元は `memory-service/migrations/*.sql`（`0001_initial.sql`・`0002_derived_columns.sql`・`0003_headline.sql`・`0004_usage.sql`・`0005_scenes.sql`・`0006_usage_scenes.sql`）。Docker 版は起動時に、まだ当てていない
ファイルを番号順に当て、当てたファイルの名前を `schema_migrations` 表に記録する。下は主な表の抜粋（説明のコメントつき）。

```sql
-- メインテーブル: 記憶
CREATE TABLE memories (
    id TEXT PRIMARY KEY,              -- ユニークID（8文字）
    scope TEXT NOT NULL,              -- 'global' | 'team' | 'project'
    scope_id TEXT,                    -- チームID または プロジェクトID
    type TEXT NOT NULL,               -- 'decision' | 'work' | 'knowledge' | 'todo'
    content TEXT NOT NULL,            -- 記憶の本文
    summary TEXT,                     -- 要約（100文字以内）
    headline TEXT,                    -- 見出し（何についての記憶か・いつ要るか。80 文字以内の 1 行。0003_headline.sql。無ければ NULL）
    scenes TEXT,                      -- 要る場面（JSON の配列。0005_scenes.sql。無ければ NULL）
    importance REAL DEFAULT 0.5,      -- 重要度（0.0〜1.0）
    metadata TEXT,                    -- JSON形式のメタデータ
    category TEXT,                    -- カテゴリ（v2.1.0〜）
    tags TEXT,                        -- JSON配列形式のタグ（v2.1.0〜）
    created_by TEXT,                  -- 作成者のユーザーID
    created_at TEXT NOT NULL,         -- 作成日時（ISO 8601）
    expires_at TEXT,                  -- 有効期限
    access_count INTEGER DEFAULT 0,   -- アクセス回数
    last_accessed_at TEXT,            -- 最終アクセス日時
    deprecated BOOLEAN DEFAULT FALSE, -- 廃止フラグ（v2.1.0〜）
    superseded_by TEXT,               -- 後継の記憶ID（v2.1.0〜）
    source TEXT,                      -- 何が書いたか（hook:post-edit / auto-summary など）
    session_id TEXT,                  -- 書いた Claude Code のセッション
    source_ref TEXT,                  -- 根拠の場所（会話の記録の位置、PR など）
    provisional INTEGER DEFAULT 0,    -- 暫定なら 1（/context に既定で入らない）
    revision INTEGER DEFAULT 1,       -- 版の番号（上書きのたびに 1 増える）
    memory_key TEXT,                  -- 呼び出し側が決める識別子（key での保存に使う）
    summary_source TEXT,              -- 要約を書き手が書いたか（writer）、1行目から機械的に作ったか（auto）
    review_flag TEXT,                 -- 'needs_review' なら要確認
    review_reason TEXT,               -- 要確認の理由
    review_flagged_at TEXT,           -- 印を付けた時刻
    review_checked_at TEXT,           -- 人が確認して印を外した時刻（そこから1年は経過年数による印を付けない）
    -- 検索用の列（v3.0.0〜。0002_derived_columns.sql）。本文・タグを書くときに必ず一緒に書く
    tokens INTEGER,                   -- 本文のトークン数（読むたびに数え直さない）
    content_norm TEXT,                -- 照合用に正規化した本文（NFKC + 小文字）
    tags_norm TEXT                    -- 照合用に正規化したタグ（空白でつないだもの）
);

-- 記憶へのフィードバック
CREATE TABLE memory_feedback (
    id TEXT PRIMARY KEY, memory_id TEXT NOT NULL,
    verdict TEXT NOT NULL,            -- stale / wrong / useful
    reason TEXT, session_id TEXT, actor TEXT, created_by TEXT, created_at TEXT NOT NULL
);
CREATE INDEX idx_feedback_memory ON memory_feedback(memory_id);

-- 版の履歴: 上書き（PATCH）の前の版
CREATE TABLE memory_revisions (
    memory_id TEXT NOT NULL,
    revision INTEGER NOT NULL,        -- その版の番号
    content TEXT NOT NULL,
    summary TEXT, category TEXT, tags TEXT, importance REAL, metadata TEXT,
    expires_at TEXT, provisional INTEGER, source_ref TEXT,
    headline TEXT,                    -- その版の見出し（0003_headline.sql）
    scenes TEXT,                      -- その版の要る場面（0005_scenes.sql）
    changed_by TEXT,                  -- その版を置き換えた人
    changed_at TEXT NOT NULL,         -- 置き換えた時刻
    PRIMARY KEY (memory_id, revision)
);

-- インデックス
CREATE INDEX idx_memories_scope ON memories(scope, scope_id);
CREATE INDEX idx_memories_type ON memories(type);
CREATE INDEX idx_memories_created ON memories(created_at);
CREATE INDEX idx_memories_importance ON memories(importance);
CREATE INDEX idx_memories_category ON memories(category);
CREATE INDEX idx_memories_deprecated ON memories(deprecated);
CREATE INDEX idx_memories_session ON memories(session_id);
CREATE INDEX idx_memories_source ON memories(source);
CREATE INDEX idx_memories_review_flag ON memories(review_flag);
-- key は同じスコープの有効な記憶の間で一意（廃止済みは対象外）
CREATE UNIQUE INDEX idx_memories_key ON memories(scope, IFNULL(scope_id, ''), memory_key)
    WHERE memory_key IS NOT NULL AND (deprecated IS NULL OR deprecated = FALSE);
-- 検索用の列がまだ埋まっていない記憶を数えるための索引（/health の underived_memories）
CREATE INDEX idx_memories_underived ON memories(id) WHERE content_norm IS NULL;
```

ほかの表: `teams`・`users`・`project_members`（認証と権限）、`audit_logs`（監査ログ）、`auto_change_audits`（自動の変更の抜き取り監査の結果）、
`schema_migrations`（当てたマイグレーションの記録）、`service_state`（プロセスをまたいで持つ小さな状態。「要確認」の印付けを最後に行った時刻）、
`_guard`（同時の書き込みを見つけるための表。行は入らない）、`usage_turns`・`usage_items`・`usage_reads`・`usage_scene_counts`（記憶の使われ方。`0004_usage.sql`・`0006_usage_scenes.sql`。
「[記憶の使われ方の記録と集計](#記憶の使われ方の記録と集計usage)」）。

### 記憶のライフサイクル

```
┌─────────┐     ┌─────────┐     ┌─────────┐     ┌─────────┐
│ 作成    │ ──▶ │ 活性    │ ──▶ │ 非活性  │ ──▶ │ 期限切れ │
│         │     │         │     │         │     │ (削除)  │
└─────────┘     └─────────┘     └─────────┘     └─────────┘
    │               │               │
    │               │               │
    ▼               ▼               ▼
 TTL設定        アクセス時に     長期間未アクセス
 重要度設定     access_count++   で優先度低下
```

### TTL（Time To Live）設定

| タイプ | デフォルトTTL | 理由 |
|--------|-------------|------|
| decision | 期限なし（保存から1年で「要確認」の印） | 設計判断は消さずに残す。古くなっていないかは、印が付いた記憶を使うときに人が確かめる |
| knowledge | 期限なし（保存から1年で「要確認」の印） | 組織ナレッジは蓄積が重要。消さずに、確認の対象にする |
| work | 30日 | 作業履歴は短期的な参照が中心 |
| todo | 未完了の間は期限なし／完了（`status: done`）にしてから30日 | 未完了のタスクが期限切れで黙って消えないように。完了にすると期限が付き、未完了に戻すと外れる |

> 以前は todo にも保存から30日の期限が付き、未完了のまま期限が過ぎた todo が `/my/todos` から黙って消えていた。
> Python 版だった頃に作った DB を初めて開くときのデータの修正（`memory-service/src/db/migrate.ts`。1回だけ）で、未完了の todo の期限を外して一覧に戻す
> （決定・知見の期限も同じ所で外す）。

**鈴木（セキュリティエンジニア）のコメント**:
> 「TTLはデータ肥大化を防ぐだけでなく、古い情報による誤判断を防ぐ役割もある。
> 特にworkタイプは30日で十分。本当に重要ならdecisionに昇格させるべき」

---

## メモリタイプの決定方法

### 4つのタイプ

Memory Serviceは記憶を**4つのタイプ**に分類します。適切なタイプを選ぶことで、検索精度と保持期間が最適化されます。

```
┌─────────────────────────────────────────────────────────────────┐
│                     メモリタイプの選択フロー                      │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
                    ┌─────────────────┐
                    │  この情報は...   │
                    └────────┬────────┘
                             │
          ┌──────────────────┼──────────────────┐
          │                  │                  │
          ▼                  ▼                  ▼
    ┌───────────┐     ┌───────────┐     ┌───────────┐
    │ 重要な判断 │     │ 作業の記録 │     │ 一般的な  │
    │ や決定か？ │     │ か？       │     │ 知識か？  │
    └─────┬─────┘     └─────┬─────┘     └─────┬─────┘
          │                  │                  │
          ▼                  ▼                  ▼
    ╔═══════════╗     ╔═══════════╗     ╔═══════════╗
    ║ DECISION  ║     ║   WORK    ║     ║ KNOWLEDGE ║
    ║ 重要度高め ║     ║ 重要度低め ║     ║ 重要度中  ║
    ║ 期限なし  ║     ║ TTL: 30日 ║     ║ 期限なし  ║
    ╚═══════════╝     ╚═══════════╝     ╚═══════════╝
```

### タイプ別詳細

#### 1. DECISION（決定事項）

**定義**: プロジェクトや組織の方向性を決める重要な判断

**使用する場面**:
- 技術スタックの選定（「認証にはJWTを採用する」）
- アーキテクチャの決定（「マイクロサービスではなくモノリスで進める」）
- 設計方針の確定（「DBはPostgreSQLを使用する」）
- ルールの制定（「コードレビューは2人以上の承認が必要」）

**推奨重要度**: 0.7〜1.0

**伊藤（テックリード）のコメント**:
> 「DECISIONは『なぜその選択をしたか』の理由も含めて記録すること。
> 後で『なんでこうなってるの？』と聞かれたとき、AIが答えられるようになる」

**例**:
```json
{
  "content": "テストフレームワークにはpytestを採用する。理由: Pythonのデファクトスタンダードで、fixtureが強力。unittestより記述が簡潔。",
  "headline": "テストフレームワークの選定。テストを書く・道具を足すときに要る",
  "type": "decision",
  "importance": 0.8,
  "category": "test",
  "tags": ["pytest", "test-framework"],
  "metadata": {
    "alternatives_considered": ["unittest", "nose2"],
    "decided_by": "tech-lead"
  }
}
```

#### 2. WORK（作業履歴）

**定義**: 日々の開発作業の記録

**使用する場面**:
- ファイルの作成・編集（「src/auth.py を作成した」）
- バグ修正（「ログインエラーを修正した」）
- リファクタリング（「認証ロジックを別モジュールに分離した」）
- 調査作業（「パフォーマンス問題を調査した」）

**推奨重要度**: 0.3〜0.6

**渡辺（バックエンドエンジニア）のコメント**:
> 「WORKは自動記録されることが多い（post-edit.shで）。
> 手動で記録する場合は、何を変更したかではなく、なぜ変更したかを書くと価値が高まる」

**例**:
```json
{
  "content": "src/api/auth.py を編集: JWTトークンの有効期限を1時間から24時間に変更。ユーザーからのセッション切れ報告が多かったため。",
  "headline": "JWT の有効期限を変えた作業と理由。セッション切れの問い合わせを調べるときに要る",
  "type": "work",
  "importance": 0.4,
  "category": "security",
  "tags": ["jwt", "session-expiry"],
  "metadata": {
    "file": "src/api/auth.py",
    "action": "edit",
    "related_issue": "#123"
  }
}
```

#### 3. KNOWLEDGE（ナレッジ）

**定義**: プロジェクトや組織で共有すべき一般的な知識

**使用する場面**:
- 技術的なTips（「このライブラリはv2.0以上が必要」）
- 環境情報（「本番環境のDBはAWSのRDSを使用」）
- ベストプラクティス（「エラーハンドリングはこのパターンで統一」）
- 注意事項（「このAPIは1分間に100リクエストまで」）

**推奨重要度**: 0.5〜0.8

**例**:
```json
{
  "content": "組織全体でPython 3.11以上を使用する。3.10以下はセキュリティサポートが終了するため。",
  "headline": "組織で使う Python の版の決まり。環境を作る・依存を足すときに要る",
  "type": "knowledge",
  "scope": "global",
  "importance": 0.9,
  "category": "process",
  "tags": ["python-version"]
}
```

#### 4. TODO（個人タスク）

**定義**: 個人の「後でやる」タスクを記録し、翌日に続きから作業するための機能

**使用する場面**:
- 「後でやる」タスク（「Skillsのテスト追加」）
- 未完了の作業（「isac doctorコマンド実装」）
- 個人的なメモ（「このバグを調査する」）

**推奨重要度**: 0.5（デフォルト）

**注意**: チーム共有すべきタスクにはGitHub Issuesを、技術的課題には`/isac-decide`を使用すること。

**例**:
```json
{
  "content": "Skillsのテスト追加",
  "type": "todo",
  "scope": "project",
  "scope_id": "my-project",
  "importance": 0.5,
  "category": "test",
  "tags": ["skills"],
  "metadata": {
    "owner": "user@example.com",
    "status": "pending"
  }
}
```

**関連スキル**:
- `/isac-todo`: タスク管理（add/list/done/clear）
- `/isac-later`: タスク素早く追加（`/isac-todo add` のエイリアス）

### type別メタデータスキーマ

`metadata` フィールドは自由形式の dict だが、一部の type では Memory Service が
保存時に **自動補完・検証** を行う。実装は `memory-service/src/routes/store.ts` の `enforceTypeMetadata`（保存時の補完と検証）と、
`src/routes/update.ts` の `TYPE_METADATA_ENUM`・`PATCH_METADATA_KEYS`（PATCH での検証と、更新できるキー）で、これが単一の真実
（ドキュメントと実装の二重管理を避けるため、変更時は両方更新すること）。

| type | キー | 必須 | 既定値 | 取りうる値 | 補完・検証の挙動 |
|------|------|------|--------|-----------|----------------|
| todo | `owner` | ✓ | （自動補完） | 文字列（メール等） | 個人の API キーなら、送られた値に関係なく**キーのユーザーの ID にする**（警告は出さない。2026-12-10）。キーなし・共有の `ADMIN_API_KEY` なら送られた値のまま。未指定なら **400で弾かず**レスポンスの `warnings` に追記して保存する（後方互換維持） |
| todo | `status` | ✓ | `pending` | `pending` / `done` | 未指定時は `pending` を補完。`pending`/`done` 以外は **422エラー** |

**設計方針**:
- **owner は必須化（400）しない**。owner の無い todo（キーなし・共有の管理者キーで保存したもの）は `/my/todos` の owner フィルタに現れないだけで、データ自体は有効。安全側に倒し、警告で気付けるようにする。
- owner を確実に設定したい場合は **生API直叩きではなく `/isac-todo`（`isac-todo add`）スキルを使う**こと。スキルが `git config user.email` を owner として送る（個人の API キーなら、サーバーがキーのユーザーに置き換える）。
- enum 違反（status の不正値など）は明確な誤りなので 422 で弾く。

**`warnings` フィールド**（`POST /store` のレスポンス）:

```json
{
  "id": "abc123",
  "message": "Memory stored (project/todo)",
  "warnings": [
    "type=todo に metadata.owner が未指定です。owner の無い todo は /my/todos の owner フィルタに現れません。isac-todo スキル経由での登録、または metadata.owner の明示指定を推奨します。"
  ]
}
```

`warnings` には、分類（`category`・`tags`）を指定しなかったときの警告も入る（全タイプ。下の「[カテゴリとタグ](#カテゴリとタグv210)」の「分類を指定しなかったときの警告」）。

### 制御文字のサニタイズ

`POST /store` は保存前に、`content` / `summary` / `metadata` の文字列値から
**制御文字（タブ・改行・復帰を除く U+0000–U+001F と DEL U+007F）を除去** する。
ANSI エスケープシーケンスや CLI のページトークン等が保存され、後段の JSON 処理を
壊すのを防ぐための堅牢化措置（`memory-service/src/core/classify.ts` の `sanitizeControlChars` / `sanitizeMetadata`）。
`PATCH /memory/{id}` は除去しない（`/store` と `/batch` の保存だけ）。

**NUL 文字（U+0000）だけは、すべての書き込みで、どの項目からも除く**（`PATCH`・`/import`・管理の API も。JSON の本文を読む所で、
文字列の値とキーから除く。`core/classify.ts` の `stripNul`）。NUL を含む文字列が列に入ると、Cloudflare D1 の書き出し
（`wrangler d1 export`）がその文字で文を切り、書き出したファイルを戻せなくなるため（✅ `--local` で確認、2026-12-04。
NUL 以外の制御文字が列に入っていても戻せる）。URL の中のプロジェクト ID（`POST /projects/{project_id}/members`）に NUL があれば 422。
以前に保存された NUL を含む記憶は、そのまま読める。Docker 版から D1 に移すときは、`scripts/export-for-d1.py` が NUL を除いて書き出し、
どの行から除いたかを知らせる（`PATCH` で本文を書き直しても、書き換える前の版が `memory_revisions` に NUL つきで残る）。

### 見出し（headline）

記憶 1 件ごとの 1 行の見出し（2026-12-07。設計は [superpowers/specs/2026-12-07-memory-headline-design.md](superpowers/specs/2026-12-07-memory-headline-design.md)）。
「何についての記憶か」と「どんなときに要るか」を書き、**答え（事実・数字・手順・結論）は書かない**（答えが見出しにあると、Claude が本文を開かずに済ませてしまう）。
Claude が `isac-memory-report find` で場面から引いた記憶を、見出しと ID だけで見せるために使う（2026-12-09 に索引の注入の見出しとして既定になり、2026-12-11 から `find` が見出しを返す。`summary` の注入は見出しを使わない）。

- × 答えを書いてしまう例: 「記憶の本文は 10,000 文字までに決めた」
- ○ 何についてかを書く例: 「記憶の本文の長さの上限を決めた経緯。上限を変えるときや長い記憶を保存するときに要る」

**値の決まり**（サーバが検査する。`memory-service/src/core/memory.ts` の `normalizeHeadline`）: 制御文字と NUL を除き、前後の空白を除いた後で、
1 文字以上・80 文字（コードポイント）以内。改行（`\n`・`\r` と、行を分ける U+0085・U+2028・U+2029）を含むものは除かずに断る。合わなければ 422 で、エラーの文に書くことの案内が付く。

**必須にする所・しない所**:

| 経路 | 扱い |
|------|------|
| `POST /store`（todo 以外。`decision`・`knowledge`・`work`） | 必須。無い・空・長すぎ・改行入りは 422 |
| `POST /store`（todo） | 任意（索引に入れないため）。送られたら同じ検査をして保存する |
| `key` での上書き（upsert） | `POST /store` と同じ。上書きは見出しも送られた値で置き換える（todo を見出しなしで上書きすると、見出しは無くなる） |
| `POST /batch` の保存 | `/store` と同じ。1 件でも駄目なら全体を断る |
| `PATCH /memory/{id}` | todo 以外で**本文の値が実際に変わるときは必須**（古い本文の見出しを残さないため）。本文を変えない更新（同じ本文の再送・タグ・要約・要確認の印など）と todo では任意。送られたら検査して書く。`null`・省略は「変えない」で、見出しを消す方法は無い |
| `POST /import`・`POST /projects/{project_id}/import` | 任意（以前の書き出しには見出しが無いので、無いまま入れる）。不正な見出しは見出しだけを無しにして記憶は入れ、その ID を応答の `headline_dropped` で知らせる |

- 見出しの検査は、権限の確認より前に行う。書き込めない利用者（viewer など）が見出しなしで保存すると、403 ではなく 422 になる。
- **検索の対象にしない**: 検索用の列（`derivedColumns`）に入れないので、`/search`・`/context` の照合と順位は変わらない（入れるなら [EVAL_context.md](EVAL_context.md) で前後を測ってから）。
  `summary` は今の役目（`/context` で予算を超えた記憶の置き換え、管理画面の表示）のまま。
- **返す所**: 記憶を返すすべての所（`GET /memory/{id}`・`/search`・`/context`・`/memories`・`/my/todos`・`/export` など）と、版の履歴（`GET /memory/{id}/revisions`）で
  `headline` を返す（無ければ `null`）。
- **書き手**: スキル（`/isac-decide`・`/isac-save-memory`・`/isac-pr-review` の保存と追記）とサブエージェント（`memory-classifier`・`memory-editor`）は保存・本文の `PATCH` で見出しを送る
  （`tests/test_cli.sh` が例を検査する。todo の `/isac-todo`・`/isac-later` は対象外）。自動要約は要約役が本文と一緒に書く（[DESIGN_auto_summary.md](DESIGN_auto_summary.md) §8.15）。
  `post-edit.sh` は LLM を使わないので、ファイル名から決まった形「`「<ファイル名>」の編集の記録。このファイルの変更の経緯を追うときに要る`」を作る
  （80 文字を超えるときはファイル名の先頭を削って `…` を付ける）。管理画面（`web/`）は作成（todo 以外）と本文の編集で求める。
- Memory Service は見出しを作らない（LLM を入れない）。見出しに答えが入っていないかの機械的な検査もしない（指示と人の確認に任せる）。
- 以前に保存された記憶と、取り込みで見出しが無いまま入った記憶には見出しが無い。`scripts/backfill-headlines.py` で付ける（下の「[既存の記憶に見出しを付ける](#既存の記憶に見出しを付けるscriptsbackfill-headlinespy)」）。
- 手元の ISAC が古い（スキル・フックが見出しを送らない）まま、この版の Memory Service に保存すると 422 になる。ISAC のリポジトリで `git pull` してから `isac update` で更新する。

### 場面（scenes）

その記憶が**要る場面**（2026-12-11。設計は [superpowers/specs/2026-12-11-memory-scene-selection-design.md](superpowers/specs/2026-12-11-memory-scene-selection-design.md)）。
何についての記憶かではなく、どの場面の作業をする人が、始める前に知っておくべきかで選ぶ。注入を場面で選ぶ形にするためのもので、`/context`・`/search` の順位には使わない（`POST /context/{project_id}/find` が場面で見出しを引く。「[POST /context/{project_id}/find](#post-contextproject_idfind---場面で見出しを引く)」）。

| 値 | 場面 | 説明 |
|----|------|------|
| `design` | 設計 | 方針を決める、案を比べる、仕様を相談する、設計書や計画を書く。その話題を変える人が知るべき理由・制約・採らなかった案もここ |
| `build` | 実装 | コード・フック・スキル・文書を書く、直す |
| `test` | テスト | テストを書く・流す、効果を測る |
| `review` | PR・レビュー | コミット、PR を作る、コードレビュー、CI |
| `release` | リリース | マージ後の後片付け、デプロイ、更新の配布、データの移行 |
| `investigate` | 調査 | 原因や現状を調べる、ログ・データ・記憶を見る、集計する |
| `operate` | 起動・操作 | サーバーや画面の起動・停止、ブラウザや外部サービスの操作、環境の準備 |

- 一覧の元は `memory-service/src/core/constants.ts` の `MEMORY_SCENES`（自動要約のワーカーの `SCENES` と一致することをテストが確かめる）。検査は `normalizeScenes`。
- 1 つの記憶に複数付けられる。保存するときに上の表の順に並べ、重複を除く。記憶を返すすべての応答に `scenes`（無ければ `[]`）が入る。
- **任意**。todo 以外で場面が付かなければ、応答の `warnings` で知らせる（保存はする）。場面の無い記憶は、どの場面でも要るものとして扱う。
- `POST /store`・`/batch`: 知らない値は 422。空の配列・`null` は省略と同じ。`key` での上書きで省略すると、前の場面が残る。
- `PATCH /memory/{id}`: 送った値で置き換える。空の配列で外す。`null`・省略は変えない。知らない値は 422。
- `POST /import`・`POST /projects/{project_id}/import`: 持ち運ぶ。不正な値は場面だけを無しにして記憶は入れる。
- 場面の無い既存の記憶には、`scripts/backfill-scenes.py` で付ける（下の「[既存の記憶に場面を付ける](#既存の記憶に場面を付けるscriptsbackfill-scenespy)」）。

### 項目の長さの上限

1 つの記憶の行は、D1 の書き出し（バックアップ・移行）で SQL 文 1 つになり、D1 は 1 つの文が 99,999 バイトまで
（1 文でも超えると、書き出したファイル全体を戻せない。[TEAM_SHARING.md](TEAM_SHARING.md) 6.4）。
どの項目を上限まで使っても 1 行がこの大きさに収まるように、項目ごとに上限を決めてある（Docker 版と Cloudflare 版で同じ値。
定数は `memory-service/src/core/constants.ts`）。

| 項目 | 上限 | 数え方 | 行に占める最大（バイト） |
|------|------|--------|------|
| `content`（本文） | 10,000 文字 | コードポイント。検索用に正規化（NFKC と小文字化）した後の長さも同じ上限 | 80,000（本文と検索用の写し） |
| `summary`（要約） | 500 文字 | コードポイント | 2,000 |
| `headline`（見出し） | 80 文字（1 行。「[見出し](#見出しheadline)」） | コードポイント（前後の空白を除いた後） | 320 |
| `tags`（タグ） | 10 個、1 個 50 文字 | コードポイント。正規化した後の長さも同じ上限（「㍿」は 4 文字になる） | 約 4,100（タグと検索用の写し） |
| `metadata`（メタデータ） | 2,048 バイト | JSON にしたときの UTF-8 のバイト数（日本語は 1 文字 3 バイト） | 4,096（引用符は SQL で 2 つになる） |
| `scope_id`、`supersedes` の ID、廃止の後継の ID、利用者・チーム・プロジェクトの ID、チームの名前 | 128 文字 | コードポイント | 512 |
| `expires_at` | 64 文字 | コードポイント | 64 |
| `key` | 200 文字（以前から） | コードポイント | 800 |
| `source_ref` | 500 文字（以前から） | コードポイント | 2,000 |
| `session_id` / `source` | 128 / 64 文字（以前から） | コードポイント | 512 / 64 |
| 要確認の理由（`review_reason`） | 200 文字（以前から） | コードポイント | 800 |

- 超えると 422。`/batch` は 1 件でも超えると全体を断る。`/import` は超える項目を飛ばし、その ID を応答の `skipped_too_long` で知らせる。
- ✅ どの項目も上限まで、1 文字 4 バイトの文字で埋めた記憶の行は **95,913 バイト**で、書き出したファイルを空の D1 に戻せる
  （`--local` で確認。見出しを足す前は 95,502 バイト（2026-12-04）、足した後が 95,833 バイト（2026-12-07）、場面を足した後が 95,913 バイト（2026-12-11）。`tests/test_service_worker.sh` が毎回確かめる。
  ⚠️ `--remote` で確かめたのは見出しを足す前の記憶だけ（[TEAM_SHARING.md](TEAM_SHARING.md) 6.4）。
  上限を上げるときは、このテストが通ることを確かめる。
- 値の根拠: 手元の記憶の最大は、要約 200 文字・メタデータ 247 バイト・タグ 23 文字・`scope_id` 8 文字（2026-12-04）。
  自動要約は、要約を 200 文字・タグを 40 文字で切って送る。
- タグの長さは、実際に書くタグだけを見る（重複と空を除いた先頭の 10 個。11 個目以降は捨てるので見ない）。`tags` を省いたときに
  ファイル名から拾うタグは、50 文字を超えるものだけ捨てる（保存は断らない）。`/import` も、タグは先頭の 10 個に切って入れる。
- `PATCH /memory/{id}` は、送られて実際に使うタグ（`tags`。無ければ `add_tags`）だけ長さを見る。`remove_tags` は見ない（以前に付いた長いタグを外せるように）。
  メタデータは、マージした後が上限を超えていて、かつ更新で大きくなるときだけ断る（以前に保存された大きなメタデータの todo も完了にできるように）。
- 以前に保存された、上限を超える記憶はそのまま読める。同じ内容での作り直し（スコープの昇格・`key` での上書き・`/import`）はできないので、先に短くする。
- 監査ログの行も同じ大きさに収める: `/batch` の監査ログは、操作と置き換えた記憶の ID が多くて長いとき、複数の行に分けて書く
  （ふつうは 1 行。`GET /changes/auto` の結果は変わらない）。
- JSON の本文の入れ子がとても深いと 422（`本文の入れ子が深すぎる`）。
- ⚠️ 上限は API の入口で掛ける。データベースを直接書き換えた行や、以前に保存された行には掛からないので、D1 を書き出した後の
  行の長さの確かめ（[TEAM_SHARING.md](TEAM_SHARING.md) 6.4 のコマンド）は引き続き行う。

> **補足（クライアント側の堅牢化）**: シェルで JSON を扱う際、`echo "$VAR" | jq` は
> **zsh の `echo` がエスケープ列 `\n` を実際の改行に変換**して JSON を壊すため使用しない。
> 詳細は CLAUDE.md「シェルでの JSON 処理（堅牢化ルール）」を参照。

### タイプ選択の判断基準表

| 質問 | Yes → | No → |
|------|-------|------|
| 将来の開発方針に影響するか？ | DECISION | 次の質問へ |
| 他のメンバーが知るべき一般的な情報か？ | KNOWLEDGE | 次の質問へ |
| 個人的な「後でやる」タスクか？ | TODO | 次の質問へ |
| 特定のファイルや機能に関する作業記録か？ | WORK | KNOWLEDGE |

### 重要度（importance）の設定ガイド

```
1.0 ┬─── 絶対に忘れてはいけない（セキュリティ要件、法的要件）
    │
0.9 ┼─── 非常に重要（アーキテクチャ決定、技術選定）
    │
0.8 ┼─── 重要（主要機能の設計方針）
    │
0.7 ┼─── やや重要（実装上の決定事項）
    │
0.6 ┼─── 参考情報として有用
    │
0.5 ┼─── 標準（デフォルト値）
    │
0.4 ┼─── 補足情報
    │
0.3 ┼─── 一時的な情報
    │
0.2 ┼─── 低優先度
    │
0.1 ┴─── ほぼ参照されない
```

### カテゴリとタグ（v2.1.0〜）

記憶には**カテゴリ**と**タグ**を付けることができます。これにより検索精度が向上し、トークン使用量を削減できます。

#### カテゴリ一覧

| カテゴリ | 説明 | 自動検出の例 |
|---------|------|-------------|
| backend | サーバーサイド開発 | FastAPI, Django, `/api/`パス |
| frontend | クライアントサイド開発 | React, Vue, `.tsx`ファイル |
| infra | インフラ・DevOps | Docker, Kubernetes, CI/CD |
| security | セキュリティ | 認証, JWT, OAuth |
| database | データベース | PostgreSQL, SQL, マイグレーション |
| api | API設計 | REST, GraphQL, エンドポイント |
| ui | UI/UX | デザイン, スタイル, CSS |
| test | テスト | pytest, Jest, テストファイル |
| docs | ドキュメント | README, .mdファイル |
| architecture | アーキテクチャ設計 | 設計, パターン, アーキテクチャ |
| github | GitHub運用 | Issue, PR, ラベル（自動検出はしない） |
| tooling | 作業に使う道具の使い方・はまり方（Claude Code・シェル・git・エディタ・ISAC）。そのプロジェクトが作っているもの自体の仕組みは中身で選ぶ（architecture・backend 等） | 自動検出はしない |
| process | 開発の進め方（レビューの手順・チームのルール・作業の流れ） | 自動検出はしない |
| operations | 本番の運用（監視・アラーム・障害・負荷の実測）。構成・CI/CD・デプロイは infra | 自動検出はしない |
| other | その他 | 上記に該当しない |

#### 指定と自動の関係

- **カテゴリ**: `category` を指定すればそれを使う。省略すると、ファイルのパスと本文の語から推定する（当たる語が無ければ `null`）。
  本文に出てくる語で決めるので、主題とずれることがある（テスト環境の説明に出てくる "mysql" で `database` になる等）。
  主題が分かっている書き手（スキル・自動要約）は必ず指定する。自動要約は一覧の中から必ず 1 つを送る（決められなければ `other`）。
- **タグ**: `tags` を指定すれば**それだけ**を使う（指定の順のまま、重複と空を除いて 10 個まで）。本文から拾ったタグは足さない。
  省略（または空）のときだけ、本文とファイル名から拾う。以前は「指定 + 自動」を合わせていて、主題でない語
  （環境の説明に出てくる製品名など）がタグになり、検索で関係の薄い記憶が上に来ていた。
- 自動の推定は、英数字の語を**語として**見る（前後が英数字でないときだけ当たり。複数形の s は許す。日本語の隣は切れ目）。
  "build" の中の "ui" や "mysqldb" の中の "db" には当たらない。「エラー」「error」はタグにしない。

#### 分類を指定しなかったときの警告

`POST /store`（と `/batch` の保存）は、分類を書き手が決めなかったことを、レスポンスの `warnings` で知らせる（保存はする。
実装は `memory-service/src/routes/store.ts` の `classificationWarnings`）。

| 条件 | 警告 |
|------|------|
| `category` を省略した（`null` も同じ） | `category が未指定のため、本文の語やファイルパスから推定しました（api）。…`。推定でも決まらなければ `category が未指定で、本文からも決まりませんでした（空のまま）。…` |
| `tags` を省略した（空の配列・空白だけのタグも同じ） | `tags が未指定のため、本文の語やファイル名から拾いました（api, docker）。…`。拾えなければ `tags が未指定で、本文からも拾えませんでした（空のまま）。…` |
| `metadata.category` / `metadata.tags` に値を入れた | `metadata.category は分類として使われません（検索の絞り込みやタグの一致に使われるのは、トップレベルの category と tags）。`（トップレベルを指定していても出る。metadata はそのまま保存される） |

- 400 / 422 にはしない（分類の無い保存も有効で、既存の書き手を壊さないため。owner の警告と同じ方針）。一覧に無い `category` は従来どおり 422。
- きっかけ: `/isac-todo` が分類を送っておらず、todo に「設計書」という語だけで `architecture`、「D1」で `database` が付いていた。
  また、`metadata.category` に分類を入れた決定は、トップレベルの分類が空のままだった（検索の絞り込みに当たらない）。
- スキル・定義ファイルの保存の例が `category` と `tags` を送っていることは、`tests/test_cli.sh` が検査する。
- `PATCH /memory/{id}` は警告しない（指定しなかった欄は変わらないだけで、推定はしない）。

#### 既存の記憶の付け直し（`scripts/retag-memories.py`）

保存の経路を直しても、すでに保存された記憶には、本文の語から機械的に付けたカテゴリ・タグが残る。既存のタグは
「書き手が付けたもの」と「本文から拾ったもの」を区別できないので、自動要約と同じ分類の説明で別の Claude に付け直させる。

```bash
isac backup                                             # まとめて変える前にバックアップ
python3 scripts/retag-memories.py plan                  # 自動要約の記憶すべての案を作る（記憶は変えない）
python3 scripts/retag-memories.py apply <案のファイル>   # 案を反映する（カテゴリとタグだけを PATCH で変える）
python3 scripts/eval-context.py --save --compare        # 注入の評価で前後を比べる
```

- **2 段階**: 付け直しの案は実行のたびに変わりうるので、`plan` が案をファイル（`~/.isac/retag/`。実データなので本人だけが読める）に
  書き、`apply` は人が見たその案をそのまま反映する。
- **対象**: 既定は自動要約の記憶（`source=auto-summary`）。廃止済み・暫定・todo は飛ばす。`plan` の後で変わった記憶
  （版の番号が違う）は `apply` が飛ばす。
- **人が書いた記憶**（決定など）は、`--ids` で 1 件ずつ指定し、`--include-human` を `plan` と `apply` の両方に付けたときだけ
  対象にする（原則 9: 人が書いたものを AI が黙って変えない）。`metadata.category` に分類が入っている記憶は、その語を必ずタグの先頭に入れる
  （`PATCH` では `metadata.category` は消せないので残る）。
- 変えるのはカテゴリとタグだけ。前の版は `GET /memory/{id}/revisions` に残る。操作者は `X-ISAC-Actor: retag-memories`
  （自動要約の変更の集計には入らない）。印のタグ `decision-candidate` は残す。

#### 自動要約の記憶の断片の整理（`scripts/prune-memory-fragments.py`）

自動要約の指示に断片を書かない決まり（作業の記録・その時点の数字・経緯・リポジトリの内容の写し・未修正の既知の問題。
[DESIGN_auto_summary.md](DESIGN_auto_summary.md) §8.14）を入れる前に書かれた記憶から、断片を取り除く。同じ決まり（`FRAGMENT_RULES`）で
別の Claude に 1 件ずつ判定させ、残す（keep）・断片だけを削って書き直す（rewrite）・廃止する（deprecate）のどれかにする。

```bash
isac backup                                                      # まとめて変える前にバックアップ
python3 scripts/prune-memory-fragments.py plan                   # 自動要約の記憶すべての案を作る（記憶は変えない）
python3 scripts/prune-memory-fragments.py apply <案のファイル>    # 案を反映する（人が外したい項目は案のファイルから消してから）
```

- **2 段階**: `plan` が案をファイル（`~/.isac/prune/`。実データなので本人だけが読める）に書き、`apply` は人が見たその案をそのまま反映する。
- **対象**: 自動要約の記憶（`source=auto-summary`）だけ。人が書いた記憶は、オプションでも対象にできない（原則 9 の例外 (3)）。
  廃止済み・暫定・todo は飛ばす。`plan` の後で変わった記憶（版の番号が違う）と、自動要約が書いたものでない記憶は `apply` が飛ばす。
- 書き直しは本文と要約だけを `PATCH` で変える（タグ・カテゴリ・key は変えない）。書き直した本文と要約は機密情報のフィルタに通し、
  フィルタが動かなければその案は作らない。廃止は `PATCH /memory/{id}/deprecate`（論理削除。戻せる）。
- 前の版は `GET /memory/{id}/revisions` に残る。操作者は `X-ISAC-Actor: prune-memory-fragments`（自動要約の変更の集計には入らない）。

#### 既存の記憶に見出しを付ける（`scripts/backfill-headlines.py`）

見出し（「[見出し（headline）](#見出しheadline)」）を必須にする前に保存された記憶と、取り込み（`/import`・`/projects/{project_id}/import`）で
見出しが無いまま入った記憶に、見出しを付ける。自動要約と同じ指示（`auto-summary-worker.py` の `HEADLINE_INSTRUCTIONS`。指示を 1 か所にするため、
ワーカーから読み込む）で、別の Claude（`claude -p`）に 20 件ずつ作らせる。

```bash
isac backup                                                                     # まとめて変える前にバックアップ
python3 scripts/backfill-headlines.py plan --project <project_id>               # そのプロジェクトと全体共有の記憶の案を作る（記憶は変えない）
python3 scripts/backfill-headlines.py plan --project <project_id> --from-trial ~/.isac/eval/headlines.json   # 試作の見出しを使う（任意）
python3 scripts/backfill-headlines.py apply ~/.isac/headlines/plan-YYYYmmdd-HHMMSS.json   # 人が確かめた案を反映する（見出しだけを PATCH で送る）
```

- **2 段階**: 作る見出しは実行のたびに変わりうるので、`plan` が案をファイル（`~/.isac/headlines/`。本文の先頭が入る実データなので、ディレクトリ 700・ファイル 600）に書き、
  `apply` は人が見たその案をそのまま反映する。**人が書いた記憶も含め、案を人が確かめてから `apply` する**（要らない項目・直したい見出しは、案のファイルを直してから）。
  答えが入った見出し（索引だけで済まされる）が無いかを特に見る。
- **対象**: 見出しの無い記憶。todo（見出しを使わない）・廃止済み・暫定（ワーカーが見出し付きで書く）は飛ばす。何度流してもよい
  （`apply` も、すでに見出しのある記憶・todo・廃止済み・暫定になった記憶は飛ばす）。
- **取ってくる範囲**: `--project` を付けると `GET /export/{project_id}`（そのプロジェクトと全体共有の記憶）から取る。付けないと `GET /search`（`query=*`。読めるすべての記憶）から取るが、
  `/search` は重要度の高い順に 5,000 件（`SEARCH_MAX_CANDIDATES`）までしか返さず、流し直しても同じ 5,000 件になる。5,000 件に達すると警告が出るので、そのときは `--project` でプロジェクトごとに流す。
- `--from-trial`: 試作（`scripts/trial-memory-headlines.py`）が書いた `~/.isac/eval/headlines.json` のうち、今と同じ指示で作った見出しを、作り直さずに案に使う。
- 案は `plan` を流したときの接続先（`memory_url`）を覚えていて、`apply` の接続先が違えば止まる。他人の記憶の `PATCH` は作成者本人か管理者しかできない。`apply` は 403 を失敗ではなく
  「飛ばした」に数え、「編集できない（HTTP 403 …）」と理由を出す（それだけでは終了コード 1 にしない。ほかの HTTP のエラーは失敗に数える）。
  チームの記憶に付けるときは管理者のキーで流す。
- 本文・要約・カテゴリ・タグは変えない。前の版は `GET /memory/{id}/revisions` に残る。操作者は `X-ISAC-Actor: backfill-headlines`。
- 終了コード: 0 は成功（403 で飛ばした記憶があっても 0）、1 は見出しを作れなかった記憶（`plan`）・反映の失敗（`apply`）がある、2 は使い方・ファイル・接続の誤り。

#### 既存の記憶に場面を付ける（`scripts/backfill-scenes.py`）

場面（「[場面（scenes）](#場面scenes)」）の欄を足す前に保存された記憶と、場面を付けずに保存された記憶に、場面を付ける。自動要約と同じ決まり
（`auto-summary-worker.py` の `SCENE_RULES`）で、別の Claude（`claude -p`）に 20 件ずつ選ばせる。

```bash
isac backup                                                        # まとめて変える前にバックアップ
python3 scripts/backfill-scenes.py plan --project <project_id>     # そのプロジェクトと全体共有の記憶の案を作る（記憶は変えない）
python3 scripts/backfill-scenes.py apply ~/.isac/scenes/plan-YYYYmmdd-HHMMSS.json   # 人が確かめた案を反映する（場面だけを PATCH で送る）
```

- **先に、場面の欄のある Memory Service に更新しておく**。古い版は `apply` の `PATCH` を 400（更新するものが無い）で断る。
- **案を人が確かめてから `apply` する**。`plan` の最後に出る「場面ごとの件数」と「1 件平均」で、どの記憶にもほとんど全部の場面が付いていないか
  （付きすぎると、場面で引いても絞れない）を見る。案のファイル（`~/.isac/scenes/`。ディレクトリ 700・ファイル 600）を直してから流してよい。
- **対象**: 場面の無い記憶。todo・廃止済み・暫定は飛ばす。何度流してもよい。
- `--project` の有無、接続先の確認、他人の記憶の 403 の扱い、終了コードは、上の `backfill-headlines.py` と同じ。操作者は `X-ISAC-Actor: backfill-scenes`。

#### カテゴリ・タグの付け方

```
┌─────────────────────────────────────────────────────────────┐
│                      記憶の保存                              │
└─────────────────────────────────────────────────────────────┘
                           │
            ┌──────────────┴──────────────┐
            │                             │
            ▼                             ▼
    ┌───────────────┐             ┌───────────────┐
    │ 手動記録      │             │ 自動記録      │
    │ (/decide等)   │             │ (post-edit)   │
    └───────┬───────┘             └───────┬───────┘
            │                             │
            ▼                             ▼
    ┌───────────────┐             ┌───────────────┐
    │ カテゴリ指定  │             │ 自動カテゴリ  │
    │ (推奨)        │             │ 推定          │
    │               │             │               │
    │ タグ指定      │             │ 自動タグ      │
    │ (推奨)        │             │ 抽出          │
    └───────────────┘             └───────────────┘
```

**自動推定の仕組み**:
- **カテゴリ**: ファイルパスとコンテンツのキーワードから推定
- **タグ**: ファイル名、技術スタック名、キーワードから抽出（最大10個）

**例**:
```json
{
  "content": "認証にはJWTを採用する。理由: ステートレスでスケールしやすい",
  "headline": "認証の方式の選定。認証の扱いを変えるときに要る",
  "type": "decision",
  "scope": "project",
  "scope_id": "my-project",
  "metadata": {"file": "src/api/auth.py"}
}
```

**自動付与される結果**（`category` と `tags` を省略したので、レスポンスの `warnings` に推定で決めたことが出る）:
```json
{
  "category": "backend",
  "tags": ["auth", "jwt"]
}
```

#### カテゴリ・タグでの検索

```bash
# カテゴリで絞り込み
curl "http://localhost:8100/search?query=認証&category=security"

# タグで絞り込み（カンマ区切りで複数指定可）
curl "http://localhost:8100/search?query=認証&tags=jwt,auth"

# 使用されているタグ一覧を取得
curl "http://localhost:8100/tags/my-project"
```

---

## スコープと階層構造

### 3つのスコープ

Memory Serviceは記憶を**3つのスコープ**で管理します。これにより、適切な範囲で情報を共有できます。

```
╔═══════════════════════════════════════════════════════════════════╗
║                        GLOBAL (全体共有)                           ║
║  • 組織全体で共有すべき情報                                        ║
║  • 例: 「全プロジェクトでPython 3.11以上を使用」                   ║
║  • 全員がアクセス可能                                              ║
╠═══════════════════════════════════════════════════════════════════╣
║  ┌─────────────────────────────────────────────────────────────┐ ║
║  │                    TEAM (チーム共有)                         │ ║
║  │  • チーム固有のナレッジ                                      │ ║
║  │  • 例: 「バックエンドチームはFastAPIを標準採用」             │ ║
║  │  • 同じチームのメンバーがアクセス可能                        │ ║
║  │  ┌─────────────────────────────────────────────────────┐   │ ║
║  │  │                PROJECT (プロジェクト固有)             │   │ ║
║  │  │  • プロジェクト固有の決定・作業履歴                   │   │ ║
║  │  │  • 例: 「このプロジェクトはNext.jsを採用」            │   │ ║
║  │  │  • プロジェクトメンバーがアクセス可能                 │   │ ║
║  │  └─────────────────────────────────────────────────────┘   │ ║
║  └─────────────────────────────────────────────────────────────┘ ║
╚═══════════════════════════════════════════════════════════════════╝
```

### スコープ別詳細

| スコープ | scope_id | 用途 | 例 |
|---------|----------|------|-----|
| global | なし | 組織全体のナレッジ | コーディング規約、ツール標準 |
| team | team_id | チーム固有の情報 | チーム技術スタック、ワークフロー |
| project | project_id | プロジェクト固有 | 設計決定、作業履歴 |

### コンテキスト取得時のトークン配分

`/context` APIを呼び出すと、各スコープから記憶を取得します。トークン予算は以下のように配分されます：

```
max_tokens = 2000 の場合

┌────────────────────────────────────────────────────────────┐
│ Global Knowledge                              │ 300 tokens │
│ (15%)                                         │ (15%)      │
├────────────────────────────────────────────────────────────┤
│ Team Knowledge                                │ 300 tokens │
│ (15%)                                         │ (15%)      │
├────────────────────────────────────────────────────────────┤
│ Project Decisions                             │ 600 tokens │
│ (30%)                                         │ (30%)      │
├────────────────────────────────────────────────────────────┤
│ Project Recent Work                           │ 600 tokens │
│ (30%。owner を渡さないときは 40%)             │ (30%)      │
├────────────────────────────────────────────────────────────┤
│ My Todos（owner を渡したときだけ）            │ 200 tokens │
│ (10%)                                         │ (10%)      │
└────────────────────────────────────────────────────────────┘
```

**層の中での選び方**: クエリに一致した記憶（`category` を指定したときは、そのカテゴリの記憶も）だけを候補にし、一致が無い層は空にする
（以前は、一致が無い層に先頭 5 件を埋め合わせに入れていた）。一致した記憶のうち弱いものは、要求のしきい値（`min_score`・`min_ratio`・`min_weight`。
「[GET / POST /context/{project_id}](#get--post-contextproject_id---コンテキスト取得)」）で落とせる（既定は `min_weight` が 1 で、一致した語の重みの合計が 1 未満の記憶（部品の語 1 つだけに一致した記憶。0.5）を落とす。`0` を送ると当てない）。
`exclude_ids` に指定された記憶は、しきい値で落とした後・予算内の選択の前に、候補から外す（順序は しきい値 → `exclude_ids` → 予算内の選択）。
候補を関連の強い順に入れていき、予算に収まらない記憶は次のように短くして入れる。
以前は、予算を超える記憶に当たった時点でその層の残りをすべて打ち切っていた（関連の最も強い記憶が長いと、その層に1件も入らなかった）。

1. 1件が層の予算の半分を超える、または残りの予算を超える記憶は、短くする
2. 書き手が書いた要約（`summary_source: writer`）が収まるなら、本文の代わりに要約を入れる（`abridged: "summary"`）
3. そうでなければ、本文を先頭から切り詰める（`abridged: "truncated"`）。1行目から機械的に作った要約（`summary_source: auto`）は使わない
4. 残りが40トークン未満で意味のある長さにならなければ、飛ばして次の記憶を見る（打ち切らない）

短くした記憶の本文の末尾には「全文は GET /memory/{id}」と付く。保存されている本文は変わらない。

**高橋（QAエンジニア）のコメント**:
> 「この配分は経験則から来ている。プロジェクト固有の情報（決定+作業）が70%を占めるのは、
> 日々の開発で最も参照されるのがプロジェクトの文脈だから」

---

## ユースケース

### ユースケース1: 新規プロジェクトの立ち上げ

**シナリオ**: 新しいWebアプリケーションプロジェクトを開始する

```bash
# 1. プロジェクト初期化
cd ~/projects/new-webapp
isac init webapp

# 2. 技術選定を記録
curl -X POST "http://localhost:8100/store" \
  -H "Content-Type: application/json" \
  -d '{
    "content": "フレームワークはNext.js 14を採用。理由: App Router対応、SSR/SSG両対応、Vercelとの親和性が高い",
    "headline": "フロントエンドのフレームワークの選定。画面を作る・構成を変えるときに要る",
    "type": "decision",
    "scope": "project",
    "scope_id": "webapp",
    "importance": 0.9,
    "category": "frontend",
    "tags": ["nextjs", "technology-stack"],
    "metadata": {"decided_by": "tech-lead"}
  }'

# 3. 以降、claudeコマンドで開発を開始
claude
```

**AIの挙動**:
- 新しいファイルを作成するとき、Next.js 14の規約に従った提案をする
- 「フレームワーク何使ってる？」と聞くと「Next.js 14です」と答える

### ユースケース2: チームナレッジの共有

**シナリオ**: バックエンドチームの標準技術スタックを共有する

```bash
# チームナレッジとして記録
curl -X POST "http://localhost:8100/store" \
  -H "Content-Type: application/json" \
  -d '{
    "content": "バックエンドチームの標準スタック: Python 3.11, FastAPI, SQLAlchemy 2.0, PostgreSQL 15。新規プロジェクトはこれに従うこと。",
    "headline": "バックエンドチームの標準の技術スタック。新しいプロジェクトや API を作るときに要る",
    "type": "knowledge",
    "scope": "team",
    "scope_id": "backend-team",
    "importance": 0.9,
    "category": "backend",
    "tags": ["technology-stack", "fastapi"]
  }'
```

**効果**:
- 新メンバーがプロジェクトに参加したとき、AIが標準スタックを把握している
- 「新しいAPIを作りたい」と言うと、FastAPIベースのコードを提案する

### ユースケース3: 過去の決定事項の参照

**シナリオ**: 「なぜこの設計になっているか」を確認したい

```bash
# 検索
curl "http://localhost:8100/search?query=認証&scope_id=webapp&type=decision"
```

**レスポンス**:
```json
{
  "memories": [
    {
      "id": "abc123",
      "content": "認証にはJWTを採用する。理由: ステートレスでスケールしやすい、モバイルアプリとの共通化が容易",
      "type": "decision",
      "importance": 0.85,
      "created_at": "2026-01-15T10:30:00.000000"
    }
  ]
}
```

### ユースケース4: プロジェクト切り替え

**シナリオ**: 複数プロジェクトを行き来しながら開発

```bash
# プロジェクトA で作業
cd ~/projects/project-a
isac init project-a --yes
claude
# → AIはproject-aの文脈を理解

# プロジェクトB に切り替え
cd ~/projects/project-b
isac init project-b --yes
claude
# → AIはproject-bの文脈を理解（project-aとは完全に別）
```

### ユースケース5: 組織全体のルール適用

**シナリオ**: 全プロジェクトに適用するコーディング規約を設定

```bash
# グローバルナレッジとして記録
curl -X POST "http://localhost:8100/store" \
  -H "Content-Type: application/json" \
  -d '{
    "content": "すべてのPythonコードはBlackでフォーマット、isortでimportをソート、mypyで型チェックを行うこと。",
    "headline": "Python のコードの整形と型検査の決まり。Python のコードを書くときに要る",
    "type": "knowledge",
    "scope": "global",
    "importance": 0.95,
    "category": "process",
    "tags": ["coding-style", "python"]
  }'
```

**効果**:
- どのプロジェクトでも、AIがこのルールを認識してコードを生成

### ユースケース6: 作業履歴の自動記録

**シナリオ**: ファイル編集が自動的に記録される

```
# post-edit.sh が自動的に発火

記録される内容:
{
  "content": "src/api/users.py を編集: ユーザー一覧APIにページネーションを追加",
  "headline": "「users.py」の編集の記録。このファイルの変更の経緯を追うときに要る",
  "type": "work",
  "scope": "project",
  "scope_id": "webapp",
  "importance": 0.4,
  "metadata": {
    "file": "src/api/users.py",
    "action": "edit"
  }
}
```

**効果**:
- 「最近何を変更した？」と聞くと、AIが作業履歴を参照して答える
- 「昨日の作業の続きをしたい」と言うと、前回の状態を把握している

### ユースケース7: AI自動分類による高精度タグ付け

**シナリオ**: タスク完了時にClaudeが作業内容を分析し、適切なタグを自動付与

```
# 方法1: /isac-save-memory スキルで手動実行
> /isac-save-memory

Claudeが今回の作業を分析し、保存の形（記憶 / Skill / Hooks）と分類を提案:
{
  "type": "decision",
  "category": "architecture",
  "tags": ["hooks", "automation"],
  "summary": "作業の区切りで記憶を自動で書く仕組みを実装",
  "importance": 0.9
}

# 方法2: 自動要約（on-auto-summary.sh）で自動実行
# 作業の区切りで、会話の記録を別の Claude が要約し、分類を付けて保存する
```

**技術的な仕組み**:

```
┌─────────────────────────────────────────────────────────────┐
│                 タスク完了時のフロー                          │
├─────────────────────────────────────────────────────────────┤
│                                                              │
│  1. 作業の区切り・圧縮の直前・終わり                        │
│     (Stop / PreCompact / SessionEnd)                         │
│         │                                                    │
│         ▼                                                    │
│  2. on-auto-summary.sh がワーカーを裏で起動（すぐ戻る）     │
│         │                                                    │
│         ▼                                                    │
│  3. auto-summary-worker.py が会話の記録の未処理部分を読み、 │
│     別の Claude（claude -p）に話題ごとの記憶を書かせる      │
│         │                                                    │
│         ▼                                                    │
│  4. key 付きで /batch に保存（同じ話題の記憶を育てる）      │
│                                                              │
└─────────────────────────────────────────────────────────────┘
```

**Hook Type の選択**:

| Hook Type | 特徴 | 用途 |
|-----------|------|------|
| command | 外部コマンド実行 | 軽量な処理（post-edit.sh） |
| command（裏で起動） | ワーカーを nohup で起動してすぐ戻る | 自動要約（on-auto-summary.sh） |
| agent | サブエージェント起動 | 複雑な処理（将来拡張） |

**効果**:
- プロジェクト固有の技術スタックに適したタグ付け
- キーワードベースでは困難なコンテキスト理解
- 作業中の Claude ではなく、会話の記録全体を読んだ別の Claude が書くので、後で覆った結論を書かずに済む

> 以前の `on-stop.sh`（標準出力に分類の指示を出す方式）と、その出力を保存する `save-memory.sh` は、2026-02 の `settings.json` への移行で登録が抜けて動いておらず、
> また今の Claude Code では Stop フックの標準出力は Claude に届かないため、自動要約（[DESIGN_auto_summary.md](DESIGN_auto_summary.md)）に置き換えて、どちらも消した。

---

## API リファレンス

### エンドポイント一覧

| メソッド | パス | 説明 | 認証 |
|---------|------|------|------|
| GET | /health | ヘルスチェック | 不要 |
| POST | /store | 記憶を保存 | オプション |
| GET | /context/{project_id} | コンテキスト取得 | オプション |
| GET | /search | 記憶を検索 | オプション |
| GET | /me | キーの持ち主（利用者・チーム・役割・管理者か・メンバーのプロジェクト）。管理画面のログインと表示の出し分け用 | オプション |
| GET | /memories | 記憶の一覧（新しい順・絞り込み・ページ送り。管理画面用） | オプション |
| GET | /memory/{id} | 特定の記憶を取得（`?turn=<印>` を付けると、その発言で読んだことを記録する） | オプション |
| GET | /memory/{id}/revisions | 記憶の以前の版の一覧（古い順。今の版は含めない） | オプション |
| POST | /memory/{id}/feedback | 記憶へのフィードバック（stale / wrong は「要確認」の印を付ける。useful は記録だけ） | オプション |
| GET | /auto-changes/summary | 自動で行われた操作の件数（`X-ISAC-Actor` ごと）と、要確認の記憶の数 | オプション |
| GET | /auto-changes | 自動で行われた変更の一覧（stored / updated / superseded / deprecated / flagged。監査の結果つき） | オプション |
| GET | /auto-changes/sample | まだ監査していない自動の変更を無作為に取り出す（既定は置き換え・印付け・全体共有への保存。関係する記憶の中身つき） | オプション |
| POST | /auto-changes/audit | 抜き取り監査の結果（correct / wrong）を記録する | オプション |
| GET | /auto-changes/audit-stats | 抜き取り監査の集計（種類ごとの誤りの率） | オプション |
| POST | /context/{project_id} | コンテキスト取得（本文で受け取る版） | オプション |
| POST | /context/{project_id}/find | 場面と作業内容から、記憶の見出し（と ID）を返す（記憶の本文は返さない。access_count を増やさない） | オプション |
| POST | /batch | 複数の保存（key 付きの上書きを含む）と廃止を1つのトランザクションで行う | オプション |
| PATCH | /memory/{id} | 記憶のコンテンツ・タグ・カテゴリ・重要度を更新 | オプション |
| DELETE | /memory/{id} | 記憶を削除 | 必要 |
| PATCH | /memory/{id}/deprecate | 記憶を廃止/復元 | オプション |
| GET | /categories | カテゴリ一覧 | 不要 |
| GET | /tags/{scope_id} | 使用中タグ一覧 | オプション |
| GET | /my/todos | 個人TODO一覧 | オプション |
| GET | /projects | プロジェクト一覧 | オプション |
| GET | /projects/suggest | 類似プロジェクト提案 | オプション |
| GET | /stats/{project_id} | 統計情報 | オプション |
| POST | /usage/report | 記憶の使われ方（見せた・読んだ・使った）を記録する（フックが呼ぶ） | オプション |
| GET | /usage/daily | 記憶の使われ方の、日ごとの合計 | オプション |
| GET | /usage/memories | 記憶の使われ方の、記憶ごとの合計（使われなかった順） | オプション |
| GET | /usage/scenes | 記憶の使われ方の、記憶 × 場面ごとの合計（見せた回数の多い順） | オプション |
| GET | /export/{project_id} | エクスポート（廃止済み・期限切れ・暫定の記憶は含めない） | オプション |
| POST | /import | インポート（ID・作成者を保ったまま上書きする。CLI 用。形の合わない項目は飛ばす。50 件ずつ書き込む） | 管理者 |
| POST | /projects/{project_id}/import | 書き出した記憶を、新しい記憶として別のプロジェクトに取り込む（管理画面用。元の記憶は変えない） | 管理者 |
| POST | /cleanup | 期限切れ削除 | オプション |
| POST | /projects/{project_id}/members | プロジェクトメンバー追加 | オプション |
| DELETE | /projects/{project_id}/members/{user_id} | プロジェクトのメンバーから外す | 管理者かプロジェクトの管理者 |
| GET | /projects/{project_id}/members | プロジェクトメンバー一覧 | オプション |
| POST | /admin/teams | チーム作成 | 管理者 |
| GET | /admin/teams | チーム一覧 | 管理者 |
| POST | /admin/users | ユーザー作成（ID はメールアドレスの形。小文字にそろえる） | 管理者 |
| GET | /admin/users | ユーザー一覧 | 管理者 |
| PATCH | /admin/users/{user_id} | ユーザーのチーム・ロールを変更 | 管理者 |
| DELETE | /admin/users/{user_id} | ユーザーを削除（書いた記憶は残す） | 管理者 |
| POST | /admin/users/{user_id}/regenerate-key | APIキー再生成 | 管理者 |
| GET | /admin/audit-logs | 監査ログ | 管理者 |

FastAPI が自動で出していた `/docs`（Swagger UI）・`/redoc`・`/openapi.json` は、v3.0.0 で無くなった。

### v3.0.0 で変わった挙動

TypeScript への書き直し（v3.0.0）で、API の形は変えていないが、次の挙動は Python 版だった頃と違う
（一覧と理由は [DESIGN_memory_service_ts.md](DESIGN_memory_service_ts.md) §13）。

| 項目 | いまの挙動 |
|------|-----------|
| 同時の書き込み | 同じ記憶・同じ `key` への書き込み（`/store`・`/batch`・`PATCH /memory/{id}`）が重なったら、読み直して 3 回まで試す。重なり続けたら 409（`ほかの書き込みと重なった。もう一度試すこと`）で、何も書かない。以前は 500 になったり、版の履歴が欠けたりした |
| 変更と監査ログ | 記憶の保存・更新・廃止・削除と、その監査ログを 1 つのトランザクションで書く（片方だけ残ることが無い） |
| `supersedes` | 1 回の保存（`/batch` は 1 操作）あたり 50 件まで。超えると 422 |
| 本文（`content`）の長さ | 10,000 文字まで（コードポイントで数える。絵文字も 1 文字）。超えると 422（`detail` に `current_length`・`max_length`・`hint`）。以前は 65,536 文字。`/store`・`/batch`（1 件でも超えると全体を断る）・`PATCH /memory/{id}` に掛かり、`/import` は超える項目を飛ばす。検索用に正規化（NFKC と小文字化）した後の長さも同じ上限で見る（「㍿」→「株式会社」のように文字数が増える文字のため）。理由は Cloudflare D1 の SQL 文の大きさの上限（99,999 バイト）で、これより長い記憶があると D1 の書き出しを戻せなかった（[TEAM_SHARING.md](TEAM_SHARING.md) 6.4）。正規化で文字数が増えるのは組み文字だけでなく、「…」（→「...」）・「㎡」・「™」・「½」・「Ⅲ」なども同じで、そのときは `detail` に送った本文の文字数（`content_length`）も付く。以前に保存された 10,000 文字を超える記憶は、そのまま読める（本文を書き換えるときに上限が掛かる。同じ本文での作り直し（スコープの昇格・`key` での上書き）もできないので、先に短くする）。要約・メタデータ・タグなどの上限は、次の行。保存の経路では、長さを制御文字の除去より前に数える |
| 本文のほかの項目の長さ | 要約 500 文字、タグ 1 個 50 文字、メタデータ 2,048 バイト、ID の類（`scope_id` など）128 文字、`expires_at` 64 文字。超えると 422（以前は上限が無かった）。一覧と理由は「[項目の長さの上限](#項目の長さの上限)」 |
| NUL 文字（U+0000） | すべての書き込みで、どの項目からも除く（以前は `/store` の本文・要約・メタデータだけ。`PATCH` などで列に入ると、D1 の書き出しを戻せなかった）。「[制御文字のサニタイズ](#制御文字のサニタイズ)」 |
| `/search`・`/admin/audit-logs` の `limit` | 負の値は 422（以前は上限なしとして扱われ、全件を返した）。0 は空の結果 |
| `/context` の `max_tokens` | 1〜100,000。範囲の外は 422（以前は上限・下限が無かった） |
| `/context` の `min_score`・`min_ratio`・`min_weight` | `min_score`・`min_weight` は 0 以上、`min_ratio` は 0〜1。範囲の外は 422（v3.0.0 より後に足した項目。既定は `min_weight` = 1、`min_score`・`min_ratio` は当てない） |
| `/context` の `exclude_ids` | 500 件まで・1 つ 128 文字まで。超えると 422（v3.0.0 より後に足した項目。「[GET / POST /context/{project_id}](#get--post-contextproject_id---コンテキスト取得)」） |
| 想定外の失敗（500） | 本文が JSON（`{"detail": "Internal Server Error"}`）。以前は素のテキスト |
| 他人の `key` つきの記憶の置き換え | 同じ `key` で、他人の有効な記憶を `supersedes` して置き換えようとすると 409（以前は 500） |
| `POST /import` | 本文が上限の 10,000 文字を超える項目・ほかの項目（要約・タグ・メタデータ・ID・`created_at`）が「項目の長さの上限」を超える項目は飛ばし、その ID を応答の `skipped_too_long` で知らせる（無ければこの項目は付かない）。形の合わない項目（本文が文字列でない、タイプ・スコープ・カテゴリが一覧に無い、タグが文字列の配列でない、metadata が辞書でない など）を飛ばす。見出し（`headline`）が不正な項目は、見出しだけを無しにして入れ、その ID を応答の `headline_dropped` で知らせる（無ければこの項目は付かない。v3.0.0 より後に足した項目）。同じ ID の行は丸ごと置き換える（要約などと同じく見出しも書き出しの値になる）ので、見出しを足す前に取った書き出しから戻すと、その ID の記憶の見出しは消える。戻した後は `scripts/backfill-headlines.py` を流し直す。`memories` が配列でなければ 422。50 件ずつ書くので、取り込み全体は 1 つのトランザクションではない（途中で失敗すると、そこまでの分は入っている） |
| 小数の書き方 | 値が整数に等しい小数は、JSON で小数点なしで出る（`"importance": 1.0` ではなく `1`）。数としては同じ |
| 時刻 | タイムゾーンなしの UTC で、小数 6 桁を常に付ける（`2026-12-03T04:05:06.123001`）。以前は、マイクロ秒が 0 のとき小数部が省かれた。以前に保存された記憶の時刻はそのまま |
| PATCH のタグの順 | 重複を除くとき、入力の順を保つ（以前は順が不定で、10 個を超えたときに残るタグが毎回変わりえた） |
| 特殊トークンの文字列 | `<\|endoftext\|>` などを含む本文を保存できる（ふつうの文字として数える。以前は 500） |
| `users.last_accessed_at` | 更新は 1 時間に 1 回まで（以前は呼び出しのたび） |
| metadata の大きな整数 | 2^53 を超える整数は丸められる（JavaScript の数の限界）。ID のような大きな数は文字列で入れること |
| SQLite のジャーナル | WAL モードで開く（`memory.db` の隣に `memory.db-wal`・`memory.db-shm` ができる。バックアップは「[運用ガイド](#運用ガイド)」） |

### 主要API詳細

#### POST /store - 記憶を保存

**リクエスト**:
```json
{
  "content": "記憶の内容（必須。10,000 文字まで）",
  "type": "decision",      // decision | work | knowledge | todo
  "scope": "project",      // global | team | project
  "scope_id": "my-project", // team または project の場合に必要
  "importance": 0.8,       // 0.0〜1.0（デフォルト: 0.5）
  "summary": "短い要約",    // 省略時は自動生成
  "headline": "何についての記憶か。どんなときに要るか", // 見出し（todo 以外は必須。80 文字以内の 1 行。答えは書かない。「見出し（headline）」）
  "scenes": ["design", "build"], // 要る場面（指定を推奨。「場面（scenes）」）
  "metadata": {},          // 任意のメタデータ
  "category": "backend",   // カテゴリ（指定を推奨。省略時は本文から自動推定し、warnings で知らせる）
  "tags": ["jwt", "auth"], // タグ（指定を推奨。指定すればそれだけを使う。省略時は本文から自動抽出し、warnings で知らせる）
  "source": "auto-summary",       // 何が書いたか（任意。英小文字・数字と :_- で64文字まで。後から変更不可）
  "session_id": "<セッションID>",  // 書いた Claude Code のセッション（任意。後から変更不可）
  "source_ref": "transcript.jsonl#L10-L42", // 根拠の場所（任意。500文字まで）
  "provisional": false,           // 暫定か（任意。true は /context に既定で入らない）
  "key": "auto-summary:<セッションID>:<話題>" // 任意。同じスコープで key が同じ有効な記憶があれば、新しく作らずに上書きする
}
```

**key での保存（upsert）**: `scope` + `scope_id` + `key` が同じ有効な記憶（廃止済みは除く）があれば、その記憶を上書きする
（以前の版は `memory_revisions` に残る）。無ければ新しく作る。再試行しても重複しない。
- `supersedes` に既存の記憶自身を入れたときは、上書きせずに新しい記憶を作り、古い方を廃止する（結論が覆ったときの置き換え）
- タイプが違う記憶をキーで上書きしようとしたら 409
- 見出し（`headline`）は新しく作るときと同じく todo 以外は必須で、送った値で置き換わる
- `source` / `session_id` / 作成者 / 作成日時は、上書きしても変わらない
- 同じ key への保存が同時に来たら、読み直してやり直す（3 回試しても重なり続けたら 409）

`supersedes`（廃止する記憶の ID のリスト）は、1 回の保存で 50 件まで（超えると 422）。

`source` の値の慣例: `hook:post-edit`（編集の自動記録）、`skill:<スキル名>`、`auto-summary`（自動要約）、`manual`、`import`。
設計は [DESIGN_memory_api_v2.md](DESIGN_memory_api_v2.md) を参照。

**レスポンス**:
```json
{
  "id": "abc12345",
  "tokens": 50,
  "scope": "project",
  "scope_id": "my-project",
  "category": "backend",
  "tags": ["jwt", "auth"],
  "message": "Memory stored (project/decision)",
  "superseded_ids": [],
  "skipped_supersedes": [],
  "warnings": [],    // owner の無い todo、分類（category・tags）の省略、metadata.category など
  "created": true,   // false なら key が同じ既存の記憶を上書きした
  "revision": 1
}
```

#### POST /batch - まとめて保存・廃止

複数の保存（key 付きの上書きを含む）と廃止を、1 つのトランザクションで行う。どれか 1 件でも失敗したら全部取り消す。

```json
{
  "operations": [
    {"op": "store", "entry": { /* POST /store と同じ形 */ }},
    {"op": "deprecate", "id": "abc12345", "superseded_by": "def67890"}
  ]
}
```

- 1 回の上限は 50 操作（`supersedes` は 1 操作あたり 50 件まで）
- 保存の `entry` の検査（見出しの必須・長さの上限など）は `/store` と同じで、1 件でも断られたら全体を断る
- ほかの書き込みと重なったら、全体を読み直してやり直す（3 回試しても重なり続けたら 409 で、何も書かない）
- 成功: `{"results": [{"index": 0, "op": "store", "id": "...", "created": true, ...}, ...], "count": 2}`
- 失敗: 失敗した操作の HTTP ステータス（404 / 409 / 422 など）で、`{"detail": {"failed_index": 1, "op": "store", "error": "..."}}`

#### GET / POST /context/{project_id} - コンテキスト取得

POST は同じ項目を JSON の本文で受け取る（`query` は20,000文字まで）。プロンプト全文を URL に載せないため、`on-prompt.sh` は POST を使う。

**パラメータ**:
- `query` (必須): 検索クエリ
- `max_tokens` (オプション): 最大トークン数（デフォルト: 2000。1〜100,000。範囲の外は 422）
- `owner` (オプション): 送ると、自分の未完了の todo のうち、クエリに一致するものを `my_todos` に入れる（一致が無ければ空。予算の10%）。
  「自分」の決め方は [`GET /my/todos`](#get-mytodos---個人todo一覧) と同じ（個人の API キーなら、送った値ではなくキーのユーザー）
- `include_edit_logs` (オプション): `true` で、編集の自動記録（post-edit の「X を編集」。`source: hook:post-edit`、または `metadata.action: edit` の work）も
  最近の作業に含める。既定は含めない（中身が薄く、注入の枠を占めていたため。検索では引ける）
- `debug` (オプション): `true` で各記憶に `score`（一致のスコア）・`matched_terms`（効いた検索語）・`weight`（一致した語の重みの合計）を付ける
- `session_id` (オプション): 暫定（`provisional`）の記憶は既定で含めない。指定すると、そのセッションが書いた暫定の記憶だけは含める
- `category` (オプション): 指定すると、そのカテゴリの記憶は、クエリに一致しなくても候補に入れて優先する
- `min_score` (オプション): 0 以上の数。語に一致した記憶のうち、点数がこれ未満のものを入れない（ちょうどは入る）。点数は `debug` の `score` から、
  カテゴリ指定の加点を除いたもの
- `min_ratio` (オプション): 0〜1 の数。層ごとに、語に一致した記憶の最上位の点数（`exclude_ids` で外す前の最上位）の何割に届かないものを入れない（ちょうどは入る）
- `min_weight` (オプション): 0 以上の数。一致した語の重みの合計（通常の語は 1、部品の語は 0.5。多くの記憶に出るため数えない語は入れない）がこれ未満のものを入れない
  （ちょうどは入る）。部品の語 1 つだけの一致は 0.5 になる（部品の語 2 つに一致すれば 0.5 + 0.5 = 1 になり、既定の 1 を通る）
  - 3 つの値は省略または `null` ならサーバーの既定（`constants.ts` の `CONTEXT_MIN_SCORE`・`CONTEXT_MIN_RATIO`・`CONTEXT_MIN_WEIGHT`）、`0` なら当てない。
    **既定は `min_weight` が 1（重みの合計が 1 未満、つまり部品の語 1 つだけに一致した記憶は、省略すると入らない。`0` を送ると入る）、`min_score`・`min_ratio` は当てない（2026-12-05 に評価で決めた。[EVAL_context.md](EVAL_context.md)「2 回目の測定」）**。複数を指定したときは、すべてを満たす記憶だけが入る。
    範囲の外は 422（`min_score`・`min_weight` の負の値は `greater_than_equal`、`min_ratio` の 1 を超える値は `less_than_equal`、数でない値は `float_parsing`・`float_type`。
    GET は `loc` の先頭が `query`）
  - **当てない所**: `my_todos` の層（自分の todo）と、`category` が一致した記憶（呼び出し側が明示したため）。ほかの層には、層ごとに当てる
  - 判定の順序は、しきい値で落とす → `exclude_ids` で外す → 予算内の選択
- `exclude_ids` (オプション): 注入から外す記憶の ID。POST は JSON の文字列の配列、GET はカンマ区切りの文字列（`exclude_ids=a,b`。各要素の前後の空白は落とし、空の要素は捨てる。
  `exclude_ids=a&exclude_ids=b` のような繰り返しは不可で、最初の 1 つしか読まない）。
  すべての層で、順位を付けた後・しきい値で落とした後・予算内の選択の前に外すので、**外した分の予算は次の記憶に回る**。点数（IDF）は外す前の候補で計算する。
  候補の中に無い ID（存在しない記憶・ほかのスコープやプロジェクトの記憶・権限が無くて読めない記憶）は黙って無視する（200。エラーにも、存在の手がかりにもならない）。上限は **500 件まで・1 つ 128 文字まで**で、超えると 422
  （件数は `type: too_long`・`loc: ["body", "exclude_ids"]`、長さは `type: string_too_long`・`loc: ["body", "exclude_ids", <位置>]`。
  文字列でない要素は `string_type`、配列でない値は `list_type`。GET は `loc` の先頭が `query`）。ID は SQL に入れず、アプリの中で外す
  （D1 のバインドの数の上限に当たらない）。同じセッションで注入済みの記憶を繰り返さないために、`on-prompt.sh` が使う（注入した ID を手元のファイルに覚えて、次のプロンプトで渡す。index では todo の取得にだけ使う。「[データフロー](#データフロー)」）
- `record_access` (オプション): 既定 `true`。`false` なら、選ばれた記憶の `access_count` と `last_accessed_at` を増やさない
  （注入の評価のための呼び出しが、使われた回数を動かさないため。「要確認」の印付けは今までどおり行う）

一致する記憶が無い層は空になる（`/context` は、クエリに関係の薄い記憶を埋め合わせに入れない。`/search` の `fallback` は別で、今までどおり）。
しきい値（既定の `min_weight` = 1 を含む）を当てると、一致しても弱い記憶も入らなくなり、層が空になることがある。
全部の層が空なら `total_tokens` は 0。

**レスポンス**:
```json
{
  "global_knowledge": [...],
  "team_knowledge": [...],
  "project_decisions": [...],
  "project_recent": [...],
  "my_todos": [...],
  "total_tokens": 1850
}
```

#### POST /context/{project_id}/find - 場面で見出しを引く

場面と作業内容から、記憶の見出しと ID を返す（2026-12-11。設計は [superpowers/specs/2026-12-11-memory-scene-selection-design.md](superpowers/specs/2026-12-11-memory-scene-selection-design.md) の §2。実装は `memory-service/src/routes/find.ts`）。
本文は返さない。全文は `GET /memory/{id}` で読む。

```json
{"scenes": ["design", "test"], "query": "作業内容", "session_id": "...", "extra": 10}
```

- `scenes`（必須）: 1 個以上で、`design`・`build`・`test`・`review`・`release`・`investigate`・`operate` の値だけ（個数に上限は無い）。違えば 422
- `query`（必須）: 1〜20,000 文字の作業内容。言葉での一致（`extra`）に使う
- `session_id`（任意）: 指定すると、そのセッションが書いた暫定の記憶も対象にする。省けば暫定は入れない
- `extra`（任意）: 場面の外から言葉で選ぶ件数。0〜50、既定 10（範囲の外・整数でない値は 422）
- 権限・チームの扱いは `/context` と同じ（プロジェクトのメンバーでなければ 403。読めるのは global・自分のチーム・そのプロジェクトの記憶）

**対象**: 読める global・自分の team・その project の、有効な（廃止・期限切れでない）決定・知見・作業。todo・編集の自動記録（`/context` と同じ条件。`include_edit_logs` は無い）・
ほかのセッションの暫定は入れない。対象を新しい順に 2,000 件まで読む（`/context` の層と同じ上限。近づくと同じ警告が出る）。

**応答**:

```json
{"scene": [{"id": "abc12345", "headline": "見出し", "review_flag": null, "scenes": ["design", "test"]}], "extra": [...]}
```

- `scene`: 選んだ場面のどれかに合う記憶と、場面の無い記憶（どの場面でも要るものとして扱う）の**全件**。新しい順
- `extra`: `scene` に入らなかった記憶を、`query` の言葉との一致で並べた上位 `extra` 件。点数・しきい値は `/context` と同じ（既定の `min_weight` = 1。部品の語 1 つだけの一致は入れない）。
  点数の高い順、同点は新しい順。言葉の珍しさ（IDF。多くの記憶に出る語は使わない）は、場面に入った記憶も含む対象のすべてで数える。一致が無ければ空
- `headline`: 見出しの無い記憶は、要約（無ければ本文）の改行を空白にして先頭 80 文字を取り、「（見出しなし）」を付けたもの。`review_flag` は要確認なら `needs_review`、無ければ `null`
- 利用者は応答に出さない。`access_count`・`last_accessed_at` は増やさない（見出しを引いただけでは使われたことにならない）

#### GET /search - 記憶を検索

**パラメータ**:
- `query` (必須): 検索キーワード
- `scope` (オプション): スコープでフィルタ
- `scope_id` (オプション): スコープIDでフィルタ
- `type` (オプション): タイプでフィルタ
- `category` (オプション): カテゴリでフィルタ
- `tags` (オプション): タグでフィルタ（カンマ区切りで複数指定可）
- `source` (オプション): 出どころで絞り込む（例: `hook:post-edit`）
- `session_id` (オプション): 書いたセッションで絞り込む
- `provisional` (オプション): `true` で暫定だけ、`false` で確定だけ（未指定は両方）
- `fallback` (オプション): `false` なら、クエリに一致する記憶が無いときに空を返す（既定 `true` は重要度順の一覧を返す）
- `review_flag` (オプション): `needs_review` で「要確認」の印が付いた記憶だけ
- `limit` (オプション): 最大件数（デフォルト: 10、0〜100。範囲の外は 422）
- `offset` (オプション): 結果のオフセット（デフォルト: 0）

**レスポンス**:
```json
{
  "memories": [...],
  "count": 5
}
```

#### クエリとの照合（`/search` と `/context` 共通）

実装は `memory-service/src/core/text_match.ts`。追加の依存は無い。照合に使う正規化した本文とタグは、保存のときに
`content_norm`・`tags_norm` の列に作っておき、SQL で「語が含まれるか」だけを調べる（候補の本文は読まない）。

1. **検索語を取り出す**: クエリを NFKC で正規化し、小文字にする。そのうえで次を検索語にする。
   - 英数字の語（2文字以上。`isac-pr-review-v2` のように記号でつながった語は、部品も弱い重みで足す）
   - カタカナの語
   - 漢字の語（2文字以上。4文字以上は2文字ずつの部分語も弱い重みで足す）

   ひらがなと記号は区切りとして扱う（助詞・送り仮名で当たらないように）。プロンプト全文がクエリになるので、検索語は最大40個。
2. **本文とタグに部分文字列として含まれるかを見る**: 2文字の語も扱える。タグでの一致は本文の2倍の重み。
3. **重み付け**: 多くの記憶に出てくる語ほど重みを小さくする（IDF）。候補の2割を超える記憶に出てくる語は使わない（候補が20件以上のとき）。
4. **並べ替え**: スコアの高い順。同点は SQL の並び（`/search` は重要度順、`/context` は層ごとの並び）を保つ。
   各記憶には、一致した語の重みの合計（`weight`。通常の語は 1、部品の語は 0.5。3 で使わない語は入れない）も計算する。`/context` の `min_weight` が使う（`debug` で見られる）。
5. **一致が無いとき**: `/search` は従来どおり重要度順の一覧を返す（`fallback=false` なら空。`query=*` での一覧取得もこの経路）。
   `/context` は、一致が無い層を**空にする**（以前は各層の先頭5件を返していた。クエリに関係の薄い記憶が毎回注入されるため、やめた。
   `category` を指定したときは、そのカテゴリの記憶は一致しなくても入る）。
6. **弱い一致を落とす（`/context` だけ）**: 要求の `min_score`（点数の下限）・`min_ratio`（層の最上位の点数に対する割合）・`min_weight`（重みの合計の下限）に届かない記憶を、
   層ごとに入れない。判定には、カテゴリ指定の加点を含めない点数を使う。`my_todos` の層と、`category` が一致した記憶には当てない。
   `min_ratio` の最上位は、`exclude_ids` で外す前の最上位。既定は `min_weight` = 1（評価で決めた。[EVAL_context.md](EVAL_context.md)）で、`min_score`・`min_ratio` は当てない。

照合は、条件に合う記憶すべてに対して行う。上限は `/search` が5,000件、`/context` が各層2,000件で、応答時間の歯止めにしている。

**上限に近づいたとき**: 照合にかけた候補が上限の 8 割（環境変数 `CANDIDATE_WARN_RATIO`）を超えると、コンテナのログに警告を出し
（同じ種類は 1 時間に 1 回。プロジェクト ID も出す）、`GET /health` の `candidate_pressure` に種類（`search`・`context:global`・
`context:project_recent` など）ごとの件数と上限を載せる（認証なしで読めるので、プロジェクト名は載せない）。セッション開始時の 1 行と
`isac status` にも出る。上限ちょうど（`reached: true`）なら、それより古い・重要度の低い記憶は照合されていない。対応は、
`memory-service/src/core/constants.ts` の `SEARCH_MAX_CANDIDATES` / `CONTEXT_MAX_CANDIDATES` を上げる（イメージを作り直す。応答時間を `/context` の 5 秒の打ち切りと比べて
確かめる）か、古い記憶を整理する。前後は `scripts/eval-context.py --compare` で比べる（[EVAL_context.md](EVAL_context.md)）。

> 以前は、クエリと本文を空白で区切った単語の一致だけで照合していた。日本語の文には空白がほとんど無いため、日本語のクエリはほぼ一致せず、一致0件のときの重要度順の一覧が毎回返っていた。
> また、照合するのは重要度（`/context` は層ごとの並び）の上位の一部だけで、それより下の記憶は一致しても見つからなかった。

#### 要確認の印とフィードバック

古くなった、または食い違っているかもしれない記憶には「要確認」の印（`review_flag: "needs_review"` と `review_reason`）が付く。
印が付いても廃止はしない。`/context` で注入されるときに「⚠️要確認: 理由」と表示され、その話題で作業した人が判断する
（確認の量を「全件」から「使われたものだけ」にする。設計は [DESIGN_auto_summary.md](DESIGN_auto_summary.md) §5）。

- **印が付くとき**: 保存から1年たった決定・知見（`/context` のついでに1時間に1回確かめる。`memory-service/src/routes/context.ts` の `flagAgedMemories`）。`POST /memory/{id}/feedback` で
  `stale` / `wrong` と報告されたとき。
- **確認して問題なければ**: `PATCH /memory/{id}` に `{"review_flag": null}` を送る。確認した時刻が残り、そこから1年は経過年数による印は付かない。
- **古ければ**: 廃止する（`PATCH /memory/{id}/deprecate`）か、新しい記憶で置き換える（`supersedes`）。

```json
POST /memory/{id}/feedback
{"verdict": "stale", "reason": "今のコードは別の方式を使っている", "session_id": "..."}
// verdict: stale（古い）/ wrong（誤り）/ useful（役に立った）。stale / wrong は reason が必須（200文字まで）
```

**操作者（`X-ISAC-Actor` ヘッダ）**: 自動要約のワーカーなど、人に代わって操作するものはヘッダ `X-ISAC-Actor`（例: `auto-summary`）を付ける。
保存・まとめて保存・更新・廃止・フィードバックの監査ログに残り、`GET /auto-changes/summary?since=<ISO 8601>&actor=auto-summary` で
件数（`stored` / `updated` / `deprecated` / `flagged`）と、今要確認の印が付いている記憶の数を返す（1日1行のまとめに使う）。

**見える化と抜き取りの監査**: セッション開始時に `on-session-start.sh` が、直近24時間の自動の変更の件数・要確認の記憶の数・自動要約の失敗の数を
1行で出す（何も無ければ出さない。承認は求めない）。`/isac-memory changes` で一覧、`/isac-memory review` で要確認の記憶、
`/isac-memory audit` で自動の置き換え・印付けを無作為に数件取り出して人が正誤を記録する（`GET /auto-changes/sample` →
`POST /auto-changes/audit`）。`GET /auto-changes/audit-stats` の誤りの率で、自動化の範囲を広げる・絞るかを決める。全体共有（global）への自動の保存・上書きは
`audit_kind: global_stored` として分けて抜き取り・集計する（全プロジェクトの作業に注入されるので、誤りの影響が最も大きい）。

#### PATCH /memory/{id} - 記憶を更新

**リクエスト**:
```json
{
  "content": "新しいコンテンツ",     // 新しいコンテンツ（任意）
  "category": "backend",           // 新しいカテゴリ（任意）
  "tags": ["python", "api"],       // タグを完全に置き換え（任意）
  "add_tags": ["new-tag"],         // 既存タグに追加（任意）
  "remove_tags": ["old-tag"],      // タグを削除（任意）
  "importance": 0.8,               // 新しい重要度（任意）
  "summary": "新しい要約",          // 新しい要約（任意）
  "headline": "新しい見出し",       // 見出し（todo 以外で本文の値を変えるときは必須。それ以外は任意。null・省略は変えない）
  "scenes": ["test"],              // 要る場面を置き換え（任意。空の配列で外す。null・省略は変えない）
  "metadata": {"status": "done"},  // メタデータの更新（既存とマージ、任意）
  "provisional": false,            // 暫定を確定させる（任意）
  "source_ref": "...",             // 根拠の場所（任意）
  "review_flag": null              // 「要確認」の印を外す（null を明示して送ったときだけ）。"needs_review" で付ける（review_reason を添える）
}
```

更新すると、変える前の版が `memory_revisions` に残り、`revision` が 1 増える（`GET /memory/{id}/revisions` で一覧）。

**注意**:
- `tags`と`add_tags`/`remove_tags`は同時に指定しないでください
- todo 以外で本文（`content`）の値を変えるときは、見出し（`headline`）も送る（無いと 422。古い本文の見出しが残らないように）。
  本文が今と同じなら要らない。見出しだけを送って付け直すこともできる（`scripts/backfill-headlines.py` の `apply` はこの形）
- `tags`を指定すると既存のタグは完全に置き換わります
- 最大タグ数は10個です（小文字にして重複を除く。順は入力の順を保ち、先頭の10個が残る）
- **metadata で更新できるのは `status` / `completed_at` / `priority` / `due_date` だけ**。`owner` などの保護フィールドや未知のキーは
  反映せず、応答の `ignored_fields`（例: `["metadata.owner"]`）と `warnings` で知らせる。送ったものが全部反映できないキーで、
  ほかに更新も無ければ 400（`detail.ignored_fields` と `detail.updatable_metadata_keys` つき）。以前は黙って無視して 200 を返していた
- todo の `metadata.status` は `pending` / `done` のどちらか（それ以外は 422）
- **`scope`, `scope_id`, `type`, `source`, `session_id` は変更不可**（イミュータブルフィールド）。これらを送信した場合、無視されて `warnings` フィールドで通知されます
- スコープ変更が必要な場合は `POST /store` の `supersedes` を使って新規作成し旧記憶を廃止してください
- 同じ記憶への更新が同時に来たら、読み直してやり直す（3 回試しても重なり続けたら 409。版の履歴は欠けない）

**レスポンス**:
```json
{
  "id": "abc12345",
  "message": "Memory updated",
  "category": "backend",
  "tags": ["python", "api", "new-tag"],
  "importance": 0.8,
  "revision": 2,
  "provisional": false
}
```

**イミュータブルフィールド送信時のレスポンス例**:
```json
{
  "id": "abc12345",
  "message": "Memory updated",
  "category": "backend",
  "tags": ["python", "api"],
  "importance": 0.8,
  "revision": 2,
  "provisional": false,
  "warnings": ["scope, scope_id, type, source, session_id は変更できません（送信されたフィールドは無視されました）"]
}
```

#### GET /categories - カテゴリ一覧

**レスポンス**:
```json
{
  "categories": ["backend", "frontend", "infra", ...],
  "descriptions": {
    "backend": "サーバーサイド開発",
    ...
  }
}
```

#### GET /tags/{scope_id} - 使用中タグ一覧

**レスポンス**:
```json
{
  "scope_id": "my-project",
  "tags": [
    {"tag": "jwt", "count": 5},
    {"tag": "auth", "count": 3}
  ],
  "total": 10
}
```

#### GET /my/todos - 個人TODO一覧

個人タスク管理機能（`/isac-todo`）で使用するエンドポイント。

**パラメータ**:
- `project_id` (必須): プロジェクトID
- `owner` (必須): オーナー（git config user.email の値）。個人の API キーで呼んだときは使わない（下の「自分の todo」の決め方）
- `status` (オプション): `pending`（未完了）, `done`（完了）, `all`（全て）。デフォルト: `pending`

**レスポンス**:
```json
{
  "project_id": "my-project",
  "owner": "user@example.com",
  "todos": [
    {
      "id": "abc123",
      "content": "Skillsのテスト追加",
      "type": "todo",
      "metadata": {
        "owner": "user@example.com",
        "status": "pending"
      },
      "created_at": "2026-02-05T10:00:00.000000"
    }
  ],
  "count": 1
}
```

**「自分の todo」の決め方**（2026-12-10。実装は `memory-service/src/core/auth.ts` の `myTodosFilter`。`/context` の `my_todos` も同じ）:

| 呼び方 | 返す todo | 応答の `owner` |
|---|---|---|
| 個人の API キー（role が admin のユーザーも） | `created_by` か `metadata.owner` がキーのユーザーのもの。送られた `owner` は使わない（他人を指定しても自分の todo） | キーのユーザー |
| キーなし（認証なしのサーバー）・共有の `ADMIN_API_KEY` | `metadata.owner` が、送られた `owner` と同じもの | 送られた `owner` |

git のメールアドレスは PC やリポジトリごとに変わりうるので、個人を特定できるときは API キーを正とする。これは「自分の todo」の一覧の話で、
記憶を読む権限ではない（他人の todo も、プロジェクトのメンバーなら `/search` や ID で読める）。
設計は [superpowers/specs/2026-12-10-todo-owner-from-api-key-design.md](superpowers/specs/2026-12-10-todo-owner-from-api-key-design.md)。

#### GET /me - キーの持ち主

リクエストの API キーの持ち主を返す。管理画面がログインのときにキーを確かめ、表示（管理者の画面を出すか、書き込みのボタンを出すか）を
出し分けるために使う。認証なし（`REQUIRE_AUTH=false`）でキーを送らない呼び出しは admin として扱う。

```json
{
  "user_id": "alice@example.com",
  "team_id": "t1",
  "role": "member",
  "is_admin": false,
  "is_shared_admin_key": false,
  "projects": [{"project_id": "p1", "role": "viewer"}, {"project_id": "p2", "role": "admin"}]
}
```

- `is_shared_admin_key`: 環境変数 `ADMIN_API_KEY`（共有の管理者キー）で呼んだときだけ `true`。このキーは `users` に行が無いので、
  次の「自分自身を削除・降格できない」の制限の対象外になる
- `projects`: メンバーになっているプロジェクトと、そこでの role（`project_id` の順）

#### GET /memories - 記憶の一覧

管理画面の一覧・絞り込み・ページ送り用。`/search` と違い、点数では並べず**新しい順**（`created_at` の降順）に返す。
読める範囲・期限切れの除外・廃止済みの扱いは `/search` と同じ（読めない記憶は出ない）。

**パラメータ**（すべて任意）:
- `scope` / `scope_id` / `type` / `category`: それぞれで絞り込む（一覧に無い値は 422）
- `tag`: そのタグが付いた記憶（大文字小文字は区別しない。1 つだけ）
- `scene`: その場面が付いた記憶（`design` など 7 つの値。1 つだけ）。`none` は、場面の付け忘れ（場面が無い記憶のうち、暫定と todo を除いたもの）。ほかの値は 422
- `query`: 本文・タグに含まれる語で絞り込む（`/search` と同じ検索語の取り出しと照合。点数では並べない。語が取れなければ絞らない）
- `include_deprecated`: `true` で廃止済みも含める（既定は含めない）
- `limit`: 1〜100（既定 50。範囲の外は 422）
- `offset`: 0 以上（既定 0）

**レスポンス**:
```json
{
  "memories": [...],
  "count": 50,
  "total": 173,
  "next_offset": 50
}
```

- `total`: 条件に合う記憶の総数（ページ送りの全体の件数）
- `next_offset`: 次のページの `offset`。最後のページなら `null`

#### POST /admin/users - ユーザーの作成

管理者だけ。ユーザーを作り、API キーを返す（キーはこの応答でだけ返し、DB にはハッシュだけを置く）。同じ ID のユーザーがいれば 409。

```json
{"id": "alice@example.com", "team_id": "backend-team", "role": "member"}
```

- **ID はメールアドレスの形**（2026-12-05 から）。前後の空白を除き、全体を小文字にしてから検査・保存する（`Alice@Example.com` で作ると
  `alice@example.com` になり、大文字違いで別の利用者は作れない）。形は緩く見る: ローカル部に空白と `@` が無く、ドメインは `.` で区切った
  2 つ以上の空でないラベル（`a.b+tag@sub.example.co.jp` は通り、`alice`・`alice@example`・`alice@.com`・`a@b@example.com` は断る）。
  `/` と `\`（URL のパスで ID を指す管理画面の操作が断られる）と、制御文字・ゼロ幅文字などの見えない文字（見た目が同じ別のユーザーになる）も断る。
  長さは小文字にした後で 128 文字まで。合わなければ 422（`detail[0].msg` が `ID はメールアドレスの形（例: alice@example.com）で指定する`）。
  実装は `memory-service/src/core/user_id.ts`（管理画面の `web/src/lib/users.ts` に同じ検査がある）
- 理由: 後でメールの疎通確認（確認のメールを送る等）を入れるときに、ID をそのまま宛先に使えるようにする準備。
  todo の `owner`（`/isac-todo` は `git config user.email` をそのまま使う）と同じ形になる（個人の API キーなら、サーバーが `owner` をこの ID にし、
  一覧もこの ID で絞るので、git の `user.email` と大文字小文字が違っても `/isac-todo list` に出る）
- **検査するのは作るときだけ**。以前に作った、メールアドレスの形でない ID のユーザー（`alice` など）は、そのまま使える
  （ログイン・読み書き・更新・削除・キーの再発行・プロジェクトのメンバーへの追加）。ID を変える API は無い
- `admin`・`anonymous`（共有の管理者キーとキーなしの呼び出しが記録に使う名前）は、メールアドレスの形でないので作れない
- レスポンス: `{"message": "User created", "user_id": "alice@example.com", "api_key": "isac_...", "warning": "Save this API key - it cannot be retrieved later"}`

#### PATCH /admin/users/{user_id} - ユーザーの更新

管理者だけ。ユーザーの `team_id` と `role`（`admin` / `member` / `viewer`）を変える。どちらか一方だけを送ってもよい（両方とも無ければ 422）。
`team_id` に `null` を送ると、チームから外す。存在しないユーザーは 404。変更は監査ログ（`update_user`）に残る。

```json
{"team_id": "backend-team", "role": "viewer"}
```

- **自分自身の管理者のロールは外せない**: 自分のユーザー ID に、`admin` 以外の `role` を送ると 400。最後の管理者が自分を降格して、
  管理の手段が無くなるのを防ぐ。ただし、共有の `ADMIN_API_KEY` は `users` に行が無い（自分という利用者がいない）ので対象外
- レスポンス: `{"message": "User updated", "user": {"id", "team_id", "role", "created_at", "last_accessed_at"}}`

#### DELETE /admin/users/{user_id} - ユーザーの削除

管理者だけ。利用者と、そのプロジェクトのメンバー情報（`project_members`）を 1 つのトランザクションで消す。
**その人が書いた記憶は消さない**（`created_by` にその ID が残る）。存在しないユーザーは 404。削除は監査ログ（`delete_user`）に残る。
削除した後に**同じ ID の利用者を作り直すと、前の人の記憶の作成者・todo の持ち主（`created_by` か `metadata.owner` がその ID のもの）として扱われる**
（記憶は ID だけで作成者・持ち主を見るため。前の人の記憶を編集・削除できる）。別の人には別の ID を使う。

- **自分自身は削除できない**: 自分のユーザー ID を指定すると 400。共有の `ADMIN_API_KEY` は対象外（`users` に行が無い）
- レスポンス: `{"message": "User deleted", "user_id": "alice@example.com", "removed_memberships": 2}`（`removed_memberships` はメンバーから外れたプロジェクトの数）

#### DELETE /projects/{project_id}/members/{user_id} - プロジェクトのメンバーから外す

管理者か、そのプロジェクトの admin だけ（それ以外は 403）。メンバーでなければ 404。外したことは監査ログ（`remove_project_member`）に残る。

- **プロジェクトの admin は、自分自身もメンバーから外せる**。最後の admin を守る制限は無い（全体の管理者は、プロジェクトの
  admin がいなくなっても操作できるため）。外すと、そのプロジェクトの記憶は読めなくなる（admin のロールが無いので、メンバーを
  戻せるのは全体の管理者だけ）
- レスポンス: `{"message": "Member removed", "project_id": "my-project", "user_id": "alice@example.com"}`

#### GET /export/{project_id} - エクスポート

そのプロジェクトの記憶と、全体共有（global）の記憶を `{"project_id", "memories": [...], "count"}` で返す。メンバーでないプロジェクトは 403。

- **廃止済みの記憶は含めない**（管理画面から別のプロジェクトに取り込むときに、置き換え済みの古い記憶が混ざらないように。
  以前は含めていた）。**期限切れの記憶と暫定（`provisional`）の記憶も含めない**（取り込むと、期限切れの記憶に今日から新しい期限が付いて
  生き返り、書いたセッションでしか使われない暫定の記憶が、確定の記憶として取り込み先の全員の `/context` に入るため）。
  廃止済みなどを含めた全件のバックアップが要るときは、`isac backup`（データベースの写し）か、
  Cloudflare 版なら `wrangler d1 export` を使う（[TEAM_SHARING.md](TEAM_SHARING.md)）
- `memories` の 1 件の形は、`POST /import`・`POST /projects/{project_id}/import` が受け取る形と同じ（見出し `headline`（無ければ `null`）と場面 `scenes`（無ければ `[]`）も入る）

#### POST /projects/{project_id}/import - 新しい記憶として取り込む

管理者だけ。`GET /export` で書き出した記憶を、**新しい記憶として**別のプロジェクトに取り込む（管理画面用）。
`POST /import`（CLI 用）は、書き出した ID・作成者のまま既存の記憶を**上書き**するが、こちらは元の記憶を変えない。

```json
{"memories": [ /* GET /export の memories の 1 件と同じ形 */ ]}
```

- 取り込む記憶は、新しい ID・スコープ `project`・スコープ ID は URL の `project_id` で作る。`source` は `import`、`source_ref` に元の ID を残す。
  作成日時・作成者・タイプ・本文・要約・見出し・場面・重要度・メタデータ・カテゴリ・タグは元のまま。有効期限は、タイプとメタデータから新しく決める
- **見出し**: 無い記憶はそのまま（見出しなしで）入れる。不正な見出し（空・80 文字を超える・改行入りなど）は見出しだけを無しにして記憶は入れ、
  元の ID を `headline_dropped` で知らせる（実際に入れた項目だけ。重複で飛ばした項目は挙げない。無ければこの項目は付かない）。
  見出しの無い記憶には、後で `scripts/backfill-headlines.py` で付ける
- **場面**: 無い記憶はそのまま入れる。不正な場面は場面だけを無しにして記憶は入れる
- スコープが `project` でない記憶（global・team）は飛ばす（`skipped_scope`）。形の合わない項目は飛ばす（`skipped_invalid`）
- **元の ID（`id`）が無い・空・文字列でない項目は飛ばす**（`skipped_invalid`。重複を確かめられず、取り込むたびに増えるため。
  `POST /import` は今までどおり、ID が無ければ作って入れる）
- **重複**: 同じ取り込み先に、同じ元の ID（`source_ref`）で取り込んだ有効な記憶があれば飛ばす（`skipped_duplicate`）。
  同じ本文の中で同じ ID が重なっていても、後のものを飛ばす。同じファイルを 2 回取り込んでも増えない。
  重複の確認は書き込む文の中で行う（`INSERT ... SELECT ... WHERE NOT EXISTS`）ので、同じファイルを同時に取り込んでも二重に入らない
- **長さの上限**: 本文などが「[項目の長さの上限](#項目の長さの上限)」を超える項目は飛ばし、その ID を `skipped_too_long` で知らせる（ID が無い項目は、長さに関係なく `skipped_invalid` に数える）。
  **長すぎて、しかも形も合わない項目は、`skipped_too_long` に数える**（`POST /import` と同じ。`skipped_invalid` には数えない）
- 50 件ずつ書くので、全体は 1 つのトランザクションではない（途中で失敗すると、そこまでの分は入っている）。取り込みは監査ログ（`import_memories_as_new`）に、
  50 件の塊ごとに 1 行残る（`details` にその塊で入れた件数 `imported` と重複で飛ばした件数 `skipped_duplicate`。`skipped_scope`・`skipped_invalid`・
  `skipped_too_long` は最初の塊の行にだけ入る。入れる項目が無ければ 1 行だけ）。塊の書き込みと同じトランザクションで書くので、途中で失敗しても入った分の記録は残る
- `memories` が配列でなければ 422

**レスポンス**:
```json
{"imported": 12, "skipped_duplicate": 0, "skipped_scope": 3, "skipped_invalid": 0, "skipped_too_long": []}
```

見出しを落とした項目があったときは `"headline_dropped": ["<元の ID>", ...]` が付く。

#### 記憶の使われ方の記録と集計（usage）

注入した記憶が、実際に読まれ、使われたかを記録する（2026-12-10。設計は [superpowers/specs/2026-12-10-memory-usage-stage2-design.md](superpowers/specs/2026-12-10-memory-usage-stage2-design.md)。実装は `memory-service/src/routes/usage.ts`）。
Claude が場面で記憶の見出しを引いた発言（`isac-memory-report find`。「[データフロー](#データフロー)」）ごとに、フック（`.claude/hooks/memory-report-send.sh`）が返答の後に裏で送る。要約で見せた発言（`context_mode: summary`）は記録しない。

- **残すもの**: 発言の印・セッション・プロジェクト・利用者・日時、選んだ場面、見せた記憶の ID とどの場面で合ったか、結果（使った・読んで使わなかった・読まなかった）。**プロンプト・返答・記憶の本文・作業内容は残さない。**
  以前の版（言葉で索引を作っていた頃）が送った、索引に出た理由（層・点数・重み・一致した語。`items` の `layer`・`score`・`weight`・`terms`）は、今も受けて残すが、今のフックは送らず、どの集計にも出さない
- **90 日で消す**: `POST /usage/report` のついでに、90 日より古い行を表ごとに 200 行まで消す。記憶そのものには触れない。記憶を消しても、その記憶の使われ方の行は残る（90 日で消える）
- **送るのを止める**: 環境変数 `ISAC_SKIP_USAGE_SEND=1`（フックが送らず、索引の URL にも `?turn=` を付けないので、読んだことも残らない。その設定で出した発言は、ほかのプロジェクトのセッションからも送られない）。送信や記録に失敗しても、作業・記憶の読み取りは止まらない。送れなかった発言は、
  手元（`~/.isac/state/memory-report/`。約 8 日で消える）に残り、次の返答の後かセッションの始めに送り直す
- **`use` の意味は「使うつもりで読んだ」**: Claude の申告で、実際に役立ったとは限らない（試験では、申告 59 件のうち役立ったのは 20 件）。集計の「使った」は割り引いて読み、記憶の重みづけに使うときも割り引く
- 場面で引く注入（index）を使うプロジェクトのデータだけがたまる。別のプロジェクトでためるには、`isac update` の後、そのプロジェクトで `isac init` を流し直す

**`POST /usage/report`**

```json
{"turns": [{"turn": "0a1b2c3d", "session_id": "...", "project_id": "my-project", "status": "reported", "shown_at": "2026-12-10T01:23:45Z",
  "items": [{"memory_id": "abc12345", "outcome": "used", "layer": "project_decisions", "score": 3.2, "weight": 2, "terms": ["認証", "jwt"]}],
  "scenes": ["design", "test"], "matched": [{"memory_id": "abc12345", "scenes": ["design", "test"]}, {"memory_id": "def67890", "scenes": ["extra"]}]}]}
```

- `turns` は 1〜20 件、`items` は 1〜100 件（`matched` があれば 0 件でもよい）、`terms` は 40 個・各 100 文字まで、全体で 1,000,000 バイトまで。形が合わなければ全体を 422 で断る
- `turn` は 8 文字の小文字の 16 進。`status` は `reported`（報告あり）・`forced`（Stop のフックに止められて報告）・`missing`（報告なし）・`interrupted`（中断。返答が終わらなかった）。
  `outcome` は `used`・`skipped`・`unread`・`null`（報告が無く、分からない）。`layer`・`score`・`weight`・`terms` は省略できる（古い版のフックが送った分。今のフックは送らない）
- `scenes`・`matched`（どちらも省略できる）: 場面で記憶を選んだ発言が送る。`scenes` は選んだ場面（9 個まで）、`matched` は場面に合った記憶（500 件まで）と、その記憶が合った場面。
  場面の値は `design`・`build`・`test`・`review`・`release`・`investigate`・`operate` と、言葉で選んだ記憶の `extra`・場面の無い記憶の `none`（計 9 個）。知らない値は落とす（断らない）。
  同じ記憶が `matched` に 2 つあれば 1 つにまとめる。`matched` があるときは `items` は use・skip の分だけでよく（この会話の前の発言で見せた、`matched` に無い記憶でもよい）、空でもよい（空の配列でも `matched` を送れば受ける。`matched` が無くて `items` が空なら 422）
- `matched` のある発言は、`usage_turns.shown` に「`matched` と `items` を合わせた記憶の数」を、`scenes` に選んだ場面（JSON）を残す。`matched` の外の記憶を使った報告があっても、見せた ≧ 読んだ を保つため。無い発言（古い形）は NULL。
  前の発言で見せた記憶をこの発言で使うと、`items` にだけ入る。`/usage/daily`・`/usage/memories` の `used` は増えるが、場面ごとの回数（下）は増えない（その発言では場面で合っていないため）
- 利用者は API キーで決める（送る欄は無い）。利用者・セッション・印が同じ発言は、最初に届いたものだけを残す（送り直しても、別の中身でも、変わらない）
- **場面ごとの回数**（`usage_scene_counts`。`0006_usage_scenes.sql`）: 報告のある発言（`reported`・`forced`）の `matched` を、記憶 × 場面 × 日（日本時間）ごとに足す。
  `shown` は合った発言の数（前に出したので画面に出さなかった分も数える）、`read` は use＋skip、`used` は use。報告の無い発言（`missing`・`interrupted`）は数えない（見たかどうか分からないため）。
  足すのは、その発言がまだ記録されていないときだけ（同じ発言を送り直しても、別の中身でも増えない。今の `usage_items` と同じ守り方）。利用者・セッション・印は持たない。90 日（日付で）より古い行は、報告のついでに 200 行まで消す。
  Docker 版から D1 に移すときは、ほかの `usage_*` と同じく移さない
- 応答は発言ごと: `{"results": [{"turn", "session_id", "result": "accepted" | "rejected", "reason"}]}`。読めないプロジェクトと、`shown_at` が日時でない・90 日より前・1 日より先の発言は `rejected`（記録しない）

**`GET /memory/{id}?turn=<印>`**: その発言で全文を読んだことを記録する。印の形でなければ無視する。`turn` の無い読み取り（管理画面など）は記録しない。

**`GET /usage/daily?project_id=<ID>&days=30`**: 日ごとの合計（古い順。記録の無い日も 0 で返す）。`days` は 1〜90（既定 30。今日を含む）。日は日本時間の、見せた日時で決める。

```json
{"project_id": "my-project", "timezone": "Asia/Tokyo", "days": [{"date": "2026-12-10", "shown": 40, "read": 9, "used": 6, "skipped": 2, "unread": 30, "unknown": 2,
  "read_outside": 1, "turns": {"reported": 8, "forced": 1, "missing": 0, "interrupted": 1}}]}
```

- 数え方は「発言×記憶」（同じ記憶を 2 つの発言で見せたら 2）。`shown` ＝ `used` ＋ `skipped` ＋ `unread` ＋ `unknown`。`turns` は発言の数
- `usage_turns.shown` のある発言（`matched` を送った発言）は、見せた＝`shown`。報告のある発言では「`shown` − 使った − 読んで使わなかった」が `unread`、報告の無い発言では同じ数が `unknown`。`shown` の無い古い発言は、記憶の行（`items`）から数える
- `read`: 全文の読み取りの記録があるものと、読んだと報告したもの（`used`・`skipped`）。`shown` ≧ `read` ≧ `used` がいつも成り立つ。
  `read` には全文の読み取りの記録（`usage_reads`）の分も入るので、報告で `unread` に入れた記憶を実際には読んでいたときは、同じ記憶が `read` と `unread` の両方に数えられ、`read` と `unread` は重なりうる（足して `shown` にはならない）。
  ただし、`matched` を送った発言では、`items` にあるのは use・skip の記憶だけなので、`usage_reads` は数を変えない（`read` ＝ `used` ＋ `skipped`。読んだのに `unread` と報告した記憶は `unread` にだけ数える）。`usage_reads` が効くのは、`shown` の無い古い発言だけ
- `read_outside`: その発言で読んだが、見せた記憶（`find` が出した見出し）に無かった記憶の数。読み取りの記録は、印と利用者の両方が合う発言があるときだけ数える。`shown` の無い発言だけで数える（`matched` を送った発言は、見せた記憶の一覧を `items` に持たないため）

**`GET /usage/memories?project_id=<ID>&days=30&limit=50`**: 記憶ごとの合計。「見せたのに使わなかった回数」（`skipped` ＋ `unread`）の多い順、同じなら `used` の少ない順。`limit` は 1〜200。
記憶の行（`items`）を数えるので、`matched` を送った発言では、使った（`used`）・読んで使わなかった（`skipped`）記憶だけが入り、読まなかった記憶は入らない（`unread` は増えず、`shown` も見せた回数ではなく「使った・読んだ」回数）。
**見せたのに読まれない記憶を探すには、`GET /usage/scenes` を見る**（`shown` が多く `read` が少ないもの）。
消えた・廃止済み・期限切れ・呼んだ人が読めない記憶は出さない（日ごとの合計には数える）。

```json
{"project_id": "my-project", "memories": [{"id": "abc12345", "headline": "...", "type": "decision", "scope": "project",
  "shown": 12, "read": 1, "used": 0, "skipped": 1, "unread": 10, "unknown": 1}]}
```

**`GET /usage/scenes?project_id=<ID>&days=30`**: 記憶 × 場面ごとの合計（`days` は 1〜90、既定 30。今日を含む）。見せた回数（`shown`）の多い順、同じなら記憶の ID・場面の順。
今も有効で、呼んだ人が読める記憶だけ出す。利用者・セッションは返さない。メンバーでないプロジェクトは 403。

```json
{"project_id": "my-project", "scenes": [{"id": "abc12345", "headline": "...", "scene": "design", "shown": 12, "read": 5, "used": 3}]}
```

---

## デプロイメント

### ローカル開発（Docker Compose）

```bash
cd memory-service
docker compose up -d --build
```

**ポート**: 8100（ホスト。既定は `127.0.0.1` だけで待ち受ける）→ 8000（コンテナ）

**データ永続化**: Docker Volume `isac-memory-data` に `/data/memory.db` を保存

**イメージ**: `node:24-bookworm-slim` の 2 段ビルド（1 段目で `src/` を 1 つのファイルにまとめ、2 段目はそのファイルと `migrations/` だけを持つ）。
イメージの中に curl も python も無いので、ヘルスチェックは `node -e "fetch(...)"` で行う（`docker-compose.yml`）。

**起動時のマイグレーション**: 起動のたびに、`migrations/*.sql` のうちまだ当てていないものを番号順に当て（`schema_migrations` 表に記録）、
検索用の列（`tokens`・`content_norm`・`tags_norm`）が空の記憶を埋めてから、リクエストを受け付ける。
Python 版だった頃（v2 まで）のボリュームの `memory.db` も、そのまま開ける（初回の起動時に、足りない列の追加と検索用の列の埋め込みを行う。
記憶が多いと、初回だけ起動に時間がかかる）。コンテナのログに `[migration] ...` と出る。
`project_id` 列の頃（v1）の形式の DB は、そのままでは開けない（起動時にエラーで止まる。「[トラブルシューティング](#トラブルシューティング)」の 8）。

**Cloudflare Workers + D1**: 同じソースを Cloudflare Workers + D1 でも動かせる（`src/entry-worker.ts`・`wrangler.toml`）。デプロイ・データの移行・バックアップの手順は [TEAM_SHARING.md](TEAM_SHARING.md)「6. Cloudflare で動かす」。

### 本番環境へのデプロイ

#### オプション1: 共有サーバー（チーム開発向け）

```yaml
# docker-compose.prod.yml
version: '3.8'

services:
  memory:
    build: .
    ports:
      - "8100:8000"
    volumes:
      - /var/data/isac:/data
    environment:
      - DATABASE_PATH=/data/memory.db
      - REQUIRE_AUTH=true
      - ADMIN_API_KEY=${ADMIN_API_KEY}
    restart: always
```

#### オプション2: Kubernetes

```yaml
# deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: isac-memory
spec:
  replicas: 1  # SQLiteのため1固定
  selector:
    matchLabels:
      app: isac-memory
  template:
    spec:
      containers:
        - name: memory
          image: isac-memory:3.0.0
          ports:
            - containerPort: 8000
          env:
            - name: REQUIRE_AUTH
              value: "true"
          volumeMounts:
            - name: data
              mountPath: /data
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: isac-memory-pvc
```

### 環境変数

| 変数 | デフォルト | 説明 |
|------|-----------|------|
| `DATABASE_PATH` | /data/memory.db | SQLiteファイルのパス |
| `REQUIRE_AUTH` | false | 認証を必須にするか |
| `ADMIN_API_KEY` | (なし) | 管理者APIキー |
| `CORS_ORIGINS` | * | 許可するオリジン |
| `RATE_LIMIT_REQUESTS` | 100 | レート制限（リクエスト数） |
| `RATE_LIMIT_WINDOW` | 60 | レート制限（秒） |
| `CANDIDATE_WARN_RATIO` | 0.8 | 照合の候補が上限のこの割合を超えたら、ログと `/health` の `candidate_pressure` で知らせる |
| `REBUILD_DERIVED_COLUMNS` | (なし) | `true` で起動すると、全記憶の検索用の列（`tokens`・`content_norm`・`tags_norm`）を作り直す。本文やタグを Memory Service を通さずに書き換えた後（Python 版に戻して使った後、`sqlite3` での手作業の後）に 1 回だけ使い、終わったら外す |
| `MIGRATIONS_DIR` | /app/migrations（イメージの既定） | マイグレーションの SQL の場所 |
| `PORT` | 8000 | コンテナの中で待ち受けるポート |

---

## セキュリティ

### 認証・認可

#### 認証フロー

```
クライアント                          Memory Service
    │                                      │
    │  Authorization: Bearer <api_key>     │
    │  または X-API-Key: <api_key>         │
    │─────────────────────────────────────▶│
    │                                      │
    │                            APIキーをハッシュ化
    │                            usersテーブルで検索
    │                                      │
    │◀─────────────────────────────────────│
    │         認証成功 / 401 Unauthorized   │
```

#### ロールと権限

| ロール | 読み取り | 書き込み | 削除 | 管理 |
|--------|---------|---------|------|------|
| admin | ✓ 全て | ✓ 全て | ✓ 全て | ✓ |
| member | ✓ 所属のみ | ✓ 所属のみ | ✓ 自分の記憶のみ | ✗ |
| viewer | ✓ 所属のみ | ✗ | ✗ | ✗ |

認証なし（既定の `REQUIRE_AUTH=false`）でキーを送らない呼び出しは admin として扱う（手元だけで使う前提。`docs/TEAM_SHARING.md`）。

**「所属のみ」の中身**（2026-12 に実装。それまでは読み取りを絞っておらず、どのプロジェクトのメンバーでもない利用者が
`/search`・`/stats` で他のプロジェクトの記憶を読め、`/cleanup`・`/import` も実行できた）:

| スコープ | 読める人 | 書ける人 |
|----------|---------|---------|
| `global` | 全員 | viewer 以外の全員（自動要約がプロジェクトをまたぐ知見を保存するため） |
| `team` | そのチームの人（`users.team_id`） | そのチームの viewer 以外の人（他のチームの `scope_id` は 403） |
| `project` | そのプロジェクトのメンバー（`project_members`。role は問わない） | role が admin / member のメンバー |

| API | 管理者でない利用者への制限 |
|-----|--------------------------|
| `GET /search` | 読める記憶だけを返す（一致が無いときの一覧も同じ） |
| `GET /memory/{id}`・`/revisions`・`POST /feedback` | 読めない記憶は 404（存在しない記憶と区別しない） |
| `GET/POST /context/{project_id}`・`POST /context/{project_id}/find`・`GET /stats/{project_id}`・`GET /my/todos`・`GET /export/{project_id}` | メンバーでないプロジェクトは 403 |
| `POST /usage/report` | 読めるプロジェクトの発言だけ記録する（ほかの発言は `rejected`）。閲覧だけの人も送れる |
| `GET /usage/daily`・`GET /usage/memories`・`GET /usage/scenes` | メンバーでないプロジェクトは 403。利用者ごとの内訳は返さない。記憶ごとの方は、読める記憶だけ |
| `GET /memories` | `GET /search` と同じ範囲（読める記憶だけ）を返す |
| `GET /me` | 自分のことだけ返す（誰でも読める） |
| `DELETE /projects/{project_id}/members/{user_id}` | 管理者か、そのプロジェクトの admin（それ以外は 403） |
| `GET /tags/{scope_id}` | 読める記憶のタグだけを数える |
| `GET /projects`・`GET /projects/suggest` | メンバーのプロジェクトだけ |
| `GET /auto-changes`・`/summary`・`/sample`・`POST /auto-changes/audit` | 読める記憶の変更だけ |
| `POST /cleanup`・`POST /import`・`POST /projects/{project_id}/import` | 管理者のみ（403）。`/import` は ID・作成者を指定して既存の記憶を上書きできるため。`/projects/{project_id}/import` は上書きしないが、プロジェクトに記憶を一括で足すので同じく管理者のみ |
| `PATCH`・`DELETE /admin/users/{user_id}` | 管理者のみ（403）。自分自身の削除と、自分の管理者のロールを外す変更は 400。共有の `ADMIN_API_KEY` は `users` に行が無いので、この制限の対象外 |
| `PATCH`・`DELETE /memory/{id}`・`/deprecate` | 作成者本人か管理者（従来どおり。他人の記憶は 403）。読めない記憶は 404（存在しない記憶と区別しない） |
| `/batch` の廃止・`supersedes`・同じ `key` での上書き | 他人の記憶は廃止・上書きしない（`/batch` は 403 で全体を取り消し、`supersedes` は `skipped_supersedes` に `permission_denied`、key の上書きは 403） |

### 機密情報の保護

**sensitive-filter.sh** が、本文の中の次のような形を検出してマスキング（主なもの）:

- APIキー・トークン（`api_key=...`、`Bearer ...`、各サービスのキーの形）
- パスワード（`password=...`）
- AWSアクセスキー（`AKIA...`）
- データベースURL（`postgres://...`）・資格情報入りの URL
- 秘密鍵の PEM ブロック・JWT

このほかに `post-edit.sh` は、機密ファイル（`.env`, `*.pem`, `credentials.*` など）の編集を記録しない。

- **検出パターンの定義**は `.claude/hooks/sensitive-patterns.json` の 1 か所（全部の一覧もここ）。`sensitive-filter.sh` は、自分のリンクをたどった先のディレクトリの定義を読む。定義が読めない・形が不正なときは、何も出力せず終了 3 で、呼び出し元は保存しない。
- **残る限界**: 先の置き換えが次の一致の頭を食う形（`Authorization: Bearer <JWT>` など）は、sh では検出対象の一部が残る。END の無い秘密鍵は見出しの行だけが置き換わる。TypeScript のマスク（`packages/runtime/src/mask.ts`。試験だけで使い、配布は 3F）は、一部が残る入力を送らない。
- Memory Service は、受け取った内容をマスクしない（呼び出す側で通す）。

**小林（インフラエンジニア）のコメント**:
> 「機密情報が誤ってMemory Serviceに保存されないよう、Hookレベルでフィルタリングしている。
> ただし、これは最後の砦。そもそも機密情報をプロンプトに含めないのがベストプラクティス」

### 監査ログ

すべての操作は監査ログに記録されます:

```sql
SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 10;
```

| カラム | 説明 |
|--------|------|
| user_id | 操作したユーザー |
| action | 操作の種類（store_memory, delete_memory, etc.） |
| resource_type | リソースタイプ（memory, user, team） |
| resource_id | リソースID |
| ip_address | クライアントIPアドレス |
| created_at | 操作日時 |

---

## 運用ガイド

### バックアップ

```bash
isac backup           # ~/.isac/backups/memory-YYYYmmdd-HHMMSS.db.gz に写しを作る
isac backup --list    # 一覧
```

`isac backup`（`.claude/hooks/memory-backup.py`。セッション開始時にも 24 時間ごとに自動で取る）は、動いているコンテナの中の `node`
（`node:sqlite` の `backup()`）で整合した写しを作って取り出す。作り直していない古い（Python 版の）コンテナなら、`python3` で同じことをする。
置き場所・世代の数・ログは [memory-service/README.md](../memory-service/README.md) の「バックアップと戻し方」。

> **動いている間に `memory.db` だけをコピーしない**（`docker cp isac-memory:/data/memory.db ...` や、ボリュームの中のファイルの `cp`）。
> v3.0.0 から SQLite を WAL モードで開くので、直近の書き込みは `memory.db-wal` の側にあり、`memory.db` だけの写しは古いか壊れていることがある。

### リストア

今のデータは上書きされる（先に `isac backup` で今の状態も残しておくこと）。

```bash
gunzip -c ~/.isac/backups/memory-YYYYmmdd-HHMMSS.db.gz > /tmp/restore.db
# サービス停止（コンテナは消さない）
docker compose -f memory-service/docker-compose.yml stop
# バックアップからリストア（前の WAL のファイルを消してから置く。rm -f は必ず実行する。ファイルをコピーするだけなので、イメージは何でもよい）
docker run --rm -v isac-memory-data:/data -v /tmp:/in node:24-bookworm-slim \
  sh -c 'rm -f /data/memory.db-wal /data/memory.db-shm && cp /in/restore.db /data/memory.db'
# サービス再開
docker compose -f memory-service/docker-compose.yml start
rm /tmp/restore.db
```

**`rm -f` は必ず実行する**。最後の停止が強制終了だったとき（`docker kill`、`docker compose stop` が 10 秒で止まらなかったとき、ホストの電源断）は、
ボリュームに前の `memory.db-wal` が残る。残したまま写しを置くと、起動時に古い WAL が写しに混ざり、バックアップより後の記憶が残る（戻っていない）か、
データベースが壊れる。戻っていない場合は、サービスは普通に起動してエラーも出ないので気づけない。普通に止まれば WAL は残らないが、見分けにくいので常に消す。

**戻した後に確かめる**: 整合性の検査が `ok` を返すことと、バックアップより後に保存した記憶が検索に出ないこと。

```bash
docker exec isac-memory node --no-warnings -e 'const {DatabaseSync}=require("node:sqlite");console.log(JSON.stringify(new DatabaseSync("/data/memory.db",{readOnly:true}).prepare("PRAGMA integrity_check").all()))'    # [{"integrity_check":"ok"}] と出ればよい
```

確かめた範囲（✅ と ⚠️）は [memory-service/README.md](../memory-service/README.md) の「バックアップと戻し方」。

### 期限切れデータのクリーンアップ

```bash
# 手動実行
curl -X POST "http://localhost:8100/cleanup"

# 定期実行（cron）
0 3 * * * curl -X POST "http://localhost:8100/cleanup"
```

### 監視

#### ヘルスチェック

```bash
curl http://localhost:8100/health
```

レスポンス:
```json
{
  "status": "healthy",
  "service": "isac-memory",
  "version": "3.0.0",
  "auth_required": false,
  "uptime_seconds": 123.4,
  "candidate_pressure": {},
  "underived_memories": 0
}
```

- `candidate_pressure`: 照合の候補が上限に近づいた種類（無ければ空。「クエリとの照合」の「上限に近づいたとき」）
- `underived_memories`: 検索用の列（`content_norm` など）がまだ埋まっていない記憶の数。ふつうは 0。0 でなければ、その記憶は検索・注入に
  当たらない（Memory Service を通さずに書かれた行）。コンテナを再起動すると起動時に埋める

#### メトリクス収集（推奨）

```bash
# プロジェクト統計（このプロジェクトの記憶 + 全体共有の記憶。廃止済みは include_deprecated=true で含める）
curl http://localhost:8100/stats/my-project
# → {"project_id": "my-project",
#    "stats": {"project/work": {"count": 12, "avg_importance": 0.4}, "global/knowledge": {...}},  // scope/type ごと
#    "total_memories": 30, "by_type": {"work": 12, "knowledge": 18}, "by_scope": {"project": 12, "global": 18}}

# 全プロジェクト一覧
curl http://localhost:8100/projects
```

---

## トラブルシューティング

### よくある問題

#### 1. Memory Serviceに接続できない

**症状**: `curl http://localhost:8100/health` がタイムアウト

**解決策**:
```bash
# コンテナ状態確認
docker ps | grep isac-memory

# 起動していない場合
cd memory-service && docker compose up -d

# ログ確認
docker logs isac-memory
```

#### 2. 記憶が保存されない

**症状**: `/store` API が 400 / 422 エラー

**確認ポイント**:
- `scope` が `team` の場合、`scope_id` は必須
- `type` は `decision`, `work`, `knowledge`, `todo` のいずれか
- `importance` は 0.0〜1.0 の範囲
- `supersedes` は 50 件まで
- todo 以外の記憶は見出し（`headline`）が必須（「[見出し（headline）](#見出しheadline)」。エラーの文に書くことの案内が出る）

#### 3. コンテキストが取得できない

**症状**: `/context` API が空を返す

**確認ポイント**:
- `min_score`・`min_ratio`・`min_weight` を指定していないか（弱い一致は入らなくなる。`min_weight` は省略しても既定の 1 が当たり、重みの合計が 1 未満（部品の語 1 つだけの一致）の記憶は入らない。`0` を送れば入る。落ちた記憶は応答に出ないので、値を確かめるときは、しきい値を `0` にして `debug=true` で呼び、`score`・`weight` を見る）
- クエリに一致する記憶が無ければ、空が正しい動き（`/context` は、一致が無い層を埋め合わせずに空にする。返った記憶があれば、その `matched_terms` で一致した語を見られる。全部の層が空なら、`/search` で語が当たる記憶があるかを確かめる）
- `exclude_ids` で外していないか（同じセッションで注入済みの記憶は、`on-prompt.sh` が外す。もう一度出したいときは、新しいセッションにする・`/clear` する（圧縮の後も数え直す）か、`~/.isac/state/context-injected/<session_id>` を消す。`find` が見出しを出さないのは、`~/.isac/state/memory-seen/<session_id>` に覚えているため）
- `query` パラメータは必須
- プロジェクトIDが正しいか確認: `isac status`
- 記憶が存在するか確認: `curl "http://localhost:8100/search?query=*&scope_id=my-project"`

#### 4. 認証エラー（401）

**症状**: `Authentication required` エラー

**解決策**:
```bash
# 認証が有効になっているか確認
curl http://localhost:8100/health
# → "auth_required": true なら認証必須

# 認証を無効化（開発環境のみ）
# docker-compose.yml で REQUIRE_AUTH=false に設定
```

#### 5. データベースエラー

**症状**: 500エラー、`database is locked`

**解決策**:
```bash
# サービス再起動
docker compose restart

# それでも解決しない場合、DBファイルの権限確認
docker exec isac-memory ls -la /data/
```

#### 6. 書き込みが 409（`ほかの書き込みと重なった。もう一度試すこと`）

**症状**: `/store`・`/batch`・`PATCH /memory/{id}` が 409

同じ記憶・同じ `key` への書き込みが同時に来て、3 回やり直しても重なり続けた。何も書かれていないので、少し待ってもう一度送る。

#### 7. 保存した記憶が検索・注入に出てこない

**確認ポイント**:
- `curl http://localhost:8100/health` の `underived_memories` が 0 か。0 でなければ、検索用の列が埋まっていない記憶がある。
  コンテナを再起動する（起動時に埋める）
- 本文やタグを Memory Service を通さずに書き換えた（Python 版に戻して使った、`sqlite3` で直接書いた）なら、`docker-compose.yml` の
  `environment` に `REBUILD_DERIVED_COLUMNS=true` を足して 1 回起動し、全記憶の検索用の列を作り直す（終わったら外す）

#### 8. 起動しない（コンテナが再起動を繰り返す）

**解決策**: `docker logs isac-memory` を見る。`マイグレーション ... に失敗した` などの起動時のエラーが出ていれば、その内容に従う。
`この DB は古い形式（project_id の列）のまま` と出たら、v1 の頃の DB で、この版では直接は開けない（先に Python 版だった頃の Memory Service で 1 回起動して、今の形式に移す）。

---

## FAQ

### Q: Memory ServiceなしでもISACは使える？

**A**: はい。Memory Serviceが起動していない場合、Hooksは警告を出しますが、Claude Code CLIは通常通り動作します。ただし、過去の記憶を参照する機能は使えません。

### Q: 複数人で同時に書き込んでも大丈夫？

**A**: はい。SQLiteはACID準拠のため、複数人が同時に書き込んでもデータ整合性は保たれます。同じ記憶・同じ `key` への書き込みが重なったときは、読み直して3回までやり直し、それでも重なり続けたら 409 を返します（何も書かれないので、もう一度送ってください）。ただし、大規模チーム（50人以上）では、PostgreSQLへの移行を検討してください。

### Q: トークン数はどのように計算される？

**A**: OpenAIの `cl100k_base` エンコーディングを使用しています（`js-tiktoken` の表を使い、結合は自前。Python 版だった頃の tiktoken と同じ数になります。実装は `memory-service/src/core/tokens.ts`）。これはClaude APIでも近似的に有効です。

### Q: 記憶の重複を防ぐには？

**A**: 現状、自動的な重複検出はありません。同じ内容を複数回保存しないよう、アプリケーション側で制御してください。

### Q: オフラインでも使える？

**A**: Memory ServiceはローカルのDockerコンテナとして動作するため、インターネット接続がなくても使用できます（ローカル開発モード）。

### Q: データをエクスポートして他のツールで使える？

**A**: はい。`/export/{project_id}` APIでJSON形式でエクスポートできます（廃止済み・期限切れ・暫定の記憶は含まれません）。

```bash
curl "http://localhost:8100/export/my-project" > memories.json
```

### Q: どのくらいのデータ量まで対応できる？

**A**: SQLiteの制限は140TBですが、実用的には数万件の記憶までを推奨します。それ以上の場合は、PostgreSQLへの移行を検討してください。

### Q: 古い記憶は自動的に削除される？

**A**: 作業（work）と完了した todo は、有効期限が過ぎると `/cleanup` APIで削除できます。決定（decision）と知見（knowledge）は
削除せず、保存から1年たつと「要確認」の印が付きます（以前は365日で期限切れになり、削除されていた）。印の付いた記憶は、注入されるときに
「⚠️要確認」と表示され、その話題で作業した人が判断します（下の「要確認の印とフィードバック」）。

---

## 付録

### 参考リンク

- [ISAC README](../README.md)
- [CLAUDE.md](../CLAUDE.md)
- [テストガイド](../tests/README.md)

### 更新履歴

| バージョン | 日付 | 変更内容 |
|-----------|------|----------|
| 3.0.0 | 2026-12-03 | TypeScript（Hono + Node 24 + `node:sqlite`）に書き直し。API の形は変えていない。スキーマを `migrations/*.sql` に移し、検索用の列を追加。`/docs`・`/openapi.json` は廃止 |
| 2.2.0 | 2026-02-05 | todoタイプ追加、/my/todosエンドポイント追加、metadata更新機能追加 |
| 2.1.0 | 2026-02-02 | カテゴリ・タグ機能追加、自動タグ付け |
| 2.0.0 | 2026-02-02 | マルチテナント対応、スコープ追加 |
| 1.0.0 | 2026-01-01 | 初版リリース |

---

*このドキュメントは10人の専門家（田中、山田、佐藤、伊藤、鈴木、高橋、渡辺、中村、小林、加藤）による議論を経て作成されました。*

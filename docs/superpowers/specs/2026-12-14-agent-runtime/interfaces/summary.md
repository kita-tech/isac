# IF-03　会話の読み出し、モデル呼び出し、記憶の出自

[目次](../README.md) · [Phase 5](../05-summary.md) · [現行ワーカー](../../../../../.claude/hooks/auto-summary-worker.py)

## 保存元の表現（Phase 1 から使用）

サービスの既存列を使う。次は Codex からの明示保存で、Runtime が [IF-01](operations.md) の入力に加える値の例。

```json
{
  "source": "agent:codex",
  "scope": "project",
  "scope_id": "demo",
  "metadata": {
    "isac_origin": {"v": 1, "agent": "codex", "method": "explicit"}
  }
}
```

| 経路 | source | agent / method | 扱い |
|---|---|---|---|
| 単発 CLI | `agent:cli`、`agent:claude-code`、`agent:codex` | 起動元 / `explicit` | 保存操作の出所。内容の決定者・真偽を表さない。`metadata.isac_origin` は Runtime が生成し、呼び出し元からの `metadata` は受け付けない |
| MCP | `agent:mcp` | `mcp` / `explicit` | ホストの自己申告を本人確認に使わない |
| 自動要約 | `auto-summary` を維持 | 会話のホスト / `auto-summary` | 要約に使ったモデルと会話したホストを区別 |
| 既存 Hook・過去の記録 | 変更しない | 不明は不明 | 推測で埋めない |

- `method:"explicit"` は「呼び出し元が保存の操作を明示的に行った」ことだけを表す（2026-12-14 確定）。人がその内容を確かめた・承認したことは意味しない。決定（`decision`）や人の承認として扱わない。
- `created_by` は API が認証した主体。`X-ISAC-Actor` は監査上の補足で、自動要約では従来どおり `auto-summary`。利用者 ID や決定の承認をモデルに生成させない。人が決めたことを表す操作は既存の明示フローに限る。
- `metadata` 全体は UTF-8 JSON で 2,048 バイトまで。既存データの一括移行は不要。既存の key を更新すると metadata が置換されるため、追記だけを目的に過去の記憶を上書きしない。
- [is_ai_written](../../../../../.claude/hooks/auto-summary-worker.py) は `auto-summary` と `hook:` で始まるものを自動整理の対象とする。`agent:` は自動置換の対象に加えない。モデルが自己申告した属性で分類を広げない。

## 会話の差分（Phase 5）

以下は言語に依存しない論理型を TypeScript 風に記したもの。初期実装は既存の Python ワーカー内で同じ入出力を使える。

```ts
type Cursor = { format: string, generation: string, position: string }
type Entry = {
  ref: string
  role: "user" | "assistant" | "tool"
  origin: "human" | "headless" | "unknown"
  text: string
  edit: boolean
}
type Delta = {
  entries: Entry[]
  next: Cursor
  humanSession: boolean
  complete: boolean
}
type Job = {
  v: 1
  sessionRef: string
  transcriptRef: string
  trigger: "stop" | "pre-compact" | "session-end" | "catchup"
}
```

`readDelta(job, cursor | null) → Delta` の呼び出し元がロックを保持する。`sessionRef` は [IF-02](events.md) の参照。`transcriptRef` は Adapter が許可したログを指す。モデルや記憶の本文からパスを選ばない。

- Claude では従来の `processed_lines` を起点とし、ログ上の位置を `position` に表現する。内容を抽出しない行も原本の行数で数える。`humanSession` はセッション全体で判定し、今回の差分だけで判断しない。
- 末尾の書きかけは `complete:false` とし、`next` は最後の確定した境界。未完了部分を飛ばさず、最終確定を保留する。切り詰めや差し替えで `generation` が変わったら別ログへの誤適用を避けて保留し、診断を出す。
- 新しい形式では次位置の確定は保存・必要な後処理が済んでから。旧形式を扱う経路は従来の行数・間引き・確定マーカーの試験を維持する。試験データに実ログをコピーしない。

## モデルの入出力

```ts
type ModelRequest = {
  task: "summarize" | "reconcile" | "verify"
  prompt: string
  evidence: "none" | "read-only-repo"
  timeoutMs: number
}
type ModelResult = {
  text: string
  usage?: { inputTokens?: number, outputTokens?: number }
}
```

`generate(request) → ModelResult` はモデルを 1 回呼ぶ。Provider は実行方法・終了コード・応答の外枠・トークン数の変換を受け持つ。タイムアウト、起動失敗、不正な応答を空の成功と区別する。未計測のトークン数を 0 として集計しない。プロンプト・候補・モデルの生出力をログに残さない。

| task | 出力を検証する現行関数 | 反映できる内容 |
|---|---|---|
| summarize | `parse_memories` | `memories` の topic・本文・見出し・種類・分類・場面・検索語。保存可能な種類は knowledge / work に制限 |
| reconcile | `parse_judgments` → `decide_actions` | 対象案と候補 ID を照合し古い記憶の引用を確認。same は重複の見送り、extends / unrelated は置換なし、overturns / stale は検証候補 |
| verify | `parse_verdicts` → `evidence_ok` | 照合役の理由を渡さず、同意と引用の実在が両方ある場合だけ AI の古い記憶の置換、または人の記憶の要確認を許可 |

要約・照合はツールなし。検証のみ、許可されたリポジトリ内の読み取りを許す。モデル側でその制約を満たせない場合は置換・印付けを見送る。新規 Provider は明示的に設定したものだけを使い、障害時に別の送信先を選ばない。API への書き込みはワーカーが担当する。

## 書き込みと再開

- `source=auto-summary`、`key=auto-summary:{session_id}:{topic}`（topic は `^[a-z0-9][a-z0-9-]{0,39}$`）、`session_id` は IF-02 と共通。キーごとの scope・type を維持。Claude の既存のキーは変えない。新ホストの自動要約は project 限定から開始する。
- `POST /batch` に `operations` を最大 50 件ずつ送る。拒否位置が明確な 4xx は該当案だけを外し、現行の上限に従う。認証・通信障害や位置不明時は失敗を残す。`provisional` の解除はそのセッションの自動要約のみに限定。
- 部分成功後に失敗した場合は書き込み済みの key、revision、後処理の進捗を照合する。同じ key の再保存は改訂を増やし得る。反映の有無が不明な置換やフィードバックを無条件には再送せず、保留して確認する。処理済みの行を増やしただけで成功と判定しない。

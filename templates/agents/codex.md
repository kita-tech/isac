### Codex からの呼び方

要求は JSON 1 つにして、標準入力で渡す。結果は標準出力の JSON 1 つで返る。

```sh
isac memory --json --agent codex
```

`echo` は使わず、`printf` で渡す。

```sh
printf '%s\n' '{{FIND_EXAMPLE}}' | isac memory --json --agent codex
```

### 接続について

- ISAC は Codex の設定（`~/.codex/config.toml`）を自動では変えない。
- Codex の実行環境（sandbox）によっては、Memory Service に接続できないことがある。Codex CLI 0.177.4 では、名前付きの権限プロファイルで読み取りとネットワークを許可すると接続できることを確かめた。
  `[permissions.<名前>.filesystem]` の `":root" = "read"` と、`[permissions.<名前>.network]` の `enabled = true` を設定し、`codex sandbox -P <名前>` か Codex の権限プロファイルの設定で使う。
- 上の確認は 0.177.4 だけのもの。ほかの版や設定は Codex の文書を見る。

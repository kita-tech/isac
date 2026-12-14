### Codex からの呼び方

要求は JSON 1 つにして、標準入力で渡す。結果は標準出力の JSON 1 つで返る。

```sh
isac memory --json --agent codex
```

`echo` は使わず、引用符つきのヒアドキュメントで渡す（JSON の中に `'` があっても壊れない）。

```sh
isac memory --json --agent codex <<'EOF'
{{FIND_EXAMPLE}}
EOF
```

### 接続について

- ISAC は Codex の設定（`~/.codex/config.toml`）を自動では変えない。
- Codex の実行環境（sandbox）によっては、Memory Service に接続できないことがある。名前付きの権限プロファイルで読み取りとネットワークを許可すると接続できることを確かめた。
  `[permissions.<名前>.filesystem]` の `":root" = "read"` と、`[permissions.<名前>.network]` の `enabled = true` を設定し、`codex sandbox -P <名前>` か Codex の権限プロファイルの設定で使う。
- 注意: この確かめた設定は、Codex がファイルシステム全体（API キーのある `~/.isac/config.yaml` を含む）を読め、接続先の制限なくネットワークを使える設定である。分かったうえで使うこと。ファイルシステムや接続先を絞った設定は未検証。
- 確認した版・条件は ISAC の README の「Codex で使う」を見る。ほかの版や設定は Codex の文書を見る。

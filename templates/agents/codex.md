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

- ISAC は Codex の設定を変えない。届かないときも、Codex の設定や権限を変えるよう利用者に求めない。
- Codex の実行環境（sandbox）から Memory Service に届かないと、`isac memory` は `UNAVAILABLE` を返す。そのときは記憶を使わずに作業を続け、記憶を使えなかったことを利用者に伝える。
- 接続の設定のしかたは、ISAC の README の「Codex で使う」にある。

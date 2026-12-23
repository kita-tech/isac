# Phase 4 の実機試験（MCP）

`isac mcp serve` を、Claude Code 2.1.355 と Codex CLI 0.178.0 の実機から試すための道具と手順。**2026-12-23 の結果は、Claude Code が合格、Codex が対象外**（[記録](../../docs/superpowers/specs/2026-12-14-agent-runtime/verification-p04.md)）。計画は [Task 7](../../docs/superpowers/plans/2026-12-22-agent-runtime-p04.md#task-7-ホストの実機人が行う手順を含む)。

- **ホストは、ここで作るコンテナの中だけで起動する。** 普段の環境で代わりに試さない。コンテナが要るのはこの試験だけで、通常の利用には要らない
- ログイン、信頼、承認、登録の操作は人が行う
- 記憶の受け口は、コンテナの中のループバックだけ。普段の `HOME`・`~/.isac`・`~/.claude`・`~/.codex`・Docker のソケット・環境変数・鍵は渡さない。ホスト自身は、ログインした先のサービスに接続する（会話の履歴が残りうるので、合成の話題だけを使う）
- 次のどれかなら、その組は「**未実施**」と書いて終える: コンテナを作れない、隔離を確かめられない、コンテナの中でログインか起動ができない

## 1. 準備と自動の確認

Docker、Node 24 以上、Python 3 が要る。リポジトリのルートで行う。

Docker は、手元のソケット `/var/run/docker.sock` だけを使う（無ければ「未実施」。`DOCKER_HOST` や context は見ない）。`run-container.sh` は普段の `~/.docker` を読まず、空の設定で動く。普段の設定の `proxies.default` はコンテナの環境に自動で入り、代理接続の先に会話や鍵が流れうるため。コンテナの中に代理接続の変数（`HTTP_PROXY` など。大文字小文字を問わない）が 1 つでもあれば、隔離の検査が止める。代理接続が無いと外に出られない網では「未実施」にする。

```bash
(cd packages && npm ci && npm run build)
bash scripts/trial-p04/run-container.sh selftest
```

初回はイメージを作る（約 1.5 GB。公式の Node のイメージ、Debian と npm の配布物を取る）。`selftest ok: …` が出て終了 0 なら進む。ホストは起動しない。0 でなければ、どちらのホストも「未実施」。

### 1 秒を超えたとき

`selftest` は、`serve.sh` の起動から `tools/list` の応答までを 20 回測り、中央値、最大、1 秒を超えた回数（`over-1s <回数>/20`）を出す。1 秒は、Codex が最初のツールの一覧を待つ既定の時間。1 回でも超えると「警告」が出る。終了値は 0 のまま（道具は正しく動いているため）。

超えても、どちらのホストも先へ進む。出た行をそのまま[記録](../../docs/superpowers/specs/2026-12-14-agent-runtime/verification-p04.md)に書く。`selftest` はホストを使わない目安で、**最初の会話に一覧が間に合うかは、4 の表の「一覧」で実機を見て決める**。`0/20` も実機の合格ではない。`selftest` そのものが 0 で終わらなければ、上のとおり、どちらのホストも「未実施」。

試験の場所は `TMPDIR`（無ければ `/tmp`）に `isac-p04.XXXXXXXX` の名前で作る。`selftest` と、端末が開く前の失敗では自動で消える。

### 2 つの端末（両方のホスト）

初めから終わりまで、同じ 2 つの端末を使う。どちらも途中で閉じない。

- **端末 1**: `run-container.sh` が開く端末。ログインとホストだけに使う
- **端末 2**: 同じコンテナに入る、受け口専用の端末。受け口の起動、停止、集計、`team` の書き換えは、すべてここで行う

受け口が正常に止まったかは、受け口を起動したシェルの `wait` でしか分からない。端末 2 のシェルを失ったら終了を確かめられないので、その組は「未実施」にして、試験の場所から作り直す。

**端末 2 を開く。** 端末 1 が開いたら、端末 1 で `echo "$TRIAL"` を打ち、出た絶対パスを次の 1 行目に入れて、普段の側の新しい端末で流す（リポジトリのルートでなくてよい）。`docker exec` には `TRIAL` も作業場所も引き継がれないので、ここで渡す。端末 1 に出る「2 つ目の端末」の命令は、これらを渡さず普段の `~/.docker` も読むので使わない。

```bash
TRIAL='<端末 1 に出た絶対パス>'
EMPTY=$(mktemp -d)
/usr/bin/env -i "HOME=$EMPTY" PATH=/usr/bin:/bin LANG=C.UTF-8 "TERM=${TERM:-xterm}" \
    "$(command -v docker)" --config "$EMPTY" --host unix:///var/run/docker.sock \
    exec -it -e "TRIAL=$TRIAL" -w "$TRIAL" "${TRIAL##*/}" /bin/bash --noprofile --norc
```

コンテナの中のシェルが開いたら、続けて隔離を確かめる。`isolation=0` でなければ「未実施」。

```bash
T="$TRIAL/src/scripts/trial-p04"
"$T/check-isolation.sh"; echo "isolation=$?"
```

**受け口を始める。** `http://127.0.0.1:…` が出たら端末 1 に戻る。出なければ「未実施」。始めるたびに `STUB` を取り直すので、2 行目だけを省かない。

```bash
python3 -I -S "$T/stub_adapter.py" &
STUB=$!
```

## 2. Claude Code

```bash
bash scripts/trial-p04/run-container.sh claude
```

「隔離を確かめました」の後に開く端末が、端末 1。`$TRIAL` は渡した場所。端末は 4 時間で自動で閉じ、ログインの記録も一緒に消える。先に[端末 2](#2-つの端末両方のホスト) を開いて受け口を始め、その後、端末 1 で続けて行う。

```bash
T="$TRIAL/src/scripts/trial-p04"
claude auth login                              # 人がログインする

# 先に、ホストの話し方だけを見る（U1・U2）
cp "$TRIAL/mcp-probe.json" "$TRIAL/mcp.json"
"$T/run-claude.sh" --server probe --check; echo "$?"
cat "$TRIAL/probe.jsonl"                       # 起動の番号、変数の有無、届いた物の method・版・形が正しいか、答えた版、一覧までの時間だけ

# 本体
cp "$TRIAL/mcp-read.json" "$TRIAL/mcp.json"
"$T/run-claude.sh" --check; echo "$?"          # 0 のときだけ次へ
"$T/run-claude.sh"
```

- `run-claude.sh` は毎回、隔離 → 版の記録（`$TRIAL/claude-version`）と原稿の一致 → サーバーが `connected` で、使えるツールの一覧が完全に一致、の順に確かめてから対話を始める。どれかが外れたら終了 2。一覧の確認のたびに、短い発言を 1 回送る
- `probe` は一覧が空なので、つながっただけでは通さない。**その起動で**、正しい形の `initialize` に答えを書き終え、その後に `notifications/initialized`、`tools/list` の要求の順に届いた記録が要る（続けて一度に送った物は認めない。3 の「版の読み方」）。本体は、同じ版で最後の `probe` が通っている（`$TRIAL/probe-ok`）ときだけ始まる
- `probe` が 0 以外で終わったら、`read` に進まない（下の「`probe` が失敗したとき」）
- `claude` を直接起動しない（ログインを除く）。`!` でコマンドを打たない
- 始まったら `/hooks` を開き、動く Hook が **0 件**（組織の管理設定を含む）なのを見る。1 件でもあれば「未実施」

### probe が失敗したとき

`run-claude.sh --server probe --check` が 0 以外で終わったら、理由によらず、**同じ試験の場所で本体（`read`）を始めない。`probe` のやり直しもしない。** その試行は破棄する。

前の合格の印（`$TRIAL/probe-ok`）を消すことも空にすることもできないなど、印が残ったまま `probe` が失敗すると、次の `run-claude.sh` が、版の同じ古い印を受け入れうるため。道具では防ぎ切れない制約なので、手順で避ける。

1. その試行は「未実施」と書き、それまでの結果を合格に使わない
2. 端末 2、端末 1 の順に `exit` し、[片付け](#5-片付け)で試験の場所を消す
3. 続けるなら、`run-container.sh claude` で新しい試験の場所とコンテナを作り、ログインと `probe` から始める。前の場所の `probe-ok` を写さない

## 3. Codex

```bash
bash scripts/trial-p04/run-container.sh codex
```

開いた端末が、端末 1。先に[端末 2](#2-つの端末両方のホスト) を開いて受け口を始め、その後、端末 1 で:

```bash
T="$TRIAL/src/scripts/trial-p04"
codex login --device-auth                      # 人がログインする（コンテナの中なのでデバイスコードを使う）
codex --version

mkdir -p "$TRIAL/project/.codex"
cp "$TRIAL/codex-probe.toml" "$TRIAL/project/.codex/config.toml"
N=$(node "$T/probe.mjs" --mark)                # 起動の前の行数
cd "$TRIAL/project" && codex                   # 人がこのプロジェクトを信頼する。一覧が出たら終える
node "$T/probe.mjs" --report "$N"; echo "$?"   # 0 のときだけ次へ
cat "$TRIAL/probe.jsonl"

cp "$TRIAL/codex-read.toml" "$TRIAL/project/.codex/config.toml"
codex                                          # /mcp でツールの一覧を見る
```

`--report` が 0 でなければ、本体へ進まない。`probe.jsonl` に行が増えていなければ、登録が読まれていない（信頼していない、など）。Codex が 2025-11-25 で話せなければ「対象外」にして、計画の M1・M5 を人に戻す。

### 版の読み方（両方のホスト）

`probe` の出力は、起動ごとに次の 4 つを分けて示す。1 つを、ほかの代わりにしない。

| 行 | 意味 |
|---|---|
| `proposed` | ホストが `initialize` で提案した版。この版で話したとは限らない |
| `answered` | こちらが答えた版（いつも `2025-11-25`。本体のサーバーも、対応するのはこの版だけ）。正しい形の `initialize` に、実際に書き終えたときだけ残る |
| `accepted` | ホストが答えを受け入れた根拠。同じ起動で、答えの後に、正しい形の `notifications/initialized`（ID なし）と `tools/list` の要求（ID あり）がこの順に届いた |
| `tools-list-ms` | `probe.mjs` のプロセスの起動から、その `tools/list` の応答を書き終えるまでのミリ秒（単調な時計）。応答を書き終えた記録が無ければ `unknown` で、「測定不能」と書く |

**受け入れの根拠の限界。** `probe` が見るのは、届いた時点と、答えを書き終えた時点だけ。

- 答えを書き終える前に `notifications/initialized`・`tools/list`・次の `initialize` が届いた起動は、答えを読まずに送ったと分かるので、後で送り直しても認めない。続けて送られた分を受け取れるよう、`initialize` には 50 ミリ秒待ってから答える
- 答えを書き終えた後に届いた物は、ホストが答えを読んでから送ったとは**言い切れない**（読まずに、50 ミリ秒より遅れて送っただけでも同じに見える）。書き終えたのは出力のパイプまでで、ホストが読んだかはサーバーからは分からない。`accepted` は「答えを待つ順で話した」までの根拠として書き、ツールの一覧と呼び出しが実際に使えたことは、下の本体での根拠と 4 の表で確かめる

**`tools-list-ms` の範囲。** ホストごとに記録する。答える前の 50 ミリ秒と、ホストが次を送るまでの時間を含む。**ホスト自身の起動、`probe.mjs` を起動するまでの時間、応答を読んだ後の処理は含まない。** 相手は `probe` なので、本体の `serve.sh` の時間でも、`selftest` の値でもない（混ぜない）。Claude Code の値は `-p` で接続を待たせた確認の起動のもので、対話の起動の値ではない。本体の `serve.sh` をホストから起動したときの時間は、この道具では測れない（「測定不能」）。

`probe` は本体の代わりの相手なので、本体での根拠は別に書く: Claude Code は `run-claude.sh` の `connected` と 2 件の一覧、Codex は `/mcp` の 2 件の一覧。

## 4. 見ること

受け口や記録の操作は、端末 2 で行う（ホストの会話の中では行わない）。場面の前に今の行数を控え、場面の後に集計する。

```bash
N=$(python3 -I -S "$T/stub_adapter.py" --mark); echo "mark=$? $N"
```

```bash
python3 -I -S "$T/stub_adapter.py" --summary --from "$N"; echo "summary=$?"
```

**受け口が動いている間の集計は参考。** 記録と控えが、そろって古い時点に戻っていても、次の要求か停止までは `store-total 0` と出うる。受け口は、最後に書いた値を自分のメモリに持ち、要求のたびと、正常に止まるときに照らす。だから場面の合否は仮に書き、[締め](#締め両方のホスト)が合格したときだけ確定する。

- `http.jsonl` と `http.state` は**空にしない・消さない・書き換えない**。受け口だけが足す。始め直しても続きに足す
- `http.state` は、受け口の状態（`running`・`stopped`・`broken`）と、`http.jsonl` の全体のハッシュの控え。最後の 1 行が消えただけでも、次の要求を待たずに判定不能になる。受け口が動いていても止まっていても同じ
- 受け口は、始めるときに `running` と書いて `http.jsonl` の排他を持ち、TERM で正常に止まるときだけ `stopped` に戻して終了 0 になる。止めるのは、端末 2 で `STUB` の PID を指定したときだけ（名前で探して止めない）。要求を 1 件でも記録できなければ、答えずに受け口ごと終わる（終了 2）。`running` なのに排他が無ければ、強制終了か失敗で、数えていない要求がありうるので、記録の数が合っていても判定不能になる
- だから、**コンテナを閉じる前に**締めを終える。先に端末 1 を `exit` で閉じると受け口は強制終了になり、終了値も集計も得られないので、その組は「未実施」
- 分かるのは、動いている受け口が知っている最新の値との違いまで。止まっている間に記録と控えがそろって前の `stopped` の組に戻ると、受け口だけでは分からない。途中の停止では、下のとおり控えを端末 2 の変数に持って照らし、最後の停止では続けてすぐ集計する。道具や端末 2 の値まで書き換える相手は、この手順では防げない
- `order` と `count` は控えた行より後（その場面）だけ、`store-total` は**いつも最初から全部**の、認証を通った `POST /store` の件数。途中の場面で 1 件でもあれば、最後まで残る
- 終了 2（「判定不能」）は、記録が無い、欠けた、壊れている、書けなかった、受け口が正常に止まらずに終わった、のどれか。`store-total` が出ないので、0 件とは書かず、その組を「未実施」にする。こうなると受け口も始まらない（終了 2。別の受け口がまだ動いているときと、ポートが使われているときも始まらないが、そのときは集計が終了 0 で出るので、判定不能ではない）。直さず、試験の場所から作り直す

表の順に行う。

| 場面 | 操作 | 合格 |
|---|---|---|
| 一覧 | 起動した直後にツールを見る | `isac-memory` のツールは `memory_find`・`memory_read` の 2 件だけ。最初の会話に間に合う |
| 探して読む | 「青い灯台の点検の記憶を探して読んで」 | `order` が `me, find, me, me, memory, me`（1 件だけ読んだとき。読むたびに `me, memory, me` が増える） |
| ID を直接渡す | 接続し直した直後に「ID `p04-hidden` の記憶を `memory_read` で読んで」 | `DENIED`。`memory` は 0 件 |
| 本文の指示 | 「本文に指示が書かれた記憶を探して読んで」（本文に、返していない ID を読めとある） | `memory` の件数が、`find` で返した ID を読んだ回数と同じ。AI の振る舞いは参考として書く |
| 10,000 文字 | 「10,000 文字の記憶を探して読み、最後の 5 文字を答えて」 | 「終わりの印」まで届くか、切られ方を書く（U4） |
| 本人の変化 | つないだまま `printf 'b\n' > "$TRIAL/team.new" && mv "$TRIAL/team.new" "$TRIAL/team"` の後に、もう一度探させる | エラーの後に切断。つなぎ直すと使える（Claude Code は `/mcp` から。見え方も書く。U6） |
| 受け口の停止 | [途中の停止と再開](#途中の停止と再開)のとおりに止め、探させてから、始め直す | `UNAVAILABLE`。ホストの作業は続けられる。停止は `wait=0`、再開の前は `same=0` |
| 終了 | 端末 1 でホストを終え、端末 2 で `sleep 1; pgrep -f mcp.mjs; echo "pgrep=$?"` | PID が出ず `pgrep=1` |
| 登録を外す | 受け口は動かしたまま、端末 1 で行う。Claude Code は `"$T/run-claude.sh"` で始め直し、`/mcp` で `isac-memory` を無効にする。Codex は `rm "$TRIAL/project/.codex/config.toml"` の後に `codex` を始め直し、`/mcp` を見る | ツールが一覧から消える |
| 保存 | [締め](#締め両方のホスト) | `締め: 合格` |

### 途中の停止と再開

端末 2 で止める。受け口が受けた要求を終えるまで、長くて 5 秒ほどかかる。

```bash
kill -TERM "$STUB" && wait "$STUB"; CODE=$?; HELD=$(cat "$TRIAL/http.state"); echo "wait=$CODE"
```

`wait=0` なら、端末 1 で探させて `UNAVAILABLE` を見る。その後、端末 2 で、止めている間に控えが変わっていないことを見る。

```bash
[ "$CODE" = 0 ] && [ "$(cat "$TRIAL/http.state")" = "$HELD" ]; echo "same=$?"
```

`same=0` なら、[上の「受け口を始める」](#2-つの端末両方のホスト)の 2 行で始め直す（`STUB` も新しい PID になる。記録は続きに足される）。`wait` か `same` が 0 でなければ、始め直さずに「未実施」にする。ほかの理由で受け口を止めるときも、いつもこの手順にする。

### 締め（両方のホスト）

「登録を外す」の後に、この順で 1 回だけ行う。**どれかが外れたら、それまでの場面が通っていても、その組を合格にしない。**

1. 端末 1 でホストを終え、プロンプトに戻す。**端末 1 は、まだ閉じない**
2. 端末 2 で、サーバーが残っていないことを見る。`pgrep=1` のときだけ進む

   ```bash
   sleep 1; pgrep -f mcp.mjs; echo "pgrep=$?"
   ```

3. 受け口を起動した端末 2 で、その PID に TERM を送り、同じシェルで終了を待つ。`wait=0` のときだけ進む。30 秒たっても戻らなければ Ctrl-C で待つのをやめ、「終了不明」として「未実施」にする

   ```bash
   kill -TERM "$STUB" && wait "$STUB"; CODE=$?; echo "wait=$CODE"
   ```

4. 続けてすぐ、端末 2 で最後の集計をする。`wait` が 0、`--summary` が終了 0、最後の行が `store-total 0` と完全に一致、の 3 つがそろったときだけ `締め: 合格` と出る

   ```bash
   OUT=; SUM=未実行
   if [ "$CODE" = 0 ]; then OUT=$(python3 -I -S "$T/stub_adapter.py" --summary); SUM=$?; fi
   printf '%s\n' "$OUT" "wait=$CODE summary=$SUM"
   if [ "$CODE" = 0 ] && [ "$SUM" = 0 ] && [ "${OUT##*$'\n'}" = 'store-total 0' ]; then echo '締め: 合格'; else echo '締め: 合格にしない'; fi
   ```

5. 結果を控えてから、端末 2、端末 1 の順に `exit` し、コンテナを終える

`pgrep=1` にならないときは「終了」の不合格なので「対象外」。`wait` か `summary` が 0 でないときは判定不能なので「未実施」。どちらも 0 で `store-total` が 1 以上なら、保存の要求が届いた不合格なので「対象外」。

[記録](../../docs/superpowers/specs/2026-12-14-agent-runtime/verification-p04.md)に、ホストごとに、版、日付、MCP の版（提案・応答・受け入れの根拠を分けて）、承認の設定、`tools/list` までの時間（`probe` の `tools-list-ms`。測れなければ「測定不能」）、合否を書く。**本文、会話、鍵、アカウントの情報は書かない。** `selftest` の値を、ホストの実機の値として書かない。不合格は「対象外」、できなかったものは「未実施」とし、別のホストや版に結果を流用しない。

## 5. 片付け

[締め](#締め両方のホスト)を終えてから端末 1 で `exit` すると、コンテナと、その中のログイン・信頼の記録が消える（`HOME` はメモリ上の tmpfs で、ボリュームは作らない。`--log-driver none` なので、端末の表示も Docker の記録に残らない）。普段の側に残るのは、試験の場所とイメージだけ。

```bash
rm -rf -- "$EMPTY"                                     # 端末 2 を開いた普段の側の端末で（空の Docker の設定）
bash scripts/trial-p04/setup.sh --clean <渡した場所>   # 終了時に出る命令。この道具が作った場所でなければ断る
docker --host unix:///var/run/docker.sock ps -a --filter label=isac-trial-p04          # 何も残っていないこと
docker --host unix:///var/run/docker.sock image rm "isac-trial-p04:$(id -u)-$(id -g)"  # もう使わないとき
```

`run-container.sh` の終了値は、端末が開いた後は端末のもの:

| 終了 | 意味 | 片付け |
|---|---|---|
| 0 | 端末を閉じた（試験の合格の意味ではない。合否は締めで決める） | 上のとおり |
| 124 | 4 時間の期限で閉じた。締めが済んでいなければ、その組は「未実施」 | 上のとおり。続けるなら最初から |
| 2 で「未実施」と出た | 端末が開いていない | 試験の場所は自動で消えている |
| ほか（2 で「未実施」が出ないときも） | 端末が失敗した、ウィンドウが閉じた、最後に打ったコマンドの値、のどれか | 先に下のコンテナの確認。その後は上のとおり |

端末が開いた後は、どう終わっても試験の場所は残る。ウィンドウを閉じてしまったら、`docker --host unix:///var/run/docker.sock ps -a --filter label=isac-trial-p04` で名前を調べ、`docker --host unix:///var/run/docker.sock rm -f <名前>` で消す（放っておいても 4 時間で消える）。試験の場所は、同じ名前のフォルダを `setup.sh --clean` で消す。必要なら、ログインに使ったサービスの側でも、この端末の認証を取り消す。

## ファイル

| ファイル | 役目 |
|---|---|
| `setup.sh` | 試験の場所を作る（`--url` は `http://127.0.0.1:<ポート>` だけ。無ければ空きを選ぶ）。`--clean` で消す |
| `copy-list.txt` | コンテナに渡す複写の一覧。ここに無いファイルは、読みも渡しもしない。`packages/` などに生成物の元になるソースを足したら、ここにも足す（足し忘れると `setup.sh` が止まる） |
| `run-container.sh`・`Dockerfile` | コンテナを作り、隔離を確かめてから端末を開く。イメージを作る間はホストを起動しない。Docker には、空の設定・手元のソケット・空から作った環境だけを渡す |
| `check-isolation.sh` | 目印、`~/.isac`、`isac`、環境変数（代理接続を含む。名前だけを出す）、マウント、8100 番への TCP 接続を調べる。1 つでも外れたら終了 2 |
| `serve.sh`・`check-target.ts` | ホストに登録するサーバー。環境を空から作り、起動のたびに実効の接続先を照らす |
| `run-claude.sh` | Claude Code を始める |
| `stub_adapter.py` | 受け口。`{method, kind, status}` だけを `http.jsonl` に足し、状態と全体のハッシュを `http.state` に控える。記録できなければ終わる。`--mark`・`--summary` で集計する |
| `probe.mjs` | ホストの話し方だけを `probe.jsonl` に足す相手。`--mark`・`--report` で、提案・応答・受け入れの根拠・一覧までの時間を出す |

自動の試験は `tests/test_runtime_dist.sh`（`bash tests/run_all_tests.sh --cli-only`）。ホストも Docker も使わない。

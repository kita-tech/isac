# 検証: Memory Service を Cloudflare Workers + D1 に載せられるか

Memory Service（Python + FastAPI + SQLite、Docker）を Cloudflare に載せると、サーバーを別に用意せずに済む。
載るかどうかを、`/store`・`/context` 相当を **TypeScript 版**（`ts/`）と **Python Workers 版**（`py/`）で作って確かめた。
本番の実装ではない（認証・権限・予算内の切り詰めなどは省いた）。2026-12-03 実施。

## 結論

- **Python Workers には載せない**。照合が TypeScript 版の約 10 倍遅く、候補 400 件でも無料プランの CPU 上限（10 ms）を超える。
  `tiktoken` も使えず、D1 の呼び出しにも癖がある。
- **TypeScript への書き直しなら載る**。照合は Python 版と結果が一致し、今の Docker 上の Python より速い。
- **無料プランで足りるのは、記憶が 1 プロジェクト 1,000 件くらいまで**。それを超えると、D1 の読み取り行数（1 日 500 万行）と
  CPU 時間（10 ms）の両方が先に効く。その場合は有料プラン（月 5 ドル）で足りる。
- 書き直すなら、**トークン数は保存時に数えて列に持つ**（今は読むたびに候補の全件を数え直している。Workers ではここが桁違いに重い）。

## 測った結果

候補は `/context` が読む記憶の数（全体共有 200 件 + プロジェクトの決定・作業・知見）。時間はローカルの Workers 実行環境（workerd）で
15 回の中央値、往復だけの時間（約 4 ms）を引いた値。

| 候補 | クエリ | TS: DB 読み | TS: 照合 | TS: 全体 | Python Workers: DB 読み | Python Workers: 照合 | Python Workers: 全体 | D1 が読んだ行 |
|---|---|---|---|---|---|---|---|---|
| 400 件 | 短い（6 字） | 4.7 ms | 0.6 ms | 8.3 ms | 13.1 ms | 11.7 ms | 26.3 ms | 826 |
| 400 件 | 長い（1,557 字） | 4.8 ms | 3.4 ms | 11.0 ms | 13.5 ms | 21.2 ms | 38.8 ms | 828 |
| 1,200 件 | 短い | 14.4 ms | 0.6 ms | 17.8 ms | 33.1 ms | 29.5 ms | 66.0 ms | 2,424 |
| 1,200 件 | 長い | 13.4 ms | 8.5 ms | 24.1 ms | 31.2 ms | 66.4 ms | 100.8 ms | 2,436 |
| 3,000 件 | 短い | 42.5 ms | 1.9 ms | 45.6 ms | 82.3 ms | 76.4 ms | 165.8 ms | 8,419 |
| 3,000 件 | 長い | 38.8 ms | 18.7 ms | 61.8 ms | 82.0 ms | 161.0 ms | 247.9 ms | 8,437 |

- ✅ **照合の一致**: TS 版・Python Workers 版とも、`memory-service/text_match.py` と順位・スコア・一致した語が 15 通りすべて一致
  （候補 30 / 300 / 2,000 件 × クエリ 5 種。`bench/bench.py parity`）。
- ✅ **トークン数の一致**: `js-tiktoken` と Python の `tiktoken`（cl100k_base）は 305 件すべて一致。
- ✅ **トークン数を読むたびに数えると遅い**: TS 版で候補 400 件 374 ms、1,200 件 1,090 ms、3,000 件 2,650 ms（1 件あたり約 0.9 ms）。
  保存時に数えて列に持てば上の表の時間になる。
- ✅ **バンドルの大きさ**: TS 版は `js-tiktoken` 込みで gzip 後 2,513 KiB。
- ✅ **素の Python（今の実装）の照合**: 候補 400 件 6.6〜12.0 ms、1,200 件 21〜37 ms、3,000 件 55〜96 ms。TS 版はこの 10 分の 1 以下。
  `text_match.py` の冒頭の「1,000 件で数ミリ秒」は、この計測では成り立たなかった（1,200 件で 21 ms 以上）。

## 無料プランの枠との関係

| 枠（無料） | 効き方 |
|---|---|
| CPU 10 ms / リクエスト | TS 版の照合だけなら候補 1,200 件・長いクエリで 8.5 ms。3,000 件・長いクエリは 18.7 ms で超える |
| D1 の読み取り 500 万行 / 日 | `/context` 1 回が候補の約 2 倍の行を読む。候補 400 件で 1 日約 6,000 回、1,200 件で約 2,000 回、3,000 件で約 590 回まで |
| D1 の書き込み 10 万行 / 日 | `/context` のたびに、選んだ記憶のアクセス記録を 7〜16 行更新する。1 日約 6,000〜14,000 回まで |
| バンドルの大きさ | gzip 後 2,513 KiB。無料プランの上限は 3 MB（⚠️この上限は記憶によるもので、公式ページでは未確認） |

有料プラン（月 5 ドル）は CPU が既定 30 秒、D1 の読み取りが月 250 億行なので、どれも問題にならない。

## ⚠️ 確かめていないこと

- **本番の CPU 時間**: ローカルの実行環境は CPU の上限を掛けず、CPU 時間も測れない。上の時間は手元のマシンでの経過時間。
  Cloudflare 上の実際の CPU 時間は、デプロイして確かめる必要がある（アカウントが要る）。
- **「DB 読み」の内訳**: ローカルでは D1 が同じプロセスの SQLite なので、SQL の実行時間も含む。本番では SQL の実行は Worker の CPU に
  数えられないが、結果の受け取りと JSON の解析は数えられる。その割合は分からない。
- **起動の遅さ（コールドスタート）**: 特に Python Workers（Pyodide）。ローカルでは測れない。
- **FastAPI を Python Workers で動かすこと**: 試していない。照合だけで上限を超えたので、先に進めなかった。
- **読み取り行数を減らせるか**: 候補の約 2 倍を読んでいる。索引の張り方で減らせる可能性がある。
- **残りの API**（認証・権限・版の履歴・自動整理・取り込みなど）の移植の手間。既存の API テスト（`tests/test_memory_service.py`、303 件）は
  HTTP 越しに `BASE_URL` を叩く形なので、書き直した実装にそのまま向けて確かめられる。

## Python Workers で引っかかった点

- 素の `wrangler dev` では動かない（`No module named 'workers'`）。`uv` と `pywrangler` が要る。
- D1 の `bind` に Python の `None` を渡すと JS の `undefined` になる。JS の `null` に直して渡す。
- D1 の `batch` に Python から文の一覧を渡す書き方は、2 通り試してどちらも失敗した（内包表記で作ると borrowed proxy が破棄される。
  JS の配列で渡すと SDK の引数変換で落ちる）。検証では 1 件ずつ保存した。
- `tiktoken` は Rust の拡張で、Pyodide に無い。検証では文字数 ÷ 4 で代用した。

## 動かし方

```bash
bash run.sh up                                         # Docker で両方を起動（:8787 が TS、:8788 が Python Workers）
python3 bench/make_data.py                             # リポジトリの日本語ドキュメントの段落から記憶 5,400 件を作る
python3 bench/bench.py seed   http://localhost:8787    # 投入
python3 bench/bench.py parity http://localhost:8787    # Python 版との照合の一致
python3 bench/bench.py time   http://localhost:8787 --token-modes stored,tiktoken
bash run.sh down
```

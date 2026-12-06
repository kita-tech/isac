#!/usr/bin/env python3
"""
記憶の注入を「見出し＋ID」にする試作（使い捨て）: 索引の注入文の組み立てと、claude -p の
stream-json から「引いた記憶」を読み取る関数。

このファイルを読み込んでも副作用は無い（eval-context.py を読み込むだけ）。

使い方（先に scripts/trial-memory-headlines.py で ~/.isac/eval/headlines.json を作っておく）:
  python3 scripts/trial-memory-index.py run --version idx-plain [--limit N] [--jobs 4]
    [--cases FILE] [--headlines FILE]
結果は eval-context.py --save と同じ形（label = 版の名前、mode = "trial"）で ~/.isac/eval/results/ に残る。
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path
from contextlib import contextmanager
from typing import Any, Callable, Iterator
from urllib.parse import parse_qs, unquote, urlparse

_spec = importlib.util.spec_from_file_location("eval_context_for_index", Path(__file__).resolve().parent / "eval-context.py")
_ec = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_ec)

REPO_ROOT = Path(__file__).resolve().parent.parent
CLAUDE_TIMEOUT = 300    # claude -p 1 回の時間切れ（秒）
MAX_TURNS = 6
# claude -p は cwd がリポジトリなので、プロジェクトの .claude/settings.json の許可（git・gh・curl・chmod など）も効く。
# ケースのプロンプトには作業の指示も入っているので、ブランチ・PR・ファイル・Memory Service を変えうるものを止める。
# どれもパターンで止めるだけで、安全の境界ではない
DISALLOWED_TOOLS = [
    "Bash(git:*)", "Bash(gh:*)", "Bash(curl:*)", "Bash(chmod:*)", "Bash(rm:*)", "Bash(mv:*)",
    "Edit", "Write", "NotebookEdit",
    # 共有の記憶への書き込み（POST・PATCH など）になる isac-curl の形
    # （--data-urlencode は -G の GET 検索に使うので止めない）
    "Bash(isac-curl * -X *)", "Bash(isac-curl * --request *)", "Bash(isac-curl * -d *)",
    "Bash(isac-curl * --data *)", "Bash(isac-curl * --data-raw *)", "Bash(isac-curl * --json *)",
    "Bash(isac-curl * -F *)", "Bash(isac-curl * --form *)",
    "Bash(isac-curl * -T *)", "Bash(isac-curl * -K *)",
    # フラグが先頭に来る形（* が空に当たらない場合に備える）
    "Bash(isac-curl -X *)", "Bash(isac-curl --request *)", "Bash(isac-curl -d *)",
    "Bash(isac-curl --data *)", "Bash(isac-curl --data-raw *)", "Bash(isac-curl --json *)",
    "Bash(isac-curl -F *)", "Bash(isac-curl --form *)",
    "Bash(isac-curl -T *)", "Bash(isac-curl -K *)",
    # 値をくっつけた形・= でつないだ形と、ほかの書き込みのフラグ（途中と先頭）
    "Bash(isac-curl *-XPOST*)", "Bash(isac-curl *-XPATCH*)", "Bash(isac-curl *-XDELETE*)", "Bash(isac-curl *-XPUT*)",
    "Bash(isac-curl *--data=*)", "Bash(isac-curl --data=*)",
    "Bash(isac-curl *--request=*)", "Bash(isac-curl --request=*)",
    "Bash(isac-curl *--json=*)", "Bash(isac-curl --json=*)",
    "Bash(isac-curl *--data-binary*)", "Bash(isac-curl --data-binary*)",
    "Bash(isac-curl *--data-ascii*)", "Bash(isac-curl --data-ascii*)",
    "Bash(isac-curl *--upload-file*)", "Bash(isac-curl --upload-file*)",
    "Bash(isac-curl *--config*)", "Bash(isac-curl --config*)",
    "Bash(isac-curl *-d'*)", "Bash(isac-curl *-d\"*)", "Bash(isac-curl *-d@*)", "Bash(isac-curl *-d{*)",
    "Bash(isac-curl -d'*)", "Bash(isac-curl -d\"*)", "Bash(isac-curl -d@*)", "Bash(isac-curl -d{*)",
    # Bash を広く許す代わりに、外へ書ける・別のコードを動かせる入口を止める（使い捨ての worktree で流す）
    "Bash(python:*)", "Bash(python3:*)", "Bash(node:*)", "Bash(npx:*)", "Bash(npm:*)",
    "Bash(wget:*)", "Bash(nc:*)", "Bash(ssh:*)", "Bash(scp:*)", "Bash(docker:*)", "Bash(sqlite3:*)",
    "Bash(isac:*)", "Bash(bash:*)", "Bash(sh:*)", "Bash(zsh:*)", "Bash(eval:*)", "Bash(sudo:*)",
    "Bash(perl:*)", "Bash(ruby:*)",
    # 別のコマンドを包んで動かす形（env curl ... などで上の禁止をくぐらないように）
    "Bash(env:*)", "Bash(xargs:*)", "Bash(command:*)", "Bash(exec:*)",
]
# /isac-memory スキルのコマンドは複数行（cd・変数代入・isac-curl）なので Bash(isac-curl:*) では通らない。
# Bash 全体を許し、上の禁止で書き込みを止める
ALLOWED_TOOLS = ["Bash", "Read", "Grep", "Glob"]

VERSIONS = ("idx-plain", "idx-strong", "idx-all", "idx-must")

GUIDE_PLAIN = "関係しそうな記憶の索引。要るものは全文を読める。"
GUIDE_STRONG = (
    "これは関連する記憶の索引である。作業を始める前に、要るものを必ず全文で読み、"
    "索引に無いものは検索せよ。"
)

# 「必ず確認して、取捨選択の結果を報告して」の版（idx-must）。確かめることと、選んだ結果の報告を義務にする
GUIDE_MUST = (
    "これは今の発言に関係しうる記憶の索引である。返答や作業を始める前に、必ず索引を確認し、"
    "今の作業に要る記憶を選んで全文で読め。そのうえで、返答の最初に取捨選択の結果を報告せよ"
    "（読んだ記憶と読まなかった記憶の ID ごとに、使う・使わないとその理由を 1 行で。要る記憶が無ければ「要る記憶なし」と書く）。"
)

HEADER = "## 📇 記憶の索引"

# /memory/<id> の ID。区切りの文字で止め、/memory/<id>/feedback のような下の道は数えない
_MEMORY_RE = re.compile(r"/memory/([^\s\"'/?|;&)><`]+)(?=[\s\"'?|;&)><`]|$)")
_SEARCH_RE = re.compile(r"/search\?([^\s\"']+)")
_SEARCH_ANY_RE = re.compile(r"/search(?![\w/-])")
_DATA_QUERY_RE = re.compile(
    r"--data-urlencode[=\s]+(?:\"query=([^\"]*)\"|'query=([^']*)'|query=([^\s|;&)><`\"']*))"
)
# 記憶の呼び出しとみなすのは isac-curl / curl を呼ぶ Bash だけ（grep "/search" などは数えない）
_CURL_RE = re.compile(r"(?<![\w-])(?:isac-)?curl(?![\w-])")


def build_index_text(version: str, ids: list[str], headlines: dict[str, str], memory_url: str) -> str:
    """索引の注入文を作る。見出しの無い ID は飛ばし、1 件も無ければ空文字を返す。

    idx-strong は強い言い方、idx-must は確認と取捨選択の結果の報告を義務にする言い方（idx-plain と idx-all は同じ案内）。
    """
    rows = [f"- {headlines[i]} (id: {i})" for i in ids if i in headlines]
    if not rows:
        return ""
    guide = {"idx-strong": GUIDE_STRONG, "idx-must": GUIDE_MUST}.get(version, GUIDE_PLAIN)
    how = (
        f'全文: isac-curl "{memory_url}/memory/{{id}}"\n'
        f'探す: isac-curl "{memory_url}/search?query=...&scope_id=isac&fallback=false&limit=5"'
    )
    return "\n".join([HEADER, *rows, "", guide, how]) + "\n"


def estimate_tokens(text: str) -> int:
    """注入文のトークン数のおおよそ（文字数 ÷ 2）。

    索引の文は日本語が多く、cl100k_base では日本語 1 文字がおおむね 1 トークン前後、英数字は数文字で 1 トークンなので、
    その間を取った粗い見積もり。Python 側に tiktoken は無く、eval-context.py にも見積もりの関数は無いため。
    base（/context）の total_tokens（サービスが数えた記憶のトークン）との比較は目安にしかならない。
    """
    return len(text) // 2


def _is_failed_read(block: dict) -> bool:
    """/memory の tool_result が読めなかった結果か（is_error、または id の無い {"detail": ...} の 404 の本文）"""
    if block.get("is_error") is True:
        return True
    try:
        body = json.loads(_result_text(block.get("content")))
    except (ValueError, TypeError):
        return False
    return isinstance(body, dict) and "detail" in body and "id" not in body


def _search_hits(block: dict) -> list[str]:
    """/search の tool_result から memories[].id を出す（JSON でなければ何も出さない）"""
    if block.get("is_error") is True:
        return []
    try:
        body = json.loads(_result_text(block.get("content")))
    except (ValueError, TypeError):
        return []
    mems = body.get("memories") if isinstance(body, dict) else None
    if not isinstance(mems, list):
        return []
    return [m["id"] for m in mems if isinstance(m, dict) and isinstance(m.get("id"), str)]


def _result_text(content: Any) -> str:
    """tool_result の content（文字列または text ブロックの配列）を文字列にする"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            b.get("text", "") for b in content if isinstance(b, dict) and isinstance(b.get("text"), str)
        )
    return ""


def parse_stream(lines: list[str], known_ids: set[str]) -> dict:
    """claude -p --output-format stream-json の行から、引いた記憶などを読み取る。

    - read_ids: Bash の `/memory/<id>` の ID。その tool_result がエラー（is_error）や 404 の本文
      （id の無い {"detail": ...}）なら数えない。結果の無い呼び出しも数えない。/memory の結果の本文の中の ID は見ない
    - search_hit_ids: /search の tool_result を JSON として読み、memories[].id だけを数える（読めなければ何も数えない）
    - pulled_ids: read_ids と search_hit_ids を合わせたもの（結果が出た順・重複なし）
      どれも known_ids に無い ID は数えない
    - searched / queries: /search を呼んだか、その query（URL デコード済み）
    - model: system/init の model。tokens: result の usage の
      input_tokens + output_tokens + cache_creation_input_tokens + cache_read_input_tokens
      （キャッシュ分も実際に処理された入力なので含める）。turns: num_turns。
      result_subtype: result の subtype（"success"・"error_max_turns" など。result が無ければ None）
    - has_init / has_result: system/init・result の行があったか
    JSON でない行は黙って飛ばす。
    """
    pulled: list[str] = []
    reads: list[str] = []
    hits: list[str] = []
    queries: list[str] = []
    searched = False
    model: str | None = None
    tokens = 0
    turns = 0
    subtype: str | None = None
    has_init = has_result = False
    search_ids: set[str] = set()  # 結果を読む /search の tool_use の id
    pending_reads: dict[str, list[str]] = {}  # /memory を読む tool_use の id → 読んだ ID
    var_reads: dict[str, list[str]] = {}  # /memory/$変数 を読む tool_use の id → コマンドに書かれた既知の ID
    calls: list[str] = []  # isac-curl / curl を呼んだ Bash のコマンド（先頭 300 文字。あとで数え直すため）

    def add(i: str, into: list[str]) -> None:
        if i not in known_ids:
            return
        if i not in into:
            into.append(i)
        if i not in pulled:
            pulled.append(i)

    for line in lines:
        try:
            ev = json.loads(line)
        except (ValueError, TypeError):
            continue
        if not isinstance(ev, dict):
            continue
        typ = ev.get("type")
        if typ == "system" and ev.get("subtype") == "init":
            has_init = True
            model = ev.get("model") or model
        elif typ == "result":
            has_result = True
            u = ev.get("usage") or {}
            tokens = sum(int(u.get(k) or 0) for k in (
                "input_tokens", "output_tokens",
                "cache_creation_input_tokens", "cache_read_input_tokens"))
            turns = int(ev.get("num_turns") or 0)
            subtype = ev.get("subtype") if isinstance(ev.get("subtype"), str) else None
        elif typ in ("assistant", "user"):
            content = (ev.get("message") or {}).get("content")
            if not isinstance(content, list):
                continue
            for b in content:
                if not isinstance(b, dict):
                    continue
                if typ == "assistant" and b.get("type") == "tool_use" and b.get("name") == "Bash":
                    cmd = (b.get("input") or {}).get("command") or ""
                    if not _CURL_RE.search(cmd):
                        continue
                    calls.append(cmd[:300])
                    ids = [unquote(m.group(1)) for m in _MEMORY_RE.finditer(cmd)]
                    if any(i.startswith("$") for i in ids):
                        # for id in a1 b2; do isac-curl ".../memory/$id"; done の形。コマンドに書かれた既知の ID を候補にし、
                        # 結果の本文に "id": "<ID>" が出たものだけを読めたと数える（tool_result を見るときに絞る）
                        cands = [t for t in re.findall(r"[0-9A-Za-z_-]+", cmd) if t in known_ids]
                        var_reads[b.get("id")] = list(dict.fromkeys(cands))
                        ids = [i for i in ids if not i.startswith("$")]
                    if ids:
                        pending_reads[b.get("id")] = ids
                    if _SEARCH_ANY_RE.search(cmd):
                        searched = True
                        search_ids.add(b.get("id"))
                        for sm in _SEARCH_RE.finditer(cmd):
                            q = parse_qs(urlparse("x?" + sm.group(1)).query).get("query")
                            if q:
                                queries.append(q[0])
                        for dm in _DATA_QUERY_RE.finditer(cmd):
                            queries.append(next(g for g in dm.groups() if g is not None).strip())
                elif typ == "user" and b.get("type") == "tool_result":
                    tid = b.get("tool_use_id")
                    if tid in pending_reads and not _is_failed_read(b):
                        for i in pending_reads[tid]:
                            add(i, reads)
                    if tid in var_reads and b.get("is_error") is not True:
                        text = _result_text(b.get("content"))
                        for i in var_reads[tid]:
                            if re.search(r'"id"\s*:\s*"' + re.escape(i) + '"', text):
                                add(i, reads)
                    if tid in search_ids:
                        for i in _search_hits(b):
                            add(i, hits)
    return {"pulled_ids": pulled, "read_ids": reads, "search_hit_ids": hits,
            "searched": searched, "queries": queries, "model": model, "tokens": tokens, "turns": turns,
            "result_subtype": subtype, "has_init": has_init, "has_result": has_result, "calls": calls}


def hook_settings(version: str, text_path: Path) -> dict:
    """索引の文（text_path）を cat で注入するフックだけの settings。
    idx-all はセッション開始（SessionStart）、ほか（idx-plain・idx-strong・idx-must）は毎プロンプト（UserPromptSubmit）に入れる"""
    event = "SessionStart" if version == "idx-all" else "UserPromptSubmit"
    cmd = "cat '" + str(text_path).replace("'", "'\\''") + "'"
    return {"hooks": {event: [{"hooks": [{"type": "command", "command": cmd}]}]}}


def claude_command(settings_path: Path) -> list[str]:
    """claude -p の引数。--allowedTools は可変長なので最後に置き、-- で閉じる（プロンプトは標準入力）"""
    return ["claude", "-p", "--settings", str(settings_path), "--permission-mode", "dontAsk",
            "--output-format", "stream-json", "--verbose", "--max-turns", str(MAX_TURNS),
            "--disallowedTools", *DISALLOWED_TOOLS,
            "--allowedTools", *ALLOWED_TOOLS, "--"]


@contextmanager
def trial_worktree(repo: Path, run: Callable = subprocess.run) -> Iterator[Path]:
    """claude -p を流す使い捨ての git worktree（detached HEAD）を作り、抜けるときに必ず消す"""
    tmp = Path(tempfile.mkdtemp(prefix="trial-wt-"))
    os.chmod(tmp, 0o700)
    wt = tmp / "wt"
    try:
        run(["git", "-C", str(repo), "worktree", "add", "--detach", str(wt), "HEAD"],
            capture_output=True, text=True, check=True)
        yield wt
    finally:
        run(["git", "-C", str(repo), "worktree", "remove", "--force", str(wt)],
            capture_output=True, text=True)
        run(["git", "-C", str(repo), "worktree", "prune"], capture_output=True, text=True)
        shutil.rmtree(tmp, ignore_errors=True)


def _run_case(version: str, case: dict, headlines: dict[str, str], base: str, run: Callable,
              cwd: Path = REPO_ROOT) -> dict:
    """1 ケースを流す。/context の評価の結果を、引いた記憶などで上書きして返す"""
    r = _ec.evaluate_case(base, case)
    if "error" in r:
        return r
    ctx_ids = list(r.get("injected_ids") or [])
    offered = list(headlines) if version == "idx-all" else ctx_ids
    known = set(headlines) | set(ctx_ids) | set(r.get("search_ids") or [])
    index_text = build_index_text(version, offered, headlines, base)
    tmp = Path(tempfile.mkdtemp(prefix="trial-index-"))
    try:
        os.chmod(tmp, 0o700)
        text_path, settings_path = tmp / "index.txt", tmp / "settings.json"
        text_path.write_text(index_text, encoding="utf-8")
        settings_path.write_text(json.dumps(hook_settings(version, text_path)), encoding="utf-8")
        env = dict(os.environ, ISAC_AUTO_SUMMARY_WORKER="1")
        p = run(claude_command(settings_path), input=case["prompt"], capture_output=True, text=True,
                env=env, cwd=str(cwd), timeout=CLAUDE_TIMEOUT)
        parsed = parse_stream((p.stdout or "").splitlines(), known)
        # --max-turns に達すると終了コード 1（result の subtype が error_max_turns）になる。
        # そのときも途中までに引いた記憶は数える。init も result も無いときだけ失敗にする
        if p.returncode != 0 and not (parsed["has_init"] or parsed["has_result"]):
            raise RuntimeError(f"claude -p が失敗した（終了コード {p.returncode}）: {(p.stderr or '')[-300:]}")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    memories = dict(r.get("memories") or {})
    for mid in parsed["pulled_ids"]:
        if mid in memories:
            continue
        code, m = _ec.http_json("GET", f"{base}/memory/{urllib.parse.quote(mid)}")
        if code == 200 and isinstance(m, dict):
            memories[mid] = m.get("content") or ""
    pulled = parsed["pulled_ids"]
    live = [m for m in r.get("expected") or [] if m not in (r.get("stale") or []) and m not in (r.get("provisional") or [])]
    # /context の選び方ではなく、モデルが引いた記憶で測り直す（summarize がこの試作の結果を表すように）
    r.update({"injected": [m for m in live if m in pulled], "missed": [m for m in live if m not in pulled],
              "in_top5": [m for m in live if m in pulled[:_ec.TOP_K]],
              "ranks": {m: pulled.index(m) + 1 for m in live if m in pulled}, "tiers": {},
              "injected_count": len(pulled)})
    # total_tokens は注入した索引の文の見積もり（base の /context の total_tokens と同じく「注入した量」）。
    # claude -p 全体の使用量は claude_tokens に分ける
    r.update({"injected_ids": pulled, "read_ids": parsed["read_ids"], "search_hit_ids": parsed["search_hit_ids"],
              "offered_ids": offered, "model": parsed["model"],
              "searched": parsed["searched"], "queries": parsed["queries"],
              "result_subtype": parsed["result_subtype"], "turns": parsed["turns"], "calls": parsed["calls"],
              "total_tokens": estimate_tokens(index_text), "claude_tokens": parsed["tokens"],
              "memories": memories})
    return r


def run_version(version: str, cases: list[dict], headlines: dict[str, str],
                run: Callable = subprocess.run, jobs: int = 4,
                on_progress: Callable[[list[dict]], None] | None = None,
                cwd: Path = REPO_ROOT) -> list[dict]:
    """版 1 つを全ケースで流す（並列。結果はケースの順）。1 ケースの失敗は "error" に残して続ける。

    on_progress があれば、1 ケース終わるごとに、終わったケースの結果（ケースの順）を渡して呼ぶ（途中の保存用）。
    """
    if version not in VERSIONS:
        raise ValueError(f"知らない版: {version}")
    base = _ec.memory_url()

    def one(case: dict) -> dict:
        try:
            return _run_case(version, case, headlines, base, run, cwd)
        except Exception as e:  # noqa: BLE001 1 ケースの失敗で全体を止めない（時間切れ・起動失敗など）
            return {"name": case.get("name", ""), "prompt_key": _ec.prompt_key(case.get("prompt", "")),
                    "session": case.get("session", ""), "order": case.get("order", 0),
                    "error": f"{type(e).__name__}: {e}"}

    done: list[dict | None] = [None] * len(cases)
    ex = ThreadPoolExecutor(max_workers=max(1, jobs))
    try:
        futures = {ex.submit(one, c): i for i, c in enumerate(cases)}
        for fut in as_completed(futures):
            done[futures[fut]] = fut.result()  # KeyboardInterrupt などはここで上に出る
            if on_progress is not None:
                on_progress([r for r in done if r is not None])
    finally:
        ex.shutdown(wait=True, cancel_futures=True)
    return [r for r in done if r is not None]


def save_results(version: str, results: list[dict], cases_file: Path, params: dict,
                 path: Path | None = None) -> Path:
    """eval-context.py --save と同じ形で結果を残す（ファイルは 600。一時ファイルに書いて置き換える）。

    path を渡すとそのファイルに上書きする（途中の保存で同じファイルを書き直すため）。
    """
    out = {"at": datetime.now().isoformat(timespec="seconds"), "label": version, "mode": "trial",
           "cases_file": str(cases_file), "session_id": None, "params": params,
           "summary": _ec.summarize(results), "results": results}
    _ec.private_dir(_ec.RESULTS_DIR)
    os.chmod(_ec.EVAL_DIR, 0o700)
    path = path or _ec.save_path(version)
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(json.dumps(out, ensure_ascii=False, indent=2))
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    return path


def trial_metrics(results: list[dict]) -> dict:
    """試作の結果から、引いた割合などを数える（error の結果は割合の分母に入れず、errors に数える）。

    - pull_rate: 1 件以上引いたケースの割合
    - search_rate: /search を使ったケースの割合（searched の無い結果＝base は数えない）
    - offered_pull_ratio: 引いた ID のうち索引に出した ID の数 ÷ 索引に出した ID の数
      （offered_ids の無い結果は数えない。出した ID が 0 件なら None）
    - models: モデルごとの件数
    該当する結果が 1 件も無い項目は None。
    """
    ok = [r for r in results if "error" not in r]
    errors = len(results) - len(ok)
    pull_rate = (sum(1 for r in ok if r.get("injected_ids")) / len(ok)) if ok else None
    searched = [r["searched"] for r in ok if "searched" in r]
    search_rate = (sum(1 for s in searched if s) / len(searched)) if searched else None
    offered = [r for r in ok if "offered_ids" in r]
    n_offered = sum(len(set(r["offered_ids"])) for r in offered)
    n_hit = sum(len(set(r.get("injected_ids") or []) & set(r["offered_ids"])) for r in offered)
    ratio = (n_hit / n_offered) if n_offered else None
    models: dict[str, int] = {}
    for r in ok:
        if r.get("model"):
            models[r["model"]] = models.get(r["model"], 0) + 1
    return {"pull_rate": pull_rate, "search_rate": search_rate, "offered_pull_ratio": ratio,
            "models": models, "errors": errors}


def _fmt(v: float | None) -> str:
    """割合を表に出す形にする（無いときは -）"""
    return "-" if v is None else f"{v:.3f}"


def report(paths: list[Path]) -> int:
    """結果ファイルごとに試作の指標の表を出し、続けて eval-context.py の report（再現率・要らない記憶・トークン）を出す"""
    rows = []
    for path in paths:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            results = data["results"]
        except (OSError, ValueError, KeyError, TypeError) as e:
            print(f"結果を読めない: {path}（{e}）", file=sys.stderr)
            return 2
        rows.append((data.get("label") or path.stem, trial_metrics(results)))
    print(f"{'label':<16}{'pull_rate':>10}{'search_rate':>13}{'offered_pull':>14}{'errors':>8}  models")
    for label, m in rows:
        models = ", ".join(f"{k}:{v}" for k, v in m["models"].items()) or "-"
        print(f"{label:<16}{_fmt(m['pull_rate']):>10}{_fmt(m['search_rate']):>13}"
              f"{_fmt(m['offered_pull_ratio']):>14}{m['errors']:>8}  {models}")
    print()
    # しきい値を選ぶ文（baseline からの落ち幅）はこの試作では意味が無いので、baseline は渡さない
    return _ec.report(paths, None, 0.05)


def main(argv: list[str], run: Callable = subprocess.run) -> int:
    """サブコマンド: run（版を流して結果を保存する）・report（結果を集計する）"""
    ap = argparse.ArgumentParser(description="記憶の索引の試作を流す")
    sub = ap.add_subparsers(dest="cmd", required=True)
    rp = sub.add_parser("run", help="版を流して結果を保存する")
    rp.add_argument("--version", required=True, choices=VERSIONS)
    rp.add_argument("--limit", type=int, help="先頭の N ケースだけ流す")
    rp.add_argument("--jobs", type=int, default=4)
    rp.add_argument("--cases", type=Path, default=None)
    rp.add_argument("--headlines", type=Path, default=None)
    gp = sub.add_parser("report", help="保存した結果を集計する")
    gp.add_argument("results", nargs="+", type=Path)
    args = ap.parse_args(argv)
    if args.cmd == "report":
        return report(args.results)
    cases_file = args.cases or _ec.DEFAULT_CASES
    headlines_file = args.headlines or (_ec.EVAL_DIR / "headlines.json")
    try:
        cases = json.loads(cases_file.read_text(encoding="utf-8"))["cases"]
        hl = json.loads(headlines_file.read_text(encoding="utf-8"))
        headlines = hl["headlines"]
    except (OSError, ValueError, KeyError) as e:
        print(f"ケースか見出しを読めない（{e}）", file=sys.stderr)
        return 2
    if args.limit is not None:
        cases = cases[:max(0, args.limit)]
    params = {"headlines_model": hl.get("model"), "instructions_sha": hl.get("instructions_sha"),
              "jobs": args.jobs, "limit": args.limit}
    _ec.private_dir(_ec.RESULTS_DIR)
    path = _ec.save_path(args.version)
    # 1 ケース終わるごとに同じファイルへ書き直す（途中で止まっても終わったケースは残る）
    # git の操作は本物の subprocess.run で行う（run は claude -p 用で、テストではスタブに差し替わる）。
    # スタブのときは worktree を作らず REPO_ROOT で流す
    if run is subprocess.run:
        with trial_worktree(REPO_ROOT) as wt:
            results = run_version(args.version, cases, headlines, run=run, jobs=args.jobs, cwd=wt,
                                  on_progress=lambda done: save_results(args.version, done, cases_file, params, path))
    else:
        results = run_version(args.version, cases, headlines, run=run, jobs=args.jobs,
                              on_progress=lambda done: save_results(args.version, done, cases_file, params, path))
    save_results(args.version, results, cases_file, params, path)
    errors = sum(1 for r in results if "error" in r)
    print(f"{args.version}: {len(results)} ケース（エラー {errors}）。保存: {path}")
    return 0 if errors == 0 else 1

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

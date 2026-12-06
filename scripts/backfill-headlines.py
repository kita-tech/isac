#!/usr/bin/env python3
"""
既存の記憶に見出し（headline）を付ける。

Memory Service は todo 以外の記憶に見出しを必須にしたが、それより前に保存された記憶と、取り込み（/import）で見出しが
無いまま入った記憶には見出しが無い。このスクリプトは、自動要約と同じ指示（auto-summary-worker.py の
HEADLINE_INSTRUCTIONS）で、別の Claude（claude -p）に見出しを作らせて付ける。設計は
docs/superpowers/specs/2026-12-07-memory-headline-design.md「既存の記憶に付ける」。

2 段階に分ける（作った見出しは実行のたびに変わりうるので、人が見た案と同じものを反映する。人が書いた記憶も、
案を人が確かめてから反映する）:

  1. plan : 見出しの無い記憶を読み、見出しの案を作ってファイルに書く。記憶は変えない
  2. apply: 案のファイルを読み、PATCH /memory/{id} で見出しだけを送る（本文・要約・カテゴリ・タグは変えない）

対象にしないもの: todo（見出しを使わない）・見出しのある記憶・廃止済み・暫定（provisional。ワーカーが見出し付きで書く）。
何度流してもよい（見出しの無い記憶だけが対象。apply も、すでに見出しのある記憶は飛ばす）。

記憶は、--project を付けると GET /export/{project}（そのプロジェクトと全体共有の記憶。廃止済み・期限切れ・暫定を含まない）
から、付けないと GET /search（query=*。すべてのプロジェクト）から取る。/search は重要度の高い順に 5,000 件
（SEARCH_MAX_CANDIDATES）までしか返さず、再実行しても同じ 5,000 件になる。5,000 件に達したら警告を出すので、
そのときは --project でプロジェクトごとに流すこと。

--from-trial には、試作（scripts/trial-memory-headlines.py）が書いた ~/.isac/eval/headlines.json を渡せる。
今と同じ指示（instructions_sha が同じ）で作った見出しだけを、作り直さずに案に使う（読めない見出しは作り直す）。

案のファイルには記憶の本文の先頭（content_head。人が確かめるため）が入る（実データ）。置き場所 ~/.isac/headlines/ は
本人だけが読める（ディレクトリ 700・ファイル 600）。リポジトリに入れない。反映の前に `isac backup` を取ること。

使い方:
  python3 scripts/backfill-headlines.py plan --project isac
  python3 scripts/backfill-headlines.py plan --project isac --from-trial ~/.isac/eval/headlines.json
  python3 scripts/backfill-headlines.py apply ~/.isac/headlines/plan-20261207-120000.json

apply は、編集を許されない記憶（PATCH が 403。ほかの人が書いた記憶は、書いた本人か管理者しか編集できない）を
失敗ではなく「飛ばした」に数えて理由を出す。ほかの HTTP のエラー・接続の失敗は「失敗」に数える。

終了コード: 0 成功（403 で飛ばした記憶だけなら 0）、1 見出しを作れなかった記憶（plan）・反映の失敗（apply）がある、
2 使い方・ファイル・接続の誤り
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
from datetime import datetime
from pathlib import Path
from types import ModuleType
from typing import Callable

ACTOR = "backfill-headlines"   # 変更の記録（X-ISAC-Actor）に残る操作者
BATCH_SIZE = 20                # claude -p 1 回に渡す記憶の件数
MAX_TEXT = 4000                # 見出し役に見せる本文の長さ（文字）
CONTENT_HEAD = 200             # 案のファイルに残す本文の先頭（人が確かめるため）
PAGE = 100                     # /search の limit の上限
SEARCH_MAX = 5000              # /search が候補に取る記憶の上限（Memory Service の SEARCH_MAX_CANDIDATES。これを超える分は offset でも取れない）
PLAN_DIR = Path(os.environ.get("ISAC_GLOBAL_DIR", str(Path.home() / ".isac"))) / "headlines"
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_LINE_BREAK_RE = re.compile("[\n\r\x85\u2028\u2029]")   # Memory Service が見出しに許さない改行（normalizeHeadline と同じ）


def _load_worker() -> ModuleType:
    """自動要約のワーカーを読み込む（見出しの指示・上限と、Memory Service の呼び出しを共有する。読み込むだけで副作用は無い）"""
    here = Path(__file__).resolve().parent
    for path in (here.parent / ".claude" / "hooks" / "auto-summary-worker.py", Path.home() / ".isac" / "hooks" / "auto-summary-worker.py"):
        if path.exists():
            spec = importlib.util.spec_from_file_location("auto_summary_worker_for_backfill", path)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            mod.ACTOR = ACTOR   # http_json が X-ISAC-Actor に使う
            return mod
    raise SystemExit("auto-summary-worker.py が見つからない（ISAC のリポジトリか ~/.isac/hooks に必要）")


_W = _load_worker()
HEADLINE_INSTRUCTIONS: str = _W.HEADLINE_INSTRUCTIONS
HEADLINE_MAX: int = _W.HEADLINE_MAX


def instructions_sha() -> str:
    """HEADLINE_INSTRUCTIONS の sha256 の先頭 12 文字（どの指示で作った見出しかを残す。試作のファイルと同じ求め方）"""
    return hashlib.sha256(HEADLINE_INSTRUCTIONS.encode("utf-8")).hexdigest()[:12]


def memory_url() -> str:
    """Memory Service の URL（環境変数 MEMORY_SERVICE_URL → ~/.isac/config.yaml → http://localhost:8100）"""
    return _W.memory_url(_W.load_config())


def http_json(method: str, url: str, body: dict | None = None) -> dict:
    """Memory Service を呼ぶ（API キーがあれば X-API-Key を付ける。失敗は OSError）"""
    return _W.http_json(method, url, body)


def describe_error(err: Exception) -> str:
    """Memory Service の呼び出しの失敗を短く（HTTP の状態、または接続・タイムアウトの種類）"""
    return f"HTTP {err.code}" if isinstance(err, urllib.error.HTTPError) else f"{type(err).__name__}: {str(err)[:80]}"


def clean_headline(value: object) -> str | None:
    """見出しを Memory Service と同じ決まりで確かめる。使える見出しなら整えた値、使えなければ None。

    改行（\\n・\\r と、行を分ける U+0085・U+2028・U+2029）を含むものは断り、ほかの制御文字は除いてから前後の空白を除く。
    1〜HEADLINE_MAX 文字（コードポイント）。
    """
    if not isinstance(value, str) or _LINE_BREAK_RE.search(value):
        return None
    h = _CONTROL_RE.sub("", value).strip()
    return h if 0 < len(h) <= HEADLINE_MAX else None


def has_headline(mem: dict) -> bool:
    """記憶にすでに見出しがあるか（空の見出しは無いものとして扱う）"""
    return isinstance(mem.get("headline"), str) and mem["headline"].strip() != ""


def select_targets(memories: list[dict]) -> list[dict]:
    """見出しを付ける記憶を選ぶ（todo・見出しのある記憶・廃止済み・暫定・重複を除く）"""
    out: list[dict] = []
    seen: set[str] = set()
    for m in memories:
        if not isinstance(m, dict) or not isinstance(m.get("id"), str) or m["id"] in seen:
            continue
        seen.add(m["id"])
        if m.get("type") == "todo" or m.get("deprecated") or m.get("provisional") or has_headline(m):
            continue
        out.append(m)
    return out


def fetch_memories(url: str, project: str | None) -> list[dict]:
    """記憶を取る。project があれば /export/{project}、無ければ /search（query=*）を offset で送ってすべて。失敗は OSError"""
    if project:
        body = http_json("GET", f"{url}/export/{urllib.parse.quote(project, safe='')}")
        memories = body.get("memories")
        if not isinstance(memories, list):
            raise OSError("/export の答えに memories が無い")
        return memories
    out: list[dict] = []
    offset = 0
    while True:
        params = {"query": "*", "limit": PAGE, "offset": offset}
        page = http_json("GET", f"{url}/search?{urllib.parse.urlencode(params)}").get("memories", [])
        out += page
        if len(page) < PAGE or len(out) >= SEARCH_MAX:
            break
        offset += PAGE
    if len(out) >= SEARCH_MAX:
        print(f"警告: /search は {SEARCH_MAX} 件までしか返さないので、すべての記憶を取れていないかもしれない"
              "（再実行しても同じ記憶になる）。--project でプロジェクトごとに流すこと", file=sys.stderr)
    return out


def claude_command() -> list[str]:
    """見出し役の claude -p の引数。フックを止め、ツール（組み込み・MCP）を使わせない（答えを返すだけの役）"""
    return ["claude", "-p", "--settings", '{"disableAllHooks": true}', "--permission-mode", "dontAsk",
            "--strict-mcp-config", "--tools", "", "--max-turns", "2", "--output-format", "json",
            "--", "以下の指示に従って JSON を返して"]


def run_claude(prompt: str, timeout: int = 600) -> str:
    """本物の見出し役: claude -p にプロンプトを標準入力で渡し、答えのテキストを返す。失敗は例外。

    ISAC_AUTO_SUMMARY_WORKER=1 と disableAllHooks で、ISAC のフックが注入・記録しないようにする。
    リポジトリの外（一時ディレクトリ）で動かす（CLAUDE.md などを読ませない）。
    """
    env = dict(os.environ, ISAC_AUTO_SUMMARY_WORKER="1")
    with tempfile.TemporaryDirectory() as cwd:
        p = subprocess.run(claude_command(), input=prompt, capture_output=True, text=True, cwd=cwd, env=env, timeout=timeout)
    if p.returncode != 0:
        raise RuntimeError(f"claude -p が失敗した（終了コード {p.returncode}）: {p.stderr[-300:]}")
    out = json.loads(p.stdout)
    if not isinstance(out, dict) or out.get("is_error"):
        raise RuntimeError(f"claude -p のエラー: {str(out)[:300]}")
    return str(out.get("result") or "")


def build_prompt(batch: list[dict]) -> str:
    """見出し役に渡す全文（指示 + 記憶。本文は <memory> で囲み、囲みを閉じる文字列を無害にする）"""
    parts = [HEADLINE_INSTRUCTIONS]
    for m in batch:
        text = str(m.get("content") or "（本文なし）")[:MAX_TEXT].replace("</", "<\\/")
        parts.append(f'<memory id="{m["id"]}">\n{text}\n</memory>')
    return "\n\n".join(parts)


def parse_headlines(text: str, ids: list[str]) -> dict[str, str] | None:
    """見出し役の答え（JSON の配列）を読む。ID → 見出し。

    読めない・ID の欠けや余り・同じ ID に違う見出し・使えない見出し（clean_headline）が 1 つでもあれば None
    （まとまりごとやり直す。一部だけ使うと、取り違えた答えを混ぜうるため）。
    """
    candidates = [text.strip()]
    m = re.search(r"```(?:json)?\s*(\[.*?\])\s*```", text, re.S)
    if m:
        candidates.append(m.group(1))
    if "[" in text and "]" in text:
        candidates.append(text[text.index("["):text.rindex("]") + 1])
    data = None
    for c in candidates:
        try:
            data = json.loads(c)
            break
        except ValueError:
            continue
    if not isinstance(data, list):
        return None
    got: dict[str, str] = {}
    for item in data:
        if not isinstance(item, dict) or not isinstance(item.get("id"), str):
            return None
        h = clean_headline(item.get("headline"))
        if h is None or got.get(item["id"], h) != h:
            return None
        got[item["id"]] = h
    return got if set(got) == set(ids) else None


def load_trial(path: Path) -> dict[str, str]:
    """試作の見出しのファイルを読む。今と同じ指示で作ったものでなければ、警告を出して使わない（空を返す）。

    読めないファイルは ValueError / OSError。
    """
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("headlines"), dict):
        raise ValueError("headlines が無い")
    if data.get("instructions_sha") != instructions_sha():
        print(f"警告: {path} は今と違う指示で作った見出し（instructions_sha {data.get('instructions_sha')!r}、"
              f"今は {instructions_sha()!r}）なので使わない", file=sys.stderr)
        return {}
    return {str(k): v for k, v in data["headlines"].items()}


def _ask(batch: list[dict], run: Callable[[str], str]) -> dict[str, str] | None:
    """1 つのまとまりを 1 回尋ねる。読めた見出し、または None（呼び出しの失敗も None）"""
    try:
        text = run(build_prompt(batch))
    except Exception as e:  # noqa: BLE001 見出し役の失敗は、そのまとまりのやり直し・飛ばしにする
        print(f"見出し役の呼び出しに失敗: {str(e)[:200]}", file=sys.stderr)
        return None
    return parse_headlines(text or "", [m["id"] for m in batch])


def item_of(mem: dict, headline: str) -> dict:
    """案の 1 件"""
    return {"id": mem["id"], "headline": headline, "content_head": str(mem.get("content") or "")[:CONTENT_HEAD]}


def write_plan(path: Path, items: list[dict], skipped: list[dict], url: str) -> None:
    """案を本人だけが読めるファイル（600）に書く（一時ファイルに書いてから置き換える）"""
    data = {"created_at": datetime.now().isoformat(timespec="seconds"), "instructions_sha": instructions_sha(),
            "memory_url": url, "items": items, "skipped": skipped}
    tmp = path.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(json.dumps(data, ensure_ascii=False, indent=2))
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def cmd_plan(args: argparse.Namespace, run: Callable[[str], str]) -> int:
    """plan: 見出しの無い記憶を読み、見出しの案をファイルに書く（記憶は変えない）"""
    url = memory_url()
    trial: dict[str, str] = {}
    if args.from_trial:
        try:
            trial = load_trial(Path(args.from_trial).expanduser())
        except (OSError, ValueError) as e:
            print(f"試作の見出しのファイルを読めない: {e}", file=sys.stderr)
            return 2
    try:
        memories = fetch_memories(url, args.project)
    except (OSError, ValueError) as e:   # 接続できない・タイムアウト・認証の失敗（HTTPError も OSError）・答えが JSON でない
        print(f"Memory Service（{url}）から記憶を取れない: {e}", file=sys.stderr)
        return 2
    targets = select_targets(memories)

    # 出力先は見出し役を呼ぶ前に作る（書けない場所なら、呼び出しに時間を使う前に分かる）。案はまとまりごとに書き直す
    # （途中で止めても、そこまでの案が残る）
    path = PLAN_DIR / f"plan-{datetime.now().strftime('%Y%m%d-%H%M%S')}.json"
    items: list[dict] = []
    skipped: list[dict] = []
    try:
        PLAN_DIR.mkdir(parents=True, exist_ok=True)
        os.chmod(PLAN_DIR, 0o700)
        write_plan(path, items, skipped, url)
    except OSError as e:
        print(f"案のファイルを書けない: {e}", file=sys.stderr)
        return 2

    rest: list[dict] = []
    for m in targets:
        h = clean_headline(trial.get(m["id"])) if m["id"] in trial else None
        if h is not None:
            items.append(item_of(m, h))
        else:
            rest.append(m)
    if trial:
        print(f"試作の見出しを使う: {len(items)} 件", file=sys.stderr)
    print(f"見出しを作る: {len(rest)} 件（{url}）", file=sys.stderr)
    for start in range(0, len(rest), BATCH_SIZE):
        batch = rest[start:start + BATCH_SIZE]
        got = _ask(batch, run)
        if got is None:
            got = _ask(batch, run)   # 1 回だけやり直す
        if got is None:
            print("見出しを読めなかったので飛ばす: " + ", ".join(m["id"] for m in batch), file=sys.stderr)
            skipped += [{"id": m["id"], "reason": "見出し役の答えを読めなかった"} for m in batch]
        else:
            items += [item_of(m, got[m["id"]]) for m in batch]
        write_plan(path, items, skipped, url)
        print(f"  {min(start + BATCH_SIZE, len(rest))}/{len(rest)} 件", file=sys.stderr)

    for it in items:
        head = " ".join(it["content_head"].split())[:60]
        print(f"{it['id']}: {it['headline']}\n     本文: {head}")
    print(f"\n案 {len(items)} 件・作れなかった {len(skipped)} 件")
    print(f"案: {path}\n確かめてから反映する（先に isac backup を取る）: python3 scripts/backfill-headlines.py apply {path}")
    return 1 if skipped else 0


def cmd_apply(args: argparse.Namespace) -> int:
    """apply: 案のファイルを読み、見出しだけを PATCH で送る（すでに見出しのある記憶は飛ばす）"""
    url = memory_url()
    try:
        plan = json.loads(Path(args.plan).expanduser().read_text(encoding="utf-8"))
        items = plan["items"]
        if not isinstance(items, list):
            raise TypeError("items が配列でない")
    except (OSError, ValueError, KeyError, TypeError) as e:
        print(f"案のファイルを読めない: {e}", file=sys.stderr)
        return 2
    if plan.get("memory_url") and plan["memory_url"] != url:
        print(f"案は {plan['memory_url']} の記憶から作られたが、今の接続先は {url}。接続先を合わせること", file=sys.stderr)
        return 2
    counts = {"updated": 0, "skipped": 0, "failed": 0}
    for it in items:
        memory_id = it.get("id") if isinstance(it, dict) else None
        headline = clean_headline(it.get("headline")) if isinstance(it, dict) else None
        if not isinstance(memory_id, str) or not memory_id or headline is None:
            counts["failed"] += 1
            print(f"✗ 案の形が崩れている・見出しが使えない: {str(it)[:80]}")
            continue
        mem_url = f"{url}/memory/{urllib.parse.quote(memory_id, safe='')}"
        try:
            current = http_json("GET", mem_url)
        except (OSError, ValueError) as err:   # HTTP のエラーのほか、接続できない・タイムアウトも（1 件の失敗で全体を止めない）
            counts["failed"] += 1
            print(f"✗ {memory_id}: 取得できない（{describe_error(err)}）")
            continue
        if has_headline(current):
            counts["skipped"] += 1
            print(f"⏭  {memory_id}: すでに見出しがある")
            continue
        # 案を手で直した場合に備えて、plan と同じ対象外の記憶をもう一度確かめる
        reason = ("廃止済み" if current.get("deprecated") else "todo（見出しを使わない）" if current.get("type") == "todo"
                  else "暫定（ワーカーが見出し付きで書く）" if current.get("provisional") else None)
        if reason:
            counts["skipped"] += 1
            print(f"⏭  {memory_id}: {reason}")
            continue
        try:
            http_json("PATCH", mem_url, {"headline": headline})   # 見出しだけを送る（本文を送ると本文の変更になる）
            counts["updated"] += 1
        except urllib.error.HTTPError as err:
            if err.code == 403:   # ほかの人が書いた記憶（書いた本人か管理者しか編集できない）。失敗ではなく飛ばす
                counts["skipped"] += 1
                print(f"⏭  {memory_id}: 編集できない（HTTP 403。ほかの人の記憶。書いた本人か管理者が流すこと）")
            else:
                counts["failed"] += 1
                print(f"✗ {memory_id}: 更新できない（{describe_error(err)}）")
        except (OSError, ValueError) as err:
            counts["failed"] += 1
            print(f"✗ {memory_id}: 更新できない（{describe_error(err)}）")
    print(f"反映 {counts['updated']} 件・飛ばした {counts['skipped']} 件・失敗 {counts['failed']} 件")
    return 1 if counts["failed"] else 0


def main(argv: list[str], run_claude: Callable[[str], str] = run_claude) -> int:
    """引数を読んで plan / apply を実行する（run_claude はテストでスタブに差し替える）"""
    parser = argparse.ArgumentParser(description="既存の記憶に見出し（headline）を付ける")
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("plan", help="見出しの案を作る（記憶は変えない）")
    p.add_argument("--project", help="このプロジェクトと全体共有の記憶だけ（GET /export）。省くとすべて（GET /search）")
    p.add_argument("--from-trial", help="試作の見出しのファイル（~/.isac/eval/headlines.json）。同じ指示で作った見出しを使う")
    a = sub.add_parser("apply", help="案を反映する（見出しだけを送る）")
    a.add_argument("plan", help="plan が書いた案のファイル")
    args = parser.parse_args(argv)
    if args.command == "plan":
        return cmd_plan(args, run_claude)
    return cmd_apply(args)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

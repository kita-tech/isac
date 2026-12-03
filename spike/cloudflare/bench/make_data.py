"""検証用のデータを作る: リポジトリの日本語ドキュメントの段落を記憶の本文に見立てる（実際の記憶に近い語の分布にするため）。

出力: bench/data.json = {"items": [...], "queries": [...]}
"""
import json
import random
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
random.seed(20261203)

paras: list[str] = []
for path in sorted(list(ROOT.glob("docs/*.md")) + list(ROOT.glob(".claude/skills/*/SKILL.md")) + [ROOT / "CLAUDE.md", ROOT / "README.md"]):
    text = path.read_text(encoding="utf-8")
    text = re.sub(r"```.*?```", "", text, flags=re.S)
    for block in re.split(r"\n\s*\n", text):
        block = block.strip()
        if 80 <= len(block) <= 1500 and re.search(r"[ぁ-ん]", block):
            paras.append(block)
random.shuffle(paras)
print(f"段落 {len(paras)} 個、平均 {sum(map(len, paras)) // len(paras)} 文字", file=sys.stderr)

TAGS = ["memory", "hooks", "skill", "review", "test", "docker", "api", "認証", "自動要約", "検索", "バックアップ", "todo", "pr", "設計"]
CATS = ["backend", "testing", "process", "architecture", "docs", "other"]


def item(i: int, scope: str, scope_id, typ: str) -> dict:
    return {
        "id": f"m{i:06d}", "scope": scope, "scope_id": scope_id, "type": typ,
        "content": paras[i % len(paras)] if i < len(paras) else paras[i % len(paras)] + f"\n（補足 {i}）",
        "importance": round(random.uniform(0.3, 0.95), 2),
        "tags": random.sample(TAGS, random.randint(0, 3)), "category": random.choice(CATS),
        "created_at": f"2026-{random.randint(1, 11):02d}-{random.randint(1, 28):02d}T{random.randint(0, 23):02d}:00:00",
    }


items: list[dict] = []
i = 0
for _ in range(200):  # 全体共有
    items.append(item(i, "global", None, "knowledge")); i += 1
# プロジェクトの大きさ: 決定 2 割、作業・知見 8 割
for size in (200, 1000, 4000):
    for k in range(size):
        typ = "decision" if k % 5 == 0 else ("work" if k % 2 else "knowledge")
        items.append(item(i, "project", f"p{size}", typ)); i += 1

queries = [
    "記憶を見せて",
    "メモリーサービスの認証を有効にしたときに、他のプロジェクトの記憶が検索で読めないことを確かめるテストを足して",
    "isac-pr-review-v2 の Workflow で独立検証が落ちる。tests/run_all_tests.sh --workflows-only を直して",
    "自動要約のワーカーが保存した記憶のカテゴリとタグを付け直すスクリプトを実行して、決定の有効期限の扱いも確認したい",
    # 長いプロンプト（全文がクエリとして渡る）
    " ".join(p[:300] for p in paras[:8]),
]
Path(__file__).with_name("data.json").write_text(json.dumps({"items": items, "queries": queries}, ensure_ascii=False))
print(f"記憶 {len(items)} 件、クエリ {len(queries)} 個", file=sys.stderr)

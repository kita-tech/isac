"""正解データ（memory-service/test/fixtures/golden.json）が、今の Python 版の出力と一致することを確かめる。

正解データは、Memory Service を TypeScript に書き直す（docs/DESIGN_memory_service_ts.md）ときに、移植した関数が Python 版と
同じ結果を返すことを確かめるために使う。Python 版の挙動を変えたのに正解データを作り直し忘れると、TypeScript 版が古い挙動に
合わせて作られてしまうので、ここで食い違いを見つける。

食い違ったとき（Python 版の挙動を意図して変えたとき）は、正解データを作り直してコミットする:

    docker build -q -t isac-golden memory-service
    docker run --rm -e DATABASE_PATH=/tmp/golden.db -v "$PWD":/repo:ro isac-golden \\
      python /repo/scripts/make-golden-fixtures.py golden /repo/memory-service/test/fixtures/inputs.json /repo/memory-service \\
      > memory-service/test/fixtures/golden.json

入力（inputs.json）は固定して使い回す。ケースを足すときだけ scripts/make-golden-fixtures.py を直して作り直す。

前提: テスト用の Memory Service のコンテナ（isac-memory-test）が動いていること。main.py は fastapi と tiktoken を使うので、
ホストではなくコンテナの中で動かす。
"""
import json
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "memory-service" / "test" / "fixtures"
SCRIPT = ROOT / "scripts" / "make-golden-fixtures.py"
CONTAINER = "isac-memory-test"


SCORE_TOLERANCE = 1e-9  # スコアは対数の和で、最後の桁が CPU の種類や実行環境で変わりうる（順位と一致した語は厳密に比べる）
NO_ENCODER_EXIT = 3     # scripts/make-golden-fixtures.py と同じ値


def docker(*args: str, **kwargs) -> subprocess.CompletedProcess:
    """docker コマンドを実行して結果を返す。"""
    return subprocess.run(["docker", *args], capture_output=True, text=True, timeout=300, **kwargs)


@pytest.fixture(scope="module")
def current() -> dict:
    """今の Python 版（テスト用のコンテナの中の main.py）で作った正解データ"""
    try:
        running = docker("inspect", "-f", "{{.State.Running}}", CONTAINER)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        pytest.skip("docker が使えない")
    if running.returncode != 0 or running.stdout.strip() != "true":
        pytest.skip(f"テスト用のコンテナ（{CONTAINER}）が動いていない")
    for src, dst in ((SCRIPT, "/tmp/make-golden-fixtures.py"), (FIXTURES / "inputs.json", "/tmp/golden-inputs.json")):
        copied = docker("cp", str(src), f"{CONTAINER}:{dst}")
        assert copied.returncode == 0, copied.stderr
    # DATABASE_PATH を変えて、動いているサービスの DB に触らないようにする（main.py は import した時点で DB を初期化する）
    result = docker("exec", "-e", "DATABASE_PATH=/tmp/golden.db", CONTAINER,
                    "python", "/tmp/make-golden-fixtures.py", "golden", "/tmp/golden-inputs.json", "/app")
    if result.returncode == NO_ENCODER_EXIT:
        pytest.skip("コンテナの中で tiktoken のエンコーダが読めない（ネットワークが無い）")
    assert result.returncode == 0, result.stderr[-2000:]
    return json.loads(result.stdout)


@pytest.fixture(scope="module")
def committed() -> dict:
    return json.loads((FIXTURES / "golden.json").read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def inputs() -> dict:
    return json.loads((FIXTURES / "inputs.json").read_text(encoding="utf-8"))


def test_same_keys(current: dict, committed: dict) -> None:
    assert list(current) == list(committed)


def version_note(current: dict, committed: dict) -> str:
    """ライブラリの版が正解データを作ったときと違えば、その旨（食い違いの原因の手がかり）"""
    if current["versions"] == committed["versions"]:
        return ""
    return f"。ライブラリの版が違う（正解データ: {committed['versions']}、今: {current['versions']}）。挙動が変わっていれば正解データを作り直す"


def test_rank_matches_python(current: dict, committed: dict) -> None:
    """順位・一致した語は同じ、スコアは許容誤差の中で同じ"""
    assert len(current["rank"]) == len(committed["rank"])
    for n, (a, b) in enumerate(zip(current["rank"], committed["rank"])):
        assert [(i, m) for i, _, m in a] == [(i, m) for i, _, m in b], f"rank {n} 番目: 順位か一致した語が違う"
        worst = max((abs(x[1] - y[1]) for x, y in zip(a, b)), default=0.0)
        assert worst <= SCORE_TOLERANCE, f"rank {n} 番目: スコアの差 {worst}"


@pytest.mark.parametrize("key", [
    "normalize", "extract_terms", "count_tokens", "category", "tags", "summary", "sanitize", "sanitize_metadata",
    "content_not_empty", "expires_at_valid", "actor", "strip", "hash_api_key", "length", "round", "truncate", "budget", "validate",
    "categories", "constants",
])
def test_golden_matches_python(current: dict, committed: dict, key: str) -> None:
    """コミットされた正解データが、今の Python 版の出力と同じ（違えば、上の手順で作り直す）"""
    assert key in committed, f"{key} が golden.json に無い"
    if isinstance(committed[key], list):
        assert len(current[key]) == len(committed[key])
        differ = [i for i, (a, b) in enumerate(zip(current[key], committed[key])) if a != b]
        assert not differ, f"{key}: {len(differ)} 件が違う（最初は {differ[0]} 番目）" + version_note(current, committed)
    else:
        assert current[key] == committed[key], key + version_note(current, committed)


def test_parametrized_keys_cover_golden(committed: dict) -> None:
    """正解データに項目を足したら、上の一覧にも足す（足し忘れると、その項目は確かめられない）"""
    listed = set(test_golden_matches_python.pytestmark[0].args[1]) | {"rank", "versions"}  # rank は許容誤差つきで別に比べる。versions は比べない
    assert set(committed) == listed


class TestInputsAreMeaningful:
    """入力が、確かめたい分かれ目を実際に通っていること（全部が同じ結果なら、移植の誤りを見つけられない）"""

    def test_sizes_match(self, inputs: dict, committed: dict) -> None:
        assert len(committed["normalize"]) == len(inputs["texts"])
        assert len(committed["extract_terms"]) == len(inputs["texts"]) + len(inputs["queries"])
        assert len(committed["rank"]) == len(inputs["rank_sets"])
        assert len(committed["budget"]) == len(inputs["budget_cases"])
        assert len(committed["truncate"]) == len(inputs["truncate_cases"])
        for name, cases in inputs["validate_cases"].items():
            assert len(committed["validate"][name]) == len(cases)

    def test_rank_has_hits_and_misses(self, committed: dict) -> None:
        hits = [r for r in committed["rank"] if r]
        assert len(hits) >= 30 and len(hits) < len(committed["rank"])
        assert any(len(r) >= 100 for r in hits), "多くの記憶に当たるケースが要る"
        scores = {row[1] for r in hits for row in r}
        assert len(scores) > 100, "スコアに十分なばらつきが要る"

    def test_budget_covers_all_abridged_kinds(self, committed: dict) -> None:
        kinds = {row[3] for case in committed["budget"] for row in case}
        assert kinds == {None, "summary", "truncated"}
        assert any(not case for case in committed["budget"]), "1 件も入らないケースが要る"

    def test_truncate_covers_both(self, inputs: dict, committed: dict) -> None:
        texts = inputs["truncate_texts"]
        same = [out == texts[c["text"]] for c, out in zip(inputs["truncate_cases"], committed["truncate"])]
        assert any(same) and not all(same)

    def test_validate_has_ok_and_ng(self, committed: dict) -> None:
        for name, results in committed["validate"].items():
            oks = [r["ok"] for r in results]
            assert any(oks) and not all(oks), name

    def test_booleans_cover_both(self, committed: dict) -> None:
        for key in ("content_not_empty", "expires_at_valid"):
            assert set(committed[key]) == {True, False}, key
        assert None in committed["actor"] and any(committed["actor"])
        assert None in committed["category"] and len(set(committed["category"])) >= 8

    def test_special_characters_in_inputs(self, inputs: dict) -> None:
        joined = "".join(inputs["texts"])
        for ch in ["\n", "\t", "\x1b", "\x00", "🎉", "Ａ", "ｶ", "\r"]:
            assert ch in joined, repr(ch)

    def test_tokenizer_was_real(self, inputs: dict, committed: dict) -> None:
        """tiktoken が読めずに「文字数 / 4」で数えた正解データになっていないこと"""
        pairs = [(len(t), n) for t, n in zip(inputs["texts"], committed["count_tokens"]) if len(t) >= 8]
        assert any(n != length // 4 for length, n in pairs)

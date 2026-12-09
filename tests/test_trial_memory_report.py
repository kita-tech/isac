"""記憶の報告の強制の文を確かめる試作（scripts/trial-memory-report.py）のテスト。

集計の関数だけを確かめる。Memory Service・本物の claude・~/.isac は使わない（tmp_path だけ）。
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "trial-memory-report.py"


@pytest.fixture
def R(tmp_path, monkeypatch):
    """試作のスクリプト（~/.isac は tmp_path の下に向ける）"""
    monkeypatch.setenv("ISAC_GLOBAL_DIR", str(tmp_path / "isac"))
    spec = importlib.util.spec_from_file_location("trial_memory_report", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _turn(turns: Path, turn: str, status: str | None = None, done: bool = True) -> None:
    """印 1 つ分の状態のファイルを作る（_memory_report.sh と同じ形）"""
    (turns / f"{turn}.json").write_text(json.dumps({"turn": turn, "ids": ["a1"]}), encoding="utf-8")
    if status is not None:
        (turns / f"{turn}.report.json").write_text(json.dumps({"turn": turn, "status": status}), encoding="utf-8")
    if done:
        (turns / f"{turn}.done").write_text("", encoding="utf-8")


def test_count_statuses_counts_each_status_and_unfinished(R, tmp_path):
    state = tmp_path / "memory-report"
    turns = state / "turns"
    turns.mkdir(parents=True)
    _turn(turns, "a0000001", "reported")
    _turn(turns, "a0000002", "reported")
    _turn(turns, "a0000003", "forced")
    _turn(turns, "a0000004", "missing")
    _turn(turns, "a0000005", None, done=False)  # Stop のフックが確定させていない印
    assert R.count_statuses(state) == {"reported": 2, "forced": 1, "missing": 1, "unfinished": 1}


def test_count_statuses_report_without_done_is_not_unfinished(R, tmp_path):
    """報告はあるが確定していない印（Stop の前に打ち切られた）は、報告の状態で数え、unfinished には数えない（区分が重ならない）"""
    turns = tmp_path / "s" / "turns"
    turns.mkdir(parents=True)
    _turn(turns, "b0000001", "reported", done=False)
    assert R.count_statuses(tmp_path / "s") == {"reported": 1, "forced": 0, "missing": 0, "unfinished": 0}


def test_count_statuses_empty_or_missing_dir(R, tmp_path):
    zero = {"reported": 0, "forced": 0, "missing": 0, "unfinished": 0}
    assert R.count_statuses(tmp_path / "no-such") == zero
    (tmp_path / "e" / "turns").mkdir(parents=True)
    assert R.count_statuses(tmp_path / "e") == zero


def test_count_statuses_ignores_broken_and_unknown(R, tmp_path):
    """壊れた報告・知らない status・形に合わない名前のファイルは数えない（落ちない）"""
    turns = tmp_path / "x" / "turns"
    turns.mkdir(parents=True)
    _turn(turns, "c0000001", "reported")
    (turns / "c0000002.json").write_text("{}", encoding="utf-8")
    (turns / "c0000002.report.json").write_text("{not json", encoding="utf-8")
    (turns / "c0000002.done").write_text("", encoding="utf-8")
    _turn(turns, "c0000003", "bogus")
    (turns / "notes.txt").write_text("x", encoding="utf-8")
    (turns / "ZZZ.json").write_text("{}", encoding="utf-8")
    assert R.count_statuses(tmp_path / "x") == {"reported": 1, "forced": 0, "missing": 0, "unfinished": 0}


def test_reported_rate(R):
    assert R.reported_rate({"reported": 9, "forced": 1, "missing": 0, "unfinished": 0}) == pytest.approx(0.9)
    # 確定していない印も分母に入れる（報告せずに打ち切られた印を成功に数えない）
    assert R.reported_rate({"reported": 1, "forced": 1, "missing": 1, "unfinished": 1}) == pytest.approx(1 / 4)
    assert R.reported_rate({"reported": 0, "forced": 0, "missing": 0, "unfinished": 0}) is None


def test_count_statuses_done_without_report_is_not_unfinished(R, tmp_path):
    """確定済み（.done あり）で報告の無い印（報告のファイルが消えた）は unfinished に数えない"""
    turns = tmp_path / "d" / "turns"
    turns.mkdir(parents=True)
    _turn(turns, "d0000001", None, done=True)
    _turn(turns, "d0000002", None, done=False)
    assert R.count_statuses(tmp_path / "d") == {"reported": 0, "forced": 0, "missing": 0, "unfinished": 1}

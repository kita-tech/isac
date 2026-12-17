"""場面の台本（tests/replay/scenarios/*.json）を今の Hook で再生し、基準データ（tests/replay/golden/）と比べる。

    python3 tests/replay/run_replay.py [--check|--update|--timing] [--layout direct|linked|both] [--scenario 名前]

--check（既定）: 1 回再生して基準データと比べる。一致で 0、差があれば差分を出して 1。
--update: 別の砂場で 2 回再生し、2 回が一致したときだけ基準データを書く（揺れがあれば書かずに 1）。
--timing: 5 回再生して Hook ごとの時間の中央値と最大を出す（基準データには入れない）。最大が 5,000 ms 以上なら 1。
どの手順かで裏の起動の待ちが期限切れ（spawn_timeout）なら、比べも書きもせずに 1。
root（実効 UID 0）では再生せずに 2（書き込み不能の場面が書けてしまい、基準データと違うため）。

台本の形と手順の書き方は docs/superpowers/plans/2026-12-14-agent-runtime-p03a.md の Task 2。ここで足したもの:
  - 文字列の中の $SB_ROOT・$SB_HOME・$SB_GLOBAL・$SB_PROJECT・$STUB_URL を砂場の実際の値にする（$TURN・$TURN_PREV と同じ所に当てる）。
  - $FIXED_PROJECT は、砂場に関係しない固定の場所（FIXED_PROJECT。ファイルは作らない）。Edit / Write の file_path に使う。
    post-edit.sh は親を含むパス全体でカテゴリを決めるので、砂場の下のパスでは一時領域の名前（TMPDIR の末尾が review・
    pytest の test_… など）で分類が変わる。基準データでは <FIXED_PROJECT> に置き換える。
  - files の op に git_init（その場所に、決まった日時・名前の空のコミットを 1 つ持つ Git のリポジトリを作る。リモートは無い）。
    path の前置きに root:（砂場の根）も使える。chmod の mode は 8 進の文字列。
"""

from __future__ import annotations

import argparse
import hashlib
import difflib
import json
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

if __package__ in (None, ""):  # python3 tests/replay/run_replay.py で直接動かしたとき
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from tests.replay.harness import (  # noqa: E402
        Sandbox, StepResult, collect_turns, expand_turns, make_sandbox, run_cli, run_event, run_send, _snapshot_state)
    from tests.replay.normalize import Normalizer  # noqa: E402
    from tests.replay.stub_server import StubServer  # noqa: E402
else:
    from .harness import (Sandbox, StepResult, collect_turns, expand_turns, make_sandbox, run_cli, run_event, run_send,
                          _snapshot_state)
    from .normalize import Normalizer
    from .stub_server import StubServer

REPO = Path(__file__).resolve().parents[2]
SCENARIO_DIR = REPO / "tests" / "replay" / "scenarios"
GOLDEN_DIR = REPO / "tests" / "replay" / "golden"
LAYOUTS = ("direct", "linked")
TIMING_RUNS = 5
TIMING_LIMIT_MS = 5000
# Edit / Write の file_path の固定の場所（post-edit.sh の分類の語を含まない。試験が確かめる）
FIXED_PROJECT = "/replay-fixed/project"

# git_init が作るコミットを毎回同じにする（ハッシュが基準データに出るため）
_GIT_ENV = {
    "GIT_AUTHOR_NAME": "replay", "GIT_AUTHOR_EMAIL": "replay@example.invalid", "GIT_AUTHOR_DATE": "2026-01-01T00:00:00Z",
    "GIT_COMMITTER_NAME": "replay", "GIT_COMMITTER_EMAIL": "replay@example.invalid",
    "GIT_COMMITTER_DATE": "2026-01-01T00:00:00Z", "GIT_CONFIG_NOSYSTEM": "1",
}


def scenario_layouts(scenario: dict) -> list[str]:
    """台本が再生される配置（layouts が無ければ両方）。"""
    return list(scenario.get("layouts") or LAYOUTS)


def _placeholders(sb: Sandbox) -> dict[str, str]:
    return {"$SB_ROOT": str(sb.root), "$SB_HOME": str(sb.home), "$SB_GLOBAL": str(sb.global_dir),
            "$SB_PROJECT": str(sb.project), "$STUB_URL": sb.stub_url, "$FIXED_PROJECT": FIXED_PROJECT}


def _expand(value: Any, turns: list[str], sb: Sandbox) -> Any:
    """$TURN・$TURN_PREV と砂場の場所の記号を、実際の値にする（入れ子の中も）。"""
    value = expand_turns(value, turns)
    marks = sorted(_placeholders(sb).items(), key=lambda kv: -len(kv[0]))

    def walk(v: Any) -> Any:
        if isinstance(v, str):
            for k, real in marks:
                v = v.replace(k, real)
            return v
        if isinstance(v, list):
            return [walk(x) for x in v]
        if isinstance(v, dict):
            return {k: walk(x) for k, x in v.items()}
        return v

    return walk(value)


def _resolve(sb: Sandbox, spec: str) -> Path:
    base, _, rel = spec.partition(":")
    roots = {"home": sb.home, "global": sb.global_dir, "project": sb.project, "root": sb.root}
    if base not in roots or not _:
        raise ValueError(f"files の path は <home|global|project|root>:<相対パス>: {spec}")
    p = (roots[base] / rel).resolve() if rel else roots[base]
    if p != sb.root and sb.root not in p.parents:
        raise ValueError(f"砂場の外は触らない: {spec}")
    return p


def _git_init(path: Path, sb: Sandbox) -> None:
    env = {"PATH": "/usr/bin:/bin", "HOME": str(sb.home), "LANG": "C.UTF-8", **_GIT_ENV}
    path.mkdir(parents=True, exist_ok=True)
    for args in (["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "replay"]):
        subprocess.run(["git", "-C", str(path), *args], env=env, check=True, capture_output=True, timeout=30)


def _apply_files(sb: Sandbox, ops: list[dict]) -> None:
    for op in ops:
        p = _resolve(sb, op["path"])
        kind = op["op"]
        if kind == "write":
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(op.get("content", ""), encoding="utf-8")
        elif kind == "mkdir":
            p.mkdir(parents=True, exist_ok=True)
        elif kind == "chmod":
            p.chmod(int(op["mode"], 8))
        elif kind == "remove":
            if p.is_dir() and not p.is_symlink():
                shutil.rmtree(p)
            elif p.exists() or p.is_symlink():
                p.unlink()
        elif kind == "git_init":
            _git_init(p, sb)
        else:
            raise ValueError(f"知らない files の op: {kind}")


def _step_env(scenario_env: dict, step_env: dict) -> dict[str, str | None]:
    """台本の env に手順の env を重ねる。値が空文字なら外す（None）。"""
    merged: dict[str, str | None] = {}
    for k, v in {**scenario_env, **step_env}.items():
        merged[k] = None if v == "" else str(v)
    return merged


def _result_dict(step_id: str, r: StepResult) -> dict:
    return {
        "step_id": step_id, "kind": r.kind, "name": r.name, "exit": r.exit, "stdout": r.stdout, "stderr": r.stderr,
        "http": [{k: h.get(k) for k in ("method", "path", "query", "body", "status")} for h in r.http],
        "spawns": r.spawns, "state": r.state, "spawn_timeout": r.spawn_timeout,
    }


def _legacy_state(step_id: str, state: dict[str, str], expected: dict[str, str]) -> dict[str, str]:
    """新設したファイルだけを内容まで検査して除き、残りは全件比較に渡す。"""
    remaining = state.copy()
    for key, value in expected.items():
        if remaining.pop(key, None) != value:
            raise ValueError(f"{step_id}: {key} が期待値と違う")
    return remaining


def _run_raw(path: Path, layout: str, root: Path, runtime_present: bool = False, legacy: bool = False) -> tuple[list[dict], list[tuple[str, float]], dict[str, str], list[str]]:
    """台本を再生し、記号化する前の結果・(Hook の名前, 時間) の列・場所の対応（記号 → パス）・出てきた順の印を返す。"""
    scenario = json.loads(Path(path).read_text(encoding="utf-8"))
    if layout not in scenario_layouts(scenario):
        raise ValueError(f"{scenario['name']} は {layout} では再生しない")
    opts = dict(scenario.get("sandbox") or {})
    real_isac_bin = bool(opts.pop("real_isac_bin", False))
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    raw: list[StepResult] = []
    out: list[dict] = []
    timing: list[tuple[str, float]] = []
    with StubServer(scenario.get("stub") or []) as stub:
        sb = make_sandbox(root, REPO, layout, stub.url, **opts)  # type: ignore[arg-type]
        library = sb.global_dir / "hooks/_runtime_route.sh"
        expected = {}
        if runtime_present:
            shutil.copy2(REPO / ".claude/hooks/_runtime_route.sh", library)
            (sb.global_dir / "runtime").mkdir()
            (sb.global_dir / "runtime/current").write_text("a" * 64 + "\n")
            (sb.global_dir / "state/runtime").mkdir(parents=True)
            expected["runtime/v1-control"] = "on initial\n"
            (sb.global_dir / "state/runtime/v1-control").write_text("on initial\n")
        else:
            library.unlink(missing_ok=True)
        if real_isac_bin:
            if layout != "direct":
                raise ValueError("real_isac_bin は direct のときだけ使える")
            (sb.project / "bin").mkdir(exist_ok=True)
            shutil.copy2(REPO / "bin" / "isac", sb.project / "bin" / "isac")
            _git_init(sb.project, sb)
        try:
            for n, st in enumerate(scenario["steps"], 1):
                turns = collect_turns(raw)
                kind = "event" if "event" in st else "cli" if "cli" in st else "send" if st.get("send") else None
                if kind is None:
                    raise ValueError(f"手順 {n} に event・cli・send のどれも無い")
                step_id = st.get("id") or f"{n}-{kind}"
                if "stub" in st:
                    stub.set_routes(_expand(st["stub"], turns, sb))
                _apply_files(sb, _expand(st.get("files") or [], turns, sb))
                env = _step_env(scenario.get("env") or {}, st.get("env") or {})
                if legacy:
                    env["ISAC_RUNTIME"] = "legacy"
                if kind == "event":
                    data = _expand(st.get("input") or {}, turns, sb)
                    if (runtime_present and st["event"] == "SessionStart"
                            and data.get("source") == "startup"
                            and env.get("ISAC_AUTO_SUMMARY_WORKER") != "1"):
                        index = hashlib.sha256(("claude-code\n" + data["session_id"]).encode()).hexdigest()
                        origin = hashlib.sha256(os.fsencode(sb.project.resolve())).hexdigest()
                        expected["runtime/routes/" + index] = (
                            f"format=1\nroute=legacy\norigin={origin}\nversion=-\ngeneration=-\n"
                        )
                    results = run_event(sb, st["event"], data, env)
                elif kind == "cli":
                    results = [run_cli(sb, _expand(st["cli"], turns, sb), _expand(st.get("stdin", ""), turns, sb), env)]
                else:
                    results = [run_send(sb, env)]
                if not results:  # matcher に当たる登録が無い（Read など）
                    out.append({"step_id": step_id, "kind": "hook", "name": "(no-match)", "exit": None, "stdout": "",
                                "stderr": "", "http": [], "spawns": [],
                                "state": _legacy_state(step_id, _snapshot_state(sb), expected),
                                "spawn_timeout": False})
                for r in results:
                    raw.append(r)
                    result = _result_dict(step_id, r)
                    result["state"] = _legacy_state(step_id, r.state, expected)
                    out.append(result)
                    timing.append((r.name, r.elapsed_ms))
        finally:
            # 書けなくした場所を戻す（砂場を消せるように）
            for p in sorted(root.rglob("*"), key=lambda x: len(x.parts)):
                try:
                    if p.is_dir() and not p.is_symlink() and not os.access(p, os.R_OK | os.W_OK | os.X_OK):
                        p.chmod(0o700)
                except OSError:
                    pass
    roots = {"<ROOT>": str(sb.root), "<HOME>": str(sb.home), "<GLOBAL>": str(sb.global_dir),
             "<PROJECT>": str(sb.project), "<BIN>": str(sb.bin_dir), "<REPO>": str(REPO),
             "<FIXED_PROJECT>": FIXED_PROJECT}
    return out, timing, roots, collect_turns(raw)


def run_scenario(path: Path, layout: str, root: Path, runtime_present: bool = False, legacy: bool = False) -> list[dict]:
    """台本を 1 回再生し、記号化した結果（手順ごとの step_id 付き。elapsed_ms は除く）を返す。"""
    out, _, roots, marks = _run_raw(path, layout, root, runtime_present, legacy)
    n = Normalizer()
    for t in marks:
        n.add_turn(t)
    return n.normalize(out, roots)


def _dump(results: list[dict]) -> str:
    return json.dumps(results, ensure_ascii=False, indent=1, sort_keys=True) + "\n"


def _diff(expected: str, actual: str, name: str) -> str:
    return "".join(difflib.unified_diff(expected.splitlines(True), actual.splitlines(True),
                                        f"golden/{name}", f"replay/{name}", n=3))


def _timed_out(results: list[dict]) -> list[str]:
    return [str(s.get("step_id")) for s in results if s.get("spawn_timeout")]


def _targets(args: argparse.Namespace) -> list[tuple[Path, str]] | None:
    paths = sorted(SCENARIO_DIR.glob("*.json"))
    if args.scenario:
        paths = [p for p in paths if p.stem == args.scenario]
        if not paths:
            print(f"台本が無い: {args.scenario}", file=sys.stderr)
            return None
    want = LAYOUTS if args.layout == "both" else (args.layout,)
    out = []
    for p in paths:
        for layout in scenario_layouts(json.loads(p.read_text(encoding="utf-8"))):
            if layout in want:
                out.append((p, layout))
    return out


def _check(path: Path, layout: str, work: Path, runtime_present: bool = False, legacy: bool = False) -> bool:
    name = f"{path.stem}.{layout}.json"
    res = run_scenario(path, layout, work / "a", runtime_present, legacy)
    if bad := _timed_out(res):
        print(f"NG   {name}: 裏の起動の待ちが期限切れ（{', '.join(bad)}）")
        return False
    golden = GOLDEN_DIR / name
    if not golden.is_file():
        print(f"NG   {name}: 基準データが無い（--update で作る）")
        return False
    expected = _dump(json.loads(golden.read_text(encoding="utf-8")))
    actual = _dump(res)
    if expected != actual:
        print(f"DIFF {name}")
        print(_diff(expected, actual, name))
        return False
    print(f"OK   {name}")
    return True


def _update(path: Path, layout: str, work: Path) -> bool:
    name = f"{path.stem}.{layout}.json"
    a = run_scenario(path, layout, work / "a")
    b = run_scenario(path, layout, work / "b")
    if bad := _timed_out(a) + _timed_out(b):
        print(f"NG   {name}: 裏の起動の待ちが期限切れ（{', '.join(bad)}）。書かない")
        return False
    if a != b:
        print(f"NG   {name}: 2 回の再生が一致しない。書かない")
        print(_diff(_dump(a), _dump(b), name))
        return False
    GOLDEN_DIR.mkdir(parents=True, exist_ok=True)
    (GOLDEN_DIR / name).write_text(_dump(a), encoding="utf-8")
    print(f"OK   {name}（書いた）")
    return True


def _timing(targets: list[tuple[Path, str]], work: Path) -> int:
    per_hook: dict[str, list[float]] = {}
    for path, layout in targets:
        for i in range(TIMING_RUNS):
            _, timing, _, _ = _run_raw(path, layout, work / f"{path.stem}-{layout}-{i}")
            for name, ms in timing:
                per_hook.setdefault(name, []).append(ms)
    rc = 0
    print(f"{'Hook':<40} {'n':>5} {'中央値ms':>10} {'最大ms':>10}")
    for name in sorted(per_hook):
        xs = per_hook[name]
        mx = max(xs)
        flag = ""
        if mx >= TIMING_LIMIT_MS:
            rc, flag = 1, "  <- 5,000 ms 以上"
        print(f"{name:<40} {len(xs):>5} {statistics.median(xs):>10.0f} {mx:>10.0f}{flag}")
    return rc


def main(argv: list[str] | None = None) -> int:
    """CLI の入口。一致で 0、差・揺れ・期限切れで 1、呼び方の誤り・root での実行で 2。"""
    ap = argparse.ArgumentParser(description="今の Hook を場面の台本で再生し、基準データと比べる")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_const", const="check", dest="mode")
    mode.add_argument("--update", action="store_const", const="update", dest="mode")
    mode.add_argument("--timing", action="store_const", const="timing", dest="mode")
    ap.add_argument("--layout", choices=["direct", "linked", "both"], default="both")
    ap.add_argument("--scenario", default=None, help="台本の名前（scenarios/<名前>.json）。無ければ全部")
    ap.add_argument("--runtime-present", action="store_true", help="配布済みの入口で旧経路を検査")
    ap.add_argument("--legacy", action="store_true", help="ISAC_RUNTIME=legacy を明示")
    args = ap.parse_args(argv)
    if (args.runtime_present or args.legacy) and args.mode in ("timing", "update"):
        ap.error("経路の指定は --check 専用")
    if os.geteuid() == 0:
        # root は chmod で書けなくした場所にも書けるので、failures の「書き込み不能」の手順が基準データと違ってしまう
        print("run_replay.py: root では流さない（書き込み不能の場面が再現できない）。一般の利用者で流す", file=sys.stderr)
        return 2
    targets = _targets(args)
    if targets is None:
        return 2
    with tempfile.TemporaryDirectory(prefix="isac-replay-") as tmp:
        work = Path(tmp)
        if args.mode == "timing":
            return _timing(targets, work)
        ok = True
        for i, (path, layout) in enumerate(targets):
            if args.mode == "update":
                ok = _update(path, layout, work / str(i)) and ok
            else:
                ok = _check(path, layout, work / str(i), args.runtime_present, args.legacy) and ok
        return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())

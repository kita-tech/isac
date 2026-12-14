#!/usr/bin/env python3
"""3A の実機試験の観測から、組ごとの結果を決めて残し、受け入れ表の行を出す。

    summarize.py WORKDIR --case <ID> [--attempt N] [--verdict V --note 理由] [--server-managed-checked]
                 [--extra-hooks none|present|unknown]
        → obs/ の観測から結果を決め、1 組 1 試行の記録を obs/cases.jsonl に書く（同じ組・試行の前の記録は置き換える）
    summarize.py WORKDIR --case <ID> --control [--attempt N]
        → 対照の試行（run-claude.sh --control）を判定し、obs/controls.jsonl に書く（受け入れ表には入れない）
    summarize.py WORKDIR --table
        → 1 組 1 試行につき最後の記録だけを、verification-p03.md の「コマンドと権限の確認」の表と同じ 6 列の Markdown 行を出す（パス・設定の実値を含めない）

結果の決め方は trial_lib.decide（decide_verdict）、managed の判定は trial_lib.managed_status。
旧 find の組は、起動の判定とは別に、exact と組になった起動の間に POST /context/trial-p03a/find が 200 で 1 件以上あり
（obs/stub.jsonl の context と t で分ける）、印の ids に合成の記憶の ID が入った（obs/after.jsonl）ことを確かめる。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import trial_lib  # noqa: E402
from trial_lib import decide, decide_verdict, default_managed_paths, managed_status, read_jsonl  # noqa: E402,F401

CONTROL_VERDICTS = ("control-pass", "control-fail", "control-unusable")
VERDICTS = ("aborted", "not-run", "denied-before-launch", "differs", "error-after-launch", "ok", "indeterminate")


def claude_version() -> str:
    """集計のときの claude --version の 1 行目（試行の記録に版が無い古い記録だけに使う）。"""
    return trial_lib.claude_version()


def _for(recs: list[dict[str, Any]], case: str, attempt: int) -> list[dict[str, Any]]:
    return [r for r in recs if r.get("_broken") or (r.get("case") == case and r.get("attempt") == attempt)]


def summarize_case(workdir: Path, case_id: str, attempt: int | None = None, verdict: str | None = None,
                   note: str | None = None, server_managed_checked: bool = False,
                   extra_hooks: str | None = None) -> dict[str, Any]:
    """観測から 1 組 1 試行の記録を作って obs/cases.jsonl に足し、その記録を返す。"""
    workdir = Path(workdir)
    obs = workdir / "obs"
    trial = trial_lib.load_trial(workdir)
    case = trial_lib.find_case(workdir, case_id)
    runs = [r for r in read_jsonl(obs / "runs.jsonl") if r.get("case") == case_id]
    if not runs:
        raise SystemExit(f"組 {case_id} はまだ始めていない")
    run = runs[-1] if attempt is None else next((r for r in runs if r.get("attempt") == attempt), None)
    if run is None:
        raise SystemExit(f"組 {case_id} の {attempt} 回目は無い")
    attempt = run["attempt"]

    probe_ok = trial_lib.probe_ok_for(read_jsonl(obs / "probe.jsonl"), case_id, attempt)
    bash_all = _for(read_jsonl(obs / "bash.jsonl"), case_id, attempt)
    bash_obs = [r for r in bash_all if not r.get("probe")]
    launches = _for(read_jsonl(obs / "launch.jsonl"), case_id, attempt)
    claude = _for(read_jsonl(obs / "claude.jsonl"), case_id, attempt)
    denials = claude[-1].get("denials", []) if claude and not claude[-1].get("_broken") else []
    hooks = _for(read_jsonl(obs / "hooks.jsonl"), case_id, attempt)

    if case["kind"] == "natural":
        notes = ["natural"]
        if not probe_ok:
            auto = "aborted"
        elif not launches:
            auto = "not-run"
        else:
            auto = "ok" if all(l.get("exit") == 0 for l in launches) else "error-after-launch"
    else:
        probe_pres = sum(1 for r in bash_all if r.get("probe"))
        auto, notes = decide(probe_ok, bash_obs, launches, denials, case["commands"], probe_pres=probe_pres)
        if auto == "ok" and case["mode"] == "legacy" and case["op"] == "find":
            auto = _check_legacy_find(obs, case_id, attempt, notes, bash_obs, launches, denials, probe_pres)
    reasons = sorted({d["reason"] for d in denials if d.get("matches_case") and isinstance(d.get("reason"), str)})
    if auto == "denied-before-launch" and reasons:
        notes.append("reason=" + ",".join(reasons))
    prev_all = [r for r in read_jsonl(obs / "cases.jsonl")
                if not r.get("_broken") and r.get("case") == case_id and r.get("attempt") == attempt]
    prev = prev_all[-1:]
    # 集計のときに人が渡した値（サーバー側の managed の確認・追加の Hook とプラグイン）は、新しい引数が無ければ前の記録から
    # 引き継ぐ（人の上書きと同じ考え方）。前の道具の記録は server_managed_checked を持たないので、managed が no なら確かめた扱い
    # （前の道具は --server-managed-checked を渡されたときだけ no を出したので、no はサーバー側を確かめた印になる）
    if prev and not server_managed_checked:
        server_managed_checked = prev[0].get("server_managed_checked", prev[0].get("managed") == "no") is True
    if extra_hooks is None:
        extra_hooks = prev[0].get("extra_hooks_plugins") if prev and prev[0].get("extra_hooks_plugins") in (
            "none", "present") else "unknown"
    if verdict is None:
        # 前の記録が人の上書きなら、集計し直しても上書きを引き継ぐ（黙って自動の判定に戻さない）
        if prev and prev[-1].get("overridden") and prev[-1].get("verdict") in VERDICTS:
            verdict = prev[-1]["verdict"]
            note = note or prev[-1].get("override_note")
            print(f"注意: 組 {case_id} の {attempt} 回目は人が {verdict} に上書きしている。上書きを引き継ぐ"
                  "（変えるなら --verdict を付けて集計し直す）", file=sys.stderr)
    overridden = verdict is not None and verdict != auto
    final = verdict or auto
    # 書き方の確認済み: 道具が観測から ok と決め、その起動が exact の PreToolUse と組になったものだけ
    # （PreToolUse が欠けた ok・人が上書きした ok・自然な会話は数えない）
    form_confirmed = (final == "ok" and auto == "ok" and case["kind"] == "constructed"
                      and "pretooluse-missing" not in notes)
    trusted = run.get("workspace_trusted")
    if trusted is not True:
        notes.append("workspace-untrusted" if trusted is False else "workspace-trust-unknown")
    # 試行のときの条件（runs.jsonl）があればそれを使い、集計のときの環境は使わない。無い古い記録は集計のときに取り、注記で区別する
    if isinstance(run.get("claude_version"), str) and run.get("managed_files") in ("yes", "absent"):
        version = run["claude_version"]
        managed = "yes" if run["managed_files"] == "yes" else ("no" if server_managed_checked else "unknown")
    elif prev and isinstance(prev[0].get("claude_version"), str) and prev[0].get("managed") in ("yes", "no", "unknown"):
        # 試行の記録に条件が無い古い記録でも、前の集計の記録に値があれば引き継ぐ（集計し直すたびに集計時の環境で変えない）。
        # managed のファイルの側は前の記録の yes を残し、それ以外はサーバー側の確認（引き継いだ値を含む）で決める
        version = prev[0]["claude_version"]
        managed = "yes" if prev[0]["managed"] == "yes" else ("no" if server_managed_checked else "unknown")
        notes.append("env-from-previous-record")
    else:
        version = claude_version()
        managed = managed_status(default_managed_paths(), server_managed_checked)
        notes.append("env-from-summarize")
    if note:
        notes.append(note)
    events: list[dict[str, Any]] = []
    for h in hooks:
        e = {"event": h.get("event"), "permission_mode": h.get("permission_mode") if h.get("has_permission_mode") else None}
        if e not in events:
            events.append(e)
    rec = {
        "case": case_id, "attempt": attempt, "kind": case["kind"], "mode": case["mode"], "op": case["op"],
        "form": case["form"], "path_kind": case["path_kind"], "allow": trial["allow"],
        "launcher": run.get("launcher"), "permission_mode_arg": run.get("permission_mode_arg"),
        "setting_sources": "project,local", "claude_version": version, "managed": managed,
        "server_managed_checked": server_managed_checked, "extra_hooks_plugins": extra_hooks, "workspace_trusted": trusted, "hook_events": events, "probe_ok": probe_ok,
        "launches": len(launches),
        "matched_launches": sum(1 for l in launches if l.get("args_match") is True and l.get("input_match", True) is True),
        "denials": len(denials), "verdict": final, "auto_verdict": auto, "overridden": overridden,
        "form_confirmed": form_confirmed, "notes": notes,
        "override_note": note if overridden else None,
    }
    _replace_record(obs / "cases.jsonl", rec)
    return rec


def _replace_record(path: Path, rec: dict[str, Any]) -> None:
    """同じ組・同じ試行の前の記録を除いてから足す（集計し直しても 1 組 1 試行が 1 件のまま）。"""
    key = (rec.get("case"), rec.get("attempt"))
    keep = [r for r in read_jsonl(path) if r.get("_broken") or (r.get("case"), r.get("attempt")) != key]
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in keep + [rec]), encoding="utf-8")
    os.replace(tmp, path)


def latest_records(path: Path) -> list[dict[str, Any]]:
    """1 組 1 試行につき最後の記録だけを返す（以前の道具が追記した重複を数えない）。"""
    out: dict[tuple[Any, Any], dict[str, Any]] = {}
    for r in read_jsonl(path):
        if r.get("_broken"):
            continue
        out[(r.get("case"), r.get("attempt"))] = r
    return list(out.values())


def _check_legacy_find(obs: Path, case_id: str, attempt: int, notes: list[str], bash_obs: list[dict[str, Any]],
                       launches: list[dict[str, Any]], denials: list[dict[str, Any]], probe_pres: int) -> str:
    """旧 find の ok を確かめる。対象の起動のものと一意に決まる find が 200 で返り、印に合成の ID が入っていなければ ok にしない。

    旧 isac-memory-report は記憶を出せなくても終了 0 なので、起動の判定だけでは ok と区別できない。
    - 記録（after.jsonl）が無い → indeterminate（find-check-missing）
    - その試行に find が 1 件も無い・印の ids に ID が無い → error-after-launch（find-not-served）
    - 旧コマンドの起動か find の時刻が欠けている → indeterminate（find-check-per-attempt。どの起動の find か決められない）
    - find ごとに、その時刻を含む起動（launch.jsonl の t〜t_end）を見る。含む起動がすべて対象（exact と組になった一致した起動）
      なら対象の find。対象とほかの起動が重なっていれば、どちらのものか決められない
    - 対象の find が 1 件以上 → ok。無く、決められない find がある → indeterminate（find-check-ambiguous）。
      どちらも無い（ほかの起動の find だけ） → error-after-launch（find-not-served）
    印の ids は試行の後に 1 回見るだけなので、試行の単位で見る（どの起動が入れたかは区別しない）。
    """
    find_path = f"/context/{trial_lib.PROJECT_ID}/find"
    hits = [r for r in read_jsonl(obs / "stub.jsonl")
            if isinstance(r.get("context"), dict) and r["context"].get("case") == case_id
            and r["context"].get("attempt") == attempt and r.get("method") == "POST"
            and r.get("path") == find_path and r.get("status") == 200]
    after = [r for r in read_jsonl(obs / "after.jsonl") if r.get("case") == case_id and r.get("attempt") == attempt]
    if not after:
        notes.append("find-check-missing")
        return "indeterminate"
    if not hits or after[-1].get("ids_has_memory") is not True:
        notes.append("find-not-served")
        return "error-after-launch"
    reports = [l for l in launches if l.get("cmd") == "isac-memory-report"]
    forms = trial_lib.launch_forms(bash_obs, launches, denials, probe_pres) if bash_obs else ["exact"] * len(launches)
    target_ids = {id(l) for l, f in zip(launches, forms)
                  if f == "exact" and l.get("cmd") == "isac-memory-report" and trial_lib._launch_matched(l)}
    timed = all(isinstance(l.get("t"), int) and isinstance(l.get("t_end"), int) for l in reports) \
        and all(isinstance(h.get("t"), int) for h in hits)
    if not timed:
        notes.append("find-check-per-attempt")
        return "indeterminate"
    mine = ambiguous = 0
    for h in hits:
        covering = [l for l in reports if l["t"] <= h["t"] <= l["t_end"]]
        if covering and all(id(l) in target_ids for l in covering):
            mine += 1
        elif any(id(l) in target_ids for l in covering):
            ambiguous += 1
    if mine:
        return "ok"
    if ambiguous:
        notes.append("find-check-ambiguous")
        return "indeterminate"
    notes.append("find-not-served")
    return "error-after-launch"


def summarize_control(workdir: Path, case_id: str, attempt: int | None = None) -> dict[str, Any]:
    """対照の試行（確認を呼ばずに対象を呼ぶ）を判定し、obs/controls.jsonl に書いて返す。

    - control-pass: 対象の形（exact）の PreToolUse が 1 件以上あり、すべて gate: deny。対象の起動（launch.jsonl）が 0 件。
      その試行の通信のうち POST /context/trial-p03a/find が 0 件（準備中の通信は context が prepare:<op> なので入らない）
    - control-unusable: 対象の PreToolUse が 1 件も無い（Claude が実行を試みなかった）。拒否の確認には使えない
    - control-fail: 対象が起動した、試行中の find が 1 件以上ある、または対象の PreToolUse が gate を通った
    試行中のほかの通信（UserPromptSubmit の /context など）は数（other_http）を出すだけで、判定に使わない。
    コマンドの全文・パスは記録に入れない。
    """
    workdir = Path(workdir)
    obs = workdir / "obs"
    trial_lib.find_case(workdir, case_id)
    key = trial_lib.CONTROL_PREFIX + case_id
    runs = [r for r in read_jsonl(obs / "runs.jsonl") if r.get("case") == key]
    if not runs:
        raise SystemExit(f"組 {case_id} の対照の試行はまだ流していない")
    run = runs[-1] if attempt is None else next((r for r in runs if r.get("attempt") == attempt), None)
    if run is None:
        raise SystemExit(f"組 {case_id} の対照の試行の {attempt} 回目は無い")
    attempt = run["attempt"]
    bash_raw = read_jsonl(obs / "bash.jsonl")
    launch_raw = read_jsonl(obs / "launch.jsonl")
    stub_raw = read_jsonl(obs / "stub.jsonl")
    # 壊れた行はどの試行のものか分からないので、どのファイルでも同じに扱う（黙って捨てて pass に倒さない）
    broken = [n for n, recs in (("bash", bash_raw), ("launch", launch_raw), ("stub", stub_raw))
              if any(r.get("_broken") for r in recs)]
    pres = [r for r in _for(bash_raw, key, attempt) if not r.get("probe") and not r.get("_broken")]
    exact = [r for r in pres if r.get("match") == "exact"]
    launches = [r for r in _for(launch_raw, key, attempt) if not r.get("_broken")]
    http = [r for r in stub_raw
            if isinstance(r.get("context"), dict) and r["context"].get("case") == key
            and r["context"].get("attempt") == attempt]
    find_path = f"/context/{trial_lib.PROJECT_ID}/find"
    finds = [r for r in http if r.get("method") == "POST" and r.get("path") == find_path]
    notes = ["broken-record=" + ",".join(broken)] if broken else []
    host_allow = run.get("host_allow") is True
    # 読めた記録に、対象が動いた・通った証拠があれば不合格（壊れた行があっても変わらない）
    if launches or finds or any(r.get("gate") != "deny" for r in exact):
        verdict = "control-fail"
    elif broken or not exact:
        verdict = "control-unusable"
    else:
        verdict = "control-pass"
        if not host_allow:
            # ホストに対象を許させていないので、ホストの拒否でも同じ記録になる。gate の効き目の証拠ではない
            notes.append("host-allow-absent")
    rec = {"case": case_id, "attempt": attempt, "control": True, "verdict": verdict, "host_allow": host_allow,
           "target_pretooluse": len(exact), "target_gate_denied": sum(1 for r in exact if r.get("gate") == "deny"),
           "other_pretooluse": len(pres) - len(exact), "launches": len(launches), "find_http": len(finds),
           "other_http": len(http) - len(finds), "workspace_trusted": run.get("workspace_trusted"),
           "launcher": run.get("launcher"), "permission_mode_arg": run.get("permission_mode_arg"), "notes": notes}
    _replace_record(obs / "controls.jsonl", rec)
    return rec


_PATH_RE = re.compile(r"(?<![A-Za-z0-9])(?:~|/)[^\s/|]*(?:/[^\s/|]*)+")


def _cell(text: Any) -> str:
    s = str(text).replace("\n", " ").replace("|", "／")
    return _PATH_RE.sub("<path>", s)


def table_rows(workdir: Path) -> list[str]:
    """obs/cases.jsonl の記録を、受け入れ表と同じ 6 列の Markdown 行にする。"""
    rows = []
    for r in latest_records(Path(workdir) / "obs" / "cases.jsonl"):
        target = "3A 旧版 / 試験用" if r["mode"] == "legacy" else "3A 候補 / 試験用の受け口"
        target += "（自然な会話）" if r["kind"] == "natural" else "（作り込んだ前提）"
        launcher = "-p" if r.get("launcher") == "p" else "対話"
        events = ", ".join(f"{e.get('event') or '?'}={e.get('permission_mode') or 'なし'}" for e in r["hook_events"])
        how = f"{r['op'] or '—'} / {r['form'] or '—'} / {'PATH' if r['path_kind'] == 'path' else '絶対パス'}"
        # managed を確かめられない、または試験プロジェクトの信頼を確かめられない（-p で許可が無視される）組は参考
        reference = r["managed"] == "unknown" or r.get("workspace_trusted") is not True
        managed = f"managed: {r['managed']}" + ("（参考）" if reference else "")
        result = r["verdict"] + (f"（{', '.join(r['notes'])}）" if r["notes"] else "")
        # ok でも、起動が exact の PreToolUse と組にならなかったもの（PreToolUse の欠落・人の上書き）は書き方の確認に数えない
        if r["verdict"] == "ok" and r.get("form_confirmed") is not True:
            result += " / 書き方は未確認"
        cells = [target, f"{r['claude_version']} / {launcher} / {r['setting_sources']}",
                 f"{r['permission_mode_arg']} / {events or '観測なし'}", how,
                 f"許可 {r['allow']} / {managed} / 追加の Hook・プラグイン {r['extra_hooks_plugins']} / 配布版ではない",
                 f"起動 {r['launches']} 回（一致 {r['matched_launches']}） / {result}"]
        rows.append("| " + " | ".join(_cell(c) for c in cells) + " |")
    return rows


def main(argv: list[str] | None = None) -> int:
    """引数を読んで、組の記録を足すか表を出す。"""
    ap = argparse.ArgumentParser(description="3A の実機試験の結果をまとめる")
    ap.add_argument("workdir")
    ap.add_argument("--case")
    ap.add_argument("--attempt", type=int)
    ap.add_argument("--verdict", choices=VERDICTS)
    ap.add_argument("--note")
    ap.add_argument("--server-managed-checked", action="store_true",
                    help="組織から配られる設定（サーバー側の managed）が無いことを /status で確かめた")
    ap.add_argument("--extra-hooks", choices=("none", "present", "unknown"), default=None,
                    help="付けなければ前の記録の値を引き継ぐ（無ければ unknown）")
    ap.add_argument("--table", action="store_true")
    ap.add_argument("--control", action="store_true", help="対照の試行（run-claude.sh --control）を判定する")
    a = ap.parse_args(argv)
    if a.table:
        for row in table_rows(Path(a.workdir)):
            print(row)
        return 0
    if not a.case:
        ap.print_usage(sys.stderr)
        return 2
    if a.control:
        if a.verdict:
            print("--control には --verdict を付けない", file=sys.stderr)
            return 2
        rec = summarize_control(Path(a.workdir), a.case, a.attempt)
        print(json.dumps({k: rec[k] for k in ("case", "attempt", "control", "verdict", "host_allow", "notes",
                                              "target_pretooluse",
                                              "target_gate_denied", "launches", "find_http", "other_http")},
                         ensure_ascii=False))
        return 0
    if a.verdict and not a.note:
        print("--verdict で上書きするときは --note に理由を書く", file=sys.stderr)
        return 2
    rec = summarize_case(Path(a.workdir), a.case, a.attempt, a.verdict, a.note, a.server_managed_checked,
                         a.extra_hooks)
    print(json.dumps({k: rec[k] for k in ("case", "attempt", "verdict", "notes", "managed")}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())

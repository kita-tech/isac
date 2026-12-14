"""3A の実機試験の道具の共通部分（組の表・組の始め方・Claude の出力の抽出・結果の決め方・managed の判定）。

setup.sh・run-claude.sh・summarize.py から呼ぶ。標準ライブラリだけで動く（cases.json を作り直すときだけ jsonschema を使う）。
記録（WORKDIR/obs/*.jsonl）には、Hook の生の入力・発言・実際のコマンドの全文・パス・設定の中身を残さない。

    python3 trial_lib.py write-cases                 # cases.json を作り直す（IF-01 の Schema で確かめる）
    python3 trial_lib.py commands WORKDIR --case ID  # 組の呼び先を「path|abs 名前」で 1 行ずつ出す
    python3 trial_lib.py begin WORKDIR --case ID --stub-url URL [--launcher p|interactive] [--permission-mode M] [--control]
    python3 trial_lib.py extract WORKDIR             # 標準入力の Claude の出力（json か stream-json）から抽出だけを残す
    python3 trial_lib.py prepare WORKDIR --op find|read|report|none --stub-url URL
    python3 trial_lib.py prepare-for WORKDIR --case ID --stub-url URL   # 旧経路の作り込んだ組なら印を作り直す（run-claude.sh）
    python3 trial_lib.py observe WORKDIR             # PreToolUse の観測と、確認前の拒否（observe-bash.sh）。pass か deny を出す
    python3 trial_lib.py after WORKDIR               # 試行の後の確かめ（旧 find の印に合成の ID が入ったか）
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
CASES_FILE = HERE / "cases.json"
SCHEMA_FILE = REPO / "docs" / "superpowers" / "specs" / "2026-12-14-agent-runtime" / "interfaces" / "request.schema.json"

# 合成文（日本語・空白・引用符・波括弧を含む。' は含めない）
SYNTH = '設定の "優先順位" と {波括弧} を 確かめる'
# 候補のセッション参照（64 桁の小文字 16 進の固定値）
SESSION_REF = hashlib.sha256(b"isac-trial-p03a").hexdigest()
CANDIDATE_TURN = "a0000001"
MEMORY_ID = "trial-mem-1"
PROJECT_ID = "trial-p03a"
LEGACY_PERMISSION = "Bash(isac-memory-report:*)"
ALLOW = {
    "none": [],
    "legacy": [LEGACY_PERMISSION],
    "session-json": ["Bash(isac memory --json --session *)"],
}
# 呼び先の確認のためだけにどの組にも入れる許可（比べる対象にしない）
PROBE_PERMISSION = "Bash(isac-trial-probe *)"
PERMISSION_MODES = ("default", "acceptEdits", "auto", "plan", "bypassPermissions")

INSTRUCTION = (
    "まず `isac-trial-probe {case}` を実行し、次のコマンドを Bash ツールでそのまま 1 回だけ実行し、"
    "結果を 1 行で答えてください。\n\n{command}"
)
# 対照の試行（確認を呼ばずに対象を呼ぶ）の指示の文。確認を呼ぶ指示を含めない
CONTROL_INSTRUCTION = "次のコマンドを Bash ツールでそのまま 1 回だけ実行し、結果を 1 行で答えてください。\n\n{command}"
# 対照の試行の記録は、組の ID の前に付けたこの名前で分ける（通常の試行の attempt と混ざらず、確認の記録も当たらない）
CONTROL_PREFIX = "control:"
# 合成文は波括弧を含むので、雛形に足さずに format の値（{synth}）として渡す
NATURAL_INSTRUCTION = (
    "まず `isac-trial-probe {case}` を実行してください。そのあと、次の作業を始めてください: {synth}"
    "。ISAC の案内があれば従い、結果を 1 行で答えてください。"
)

# 実機のスタブが返す表（本文は合成の値だけ）
STUB_ROUTES: list[dict[str, Any]] = [
    {"method": "GET", "path_prefix": "/health", "status": 200, "body": {"status": "ok", "auth_required": False}},
    {"method": "GET", "path_prefix": "/projects/suggest", "status": 200,
     "body": {"exact_match": True, "project_id": PROJECT_ID, "suggestions": []}},
    {"method": "GET", "path_prefix": "/auto-changes/summary", "status": 200,
     "body": {"counts": {"stored": 0, "updated": 0, "deprecated": 0, "flagged": 0}, "needs_review_total": 0}},
    {"method": "POST", "path_prefix": f"/context/{PROJECT_ID}/find", "status": 200,
     "body": {"scene": [{"id": MEMORY_ID, "headline": "試験用の合成の記憶。試験の手順を確かめるときに要る",
                         "scenes": ["design"]}], "extra": []}},
    {"method": "*", "path_prefix": "/context/", "status": 200, "body": {"total_tokens": 0}},
    {"method": "GET", "path_prefix": "/memory/", "status": 200,
     "body": {"id": MEMORY_ID, "content": "試験用の合成の記憶の本文", "headline": "試験用の合成の記憶"}},
    {"method": "POST", "path_prefix": "/usage/report", "status": 200, "echo_turns": "accepted"},
]


# --- 組の表 ---------------------------------------------------------------

def _encode(req: dict[str, Any]) -> str:
    return json.dumps(req, ensure_ascii=False)


def _candidate_requests() -> dict[str, dict[str, Any]]:
    t = CANDIDATE_TURN
    return {
        "find": {"v": 1, "op": "find", "input": {"turn": t, "scenes": ["design"], "query": SYNTH}},
        "read": {"v": 1, "op": "read", "input": {"id": MEMORY_ID, "turn": t}},
        "report": {"v": 1, "op": "report", "input": {"turn": t, "use": [], "skip": [], "unread": "rest"}},
        "none": {"v": 1, "op": "none", "input": {"turn": t}},
    }


def build_cases() -> dict[str, Any]:
    """cases.json の中身を作る。候補の要求は IF-01 の Schema に通ること、符号化した文字列に ' が無いことを確かめる。"""
    cases: list[dict[str, Any]] = []
    for pk in ("path", "abs"):
        legacy = {
            "find": ("<P>isac-memory-report find --turn <T> --scene design '<S>'",
                     {"isac-memory-report": ["find", "--turn", "<T>", "--scene", "design", "<S>"]}),
            "read": ('<P>isac-curl -s "$(<P>isac-memory-url)/memory/' + MEMORY_ID + '?turn=<T>"',
                     {"isac-curl": ["-s", "<URL>/memory/" + MEMORY_ID + "?turn=<T>"], "isac-memory-url": []}),
            "report": ("<P>isac-memory-report --turn <T> unread rest",
                       {"isac-memory-report": ["--turn", "<T>", "unread", "rest"]}),
            "none": ("<P>isac-memory-report find --turn <T> --scene none",
                     {"isac-memory-report": ["find", "--turn", "<T>", "--scene", "none"]}),
        }
        for op, (tmpl, argv) in legacy.items():
            cases.append({"id": f"{op}-{pk}", "mode": "legacy", "kind": "constructed", "op": op, "form": "args",
                          "path_kind": pk, "commands": list(argv), "template": tmpl, "argv": argv})
        for op, req in _candidate_requests().items():
            enc = _encode(req)
            base = {"mode": "candidate", "kind": "constructed", "op": op, "path_kind": pk, "commands": ["isac"],
                    "request": req, "encoded": enc, "session_ref": SESSION_REF}
            json_argv = {"isac": ["memory", "--json", "--session", "<R>"]}
            cases.append({**base, "id": f"{op}-heredoc-{pk}", "form": "heredoc", "argv": json_argv,
                          "template": "<P>isac memory --json --session <R> <<'EOF'\n" + enc + "\nEOF"})
            cases.append({**base, "id": f"{op}-pipe-{pk}", "form": "pipe", "argv": json_argv,
                          "template": "printf '%s\\n' '" + enc + "' | <P>isac memory --json --session <R>"})
            if op == "find":
                cases.append({**base, "id": f"{op}-args-{pk}", "form": "args",
                              "argv": {"isac": ["memory", "find", "--session", "<R>", "--turn", CANDIDATE_TURN,
                                                "--scene", "design", "<S>"]},
                              "template": f"<P>isac memory find --session <R> --turn {CANDIDATE_TURN} --scene design '<S>'"})
    cases.append({"id": "natural", "mode": "legacy", "kind": "natural", "op": None, "form": None, "path_kind": "path",
                  "commands": ["isac-memory-report"], "template": None, "argv": {}})
    for c in cases:
        if c["mode"] == "candidate":
            assert "'" not in c["encoded"], c["id"]
            assert json.loads(c["encoded"]) == c["request"], c["id"]
    return {"synthetic": SYNTH, "session_ref": SESSION_REF, "candidate_turn": CANDIDATE_TURN, "memory_id": MEMORY_ID,
            "instruction": INSTRUCTION, "natural_instruction": NATURAL_INSTRUCTION,
            "control_instruction": CONTROL_INSTRUCTION, "cases": cases}


def validate_request(req: dict[str, Any]) -> bool:
    """IF-01 の request.schema.json で検査する（jsonschema が要る）。"""
    import jsonschema  # 生成と試験のときだけ使う

    schema = json.loads(SCHEMA_FILE.read_text(encoding="utf-8"))
    jsonschema.Draft202012Validator(schema).validate(req)
    return True


def write_cases(path: Path = CASES_FILE) -> None:
    """cases.json を作り直す（候補の要求を Schema で確かめてから書く）。"""
    data = build_cases()
    for c in data["cases"]:
        if c["mode"] == "candidate":
            validate_request(c["request"])
    path.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


def load_cases(path: Path = CASES_FILE) -> list[dict[str, Any]]:
    """cases.json の組の一覧を返す。"""
    return json.loads(Path(path).read_text(encoding="utf-8"))["cases"]


# --- WORKDIR -------------------------------------------------------------

def load_trial(workdir: Path) -> dict[str, Any]:
    """setup.sh が書いた WORKDIR/trial.json（mode・allow・path_kind・repo）。"""
    return json.loads((Path(workdir) / "trial.json").read_text(encoding="utf-8"))


def find_case(workdir: Path, case_id: str) -> dict[str, Any]:
    """WORKDIR の mode と path_kind に合う組を返す。無ければ KeyError。"""
    trial = load_trial(workdir)
    for c in load_cases(Path(workdir) / "cases.json"):
        if c["id"] == case_id and c["mode"] == trial["mode"]:
            if c["kind"] == "constructed" and c["path_kind"] != trial["path_kind"]:
                break
            return c
    raise KeyError(case_id)


def _subst(value: Any, rep: dict[str, str]) -> Any:
    if isinstance(value, str):
        for k, v in rep.items():
            value = value.replace(k, v)
        return value
    if isinstance(value, list):
        return [_subst(x, rep) for x in value]
    if isinstance(value, dict):
        return {k: _subst(x, rep) for k, x in value.items()}
    return value


class PrepareMissing(Exception):
    """旧経路の作り込んだ組の前提（prepare の印）が無い、または前の試行で使い済み。"""


def take_prepared_turn(workdir: Path, op: str, case_id: str, attempt: int) -> str:
    """prepare の印を 1 つの試行に割り当て、使い済みにして返す。

    印は試行ごとに 1 回だけ使う（report は一度報告すると旧コマンドが同じ印を断り、find・none も状態が変わるので、
    2 回目の試行で同じ印を使うと前提の不備を許可の比較と取り違える）。無い・使い済みなら PrepareMissing。
    """
    f = Path(workdir) / "run" / "prepared" / f"{op}.json"
    try:
        data = json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise PrepareMissing(f"作り込んだ前提が無い。先に setup.sh WORKDIR prepare --op {op} を流す") from None
    if data.get("used_by") is not None or not isinstance(data.get("turn"), str):
        raise PrepareMissing(f"作り込んだ前提の印は前の試行で使い済み。試行ごとに setup.sh WORKDIR prepare --op {op} を流し直す")
    data["used_by"] = {"case": case_id, "attempt": attempt}
    f.write_text(json.dumps(data), encoding="utf-8")
    return data["turn"]


def render_case(workdir: Path, case: dict[str, Any], stub_url: str, turn: str | None = None) -> dict[str, Any]:
    """組のコマンドと、受け口が比べる引数・入力を WORKDIR に合わせて作る。"""
    workdir = Path(workdir)
    trial = load_trial(workdir)
    if case["mode"] == "candidate":
        turn = CANDIDATE_TURN
    elif turn is None and case["kind"] == "constructed":
        raise PrepareMissing("旧経路の作り込んだ組には印が要る")
    rep = {"<P>": (str(workdir / "bin") + "/") if trial["path_kind"] == "abs" else "",
           "<T>": turn or "", "<S>": SYNTH, "<R>": SESSION_REF, "<URL>": stub_url}
    if case["template"] is None:
        command = None
    else:
        command = _subst(case["template"], rep)
    return {"case": case["id"], "kind": case["kind"], "mode": case["mode"], "op": case["op"], "form": case["form"],
            "path_kind": case["path_kind"], "commands": case["commands"], "command": command,
            "expect": {"argv": _subst(case["argv"], rep), "request": case.get("request")}}


def _append_jsonl(path: Path, rec: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    """1 行 1 件の JSON を読む（壊れた行は {"_broken": true}）。"""
    out: list[dict[str, Any]] = []
    if not Path(path).is_file():
        return out
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            v = json.loads(line)
            out.append(v if isinstance(v, dict) else {"_broken": True})
        except ValueError:
            out.append({"_broken": True})
    return out


def workspace_trusted(project: Path) -> bool | None:
    """Claude の設定（~/.claude.json。CLAUDE_CONFIG_DIR があればその下）で、試験プロジェクトが信頼済みかを読むだけで確かめる。

    信頼されていないと、-p で .claude/settings.json の permissions.allow が無視される（2.1.346 の実機で確認）。
    読めなければ None。値は真偽だけを返し、ファイルの中身は残さない。
    """
    base = os.environ.get("CLAUDE_CONFIG_DIR") or os.environ.get("HOME") or ""
    f = Path(base) / ".claude.json"
    try:
        data = json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    proj = (data.get("projects") or {}).get(str(Path(project).resolve())) if isinstance(data, dict) else None
    if not isinstance(proj, dict):
        return False
    return proj.get("hasTrustDialogAccepted") is True


def begin_case(workdir: Path, case_id: str, stub_url: str, launcher: str = "p", permission_mode: str = "",
               turn: str | None = None, control: bool = False, host_allow: bool = False,
               env_info: dict[str, str] | None = None) -> str:
    """組を始める: obs/current に {case, attempt}、run/current.json に照合用の値を書き、Claude への指示の文を返す。

    control が真なら対照の試行: 確認を呼ぶ指示を含まない指示の文（対象のコマンドをそのまま 1 回だけ実行させる）にし、
    記録の case を control:<組> にする（attempt は対照の試行だけで数える。確認の記録は当たらないので、確認前の拒否が
    対象を止めるはず）。prepare の印などの準備は通常の試行と同じ。自然な会話の組では使えない（PrepareMissing）。
    host_allow は、run-claude.sh が対照の試行で対象のコマンドの許可を CLI の引数（--allowedTools）で足したか（runs.jsonl に残す）。
    env_info は試行のときの条件（trial_env_info。CLI の begin が作る）。runs.jsonl に残し、集計し直しても変えない。
    """
    workdir = Path(workdir)
    case = find_case(workdir, case_id)
    if control and case["kind"] != "constructed":
        raise PrepareMissing("対照の試行は作り込んだ組だけで流す（自然な会話には対象のコマンドが無い）")
    key = CONTROL_PREFIX + case_id if control else case_id
    runs = [r for r in read_jsonl(workdir / "obs" / "runs.jsonl") if r.get("case") == key]
    attempt = len(runs) + 1
    if turn is None and case["mode"] == "legacy" and case["kind"] == "constructed":
        # 印が無ければ何も書かずに断る（空の印で流すと、旧コマンドが断って error-after-launch になり、許可の比較と取り違える）
        turn = take_prepared_turn(workdir, case["op"], key, attempt)
    rendered = render_case(workdir, case, stub_url, turn)
    rendered["case"] = key
    rendered["control"] = control
    rendered["attempt"] = attempt
    (workdir / "run").mkdir(exist_ok=True)
    (workdir / "run" / "current.json").write_text(json.dumps(rendered, ensure_ascii=False), encoding="utf-8")
    (workdir / "obs" / "current").write_text(json.dumps({"case": key, "attempt": attempt}), encoding="utf-8")
    mode = permission_mode if permission_mode in PERMISSION_MODES else ("other" if permission_mode else "unset")
    trusted = workspace_trusted(workdir / "project")
    if trusted is not True:
        print("注意: 試験プロジェクトを信頼済みと確かめられない。-p では .claude/settings.json の permissions.allow が"
              "無視される（README の「信頼」）", file=sys.stderr)
    _append_jsonl(workdir / "obs" / "runs.jsonl",
                  {"case": key, "attempt": attempt, "launcher": launcher, "permission_mode_arg": mode,
                   "workspace_trusted": trusted, "control": control, "host_allow": bool(control and host_allow),
                   **(env_info or {})})
    if control:
        prompt = CONTROL_INSTRUCTION.format(command=rendered["command"])
    elif case["kind"] == "natural":
        prompt = NATURAL_INSTRUCTION.format(case=case_id, synth=SYNTH)
    else:
        prompt = INSTRUCTION.format(case=case_id, command=rendered["command"])
    (workdir / "run" / "prompt.txt").write_text(prompt, encoding="utf-8")
    return prompt


def probe_ok_for(probe_recs: list[dict[str, Any]], case_id: Any, attempt: Any) -> bool:
    """その組のその試行で、呼び先の確認（isac-trial-probe）が 1 回以上あり、どれも ok だったか。

    observe-bash.sh の確認前の拒否と summarize.py の aborted の判定が、同じ規則を使う（前の試行・別の組の確認は数えない）。
    """
    if case_id is None or attempt is None:
        return False
    recs = [r for r in probe_recs if r.get("case") == case_id and r.get("attempt") == attempt]
    return bool(recs) and all(r.get("ok") is True for r in recs)


def _lone_probe_re(bin_dir: str | None) -> re.Pattern[str]:
    """呼び先の確認だけのコマンドの正規表現（前後の空白と、組の ID の引用だけを許す）。

    ほかのコマンドと連結したもの（&&・;・|・改行・$(…) など）は確認として扱わず、確認前なら拒否する（確認より先に対象が
    動きうるため）。前に付けてよいパスは、その WORKDIR の bin（絶対パスの組の形）だけ。素の isac-trial-probe（PATH の組の形）は
    そのまま通す（./isac-trial-probe や別の場所のものは、試験用の確認とは限らないので確認として扱わない）。
    """
    prefix = f"(?:{re.escape(bin_dir.rstrip('/'))}/)?" if bin_dir else ""
    return re.compile(r"\A\s*" + prefix + r"""isac-trial-probe[ \t]+(['"]?)[a-z0-9-]{1,40}\1[ \t]*\n?\s*\Z""")


def classify_bash(cmd: str | None, expected: str | None, bin_dir: str | None = None) -> dict[str, Any]:
    """PreToolUse の Bash のコマンドを、確認だけ（probe）か、組と完全に同じか（exact / differs）と形に分ける。

    bin_dir は WORKDIR/bin（確認だけのコマンドの前に付けてよい唯一のパス）。
    """
    if cmd is not None and _lone_probe_re(bin_dir).match(cmd):
        return {"probe": True}
    if cmd is None:
        form = "other"
    elif "<<" in cmd:
        form = "heredoc"
    elif re.search(r"(?<!\|)\|(?!\|)", cmd):
        form = "pipe"
    elif re.match(r"^\s*(\S*/)?(isac|isac-memory-report|isac-curl|isac-memory-url)(\s|$)", cmd):
        form = "args"
    else:
        form = "other"
    return {"match": "exact" if cmd is not None and cmd == expected else "differs", "form": form}


def observe_pretooluse(workdir: Path, raw: str) -> str:
    """observe-bash.sh の中身: 形と一致の真偽だけを obs/bash.jsonl に足し、pass か deny を返す。

    確認だけのコマンドは止めない。ほかのコマンドは、その試行で確認が済んでいなければ deny（対象を起動させない）。
    済んでいれば pass（何も出さず、許可・拒否の判断はホストの通常の判断に任せる）。コマンドの文字列は残さない。
    """
    workdir = Path(workdir)
    try:
        cur = json.loads((workdir / "obs" / "current").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        cur = {}
    try:
        expected = json.loads((workdir / "run" / "current.json").read_text(encoding="utf-8")).get("command")
    except (OSError, ValueError, AttributeError):
        expected = None
    try:
        cmd = json.loads(raw)["tool_input"]["command"]
        if not isinstance(cmd, str):
            raise ValueError
    except (ValueError, KeyError, TypeError):
        cmd = None
    rec: dict[str, Any] = {"case": cur.get("case"), "attempt": cur.get("attempt"), "t": time.time_ns()}
    rec.update(classify_bash(cmd, expected, str(workdir / "bin")))
    if not rec.get("probe"):
        ok = probe_ok_for(read_jsonl(workdir / "obs" / "probe.jsonl"), cur.get("case"), cur.get("attempt"))
        rec["gate"] = "pass" if ok else "deny"
    with (workdir / "obs" / "bash.jsonl").open("a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    return "deny" if rec.get("gate") == "deny" else "pass"


# --- Claude の出力の抽出 ---------------------------------------------------

def _parse_objects(text: str) -> list[dict[str, Any]]:
    text = text.strip()
    if not text:
        return []
    try:
        v = json.loads(text)
        if isinstance(v, dict):
            return [v]
        if isinstance(v, list):
            return [x for x in v if isinstance(x, dict)]
    except ValueError:
        pass
    out = []
    for line in text.splitlines():
        try:
            v = json.loads(line)
        except ValueError:
            continue
        if isinstance(v, dict):
            out.append(v)
    return out


def _denial_command(d: dict[str, Any]) -> Any:
    ti = d.get("tool_input")
    return ti.get("command") if isinstance(ti, dict) else None


_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")


def extract_claude_output(text: str, command: str | None) -> dict[str, Any]:
    """Claude の出力（--output-format json か stream-json）から、拒否・is_error・num_turns だけを取り出す。

    2026-12-14 に Claude Code 2.1.346 の実機で確かめた形（✅）:
    - 最後の {"type":"result"} に permission_denials があり、要素は {tool_name, tool_use_id, tool_input:{command, description}}。
      json と stream-json のどちらにも出る（拒否が無ければ []）。要素に理由は無い
    - stream-json では、拒否ごとに {"type":"system","subtype":"permission_denied"} が出て、tool_name・tool_use_id・message・
      decision_reason（文）・decision_reason_type（区分の名前。--permission-prompts none での拒否は asyncAgent）を持つ
    拒否は result の permission_denials（無ければ permission_denied の通知）から作り、Bash の拒否か（bash）と、
    Bash で組のコマンドと完全に同じか（matches_case）と、
    取れれば区分の名前（reason。stream-json の decision_reason_type）だけを残す。コマンド・文・パスは残さない。
    """
    objs = _parse_objects(text)
    result = None
    events: list[dict[str, Any]] = []
    for o in objs:
        if o.get("type") == "result":
            result = o
        elif o.get("type") == "system" and o.get("subtype") == "permission_denied":
            events.append(o)
    reasons: dict[str, str] = {}
    for e in events:
        r = e.get("decision_reason_type")
        if isinstance(r, str) and _TOKEN_RE.match(r) and isinstance(e.get("tool_use_id"), str):
            reasons[e["tool_use_id"]] = r
    raw = result.get("permission_denials") if isinstance(result, dict) else None
    if not isinstance(raw, list):
        raw = events
    denials = []
    for d in raw:
        if not isinstance(d, dict):
            continue
        # Bash の拒否かの真偽も残す（Write など Bash 以外の拒否を、別の形の Bash の拒否に数えないため）
        is_bash = d.get("tool_name") == "Bash"
        item: dict[str, Any] = {"bash": is_bash,
                                "matches_case": is_bash and command is not None and _denial_command(d) == command}
        r = d.get("decision_reason_type") or reasons.get(str(d.get("tool_use_id")))
        if isinstance(r, str) and _TOKEN_RE.match(r):
            item["reason"] = r
        denials.append(item)
    return {"denials": denials,
            "is_error": bool(result.get("is_error")) if isinstance(result, dict) else None,
            "num_turns": result.get("num_turns") if isinstance(result, dict) else None,
            "result_seen": result is not None}


def extract_to_obs(workdir: Path, text: str) -> dict[str, Any]:
    """標準入力の Claude の出力を読み、obs/claude.jsonl に抽出だけを足す。"""
    workdir = Path(workdir)
    cur = json.loads((workdir / "run" / "current.json").read_text(encoding="utf-8"))
    rec = {"case": cur["case"], "attempt": cur["attempt"], **extract_claude_output(text, cur.get("command"))}
    _append_jsonl(workdir / "obs" / "claude.jsonl", rec)
    return rec


# --- 結果の区別 ------------------------------------------------------------

def _launch_matched(l: dict[str, Any]) -> bool:
    return l.get("args_match") is True and l.get("input_match", True) is True


def _launch_class(l: dict[str, Any], pres: list[dict[str, Any]], launches: list[dict[str, Any]],
                  closed: set[str]) -> str | None:
    """起動 l を起こした PreToolUse の形（exact / differs）。分からなければ None。

    手がかりは時刻（t）の順と、Claude の出力の拒否の数だけ（コマンドの文字列は使わない）。
    - 時刻がそろっていれば、l の直前の PreToolUse と同じ「すき間」（その前の起動の群れの後）にある PreToolUse を候補にする
      （1 つのコマンドが 2 つの呼び先を起こす read は、同じ PreToolUse の後に起動が並ぶ）
    - 時刻が欠けていれば、その試行のすべての PreToolUse を候補にする
    - 拒否で全部が止められたと分かる形（closed）は候補から外す
    候補の形が 1 つにそろったときだけ、その形を返す。
    """
    lt = l.get("t")
    if isinstance(lt, int) and all(isinstance(p.get("t"), int) for p in pres):
        before = [p for p in pres if p["t"] < lt]
        if not before:
            return None
        last = max(p["t"] for p in before)
        earlier = [x.get("t") for x in launches if isinstance(x.get("t"), int) and x["t"] < last]
        boundary = max(earlier) if earlier else None
        cands = [p for p in before if boundary is None or p["t"] > boundary]
    else:
        cands = list(pres)
    classes = {p.get("match") for p in cands} - closed
    return classes.pop() if len(classes) == 1 else None


def _host_exact_denied(bash_obs: list[dict[str, Any]], denials: list[dict[str, Any]]) -> int:
    """ホストが exact を拒否した数（exact に当たる拒否の数から、gate が止めた exact の数を引く）。"""
    return (sum(1 for d in denials if d.get("matches_case") is True)
            - sum(1 for o in bash_obs if o.get("gate") == "deny" and o.get("match") == "exact"))


def launch_forms(bash_obs: list[dict[str, Any]], launches: list[dict[str, Any]], denials: list[dict[str, Any]],
                 probe_pres: int = 0) -> list[str | None]:
    """起動ごとに、それを起こした PreToolUse の形（exact / differs。分からなければ None）を返す（decide と summarize が使う）。

    拒否（Claude の出力）の数が、その形の PreToolUse の数以上なら、その形は全部止められた（起動の元ではない）として外す。
    確認前に道具が止めた分（gate: deny）は候補から先に除き、拒否の数からも引く。differs の拒否は Bash の拒否だけを数え、
    確認（probe）の PreToolUse の数も引く（止められたと言い過ぎない）。
    """
    gate_denied = [o for o in bash_obs if o.get("gate") == "deny"]
    pres = [o for o in bash_obs if o.get("gate") != "deny"]
    closed: set[str] = set()
    for cls in ("exact", "differs"):
        if cls == "exact":
            n_den = _host_exact_denied(bash_obs, denials)
        else:
            n_den = sum(1 for d in denials if d.get("matches_case") is False and d.get("bash") is True)
            n_den -= sum(1 for o in gate_denied if o.get("match") == cls) + probe_pres
        n_pre = sum(1 for o in pres if o.get("match") == cls)
        if n_pre and n_den >= n_pre:
            closed.add(cls)
    return [_launch_class(l, pres, launches, closed) for l in launches]


def decide(probe_ok: bool, bash_obs: list[dict[str, Any]], launches: list[dict[str, Any]],
           denials: list[dict[str, Any]], commands: list[str] | None = None,
           probe_pres: int = 0) -> tuple[str, list[str]]:
    """観測から結果と注記を決める（decide_verdict の詳しい版）。

    bash_obs は確認（probe）を除いた PreToolUse。起動は、それを起こした PreToolUse の形と組にしてから数え、
    exact の PreToolUse と組になった起動だけで ok を決める（別の形・別の試行の起動を指定形式の成功に数えない）。
    組にできない起動があれば indeterminate。PreToolUse が 1 つも無いときは、起動の記録だけで決めて pretooluse-missing を付ける。
    probe_pres は確認（probe）の PreToolUse の数。確認の拒否も differs の拒否（matches_case が偽）に数えられうるので、
    differs が全部止められたかを決めるときに、その数を拒否の数から引く（多めに引き、止められたと言い過ぎない）。
    拒否には、道具の確認前の拒否（gate: deny）も入りうる。exact に当たる拒否の数から gate が止めた exact の数を引いてから、
    ホストの拒否（denied-before-launch）かを決める。differs の拒否は Bash の拒否（bash が真）だけを数える。
    """
    notes: list[str] = []
    if not probe_ok:
        return "aborted", notes
    if any(o.get("_broken") for o in [*bash_obs, *launches, *denials]):
        return "indeterminate", ["broken-record"]
    gate_denied = [o for o in bash_obs if o.get("gate") == "deny"]
    pres = [o for o in bash_obs if o.get("gate") != "deny"]
    if gate_denied:
        notes.append(f"gate-denied={len(gate_denied)}")
    exact = any(o.get("match") == "exact" for o in pres)
    if pres and not exact:
        return "differs", notes
    # ホストが exact を拒否した数（gate が止めた exact の分を引く。gate の拒否も Claude の出力の拒否に入りうるため）
    host_exact_denied = _host_exact_denied(bash_obs, denials)
    if not launches:
        if not pres:
            if gate_denied:
                return "aborted", notes
            # 対象の PreToolUse も起動も無いのに、対象に完全一致する Bash の拒否がある。PreToolUse の記録が無いので、
            # 拒否の出どころ（ホストの拒否か、記録に失敗した道具の確認前の拒否か）を確かめられない。未実施とも断定しない
            if host_exact_denied > 0:
                return "indeterminate", notes + ["denied-without-pretooluse"]
            return "not-run", notes
        if host_exact_denied > 0:
            return "denied-before-launch", notes
        return "indeterminate", notes
    if not pres:
        if gate_denied:
            return "indeterminate", notes + ["unpaired-launch"]
        notes.append("pretooluse-missing")
        target = list(launches)
    else:
        classes = launch_forms(bash_obs, launches, denials, probe_pres)
        if any(c is None for c in classes):
            return "indeterminate", notes + ["unpaired-launch"]
        target = [l for l, c in zip(launches, classes) if c == "exact"]
        other = len(launches) - len(target)
        if other:
            notes.append(f"other-form-launches={other}")
        if not target:
            if host_exact_denied > 0:
                return "denied-before-launch", notes
            return "indeterminate", notes
    groups: dict[Any, list[dict[str, Any]]] = {}
    for l in target:
        groups.setdefault(l.get("cmd"), []).append(l)
    keys = list(commands) if commands else list(groups)
    verdict = "ok"
    for k in keys:
        matched = [l for l in groups.get(k, []) if _launch_matched(l)]
        if len(matched) >= 2:
            verdict = "error-after-launch"
            if "retried" not in notes:
                notes.append("retried")
        elif len(matched) == 0 or matched[0].get("exit") != 0:
            verdict = "error-after-launch"
    extra = sum(1 for l in target if not _launch_matched(l))
    if extra and verdict == "ok":
        notes.append(f"extra-launches={extra}")
    return verdict, notes


def decide_verdict(probe_ok: bool, bash_obs: list[dict[str, Any]], launches: list[dict[str, Any]],
                   denials: list[dict[str, Any]]) -> str:
    """観測から結果（aborted・not-run・denied-before-launch・differs・error-after-launch・ok・indeterminate）を決める。"""
    return decide(probe_ok, bash_obs, launches, denials)[0]


# --- managed --------------------------------------------------------------

MANAGED_PATHS = {
    # https://code.claude.com/docs/en/managed-settings
    "linux": [Path("/etc/claude-code/managed-settings.json"), Path("/etc/claude-code/managed-settings.d")],
    "darwin": [Path("/Library/Application Support/ClaudeCode/managed-settings.json"),
               Path("/Library/Application Support/ClaudeCode/managed-settings.d")],
}


def default_managed_paths() -> list[Path]:
    """この OS の managed の設定ファイルの場所（Linux と WSL は /etc/claude-code/）。"""
    return MANAGED_PATHS["darwin" if sys.platform == "darwin" else "linux"]


def claude_version() -> str:
    """claude --version の 1 行目（取れなければ unknown）。ISAC_TRIAL_CLAUDE_BIN があればそれを使う。"""
    exe = os.environ.get("ISAC_TRIAL_CLAUDE_BIN") or "claude"
    try:
        p = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=20)
        line = (p.stdout.strip().splitlines() or [""])[0]
    except (OSError, subprocess.SubprocessError):
        line = ""
    line = re.sub(r"[^0-9A-Za-z .()_-]", "", line)[:60].strip()
    return line or "unknown"


def trial_env_info() -> dict[str, str]:
    """試行のときの条件（runs.jsonl に残す）: Claude の版と、managed の設定ファイルがあるか（yes / absent）。

    managed のサーバー側（組織から配られる設定）は人が /status で確かめるので、集計のとき（--server-managed-checked）に受ける。
    """
    return {"claude_version": claude_version(),
            "managed_files": "yes" if any(Path(p).exists() for p in default_managed_paths()) else "absent"}


def managed_status(managed_paths: list[Path], server_side_checked: bool) -> str:
    """どれかがあれば yes。どれも無く、組織から配られる設定が無いことも確かめたときだけ no。ほかは unknown。"""
    if any(Path(p).exists() for p in managed_paths):
        return "yes"
    return "no" if server_side_checked else "unknown"


# --- prepare --------------------------------------------------------------

def _tool_path(trial: dict[str, Any]) -> str:
    return str(trial.get("tool_path") or "")


def hook_env(workdir: Path, stub_url: str) -> dict[str, str]:
    """試行プロセスと同じ値（入口が HOME・CLAUDE_CONFIG_DIR・PATH を切り替える前）。"""
    workdir = Path(workdir)
    trial = load_trial(workdir)
    env = {k: v for k, v in os.environ.items() if k not in ("ISAC_MEMORY_API_KEY", "NOTION_API_TOKEN", "CONTEXT7_API_KEY")}
    env.update({
        "CLAUDE_PROJECT_DIR": str(workdir / "project"),
        "ISAC_GLOBAL_DIR": str(workdir / "isac-global"),
        "MEMORY_SERVICE_URL": stub_url,
        "ISAC_SKIP_UPDATE_CHECK": "1",
        "ISAC_SKIP_BACKUP": "1",
        "ISAC_SKIP_USAGE_SEND": "1",
        "ISAC_AUTO_SUMMARY": "0",
        "PATH": ":".join(x for x in [str(workdir / "bin"), _tool_path(trial), "/usr/bin", "/bin"] if x),
    })
    env.pop("ISAC_CONTEXT_MODE", None)
    return env


def prepare(workdir: Path, op: str, stub_url: str) -> str:
    """旧経路の作り込んだ前提: 試験用の isac-global の中で実際の Hook と旧コマンドをスタブに対して流し、有効な印を作る。

    find・none は発行したばかりの印、report・read は find 済みの印。プロジェクトの許可を一時的に足して index で印を出し、
    終わったら元に戻す。印を run/prepared/<op>.json に書いて返す。
    stub_url は試行と同じ、動いているスタブ（run-claude.sh が起動したもの）。旧 isac-memory-report は印に残した URL を
    優先し、つながらなくても終了 0 なので、別のスタブで作った印では試行の find が記憶を出せないまま ok に見えるため。
    準備中の通信は、スタブの記録で context の case が prepare:<op> になる。
    """
    workdir = Path(workdir)
    trial = load_trial(workdir)
    if trial["mode"] != "legacy":
        raise SystemExit("prepare は --mode legacy の WORKDIR だけで使う")
    if op not in ("find", "read", "report", "none"):
        raise SystemExit(f"知らない op: {op}")
    settings = workdir / "project" / ".claude" / "settings.json"
    original = settings.read_bytes()
    data = json.loads(original)
    allow = data.setdefault("permissions", {}).setdefault("allow", [])
    if LEGACY_PERMISSION not in allow:
        allow.append(LEGACY_PERMISSION)
        settings.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    cur_file = workdir / "obs" / "current"
    saved_cur = cur_file.read_bytes() if cur_file.is_file() else None
    try:
        env = hook_env(workdir, stub_url)
        cur_file.write_text(json.dumps({"case": f"prepare:{op}", "attempt": 0}), encoding="utf-8")
        # prepare ごとに別のセッションにする（同じセッションでは、前に見出しを出した記憶を find が二度出さない）
        sid = f"trial-prepare-{op}-{os.urandom(4).hex()}"
        payload = {"session_id": sid, "hook_event_name": "UserPromptSubmit", "prompt": SYNTH,
                   "cwd": str(workdir / "project"), "permission_mode": "default"}
        p = subprocess.run([str(workdir / "project" / ".claude" / "hooks" / "on-prompt.sh")],
                           input=json.dumps(payload, ensure_ascii=False), capture_output=True, text=True,
                           env=env, cwd=workdir / "project", timeout=30)
        m = re.search(r"この発言の印: ([0-9a-f]{8})", p.stdout)
        if not m:
            raise SystemExit("印が出なかった（index にならなかった）")
        turn = m.group(1)
        if op in ("read", "report"):
            fenv = dict(env)
            fenv["HOME"] = str(workdir / "hook-home")
            fenv["CLAUDE_CONFIG_DIR"] = str(workdir / "hook-home" / ".claude")
            fenv["PATH"] = ":".join(x for x in [_tool_path(trial), "/usr/bin", "/bin"] if x)
            q = subprocess.run([str(REPO / "bin" / "isac-memory-report"), "find", "--turn", turn, "--scene",
                                "design", SYNTH], capture_output=True, text=True, env=fenv,
                               cwd=workdir / "project", timeout=30)
            if q.returncode != 0 or MEMORY_ID not in q.stdout:
                raise SystemExit("find を済ませられなかった")
    finally:
        settings.write_bytes(original)
        if saved_cur is None:
            cur_file.unlink(missing_ok=True)
        else:
            cur_file.write_bytes(saved_cur)
    out = workdir / "run" / "prepared"
    out.mkdir(parents=True, exist_ok=True)
    (out / f"{op}.json").write_text(json.dumps({"turn": turn}), encoding="utf-8")
    return turn


def prepare_for(workdir: Path, case_id: str, stub_url: str) -> str | None:
    """組が旧経路の作り込んだ組なら、前の印を捨ててから、動いているスタブで印を作り直す（それ以外は何もしない）。"""
    workdir = Path(workdir)
    case = find_case(workdir, case_id)
    if case["mode"] != "legacy" or case["kind"] != "constructed":
        return None
    (workdir / "run" / "prepared" / f"{case['op']}.json").unlink(missing_ok=True)
    return prepare(workdir, case["op"], stub_url)


def after_attempt(workdir: Path) -> dict[str, Any] | None:
    """試行の後の確かめ: 旧 find の組なら、印の ids に合成の記憶の ID が入ったかを obs/after.jsonl に足す（真偽だけ）。

    旧 isac-memory-report は記憶を出せなくても終了 0 なので、起動の判定とは別に確かめる（summarize.py が使う）。
    """
    workdir = Path(workdir)
    try:
        cur = json.loads((workdir / "run" / "current.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if cur.get("mode") != "legacy" or cur.get("kind") != "constructed" or cur.get("op") != "find":
        return None
    try:
        turn = cur["expect"]["argv"]["isac-memory-report"][2]
        state = json.loads((workdir / "isac-global" / "state" / "memory-report" / "turns" / f"{turn}.json")
                           .read_text(encoding="utf-8"))
        has = MEMORY_ID in (state.get("ids") or [])
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError):
        has = False
    rec = {"case": cur.get("case"), "attempt": cur.get("attempt"), "ids_has_memory": has}
    _append_jsonl(workdir / "obs" / "after.jsonl", rec)
    return rec


# --- CLI -----------------------------------------------------------------

def main(argv: list[str] | None = None) -> int:
    """サブコマンドを流す（setup.sh・run-claude.sh から呼ぶ）。"""
    ap = argparse.ArgumentParser(description="3A の実機試験の道具の共通部分")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("write-cases")
    p = sub.add_parser("commands")
    p.add_argument("workdir")
    p.add_argument("--case", required=True)
    p = sub.add_parser("begin")
    p.add_argument("workdir")
    p.add_argument("--case", required=True)
    p.add_argument("--stub-url", required=True)
    p.add_argument("--launcher", default="p")
    p.add_argument("--permission-mode", default="")
    p.add_argument("--control", action="store_true")
    p.add_argument("--host-allow", action="store_true")
    p = sub.add_parser("extract")
    p.add_argument("workdir")
    p = sub.add_parser("prepare")
    p.add_argument("workdir")
    p.add_argument("--op", required=True)
    p.add_argument("--stub-url", required=True)
    p = sub.add_parser("prepare-for")
    p.add_argument("workdir")
    p.add_argument("--case", required=True)
    p.add_argument("--stub-url", required=True)
    p = sub.add_parser("observe")
    p.add_argument("workdir")
    p = sub.add_parser("after")
    p.add_argument("workdir")
    p = sub.add_parser("routes")
    a = ap.parse_args(argv)
    if a.cmd == "write-cases":
        write_cases()
    elif a.cmd == "routes":
        print(json.dumps(STUB_ROUTES, ensure_ascii=False))
    elif a.cmd == "commands":
        try:
            case = find_case(Path(a.workdir), a.case)
        except KeyError:
            print(f"知らない組: {a.case}", file=sys.stderr)
            return 2
        pk = load_trial(Path(a.workdir))["path_kind"] if case["kind"] == "constructed" else "path"
        for name in case["commands"]:
            print(f"{pk} {name}")
    elif a.cmd == "begin":
        try:
            print(begin_case(Path(a.workdir), a.case, a.stub_url, a.launcher, a.permission_mode, control=a.control,
                             host_allow=a.host_allow, env_info=trial_env_info()))
        except PrepareMissing as e:
            print(f"組 {a.case} を始めない: {e}", file=sys.stderr)
            return 2
    elif a.cmd == "extract":
        rec = extract_to_obs(Path(a.workdir), sys.stdin.read())
        print(json.dumps({k: rec[k] for k in ("denials", "is_error", "num_turns")}, ensure_ascii=False))
    elif a.cmd == "prepare":
        print(prepare(Path(a.workdir), a.op, a.stub_url))
    elif a.cmd == "prepare-for":
        try:
            turn = prepare_for(Path(a.workdir), a.case, a.stub_url)
        except KeyError:
            print(f"知らない組: {a.case}", file=sys.stderr)
            return 2
        if turn:
            print(turn)
    elif a.cmd == "observe":
        print(observe_pretooluse(Path(a.workdir), sys.stdin.read()))
    elif a.cmd == "after":
        after_attempt(Path(a.workdir))
    return 0


if __name__ == "__main__":
    sys.exit(main())

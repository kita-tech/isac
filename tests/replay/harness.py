"""再生の道具: 今の Bash の Hook と旧 CLI を、使い捨ての HOME で、ループバックのスタブに向けて動かす。

親の環境は引き継がない（base_env が毎回作る）。裏で起動される処理（nohup）は実行せず、引数だけを記録する。
本物の ~/.isac・~/.claude・~/.local/bin には触れない。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from . import stub_server

_TURN_SHOWN_RE = re.compile(r"この発言の印: ([0-9a-f]{8})")
_TURN_STATE_RE = re.compile(r"(?:^|/)memory-report/turns/([0-9a-f]{8})\.")


def collect_turns(results: list[StepResult]) -> list[str]:
    """手順の結果から印を、出てきた順に（重複なしで）集める。

    (a) 出力の「この発言の印: <印>」、(b) state の memory-report/turns/<印>.* のファイル名。
    Normalizer.add_turn に順に渡す（印は推測せず、実行中に分かった値だけを記号化する）。
    """
    found: list[str] = []
    for r in results:
        for t in [*_TURN_SHOWN_RE.findall(r.stdout), *(m.group(1) for k in sorted(r.state) if (m := _TURN_STATE_RE.search(k)))]:
            if t not in found:
                found.append(t)
    return found


_SETTINGS_PERMISSION = "Bash(isac-memory-report:*)"
_HOOK_LINK_EXCLUDE = {"memory-backup.py"}


class RegistrationMismatch(Exception):
    """bin/isac の isac_hooks_json と .claude/settings.json の hooks が食い違う。"""


@dataclass
class Registration:
    """Hook の 1 件の登録。command は .claude/hooks/ からの名前、args は stop などの引数。"""

    event: str
    matcher: str | None
    command: str
    args: list[str]
    timeout: int
    order: int


@dataclass
class Sandbox:
    """使い捨ての HOME・グローバルの置き場・プロジェクト・コマンドの置き場。"""

    root: Path
    home: Path
    global_dir: Path
    project: Path
    bin_dir: Path
    layout: Literal["direct", "linked"]
    send_enabled: bool = False
    stub_url: str = ""
    repo: Path = field(default_factory=Path)
    registrations: list[Registration] = field(default_factory=list)
    sessions: list[int] = field(default_factory=list)  # 起動した子のセッション ID（pid）。残った孫の検出に使う

    @property
    def spawn_dir(self) -> Path:
        """nohup の差し替えが記録を置く場所。"""
        return self.root / "spawns"


@dataclass
class StepResult:
    """1 手順（Hook・CLI・送信役）の結果。state は global_dir/state の下の相対パス → 中身。"""

    kind: Literal["hook", "cli", "send"]
    name: str
    exit: int
    stdout: str
    stderr: str
    http: list[dict]
    spawns: list[list[str]]
    state: dict[str, str]
    elapsed_ms: float
    spawn_timeout: bool = False


def _read_hooks_json(repo: Path) -> dict:
    script = f'source <(sed -n "/^isac_hooks_json()/,/^}}/p" "{repo}/bin/isac"); isac_hooks_json'
    p = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30)
    if p.returncode != 0:
        raise RegistrationMismatch(f"isac_hooks_json を取り出せない: {p.stderr.strip()}")
    return json.loads(p.stdout)


def load_registrations(repo: Path) -> list[Registration]:
    """bin/isac の isac_hooks_json の結果と repo/.claude/settings.json の .hooks を比べ、同じならその登録を順に返す。

    違えば RegistrationMismatch。
    """
    expected = _read_hooks_json(repo)
    actual = json.loads((repo / ".claude" / "settings.json").read_text(encoding="utf-8")).get("hooks")
    if expected != actual:
        raise RegistrationMismatch("bin/isac の isac_hooks_json と .claude/settings.json の hooks が違う")
    regs: list[Registration] = []
    for event, groups in expected.items():
        for group in groups:
            for h in group["hooks"]:
                tokens = h["command"].split()
                name = tokens[0].rsplit("/", 1)[-1]
                regs.append(Registration(event, group.get("matcher"), name, tokens[1:], int(h["timeout"]), len(regs)))
    return regs


def _tool_dirs() -> list[str]:
    dirs: list[str] = []
    for tool in ("jq", "python3", "curl"):
        p = shutil.which(tool)
        if p:
            d = str(Path(p).parent)
            if d not in dirs and d not in ("/usr/bin", "/bin"):
                dirs.append(d)
    return dirs


def base_env(sb: Sandbox) -> dict[str, str]:
    """砂場の環境変数を毎回作る（os.environ は引き継がない）。"""
    path = ":".join([str(sb.bin_dir), "/usr/bin", "/bin", *_tool_dirs()])
    env = {
        "HOME": str(sb.home),
        "CLAUDE_PROJECT_DIR": str(sb.project),
        "CLAUDE_CONFIG_DIR": str(sb.home / ".claude"),
        "ISAC_GLOBAL_DIR": str(sb.global_dir),
        "MEMORY_SERVICE_URL": sb.stub_url,
        "PATH": path,
        "ISAC_SKIP_UPDATE_CHECK": "1",
        "LANG": "C.UTF-8",
        "TZ": "UTC",
    }
    if not sb.send_enabled:
        env["ISAC_SKIP_USAGE_SEND"] = "1"
    return env


def _merge_env(sb: Sandbox, env: dict[str, str | None] | None) -> dict[str, str]:
    merged = base_env(sb)
    for k, v in (env or {}).items():
        if v is None:
            merged.pop(k, None)
        else:
            merged[k] = v
    return merged


_TOKEN_RE = re.compile(r"\$TURN_PREV(?![A-Za-z0-9_])|\$TURN(?![A-Za-z0-9_])")


def expand_turns(value: Any, turns: list[str]) -> Any:
    """文字列の中の $TURN（最新の印）と $TURN_PREV（1 つ前の印）を実際の値にする（入れ子の中も）。

    足りない印を使っていれば ValueError。
    """
    if isinstance(value, str):
        def sub(m: re.Match[str]) -> str:
            idx = -2 if m.group(0) == "$TURN_PREV" else -1
            if len(turns) < -idx:
                raise ValueError(f"{m.group(0)} に当てる印が足りない（印は {len(turns)} 個）")
            return turns[idx]
        return _TOKEN_RE.sub(sub, value)
    if isinstance(value, list):
        return [expand_turns(x, turns) for x in value]
    if isinstance(value, dict):
        return {k: expand_turns(x, turns) for k, x in value.items()}
    return value


_NOHUP_SHIM = """#!{python}
import json, os, random, sys, time
d = {spawn_dir!r}
os.makedirs(d, exist_ok=True)
name = "%d-%d-%06d" % (time.time_ns(), os.getpid(), random.randrange(10**6))
open(os.path.join(d, name + ".pending"), "w").close()
tmp = os.path.join(d, name + ".tmp")
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(sys.argv[1:], f, ensure_ascii=False)
os.replace(tmp, os.path.join(d, name + ".json"))
os.unlink(os.path.join(d, name + ".pending"))
"""


def make_sandbox(
    root: Path,
    repo: Path,
    layout: Literal["direct", "linked"],
    stub_url: str,
    source_bin: bool = False,
    backup_script: bool = False,
    send_enabled: bool = False,
) -> Sandbox:
    """砂場を作る。

    direct: プロジェクトの .claude/hooks に今の Hook の実ファイルをコピー（ISAC 自身の checkout と同じ）。
    linked: global_dir/hooks にコピーし（memory-backup.py を除く）、プロジェクトには *.sh だけをシンボリックリンク（isac init と同じ。.py は global_dir/hooks にだけある）。
    source_bin: direct のときだけ。プロジェクトに実行できる bin/isac（exit 0 だけ）を置く。
    backup_script: global_dir/hooks/memory-backup.py を置く（どちらの配置でも）。
    """
    if source_bin and layout != "direct":
        raise ValueError("source_bin は direct のときだけ使える")
    root, repo = Path(root).resolve(), Path(repo).resolve()
    sb = Sandbox(root=root, home=root / "home", global_dir=root / "home" / ".isac", project=root / "project",
                 bin_dir=root / "bin", layout=layout, send_enabled=send_enabled, stub_url=stub_url, repo=repo)
    for d in (sb.home / ".claude", sb.global_dir / "hooks", sb.project / ".claude" / "hooks", sb.bin_dir, sb.spawn_dir):
        d.mkdir(parents=True, exist_ok=True)

    src_hooks = repo / ".claude" / "hooks"
    files = sorted(p for p in src_hooks.iterdir() if p.is_file())
    if layout == "direct":
        for p in files:
            shutil.copy2(p, sb.project / ".claude" / "hooks" / p.name)
    else:
        for p in files:
            if p.name in _HOOK_LINK_EXCLUDE:
                continue
            shutil.copy2(p, sb.global_dir / "hooks" / p.name)
            # isac init（sync_isac_links … ".claude/hooks" "file" "*.sh"）と同じく、プロジェクトには *.sh だけをリンクする
            if p.suffix == ".sh":
                (sb.project / ".claude" / "hooks" / p.name).symlink_to(sb.global_dir / "hooks" / p.name)
    if backup_script:
        shutil.copy2(src_hooks / "memory-backup.py", sb.global_dir / "hooks" / "memory-backup.py")
    if source_bin:
        (sb.project / "bin").mkdir()
        exe = sb.project / "bin" / "isac"
        exe.write_text("#!/bin/bash\nexit 0\n", encoding="utf-8")
        exe.chmod(0o755)

    (sb.project / ".isac.yaml").write_text("project_id: replay\n", encoding="utf-8")
    regs = load_registrations(repo)
    sb.registrations = regs
    settings = {"permissions": {"allow": [_SETTINGS_PERMISSION]}, "hooks": _read_hooks_json(repo)}
    (sb.project / ".claude" / "settings.json").write_text(json.dumps(settings, ensure_ascii=False, indent=2), encoding="utf-8")

    for name in ("isac-memory-report", "isac-curl", "isac-memory-url"):
        (sb.bin_dir / name).symlink_to(repo / "bin" / name)
    shim = sb.bin_dir / "nohup"
    shim.write_text(_NOHUP_SHIM.format(python=sys.executable, spawn_dir=str(sb.spawn_dir)), encoding="utf-8")
    shim.chmod(0o755)
    return sb


def wait_spawns(sb: Sandbox, deadline_ms: int = 2000, quiet_ms: int = 0) -> tuple[list[list[str]], bool]:
    """.pending が無く、新しい .json が quiet_ms 出ない状態になるまで、deadline_ms まで待つ。

    記録を読み、読んだ記録は消す。返すのは引数の列を並べ替えたもの（多重集合）と、期限切れかどうか。
    _run は先に Hook のプロセスグループが空になるのを待つ（_wait_group）ので、静かな時間は既定で 0 にする。
    """
    end = time.monotonic() + deadline_ms / 1000
    collected: list[list[str]] = []
    last_new = time.monotonic()
    timed_out = False
    while True:
        d = sb.spawn_dir
        for p in sorted(d.glob("*.json")):
            try:
                collected.append(json.loads(p.read_text(encoding="utf-8")))
                p.unlink()
                last_new = time.monotonic()
            except (OSError, ValueError):
                pass
        now = time.monotonic()
        if not any(d.glob("*.pending")) and (now - last_new) * 1000 >= quiet_ms:
            break
        if now >= end:
            timed_out = True
            break
        time.sleep(0.02)
    return sorted(collected), timed_out


def _snapshot_state(sb: Sandbox) -> dict[str, str]:
    base = sb.global_dir / "state"
    out: dict[str, str] = {}
    if base.is_dir():
        for p in sorted(base.rglob("*")):
            key = p.relative_to(base).as_posix()
            if key == "runtime" or key.startswith("runtime/"):
                # 経路と制御は改行も含めて検査する。リンクや特殊ファイルも見逃さない。
                if p.is_symlink() or not (p.is_dir() or p.is_file()):
                    raise ValueError(f"不正な状態ファイル: {key}")
                if p.is_file():
                    out[key] = p.read_bytes().decode("utf-8")
            elif p.is_file():
                out[key] = p.read_text(encoding="utf-8", errors="replace")
    return out


def _stub_count(sb: Sandbox) -> int:
    s = stub_server.lookup(sb.stub_url)
    return len(s.requests()) if s else 0


def _stub_since(sb: Sandbox, n: int) -> list[dict]:
    s = stub_server.lookup(sb.stub_url)
    return s.requests()[n:] if s else []


def _wait_group(pgid: int, deadline_ms: int = 2000) -> bool:
    """Hook のプロセスグループ（start_new_session で Hook の pid と同じ）が空になるまで、deadline_ms まで待つ。

    非対話の bash には job control が無いので、Hook が `nohup … &` で回した子も同じグループに残る。
    子（nohup の写し）が記録を書いて終わるまで待てば、記録が遅れても次の手順に紛れない。期限切れなら真を返す。
    """
    end = time.monotonic() + deadline_ms / 1000
    while True:
        try:
            os.killpg(pgid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            pass
        if time.monotonic() >= end:
            return True
        time.sleep(0.02)


def _run(sb: Sandbox, kind: Literal["hook", "cli", "send"], name: str, argv: list[str], stdin: str,
         env: dict[str, str], timeout: float) -> StepResult:
    before = _stub_count(sb)
    t0 = time.monotonic()
    proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
                            cwd=sb.project, text=True, encoding="utf-8", errors="replace", start_new_session=True)
    sb.sessions.append(proc.pid)
    try:
        out, err = proc.communicate(stdin, timeout=timeout)
        code = proc.returncode
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        out, err = proc.communicate()
        code = 124
        err += "\n[replay] timeout"
    elapsed = (time.monotonic() - t0) * 1000
    group_left = _wait_group(proc.pid)
    spawns, timed_out = wait_spawns(sb)
    timed_out = timed_out or group_left
    return StepResult(kind, name, code, out, err, _stub_since(sb, before), spawns, _snapshot_state(sb), elapsed, timed_out)


def run_event(sb: Sandbox, event: str, payload: dict, env: dict[str, str | None] | None = None) -> list[StepResult]:
    """event の登録を順に起動する（PostToolUse は matcher を payload["tool_name"] に正規表現で当てる）。時間切れは登録の timeout。"""
    merged = _merge_env(sb, env)
    results = []
    for reg in sb.registrations:
        if reg.event != event:
            continue
        if reg.matcher is not None and not re.fullmatch(reg.matcher, str(payload.get("tool_name", ""))):
            continue
        command = " ".join(['"$CLAUDE_PROJECT_DIR"/.claude/hooks/' + reg.command, *reg.args])
        results.append(_run(sb, "hook", " ".join([reg.command, *reg.args]), ["bash", "-c", command],
                            json.dumps(payload, ensure_ascii=False), merged, reg.timeout))
    return results


def run_cli(sb: Sandbox, argv: list[str], stdin: str = "", env: dict[str, str | None] | None = None) -> StepResult:
    """sb.bin_dir の旧コマンドを、Hook と同じ環境で起動する（argv[0] は isac-memory-report など）。"""
    merged = _merge_env(sb, env)
    return _run(sb, "cli", argv[0], [str(sb.bin_dir / argv[0]), *argv[1:]], stdin, merged, 30)


def run_send(sb: Sandbox, env: dict[str, str | None] | None = None) -> StepResult:
    """memory-report-send.sh を同期で起動する。ISAC_SKIP_USAGE_SEND は外す（ほかは run_event と同じ環境）。"""
    merged = _merge_env(sb, env)
    merged.pop("ISAC_SKIP_USAGE_SEND", None)
    script = sb.global_dir / "hooks" / "memory-report-send.sh"
    if not script.is_file():
        script = sb.repo / ".claude" / "hooks" / "memory-report-send.sh"
    return _run(sb, "send", "memory-report-send.sh", ["bash", str(script)], "", merged, 30)

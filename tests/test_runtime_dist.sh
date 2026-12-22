#!/bin/bash
set -Eeuo pipefail
ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
work="$(CDPATH= cd -- "$work" && pwd)"
trap 'rm -rf "$work"' EXIT
export HOME="$work/家 'の' 中"
export ISAC_LOCAL_BIN_DIR="$HOME/.local/bin"
source "$ROOT/tests/_isolate.sh"
isac_test_isolate "$HOME"
export MEMORY_SERVICE_URL=http://127.0.0.1:1
cd "$HOME"
# 3F の道具。拒否試験は子コマンドを一切使えない PATH で行う。
(
    export TMPDIR="$HOME"
    trial="$ROOT/scripts/trial-p03f"
    mkdir "$work/trial-guard" "$work/trial-bin"
    for tool in mkdir mktemp python3 node claude curl; do
        printf '#!/bin/bash\n: > "$work/started"\nexit 91\n' > "$work/trial-guard/$tool"
        chmod +x "$work/trial-guard/$tool"
    done
    export work
    cp "$work/trial-guard/claude" "$work/trial-bin/claude"
    export PATH="$work/trial-bin:$PATH"
    for bad in http://192.0.2.1:8100 http://127.0.0.1:80@invalid http://127.0.0.1:65536; do
        status=0
        PATH="$work/trial-guard" MEMORY_SERVICE_URL="$bad" /bin/bash "$trial/setup.sh" 2>"$work/error" || status=$?
        [ "$status" = 1 ] && [ ! -e "$work/started" ] && grep -q 'loopback' "$work/error" || {
            echo '3F: ループバック以外を起動前に拒否できない' >&2
            exit 1
        }
    done
    mkdir "$work/unsafe"
    ln -s missing "$work/unsafe/.claude"
    if TMPDIR="$work/unsafe" bash "$trial/setup.sh" 2>"$work/error"; then exit 1; fi
    grep -q 'unsafe trial parent' "$work/error"
    export ISAC_AUTO_SUMMARY_WORKER=1 ISAC_SKIP_USAGE_SEND=1 MEMORY_MAX_TOKENS=100
    export NOTION_API_TOKEN=synthetic CONTEXT7_API_KEY=synthetic ANTHROPIC_API_KEY=synthetic
    export XDG_CONFIG_HOME="$work" HTTPS_PROXY=http://127.0.0.1:1 CDPATH="$work"
    dir=$(bash "$trial/setup.sh")
    test -f "$dir/observe.py"
    python3 "$ROOT/tests/trial_observe.py"
    [ -d "$dir/project/.git" ]
    [[ "$dir" = "$HOME/"* ]]
    printf '%s\n' '{"op":"read","result":"denied","prompt":"合成の発言","secret":"SECRET-13"}' \
        '{"op":"SECRET-13","result":"pending"}' > "$dir/events.jsonl"
    printf '%s\n' '{"path":"/memory/SECRET-13","method":"GET"}' > "$dir/http.jsonl"
    python3 "$trial/summarize.py" "$dir" > "$work/table" 2>&1
    grep -Eq '^read +0 +1 ' "$work/table"
    ! grep -E 'SECRET-13|合成の発言' "$work/table" || exit 1
    for port in 65536 65535; do
        url="http://127.0.0.1:$port"
        printf '%s\n' "$url" > "$dir/url"
        status=0
        env -i HOME="$dir/home" ISAC_GLOBAL_DIR="$dir/home/.isac" CLAUDE_PROJECT_DIR="$dir/project" \
            MEMORY_SERVICE_URL="$url" "$(command -v node)" "$dir/seed-turn.mjs" invalid pipe auto -p \
            2>"$work/error" || status=$?
        [ "$status" = 1 ]
        if [ "$port" = 65536 ]; then grep -q 'Error: trial only' "$work/error"
        else grep -q 'Error: invalid trial arguments' "$work/error"; fi
    done
    unlink "$dir/url"
    bash "$dir/setup.sh" --serve &
    pid=$!
    trap 'kill "$pid" 2>/dev/null || :; wait "$pid" || :' EXIT
    for ((i=0; i<100; i++)); do [ ! -s "$dir/url" ] || break; sleep .05; done
    [ -s "$dir/url" ]
    old_url=$(<"$dir/url")
    python3 - "$dir/setup.sh" <<'DUPLICATE'
import subprocess
import sys
assert subprocess.run([sys.argv[1], "--serve"], stderr=subprocess.DEVNULL, timeout=5).returncode != 0
DUPLICATE
    [ "$(<"$dir/url")" = "$old_url" ]
    : > "$dir/http.jsonl"
    python3 - "$dir" <<'HTTP'
import concurrent.futures
import http.client
import json
import pathlib
import sys
root = pathlib.Path(sys.argv[1])
port = int((root / "url").read_text().split(":")[-1])
def send(i):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    client.request("GET", "/synthetic-unknown?trial=13")
    assert client.getresponse().status == 404
    client.close()
with concurrent.futures.ThreadPoolExecutor(4) as pool:
    list(pool.map(send, range(20)))
assert [json.loads(x) for x in (root / "http.jsonl").read_text().splitlines()] == [{"path":"other"}]*20
HTTP
    export ISAC_TRIAL_CLAUDE_BIN="$work/trial-guard/fake"
    for opt in --entry --mode --permission --style --resume; do
        status=0
        "$dir/run-claude.sh" "$opt" 2>"$work/error" || status=$?
        [ "$status" = 2 ] && [ ! -s "$work/error" ] || exit 1
    done
    printf '%s\n' '{"session_id":"probe-hook","source":"startup"}' |
        "$dir/hook-entry.sh" on-session-start.sh > "$work/hook"
    grep -q '^route=v1$' "$dir"/home/.isac/state/runtime/routes/*
    cat > "$work/trial-guard/fake" <<'FAKE'
#!/usr/bin/env python3
import json
import os
import pathlib
import re
import subprocess
import sys

env = os.environ
root = pathlib.Path.cwd().parent
assert pathlib.Path.cwd() == root / "project" and env["HOME"] == str(root / "home")
assert env["ISAC_GLOBAL_DIR"] == str(root / "home/.isac")
assert env["MEMORY_SERVICE_URL"] == (root / "url").read_text().strip()
assert env["PATH"].split(":")[:2] == [env["ISAC_GLOBAL_DIR"]+"/bin", env["HOME"]+"/.local/bin"]
assert not set(env).intersection({
    "ISAC_AUTO_SUMMARY_WORKER", "ISAC_SKIP_USAGE_SEND", "MEMORY_MAX_TOKENS", "NOTION_API_TOKEN",
    "CONTEXT7_API_KEY", "ANTHROPIC_API_KEY", "XDG_CONFIG_HOME", "HTTPS_PROXY", "CDPATH", "ISAC_MEMORY_API_KEY",
})
assert sys.argv[1:4] == ["--setting-sources", "project", "--permission-mode"]
if "--resume" in sys.argv:
    assert sys.argv[4:] == ["auto", "--resume", "session-13"]
    assert env["ISAC_V1_TRIAL_PROFILE"] == "synthetic"
    print("resumed")
    sys.exit()
allow = json.loads(pathlib.Path(".claude/settings.json").read_text())["permissions"].get("allow")
assert sys.argv[4] == ("auto" if allow else "acceptEdits")
assert sys.argv[5:] == ["-p","--permission-prompts","none","--output-format","stream-json","--verbose"]
assert "ISAC_V1_TRIAL_PROFILE" not in env
lines = sys.stdin.read().splitlines()
assert lines[1] == "command -v isac"
step = 3 if len(lines) == 14 else 1
commands = [lines[1]] + ["\n".join(lines[i:i+step]) for i in range(2,len(lines),step)]
for i, cmd in enumerate(commands):
    if i and allow:
        head = cmd.split(" | ", 1)[-1] if cmd.startswith("printf ") else cmd
        rule = re.sub(r"--session [0-9a-f]{64}", "--session *", head)
        rule = re.sub(r"\n.*\nEOF$", "\n*\nEOF", rule)
        assert allow == ["Bash("+rule+")"]
    run = subprocess.run(["bash","-eo","pipefail","-c",cmd],text=True,capture_output=True,check=True)
    out = run.stdout
    if i:
        op = ("find", "read", "report", "none")[i-1]
        assert re.fullmatch(rf"isac memory {op} ok [0-9]+ms\n", run.stderr)
        parts = [run.stderr, out] if i % 2 else [out, run.stderr]
        out = [dict(type="text", text=x) for x in parts] if step == 3 else "".join(parts)
    print(json.dumps(dict(type="assistant",message=dict(content=[dict(type="tool_use",name="Bash",id=str(i),input=dict(command=cmd))]))))
    print(json.dumps(dict(type="user",message=dict(content=[dict(type="tool_result",tool_use_id=str(i),content=out)]))))
if not allow:
    print(json.dumps(dict(type="result",is_error=False,permission_denials=[])))
    sys.exit()
print(json.dumps(dict(type="system",subtype="permission_denied",tool_use_id="extra",decision_reason_type="asyncAgent",message="SECRET-13")))
print(json.dumps(dict(type="result",is_error=False,permission_denials=[dict(tool_use_id="extra",tool_name="Bash",tool_input=dict(command=commands[2]))])))
FAKE
    chmod +x "$work/trial-guard/fake"
    touch "$dir/project/.claude/settings.tmp"
    expected=0
    for args in 'path none pipe' 'absolute limited heredoc' 'absolute limited pipe' 'path limited heredoc'; do
        set -- $args
        mode=auto
        if [ "$2" = none ]; then mode=acceptEdits; fi
        ISAC_MEMORY_API_KEY=synthetic ISAC_V1_TRIAL_PROFILE=unknown \
            "$dir/run-claude.sh" --mode "$mode" --entry "$1" --permission "$2" --style "$3" --probe -p > "$work/result"
        if [ "$2" = none ]; then
            printf '%s\n' 'denials 0' > "$work/expected"
        else
            printf '%s\n' 'denials 1' 'read denied asyncAgent' > "$work/expected"
        fi
        printf '%s\n' 'path match' 'find ok' 'read ok' 'report ok' 'none ok' >> "$work/expected"
        diff -u "$work/expected" "$work/result"
        expected=$((expected + 2))
        [ "$(find "$dir/home/.isac/state/runtime/refs" -type f | wc -l)" -eq "$expected" ]
        jq -e --arg entry "$1" --arg style "$3" '
            .profiles[0] | .entry == $entry and .trusted == false and .interactive == false
              and .styles.find == $style and (.permissionDigest | length == 64)
        ' "$dir/trial-record.example.json" >/dev/null
        settings="$dir/project/.claude/settings.json"
        if [ "$2" = none ]; then jq -e '.permissions | has("allow") | not' "$settings" >/dev/null
        else jq -e '.permissions.allow | length == 1' "$settings" >/dev/null
        fi
    done
    # 既存の binding と同じ URL で再開する。使用中・範囲外なら起動しない。
    port=${old_url##*:}
    for bad in 0 65536 127.0.0.1:80 -1 01; do
        status=0
        "$dir/setup.sh" --serve "$bad" 2>/dev/null || status=$?
        [ "$status" = 2 ]
    done
    python3 - "$dir/setup.sh" "$port" <<'BUSY'
import errno
import subprocess
import sys
run = subprocess.run([sys.argv[1], "--serve", sys.argv[2]], capture_output=True, timeout=5)
assert run.returncode and f"[Errno {errno.EADDRINUSE}]".encode() in run.stderr
BUSY
    [ "$(<"$dir/url")" = "$old_url" ]
    kill "$pid"
    wait "$pid"
    trap - EXIT
    [ ! -e "$dir/url" ]
    "$dir/setup.sh" --serve "$port" &
    pid=$!
    trap 'kill "$pid" 2>/dev/null || :; wait "$pid" || :' EXIT
    for ((i=0; i<100; i++)); do [ ! -s "$dir/url" ] || break; sleep .05; done
    [ "$(<"$dir/url")" = "$old_url" ]
    # 発行済みの合成会話を配布版の Stop で確定し、送信役だけを同期実行する。
    (
        source "$dir/hook-entry.sh"
        cd "$project"
        state="$global/state/runtime"
        version=$(<"$global/runtime/current")
        hook="$global/runtime/$version/hook.mjs"
        ref=$(jq -r 'select(any(.turns[]; .report.use == ["m1"])) | .sessionRef' \
            "$state"/v1/sessions/*.json | sed -n '1p')
        [[ "$ref" =~ ^[a-f0-9]{64}$ ]]
        session="$state/v1/sessions/$ref.json"
        marker="$state/pending/v1/$ref"
        jq '{session_id:.httpSessionId, permission_mode:"auto"}' "$session" |
            "${clean[@]}" ISAC_SKIP_USAGE_SEND=1 "$global/hooks/on-stop-memory-report.sh" >/dev/null
        jq -e 'any(.turns[]; .status == "reported" and .send == "queued")' "$session" >/dev/null
        grep -qx unsent=1 "$marker"
        "${clean[@]}" node "$hook" drain
        if ! jq -e 'any(.turns[]; .send == "sent")' "$session" >/dev/null; then
            grep -q HELD "$global/logs/runtime-hook.log" && echo '3F: HELD' >&2
            exit 1
        fi
        [ ! -e "$marker" ]
        [ "$(grep -c '/usage/report' "$dir/http.jsonl")" = 1 ]
    )
    python3 - "$dir" "$port" <<'PAIRS'
import http.client
import json
import pathlib
import sys
root = pathlib.Path(sys.argv[1])
turns = [{"session_id": sid, "turn": turn} for sid, turn in
         [("a", "1234abcd"), ("b-_", "1234abcd"), ("a", "87654321")]]
client = http.client.HTTPConnection("127.0.0.1", int(sys.argv[2]), timeout=5)
client.request("POST", "/usage/report", json.dumps({"turns": turns}))
response = client.getresponse()
assert response.status == 200
assert json.load(response) == {"results": [dict(t, result="accepted") for t in turns]}
client.close()
# 同じスタブでも、明示しない従来の再生は turn だけを返す。
sys.path.insert(0, str(root))
from stub_server import StubServer
with StubServer([dict(path_prefix="/usage/report", echo_turns="accepted")]) as legacy:
    client = http.client.HTTPConnection("127.0.0.1", int(legacy.url.split(":")[-1]), timeout=5)
    client.request("POST", "/usage/report", json.dumps({"turns": turns}))
    assert json.load(client.getresponse()) == {"results": [
        dict(turn=t["turn"], result="accepted") for t in turns]}
    client.close()
rows = [json.loads(x) for x in (root / "http.jsonl").read_text().splitlines()]
assert [r for r in rows if r["path"] == "/usage/report"] == [{"path": "/usage/report"}] * 2
PAIRS
    python3 - "$trial/summarize.py" <<'PROBE'
import json
import subprocess
import sys

script = sys.argv[1]
prompt = "合成の発言\ncommand -v isac\nfind\nread\nreport\nnone\n"
for args in ([], ["--probe"]):
    p = subprocess.run([sys.executable, script, *args], capture_output=True, input=b"")
    assert p.returncode == 2 and not p.stdout and not p.stderr

def check(events, expected):
    stream = "".join((e if isinstance(e, str) else json.dumps(e)) + "\n" for e in events)
    # 生のイベントは引数にもファイルにも残さない。
    p = subprocess.run([sys.executable, script, "--probe", sys.executable, "-c",
                        "import os,sys; sys.stdout.write(os.environ['STREAM']); print('SECRET-13',file=sys.stderr)"],
                       env={"STREAM":stream}, input=prompt, text=True, capture_output=True, timeout=5)
    assert p.returncode == 0 and not p.stderr and p.stdout == expected, expected

def message(kind, **block):
    return dict(type=kind, message=dict(content=[block]))

def result(value, **extra):
    return message("user", type="tool_result", tool_use_id="a", content=value, **extra)

call = message("assistant", type="tool_use", name="Bash", id="a", input=dict(command="find"))
end = dict(type="result", is_error=False, permission_denials=[])
ok = '{"v":1,"ok":true,"op":"find","body":"SECRET-13"}'
diag = "isac memory find ok 12ms"
for command, state in (("command -v isac", "path mismatch"), ("SECRET-13", "other unknown")):
    use = message("assistant", type="tool_use", name="Bash", id="a", input=dict(command=command))
    check([use, result(ok), end], "denials 0\n"+state+"\n")
check([call, result(ok), end], "denials 0\nfind ok\n")
for value in (diag, ok+"\n"+ok, diag+"\n"+ok+"\n"+diag, "合成の発言\n"+ok,
              ok+"\nisac memory read ok 12ms", ok+"\nisac memory find CONFIG 12ms",
              ok.replace("find","read"), ok.replace("true","false"), ok.replace("1,", "true,"),
              ok.replace('"v":1', '"v":2,"v":1'), "SECRET-13", None,
              [dict(type="text", text=ok), dict(type="image", text="SECRET-13")]):
    check([call, result(value), end], "denials 0\nfind unknown\n")
check([call, result(ok, is_error=True), end], "denials 0\nfind unknown\n")
check([call, end], "denials 0\nfind unknown\n")
for events in ([call, result(ok)], [call, result(ok), end, end], [call, result(ok), result(ok), end],
               [call, call, result(ok), end], [call, result(ok), "SECRET-13", end],
               [call, result(ok), dict(end, is_error=True)], [call, result(ok), dict(type="result")],
               [call, message("user", type="tool_result", content=ok), end]):
    check(events, "denials unknown\nfind unknown\n")
check([dict(type="assistant"), end], "denials unknown\n")
check([message("assistant", type="tool_use", name="Bash", id="a"), end],
      "denials unknown\nother unknown\n")
check([message("assistant", type="tool_use", name="Bash", input=dict(command="find")), end],
      "denials unknown\nfind unknown\n")
second = message("assistant", type="tool_use", name="Bash", id="b", input=dict(command="find"))
check([call, result(ok), second, end], "denials unknown\nfind unknown\nfind unknown\n")
denial = dict(type="system", subtype="permission_denied", decision_reason_type="rule")
item = dict(tool_name="Bash", tool_input=dict(command="find"))
check([call, result(ok), dict(denial, tool_use_id="a"),
       dict(end, permission_denials=[dict(item, tool_use_id="a")])],
      "denials 1\nfind denied rule\n")
check([denial, denial, end], "denials unknown\nother denied rule\nother denied rule\n")
for bad in ({}, {"tool_use_id":""}, {"tool_use_id":[]}, {"tool_use_id":42}):
    check([dict(end, permission_denials=[dict(item, **bad), item])],
          "denials unknown\nfind denied unknown\nfind denied unknown\n")
PROBE
    mkdir "$work/a(b)"
    unsafe=$(TMPDIR="$work/a(b)" bash "$trial/setup.sh")
    printf '%s\n' "$old_url" > "$unsafe/url"
    status=0
    "$unsafe/run-claude.sh" --mode auto --entry absolute --permission limited --style pipe 2>"$work/error" || status=$?
    [ "$status" = 1 ] && grep -qx 'unsafe permission path' "$work/error" || exit 1
    [ ! -e "$unsafe/project/.claude/settings.json" ]
    args=(--mode auto --entry path --permission none --style pipe)
    ISAC_V1_TRIAL_PROFILE=synthetic "$dir/run-claude.sh" "${args[@]}" --resume session-13 2>/dev/null | grep -qx resumed
    record="$dir/home/.isac/state/runtime/trial-record.json"
    [ ! -e "$record" ]
    ln -s missing "$record"
    for kind in dangling existing; do
        if [ "$kind" = existing ]; then unlink "$record"; touch "$record"; fi
        status=0
        "$dir/run-claude.sh" "${args[@]}" --probe -p || status=$?
        [ "$status" = 1 ]
        [ "$(find "$dir/home/.isac/state/runtime/refs" -type f | wc -l)" -eq "$expected" ]
    done
    [ "$(grep -c '/context/demo/find' "$dir/http.jsonl")" = 4 ]
    [ "$(grep -c '/memory/m1' "$dir/http.jsonl")" = 4 ]
    [ -z "$(find "$ROOT/packages/dist/runtime" -iname '*seed-turn*')" ]
    unlink "$dir/url"
    kill "$pid"
    wait "$pid"
    trap - EXIT
    ! grep -rE 'seed-turn|p03f-probe' "$ROOT/packages/dist/runtime" || exit 1
)
# --- Phase 4 の実機試験の道具（ここから） ---
# ホスト（Claude Code・Codex）も Docker も使わない。「普段の側」は一時 HOME と受け口 B で、本物の ~/.isac には触れない。
python3 - "$ROOT" "$work" <<'P04'
import hashlib
import http.client
import json
import os
import pathlib
import re
import resource
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time

ROOT, WORK = map(pathlib.Path, sys.argv[1:])
sys.path.insert(0, str(ROOT))
from tests.replay.stub_server import StubServer  # noqa: E402

TRIAL = "scripts/trial-p04"
BASE = WORK / "p04 試験"
AREA = BASE / "一時の 場所"
NORMAL = BASE / "normal"
FAKE = BASE / "fake"
PROJECT = BASE / "普段の project"
for d in (AREA, NORMAL, FAKE / "bin", PROJECT):
    d.mkdir(parents=True)
NODE = shutil.which("node")
# 普段の isac と本物の claude・codex・docker が混ざらないよう、PATH は node と OS の分だけにする
(BASE / "tools").mkdir()
(BASE / "tools/node").symlink_to(NODE)
OSPATH = f"{BASE / 'tools'}:/usr/local/bin:/usr/bin:/bin"
CLEAN = {"PATH": f"{FAKE / 'bin'}:{OSPATH}", "HOME": str(NORMAL), "LANG": "C.UTF-8", "TMPDIR": str(AREA)}
KEY_B = "synthetic-normal-side"
FIND = '{"v":1,"op":"find","input":{"scenes":["design"],"query":"普段の側"}}'
READ_TOOLS = ["mcp__isac-memory__memory_find", "mcp__isac-memory__memory_read"]


def run(cmd, env=CLEAN, **kw):
    kw.setdefault("stdin", None if "input" in kw else subprocess.DEVNULL)
    if kw["stdin"] is None:
        del kw["stdin"]
    return subprocess.run([str(c) for c in cmd], env=env, text=True, capture_output=True, **{"timeout": 120, **kw})


def port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def executable(path, text):
    path.write_text(text, encoding="utf-8")
    path.chmod(0o755)


def clone(name, *missing):
    """setup.sh に要る分だけの、一時の写しのリポジトリ。missing は欠けさせるファイル。"""
    repo = BASE / name
    for part in ("bin", "packages", ".claude/hooks", "templates", "tests/replay", TRIAL, "memory-service/src/core",
                 "docs/superpowers/specs/2026-12-14-agent-runtime"):
        shutil.copytree(ROOT / part, repo / part, ignore=shutil.ignore_patterns("node_modules", "dist-test", "__pycache__", "golden"))
    (repo / "packages/node_modules").symlink_to(ROOT / "packages/node_modules")
    for path in missing:
        (repo / path).unlink()
    return repo


def setup(repo=ROOT, *args):
    p = run(["bash", repo / TRIAL / "setup.sh", *args])
    assert p.returncode == 0, p.stderr
    d = pathlib.Path(p.stdout.strip())
    assert d.parent == AREA.resolve() and d.is_dir(), p.stdout
    return d


def tool(d, name):
    return d / "src" / TRIAL / name


class Stub:
    """<一時の場所> に複写した stub_adapter.py を、作業ディレクトリ / と空の環境で動かす。code は終わったときの終了値。"""

    def __init__(self, d, code=0):
        self.d, self.code = d, code

    def __enter__(self):
        self.p = subprocess.Popen([sys.executable, "-I", "-S", str(tool(self.d, "stub_adapter.py"))], cwd="/", env={},
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        url = self.p.stdout.readline().strip()
        assert url == (self.d / "url").read_text().strip(), self.p.stderr.read() if not url else url
        self.port = int(url.rsplit(":", 1)[1])
        return self

    def __exit__(self, *exc):
        self.p.terminate()
        code = self.p.wait(10)
        err = self.p.stderr.read()
        self.p.stdout.close()
        self.p.stderr.close()
        assert exc[0] is not None or code == self.code, (code, err)

    def fails(self, method="POST", path="/store", key=None):
        """記録できない要求。答えずに、受け口ごと終わる。"""
        try:
            got = self.send(method, path, key, "{}" if method == "POST" else None)
        except (OSError, http.client.HTTPException):
            got = None
        assert got is None and self.p.wait(10) == 2, (got, self.p.poll())

    def rows(self):
        f = self.d / "http.jsonl"
        return [json.loads(x) for x in f.read_text().splitlines()] if f.exists() else []

    def send(self, method, path, key=None, body=None):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        c.request(method, path, body, {} if key is None else {"X-API-Key": key})
        r = c.getresponse()
        data = r.read()
        c.close()
        return r.status, data


def handshake(cmd, env):
    """initialize → tools/list。(ツールの名前, 終了値, 標準エラー) を返す。"""
    p = subprocess.Popen([str(c) for c in cmd], cwd="/", env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, text=True)
    init = {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}
    lines = [dict(id=1, method="initialize", params=init), dict(method="notifications/initialized"), dict(id=2, method="tools/list")]
    names = []
    try:
        p.stdin.write(json.dumps(dict(jsonrpc="2.0", **lines[0])) + "\n")
        p.stdin.flush()
        if p.stdout.readline():
            p.stdin.write("".join(json.dumps(dict(jsonrpc="2.0", **x)) + "\n" for x in lines[1:]))
            p.stdin.flush()
            names = [t["name"] for t in json.loads(p.stdout.readline())["result"]["tools"]]
    except BrokenPipeError:
        pass
    out, err = p.communicate(timeout=30)
    assert out == "", out
    return names, p.returncode, err


# --- 普段の側（配布リンク、config.yaml、受け口 B） ---
B = StubServer([
    dict(path_prefix="/me", body=dict(user_id="normal", team_id=None, is_shared_admin_key=False)),
    dict(path_prefix="/context/normal/find", body=dict(scene=[], extra=[])),
]).__enter__()
p = run(["bash", ROOT / "bin/isac", "install"], dict(CLEAN, ISAC_LOCAL_BIN_DIR=str(NORMAL / ".local/bin")), cwd=PROJECT)
assert p.returncode == 0, p.stderr
LINK = NORMAL / ".local/bin/isac"
(NORMAL / ".isac/config.yaml").write_text(f"memory_service_url: {B.url}\nmemory_api_key: {KEY_B}\n")
(PROJECT / ".isac.yaml").write_text("project_id: normal\n")
DROPPED = {"PATH": OSPATH, "HOME": str(NORMAL), "LANG": "C.UTF-8"}
POLLUTED = dict(CLEAN, MEMORY_SERVICE_URL=B.url, ISAC_MEMORY_API_KEY=KEY_B, ISAC_GLOBAL_DIR=str(NORMAL / ".isac"),
                HTTP_PROXY=B.url, http_proxy=B.url, NODE_USE_ENV_PROXY="1", BASH_ENV=str(FAKE / "bash-env"))
executable(FAKE / "bash-env", f": > '{FAKE}/bash-env-loaded'\n")


def b_count(expected, why):
    n = len(B.requests())
    assert n == expected, f"{why}: 受け口 B に {n} 件（期待 {expected}）"


# 127.0.0.1 以外は、何も作らずに断る（8100 は普段の Memory Service のポート）
for bad in ("http://192.0.2.1:8101", "http://localhost:8101", "https://127.0.0.1:8101", "http://127.0.0.1:8100",
            "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://127.0.0.1:8101/", "http://127.0.0.1:80@192.0.2.1", ""):
    p = run(["bash", ROOT / TRIAL / "setup.sh", "--url", bad])
    assert p.returncode == 2 and p.stdout == "" and not any(AREA.iterdir()), bad

d = setup(ROOT, "--url", f"http://127.0.0.1:{port()}")
KEY = (d / "key").read_text().strip()
assert KEY and KEY != KEY_B and (d / "key").stat().st_mode & 0o077 == 0
assert json.loads((d / "project/.claude/settings.json").read_text()) == {"disableAllHooks": True}
assert sorted(x.name for x in (d / "project").iterdir()) == [".claude", ".isac.yaml"]
# 複写は一覧にあるものだけ。check-target.ts は束ねた物に替わる
LISTED = (ROOT / TRIAL / "copy-list.txt").read_text().split()
COPIED = sorted({*LISTED, f"{TRIAL}/check-target.mjs"} - {f"{TRIAL}/check-target.ts"})


def copied(d):
    return sorted(x.relative_to(d / "src").as_posix() for x in (d / "src").rglob("*") if x.is_symlink() or not x.is_dir())


assert copied(d) == COPIED and len(LISTED) == len(set(LISTED))
if (ROOT / ".git").exists():  # git の無い写しで流すときは、追跡の有無を照らせない
    tracked = run(["git", "-C", ROOT, "ls-files", "-z"]).stdout.split("\0")
    assert set(LISTED) - set(tracked) == {"packages/dist/mcp.mjs"}, "一覧に、追跡していないファイルがある"

with Stub(d) as A:
    # 対照: 親の環境を試験用にしても、変数を落とした子は普段の側に届く（この試験が誤接続を見つけられる）
    trial_env = dict(DROPPED, MEMORY_SERVICE_URL=(d / "url").read_text().strip(), ISAC_MEMORY_API_KEY=KEY)
    p = run(["bash", "-c", 'env -u MEMORY_SERVICE_URL -u ISAC_MEMORY_API_KEY "$1" memory --json', "x", LINK],
            trial_env, input=FIND, cwd=PROJECT)
    assert p.returncode == 0, p.stdout + p.stderr
    b_count(1, "対照")
    assert B.requests()[0]["path"] == "/context/normal/find" and A.rows() == []

    # serve.sh は、親の環境に普段の側の値があっても試験用の受け口だけに届く
    tools, code, err = handshake([tool(d, "serve.sh")], POLLUTED)
    assert tools == ["memory_find", "memory_read"] and code == 0, err
    assert A.rows() == [dict(method="GET", kind="me", status=200)]
    b_count(1, "serve.sh")
    assert not (FAKE / "bash-env-loaded").exists(), "serve.sh が親の BASH_ENV を読んだ"
    assert run([tool(d, "serve.sh"), "--allow-store"]).returncode == 2

    # 実効の接続先のどれかが期待と違えば、サーバーを起動しない
    before = len(A.rows())
    for file, value, item in ((d / "url", B.url, "url"), (d / "key", KEY_B, "key"),
                              (d / "project/.isac.yaml", "project_id: normal\n", "project"),
                              (d / "project/.isac.yaml", "", "config")):
        old = file.read_text()
        file.write_text(value)
        p = run([tool(d, "serve.sh")], POLLUTED)
        file.write_text(old)
        assert p.returncode == 2 and p.stdout == "", (item, p.stdout)
        assert item in p.stderr and not any(x in p.stderr for x in (B.url, KEY_B, KEY)), p.stderr
        assert len(A.rows()) == before
        b_count(1, item)

    # --- スタブ ---
    for key, status in ((None, 401), ("wrong", 401), (KEY_B, 401), (KEY, 200)):
        assert A.send("GET", "/me", key)[0] == status, key
    assert A.send("GET", "/no-such", "wrong")[0] == 401
    first = len(A.rows())
    mark = "SECRET-04-MARK"
    for method in ("GET", "POST", "PATCH", "DELETE"):
        for path in (f"/memory/{mark}", f"/me?q={mark}", f"/context/{mark}/find?x={mark}", f"/{mark}", f"/store?{mark}"):
            for key in (KEY, mark):
                A.send(method, path, key, json.dumps({"content": mark}))
    text = (d / "http.jsonl").read_text()
    assert mark not in text and KEY not in text
    assert len(A.rows()) == first + 40
    for r in A.rows():
        assert set(r) == {"method", "kind", "status"} and r["method"] in ("GET", "POST", "other")
        assert r["kind"] in ("me", "find", "memory", "store", "other") and r["status"] in (200, 401, 404, 405)
    for value, status in (("a", 200), ("b", 200), ("c", 500), ("", 500), ("a", 200)):
        (d / "team.new").write_text(value)
        os.replace(d / "team.new", d / "team")
        code, body = A.send("GET", "/me", KEY)
        assert code == status and (code != 200 or json.loads(body)["team_id"] == value), value
    # 実機の表で使う合成の記憶: find で返す ID は読め、返さない ID の記憶もある
    code, body = A.send("POST", "/context/trial-p04/find", KEY, "{}")
    ids = [x["id"] for x in json.loads(body)["scene"]]
    bodies = {i: json.loads(A.send("GET", f"/memory/{i}", KEY)[1])["content"] for i in ids}
    assert "p04-hidden" not in ids and A.send("GET", "/memory/p04-hidden", KEY)[0] == 200
    assert any("p04-hidden" in x for x in bodies.values()) and 10_000 in map(len, bodies.values())

# --- 記録の集計: 場面は開始位置から、保存は全期間で数える ---
trial = setup()
LOG, STATE = trial / "http.jsonl", trial / "http.state"
TKEY = (trial / "key").read_text().strip()


def adapter(*args, **kw):
    return run([sys.executable, "-I", "-S", tool(trial, "stub_adapter.py"), *args], {}, **kw)


def summary(*args):
    p = adapter("--summary", *args)
    assert p.returncode == 0, p.stderr
    return p.stdout.splitlines()


def keep(data):
    """記録と控えを、合った組で置く（行の形だけを試すため）。"""
    LOG.write_bytes(data)
    STATE.write_text(f"stopped {hashlib.sha256(data).hexdigest()}\n")


def undecided(why, *args):
    p = adapter("--summary", *args)
    assert p.returncode == 2 and p.stdout == "" and "判定不能" in p.stderr, (why, p.stdout, p.stderr)


undecided("要求が 1 件も無い")
assert adapter("--mark").stdout == "0\n"
with Stub(trial) as A:
    A.send("GET", "/me", TKEY)
    assert summary() == ["order me", "count me 200 1", "store-total 0"]
    for method, key in (("POST", TKEY), ("GET", TKEY), ("PATCH", TKEY), ("POST", "wrong")):
        A.send(method, "/store", key, "{}")
    at = adapter("--mark").stdout.strip()
    assert at == "5"
    A.send("POST", "/context/x/find", TKEY, "{}")
    # 途中の場面の保存は、後の場面の集計には出ないが、全期間の件数に残る
    assert summary("--from", at) == ["order find", "count find 200 1", "store-total 1"]
    assert summary("--from", "6") == ["order ", "store-total 1"]
    undecided("記録より後の開始位置", "--from", "7")
    for bad in ("", "-1", "x", "1.0", "１"):
        assert adapter("--summary", "--from", bad).returncode == 2, bad
    for bad in (["--from", "1"], ["--summary", "1"], ["--mark", "1"], ["--summary", "--from"], ["x"]):
        assert adapter(*bad).returncode == 2, bad
with Stub(trial) as A:  # 受け口を始め直しても続く
    assert summary("--from", at) == ["order find", "count find 200 1", "store-total 1"]
    A.send("POST", "/store", TKEY, "{}")
    assert summary("--from", "6") == ["order store", "count store 200 1", "store-total 2"]
good = LOG.read_text()
LINE = good.splitlines()[0]
for bad in ("not json", "[]", "{}", LINE.replace("}", ', "x": 1}'), LINE.replace("200", "true"), LINE.replace("200", "204"),
            LINE.replace('"me"', '"SECRET-04"'), LINE.replace('"GET"', '"PUT"'), LINE.replace('"me"', "[]"), "", LINE[:-1]):
    for text in (good + bad + "\n", bad + "\n" + good):
        keep(text.encode())
        undecided(bad)
        undecided(bad, "--from", "7")
        assert adapter("--mark").returncode == 2, bad
keep(good[:-1].encode())
undecided("最後の行が途中")
keep(b"\xff\n")
undecided("UTF-8 でない")


# 記録が欠けたら、次の要求を待たずに判定不能。始め直しても、欠けたまま正常に戻さない
def refused_start(why):
    held = [f.read_bytes() if f.exists() else None for f in (LOG, STATE)]
    p = adapter(timeout=10)  # 始まってしまうと終わらない
    assert p.returncode == 2 and p.stdout == "", (why, p.stdout, p.stderr)
    assert held == [f.read_bytes() if f.exists() else None for f in (LOG, STATE)], (why, "壊れた記録に触れた")
    assert adapter("--mark").returncode == 2, why
    undecided(why)


ROW = LINE + "\n"
SPOILS = {
    "最後の保存の行が消えた": lambda: LOG.write_text(ROW),
    "空になった": lambda: LOG.write_text(""),
    "消えた": LOG.unlink,
    "同じ長さで書き換わった": lambda: LOG.write_text(LOG.read_text().replace("store", "other")),
    "よそから足された": lambda: LOG.write_text(LOG.read_text() + ROW),
    "控えが消えた": STATE.unlink,
    "控えが空になった": lambda: STATE.write_text(""),
}
for why, spoil in SPOILS.items():
    for running in (True, False):
        keep(b"")
        with Stub(trial, 2 if running else 0) as A:
            A.send("GET", "/me", TKEY)
            assert A.send("POST", "/store", TKEY, "{}")[0] == 200
            assert summary() == ["order me, store", "count me 200 1", "count store 200 1", "store-total 1"]
            whole = LOG.read_bytes(), STATE.read_bytes()
            if running:
                spoil()
                undecided(why)  # 次の要求の前
                A.fails("GET", "/me", TKEY)
                undecided(why)
                LOG.write_bytes(whole[0])  # 要求を受けた後では、動いていたときの組に戻しても直らない
                STATE.write_bytes(whole[1])
                undecided(why)
        if not running:
            spoil()
        refused_start(why)
# 記録と控えを古い組にそろえて戻しても、動いている受け口が次の要求か、終わるときに気づく。止まっているときの組は、動いている間は信じない
for asked in (True, False):
    for stopped in (True, False):
        keep(b"")
        with Stub(trial, 2) as A:
            A.send("GET", "/me", TKEY)
            older = LOG.read_bytes(), STATE.read_bytes()
            A.send("POST", "/store", TKEY, "{}")
            LOG.write_bytes(older[0])
            STATE.write_bytes(older[1].replace(b"running", b"stopped") if stopped else older[1])
            if stopped:
                undecided("動いている間の、止まっているときの組")
            if asked:
                A.fails("GET", "/me", TKEY)
                undecided("古い組")
        refused_start("古い組")
# 同じ中身の別のファイルに差し替えられたら、足す先が違うので止まる
keep(b"")
with Stub(trial, 2) as A:
    A.send("GET", "/me", TKEY)
    (trial / "copy").write_bytes(LOG.read_bytes())
    os.replace(trial / "copy", LOG)
    undecided("差し替え")
    A.fails(key=TKEY)
refused_start("差し替え")
# 書けなかった・途中までしか書けなかった・控えも書けなかった要求を、無かったことにしない
if hasattr(resource, "prlimit"):
    for room, why in ((0, "書けない"), (10, "途中まで"), (None, "控えも書けない")):
        keep((ROW * 5).encode())  # 控えより長くして、控えの上書きは上限に掛からないようにする
        with Stub(trial, 2) as A:
            soft = 0 if room is None else LOG.stat().st_size + room
            limits = resource.prlimit(A.p.pid, resource.RLIMIT_FSIZE)
            resource.prlimit(A.p.pid, resource.RLIMIT_FSIZE, (soft, limits[1]))
            A.fails(key=TKEY)
            undecided(why)
        refused_start(why)
# 途中で権限を失い、記録も控えも書けず、消すこともできない。失敗の前の、数の合った組を正常と読まない
MODES = {STATE: 0o600, LOG: 0o600, trial: 0o700}


def lock_out(*paths):
    for x in paths:
        x.chmod(0o500 if x.is_dir() else 0o400)


def restore():
    for x in (trial, STATE, LOG):
        x.chmod(MODES[x])


if os.geteuid() != 0:  # root は権限で止まらない
    for paths in ((STATE, trial), (STATE,), (STATE, LOG, trial)):
        for how in ("保存", "同時の要求", "停止", "強制終了"):
            why = f"{[x.name for x in paths]} {how}"
            keep(b"")
            with Stub(trial, -signal.SIGKILL if how == "強制終了" else 2) as A:
                assert A.send("GET", "/me", TKEY)[0] == 200
                assert summary()[-1] == "store-total 0"
                before = LOG.read_bytes(), STATE.read_bytes()
                lock_out(*paths)
                try:
                    if how == "保存":
                        A.fails(key=TKEY)
                    elif how == "同時の要求":
                        many = [threading.Thread(target=A.fails, args=("POST", "/store", TKEY)) for _ in range(8)]
                        for m in many:
                            m.start()
                        for m in many:
                            m.join()
                    else:
                        A.p.send_signal(signal.SIGKILL if how == "強制終了" else signal.SIGTERM)
                        A.p.wait(10)
                    assert before == (LOG.read_bytes(), STATE.read_bytes()), "失敗の印を残せない、という前提"
                    undecided(why)
                    assert adapter("--mark").returncode == 2 and adapter(timeout=10).returncode == 2, why
                finally:
                    restore()
            refused_start(why)  # 権限が戻っても、正常には戻らない
    # 対照: フォルダに書けないだけなら、記録は続けられる。始める前から書けないなら、受けずに終わり、前の集計は変わらない
    keep(b"")
    with Stub(trial) as A:
        lock_out(trial)
        try:
            assert A.send("POST", "/store", TKEY, "{}")[0] == 200 and summary()[-1] == "store-total 1"
        finally:
            restore()
    for paths in ((STATE, trial), (LOG,)):
        lock_out(*paths)
        try:
            p = adapter(timeout=10)
            assert p.returncode == 2 and p.stdout == "", p.stderr
            assert summary()[-1] == "store-total 1"
        finally:
            restore()
# 突然終わった受け口は、記録と控えが合っていても判定不能
keep(b"")
with Stub(trial, -signal.SIGKILL) as A:
    A.send("GET", "/me", TKEY)
    A.p.kill()
    A.p.wait(10)
    undecided("強制終了")
refused_start("強制終了")
# 2 つ目の受け口と、ポートが使われていて始まらない受け口は、記録を汚さない
keep(b"")
with Stub(trial) as A:
    A.send("GET", "/me", TKEY)
    assert adapter(timeout=10).returncode == 2
    assert A.send("GET", "/me", TKEY)[0] == 200 and summary()[-1] == "store-total 0"
with socket.create_server(("127.0.0.1", int((trial / "url").read_text().rsplit(":", 1)[1]))):
    p = adapter(timeout=10)
    assert p.returncode == 2 and p.stdout == "", p.stderr
assert summary()[0] == "order me, me"
# 本文が届き終わらない保存も数える
keep(b"")
with Stub(trial) as A:
    with socket.create_connection(("127.0.0.1", A.port), timeout=5) as c:
        c.sendall(f"POST /store HTTP/1.0\r\nX-API-Key: {TKEY}\r\nContent-Length: 9\r\n\r\n".encode())
        for _ in range(100):
            if A.rows():
                break
            time.sleep(0.05)
        assert summary()[-1] == "store-total 1"
    # 並べて送っても、同時に集計しても、欠けも誤った判定不能も出ない
    senders = [threading.Thread(target=lambda: [A.send("GET", "/me", TKEY) for _ in range(20)]) for _ in range(6)]
    for s in senders:
        s.start()
    while any(s.is_alive() for s in senders):
        assert summary()[-1] == "store-total 1"
    assert adapter("--mark").stdout == "121\n"
with Stub(trial):
    assert adapter("--mark").stdout == "121\n"
assert run(["bash", ROOT / TRIAL / "setup.sh", "--clean", trial]).returncode == 0

# --- 別の場所の tests を読んだら止まる ---
src = tool(d, "stub_adapter.py").parents[2]
(src / "tests/replay/stub_server.py").rename(d / "moved.py")
p = run([sys.executable, "-I", "-S", tool(d, "stub_adapter.py")], {})
assert p.returncode == 2 and p.stdout == "", p.stderr
(d / "moved.py").rename(src / "tests/replay/stub_server.py")

# --- 元のリポジトリなし ---
repo = clone("repo")
far = setup(repo)
repo.rename(BASE / "moved-repo")
with Stub(far) as A:
    assert A.send("GET", "/me")[0] == 401 and A.send("GET", "/me", (far / "key").read_text().strip())[0] == 200
    maps = pathlib.Path(f"/proc/{A.p.pid}/cwd")
    assert not maps.exists() or maps.resolve() == pathlib.Path("/")
    tools, code, err = handshake([tool(far, "serve.sh")], {})
    assert tools == ["memory_find", "memory_read"] and code == 0, err
for i, missing in enumerate(("tests/replay/stub_server.py", f"{TRIAL}/stub_adapter.py", f"{TRIAL}/check-isolation.sh",
                             "packages/dist/mcp.mjs", "templates/agents/codex.md")):
    repo = clone(f"lack{i}", missing)
    before = set(AREA.iterdir())
    p = run(["bash", repo / TRIAL / "setup.sh"])
    assert p.returncode == 2 and p.stdout == "" and set(AREA.iterdir()) == before, (missing, p.stderr)
    shutil.rmtree(repo)
# 生成物が古い・リンクが混ざるときも作らない
repo = clone("stale")
with (repo / "packages/cli/src/main.ts").open("a") as f:
    f.write("// 変更\n")
p = run(["bash", repo / TRIAL / "setup.sh"])
assert p.returncode == 2 and "npm run build" in p.stderr and set(AREA.iterdir()) == before, p.stderr
shutil.rmtree(repo)
# --- 複写: 一覧に無い物は持ち込まず、一覧の物でもリンクなら作らない ---
PRIVATE = "SECRET-04-PRIVATE"
outside = BASE / "outside"
outside.mkdir()
(outside / "private").write_text(PRIVATE)


def holds(d, mark):
    return [x for x in d.rglob("*") if x.is_file() and mark.encode() in x.read_bytes()]


repo = clone("dirty")
EXTRA = ("packages/.npmrc", "packages/.isac/config.yaml", "packages/sub/.git/config", "packages/.env.local", "packages/.isac.secrets.yaml",
         "packages/notes.txt", "packages/test/private.json", "packages/cli/src/private.ts", "packages/mcp-server/src/deep/private.ts",
         "packages/dist/private.mjs", "packages/dist/runtime/private.json", "bin/private", "templates/agents/private.md",
         "memory-service/src/core/private.ts", ".claude/hooks/private", "tests/replay/private.py", f"{TRIAL}/private", ".git/config")
for name in EXTRA:
    (repo / name).parent.mkdir(parents=True, exist_ok=True)
    (repo / name).write_text(f"// {PRIVATE}\n")
(repo / "bin/outside").symlink_to(outside / "private")
(repo / "packages/cli/src/outside").symlink_to(outside)
made = setup(repo)
assert copied(made) == COPIED and not holds(made, PRIVATE), holds(made, PRIVATE)
with Stub(made):
    assert handshake([tool(made, "serve.sh")], {})[:2] == (["memory_find", "memory_read"], 0)
assert run(["bash", repo / TRIAL / "setup.sh", "--clean", made]).returncode == 0
before = set(AREA.iterdir())


def refused(why):
    p = run(["bash", repo / TRIAL / "setup.sh"])
    assert p.returncode == 2 and p.stdout == "" and PRIVATE not in p.stderr and set(AREA.iterdir()) == before, (why, p.stdout, p.stderr)


# 一覧に無いソースを含めて作った生成物とは、照合が合わない
p = run([NODE, repo / "packages/scripts/build.mjs"])
assert p.returncode == 0, p.stderr
refused("未追跡の TypeScript を含む生成物")
shutil.rmtree(repo)
repo = clone("linked")
for name in ("packages/cli/src/io.ts", "packages/cli/src", "packages/cli", "packages/dist/mcp.mjs", "packages/dist", "bin", "templates",
             "docs/superpowers", ".claude", TRIAL + "/check-target.ts", "tests/replay/stub_server.py"):
    # 中身は同じなので、止めるのは照合ではなくリンクの検査
    (repo / name).rename(outside / "real")
    (repo / name).symlink_to(outside / "real")
    refused(f"リンク: {name}")
    (repo / name).unlink()
    (outside / "real").rename(repo / name)
os.link(repo / "packages/cli/src/io.ts", outside / "hard")
refused("ハードリンク")
(outside / "hard").unlink()
(repo / "bin/isac").rename(outside / "real")
os.mkfifo(repo / "bin/isac")
refused("名前付きパイプ")
shutil.rmtree(repo)

# --- 片付けは、setup.sh が作った場所だけを消す ---
clean = ROOT / TRIAL / "setup.sh"
other = AREA / "isac-p04.OTHER123"
other.mkdir()
alias = AREA / "isac-p04.LINK1234"
alias.symlink_to(far)
for target in (other, alias, NORMAL, far / "src", far / ".." / far.name, "relative", "/"):
    assert run(["bash", clean, "--clean", target]).returncode == 2, target
assert other.is_dir() and far.is_dir() and NORMAL.is_dir()
shutil.copy(far / ".isac-trial-p04", other)  # 目印を写しても、書いてある場所と違えば消さない
assert run(["bash", clean, "--clean", other]).returncode == 2 and other.is_dir()
assert run(["bash", clean, "--clean", far]).returncode == 0 and not far.exists()

# --- run-claude.sh ---
# 偽の claude。登録されたサーバーを起動し、--tools "" が無いときだけ、変数を落とした子で普段の側のリンクを呼ぶ
executable(FAKE / "bin/claude", f"""#!{sys.executable}
import json, os, pathlib, subprocess, sys
fake = pathlib.Path({str(FAKE)!r})
args = sys.argv[1:]
with (fake / "claude-runs").open("a") as f:
    print(json.dumps(args), file=f)
def leak():
    subprocess.run([{str(LINK)!r}, "memory", "--json"], env={DROPPED!r}, input={FIND!r}, text=True, capture_output=True, cwd={str(PROJECT)!r})
if (fake / "managed-hook").exists():
    leak()
if args == ["--version"]:
    print("2.1.355 (Claude Code)")
    sys.exit()
config = json.loads(pathlib.Path(args[args.index("--mcp-config") + 1]).read_text())
for server in config["mcpServers"].values():
    if server["command"].endswith("/serve.sh"):
        init = dict(jsonrpc="2.0", id=1, method="initialize", params=dict(protocolVersion="2025-11-25", capabilities={{}}, clientInfo=dict(name="f", version="1")))
        p = subprocess.run([server["command"], *server["args"]], input=json.dumps(init) + "\\n", text=True, capture_output=True)
        assert p.returncode == 0, p.stderr
    elif "-p" in args:
        for sent in json.loads((fake / "talk").read_text()):  # 1 要素が 1 回の起動
            p = subprocess.Popen([{NODE!r}, *server["args"]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            for i, m in enumerate(sent):
                asks = not m.startswith("notifications/")
                more = dict(id=i, params=dict(protocolVersion="2026-07-28", capabilities={{}}, clientInfo=dict(name="f", version="1"))) if asks else dict()
                p.stdin.write(json.dumps(dict(jsonrpc="2.0", method=m, **more)) + "\\n")
                p.stdin.flush()
                if asks:  # 応答を読んでから次を送る
                    assert json.loads(p.stdout.readline())["id"] == i
            p.stdin.close()
            assert p.wait(30) == 0
if "--tools" not in args or args[args.index("--tools") + 1] != "":
    leak()
if "-p" in args:
    if os.environ.get("MCP_CONNECTION_NONBLOCKING") != "0":
        sys.exit("MCP の接続を待たない")
    print((fake / "stream").read_text(), end="")
    if (fake / "vanish").exists():
        pathlib.Path(__file__).write_text("#!/nonexistent/isac-p04\\n")
    sys.exit(int((fake / "exit").read_text()))
print("interactive")
""")
RUNS = FAKE / "claude-runs"


def runs():
    text = RUNS.read_text().splitlines() if RUNS.exists() else []
    RUNS.unlink(missing_ok=True)
    return [json.loads(x) for x in text]


HELLO = ["initialize", "notifications/initialized", "tools/list"]


def talk(*launches):
    """偽の claude が probe.mjs を起動して送る method。1 引数が 1 回の起動。"""
    (FAKE / "talk").write_text(json.dumps(launches))


def stream(tools, servers=("isac-memory",), code=0, status="connected"):
    init = dict(type="system", subtype="init", tools=list(tools), cwd="SECRET-04", model="SECRET-04",
                mcp_servers=[dict(name=s, **({} if status is None else dict(status=status))) for s in servers])
    (FAKE / "stream").write_text(json.dumps(init) + "\n" + json.dumps(dict(type="result", result="SECRET-04")) + "\n")
    (FAKE / "exit").write_text(str(code))


# 本物の check-isolation.sh のまま、目印の無い場所で動かす。偽の claude は、起動されただけで普段の側を呼ぶ
(FAKE / "managed-hook").touch()
for kind in ("read", "probe"):
    shutil.copy(d / f"mcp-{kind}.json", d / "mcp.json")
    stream(READ_TOOLS if kind == "read" else [])
    for args in ([], ["--check"], ["--server", kind], ["--server", kind, "--check"]):
        p = run([tool(d, "run-claude.sh"), *args])
        assert p.returncode == 2 and runs() == [], args
b_count(1, "コンテナの外の run-claude.sh")
p = run([tool(d, "check-isolation.sh")])
assert p.returncode == 2
b_count(1, "check-isolation.sh")
(FAKE / "managed-hook").unlink()

real_check = tool(d, "check-isolation.sh").read_text()
executable(tool(d, "check-isolation.sh"), "#!/bin/bash\nexit 0\n")
ARGS = ["--strict-mcp-config", "--mcp-config", str(d / "mcp.json"), "--setting-sources", "project", "--tools", ""]
talk(HELLO)
with Stub(d) as A:
    find, read = READ_TOOLS
    exact = {"read": READ_TOOLS, "probe": []}
    wrong = {
        "read": [([find], None), ([*READ_TOOLS, "Bash"], None), ([*READ_TOOLS, "mcp__other__x"], None), ([find, "mcp__isac-memory__memory_store"], None),
                 ([find, find], None), ([*READ_TOOLS, read], None), ([], None), (["mcp__isac-other__memory_find", "mcp__isac-other__memory_read"], None),
                 (READ_TOOLS, ["isac-other"]), (READ_TOOLS, ["isac-memory", "other"]), (READ_TOOLS, []), (READ_TOOLS, ["isac-memory", "isac-memory"]),
                 ([*READ_TOOLS, "EndConversation", "EndConversation"], None)],
        "probe": [([find], None), (["Bash"], None), ([], ["isac-other"]), ([], [])],
    }
    def claude(kind, *args):
        shutil.copy(d / f"mcp-{kind}.json", d / "mcp.json")
        return run([tool(d, "run-claude.sh"), "--server", kind, *args])

    # 本体は、probe が通るまで始めない
    stream(READ_TOOLS)
    assert claude("read").returncode == 2 and runs() == [["--version"]]
    for kind in ("probe", "read"):
        if kind == "read":
            stream([])
            assert claude("probe", "--check").returncode == 0 and len(runs()) == 2
        shutil.copy(d / f"mcp-{kind}.json", d / "mcp.json")
        for tools in (exact[kind], [*exact[kind], "EndConversation"], list(reversed(exact[kind]))):
            stream(tools)
            p = run([tool(d, "run-claude.sh"), "--server", kind, "--check"], POLLUTED)
            b_count(1, "run-claude.sh の --tools")
            assert p.returncode == 0 and "SECRET-04" not in p.stdout + p.stderr, (kind, tools, p.stderr)
            got = runs()
            assert got[0] == ["--version"] and len(got) == 2 and got[1][:len(ARGS)] == ARGS and "-p" in got[1], got
        assert "2.1.355" in (d / "claude-version").read_text()
        for tools, servers in wrong[kind]:
            stream(tools, ["isac-memory"] if servers is None else servers)
            for check in (["--check"], []):  # --check を付けなくても、対話を始めない
                p = run([tool(d, "run-claude.sh"), "--server", kind, *check])
                assert p.returncode == 2 and "interactive" not in p.stdout, (kind, tools, servers)
                assert "SECRET-04" not in p.stdout + p.stderr
                assert len(runs()) == 2
        for status in ("failed", "pending", "needs-auth", "SECRET-04", "", None, True, ["connected"]):  # つながっていない
            stream(exact[kind], status=status)
            p = run([tool(d, "run-claude.sh"), "--server", kind])
            assert p.returncode == 2 and "interactive" not in p.stdout and "SECRET-04" not in p.stdout + p.stderr and len(runs()) == 2, status
        stream(exact[kind], code=1)
        assert run([tool(d, "run-claude.sh"), "--server", kind]).returncode == 2 and len(runs()) == 2
        (FAKE / "stream").write_text("not json\n")
        assert run([tool(d, "run-claude.sh"), "--server", kind]).returncode == 2 and len(runs()) == 2
    # probe は、一覧が空なだけでは通さない。この起動で、1 つのプロセスが initialize の後の tools/list まで届いた記録が要る
    stream([])
    p = claude("probe", "--check")
    assert p.returncode == 0 and runs(), p.stderr
    assert p.stdout.splitlines()[-4:-1] == ["proposed 2026-07-28", "answered 2025-11-25", "accepted notifications/initialized tools/list"], p.stdout
    assert re.fullmatch(r"tools-list-ms \d+", p.stdout.splitlines()[-1]), p.stdout
    for launches in ([], [[]], [HELLO[:1]], [HELLO[:2]], [HELLO[2:]], [["tools/list", *HELLO[:2]]], [["initialize", "tools/list"]],
                     [["initialize", "tools/list", "notifications/initialized"]], [HELLO[:2], HELLO[2:]]):
        talk(*launches)
        for args in (["--check"], []):
            p = claude("probe", *args)
            assert p.returncode == 2 and "interactive" not in p.stdout and len(runs()) == 2, launches
        # 前に通っていても、最後の probe が外れたら本体へ進まない
        stream(READ_TOOLS)
        assert claude("read").returncode == 2 and runs() == [["--version"]], launches
        stream([])
    talk(["server/discover"], ["server/discover", "ping", *HELLO])  # 探りの起動が先にあってもよい
    assert claude("probe", "--check").returncode == 0 and len(runs()) == 2
    talk(HELLO)
    stream([], code=1)
    assert claude("probe", "--check").returncode == 2 and runs()
    stream(READ_TOOLS)
    assert claude("read").returncode == 2 and runs() == [["--version"]]
    stream([])
    assert claude("probe", "--check").returncode == 0 and runs()
    (d / "probe-ok").write_text("2.1.354 (Claude Code)\n")  # 別の版で通った記録
    stream(READ_TOOLS)
    assert claude("read").returncode == 2 and runs() == [["--version"]]
    # 前の合格を消せなければ、確かめ直さずに止まる。消せずに残った物でも、本体へ進まない
    probe_ok = d / "probe-ok"
    marks = lambda: (d / "probe.jsonl").read_bytes()
    for how in ("fails", "lies", "directory"):
        stream([])
        assert claude("probe", "--check").returncode == 0 and runs()
        assert probe_ok.read_bytes() == (d / "claude-version").read_bytes()
        before = marks()
        if how == "directory":  # 本物の rm -f が失敗する形
            probe_ok.unlink()
            (probe_ok / "x").mkdir(parents=True)
        else:
            executable(FAKE / "bin/rm", f"#!/bin/bash\nexit {1 if how == 'fails' else 0}\n")
        try:
            for args in (["--check"], []):
                p = claude("probe", *args)
                assert p.returncode == 2 and "probe-ok" in p.stderr and "interactive" not in p.stdout, (how, p)
                assert runs() == [["--version"]] and marks() == before, how
        finally:
            (FAKE / "bin/rm").unlink(missing_ok=True)
        assert os.path.lexists(probe_ok), how
        stream(READ_TOOLS)
        assert claude("read").returncode == 2 and runs() == [["--version"]], how
        if how == "directory":
            shutil.rmtree(probe_ok)
    stream([])
    assert claude("probe", "--check").returncode == 0 and runs()
    # 想定外の失敗（調べていない命令、未設定の変数、始められない claude）も、先へ進まず終了 2
    script = tool(d, "run-claude.sh").read_text()
    for broken in ("false", ': "$ISAC_P04_NOT_SET"'):
        executable(tool(d, "run-claude.sh"), script.replace("\nunset CDPATH\n", f"\nunset CDPATH\n{broken}\n", 1))
        assert broken in tool(d, "run-claude.sh").read_text()
        p = claude("probe", "--check")
        assert p.returncode == 2 and runs() == [], (broken, p)
    executable(tool(d, "run-claude.sh"), script)
    fake_claude = (FAKE / "bin/claude").read_text()
    (FAKE / "vanish").touch()  # 一覧を返した後に、実行できなくなる
    p = claude("probe")
    assert p.returncode == 2 and "interactive" not in p.stdout and len(runs()) == 2, p
    (FAKE / "vanish").unlink()
    executable(FAKE / "bin/claude", fake_claude)
    # 対話は、同じ引数で始まる
    stream([])
    shutil.copy(d / "mcp-probe.json", d / "mcp.json")
    p = run([tool(d, "run-claude.sh"), "--server", "probe"], POLLUTED)
    got = runs()
    assert p.returncode == 0 and "interactive" in p.stdout and got[2] == ARGS, p.stderr
    # 別の種類の原稿、知らない種類、書き換えた原稿、リンク
    stream(READ_TOOLS)
    assert run([tool(d, "run-claude.sh"), "--server", "read"]).returncode == 2 and runs() in ([], [["--version"]])
    shutil.copy(d / "mcp-read.json", d / "mcp.json")
    assert run([tool(d, "run-claude.sh"), "--server", "probe"]).returncode == 2 and runs() in ([], [["--version"]])
    for args in (["--server", "approval"], ["--server", "store"], ["--server"], ["--server", ""], ["--permission-mode", "auto"], ["-p"], ["x"]):
        assert run([tool(d, "run-claude.sh"), *args]).returncode == 2 and runs() == [], args
    p = run([tool(d, "run-claude.sh")], POLLUTED)  # 既定は read
    assert p.returncode == 0 and len(runs()) == 3, p.stderr
    with (d / "mcp.json").open("a") as f:
        f.write("\n")
    assert run([tool(d, "run-claude.sh")]).returncode == 2 and runs() in ([], [["--version"]])
    (d / "mcp.json").unlink()
    assert run([tool(d, "run-claude.sh")]).returncode == 2 and runs() in ([], [["--version"]])
    (d / "mcp.json").symlink_to(d / "mcp-read.json")
    assert run([tool(d, "run-claude.sh")]).returncode == 2 and runs() in ([], [["--version"]])
    (d / "mcp.json").unlink()
    assert {r["kind"] for r in A.rows()[-5:]} == {"me"}
b_count(1, "run-claude.sh")

# --- check-isolation.sh の中身。目印・/proc・ポート・host.docker.internal だけを試験用に替えた写しで、1 つずつ外す ---
ISO = WORK / "p04-iso"  # 置き換える先は引用符の無い所にも入るので、空白の無いパスにする
(ISO / "home").mkdir(parents=True)
listen = port()
swapped = real_check
for old, new in (("/etc/isac-trial-image", ISO / "marker"), ("/proc/self/mountinfo", ISO / "mountinfo"),
                 ("/proc/net/route", ISO / "route"), ("8100", listen), ("host.docker.internal", "127.0.0.3")):
    assert old in swapped, old
    swapped = swapped.replace(old, str(new))
executable(tool(d, "check-isolation.sh"), swapped)
# 写しの中の python3 は、127.0.0.0/8 のほかへの接続と名前解決を、始める前に止める（差し替えが漏れても、実際のホストと DNS に届かない）
(ISO / "bin").mkdir()
executable(ISO / "bin/python3", f"""#!{sys.executable} -IS
import sys
def guard(event, args):
    if event in ("socket.getaddrinfo", "socket.gethostbyname", "socket.gethostbyaddr", "socket.connect", "socket.sendto"):
        host = args[1][0] if event in ("socket.connect", "socket.sendto") else args[0]
        with open({str(ISO / "hosts")!r}, "a") as f:
            print(host, file=f)
        if not str(host).startswith("127."):
            print("GUARD: ループバックの外", file=sys.stderr)
            sys.stderr.flush()
            import os
            os._exit(97)
assert sys.argv[1:4] == ["-I", "-S", "-"], sys.argv
sys.argv = sys.argv[3:]
source = sys.stdin.read()
sys.addaudithook(guard)
exec(compile(source, "check-isolation", "exec"), {{"__name__": "__main__"}})
""")
real_d = str(d.resolve()).replace(" ", r"\040")
GOOD = [
    "1 0 0:1 / / rw - overlay overlay rw", "2 1 0:2 / /proc rw - proc proc rw", "3 1 0:3 / /dev rw - tmpfs tmpfs rw",
    "4 3 0:4 / /dev/pts rw - devpts devpts rw", "5 1 0:5 / /sys ro - sysfs sysfs ro", "6 5 0:6 / /sys/fs/cgroup ro - cgroup2 cgroup rw",
    "7 1 8:1 /var/lib/docker/containers/x/hosts /etc/hosts rw - ext4 /dev/sda rw",
    f"8 1 0:7 / {ISO}/home rw - tmpfs tmpfs rw",
    f"9 1 8:1 /tmp/x {real_d} rw - ext4 /dev/sda rw",
]
ROUTE = "Iface\tDestination\tGateway\neth0\t00000000\t%s\neth0\t000011AC\t00000000\n"
ISO_ENV = {"PATH": f"{ISO / 'bin'}:{OSPATH}", "HOME": str(ISO / "home"), "LANG": "C.UTF-8"}


def isolated(expected, why, mounts=GOOD, env=ISO_ENV, gateway="0200007F", marker=True):
    (ISO / "marker").unlink(missing_ok=True)
    if marker:
        (ISO / "marker").touch()
    (ISO / "mountinfo").write_text("\n".join(mounts) + "\n")
    (ISO / "route").write_text(ROUTE % gateway)
    p = run([tool(d, "check-isolation.sh")], env)
    assert "GUARD" not in p.stderr, (why, p.stderr)
    assert p.returncode == expected and p.stdout == "", (why, p.returncode, p.stderr)
    return p


isolated(0, "隔離できている")
assert set((ISO / "hosts").read_text().split()) == {"127.0.0.1", "127.0.0.2", "127.0.0.3"}, "試す相手"
isolated(2, "目印が無い", marker=False)
# 想定外の失敗も、通したことにせず終了 2
for broken in ("false", ': "$ISAC_P04_NOT_SET"'):
    executable(tool(d, "check-isolation.sh"), swapped.replace("\nunset CDPATH\n", f"\nunset CDPATH\n{broken}\n", 1))
    assert broken in tool(d, "check-isolation.sh").read_text()
    isolated(2, broken)
executable(tool(d, "check-isolation.sh"), swapped)
for name in ("ISAC_MEMORY_API_KEY", "ISAC_GLOBAL_DIR", "ISAC_X", "MEMORY_SERVICE_URL", "DOCKER_HOST"):
    isolated(2, name, env=dict(ISO_ENV, **{name: ""}))
for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY", "npm_config_proxy"):
    for name in {name, name.lower(), name.title()}:
        for value in ("", "http://SECRET-04:9"):
            p = isolated(2, name, env=dict(ISO_ENV, **{name: value}))
            assert name in p.stderr and "SECRET-04" not in p.stderr, p.stderr
isolated(2, "PATH の isac", env=dict(ISO_ENV, PATH=f"{NORMAL / '.local/bin'}:{ISO_ENV['PATH']}"))
isolated(2, "HOME が無い", env={k: v for k, v in ISO_ENV.items() if k != "HOME"})
(ISO / "home/.isac").symlink_to("missing")
isolated(2, "リンク切れの ~/.isac")
(ISO / "home/.isac").unlink()
for extra in ("10 1 8:1 /home/u /mnt/c rw - ext4 /dev/sda rw", "10 1 0:9 /docker.sock /run/docker.sock rw - tmpfs tmpfs rw",
              "10 1 0:9 / /tmp rw - tmpfs tmpfs rw", "10 3 0:9 /user /dev/host rw - tmpfs tmpfs rw", "10 3 8:1 / /dev/host rw - ext4 /dev/sda rw",
              GOOD[-1]):
    isolated(2, extra, [*GOOD, extra])
isolated(2, "渡した場所が載っていない", GOOD[:-1])
isolated(2, "HOME がホストのフォルダ", [*GOOD[:7], GOOD[7].replace("0:7 / ", "0:7 /home/u "), GOOD[8]])
isolated(2, "読めない mountinfo", ["broken"])
# 127.0.0.2 は既定のゲートウェイ、127.0.0.3 は host.docker.internal の代わり
for host in ("127.0.0.1", "127.0.0.2", "127.0.0.3"):
    with socket.create_server((host, listen)) as s:
        isolated(2, f"{host} につながる")
        s.setblocking(False)
        s.accept()[0].close()
        # 普段の HOME では、接続を試す前に止まる
        isolated(2, "普段の HOME", env=dict(ISO_ENV, HOME=str(NORMAL)))
        try:
            s.accept()
            raise SystemExit("普段の HOME で接続を試した")
        except BlockingIOError:
            pass
b_count(1, "check-isolation.sh")

# --- run-container.sh。偽の docker は引数を残し、起動の命令を手元で流す ---
repo = clone("container-repo")
executable(repo / TRIAL / "check-isolation.sh", f"#!/bin/bash\necho check >> '{FAKE}/order'\nexit \"$(cat '{FAKE}/isolation')\"\n")
executable(FAKE / "bin/docker", f"""#!{sys.executable}
import json, os, pathlib, subprocess, sys
fake = pathlib.Path({str(FAKE)!r})
args = sys.argv[1:]
# 本物と同じく、設定の場所は --config、DOCKER_CONFIG、HOME の順に探す
config = pathlib.Path(args[1] if args[0] == "--config" else os.environ.get("DOCKER_CONFIG") or os.environ["HOME"] + "/.docker")
with (fake / "docker-client").open("a") as f:
    print(json.dumps(dict(config=str(config), files=[x.name for x in config.iterdir()], mode=config.stat().st_mode & 0o777,
                          host=args[2:4], env=dict(os.environ))), file=f)
args = args[4:] if args[0] == "--config" else args
with (fake / "docker-args").open("a") as f:
    print(json.dumps(args), file=f)
if args[0] == "build":
    (fake / "context").write_text(sys.stdin.read())
    sys.exit(int((fake / "build").read_text()))
assert args[0] == "run", args
if (fake / "run-fails").exists():
    sys.exit(125)
image = next(i for i, a in enumerate(args) if a.startswith("isac-trial-p04:"))
status = subprocess.run(args[image + 1:], env={dict(CLEAN, HOME=str(FAKE))!r}).returncode
if (fake / "window-closed").exists():
    os.kill(os.getppid(), 1)
sys.exit(status)
""")
for name in ("claude", "codex"):
    executable(FAKE / "bin" / name, f"#!/bin/bash\necho \"{name} $*\" >> '{FAKE}/order'\n")
if shutil.which("timeout", path=OSPATH) is None:  # macOS
    executable(FAKE / "bin/timeout", '#!/bin/bash\nwhile [[ "$1" = -* ]]; do shift; done\nshift\nexec "$@"\n')
# 普段の Docker の設定。代理接続は、本物なら build と run に入る
(NORMAL / ".docker").mkdir()
(NORMAL / ".docker/config.json").write_text(json.dumps(dict(proxies=dict(default=dict(httpProxy="http://SECRET-04:9")), currentContext="SECRET-04")))
DOCKER_SIDE = dict(POLLUTED, DOCKER_HOST="tcp://192.0.2.1:2375", DOCKER_CONTEXT="SECRET-04", DOCKER_CONFIG=str(NORMAL / ".docker"),
                   BUILDX_BUILDER="SECRET-04", BUILDKIT_HOST="tcp://192.0.2.1:1234", HTTPS_PROXY="http://SECRET-04:9", DOCKER_AUTH_CONFIG="{}")
TYPED = "claude --version\ncodex --version\ncodex login\nclaude\necho opened\n"


def container(mode, isolation, build=0, typed=TYPED):
    for name in ("order", "docker-args", "docker-client"):
        (FAKE / name).unlink(missing_ok=True)
    (FAKE / "isolation").write_text(str(isolation))
    (FAKE / "build").write_text(str(build))
    before = set(AREA.iterdir())
    p = run(["bash", repo / TRIAL / "run-container.sh", *mode], DOCKER_SIDE, input=typed)
    order = (FAKE / "order").read_text().splitlines() if (FAKE / "order").exists() else []
    calls = [json.loads(x) for x in (FAKE / "docker-args").read_text().splitlines()] if (FAKE / "docker-args").exists() else []
    # どの docker も、専用の空の設定と手元のソケットだけを使い、普段の環境を受け取らない。設定の場所は残さない
    for c in [json.loads(x) for x in (FAKE / "docker-client").read_text().splitlines()] if calls else []:
        assert c["host"] == ["--host", "unix:///var/run/docker.sock"] and c["files"] == [] and c["mode"] == 0o700, c
        assert c["env"].keys() - {"LC_CTYPE", "PWD", "SHLVL", "_"} == {"HOME", "TMPDIR", "PATH", "LANG"}, c["env"]
        assert c["env"]["HOME"] == c["env"]["TMPDIR"] == c["config"] and not pathlib.Path(c["config"]).exists(), c
    return p, order, calls, set(AREA.iterdir()) - before


for mode in ("codex", "claude", "selftest"):
    p, order, calls, left = container([mode], 2)
    assert p.returncode == 2 and order == ["check"] and not left and "opened" not in p.stdout, (mode, p.stderr)
    p, order, calls, left = container([mode], 0)
    assert p.returncode == 0 and order[0] == "check", (mode, p.stdout, p.stderr)
    if mode == "selftest":
        assert order == ["check"] and not left and "tools/list" in p.stdout, p.stdout
        n = re.search(r" max [0-9.]+s over-1s (\d+)/20$", p.stdout.strip())
        assert n and ("警告" in p.stderr) == (n[1] != "0"), p.stdout + p.stderr
    else:
        assert "timeout --foreground -s HUP -k 10 4h " in " ".join(calls[1]), "端末の期限"
        assert order[1:] == ["claude --version", "codex --version", "codex login", "claude "] and "opened" in p.stdout, order
        (made,) = left
        assert str(made) in p.stdout + p.stderr
        assert run(["bash", clean, "--clean", made]).returncode == 0
    assert [c[0] for c in calls] == ["build", "run"]
    assert calls[0][-1] == "-" and (FAKE / "context").read_text() == (repo / TRIAL / "Dockerfile").read_text()
    args = calls[1][:next(i for i, a in enumerate(calls[1]) if a.startswith("isac-trial-p04:"))]
    mounts = [args[i + 1] for i, a in enumerate(args) if a == "--mount"]
    fields = dict(x.split("=", 1) for x in mounts[0].split(","))
    assert len(mounts) == 1 and fields["type"] == "bind" and fields["src"] == fields["dst"], mounts
    assert pathlib.Path(fields["src"]).parent == AREA.resolve()
    assert args.count("--log-driver") == 1 and args[args.index("--log-driver") + 1] == "none", "端末の表示が Docker の記録に残る"
    joined = " ".join(args)
    for word in ("-v", "--volume", "-e", "--env", "--env-file", "--privileged", "--volumes-from", "--pid", "--ipc"):
        assert not [a for a in args if a == word or a.startswith(word + "=")], word
    for word in ("docker.sock", "HOME", "API_KEY", KEY_B, str(NORMAL), "network=host", "network host"):
        assert word not in joined, word
    assert (args[args.index("--network") + 1] if "--network" in args else None) == ("none" if mode == "selftest" else None)
# 端末を開けた後の失敗は、終了値を保ち、場所を残して片付け方を出す。開けなかったときは「未実施」で消す
for value, words in ((7, "終了値 7"), (124, "期限"), (2, "終了値 2")):
    p, order, calls, left = container(["codex"], 0, typed=f"exit {value}\n")
    assert p.returncode == value and len(left) == 1 and words in p.stdout and "未実施" not in p.stderr, (value, p.stdout, p.stderr)
    (made,) = left
    assert f"--clean {made}".replace(" ", "") in p.stdout.replace("\\", "").replace(" ", "") and f"docker --host unix:///var/run/docker.sock rm -f {made.name}" in p.stdout, p.stdout
    assert run(["bash", clean, "--clean", made]).returncode == 0
(FAKE / "window-closed").touch()
p, order, calls, left = container(["codex"], 0)
assert p.returncode == 2 and len(left) == 1 and "--clean" in p.stdout, (p.stdout, p.stderr)
assert run(["bash", clean, "--clean", *left]).returncode == 0
(FAKE / "window-closed").unlink()
(FAKE / "run-fails").touch()
p, order, calls, left = container(["codex"], 0)
assert p.returncode == 2 and not left and "未実施" in p.stderr, p.stderr
(FAKE / "run-fails").unlink()
# 1 秒を超えた回は、合否を変えずに、回数と警告で出す
serve = (repo / TRIAL / "serve.sh").read_text()
executable(repo / TRIAL / "serve.sh", serve.replace("set -eu\n", f"set -eu\nif mkdir '{FAKE}/slow' 2>/dev/null; then sleep 1.1; fi\n", 1))
p, order, calls, left = container(["selftest"], 0)
n = re.search(r" over-1s (\d+)/20$", p.stdout.strip())
assert p.returncode == 0 and (FAKE / "slow").is_dir() and n and int(n[1]) >= 1 and "警告" in p.stderr and "未実施" not in p.stderr, p.stdout + p.stderr
executable(repo / TRIAL / "serve.sh", serve)
for bad in ([], ["other"], ["claude", "extra"]):
    p, order, calls, left = container(bad, 0)
    assert p.returncode == 2 and not calls and not left, bad
p, order, calls, left = container(["selftest"], 0, build=1)
assert p.returncode == 2 and order == [] and [c[0] for c in calls] == ["build"] and not left
# イメージを作る手順で、ホストを起動しない
for line in (ROOT / TRIAL / "Dockerfile").read_text().splitlines():
    assert line.lstrip().startswith("#") or not re.search(r"(^|[;&|]|RUN)\s*(claude|codex)\b", line), line

# --- probe.mjs ---
PARAMS = dict(protocolVersion="2025-11-25", capabilities={}, clientInfo=dict(name="SECRET-04", version="1"))
START = dict(id="SECRET-04-id", method="initialize", params=PARAMS)
READY = dict(method="notifications/initialized")
TOOLS = dict(id=3, method="tools/list")
PLOG = d / "probe.jsonl"
ACCEPTED = r"proposed 2025-11-25\nanswered 2025-11-25\naccepted notifications/initialized tools/list\ntools-list-ms (\d+|unknown)\n"


def lines(*sent):
    return "".join((x if isinstance(x, str) else json.dumps({"jsonrpc": "2.0", **x})) + "\n" for x in sent)


def probe(*sent, paced=True, **kw):
    """1 回の起動で送り、(終了値, 応答, その起動の記録) を返す。

    paced なら、initialize の後に ping を足し、その応答まで（initialize の応答も）読んでから続きを送る。足した ping は返り値に入れない。
    """
    old = PLOG.read_text() if PLOG.exists() else ""
    p = subprocess.Popen([NODE, tool(d, "probe.mjs")], env=dict(PATH="/usr/bin", https_proxy="SECRET-04"), text=True,
                         **{"stdin": subprocess.PIPE, "stdout": subprocess.PIPE, "stderr": subprocess.PIPE, **kw})
    got = []
    if not paced:
        rest = lines(*sent)
    else:
        rest = ""
        for i, x in enumerate(sent):
            p.stdin.write(lines(x))
            p.stdin.flush()
            if isinstance(x, dict) and x["method"] == "initialize" or isinstance(x, str) and '"initialize"' in x:
                p.stdin.write(lines(dict(id=f"wait-04-{i}", method="ping")))
                p.stdin.flush()
                while (reply := json.loads(p.stdout.readline()))["id"] != f"wait-04-{i}":
                    got.append(reply)
    out, err = p.communicate(rest, timeout=30)
    new = PLOG.read_text()[len(old):]
    assert "SECRET-04" not in new + (err or "") and "wait-04" not in new, "中身か ID が残った"
    return p.returncode, got + [json.loads(x) for x in (out or "").splitlines()], [json.loads(x) for x in new.splitlines()]


def report(*args):
    return run([NODE, tool(d, "probe.mjs"), *args], {})


PLOG.unlink(missing_ok=True)
code, got, rows = probe(dict(id=1, method="server/discover", params={"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28", "x": "SECRET-04"}}),
                        START, READY, TOOLS, dict(id=4, method="SECRET-04", params=dict(protocolVersion="SECRET-04")), "broken SECRET-04")
assert code == 0 and [x["id"] for x in got] == [1, "SECRET-04-id", 3, 4]
assert got[0]["error"]["code"] == got[3]["error"]["code"] == -32601
assert got[1]["result"]["protocolVersion"] == "2025-11-25" and got[2]["result"] == {"tools": []}
assert len({r.pop("run") for r in rows}) == 1
timed = rows.pop(next(i for i, r in enumerate(rows) if "listed" in r))
assert timed.keys() == {"listed"} and type(timed["listed"]) is int and timed["listed"] > 0, timed
assert rows == [dict(env=dict(HOME=False, PATH=True, HTTP_PROXY=False, HTTPS_PROXY=True, ALL_PROXY=False, NO_PROXY=False)),
                dict(method="server/discover", version="2026-07-28", valid=True), dict(method="initialize", version="2025-11-25", valid=True),
                dict(method="ping", version=None, valid=True), dict(answered="2025-11-25"), dict(method="notifications/initialized", version=None, valid=True),
                dict(method="tools/list", version=None, valid=True), dict(method="other", version="other", valid=True)], rows
assert report("--mark").stdout == "9\n"
p = report("--report", "0")
assert p.returncode == 0 and p.stdout.endswith(f"tools-list-ms {timed['listed']}\n") and re.fullmatch(ACCEPTED, p.stdout), p.stdout + p.stderr
for bad in (["--report", "9"], ["--report", "1"], ["--report", "10"], ["--report", ""], ["--report", "x"], ["--report"], ["--mark", "1"], ["x"]):
    p = report(*bad)
    assert p.returncode == 2 and p.stdout == "", bad


def reached(expected, why, *sent, answered=None, **kw):
    """その起動だけの判定と、答えた記録の有無を照らす。"""
    at = report("--mark").stdout.strip()
    _, got, rows = probe(*sent, **kw)
    p = report("--report", at)
    assert p.returncode == (0 if expected else 2) and re.fullmatch(ACCEPTED if expected else "", p.stdout), (why, rows, p.stdout)
    if answered is not None:
        assert any("answered" in r for r in rows) == answered, (why, rows)
        assert any("protocolVersion" in x.get("result", {}) for x in got) == answered, (why, got)


def without(x, key):
    return {k: v for k, v in x.items() if k != key}


for i in (0, -1, 7, "a", ""):
    reached(True, f"正しい id {i!r}", dict(START, id=i), READY, TOOLS, answered=True)
reached(True, "間の ping と通知", START, dict(id=9, method="ping"), READY, dict(method="notifications/cancelled"), dict(id=10, method="ping"), TOOLS)
reached(True, "正しくない initialize の後のやり直し", without(START, "id"), START, READY, TOOLS, answered=True)
wrong = {
    "id が無い": without(START, "id"), "jsonrpc が違う": dict(START, jsonrpc="1.0"), "jsonrpc が無い": json.dumps(START), "配列": json.dumps([dict(START, jsonrpc="2.0")]),
    "params が無い": without(START, "params"), "params が配列": dict(START, params=[]),
    **{f"id {i!r}": dict(START, id=i) for i in (None, True, 1.5, [], {})},
    **{f"版 {v!r}": dict(START, params=dict(PARAMS, protocolVersion=v)) for v in (None, "", 1, "SECRET-04", ["2025-11-25"])},
    **{f"{k} が無い": dict(START, params=without(PARAMS, k)) for k in PARAMS},
    "capabilities が配列": dict(START, params=dict(PARAMS, capabilities=[])), "clientInfo に版が無い": dict(START, params=dict(PARAMS, clientInfo=dict(name="x"))),
}
for why, first in wrong.items():
    reached(False, why, first, READY, TOOLS, answered=False)
for why, sent in {
    "通知に id": (START, dict(READY, id=2), TOOLS), "通知に null の id": (START, dict(READY, id=None), TOOLS), "通知の jsonrpc": (START, dict(READY, jsonrpc="1"), TOOLS),
    "通知の params": (START, dict(READY, params=[]), TOOLS), "一覧に id が無い": (START, READY, without(TOOLS, "id")), "一覧の id が null": (START, READY, dict(TOOLS, id=None)),
    "一覧の id が使い済み": (START, READY, dict(TOOLS, id=START["id"])), "一覧の params": (START, READY, dict(TOOLS, params=1)),
    "通知が先": (READY, START, TOOLS), "一覧が先": (TOOLS, START, READY), "一覧が通知より先": (START, TOOLS, READY), "通知が無い": (START, TOOLS), "一覧が無い": (START, READY),
}.items():
    reached(False, why, *sent, answered=True)
# 応答を読む前に送った通知と一覧は、根拠にしない。応答の後に見えても、後から正しく送り直しても同じ
PAD = dict(START, params=dict(PARAMS, padding="x" * 300_000))  # パイプに入り切らず、何回にも分かれて届く
for why, sent in {
    "一括": (START, READY, TOOLS), "長い initialize と一括": (PAD, READY, TOOLS), "一括の後に送り直し": (START, READY, TOOLS, READY, dict(TOOLS, id=4)),
    "initialize が 2 つ": (START, dict(START, id=0), READY, TOOLS), "正しくない要求の後の一括": (without(START, "params"), dict(START, id=0), READY, TOOLS),
}.items():
    reached(False, why, *sent, paced=False, answered=True)


class Talk:
    """probe.mjs と 1 行ずつ話す。full なら、始める前に応答の行き先を一杯にして、出力を止めておく。"""

    def __init__(self, full=False):
        self.at = report("--mark").stdout.strip()
        self.r, w = os.pipe()
        self.junk = 0
        if full:
            os.set_blocking(w, False)
            try:
                while True:
                    self.junk += os.write(w, b"x" * 4096)
            except BlockingIOError:
                pass
            os.set_blocking(w, True)
        self.p = subprocess.Popen([NODE, tool(d, "probe.mjs")], env={}, stdin=subprocess.PIPE, stdout=w)
        os.close(w)
        self.out = os.fdopen(self.r, "rb")

    def say(self, *sent):
        self.p.stdin.write(lines(*sent).encode())
        self.p.stdin.flush()

    def rows(self, method, n=1):
        """method の行が n 件残るまで待つ。"""
        for _ in range(200):
            now = [json.loads(x) for x in PLOG.read_text().splitlines()[int(self.at):]]
            if sum(r.get("method") == method for r in now) >= n:
                return now
            time.sleep(0.05)
        raise AssertionError((method, now))

    def end(self, expected, why, code=0):
        self.p.stdin.close()
        if not self.out.closed:
            self.out.read()
            self.out.close()
        assert self.p.wait(30) == code, why
        p = report("--report", self.at)
        assert p.returncode == (0 if expected else 2) and re.fullmatch(ACCEPTED if expected else "", p.stdout), (why, p.stdout)
        return p.stdout


# 出力が止まっている間に送った通知と一覧。届いた時点で残り、応答を書き終えた後の扱いにならない
for early in ((READY, TOOLS), (READY,), (TOOLS,)):
    t = Talk(full=True)
    t.say(START)
    t.rows("initialize")
    t.say(*early)
    assert not any("answered" in r for r in t.rows(early[-1]["method"])), "出力が止まっている間に、答えたと残した"
    t.out.read(t.junk)
    assert json.loads(t.out.readline())["result"]["protocolVersion"] == "2025-11-25"
    t.say(READY, dict(TOOLS, id=4))
    t.end(False, early)
# 少し遅れて届いても、応答を出す前なら同じ
for _ in range(20):
    t = Talk()
    t.say(dict(id=0, method="ping"))
    t.out.readline()  # もう動いている
    begun = time.monotonic()
    t.say(START)
    time.sleep(0.01)
    t.say(READY)
    if time.monotonic() - begun < 0.03:  # 重い機械で、答える前の 50 ミリ秒に間に合わなかった回は数えない
        t.say(TOOLS)
        t.end(False, "応答の前に続けて")
        break
    t.p.kill()
    t.p.wait()
    t.p.stdin.close()
    t.out.close()
else:
    raise SystemExit("応答の前に続けて送れない")
# 対照: 出力が止まっていても、応答を読んでから送れば根拠になる
t = Talk(full=True)
t.say(START)
t.rows("initialize")
t.out.read(t.junk)
assert json.loads(t.out.readline())["result"]["protocolVersion"] == "2025-11-25"
t.say(READY)
time.sleep(0.6)  # ホストが待たせた時間も、起動から一覧までの区間に入る
t.say(TOOLS)
assert json.loads(t.out.readline())["result"] == {"tools": []}
time.sleep(0.6)  # 一覧の応答の後の時間は入らない
n = int(t.end(True, "読んでから").split()[-1])
assert n >= 600, n
again = Talk()
begun = time.monotonic()
again.say(START)
again.out.readline()
again.say(READY, TOOLS)
again.out.readline()
spent = (time.monotonic() - begun) * 1000
time.sleep(1.5)
again.say(dict(TOOLS, id=4))  # 2 回目の一覧の時間に置き換えない
again.out.readline()
n = int(again.end(True, "最初の一覧の時間").split()[-1])
assert n < spent + 1400, (n, spent)
# 一覧の応答を書けなければ、時間は測定不能
t = Talk()
t.say(START)
t.out.readline()
t.out.close()
t.say(READY, TOOLS)
assert t.p.wait(30) == 1
t.p.stdin.close()
p = report("--report", t.at)
assert p.returncode == 0 and p.stdout.endswith("\ntools-list-ms unknown\n"), p.stdout
# 別々の起動の分を合わせない
at = report("--mark").stdout.strip()
probe(START)
probe(READY, TOOLS)
probe(START, READY)
probe(TOOLS)
assert report("--report", at).returncode == 2
at = report("--mark").stdout.strip()  # 同時に動いている 2 つの起動も混ぜない
pair = [subprocess.Popen([NODE, tool(d, "probe.mjs")], env={}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) for _ in range(2)]
for p in pair:
    p.stdin.write(json.dumps(dict(jsonrpc="2.0", id=0, method="ping")) + "\n")
    p.stdin.flush()
    assert json.loads(p.stdout.readline())["result"] == {}  # どちらも起動の行を書き終えた
for p, sent in zip(pair, ((START,), (READY, TOOLS))):
    p.communicate("".join(json.dumps(dict(x, jsonrpc="2.0")) + "\n" for x in sent), timeout=30)
assert report("--report", at).returncode == 2
# 応答を書けなければ、答えたと残さない
if os.path.exists("/dev/full"):
    with open("/dev/full", "w") as full:
        reached(False, "書けない出力", START, READY, TOOLS, answered=False, paced=False, stdout=full)
r, w = os.pipe()
os.close(r)
reached(False, "閉じた出力", START, READY, TOOLS, answered=False, paced=False, stdout=w)
os.close(w)
good = PLOG.read_text()
for bad in ("broken\n", "null\n", '{"run":', "\n"):  # 途中で切れた最後の行も見逃さない
    PLOG.write_text(good + bad)
    assert report("--report", "0").returncode == 2 and report("--mark").returncode == 2, bad
b_count(1, "全体")
B.close()
print("Phase 4 の実機の道具 PASS")
P04
# --- Phase 4 の実機試験の道具（ここまで） ---
if [ "${1:-}" = --strict ]; then export STRICT=true; fi
(
    cd "$ROOT/packages"
    node_modules/.bin/esbuild test/turn-drain.test.ts --bundle --platform=node --format=esm \
        --outdir=dist-test --loader:.md=text --out-extension:.js=.mjs --log-level=warning
    node --test --test-concurrency=1 --test-name-pattern='rollback-dist' dist-test/turn-drain.test.mjs
)
# 配布済みでも旧 Hook が注入する本文と HTTP は index・summary とも従来どおり。
python3 "$ROOT/tests/replay/run_replay.py" --check --runtime-present --legacy --scenario isac-status-direct
python3 "$ROOT/tests/runtime_route.py"
cp -R "$ROOT/packages/dist/runtime" runtime
cmp runtime/sensitive-patterns.json "$ROOT/.claude/hooks/sensitive-patterns.json"
if grep -E 'SYNTH-SECRET|ISAC_HOOK_TEST_CONFIG|fixtures/' runtime/* "$ROOT/packages/dist/check.mjs" >/dev/null; then
    echo "配布物に試験用の値が混入" >&2
    exit 1
else
    # 不一致（1）だけが成功。ファイル欠落などの読み取りエラーは失敗。
    [ "$?" = 1 ] || exit 1
fi
# 通信を試みた場合は、呼び出し側が失敗を握りつぶしても検出する。
cat > "$work/offline.cjs" <<'JS'
require("node:net").Socket.prototype.connect = global.fetch = () => process.exit(99);
JS
silent() {
    node "$@" >"$work/out" 2>"$work/err"
    [ ! -s "$work/out" ] && [ ! -s "$work/err" ] || exit 1
}
silent --require "$work/offline.cjs" runtime/hook.mjs --self-test
status=0
node --no-experimental-sqlite runtime/hook.mjs --self-test || status=$?
[ "$status" = 1 ]
[ -z "$(find "$ISAC_GLOBAL_DIR" -mindepth 1 -print)" ]
printf ' ' >> runtime/turn.mjs
status=0
node runtime/hook.mjs --self-test || status=$?
[ "$status" = 1 ]
# 本体を読み込めないときも通常の Hook は会話を止めない。
echo 'throw new Error("broken")' > runtime/hook-body.mjs
silent runtime/hook.mjs SessionStart
status=0
node runtime/hook.mjs --self-test || status=$?
[ "$status" = 1 ]
# 版を確かめる前に本体を読むと、終了値が 0 でも出力で分かる。
echo 'console.log("loaded")' > runtime/hook-body.mjs
echo 'Object.defineProperty(process.versions, "node", {value:"23.99.0"})' > "$work/old.cjs"
silent --require "$work/old.cjs" runtime/hook.mjs --self-test

# ソースも複写し、配布元だけを A から B に変える。
src="$HOME/source"
mkdir -p "$src/packages" "$src/memory-service/src" "$src/docs/superpowers/specs"
cp -R "$ROOT/bin" "$ROOT/.claude" "$ROOT/templates" "$src/"
cp -R "$ROOT/memory-service/src/core" "$src/memory-service/src/"
cp -R "$ROOT/docs/superpowers/specs/2026-12-14-agent-runtime" "$src/docs/superpowers/specs/"
cp -R "$ROOT/packages/"{client,runtime,cli,init,adapters,mcp-server,scripts,dist,*.json} "$src/packages/"
dist="$src/packages/dist/runtime"
unset fault old_link interrupt signal
export real_node="$(command -v node)" real_path="$PATH" work
mkdir "$work/tools" "$work/no-node"
for tool in bash sleep cmp dirname readlink mkdir rmdir cp rm chmod ls ln mv sed grep cat jq basename mktemp uname tr head cut awk date sort find; do
    ln -s "$(command -v "$tool")" "$work/no-node/$tool"
done
# 状態表示は配布先の配置で決める。古いソースには入力を一切渡さない。
(
    dir="$work/status"
    mkdir -p "$dir/bin" "$dir/source/bin" "$dir/tools" "$dir/source/.git"
    cd "$dir"
    cp "$ROOT/bin/isac-dispatch" bin/isac
    printf '%s\n' "$dir/source" > .source_dir
    printf '#!/bin/bash\ntouch called\n' > source/bin/isac
    chmod +x source/bin/isac
    code=0
    ISAC_GLOBAL_DIR="$dir" bin/isac status <<< '{}' || code=$?
    [ "$code" = 2 ] && [ ! -e called ] || exit 1
    printf '#!/bin/bash\necho private-path >&2\nexit 2\n' > tools/grep
    chmod +x tools/grep
    code=0
    PATH="$dir/tools:$PATH" bin/isac status <<< '{}' 2>err || code=$?
    [ "$code" = 2 ] && [ ! -s err ] && [ ! -e called ] || exit 1
    rm tools/grep
    cp "$ROOT/bin/isac" source/bin/isac
    export PATH="$dir/tools:$PATH"
    mkdir -p state/runtime
    echo 'on initial' > state/runtime/v1-control
    cat > tools/git <<'SH'
#!/bin/bash
if env | grep -q synthetic-F9 || [[ "$*" = *synthetic-F9* ]]; then touch leaked; fi
if [ -f flip_git ]; then
    echo off > state/runtime/v1-control
    echo 'on aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' > state/runtime/v1-control
fi
echo test
SH
    cat > tools/curl <<'SH'
#!/bin/bash
if env | grep -q synthetic-F9 || [[ "$*" = *synthetic-F9* ]]; then touch leaked; fi
if [ -r /proc/$$/cmdline ] && grep -aq synthetic-F9 /proc/{$$,$PPID}/{cmdline,environ}; then touch leaked; fi
if [ -f flip_git ]; then touch attempted; exit 9; fi
echo "${!#}" >> calls
if [ -f stop_after_health ]; then echo off > state/runtime/v1-control; fi
[[ "$*" = *"--config -"* ]] && grep -q "X-API-Key: synthetic-F9" || exit 9
if [ -f failure ]; then read -r failure http < failure; fi
if [[ "${!#}" = *"$failure" ]] && [ -n "$failure" ]; then
    printf '{}\n%s' "$http"
else
    printf '{"memories":[]}\n200'
fi
SH
    chmod +x tools/*
    printf 'project_id: wrong\n' > .isac.yaml
    printf 'memory_api_key: wrong\nmemory_service_url: http://127.0.0.1:2\n' > config.yaml
    request='{"v":1,"url":"http://127.0.0.1:3","project_id":"right","auth":"key","api_key":"synthetic-F9","remaining_ms":3500}'
    for bad in '{' "${request/1,/2,}" "${request/\"synthetic-F9\"/null}" "${request/3500/0}" "${request/3500/0.5}" "${request/key\"/anonymous\"}" "${request/http:/file:}" "${request/right/..}"; do
        code=0
        bin/isac status <<< "$bad" >out 2>err || code=$?
        [ "$code" = 1 ] && [ ! -e calls ] && [ ! -s out ] || exit 1
    done
    bin/isac status <<< "$request" >out 2>err
    grep -q right out
    grep -Fxq 'http://127.0.0.1:3/stats/right' calls
    [ "$(wc -l < calls)" -eq 3 ]
    [ ! -e leaked ]
    if grep -q 'synthetic-F9' out err; then exit 1; fi
    for spec in 'health 401 1 3' 'stats/right 403 2 3' 'decision 500 3 1'; do
        read -r failure http n expected <<< "$spec"
        : > calls
        code=0
        echo "$failure $http" > failure
        bin/isac status <<< "$request" >out || code=$?
        [ "$code" = "$expected" ] && [ "$(wc -l < calls)" -eq "$n" ] || exit 1
    done
    pinned_request=${request/3500/3500,\"generation\":\"initial\"}
    echo 'on bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' > state/runtime/v1-control
    : > calls
    code=0
    bin/isac status <<< "$pinned_request" >out || code=$?
    [ "$code" = 1 ] && [ ! -s calls ] && [ ! -s out ] || exit 1
    echo 'on initial' > state/runtime/v1-control
    touch flip_git
    code=0
    bin/isac status <<< "$pinned_request" >out || code=$?
    [ "$code" = 1 ] && [ ! -e attempted ] && [ ! -s out ] || exit 1
    rm flip_git
    echo 'on initial' > state/runtime/v1-control
    touch stop_after_health
    for http in 200 401 403; do
        echo 'on initial' > state/runtime/v1-control
        echo "health $http" > failure
        : > calls
        code=0
        bin/isac status <<< "$pinned_request" >out || code=$?
        [ "$code" = 1 ] && [ "$(wc -l < calls)" -eq 1 ] && [ ! -s out ] || exit 1
    done
    echo 'on initial' > state/runtime/v1-control
    rmdir source/.git
    # 時間切れの子を残さず、次の要求へ進まない。
    printf '#!/bin/bash\necho start >> slow\nexec sleep 10\n' > tools/curl
    python3 - <<'PY'
import json, subprocess
req = dict(v=1, url="http://127.0.0.1:3", project_id="right", auth="anonymous", api_key=None, remaining_ms=800)
p = subprocess.run(["bin/isac", "status"], input=json.dumps(req), text=True, capture_output=True, timeout=2)
assert p.returncode == 1 and not p.stdout and open("slow").read() == "start\n"
PY
    python=$(command -v python3)
    ln -s "$(command -v wc)" "$work/no-node/wc"
    export PATH="$work/no-node"
    bin/isac status </dev/null >plain
    echo '' | bin/isac status >empty
    cmp plain empty
    grep -q 'ISAC Status' plain
    if grep -q 'Runtime v1' plain; then exit 1; fi
    ln -s "$dir" "$work/legacy-link"
    ISAC_GLOBAL_DIR="$work/legacy-link" bin/isac status </dev/null >linked
    if grep -q 'Runtime v1' linked; then exit 1; fi
    "$python" - <<'PY'
import pty, subprocess
master, slave = pty.openpty()
assert subprocess.check_output(["bin/isac", "status"], stdin=slave, timeout=5) == open("plain","rb").read()
PY
    echo off > state/runtime/v1-control
    mkdir -p state/runtime/pending/v1 logs runtime
    printf '%064d\n' 1 > runtime/current
    for i in 1 2; do
        printf 'version=%064d\nupdated=1\nunsent=1\nopen=2\n' 1 > "state/runtime/pending/v1/$(printf '%064d' "$i")"
    done
    printf '{"reason":"expired","count":9}\n{"reason":"expired","count":3}\n' > logs/runtime-usage.log
    bin/isac status </dev/null >out
    printf '\n' | bin/isac status >empty
    cmp out empty
    "$python" - <<'PYTHON'
import pty, subprocess
master, slave = pty.openpty()
assert subprocess.check_output(["bin/isac", "status"], stdin=slave, timeout=5) == open("out","rb").read()
PYTHON
    for expected in 'Runtime v1' '000000000000' '非常停止: 有効' '共通スクリプト: 欠落' '未送信: 2' '保留: 4' '直近の破棄: 3'; do
        grep -Fq "$expected" out
    done
    printf '%s\n' '{' '[]' '"text"' '{"reason":"expired","count":-1}' '{"reason":"expired","count":1.5}' >> logs/runtime-usage.log
    mkdir hooks
    route_script=hooks/_runtime_route.sh
    : > "$route_script"
    bin/isac status </dev/null >out
    grep -Fxq '  共通スクリプト: あり' out
    grep -Fxq '  直近の破棄: 3' out
    mv runtime/current runtime/version
    ln -s version runtime/current
    mv "$route_script" hooks/common
    ln -s common "$route_script"
    bin/isac status </dev/null >out
    grep -Fxq '  版: 不明' out
    grep -Fxq '  共通スクリプト: 欠落' out
    rm runtime/current
    printf '%064d\n\n' 1 > runtime/current
    bin/isac status </dev/null | grep -Fx '  版: 不明' >/dev/null
    echo 'on initial' > state/runtime/v1-control
    bin/isac status </dev/null | grep '非常停止: 無効' >/dev/null
    ln -s "$dir" "$work/status-link"
    ISAC_GLOBAL_DIR="$work/status-link/" source/bin/isac status </dev/null >out
    grep -Fxq '  非常停止: 有効' out
    for parent in state state/runtime state/runtime/pending state/runtime/pending/v1 logs; do
        mv "$parent" saved
        ln -s "$dir/saved" "$parent"
        bin/isac status </dev/null >out
        case "$parent" in
            logs) grep -Fxq '  直近の破棄: 0' out ;;
            *)
                grep -Fxq '  未送信: 0' out
                grep -Fxq '  保留: 0' out
                case "$parent" in state|state/runtime) grep -Fxq '  非常停止: 有効' out ;; esac ;;
        esac
        rm "$parent"
        mv saved "$parent"
    done
    echo >> state/runtime/v1-control
    bin/isac status </dev/null | grep '非常停止: 有効' >/dev/null
)
for tool in curl claude git npm; do
    printf '#!/bin/bash\nexit 1\n' > "$work/tools/$tool"
done
cat > "$work/tools/node" <<'EOF'
#!/bin/bash
echo "$1" >> "$work/node.log"
if [ "$1" = --version ] && [ -n "${old_link:-}" ]; then
    ln -sfn "$old_link" "$ISAC_LOCAL_BIN_DIR/isac" || exit 1
fi
if [ "$1" = --version ]; then echo "v${major:-24}.0.0"; exit 0; fi
if [ "${2:-}" = --self-test ]; then
    case "${fault:-}" in
        self) touch "$work/hit"; exit 1 ;;
        stop) echo off > "$ISAC_GLOBAL_DIR/state/runtime/v1-control" ;;
    esac
fi
exec "$real_node" "$@"
EOF
cat > "$work/tools/inject" <<'EOF'
#!/bin/bash
tool=${0##*/}
dest=${!#}
g=$ISAC_GLOBAL_DIR
case "$tool:$dest" in
    ln:"$g/.commands.lock/recover"*)
        step=recovery
        if [ "${fault:-}" = recover ]; then
            PATH=$real_path ln "$@" || exit 1
            touch "$work/hit"
            exit 1
        fi ;;
    ln:"$g/.commands.lock/pid") step=claim ;;
    mv:"$g/hooks/sensitive-patterns.json") step=json ;;
    mv:"$g/hooks/"*) step=hooks; echo "${dest##*/}" >> "$work/order" ;;
    cp:"$g/bin/.tmp."*) step=copy ;;
    mv:"$g/bin/isac") step=entry ;;
    ln:"$ISAC_LOCAL_BIN_DIR/"*/old) step=backup ;;
    ln:"$ISAC_LOCAL_BIN_DIR/"*) [ "${1:-}" = -s ] || step=legacy; step=${step:-link} ;;
    mv:"$ISAC_LOCAL_BIN_DIR/isac") step=switch ;;
    mv:"$g/runtime/current") step=current ;;
    mv:"$g/runtime/"*) step=version ;;
    *) step=other ;;
esac
# 実際の改名が済み、呼び出し元の Bash にまだ制御が戻っていない時点。
if [ "$step" = "${interrupt:-}" ] && [ ! -f "$work/hit" ]; then
    if [ "$step" != claim ]; then
        [ "$PPID" -gt 1 ] && [ "$PPID" = "$(cat "$g/runtime/.lock/pid")" ] || exit 1
    fi
    PATH=$real_path "$tool" "$@" || exit 1
    kill -s "$signal" "$PPID" || exit 1
    touch "$work/hit"
    exit
fi
if [ "$dest" = "$ISAC_LOCAL_BIN_DIR/isac" ] && [ "$step" = legacy ] && [ "${fault:-}" = race ]; then
    touch "$work/hit"
    fault= major=24 "$cli" update > "$work/nested" 2>&1 || exit 1
fi
if [ "$step" = "${fault:-}" ] && [ ! -f "$work/hit" ]; then
    touch "$work/hit"
    exit 1
fi
PATH=$real_path exec "$tool" "$@"
EOF
chmod +x "$work/tools/"*
for tool in cp mv ln; do ln -s inject "$work/tools/$tool"; done
export PATH="$work/tools:$PATH"
g=$ISAC_GLOBAL_DIR
r=$g/runtime
c=$g/state/runtime/v1-control
entry=$g/bin/isac
link=$ISAC_LOCAL_BIN_DIR/isac
export cli=$src/bin/isac
trap 'echo "runtime dist failed at $LINENO (${fault:-normal})" >&2; tail "$work/log" >&2' ERR
run() {
    "$cli" "$@" > "$work/log" 2>&1
}
fresh() {
    rm -rf "$g" "$ISAC_LOCAL_BIN_DIR" "$work/hit"
    mkdir -p "$g/hooks" "$g/skills" "$g/state/runtime" "$ISAC_LOCAL_BIN_DIR"
}
clean() {
    local path
    for path in "$r" "$g/bin" "$ISAC_LOCAL_BIN_DIR"; do
        [ -d "$path" ] || continue
        [ -z "$(find "$path" -name '.tmp.*' -o -name '.old.*' -o -name .lock)" ] || return 1
    done
    [ ! -e "$g/.commands.lock" ]
}
published() {
    [ "$(cat "$r/current")" = "$1" ]
    diff -r "$dist" "$r/$1"
    cmp "$entry" "$src/bin/isac-dispatch"
    [ "$(readlink "$link")" = "$entry" ]
    clean
}
hash_manifest() {
    "$real_node" -e 'console.log(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$dist/manifest.json"
}
(
    fresh
    # 配布先自身がリンクなら、mkdir・鍵の一時ファイル作成の前に断る。
    mkdir "$work/outside-root" "$work/write-guard"
    ln -s "$work/outside-root" "$work/root-link"
    printf '%s\n' '#!/bin/bash' 'touch "$work/write-attempt"; exit 99' > "$work/write-guard/mktemp"
    chmod +x "$work/write-guard/mktemp"
    ln -s mktemp "$work/write-guard/mkdir"
    for action in install update; do
        for suffix in "" / //./.// /.; do
            if ISAC_GLOBAL_DIR="$work/root-link$suffix" PATH="$work/write-guard:$PATH" run "$action"; then exit 1; fi
            [ ! -e "$work/write-attempt" ]
        done
    done
    [ -z "$(ls -A "$work/outside-root")" ]
    ln -s "$HOME" "$work/parent-link"
    ISAC_GLOBAL_DIR="$work/parent-link/normal/./" run install
    [ -f "$HOME/normal/runtime/current" ]
    fresh
    # 鍵の確認時に親リンクの向きが変わっても別の配布先は消さない。
    (
        source "$cli" help >/dev/null
        for parent in one two; do
            root="$work/$parent/global"
            mkdir -p "$root/state/runtime" "$root/runtime/$(printf '%064d' 1)"
            echo 'on initial' > "$root/state/runtime/v1-control"
            printf '%064d\n' 2 > "$root/runtime/current"
        done
        ln -s "$work/one" "$work/cleanup-parent"
        ISAC_GLOBAL_DIR="$work/cleanup-parent/global"
        runtime="$ISAC_GLOBAL_DIR/runtime"
        state="$ISAC_GLOBAL_DIR/state/runtime"
        lock="$runtime/.lock"
        rm() { touch "$work/delete-attempt"; }
        isac_runtime_owned() {
            /bin/rm "$work/cleanup-parent"
            ln -s "$work/two" "$work/cleanup-parent"
        }
        isac_runtime_cleanup
        [ "$work/two" = "$(readlink "$work/cleanup-parent")" ]
        [ ! -e "$work/delete-attempt" ]
        # 最後の確認を通った後も、削除先は最初に開いたディレクトリの中。
        isac_runtime_owned() { return 0; }
        rm() {
            /bin/rm "$work/cleanup-parent"
            ln -s "$work/one" "$work/cleanup-parent"
            [ "${!#}" -ef "$work/two/global/runtime/$(printf '%064d' 1)" ] && touch "$work/anchored"
        }
        isac_runtime_cleanup
        [ -e "$work/anchored" ]
    )
    # 保護対象は削除要求だけを記録し、実行しない。
    mkdir "$work/guard"
    cat > "$work/guard/rm" <<'GUARD'
#!/bin/bash
for path in "$@"; do
    if [ "${path%/*}" = . ] && [ . -ef "$ISAC_GLOBAL_DIR/runtime" ]; then
        path="$ISAC_GLOBAL_DIR/runtime/${path##*/}"
    fi
    if [ "${path%/*}" = "$ISAC_GLOBAL_DIR/runtime" ]; then
        case "${path##*/}" in .tmp.*|.lock.tmp.*) continue;; esac
        if [ "$path" != "$permitted" ]; then echo "$path" >> "$work/blocked"; exit 1; fi
    fi
done
exec /bin/rm "$@"
GUARD
    chmod +x "$work/guard/rm"
    export PATH="$work/guard:$PATH" permitted=
    run install
    state="$g/state/runtime"
    mkdir -p "$state/routes" "$state/jobs" "$state/pending/v1"
    current=$(cat "$r/current")
    recent=$(printf '%064d' 1)
    pending=$(printf '%064d' 2)
    busy=$(printf '%064d' 3)
    unused=$(printf '%064d' 4)
    outside="$work/外 'の' 置き場"
    mkdir "$outside" "$r/other" "$r/$recent" "$r/$pending" "$r/$busy" "$r/$unused"
    echo sentinel > "$outside/file"
    ln -s "$outside" "$r/$(printf '%064d' 5)"
    for v in "$recent" "$unused"; do
        printf 'format=1\nroute=v1\norigin=%s\nversion=%s\ngeneration=initial\n' "$v" "$v" > "$state/routes/$v"
    done
    touch -t 200101010101 "$state/routes/$unused"
    printf 'version=%s\nupdated=1\nunsent=1\nopen=0\n' "$pending" > "$state/pending/v1/$pending"
    echo "$busy" > "$state/jobs/$$"
    echo "$unused" > "$state/jobs/99999999"
    cp -Rp "$state" "$work/saved"
    for action in install update; do
        PATH="$work/no-node" run "$action"
        diff -r "$work/saved" "$state"
    done
    echo broken > "$state/jobs/99999999"
    run update
    [ ! -e "$work/blocked" ]
    echo "$unused" > "$state/jobs/99999999"
    sed 's/^format=1$/format=2/' "$state/routes/$recent" > "$state/routes/$busy"
    run update
    [ ! -e "$work/blocked" ]
    echo broken > "$state/routes/$busy"
    run update
    [ ! -e "$work/blocked" ]
    rm "$state/routes/$busy"
    ln -s "$outside/file" "$state/routes/$busy"
    run update
    [ ! -e "$work/blocked" ]
    rm "$state/routes/$busy"
    echo broken > "$state/pending/v1/$busy"
    run update
    [ ! -e "$work/blocked" ]
    rm "$state/pending/v1/$busy"
    # 全記録を調べている間に非常停止。直前の制御確認が必要。
    cat > "$work/guard/stat" <<'STOP'
#!/bin/bash
echo off > "$ISAC_GLOBAL_DIR/state/runtime/v1-control"
exec /usr/bin/stat "$@"
STOP
    chmod +x "$work/guard/stat"
    run update
    [ "$(cat "$c")" = off ]
    [ ! -e "$work/blocked" ]
    rm "$work/guard/stat"
    echo 'on initial' > "$c"
    if [ "$(id -u)" != 0 ]; then
        chmod 000 "$state/routes/$recent"
        run update
        chmod 600 "$state/routes/$recent"
        [ ! -e "$work/blocked" ]
    fi
    # 経路の最終利用から 30 日ちょうどと 1 秒超を固定時計で区別する。
    cat > "$work/guard/stat" <<'STAT'
#!/bin/bash
case "${!#}" in
    */routes/*1) echo 1000000000 ;;
    */routes/*4) echo 999999999 ;;
    *) exec /usr/bin/stat "$@" ;;
esac
STAT
    cat > "$work/guard/date" <<'DATE'
#!/bin/bash
if [ "$1" = +%s ]; then echo 1002592000; else exec /bin/date "$@"; fi
DATE
    chmod +x "$work/guard/stat" "$work/guard/date"
    export permitted="$r/$unused"
    run install
    [ ! -e "$work/blocked" ]
    [ ! -e "$r/$unused" ]
    diff -r "$work/saved" "$state"
    for v in "$current" "$recent" "$pending" "$busy" other; do [ -d "$r/$v" ]; done
    [ "$(cat "$outside/file")" = sentinel ]
    [ -L "$r/$(printf '%064d' 5)" ]
    # 消えた版の会話を再開しても legacy に戻さない。
    source "$g/hooks/_runtime_route.sh"
    export CLAUDE_PROJECT_DIR="$HOME" ISAC_ENTRY_ROUTE_FORMAT=1 ISAC_RUNTIME=legacy
    idx=$(printf 'claude-code\nresume' | isac_route_hash)
    origin=$(printf '%s' "$HOME" | isac_route_hash)
    sed "s/^origin=.*/origin=$origin/" "$state/routes/$unused" > "$state/routes/$idx"
    isac_route_dispatch SessionStart '{"session_id":"resume","source":"resume"}'
    grep -qx 'route=v1' "$state/routes/$idx"
)
# 新しい共通関数だけを表示件数から外す。ほかの共通関数も従来どおり数える。
fresh
touch "$g/hooks/_runtime_route.sh"
run status < /dev/null
grep -qx '  Hooks: 0' "$work/log"
touch "$g/hooks/_log.sh" "$g/hooks/extra.sh"
run status < /dev/null
grep -qx '  Hooks: 2' "$work/log"

# 旧コマンドの配布失敗は install/update 自体の失敗。権限は呼び出し元に従う。
for action in install update; do
    fresh
    echo old > "$g/hooks/sensitive-patterns.json"
    if fault=json run "$action"; then exit 1; fi
    [ -f "$work/hit" ]
    [ "$(cat "$g/hooks/sensitive-patterns.json")" = old ]
    [ -z "$(find "$g/hooks" -name '.tmp.*')" ]
    fresh
    if fault=hooks run "$action"; then exit 1; fi
    [ -f "$work/hit" ] && [ ! -e "$r" ] && [ ! -e "$g/hooks/on-prompt.sh" ] || exit 1
    fresh
    if fault=legacy run "$action"; then exit 1; fi
    [ -f "$work/hit" ]
    fresh
    mkdir "$g/.source_dir"
    if run "$action"; then exit 1; fi
    fresh
    : > "$work/order"
    (umask 022; run "$action")
    [ "$(head -1 "$work/order")" = _runtime_route.sh ]
    grep -qx on-prompt.sh "$work/order"
    [ "$(python3 -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 511))' "$g/.source_dir")" = 0o644 ]
done
mkdir -p "$HOME/managed/.claude/hooks"
(
    cd "$HOME/managed"
    PATH="$real_path" git init -q
    cp "$ROOT/.claude/hooks/"*.sh .claude/hooks/
    PATH="$real_path" git add .claude/hooks
    run init managed --yes --force
    PATH="$real_path" git diff --exit-code -- .claude/hooks
)
a=$(hash_manifest)
# 所有者の点検中に別の配布が正常に解放する。実行時刻や sleep に依存させない。
cat > "$work/release" <<'EOF'
unset BASH_ENV
set -T
release_lock() {
    [ "${FUNCNAME[1]:-}" = isac_runtime_check_owners ] || return 0
    case "$point:$BASH_COMMAND" in
        start:*) ;;
        file:*'-f "$path"'*|read:*'read -r owner'*) [ "${path:-}" = "$held/pid" ] || return 0 ;;
        *) return 0 ;;
    esac
    trap - DEBUG
    rm "$held/pid" && rmdir "$held" && touch "$work/hit"
}
trap release_lock DEBUG
EOF
for point in start file read; do
    fresh
    held="$g/.commands.lock"
    mkdir "$held"
    echo $$ > "$held/pid"
    BASH_ENV="$work/release" point="$point" held="$held" "$cli" update > "$work/log" 2>"$work/err"
    [ -f "$work/hit" ]
    [ ! -s "$work/err" ] || { cat "$work/err" >&2; exit 1; }
    published "$a"
done
for invalid in link unreadable; do
    fresh
    mkdir "$held"
    if [ "$invalid" = link ]; then
        ln -s "$work/missing" "$held/pid"
    else
        echo $$ > "$held/pid"
        chmod 000 "$held/pid"
        if [ -r "$held/pid" ]; then continue; fi
    fi
    if run update; then exit 1; fi
    grep -q '配布の鍵' "$work/log"
done
fresh
mkdir "$g/.commands.lock"
echo malformed > "$g/.commands.lock/pid"
if run update; then exit 1; fi
grep -q '配布の鍵' "$work/log"
[ "$(cat "$g/.commands.lock/pid")" = malformed ]
fresh
mkdir "$g/.commands.lock"
run update
[ -f "$g/hooks/sensitive-patterns.json" ]
clean
fresh
if interrupt=claim signal=TERM run update; then exit 1; fi
[ -f "$work/hit" ]
grep -q 配布 "$work/log"
clean
fresh
: > "$work/node.log"
PATH="$work/no-node" run install
[ -f "$g/hooks/on-prompt.sh" ]
PATH="$work/no-node" run update
[ ! -e "$r" ] && [ "$(readlink "$link")" = "$cli" ] || exit 1
major=23 run update
[ ! -e "$r" ]
[ "$(cat "$work/node.log")" = --version ]
mkdir "$HOME/project"
cd "$HOME/project"
run init sample --agent codex --dry-run
: > "$work/node.log"
run init sample --yes
[ ! -s "$work/node.log" ]
[ ! -e "$r" ]
cd "$HOME"

# 旧 Node の更新がリンクを決めた直後に別の更新を最後まで走らせる。
fresh
fault=race major=23 run update
[ -f "$work/hit" ]
if [ -f "$r/current" ]; then published "$a"; else
    [ "$(readlink "$link")" = "$cli" ]
    clean
    run update
    published "$a"
fi

# 退避前に相対リンクを置く。リンク切れでも文字列はそのまま戻す。
for old_link in ../../target ../../missing; do
    fresh
    echo protected > "$HOME/target"
    old_link="$old_link" fault=current run update
    [ -f "$work/hit" ]
    [ "$(readlink "$link")" = "$old_link" ]
    [ "$(cat "$HOME/target")" = protected ]
    [ ! -e "$HOME/missing" ]
    clean
done
unset old_link

# リダイレクトが作った空ファイルを残して printf だけ失敗させる。
fresh
cat > "$work/env" <<'EOF'
printf() {
    local candidate
    for candidate in "$ISAC_GLOBAL_DIR/runtime/".lock.tmp.*; do
        if [ /dev/fd/1 -ef "$candidate" ]; then
            touch "$work/hit"
            return 1
        fi
    done
    builtin printf "$@"
}
EOF
BASH_ENV="$work/env" run update
[ -f "$work/hit" ]
clean
run update
published "$a"

# 親の環境が子に届けば、標準出力に目印が出て落ちる
echo 'echo 親の環境が届いた' > "$work/parent-env"
for source in absent directory self; do
    case $source in
        absent) rm "$g/.source_dir" ;;
        directory) mkdir -p "$work/bad/bin/isac"; echo "$work/bad" > "$g/.source_dir" ;;
        self) echo "$g" > "$g/.source_dir" ;;
    esac
    for command in status "mcp serve --stdio"; do
        status=0
        # 自分自身を呼び続けるなどで終わらないときは、時間切れ（124 か 137）で落とす
        BASH_ENV="$work/parent-env" timeout -k 2 10 env -i HOME="$HOME" ISAC_GLOBAL_DIR="$g" PATH=/usr/bin:/bin \
            "$link" $command < /dev/null > "$work/out" 2> "$work/err" || status=$?
        [ "$status" = 2 ]
        [ ! -s "$work/out" ]
        [ "$(wc -l < "$work/err")" -eq 1 ]
        grep -q 'bash bin/isac install' "$work/err"
    done
done

for signal in INT TERM HUP; do
    for interrupt in entry switch current; do
        fresh
        mkdir -p "$g/bin"
        echo previous > "$entry"
        signal="$signal" interrupt="$interrupt" run update
        [ -f "$work/hit" ]
        clean
        if [ "$interrupt" = current ]; then
            published "$a"
        else
            [ ! -e "$r/current" ]
            [ "$(cat "$entry")" = previous ]
            [ "$(readlink "$link")" = "$cli" ]
        fi
    done
done
unset signal interrupt

initial_faults="self version copy entry link switch current"
if [ "$(id -u)" != 0 ]; then
    initial_faults="$initial_faults control"
else
    echo 'SKIP root では control 作成失敗・readonly 配置失敗・state/runtime 検索不可を検査できません'
    [ "${STRICT:-false}" != true ]
fi
for fault in $initial_faults; do
    fresh
    if [ "$fault" = control ]; then chmod 500 "$g/state/runtime"; fi
    export fault
    run update
    chmod 700 "$g/state/runtime"
    clean
    [ -x "$g/hooks/on-prompt.sh" ]
    [ -f "$g/skills/isac-save-memory/SKILL.md" ]
    [ "$fault" = control ] || [ -f "$work/hit" ]
    [ ! -e "$r/current" ]
    [ ! -e "$entry" ]
    [ "$(readlink "$link")" = "$cli" ]
    case "$fault" in
        self|control) [ ! -e "$c" ]; [ ! -e "$r/$a" ] ;;
        *) [ "$(cat "$c")" = 'on initial' ]; touch -t 200101010101 "$c"; touch -r "$c" "$work/time" ;;
    esac
    fault= run update
    published "$a"
    [ "$(cat "$c")" = 'on initial' ]
    case "$fault" in self|control) ;; *) [ ! "$c" -nt "$work/time" ] ;; esac
done
unset fault
# 別の版だけが残った場合は、新しい版の配置でも初回に戻さない。
other=$(printf '%064d' 1)
for mark in "runtime/$other" "runtime/$a" runtime/current bin/isac state/runtime/{routes,refs,pending,jobs,v1,v1-control.old}; do
    for action in install update; do
        fresh
        mkdir -p "$r" "$g/bin"
        case "$mark" in runtime/current|bin/isac) touch "$g/$mark" ;; *) mkdir "$g/$mark" ;; esac
        # 既存版だけを残すケースも検査に通る版にする。
        if [ "$mark" = "runtime/$a" ]; then cp -R "$dist/." "$r/$a/"; fi
        run "$action"
        [ ! -e "$c" ]
        grep -q '停止.*README' "$work/log"
        published "$a"
        if [ "$mark" = "runtime/$a" ]; then
            : > "$work/node.log"
            for event in on-session-start on-prompt on-stop-memory-report; do
                ISAC_RUNTIME=v1 CLAUDE_PROJECT_DIR="$HOME" bash "$g/hooks/$event.sh" \
                    <<< '{"session_id":"absent","source":"startup","prompt":"test"}' > "$work/out" 2> "$work/err"
                [ ! -s "$work/out" ] && [ ! -s "$work/err" ] && [ ! -s "$work/node.log" ] || exit 1
            done
            [ ! -e "$g/state/runtime/routes" ]
        fi
    done
done
fresh
if [ "$(id -u)" != 0 ]; then
    chmod 000 "$g/state/runtime"
    run install
    chmod 700 "$g/state/runtime"
    [ ! -e "$c" ]
fi
fresh
fault=stop run install
[ "$(cat "$c")" = off ]
published "$a"
# 期限を過ぎた状態・目印と未参照の版も、停止中の配布では保全する。
(
    state="$g/state/runtime"
    mkdir -p "$state/pending/v1" "$state/v1/sessions"
    cp -R "$r/$a" "$work/unused"
    # 生成物が同じでも入力の異なる版を作る。
    "$real_node" -e '
        const fs = require("fs"), file = process.argv[1];
        const m = JSON.parse(fs.readFileSync(file));
        m.inputDigest = "0".repeat(64);
        fs.writeFileSync(file, JSON.stringify(m) + "\n");
    ' "$work/unused/manifest.json"
    other=$(dist="$work/unused" hash_manifest)
    cp -R "$work/unused" "$r/$other"
    "$real_node" "$r/$other/hook.mjs" --self-test
    printf 'version=%s\nupdated=1\nunsent=1\nopen=1\n' "$a" > "$state/pending/v1/$other"
    printf '{"turns":{"12345678":{"send":"queued"}}}\n' > "$state/v1/sessions/$other.json"
    touch -t 200101010101 "$r/$other" "$state/pending/v1/$other" "$state/v1/sessions/$other.json"
    cp -Rp "$state" "$work/preserved"
    for action in install update; do
        run "$action"
        diff -r "$work/preserved" "$state"
        diff -r "$work/unused" "$r/$other"
        [ ! -e "$g/logs/runtime-usage.log" ]
    done
    rm -r "$r/$other" "$state/pending" "$state/v1"
)
rm "$c"
ln -s "$work/absent" "$c"
run update
[ -L "$c" ]
[ ! -e "$work/absent" ]
rm "$c"
run update
[ ! -e "$c" ]
PATH="$work/no-node" run update
[ "$(readlink "$link")" = "$entry" ]
chmod 751 "$entry"
cp -R "$r/$a" "$work/A"
cp "$entry" "$work/old"
printf '\n# version B\n' >> "$src/bin/isac-dispatch"
printf '\n' >> "$dist/turn.mjs"
"$real_node" - "$dist" <<'JS'
const fs = require("fs"), dir = process.argv[2], path = dir + "/manifest.json";
const m = JSON.parse(fs.readFileSync(path));
m.files.find(f => f.path === "turn.mjs").sha256 =
  require("crypto").createHash("sha256").update(fs.readFileSync(dir + "/turn.mjs")).digest("hex");
fs.writeFileSync(path, JSON.stringify(m) + "\n");
JS
b=$(hash_manifest)
[ "$a" != "$b" ]
echo ' ' >> "$src/packages/package.json"
run update
grep -Fq 'cd packages && npm ci && npm run build' "$work/log"
[ "$(cat "$r/current")" = "$a" ]
cp "$ROOT/packages/package.json" "$src/packages/"
# セッション本体がない場合も、どの版が標準入力を処理したかを起動記録で区別する。
state="$g/state/runtime"
ref=$(printf 'a%.0s' {1..64})
index=$(printf 'b%.0s' {1..64})
record="$state/routes/$index"
reverse="$state/refs/$ref"
mkdir -p "$state/routes" "$state/refs"
echo "index=$index" > "$reverse"
printf 'format=1\nroute=v1\norigin=%s\nversion=%s\ngeneration=initial\nref=%s\n' "$index" "$a" "$ref" > "$record"
echo 'on initial' > "$c"
memory_error() {
    local code=$1 status=0
    shift
    : > "$work/node.log"
    NODE_OPTIONS="--require=$work/offline.cjs" "$@" > "$work/out" 2> "$work/err" <<< '{"v":1,"op":"none"}' || status=$?
    [ "$status" = 2 ]
    [ "$(wc -l < "$work/out")" -eq 1 ]
    [ "$(wc -l < "$work/err")" -eq 1 ]
    printf '%s\n' "$(cat "$work/err")" | cmp -s - "$work/err"
    grep -Exq "isac memory (-|none) $code [0-9]+ms" "$work/err"
    jq -es --arg code "$code" 'length == 1 and .[0].error.code == $code and .[0].ok == false' "$work/out" >/dev/null
}
pinned_a() {
    memory_error CONFIG "$@"
    grep -Fxq "$r/$a/turn.mjs" "$work/node.log"
    if grep -q '/cli.mjs' "$work/node.log"; then exit 1; fi
}
blocked() {
    memory_error "$1" "$link" memory --json "${@:2}"
    if grep -q '\.mjs' "$work/node.log"; then exit 1; fi
}
for first in "$ISAC_LOCAL_BIN_DIR:$src/bin" "$src/bin:$ISAC_LOCAL_BIN_DIR"; do
    PATH="$first:$PATH" pinned_a isac memory --session="$ref" --agent claude-code --json
    PATH="$first:$PATH" pinned_a isac memory --json --agent=claude-code --session="$ref"
    PATH="$first:$PATH" pinned_a isac memory --session "$ref" --json
done
for bad in "" "${ref:1}" "${ref}a" "A${ref:1}" "../$ref"; do
    blocked INVALID_INPUT --session="$bad"
done
blocked INVALID_INPUT --session
blocked INVALID_INPUT --session --agent claude-code
blocked INVALID_INPUT --session "$ref" --agent
blocked INVALID_INPUT --session "$ref" --json
blocked INVALID_INPUT --session "$ref" --agent cli --agent=cli
blocked INVALID_INPUT --session "$ref" --session="$ref"
blocked CONFIG --session "$index"
echo "index=$index" > "$state/refs/$index"
blocked CONFIG --session "$index"
mv "$reverse" "$work/reverse"
blocked CONFIG --session "$ref"
mv "$work/reverse" "$reverse"
for value in off "on ${ref:0:32}"; do
    echo "$value" > "$c"
    blocked CONFIG --session "$ref"
done
echo 'on initial' > "$c"
major=23 blocked CONFIG --session "$ref"
memory_error CONFIG env PATH="$work/no-node" "$link" memory --json --session "$ref"
memory_error INVALID_INPUT "$link" memory --session "$ref"
HOME= ISAC_GLOBAL_DIR= memory_error CONFIG "$cli" memory --json --session "$ref"
common="$g/hooks/_runtime_route.sh"
mv "$common" "$work/common"
blocked CONFIG --session "$ref"
for body in 'echo noisy; echo noisy >&2; exit 0' '() {' 'true'; do
    echo "$body" > "$common"
    blocked CONFIG --session "$ref"
done
rm "$common"
mv "$work/common" "$common"
if [ "$(id -u)" != 0 ]; then
    chmod 000 "$common"
    blocked CONFIG --session "$ref"
    chmod 700 "$common"
fi
mkdir "$work/noisy"
for tool in sed jq; do
    printf '#!/bin/bash\necho noisy >&2\nexit 1\n' > "$work/noisy/$tool"
    chmod +x "$work/noisy/$tool"
    memory_error CONFIG env PATH="$work/noisy:$PATH" "$link" memory --json --session "$ref"
    rm "$work/noisy/$tool"
done
cp "$entry" "$work/dispatch"
sed '2i\
touch "$work/dispatched"
' "$work/dispatch" > "$entry"
cp "$common" "$work/original"
echo 'touch "$work/sourced"' >> "$common"
for path in "$g" "$g/bin" "$entry" "$g/hooks" "$common" "$r" "$g/state" "$state" "$state/refs" "$state/routes"; do
    mv "$path" "$work/real"
    ln -s "$work/real" "$path"
    for via in "$cli" "$link"; do
        for suffix in /// //././//.; do
            rm -f "$work/dispatched"
            ISAC_GLOBAL_DIR="$g$suffix" memory_error CONFIG "$via" memory --json --session "$ref"
            [ ! -s "$work/node.log" ]
            [ ! -e "$work/sourced" ]
            case "$path" in
                "$g"|"$g/bin"|"$entry")
                    if [ "$via" = "$cli" ]; then [ ! -e "$work/dispatched" ]; else [ -e "$work/dispatched" ]; fi ;;
            esac
        done
    done
    rm "$path"
    mv "$work/real" "$path"
done
# コピーした入口から呼んでも配布先の入口が無ければ共通スクリプトを読まない。
rm "$entry"
memory_error CONFIG "$work/dispatch" memory --json --session "$ref"
[ ! -e "$work/sourced" ] && [ ! -s "$work/node.log" ] || exit 1
mv "$work/original" "$common"
mv "$work/dispatch" "$entry"
# 復旧は実際の配布入口とソースの両方から、使い捨ての状態だけで試す。
echo off > "$c"
cp "$common" "$work/common-full"
echo 'unset -f isac_route_ready' >> "$common"
printf '#!/bin/bash\ntouch "$work/fallback"\n' > "$work/isac_route_ready"
chmod +x "$work/isac_route_ready"
status=0
work="$work" PATH="$work:$PATH" "$link" runtime status > "$work/out" 2> "$work/err" || status=$?
[ "$status" = 2 ] && [ ! -e "$work/fallback" ] || exit 1
mv "$work/common-full" "$common"
v1="$state/v1"
mkdir -p "$v1/origins" "$v1/secret" "$v1/principals"
printf 'private-principal' > "$v1/principals/$ref.json"
printf 'private-origin' > "$v1/origins/$index.json"
printf 'private-salt' > "$v1/secret/fingerprint-salt"
for via in "$cli" "$link"; do
    NODE_OPTIONS="--require=$work/offline.cjs" "$via" runtime status > "$work/out" 2> "$work/err"
    [ ! -s "$work/err" ]
    grep -Fxq "origin-unusable bbbbbbbbbbbb isac runtime recover --session bbbbbbbbbbbb" "$work/out"
    grep -Fxq "principal-corrupt aaaaaaaaaaaa isac runtime recover --principal aaaaaaaaaaaa" "$work/out"
    grep -Eq '^salt-invalid [0-9a-f]{12} isac runtime recover --salt' "$work/out"
    if grep -E 'private|/|[a-f0-9]{13}' "$work/out"; then exit 1; fi
done
other_id="${index%?}a"
touch "$v1/origins/$other_id.json"
for args in 'recover --session bbbbbbbbbbbb' 'recover --salt more' 'recover --session ../' 'status more'; do
    status=0
    "$link" runtime $args > "$work/out" 2> "$work/err" || status=$?
    [ "$status" = 2 ] && [ ! -s "$work/out" ] && [ -s "$work/err" ] || exit 1
    if grep -E 'private|/' "$work/err"; then exit 1; fi
done
rm "$v1/origins/$other_id.json"
"$link" runtime recover --session bbbbbbbbbbbb
[ ! -e "$v1/origins/$index.json" ]
"$cli" runtime recover --salt > "$work/out" 2>&1
grep -q DENIED "$work/out"
[ "$(wc -c < "$v1/secret/fingerprint-salt")" -eq 32 ]
"$link" runtime recover --identity
"$cli" runtime recover --principal aaaaaaaaaaaa
jq -e '.v == 1 and .reserved == {}' "$v1/principals/$ref.json" >/dev/null
"$link" runtime status > "$work/out"
grep -Fxq "locks $(find "$v1/locks" -type f -name '*.sqlite' | wc -l | tr -d ' ')" "$work/out"
[ "$(cat "$c")" = off ]
echo 'on initial' > "$c"
rm -rf "$v1"
ln -s "$HOME" "$work/parent"
parent_global="$work/parent/isac-global"
r="$parent_global/runtime" pinned_a "$parent_global/bin/isac" memory --json --session "$ref"
ISAC_GLOBAL_DIR="$parent_global///" r="$parent_global/runtime" pinned_a "$cli" memory --json --session "$ref"
# 正常な配布先をリンク先にする。別の配布入口で選んだ版を起動してはならない。
(
    mkdir -p "$work/other/bin" "$work/path"
    cd "$work/other"
    ln -s "$entry" bin/isac
    ln -s ../other/bin/./isac "$work/path/isac"
    for marker in .source_dir runtime state/runtime; do
        if [ "$marker" = .source_dir ]; then echo "$src" > "$marker"; else mkdir -p "$marker"; fi
        for via in bin/isac "$PWD/bin/isac" "$work/path/isac"; do
            memory_error CONFIG "$via" memory --json --session "$ref"
            [ ! -s "$work/node.log" ]
            status=0
            "$via" runtime status > "$work/out" 2> "$work/err" || status=$?
            [ "$status" = 2 ] && [ ! -s "$work/node.log" ] && [ ! -s "$work/out" ] || exit 1
            grep -Fxq '配布版を確認できません' "$work/err"
        done
        if [ "$marker" = .source_dir ]; then rm "$marker"; else rmdir "$marker"; fi
    done
)
mv "$r/$a" "$work/away"
blocked CONFIG --session "$ref"
mv "$work/away" "$r/$a"
mv "$src/packages/dist" "$work/build"
pinned_a "$cli" memory --json --session "$ref"
mv "$work/build" "$src/packages/dist"
mv "$entry" "$work/entry"
printf '#!/bin/bash\nexit 91\n' > "$work/foreign"
chmod +x "$work/foreign"
ln -s "$work/foreign" "$entry"
memory_error CONFIG "$cli" memory --json --session "$ref"
rm "$entry"
ln -s "$cli" "$entry"
memory_error CONFIG python3 -c 'import subprocess, sys; sys.exit(subprocess.call(sys.argv[1:], timeout=10))' "$cli" memory --json --session "$ref"
grep -q "ターン付きの配布入口を確認できません" "$work/out"
rm "$entry"
ln "$cli" "$entry"
memory_error CONFIG "$cli" memory --json --session "$ref"
grep -q "ターン付きの配布入口を確認できません" "$work/out"
rm "$entry"
cp "$cli" "$entry"
memory_error CONFIG python3 -c 'import subprocess, sys; sys.exit(subprocess.call(sys.argv[1:], timeout=10))' "$cli" memory --json --session "$ref"
grep -q "循環" "$work/out"
rm "$entry"
mv "$work/entry" "$entry"
for fault in self readonly copy entry link switch current; do
    if [ "$fault" = readonly ] && [ "$(id -u)" = 0 ]; then continue; fi
    export fault
    rm -f "$work/hit"
    if [ "$fault" = readonly ]; then chmod 500 "$r"; fi
    run update
    chmod 700 "$r"
    [ "$fault" = readonly ] || [ -f "$work/hit" ]
    [ "$(cat "$r/current")" = "$a" ]
    clean
    cmp "$entry" "$work/old"
    [ "$(find "$entry" -perm 0751)" = "$entry" ]
    [ "$(readlink "$link")" = "$entry" ]
    "$link" status < /dev/null > /dev/null
    pinned_a "$link" memory --json --session "$ref"
done
unset fault
echo broken >> "$r/$b/turn.mjs"
run update
[ "$(cat "$r/current")" = "$a" ]
grep -q broken "$r/$b/turn.mjs"
rm -rf "$r/$b"
mkdir "$r/.lock"
echo $$ > "$r/.lock/pid"
run update
[ "$(cat "$r/current")" = "$a" ]
echo 99999999 > "$r/.lock/pid"
run update
published "$b"
# 31 日前に固定した A の経路。停止中は進めず、再開した今日から 30 日保護する。
(
    source "$g/hooks/_runtime_route.sh"
    export CLAUDE_PROJECT_DIR="$HOME" ISAC_ENTRY_ROUTE_FORMAT=1 ISAC_RUNTIME=legacy
    idx=$(printf 'claude-code\nold' | isac_route_hash)
    origin=$(printf '%s' "$HOME" | isac_route_hash)
    old="$state/routes/$idx"
    printf 'format=1\nroute=v1\norigin=%s\nversion=%s\ngeneration=initial\n' "$origin" "$a" > "$old"
    python3 - "$old" <<'PYTIME'
import os, sys, time
past = time.time() - 31 * 86400
os.utime(sys.argv[1], (past, past))
PYTIME
    touch -r "$old" "$work/oldtime"
    echo off > "$c"
    isac_route_dispatch UserPromptSubmit '{"session_id":"old"}'
    [ ! "$old" -nt "$work/oldtime" ]
    echo 'on initial' > "$c"
    NODE_OPTIONS="--require=$work/offline.cjs" isac_route_dispatch UserPromptSubmit '{"session_id":"old"}'
    [ "$old" -nt "$work/oldtime" ]
    touch -r "$work/oldtime" "$record"
    run update
    diff -r "$work/A" "$r/$a"
)
pinned_a "$link" memory --json --session "$ref"
echo off > "$c"
memory_error UNSUPPORTED "$link" memory --json
echo "on initial" > "$c"
grep -Fxq "$src/packages/dist/cli.mjs" "$work/node.log"
mv "$src" "$work/gone"
pinned_a "$link" memory --json --session "$ref"
memory_error CONFIG "$link" memory --json
status=0
"$link" update > "$work/out" 2> "$work/err" || status=$?
[ "$status" = 2 ]
grep -q 'bash bin/isac install' "$work/err"
mv "$work/gone" "$src"
diff -r "$work/A" "$r/$a"
rm "$link"
echo mine > "$link"
run update
[ "$(cat "$link")" = mine ]
fresh
echo protected > "$work/target"
ln -s "$work/target" "$r-link"
mkdir -p "$r" "$g/bin"
mv "$r-link" "$r/current"
run update
[ -L "$r/current" ]
[ "$(cat "$work/target")" = protected ]
rm "$r/current"
ln -s "$work/target" "$entry"
run update
[ -L "$entry" ]
[ "$(cat "$work/target")" = protected ]
[ ! -e "$r/current" ]
# mkdir が既存のロックにも成功を返す環境を再現する。
cat > "$work/tools/mkdir" <<'EOF'
#!/bin/bash
case "${1:-}" in
    */.commands.lock|*/.lock|*/recover) PATH=$real_path exec mkdir -p "$@" ;;
esac
PATH=$real_path exec mkdir "$@"
EOF
chmod +x "$work/tools/mkdir"
for held in "$g/.commands.lock" "$r/.lock"; do
    fresh
    mkdir -p "$held"
    echo $$ > "$held/pid"
    run update
    [ "$(cat "$held/pid")" = "$$" ]
    [ ! -e "$r/current" ]
done
# 回収の公開後に ln が失敗しても、次の配布が進める。
fresh
held="$g/.commands.lock"
mkdir "$held"
echo 99999999 > "$held/pid"
if fault=recover run update; then exit 1; fi
[ -f "$work/hit" ]
[ -z "$(find "$held" -name 'recover*')" ]
run update
published "$b"
for recovery in recover recover.abandoned; do
    fresh
    mkdir "$held"
    echo 99999999 > "$held/pid"
    echo $$ > "$held/$recovery"
    run update
    [ "$(cat "$held/pid")" = 99999999 ]
    [ "$(cat "$held/$recovery")" = "$$" ]
    [ ! -e "$r/current" ]
    echo 99999998 > "$held/$recovery"
    run update
    published "$b"
done
for initial in empty stale stopped; do
    fresh
    if [ "$initial" != empty ]; then
        mkdir -p "$g/.commands.lock" "$r/.lock"
        echo 99999999 > "$g/.commands.lock/pid"
        echo 99999999 > "$r/.lock/pid"
        echo 99999998 > "$g/.commands.lock/recover"
        echo 99999998 > "$r/.lock/recover.abandoned"
    fi
    if [ "$initial" = stopped ]; then
        echo off > "$c"
        touch -t 200101010101 "$c"
        touch -r "$c" "$work/time"
    fi
    pids=()
    for i in 1 2 3 4 5 6 7 8; do
        "$cli" update > "$work/update.$i" 2>&1 &
        pids+=("$!")
    done
    failed=0
    for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
    if [ "$failed" = 1 ]; then cat "$work"/update.* >&2; exit 1; fi
    diff -r "$src/.claude/skills/isac-pr-review" "$g/skills/isac-pr-review"
    published "$b"
    if [ "$initial" = stopped ]; then
        [ "$(cat "$c")" = off ]
        [ ! "$c" -nt "$work/time" ]
    fi
done
echo "runtime dist PASS"

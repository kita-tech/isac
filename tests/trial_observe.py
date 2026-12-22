"""新規の合成環境で試行入口の透過性と観測の範囲を調べる。"""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile


def check(root: Path) -> None:
    """配布 Hook の代役に合成入力を渡す。"""
    source = Path(__file__).resolve().parents[1] / "scripts/trial-p03f"
    for name in ("hook-entry.sh", "observe.py"):
        shutil.copy(source / name, root)
    (root / "tools").mkdir()
    (root / "tools/python3").symlink_to(shutil.which("python3"))
    home = root / "home"
    project = root / "project"
    runtime = home / ".isac/state/runtime"
    sessions = runtime / "v1/sessions"
    hooks = home / ".isac/hooks"
    local = home / ".local/bin"
    for folder in (sessions, hooks, local, home / ".isac/bin", project / ".git"):
        folder.mkdir(parents=True)
    for tool in ("isac", "isac-curl", "isac-memory-url", "isac-memory-report"):
        (local / tool).symlink_to("/bin/true")
    (home / ".isac/bin/isac").symlink_to("/bin/true")
    (root / "url").write_text("http://127.0.0.1:1")
    file = home / ".claude/projects" / re.sub("[^a-zA-Z0-9]", "-", str(project)) / "private.jsonl"
    file.parent.mkdir(parents=True)
    record = runtime / "trial-record.json"
    record.write_text(json.dumps(dict(v=1, profiles=[
        dict(name="private", claudeVersion="secret", permissionMode="private")])))
    log = root / "observe.jsonl"
    data = dict(session_id="private", transcript_path=str(file), prompt="secret",
                permission_mode="private")
    prompt = "on-prompt.sh"
    stop = "on-stop-memory-report.sh"
    start = "on-session-start.sh"
    for name in (prompt, stop, "post-edit.sh", start):
        script = hooks / name
        script.write_text("""#!/bin/bash
set -eu
[ -z "${SECRET+x}" ] && [ "$PWD" = "$CLAUDE_PROJECT_DIR" ] || exit 8
[ "$HOME/.isac" = "$ISAC_GLOBAL_DIR" ] && [ "$MEMORY_SERVICE_URL" = http://127.0.0.1:1 ] || exit 9
[ -z "${LC_CTYPE+x}" ] || exit 11
cmp - expected || exit 10
if [ -f after ]; then for folder in "$HOME/.claude/projects/"*; do cp after "$folder/private.jsonl"; done; fi
cat output
exit 23
""")
        script.chmod(0o700)

    def run(name: str = prompt, out: bytes = b"", raw: bytes | None = None,
            *, broken: bool = False, observe: bool = True) -> None:
        before = log.read_bytes() if log.exists() else b""
        incoming = json.dumps(data).encode() if raw is None else raw
        (project / "expected").write_bytes(incoming)
        (project / "output").write_bytes(out)
        if broken:
            reader, writer = os.pipe()
            os.close(reader)
        try:
            result = subprocess.run(
                [root / "hook-entry.sh", name], input=incoming, timeout=4,
                stdout=writer if broken else subprocess.PIPE, stderr=subprocess.PIPE,
                env=dict(PATH=os.environ["PATH"], SECRET="secret",
                         ISAC_V1_TRIAL_PROFILE="private"))
        finally:
            if broken:
                os.close(writer)
        assert result.returncode == 23 and not result.stderr
        assert result.stdout == (None if broken else out)
        after = log.read_bytes() if log.exists() else b""
        assert after.startswith(before)
        assert after.count(b"\n") - before.count(b"\n") == int(observe)

    def last() -> dict:
        text = log.read_text()
        assert not any(x in text for x in ("secret", "private", "/", "deadbeef", "a"*64))
        return json.loads(text.splitlines()[-1])

    run(observe=False)
    assert not log.exists()
    log.touch(mode=0o600)
    run(start, observe=False)
    # 子の stdin を閉じた後も転送スレッドを生かし、終了順を固定する。
    observer = root / "observe.py"
    original = observer.read_text()
    observer.write_text("""import threading
run_thread = threading.Thread.run
def delayed_run(self):
    run_thread(self)
    threading.Event().wait()
threading.Thread.run = delayed_run
""" + original)
    run()
    observer.write_text(original)
    assert last()["version"] == "missing" and last()["mode"] == "match"
    valid = record.read_text()
    record.write_text(json.dumps(dict(json.loads(valid), v=True)))
    run()
    assert last()["mode"] == "unknown"
    record.write_text(valid)
    (project / "after").write_text('{"version":"secret"}\n{}\n')
    run()
    assert last()["version"] == "missing" and last()["versionAfter"] == "match"
    (project / "after").unlink()
    run(stop, b'{"decision":"block","reason":"secret"}\n')
    assert last()["version"] == "match" and last()["block"]
    data.pop("permission_mode")
    file.write_text('{"version":"private"}')
    run()
    assert last()["mode"] == "missing" and last()["version"] == "different"
    file.write_text('{"version":"secret"}\n{')
    run()
    assert last()["version"] == "invalid"
    file.write_bytes(b'{"version":"secret"}'.ljust(1024**2))
    run()
    assert last()["version"] == "match"
    file.write_bytes(b" " * (1024**2 + 1))
    run()
    assert last()["version"] == "large"
    file.write_text('{"version":"secret"}')
    other = root / "outside"
    file.rename(other)
    for link in (os.link, os.symlink):
        link(other, file)
        run()
        assert last()["version"] == "unsafe"
        file.unlink()
    data["transcript_path"] = str(other)
    run()
    assert last()["version"] == "unsafe"
    data["transcript_path"] = str(file)
    file.parent.rmdir()
    file.parent.symlink_to(root)
    shutil.copy(other, root / file.name)
    run()
    assert last()["version"] == "unsafe"
    run(out=b"\n## ISAC Status (CLI\xe5\x87\xba\xe5\x8a\x9b)\nsecret\n\n")
    assert (last()["leadingLF"], last()["trailingLF"]) == (1, 2)
    ref = "a"*64
    state = sessions / (ref + ".json")
    state.write_text(json.dumps(dict(sessionRef=ref, httpSessionId="private",
                                     turns=dict(deadbeef=dict(shown=True)))))
    guide = f"## 記憶（この発言の印: deadbeef）\nisac memory --json --session {ref} --agent claude-code"
    run(out=guide.encode())
    assert last()["index"] and last()["shownUs"] >= 0
    large = guide.encode().ljust(1024**2)
    run(out=large)
    assert last()["index"] and last()["shownUs"] >= 0
    run(out=large, broken=True)
    assert "index" not in last() and "shownUs" not in last()
    run(out=large + b"x")
    assert "index" not in last() and "shownUs" not in last()
    run(out=guide.replace("deadbeef", "12345678").encode())
    assert "shownUs" not in last()
    for tool, response, kind in (("Edit", "secret", "string"),
                                 ("Write", dict(success=False, is_error=True), "object")):
        data.update(tool_name=tool, tool_response=response)
        run("post-edit.sh")
        assert last()["response"] == kind and last()["failed"]
        assert last()["isError"] == last()["successFalse"] == (kind == "object")
    for tool in ("Edit", "Write"):
        data.update(tool_name=tool, tool_response=dict(success=True, is_error=False))
        run("post-edit.sh")
        assert last() == dict(event="PostToolUse", tool=tool, response="object",
                              isError=False, successFalse=False, failed=False)
    run(out=b"\0\xffsecret\n"*15000, raw=b"secret\x00\xff" * 150000)
    last()
    # 入力の EOF が来る前に子が終了しても、親のパイプを解放する。
    (hooks / stop).write_text("#!/bin/bash\nexit 24\n")
    with subprocess.Popen([root / "hook-entry.sh", stop], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
        assert proc.wait(timeout=2) == 24
        assert not proc.stdout.read() and not proc.stderr.read()
    log.chmod(0o644)
    before = log.read_bytes()
    run(observe=False)
    assert log.read_bytes() == before
    log.chmod(0o600)
    target = root / "target"
    log.rename(target)
    for link in (os.link, os.symlink):
        link(target, log)
        run(observe=False)
        assert target.read_bytes() == before
        log.unlink()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory).resolve())

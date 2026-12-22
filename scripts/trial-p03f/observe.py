"""限定試行だけの中継。入力、出力、読み取り例外は記録しない。"""
import json
import os
import re
import stat
import subprocess
import sys
import threading
import time

LIMIT = 1024 * 1024
HOME = os.environ["HOME"]
PROJECT = os.environ["CLAUDE_PROJECT_DIR"]
RUNTIME = ".isac/state/runtime/"
HOOK = sys.argv[1]
EVENT = {"on-prompt.sh": "UserPromptSubmit", "on-stop-memory-report.sh": "Stop",
         "post-edit.sh": "PostToolUse"}[os.path.basename(HOOK)]


def _regular(fd: int) -> os.stat_result:
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid():
        raise PermissionError
    return info


def _read(relative: str) -> str:
    # 固定の試行ディレクトリから各成分を開く。途中のリンクもたどらない。
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(os.path.dirname(HOME), flags | os.O_DIRECTORY)
    try:
        parts = ("home/" + relative).split("/")
        for part in parts[:-1]:
            child = os.open(part, flags | os.O_DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        with os.fdopen(os.open(parts[-1], flags, dir_fd=fd), "rb") as stream:
            if _regular(stream.fileno()).st_size > LIMIT:
                raise OverflowError
            data = stream.read(LIMIT + 1)
            if len(data) > LIMIT:
                raise OverflowError
            return data.decode("utf-8", "replace")
    finally:
        os.close(fd)


def _profile() -> dict:
    name = os.environ.get("ISAC_V1_TRIAL_PROFILE", "")
    try:
        record = json.loads(_read(RUNTIME + "trial-record.json"))
        if name.strip() and type(record["v"]) is int and record["v"] == 1:
            profile, = [p for p in record["profiles"] if p.get("name") == name]
            return profile
    except Exception:
        pass
    return {}


def _compare(value: object, expected: object) -> str:
    if not isinstance(value, str) or not value.strip():
        return "missing"
    if not isinstance(expected, str) or not expected.strip():
        return "unknown"
    return "match" if value == expected else "different"


def _version(data: dict, profile: dict) -> str:
    sid = data.get("session_id")
    path = data.get("transcript_path")
    if not path:
        return "missingPath"
    if not isinstance(sid, str) or not re.fullmatch("[A-Za-z0-9_-]{1,128}", sid):
        return "unsafe"
    project = re.sub("[^a-zA-Z0-9]", "-", PROJECT)
    relative = f".claude/projects/{project}/{sid}.jsonl"
    if path != HOME + "/" + relative:
        return "unsafe"
    try:
        for line in reversed(_read(relative).split("\n")):
            if not line.strip():
                continue
            row = json.loads(line)
            if row is None:
                return "invalid"
            if isinstance(row, dict) and "version" in row:
                return _compare(row["version"], profile.get("claudeVersion"))
        return "absent"
    except FileNotFoundError:
        return "missing"
    except OverflowError:
        return "large"
    except OSError:
        return "unsafe"
    except Exception:
        return "invalid"


def _input(raw: bytearray, result: dict) -> dict:
    data = json.loads(raw)
    if not isinstance(data, dict):
        return {}
    if EVENT == "PostToolUse":
        tool = data.get("tool_name")
        response = data.get("tool_response")
        kinds = {str: "string", dict: "object", list: "array", bool: "boolean",
                 int: "number", float: "number", type(None): "null"}
        obj = response if isinstance(response, dict) else {}
        error = obj.get("is_error") is True
        unsuccessful = obj.get("success") is False
        result.update(tool=tool if tool in ("Edit", "Write") else "other",
                      response=kinds[type(response)] if "tool_response" in data else "missing",
                      isError=error, successFalse=unsuccessful,
                      failed=error or unsuccessful or isinstance(response, str))
    else:
        profile = _profile()
        mode = data.get("permission_mode")
        result.update(modePresent=isinstance(mode, str),
                      mode=_compare(mode, profile.get("permissionMode")),
                      version=_version(data, profile))
    return data


def _output(out: bytes, sent: int, data: dict, result: dict) -> None:
    if EVENT == "PostToolUse":
        return
    if EVENT == "Stop":
        result["block"] = bool(out and json.loads(out).get("decision") == "block")
        return
    if "## ISAC Status (CLI出力)".encode() in out:
        result.update(leadingLF=len(out) - len(out.lstrip(b"\n")),
                      trailingLF=len(out) - len(out.rstrip(b"\n")))
    lead = re.search(r"^## 記憶（この発言の印: ([0-9a-f]{8})）", out.decode(errors="replace"), re.M)
    ref = re.search(rb" memory --json --session ([a-f0-9]{64}) --agent claude-code", out)
    result["index"] = bool(lead and ref)
    if lead and ref:
        key = ref[1].decode()
        state = json.loads(_read(RUNTIME + f"v1/sessions/{key}.json"))
        if state["sessionRef"] == key and state["httpSessionId"] == data["session_id"]:
            result["shown"] = state["turns"][lead[1]].get("shown") is True
            if result["shown"]:
                result["shownUs"] = (time.monotonic_ns() - sent) // 1000


def _run(log: int) -> int:
    result = dict(event=EVENT)
    data = {}
    child = subprocess.Popen([HOOK], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    input_done = threading.Event()

    def feed() -> None:
        nonlocal data
        raw = bytearray()
        try:
            with child.stdin:
                while chunk := os.read(0, 65536):
                    child.stdin.write(chunk)
                    if len(raw) <= LIMIT:
                        raw.extend(chunk)
                child.stdin.flush()
                try:
                    if len(raw) <= LIMIT:
                        data = _input(raw, result)
                finally:
                    # 子が EOF を受けて終了する前に、観測結果の更新完了を知らせる。
                    input_done.set()
        except Exception:
            pass

    # 子が入力を待たず終了した場合にも、呼び手の EOF を待ち続けない。
    feeder = threading.Thread(target=feed, daemon=True)
    feeder.start()
    output = bytearray()
    sent = 0
    delivered = True
    while chunk := child.stdout.read1(65536):
        if delivered:
            try:
                pending = memoryview(chunk)
                while pending:
                    pending = pending[os.write(1, pending):]
                sent = time.monotonic_ns()
            except OSError:
                delivered = False
        if len(output) <= LIMIT:
            output.extend(chunk)
    code = child.wait()
    if input_done.is_set():
        try:
            if delivered and len(output) <= LIMIT:
                _output(bytes(output), sent, data, result)
        except Exception:
            pass
        try:
            if "version" in result:
                result["versionAfter"] = _version(data, _profile())
            os.write(log, (json.dumps(result) + "\n").encode())
        except Exception:
            pass
    return code if code >= 0 else 128 - code


def main() -> None:
    """人が専用ファイルを用意したときだけ中継する。"""
    os.environ.pop("LC_CTYPE", None)  # Python 起動時の locale 補正を子に渡さない。
    log = None
    try:
        log = os.open(os.path.dirname(HOME) + "/observe.jsonl",
                      os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK)
        if stat.S_IMODE(_regular(log).st_mode) != 0o600:
            raise PermissionError
    except OSError:
        if log is not None:
            os.close(log)
        os.execv(HOOK, [HOOK])
    os._exit(_run(log))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        os._exit(1)

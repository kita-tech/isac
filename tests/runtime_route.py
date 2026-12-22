"""test_runtime_dist.sh の隔離環境で、実ファイルとリンクの両方を試す。"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

HOOKS = Path(__file__).resolve().parents[1] / ".claude/hooks"
START, PROMPT, EDIT, STOP, SUMMARY = (
    "on-session-start", "on-prompt", "post-edit", "on-stop-memory-report", "on-auto-summary"
)
EVENTS = (START, PROMPT, EDIT, STOP, SUMMARY)


def digest(value: bytes) -> str:
    """Bash と独立に索引・起点・版の期待値を求める。"""
    return hashlib.sha256(value).hexdigest()


class Route(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(dir=Path.home())
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.g = self.root / "global"
        self.h = self.g / "hooks"
        shutil.copytree(HOOKS, self.h)
        self.lib = self.h / "_runtime_route.sh"
        self.state = self.g / "state/runtime"
        self.state.mkdir(parents=True)
        self.control = self.state / "v1-control"
        self.control.write_text("on initial\n")
        self.current = self.g / "runtime/current"
        self.project = self.root / "project"
        self.link = self.project / ".claude/hooks"
        self.link.mkdir(parents=True)
        for f in self.h.glob("*.sh"):
            (self.link / f.name).symlink_to(f)
        (self.project / ".isac.yaml").write_text("project_id: route\n")
        self.trace = self.root / "trace"
        self.trace.touch()
        for name in ("curl", "nohup"):
            exe = self.root / name
            exe.write_text('#!/bin/bash\necho "${0##*/}" >> "$TRACE"\nexit 1\n')
            exe.chmod(0o700)
        node = self.root / "node"
        node.write_text('#!/bin/bash\necho "$1" >> "$TRACE.node"\nif [ "$1" = --version ] && [ -n "$major" ]; then echo "v$major.0.0"; exit; fi\n[ "$major" != 23 ] || exit 0\nexec "$REAL_NODE" "$@"\n')
        node.chmod(0o700)
        self.env = dict(os.environ, REAL_NODE=shutil.which("node"), TRACE=str(self.trace), ISAC_GLOBAL_DIR=str(self.g),
                        CLAUDE_PROJECT_DIR=str(self.project), ISAC_AUTO_SUMMARY="1",
                        ISAC_CONTEXT_MODE="summary", ISAC_SKIP_BACKUP="1",
                        ISAC_SKIP_UPDATE_CHECK="1", PATH=f"{self.root}:{os.environ['PATH']}")
        self.env.pop("ISAC_RUNTIME", None)
        self.env.pop("ISAC_AUTO_SUMMARY_WORKER", None)
        self.a = self.version("A")
        self.b = self.version("B")
        self.current.write_text(self.a + "\n")

    def version(self, label: str) -> str:
        body = f"""import fs from 'node:fs';
JSON.parse(fs.readFileSync(0));
if (process.argv.length !== 4 || process.argv[2] !== 'claude') process.exit(2);
console.log('{label}', process.argv[3]);
""".encode()
        files = {"hook.mjs": body, "hook-body.mjs": b"//stub", "turn.mjs": b"//stub",
                 "lock-holder.mjs": b"//stub", "sensitive-patterns.json": b"{}"}
        manifest = json.dumps({"format": 1, "inputDigest": "0"*64, "files": [
            {"path": k, "sha256": digest(v)} for k, v in sorted(files.items())
        ]}, separators=(",", ":")) + "\n"
        version = digest(manifest.encode())
        folder = self.current.parent / version
        folder.mkdir(parents=True)
        (folder / "manifest.json").write_text(manifest)
        for k, v in files.items():
            (folder / k).write_bytes(v)
        return version

    def record(self, sid: str = "s") -> Path:
        return self.state / "routes" / digest(b"claude-code\n" + sid.encode())

    def call(self, event: str = START, mode: str | None = None, sid: str = "s",
             source: str = "startup", direct: bool = False, cwd: Path | None = None, **env: str) -> str:
        data = dict(session_id=sid, source=source, prompt="test", tool_name="Edit",
                    tool_input={"file_path": str(self.project / "example.py")})
        if mode is not None:
            env["ISAC_RUNTIME"] = mode
        script = (HOOKS if direct else self.link) / (event + ".sh")
        p = subprocess.run(["bash", script, "stop"], input=json.dumps(data), text=True,
                           cwd=cwd or self.link, env=self.env | env, capture_output=True, timeout=5)
        self.assertEqual((p.returncode, p.stderr), (0, ""), event)
        return p.stdout.strip()

    def snapshot(self) -> dict:
        return {p: (p.stat().st_mtime_ns, p.read_bytes()) for p in self.state.rglob("*") if p.is_file()}

    def quiet(self, mode: str | None = None, sid: str = "s") -> None:
        before = self.snapshot()
        self.trace.write_text("")
        for e in EVENTS:
            self.assertEqual(self.call(e, mode, sid), "", e)
        self.assertEqual(self.call(source="resume", mode=mode, sid=sid), "")
        self.assertEqual(self.trace.read_text(), "")
        self.assertEqual(before, self.snapshot())

    def test_fragments(self) -> None:
        blocks = []
        for name in EVENTS:
            script = (HOOKS / (name + ".sh")).read_text()
            for token in ("# >>> isac-route", "# <<< isac-route"):
                self.assertEqual(script.count(token), 1)
            blocks.append(script.split("# >>> isac-route")[1].split("# <<< isac-route")[0])
        self.assertEqual(len(set(blocks)), 1)

    def test_pending_pipes(self) -> None:
        """別版の検査を止めたまま、Hook の終了と全パイプの切断を確かめる。"""
        self._check_pending_pipes("v1", b"A SessionStart\n")

    def test_legacy_pending_pipes(self) -> None:
        """legacy の前景も別版の検査を待たず、通常の接続警告だけを返す。"""
        self.env["MEMORY_SERVICE_URL"] = "http://127.0.0.1:1"
        (self.root / "curl").write_text("#!/bin/bash\nexit 1\n")
        self._check_pending_pipes(
            "legacy", b"ISAC Status:\n  Memory Service: Not connected (http://127.0.0.1:1)\n"
        )

    def _check_pending_pipes(self, route: str, expected: bytes) -> None:
        pending = self.state / "pending/v1"
        pending.mkdir(parents=True)
        (pending / ("a" * 64)).write_text(
            f"version={self.b}\nupdated={int(time.time())}\nunsent=1\nopen=0\n"
        )
        version, generation = (self.a, "initial") if route == "v1" else ("-", "-")
        self.record().parent.mkdir()
        self.record().write_text(
            f"format=1\nroute={route}\norigin={digest(os.fsencode(self.project.resolve()))}\n"
            f"version={version}\ngeneration={generation}\n"
        )
        node = self.root / "node"
        node.write_text("""#!/bin/bash
if [ "$1" = --version ]; then
    echo ready > "$TRACE.ready"
    for ((i=0; i<500; i++)); do
        [ ! -f "$TRACE.release" ] || break
        sleep 0.02
    done
    [ -f "$TRACE.release" ] || exit 1
fi
echo diagnostic >&2
exec "$REAL_NODE" "$@"
""")
        (self.root / "nohup").write_text('#!/bin/bash\necho "$@" > "$TRACE"\n')

        def wait_for(path: Path) -> None:
            deadline = time.monotonic() + 4
            while not path.exists() or not path.stat().st_size:
                self.assertLess(time.monotonic(), deadline, path)
                time.sleep(0.01)

        with subprocess.Popen(
            ["bash", self.link / (START + ".sh")], env=self.env, cwd=self.link,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ) as hook:
            try:
                # NUL で read を終え、書き手は残して複製を含む読み手の有無を調べる。
                os.write(hook.stdin.fileno(), b'{"session_id":"s","source":"startup"}\0')
                wait_for(self.root / "trace.ready")
                self.assertEqual(hook.wait(timeout=4), 0)
                with self.assertRaises(BrokenPipeError):
                    os.write(hook.stdin.fileno(), b"x")
                self.assertEqual(hook.communicate(timeout=1), (expected, b""))
                self.assertFalse(self.trace.read_bytes())
            finally:
                (self.root / "trace.release").touch()
        wait_for(self.trace)
        self.assertEqual(self.trace.read_text(), f"node {self.current.parent / self.b}/hook.mjs drain\n")

    def test_pending_hup(self) -> None:
        """版の検査中に HUP を受けても起動処理が続く。"""
        pending = self.state / "pending/v1"
        pending.mkdir(parents=True)
        (pending / ("a" * 64)).write_text(f"version={self.a}\n")
        result = subprocess.run(["bash", "-c", """
            source "$1"
            isac_route_ready() { python3 -c 'import os, signal; os.kill(os.getppid(), signal.SIGHUP)'; echo continued; }
            nohup() { :; }
            isac_drain_pending &
            wait "$!"
        """, "pending", self.lib], env=self.env, timeout=5, capture_output=True, text=True)
        self.assertEqual((result.returncode, result.stdout), (0, "continued\n"))

    def test_legacy_sender_link(self) -> None:
        """配布先の送信役がリンクなら起動しない。"""
        (self.g / "state/memory-report/turns").mkdir(parents=True)
        sender = self.h / "memory-report-send.sh"

        def launches() -> list[str]:
            result = subprocess.run(["bash", "-c", """
                source "$1"
                ISAC_ENTRY_ROUTE_FORMAT=1
                exec 3>&1
                nohup() { echo "$*" >&3; }
                isac_route_dispatch SessionStart "$2"
            """, "dispatch", self.lib, json.dumps(dict(session_id="s", source="startup"))],
                env=self.env | {"ISAC_RUNTIME": "v1", "ISAC_SKIP_USAGE_SEND": "0"},
                timeout=5, check=True, capture_output=True, text=True)
            return sorted(result.stdout.splitlines())

        self.assertEqual(launches(), ["A SessionStart", f"bash {sender}"])
        sender.rename(self.root / "sender")
        sender.symlink_to(self.root / "sender")
        self.assertEqual(launches(), ["A SessionStart"])

    def test_pending_versions(self) -> None:
        """起動前で引数を記録し、重複・停止・壊れた版の扱いを調べる。"""
        pending = self.state / "pending/v1"
        pending.mkdir(parents=True)
        log = self.root / "trace.node"

        def launches() -> list[str]:
            log.write_text("")
            self.trace.write_text("")
            subprocess.run(["bash", "-c", """
                source "$1"
                nohup() { echo "$*" >> "$TRACE"; }
                isac_drain_pending
            """, "pending", self.lib], env=self.env, timeout=5, check=True)
            return sorted(self.trace.read_text().splitlines())

        def command(version: str) -> str:
            return f"node {self.current.parent / version}/hook.mjs drain"

        self.assertEqual(launches(), [])
        self.assertEqual(log.read_text(), "")
        for n, version in enumerate([self.b, self.b, self.a]):
            (pending / f"{n:064x}").write_text(f"version={version}\nupdated=1\nunsent=1\nopen=0\n")
        self.assertEqual(launches(), sorted([command(self.a), command(self.b)]))
        (pending / f"{2:064x}").unlink()
        (self.current.parent / self.b / "turn.mjs").write_text("broken")
        self.assertEqual(launches(), [command(self.a)])
        self.control.write_text("off\n")
        self.assertEqual(launches(), [])
        self.assertEqual(log.read_text(), "")

    def test_legacy(self) -> None:
        self.call(source="resume")
        self.assertFalse(self.record().exists())
        self.assertIn("curl", self.trace.read_text())
        self.call()
        self.assertIn("route=legacy\n", self.record().read_text())
        self.trace.write_text("")
        self.call(PROMPT, "v1")
        self.assertIn("curl", self.trace.read_text())

    def test_pinned(self) -> None:
        self.assertEqual(self.call(mode="v1", direct=True), "A SessionStart")
        record = self.record()
        self.assertEqual(record.stat().st_mode & 0o777, 0o600)
        self.assertEqual(record.parent.stat().st_mode & 0o777, 0o700)
        self.assertIn("origin=" + digest(os.fsencode(self.project)), record.read_text())
        self.assertIn("version=" + self.a, record.read_text())
        self.current.write_text(self.b + "\n")
        os.utime(record, (1, 1))
        self.assertEqual(self.call(PROMPT, "legacy"), "A UserPromptSubmit")
        self.assertGreater(record.stat().st_mtime, 1)
        self.assertEqual(self.call(mode="v1", sid="other"), "B SessionStart")
        self.current.unlink()
        self.assertEqual(self.call(source="resume"), "A SessionStart")
        self.assertEqual(self.call(EDIT), "A PostToolUse")
        self.assertEqual(self.call(STOP), "A Stop")
        self.assertEqual(self.call(PROMPT, major="23"), "")
        self.assertEqual(self.trace.read_text(), "")
        self.assertEqual(self.call(PROMPT, CLAUDE_PROJECT_DIR=str(self.root)), "")
        self.assertEqual(self.trace.read_text(), "")
        shutil.rmtree(self.current.parent / self.a)
        self.quiet()
        self.current.write_text(self.b + "\n")
        self.quiet()

    def test_invalid(self) -> None:
        for sid in ("../x", "a"*129, "", "s\n", "s\0", "あ"):
            self.assertEqual(self.call(mode="v1", sid=sid), "")
        self.assertFalse((self.state / "routes").exists())
        self.assertEqual(self.call(mode="v1", sid="Z"*128), "A SessionStart")
        self.call(mode="v1")
        saved = self.record().read_text()
        for text in ("", saved.replace("format=1", "format=2"), saved + "ref=bad\n"):
            self.record().write_text(text)
            self.quiet()
        self.record().write_text(saved)
        f = self.h / (PROMPT + ".sh")
        f.write_text(f.read_text().replace("ISAC_ENTRY_ROUTE_FORMAT=1", "ISAC_ENTRY_ROUTE_FORMAT=2"))
        self.assertEqual(self.call(PROMPT), "")
        self.assertEqual(self.trace.read_text(), "")

    def test_paused(self) -> None:
        self.assertEqual(self.call(PROMPT, "v1"), "")
        self.assertFalse(self.record().exists())
        self.current.unlink()
        self.assertTrue(self.call(mode="v1"))
        self.assertIn("route=v1-paused", self.record().read_text())
        self.current.write_text(self.a + "\n")
        for e in EVENTS[:-1]:
            self.assertEqual(self.call(e), "")
        self.assertEqual(self.trace.read_text(), "")
        self.call(SUMMARY)
        self.wait_summary()

        for sid in ("old", "broken"):
            if sid == "broken":
                (self.current.parent / self.a / "hook.mjs").write_text("throw 1")
            self.assertTrue(self.call(mode="v1", sid=sid, major="23" if sid == "old" else "24"))
            self.assertIn("route=v1-paused", self.record(sid).read_text())

    def wait_summary(self) -> None:
        for _ in range(50):
            if "nohup" in self.trace.read_text():
                break
            time.sleep(0.01)
        self.assertIn("nohup", self.trace.read_text())

    def test_emergency(self) -> None:
        """README の操作をそのまま実行。Node も旧経路も起動前に検出する。"""
        import re
        readme = (HOOKS.parents[1] / "README.md").read_text()
        stop, restart = re.findall(r"```bash\n(# (?:試行環境の v1|停止した環境で).*?)\n```", readme, re.S)
        self.assertEqual(self.call(mode="v1"), "A SessionStart")
        self.assertIn("generation=initial\n", self.record().read_text())
        self.call(sid="legacy")
        ref = "b"*64
        (self.state / "pending/v1").mkdir(parents=True)
        (self.state / "pending/v1" / ref).write_text(f"version={self.a}\nupdated=1\nunsent=1\nopen=1\n")
        (self.state / "refs").mkdir()
        (self.state / "refs" / ref).write_text(f"index={self.record().name}\n")
        with self.record().open("a") as f:
            f.write(f"ref={ref}\n")
        self.env["ISAC_SKIP_USAGE_SEND"] = "0"
        node_log = self.root / "trace.node"
        node_log.write_text("")
        subprocess.run(["bash", "-c", stop], env=self.env, check=True)
        self.assertEqual(self.control.read_bytes(), b"off\n")
        tools = self.root / "tools"
        tools.mkdir()
        digest = "sha256sum" if shutil.which("sha256sum") else "shasum"
        for tool in ("bash", "cat", "jq", digest, "cmp", "tr", "dirname", "python3", "nohup", "curl"):
            (tools / tool).symlink_to(self.root / tool if tool in ("nohup", "curl") else shutil.which(tool))
        for command_path in (self.env["PATH"], str(tools)):
            for direct in (False, True):
                before = self.tree()
                self.trace.write_text("")
                for event in EVENTS:
                    self.assertEqual(self.call(event, direct=direct, PATH=command_path), "")
                for sid in ("s", "new"):
                    self.assertEqual(self.call(mode="v1", sid=sid, source="resume" if sid == "s" else "startup",
                                               direct=direct, PATH=command_path), "")
                self.assertEqual(before, self.tree())
                self.assertEqual(self.trace.read_text(), "")
        self.call(sid="legacy", source="resume")
        self.assertIn("curl", self.trace.read_text())
        self.assertEqual(node_log.read_text(), "")
        subprocess.run(["bash", "-c", restart], env=self.env, check=True)
        self.assertRegex(self.control.read_text(), r"^on [a-f0-9]{32}\n$")
        self.quiet()
        self.assertEqual(self.call(mode="v1", sid="after"), "A SessionStart")
        self.assertIn("generation=" + self.control.read_text()[3:], self.record("after").read_text())

    def tree(self) -> dict:
        """空ディレクトリと時刻の変化も検出する。"""
        return {p: (p.stat().st_mtime_ns, p.read_bytes() if p.is_file() else None)
                for p in [self.state, *self.state.rglob("*")]}

    def test_control(self) -> None:
        self.call(mode="v1")
        self.current.unlink()
        self.control.write_bytes(b"")
        self.quiet()
        self.quiet("v1", "new")
        for value in ("off", "", "invalid", "on initial\n", "on initial\0", "on " + "a"*32, None):
            if value is None:
                self.control.unlink()
            else:
                self.control.write_text(value + "\n")
            self.quiet()
            if value and value.endswith("a"*32):
                continue
            self.quiet("v1", "new")
            before = self.snapshot()
            for mode in (None, "legacy"):
                self.call(mode=mode, sid="new")
            self.assertEqual(before, self.snapshot())

        self.control.symlink_to(self.root / "absent")
        self.quiet()
        self.quiet("v1", "new")
        self.assertTrue(self.control.is_symlink())

    def test_unavailable(self) -> None:
        self.call(mode="v1")
        self.lib.unlink()
        for installed in (True, False):
            if not installed:
                shutil.rmtree(self.current.parent)
                shutil.rmtree(self.state)
            for fault in ("missing", "syntax", "undefined", "unreadable"):
                if fault == "unreadable" and not os.geteuid():
                    continue
                if fault != "missing":
                    self.lib.write_text("bad( {" if fault == "syntax" else "# empty")
                if fault == "unreadable":
                    shutil.copyfile(HOOKS / self.lib.name, self.lib)
                    self.lib.chmod(0)
                if installed:
                    for control in ("on initial", "off"):
                        self.control.write_text(control + "\n")
                        self.current.write_text(self.a + "\n")
                        self.quiet()
                        self.current.unlink()
                        self.quiet()
                else:
                    self.quiet("v1")
                    self.quiet("unknown")
                    self.assertFalse(self.state.exists())
                    for e in EVENTS:
                        self.call(e)
                    self.wait_summary()
                    self.assertIn("curl", self.trace.read_text())
                self.lib.unlink(missing_ok=True)

    def test_permissions(self) -> None:
        if not os.geteuid():
            if os.getenv("STRICT") == "true" or "--strict" in os.sys.argv:
                self.fail("root では権限試験不可")
            self.skipTest("SKIP root では探索不能・読取不能を再現できない")
        self.call(mode="v1")
        for path in (self.record().parent, self.state.parent, self.state, self.control):
            before = self.tree()
            path.chmod(0)
            try:
                for event in EVENTS:
                    self.assertEqual(self.call(event), "")
                self.assertEqual(self.call(mode="v1", sid="new"), "")
                self.assertEqual(self.trace.read_text(), "")
            finally:
                path.chmod(0o700)
            self.assertEqual(before, self.tree())

    def test_no_python_or_pin(self) -> None:
        lock = self.state / (".pin-" + self.record().name)
        lock.mkdir()
        python = self.root / "python3"
        python.write_text("#!/bin/bash\nexit 127\n")
        python.chmod(0o700)
        self.call()
        self.assertTrue(self.record().is_file())
        self.assertIn("route=legacy", self.record().read_text())
        self.assertIn("curl", self.trace.read_text())
        self.assertTrue(lock.is_dir())

    def test_origin_refs_and_node(self) -> None:
        self.call(mode="v1", cwd=self.project)
        alias = self.root / "alias"
        alias.symlink_to(self.project)
        for ref in ("a", "b"):
            with self.record().open("a") as f:
                f.write("ref=" + ref*64 + "\n")
            self.assertEqual(self.call(source="resume", CLAUDE_PROJECT_DIR=str(alias)), "A SessionStart")
        log = Path(str(self.trace) + ".node")
        log.write_text("")
        self.assertEqual(self.call(PROMPT), "A UserPromptSubmit")
        self.assertEqual(log.read_text().splitlines(), [str(self.current.parent / self.a / "hook.mjs")])
        os.utime(self.record(), (1, 1))
        before = self.snapshot()
        self.assertEqual(self.call(source="resume", CLAUDE_PROJECT_DIR=str(self.root)), "")
        (self.current.parent / self.a / ".extra").touch()
        self.assertEqual(self.call(PROMPT), "")
        self.assertEqual(before, self.snapshot())
        self.assertEqual(self.trace.read_text(), "")

    def test_logs_and_uninstalled(self) -> None:
        (self.project / "bin").mkdir()
        (self.project / "bin/isac").touch()
        log = self.g / "logs/hooks.log"
        self.call(mode="unknown")
        self.assertIn("route=legacy", self.record().read_text())
        self.assertEqual(log.read_text().count("UNKNOWN_RUNTIME"), 1)
        shutil.rmtree(self.current.parent)
        shutil.rmtree(self.state)
        self.trace.write_text("")
        self.assertIn("未導入", self.call(mode="v1"))
        self.assertFalse(self.state.exists())
        self.assertEqual(self.trace.read_text(), "")
        self.lib.unlink()
        self.assertEqual(self.call(mode="v1"), "")
        self.assertIn("ROUTE_LIB_UNAVAILABLE", log.read_text())

    def test_hooks_link(self) -> None:
        target = self.root / "outside"
        self.h.rename(target)
        self.h.symlink_to(target)
        self.lib.write_text('echo sourced >> "$TRACE"\n' + self.lib.read_text())
        self.quiet("v1")
        self.quiet()

    def test_global_link(self) -> None:
        alias = self.root / "alias"
        alias.symlink_to(self.g)
        # 配布先の共通関数を直接呼ぶ場合も、末尾の / で起点を見失わない。
        result = subprocess.run(
            ["bash", "-c", 'source "$1"; ISAC_ENTRY_ROUTE_FORMAT=1; isac_route_dispatch SessionStart "$2"',
             "route", HOOKS / "_runtime_route.sh", json.dumps(dict(session_id="s", source="startup"))],
            env=self.env | dict(ISAC_GLOBAL_DIR=str(alias) + "///", ISAC_RUNTIME="v1"),
            capture_output=True, timeout=5,
        )
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertFalse(self.record().exists())
        self.lib.write_text('echo sourced >> "$TRACE"\n' + self.lib.read_text())
        for suffix in ("", "/", "///"):
            self.env["ISAC_GLOBAL_DIR"] = str(alias) + suffix
            self.quiet("v1")
        self.lib.unlink()
        shutil.rmtree(self.current.parent)
        shutil.rmtree(self.state)
        for suffix in ("/", "///"):
            self.env["ISAC_GLOBAL_DIR"] = str(alias) + suffix
            self.quiet()

    def test_relative_global(self) -> None:
        self.env["ISAC_GLOBAL_DIR"] = os.path.relpath(self.g, self.link)
        self.quiet("v1", "new")

    def test_empty_global(self) -> None:
        self.g.rename(self.root / ".isac")
        self.assertEqual(self.call(mode="v1", direct=True, HOME=str(self.root), ISAC_GLOBAL_DIR=""),
                         "A SessionStart")

    def test_runtime_link(self) -> None:
        runtime = self.current.parent
        target = self.root / "outside"
        runtime.rename(target)
        runtime.symlink_to(target)
        before = {p: p.stat().st_mtime_ns for p in target.rglob("*")}
        self.assertIn("休止", self.call(mode="v1"))
        self.assertIn("route=v1-paused", self.record().read_text())
        self.assertEqual(self.call(mode="v1"), "")
        self.assertFalse((self.root / "trace.node").exists())
        self.assertEqual(before, {p: p.stat().st_mtime_ns for p in target.rglob("*")})
        runtime.unlink()
        target.rename(runtime)
        self.assertEqual(self.call(PROMPT), "")
        self.assertEqual(self.trace.read_text(), "")

    def test_symlink_home(self) -> None:
        self.lib.unlink()
        shutil.rmtree(self.current.parent)
        shutil.rmtree(self.state)
        alias = self.root / "home"
        alias.symlink_to(self.root)
        self.env.update(HOME=str(alias), ISAC_GLOBAL_DIR=str(alias / "global") + "///")
        self.call(PROMPT)
        self.assertIn("curl", self.trace.read_text())
        self.trace.write_text("")
        for target in ("missing", "project"):
            self.current.parent.symlink_to(self.root / target)
            self.assertEqual(self.call(PROMPT), "")
            self.current.parent.unlink()
        alias.unlink()
        alias.symlink_to(self.root / "missing")
        self.assertEqual(self.call(PROMPT), "")
        self.assertEqual(self.trace.read_text(), "")

    def test_interrupted_pin(self) -> None:
        link = self.root / "ln"
        link.write_text("#!/bin/bash\nkill -TERM $PPID\nexit 1\n")
        link.chmod(0o700)
        self.assertEqual(self.call(mode="v1"), "")
        self.assertFalse(self.record().exists())
        self.assertFalse(list(self.state.glob(".pin-*")))
        self.assertFalse(list(self.record().parent.iterdir()))
        link.unlink()
        self.assertEqual(self.call(mode="v1"), "A SessionStart")

    def test_delayed_startup(self) -> None:
        from concurrent.futures import ThreadPoolExecutor
        # 版の確認中に別の startup が先に公開したら、その記録を読み直す。
        node = self.root / "node"
        node.write_text(node.read_text().replace(
            '#!/bin/bash', '#!/bin/bash\nif [ "$1" = --version ]; then touch "$TRACE.ready"; sleep 0.6; fi'
        ))
        with ThreadPoolExecutor(1) as pool:
            pending = pool.submit(self.call, mode="v1")
            for _ in range(100):
                if Path(str(self.trace) + ".ready").exists():
                    break
                time.sleep(0.01)
            else:
                self.fail("版の確認が始まらない")
            self.call(mode="legacy", TRACE=str(self.root / "winner"))
            self.assertIn("route=legacy", self.record().read_text())
            self.assertNotIn("A SessionStart", pending.result(timeout=4))
            self.assertIn("curl", self.trace.read_text())

    def test_concurrent(self) -> None:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda mode: self.call(mode=mode), ("legacy", "v1")))
        self.assertFalse(list(self.state.glob(".pin-*")))
        self.assertEqual(list(self.record().parent.iterdir()), [self.record()])
        if "route=v1\n" in self.record().read_text():
            self.assertEqual(self.trace.read_text(), "")
            self.assertEqual(results, ["A SessionStart"] * 2)
        else:
            self.assertIn("route=legacy\n", self.record().read_text())
            self.assertNotIn("A SessionStart", results)


if __name__ == "__main__":
    unittest.main(verbosity=2, failfast=True)

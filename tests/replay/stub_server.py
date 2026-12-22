"""再生の道具: Memory Service の代わりに答えるループバックの HTTP スタブ。

`StubServer(routes)` はスレッドで動き、届いた要求を到着順に覚える。単独でも動かせる:

    python3 tests/replay/stub_server.py --port 0 --routes routes.json --log log.jsonl [--context-file F]

標準出力の 1 行目に、待ち受けている URL を出す。要求のたびに log へ {method, path, status} を 1 行ずつ足す（本文は残さない）。
--context-file があれば、要求を受けたときのそのファイルの JSON（読めなければ null）を context として、受けた時刻（ナノ秒）を
t として足す（3A の実機の道具が obs/current を渡し、準備中と試行中の通信を分け、起動の時間の中の要求かを見る）。
"""

from __future__ import annotations

import argparse
import json
import signal
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

# 起動中の StubServer（URL → 実体）。harness が、手順ごとに届いた要求を取り出すために引く
_REGISTRY: dict[str, "StubServer"] = {}


def lookup(url: str) -> "StubServer | None":
    """URL で動いている StubServer を返す（無ければ None）。"""
    return _REGISTRY.get(url)


class StubServer:
    """ルートの表に従って答える HTTP スタブ（コンテキストマネージャ）。

    routes の要素: {method, path_prefix, status, body, delay_ms?, close?, echo_turns?}。
    最初に当たったものを返し、当たらなければ 404。method が "*" ならどの method にも当たる。
    echo_turns が "accepted" か "rejected" なら、要求の本文の turns[].turn を {"results": [...]} にして返す。
    echo_session_id が真のときだけ、各結果に要求の session_id も返す。
    close が真なら、応答せずに接続を切る。
    """

    def __init__(self, routes: list[dict[str, Any]], log_path: Path | str | None = None,
                 context_file: Path | str | None = None, *, port: int = 0) -> None:
        self._port = port
        self._routes = list(routes)
        self._context_file = Path(context_file) if context_file else None
        self._lock = threading.Lock()
        self._requests: list[dict[str, Any]] = []
        self._log_path = Path(log_path) if log_path else None
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self.url = ""

    def __enter__(self) -> "StubServer":
        stub = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.0"

            def log_message(self, *args: Any) -> None:  # 標準エラーに出さない
                return

            def _handle(self) -> None:
                stub._serve(self)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = _handle

        httpd = ThreadingHTTPServer(("127.0.0.1", self._port), Handler)
        httpd.daemon_threads = True
        self._httpd = httpd
        self.url = f"http://127.0.0.1:{httpd.server_address[1]}"
        self._thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self._thread.start()
        _REGISTRY[self.url] = self
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def close(self) -> None:
        """ソケットを閉じ、スレッドを待つ。2 回呼んでもよい。"""
        _REGISTRY.pop(self.url, None)
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=5)
            self._thread = None

    def set_routes(self, routes: list[dict[str, Any]]) -> None:
        """次の要求から使うルートの表を替える。"""
        with self._lock:
            self._routes = list(routes)

    def requests(self) -> list[dict[str, Any]]:
        """届いた要求を到着順に返す。各要素は {method, path, query, body, status, response}。

        query は {名前: 値}（同じ名前が複数なら値のリスト）、body は JSON なら解釈した値・そうでなければ文字列・空なら None。
        response は返した本文（接続を切ったときは None、status は 0）。
        """
        with self._lock:
            return [dict(r) for r in self._requests]

    # --- 内部 ---

    def _match(self, method: str, path: str) -> dict[str, Any] | None:
        with self._lock:
            routes = list(self._routes)
        for r in routes:
            if r.get("method", "*") not in ("*", method):
                continue
            if path.startswith(r.get("path_prefix", "")):
                return r
        return None

    def _serve(self, h: BaseHTTPRequestHandler) -> None:
        parts = urlsplit(h.path)
        method = h.command
        raw = self._read_body(h)
        body: Any = None
        if raw:
            text = raw.decode("utf-8", errors="replace")
            try:
                body = json.loads(text)
            except ValueError:
                body = text
        query: dict[str, Any] = {}
        for k, v in parse_qs(parts.query, keep_blank_values=True).items():
            query[k] = v[0] if len(v) == 1 else v

        route = self._match(method, parts.path)
        status, response, close = 404, {"error": "no route"}, False
        if route is not None:
            status = int(route.get("status", 200))
            response = route.get("body", {})
            close = bool(route.get("close"))
            if route.get("echo_turns") in ("accepted", "rejected") and isinstance(body, dict):
                results = []
                for item in body.get("turns", []):
                    if isinstance(item, dict):
                        result = {"turn": item.get("turn"), "result": route["echo_turns"]}
                        if route.get("echo_session_id"):
                            result["session_id"] = item.get("session_id")
                        results.append(result)
                response = {"results": results}

        # 届いたときに記録する（delay_ms で待たせている間に呼び手が諦めても、その手順の要求として残るように）
        record = {"method": method, "path": parts.path, "query": query, "body": body,
                  "status": 0 if close else status, "response": None if close else response}
        with self._lock:
            self._requests.append(record)
            if self._log_path is not None:
                line: dict[str, Any] = {"method": method, "path": parts.path, "status": record["status"]}
                if self._context_file is not None:
                    line["t"] = time.time_ns()
                    try:
                        line["context"] = json.loads(self._context_file.read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        line["context"] = None
                with self._log_path.open("a", encoding="utf-8") as f:
                    f.write(json.dumps(line, ensure_ascii=False) + "\n")
        delay = route.get("delay_ms") if route is not None else None
        if delay:
            time.sleep(float(delay) / 1000)
        if close:
            h.close_connection = True
            try:
                h.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            return
        # 本物（Hono の c.json）と同じ詰めた JSON で返す（bin/isac は "total_memories":[0-9]* のように詰めた形を grep する）
        data = response.encode("utf-8") if isinstance(response, str) else \
            json.dumps(response, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        try:
            h.send_response(status)
            h.send_header("Content-Type", "text/plain; charset=utf-8" if isinstance(response, str) else "application/json")
            h.send_header("Content-Length", str(len(data)))
            h.end_headers()
            if method != "HEAD":
                h.wfile.write(data)
        except OSError:  # 呼び手が待ちきれずに切った（delay_ms の試験）
            pass

    @staticmethod
    def _read_body(h: BaseHTTPRequestHandler) -> bytes:
        if "chunked" in (h.headers.get("Transfer-Encoding") or "").lower():
            out = b""
            while True:
                size = int((h.rfile.readline().strip() or b"0").split(b";")[0], 16)
                if size == 0:
                    h.rfile.readline()
                    return out
                out += h.rfile.read(size)
                h.rfile.readline()
        length = int(h.headers.get("Content-Length") or 0)
        return h.rfile.read(length) if length > 0 else b""


def main() -> None:
    """単独で動かす（URL を標準出力の 1 行目に出し、SIGTERM か SIGINT まで動く）。"""
    ap = argparse.ArgumentParser(description="ISAC 再生用の Memory Service スタブ")
    ap.add_argument("--port", type=int, default=0, help="待ち受けるポート（0 で空きを選ぶ。ここでは使わず、常に空きを選ぶ）")
    ap.add_argument("--routes", required=True, help="ルートの表（JSON の配列）のファイル")
    ap.add_argument("--log", default=None, help="要求の記録（1 行 1 件の JSON）の足し先")
    ap.add_argument("--context-file", default=None, help="要求ごとに読み、記録の context に入れる JSON のファイル")
    args = ap.parse_args()
    routes = json.loads(Path(args.routes).read_text(encoding="utf-8"))
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    with StubServer(routes, log_path=args.log, context_file=args.context_file) as s:
        print(s.url, flush=True)
        stop.wait()


if __name__ == "__main__":
    main()

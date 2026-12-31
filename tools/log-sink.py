#!/usr/bin/env python3
"""Replay 12 remote log sink.

Accepts JSON log batches from the Replay 12 app (POST /log) and appends one
JSONL record per entry to /home/jon/replay12-logs/replay12-<date>.jsonl.
GET /health returns {"ok": true}.
"""

import json
import os
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", "8787"))
LOG_DIR = os.environ.get("LOG_DIR", "/home/jon/replay12-logs")
BUNDLE_DIR = os.environ.get("BUNDLE_DIR", "/home/jon/replay12-bundles")
os.makedirs(LOG_DIR, exist_ok=True)
os.makedirs(BUNDLE_DIR, exist_ok=True)


class Handler(BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")

    def _send(self, code, body=b"", ctype="application/json"):
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_OPTIONS(self):
        self._send(204)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path.startswith("/health"):
            self._send(200, b'{"ok":true}')
            return
        if path.startswith("/bundle/"):
            name = os.path.basename(path)
            if not (name == "latest.json" or name.endswith(".zip")):
                self._send(404, b'{"error":"not found"}')
                return
            fp = os.path.join(BUNDLE_DIR, name)
            if not os.path.isfile(fp):
                self._send(404, b'{"error":"bundle not found"}')
                return
            ctype = "application/json" if name.endswith(".json") else "application/zip"
            try:
                with open(fp, "rb") as f:
                    data = f.read()
            except Exception as e:  # noqa: BLE001
                self._send(500, json.dumps({"error": str(e)}).encode())
                return
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", ctype)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        self._send(404, b'{"error":"not found"}')

    def do_POST(self):
        if not self.path.startswith("/log"):
            self._send(404, b'{"error":"not found"}')
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 2_000_000:
                raise ValueError("bad length")
            data = json.loads(self.rfile.read(length).decode("utf-8", "replace"))
        except Exception as e:  # noqa: BLE001
            self._send(400, json.dumps({"error": str(e)}).encode())
            return

        now = datetime.now(timezone.utc).isoformat()
        day = datetime.now().strftime("%Y-%m-%d")
        path = os.path.join(LOG_DIR, f"replay12-{day}.jsonl")
        entries = data.get("entries") or []
        device = {
            k: data.get(k)
            for k in ("deviceId", "appVersion", "platform", "userAgent", "context")
        }
        try:
            with open(path, "a", encoding="utf-8") as f:
                for e in entries:
                    f.write(
                        json.dumps(
                            {
                                "receivedAt": now,
                                "clientIp": self.client_address[0],
                                **device,
                                **e,
                            },
                            ensure_ascii=False,
                        )
                        + "\n"
                    )
        except Exception as e:  # noqa: BLE001
            self._send(500, json.dumps({"error": str(e)}).encode())
            return
        self._send(200, b'{"ok":true}')

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()

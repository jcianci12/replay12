#!/usr/bin/env python3
"""Replay 12 remote log sink.

Accepts JSON log batches from the Replay 12 app (POST /log) and appends one
JSONL record per entry to /home/jon/replay12-logs/replay12-<date>.jsonl.
GET /health returns {"ok": true}.
"""

import json
import os
import secrets
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

PORT = int(os.environ.get("PORT", "8787"))
LOG_DIR = os.environ.get("LOG_DIR", "/home/jon/replay12-logs")
BUNDLE_DIR = os.environ.get("BUNDLE_DIR", "/home/jon/replay12-bundles")
os.makedirs(LOG_DIR, exist_ok=True)
os.makedirs(BUNDLE_DIR, exist_ok=True)

# ---------------- "Jog" sync rooms (listen together) ----------------
JOG_COND = threading.Condition()
JOG_ROOMS = {}
JOG_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"


def _jog_public(room):
    return {
        "version": room["version"],
        "state": room["state"],
        "peers": len(room["peers"]),
        "serverTime": time.time(),
    }


def _jog_new_code():
    while True:
        code = "".join(secrets.choice(JOG_CODE_ALPHABET) for _ in range(5))
        if code not in JOG_ROOMS:
            return code


def _jog_cleanup(now):
    for code in list(JOG_ROOMS.keys()):
        room = JOG_ROOMS[code]
        # drop peers we have not heard from for 90 s; drop empty rooms
        for pid, info in list(room["peers"].items()):
            if now - info.get("lastSeen", 0) > 90:
                room["peers"].pop(pid, None)
        if not room["peers"]:
            JOG_ROOMS.pop(code, None)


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

    def _handle_jog(self, path, data):
        now = time.time()
        if path == "/jog/create":
            name = str(data.get("name") or "Host")[:40]
            pid = secrets.token_hex(6)
            with JOG_COND:
                _jog_cleanup(now)
                code = _jog_new_code()
                JOG_ROOMS[code] = {
                    "version": 0,
                    "state": None,
                    "peers": {pid: {"name": name, "lastSeen": now}},
                    "created": now,
                }
                payload = {"room": code, "peerId": pid, **_jog_public(JOG_ROOMS[code])}
            self._send(200, json.dumps(payload).encode())
            return
        if path == "/jog/join":
            code = str(data.get("room") or "").upper().strip()
            name = str(data.get("name") or "Guest")[:40]
            pid = secrets.token_hex(6)
            with JOG_COND:
                _jog_cleanup(now)
                room = JOG_ROOMS.get(code)
                if not room:
                    self._send(404, json.dumps({"error": "room not found"}).encode())
                    return
                room["peers"][pid] = {"name": name, "lastSeen": now}
                JOG_COND.notify_all()
                payload = {"room": code, "peerId": pid, **_jog_public(room)}
            self._send(200, json.dumps(payload).encode())
            return
        if path == "/jog/action":
            code = str(data.get("room") or "").upper().strip()
            pid = str(data.get("peerId") or "")
            action = str(data.get("action") or "").strip()
            if not code or not action:
                self._send(400, b'{"error":"room and action required"}')
                return
            try:
                pos = float(data.get("position", 0))
            except (TypeError, ValueError):
                pos = 0.0
            if not (0 <= pos < 86_400_000):
                pos = 0.0
            with JOG_COND:
                room = JOG_ROOMS.get(code)
                if not room:
                    self._send(404, json.dumps({"error": "room not found"}).encode())
                    return
                if pid and pid in room["peers"]:
                    room["peers"][pid]["lastSeen"] = now
                elif pid:
                    room["peers"][pid] = {"name": "Guest", "lastSeen": now}
                room["version"] += 1
                state = {
                    "action": action,
                    "trackId": str(data.get("trackId") or ""),
                    "position": pos,
                    "playing": bool(data.get("playing")),
                    "peerId": pid,
                    "serverTime": time.time(),
                    "version": room["version"],
                }
                room["state"] = state
                JOG_COND.notify_all()
                payload = _jog_public(room)
            self._send(200, json.dumps(payload).encode())
            return
        if path == "/jog/leave":
            code = str(data.get("room") or "").upper().strip()
            pid = str(data.get("peerId") or "")
            with JOG_COND:
                room = JOG_ROOMS.get(code)
                if room:
                    room["peers"].pop(pid, None)
                    _jog_cleanup(now)
                    JOG_COND.notify_all()
            self._send(200, b'{"ok":true}')
            return
        self._send(404, b'{"error":"unknown jog endpoint"}')

    def do_OPTIONS(self):
        self._send(204)

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path.startswith("/health"):
            self._send(200, b'{"ok":true}')
            return
        if path == "/jog/state":
            qs = parse_qs(parsed.query)
            code = (qs.get("room") or [""])[0].upper()
            peer = (qs.get("peer") or [""])[0]
            try:
                since = int((qs.get("since") or ["0"])[0])
            except ValueError:
                since = 0
            try:
                wait = float((qs.get("wait") or ["20"])[0])
            except ValueError:
                wait = 20.0
            wait = max(0.0, min(wait, 25.0))
            deadline = time.time() + wait
            with JOG_COND:
                room = JOG_ROOMS.get(code)
                if not room:
                    self._send(404, json.dumps({"error": "room not found"}).encode())
                    return
                if peer and peer in room["peers"]:
                    room["peers"][peer]["lastSeen"] = time.time()
                while (
                    code in JOG_ROOMS
                    and JOG_ROOMS[code]["version"] <= since
                    and time.time() < deadline
                ):
                    JOG_COND.wait(timeout=min(1.0, max(0.05, deadline - time.time())))
                    if peer and peer in JOG_ROOMS.get(code, {}).get("peers", {}):
                        JOG_ROOMS[code]["peers"][peer]["lastSeen"] = time.time()
                    _jog_cleanup(time.time())
                room = JOG_ROOMS.get(code)
                if not room:
                    self._send(404, json.dumps({"error": "room closed"}).encode())
                    return
                if peer and peer in room["peers"]:
                    room["peers"][peer]["lastSeen"] = time.time()
                payload = _jog_public(room)
            self._send(200, json.dumps(payload).encode())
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
        parsed = urlparse(self.path)
        path = parsed.path
        if path.startswith("/jog/"):
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 200_000:
                    raise ValueError("bad length")
                data = json.loads(self.rfile.read(length).decode("utf-8", "replace"))
            except Exception as e:  # noqa: BLE001
                self._send(400, json.dumps({"error": str(e)}).encode())
                return
            self._handle_jog(path, data)
            return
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

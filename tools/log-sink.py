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

# ---------------- Watch inbox: phone -> watch track hand-off ----------------
# The iPhone app uploads a track here ("Send to watch"); the watch app polls
# /watch/list, downloads /watch/audio/<id>, saves the file locally and calls
# /watch/ack/<id>. Everything lives in RAM and expires, like the Jog buffers.
WATCH_COND = threading.Condition()
WATCH_INBOX = {}
WATCH_TOKEN = os.environ.get("WATCH_TOKEN", "r12w-9f3c7a2e5b1d4c6f")
WATCH_MAX_BYTES = 200 * 1024 * 1024
WATCH_TTL = 12 * 3600


def _watch_cleanup(now):
    total = 0
    for k in list(WATCH_INBOX.keys()):
        item = WATCH_INBOX[k]
        if now - item["added"] > WATCH_TTL:
            WATCH_INBOX.pop(k, None)
            continue
        total += len(item["data"])
    # Oldest first when over the cap
    for k in sorted(list(WATCH_INBOX.keys()), key=lambda x: WATCH_INBOX[x]["added"]):
        if total <= WATCH_MAX_BYTES:
            break
        total -= len(WATCH_INBOX.pop(k)["data"])


def _watch_ok(query, headers):
    if not WATCH_TOKEN:
        return True
    tok = (
        (parse_qs(query).get("token") or [""])[0] or headers.get("X-Watch-Token") or ""
    )
    return tok == WATCH_TOKEN


def _watch_public(item):
    return {
        "id": item["id"],
        "title": item.get("title", ""),
        "artist": item.get("artist", ""),
        "album": item.get("album", ""),
        "durationMs": item.get("durationMs", 0),
        "size": len(item["data"]),
        "added": item["added"],
    }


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


def _jog_check_secret(room, peer, secret):
    info = room["peers"].get(peer) if room else None
    return bool(info and secret and info.get("secret") == secret)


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
        self.send_header(
            "Access-Control-Allow-Headers",
            "Content-Type, Range, X-Jog-Peer, X-Jog-Secret",
        )
        self.send_header("Access-Control-Allow-Methods", "POST, PUT, GET, OPTIONS")

    def _send(self, code, body=b"", ctype="application/json"):
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _send_media(self, data, ctype):
        """Serve a transient relay buffer with HTTP Range support."""
        rng = self.headers.get("Range") or ""
        start, end = 0, len(data) - 1
        status = 200
        m = None
        if rng.startswith("bytes="):
            m = rng[6:].split(",")[0].strip()
        if m and "-" in m:
            a, b = m.split("-", 1)
            try:
                if a == "":
                    start = max(0, len(data) - int(b))
                else:
                    start = int(a)
                    end = int(b) if b else len(data) - 1
            except ValueError:
                start, end = 0, len(data) - 1
            start = max(0, min(start, len(data) - 1))
            end = max(start, min(end, len(data) - 1))
            status = 206
        chunk = data[start : end + 1]
        self.send_response(status)
        self._cors()
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{len(data)}")
        self.send_header("Content-Length", str(len(chunk)))
        self.end_headers()
        try:
            self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _handle_jog_upload(self, kind, code, track):
        max_bytes = 60 * 1024 * 1024 if kind == "audio" else 2 * 1024 * 1024
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > max_bytes:
            self._send(
                413, json.dumps({"error": "bad size", "max": max_bytes}).encode()
            )
            return
        peer = self.headers.get("X-Jog-Peer") or ""
        secret = self.headers.get("X-Jog-Secret") or ""
        ctype = self.headers.get("Content-Type") or (
            "audio/mpeg" if kind == "audio" else "image/jpeg"
        )
        payload = self.rfile.read(length)
        now = time.time()
        with JOG_COND:
            room = JOG_ROOMS.get(code)
            if not room:
                self._send(404, b'{"error":"room not found"}')
                return
            if not _jog_check_secret(room, peer, secret):
                self._send(403, b'{"error":"bad peer secret"}')
                return
            room[kind] = {
                "id": track,
                "data": payload,
                "contentType": ctype.split(";")[0],
                "lastSeen": now,
            }
            room["peers"][peer]["lastSeen"] = now
            JOG_COND.notify_all()
        self._send(200, json.dumps({"ok": True, "size": len(payload)}).encode())

    def _handle_jog(self, path, data):
        now = time.time()
        if path == "/jog/create":
            name = str(data.get("name") or "Host")[:40]
            pid = secrets.token_hex(6)
            secret = secrets.token_hex(10)
            with JOG_COND:
                _jog_cleanup(now)
                code = _jog_new_code()
                JOG_ROOMS[code] = {
                    "version": 0,
                    "state": None,
                    "peers": {pid: {"name": name, "lastSeen": now, "secret": secret}},
                    "audio": None,
                    "art": None,
                    "created": now,
                }
                payload = {
                    "room": code,
                    "peerId": pid,
                    "secret": secret,
                    **_jog_public(JOG_ROOMS[code]),
                }
            self._send(200, json.dumps(payload).encode())
            return
        if path == "/jog/join":
            code = str(data.get("room") or "").upper().strip()
            name = str(data.get("name") or "Guest")[:40]
            pid = secrets.token_hex(6)
            secret = secrets.token_hex(10)
            with JOG_COND:
                _jog_cleanup(now)
                room = JOG_ROOMS.get(code)
                if not room:
                    self._send(404, json.dumps({"error": "room not found"}).encode())
                    return
                room["peers"][pid] = {"name": name, "lastSeen": now, "secret": secret}
                JOG_COND.notify_all()
                payload = {
                    "room": code,
                    "peerId": pid,
                    "secret": secret,
                    **_jog_public(room),
                }
            self._send(200, json.dumps(payload).encode())
            return
        if path == "/jog/action":
            code = str(data.get("room") or "").upper().strip()
            pid = str(data.get("peerId") or "")
            secret = str(data.get("secret") or "")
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
            meta = data.get("meta") if isinstance(data.get("meta"), dict) else None
            with JOG_COND:
                room = JOG_ROOMS.get(code)
                if not room:
                    self._send(404, json.dumps({"error": "room not found"}).encode())
                    return
                if not _jog_check_secret(room, pid, secret):
                    self._send(403, b'{"error":"bad peer secret"}')
                    return
                room["peers"][pid]["lastSeen"] = now
                track_id = str(data.get("trackId") or "")
                room["version"] += 1
                state = {
                    "action": action,
                    "trackId": track_id,
                    "position": pos,
                    "playing": bool(data.get("playing")),
                    "peerId": pid,
                    "meta": meta,
                    "hasArt": bool(
                        room.get("art") and room["art"].get("id") == track_id
                    ),
                    "serverTime": time.time(),
                    "version": room["version"],
                }
                # Transient buffers: drop the moment the track changes, or when an
                # action carries no track. A stop keeps them: a listener pressing
                # stop used to wipe the host's audio, and a resume reuses the buffer.
                if action == "stop":
                    pass
                elif not track_id:
                    room["audio"] = None
                    room["art"] = None
                else:
                    if room.get("audio") and room["audio"].get("id") != track_id:
                        room["audio"] = None
                    if room.get("art") and room["art"].get("id") != track_id:
                        room["art"] = None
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
        if path in ("/jog", "/jog/"):
            # Landing page for QR / share links: https://sync.tekonline.com.au/jog?room=CODE
            qs = parse_qs(parsed.query)
            room = (qs.get("room") or [""])[0].upper()
            room = "".join(c for c in room if c.isalnum())[:8]
            link = "replay12://jog?room=" + room
            page = f"""<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Replay 12 Jog</title>
<style>body{{font-family:-apple-system,Segoe UI,Arial,sans-serif;background:#0d2137;color:#eaf3fc;text-align:center;padding:40px 16px}}
a.btn{{display:inline-block;margin-top:16px;padding:12px 22px;background:#2a6fb0;color:#fff;border-radius:8px;text-decoration:none;font-weight:600}}
code{{font-size:22px;letter-spacing:3px}}</style>
<script>var room="{room}"; if(room){{setTimeout(function(){{location.href="replay12://jog?room="+encodeURIComponent(room);}},150);}}</script>
</head><body>
<h1>Replay 12 &mdash; Jog</h1>
<p>{"Opening Replay 12 to join room <code>" + room + "</code>&hellip;" if room else "No room code in this link."}</p>
<a class="btn" href="{link}">Open Replay 12</a>
<p style="margin-top:24px;color:#9fb6cc">No app yet? Enter room code <b>{room}</b> in Replay 12 &rarr; Jog &rarr; Join.</p>
</body></html>"""
            body = page.encode("utf-8")
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path.startswith("/jog/audio/") or path.startswith("/jog/art/"):
            parts = path.strip("/").split("/")
            # /jog/audio/<room>/<track> or /jog/art/<room>/<track>
            if len(parts) != 4:
                self._send(404, b'{"error":"not found"}')
                return
            kind, code, track = parts[1], parts[2].upper(), parts[3]
            with JOG_COND:
                room = JOG_ROOMS.get(code)
                item = room.get(kind) if room else None
                if not room or not item or item.get("id") != track:
                    self._send(404, b'{"error":"no audio"}')
                    return
                item["lastSeen"] = time.time()
                data = item["data"]
                ctype = item.get("contentType") or (
                    "audio/mpeg" if kind == "audio" else "image/jpeg"
                )
                self._send_media(data, ctype)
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
        if path == "/watch/list":
            qs = parse_qs(parsed.query)
            if not _watch_ok(parsed.query, self.headers):
                self._send(403, b'{"error":"bad token"}')
                return
            now = time.time()
            with WATCH_COND:
                _watch_cleanup(now)
                items = [
                    _watch_public(v)
                    for v in sorted(WATCH_INBOX.values(), key=lambda x: x["added"])
                ]
            self._send(200, json.dumps({"items": items}).encode())
            return
        if path.startswith("/watch/audio/"):
            wid = path[len("/watch/audio/") :]
            if not _watch_ok(parsed.query, self.headers):
                self._send(403, b'{"error":"bad token"}')
                return
            with WATCH_COND:
                _watch_cleanup(time.time())
                item = WATCH_INBOX.get(wid)
                if not item:
                    self._send(404, b'{"error":"not found"}')
                    return
                data = item["data"]
                ctype = item.get("ctype") or "audio/mpeg"
                self._send_media(data, ctype)
            return
        if path.startswith("/watch/ack/"):
            # The watch acks with a plain GET after downloading (URLSession.data(from:)).
            # POST is accepted too, further down.
            wid = path[len("/watch/ack/") :]
            if not _watch_ok(parsed.query, self.headers):
                self._send(403, b'{"error":"bad token"}')
                return
            with WATCH_COND:
                WATCH_INBOX.pop(wid, None)
            self._send(200, b'{"ok":true}')
            return
        if path == "/ratings.json":
            # Song ratings imported from the Windows Media Player 12 library database
            # (wmdb User.Rating, 0-99), keyed by Jellyfin item id. Replaced by upload.
            fp = os.path.join(BUNDLE_DIR, "ratings.json")
            if not os.path.isfile(fp):
                self._send(404, b'{"error":"ratings not found"}')
                return
            try:
                with open(fp, "rb") as f:
                    data = f.read()
            except Exception as e:  # noqa: BLE001
                self._send(500, json.dumps({"error": str(e)}).encode())
                return
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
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
        if path.startswith("/watch/send/"):
            wid = path[len("/watch/send/") :]
            if not _watch_ok(parsed.query, self.headers):
                self._send(403, b'{"error":"bad token"}')
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                length = 0
            if length <= 0 or length > 60 * 1024 * 1024:
                self._send(413, b'{"error":"bad size"}')
                return
            payload = self.rfile.read(length)
            qs = parse_qs(parsed.query)

            def qs1(name):
                return (qs.get(name) or [""])[0]

            try:
                dur = int(qs1("durationMs") or 0)
            except ValueError:
                dur = 0
            now = time.time()
            with WATCH_COND:
                WATCH_INBOX[wid] = {
                    "id": wid,
                    "title": qs1("title"),
                    "artist": qs1("artist"),
                    "album": qs1("album"),
                    "durationMs": dur,
                    "ctype": self.headers.get("Content-Type") or "audio/mpeg",
                    "data": payload,
                    "added": now,
                }
                _watch_cleanup(now)
            self._send(200, json.dumps({"ok": True, "size": len(payload)}).encode())
            return
        if path.startswith("/watch/ack/"):
            wid = path[len("/watch/ack/") :]
            if not _watch_ok(parsed.query, self.headers):
                self._send(403, b'{"error":"bad token"}')
                return
            with WATCH_COND:
                WATCH_INBOX.pop(wid, None)
            self._send(200, b'{"ok":true}')
            return
        if path.startswith("/jog/audio/") or path.startswith("/jog/art/"):
            parts = path.strip("/").split("/")
            if len(parts) != 4:
                self._send(404, b'{"error":"not found"}')
                return
            self._handle_jog_upload(parts[1], parts[2].upper(), parts[3])
            return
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

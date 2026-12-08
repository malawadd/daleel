"""Local classification worker for the Daleel supplier example."""

from argparse import ArgumentParser
from contextlib import closing
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
from secrets import compare_digest
import sqlite3


PATH = "/v1/supplier-work"
COMPLETION_PATH = PATH + "/completion"
DIGEST_HEADER = "X-Daleel-Request-SHA256"
MAX_BODY = 73_728
SCOPE = ("tenantId", "routeId", "action", "requestId")
HEX_DIGEST = re.compile(r"[a-f0-9]{64}")
REFERENCE_FIELDS = ("ticketId", "conversationId", "issueId", "resourceId")
SUPPORT_ID = re.compile(r"[A-Za-z0-9._:-]{1,96}")
RESOURCE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")


def canonical(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def classify(job):
    if not isinstance(job, dict):
        raise ValueError("A work reference is required")
    field = next((field for field in REFERENCE_FIELDS if field in job), None)
    reference = job.get(field)
    pattern = RESOURCE_ID if field == "resourceId" else SUPPORT_ID
    if not isinstance(reference, str) or not pattern.fullmatch(reference):
        raise ValueError("Invalid work reference")
    return "delivery" if job.get("category") == "delivery" else "general"


def complete(database, key, body, raw):
    fingerprint = sha256(canonical(body)).hexdigest()
    request_digest = sha256(raw).hexdigest()
    classification = classify(body["job"])
    with closing(sqlite3.connect(database, timeout=2)) as connection:
        connection.execute("PRAGMA synchronous = FULL")
        connection.execute("PRAGMA foreign_keys = ON")
        with connection:
            inserted = connection.execute(
                "INSERT INTO completed VALUES (?, ?, ?) ON CONFLICT(idempotency_key) DO NOTHING",
                (key, fingerprint, classification),
            )
            if inserted.rowcount == 1:
                connection.execute("INSERT INTO completion_digests VALUES (?, ?, ?)", (key, request_digest, fingerprint))
            stored = connection.execute("SELECT fingerprint FROM completed WHERE idempotency_key = ?", (key,)).fetchone()
            return stored[0] == fingerprint


def handler(database, token):
    class Worker(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(3)
            super().setup()

        def log_message(self, *_args):
            pass

        def reply(self, status, key=None, digest=None):
            self.send_response(status)
            if key is not None:
                self.send_header("Idempotency-Key", key)
            if digest is not None:
                self.send_header(DIGEST_HEADER, digest)
            if status != 204:
                self.send_header("Content-Length", "0")
            self.end_headers()

        def authorized(self):
            return compare_digest(self.headers.get("Authorization", "").encode(), b"Bearer " + token)

        def do_GET(self):
            if self.path != COMPLETION_PATH:
                return self.reply(404)
            if not self.authorized():
                return self.reply(401)
            key = self.headers.get("Idempotency-Key", "")
            digest = self.headers.get(DIGEST_HEADER, "")
            if not HEX_DIGEST.fullmatch(key) or not HEX_DIGEST.fullmatch(digest):
                return self.reply(400)
            try:
                address = database.resolve().as_uri() + "?mode=ro"
                with closing(sqlite3.connect(address, uri=True, timeout=1)) as connection:
                    found = connection.execute(
                        """SELECT 1 FROM completion_digests AS saved
                        JOIN completed AS job ON job.idempotency_key = saved.idempotency_key AND job.fingerprint = saved.fingerprint
                        WHERE saved.idempotency_key = ? AND saved.request_digest = ?""", (key, digest)
                    ).fetchone()
            except sqlite3.Error:
                return self.reply(503)
            return self.reply(204, key, digest) if found else self.reply(404)

        def do_POST(self):
            if self.path != PATH:
                return self.reply(404)
            if not self.authorized():
                return self.reply(401)
            if self.headers.get("Content-Type") != "application/json" or self.headers.get("Transfer-Encoding"):
                return self.reply(400)
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 1 <= length <= MAX_BODY:
                    return self.reply(413)
                raw = self.rfile.read(length)
                if len(raw) != length:
                    return self.reply(400)
                body = json.loads(raw)
                if not isinstance(body, dict) or set(body) != {*SCOPE, "job"}:
                    return self.reply(400)
                if any(not isinstance(body[name], str) or not re.fullmatch(r"[\x21-\x7e]{1,256}", body[name]) for name in SCOPE):
                    return self.reply(400)
                key = sha256(canonical([body[name] for name in SCOPE])).hexdigest()
                if self.headers.get("Idempotency-Key") != key:
                    return self.reply(400)
                if body["action"] != "classify-ticket":
                    return self.reply(422)
                confirmed = complete(database, key, body, raw)
            except (ValueError, RecursionError, TimeoutError):
                return self.reply(400)
            except sqlite3.Error:
                return self.reply(503)
            return self.reply(204, key) if confirmed else self.reply(409)

    return Worker


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=7758)
    parser.add_argument("--database", type=Path, required=True)
    args = parser.parse_args()
    token = os.environ.get("DALEEL_SUPPLIER_WORKER_TOKEN", "")
    if not re.fullmatch(r"[A-Za-z0-9._~-]{16,256}", token):
        parser.error("Set DALEEL_SUPPLIER_WORKER_TOKEN to a dedicated worker credential")
    if not 0 <= args.port <= 65535:
        parser.error("Choose a valid local port")
    args.database.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(args.database)) as connection:
        connection.execute("PRAGMA journal_mode = WAL")
        connection.executescript("""
            CREATE TABLE IF NOT EXISTS completed (
                idempotency_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, classification TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS completion_digests (
                idempotency_key TEXT PRIMARY KEY REFERENCES completed(idempotency_key),
                request_digest TEXT NOT NULL, fingerprint TEXT NOT NULL
            );
        """)
    with ThreadingHTTPServer(("127.0.0.1", args.port), handler(args.database, token.encode())) as server:
        print(f"http://127.0.0.1:{server.server_port}{PATH}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()

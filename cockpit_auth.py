"""Single-owner cockpit authentication for the TLS gateway."""
from collections import deque
from contextlib import closing
import hashlib
from pathlib import Path
import re
import secrets
import sqlite3
import subprocess
import threading
import time

from flask import abort, g, redirect, render_template, request
from werkzeug.security import check_password_hash, generate_password_hash

COOKIE = "__Host-F450"
MONTH = 30 * 86400
LEGACY = Path("/etc/farmdrone/users")

MIN_PASSWORD_LENGTH = 6
PASSWORD_HASH_METHOD = "pbkdf2:sha256:600000"
MAX_AUTH_ATTEMPTS = 6
RATE_LIMIT_WINDOW_SECONDS = 60
EPHEMERAL_SESSION_SECONDS = 43200
STREAM_AUTH_INTERVAL_SECONDS = 2
MAX_FORM_BYTES = 4096
MAX_FIELD_LENGTH = 256
SESSION_TOKEN_BYTES = 32
OPENSSL_TIMEOUT_SECONDS = 4
USERNAME_PATTERN = re.compile(r"[A-Za-z0-9_.-]{1,40}")


def bootstrap_ok(password):
    """Verify the legacy nginx APR1 credential strictly until an owner account exists."""
    user, stored = LEGACY.read_text().splitlines()[0].split(":", 1)
    if user != "farmer" or not stored.startswith("$apr1$") or "\n" in password or "\r" in password:
        return False

    salt = stored.split("$")[2]
    result = subprocess.run(
        ["openssl", "passwd", "-apr1", "-salt", salt, "-stdin"],
        input=password + "\n",
        text=True,
        capture_output=True,
        timeout=OPENSSL_TIMEOUT_SECONDS,
    )
    return result.returncode == 0 and secrets.compare_digest(result.stdout.strip(), stored)


def fingerprint(token):
    """Hash a bearer cookie token into its fixed-length SHA-256 database key."""
    return hashlib.sha256(token.encode()).digest()


def _init_auth_db(path):
    """Create the owner and session SQLite tables with strict file permissions."""
    with closing(sqlite3.connect(path)) as db:
        path.chmod(0o600)
        db.executescript(
            """
            CREATE TABLE IF NOT EXISTS owner(id INTEGER PRIMARY KEY CHECK(id=1), name TEXT, verifier TEXT);
            CREATE TABLE IF NOT EXISTS sessions(digest BLOB PRIMARY KEY, expires INTEGER NOT NULL);
            """
        )


def _prune_and_check_attempts(attempts, now_monotonic):
    """Expire old auth failures and return True if the caller hit the rate limit."""
    cutoff = now_monotonic - RATE_LIMIT_WINDOW_SECONDS
    while attempts and attempts[0] < cutoff:
        attempts.popleft()

    return len(attempts) >= MAX_AUTH_ATTEMPTS


def _logout_response(db):
    """Delete the current cookie session from SQLite and clear the browser cookie."""
    digest = fingerprint(request.cookies.get(COOKIE, ""))
    db.execute("DELETE FROM sessions WHERE digest=?", (digest,))
    reply = redirect("/", 303)
    reply.delete_cookie(COOKIE, secure=True, httponly=True, samesite="Lax")
    return reply


def _issue_session_response(db, now_epoch, remember):
    """Persist a new session token and redirect authenticated users to Flight deck."""
    token = secrets.token_urlsafe(SESSION_TOKEN_BYTES)
    ttl = MONTH if remember else EPHEMERAL_SESSION_SECONDS
    db.execute("DELETE FROM sessions WHERE expires<=?", (now_epoch,))
    db.execute("INSERT INTO sessions VALUES(?,?)", (fingerprint(token), now_epoch + ttl))

    reply = redirect("/#flight", 303)
    reply.set_cookie(
        COOKIE,
        token,
        max_age=MONTH if remember else None,
        secure=True,
        httponly=True,
        samesite="Lax",
        path="/",
    )
    return reply


def _save_owner_credentials(db, owner, form_data, name, password):
    """Verify legacy/current credentials, validate new credentials, and invalidate prior sessions."""
    old_password = form_data.get("current", "")
    verified = check_password_hash(owner[1], old_password) if owner else bootstrap_ok(old_password)
    if not verified:
        return "Check your current cockpit password.", 401

    if not USERNAME_PATTERN.fullmatch(name):
        return "Use letters, numbers, dots, underscores or dashes.", 400

    if len(password) < MIN_PASSWORD_LENGTH or password != form_data.get("confirm") or password == old_password:
        return "Choose a different password of at least 6 characters and repeat it exactly.", 400

    verifier = generate_password_hash(password, method=PASSWORD_HASH_METHOD)
    db.execute("INSERT OR REPLACE INTO owner VALUES(1,?,?)", (name, verifier))
    db.execute("DELETE FROM sessions")
    return None


def install(app, directory):
    """Attach TLS authentication hooks and /account routes to the Flask app."""
    path = Path(directory) / "cockpit.sqlite3"
    lock = threading.Lock()
    attempts = deque()
    _init_auth_db(path)

    def current(token=None):
        """Return the signed-in owner username for a valid unexpired session cookie, or None."""
        if token is None:
            token = request.cookies.get(COOKIE, "")
        if not token:
            return None

        with closing(sqlite3.connect(path)) as db:
            row = db.execute(
                "SELECT name FROM owner JOIN sessions ON digest=? WHERE expires>?",
                (fingerprint(token), time.time()),
            ).fetchone()
            return row[0] if row else None

    @app.before_request
    def guard():
        """Enforce localhost proxy, same-origin mutations, and active session cookies on TLS."""
        if request.headers.get("X-Forwarded-Proto") != "https":
            return

        if request.remote_addr != "127.0.0.1":
            abort(403)

        if request.method not in ("GET", "HEAD") and request.headers.get("Origin") != "https://" + request.host:
            abort(403)

        g.pilot = current()
        if request.path == "/account":
            return

        if not g.pilot:
            if request.path == "/" and request.method in ("GET", "HEAD"):
                return account()
            abort(401)

    def protected_stream(chunks, token):
        """Abort an active MJPEG stream promptly if its session expires or is revoked."""
        next_check = 0
        try:
            for chunk in chunks:
                if time.monotonic() >= next_check:
                    if not current(token):
                        break
                    next_check = time.monotonic() + STREAM_AUTH_INTERVAL_SECONDS
                yield chunk
        finally:
            if hasattr(chunks, "close"):
                chunks.close()

    @app.after_request
    def private(response):
        """Prevent caching of TLS responses and wrap live streams in session checks."""
        if request.headers.get("X-Forwarded-Proto") == "https":
            if response.is_streamed and getattr(g, "pilot", None):
                response.response = protected_stream(response.response, request.cookies[COOKIE])
            response.headers["Cache-Control"] = "private, no-store"

        return response

    @app.route("/account", methods=["GET", "POST"])
    def account():
        """Render or process first-time account setup, sign-in, password updates, and sign-out."""
        if not hasattr(g, "pilot"):
            abort(404)

        if request.method == "POST":
            invalid_post = (
                request.mimetype != "application/x-www-form-urlencoded"
                or not 0 < (request.content_length or 0) <= MAX_FORM_BYTES
            )
            if invalid_post:
                abort(400)

        with lock, closing(sqlite3.connect(path)) as db, db:
            owner = db.execute("SELECT name,verifier FROM owner").fetchone()
            editing = bool(current())
            return _process_account_request(db, owner, editing, attempts)

    return current


def _render_account_form(owner, editing, error="", status_code=200):
    """Render the setup, sign-in, or edit-password HTML page."""
    return (
        render_template(
            "account.html",
            setup=not owner,
            editing=editing,
            username=owner[0] if editing else "",
            error=error,
        ),
        status_code,
    )


def _process_account_request(db, owner, editing, attempts):
    """Handle GET rendering and POST credential transitions under the auth lock."""
    if request.method != "POST":
        return _render_account_form(owner, editing)

    data = request.form
    if data.get("action") == "logout":
        return _logout_response(db)

    expected_action = "edit" if editing else ("login" if owner else "setup")
    if data.get("action") != expected_action:
        return _render_account_form(owner, editing, "Account status changed. Please try again.", 409)

    monotonic_now = time.monotonic()
    if _prune_and_check_attempts(attempts, monotonic_now):
        return _render_account_form(owner, editing, "Too many attempts. Try again in a minute.", 429)

    name = data.get("username", "").strip()
    password = data.get("password", "")
    if max(map(len, (password, data.get("current", ""), name))) > MAX_FIELD_LENGTH:
        return _render_account_form(owner, editing, "Entry too long.", 400)

    attempts.append(monotonic_now)
    if not owner or editing:
        failure = _save_owner_credentials(db, owner, data, name, password)
        if failure:
            return _render_account_form(owner, editing, *failure)
    elif not check_password_hash(owner[1], password) or owner[0] != name:
        return _render_account_form(owner, editing, "Check your username and password.", 401)

    attempts.clear()
    remember = data.get("remember") == "yes"
    return _issue_session_response(db, int(time.time()), remember)

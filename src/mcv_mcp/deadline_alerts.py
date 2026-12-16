"""Keep the cloud worker supplied: deadlines for its alerts, and what its own sync needs.

The worker (deadline-worker/) keeps running while this PC is off, which is the whole point:
a local timer cannot warn you about a deadline if the PC is asleep that evening. For the
urgent alerts it receives only course, title, due time and link. For its own read-only sync
it also receives this PC's myCourseVille session cookie, stored encrypted. The myCourseVille
password stays here.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import re
import secrets
import shutil
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx

from .store import Store

log = logging.getLogger(__name__)

UPLOAD_DAYS = 60
# workers.dev rejects default HTTP-library User-Agents before the worker even runs.
USER_AGENT = "mcv-mcp-deadline-uploader/0.1"
WORKER_DIR = Path(__file__).resolve().parents[2] / "deadline-worker"
KV_TITLE = "mcv-deadline-alerts"
_WORKER_URL_RE = re.compile(r"https://[\w.-]+\.workers\.dev")
WRANGLER_SCOPES = ("account:read", "user:read", "workers_scripts:write", "workers_kv:write", "workers_tail:read")


def build_deadlines(store: Store, now: datetime) -> list[dict[str, str]]:
    """Upcoming dated assignments, with only the fields the alert needs."""
    from .watcher import _course_label

    rows = store.query(
        "SELECT id, cv_cid, title, due_at, url FROM assignments "
        "WHERE due_at IS NOT NULL AND due_at > ? AND due_at <= ? ORDER BY due_at, id",
        (
            now.astimezone(timezone.utc).isoformat(timespec="seconds"),
            (now + timedelta(days=UPLOAD_DAYS)).astimezone(timezone.utc).isoformat(timespec="seconds"),
        ),
    )
    return [
        {
            "id": row["id"],
            "course": _course_label(store, row["cv_cid"]),
            "title": row["title"] or "Untitled assignment",
            "due_at": row["due_at"],
            "url": row["url"] or "",
        }
        for row in rows
    ]


def _post(url: str, token: str, path: str, body: Any = None) -> httpx.Response:
    return httpx.post(
        f"{url}{path}",
        json=body,
        headers={"Authorization": f"Bearer {token}", "User-Agent": USER_AGENT},
        timeout=30.0,
    )


def upload_deadlines(store: Store, now: datetime) -> bool | None:
    """Upload if anything changed. None when not set up or unchanged, else success."""
    from .watcher import get_secret

    url, token = get_secret("alert-worker-url"), get_secret("alert-worker-token")
    if not (url and token):
        return None
    deadlines = build_deadlines(store, now)
    digest = hashlib.sha256(json.dumps(deadlines, sort_keys=True).encode("utf-8")).hexdigest()
    if store.get_meta("alert_upload_hash") == digest:
        return None
    try:
        response = _post(url, token, "/deadlines", deadlines)
    except httpx.HTTPError as exc:
        log.warning("deadline upload failed: %s", type(exc).__name__)
        return False
    if response.status_code != 200:
        log.warning("deadline upload rejected: HTTP %s", response.status_code)
        return False
    store.set_meta("alert_upload_hash", digest)
    log.info("uploaded %s deadlines to the alert worker", len(deadlines))
    return True


# --------------------------------------------------------------- cloud sync
#
# The worker can also read myCourseVille by itself (four gentle syncs a day), so the morning
# brief, the missing-work check and the phone connector keep working while this PC is off.
# For that it gets this PC's myCourseVille session cookie. The password never leaves the PC:
# the worker cannot log in, and when the session ends it waits for the next upload from here.


def cloud_status() -> dict[str, Any] | None:
    """What the worker reports about itself, or None if it is unreachable or too old."""
    from .watcher import get_secret

    url, token = get_secret("alert-worker-url"), get_secret("alert-worker-token")
    if not (url and token):
        return None
    try:
        response = _post(url, token, "/status")
        status = response.json() if response.status_code == 200 else None
    except (httpx.HTTPError, ValueError):
        return None
    if not isinstance(status, dict) or not isinstance(status.get("v"), int) or status["v"] < 2:
        return None
    return status


def _upload_if_changed(store: Store, path: str, body: Any, meta_key: str, force: bool = False) -> bool | None:
    """POST `body` unless the same content was already accepted. None when skipped."""
    from .watcher import get_secret

    url, token = get_secret("alert-worker-url"), get_secret("alert-worker-token")
    if not (url and token):
        return None
    digest = hashlib.sha256(json.dumps(body, sort_keys=True).encode("utf-8")).hexdigest()
    if not force and store.get_meta(meta_key) == digest:
        return None
    try:
        response = _post(url, token, path, body)
    except httpx.HTTPError as exc:
        log.warning("upload to %s failed: %s", path, type(exc).__name__)
        return False
    if response.status_code != 200:
        log.warning("upload to %s rejected: HTTP %s", path, response.status_code)
        return False
    store.set_meta(meta_key, digest)
    return True


def build_known(store: Store) -> list[dict[str, str]]:
    """Every dated assignment this PC knows, past ones included.

    Instructors hide old assignments from the course lists, so the worker cannot discover
    them. With their ids it can open each one once to see whether work was handed in.
    """
    from .watcher import _course_label

    rows = store.query(
        "SELECT id, cv_cid, title, due_at, url FROM assignments WHERE due_at IS NOT NULL ORDER BY due_at, id"
    )
    return [
        {
            "id": row["id"],
            "course": _course_label(store, row["cv_cid"]),
            "title": row["title"] or "Untitled assignment",
            "due_at": row["due_at"],
            "url": row["url"] or "",
        }
        for row in rows
    ]


def session_payload(cookie_path: Path, username: str) -> dict[str, Any] | None:
    """The saved session cookie in the shape the worker accepts, or None if there is none."""
    try:
        cookies = json.loads(cookie_path.read_text("utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(cookies, dict) or not cookies or not username:
        return None
    return {"username": username, "cookies": {str(k): str(v) for k, v in cookies.items()}}


def feed_cloud(
    config: Any, store: Store, status: dict[str, Any] | None, synced: bool, force: bool = False
) -> dict[str, Any] | None:
    """Keep the worker able to work alone. Never raises: the watcher must not depend on it."""
    if status is None:
        return None
    report: dict[str, Any] = {}
    try:
        report["known"] = _upload_if_changed(store, "/known", build_known(store), "known_upload_hash", force)
        # Only a session that just worked here is worth handing over. It is sent again when
        # it changes (a new login) or when the worker has lost its copy.
        payload = session_payload(config.cookie_path, config.username) if synced else None
        if payload is not None:
            report["session"] = _upload_if_changed(
                store, "/session", payload, "session_upload_hash", force or not status.get("has_session")
            )
    except Exception:
        log.exception("could not update the cloud worker")
    return report


def connector_url() -> str:
    """The private address to add to Claude as a custom connector, or '' before deploying."""
    from .watcher import get_secret

    url, token = get_secret("alert-worker-url"), get_secret("connector-token")
    return f"{url}/mcp/{token}" if url and token else ""


# ------------------------------------------------------------------- deploy


def _wrangler(*args: str, input_text: str | None = None, interactive: bool = False) -> subprocess.CompletedProcess:
    node = shutil.which("node")
    script = WORKER_DIR / "node_modules" / "wrangler" / "bin" / "wrangler.js"
    if not node or not script.is_file():
        raise SystemExit(f"wrangler is not installed: run  npm install  in {WORKER_DIR}")
    capture = {} if interactive else {"capture_output": True, "text": True, "encoding": "utf-8", "errors": "replace"}
    if input_text is not None:
        capture["input"] = input_text
    return subprocess.run([node, str(script), *args], cwd=WORKER_DIR, **capture)


def _kv_id() -> str | None:
    listed = _wrangler("kv", "namespace", "list")
    if listed.returncode != 0:
        return None
    start = listed.stdout.find("[")
    try:
        namespaces = json.loads(listed.stdout[start:]) if start >= 0 else []
    except ValueError:
        return None
    for namespace in namespaces:
        if namespace.get("title") == KV_TITLE:
            return namespace.get("id")
    return None


def deploy() -> int:
    """Run by you in a terminal: deploy the worker and hand it its secrets via stdin."""
    from .config import load_config
    from .watcher import get_secret, set_secret

    bot_token, chat_id = get_secret("telegram-bot-token"), get_secret("telegram-chat-id")
    if not (bot_token and chat_id):
        print("Telegram is not set up yet: run  mcv-mcp --setup-telegram  first.")
        return 2

    if _wrangler("whoami").returncode != 0:
        print("Opening your browser to sign in to Cloudflare...")
        # Only what a deploy needs, rather than wrangler's default of every permission.
        if _wrangler("login", "--scopes", *WRANGLER_SCOPES, interactive=True).returncode != 0:
            print("Cloudflare sign-in did not finish, nothing was deployed.")
            return 1

    kv_id = _kv_id()
    if not kv_id:
        created = _wrangler("kv", "namespace", "create", KV_TITLE)
        if created.returncode != 0:
            print(f"Could not create the storage:\n{created.stdout}\n{created.stderr}")
            return 1
        kv_id = _kv_id()
    if not kv_id:
        print("Could not find the storage after creating it, nothing was deployed.")
        return 1
    config = WORKER_DIR / "wrangler.jsonc"
    config.write_text(
        re.sub(r'("binding": "DEADLINES", "id": ")[^"]*(")', rf"\g<1>{kv_id}\g<2>", config.read_text("utf-8")),
        "utf-8",
        newline="\n",
    )

    deployed = _wrangler("deploy")
    if deployed.returncode != 0:
        print(f"Deploy failed:\n{deployed.stdout}\n{deployed.stderr}")
        return 1
    match = _WORKER_URL_RE.search(deployed.stdout)
    if not match:
        print(f"Deployed, but could not find the worker's address:\n{deployed.stdout}")
        return 1
    url = match.group(0)

    first_deploy = not get_secret("alert-worker-url")
    upload_token = get_secret("alert-worker-token") or secrets.token_urlsafe(32)
    # The key the worker encrypts the session cookie with, and the token inside the phone
    # connector's address. Both are kept in the OS keychain so a redeploy reuses them.
    session_key = get_secret("cloud-session-key") or base64.b64encode(secrets.token_bytes(32)).decode("ascii")
    connector_token = get_secret("connector-token") or secrets.token_urlsafe(32)
    # Piped on stdin: never on a command line, never printed.
    stored = _wrangler(
        "secret", "bulk",
        input_text=json.dumps({
            "TELEGRAM_BOT_TOKEN": bot_token,
            "TELEGRAM_CHAT_ID": chat_id,
            "UPLOAD_TOKEN": upload_token,
            "SESSION_KEY": session_key,
            "MCP_TOKEN": connector_token,
        }),
    )
    if stored.returncode != 0:
        print("Could not store the worker's secrets. Check that you are signed in to Cloudflare.")
        return 1
    set_secret("alert-worker-token", upload_token)
    set_secret("alert-worker-url", url)
    set_secret("cloud-session-key", session_key)
    set_secret("connector-token", connector_token)

    config = load_config()
    store = Store(config.db_path)
    store.set_meta("alert_upload_hash", "")
    now = datetime.now(timezone.utc)
    if upload_deadlines(store, now) is not True:
        print("Worker is up, but uploading deadlines failed. The next hourly run will retry.")
        return 1
    if first_deploy:
        try:
            test = _post(url, upload_token, "/test")
        except httpx.HTTPError as exc:
            print(f"Worker is up, but the test message failed: {type(exc).__name__}")
            return 1
        if test.status_code != 200:
            print(f"Worker is up, but the test message failed: HTTP {test.status_code}")
            return 1
    print(f"Done. {len(build_deadlines(store, now))} deadlines uploaded.")

    # Hand over what the cloud sync needs. The session is the one saved by the last login
    # here; the hourly watcher re-sends it whenever it changes.
    fed = feed_cloud(config, store, cloud_status(), synced=True, force=True)
    if fed and fed.get("session") is True:
        print("Cloud sync is set up. The first refresh starts within 5 minutes and takes up to an hour.")
    else:
        print("Cloud sync is not running yet: no saved myCourseVille session to hand over. "
              "The next hourly watcher run sets it up.")
    print("Phone connector address:  mcv-mcp --connector-url")
    return 0

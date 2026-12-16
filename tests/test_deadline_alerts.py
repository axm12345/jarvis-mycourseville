"""Deadline upload: only what alerts need, only when changed - no network, no keychain."""

from datetime import datetime, timedelta, timezone

import httpx
import pytest

from mcv_mcp import deadline_alerts, watcher
from mcv_mcp.store import Store

NOW = datetime(2026, 11, 7, 12, 0, tzinfo=timezone.utc)


@pytest.fixture
def store(tmp_path):
    s = Store(tmp_path / "mcv.db")
    s.apply_sync(
        {
            "courses": [{"cv_cid": "100", "course_no": "2100102.i", "title": "World History [Section 1]",
                         "yearsem": "2026/1", "raw": ""}],
            "assignments": [
                {"id": "100:1", "cv_cid": "100", "item_id": "1", "title": "Worksheet 5",
                 "description": "PRIVATE instructions", "due_at": (NOW + timedelta(days=1)).isoformat(),
                 "due_text": "", "url": "https://www.mycourseville.com/x"},
                {"id": "100:2", "cv_cid": "100", "item_id": "2", "title": "Past", "description": "",
                 "due_at": (NOW - timedelta(days=1)).isoformat(), "due_text": "", "url": ""},
                {"id": "100:3", "cv_cid": "100", "item_id": "3", "title": "No date", "description": "",
                 "due_at": None, "due_text": "", "url": ""},
            ],
        },
        record_events=False,
    )
    return s


def test_uploads_only_upcoming_and_only_needed_fields(store):
    deadlines = deadline_alerts.build_deadlines(store, NOW)
    assert [d["title"] for d in deadlines] == ["Worksheet 5"]
    assert set(deadlines[0]) == {"id", "course", "title", "due_at", "url"}
    assert deadlines[0]["course"] == "2100102 World History"
    assert "PRIVATE" not in str(deadlines)


def _configure(monkeypatch, calls, status=200):
    secrets = {"alert-worker-url": "https://w.example.workers.dev", "alert-worker-token": "tok"}
    monkeypatch.setattr(watcher, "get_secret", lambda name: secrets.get(name, ""))

    def fake_post(url, json, headers, timeout):
        calls.append((url, json, headers))
        return httpx.Response(status)

    monkeypatch.setattr(deadline_alerts.httpx, "post", fake_post)


def test_not_set_up_does_nothing(store, monkeypatch):
    monkeypatch.setattr(watcher, "get_secret", lambda name: "")
    assert deadline_alerts.upload_deadlines(store, NOW) is None


def test_uploads_once_until_something_changes(store, monkeypatch):
    calls = []
    _configure(monkeypatch, calls)
    assert deadline_alerts.upload_deadlines(store, NOW) is True
    assert deadline_alerts.upload_deadlines(store, NOW) is None
    assert len(calls) == 1
    url, _, headers = calls[0]
    assert url.endswith("/deadlines")
    assert headers["Authorization"] == "Bearer tok"
    assert "python" not in headers["User-Agent"].lower()  # workers.dev blocks library defaults


def test_failed_upload_retries_next_run(store, monkeypatch):
    calls = []
    _configure(monkeypatch, calls, status=500)
    assert deadline_alerts.upload_deadlines(store, NOW) is False
    assert deadline_alerts.upload_deadlines(store, NOW) is False
    assert len(calls) == 2


# ---------------------------------------------------------------- cloud sync


class _Config:
    username = "6000000000"

    def __init__(self, cookie_path):
        self.cookie_path = cookie_path


def _cloud(monkeypatch, calls, status_body=None, status_code=200):
    """A fake worker: records uploads and answers /status with `status_body`."""
    secrets = {"alert-worker-url": "https://w.example.workers.dev", "alert-worker-token": "tok",
               "connector-token": "con"}
    monkeypatch.setattr(watcher, "get_secret", lambda name: secrets.get(name, ""))

    def fake_post(url, json, headers, timeout):
        calls.append((url.rsplit("/", 1)[-1], json))
        if url.endswith("/status"):
            return httpx.Response(status_code, json=status_body if status_body is not None else {})
        return httpx.Response(200)

    monkeypatch.setattr(deadline_alerts.httpx, "post", fake_post)


def test_known_includes_past_work_but_no_instructions(store):
    known = deadline_alerts.build_known(store)
    assert [k["title"] for k in known] == ["Past", "Worksheet 5"]  # undated work is left out
    assert set(known[0]) == {"id", "course", "title", "due_at", "url"}
    assert "PRIVATE" not in str(known)


def test_status_is_none_for_an_old_or_unreachable_worker(monkeypatch):
    calls = []
    _cloud(monkeypatch, calls, status_code=404)  # the alerts-only worker has no /status
    assert deadline_alerts.cloud_status() is None
    _cloud(monkeypatch, calls, status_body={"v": 1})
    assert deadline_alerts.cloud_status() is None
    _cloud(monkeypatch, calls, status_body={"v": 2, "has_session": True})
    assert deadline_alerts.cloud_status() == {"v": 2, "has_session": True}
    monkeypatch.setattr(watcher, "get_secret", lambda name: "")
    assert deadline_alerts.cloud_status() is None


def test_session_goes_up_once_after_a_working_sync(store, monkeypatch, tmp_path):
    cookie_path = tmp_path / "cookies.json"
    cookie_path.write_text('{"laravel_session": "abc"}', "utf-8")
    config, calls = _Config(cookie_path), []
    _cloud(monkeypatch, calls)
    status = {"v": 2, "has_session": True}

    # No sync this run: the cookie is not proven, so it stays here.
    assert deadline_alerts.feed_cloud(config, store, status, synced=False) == {"known": True}
    report = deadline_alerts.feed_cloud(config, store, status, synced=True)
    assert report == {"known": None, "session": True}
    assert calls[-1] == ("session", {"username": "6000000000", "cookies": {"laravel_session": "abc"}})
    # Unchanged: nothing is sent again.
    assert deadline_alerts.feed_cloud(config, store, status, synced=True) == {"known": None, "session": None}
    # A new login changes the cookie: it goes up again.
    cookie_path.write_text('{"laravel_session": "new"}', "utf-8")
    assert deadline_alerts.feed_cloud(config, store, status, synced=True)["session"] is True
    # The worker lost its copy: sent again although unchanged here.
    assert deadline_alerts.feed_cloud(config, store, {"v": 2, "has_session": False}, synced=True)["session"] is True
    # The cookie value is never written to the local database, only its hash.
    assert "new" not in str(store.query("SELECT * FROM meta"))


def test_feed_cloud_without_a_worker_or_a_cookie(store, monkeypatch, tmp_path):
    config, calls = _Config(tmp_path / "missing.json"), []
    _cloud(monkeypatch, calls)
    assert deadline_alerts.feed_cloud(config, store, None, synced=True) is None
    assert calls == []
    assert deadline_alerts.feed_cloud(config, store, {"v": 2}, synced=True) == {"known": True}


def test_connector_address(monkeypatch):
    _cloud(monkeypatch, [])
    assert deadline_alerts.connector_url() == "https://w.example.workers.dev/mcp/con"
    monkeypatch.setattr(watcher, "get_secret", lambda name: "")
    assert deadline_alerts.connector_url() == ""

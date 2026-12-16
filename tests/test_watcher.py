"""Watcher formatting, batching and digest logic - no network, no keychain."""

from datetime import datetime, timedelta, timezone

import pytest

from mcv_mcp import watcher
from mcv_mcp.store import Store

BKK = timezone(timedelta(hours=7))


@pytest.fixture
def store(tmp_path):
    s = Store(tmp_path / "mcv.db")
    s.apply_sync(
        {
            "courses": [
                {"cv_cid": "100", "course_no": "2100101.i", "title": "Intro to Astronomy � [Section 1]",
                 "yearsem": "2026/1", "raw": ""},
            ],
        },
        record_events=False,
    )
    return s


def _due(now, **delta):
    return (now + timedelta(**delta)).astimezone(timezone.utc).isoformat(timespec="seconds")


def test_chunking_respects_line_limits():
    pushes = watcher.chunk_messages([f"msg {i}" for i in range(12)] + ["x" * 12000])
    assert all(len(p) <= watcher.LINE_MAX_MESSAGES for p in pushes)
    assert all(len(b) <= watcher.LINE_MAX_CHARS for p in pushes for b in p)
    assert sum(len(p) for p in pushes) == 12 + 3


def test_course_label_drops_section_and_junk(store):
    assert watcher._course_label(store, "100") == "2100101 Intro to Astronomy"


def test_assignment_alert_shows_bangkok_time(store):
    row = {"title": "HW3", "due_at": "2026-11-05T02:30:00+00:00", "due_text": "", "url": "u"}
    text = watcher.format_assignment_alert(row, "2100101 Intro to Astronomy", "Read two chapters.\nDifficulty: medium - long")
    assert "Thu 05 Nov, 09:30" in text
    assert "Difficulty: medium" in text


def test_digest_groups_by_urgency(store):
    now = datetime(2026, 11, 2, 7, 30, tzinfo=BKK)
    store.apply_sync(
        {
            "assignments": [
                {"id": "100:1", "cv_cid": "100", "item_id": "1", "title": "Tomorrow", "description": "",
                 "due_at": _due(now, days=1), "due_text": "", "url": ""},
                {"id": "100:2", "cv_cid": "100", "item_id": "2", "title": "In three", "description": "",
                 "due_at": _due(now, days=3), "due_text": "", "url": ""},
                {"id": "100:3", "cv_cid": "100", "item_id": "3", "title": "Next week", "description": "",
                 "due_at": _due(now, days=6), "due_text": "", "url": ""},
                {"id": "100:4", "cv_cid": "100", "item_id": "4", "title": "Too far", "description": "",
                 "due_at": _due(now, days=20), "due_text": "", "url": ""},
            ]
        },
        record_events=False,
    )
    digest = watcher.build_digest(store, now)
    tomorrow = digest.index("Due today or tomorrow")
    three = digest.index("Due within 3 days")
    later = digest.index("Later this week")
    assert tomorrow < digest.index("Tomorrow") < three < digest.index("In three") < later
    assert "Too far" not in digest


def test_digest_sent_once_per_day(store, monkeypatch):
    pushes = []
    notifier = watcher.LineNotifier("tok", "U1")  # configured; push itself is mocked
    monkeypatch.setattr(notifier, "push", lambda texts: pushes.append(texts) or True)
    now = datetime(2026, 11, 2, 8, 0, tzinfo=BKK)
    store.apply_sync({"assignments": [{"id": "100:1", "cv_cid": "100", "item_id": "1", "title": "A",
                                       "description": "", "due_at": _due(now, days=2), "due_text": "", "url": ""}]},
                     record_events=False)
    assert watcher._maybe_digest(store, notifier, now, force=False, dry_run=False)
    assert not watcher._maybe_digest(store, notifier, now + timedelta(hours=1), force=False, dry_run=False)
    assert len(pushes) == 1


def test_cloud_worker_takes_over_the_digest(store, monkeypatch):
    notifier = watcher.LineNotifier("tok", "U1")
    monkeypatch.setattr(notifier, "push", lambda texts: pytest.fail("the laptop also sent the digest"))
    remembered = []
    monkeypatch.setattr(watcher, "_remember", lambda store, texts: remembered.extend(texts))
    now = datetime(2026, 11, 2, 8, 0, tzinfo=BKK)
    store.apply_sync({"assignments": [{"id": "100:1", "cv_cid": "100", "item_id": "1", "title": "A",
                                       "description": "", "due_at": _due(now, days=2), "due_text": "", "url": ""}]},
                     record_events=False)

    # The worker has not sent today's brief yet: the laptop stays quiet and waits.
    waiting = {"v": 2, "cloud_digest": True, "digest_date": "2026-11-01", "digest_text": "old"}
    assert not watcher._maybe_digest(store, notifier, now, force=False, dry_run=False, cloud=waiting)
    assert remembered == []

    # It has: the text is noted once for the chat bot, tags and escapes removed.
    sent = {"v": 2, "cloud_digest": True, "digest_date": "2026-11-02", "digest_text": "<b>Due</b>\n- A &amp; B"}
    assert not watcher._maybe_digest(store, notifier, now, force=False, dry_run=False, cloud=sent)
    assert not watcher._maybe_digest(store, notifier, now, force=False, dry_run=False, cloud=sent)
    assert remembered == ["Due\n- A & B"]


def test_laptop_keeps_the_digest_until_the_cloud_has_data(store, monkeypatch):
    pushes = []
    notifier = watcher.LineNotifier("tok", "U1")
    monkeypatch.setattr(notifier, "push", lambda texts: pushes.append(texts) or True)
    now = datetime(2026, 11, 2, 8, 0, tzinfo=BKK)
    store.apply_sync({"assignments": [{"id": "100:1", "cv_cid": "100", "item_id": "1", "title": "A",
                                       "description": "", "due_at": _due(now, days=2), "due_text": "", "url": ""}]},
                     record_events=False)
    not_ready = {"v": 2, "cloud_digest": False, "digest_date": "", "digest_text": ""}
    assert watcher._maybe_digest(store, notifier, now, force=False, dry_run=False, cloud=not_ready)
    assert len(pushes) == 1


def test_no_digest_before_digest_hour(store, monkeypatch):
    notifier = watcher.LineNotifier("", "")
    monkeypatch.setattr(notifier, "push", lambda texts: pytest.fail("pushed too early"))
    early = datetime(2026, 11, 2, 5, 0, tzinfo=BKK)
    assert not watcher._maybe_digest(store, notifier, early, force=False, dry_run=False)


def test_notifier_without_token_is_dry_run():
    assert watcher.LineNotifier("", "U123").dry_run
    assert watcher.LineNotifier("tok", "").dry_run
    assert not watcher.LineNotifier("tok", "U123").dry_run


def test_safe_name_blocks_path_tricks():
    assert "/" not in watcher._safe_name("../../etc/passwd")
    assert "\\" not in watcher._safe_name("..\\..\\Windows")
    assert watcher._safe_name("  ..  ") == "untitled"


def test_alerts_wait_until_line_is_configured(tmp_path, monkeypatch):
    from mcv_mcp.config import Config

    monkeypatch.setattr(watcher, "get_secret", lambda name: "")
    monkeypatch.setattr(watcher, "_claude_exe", lambda: None)  # no real assessment in tests
    config = Config(username="u", password="p", state_dir=tmp_path, poll_minutes=60, poll_enabled=False)
    store = Store(config.db_path)
    store.apply_sync({"courses": []}, record_events=False)  # past the silent first sync
    store.apply_sync(
        {"assignments": [{"id": "100:9", "cv_cid": "100", "item_id": "9", "title": "New HW",
                          "description": "", "due_at": None, "due_text": "", "url": ""}]},
        record_events=True,
    )
    early = datetime(2026, 11, 2, 5, 0, tzinfo=BKK)  # before the digest hour

    report = watcher.run_once(config, sync=False, now=early)

    assert report["dry_run"] and report["alerts"] == 1
    assert [e["ref_id"] for e in store.unnotified_events()] == ["100:9"]


# ------------------------------------------------------------------ Telegram


def test_telegram_html_escapes_course_text():
    out = watcher.telegram_html("New <assignment> & stuff\nDue <b>soon</b> & now")
    assert out.startswith("<b>New &lt;assignment&gt; &amp; stuff</b>\n")
    assert "&lt;b&gt;soon&lt;/b&gt; &amp; now" in out


def test_split_for_telegram_stays_under_limit():
    text = "\n".join(["line " + "x" * 300] * 40 + ["y" * 9000])
    pieces = watcher.split_for_telegram(text)
    assert len(pieces) > 1
    assert all(len(watcher.telegram_html(p)) <= watcher.TELEGRAM_MAX_CHARS for p in pieces)


def test_telegram_errors_never_contain_the_token():
    import httpx

    token = "123456:SECRET-token-value-abcdefghijk"

    def boom(request):
        raise httpx.ConnectError(f"could not reach {request.url}", request=request)

    with httpx.Client(transport=httpx.MockTransport(boom)) as http:
        with pytest.raises(watcher.TelegramError) as info:
            watcher.telegram_call(http, token, "sendMessage", {})
    assert "SECRET" not in str(info.value)
    assert info.value.__cause__ is None and info.value.__suppress_context__


def test_telegram_api_error_is_reported_without_token():
    import httpx

    token = "123456:SECRET-token-value-abcdefghijk"
    reply = {"ok": False, "error_code": 403, "description": "Forbidden: bot can't initiate conversation with a user"}
    with httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(403, json=reply))) as http:
        with pytest.raises(watcher.TelegramError, match="403 Forbidden") as info:
            watcher.telegram_call(http, token, "sendMessage", {})
    assert "SECRET" not in str(info.value)


def test_make_notifier_prefers_telegram(monkeypatch):
    secrets = {"telegram-bot-token": "1:t", "telegram-chat-id": "42", "line-channel-token": "l", "line-user-id": "U"}
    monkeypatch.setattr(watcher, "get_secret", lambda name: secrets.get(name, ""))
    notifier = watcher.make_notifier()
    assert isinstance(notifier, watcher.TelegramNotifier) and not notifier.dry_run

    secrets.pop("telegram-chat-id")
    assert isinstance(watcher.make_notifier(), watcher.LineNotifier)

    secrets.clear()
    fallback = watcher.make_notifier()
    assert isinstance(fallback, watcher.TelegramNotifier) and fallback.dry_run


# ---------------------------------------------------------------- assessment

_WORKSHEET = """
<div id="courseville-worksheet-instruction-body">
  Download <a href="/sites/all/modules/courseville/files/ckfinder/userfiles/1/files/Assignment4.pdf">Assignment #4</a>
  and <a href="/sites/all/modules/courseville/files/ckfinder/userfiles/1/files/Lab%20Sheet.pdf">lab sheet</a>.
  Notes: <a href="https://docs.google.com/document/d/abc">Google Doc</a>
  <a href="/sites/all/modules/courseville/files/ckfinder/userfiles/1/files/Reading_List.pdf">/sites/all/modules/courseville/files/ckfinder/userfiles/1/files/Reading_List.pdf</a>
</div>
<ul><li class="courseville-attachment-slot" id="courseville-attachment-slot-1">
  <h3 class="courseville-attachment-slot-title">Your submission</h3>
  <input type="file" class="courseville-attachment-slot-file">
  <a href="/sites/all/modules/courseville/files/submissions/mine.pdf">my upload</a>
</li></ul>
"""


def test_attachments_come_only_from_the_instructions():
    from mcv_mcp.parsers import parse_worksheet_attachments

    found = parse_worksheet_attachments(_WORKSHEET)
    assert [a["name"] for a in found] == ["Assignment #4", "lab sheet", "Reading_List.pdf"]
    assert all(a["url"].startswith("https://www.mycourseville.com/sites/") for a in found)
    assert not any("submissions" in a["url"] for a in found)  # never the submission slot


class _FakeClient:
    def __init__(self, refuse=()):
        self.refuse = refuse
        self.fetched = []

    def get_worksheet_page(self, cv_cid, item_id):
        return _WORKSHEET

    def fetch_bytes(self, url, max_bytes):
        from mcv_mcp.client import ReadOnlyViolation

        if any(r in url for r in self.refuse):
            raise ReadOnlyViolation("refused")
        self.fetched.append(url)
        return b"%PDF-1.4 fake"


def test_attachment_blocks_send_pdfs_as_documents():
    client = _FakeClient(refuse=("Lab",))
    blocks = watcher._attachment_blocks(client, {"id": "1:2", "cv_cid": "1", "item_id": "2"})
    kinds = [b["type"] for b in blocks]
    assert kinds.count("document") == 2
    assert any("could not be opened: lab sheet" in b.get("text", "") for b in blocks)
    assert all(b["source"]["media_type"] == "application/pdf" for b in blocks if b["type"] == "document")


def test_no_assessment_without_any_assessor(monkeypatch):
    monkeypatch.setattr(watcher, "get_secret", lambda name: "")
    monkeypatch.setattr(watcher, "_claude_exe", lambda: None)
    client = _FakeClient()
    assert watcher.assess_assignment(client, {"id": "1:2", "cv_cid": "1", "item_id": "2"}, "C") is None
    assert client.fetched == []  # nothing downloaded when it would not be used


def test_open_link_only_for_mycourseville():
    good = watcher.telegram_html("New assignment\nOpen in myCourseVille: https://www.mycourseville.com/?q=courseville/worksheet/1/2")
    assert '<a href="https://www.mycourseville.com/?q=courseville/worksheet/1/2">Open in myCourseVille</a>' in good

    for bad in ("https://evil.example/phish", 'https://www.mycourseville.com/x" onclick="y', "javascript:alert(1)"):
        out = watcher.telegram_html(f"New assignment\nOpen in myCourseVille: {bad}")
        if bad.startswith("https://www.mycourseville.com/"):
            assert 'onclick="y' not in out  # quote is escaped inside the href
        else:
            assert "<a " not in out


def test_alert_ends_with_open_link():
    row = {"title": "HW3", "due_at": None, "due_text": "", "url": "https://www.mycourseville.com/?q=courseville/worksheet/1/2"}
    text = watcher.format_assignment_alert(row, "C", "Alex, this one is easy: about 20 minutes.")
    assert text.splitlines()[-1] == "Open in myCourseVille: https://www.mycourseville.com/?q=courseville/worksheet/1/2"


def test_claude_code_runs_locked_down(monkeypatch, tmp_path):
    import json
    import subprocess

    seen = {}

    def fake_run(cmd, input, cwd, **kwargs):
        seen["cmd"], seen["input"] = cmd, input
        seen["files"] = sorted(p.name for p in __import__("pathlib").Path(cwd).iterdir())
        out = {"type": "result", "subtype": "success", "is_error": False, "num_turns": 2,
               "result": "Alex, this one is easy: about 20 minutes.", "usage": {"input_tokens": 10}}
        return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(out), stderr="")

    monkeypatch.setattr(subprocess, "run", fake_run)
    files = [
        {"name": "Assignment #4", "suffix": ".pdf", "data": b"%PDF", "note": ""},
        {"name": "Drive link", "suffix": ".pdf", "data": None, "note": "could not be opened"},
    ]
    text = watcher._assess_with_claude_code(tmp_path / "claude.exe", "SYSTEM", "QUESTION secret-ish text", files)

    assert text.startswith("Alex, this one is easy")
    cmd = seen["cmd"]
    for flag in ("--safe-mode", "--strict-mcp-config", "--no-session-persistence"):
        assert flag in cmd
    assert cmd[cmd.index("--tools") + 1] == "Read"
    assert cmd[cmd.index("--permission-prompts") + 1] == "none"
    assert cmd[cmd.index("--effort") + 1] == "medium"
    assert not any("QUESTION" in part for part in cmd)  # prompt goes on stdin only
    assert "QUESTION" in seen["input"] and "attachment1.pdf: Assignment #4" in seen["input"]
    assert seen["files"] == ["attachment1.pdf"]


def test_claude_code_failure_returns_none(monkeypatch, tmp_path):
    import subprocess

    monkeypatch.setattr(subprocess, "run", lambda cmd, **kw: subprocess.CompletedProcess(cmd, 1, stdout="not json", stderr="boom"))
    assert watcher._assess_with_claude_code(tmp_path / "claude.exe", "S", "Q", []) is None

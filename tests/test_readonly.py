"""The read-only guard: only known reads (and the login form) may leave the machine."""

import httpx
import pytest

from mcv_mcp.client import ReadOnlyViolation, enforce_read_only
from mcv_mcp.config import CHULA_LOGIN, HOME, MCV_LOGIN, ajax


def _req(method: str, url: str) -> httpx.Request:
    return httpx.Request(method, url)


@pytest.mark.parametrize(
    "method,url",
    [
        ("GET", HOME),
        ("GET", "https://www.mycourseville.com/?q=courseville/course/12345/assignment"),
        ("GET", "https://mycourseville-default.s3.ap-southeast-1.amazonaws.com/f/ch1.pdf"),
        ("POST", CHULA_LOGIN),
        ("POST", MCV_LOGIN),
        ("POST", ajax("cvhomepanel_get_filter")),
        ("POST", ajax("getactivepanelcontent")),
    ],
)
def test_allows_reads(method: str, url: str) -> None:
    enforce_read_only(_req(method, url))


@pytest.mark.parametrize(
    "method,url",
    [
        # Unknown AJAX commands could be writes (submit, delete, mark done...).
        ("POST", ajax("submit_worksheet")),
        ("POST", ajax("delete_item")),
        ("POST", "https://www.mycourseville.com/?q=courseville/worksheet/1/2/submit"),
        ("PUT", HOME),
        ("DELETE", HOME),
        ("PATCH", HOME),
        # Leaving MCV's hosts, or dropping TLS.
        ("GET", "https://evil.example.com/collect"),
        ("GET", "https://drive.google.com/file/d/abc"),
        ("GET", "https://other-bucket.s3.amazonaws.com/x"),
        ("GET", "http://www.mycourseville.com/?q=courseville"),
        ("POST", "https://mycourseville.com.evil.example/api/chulalogin"),
    ],
)
def test_refuses_everything_else(method: str, url: str) -> None:
    with pytest.raises(ReadOnlyViolation):
        enforce_read_only(_req(method, url))

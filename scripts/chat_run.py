"""Entry point for the background (windowless) Telegram chat listener.

Like scheduled_run.py: pythonw has no console, so this records each start and any crash
in <state dir>/chat-crash.log. Task Scheduler restarts it if it dies.
"""

import os
import sys
import traceback
from datetime import datetime
from pathlib import Path

try:
    from mcv_mcp.config import load_config

    state = load_config().state_dir  # honours MCV_STATE_DIR from .env
except BaseException:
    state = Path.home() / ".mcv_mcp"
    state.mkdir(parents=True, exist_ok=True)
crash_log = state / "chat-crash.log"


def _note(text: str) -> None:
    with crash_log.open("a", encoding="utf-8") as fh:
        fh.write(f"{datetime.now().isoformat(timespec='seconds')} {text}\n")


try:
    _note(f"start pid={os.getpid()}")
    from mcv_mcp import chat

    chat.main()
    _note("stopped")
except BaseException:
    _note("CRASH\n" + traceback.format_exc())
    raise

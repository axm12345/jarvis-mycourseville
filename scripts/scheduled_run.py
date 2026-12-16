"""Entry point for the scheduled (windowless) watcher run.

pythonw has no console, so an exception that escapes would vanish without a trace.
This records the start of every run and any crash in <state dir>/watcher-crash.log.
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
crash_log = state / "watcher-crash.log"


def _note(text: str) -> None:
    with crash_log.open("a", encoding="utf-8") as fh:
        fh.write(f"{datetime.now().isoformat(timespec='seconds')} {text}\n")


try:
    _note(f"start pid={os.getpid()} cwd={os.getcwd()} exe={sys.executable}")
    sys.argv = ["mcv_mcp.watcher"]
    from mcv_mcp import watcher

    watcher.main()
    _note("finished")
except BaseException:
    _note("CRASH\n" + traceback.format_exc())
    raise

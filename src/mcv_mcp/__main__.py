"""Entry point: `mcv-mcp` runs the MCP server; `--selftest` verifies the setup."""

from __future__ import annotations

import argparse
import json
import logging
import sys


def _selftest(full: bool) -> int:
    from .client import MCVClient
    from .config import load_config
    from .store import Store
    from .sync import Syncer

    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    config = load_config()

    print(f"state dir : {config.state_dir}")
    print(f"username  : {config.username or '(not set)'}")
    if not config.has_credentials:
        print("\nMCV_USERNAME / MCV_PASSWORD are not set.")
        print("Copy .env.example to .env and fill in your Chula SSO credentials.")
        return 2

    store = Store(config.db_path)
    with MCVClient(config) as client:
        client.login()
        print("login     : ok")
        semesters = client.get_semesters()
        print(f"semesters : {', '.join(semesters) or '(none found)'}")

        result = Syncer(client, store, config).sync_once(full=full)
        print(f"sync      : {'ok' if result.get('ok') else 'FAILED'}")
        if not result.get("ok"):
            print(f"error     : {result.get('error')}")
        print(json.dumps(result.get("counts", {}), indent=2))

        for table in ("courses", "assignments", "materials", "announcements", "grades"):
            n = store.query(f"SELECT COUNT(*) AS n FROM {table}")[0]["n"]
            print(f"{table:<13}: {n}")

    return 0 if result.get("ok") else 1


def _set_password() -> int:
    """Store the MCV password in the OS keychain, read from a hidden prompt."""
    import getpass
    import os

    import keyring
    from dotenv import load_dotenv

    from .config import KEYRING_SERVICE

    load_dotenv(override=False)
    username = os.environ.get("MCV_USERNAME", "").strip() or input("MCV username: ").strip()
    if not username:
        print("no username given")
        return 2
    password = getpass.getpass(f"Password for {username} (input hidden): ")
    if not password:
        print("empty password, nothing stored")
        return 2
    keyring.set_password(KEYRING_SERVICE, username, password)
    print(f"stored in the OS keychain as service {KEYRING_SERVICE!r}, user {username!r}")
    print("leave MCV_PASSWORD empty in .env so the keychain copy is used")
    return 0


def _set_secret(name: str) -> int:
    """Store a watcher secret (LINE token, LINE user id, Anthropic key) in the OS keychain."""
    import getpass

    from .watcher import SECRET_NAMES, set_secret

    if name not in SECRET_NAMES:
        print(f"unknown secret {name!r}; choose one of: {', '.join(SECRET_NAMES)}")
        return 2
    value = getpass.getpass(f"{name} (input hidden): ").strip()
    if not value:
        print("empty value, nothing stored")
        return 2
    set_secret(name, value)
    print(f"stored {name!r} in the OS keychain")
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(prog="mcv-mcp", description="MyCourseVille MCP server")
    parser.add_argument(
        "--selftest",
        action="store_true",
        help="log in, sync once, and print what was found, then exit",
    )
    parser.add_argument(
        "--full", action="store_true", help="with --selftest, sync every semester"
    )
    parser.add_argument(
        "--set-password",
        action="store_true",
        help="store your MCV password in the OS keychain (hidden prompt), then exit",
    )
    parser.add_argument(
        "--set-secret",
        metavar="NAME",
        help="store a watcher secret in the OS keychain (hidden prompt): anthropic-api-key, "
        "telegram-bot-token, telegram-chat-id, line-channel-token or line-user-id",
    )
    parser.add_argument(
        "--setup-telegram",
        action="store_true",
        help="store your Telegram bot token, confirm your chat and send a test message",
    )
    parser.add_argument(
        "--deploy-alerts",
        action="store_true",
        help="deploy the cloud worker: urgent deadline alerts, its own read-only sync, "
        "the morning brief and the phone connector",
    )
    parser.add_argument(
        "--connector-url",
        action="store_true",
        help="print the private address to add to Claude as a custom connector (treat it like a password)",
    )
    args = parser.parse_args()

    if args.connector_url:
        from .deadline_alerts import connector_url

        address = connector_url()
        print(address or "Not deployed yet: run  mcv-mcp --deploy-alerts  first.")
        sys.exit(0 if address else 2)
    if args.deploy_alerts:
        from .deadline_alerts import deploy

        sys.exit(deploy())
    if args.setup_telegram:
        from .watcher import setup_telegram

        sys.exit(setup_telegram())
    if args.set_secret:
        sys.exit(_set_secret(args.set_secret))
    if args.set_password:
        sys.exit(_set_password())
    if args.selftest:
        sys.exit(_selftest(args.full))

    from .server import main as run_server

    run_server()


if __name__ == "__main__":
    main()

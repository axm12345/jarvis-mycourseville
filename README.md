# Jarvis for myCourseVille

Jarvis keeps track of my university coursework on [myCourseVille](https://www.mycourseville.com) (MCV). It signs in with my own account, saves my assignments, announcements, course files and grades, and tells me what is due. It only reads. It never submits or changes anything.

This is an unofficial personal tool. It is not affiliated with or endorsed by Chulalongkorn University or myCourseVille.

## Where this came from

This is a fork of [aongzera/mcv-mcp](https://github.com/aongzera/mcv-mcp). aongzera wrote the original MCP server: the sign-in, the page parsers, the database, the sync and the 12 MCP tools.

I added:

- a check that blocks every request except known read-only ones and the login form (`enforce_read_only` in `client.py`)
- password storage in the OS keychain instead of a text file
- an hourly watcher that sends new assignments and announcements to Telegram (`watcher.py`)
- a Telegram bot that answers questions about my coursework (`chat.py`)
- a Cloudflare Worker that keeps sending alerts while my PC is off (`deadline-worker/`)

## What it does

**On the PC: an MCP server.** MCP lets an AI app such as Claude use outside tools. With this one connected, I can ask "what's due this week?" or "anything new since yesterday?" and Claude looks it up.

**On Telegram.** A new assignment arrives as a message with its deadline, a link and an estimate of how long it will take. I can also text the bot questions like "is that it?" or send `/due` for the next 7 days. It only answers the chat I confirmed during setup.

**In the cloud.** The worker sends an alert 2 hours and 1 hour before each deadline, and a brief every morning at 07:00 Bangkok time. The brief lists what is due in the next 7 days, what I missed and any new scores.

## How it works

1. The server signs in through the same login form a browser uses and reads the course pages. [docs/ENDPOINTS.md](docs/ENDPOINTS.md) describes them.
2. It saves what it finds in a SQLite database on the PC, outside this folder. Each sync is compared with the last one, and the differences go into an event log. That log is how it knows what is new.
3. The watcher runs every hour, syncs, and sends the new items to Telegram.
4. The watcher uploads upcoming deadlines to the worker, which checks every 5 minutes whether an alert is due.
5. The worker also reads myCourseVille itself four times a day, about 20 requests each time, spread over half an hour. For that it holds the PC's session cookie, stored encrypted. It never gets the password. When the session ends, it waits for the PC to send a new one.

[docs/WATCHER.md](docs/WATCHER.md) covers the watcher, the bot and the worker in detail.

## MCP tools

The server on the PC has 12:

| Tool | What it does |
|---|---|
| `whats_new` | New or changed assignments, announcements, files and grades since a point in time |
| `list_upcoming_deadlines` | What is due in the next few days, soonest first |
| `list_courses` | Your courses, optionally for one semester |
| `list_assignments` | Assignments with their deadline and description |
| `get_assignment` | Everything about one assignment |
| `list_announcements` | Announcements, newest first |
| `get_announcement` | The full text of one announcement |
| `list_materials` | Files posted in a course |
| `download_material` | Saves a file and extracts the text from PDFs |
| `list_grades` | Graded items and their scores |
| `sync_now` | Refreshes the data now |
| `auth_status` | Shows whether sign-in works, and when it last synced |

The worker has a smaller set, so the Claude app on a phone works while the PC is off:

| Tool | What it does |
|---|---|
| `overview` | What is due, what is missing and where each course stands |
| `list_assignments` | Upcoming, missing or all assignments |
| `list_grades` | Every graded item |
| `refresh` | Asks the worker to read myCourseVille again |

## Setup

You need Python 3.11 or newer, [uv](https://docs.astral.sh/uv/) and a myCourseVille account. Use your own account only. I run this on Windows and haven't tested it on macOS or Linux.

### 1. The MCP server

```bash
git clone https://github.com/axm12345/jarvis-mycourseville.git
cd jarvis-mycourseville
uv sync --extra dev
cp .env.example .env
```

Put your student ID in `.env`, then store your password in the OS keychain and test the sign-in:

```bash
uv run mcv-mcp --set-password
uv run mcv-mcp --selftest
```

`--selftest` signs in, syncs once and prints how many courses, assignments, files and grades it found.

Then add the server to Claude Code, using the full path to this folder:

```bash
claude mcp add mycourseville -- uv --directory C:\path\to\jarvis-mycourseville run mcv-mcp
```

### 2. Telegram (optional)

Create a bot with @BotFather, send it any message, then run:

```bash
uv run mcv-mcp --setup-telegram
```

In Windows Task Scheduler, add two tasks that use `.venv\Scripts\pythonw.exe` from this folder:

- `scripts\scheduled_run.py`, every hour (the watcher)
- `scripts\chat_run.py`, at logon (the chat bot)

The time estimates and chat replies use [Claude Code](https://claude.com/claude-code) if it is installed. The estimates can also use an Anthropic API key. Without either, you still get the alerts and `/due`.

### 3. Cloud worker (optional)

You need Node.js, a Cloudflare account and the Telegram setup from step 2.

```bash
cd deadline-worker
npm install
cd ..
uv run mcv-mcp --deploy-alerts
```

This creates the storage, uploads the secrets and deploys the worker. To use it from the Claude app, run `uv run mcv-mcp --connector-url` and add that address as a custom connector. Treat the address like a password, because anyone who has it can read your deadlines and grades.

## Settings

Copy the example file and fill in your own values. Git ignores the real files.

- `.env.example`: account, polling, and the watcher and bot settings
- `deadline-worker/.dev.vars.example`: only needed to run the worker on your own computer

Passwords and tokens go in the OS keychain, not in `.env`. The server syncs every 60 minutes by default, and the shortest it allows is 10. Please keep it slow.

## Tests

```bash
uv run pytest
cd deadline-worker
npm test
```

There are 114 Python tests and 57 worker tests. They run on saved sample pages and never contact myCourseVille.

## Limits

- It reads web pages, so a change to the site's layout can break it. The Python parsing is all in `parsers.py`, and the worker's is in `deadline-worker/src/parse.js`.
- It checks on a schedule, so a new assignment can take up to an hour to arrive. While the PC is off it can take up to 6 hours, and it shows up in the morning brief and the phone tools instead of as its own message.
- The worker can't sign in. If the session ends while the PC is off, it keeps using the last data it has and says so.

## Licence

The original project has no licence file, so this fork doesn't add one. Ask aongzera before reusing their code outside GitHub.

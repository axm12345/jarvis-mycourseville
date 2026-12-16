# Homework watcher (Telegram alerts, daily digest, file copies)

`python -m mcv_mcp.watcher` runs every hour from Windows Task Scheduler (task name
**myCourseVille watcher**, entry script `scripts/scheduled_run.py`). Each run:

1. syncs MyCourseVille into the shared snapshot (read-only - see the guard in `client.py`),
2. sends each new assignment and announcement as its own Telegram message; new
   assignments get a 2-3 line AI summary and a difficulty guess when an Anthropic key is set,
3. once a day, on the first run after 07:00 Bangkok time, sends a digest of the next 7 days,
   grouped into "today or tomorrow", "within 3 days" and "later this week" (these are
   the 3-day and 1-day reminders),
4. copies newly posted course files to `%USERPROFILE%\myCourseVille\<course>\<folder>\`.

Until a chat is configured the watcher runs in dry-run mode: it syncs and logs what it
would send, and keeps new alerts queued so they go out once Telegram is set up.

## Set up Telegram (one time, about 2 minutes)

1. Install Telegram and open a chat with **@BotFather** (blue check mark).
2. Send `/newbot`, give it a name (e.g. "MCV Homework") and a username ending in `bot`.
   BotFather replies with a token like `123456789:AA...`. Treat it like a password.
3. Open your new bot (BotFather links it) and press **Start** or send it any message.
4. Within 24 hours, run:

   ```
   uv --directory C:\path\to\jarvis-mycourseville run mcv-mcp --setup-telegram
   ```

   Paste the token at the hidden prompt. The command checks the token with Telegram,
   lists who has messaged the bot, asks you to confirm which one is you, stores the token
   and chat id in Windows Credential Manager, and sends a test message.

Lost or leaked token: send `/token` to @BotFather to generate a new one (the old one stops
working), then run `--setup-telegram` again after `mcv-mcp --set-secret telegram-bot-token`.

## AI assessments

For each new assignment the watcher opens its page, downloads the files attached to the
instructions (up to 5: PDFs, images, text; never the submission slot), and asks Claude
to read them and give a personal verdict with a time estimate. The alert ends with a
tap-to-open link straight to the assignment on myCourseVille.

By default this runs through **Claude Code on your Claude subscription** (no extra cost,
counts toward your plan's usage): `claude.exe -p` in headless mode, locked down with
`--safe-mode` (no CLAUDE.md, plugins, hooks, MCP servers or skills), `--tools Read` as the
only tool, `--permission-prompts none` (anything needing permission is denied, so reads stay
in the temporary folder holding the attachments), `--strict-mcp-config` and
`--no-session-persistence`. The prompt is passed on stdin, never on the command line.
Measured on 2026-11-02 with Opus 5.5 at medium effort: about 30k tokens for an assignment
with two PDFs, about 2.5k for one with only written instructions.

Settings in `.env` (all optional):

| Variable | Default | Meaning |
|---|---|---|
| `MCV_SUMMARY_MODEL` | `claude-opus-5-5` | model for the assessment |
| `MCV_SUMMARY_EFFORT` | `medium` | `low` / `medium` / `high` |
| `MCV_ASSESSOR` | `claude-code` | set to `api` to always use the API key instead |
| `MCV_STUDENT_NAME` | `Student` | who the verdict talks to |

Fallback: if Claude Code is missing or fails and an API key is stored
(`mcv-mcp --set-secret anthropic-api-key`), the same assessment goes through the Anthropic
API on pay-as-you-go credit. With neither, alerts are sent without an assessment.

Try it on an existing assignment: `uv run python -m mcv_mcp.watcher --assess 10017:1000002`
(add `--send` to deliver it).

Security notes: the bot token is part of every Telegram API URL, so the watcher never logs
request URLs or raw network errors. Course text is HTML-escaped before formatting. The
watcher only ever sends to the confirmed chat id and ignores anything people send the bot.

## Urgent 2-hour and 1-hour alerts

A free Cloudflare Worker (`deadline-worker/`, cron every 5 minutes) sends one Telegram message
per task when 2 hours and again when 1 hour remain, headed with red alert emojis, so it
works while the PC is off. Each alert can be up to about 6 minutes late (5-minute cron plus
storage delay). Deploy or redeploy with `mcv-mcp --deploy-alerts`.

The hourly watcher uploads upcoming deadlines (course, title, due time, link; no descriptions)
whenever they change. The worker also holds the Telegram bot token, chat id and an upload
key as Cloudflare secrets, which cannot be read back. It never has the myCourseVille
password. The alerts use whichever deadline list is newer: this upload or the Worker's own
sync (next section).

The alert always says to ignore it if you have already submitted: it is the safety net, so
it never stays quiet on the strength of a submission check.

Stop it: delete the `mcv-deadline-alerts` Worker in the Cloudflare dashboard.

## Cloud sync: fresh data, missing work and the morning brief with the PC off

The same Worker also reads myCourseVille by itself, so nothing goes stale while the PC is
off. Deploy or redeploy with `mcv-mcp --deploy-alerts` (it asks Cloudflare only for the
permissions a deploy needs).

**What it holds.** After a sync that worked, the watcher uploads this PC's myCourseVille
*session cookie* and your student id. The password never leaves the PC: the Worker cannot
log in. The cookie is stored encrypted (AES-GCM) under a Worker secret that cannot be read
back, so the stored value alone is useless. When the session ends, the Worker says so once
on Telegram and waits; the next time the PC is on, the watcher logs in as usual and uploads
the new cookie. Changing your password or signing out of myCourseVille ends the session
for the Worker too.

**What it does.** Four times a day (05:00, 11:00, 17:00, 23:00 Bangkok) it reads, read-only:
the course list, each course's assignment list and score page, and the page of any past
assignment the lists no longer show. It is deliberately slow: at most 4 requests per
5-minute tick, one second apart, so a sync is about 20 requests over half an hour. Every
request is checked against a fixed list of read-only pages first (`src/mcv.js`), redirects
are never followed, and nothing is ever submitted.

**Missing work.** An assignment is *missing* when its deadline has passed and no file is
attached. The course list says "No submission" or "Submitted at ..." for the assignments it
shows; hidden ones are opened once (and again while a late hand-in is still plausible).

**Morning brief.** Once the Worker has data of its own it sends the 07:00 digest instead of
the PC: what is due in 7 days, what is missing from the last 14 days, and new scores. The
watcher asks the Worker first and stays quiet, so the brief arrives once whether the PC is
on or off. If the Worker's data is old, the brief says so.

**Phone connector.** The Worker is also a small read-only MCP server. `mcv-mcp
--connector-url` prints its private address (treat it like a password: the long token in it
is the only key). Add it in Claude under Settings, Connectors, Add custom connector, and the
Claude app can answer "what's due", "what am I missing" and "how are my grades" anywhere.
Tools: `overview`, `list_assignments`, `list_grades`, `refresh`.

Limits: it sees a new assignment at its next sync, so up to 6 hours late with the PC off.
New-assignment alerts with the AI assessment, file copies and chat replies still need the PC.

Turn the cloud sync off without touching the alerts: sign out of myCourseVille in a
browser (ends the session), or delete the `session` key in the Worker's KV namespace.

## Texting the bot back

A second background task, **myCourseVille chat** (`scripts/chat_run.py`, starts at logon,
restarts itself if it crashes), long-polls Telegram and answers your messages in a few
lines: "is that it?", "what's due friday?", "how long is HW3?".

- It answers **only** the chat id confirmed in `--setup-telegram`; anyone else who messages
  the bot gets no reply and nothing they send is stored.
- Answers come from the local snapshot (deadlines, instructions, recent announcements)
  plus the last few messages, including the alerts and digests the watcher sent. It never
  contacts myCourseVille itself.
- It runs headless Claude Code with **no tools at all** (`--tools ""`), `--safe-mode`, in
  an empty temporary folder, prompt on stdin. Measured: about 2k tokens per reply.
- At most 30 AI replies an hour. `/due` (next 7 days) and `/help` use no AI.
- Conversation log: the `chat_log` table in the snapshot DB. Listener log: `chat.log`.

Stop it: `schtasks /End /TN "myCourseVille chat"`, and `/Change /DISABLE` to keep it off.
While it runs, `mcv-mcp --setup-telegram` cannot read the bot's messages (Telegram allows one
reader), so stop the listener first if you ever need to redo the setup.

## LINE instead (optional)

LINE also works: if Telegram is not configured but `line-channel-token` and
`line-user-id` are stored, alerts go to LINE, bundled into one push per run because the
free plan allows about 300 messages a month in Thailand. Setup needs a LINE Official
Account with the Messaging API enabled (manager.line.biz), a long-lived channel access
token and "Your user ID" from developers.line.biz, and the bot added as a friend; store
both with `mcv-mcp --set-secret`.

## Where things are stored

| What | Where |
|---|---|
| MCV password, Telegram token and chat id, Anthropic key | Windows Credential Manager, service `mcv-mcp` |
| Snapshot DB, session cookie, logs | `MCV_STATE_DIR` from `.env`, e.g. `C:\Users\you\.mcv_mcp` |
| Copied course files | `%USERPROFILE%\myCourseVille` (`MCV_COPY_DIR` to change) |

`MCV_STATE_DIR` is deliberately outside `%LOCALAPPDATA%`: the Claude desktop app is a
packaged (MSIX) app, so processes it starts have their AppData writes redirected into its
private container. Without a fixed path, the MCP servers (started by Claude) and the
scheduled watcher (started by Windows) would keep two separate databases.

## Google Drive

Install Google Drive for desktop and add `%USERPROFILE%\myCourseVille` under
Preferences -> My computer -> Add folder. The copies then sync to Drive with no API
setup, and Claude's Google Drive connector can read them.

## Turning it off

```
schtasks /Change /TN "myCourseVille watcher" /DISABLE
```

// The cloud half of the myCourseVille bot. It keeps working while the PC is off:
//
//   - urgent 2-hour and 1-hour Telegram alerts (cron, every 5 minutes),
//   - a gentle read-only sync of myCourseVille four times a day, using the session cookie
//     the laptop uploads (never the password), stored encrypted,
//   - the morning brief: what is due, what is missing, new scores,
//   - a read-only connector for the Claude app (see mcp.js).
//
// It never submits, uploads, edits or deletes anything on myCourseVille (see mcv.js).
import { alertText, dueAlerts, pruneSent, sentKey, validDeadlines } from "./alerts.js";
import { cloudTick, isoSeconds } from "./cloud.js";
import { handleBody } from "./mcp.js";
import { seal, validSession } from "./session.js";
import { emptySnapshot } from "./sync.js";
import { pickDeadlines } from "./views.js";

const MAX_UPLOAD_BYTES = 256 * 1024;

async function sendTelegram(env, text) {
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: env.TELEGRAM_CHAT_ID,
      text: text.length > 4000 ? `${text.slice(0, 3990)}\n...` : text,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    }),
  });
  if (!response.ok) {
    // Never log the URL: it contains the bot token.
    console.error(`telegram send failed with status ${response.status}`);
  }
  return response.ok;
}

// Hashing first gives equal-length inputs, which timingSafeEqual needs.
async function sameSecret(given, expected) {
  if (!given || !expected) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function authorized(request, env) {
  return sameSecret((request.headers.get("authorization") || "").replace(/^Bearer /, ""), env.UPLOAD_TOKEN);
}

// The urgent alerts use whichever deadline list was refreshed last: the laptop's upload or
// the cloud's own sync. If anything about the cloud list is off, the upload is used.
async function currentDeadlines(env) {
  const uploaded = (await env.DEADLINES.get("deadlines", "json")) || [];
  try {
    const cloud = await env.DEADLINES.get("cloud_deadlines", "json");
    const uploadedAt = Number(await env.DEADLINES.get("deadlines_at")) || 0;
    return pickDeadlines(uploaded, uploadedAt, cloud);
  } catch {
    return uploaded;
  }
}

async function checkDeadlines(env, nowMs) {
  const deadlines = await currentDeadlines(env);
  const sent = (await env.DEADLINES.get("sent", "json")) || {};
  const alerts = dueAlerts(deadlines, sent, nowMs);
  if (alerts.length === 0) return;

  try {
    for (const [i, alert] of alerts.entries()) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1100)); // Telegram: ~1 message/second
      // Marked only after Telegram accepts it, so a failed send retries on the next check.
      if (await sendTelegram(env, alertText(alert))) {
        sent[sentKey(alert.deadline, alert.stage.key)] = nowMs;
      }
    }
  } finally {
    await env.DEADLINES.put("sent", JSON.stringify(pruneSent(sent, nowMs)));
  }
}

async function tick(env, nowMs) {
  // The urgent alerts come first and stand alone: nothing below may stop them.
  try {
    await checkDeadlines(env, nowMs);
  } catch (error) {
    console.error(`deadline check failed: ${error.name}`);
  }
  try {
    await cloudTick(
      {
        kv: env.DEADLINES,
        sessionKey: env.SESSION_KEY,
        fetchImpl: fetch,
        send: (text) => sendTelegram(env, text),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      },
      nowMs,
    );
  } catch (error) {
    console.error(`cloud tick failed: ${error.name}`);
  }
}

async function readJson(request) {
  const raw = await request.text();
  if (raw.length > MAX_UPLOAD_BYTES) return { error: new Response("Too large", { status: 413 }) };
  try {
    return { body: JSON.parse(raw) };
  } catch {
    return { error: new Response("Bad JSON", { status: 400 }) };
  }
}

async function handleUpload(request, env, pathname) {
  const kv = env.DEADLINES;

  if (pathname === "/deadlines" || pathname === "/known") {
    const { body, error } = await readJson(request);
    if (error) return error;
    const list = validDeadlines(body, pathname === "/known" ? 1000 : 300);
    if (!list) return new Response("Bad deadlines", { status: 400 });
    await kv.put(pathname.slice(1), JSON.stringify(list));
    if (pathname === "/deadlines") await kv.put("deadlines_at", String(Date.now()));
    return Response.json({ stored: list.length });
  }

  if (pathname === "/session") {
    if (!env.SESSION_KEY) return new Response("Session storage is not set up", { status: 503 });
    const { body, error } = await readJson(request);
    if (error) return error;
    const session = validSession(body);
    if (!session) return new Response("Bad session", { status: 400 });
    const sealed = await seal(env.SESSION_KEY, session);
    await kv.put("session", JSON.stringify({ ...sealed, updated_at: new Date().toISOString() }));
    await kv.put("want_sync", "1");
    return Response.json({ stored: true });
  }

  if (pathname === "/sync") {
    await kv.put("want_sync", "1");
    return Response.json({ queued: true });
  }

  if (pathname === "/status") {
    const ctl = await kv.get("ctl", "json");
    const sealed = await kv.get("session", "json");
    return Response.json({
      v: 2,
      cloud_digest: Boolean(ctl?.last_success),
      digest_date: ctl?.digest_date ?? "",
      digest_text: ctl?.digest_text ?? "",
      has_session: Boolean(sealed),
      session_updated_at: sealed?.updated_at ?? null,
      session_dead: Boolean(ctl?.session_dead_at),
      synced_at: ctl?.last_success ? isoSeconds(ctl.last_success) : null,
      sync_running: Boolean(ctl?.sync),
      sync_steps_left: ctl?.sync ? ctl.sync.tasks.length : 0,
      last_error: ctl?.last_error ?? "",
    });
  }

  if (pathname === "/test") {
    const ok = await sendTelegram(
      env,
      "<b>\u{1F6A8}\u{1F6A8} DEADLINE ALERTS ARE ON \u{1F6A8}\u{1F6A8}</b>\n" +
        "This is a test. You'll get a message like this 2 hours and 1 hour before each deadline, even with your PC off.",
    );
    return Response.json({ sent: ok }, { status: ok ? 200 : 502 });
  }

  return new Response("Not found", { status: 404 });
}

// The connector for the Claude app. Its address carries a long random token, checked here.
async function handleMcp(request, env) {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  }
  const { body, error } = await readJson(request);
  if (error) {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
  }
  const kv = env.DEADLINES;
  const [snapshot, ctl, sealed] = await Promise.all([
    kv.get("snapshot", "json"),
    kv.get("ctl", "json"),
    kv.get("session", "json"),
  ]);
  const reply = await handleBody(body, {
    snapshot: snapshot ?? emptySnapshot(),
    ctl,
    nowMs: Date.now(),
    hasSession: Boolean(sealed),
    requestSync: async () => {
      if (!sealed) return "The cloud login is not set up yet, so there is nothing to refresh.";
      if (ctl?.session_dead_at) return "The cloud login expired. Turn the laptop on for a few minutes to reconnect it.";
      if (ctl?.sync) return "A refresh is already running. Fresh data lands within about 30 minutes.";
      await kv.put("want_sync", "1");
      return "Refresh queued. It is deliberately slow, so check back in 10 to 40 minutes.";
    },
  });
  if (reply === undefined) return new Response(null, { status: 202 });
  return Response.json(reply);
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(tick(env, controller.scheduledTime));
  },

  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    const mcp = /^\/mcp\/([\w-]{20,200})$/.exec(pathname);
    if (mcp) {
      if (!(await sameSecret(mcp[1], env.MCP_TOKEN))) return new Response("Not found", { status: 404 });
      return handleMcp(request, env);
    }

    if (request.method !== "POST") return new Response("Not found", { status: 404 });
    if (!(await authorized(request, env))) return new Response("Unauthorized", { status: 401 });
    return handleUpload(request, env, pathname);
  },
};

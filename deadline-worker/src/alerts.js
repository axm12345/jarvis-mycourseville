// Which urgent deadline alerts are due right now, and what they say.
// Pure functions only, so the timing can be tested without Cloudflare or Telegram.

const HOUR = 60 * 60 * 1000;

// Latest stage first: a task first seen 30 minutes before its deadline gets only the
// 1-hour alert, not a misleading "2 hours left".
export const STAGES = [
  { key: "1h", withinMs: HOUR, heading: "\u{1F6A8}\u{1F6A8}\u{1F6A8} 1 HOUR LEFT \u{1F6A8}\u{1F6A8}\u{1F6A8}" },
  { key: "2h", withinMs: 2 * HOUR, heading: "\u{1F6A8}\u{1F6A8} 2 HOURS LEFT \u{1F6A8}\u{1F6A8}" },
];

// The due time is part of the key, so an extended deadline alerts again for the new time.
export function sentKey(deadline, stageKey) {
  return `${deadline.id}|${deadline.due_at}|${stageKey}`;
}

export function dueAlerts(deadlines, sent, nowMs) {
  const alerts = [];
  for (const deadline of deadlines) {
    const dueMs = Date.parse(deadline.due_at);
    if (Number.isNaN(dueMs) || dueMs <= nowMs) continue;
    const stage = STAGES.find((s) => dueMs - nowMs <= s.withinMs);
    if (stage && !sent[sentKey(deadline, stage.key)]) alerts.push({ deadline, stage });
  }
  return alerts.sort((a, b) => Date.parse(a.deadline.due_at) - Date.parse(b.deadline.due_at));
}

export function escapeHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function bangkokTime(dueMs) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Bangkok",
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(dueMs));
}

// Telegram HTML. Course text is escaped; only a link to myCourseVille itself becomes tappable.
export function alertText({ deadline, stage }) {
  const lines = [
    `<b>${stage.heading}</b>`,
    `<b>${escapeHtml(deadline.title)}</b>`,
    escapeHtml(deadline.course),
    `Due ${escapeHtml(bangkokTime(Date.parse(deadline.due_at)))}`,
  ];
  if (String(deadline.url || "").startsWith("https://www.mycourseville.com/")) {
    lines.push("", `<a href="${escapeHtml(deadline.url).replace(/"/g, "&quot;")}">Open in myCourseVille</a>`);
  }
  lines.push("", "Already submitted? Ignore this.");
  return lines.join("\n");
}

// Forget alerts for deadlines that have passed, so the stored state cannot grow forever.
export function pruneSent(sent, nowMs) {
  const kept = {};
  for (const [key, sentAt] of Object.entries(sent)) {
    if (nowMs - sentAt < 7 * 24 * HOUR) kept[key] = sentAt;
  }
  return kept;
}

// Only well-formed deadlines are accepted from an upload.
export function validDeadlines(body, max = 300) {
  if (!Array.isArray(body) || body.length > max) return null;
  for (const d of body) {
    if (typeof d !== "object" || d === null) return null;
    for (const field of ["id", "course", "title", "due_at"]) {
      if (typeof d[field] !== "string" || d[field].length === 0 || d[field].length > 500) return null;
    }
    if (d.url !== undefined && (typeof d.url !== "string" || d.url.length > 1000)) return null;
    if (Number.isNaN(Date.parse(d.due_at))) return null;
  }
  return body;
}

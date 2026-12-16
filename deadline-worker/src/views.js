// What the snapshot means: what is due, what is missing, where each course stands, and the
// morning brief. Pure functions, shared by the Telegram digest and the phone connector.

import { escapeHtml } from "./alerts.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const BANGKOK_OFFSET_MS = 7 * HOUR;
export const DIGEST_DAYS = 7;
const MISSING_DIGEST_DAYS = 14;

// "2100103 Music Theory, Harmony and Composition", like the laptop's alerts.
export function courseLabel(course, fallback = "?") {
  if (!course) return String(fallback);
  const title = String(course.title ?? "").replace(/\s*\[Section[^\]]*\]/g, "").replace(/�/g, "").trim();
  return `${String(course.course_no ?? "").split(".")[0]} ${title}`.trim() || String(fallback);
}

function labels(snapshot) {
  const map = {};
  for (const course of snapshot.courses ?? []) map[course.cv_cid] = courseLabel(course, course.cv_cid);
  return map;
}

function publicAssignment(a, label, nowMs) {
  const dueMs = Date.parse(a.due_at);
  return {
    id: a.id,
    course: label,
    title: a.title,
    due_at: a.due_at,
    url: a.url,
    status: a.sub === "submitted" ? "submitted" : a.sub === "none" ? "no file" : "not checked",
    submitted_at: a.submitted_at ?? null,
    late: Boolean(a.submitted_at && Date.parse(a.submitted_at) > dueMs),
    days_left: Math.round(((dueMs - nowMs) / DAY) * 10) / 10,
  };
}

// Dated assignments still ahead, soonest first.
export function upcoming(snapshot, nowMs, days = 60) {
  const label = labels(snapshot);
  return Object.values(snapshot.assignments ?? {})
    .filter((a) => a.due_at && Date.parse(a.due_at) > nowMs && Date.parse(a.due_at) <= nowMs + days * DAY)
    .sort((a, b) => Date.parse(a.due_at) - Date.parse(b.due_at) || a.id.localeCompare(b.id))
    .map((a) => publicAssignment(a, label[a.cv_cid] ?? a.cv_cid, nowMs));
}

// Deadline passed and nothing was handed in. Most recent first.
export function missing(snapshot, nowMs) {
  const label = labels(snapshot);
  return Object.values(snapshot.assignments ?? {})
    .filter((a) => a.due_at && Date.parse(a.due_at) <= nowMs && a.sub === "none")
    .sort((a, b) => Date.parse(b.due_at) - Date.parse(a.due_at) || a.id.localeCompare(b.id))
    .map((a) => publicAssignment(a, label[a.cv_cid] ?? a.cv_cid, nowMs));
}

// Deadline passed and handed in (or not checked yet). Most recent first.
export function finished(snapshot, nowMs) {
  const label = labels(snapshot);
  return Object.values(snapshot.assignments ?? {})
    .filter((a) => a.due_at && Date.parse(a.due_at) <= nowMs && a.sub !== "none")
    .sort((a, b) => Date.parse(b.due_at) - Date.parse(a.due_at) || a.id.localeCompare(b.id))
    .map((a) => publicAssignment(a, label[a.cv_cid] ?? a.cv_cid, nowMs));
}

// The same shape the laptop uploads for the urgent 2-hour and 1-hour alerts.
export function deadlinesFromSnapshot(snapshot, nowMs) {
  return upcoming(snapshot, nowMs).map(({ id, course, title, due_at, url }) => ({ id, course, title, due_at, url }));
}

// Whichever list was refreshed last is the one the urgent alerts use: the laptop's upload
// or the cloud's own ({ at, list }, written when a cloud sync finishes).
export function pickDeadlines(uploaded, uploadedAtMs, cloud) {
  const fromLaptop = Array.isArray(uploaded) ? uploaded : [];
  if (cloud && Array.isArray(cloud.list) && Number(cloud.at) > (uploadedAtMs || 0)) return cloud.list;
  return fromLaptop;
}

const num = (value) => (value === "" || value === null || value === undefined ? NaN : Number(value));

// Where one course stands, from MCV's own weights: a child counts for `weight` percent of
// its parent, a top-level item for `weight` percent of the course. Only released scores
// count, so `percent` is "of the part that has been graded" and `graded` says how much of
// the course that is.
export function courseStanding(rows) {
  const top = rows.filter((r) => !r.parent);
  let earned = 0;
  let graded = 0;
  let total = 0;
  for (const item of top) {
    const itemWeight = item.weight ?? num(item.max);
    if (!(itemWeight > 0)) continue;
    total += itemWeight;
    const children = rows.filter((r) => r.parent === item.id);
    const released = children.filter((c) => c.released && num(c.max) > 0);
    let fraction = null;
    let coverage = 0;
    if (released.length > 0) {
      const weightOf = (c) => (children.every((x) => x.weight > 0) ? c.weight : num(c.max));
      const all = children.reduce((sum, c) => sum + weightOf(c), 0);
      const done = released.reduce((sum, c) => sum + weightOf(c), 0);
      fraction = released.reduce((sum, c) => sum + (num(c.score) / num(c.max)) * weightOf(c), 0) / done;
      coverage = all > 0 ? done / all : 1;
    } else if (item.released && num(item.max) > 0) {
      fraction = num(item.score) / num(item.max);
      coverage = 1;
    }
    if (fraction === null) continue;
    earned += fraction * itemWeight * coverage;
    graded += itemWeight * coverage;
  }
  if (!(graded > 0)) return { percent: null, graded: 0 };
  return {
    percent: Math.round((earned / graded) * 1000) / 10,
    graded: Math.round((graded / (total || graded)) * 1000) / 10,
  };
}

export function standings(snapshot) {
  const label = labels(snapshot);
  return Object.entries(snapshot.grades ?? {})
    .map(([cvCid, rows]) => ({ course: label[cvCid] ?? cvCid, ...courseStanding(rows) }))
    .sort((a, b) => a.course.localeCompare(b.course));
}

export function gradeRows(snapshot) {
  const label = labels(snapshot);
  const rows = [];
  for (const [cvCid, items] of Object.entries(snapshot.grades ?? {})) {
    const title = Object.fromEntries(items.map((r) => [r.id, r.item]));
    for (const r of items) {
      rows.push({
        id: r.id,
        course: label[cvCid] ?? cvCid,
        item: r.item,
        score: r.released ? num(r.score) : null,
        max: Number.isNaN(num(r.max)) ? null : num(r.max),
        released: r.released,
        group: r.parent ? (title[r.parent] ?? "") : "",
        weight: r.weight,
      });
    }
  }
  return rows;
}

function bangkok(ms, options) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Bangkok", hour12: false, ...options }).format(new Date(ms));
}

const dueLabel = (ms) =>
  bangkok(ms, { weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).replace(",", "");

function bangkokDayNumber(ms) {
  return Math.floor((ms + BANGKOK_OFFSET_MS) / DAY);
}

// The morning brief (Telegram HTML), or null when there is nothing to say.
export function buildDigest(snapshot, nowMs, { pendingGrades = [], stale = "" } = {}) {
  const groups = { "Due today or tomorrow": [], "Due within 3 days": [], "Later this week": [] };
  for (const a of upcoming(snapshot, nowMs, DIGEST_DAYS)) {
    const dueMs = Date.parse(a.due_at);
    const days = bangkokDayNumber(dueMs) - bangkokDayNumber(nowMs);
    const key = days <= 1 ? "Due today or tomorrow" : days <= 3 ? "Due within 3 days" : "Later this week";
    const done = a.status === "submitted" ? " (handed in)" : "";
    groups[key].push(`- ${escapeHtml(dueLabel(dueMs))}  ${escapeHtml(a.course)}: ${escapeHtml(a.title)}${done}`);
  }

  const allMissing = missing(snapshot, nowMs);
  const recent = allMissing.filter((a) => nowMs - Date.parse(a.due_at) <= MISSING_DIGEST_DAYS * DAY);
  const older = allMissing.length - recent.length;

  const parts = [];
  for (const [heading, items] of Object.entries(groups)) {
    if (items.length) parts.push("", `<b>${heading}</b>`, ...items);
  }
  if (recent.length || older) {
    parts.push("", "<b>Missing (deadline passed, no file attached)</b>");
    for (const a of recent) {
      parts.push(`- ${escapeHtml(a.course)}: ${escapeHtml(a.title)}, was due ${escapeHtml(dueLabel(Date.parse(a.due_at)))}`);
    }
    if (older) parts.push(`- plus ${older} older than ${MISSING_DIGEST_DAYS} days`);
  }
  if (pendingGrades.length) {
    const label = labels(snapshot);
    parts.push("", "<b>New scores</b>");
    for (const g of pendingGrades.slice(0, 15)) {
      parts.push(`- ${escapeHtml(label[g.cv_cid] ?? g.cv_cid)}: ${escapeHtml(g.item)} ${escapeHtml(g.score)}/${escapeHtml(g.max)}`);
    }
  }
  if (parts.length === 0) return null;

  const lines = [`<b>myCourseVille: next ${DIGEST_DAYS} days</b>`, ...parts];
  if (stale) lines.push("", `<i>${escapeHtml(stale)}</i>`);
  return lines.join("\n");
}

// One line for the brief when the data is old, or "" when it is fresh.
export function staleNote(snapshot, ctl, nowMs) {
  const syncedMs = snapshot?.synced_at ? Date.parse(snapshot.synced_at) : 0;
  if (!syncedMs) return "";
  if (nowMs - syncedMs < 13 * HOUR) return "";
  const when = dueLabel(syncedMs);
  return ctl?.session_dead_at
    ? `Data from ${when}. The cloud login expired: turn your laptop on for a few minutes to reconnect.`
    : `Data from ${when}. The last cloud refresh did not finish.`;
}

export function overview(snapshot, ctl, nowMs, hasSession) {
  const due = upcoming(snapshot, nowMs);
  const week = due.filter((a) => Date.parse(a.due_at) - nowMs <= 7 * DAY);
  return {
    synced_at: snapshot.synced_at,
    cloud_login: !hasSession ? "not set up" : ctl?.session_dead_at ? "expired" : "ok",
    refresh_running: Boolean(ctl?.sync),
    due_in_7_days: week.length,
    due_ahead: due.length,
    missing: missing(snapshot, nowMs).length,
    next_due: due.slice(0, 3),
    courses: standings(snapshot),
  };
}

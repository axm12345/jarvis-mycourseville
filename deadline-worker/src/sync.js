// The cloud sync as a queue of small steps, so it stays gentle on myCourseVille and inside
// a free Worker's limits: a few requests per 5-minute cron tick, one second apart.
//
// Everything here is pure (state in, state out). index.js does the fetching and storage.

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BANGKOK_OFFSET_MS = 7 * HOUR;

export const FETCH_BUDGET = 4; // myCourseVille requests per cron tick
export const SYNC_HOURS = [5, 11, 17, 23]; // Bangkok hours a sync starts in
export const SYNC_TIMEOUT_MS = 3 * HOUR;
export const MAX_RETRIES = 6;

export function bangkokHour(nowMs) {
  return new Date(nowMs + BANGKOK_OFFSET_MS).getUTCHours();
}

export function bangkokDate(nowMs) {
  return new Date(nowMs + BANGKOK_OFFSET_MS).toISOString().slice(0, 10);
}

export function emptySnapshot() {
  return { v: 1, synced_at: null, courses: [], assignments: {}, grades: {}, grades_seen: null };
}

// Cron state. Only the cron writes it, so two writers can never overwrite each other.
export function firstControl(nowMs) {
  return {
    v: 1,
    sync: null,
    last_attempt: 0,
    last_success: 0,
    last_error: "",
    session_dead_at: 0,
    // Today's digest already went out from the laptop on the day this is first deployed.
    digest_date: bangkokDate(nowMs),
    digest_text: "",
    pending_grades: [],
  };
}

// Should a sync start on this tick?
export function shouldStartSync(ctl, nowMs, { hasSession, sessionUpdatedMs = 0, wantSync = false }) {
  if (ctl.sync || !hasSession) return false;
  // A dead login is only retried once the laptop has uploaded a newer session.
  if (ctl.session_dead_at && sessionUpdatedMs <= ctl.session_dead_at) return false;
  const sinceAttempt = nowMs - (ctl.last_attempt || 0);
  if (wantSync) return sinceAttempt >= 10 * MINUTE;
  if (SYNC_HOURS.includes(bangkokHour(nowMs)) && sinceAttempt >= 3 * HOUR) return true;
  // Catch up after a missed window or a failed run.
  return nowMs - (ctl.last_success || 0) >= 26 * HOUR && sinceAttempt >= 2 * HOUR;
}

export function startSync(nowMs) {
  return { started_at: nowMs, tasks: ["init"], retries: 0, failed_courses: 0, ok_courses: 0, errors: [] };
}

export function taskCost(task) {
  if (task === "init" || task.startsWith("course:")) return 2;
  if (task.startsWith("ws:")) return 1;
  return 0;
}

// Assignments the laptop knows about that the course lists no longer show (instructors hide
// old ones). They are added so their submission can be checked once on their own page.
export function mergeKnown(snapshot, known, nowIso) {
  const current = new Set(snapshot.courses.map((c) => c.cv_cid));
  for (const item of Array.isArray(known) ? known : []) {
    const match = /^(\d+):(\d+)$/.exec(item.id ?? "");
    if (!match || !current.has(match[1]) || snapshot.assignments[item.id]) continue;
    snapshot.assignments[item.id] = {
      id: item.id,
      cv_cid: match[1],
      item_id: match[2],
      title: item.title,
      due_at: item.due_at,
      due_text: "",
      url: item.url || `https://www.mycourseville.com/?q=courseville/worksheet/${match[1]}/${match[2]}`,
      sub: "unknown",
      submitted_at: null,
      listed: false,
      sub_checked_at: null,
      first_seen: nowIso,
    };
  }
  return snapshot;
}

// Drop what belongs to courses that are no longer in the current semester's list.
export function pruneToCourses(snapshot) {
  const current = new Set(snapshot.courses.map((c) => c.cv_cid));
  if (current.size === 0) return snapshot;
  for (const [id, a] of Object.entries(snapshot.assignments)) {
    if (!current.has(a.cv_cid)) delete snapshot.assignments[id];
  }
  for (const cvCid of Object.keys(snapshot.grades)) {
    if (!current.has(cvCid)) delete snapshot.grades[cvCid];
  }
  return snapshot;
}

// Fold one course's freshly read pages into the snapshot. A null argument means that page
// could not be read, so what was known before is kept.
export function applyCourse(snapshot, cvCid, assignments, grades, nowIso) {
  if (assignments) {
    const listed = new Set(assignments.map((a) => a.id));
    for (const old of Object.values(snapshot.assignments)) {
      if (old.cv_cid === String(cvCid) && !listed.has(old.id)) old.listed = false;
    }
    for (const fresh of assignments) {
      const old = snapshot.assignments[fresh.id];
      // The list only says "submitted" or "no submission". If it says neither, keep what a
      // worksheet check found earlier rather than forgetting it.
      const keepOld = fresh.sub === "unknown" && old && old.sub !== "unknown";
      snapshot.assignments[fresh.id] = {
        ...fresh,
        sub: keepOld ? old.sub : fresh.sub,
        submitted_at: keepOld ? old.submitted_at : fresh.submitted_at,
        listed: true,
        sub_checked_at: fresh.sub === "unknown" ? (old?.sub_checked_at ?? null) : nowIso,
        first_seen: old?.first_seen ?? nowIso,
      };
    }
  }
  if (grades) snapshot.grades[String(cvCid)] = grades;
  return snapshot;
}

// Which assignments need their own page opened to learn whether work was handed in.
// Listed ones never do (the list says so). The rest are checked once, then re-checked only
// while a late hand-in is still plausible. One request each, so this stays a short list.
export function worksheetQueue(snapshot, nowMs) {
  const queue = [];
  for (const a of Object.values(snapshot.assignments)) {
    if (a.sub === "submitted" || !a.due_at) continue;
    if (a.listed && a.sub !== "unknown") continue;
    const dueMs = Date.parse(a.due_at);
    if (Number.isNaN(dueMs) || dueMs > nowMs) continue; // not due yet: nothing can be missing
    const checkedMs = a.sub_checked_at ? Date.parse(a.sub_checked_at) : 0;
    const overdue = nowMs - dueMs;
    const wait = !checkedMs ? 0 : overdue <= 14 * DAY ? 20 * HOUR : overdue <= 60 * DAY ? 7 * DAY : Infinity;
    if (nowMs - checkedMs >= wait) queue.push(a.id);
  }
  return queue.sort();
}

export function applyWorksheet(snapshot, id, result, nowIso) {
  const a = snapshot.assignments[id];
  if (!a) return snapshot;
  a.sub_checked_at = nowIso;
  // An unreadable page never downgrades something already known.
  if (result.sub !== "unknown" || a.sub === "unknown") {
    a.sub = result.sub;
    a.submitted_at = result.submitted_at ?? null;
  }
  return snapshot;
}

// Scores that appeared or changed since the last finished sync. The first sync only records
// what exists, so it does not announce a whole semester of old grades.
export function newGrades(snapshot) {
  const seen = snapshot.grades_seen;
  const current = {};
  const fresh = [];
  for (const rows of Object.values(snapshot.grades)) {
    for (const row of rows) {
      if (!row.released) continue;
      current[row.id] = row.score;
      if (seen && seen[row.id] !== row.score) fresh.push({ ...row });
    }
  }
  snapshot.grades_seen = current;
  return fresh;
}

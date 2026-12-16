// One cron tick of the cloud side: maybe start a sync, do a few of its steps, maybe send the
// morning brief. Storage, network, Telegram and the clock are passed in, so the whole flow
// runs under node in the tests.
//
// KV keys, one writer each so nothing overwrites anything:
//   cron writes   ctl, snapshot, cloud_deadlines
//   uploads write session, known, want_sync, deadlines, deadlines_at

import {
  MCVError,
  SignedOut,
  assignmentQuery,
  getCourses,
  getPage,
  homeQuery,
  portfolioQuery,
  worksheetQuery,
} from "./mcv.js";
import { looksSignedIn, parseAssignments, parseGrades, parseSemesters, parseWorksheetSubmission } from "./parse.js";
import { unseal } from "./session.js";
import {
  FETCH_BUDGET,
  MAX_RETRIES,
  SYNC_TIMEOUT_MS,
  applyCourse,
  applyWorksheet,
  bangkokDate,
  bangkokHour,
  emptySnapshot,
  firstControl,
  mergeKnown,
  newGrades,
  pruneToCourses,
  shouldStartSync,
  startSync,
  taskCost,
  worksheetQueue,
} from "./sync.js";
import { buildDigest, deadlinesFromSnapshot, staleNote } from "./views.js";

const MINUTE = 60 * 1000;
const PACE_MS = 1100; // between two myCourseVille requests
const MAX_WORKSHEETS = 40; // per sync
const DIGEST_HOUR = 7; // Bangkok

const SIGNED_OUT_NOTICE =
  "<b>Cloud refresh is signed out of myCourseVille.</b>\n" +
  "Turn your laptop on for a few minutes and it reconnects by itself. " +
  "Until then, alerts and the morning brief use the last data I have.";

export const isoSeconds = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "+00:00");

function note(sync, text) {
  sync.errors = [...sync.errors, String(text).slice(0, 160)].slice(-10);
}

function endSync(ctl, reason) {
  ctl.last_error = reason;
  ctl.sync = null;
}

async function markSignedOut(deps, ctl, nowMs, reason) {
  const firstTime = !ctl.session_dead_at;
  ctl.session_dead_at = nowMs;
  endSync(ctl, reason);
  if (firstTime) await deps.send(SIGNED_OUT_NOTICE);
}

async function runTask(task, { deps, ctl, snapshot, session, paced, nowMs }) {
  const sync = ctl.sync;
  const nowIso = isoSeconds(nowMs);
  const get = (query) => paced(() => getPage(session, query, deps.fetchImpl));

  if (task === "init") {
    const home = await get(homeQuery());
    if (!looksSignedIn(home)) throw new SignedOut("the home page is signed out");
    const semesters = parseSemesters(home);
    if (semesters.length === 0) throw new SignedOut("the home page has no semester list");
    snapshot.courses = await paced(() => getCourses(session, semesters[0], deps.fetchImpl));
    mergeKnown(snapshot, await deps.kv.get("known", "json"), nowIso);
    sync.tasks.push(...snapshot.courses.map((c) => `course:${c.cv_cid}`), "plan");
    return;
  }

  if (task.startsWith("course:")) {
    const cvCid = task.slice("course:".length);
    // undefined = the page could not be read, so what was known is kept.
    const read = async (query, parse) => {
      try {
        const html = await get(query);
        if (!looksSignedIn(html)) throw new SignedOut("signed out");
        return parse(html);
      } catch (error) {
        if (!(error instanceof MCVError)) throw error;
        note(sync, `${query}: ${error.message}`);
        return undefined;
      }
    };
    const assignments = await read(assignmentQuery(cvCid), (html) => parseAssignments(html, cvCid));
    const grades = await read(portfolioQuery(cvCid, session.username), (html) => parseGrades(html, cvCid));
    applyCourse(snapshot, cvCid, assignments ?? null, grades ?? null, nowIso);
    if (assignments === undefined && grades === undefined) sync.failed_courses += 1;
    else sync.ok_courses += 1;
    return;
  }

  if (task === "plan") {
    if (sync.ok_courses === 0) throw new SignedOut("no course page could be read");
    const queue = worksheetQueue(snapshot, nowMs).slice(0, MAX_WORKSHEETS);
    sync.tasks.push(...queue.map((id) => `ws:${id}`), "finish");
    return;
  }

  if (task.startsWith("ws:")) {
    const [cvCid, itemId] = task.slice("ws:".length).split(":");
    try {
      const html = await get(worksheetQuery(cvCid, itemId));
      applyWorksheet(snapshot, `${cvCid}:${itemId}`, parseWorksheetSubmission(html), nowIso);
    } catch (error) {
      if (!(error instanceof MCVError)) throw error;
      note(sync, `worksheet ${itemId}: ${error.message}`);
    }
    return;
  }

  if (task === "finish") {
    pruneToCourses(snapshot);
    snapshot.synced_at = nowIso;
    const fresh = newGrades(snapshot).map(({ cv_cid, item, score, max }) => ({ cv_cid, item, score, max }));
    ctl.pending_grades = [...(ctl.pending_grades ?? []), ...fresh].slice(-30);
    ctl.last_success = nowMs;
    await deps.kv.put(
      "cloud_deadlines",
      JSON.stringify({ at: nowMs, list: deadlinesFromSnapshot(snapshot, nowMs) }),
    );
    endSync(ctl, sync.errors.slice(-3).join("; "));
    return;
  }

  throw new Error(`unknown sync task ${task}`);
}

// Work through the queue until this tick's request budget is used up.
async function stepSync(deps, ctl, snapshot, sealed, nowMs) {
  if (nowMs - ctl.sync.started_at > SYNC_TIMEOUT_MS) return endSync(ctl, "the refresh took too long and was stopped");

  let session;
  try {
    session = await unseal(deps.sessionKey, sealed);
  } catch {
    return markSignedOut(deps, ctl, nowMs, "the stored session could not be read");
  }

  let budget = FETCH_BUDGET;
  let requests = 0;
  const paced = async (send) => {
    if (requests++ > 0) await deps.sleep(PACE_MS);
    return send();
  };

  while (ctl.sync && ctl.sync.tasks.length > 0 && taskCost(ctl.sync.tasks[0]) <= budget) {
    const sync = ctl.sync;
    const task = sync.tasks[0];
    budget -= taskCost(task);
    try {
      await runTask(task, { deps, ctl, snapshot, session, paced, nowMs });
    } catch (error) {
      if (error instanceof SignedOut) return markSignedOut(deps, ctl, nowMs, error.message);
      sync.retries += 1;
      note(sync, `${task}: ${error instanceof MCVError ? error.message : error.name}`);
      if (sync.retries > MAX_RETRIES) endSync(ctl, `stopped after repeated errors at ${task.split(":")[0]}`);
      return; // the same step is tried again on the next tick
    }
    if (ctl.sync) {
      sync.tasks.shift();
      sync.retries = 0;
    }
  }
}

// deps: { kv, sessionKey, fetchImpl, send(text) -> bool, sleep(ms) }
export async function cloudTick(deps, nowMs) {
  const { kv } = deps;
  const stored = await kv.get("ctl", "json");
  const ctl = stored ?? firstControl(nowMs);
  let dirty = !stored;

  const sealed = await kv.get("session", "json");
  const hasSession = Boolean(sealed && deps.sessionKey);
  const sessionUpdatedMs = sealed ? Date.parse(sealed.updated_at) || 0 : 0;
  const wantSync = Boolean(await kv.get("want_sync"));

  // A session uploaded after the old one died gets a fresh chance.
  if (ctl.session_dead_at && sessionUpdatedMs > ctl.session_dead_at) {
    ctl.session_dead_at = 0;
    dirty = true;
  }

  if (shouldStartSync(ctl, nowMs, { hasSession, sessionUpdatedMs, wantSync })) {
    ctl.sync = startSync(nowMs);
    ctl.last_attempt = nowMs;
    dirty = true;
  }
  if (wantSync && (ctl.sync || !hasSession || ctl.session_dead_at)) await kv.delete("want_sync");

  let snapshot = null;
  if (ctl.sync) {
    snapshot = (await kv.get("snapshot", "json")) ?? emptySnapshot();
    await stepSync(deps, ctl, snapshot, sealed, nowMs);
    await kv.put("snapshot", JSON.stringify(snapshot));
    dirty = true;
  }

  // The morning brief, once the cloud has data of its own. A sync that is still running
  // gets up to 90 minutes to finish first, so the brief is as fresh as it can be.
  const today = bangkokDate(nowMs);
  const syncBusy = ctl.sync && nowMs - ctl.sync.started_at < 90 * MINUTE;
  if (ctl.last_success && bangkokHour(nowMs) >= DIGEST_HOUR && ctl.digest_date !== today && !syncBusy) {
    snapshot = snapshot ?? (await kv.get("snapshot", "json")) ?? emptySnapshot();
    const text = buildDigest(snapshot, nowMs, {
      pendingGrades: ctl.pending_grades ?? [],
      stale: staleNote(snapshot, ctl, nowMs),
    });
    if (!text || (await deps.send(text))) {
      ctl.digest_date = today;
      ctl.digest_text = text ?? "";
      ctl.pending_grades = [];
      dirty = true;
    }
  }

  if (dirty) await kv.put("ctl", JSON.stringify(ctl));
  return ctl;
}

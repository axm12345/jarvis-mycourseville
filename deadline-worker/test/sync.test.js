import assert from "node:assert/strict";
import { test } from "node:test";

import {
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
  taskCost,
  worksheetQueue,
} from "../src/sync.js";

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-11-14T10:00:00Z"); // 17:00 in Bangkok
const ISO = "2026-11-14T10:00:00+00:00";
const session = { hasSession: true, sessionUpdatedMs: NOW - DAY };

test("Bangkok clock", () => {
  assert.equal(bangkokHour(NOW), 17);
  assert.equal(bangkokDate(Date.parse("2026-11-14T18:30:00Z")), "2026-11-15");
});

test("a sync starts in its windows, not in between, and never twice at once", () => {
  const ctl = { ...firstControl(NOW), last_attempt: NOW - 6 * HOUR, last_success: NOW - 6 * HOUR };
  assert.equal(shouldStartSync(ctl, NOW, session), true); // 17:00 is a window
  assert.equal(shouldStartSync(ctl, NOW + 2 * HOUR, session), false); // 19:00 is not
  assert.equal(shouldStartSync({ ...ctl, last_attempt: NOW - HOUR }, NOW, session), false); // ran an hour ago
  assert.equal(shouldStartSync({ ...ctl, sync: { tasks: [] } }, NOW, session), false);
  assert.equal(shouldStartSync(ctl, NOW, { hasSession: false }), false);
});

test("a manual request starts one, but not more than every 10 minutes", () => {
  const ctl = { ...firstControl(NOW), last_attempt: NOW - 2 * HOUR, last_success: NOW - 2 * HOUR };
  const at = NOW + 2 * HOUR; // 19:00, outside the windows
  assert.equal(shouldStartSync(ctl, at, { ...session, wantSync: true }), true);
  assert.equal(shouldStartSync({ ...ctl, last_attempt: at - 5 * 60 * 1000 }, at, { ...session, wantSync: true }), false);
});

test("a stale snapshot is retried outside the windows", () => {
  const at = NOW + 2 * HOUR;
  const ctl = { ...firstControl(NOW), last_attempt: at - 3 * HOUR, last_success: at - 27 * HOUR };
  assert.equal(shouldStartSync(ctl, at, session), true);
});

test("a dead login waits for a newer session", () => {
  const ctl = { ...firstControl(NOW), session_dead_at: NOW - HOUR };
  assert.equal(shouldStartSync(ctl, NOW, { hasSession: true, sessionUpdatedMs: NOW - DAY, wantSync: true }), false);
  assert.equal(shouldStartSync(ctl, NOW, { hasSession: true, sessionUpdatedMs: NOW - 60, wantSync: true }), true);
});

test("step costs", () => {
  assert.equal(taskCost("init"), 2);
  assert.equal(taskCost("course:10016"), 2);
  assert.equal(taskCost("ws:10016:1"), 1);
  assert.equal(taskCost("plan"), 0);
  assert.equal(taskCost("finish"), 0);
});

const listed = (id, due_at, sub) => ({
  id,
  cv_cid: id.split(":")[0],
  item_id: id.split(":")[1],
  title: id,
  due_at,
  due_text: "",
  url: "",
  sub,
  submitted_at: sub === "submitted" ? due_at : null,
});

test("applyCourse keeps hidden assignments and what a worksheet check learned", () => {
  const snap = emptySnapshot();
  applyCourse(snap, "1", [listed("1:1", "2026-11-01T00:00:00+00:00", "none"), listed("1:2", "2026-11-20T00:00:00+00:00", "none")], null, ISO);
  applyWorksheet(snap, "1:1", { sub: "submitted", submitted_at: "2026-11-02T00:00:00+00:00" }, ISO);

  // Next sync: 1:1 is hidden by the instructor, 1:2 comes back with nothing readable.
  applyCourse(snap, "1", [listed("1:2", "2026-11-20T00:00:00+00:00", "unknown")], null, ISO);
  assert.equal(snap.assignments["1:1"].listed, false);
  assert.equal(snap.assignments["1:1"].sub, "submitted");
  assert.equal(snap.assignments["1:2"].listed, true);
  assert.equal(snap.assignments["1:2"].sub, "none"); // not forgotten
});

test("applyCourse leaves grades alone when the page could not be read", () => {
  const snap = emptySnapshot();
  applyCourse(snap, "1", null, [{ id: "1:9", released: true, score: "5" }], ISO);
  applyCourse(snap, "1", null, null, ISO);
  assert.equal(snap.grades["1"].length, 1);
});

test("mergeKnown adds only unseen assignments of current courses", () => {
  const snap = emptySnapshot();
  snap.courses = [{ cv_cid: "1" }];
  applyCourse(snap, "1", [listed("1:1", "2026-11-01T00:00:00+00:00", "none")], null, ISO);
  mergeKnown(
    snap,
    [
      { id: "1:1", course: "c", title: "already there", due_at: "2026-11-01T00:00:00+00:00" },
      { id: "1:7", course: "c", title: "hidden one", due_at: "2026-10-01T00:00:00+00:00" },
      { id: "2:1", course: "old", title: "last semester", due_at: "2026-03-01T00:00:00+00:00" },
      { id: "garbage", course: "c", title: "x", due_at: "2026-03-01T00:00:00+00:00" },
    ],
    ISO,
  );
  assert.deepEqual(Object.keys(snap.assignments).sort(), ["1:1", "1:7"]);
  assert.equal(snap.assignments["1:1"].title, "1:1");
  assert.equal(snap.assignments["1:7"].sub, "unknown");
  assert.equal(snap.assignments["1:7"].url, "https://www.mycourseville.com/?q=courseville/worksheet/1/7");
});

test("worksheet checks: only past-due work that the lists cannot answer", () => {
  const snap = emptySnapshot();
  const past = (days) => new Date(NOW - days * DAY).toISOString();
  const add = (id, fields) => (snap.assignments[id] = { id, cv_cid: "1", sub: "unknown", listed: false, sub_checked_at: null, ...fields });
  add("1:1", { due_at: past(3) }); // never checked
  add("1:2", { due_at: past(3), sub: "submitted" }); // done
  add("1:3", { due_at: past(-3) }); // not due yet
  add("1:4", { due_at: past(3), sub: "none", listed: true }); // the list already says
  add("1:5", { due_at: past(3), sub: "none", sub_checked_at: new Date(NOW - 2 * HOUR).toISOString() }); // checked today
  add("1:6", { due_at: past(3), sub: "none", sub_checked_at: new Date(NOW - 21 * HOUR).toISOString() }); // check again
  add("1:7", { due_at: past(30), sub: "none", sub_checked_at: new Date(NOW - 3 * DAY).toISOString() }); // weekly now
  add("1:8", { due_at: past(30), sub: "none", sub_checked_at: new Date(NOW - 8 * DAY).toISOString() });
  add("1:9", { due_at: past(90), sub: "none", sub_checked_at: new Date(NOW - 40 * DAY).toISOString() }); // settled
  add("1:10", { due_at: null });
  assert.deepEqual(worksheetQueue(snap, NOW), ["1:1", "1:6", "1:8"]);
});

test("an unreadable worksheet never downgrades what is known", () => {
  const snap = emptySnapshot();
  snap.assignments["1:1"] = { id: "1:1", sub: "none", submitted_at: null };
  applyWorksheet(snap, "1:1", { sub: "unknown", submitted_at: null }, ISO);
  assert.equal(snap.assignments["1:1"].sub, "none");
  assert.equal(snap.assignments["1:1"].sub_checked_at, ISO);
  applyWorksheet(snap, "1:404", { sub: "none" }, ISO); // unknown id is ignored
});

test("new scores are announced after the first sync, not during it", () => {
  const snap = emptySnapshot();
  snap.grades["1"] = [
    { id: "1:1", item: "Quiz", score: "4", max: "10", released: true },
    { id: "1:2", item: "Final", score: "", max: "50", released: false },
  ];
  assert.deepEqual(newGrades(snap), []);
  snap.grades["1"][1] = { id: "1:2", item: "Final", score: "40", max: "50", released: true };
  snap.grades["1"][0].score = "5"; // re-graded
  assert.deepEqual(
    newGrades(snap).map((g) => `${g.item} ${g.score}`),
    ["Quiz 5", "Final 40"],
  );
  assert.deepEqual(newGrades(snap), []);
});

test("data of courses that left the list is dropped", () => {
  const snap = emptySnapshot();
  snap.courses = [{ cv_cid: "1" }];
  snap.assignments = { "1:1": { cv_cid: "1" }, "2:1": { cv_cid: "2" } };
  snap.grades = { 1: [], 2: [] };
  pruneToCourses(snap);
  assert.deepEqual(Object.keys(snap.assignments), ["1:1"]);
  assert.deepEqual(Object.keys(snap.grades), ["1"]);
  // An empty course list (a failed read) must not wipe everything.
  snap.courses = [];
  pruneToCourses(snap);
  assert.deepEqual(Object.keys(snap.assignments), ["1:1"]);
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { parseGrades } from "../src/parse.js";
import {
  buildDigest,
  courseLabel,
  courseStanding,
  deadlinesFromSnapshot,
  finished,
  gradeRows,
  missing,
  overview,
  pickDeadlines,
  staleNote,
  upcoming,
} from "../src/views.js";
import { PORTFOLIO_10016 } from "./fixtures.js";

const HOUR = 3600 * 1000;
const NOW = Date.parse("2026-11-14T10:00:00Z"); // Sat 14 Nov, 17:00 in Bangkok

function snapshot() {
  const a = (id, title, due_at, sub, submitted_at = null) => ({ id, cv_cid: id.split(":")[0], title, due_at, url: `u/${id}`, sub, submitted_at });
  return {
    synced_at: "2026-11-14T09:30:00+00:00",
    courses: [
      { cv_cid: "10016", course_no: "2100103.i", title: "Music Theory  [Section 1]" },
      { cv_cid: "10014", course_no: "2100101.i", title: "Intro to Astronomy   [Section 1]" },
    ],
    assignments: Object.fromEntries(
      [
        a("10016:1", "Group <Poster>", "2026-11-15T01:15:00+00:00", "none"),
        a("10014:2", "HW6", "2026-11-17T02:30:00+00:00", "submitted", "2026-11-13T00:00:00+00:00"),
        a("10016:3", "Reflection note", "2026-11-20T15:00:00+00:00", "none"),
        a("10016:4", "Practice_B", "2026-11-10T06:00:00+00:00", "none"),
        a("10016:5", "Ancient lab", "2026-09-10T05:00:00+00:00", "none"),
        a("10016:6", "HW2", "2026-09-15T02:30:00+00:00", "submitted", "2026-10-22T03:05:12+00:00"),
        a("10014:7", "Not checked yet", "2026-11-01T00:00:00+00:00", "unknown"),
        a("10014:8", "No date", null, "none"),
      ].map((row) => [row.id, row]),
    ),
    grades: { 10016: parseGrades(PORTFOLIO_10016, "10016") },
  };
}

test("course labels match the laptop's alerts", () => {
  assert.equal(courseLabel({ course_no: "2100103.i", title: "Music Theory  [Section 1]" }), "2100103 Music Theory");
  assert.equal(courseLabel(undefined, "10016"), "10016");
});

test("upcoming is soonest first with its status", () => {
  const rows = upcoming(snapshot(), NOW);
  assert.deepEqual(rows.map((r) => r.title), ["Group <Poster>", "HW6", "Reflection note"]);
  assert.equal(rows[0].course, "2100103 Music Theory");
  assert.equal(rows[0].status, "no file");
  assert.equal(rows[1].status, "submitted");
  assert.equal(rows[0].days_left, 0.6);
});

test("missing is past due with nothing handed in, newest first", () => {
  const rows = missing(snapshot(), NOW);
  assert.deepEqual(rows.map((r) => r.title), ["Practice_B", "Ancient lab"]);
});

test("finished work knows when it was late", () => {
  const rows = finished(snapshot(), NOW);
  assert.deepEqual(rows.map((r) => r.title), ["Not checked yet", "HW2"]);
  assert.equal(rows[1].late, true);
  assert.equal(rows[0].status, "not checked");
});

test("course standing uses MCV's weights and only released scores", () => {
  assert.deepEqual(courseStanding(parseGrades(PORTFOLIO_10016, "10016")), { percent: 81.1, graded: 90 });
  assert.deepEqual(courseStanding([]), { percent: null, graded: 0 });
  // No weights at all: fall back to points.
  assert.deepEqual(
    courseStanding([
      { id: "a", parent: "", item: "Quiz", score: "4", max: "10", released: true, weight: null },
      { id: "b", parent: "", item: "Mid", score: "30", max: "40", released: true, weight: null },
      { id: "c", parent: "", item: "Final", score: "", max: "50", released: false, weight: null },
    ]),
    { percent: 68, graded: 50 },
  );
});

test("grade rows carry the group name", () => {
  const rows = gradeRows(snapshot());
  assert.equal(rows[1].group, "Participation");
  assert.equal(rows[1].score, 3);
  assert.equal(rows[0].score, null);
});

test("the alerts use whichever deadline list is newer", () => {
  const laptop = [{ id: "L" }];
  const cloud = { at: 2000, list: [{ id: "C" }] };
  assert.deepEqual(pickDeadlines(laptop, 1000, cloud), cloud.list);
  assert.deepEqual(pickDeadlines(laptop, 3000, cloud), laptop);
  assert.deepEqual(pickDeadlines(laptop, 0, null), laptop);
  assert.deepEqual(pickDeadlines(null, 0, { at: 5, list: "broken" }), []);
});

test("deadlines for the urgent alerts have the laptop's shape", () => {
  assert.deepEqual(deadlinesFromSnapshot(snapshot(), NOW)[0], {
    id: "10016:1",
    course: "2100103 Music Theory",
    title: "Group <Poster>",
    due_at: "2026-11-15T01:15:00+00:00",
    url: "u/10016:1",
  });
});

test("the morning brief groups what is due, lists what is missing, and escapes course text", () => {
  const text = buildDigest(snapshot(), NOW, {
    pendingGrades: [{ cv_cid: "10016", item: "Quiz", score: "4", max: "10" }],
  });
  const lines = text.split("\n");
  assert.equal(lines[0], "<b>myCourseVille: next 7 days</b>");
  assert.ok(lines.includes("<b>Due today or tomorrow</b>"));
  assert.ok(lines.includes("- Sun 15 Nov 08:15  2100103 Music Theory: Group &lt;Poster&gt;"));
  assert.ok(lines.includes("<b>Due within 3 days</b>"));
  assert.ok(lines.includes("- Tue 17 Nov 09:30  2100101 Intro to Astronomy: HW6 (handed in)"));
  assert.ok(lines.includes("<b>Later this week</b>"));
  assert.ok(lines.includes("<b>Missing (deadline passed, no file attached)</b>"));
  assert.ok(lines.includes("- 2100103 Music Theory: Practice_B, was due Tue 10 Nov 13:00"));
  assert.ok(lines.includes("- plus 1 older than 14 days"));
  assert.ok(lines.includes("- 2100103 Music Theory: Quiz 4/10"));
  assert.ok(!text.includes("Ancient lab"));
});

test("no brief when there is nothing to say", () => {
  assert.equal(buildDigest({ courses: [], assignments: {}, grades: {} }, NOW), null);
});

test("a stale snapshot says so", () => {
  const snap = snapshot();
  assert.equal(staleNote(snap, {}, NOW), "");
  const later = NOW + 20 * HOUR;
  assert.match(staleNote(snap, {}, later), /^Data from Sat 14 Nov 16:30\. The last cloud refresh did not finish\.$/);
  assert.match(staleNote(snap, { session_dead_at: 1 }, later), /cloud login expired/);
});

test("overview", () => {
  const view = overview(snapshot(), { sync: null, session_dead_at: 0 }, NOW, true);
  assert.equal(view.due_in_7_days, 3);
  assert.equal(view.missing, 2);
  assert.equal(view.cloud_login, "ok");
  assert.deepEqual(view.courses, [{ course: "2100103 Music Theory", percent: 81.1, graded: 90 }]);
  assert.equal(overview(snapshot(), null, NOW, false).cloud_login, "not set up");
});

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  decodeEntities,
  looksSignedIn,
  parseAssignments,
  parseBangkokDate,
  parseGrades,
  parseSemesters,
  parseWorksheetSubmission,
  textOf,
} from "../src/parse.js";
import {
  ASSIGNMENTS_10016,
  HOME,
  PORTFOLIO_10016,
  PORTFOLIO_NO_TABLE,
  SIGNED_OUT_PAGE,
  WORKSHEET_DENIED,
  WORKSHEET_EMPTY,
  WORKSHEET_SUBMITTED,
} from "./fixtures.js";

test("dates are read as Bangkok time and stored as UTC", () => {
  assert.equal(parseBangkokDate("Due on 23 August 2026 at 23:59"), "2026-08-23T16:59:00+00:00");
  assert.equal(parseBangkokDate("03 Nov 2026 11:40:20"), "2026-11-03T04:40:20+00:00");
  assert.equal(parseBangkokDate("Out on 17 August 2026"), "2026-08-16T17:00:00+00:00"); // midnight Bangkok
  assert.equal(parseBangkokDate("sometime after the exam"), null);
  assert.equal(parseBangkokDate(""), null);
});

test("text helpers decode entities and drop tags", () => {
  assert.equal(decodeEntities("a &amp; b &lt;c&gt; &#39;d&#x27; &nbsp;e &bogus;"), "a & b <c> 'd'  e &bogus;");
  assert.equal(textOf("<b>Hi</b>\n  <i>there</i>&amp;co"), "Hi there &co");
});

test("the live semester comes first, not the first option", () => {
  assert.deepEqual(parseSemesters(HOME), ["2026/1", "2027/1", "2026/2", "2025/2"]);
  assert.deepEqual(parseSemesters("<html></html>"), []);
});

test("assignment list: title, due time and whether work was handed in", () => {
  const rows = parseAssignments(ASSIGNMENTS_10016, "10016");
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    id: "10016:1000005",
    cv_cid: "10016",
    item_id: "1000005",
    title: "Group Poster & Slides",
    due_at: "2026-11-17T01:15:00+00:00",
    due_text: "Due on 17 November 2026 at 08:15",
    url: "https://www.mycourseville.com/?q=courseville/worksheet/10016/1000005",
    sub: "none",
    submitted_at: null,
  });
  assert.equal(rows[1].sub, "none");
  assert.equal(rows[2].title, "Practice_A ทดสอบ");
  assert.equal(rows[2].sub, "submitted");
  assert.equal(rows[2].submitted_at, "2026-11-03T04:40:20+00:00");
});

test("assignment list: no table means no rows", () => {
  assert.deepEqual(parseAssignments("<html></html>", "1"), []);
  assert.deepEqual(parseAssignments("", "1"), []);
});

test("worksheet: handed in, nothing handed in, and unreadable", () => {
  assert.deepEqual(parseWorksheetSubmission(WORKSHEET_SUBMITTED), {
    sub: "submitted",
    submitted_at: "2026-10-22T03:05:12+00:00",
    files: 2,
  });
  assert.deepEqual(parseWorksheetSubmission(WORKSHEET_EMPTY), { sub: "none", submitted_at: null, files: 0 });
  assert.deepEqual(parseWorksheetSubmission(WORKSHEET_DENIED), { sub: "unknown", submitted_at: null, files: 0 });
});

test("grades: scores, groups, weights, unreleased items, and no total row", () => {
  const rows = parseGrades(PORTFOLIO_10016, "10016");
  assert.equal(rows.length, 8);
  assert.deepEqual(rows[0], {
    id: "10016:100",
    cv_cid: "10016",
    item: "Participation",
    score: "",
    max: "8",
    released: false,
    parent: "",
    weight: 10,
  });
  assert.deepEqual(rows[1], {
    id: "10016:101",
    cv_cid: "10016",
    item: "Week_01",
    score: "3",
    max: "4",
    released: true,
    parent: "10016:100",
    weight: 50,
  });
  assert.equal(rows[6].released, false); // "Not ready"
  assert.equal(rows[7].score, "45");
  assert.ok(!rows.some((r) => r.item === "Current total"));
});

test("grades: a page without the score table is 'unknown', not 'no grades'", () => {
  assert.equal(parseGrades(PORTFOLIO_NO_TABLE, "10014"), null);
});

test("signed-in check", () => {
  assert.equal(looksSignedIn(HOME), true);
  assert.equal(looksSignedIn(SIGNED_OUT_PAGE), false);
});

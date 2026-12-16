// Run with: node --test
import assert from "node:assert/strict";
import { test } from "node:test";
import { alertText, dueAlerts, pruneSent, sentKey, validDeadlines } from "../src/alerts.js";

const MIN = 60 * 1000;
const DUE = Date.parse("2026-11-13T16:59:00Z"); // Fri 13 Nov 23:59 in Bangkok
const task = {
  id: "10017:1000007",
  course: "2100102 World History",
  title: "Worksheet 4",
  due_at: "2026-11-13T16:59:00+00:00",
  url: "https://www.mycourseville.com/?q=courseville/worksheet/10017/1000007",
};
const stagesAt = (minutesLeft, sent = {}) =>
  dueAlerts([task], sent, DUE - minutesLeft * MIN).map((a) => a.stage.key);

test("nothing before the 2-hour mark", () => {
  assert.deepEqual(stagesAt(121), []);
  assert.deepEqual(stagesAt(60 * 25), []);
});

test("2-hour alert fires inside its window, even if a check runs late", () => {
  assert.deepEqual(stagesAt(120), ["2h"]);
  assert.deepEqual(stagesAt(95), ["2h"]);
  assert.deepEqual(stagesAt(61), ["2h"]);
});

test("1-hour alert takes over at the 1-hour mark", () => {
  assert.deepEqual(stagesAt(60), ["1h"]);
  assert.deepEqual(stagesAt(5), ["1h"]);
});

test("nothing after the deadline", () => {
  assert.deepEqual(stagesAt(0), []);
  assert.deepEqual(stagesAt(-30), []);
});

test("each stage is sent once", () => {
  const sent = { [sentKey(task, "2h")]: 1 };
  assert.deepEqual(stagesAt(100, sent), []);
  assert.deepEqual(stagesAt(50, sent), ["1h"]);
  sent[sentKey(task, "1h")] = 1;
  assert.deepEqual(stagesAt(50, sent), []);
});

test("an extended deadline alerts again", () => {
  const sent = { [sentKey(task, "1h")]: 1 };
  const later = { ...task, due_at: "2026-11-14T16:59:00+00:00" };
  const now = Date.parse(later.due_at) - 30 * MIN;
  assert.equal(dueAlerts([later], sent, now).length, 1);
});

test("the alert reads clearly, in Bangkok time, with emojis first", () => {
  const [alert] = dueAlerts([task], {}, DUE - 90 * MIN);
  const text = alertText(alert);
  assert.ok(text.startsWith("<b>\u{1F6A8}\u{1F6A8} 2 HOURS LEFT"));
  assert.ok(text.includes("Worksheet 4"));
  assert.ok(text.includes("23:59"));
  assert.ok(text.includes('<a href="https://www.mycourseville.com/?q=courseville/worksheet/10017/1000007">'));
});

test("course text cannot inject markup or a fake link", () => {
  const bad = { ...task, title: "<a href='https://evil.example'>x</a> & y", url: "https://evil.example/" };
  const text = alertText({ deadline: bad, stage: dueAlerts([task], {}, DUE - 90 * MIN)[0].stage });
  assert.ok(!text.includes("<a href"));
  assert.ok(text.includes("&lt;a href='https://evil.example'&gt;x&lt;/a&gt; &amp; y"));
});

test("old sent records are forgotten", () => {
  const now = Date.now();
  const kept = pruneSent({ old: now - 8 * 24 * 60 * MIN, fresh: now - MIN }, now);
  assert.deepEqual(Object.keys(kept), ["fresh"]);
});

test("uploads are validated", () => {
  assert.ok(validDeadlines([task]));
  assert.equal(validDeadlines({ not: "a list" }), null);
  assert.equal(validDeadlines([{ ...task, due_at: "whenever" }]), null);
  assert.equal(validDeadlines([{ id: "1" }]), null);
  assert.equal(validDeadlines(new Array(301).fill(task)), null);
});

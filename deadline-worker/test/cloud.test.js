import assert from "node:assert/strict";
import { test } from "node:test";

import { cloudTick } from "../src/cloud.js";
import { handleBody } from "../src/mcp.js";
import { MCVError, assertReadOnly, cookieHeader } from "../src/mcv.js";
import { seal, unseal, validSession } from "../src/session.js";
import { emptySnapshot } from "../src/sync.js";
import { SIGNED_OUT_PAGE, fakeKv, fakeSite } from "./fixtures.js";

const MINUTE = 60 * 1000;
const NOW = Date.parse("2026-11-14T10:00:00Z"); // Sat 14 Nov, 17:00 in Bangkok
const KEY = Buffer.alloc(32, 7).toString("base64");
const SESSION = { username: "6000000000", cookies: { laravel_session: "abc", SESSeb91: "def" } };

async function setup({ site = {}, known } = {}) {
  const sealed = await seal(KEY, SESSION);
  const kv = fakeKv({
    session: JSON.stringify({ ...sealed, updated_at: new Date(NOW - MINUTE).toISOString() }),
    want_sync: "1",
    ...(known ? { known: JSON.stringify(known) } : {}),
  });
  const { fetchImpl, requests } = fakeSite(site);
  const sent = [];
  const sleeps = [];
  const deps = {
    kv,
    sessionKey: KEY,
    fetchImpl,
    send: async (text) => (sent.push(text), true),
    sleep: async (ms) => void sleeps.push(ms),
  };
  return { deps, kv, requests, sent, sleeps };
}

const KNOWN = [
  { id: "10016:1000001", course: "c", title: "HW2 (hidden)", due_at: "2026-09-15T02:30:00+00:00" },
  { id: "10014:1000004", course: "c", title: "HW4 (hidden)", due_at: "2026-11-12T02:30:00+00:00" },
  { id: "70000:1", course: "old", title: "last semester", due_at: "2026-03-01T00:00:00+00:00" },
];

test("session sealing round-trips and the stored form hides the cookie", async () => {
  const sealed = await seal(KEY, SESSION);
  assert.ok(!JSON.stringify(sealed).includes("abc"));
  assert.deepEqual(await unseal(KEY, sealed), SESSION);
  await assert.rejects(unseal(Buffer.alloc(32, 8).toString("base64"), sealed));
  await assert.rejects(seal("short", SESSION));
});

test("only a well-formed session upload is accepted", () => {
  assert.deepEqual(validSession(SESSION), SESSION);
  assert.equal(validSession({ username: "u", cookies: {} }), null);
  assert.equal(validSession({ username: "u", cookies: { a: "x; evil=1" } }), null);
  assert.equal(validSession({ username: "u", cookies: { a: "line\nbreak" } }), null);
  assert.equal(validSession({ username: "../x", cookies: { a: "b" } }), null);
  assert.equal(validSession({ username: "u", cookies: { "bad name": "b" } }), null);
  assert.equal(validSession([SESSION]), null);
  assert.equal(validSession(null), null);
});

test("only known reads may leave the worker", () => {
  const ok = (method, q) => assertReadOnly(method, `https://www.mycourseville.com/?q=${q}`);
  ok("GET", "courseville");
  ok("GET", "courseville/course/10016/assignment");
  ok("GET", "courseville/course/10016/portfolio-6000000000");
  ok("GET", "courseville/worksheet/10016/1000001");
  ok("POST", "courseville/ajax/cvhomepanel_get_filter");
  assert.throws(() => ok("POST", "courseville/worksheet/10016/1000001"), MCVError);
  assert.throws(() => ok("POST", "courseville/ajax/submit_something"), MCVError);
  assert.throws(() => ok("GET", "courseville/logout"), MCVError);
  assert.throws(() => ok("DELETE", "courseville"), MCVError);
  assert.throws(() => assertReadOnly("GET", "https://evil.example/?q=courseville"), MCVError);
  assert.throws(() => assertReadOnly("GET", "http://www.mycourseville.com/?q=courseville"), MCVError);
  assert.throws(() => assertReadOnly("GET", "https://www.mycourseville.com/api/login?q=courseville"), MCVError);
  assert.throws(() => assertReadOnly("GET", "https://www.mycourseville.com/?q=courseville&x=1"), MCVError);
  assert.equal(cookieHeader({ a: "1", b: "2" }), "a=1; b=2");
});

test("a full sync: a few gentle steps per tick, then a complete snapshot", async () => {
  const { deps, kv, requests, sent, sleeps } = await setup({ known: KNOWN });

  let ctl = await cloudTick(deps, NOW);
  assert.equal(requests.length, 4); // the budget: home, course list, one course's two pages
  assert.ok(ctl.sync);
  assert.equal(await kv.get("want_sync"), null);

  ctl = await cloudTick(deps, NOW + 5 * MINUTE);
  assert.equal(ctl.sync, null);
  assert.equal(ctl.last_success, NOW + 5 * MINUTE);
  assert.equal(requests.length, 8);

  // Read-only, on the one host, with the session cookie, never following redirects.
  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.query}`),
    [
      "GET courseville",
      "POST courseville/ajax/cvhomepanel_get_filter",
      "GET courseville/course/10016/assignment",
      "GET courseville/course/10016/portfolio-6000000000",
      "GET courseville/course/10014/assignment",
      "GET courseville/course/10014/portfolio-6000000000",
      "GET courseville/worksheet/10014/1000004",
      "GET courseville/worksheet/10016/1000001",
    ],
  );
  assert.ok(requests.every((r) => r.cookie === "laravel_session=abc; SESSeb91=def" && r.redirect === "manual"));
  assert.ok(sleeps.length >= 6 && sleeps.every((ms) => ms >= 1000)); // paced

  const snapshot = await kv.get("snapshot", "json");
  assert.equal(snapshot.synced_at, "2026-11-14T10:05:00+00:00");
  assert.equal(snapshot.courses.length, 2);
  const sub = (id) => snapshot.assignments[id].sub;
  assert.equal(sub("10016:1000005"), "none"); // upcoming
  assert.equal(sub("10016:1000008"), "none"); // past, on the list: missing
  assert.equal(sub("10016:1000006"), "submitted");
  assert.equal(sub("10016:1000001"), "submitted"); // hidden, found on its own page
  assert.equal(sub("10014:1000004"), "none"); // hidden, nothing handed in: missing
  assert.equal(snapshot.assignments["70000:1"], undefined); // not a current course
  assert.equal(snapshot.grades["10016"].length, 8);
  assert.equal(snapshot.grades["10014"], undefined); // no score table: nothing invented

  const cloud = await kv.get("cloud_deadlines", "json");
  assert.deepEqual(cloud.list.map((d) => d.title), ["Group Poster & Slides", "HW6"]);
  assert.equal(sent.length, 0); // nothing to announce yet
});

test("the morning brief goes out once, after 07:00 Bangkok", async () => {
  const { deps, sent } = await setup({ known: KNOWN });
  await cloudTick(deps, NOW);
  await cloudTick(deps, NOW + 5 * MINUTE);

  await cloudTick(deps, Date.parse("2026-11-14T23:50:00Z")); // 06:50 on the 15th
  assert.equal(sent.length, 0);
  const ctl = await cloudTick(deps, Date.parse("2026-11-15T00:05:00Z")); // 07:05
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Missing \(deadline passed, no file attached\)/);
  assert.match(sent[0], /Practice_B/);
  assert.match(sent[0], /HW4 \(hidden\)/);
  assert.equal(ctl.digest_date, "2026-11-15");
  assert.equal(ctl.digest_text, sent[0]);
  await cloudTick(deps, Date.parse("2026-11-15T00:10:00Z"));
  assert.equal(sent.length, 1);
});

test("a signed-out session stops the sync, says so once, and waits for a new upload", async () => {
  const { deps, kv, requests, sent } = await setup({ site: { courseville: SIGNED_OUT_PAGE } });
  let ctl = await cloudTick(deps, NOW);
  assert.equal(ctl.sync, null);
  assert.ok(ctl.session_dead_at);
  assert.equal(requests.length, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /signed out of myCourseVille/);
  assert.equal(await kv.get("snapshot", "json").then((s) => s.synced_at), null);

  await kv.put("want_sync", "1");
  ctl = await cloudTick(deps, NOW + 20 * MINUTE);
  assert.equal(requests.length, 1); // no retry with the same session
  assert.equal(sent.length, 1);

  // The laptop uploads a fresh session: the next tick tries again (the fake site is still
  // signed out, so it fails again, at the new time).
  const sealed = await seal(KEY, SESSION);
  await kv.put("session", JSON.stringify({ ...sealed, updated_at: new Date(NOW + 30 * MINUTE).toISOString() }));
  await kv.put("want_sync", "1");
  ctl = await cloudTick(deps, NOW + 35 * MINUTE);
  assert.equal(requests.length, 2);
  assert.equal(ctl.session_dead_at, NOW + 35 * MINUTE);
});

test("a redirect to the login form counts as signed out", async () => {
  const { deps, sent } = await setup({ site: { courseville: 302 } });
  const ctl = await cloudTick(deps, NOW);
  assert.ok(ctl.session_dead_at);
  assert.equal(sent.length, 1);
});

test("one unreadable course keeps its old data and the sync still finishes", async () => {
  const { deps, kv } = await setup({ site: { "courseville/course/10014/assignment": 500, "courseville/course/10014/portfolio-6000000000": 500 } });
  await cloudTick(deps, NOW);
  const ctl = await cloudTick(deps, NOW + 5 * MINUTE);
  assert.equal(ctl.sync, null);
  assert.ok(ctl.last_success);
  assert.match(ctl.last_error, /HTTP 500/);
  const snapshot = await kv.get("snapshot", "json");
  assert.ok(snapshot.assignments["10016:1000005"]);
});

test("a site that is down is retried, then given up on without marking the login dead", async () => {
  const { deps, requests } = await setup({ site: { courseville: 503 } });
  let ctl;
  for (let i = 0; i < 8; i++) ctl = await cloudTick(deps, NOW + i * 5 * MINUTE);
  assert.equal(ctl.sync, null);
  assert.equal(ctl.session_dead_at, 0);
  assert.match(ctl.last_error, /repeated errors at init/);
  assert.equal(requests.length, 7);
});

test("nothing happens without a session", async () => {
  const kv = fakeKv({ want_sync: "1" });
  const { fetchImpl, requests } = fakeSite();
  const ctl = await cloudTick({ kv, sessionKey: KEY, fetchImpl, send: async () => true, sleep: async () => {} }, NOW);
  assert.equal(ctl.sync, null);
  assert.equal(requests.length, 0);
});

// ------------------------------------------------------------- phone connector

async function connectorContext() {
  const { deps, kv } = await setup({ known: KNOWN });
  await cloudTick(deps, NOW);
  const ctl = await cloudTick(deps, NOW + 5 * MINUTE);
  const queued = [];
  return {
    snapshot: await kv.get("snapshot", "json"),
    ctl,
    nowMs: NOW + 10 * MINUTE,
    hasSession: true,
    requestSync: async () => (queued.push(1), "Refresh queued."),
    queued,
  };
}

const call = (id, name, args = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

test("connector: handshake, tool list, and notifications get no reply", async () => {
  const ctx = { snapshot: emptySnapshot(), ctl: null, nowMs: NOW, hasSession: false, requestSync: async () => "" };
  const init = await handleBody({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, ctx);
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  const fallback = await handleBody({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } }, ctx);
  assert.equal(fallback.result.protocolVersion, "2025-06-18");

  assert.equal(await handleBody({ jsonrpc: "2.0", method: "notifications/initialized" }, ctx), undefined);
  const list = await handleBody({ jsonrpc: "2.0", id: 2, method: "tools/list" }, ctx);
  assert.deepEqual(list.result.tools.map((t) => t.name), ["overview", "list_assignments", "list_grades", "refresh"]);
  assert.deepEqual((await handleBody({ jsonrpc: "2.0", id: 3, method: "ping" }, ctx)).result, {});
  assert.equal((await handleBody({ jsonrpc: "2.0", id: 4, method: "nope" }, ctx)).error.code, -32601);
  assert.equal((await handleBody({ id: 5, method: "ping" }, ctx)).error.code, -32600);
  assert.equal((await handleBody(call(6, "delete_everything"), ctx)).error.code, -32602);
});

test("connector: answers from the snapshot", async () => {
  const ctx = await connectorContext();

  const view = (await handleBody(call(1, "overview"), ctx)).result.structuredContent;
  assert.equal(view.missing, 2);
  assert.equal(view.due_ahead, 2);
  assert.equal(view.cloud_login, "ok");
  assert.equal(view.courses[0].percent, 81.1);

  const missing = (await handleBody(call(2, "list_assignments", { scope: "missing" }), ctx)).result;
  assert.deepEqual(missing.structuredContent.rows.map((r) => r.title), ["HW4 (hidden)", "Practice_B"]);
  assert.deepEqual(JSON.parse(missing.content[0].text), missing.structuredContent);

  const due = (await handleBody(call(3, "list_assignments"), ctx)).result.structuredContent.rows;
  assert.deepEqual(due.map((r) => r.title), ["Group Poster & Slides", "HW6"]);
  const all = (await handleBody(call(4, "list_assignments", { scope: "all" }), ctx)).result.structuredContent.rows;
  assert.equal(all.length, 6);

  const grades = (await handleBody(call(5, "list_grades"), ctx)).result.structuredContent.rows;
  assert.equal(grades.length, 8);

  const batch = await handleBody([call(6, "refresh"), { jsonrpc: "2.0", method: "notifications/initialized" }], ctx);
  assert.equal(batch.length, 1);
  assert.equal(batch[0].result.structuredContent.message, "Refresh queued.");
  assert.equal(ctx.queued.length, 1);
});

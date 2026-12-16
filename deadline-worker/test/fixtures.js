// Markup trimmed from real myCourseVille pages (see docs/ENDPOINTS.md). Titles, dates and
// scores are made up; the structure, ids and classes are what the site serves.

const SIGN_OUT = '<a href="?q=courseville/logout">Sign out</a>';

export const HOME = `<html><body>${SIGN_OUT}
<select class="homepanel-select" id="all-yearsem-select" name="all_yearsem" data-key="all_yearsem" data-value="2026/1"><option value="2027/1">2027/1</option><option value="2026/2">2026/2</option><option value="2026/1">2026/1</option><option value="2025/2">2025/2</option></select>
</body></html>`;

export const SIGNED_OUT_PAGE = `<html><body><a href="/api/oauth/authorize">Log in</a></body></html>`;

const calendar = (month, day) =>
  `<span aria-hidden="true" class="courseville-post-date"><div class="courseville-icon-calendar-root" color="green"> <div class="courseville-icon-calendar-root-top"> <div class="inner"> ${month} </div> </div> <div class="courseville-icon-calendar-root-mid"> ${day} </div> <div class="courseville-icon-calendar-root-bottom"> 2026 </div></div></span>`;

function assignmentRow({ cid, item, title, out, due, feedback }) {
  return `<tr> <td><img alt="" class="cv-assignment-marker" src="sites/all/modules/courseville/pict/marker/exam.svg"/> </td>
 <td class=""> <a href="?q=courseville/worksheet/${cid}/${item}" target="_blank">${title}</a> <div class="sr-only">This assignment is for each individual student</div> </td>
 <td> ${calendar("Nov", 3)} <div class="sr-only">Out on ${out}</div> </td>
 <td class="cv-due-col"> ${calendar("Nov", 17)} <span aria-hidden="true" class="cv-fa-button" data-content="Due right after 08:15"><i class="fa fa-clock-o"></i></span> <div class="sr-only">Due on ${due}</div> </td>
 <td> <a aria-label="Make/Edit your submission" href="?q=courseville/worksheet/${cid}/${item}" target="_blank" title="Make/Edit your submission"> <img src="sites/all/modules/courseville/pict/icon_pencil.svg"/> </a> </td>
 <td style="width:200px;">${feedback}</td> <td> </td> <td style="text-align:right;"> </td> </tr>`;
}

const NO_SUBMISSION = '<div aria-label="No submission" style="text-align:center;" title="No submission">-</div> ';
const submittedAt = (when) => `Submitted at ${when}<div class="cvui-margin-v"></div><div class="cvui-margin-v"></div> `;

export function assignmentPage(cid, rows) {
  return `<html><body>${SIGN_OUT}
<table aria-label="Assignment list" class="cvui-table cvui-table-striped" id="cv-assignment-table" title="Assignment list"> <thead> <th></th><th>Title</th><th>Out Date</th><th>Due Date</th><th>Your Work</th><th>Feedbacks</th> <th></th> <th></th> </thead> <tbody>
${rows.map((row) => assignmentRow({ cid, ...row })).join("\n")}
</tbody></table></body></html>`;
}

// Course 10016: one upcoming with nothing handed in, one past with nothing handed in, one
// past and handed in. Titles carry an entity and Thai text on purpose.
export const ASSIGNMENTS_10016 = assignmentPage("10016", [
  { item: "1000005", title: "Group Poster &amp; Slides", out: "03 November 2026", due: "17 November 2026 at 08:15", feedback: NO_SUBMISSION },
  { item: "1000008", title: "Practice_B", out: "10 November 2026", due: "10 November 2026 at 13:00", feedback: NO_SUBMISSION },
  { item: "1000006", title: "Practice_A ทดสอบ", out: "03 November 2026", due: "03 November 2026 at 12:20", feedback: submittedAt("03 Nov 2026 11:40:20") },
]);

export const ASSIGNMENTS_10014 = assignmentPage("10014", [
  { item: "1000009", title: "HW6", out: "12 November 2026", due: "19 November 2026 at 09:30", feedback: NO_SUBMISSION },
]);

function gradeRow({ id, parent = "", item, score, max, weight, of = "its parent" }) {
  const points =
    score === undefined
      ? `<span class="courseville-cal-point" gi_id="${id}" title="Calculated points"></span>`
      : `<span style="color:green;font-weight:bold;font-size:16px;" title="Entered points">${score}</span>`;
  return `<tr class="courseville-odd child-of-${parent}" content_id="${id}" id="row-${id}" row_order="0" style=""><td style="padding-left:20px;">${item}</td><td>${points}</td><td><span aria-hidden="true">/ ${max}</span><div class="sr-only">from ${max}</div></td><td><button "="" aria-label="See stats of ${item}" class="cv-fa-button" data-post="giid=${id}&amp;item=gradeditemstatpanel"> <img src="sites/all/modules/courseville/pict/icon_graph.png"/></button></td><td style="text-align:right;padding-right:20px;"> <span aria-hidden="true">${weight}</span> <div class="sr-only">counted as ${weight} % of ${of}</div></td></tr>`;
}

export function portfolioPage(rows) {
  return `<html><body>${SIGN_OUT}
<table id="courseville-portfolio-gradeditem-table" class="courseville-table"><tbody>
${rows.map(gradeRow).join("\n")}
<tr class="courseville-point-table-total-row"> <td>Current total</td> <td><span class="courseville-cal-point" gi_id="root" title="Calculated points"></span></td> <td><span aria-hidden="true">/ 100</span><div class="sr-only">from 100</div></td> <td></td> <td></td> </tr>
</tbody></table></body></html>`;
}

const COURSE = "course grading";
// Invented numbers: participation 3/4 + 1/4, homework 8/10 + 6/10 + one not released, test 45/50.
export const PORTFOLIO_10016 = portfolioPage([
  { id: "100", item: "Participation", max: "8", weight: "10.00", of: COURSE },
  { id: "101", parent: "100", item: "Week_01", score: "3", max: "4", weight: "50.00" },
  { id: "102", parent: "100", item: "Week_02", score: "1", max: "4", weight: "50.00" },
  { id: "200", item: "Homework", max: "30", weight: "30.00", of: COURSE },
  { id: "201", parent: "200", item: "Homework_A", score: "8", max: "10", weight: "33.33" },
  { id: "202", parent: "200", item: "Homework_B", score: "6", max: "10", weight: "33.33" },
  { id: "203", parent: "200", item: "Homework_C", score: "Not ready", max: "10", weight: "33.33" },
  { id: "300", item: "Test 1", score: "45", max: "50", weight: "60.00", of: COURSE },
]);

export const PORTFOLIO_NO_TABLE = `<html><body>${SIGN_OUT}<p>No graded item yet.</p></body></html>`;

function worksheet(statusText, history) {
  return `<html><body class="courseville-body courseville-worksheet"><div id="courseville-worksheet-root">
<section id="courseville-worksheet-instruction"><div id="courseville-worksheet-instruction-body">Do the thing.</div></section>
<section id="courseville-worksheet-work"><ul id="courseville-attachment-slot-list"><li id="courseville-attachment-slot-100001" class="courseville-attachment-slot">
<div id="courseville-attachment-slot-upload-100001" class="courseville-upload-div"> -- No file selected for attachment. -- </div>
<div class="courseville-attachment-slot-history"><h4 class="courseville-attachment-slot-history-title">Attachment History</h4>
<div id="courseville-attachment-slot-file-history-100001">${history}</div></div></li></ul>
<div id="courseville-worksheet-work-save" class="cvui-margin-v"><button id="courseville-worksheet-work-save-button">Save / Submit</button>
<span id="courseville-worksheet-work-status">${statusText}</span></div></section></div></body></html>`;
}

const historyRow = (when) =>
  `<tr> <td><img aria-hidden="true" src="sites/all/modules/courseville/pict/icon_paper.png"/></td> <td><a href="https://example.invalid/file" target="_blank"><strong>Attachment File</strong> submitted on ${when} </a></td> </tr>`;

export const WORKSHEET_SUBMITTED = worksheet(
  "The latest submission was made at 22-10-2026 10:05:12 ",
  `<table class="courseville-table"> <tbody> ${historyRow("22-Oct-2026 10:05:11")} ${historyRow("22-Oct-2026 10:05:02")} </tbody> </table>`,
);

export const WORKSHEET_EMPTY = worksheet(" ", 'No files have been attached to "Attachment File".');

export const WORKSHEET_DENIED = `<html><body>Access denied (Code=1)</body></html>`;

export const COURSE_LIST = {
  status: 1,
  data: [
    { cv_cid: 10016, course_no: "2100103.i", title: "Music Theory  [Section 1]" },
    { cv_cid: 10014, course_no: "2100101.i", title: "Intro to Astronomy   [Section 1]" },
  ],
};

// A stand-in for myCourseVille: answers the read-only requests the sync makes and records
// every request so tests can check what was asked.
export function fakeSite(overrides = {}) {
  const pages = {
    courseville: HOME,
    "courseville/course/10016/assignment": ASSIGNMENTS_10016,
    "courseville/course/10014/assignment": ASSIGNMENTS_10014,
    "courseville/course/10016/portfolio-6000000000": PORTFOLIO_10016,
    "courseville/course/10014/portfolio-6000000000": PORTFOLIO_NO_TABLE,
    "courseville/worksheet/10016/1000001": WORKSHEET_SUBMITTED,
    "courseville/worksheet/10014/1000004": WORKSHEET_EMPTY,
    ...overrides,
  };
  const requests = [];
  const fetchImpl = async (url, init) => {
    const query = new URL(url).searchParams.get("q");
    requests.push({ method: init.method, query, cookie: init.headers.cookie, redirect: init.redirect });
    if (init.method === "POST") {
      const answer = pages["courseville/ajax/cvhomepanel_get_filter"] ?? COURSE_LIST;
      return new Response(JSON.stringify(answer), { status: 200 });
    }
    const page = pages[query];
    if (page === undefined) return new Response("gone", { status: 404 });
    if (typeof page === "number") return new Response("", { status: page });
    return new Response(page, { status: 200 });
  };
  return { fetchImpl, requests };
}

// The slice of Workers KV the code uses.
export function fakeKv(initial = {}) {
  const data = new Map(Object.entries(initial));
  const writes = [];
  return {
    data,
    writes,
    async get(key, type) {
      const value = data.get(key);
      if (value === undefined) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    async put(key, value) {
      writes.push(key);
      data.set(key, String(value));
    },
    async delete(key) {
      data.delete(key);
    },
  };
}

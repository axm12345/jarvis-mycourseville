// Read-only HTTP against myCourseVille, using the session cookie the laptop uploaded.
//
// Same rule as the Python client: this must never submit, upload, edit or delete anything.
// Every request goes through assertReadOnly first. Redirects are not followed, so a request
// can never leave mycourseville.com, and a redirect to the login form reads as "signed out".

export const BASE = "https://www.mycourseville.com";

// Same browser identity as the laptop client, so the session looks like one device.
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const READ_QUERIES = [
  /^courseville$/,
  /^courseville\/course\/\d+\/assignment$/,
  /^courseville\/course\/\d+\/portfolio-[\w.@-]+$/,
  /^courseville\/worksheet\/\d+\/\d+$/,
];
const COURSE_LIST_COMMAND = "courseville/ajax/cvhomepanel_get_filter";

export class MCVError extends Error {}
export class SignedOut extends MCVError {}

export function assertReadOnly(method, url) {
  const parsed = new URL(url);
  const query = parsed.searchParams.get("q") ?? "";
  const plain =
    parsed.origin === BASE && parsed.pathname === "/" && [...parsed.searchParams.keys()].join() === "q";
  if (plain && method === "GET" && READ_QUERIES.some((pattern) => pattern.test(query))) return;
  if (plain && method === "POST" && query === COURSE_LIST_COMMAND) return;
  throw new MCVError(`refusing ${method} ${parsed.origin}${parsed.pathname}?q=${query}: not a known read`);
}

export function cookieHeader(cookies) {
  return Object.entries(cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

async function request(session, method, query, { form, fetchImpl = fetch } = {}) {
  const url = `${BASE}/?q=${query}`;
  assertReadOnly(method, url);
  const headers = {
    "user-agent": USER_AGENT,
    "accept-language": "en,th;q=0.9",
    cookie: cookieHeader(session.cookies),
  };
  let body;
  if (form) {
    // MCV answers this header on a page navigation with a bare 401, so it is AJAX-only.
    headers["x-requested-with"] = "XMLHttpRequest";
    headers.referer = `${BASE}/?q=courseville`;
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
  }
  let response;
  try {
    response = await fetchImpl(url, { method, headers, body, redirect: "manual" });
  } catch {
    throw new MCVError(`request for ${query} failed`);
  }
  if (response.status >= 300 && response.status < 400) throw new SignedOut(`${query} redirected`);
  if (response.status === 401 || response.status === 403) throw new SignedOut(`${query} was refused`);
  if (response.status !== 200) throw new MCVError(`${query} answered HTTP ${response.status}`);
  return response;
}

export async function getPage(session, query, fetchImpl) {
  return (await request(session, "GET", query, { fetchImpl })).text();
}

export const homeQuery = () => "courseville";
export const assignmentQuery = (cvCid) => `courseville/course/${cvCid}/assignment`;
export const portfolioQuery = (cvCid, username) => `courseville/course/${cvCid}/portfolio-${username}`;
export const worksheetQuery = (cvCid, itemId) => `courseville/worksheet/${cvCid}/${itemId}`;

// Courses everyone can see without enrolling. They prove nothing about being signed in.
const PUBLIC_COURSE_PREFIX = "CHULAMOOC";

// The enrolled courses of one semester. Throws SignedOut when the session shows none.
export async function getCourses(session, yearsem, fetchImpl) {
  const response = await request(session, "POST", COURSE_LIST_COMMAND, {
    form: { yearsem, role: "all", type: "course" },
    fetchImpl,
  });
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new SignedOut("the course list was not JSON");
  }
  const rows = payload && payload.status && Array.isArray(payload.data) ? payload.data : [];
  const courses = rows
    .map((row) => ({
      cv_cid: String(row.cv_cid ?? "").trim(),
      course_no: String(row.course_no ?? ""),
      title: String(row.title ?? ""),
      yearsem,
    }))
    .filter((course) => /^\d+$/.test(course.cv_cid));
  if (!courses.some((course) => !course.course_no.toUpperCase().startsWith(PUBLIC_COURSE_PREFIX))) {
    throw new SignedOut("the session sees no enrolled courses");
  }
  return courses;
}

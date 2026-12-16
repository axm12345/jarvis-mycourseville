// myCourseVille HTML -> data. Pure functions, no network, so they can be tested with node.
//
// These mirror src/mcv_mcp/parsers.py for the pages the cloud sync reads. There is no DOM in a
// Worker without a dependency, so rows are cut out with small regular expressions. That is only
// safe because the two tables below never nest another table (checked against real pages).

const BASE = "https://www.mycourseville.com";
const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;

const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] === "#") {
      const code = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

// Visible text of an HTML fragment: tags out, entities decoded, whitespace collapsed.
export function textOf(html) {
  return decodeEntities(String(html ?? "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function tableById(html, id) {
  const open = new RegExp(`<table\\b[^>]*\\bid="${id}"[^>]*>`, "i").exec(html ?? "");
  if (!open) return null;
  const end = html.indexOf("</table>", open.index);
  return html.slice(open.index, end === -1 ? html.length : end);
}

function rowsOf(tableHtml) {
  return [...tableHtml.matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi)].map((m) => ({ attrs: m[1], html: m[2] }));
}

function cellsOf(rowHtml) {
  return [...rowHtml.matchAll(/<td\b([^>]*)>([\s\S]*?)<\/td>/gi)].map((m) => ({ attrs: m[1], html: m[2] }));
}

function attr(attrs, name) {
  const match = new RegExp(`\\b${name}="([^"]*)"`, "i").exec(attrs ?? "");
  return match ? decodeEntities(match[1]) : "";
}

// MCV mirrors every date into a .sr-only div in plain prose; the visible one is a stack of
// styled divs that reads as garbage.
function srTexts(html) {
  return [...String(html).matchAll(/<div\b[^>]*class="[^"]*\bsr-only\b[^"]*"[^>]*>([\s\S]*?)<\/div>/gi)].map((m) =>
    textOf(m[1]),
  );
}

// Bangkok wall-clock parts -> UTC ISO string (seconds precision, like the Python side).
function bangkokIso(year, month, day, hour = 0, minute = 0, second = 0) {
  const ms = Date.UTC(year, month, day, hour, minute, second) - BANGKOK_OFFSET_MS;
  return Number.isNaN(ms) ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

// "Due on 23 August 2026 at 23:59", "03 Nov 2026 11:40:20", "Out on 17 August 2026".
export function parseBangkokDate(text) {
  const match = /(\d{1,2})\s+([A-Za-z]{3,9})\.?\s+(\d{4})(?:,?\s+(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(
    String(text ?? ""),
  );
  if (!match) return null;
  const month = MONTHS[match[2].slice(0, 3).toLowerCase()];
  if (month === undefined) return null;
  return bangkokIso(+match[3], month, +match[1], +(match[4] ?? 0), +(match[5] ?? 0), +(match[6] ?? 0));
}

// "06-10-2026 12:09:42" and "06-Oct-2026 12:09:39", as the worksheet page writes them.
function parseDashedDate(text) {
  const match = /(\d{1,2})-(\d{1,2}|[A-Za-z]{3})-(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(text ?? ""));
  if (!match) return null;
  const month = /^\d+$/.test(match[2]) ? +match[2] - 1 : MONTHS[match[2].toLowerCase()];
  if (month === undefined || month < 0 || month > 11) return null;
  return bangkokIso(+match[3], month, +match[1], +match[4], +match[5], +(match[6] ?? 0));
}

function absoluteUrl(href) {
  const url = decodeEntities(String(href ?? "")).trim();
  if (!url || /^https?:\/\//i.test(url)) return url;
  if (url.startsWith("?")) return `${BASE}/${url}`;
  return BASE + (url.startsWith("/") ? "" : "/") + url;
}

// ------------------------------------------------------------------ home page

// Year/semester codes, the live one first. The dropdown lists future semesters above the
// current one, so document order is not the answer: MCV marks the current one in data-value.
export function parseSemesters(html) {
  const block = /<select[^>]*id="(?:all|student)-yearsem-select"[^>]*>[\s\S]*?<\/select>/i.exec(html ?? "");
  if (!block) return [];
  const options = [...block[0].matchAll(/<option\s+value="([^"]+)"/gi)].map((m) => m[1]);
  const current = /data-value="([^"]+)"/.exec(block[0]);
  if (current && options.includes(current[1])) {
    return [current[1], ...options.filter((o) => o !== current[1])];
  }
  return options;
}

// ------------------------------------------------------------ assignment list

// Assignments from a course's /assignment page, including whether work was handed in: the
// list's own "Feedbacks" column says "No submission" or "Submitted at <date>".
export function parseAssignments(html, cvCid) {
  const table = tableById(html, "cv-assignment-table");
  if (!table) return [];
  const results = [];
  const seen = new Set();

  for (const row of rowsOf(table)) {
    const link = /<a\b[^>]*href="([^"]*\/worksheet\/\d+\/(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/i.exec(row.html);
    if (!link) continue;
    const itemId = link[2];
    const title = textOf(link[3]);
    if (!title || seen.has(itemId)) continue;
    seen.add(itemId);

    const cells = cellsOf(row.html);
    const dueCell = cells.find((c) => /\bcv-due-col\b/.test(attr(c.attrs, "class")));
    const dueText = (dueCell ? srTexts(dueCell.html) : []).find((t) => /^due/i.test(t)) ?? "";
    const postedText = srTexts(row.html).find((t) => /^out on/i.test(t)) ?? "";

    let sub = "unknown";
    let submittedAt = null;
    const submitted = /Submitted at\s+([^<]+)/i.exec(row.html);
    if (submitted) {
      sub = "submitted";
      submittedAt = parseBangkokDate(submitted[1]);
    } else if (/(?:aria-label|title)="No submission"/i.test(row.html)) {
      sub = "none";
    }

    results.push({
      id: `${cvCid}:${itemId}`,
      cv_cid: String(cvCid),
      item_id: itemId,
      title,
      due_at: parseBangkokDate(dueText),
      due_text: dueText || postedText,
      url: absoluteUrl(link[1]),
      sub,
      submitted_at: submittedAt,
    });
  }
  return results;
}

// ---------------------------------------------------------------- worksheets

// Whether anything was handed in on one assignment's own page. Used for assignments the
// course list no longer shows. Never touches the upload slot itself.
export function parseWorksheetSubmission(html) {
  const page = String(html ?? "");
  if (!page.includes('id="courseville-worksheet-work"')) {
    return { sub: "unknown", submitted_at: null, files: 0 };
  }
  const status = /id="courseville-worksheet-work-status"[^>]*>([\s\S]*?)<\/span>/i.exec(page);
  const latest = /latest submission was made at\s+([\d\- :]+)/i.exec(status ? textOf(status[1]) : "");
  const files = (page.match(/<\/strong>\s*submitted on\s+\d{1,2}-[A-Za-z]{3}-\d{4}/gi) ?? []).length;
  if (latest || files > 0) {
    const firstFile = /<\/strong>\s*submitted on\s+([\dA-Za-z\- :]+)/i.exec(page);
    return {
      sub: "submitted",
      submitted_at: (latest && parseDashedDate(latest[1])) || (firstFile && parseDashedDate(firstFile[1])) || null,
      files,
    };
  }
  return { sub: "none", submitted_at: null, files: 0 };
}

// -------------------------------------------------------------------- grades

// Graded items from a course's portfolio page, or null when the page has no score table
// (so the caller keeps what it knew instead of wiping a course's grades).
//
// Items whose points are not out yet are kept (released: false). `parent` and `weight` come
// from MCV's own layout: a child counts for `weight` percent of its parent, a top-level item
// for `weight` percent of the course grading.
export function parseGrades(html, cvCid) {
  const table = tableById(html, "courseville-portfolio-gradeditem-table");
  if (!table) return null;
  const results = [];

  rowsOf(table).forEach((row, index) => {
    const classes = attr(row.attrs, "class");
    if (/\bcourseville-point-table-total-row\b/.test(classes)) return;
    const cells = cellsOf(row.html);
    if (cells.length < 2) return;
    const item = textOf(cells[0].html);
    if (!item) return;

    const scoreText = textOf(cells[1].html);
    const maxMatch = cells[2] ? /(?:from|\/)\s*([\d.]+)/.exec(textOf(cells[2].html)) : null;
    const weightMatch = cells[4] ? /counted as\s+([\d.]+)\s*%/i.exec(textOf(cells[4].html)) : null;
    const parentMatch = /\bchild-of-(\w+)/.exec(classes);
    const itemId = attr(row.attrs, "content_id") || attr(row.attrs, "id") || `row${index}`;
    const released = /^\d+(?:\.\d+)?$/.test(scoreText);

    results.push({
      id: `${cvCid}:${itemId}`,
      cv_cid: String(cvCid),
      item,
      score: released ? scoreText : "",
      max: maxMatch ? maxMatch[1] : "",
      released,
      parent: parentMatch ? `${cvCid}:${parentMatch[1]}` : "",
      weight: weightMatch ? Number(weightMatch[1]) : null,
    });
  });
  return results;
}

// ---------------------------------------------------------------- page checks

// A course or home page rendered for a signed-in user carries the sign-out link.
export function looksSignedIn(html) {
  return String(html ?? "").includes("courseville/logout");
}

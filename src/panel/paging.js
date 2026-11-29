// Page arithmetic for the panel's long lists. The store does the LIMIT/OFFSET; this only says which page and which
// links to show.

// At least one page, even for an empty list.
export const pageCount = (total, per) => Math.max(1, Math.ceil(Math.max(0, Number(total) || 0) / per));

// A page number from the query string, inside 1..pages. Anything that is not a number is page 1, and a page past
// the end is the last one: "?page=1e308" lands on the last page, never on an error.
export function pageNumber(value, pages) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, pages);
}

// The numbered links around the current page: the first, the last, and one on each side of the current one.
// `null` marks a gap. 7 of 12 -> [1, null, 6, 7, 8, null, 12]; 2 of 3 -> [1, 2, 3].
export function pageWindow(page, pages) {
  const keep = [...new Set([1, page - 1, page, page + 1, pages])].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
  const out = [];
  for (const n of keep) {
    const last = out.at(-1);
    if (last != null && n - last === 2) out.push(last + 1); // a gap of one page is shown as that page
    else if (last != null && n - last > 2) out.push(null);
    out.push(n);
  }
  return out;
}

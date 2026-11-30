import { dayOf } from "../store.js";

// The figures of the summary and of each automation's page, from daily_stats and daily_people. Days are UTC.
const DAY = 24 * 60 * 60 * 1000;
export const PERIODS = ["7", "30", "90", "all"];
export const DEFAULT_PERIOD = "30";
// Anything that is not one of the periods is the default one.
export const parsePeriod = (value) => (PERIODS.includes(String(value ?? "")) ? String(value) : DEFAULT_PERIOD);
// Longer than this, the chart shows weeks instead of days.
export const MAX_BARS = 120;

const addDays = (day, n) => dayOf(Date.parse(`${day}T00:00:00Z`) + n * DAY);
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY) + 1;

// The days a period covers, today included, and the same number of days just before it. "all" starts at the first
// day with a figure and has nothing to compare with.
export function ranges(period, now, firstDay = null) {
  const today = dayOf(now);
  if (period === "all") {
    const from = firstDay && firstDay < today ? firstDay : today;
    return { current: { from, to: today }, previous: null, days: daysBetween(from, today) };
  }
  const n = Number(period);
  return { current: { from: addDays(today, 1 - n), to: today }, previous: { from: addDays(today, 1 - 2 * n), to: addDays(today, -n) }, days: n };
}

// A figure next to the same one in the previous period. null when there is nothing to compare with: "all", or a
// previous period without a single comment. `points`: a rate, compared in percentage points.
export function compare(current, previous, { previousHasData = true, points = false } = {}) {
  if (previous == null || !previousHasData || current == null) return null;
  const diff = current - previous;
  const dir = diff > 0 ? "up" : diff < 0 ? "down" : "same";
  if (points) return { dir, diff: Math.round(diff * 1000) / 10, unit: "points" };
  // From nothing to something there is no percentage: the difference itself.
  if (previous === 0) return { dir, diff, unit: "count" };
  return { dir, diff, pct: Math.round((diff / previous) * 100), unit: "percent" };
}

// Real messages that reached the person, out of those that came to an end (sent, failed or too late). null with none.
export const deliveryRate = (m) => {
  const done = (m.sent ?? 0) + (m.failed ?? 0) + (m.expired ?? 0);
  return done ? (m.sent ?? 0) / done : null;
};

// One value per day (or per week, past MAX_BARS days), every day there even when nothing happened.
export function buckets(rows, from, to) {
  const total = daysBetween(from, to);
  const size = total > MAX_BARS ? 7 : 1;
  const out = [];
  for (let start = from; start <= to; start = addDays(start, size)) {
    const end = addDays(start, size - 1) < to ? addDays(start, size - 1) : to;
    out.push({ from: start, to: end, received: 0, sent: 0, dry_run: 0 });
  }
  for (const r of rows) {
    const b = out[Math.floor((daysBetween(from, r.day) - 1) / size)];
    if (b && r.metric in b) b[r.metric] += r.n;
  }
  return { size, list: out };
}

// Everything a page of figures shows. `ruleId`: one automation's figures, else the whole installation.
export function figures(store, { period, now, ruleId = null }) {
  const r = ranges(period, now, store.firstStatDay(ruleId));
  const where = (range) => ({ ...range, ...(ruleId != null ? { ruleId } : {}) });
  const cur = store.statTotals(where(r.current));
  const prev = r.previous ? store.statTotals(where(r.previous)) : null;
  // Per automation, the comments that set it off; for the whole installation, every comment.
  const inbound = (m) => (ruleId != null ? (m.matched ?? 0) + (m.repeat ?? 0) : (m.received ?? 0));
  const previousHasData = Boolean(prev && inbound(prev) > 0);
  const people = store.people(where(r.current));
  const tile = (value, before, opts = {}) => ({ value, delta: compare(value, before, { previousHasData, ...opts }) });
  const n = (m, k) => m?.[k] ?? 0;
  return {
    period,
    range: r,
    tiles: {
      received: tile(inbound(cur), prev && inbound(prev)),
      people: tile(people, prev && store.people(where(r.previous))),
      sent: tile(n(cur, "sent"), prev && n(prev, "sent")),
      dryRun: n(cur, "dry_run"),
      rate: tile(deliveryRate(cur), prev && deliveryRate(prev), { points: true }),
      failed: tile(n(cur, "failed") + n(cur, "expired"), prev && n(prev, "failed") + n(prev, "expired")),
      clicks: tile(n(cur, "clicks"), prev && n(prev, "clicks")),
      clickers: tile(n(cur, "clickers"), prev && n(prev, "clickers")),
      // A lower bound: only read receipts count.
      opened: tile(n(cur, "opened"), prev && n(prev, "opened")),
    },
    chart: buckets(store.statDays(where(r.current)), r.current.from, r.current.to),
  };
}

// The automations with most messages out in the period, then most comments in.
export function topRules(store, { period, now, limit = 10 }) {
  const r = ranges(period, now, store.firstStatDay());
  const out = (x) => (x.metrics.sent ?? 0) + (x.metrics.dry_run ?? 0);
  return store
    .statRules(r.current)
    .sort((a, b) => out(b) - out(a) || (b.metrics.matched ?? 0) - (a.metrics.matched ?? 0) || a.rule.localeCompare(b.rule))
    .slice(0, limit);
}

// Comments in per trigger in the period, { trigger: n }.
export function byTrigger(store, { period, now }) {
  const r = ranges(period, now, store.firstStatDay());
  return Object.fromEntries(Object.entries(store.statTriggers(r.current)).map(([k, m]) => [k, m.received ?? 0]));
}

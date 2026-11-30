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

// A share, or null when there is nobody to take it from.
export const share = (part, whole) => (whole > 0 ? part / whole : null);

// The chart's three series from the day's counters: received is comments plus direct messages in; sent is private
// replies plus messages sent from the inbox or the Instagram app (automated ones are already in the first); simulated
// is whatever dry run or the simulator kept instead of sending.
export const chartRows = (rows) =>
  rows.flatMap((r) => {
    if (r.metric === "received" || (r.metric === "dm_in" && r.trigger === "inbox")) return [{ day: r.day, metric: "received", n: r.n }];
    if (r.metric === "sent" || (r.metric === "dm_out" && r.trigger === "inbox")) return [{ day: r.day, metric: "sent", n: r.n }];
    if (r.metric === "dry_run") return [{ day: r.day, metric: "dry_run", n: r.n }];
    return [];
  });

// Everything a page of figures shows. `ruleId`: one automation's figures, else the whole installation.
// People are distinct keyed hashes from daily_people (180 days kept). Rates leave dry run out: a simulated message
// reached nobody.
export function figures(store, { period, now, ruleId = null }) {
  const r = ranges(period, now, store.firstStatDay(ruleId));
  const where = (range, extra = {}) => ({ ...range, ...(ruleId != null ? { ruleId } : {}), ...extra });
  const totals = (range) => (range ? store.statTotals(where(range)) : null);
  const people = (range, trigger) => (range ? store.people(where(range, { trigger })) : null);
  const n = (m, k) => m?.[k] ?? 0;
  const cur = totals(r.current);
  const prev = totals(r.previous);
  // Per automation, the comments that set it off; for the whole installation, every comment and message in.
  const runs = (m) => n(m, "matched") + n(m, "repeat") + n(m, "limited");
  const inbound = (m) => (ruleId != null ? runs(m) : n(m, "received") + n(m, "dm_in"));
  const previousHasData = Boolean(prev && inbound(prev) > 0);
  const tile = (value, before, opts = {}) => ({ value, delta: compare(value, before, { previousHasData, ...opts }) });
  // The steps after an automated message, for one period.
  const steps = (range) => {
    if (!range) return null;
    const reached = people(range, "reached");
    const linked = people(range, "linked");
    return {
      reached,
      seen: people(range, "seen"),
      linked,
      clicked: people(range, "clicked"),
      replied: store.repliedAfterReach(where(range)),
    };
  };
  const now_ = steps(r.current);
  const before = steps(r.previous);
  const replyRate = (s) => (s ? share(s.replied, s.reached) : null);
  const clickRate = (s) => (s ? share(s.clicked, s.linked) : null);
  return {
    period,
    range: r,
    tiles: {
      comments: tile(ruleId != null ? runs(cur) : n(cur, "received"), prev && (ruleId != null ? runs(prev) : n(prev, "received"))),
      messages: tile(n(cur, "dm_in"), prev && n(prev, "dm_in")),
      writers: tile(people(r.current, "inbox"), people(r.previous, "inbox")),
      newContacts: tile(n(cur, "new_contact"), prev && n(prev, "new_contact")),
      reach: tile(now_.reached, before?.reached),
      sent: tile(n(cur, "sent"), prev && n(prev, "sent")),
      dryRun: n(cur, "dry_run"),
      seen: tile(now_.seen, before?.seen),
      replyRate: tile(replyRate(now_), replyRate(before), { points: true }),
      clickRate: tile(clickRate(now_), clickRate(before), { points: true }),
      clickers: tile(now_.clicked, before?.clicked),
      failed: tile(n(cur, "failed") + n(cur, "expired"), prev && n(prev, "failed") + n(prev, "expired")),
    },
    // Over the hourly limit: comments answered with a public reply asking for a private message, and how many of those
    // people then wrote the keyword. Both counted on the day the comment came in.
    asked: { asked: n(cur, "asked"), wrote: n(cur, "asked_wrote") },
    funnel: now_,
    chart: buckets(chartRows(store.statDaysBy(where(r.current))), r.current.from, r.current.to),
  };
}

// Each automation with what came of it in the period: people reached, how many of them saw it (at least), clicked
// and wrote back. The ones with most people reached first, then most runs.
export function topRules(store, { period, now, limit = 10 }) {
  const r = ranges(period, now, store.firstStatDay());
  const people = store.peopleByRule(r.current);
  // Figures kept under an automation's name alone (written before it had an id here) join that automation, when one
  // with that name exists now. Their counts add up; their people may then be counted twice, at most.
  const merged = new Map();
  for (const x of store.statRules(r.current)) {
    const id = x.ruleId > 0 ? x.ruleId : (store.ruleByName(x.rule)?.id ?? 0);
    const key = id > 0 ? `id:${id}` : x.key;
    const p = people[x.key] ?? {};
    const had = merged.get(key);
    if (!had) merged.set(key, { ...x, key, ruleId: id || x.ruleId, metrics: { ...x.metrics }, p: { ...p } });
    else {
      for (const [k, v] of Object.entries(x.metrics)) had.metrics[k] = (had.metrics[k] ?? 0) + v;
      for (const [k, v] of Object.entries(p)) had.p[k] = (had.p[k] ?? 0) + v;
      had.people += x.people;
    }
  }
  return [...merged.values()]
    .map(({ p, ...x }) => {
      const reached = p.reached ?? 0;
      return { ...x, runs: (x.metrics.matched ?? 0) + (x.metrics.repeat ?? 0) + (x.metrics.limited ?? 0), reached, seen: p.seen ?? 0, seenRate: share(p.seen ?? 0, reached), clicked: p.clicked ?? 0, clickRate: share(p.clicked ?? 0, p.linked ?? 0), linked: p.linked ?? 0 };
    })
    .sort((a, b) => b.reached - a.reached || b.runs - a.runs || a.rule.localeCompare(b.rule))
    .slice(0, limit);
}

// Automation runs per trigger in the period, { trigger: n }: the comments, messages, story replies and mentions that
// set one off. Messages written to the inbox are not runs.
export function byTrigger(store, { period, now }) {
  const r = ranges(period, now, store.firstStatDay());
  return Object.fromEntries(
    Object.entries(store.statTriggers(r.current))
      .filter(([k]) => k !== "inbox")
      .map(([k, m]) => [k, (m.matched ?? 0) + (m.repeat ?? 0) + (m.limited ?? 0)]),
  );
}

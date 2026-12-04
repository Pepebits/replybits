import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dayOf, openStore } from "../src/store.js";
import { compare, deliveryRate, parsePeriod, ranges, buckets } from "../src/panel/stats.js";
import { destination, isRobot, rewriteLinks } from "../src/links.js";
import { ACCOUNT, commentPayload, makeApp, metaError, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";

const DAY = 24 * 60 * 60 * 1000;
const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-stats-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const deliver = async (app, payload) => {
  app.processor.ingest(payload);
  await app.processor.tick();
};
// A started server for an app, to open /l/ links on it.
const serve = async (t, app) => {
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => app.server.close());
  return `http://127.0.0.1:${app.server.address().port}`;
};
const COUNTED = { name: "guia", keywords: ["GUIA"], dmText: "La guía: https://example.test/guia. Y el vídeo https://video.example.test/v?id=1", trackClicks: true };

// ---------- the counters ----------

test("figures: each change of a comment is counted once, in the same write, and a repeated delivery never", async () => {
  const fetch = stubFetch([metaError(400, { code: 100, message: "bad" })]);
  const app = makeApp({ fetch, env: { maxAttempts: 1 } });
  const s = app.store;
  await deliver(app, commentPayload({ id: "c1", text: "DEMO", userId: "u1" })); // fails (first answer is an error)
  await deliver(app, commentPayload({ id: "c2", text: "DEMO", userId: "u2" })); // sent
  await deliver(app, commentPayload({ id: "c2", text: "DEMO", userId: "u2" })); // the same delivery again
  await deliver(app, commentPayload({ id: "c3", text: "hola", userId: "u1" })); // no automation
  const today = dayOf(app.clock.t);
  // dm_out: the private reply also starts a conversation in the inbox.
  assert.deepEqual(s.statTotals({ from: today, to: today }), { received: 3, matched: 2, sent: 1, failed: 1, dm_out: 1, new_contact: 1 });
  assert.equal(s.people({ from: today, to: today }), 2);
  // Per automation: only its own; "no automation" is not one.
  assert.deepEqual(s.statRules({}).map((r) => [r.rule, r.metrics, r.people]), [["demo", { received: 2, matched: 2, sent: 1, failed: 1, dm_out: 1 }, 2]]);
  // Marking a finished comment again does not count it twice.
  s.markSent("c2", app.clock.t);
  s.markDone("c1", "failed", "again");
  assert.deepEqual(s.statTotals({}), { received: 3, matched: 2, sent: 1, failed: 1, dm_out: 1, new_contact: 1 });
  // A queued comment that runs out of time counts as expired, on the day it came in.
  s.insert({ commentId: "c4", userId: "u4", mediaId: null, accountId: ACCOUNT, text: "demo" }, "demo", "queued", app.clock.t - 8 * DAY);
  assert.equal(s.expire(app.clock.t - 7 * DAY), 1);
  assert.deepEqual(s.statTotals({ from: dayOf(app.clock.t - 8 * DAY), to: dayOf(app.clock.t - 8 * DAY) }), { received: 1, matched: 1, expired: 1 });
});

test("figures: a comment and its count stand or fall together", async (t) => {
  const path = join(tmp(t), "replybits.sqlite");
  const first = makeApp({ dbPath: path });
  first.store.close();
  // A count that cannot be written...
  const raw = new DatabaseSync(path);
  raw.exec("CREATE TRIGGER no_count BEFORE INSERT ON daily_stats BEGIN SELECT RAISE(ABORT, 'no count'); END;");
  raw.close();
  const store = openStore(path);
  t.after(() => store.close());
  // ...leaves no comment behind either, and the next try is not a "repeated delivery".
  assert.throws(() => store.insert({ commentId: "c1", userId: "u1", mediaId: null, accountId: ACCOUNT }, null, "ignored", Date.now()), /no count/);
  assert.equal(store.get("c1"), null);
});

test("figures: dry run is counted apart, and who commented is kept as a keyed hash, never the id", async () => {
  const app = makeApp({ env: { dryRun: true } });
  await deliver(app, commentPayload({ id: "c1", text: "DEMO", userId: "17841499999999999" }));
  assert.deepEqual(app.store.statTotals({}), { received: 1, matched: 1, dry_run: 1 });
  // The stored person is not the id, nor its plain hash.
  const json = JSON.stringify(app.store.statDays({}));
  assert.equal(json.includes("17841499999999999"), false);
});

test("figures: pruning the log leaves them, keeps people 180 days, and the backfill counts an older log once", async (t) => {
  const path = join(tmp(t), "replybits.sqlite");
  const now = Date.UTC(2026, 10, 29, 12);
  // A database from before the figures: comments, and no figures at all.
  const old = makeApp({ dbPath: path, start: now });
  old.store.close();
  const raw = new DatabaseSync(path);
  raw.exec("DELETE FROM daily_stats; DELETE FROM daily_people; DELETE FROM settings WHERE key = 'stats_backfilled'");
  const add = raw.prepare("INSERT INTO comments (comment_id, user_id, rule, status, created_at, account_id) VALUES (?, ?, ?, ?, ?, ?)");
  add.run("a", "u1", "demo", "sent", now - 2 * DAY, ACCOUNT);
  add.run("b", "u2", null, "ignored", now - 2 * DAY, ACCOUNT);
  add.run("c", "u1", "demo", "failed", now - 40 * DAY, ACCOUNT);
  add.run("d", "u3", "demo", "dry_run", now - 200 * DAY, ACCOUNT);
  raw.close();

  const store = openStore(path);
  t.after(() => store.close());
  const all = { received: 4, matched: 3, sent: 1, failed: 1, dry_run: 1 };
  assert.deepEqual(store.statTotals({}), all);
  // People only for the days still kept: the comment of 200 days ago is counted, its person is not.
  assert.equal(store.people({}), 2);
  // Running it again, or opening the database again, adds nothing.
  assert.equal(store.backfillStats(now), 0);
  assert.deepEqual(store.statTotals({}), all);

  // Pruning the log to a day deletes the comments, not their figures; people older than 180 days go.
  store.insert({ commentId: "e", userId: "u9", mediaId: null, accountId: ACCOUNT }, null, "ignored", now - 185 * DAY);
  store.prune({ now, days: 1 });
  assert.equal(store.search({}).total, 2); // the two of the last 8 days stay, for repeated deliveries
  assert.equal(store.get("c"), null);
  assert.deepEqual(store.statTotals({}), { ...all, received: 5 });
  assert.equal(store.people({}), 2);
  assert.equal(store.people({ from: dayOf(now - 190 * DAY), to: dayOf(now - 180 * DAY) }), 0);
});

test("figures: an automation renamed keeps its figures; one deleted keeps its name in them", async (t) => {
  const p = await panel(t, { rules: null });
  await p.login();
  await p.post("/panel/automations", { name: "demo", keywords: "DEMO", dm_text: "Hola", cooldown_days: "0", enabled: "1" });
  const id = p.app.store.rules()[0].id;
  await deliver(p.app, commentPayload({ id: "c1", text: "DEMO" }));
  await p.post(`/panel/automations/${id}`, { name: "demo-nueva", keywords: "DEMO", dm_text: "Hola", cooldown_days: "0", enabled: "1" });
  await deliver(p.app, commentPayload({ id: "c2", text: "DEMO", userId: "u2" }));
  const { dm_out: _out, ...comments } = p.app.store.statTotals({ ruleId: id });
  assert.deepEqual(comments, { received: 2, matched: 2, sent: 2 });
  const home = (await p.request("/panel")).text;
  assert.match(home, new RegExp(`<a href="/panel/automations/${id}">demo-nueva</a>`));
});

// ---------- periods and comparisons ----------

test("periods: only 7, 30, 90 and all; anything else is 30, and the page says which one is open", async (t) => {
  for (const v of ["7", "30", "90", "all"]) assert.equal(parsePeriod(v), v);
  for (const v of [null, "", "0", "-7", "365", "ALL", "30 ", "7;drop", "<b>", "Infinity", "1e1"]) assert.equal(parsePeriod(v), "30", JSON.stringify(v));
  const now = Date.UTC(2026, 10, 29, 23, 59);
  assert.deepEqual(ranges("7", now), { current: { from: "2026-11-23", to: "2026-11-29" }, previous: { from: "2026-11-16", to: "2026-11-22" }, days: 7 });
  assert.deepEqual(ranges("all", now, "2026-11-01"), { current: { from: "2026-11-01", to: "2026-11-29" }, previous: null, days: 29 });
  assert.deepEqual(ranges("all", now, null).current, { from: "2026-11-29", to: "2026-11-29" });

  const p = await panel(t);
  await p.login();
  // Meta has sent something: the figures (and their periods) show, not the first steps alone.
  p.app.store.setSetting("webhook_at", String(p.app.clock.t));
  for (const [q, open] of [["", "30"], ["?period=7", "7"], ["?period=all", "all"], ["?period=%3Cscript%3E", "30"], ["?period=7&period=90", "7"]]) {
    const page = await p.request(`/panel${q}`);
    assert.equal(page.status, 200, q);
    const current = page.text.match(/<nav class="tabs periods"[\s\S]*?<\/nav>/)[0].match(/<a href="([^"]+)" aria-current="page">/)[1];
    assert.equal(current, open === "30" ? "/panel" : `/panel?period=${open}`, q);
    assert.equal(page.text.includes("<script>"), false);
  }
});

test("comparisons: percent, from zero, rates in points, equal, and nothing when the previous period had no data", () => {
  assert.deepEqual(compare(15, 10), { dir: "up", diff: 5, pct: 50, unit: "percent" });
  assert.deepEqual(compare(5, 10), { dir: "down", diff: -5, pct: -50, unit: "percent" });
  assert.deepEqual(compare(7, 7), { dir: "same", diff: 0, pct: 0, unit: "percent" });
  assert.deepEqual(compare(3, 0), { dir: "up", diff: 3, unit: "count" });
  assert.equal(compare(3, 0, { previousHasData: false }), null);
  assert.equal(compare(3, null), null); // "all"
  assert.deepEqual(compare(0.9, 0.85, { points: true }), { dir: "up", diff: 5, unit: "points" });
  assert.equal(compare(null, 0.8, { points: true }), null);
  assert.equal(deliveryRate({}), null);
  assert.equal(deliveryRate({ sent: 3, failed: 1 }), 0.75);
  assert.equal(deliveryRate({ dry_run: 9 }), null); // simulated messages are not deliveries
  // Every day in the chart, zeros included; past 120 days, weeks.
  const b = buckets([{ day: "2026-11-02", metric: "received", n: 4 }], "2026-11-01", "2026-11-03");
  assert.deepEqual(b.list.map((x) => x.received), [0, 4, 0]);
  assert.equal(buckets([], "2026-01-01", "2026-11-29").size, 7);
});

test("summary: tiles compare with the period before, with an arrow and words, and say so when there is nothing to compare", async (t) => {
  const p = await panel(t, { env: { dryRun: true } });
  await p.login();
  const now = p.app.clock.t;
  const row = (id, daysAgo, user = id) => p.app.store.insert({ commentId: id, userId: user, mediaId: null, accountId: ACCOUNT }, null, "ignored", now - daysAgo * DAY);
  row("a", 1);
  let home = (await p.request("/panel?period=7")).text;
  assert.ok(home.includes("Sin datos de los 7 días anteriores"));
  assert.equal(/class="delta delta-(good|bad)"/.test(home), false);
  // Two in the previous 7 days, one now: half as many, said with an arrow and in words.
  row("b", 8);
  row("c", 10);
  home = (await p.request("/panel?period=7")).text;
  assert.match(home, /<dt>Comentarios<\/dt><dd><span class="num">1<\/span><span class="delta delta-bad"><svg[^>]*aria-hidden="true"[^>]*>.*?<\/svg><span>−50 % frente a los 7 días anteriores<\/span><\/span>/);
  // "All" compares with nothing.
  assert.equal((await p.request("/panel?period=all")).text.includes("frente a"), false);
  // The chart: an image with a name and a description, and the same numbers as a table.
  assert.match(home, /<svg class="chart-svg" viewBox="0 0 720 260" width="720" height="260" role="group" aria-labelledby="chart-home-title chart-home-desc"/);
  assert.match(home, /<desc id="chart-home-desc">1 comentarios y mensajes recibidos y 0 mensajes enviados/);
  assert.match(home, /<details class="chart-data"><summary>Ver los datos en una tabla<\/summary>/);
  assert.equal(/style=/.test(home), false);
  // One trigger only: no breakdown by trigger. The service's state is a block of its own.
  assert.equal(home.includes('id="h-triggers"'), false);
  assert.ok(home.includes('id="h-health"'));
  // English.
  await p.post("/panel/account/preferences", { lang: "en", theme: "auto" });
  assert.ok((await p.request("/panel?period=7")).text.includes("−50% vs the previous 7 days"));
});

// ---------- counted links ----------

test("links: rewritten at send time, one code per person and destination, the same on a retry", async (t) => {
  const fetch = stubFetch([metaError(500, { code: 2, message: "temporary" })]);
  const app = makeApp({ fetch, rules: null });
  const id = app.store.insertRule(COUNTED, app.clock.t);
  await deliver(app, commentPayload({ id: "c1", text: "GUIA", userId: "u1" })); // fails once, then retried
  app.clock.t += 10 * 60_000;
  await app.processor.tick();
  await deliver(app, commentPayload({ id: "c2", text: "GUIA", userId: "u2" }));
  const texts = fetch.messages().map((c) => c.body.message.text);
  assert.equal(texts.length, 3);
  const codes = texts.map((x) => [...x.matchAll(/https:\/\/dm\.example\.test\/l\/([A-Za-z0-9_-]{22})/g)].map((m) => m[1]));
  assert.ok(texts[0].startsWith("La guía: https://dm.example.test/l/") && texts[0].includes(". Y el vídeo https://dm.example.test/l/"));
  assert.deepEqual(codes[0], codes[1]); // the retry: same codes
  assert.notDeepEqual(codes[1], codes[2]); // another person: other codes
  assert.equal(new Set(codes.flat()).size, 4);
  assert.equal(app.store.link(codes[0][1]).url, "https://video.example.test/v?id=1");
  assert.equal(app.store.link(codes[0][0]).rule_id, id);
  // Without the option, or without PUBLIC_URL, the message goes as written.
  const plain = makeApp({ rules: null, env: { publicUrl: "" } });
  plain.store.insertRule(COUNTED, plain.clock.t);
  await deliver(plain, commentPayload({ id: "c1", text: "GUIA" }));
  assert.equal(plain.fetch.messages()[0].body.message.text, COUNTED.dmText);
});

test("links: what is rewritten and what is not", () => {
  const swap = (url) => `[${url}]`;
  assert.equal(rewriteLinks("Mira https://a.test/x.", swap), "Mira [https://a.test/x].");
  assert.equal(rewriteLinks("(https://a.test/x?y=1&z=2)", swap), "([https://a.test/x?y=1&z=2])");
  assert.equal(rewriteLinks("ftp://a.test javascript:alert(1) https://user:pw@a.test/ www.a.test", swap), "ftp://a.test javascript:alert(1) https://user:pw@a.test/ www.a.test");
  assert.equal(rewriteLinks("https://dm.example.test/l/abc y https://b.test", swap, "dm.example.test"), "https://dm.example.test/l/abc y [https://b.test/]");
  assert.equal(destination("javascript:alert(1)"), null);
  assert.equal(destination("data:text/html,x"), null);
  assert.equal(destination("https://a.test/\r\nSet-Cookie: x"), "https://a.test/Set-Cookie:%20x"); // never a line break in Location
  assert.ok(isRobot("facebookexternalhit/1.1") && isRobot("") && isRobot(undefined));
  assert.equal(isRobot("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Instagram 350.0"), false);
});

test("links: /l/<code> redirects only to the stored destination, counts people once, and refuses everything else", async (t) => {
  const app = makeApp({ rules: null });
  app.store.insertRule(COUNTED, app.clock.t);
  await deliver(app, commentPayload({ id: "c1", text: "GUIA" }));
  const code = app.fetch.messages()[0].body.message.text.match(/\/l\/([A-Za-z0-9_-]{22})/)[1];
  const base = await serve(t, app);
  const PHONE = { "User-Agent": "Mozilla/5.0 (iPhone) Mobile Instagram" };
  const open = (path, init = {}) => fetch(base + path, { redirect: "manual", ...init, headers: { ...PHONE, ...init.headers } });

  const res = await open(`/l/${code}?to=https://evil.example/&url=https://evil.example/`);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "https://example.test/guia");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("set-cookie"), null);
  await open(`/l/${code}`);
  // A link preview and a HEAD are sent on without a click.
  assert.equal((await open(`/l/${code}`, { headers: { "User-Agent": "facebookexternalhit/1.1" } })).status, 302);
  assert.equal((await open(`/l/${code}`, { method: "HEAD" })).status, 302);
  const today = dayOf(app.clock.t);
  assert.deepEqual([app.store.statTotals({ from: today }).clicks, app.store.statTotals({ from: today }).clickers], [2, 1]);
  assert.deepEqual(app.store.linkTotals({ ruleId: app.store.rules()[0].id }), [{ url: "https://example.test/guia", clicks: 2, clickers: 1 }]);

  // Unknown, malformed or hostile codes: 404, never a redirect.
  for (const path of ["/l/AAAAAAAAAAAAAAAAAAAAAA", "/l/", "/l/short", `/l/${code}x`, "/l/..%2f..%2fpanel", "/l/%2F%2Fevil.example", `/l/${code.slice(0, 21)}%0d`, "/l/https:%2F%2Fevil.example"]) {
    const r = await open(path);
    assert.equal(r.status, 404, path);
    assert.equal(r.headers.get("location"), null, path);
  }
  assert.equal((await open(`/l/${code}`, { method: "POST" })).status, 404);
});

test("links: a valid code always redirects; each visitor counts at most 5 clicks a minute on one code", async (t) => {
  const app = makeApp({ rules: null });
  app.store.insertRule(COUNTED, app.clock.t);
  await deliver(app, commentPayload({ id: "c1", text: "GUIA" }));
  const code = app.fetch.messages()[0].body.message.text.match(/\/l\/([A-Za-z0-9_-]{22})/)[1];
  const base = await serve(t, app);
  const open = (c) => fetch(`${base}/l/${c}`, { redirect: "manual", headers: { "User-Agent": "Mozilla/5.0 Mobile" } });
  const statuses = [];
  for (let i = 0; i < 8; i++) statuses.push((await open(code)).status);
  assert.deepEqual([...new Set(statuses)], [302]);
  assert.equal(app.store.statTotals({}).clicks, 5);
  app.clock.t += 60_000;
  await open(code);
  assert.equal(app.store.statTotals({}).clicks, 6);
});

test("links: a link stops working after its days, is deleted by the clean-up, and its clicks stay counted", async (t) => {
  const app = makeApp({ rules: null, env: { linkDays: 7 } });
  app.store.insertRule(COUNTED, app.clock.t);
  await deliver(app, commentPayload({ id: "c1", text: "GUIA" }));
  const code = app.fetch.messages()[0].body.message.text.match(/\/l\/([A-Za-z0-9_-]{22})/)[1];
  const base = await serve(t, app);
  assert.equal((await fetch(`${base}/l/${code}`, { redirect: "manual", headers: { "User-Agent": "Mozilla/5.0 Mobile" } })).status, 302);
  app.clock.t += 7 * DAY;
  const gone = await fetch(`${base}/l/${code}`, { redirect: "manual" });
  assert.equal(gone.status, 404);
  assert.equal(await gone.text(), "Este enlace no existe o ha caducado.");
  app.prune();
  assert.equal(app.store.link(code), null);
  assert.equal(app.store.statTotals({}).clicks, 1);
});

// ---------- the panel ----------

test("automation page: its own figures and clicks per link, for editors too, and the click option needs PUBLIC_URL", async (t) => {
  const p = await panel(t, { rules: null });
  await p.login();
  const id = p.app.store.insertRule(COUNTED, p.app.clock.t);
  await deliver(p.app, commentPayload({ id: "c1", text: "GUIA" }));
  p.addUser("editora", "editor", "ed-password-123");
  const ed = p.as("editora");
  await ed.login("ed-password-123", {}, { twoStep: false });
  for (const who of [p, ed]) {
    const page = await who.request(`/panel/automations/${id}?period=7`);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('id="h-rule-figures"') && page.text.includes("Clics por enlace"));
    assert.match(page.text, /<a href="\/panel\/automations\/\d+\?period=7" aria-current="page">7 días<\/a>/);
    assert.equal((await who.request("/panel?period=90")).status, 200);
  }
  const form = (await p.request(`/panel/automations/${id}`)).text;
  assert.match(form, /<input type="checkbox" id="track_clicks" name="track_clicks" value="1" aria-describedby="track-hint" checked>/);
  assert.ok(form.includes("verá la dirección de esta instalación en lugar del enlace final"));
  // Editors can switch it off like any other field.
  await ed.post(`/panel/automations/${id}`, { name: "guia", keywords: "GUIA", dm_text: COUNTED.dmText, cooldown_days: "0", enabled: "1" });
  assert.equal(p.app.store.rule(id).track_clicks, false);

  const off = await panel(t, { rules: null, env: { publicUrl: "" } });
  await off.login();
  const rid = off.app.store.insertRule(COUNTED, off.app.clock.t);
  const page = (await off.request(`/panel/automations/${rid}`)).text;
  assert.match(page, /id="track_clicks" name="track_clicks" value="1" aria-describedby="track-hint track-off" checked disabled>/);
  assert.ok(page.includes("hace falta PUBLIC_URL"));
  // A form sent without it keeps what was stored.
  await off.post(`/panel/automations/${rid}`, { name: "guia", keywords: "GUIA", dm_text: COUNTED.dmText, cooldown_days: "0", enabled: "1" });
  assert.equal(off.app.store.rule(rid).track_clicks, true);
});

test("simulator: a counted automation shows the message with the installation's links", async (t) => {
  const p = await panel(t, { rules: null, env: { dryRun: true } });
  await p.login();
  p.app.store.insertRule(COUNTED, p.app.clock.t);
  const res = (await p.post("/panel/simulator", { text: "GUIA" })).text;
  assert.ok(res.includes("La guía: https://dm.example.test/l/…. Y el vídeo https://dm.example.test/l/…"));
  assert.ok(res.includes("un código propio para cada persona"));
  // A dry run stores no link and logs the same preview.
  await deliver(p.app, commentPayload({ id: "c1", text: "GUIA" }));
  assert.equal(p.app.logs().find((l) => l.decision === "dry_run").would_send, "La guía: https://dm.example.test/l/…. Y el vídeo https://dm.example.test/l/…");
});

test("settings: the days a counted link works are set in Registro, within limits", async (t) => {
  const p = await panel(t);
  await p.login();
  assert.ok((await p.request("/panel/settings/log")).text.includes('name="linkDays" value="90"'));
  assert.equal((await p.post("/panel/settings/behaviour", { linkDays: "3" })).status, 422);
  assert.equal((await p.post("/panel/settings/behaviour", { linkDays: "30" })).location, "/panel/settings/log?m=settings.saved#retention");
  assert.equal(p.app.config.linkDays, 30);
});

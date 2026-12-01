import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, dayOf } from "../src/store.js";
import { figures, share, topRules } from "../src/panel/stats.js";
import { ACCOUNT, commentPayload, makeApp } from "./helpers.js";
import { panel } from "./panel-helper.js";

const DAY = 24 * 60 * 60 * 1000;
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-dash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
// A stub where Meta answers each private reply with the commenter as recipient and a fresh message id.
const meta = () => {
  let n = 0;
  return async (url, init = {}) => {
    if (String(url).includes("/messages")) {
      n++;
      const body = JSON.parse(init.body);
      return json({ recipient_id: body.recipient.comment_id ? `70000000000000${String(n).padStart(2, "0")}` : body.recipient.id, message_id: `mid-${n}` });
    }
    return json({ id: "r" });
  };
};
const dm = (from, mid, at, text = "hola") => ({ object: "instagram", entry: [{ id: ACCOUNT, messaging: [{ sender: { id: from }, recipient: { id: ACCOUNT }, timestamp: at, message: { mid, text } }] }] });
const seenBy = (from, mid, at) => ({ object: "instagram", entry: [{ id: ACCOUNT, messaging: [{ sender: { id: from }, recipient: { id: ACCOUNT }, timestamp: at, read: { mid } }] }] });
const GUIA = { name: "guia", keywords: ["GUIA"], dmText: "La guía: https://example.test/guia", trackClicks: true };
const DEMO = { name: "demo", keywords: ["DEMO"], dmText: "Hola" };

test("dashboard: with nothing yet, every rate is a dash and nothing divides by zero", () => {
  const app = makeApp({ rules: null });
  const f = figures(app.store, { period: "30", now: app.clock.t });
  assert.deepEqual([f.tiles.replyRate.value, f.tiles.clickRate.value, f.tiles.reach.value, f.tiles.writers.value], [null, null, 0, 0]);
  assert.deepEqual(f.funnel, { reached: 0, seen: 0, linked: 0, clicked: 0, replied: 0 });
  assert.equal(share(0, 0), null);
  assert.equal(share(3, 4), 0.75);
});

test("dashboard: reach, seen, replies and clicks are attributed to the automation that sent the message", async (t) => {
  const app = makeApp({ rules: null, fetch: meta() });
  const guia = app.store.insertRule(GUIA, app.clock.t);
  const demo = app.store.insertRule(DEMO, app.clock.t);
  const t0 = app.clock.t;
  // Three people comment: two get the counted guide, one the demo.
  app.processor.ingest(commentPayload({ id: "c1", text: "GUIA", userId: "17840000000000001" }));
  app.processor.ingest(commentPayload({ id: "c2", text: "GUIA", userId: "17840000000000002" }));
  app.processor.ingest(commentPayload({ id: "c3", text: "DEMO", userId: "17840000000000003" }));
  await app.processor.tick();
  const [p1, , p3] = ["7000000000000001", "7000000000000002", "7000000000000003"];
  // The first sees it, opens the link and writes back the next day; the demo's person writes back too; a stranger
  // writes without having got anything.
  app.inbox.ingest(seenBy(p1, "mid-1", t0));
  const link = app.store.link([...app.store.messagesOf(app.store.contactByUser(ACCOUNT, p1).id)][0].text.match(/\/l\/([A-Za-z0-9_-]{22})/)[1]);
  app.store.openLink(link.code, t0 + 1000);
  app.clock.t = t0 + DAY;
  app.inbox.ingest(dm(p1, "in-1", app.clock.t));
  app.inbox.ingest(dm(p3, "in-3", app.clock.t));
  app.inbox.ingest(dm("7999999999999999", "in-x", app.clock.t));

  const all = figures(app.store, { period: "7", now: app.clock.t });
  assert.deepEqual(all.funnel, { reached: 3, seen: 1, linked: 2, clicked: 1, replied: 2 });
  assert.equal(all.tiles.replyRate.value, 2 / 3);
  assert.equal(all.tiles.clickRate.value, 1 / 2);
  assert.equal(all.tiles.writers.value, 3);
  assert.equal(all.tiles.newContacts.value, 4); // three reached, one stranger
  const g = figures(app.store, { period: "7", now: app.clock.t, ruleId: guia });
  assert.deepEqual(g.funnel, { reached: 2, seen: 1, linked: 2, clicked: 1, replied: 1 });
  const d = figures(app.store, { period: "7", now: app.clock.t, ruleId: demo });
  assert.deepEqual([d.funnel.reached, d.funnel.replied, d.tiles.clickRate.value], [1, 1, null]);
  const top = topRules(app.store, { period: "7", now: app.clock.t });
  assert.deepEqual(top.map((r) => [r.rule, r.reached, r.seen, r.clicked, r.clickRate]), [
    ["guia", 2, 1, 1, 0.5],
    ["demo", 1, 0, 0, null],
  ]);
});

test("dashboard: a period ends where it ends; the one before compares in points", async (t) => {
  const app = makeApp({ rules: null, fetch: meta() });
  app.store.insertRule(DEMO, app.clock.t);
  const t0 = app.clock.t;
  // Reached eight days ago (the previous 7 days) and today (the current ones).
  app.clock.t = t0 - 8 * DAY;
  app.processor.ingest(commentPayload({ id: "old", text: "DEMO", userId: "17840000000000001" }));
  await app.processor.tick();
  app.inbox.ingest(dm("7000000000000001", "in-old", app.clock.t));
  app.clock.t = t0;
  app.processor.ingest(commentPayload({ id: "new", text: "DEMO", userId: "17840000000000002" }));
  await app.processor.tick();
  const f = figures(app.store, { period: "7", now: t0 });
  assert.deepEqual([f.funnel.reached, f.funnel.replied, f.tiles.replyRate.value], [1, 0, 0]);
  assert.deepEqual(f.tiles.replyRate.delta, { dir: "down", diff: -100, unit: "points" });
  assert.equal(f.range.current.from, dayOf(t0 - 6 * DAY));
});

test("dashboard: a delivery Meta repeats is counted once: messages, people, new contacts, seen", async () => {
  const app = makeApp({ rules: null, fetch: meta() });
  app.store.insertRule(DEMO, app.clock.t);
  app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  await app.processor.tick();
  for (let i = 0; i < 2; i++) {
    app.inbox.ingest(dm("7000000000000001", "in-1", app.clock.t));
    app.inbox.ingest(seenBy("7000000000000001", "mid-1", app.clock.t));
  }
  const f = figures(app.store, { period: "7", now: app.clock.t });
  assert.deepEqual([f.tiles.messages.value, f.tiles.writers.value, f.tiles.newContacts.value, f.funnel.seen, f.funnel.replied], [1, 1, 1, 1, 1]);
});

test("dashboard: the people of each step are filled once from what the inbox still holds", async (t) => {
  const path = join(tmp(t), "replybits.sqlite");
  const app = makeApp({ dbPath: path, rules: null, fetch: meta() });
  app.store.insertRule(DEMO, app.clock.t);
  app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  await app.processor.tick();
  app.inbox.ingest(seenBy("7000000000000001", "mid-1", app.clock.t));
  app.inbox.ingest(dm("7000000000000001", "in-1", app.clock.t));
  const before = figures(app.store, { period: "7", now: app.clock.t });
  app.store.close();
  // As before this round: no people of these steps, no contact counters, no marker.
  const raw = new DatabaseSync(path);
  raw.exec("DELETE FROM daily_people WHERE trigger != 'comment_keyword'; DELETE FROM daily_stats WHERE metric = 'new_contact'; DELETE FROM settings WHERE key = 'stats_backfilled_people'");
  raw.close();
  const store = openStore(path, { box: app.box });
  t.after(() => store.close());
  const after = figures(store, { period: "7", now: app.clock.t });
  assert.deepEqual(after.funnel, before.funnel);
  assert.equal(after.tiles.newContacts.value, 1);
  assert.equal(store.backfillPeople(app.clock.t), 0);
  assert.deepEqual(figures(store, { period: "7", now: app.clock.t }).funnel, before.funnel);
  assert.equal(figures(store, { period: "7", now: app.clock.t }).tiles.newContacts.value, 1);
});

test("dashboard: the page has the period in its header, the overview, the funnel, and a chart whose days speak", async (t) => {
  const p = await panel(t, { rules: null, fetch: meta() });
  await p.login();
  p.app.store.insertRule(GUIA, p.app.clock.t);
  p.app.processor.ingest(commentPayload({ id: "c1", text: "GUIA" }));
  await p.app.processor.tick();
  p.app.clock.t += 1000;
  p.app.inbox.ingest(dm("7000000000000001", "in-1", p.app.clock.t));
  const home = (await p.request("/panel?period=7")).text;
  assert.match(home, /<div class="topbar"><h1>Resumen<\/h1><div class="topbar-actions"><nav class="tabs periods"/);
  assert.match(home, /<a href="\/panel\/contacts">1 contacto<\/a>.*<a href="\/panel\/automations">1 automatización activa<\/a>.*<a href="\/panel\/inbox\?filter=window">1 conversación para responder ahora<\/a>/);
  // Each tile says its own comparison, so no line above the grid says it again.
  assert.equal(home.includes("Cada cifra se compara"), false);
  assert.ok(home.includes("los 7 días anteriores</span>"));
  assert.equal([...home.matchAll(/<div class="stat /g)].length, 8);
  // Each day: one focusable column with its words, and the numbers it shows on hover or focus.
  const days = [...home.matchAll(/<g class="chart-day" tabindex="0" role="img" aria-label="([^"]+)">/g)].map((m) => m[1]);
  assert.equal(days.length, 7);
  assert.match(days.at(-1), /: 2 recibidos, 1 enviados$/);
  assert.match(home, /<text class="chart-tip-text chart-tip-day"[^>]*>[^<]+<\/text><text class="chart-tip-text"[^>]*>Recibidos: 2<\/text><text class="chart-tip-text"[^>]*>Enviados: 1<\/text>/);
  assert.match(home, /Recibidos <strong>2<\/strong>/);
  // The funnel and what started them.
  assert.ok(home.includes("Tras el mensaje automático") && home.includes("de las 1 que recibieron un enlace contado"));
  assert.match(home, /<h2 id="h-triggers"[^>]*>.*Qué las hizo saltar/);
  assert.equal(/ style=/.test(home), false);
  // The window filter lists the one waiting.
  assert.ok((await p.request("/panel/inbox?filter=window")).text.includes("1 conversación"));
  // Each automation's page: the period in its header too.
  const id = p.app.store.rules()[0].id;
  assert.match((await p.request(`/panel/automations/${id}?period=90`)).text, /<div class="topbar-actions"><nav class="tabs periods"[\s\S]*?aria-current="page">90 días</);
});

test("automations list: runs and click rate of the last 30 days, sorted by plain links", async (t) => {
  const p = await panel(t, { rules: null, fetch: meta() });
  await p.login();
  p.app.store.insertRule({ ...DEMO, name: "a-poca" }, p.app.clock.t);
  p.app.store.insertRule({ ...DEMO, name: "z-mucha", keywords: ["MUCHO"] }, p.app.clock.t);
  for (let i = 0; i < 3; i++) p.app.processor.ingest(commentPayload({ id: `m${i}`, text: "MUCHO", userId: `1784000000000001${i}` }));
  await p.app.processor.tick();
  const names = (html) => [...html.matchAll(/<th scope="row" role="rowheader"><a href="\/panel\/automations\/\d+(?:\/flow\/edit)?">([^<]+)<\/a>/g)].map((m) => m[1]);
  assert.deepEqual(names((await p.request("/panel/automations")).text), ["a-poca", "z-mucha"]);
  const byRuns = (await p.request("/panel/automations?sort=runs")).text;
  assert.deepEqual(names(byRuns), ["z-mucha", "a-poca"]);
  assert.match(byRuns, /<a href="\/panel\/automations\?sort=runs" aria-current="page">/);
  assert.match(byRuns, /data-label="Saltó \(30 días\)">3<\/td>/);
  assert.ok(byRuns.includes("no cuenta clics"));
  assert.deepEqual(names((await p.request("/panel/automations?sort=%3Cx%3E")).text), ["a-poca", "z-mucha"]);
});

test("dashboard: figures kept under a name before the automation had an id join it in the table", () => {
  const app = makeApp({ rules: null });
  // Counted under the name only, as a rules file read at start does, then the automation is created with that name.
  app.store.insert({ commentId: "c1", userId: "u1", mediaId: null, accountId: ACCOUNT }, "demo", "queued", app.clock.t);
  const id = app.store.insertRule(DEMO, app.clock.t);
  app.store.insert({ commentId: "c2", userId: "u2", mediaId: null, accountId: ACCOUNT }, "demo", "queued", app.clock.t);
  const top = topRules(app.store, { period: "7", now: app.clock.t });
  assert.deepEqual(top.map((r) => [r.ruleId, r.rule, r.runs]), [[id, "demo", 2]]);
});

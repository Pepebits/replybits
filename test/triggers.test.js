import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, dayOf } from "../src/store.js";
import { findRule, parseRules } from "../src/rules.js";
import { byTrigger } from "../src/panel/stats.js";
import { ACCOUNT, commentPayload, makeApp, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const PERSON = "6000000000000001";
const OTHER = "6000000000000002";
const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-triggers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// Messaging events as Instagram sends them.
let seq = 0;
const delivery = (...messaging) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging }] });
const dm = (text, { from = PERSON, at } = {}) => ({ sender: { id: from }, recipient: { id: ACCOUNT }, timestamp: at, message: { mid: `in-${++seq}`, text } });
const storyReply = (text, { from = PERSON, at } = {}) => ({ sender: { id: from }, recipient: { id: ACCOUNT }, timestamp: at, message: { mid: `in-${++seq}`, text, reply_to: { story: { id: "st1", url: "https://cdn.example/s" } } } });
const mention = ({ from = PERSON, at } = {}) => ({ sender: { id: from }, recipient: { id: ACCOUNT }, timestamp: at, message: { mid: `in-${++seq}`, attachments: [{ type: "story_mention", payload: { url: "https://cdn.example/m" } }] } });
const echo = (text, { to = PERSON, at } = {}) => ({ sender: { id: ACCOUNT }, recipient: { id: to }, timestamp: at, message: { mid: `echo-${++seq}`, text, is_echo: true } });
// A fetch whose every message gets an id of its own.
const ids = () => {
  let n = 0;
  const f = stubFetch();
  const inner = f;
  const wrapped = async (url, init) => {
    const res = await inner(url, init);
    if (String(url).includes("/messages")) return new Response(JSON.stringify({ recipient_id: JSON.parse(init.body).recipient.id ?? null, message_id: `out-${++n}` }), { status: 200 });
    return res;
  };
  wrapped.calls = f.calls;
  wrapped.messages = f.messages;
  return wrapped;
};
const settle = () => new Promise((r) => setImmediate(r));

const RULES = {
  rules: [
    { name: "precio", trigger: "dm", keywords: ["PRECIO"], dm_text: "Nuestros precios: https://example.test/p" },
    { name: "hola", trigger: "dm", first_only: true, keywords: ["hola"], dm_text: "¡Bienvenida!" },
    { name: "historia", trigger: "story_reply", any_reply: true, dm_text: "Gracias por responder" },
    { name: "mencion", trigger: "story_mention", dm_text: "Gracias por la mención" },
    { name: "demo", keywords: ["DEMO"], dm_text: "Tu demo", public_reply: "Te escribo" },
  ],
};

test("triggers: the rules file takes a trigger, a mention needs no keywords, and a post or public reply only goes with a comment", () => {
  const [dmRule, first, reply, men, comment] = parseRules(RULES);
  assert.deepEqual([dmRule.trigger, first.firstOnly, reply.anyReply, men.keywords, comment.trigger], ["dm", true, true, [], "comment"]);
  const odd = parseRules({ rules: [{ name: "x", trigger: "dm", keywords: ["a"], dm_text: "b", media_id: "M1", public_reply: "c", first_only: true, any_reply: true }] })[0];
  assert.deepEqual([odd.mediaId, odd.publicVariants, odd.anyReply, odd.firstOnly], [null, [], false, true]);
  assert.throws(() => parseRules({ rules: [{ name: "x", trigger: "fax", keywords: ["a"], dm_text: "b" }] }), /trigger/);
  assert.throws(() => parseRules({ rules: [{ name: "x", trigger: "story_reply", dm_text: "b" }] }), /keyword/);
  assert.throws(() => parseRules({ rules: [{ name: "x", trigger: "dm", dm_text: "b" }] }), /keyword/);
  // Matching only looks at rules of the same trigger; a first-message rule wins when it applies.
  const rules = parseRules({ rules: [{ name: "any", trigger: "dm", keywords: ["hola"], dm_text: "a" }, ...RULES.rules] });
  assert.equal(findRule(rules, { text: "hola", trigger: "dm", first: true }).name, "hola");
  assert.equal(findRule(rules, { text: "hola", trigger: "dm", first: false }).name, "any");
  assert.equal(findRule(rules, { text: "DEMO", trigger: "dm" }), null);
  assert.equal(findRule(rules, { text: "precio", trigger: "comment" }), null);
  assert.equal(findRule(rules, { text: "", trigger: "story_mention" }).name, "mencion");
  assert.equal(findRule(rules, { text: "lo que sea", trigger: "story_reply" }).name, "historia");
});

test("triggers: a direct message, a story reply and a mention each send an ordinary message, counted under their trigger", async () => {
  const fetch = ids();
  const app = makeApp({ fetch, rules: RULES });
  app.inbox.ingest(delivery(dm("¿Qué PRECIO tiene?")));
  await settle();
  await app.processor.tick();
  app.inbox.ingest(delivery(storyReply("¡me encanta!", { from: OTHER })));
  app.inbox.ingest(delivery(mention({ from: "6000000000000003" })));
  await settle();
  await app.processor.tick();
  const sent = fetch.messages().map((c) => [c.body.recipient, c.body.message.text]);
  assert.deepEqual(sent, [
    [{ id: PERSON }, "Nuestros precios: https://example.test/p"],
    [{ id: OTHER }, "Gracias por responder"],
    [{ id: "6000000000000003" }, "Gracias por la mención"],
  ]);
  // No public reply for anything but a comment.
  assert.equal(fetch.calls.filter((c) => c.url.includes("/replies")).length, 0);
  // Each run is stored without text (the message is in the inbox, sealed), with its trigger.
  const rows = app.store.search({}, 10).rows;
  assert.deepEqual(rows.map((r) => [r.trigger, r.status, r.text]).sort(), [["dm", "sent", null], ["story_mention", "sent", null], ["story_reply", "sent", null]]);
  // The thread shows the automation's message after the person's.
  const thread = app.store.messagesOf(app.store.contactByUser(ACCOUNT, PERSON).id);
  assert.deepEqual(thread.map((m) => [m.direction, m.source, m.rule]), [["in", null, ""], ["out", "automation", "precio"]]);
  // Figures: the messages came in once (dm_in), never as comments received; the runs count per trigger.
  const today = dayOf(app.clock.t);
  const totals = app.store.statTotals({ from: today, to: today });
  assert.equal(totals.received ?? 0, 0);
  assert.equal(totals.dm_in, 3);
  assert.equal(totals.sent, 3);
  assert.deepEqual(byTrigger(app.store, { period: "7", now: app.clock.t }), { dm_keyword: 1, story_mention: 1, story_reply: 1 });
});

test("triggers: a first-message automation only greets someone who never wrote; an echo or a photo sets off nothing", async () => {
  const fetch = ids();
  const app = makeApp({ fetch, rules: RULES });
  app.inbox.ingest(delivery(dm("hola")));
  await settle();
  await app.processor.tick();
  app.clock.t += 2 * DAY;
  app.inbox.ingest(delivery(dm("hola otra vez")));
  app.inbox.ingest(delivery(echo("PRECIO", { to: OTHER })));
  app.inbox.ingest(delivery({ sender: { id: OTHER }, recipient: { id: ACCOUNT }, message: { mid: "photo-1", attachments: [{ type: "image", payload: { url: "https://x" } }] } }));
  await settle();
  await app.processor.tick();
  assert.deepEqual(fetch.messages().map((c) => c.body.message.text), ["¡Bienvenida!"]);
});

test("triggers: a direct message automation waits while somebody answers that person by hand; the others do not", async () => {
  const fetch = ids();
  const app = makeApp({ fetch, rules: RULES });
  app.inbox.ingest(delivery(dm("hola, una pregunta")));
  await settle();
  await app.processor.tick();
  // The owner answers from the Instagram app (an echo), then the person asks for the price.
  app.inbox.ingest(delivery(echo("Claro, dime")));
  app.clock.t += HOUR;
  app.inbox.ingest(delivery(dm("¿PRECIO?")));
  app.inbox.ingest(delivery(storyReply("y esta historia")));
  await settle();
  await app.processor.tick();
  assert.deepEqual(fetch.messages().map((c) => c.body.message.text), ["¡Bienvenida!", "Gracias por responder"]);
  assert.ok(app.logs().some((l) => l.event === "message_trigger" && l.reason === "manual_conversation" && l.rule === "precio"));
  // A day after the last manual reply, the automation answers again.
  app.clock.t += DAY;
  app.inbox.ingest(delivery(dm("PRECIO por favor")));
  await settle();
  await app.processor.tick();
  assert.equal(fetch.messages().at(-1).body.message.text, "Nuestros precios: https://example.test/p");
  // A reply typed in the panel counts as answering by hand too.
  app.store.addMessage({ accountId: ACCOUNT, userId: OTHER, direction: "out", kind: "text", text: "hola", at: app.clock.t, source: "manual", status: "sent" });
  app.inbox.ingest(delivery(dm("PRECIO", { from: OTHER })));
  await settle();
  assert.equal(app.store.queued(), 0);
});

test("triggers: two automated accounts answering each other stop at the person's daily cap, counted apart", async () => {
  const fetch = ids();
  const app = makeApp({ fetch, rules: RULES, env: { personDailyCap: 3 } });
  for (let i = 0; i < 10; i++) {
    app.inbox.ingest(delivery(dm(`PRECIO ${i}`)));
    await settle();
    await app.processor.tick();
    app.clock.t += 60_000;
  }
  assert.equal(fetch.messages().length, 3);
  const rows = app.store.search({}, 20).rows;
  assert.equal(rows.filter((r) => r.status === "limited").length, 7);
  const today = dayOf(app.clock.t);
  assert.equal(app.store.statTotals({ from: today, to: today }).limited, 7);
  assert.deepEqual(byTrigger(app.store, { period: "7", now: app.clock.t }), { dm_keyword: 10 });
  // The cap is per day: a day later it answers again. Comments count against the same cap.
  app.clock.t += DAY;
  app.processor.ingest(commentPayload({ id: "c-1", text: "DEMO", userId: PERSON }));
  await app.processor.tick();
  assert.equal(fetch.messages().length, 4);
});

test("triggers: the waiting period counts across every run of an automation, and a queued message expires with the 24-hour window", async () => {
  const fetch = ids();
  const rules = { rules: [{ ...RULES.rules[0], cooldown_days: 1 }] };
  const app = makeApp({ fetch, rules });
  app.inbox.ingest(delivery(dm("PRECIO")));
  await settle();
  await app.processor.tick();
  app.clock.t += HOUR;
  app.inbox.ingest(delivery(dm("PRECIO otra vez")));
  await settle();
  assert.equal(app.store.search({ status: "repeat" }, 5).total, 1);
  // A held account: the message waits in the queue and cannot go after the window.
  const held = makeApp({ fetch: ids(), rules });
  held.config.hourlyBudget = 0;
  held.inbox.ingest(delivery(dm("PRECIO")));
  await settle();
  await held.processor.tick();
  assert.equal(held.store.queued(), 1);
  held.clock.t += DAY + 1;
  await held.processor.tick();
  assert.equal(held.store.search({ status: "expired" }, 5).total, 1);
  // A conversation deleted while its answer waited: the answer is not sent.
  const gone = makeApp({ fetch: ids(), rules });
  gone.config.hourlyBudget = 0;
  gone.inbox.ingest(delivery(dm("PRECIO")));
  await settle();
  await gone.processor.tick();
  gone.store.deleteContact(gone.store.contactByUser(ACCOUNT, PERSON).id);
  gone.config.hourlyBudget = 700;
  await gone.processor.tick();
  assert.equal(gone.fetch.messages().length, 0);
  assert.equal(gone.store.search({ status: "failed" }, 5).rows[0].error, "contact deleted");
});

test("triggers: in dry run, and for a made-up person of the simulator, nothing is sent", async (t) => {
  const fetch = ids();
  const app = makeApp({ fetch, rules: RULES, env: { dryRun: true } });
  app.inbox.ingest(delivery(dm("PRECIO")));
  await settle();
  await app.processor.tick();
  assert.equal(fetch.messages().length, 0);
  assert.equal(app.store.search({ status: "dry_run" }, 5).total, 1);

  const p = await panel(t, { fetch: ids() });
  await p.login();
  p.app.store.insertRule(parseRules({ rules: [RULES.rules[0]] })[0], p.app.clock.t);
  assert.equal((await p.post("/panel/simulator/dm", { account: ACCOUNT, text: "¿PRECIO?" })).status, 303);
  await settle();
  await p.app.processor.tick();
  assert.equal(p.app.fetch.messages().length, 0);
  assert.equal(p.app.store.search({ status: "dry_run" }, 5).total, 1);
});

test("triggers: the form picks a trigger, keeps only the fields it uses, and says what is missing", async (t) => {
  const p = await panel(t);
  await p.login();
  const blank = (await p.request("/panel/automations/new?form=full")).text;
  for (const k of ["comment", "dm", "story_reply", "story_mention"]) assert.match(blank, new RegExp(`<input type="radio" name="trigger" value="${k}" aria-describedby="trigger-${k}-hint"`));
  assert.match(blank, /value="comment" aria-describedby="trigger-comment-hint" checked>/);
  assert.match(blank, /<fieldset class="choices post-choice" data-for="comment">/);
  assert.match(blank, /<fieldset class="variants" data-variants data-item="[^"]+" data-for="comment"/);

  // A mention needs no keywords; a post and a public reply sent with it are dropped.
  const made = await p.post("/panel/automations", { name: "gracias", trigger: "story_mention", keywords: "x", media_mode: "these", media_other: "M1", dm_text: "¡Gracias!", public_reply: "hola", enabled: "1" });
  assert.equal(made.location, "/panel/automations?m=rules.created");
  const r = p.app.store.ruleByName("gracias");
  assert.deepEqual([r.trigger, r.keywords, r.media_id, r.public_variants], ["story_mention", [], null, []]);
  // A direct message without keywords, a story reply without keywords and without "any", an unknown trigger.
  const noWords = await p.post("/panel/automations", { name: "dm", trigger: "dm", dm_text: "a" });
  assert.equal(noWords.status, 422);
  assert.match(noWords.text, /id="err-keywords"/);
  const reply = await p.post("/panel/automations", { name: "rep", trigger: "story_reply", dm_text: "a" });
  assert.match(reply.text, /or tick|o marca/);
  assert.equal((await p.post("/panel/automations", { name: "rep", trigger: "story_reply", any_reply: "1", dm_text: "a" })).status, 303);
  const bad = await p.post("/panel/automations", { name: "fax", trigger: "fax", keywords: "a", dm_text: "a" });
  assert.equal(bad.status, 422);
  assert.match(bad.text, /id="err-trigger"/);
  // The edit form comes back with the trigger picked.
  const edit = (await p.request(`/panel/automations/${r.id}`)).text;
  assert.match(edit, /value="story_mention" aria-describedby="trigger-story_mention-hint" checked>/);
  // The list shows the trigger and filters by it; an unknown one is no filter.
  const list = (await p.request("/panel/automations")).text;
  assert.match(list, /<search>\n<form method="get" action="\/panel\/automations" class="filters filters-wide"/);
  assert.match(list, /Una mención en una historia/);
  const only = (await p.request("/panel/automations?trigger=story_reply")).text;
  assert.match(only, />rep</);
  assert.doesNotMatch(only, />gracias</);
  assert.match(only, /role="status">1 automatización cumple estos filtros\./);
  const any = (await p.request("/panel/automations?trigger=%3Cscript%3E")).text;
  assert.match(any, />gracias</);
  assert.doesNotMatch(any, /<script>/);
});

test("triggers: the simulator tries each trigger and explains a manual conversation and the daily cap", async (t) => {
  const p = await panel(t, { fetch: ids() });
  await p.login();
  for (const r of parseRules(RULES)) p.app.store.insertRule(r, p.app.clock.t);
  const sim = (form) => p.post("/panel/simulator", { account: ACCOUNT, user: PERSON, ...form });
  assert.match((await sim({ trigger: "story_mention", text: "" })).text, /Salta la automatización «mencion»/);
  assert.match((await sim({ trigger: "dm", text: "hola", first: "1" })).text, /Salta la automatización «hola»/);
  assert.match((await sim({ trigger: "dm", text: "hola" })).text, /Ninguna automatización/);
  p.app.store.addMessage({ accountId: ACCOUNT, userId: PERSON, direction: "out", kind: "text", text: "a mano", at: p.app.clock.t, source: "manual", status: "sent" });
  assert.match((await sim({ trigger: "dm", text: "PRECIO" })).text, /respondió a mano/);
  for (let i = 0; i < 5; i++) p.app.store.insert({ commentId: `cap-${i}`, userId: OTHER, mediaId: null, accountId: ACCOUNT, trigger: "dm" }, "precio", "sent", p.app.clock.t);
  assert.match((await sim({ trigger: "dm", text: "PRECIO", user: OTHER })).text, /ya recibió hoy 5 mensajes automáticos/);
  // Nothing was stored or sent by trying.
  assert.equal(p.app.store.search({ status: "queued" }, 5).total, 0);
});

test("triggers: the cap is a setting of its own, checked like the others; the summary and the log name each trigger", async (t) => {
  const p = await panel(t, { fetch: ids() });
  await p.login();
  assert.match((await p.request("/panel/settings")).text, /id="personDailyCap" name="personDailyCap" value="5"/);
  assert.equal((await p.post("/panel/settings/behaviour", { hourlyBudget: "700", personDailyCap: "0" })).status, 422);
  assert.equal((await p.post("/panel/settings/behaviour", { hourlyBudget: "700", personDailyCap: "8" })).status, 303);
  assert.equal(p.app.config.personDailyCap, 8);
  assert.ok((await p.request("/panel/settings/history")).text.includes("PERSON_DAILY_CAP"));
  for (const r of parseRules(RULES)) p.app.store.insertRule(r, p.app.clock.t);
  p.app.inbox.ingest(delivery(dm("PRECIO")));
  p.app.inbox.ingest(delivery(mention({ from: OTHER })));
  await settle();
  await p.app.processor.tick();
  const home = (await p.request("/panel")).text;
  assert.match(home, /Mensaje privado con palabra clave/);
  assert.match(home, /Mención en una historia/);
  const log = (await p.request("/panel/log")).text;
  assert.match(log, /Mensaje privado \(el texto está en la bandeja\)/);
});

test("triggers: a database from before keeps every automation as a comment one, and its comments as comments", async (t) => {
  const path = join(tmp(t), "old.sqlite");
  const old = openStore(path);
  old.insertRule({ name: "demo", keywords: ["DEMO"], dmText: "hola" }, 1);
  old.insert({ commentId: "c1", userId: "u1", mediaId: null, accountId: ACCOUNT, text: "DEMO" }, "demo", "sent", 1);
  old.close();
  const raw = new DatabaseSync(path);
  raw.exec("ALTER TABLE rules DROP COLUMN trigger; ALTER TABLE rules DROP COLUMN first_only; ALTER TABLE rules DROP COLUMN any_reply; ALTER TABLE comments DROP COLUMN trigger;");
  raw.close();
  const store = openStore(path);
  const r = store.ruleByName("demo");
  assert.deepEqual([r.trigger, r.first_only, r.any_reply], ["comment", false, false]);
  assert.equal(store.get("c1").trigger, null);
  assert.equal(parseRules(store.rules())[0].trigger, "comment");
  store.close();
});

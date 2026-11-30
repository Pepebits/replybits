import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT, RULES, commentPayload, makeApp } from "./helpers.js";
import { panel } from "./panel-helper.js";

const HOUR = 60 * 60 * 1000;
const PERSON = "6000000000000001";
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const event = ({ from = PERSON, to = ACCOUNT, at, ...body }) => ({ sender: { id: from }, recipient: { id: to }, timestamp: at, ...body });
const delivery = (...events) => ({ object: "instagram", entry: [{ id: ACCOUNT, messaging: events }] });
const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-review2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
// Many turns of the queue, far enough apart for every retry.
const turns = async (app, n = 12) => {
  for (let i = 0; i < n; i++) {
    app.clock.t += HOUR;
    await app.processor.tick();
  }
};

// ---------- 1. a message Meta took is never sent again ----------

test("review 2.1: the echo arriving before Meta's answer does not make a reply go out again", async (t) => {
  let app;
  const sends = [];
  const fetch = async (url, init = {}) => {
    if (String(url).includes("/messages")) {
      sends.push(JSON.parse(init.body));
      // Meta's echo of the very message, delivered while the send waits for its answer.
      app.inbox.ingest(delivery(event({ from: ACCOUNT, to: PERSON, at: app.clock.t, message: { mid: "mid-echo-1", text: JSON.parse(init.body).message.text, is_echo: true } })));
      return json({ recipient_id: PERSON, message_id: "mid-echo-1" });
    }
    return json({});
  };
  const p = await panel(t, { fetch });
  app = p.app;
  await p.login();
  app.inbox.ingest(delivery(event({ at: app.clock.t, message: { mid: "in-1", text: "hola" } })));
  const c = app.store.contactByUser(ACCOUNT, PERSON);
  await p.post(`/panel/inbox/${c.id}/reply`, { text: "¡Hola!" });
  await app.processor.tick();
  await turns(app);
  assert.equal(sends.length, 1);
  const out = app.store.messagesOf(c.id).filter((m) => m.direction === "out");
  assert.deepEqual(out.map((m) => [m.source, m.status, m.mid, m.sent_by]), [["manual", "sent", "mid-echo-1", "admin"]]);
  assert.equal(app.store.sentSince(app.clock.t - 100 * HOUR, ACCOUNT), 1);
  assert.equal(app.store.statTotals({}).dm_out, 1);
});

test("review 2.1: the same for an automated private reply, and a local error after a send never sends it again", async (t) => {
  let app;
  let calls = 0;
  const fetch = async (url) => {
    if (String(url).includes("/messages")) {
      calls++;
      app.inbox.ingest(delivery(event({ from: ACCOUNT, to: PERSON, at: app.clock.t, message: { mid: `auto-${calls}`, text: "Hola. Tu demo", is_echo: true } })));
      return json({ recipient_id: PERSON, message_id: `auto-${calls}` });
    }
    return json({ id: "r" });
  };
  app = makeApp({ fetch, rules: RULES });
  app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  await app.processor.tick();
  await turns(app);
  assert.equal(calls, 1);
  const c = app.store.contactByUser(ACCOUNT, PERSON);
  assert.deepEqual(app.store.messagesOf(c.id).map((m) => [m.source, m.rule]), [["automation", "demo"]]);
  // The database fails right after Meta took the message: written down later, never sent twice.
  const markSent = app.store.markSent;
  let failOnce = true;
  app.store.markSent = (...args) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("disk I/O error");
    }
    return markSent(...args);
  };
  app.processor.ingest(commentPayload({ id: "c2", text: "DEMO", userId: "u2" }));
  await app.processor.tick();
  await turns(app);
  assert.equal(calls, 2);
  assert.equal(app.store.get("c2").status, "sent");
});

// ---------- 2. the link limit never stops a real link ----------

test("review 2.2: junk requests do not make a real link answer anything but its redirect; counting is per visitor and code", async (t) => {
  const app = makeApp({ rules: null, env: { trustProxy: true } });
  app.store.insertRule({ name: "guia", keywords: ["GUIA"], dmText: "https://example.test/guia", trackClicks: true }, app.clock.t);
  app.processor.ingest(commentPayload({ id: "c1", text: "GUIA" }));
  await app.processor.tick();
  const code = app.fetch.messages()[0].body.message.text.match(/\/l\/([A-Za-z0-9_-]{22})/)[1];
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => app.server.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const open = (c, ip) => fetch(`${base}/l/${c}`, { redirect: "manual", headers: { "User-Agent": "Mozilla/5.0 Mobile", "X-Forwarded-For": ip } });
  for (let i = 0; i < 40; i++) assert.equal((await open("AAAAAAAAAAAAAAAAAAAAAA", "203.0.113.9")).status, 404);
  assert.equal((await open(code, "203.0.113.9")).status, 302);
  // Two addresses of one IPv6 /64 are one visitor: their clicks on the code are counted together, up to 5.
  for (let i = 0; i < 4; i++) await open(code, `2001:db8:1:2::${i + 1}`);
  for (let i = 0; i < 4; i++) assert.equal((await open(code, `2001:db8:1:2:ffff::${i + 1}`)).status, 302);
  assert.equal(app.store.statTotals({}).clicks, 1 + 5);
});

// ---------- 3. a link from another site neither reads nor keeps the session ----------

test("review 2.3: a cross-site navigation to a conversation does not mark it read nor refresh the session", async (t) => {
  const p = await panel(t);
  await p.login();
  p.app.inbox.ingest(delivery(event({ at: p.app.clock.t, message: { mid: "in-1", text: "hola" } })));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  const seen = () => p.app.store.sessions(p.app.store.userByName("admin").id)[0].last_seen;
  const before = seen();
  p.app.clock.t += 60_000;
  assert.equal((await p.request(`/panel/inbox/${c.id}`, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 200);
  assert.equal(p.app.store.contact(c.id).unread, 1);
  assert.equal(seen(), before);
  await p.request(`/panel/inbox/${c.id}`, { headers: { "Sec-Fetch-Site": "same-origin" } });
  assert.equal(p.app.store.contact(c.id).unread, 0);
  // And the background check is exempt with or without a trailing slash.
  const now = seen();
  p.app.clock.t += 60_000;
  await p.request("/panel/inbox/state/");
  assert.equal(seen(), now);
});

// ---------- 4. what deletion leaves behind ----------

test("review 2.4: the history names a conversation by its number; deletions reset the log; an account takes its conversations", async (t) => {
  const dbPath = join(tmp(t), "replybits.sqlite");
  const p = await panel(t, { dbPath });
  await p.login();
  p.app.inbox.ingest(delivery(event({ at: p.app.clock.t, message: { mid: "in-1", text: "hola" } })));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  p.app.store.setContactUsername(c.id, "ana_secreta", p.app.clock.t);
  await p.post(`/panel/inbox/${c.id}/reply`, { text: "hola" });
  await p.post(`/panel/inbox/${c.id}/close`);
  await p.post(`/panel/inbox/${c.id}/reopen`);
  await p.post(`/panel/inbox/${c.id}/delete`);
  const events = p.app.store.events().filter((e) => e.kind.startsWith("inbox."));
  assert.deepEqual(events.map((e) => [e.kind, e.args]).reverse(), [
    ["inbox.reply", { n: c.id }],
    ["inbox.closed", { n: c.id }],
    ["inbox.reopened", { n: c.id }],
    ["inbox.deleted", { n: c.id }],
  ]);
  assert.equal(JSON.stringify(events).includes("ana_secreta") || JSON.stringify(events).includes(PERSON), false);
  // The write-ahead log is reset right after a deletion, and after the nightly prune of old messages.
  const wal = `${dbPath}-wal`;
  p.app.inbox.ingest(delivery(event({ from: "6000000000000002", at: p.app.clock.t, message: { mid: "in-9", text: "borrame" } })));
  p.app.store.deleteContact(p.app.store.contactByUser(ACCOUNT, "6000000000000002").id);
  assert.equal(existsSync(wal) ? statSync(wal).size : 0, 0);
  p.app.inbox.ingest(delivery(event({ from: "6000000000000003", at: p.app.clock.t - 3 * 24 * HOUR, message: { mid: "in-8", text: "vieja" } })));
  p.app.store.prune({ now: p.app.clock.t, days: 30, conversationDays: 1 });
  assert.equal(existsSync(wal) ? statSync(wal).size : 0, 0);
  // Removing the account removes its conversations, and the question says so.
  p.app.inbox.ingest(delivery(event({ at: p.app.clock.t, message: { mid: "in-2", text: "otra" } })));
  assert.ok((await p.request(`/panel/accounts/${ACCOUNT}/delete`)).text.includes("todas sus conversaciones de la bandeja"));
  await p.post(`/panel/accounts/${ACCOUNT}/delete`);
  assert.equal(p.app.store.contactCount(), 0);
  assert.equal(p.app.store.contactByUser(ACCOUNT, PERSON), null);
});

// ---------- 5. names that are also object properties ----------

test("review 2.5: a type or a path named like an object property is just unknown", async (t) => {
  const p = await panel(t);
  await p.login();
  const kinds = ["constructor", "__proto__", "toString", "hasOwnProperty"];
  assert.doesNotThrow(() => p.app.inbox.ingest(delivery(...kinds.map((type, i) => event({ at: p.app.clock.t, message: { mid: `k${i}`, attachments: [{ type, payload: {} }] } })))));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  assert.deepEqual(p.app.store.messagesOf(c.id).map((m) => m.kind), ["other", "other", "other", "other"]);
  const page = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.equal(page.includes("function"), false);
  assert.equal((await p.request(`/panel/settings/users/${p.app.store.userByName("admin").id}/constructor`)).status, 404);
});

// ---------- 6. the small ones ----------

test("review 2.6: a future time does not stretch the window; a postback without an id is stored once; the simulator is in the history", async (t) => {
  const p = await panel(t);
  await p.login();
  const now = p.app.clock.t;
  p.app.inbox.ingest(delivery(event({ at: now + 5 * HOUR, message: { mid: "future", text: "hola" } })));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  assert.equal(p.app.store.contact(c.id).last_in_at, now);
  const tap = event({ at: now, postback: { title: "Quiero info", payload: "INFO" } });
  p.app.inbox.ingest(delivery(tap));
  p.app.inbox.ingest(delivery(tap));
  assert.equal(p.app.store.messagesOf(c.id).filter((m) => m.kind === "postback").length, 1);
  const sim = await p.post("/panel/simulator/dm", { account: ACCOUNT, text: "prueba" });
  const id = Number(sim.location.match(/inbox\/(\d+)/)[1]);
  assert.ok(p.app.store.events().some((e) => e.kind === "inbox.simulated" && e.args.n === id && e.username === "admin"));
});

test("review 2.6: counted links are measured in bytes, as Instagram does", async () => {
  const app = makeApp({ rules: null });
  // 983 bytes in 503 characters; with the installation's link it would be 1007 bytes in 527 characters.
  const text = `${"ñ".repeat(480)} https://example.test/a`;
  app.store.insertRule({ name: "larga", keywords: ["LARGA"], dmText: text, trackClicks: true }, app.clock.t);
  app.processor.ingest(commentPayload({ id: "c1", text: "LARGA" }));
  await app.processor.tick();
  assert.equal(app.fetch.messages()[0].body.message.text, text);
});

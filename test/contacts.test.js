import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNT } from "./helpers.js";
import { panel } from "./panel-helper.js";
import { MAX_CONTACT_TAGS, MAX_TAGS, cleanTag } from "../src/store.js";
import { csvCell, toCsv } from "../src/panel/index.js";
import { parseRules } from "../src/rules.js";

const DAY = 24 * 60 * 60 * 1000;
let seq = 0;
// A person who wrote to the account; `out` automated messages from `ruleId`.
function person(store, at, { username = null, userId = `61000000000${String(++seq).padStart(5, "0")}`, ruleId = 0, rule = "", text = "hola" } = {}) {
  store.addMessage({ accountId: ACCOUNT, userId, username, mid: `m-${seq}-${at}`, direction: "in", kind: "text", text, at });
  if (ruleId) store.addMessage({ accountId: ACCOUNT, userId, direction: "out", kind: "text", text: "respuesta", at: at + 1000, source: "automation", ruleId, rule, status: "sent" });
  return store.contactByUser(ACCOUNT, userId);
}
const ruleOf = (p, name) => p.app.store.insertRule(parseRules({ rules: [{ name, trigger: "dm", keywords: ["X"], dm_text: "hola" }] }, { keepDisabled: true })[0], p.app.clock.t);

async function editorOf(p) {
  p.addUser("editora", "editor", "ed-password-123");
  const ed = p.as("editora");
  await ed.login("ed-password-123", {}, { twoStep: false });
  return ed;
}

test("contacts: the list searches by username, filters by tag and by automation, and pages by 25", async (t) => {
  const p = await panel(t);
  await p.login();
  const s = p.app.store;
  const id = ruleOf(p, "precios");
  const now = p.app.clock.t;
  for (let i = 0; i < 30; i++) person(s, now - i * 60_000, { username: `persona${i}` });
  const ana = person(s, now + 1000, { username: "ana.garcia", ruleId: id, rule: "precios" });
  assert.equal(s.addContactTag(ana.id, "cliente", now).ok, true);

  const first = (await p.request("/panel/contacts")).text;
  assert.match(first, /<title>Contactos · ReplyBits<\/title>/);
  assert.match(first, /aria-current="page"><svg[^>]*>.*?<\/svg><span class="side-label">Contactos/);
  assert.match(first, /31 contactos/);
  assert.equal([...first.matchAll(/<th scope="row" role="rowheader"><a href="\/panel\/contacts\/\d+">/g)].length, 25);
  assert.match(first, /1–25 de 31/);
  // The newest first: ana, with her automation and her tag.
  assert.match(first, /<a href="\/panel\/contacts\/\d+">@ana\.garcia<\/a>[\s\S]*?<a href="\/panel\/automations\/\d+">precios<\/a>[\s\S]*?<span class="chip">cliente<\/span>/);
  assert.equal([...(await p.request("/panel/contacts?page=2")).text.matchAll(/rowheader"><a href="\/panel\/contacts/g)].length, 6);
  // Search: part of the username, with or without @; % is not a wildcard.
  assert.match((await p.request("/panel/contacts?q=%40ana")).text, /1 contacto</);
  assert.match((await p.request("/panel/contacts?q=%25")).text, /Ningún contacto cumple estos filtros/);
  // By tag and by automation.
  const tag = s.tagByName("cliente");
  const byTag = (await p.request(`/panel/contacts?tag=${tag.id}`)).text;
  assert.match(byTag, /1 contacto</);
  assert.match(byTag, new RegExp(`<option value="${tag.id}" selected>cliente</option>`));
  assert.match((await p.request(`/panel/contacts?rule=${id}`)).text, /1 contacto<[\s\S]*@ana\.garcia/);
  // A tag or automation that does not exist is no filter.
  assert.match((await p.request("/panel/contacts?tag=999&rule=abc")).text, /31 contactos/);
  // The page says what is kept and for how long.
  assert.match(first, /Sus mensajes se guardan 30 días, y el contacto se borra cuando no le queda ninguno/);
});

test("contacts: tags from the contact page and the conversation, with their limits and their chips", async (t) => {
  const p = await panel(t);
  await p.login();
  const s = p.app.store;
  const c = person(s, p.app.clock.t, { username: "bea" });
  // From the contact page.
  let res = await p.post(`/panel/contacts/${c.id}/tags`, { tag: "  pidió   precios ", back: `/panel/contacts/${c.id}` });
  assert.equal(res.location, `/panel/contacts/${c.id}?m=contacts.tagged`);
  assert.deepEqual(s.tagsOf([c.id]).get(c.id).map((x) => x.name), ["pidió precios"]);
  // The same name, in other case, is the same tag and is not added twice.
  await p.post(`/panel/contacts/${c.id}/tags`, { tag: "PIDIÓ PRECIOS" });
  assert.equal(s.tagCount(), 1);
  assert.equal(s.tagsOf([c.id]).get(c.id).length, 1);
  // From the conversation: chips with a button to take each off, and a field to add one.
  const thread = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.match(thread, /<li class="tag-chip"><svg[^>]*>.*?<\/svg><span class="tag-name">pidió precios<\/span><form method="post" action="\/panel\/contacts\/\d+\/tags\/\d+\/remove">/);
  assert.match(thread, /<span class="sr-only">Quitar la etiqueta pidió precios<\/span>/);
  assert.match(thread, /<input type="hidden" name="back" value="\/panel\/inbox\/\d+">/);
  assert.match(thread, /<p class="panel-more"><a href="\/panel\/contacts\/\d+">Ver ficha completa<\/a>/);
  const tag = s.tagByName("pidió precios");
  res = await p.post(`/panel/contacts/${c.id}/tags/${tag.id}/remove`, { back: `/panel/inbox/${c.id}` });
  assert.equal(res.location, `/panel/inbox/${c.id}?m=contacts.untagged`);
  assert.equal(s.tagsOf([c.id]).get(c.id).length, 0);
  // A way back to another site is not followed.
  assert.equal((await p.post(`/panel/contacts/${c.id}/tags`, { tag: "x", back: "https://evil.test/" })).location, `/panel/contacts/${c.id}?m=contacts.tagged`);
  // Bad names.
  assert.equal(cleanTag(""), null);
  assert.equal(cleanTag("a".repeat(33)), null);
  assert.equal(cleanTag("a\u0007b"), null);
  assert.equal((await p.post(`/panel/contacts/${c.id}/tags`, { tag: "   " })).location, `/panel/contacts/${c.id}?e=tags.bad_name`);
  assert.match((await p.request(`/panel/contacts/${c.id}?e=tags.bad_name`)).text, /role="alert">Escribe una etiqueta de 1 a 32 caracteres/);
  // At most MAX_CONTACT_TAGS on a contact.
  for (let i = s.tagsOf([c.id]).get(c.id).length; i < MAX_CONTACT_TAGS; i++) assert.equal(s.addContactTag(c.id, `t${i}`, 1).ok, true);
  assert.equal((await p.post(`/panel/contacts/${c.id}/tags`, { tag: "una más" })).location, `/panel/contacts/${c.id}?e=tags.contact_full`);
  // The add field goes when the contact is full.
  assert.doesNotMatch((await p.request(`/panel/contacts/${c.id}`)).text, /name="tag" list=/);
  // At most MAX_TAGS in the installation; an existing one can still be used.
  const d = person(s, p.app.clock.t, { username: "dani" });
  for (let i = s.tagCount(); i < MAX_TAGS; i++) s.addContactTag(person(s, 1, {}).id, `relleno${i}`, 1);
  assert.equal(s.tagCount(), MAX_TAGS);
  assert.equal((await p.post(`/panel/contacts/${d.id}/tags`, { tag: "nueva" })).location, `/panel/contacts/${d.id}?e=tags.installation_full`);
  assert.equal((await p.post(`/panel/contacts/${d.id}/tags`, { tag: "t1" })).location, `/panel/contacts/${d.id}?m=contacts.tagged`);
});

test("contacts: hostile usernames and tags are escaped everywhere", async (t) => {
  const p = await panel(t);
  await p.login();
  const s = p.app.store;
  const c = person(s, p.app.clock.t, { username: "x<img src=x onerror=alert(1)>" });
  s.addContactTag(c.id, '<script>alert("t")</script>', 1);
  for (const path of ["/panel/contacts", `/panel/contacts/${c.id}`, `/panel/inbox/${c.id}`]) {
    const page = (await p.request(path)).text;
    assert.doesNotMatch(page, /<script>alert|<img src=x/, path);
    assert.match(page, /&lt;script&gt;alert\(&quot;t&quot;\)&lt;\/script&gt;/, path);
  }
});

test("contacts: an editor reads and tags; only an administrator deletes a person or a tag, or downloads the list", async (t) => {
  const p = await panel(t);
  await p.login();
  const s = p.app.store;
  const c = person(s, p.app.clock.t, { username: "carla" });
  s.addContactTag(c.id, "vip", 1);
  const tag = s.tagByName("vip");
  const ed = await editorOf(p);
  const list = (await ed.request("/panel/contacts")).text;
  assert.equal(list.includes("Exportar en CSV"), false);
  assert.equal(list.includes(`/panel/contacts/tags/${tag.id}/delete`), false);
  assert.equal((await ed.request(`/panel/contacts/${c.id}`)).text.includes(`/panel/contacts/${c.id}/delete`), false);
  assert.equal((await ed.post(`/panel/contacts/${c.id}/tags`, { tag: "nueva" })).status, 303);
  for (const path of [`/panel/contacts/${c.id}/delete`, `/panel/contacts/tags/${tag.id}/delete`, "/panel/contacts/export"]) {
    assert.equal((await ed.request(path)).status, 403, path);
    assert.equal((await ed.post(path)).status, 403, path);
  }
  assert.ok(s.contact(c.id) && s.tag(tag.id));
  // Without the token nothing happens.
  assert.equal((await p.request(`/panel/contacts/${c.id}/delete`, { method: "POST", form: { csrf: "nope" } })).status, 403);
  assert.ok(s.contact(c.id));
  // The administrator is asked first, then it goes, with its tags and messages, and the history says so.
  const asked = (await p.request(`/panel/contacts/${c.id}/delete`)).text;
  assert.match(asked, /¿Borrar a @carla\?/);
  assert.equal((await p.post(`/panel/contacts/tags/${tag.id}/delete`)).location, "/panel/contacts?m=tags.deleted");
  assert.equal(s.tag(tag.id), null);
  assert.equal((await p.post(`/panel/contacts/${c.id}/delete`)).location, "/panel/contacts?m=contacts.deleted");
  assert.equal(s.contact(c.id), null);
  assert.deepEqual(s.messagesOf(c.id), []);
  assert.equal(s.tagsOf([c.id]).get(c.id).length, 0);
  const history = (await p.request("/panel/settings/history")).text;
  assert.match(history, /Etiqueta borrada: vip/);
  assert.match(history, /Contacto n\.º \d+ borrado/);
});

test("contacts: the CSV download asks first, carries usernames and tags but never text, defuses formulas, and is written to the history", async (t) => {
  const p = await panel(t);
  await p.login();
  const s = p.app.store;
  const id = ruleOf(p, "=HYPERLINK(\"http://evil\")");
  const a = person(s, p.app.clock.t, { username: "=cmd|' /C calc'!A0", ruleId: id, rule: "=HYPERLINK(\"http://evil\")", text: "texto secreto de la persona" });
  const b = person(s, p.app.clock.t - 1000, { username: "berta" });
  s.addContactTag(a.id, "@SUM(1+1)", 1);
  s.addContactTag(b.id, "+cliente", 1);
  // The list offers it in a dialog, with a page standing in for it.
  const list = (await p.request("/panel/contacts")).text;
  assert.match(list, /<dialog id="export-contacts" class="ask ask-plain"/);
  assert.match(list, /<a class="btn" href="\/panel\/contacts\/export" data-ask>/);
  const asked = (await p.request(`/panel/contacts/export?tag=${s.tagByName("+cliente").id}`)).text;
  assert.match(asked, /Nunca el texto de los mensajes/);
  assert.match(asked, new RegExp(`<input type="hidden" name="tag" value="${s.tagByName("+cliente").id}">`));
  assert.match(asked, /1 contacto\./);
  // Everything.
  const res = await p.post("/panel/contacts/export");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/csv; charset=utf-8/);
  assert.match(res.headers.get("content-disposition"), /^attachment; filename="replybits-contacts-\d{4}-\d{2}-\d{2}\.csv"$/);
  assert.ok(res.headers.get("content-security-policy"));
  const rows = res.text.replace(/^﻿/, "").trim().split("\r\n");
  assert.equal(rows.length, 3);
  assert.equal(rows[0], '"n.º","usuario","cuenta","primer contacto (UTC)","último mensaje (UTC)","mensajes recibidos","mensajes enviados","automatizaciones","etiquetas"');
  assert.ok(rows[1].startsWith(`"${a.id}","'=cmd|' /C calc'!A0",`));
  assert.ok(rows[1].includes(`"'=HYPERLINK(""http://evil"")"`));
  assert.ok(rows[1].endsWith(`"'@SUM(1+1)"`));
  assert.ok(rows[2].endsWith(`"'+cliente"`));
  assert.equal(res.text.includes("texto secreto"), false);
  // Filtered: only what the filters show.
  const one = await p.post("/panel/contacts/export", { q: "berta" });
  assert.equal(one.text.trim().split("\r\n").length, 2);
  const history = (await p.request("/panel/settings/history")).text;
  assert.match(history, /Contactos descargados en CSV: 2/);
  assert.match(history, /Contactos descargados en CSV: 1/);
  // The cell rule on its own.
  assert.deepEqual(["=1", "+1", "-1", "@a", "\tx", "\rx", "a=b", 'say "hi"'].map(csvCell), [`"'=1"`, `"'+1"`, `"'-1"`, `"'@a"`, `"'\tx"`, `"'\rx"`, '"a=b"', '"say ""hi"""']);
  assert.equal(toCsv([["a"]]), '﻿"a"\r\n');
});

test("contacts: a contact with no messages left goes with its tags; tagged ones may stay longer, never past the ceiling", async (t) => {
  const p = await panel(t);
  await p.login();
  const s = p.app.store;
  const now = p.app.clock.t;
  const old = person(s, now - 40 * DAY, { username: "vieja" });
  const tagged = person(s, now - 40 * DAY, { username: "etiquetada" });
  const fresh = person(s, now - DAY, { username: "nueva" });
  s.addContactTag(tagged.id, "cliente", now);
  // Without the setting, both old ones go (conversations are kept 30 days), and the tag's link with them.
  s.prune({ now, days: 30, conversationDays: 30, taggedDays: 0 });
  assert.equal(s.contact(old.id), null);
  assert.equal(s.contact(tagged.id), null);
  assert.ok(s.contact(fresh.id));
  assert.equal(s.tags()[0].contacts, 0);

  // With 60 days for tagged contacts, a tagged one stays without messages; an untagged one does not.
  const p2 = await panel(t);
  await p2.login();
  const s2 = p2.app.store;
  const a = person(s2, now - 40 * DAY, { username: "a" });
  const b = person(s2, now - 40 * DAY, { username: "b" });
  const gone = person(s2, now - 800 * DAY, { username: "c" });
  s2.addContactTag(b.id, "cliente", now);
  s2.addContactTag(gone.id, "cliente", now);
  // Saved from Ajustes, Registro.
  const saved = await p2.post("/panel/settings/behaviour", { retentionDays: "30", conversationDays: "30", linkDays: "90", taggedContactDays: "60" });
  assert.match(saved.location, /^\/panel\/settings\/log\?m=settings\.saved#retention$/);
  assert.equal(p2.app.config.taggedContactDays, 60);
  assert.equal((await p2.post("/panel/settings/behaviour", { taggedContactDays: "731" })).status, 422);
  p2.app.prune();
  assert.equal(s2.contact(a.id), null);
  assert.ok(s2.contact(b.id));
  assert.deepEqual(s2.messagesOf(b.id), []);
  assert.equal(s2.contact(gone.id), null);
  assert.match((await p2.request("/panel/contacts")).text, /Un contacto con etiquetas se guarda hasta 60 días después de su último mensaje/);
  // A ceiling the store keeps whatever it is asked.
  const c = person(s2, now - 740 * DAY, { username: "d" });
  s2.addContactTag(c.id, "cliente", now);
  s2.prune({ now, days: 30, conversationDays: 30, taggedDays: 5000 });
  assert.equal(s2.contact(c.id), null);
});

test("contacts: deleting a person leaves nothing that names them: comments, links, people counted, notifications, the queue", async (t) => {
  const { makeApp, commentPayload, stubFetch, ACCOUNT: A } = await import("./helpers.js");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { DatabaseSync } = await import("node:sqlite");
  const dir = mkdtempSync(join(tmpdir(), "rb-forget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "replybits.sqlite");
  const who = "6000000000000077";
  // Meta answers with the person's id, as it does in production (the comment's sender is the message's).
  const fetch = stubFetch([new Response(JSON.stringify({ recipient_id: who, message_id: "mid-1" }), { status: 200, headers: { "Content-Type": "application/json" } })]);
  const app = makeApp({ dbPath, fetch, rules: { rules: [{ name: "demo", keywords: ["DEMO"], media_id: "all", dm_text: "Hola https://example.test/demo", track_clicks: true }] }, env: { notifyWebhookUrl: "https://hooks.example.test/in", notifyWebhookSecret: "a-shared-secret-0123456789" } });
  app.processor.ingest(commentPayload({ id: "c-1", text: "DEMO quiero", userId: who, username: "borrame" }));
  await app.processor.tick();
  app.config.hourlyBudget = 1;
  app.processor.ingest(commentPayload({ id: "c-2", text: "DEMO otra vez", userId: who, username: "borrame" }));
  app.inbox.ingest({ object: "instagram", entry: [{ id: A, time: 1, messaging: [{ sender: { id: who }, recipient: { id: A }, timestamp: app.clock.t, message: { mid: "m-1", text: "hola soy borrame" } }] }] });
  const c = app.store.contactByUser(A, who);
  assert.ok(app.store.pendingNotifications() > 0);
  assert.ok(app.store.deleteContact(c.id));
  const rows = app.store.search({ since: 0 }, 50).rows;
  assert.deepEqual(rows.map((r) => [r.comment_id, r.status, r.username, r.text]).sort(), [["c-1", "sent", null, null], ["c-2", "failed", null, null]]);
  assert.ok(rows.every((r) => r.user_id.startsWith("deleted:")));
  assert.equal(app.store.pendingNotifications(), 0);
  // The same comment delivered again is still known, and never answered twice.
  app.processor.ingest(commentPayload({ id: "c-1", text: "DEMO", userId: who }));
  app.store.close();
  // No table of the file has their id, their name or what they wrote; their people rows are gone with their hash.
  const db = new DatabaseSync(dbPath, { readOnly: true });
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) {
      const text = JSON.stringify(row);
      for (const needle of [who, "borrame", "quiero"]) assert.equal(text.includes(needle), false, `${name}: ${text}`);
    }
  }
  db.close();
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT } from "./helpers.js";
import { panel } from "./panel-helper.js";
import { DatabaseSync } from "node:sqlite";
import { QUICK_MAX } from "../src/store.js";

const PERSON = "6000000000000001";
const delivery = (...messaging) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging }] });
const dm = (app, mid, text) => app.inbox.ingest(delivery({ sender: { id: PERSON }, recipient: { id: ACCOUNT }, timestamp: app.clock.t, message: { mid, text } }));
const contact = (p) => {
  dm(p.app, "in-1", "hola");
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  p.app.store.setContactUsername(c.id, "ana", p.app.clock.t);
  return c;
};
const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-notes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// ---------- quick replies ----------

test("quick replies: added, changed and deleted (asked first) from their page under the inbox, and shown in the composer", async (t) => {
  const p = await panel(t);
  await p.login();
  const c = contact(p);
  let page = (await p.request("/panel/inbox/replies")).text;
  assert.match(page, /<title>Respuestas rápidas · ReplyBits<\/title>/);
  assert.match(page, /<body class="soft">/);
  assert.match(page, /Todavía no hay respuestas rápidas\./);
  // Added: title and text, trimmed; the text keeps its line breaks.
  let res = await p.post("/panel/inbox/replies", { title: "  Precios  ", text: " 24 € el kilo.\r\nMolido gratis. " });
  assert.equal(res.location, "/panel/inbox/replies?m=quick.added");
  const [r] = p.app.store.quickReplies();
  assert.deepEqual({ title: r.title, text: r.text }, { title: "Precios", text: "24 € el kilo.\nMolido gratis." });
  page = (await p.request("/panel/inbox/replies?m=quick.added")).text;
  assert.match(page, /role="status">Respuesta rápida añadida\.<\/p>/);
  assert.match(page, new RegExp(`<form method="post" action="/panel/inbox/replies/${r.id}" class="form" aria-label="Respuesta rápida «Precios»">`));
  // In the composer: a link that opens the conversation with its text in the box (without the script), its text there
  // for the script, and the way to edit them.
  const thread = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.match(thread, new RegExp(`<a class="chip-btn" href="/panel/inbox/${c.id}\\?quick=${r.id}#reply-text" data-text="24 € el kilo.\nMolido gratis.">Precios</a>`));
  assert.match(thread, /<ul class="quick-list" aria-labelledby="quick-label">/);
  assert.match(thread, /<a class="btn btn-soft btn-icon quick-edit" href="\/panel\/inbox\/replies">/);
  const picked = (await p.request(`/panel/inbox/${c.id}?quick=${r.id}`)).text;
  assert.match(picked, /<textarea id="reply-text"[^>]* autofocus>24 € el kilo\.\nMolido gratis\.<\/textarea>/);
  // Nothing was sent by picking it.
  assert.equal(p.app.store.messagesOf(c.id, 10).filter((m) => m.direction === "out").length, 0);
  // Changed.
  res = await p.post(`/panel/inbox/replies/${r.id}`, { title: "Precio", text: "25 €" });
  assert.equal(res.location, `/panel/inbox/replies?m=quick.saved#quick-${r.id}`);
  assert.deepEqual(p.app.store.quickReply(r.id).text, "25 €");
  // Deleting asks first: a page of its own without the script, and a dialog with it.
  page = (await p.request("/panel/inbox/replies")).text;
  assert.match(page, new RegExp(`<a class="btn btn-danger btn-icon" href="/panel/inbox/replies/${r.id}/delete" data-ask>`));
  assert.match(page, new RegExp(`<dialog id="del-quick-${r.id}"`));
  assert.match((await p.request(`/panel/inbox/replies/${r.id}/delete`)).text, /¿Borrar la respuesta rápida «Precio»\?/);
  assert.ok(p.app.store.quickReply(r.id));
  res = await p.post(`/panel/inbox/replies/${r.id}/delete`);
  assert.equal(res.location, "/panel/inbox/replies?m=quick.deleted");
  assert.equal(p.app.store.quickReply(r.id), null);
  // The history names them, never their text.
  const kinds = p.app.store.events().map((e) => e.kind);
  for (const k of ["quick.added", "quick.changed", "quick.deleted"]) assert.ok(kinds.includes(k), k);
  assert.equal(JSON.stringify(p.app.store.events()).includes("25 €"), false);
  // A reply that is not there.
  assert.equal((await p.post("/panel/inbox/replies/999")).status, 404);
});

test("quick replies: a title and a text are needed, within their limits, and there are never more than 20", async (t) => {
  const p = await panel(t);
  await p.login();
  let res = await p.post("/panel/inbox/replies", { title: "", text: "algo" });
  assert.equal(res.status, 422);
  assert.match(res.text, /Escribe un título\./);
  assert.match(res.text, /aria-invalid="true"/);
  res = await p.post("/panel/inbox/replies", { title: "x".repeat(41), text: "algo" });
  assert.equal(res.status, 422);
  assert.match(res.text, /El título pasa de 40 caracteres\./);
  res = await p.post("/panel/inbox/replies", { title: "Largo", text: "€".repeat(334) }); // 1002 bytes
  assert.equal(res.status, 422);
  assert.match(res.text, /El mensaje pasa de 1000 bytes\./);
  // What was typed comes back, to be fixed.
  assert.match(res.text, /value="Largo"/);
  res = await p.post("/panel/inbox/replies", { title: "Justo", text: "€".repeat(333) }); // 999 bytes
  assert.equal(res.status, 303);
  // Changing one is checked the same way.
  const id = p.app.store.quickReplies()[0].id;
  res = await p.post(`/panel/inbox/replies/${id}`, { title: "Justo", text: "   " });
  assert.equal(res.status, 422);
  assert.match(res.text, /Escribe el texto\./);
  assert.equal(p.app.store.quickReply(id).text, "€".repeat(333));
  for (let i = 1; i < QUICK_MAX; i++) assert.equal((await p.post("/panel/inbox/replies", { title: `R${i}`, text: `texto ${i}` })).status, 303);
  assert.equal(p.app.store.quickReplyCount(), QUICK_MAX);
  res = await p.post("/panel/inbox/replies", { title: "Una más", text: "no cabe" });
  assert.equal(res.status, 422);
  assert.match(res.text, /Ya hay 20 respuestas rápidas: borra una para añadir otra\./);
  assert.equal(p.app.store.quickReplyCount(), QUICK_MAX);
  // Full: the page offers no form to add another.
  assert.doesNotMatch((await p.request("/panel/inbox/replies")).text, /action="\/panel\/inbox\/replies" class="form"/);
});

test("quick replies: editors manage them too; a wrong token changes nothing; names and texts are escaped", async (t) => {
  const p = await panel(t);
  await p.login();
  const c = contact(p);
  p.addUser("eva", "editor", "eva-password-123");
  const ed = p.as("eva");
  await ed.login("eva-password-123", {}, { twoStep: false });
  assert.equal((await ed.request("/panel/inbox/replies")).status, 200);
  assert.equal((await ed.post("/panel/inbox/replies", { title: `<b>"x"</b>`, text: `<script>alert(1)</script> & 'y'` })).status, 303);
  const r = p.app.store.quickReplies()[0];
  assert.equal((await ed.post(`/panel/inbox/replies/${r.id}`, { title: `<b>"x"</b>`, text: "<img src=x onerror=alert(1)>" })).status, 303);
  const page = (await ed.request("/panel/inbox/replies")).text;
  assert.ok(page.includes('value="&lt;b&gt;&quot;x&quot;&lt;/b&gt;"'));
  assert.ok(page.includes("&lt;img src=x onerror=alert(1)&gt;</textarea>"));
  assert.equal(page.includes("<img src=x"), false);
  const thread = (await ed.request(`/panel/inbox/${c.id}`)).text;
  assert.ok(thread.includes('data-text="&lt;img src=x onerror=alert(1)&gt;">&lt;b&gt;&quot;x&quot;&lt;/b&gt;</a>'));
  assert.equal(thread.includes("<b>\"x\"</b>"), false);
  // A form from another site (no token, a wrong one) changes nothing.
  const before = JSON.stringify(p.app.store.quickReplies());
  for (const [path, form] of [["/panel/inbox/replies", { title: "a", text: "b" }], [`/panel/inbox/replies/${r.id}`, { title: "a", text: "b" }], [`/panel/inbox/replies/${r.id}/delete`, {}]]) {
    assert.equal((await ed.request(path, { method: "POST", form: { csrf: "wrong", ...form } })).status, 403, path);
    assert.equal((await ed.request(path, { method: "POST", form })).status, 403, path);
  }
  assert.equal(JSON.stringify(p.app.store.quickReplies()), before);
  // Editors may delete one, after the same question.
  assert.equal((await ed.request(`/panel/inbox/replies/${r.id}/delete`)).status, 200);
  assert.equal((await ed.post(`/panel/inbox/replies/${r.id}/delete`)).status, 303);
  assert.equal(p.app.store.quickReplyCount(), 0);
  // Signed out: nothing.
  ed.dropCookie();
  assert.equal((await ed.request("/panel/inbox/replies")).status, 303);
});

// ---------- internal notes ----------

test("notes: written from the contact's panel, sealed in the database file, never in the history", async (t) => {
  const dir = tmp(t);
  const path = join(dir, "replybits.sqlite");
  const p = await panel(t, { dbPath: path });
  await p.login();
  const c = contact(p);
  const SECRET_NOTE = "Prefiere molienda italiana. Llamar al 600123456 antes.";
  let page = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.match(page, /<aside id="contact-panel" class="contact-panel" popover aria-labelledby="h-panel">/);
  assert.match(page, new RegExp(`<form method="post" action="/panel/contacts/${c.id}/note" class="panel-note">`));
  assert.match(page, /<textarea id="note-text" name="note" rows="4" maxlength="2000" data-count="note-count" aria-describedby="note-hint"><\/textarea>/);
  const res = await p.post(`/panel/contacts/${c.id}/note`, { note: `  ${SECRET_NOTE}\r\n `, back: `/panel/inbox/${c.id}` });
  assert.equal(res.location, `/panel/inbox/${c.id}?m=contacts.noted`);
  assert.equal(p.app.store.noteOf(c.id).text, SECRET_NOTE);
  assert.equal(p.app.store.noteOf(c.id).by, "admin");
  page = (await p.request(res.location)).text;
  assert.match(page, /role="status">Nota guardada\.<\/p>/);
  assert.ok(page.includes(`>${SECRET_NOTE}</textarea>`));
  assert.match(page, /Editada por admin el <time/);
  // Shown in the panel only: not on the contact's page, not in the list.
  assert.equal((await p.request(`/panel/contacts/${c.id}`)).text.includes("molienda"), false);
  assert.equal((await p.request("/panel/inbox")).text.includes("molienda"), false);
  // The history says a note changed, and on whom, never what it says.
  const e = p.app.store.events().find((x) => x.kind === "contacts.note");
  assert.deepEqual(e.args, { n: c.id });
  assert.equal(JSON.stringify(p.app.store.events()).includes("molienda"), false);
  assert.match((await p.request("/panel/settings/history")).text, new RegExp(`Nota interna editada \\(contacto n\\.º ${c.id}\\)`));
  // At rest it is sealed: not in the database file nor in its write-ahead log.
  p.app.store.close();
  for (const f of [path, `${path}-wal`]) if (existsSync(f)) assert.equal(readFileSync(f).includes(Buffer.from("molienda")), false, f);
  // The column holds something, only not the words.
  const raw = new DatabaseSync(path);
  const row = raw.prepare("SELECT note, note_by FROM contacts WHERE id = ?").get(c.id);
  raw.close();
  assert.ok(row.note && row.note.length > 20 && !row.note.includes("molienda"));
  assert.equal(row.note_by, "admin");
});

test("notes: up to 2000 characters, emptied to clear, escaped, editors too, a wrong token changes nothing, and gone with the contact", async (t) => {
  const p = await panel(t);
  await p.login();
  const c = contact(p);
  // Too long: refused, the stored one stays.
  await p.post(`/panel/contacts/${c.id}/note`, { note: "primera", back: `/panel/inbox/${c.id}` });
  let res = await p.post(`/panel/contacts/${c.id}/note`, { note: "n".repeat(2001), back: `/panel/inbox/${c.id}` });
  assert.equal(res.location, `/panel/inbox/${c.id}?e=contacts.note_long`);
  assert.match((await p.request(res.location)).text, /role="alert">La nota pasa de 2000 caracteres\.<\/p>/);
  assert.equal(p.app.store.noteOf(c.id).text, "primera");
  // 2000 characters (emojis count as one each) fit.
  assert.equal((await p.post(`/panel/contacts/${c.id}/note`, { note: "🙌".repeat(2000) })).status, 303);
  assert.equal([...p.app.store.noteOf(c.id).text].length, 2000);
  // Escaped where it shows.
  await p.post(`/panel/contacts/${c.id}/note`, { note: `</textarea><script>alert("x")</script>` });
  const page = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.ok(page.includes("&lt;/textarea&gt;&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</textarea>"));
  // Editors write them too.
  p.addUser("eva", "editor", "eva-password-123");
  const ed = p.as("eva");
  await ed.login("eva-password-123", {}, { twoStep: false });
  assert.equal((await ed.post(`/panel/contacts/${c.id}/note`, { note: "de eva" })).status, 303);
  assert.deepEqual([p.app.store.noteOf(c.id).text, p.app.store.noteOf(c.id).by], ["de eva", "eva"]);
  // A wrong token, or none: nothing changes.
  assert.equal((await ed.request(`/panel/contacts/${c.id}/note`, { method: "POST", form: { csrf: "wrong", note: "otra" } })).status, 403);
  assert.equal((await ed.request(`/panel/contacts/${c.id}/note`, { method: "POST", form: { note: "otra" } })).status, 403);
  assert.equal(p.app.store.noteOf(c.id).text, "de eva");
  // A GET is not a way in (not in ACCESS for editors; nothing there for administrators).
  assert.equal((await ed.request(`/panel/contacts/${c.id}/note`)).status, 403);
  assert.equal((await p.request(`/panel/contacts/${c.id}/note`)).status, 404);
  // Emptied, it is cleared.
  await p.post(`/panel/contacts/${c.id}/note`, { note: "   " });
  assert.equal(p.app.store.noteOf(c.id).text, "");
  // Deleting the contact takes the note along.
  await p.post(`/panel/contacts/${c.id}/note`, { note: "se va con ella" });
  await p.post(`/panel/inbox/${c.id}/delete`);
  assert.equal(p.app.store.noteOf(c.id), null);
  // A note on someone who is not there.
  assert.equal((await p.post("/panel/contacts/999/note", { note: "x" })).status, 404);
});

// ---------- the panel and the list ----------

test("inbox: the contact's panel, the unread segment and its filter", async (t) => {
  const p = await panel(t);
  await p.login();
  const c = contact(p);
  dm(p.app, "in-2", "¿seguís?");
  // The list: initials in a stable colour, the unread count shown and said, the segments with the menu's number.
  let list = (await p.request("/panel/inbox")).text;
  assert.match(list, /<span class="avatar avatar-t\d" aria-hidden="true">A<\/span>/);
  assert.match(list, /<span class="convo-count"><span aria-hidden="true">2<\/span><span class="sr-only">2 sin leer<\/span><\/span>/);
  assert.match(list, /<nav class="segmented" aria-label="Qué conversaciones"><ul><li><a href="\/panel\/inbox" aria-current="page"><span class="segment-label">Todas<\/span><\/a><\/li><li><a href="\/panel\/inbox\?filter=unread"><span class="segment-label">Sin leer<\/span><span class="segment-count" data-unread-segment>1<\/span><\/a><\/li>/);
  // "Unread": open conversations with something not read yet.
  assert.match((await p.request("/panel/inbox?filter=unread")).text, /1 conversación/);
  // The panel: the profile, counts, the window as a bar with when it ends, the automations, the way to the record.
  const thread = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.match(thread, /<button type="button" class="btn btn-soft chat-details" popovertarget="contact-panel">/);
  assert.match(thread, /<a href="https:\/\/www\.instagram\.com\/ana\/" rel="external noopener noreferrer">Ver perfil en Instagram/);
  assert.match(thread, /<dd>2 recibidos · 0 enviados<\/dd>/);
  assert.match(thread, /<progress class="window-bar" max="86400000" value="86400000"/);
  assert.match(thread, /<p class="chat-sub" title="Escribió [^"]+">Escribió <time datetime="[^"]+" data-fmt="ago">/);
  assert.match(thread, new RegExp(`<p class="panel-more"><a href="/panel/contacts/${c.id}">Ver ficha completa</a>`));
  // Read now: no unread in the list or the segment.
  list = (await p.request("/panel/inbox?filter=unread")).text;
  assert.match(list, /0 conversaciones/);
  assert.match(list, /<span class="segment-count" data-unread-segment hidden><\/span>/);
});

// ---------- the time left to reply ----------

// The server's words for a duration and the page's script's, at the boundaries, in both languages: the same.
test("duration: plurals, no zero parts, less than a minute; the script says the same as the server", async () => {
  const { readFileSync: read } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const { duration } = await import("../src/panel/views.js");
  const es = (await import("../src/panel/strings/es.js")).default ?? (await import("../src/panel/strings/es.js")).es;
  const en = (await import("../src/panel/strings/en.js")).default ?? (await import("../src/panel/strings/en.js")).en;
  const source = read(new URL("../src/panel/assets/panel.js", import.meta.url), "utf8");
  const script = runInNewContext(`${source.match(/\/\/ <duration>([\s\S]*?)\/\/ <\/duration>/)[1]}\nduration;`, { Intl });
  const S = 1000;
  const M = 60 * S;
  const H = 60 * M;
  const D = 24 * H;
  const cases = [
    [0, "menos de 1 min", "less than 1 min"],
    [59 * S, "menos de 1 min", "less than 1 min"],
    [M, "1 min", "1 min"],
    [59 * M + 59 * S, "59 min", "59 min"],
    [H, "1 h", "1 h"],
    [H + M, "1 h 1 min", "1 h 1 min"],
    [23 * H + 59 * M, "23 h 59 min", "23 h 59 min"],
    [D, "1 día", "1 day"],
    [25 * H, "1 día y 1 h", "1 day 1 h"],
    [2 * D, "2 días", "2 days"],
    [6 * D + 23 * H + 59 * M, "6 días y 23 h", "6 days 23 h"],
    [7 * D, "7 días", "7 days"],
  ];
  for (const [ms, wantEs, wantEn] of cases) {
    assert.equal(duration(ms, es.inbox.duration, "es"), wantEs, `es ${ms}`);
    assert.equal(duration(ms, en.inbox.duration, "en"), wantEn, `en ${ms}`);
    // As the script gets the words: JSON in the page.
    assert.equal(script(ms, JSON.parse(JSON.stringify(es.inbox.duration)), "es"), wantEs, `script es ${ms}`);
    assert.equal(script(ms, JSON.parse(JSON.stringify(en.inbox.duration)), "en"), wantEn, `script en ${ms}`);
  }
  // Every minute of a week, the two agree.
  for (let ms = 0; ms <= 7 * D; ms += 7 * M + 13 * S) for (const [w, l] of [[es, "es"], [en, "en"]]) assert.equal(script(ms, JSON.parse(JSON.stringify(w.inbox.duration)), l), duration(ms, w.inbox.duration, l));
});

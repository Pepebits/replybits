import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ACCOUNT, commentPayload, makeApp } from "./helpers.js";
import { panel } from "./panel-helper.js";
import { createMeta } from "../src/meta.js";
import { normalizeGraph } from "../src/flows.js";
import { FIELDS, FIELDS_COMMENTS, WEBHOOK_SEEN } from "../src/inbox.js";

const PERSON = "6000000000000001";
const delivery = (...messaging) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging }] });
const dm = (app, mid, text) => app.inbox.ingest(delivery({ sender: { id: PERSON }, recipient: { id: ACCOUNT }, timestamp: app.clock.t, message: { mid, text } }));
const css = readFileSync(new URL("../src/panel/assets/panel.css", import.meta.url), "utf8");
// The text of every bubble on a page, as the HTML holds it.
const bubbles = (page) => [...page.matchAll(/<p class="bubble[^"]*">([^<]*)<\/p>/g)].map((m) => m[1]);

// ---------- line breaks ----------

test("a reply keeps its line breaks and inner spaces: stored, sent to Meta, written into the thread and its JSON", async (t) => {
  const p = await panel(t);
  await p.login();
  dm(p.app, "in-1", "Hola\n\n¿Tenéis   talla M?");
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  // As a browser sends a textarea: CRLF line breaks, spaces around the whole message.
  const typed = "  \r\n¡Sí!\r\n\r\nNos queda una:\r\n   - talla M\r\n  - en gris   y negro\r\n\r\n ";
  const sent = "¡Sí!\n\nNos queda una:\n   - talla M\n  - en gris   y negro";
  assert.equal((await p.post(`/panel/inbox/${c.id}/reply`, { text: typed })).status, 303);
  // Stored (sealed, then opened) exactly, with only the outer whitespace gone.
  assert.equal(p.app.store.messagesOf(c.id).at(-1).text, sent);
  await p.app.processor.tick();
  // Meta gets "\n" line breaks in the JSON body.
  assert.deepEqual(p.app.fetch.messages().at(-1).body, { recipient: { id: PERSON }, message: { text: sent } });
  // The thread writes the text as it is; the bubble keeps line breaks and spaces on screen.
  const page = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.deepEqual(bubbles(page), ["Hola\n\n¿Tenéis   talla M?", sent]);
  assert.match(css, /\.msg \.bubble \{[^}]*white-space: pre-wrap/);
  // The live update's JSON carries them too.
  const json = JSON.parse((await p.request(`/panel/inbox/${c.id}/messages`)).text);
  assert.equal(json.messages.at(-1).body, sent);
});

test("the 1000-byte limit counts what is sent: line breaks once, a browser's CRLF as one byte", async (t) => {
  const p = await panel(t);
  await p.login();
  dm(p.app, "in-1", "hola");
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  // 500 lines of "a" = 999 bytes with "\n" (the last one trimmed), 1499 characters as a browser sends them.
  const lines = Array(500).fill("a").join("\r\n");
  assert.equal((await p.post(`/panel/inbox/${c.id}/reply`, { text: lines })).status, 303);
  assert.equal(Buffer.byteLength(p.app.store.messagesOf(c.id).at(-1).text), 999);
  // Two more bytes is over: refused, and the draft comes back with its line breaks.
  const over = await p.post(`/panel/inbox/${c.id}/reply`, { text: `${lines}\r\nñ` });
  assert.equal(over.status, 422);
  assert.match(over.text, /<textarea id="reply-text"[^>]*data-bytes="1000"[^>]*>a\na\na\n/);
  // The composer counts bytes, with the unit in words.
  assert.match(over.text, /data-count="reply-count" data-bytes="1000" data-unit="bytes"/);
});

test("an automation's texts keep their line breaks: its private reply, its public reply, a step's text", async () => {
  const app = makeApp({ rules: { rules: [{ name: "demo", keywords: ["DEMO"], media_id: "all", dm_text: "Hola\n\nTu demo:\n  https://example.test/demo", public_reply: "Te lo envío\npor privado" }] } });
  app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  await app.processor.tick();
  const [dmCall, reply] = app.fetch.calls;
  assert.deepEqual(dmCall.body.message, { text: "Hola\n\nTu demo:\n  https://example.test/demo" });
  assert.equal(new URL(reply.url).searchParams.get("message"), "Te lo envío\npor privado");
  // A step's text, as the canvas and the form send it.
  const { graph } = normalizeGraph({ steps: [{ id: "s1", type: "start", next: "s2" }, { id: "s2", type: "message", variants: [{ text: "\r\nUno\r\n\r\n  dos  \r\n", weight: 1 }], buttons: [] }] });
  assert.equal(graph.steps.find((s) => s.id === "s2").variants[0].text, "Uno\n\n  dos");
  // Meta's public reply takes the text in the address: its line breaks go encoded, as typed.
  const meta = createMeta({ fetch: async (url, init) => ((meta.last = { url: String(url), body: init.body }), new Response(JSON.stringify({ id: "1" }), { status: 200 })) });
  await meta.publicReply("TOKEN", "c9", "a\nb");
  assert.equal(new URL(meta.last.url).searchParams.get("message"), "a\nb");
});

test("the canvas card shows a message's first line, never its lines run together; the list shows it whole", async (t) => {
  const p = await panel(t);
  await p.login();
  const made = await p.post("/panel/automations", { name: "lineas", keywords: "LINEAS", dm_text: "Primera línea\r\nsegunda línea", enabled: "1" });
  assert.equal(made.status, 303);
  const id = p.app.store.ruleByName("lineas").id;
  const view = (await p.request(`/panel/automations/${id}/flow`)).text;
  assert.match(view, /<text class="flow-card-text"[^>]*>Primera línea…<\/text>/);
  assert.equal(view.includes("Primera línea segunda"), false);
  assert.match(view, /<p class="flow-item-text">Primera línea\nsegunda línea<\/p>/);
  const editor = readFileSync(new URL("../src/panel/assets/flow-editor.js", import.meta.url), "utf8");
  assert.match(editor, /const \[first, \.\.\.rest\] = String\(s \?\? ""\)\.trim\(\)\.split\("\\n"\);/);
});

test("a simulated message keeps its line breaks as \\n", async (t) => {
  const p = await panel(t);
  await p.login();
  const res = await p.post("/panel/simulator/dm", { account: ACCOUNT, username: "ana", text: " Hola\r\n\r\nqué  tal \r\n" });
  const id = Number(res.location.match(/inbox\/(\d+)/)[1]);
  assert.equal(p.app.store.messagesOf(id)[0].text, "Hola\n\nqué  tal");
});

// ---------- the thread ----------

test("the thread reads as a chat: sides, initials, runs, days, an automation's name and the composer at its foot", async (t) => {
  const p = await panel(t);
  await p.login();
  const at = p.app.clock.t;
  dm(p.app, "in-1", "hola");
  p.app.clock.t += 60_000;
  dm(p.app, "in-2", "¿seguís ahí?");
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  p.app.store.setContactUsername(c.id, "ana", at);
  p.app.inbox.recordAutomationDm({ account_id: ACCOUNT, user_id: PERSON, rule_id: 0, rule: "demo", comment_id: "c1" }, { recipientId: PERSON, messageId: "auto-1" }, "Tu demo");
  const page = (await p.request(`/panel/inbox/${c.id}`)).text;
  // Where the unread ones start (both are), one day line, then the person's two messages (the second in their run),
  // then the automation's.
  assert.match(page, /<ol class="thread"[^>]*><li class="thread-new" id="thread-new" tabindex="-1"><span>Nuevos<\/span><\/li><li class="thread-day"><time datetime="2026-11-29" data-fmt="day">[^<]+<\/time><\/li><li class="msg msg-in" id="msg-\d+">/);
  assert.match(page, /<li class="msg msg-in msg-cont" id="msg-\d+">\n<span class="msg-avatar" aria-hidden="true">A<\/span>/);
  // The account's statuses and the person's initials and colour in the header.
  assert.match(page, /<div class="chat-head">\n<span class="avatar avatar-t\d" aria-hidden="true">A<\/span>/);
  assert.match(page, /<li class="msg msg-out msg-auto msg-latest" id="msg-\d+">/);
  // Who wrote each one is in words, also inside a run.
  assert.equal((page.match(/<p class="msg-who">/g) ?? []).length, 3);
  assert.match(page, /<p class="msg-who"><svg[^]*?<\/svg><span>Automático · demo<\/span><\/p>/);
  // The composer is the last thing in the conversation's card: the text and its label, then the window under it.
  const chat = page.slice(page.indexOf('<section class="card chat"'), page.indexOf('<aside id="contact-panel"'));
  assert.match(chat, /<form method="post" action="\/panel\/inbox\/\d+\/reply" class="chat-compose chat-compose-open"[\s\S]*<\/form>\n<\/section>\n<\/div>\n$/);
  assert.match(chat, /<label for="reply-text" id="h-reply" class="sr-only">Responder<\/label>\n<textarea id="reply-text"[\s\S]*<span id="window-note" class="compose-window" data-age="\d+"/);
  // Its scrolling box can be reached by keyboard, with a name of its own.
  assert.match(chat, /<div class="chat-scroll" tabindex="0" role="region" aria-label="Mensajes">/);
});

// ---------- the empty inbox ----------

test("an inbox with an automation's message alone lists that conversation under Todas", async (t) => {
  const p = await panel(t);
  await p.login();
  p.app.inbox.recordAutomationDm({ account_id: ACCOUNT, user_id: PERSON, username: "solo", rule_id: 0, rule: "demo", comment_id: "c1" }, { recipientId: PERSON, messageId: "auto-1" }, "¡Gracias!\nAquí tienes el enlace.");
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  const page = (await p.request("/panel/inbox")).text;
  assert.ok(page.includes(`href="/panel/inbox/${c.id}"`));
  assert.match(page, /1 conversación/);
  assert.equal(page.includes("Todavía no hay conversaciones"), false);
  // Not waiting for a reply: it is not under "Sin responder", and its thread opens.
  assert.equal((await p.request("/panel/inbox?filter=unanswered")).text.includes(`href="/panel/inbox/${c.id}"`), false);
  assert.match((await p.request(`/panel/inbox/${c.id}`)).text, /<p class="bubble">¡Gracias!\nAquí tienes el enlace\.<\/p>/);
});

test("an empty inbox says when conversations appear, and why none may be arriving", async (t) => {
  const p = await panel(t);
  await p.login();
  p.app.store.setSubscription(ACCOUNT, FIELDS_COMMENTS, null, p.app.clock.t);
  let page = (await p.request("/panel/inbox")).text;
  assert.match(page, /<h2 id="h-inbox-empty" class="with-icon">[\s\S]*Todavía no hay conversaciones/);
  assert.match(page, /en cuanto alguien escribe a la cuenta por mensaje directo o una automatización le manda un mensaje/);
  assert.match(page, /Hasta que no llegue el primer mensaje no se ve ninguna/);
  // Not subscribed to messages, and nothing ever heard: both said, with the ways to fix them.
  assert.match(page, new RegExp(`<li>${ACCOUNT} no está suscrita a sus mensajes`));
  assert.match(page, /<li>Meta todavía no ha mandado ningún aviso de mensajes/);
  assert.ok(page.includes('href="/panel/accounts"'));
  assert.ok(page.includes('href="https://github.com/Pepebits/replybits/blob/main/docs/meta-setup.es.md#6-el-webhook"'));
  assert.equal(page.includes('<search>'), false);
  // Subscribed, and an event heard (a "seen" changes no conversation): nothing left to check, the text stays.
  p.app.store.setSubscription(ACCOUNT, FIELDS, null, p.app.clock.t);
  p.app.inbox.ingest(delivery({ sender: { id: PERSON }, recipient: { id: ACCOUNT }, timestamp: p.app.clock.t, read: { mid: "nothing" } }));
  assert.ok(p.app.store.getSetting(WEBHOOK_SEEN));
  page = (await p.request("/panel/inbox")).text;
  assert.match(page, /Todavía no hay conversaciones/);
  assert.equal(page.includes("empty-checks"), false);
  // A search with no match is not the empty inbox.
  page = (await p.request("/panel/inbox?q=nadie")).text;
  assert.equal(page.includes("Todavía no hay conversaciones"), false);
  assert.match(page, /No hay conversaciones con estos filtros\./);
});

test("an editor sees the empty inbox without the way to Cuentas, and is told to ask", async (t) => {
  const p = await panel(t);
  p.addUser("eva", "editor");
  const eva = p.as("eva");
  await eva.login("eva-password-123", {}, { twoStep: false });
  const page = (await eva.request("/panel/inbox")).text;
  assert.equal(page.includes('href="/panel/accounts"'), false);
  assert.match(page, /Pídele a un administrador que lo revise en Cuentas\./);
});

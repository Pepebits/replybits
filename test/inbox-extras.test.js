import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { parseMessaging } from "../src/messages.js";
import { HUMAN_AGENT_MS, replyWindow } from "../src/inbox.js";
import { openStore } from "../src/store.js";
import { esc, messageItem, messageView } from "../src/panel/views.js";
import { withRequest } from "../src/panel/strings/index.js";
import { ACCOUNT, makeApp, metaError, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const PERSON = "6000000000000001";
const OTHER = "6000000000000002";

const event = ({ from = PERSON, to = ACCOUNT, at, ...body }) => ({ sender: { id: from }, recipient: { id: to }, timestamp: at, ...body });
const delivery = (...events) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging: events }] });
const ingest = (app, ...events) => app.inbox.ingest(delivery(...events));
const dm = (mid, text, at, from = PERSON) => event({ from, at, message: { mid, text } });
const echo = (mid, text, at) => event({ from: ACCOUNT, to: PERSON, at, message: { mid, text, is_echo: true } });
const react = (mid, at, action = "react", from = PERSON, extra = { reaction: "love", emoji: "❤️" }) => event({ from, at, reaction: { mid, action, ...(action === "react" ? extra : {}) } });
const edit = (mid, text, at, from = PERSON) => event({ from, at, message_edit: { mid, text, num_edit: 1 } });

// A conversation that started `ago` ms ago, signed in as admin.
async function conversation(t, opts = {}, ago = 0) {
  const p = await panel(t, opts);
  await p.login();
  ingest(p.app, dm("in-1", "¿Tenéis talla M?", p.app.clock.t - ago));
  return { p, c: p.app.store.contactByUser(ACCOUNT, PERSON) };
}
const sends = (fetch) => fetch.messages().map((c) => c.body);

// ---------- replies up to 7 days ----------

test("human agent: 24 hours is the standard window, then up to 7 days tagged human agent, for replies typed by hand", async (t) => {
  const T = 1_000_000;
  assert.deepEqual(replyWindow({ last_in_at: T }, T + DAY - 1, true), { kind: "standard", left: 1, age: DAY - 1 });
  assert.equal(replyWindow({ last_in_at: T }, T + DAY, true).kind, "human_agent");
  assert.equal(replyWindow({ last_in_at: T }, T + DAY, false).kind, "closed");
  assert.equal(replyWindow({ last_in_at: T }, T + HUMAN_AGENT_MS - 1, true).kind, "human_agent");
  assert.equal(replyWindow({ last_in_at: T }, T + HUMAN_AGENT_MS, true).kind, "closed");
  assert.equal(replyWindow({ last_in_at: null }, 5, true).kind, "never");

  const { p, c } = await conversation(t, {}, DAY - 30 * MIN);
  // Inside 24 hours: the standard rule, no tag.
  let page = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.ok(page.includes("Te quedan 30 min para responder."));
  assert.equal(page.includes("Plazo de agente humano"), false);
  await p.post(`/panel/inbox/${c.id}/reply`, { text: "dentro de las 24 h" });
  await p.app.processor.tick();
  assert.deepEqual(sends(p.app.fetch).at(-1), { recipient: { id: PERSON }, message: { text: "dentro de las 24 h" } });
  // A day and an hour later: the human agent window, said in words with the time left, and the reply goes tagged.
  p.app.clock.t = c.last_in_at + DAY + HOUR;
  await p.login(); // a day later the session has ended: signed in again
  page = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.ok(page.includes("Plazo de agente humano"));
  // (Signing in again moved the clock on by a few seconds: the time left is counted in whole minutes, rounded down.)
  assert.match(page, /puede salir durante 5 días y 2[23] h/);
  assert.match(page, /<textarea id="reply-text"[^>]*required[^>]*>/);
  assert.equal(/<textarea id="reply-text"[^>]*disabled/.test(page), false);
  assert.equal((await p.post(`/panel/inbox/${c.id}/reply`, { text: "pasado un día" })).status, 303);
  await p.app.processor.tick();
  assert.deepEqual(sends(p.app.fetch).at(-1), { recipient: { id: PERSON }, messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT", message: { text: "pasado un día" } });
  assert.equal(p.app.store.messagesOf(c.id).at(-1).status, "sent");
  // At 7 days: closed for everybody, and the page says so.
  p.app.clock.t = c.last_in_at + HUMAN_AGENT_MS;
  await p.login();
  const late = await p.post(`/panel/inbox/${c.id}/reply`, { text: "tarde" });
  assert.equal(late.status, 422);
  assert.ok(late.text.includes("Han pasado más de 7 días"));
  // One queued inside the window and still queued at 7 days is not sent.
  p.app.clock.t = c.last_in_at + HUMAN_AGENT_MS - 1;
  p.app.inbox.queueReply(p.app.store.contact(c.id), "en la cola", "admin");
  p.app.clock.t = c.last_in_at + HUMAN_AGENT_MS + 1;
  const before = sends(p.app.fetch).length;
  await p.app.processor.tick();
  assert.equal(sends(p.app.fetch).length, before);
  assert.equal(p.app.store.messagesOf(c.id).at(-1).error, "window_closed");
});

test("human agent: switched off, the inbox stops at 24 hours and says why", async (t) => {
  const { p, c } = await conversation(t, { env: { humanAgent: false } }, DAY + HOUR);
  const page = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.ok(page.includes("Han pasado más de 24 horas") && page.includes("desactivadas en Ajustes"));
  assert.match(page, /<textarea id="reply-text"[^>]*disabled/);
  assert.equal((await p.post(`/panel/inbox/${c.id}/reply`, { text: "x" })).status, 422);
});

test("human agent: automations never use it, whatever the setting", async () => {
  const fetch = stubFetch();
  const rules = { rules: [{ name: "hola", trigger: "dm", keywords: ["HOLA"], dm_text: "¡Hola!" }] };
  const app = makeApp({ fetch, rules });
  assert.equal(app.config.humanAgent, true);
  // The message came in more than 24 hours before the queue could answer it.
  ingest(app, dm("m1", "hola", app.clock.t));
  app.clock.t += DAY + MIN;
  await app.processor.tick();
  assert.equal(fetch.messages().length, 0);
  assert.equal(app.store.get("m:m1").status, "expired");
  // A run's later step outside 24 hours ends as too late, never tagged.
  assert.equal(fetch.messages().some((c) => c.body.tag), false);
});

test("human agent: Meta's first refusal switches it off, and Ajustes and the composer say why", async (t) => {
  const refusal = metaError(400, { code: 10, message: "(#10) This message is sent outside of allowed window. You need Human Agent permission" });
  const fetch = stubFetch([refusal]);
  const { p, c } = await conversation(t, { fetch }, 2 * DAY);
  assert.equal((await p.post(`/panel/inbox/${c.id}/reply`, { text: "dos días después" })).status, 303);
  p.app.inbox.queueReply(p.app.store.contact(c.id), "otra", "admin");
  await p.app.processor.tick();
  const [first, second] = p.app.store.messagesOf(c.id).slice(-2);
  assert.deepEqual([first.status, first.error], ["failed", "human_agent_refused"]);
  // The next one is not tried with the tag: the window it needed is gone.
  assert.deepEqual([second.status, second.error], ["failed", "window_closed"]);
  assert.equal(fetch.messages().length, 1);
  assert.equal(p.app.config.humanAgent, false);
  assert.equal(p.app.store.getSetting("cfg:humanAgent"), "false");
  assert.ok(p.app.store.events(5).some((e) => e.kind === "settings.human_agent_refused"));
  // The composer and the message say why.
  const thread = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.ok(thread.includes("Meta rechazó la primera el"));
  assert.ok(thread.includes("You need Human Agent permission"));
  assert.ok(thread.includes("la app no tiene aprobada la función de agente humano"));
  // Ajustes says it is off and why; switching it on again clears the explanation.
  let settings = (await p.request("/panel/settings")).text;
  assert.match(settings, /id="human-agent"/);
  assert.ok(settings.includes("Meta rechazó una respuesta pasadas las 24 horas"));
  assert.ok(settings.includes('name="humanAgent" value="1"'));
  const history = (await p.request("/panel/settings/history")).text;
  assert.ok(history.includes("Meta rechazó la etiqueta de agente humano"));
  assert.equal((await p.post("/panel/settings/behaviour", { humanAgent: "1" })).location, "/panel/settings?m=settings.saved#human-agent");
  assert.equal(p.app.config.humanAgent, true);
  assert.equal(p.app.store.getSetting("human_agent_refused"), null);
  settings = (await p.request("/panel/settings")).text;
  assert.equal(settings.includes("Meta rechazó una respuesta"), false);
  assert.ok(settings.includes('name="humanAgent" value="0"'));
});

test("human agent: other failures do not switch it off, and a restart keeps what Meta's refusal set", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-agent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "db.sqlite");
  const fetch = stubFetch([metaError(500, { code: 2, message: "Service temporarily unavailable" }), metaError(400, { code: 100, message: "Unsupported message tag" })]);
  const app = makeApp({ fetch, dbPath });
  ingest(app, dm("m1", "hola", app.clock.t - 2 * DAY));
  const c = app.store.contactByUser(ACCOUNT, PERSON);
  app.inbox.queueReply(c, "uno", "admin");
  await app.processor.tick();
  assert.equal(app.config.humanAgent, true, "a 5xx is retried, nothing changes");
  app.clock.t += 10 * MIN;
  await app.processor.tick();
  assert.equal(app.config.humanAgent, false, "a refusal that names the tag switches it off");
  app.store.close();
  const again = makeApp({ dbPath });
  assert.equal(again.config.humanAgent, false);
  again.store.close();
});

// ---------- reactions, edits and unsends ----------

test("reactions: a mark on the message, said in words, never unread, never a trigger, removed on unreact", async (t) => {
  const rules = { rules: [{ name: "hola", trigger: "dm", keywords: ["love"], dm_text: "¡Hola!" }] };
  const p = await panel(t, { rules });
  await p.login();
  const at = p.app.clock.t;
  ingest(p.app, dm("in-1", "hola", at), echo("out-1", "¿En qué te ayudo?", at + 1000));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  p.app.store.markRead(c.id);
  const stats = () => JSON.stringify(p.app.store.statTotals({}));
  const before = stats();
  const latest = p.app.store.inboxState().latest;
  assert.equal(ingest(p.app, react("out-1", at + 2000)), 1);
  const out = p.app.store.messagesOf(c.id).find((m) => m.mid === "out-1");
  assert.deepEqual([out.reaction, out.reaction_emoji], ["love", "❤️"]);
  assert.equal(p.app.store.contact(c.id).unread, 0);
  assert.equal(p.app.store.inboxState().latest, latest, "not a message");
  assert.ok(p.app.store.inboxState().changed > 0);
  assert.equal(stats(), before);
  assert.equal(p.app.store.get("m:out-1"), null);
  let page = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.match(page, /<p class="msg-reaction">@?[^<]*ha reaccionado: me encanta ❤️<\/p>/);
  // Somebody else cannot react to this conversation's message; an unknown message is skipped.
  assert.equal(ingest(p.app, react("out-1", at + 3000, "react", OTHER, { reaction: "haha", emoji: "x" })), 0);
  assert.equal(ingest(p.app, react("nope", at + 3000)), 0);
  // Taken back: gone.
  assert.equal(ingest(p.app, react("out-1", at + 4000, "unreact")), 1);
  assert.equal(p.app.store.messagesOf(c.id).find((m) => m.mid === "out-1").reaction, null);
  page = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.equal(page.includes("msg-reaction"), false);
});

test("reactions and edits: what the webhook payloads become, with anything odd left out", () => {
  const at = Date.UTC(2026, 10, 29, 12);
  const out = parseMessaging(
    delivery(
      react("m1", at),
      react("m1", at, "unreact"),
      react("m2", at, "react", PERSON, { reaction: "<b>", emoji: "<script>" }),
      event({ at, reaction: { mid: "m3", action: "explode" } }),
      edit("m4", "nuevo texto", at),
      edit("m5", "", at),
      edit("bad mid", "x", at),
    ),
    at,
  );
  assert.deepEqual(
    out.map((e) => [e.type, e.mid, e.reaction ?? null, e.emoji ?? null, e.text ?? null]),
    [
      ["reaction", "m1", "love", "❤️", null],
      ["reaction", "m1", null, null, null],
      ["reaction", "m2", "other", null, null],
      ["edit", "m4", null, null, "nuevo texto"],
    ],
  );
});

test("edits and unsends: the new text replaces the old one, sealed; an unsend leaves 'message removed'", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-edit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "db.sqlite");
  const rules = { rules: [{ name: "precio", trigger: "dm", keywords: ["PRECIO"], dm_text: "Te lo paso" }] };
  const p = await panel(t, { dbPath, rules });
  await p.login();
  const at = p.app.clock.t;
  ingest(p.app, dm("in-1", "primera versión", at));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  p.app.store.markRead(c.id);
  // Edited to a text with an automation's keyword: replaced, marked, and nothing set off, nothing unread.
  assert.equal(ingest(p.app, edit("in-1", "segunda versión, ¿PRECIO?", at + 1000)), 1);
  let m = p.app.store.messagesOf(c.id)[0];
  assert.equal(m.text, "segunda versión, ¿PRECIO?");
  assert.equal(m.edited_at, p.app.clock.t);
  assert.equal(p.app.store.contact(c.id).unread, 0);
  assert.equal(p.app.store.get("m:in-1"), null);
  // Sealed at rest, like any text.
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  const stored = raw.prepare("SELECT text FROM messages WHERE mid = 'in-1'").get().text;
  raw.close();
  assert.equal(stored.includes("segunda"), false);
  assert.equal(stored.includes("PRECIO"), false);
  let page = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.ok(page.includes("segunda versión") && page.includes('<span class="msg-edited">Editado</span>'));
  assert.equal(page.includes("primera versión"), false);
  // Another person cannot edit it; our own messages are never edited from a webhook.
  ingest(p.app, edit("in-1", "ajeno", at + 2000, OTHER));
  assert.equal(p.app.store.messagesOf(c.id)[0].text, "segunda versión, ¿PRECIO?");
  // Unsent: no text, "removed", no longer "edited"; a later edit does not bring it back.
  ingest(p.app, event({ at: at + 3000, message: { mid: "in-1", is_deleted: true } }));
  ingest(p.app, edit("in-1", "resucitado", at + 4000));
  m = p.app.store.messagesOf(c.id)[0];
  assert.deepEqual([m.kind, m.text, m.edited_at], ["deleted", null, null]);
  page = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.ok(page.includes("Mensaje borrado por quien lo envió"));
  assert.equal(page.includes("msg-edited"), false);
  assert.equal(page.includes("resucitado"), false);
});

// ---------- live updates ----------

test("live: the messages after the last one, as JSON, for a session only, without keeping it alive", async (t) => {
  const p = await panel(t);
  await p.login();
  const at = p.app.clock.t;
  ingest(p.app, dm("in-1", "hola", at));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  const first = p.app.store.messagesOf(c.id)[0].id;
  const hostile = '<img src=x onerror=alert(1)><script>alert(2)</script>"&';
  ingest(p.app, dm("in-2", hostile, at + 1000), dm("in-x", "otra conversación", at + 1000, OTHER));
  // Without a session: nothing.
  const anon = await fetch(`${p.base}/panel/inbox/${c.id}/messages?after=0`, { redirect: "manual" });
  assert.notEqual(anon.status, 200);
  assert.equal((await anon.text()).includes("hola"), false);
  // With one: only this conversation's, after the one asked from, every field as plain text.
  const seen = () => p.app.store.sessions(p.app.store.userByName("admin").id)[0].last_seen;
  const before = seen();
  p.app.clock.t += MIN;
  const res = await p.request(`/panel/inbox/${c.id}/messages?after=${first}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(seen(), before, "the session is not kept alive");
  const body = JSON.parse(res.text);
  assert.equal(body.more, false);
  assert.equal(body.messages.length, 1);
  const v = body.messages[0];
  assert.deepEqual(Object.keys(v).sort(), ["avatar", "body", "by", "deleted", "edited", "error", "id", "note", "reaction", "retry", "side", "status", "time", "who"]);
  assert.equal(v.body, hostile);
  assert.equal(v.side, "in");
  // Reading it marks nothing read and changes nothing.
  assert.equal(p.app.store.contact(c.id).unread, 2);
  // A bad "after" is the start; an unknown conversation is a 404.
  assert.equal(JSON.parse((await p.request(`/panel/inbox/${c.id}/messages?after=abc`)).text).messages.length, 2);
  assert.equal((await p.request("/panel/inbox/999999/messages")).status, 404);
  // More than fit in one answer: the rest is left for a reload.
  for (let i = 0; i < 55; i++) ingest(p.app, dm(`many-${i}`, `n${i}`, at + 2000 + i));
  const many = JSON.parse((await p.request(`/panel/inbox/${c.id}/messages?after=${first}`)).text);
  assert.equal(many.messages.length, 50);
  assert.equal(many.more, true);
  // The state the script asks for: unread for the menu, the last change for statuses, edits and reactions, and a
  // mark of the list (counts only).
  const state = JSON.parse((await p.request("/panel/inbox/state")).text);
  assert.deepEqual(Object.keys(state).sort(), ["changed", "latest", "list", "unread"]);
  assert.match(state.list, /^[\d:]+$/);
});

test("live: editors may read it, and the thread page carries what the script needs", async (t) => {
  const p = await panel(t);
  p.addUser("eva", "editor");
  const eva = p.as("eva");
  await eva.login("eva-password-123", {}, { twoStep: false });
  ingest(p.app, dm("in-1", "hola", p.app.clock.t));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  assert.equal((await eva.request(`/panel/inbox/${c.id}/messages`)).status, 200);
  const page = (await eva.request(`/panel/inbox/${c.id}`)).text;
  assert.match(page, new RegExp(`<ol class="thread" data-thread="/panel/inbox/${c.id}/messages" data-convo="${c.id}" data-after="\\d+"`));
  assert.match(page, /<p id="thread-announce" class="sr-only" aria-live="polite"><\/p>/);
  assert.match(page, /<template id="msg-icons"><svg[^]*<\/svg><svg[^]*<\/svg><\/template>/);
  assert.match(page, /data-unread-label="conversaciones sin leer"/);
});

// The thread's markup exists twice: written by the server, and built by panel.js from the JSON. Both are made from
// the same view of a message; this builds each kind with the script's own function, in a DOM made of plain objects,
// and compares it with the server's markup.
test("live: the script builds a message with the same markup the server writes", () => {
  const source = readFileSync(new URL("../src/panel/assets/panel.js", import.meta.url), "utf8");
  const part = source.match(/\/\/ <message-builder>([\s\S]*?)\/\/ <\/message-builder>/)[1];
  const build = runInNewContext(`${part}\nbuildMessage;`, {});
  // A DOM small enough to read: elements, attributes in the order they are set, text.
  const node = (tag) => ({
    tag,
    attrs: new Map(),
    children: [],
    set className(v) {
      this.attrs.set("class", v);
    },
    set id(v) {
      this.attrs.set("id", v);
    },
    set textContent(v) {
      this.children = [{ text: String(v) }];
    },
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    },
    append(...n) {
      this.children.push(...n);
    },
  });
  const doc = { createElement: node, createTextNode: (text) => ({ text }) };
  const out = (n) => (n.icon ? "<ICON>" : n.text != null ? esc(n.text) : `<${n.tag}${[...n.attrs].map(([k, v]) => ` ${k}="${esc(v)}"`).join("")}>${n.children.map(out).join("")}</${n.tag}>`);
  const tidy = (s) => s.replace(/<svg[\s\S]*?<\/svg>/g, "<ICON>").replace(/>\s+</g, "><");
  const c = { id: 1, user_id: PERSON, username: "ana" };
  const me = { username: "admin" };
  const at = Date.UTC(2026, 10, 29, 12);
  const rows = [
    { id: 1, direction: "in", kind: "text", text: '<b>hola</b> & "adiós"', at },
    { id: 2, direction: "out", kind: "text", text: "¿Talla?", at, source: "manual", sent_by: "admin", status: "sent", seen_at: at, reaction: "love", reaction_emoji: "❤️" },
    { id: 3, direction: "out", kind: "text", text: "tarde", at, source: "manual", sent_by: "eva", status: "failed", error: "human_agent_refused" },
    { id: 4, direction: "in", kind: "deleted", text: null, at },
    { id: 5, direction: "in", kind: "photo", text: null, at, reaction: "wow", reaction_emoji: "!" },
    { id: 6, direction: "in", kind: "text", text: "editado", at, edited_at: at },
    { id: 7, direction: "out", kind: "text", text: "auto", at, source: "automation", rule: "demo", status: "queued" },
  ];
  withRequest({ lang: "en" }, () => {
    for (const m of rows) {
      const v = JSON.parse(JSON.stringify(messageView(m, c, me))); // as the script gets it
      const server = tidy(messageItem(v).toString());
      const script = tidy(out(build(doc, v, () => ({ icon: true }))));
      assert.equal(script, server, `message ${m.id}`);
    }
  });
  // Every field the script reads is one the server sends, and the other way round.
  const read = new Set([...part.matchAll(/\bv\.(\w+)/g)].map((x) => x[1]));
  const sent = new Set(Object.keys(withRequest({ lang: "es" }, () => messageView(rows[0], c, me))));
  assert.deepEqual([...read].sort(), [...sent].sort());
  // Nothing in the script parses markup.
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|DOMParser|createContextualFragment/.test(source), false);
});

// ---------- an older database ----------

test("inbox extras: a database from before gets the new columns and keeps its messages", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-extras-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "old.sqlite");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, user_id TEXT NOT NULL, username TEXT, username_at INTEGER, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, last_in_at INTEGER, last_out_at INTEGER, unread INTEGER NOT NULL DEFAULT 0, closed INTEGER NOT NULL DEFAULT 0, simulated INTEGER NOT NULL DEFAULT 0, UNIQUE (account_id, user_id));
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, contact_id INTEGER NOT NULL, account_id TEXT NOT NULL, mid TEXT, direction TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, at INTEGER NOT NULL, source TEXT, rule_id INTEGER NOT NULL DEFAULT 0, rule TEXT NOT NULL DEFAULT '', sent_by TEXT, status TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, sent_at INTEGER, seen_at INTEGER);
    INSERT INTO contacts (account_id, user_id, first_at, last_at, last_in_at) VALUES ('${ACCOUNT}', '${PERSON}', 1, 1, 1);
    INSERT INTO messages (contact_id, account_id, mid, direction, kind, text, at) VALUES (1, '${ACCOUNT}', 'm1', 'in', 'text', 'hola', 1);`);
  old.close();
  const store = openStore(file);
  t.after(() => store.close());
  const [m] = store.messagesOf(1);
  assert.deepEqual([m.text, m.reaction, m.edited_at, m.changed_at], ["hola", null, null, null]);
  assert.deepEqual(store.inboxState(), { latest: 1, unread: 0, changed: 0 });
  assert.equal(store.reactTo(ACCOUNT, PERSON, "m1", "like", null, 5), true);
  assert.equal(store.editMessage(ACCOUNT, PERSON, "m1", "hola otra vez", 6), true);
  assert.deepEqual(store.messagesAfter(1, 0).map((x) => [x.text, x.reaction, x.edited_at]), [["hola otra vez", "like", 6]]);
});

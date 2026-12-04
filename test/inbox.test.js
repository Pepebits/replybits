import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sign } from "../src/signature.js";
import { dayOf } from "../src/store.js";
import { parseMessaging } from "../src/messages.js";
import { FIELDS, FIELDS_MESSAGES, FIELD_SETS } from "../src/inbox.js";
import { ACCOUNT, RULES, SECRET, commentPayload, makeApp, metaError, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const PERSON = "6000000000000001";
const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-inbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// One messaging event as Instagram sends it. `echo`: the account's own message.
const event = ({ from = PERSON, to = ACCOUNT, at = Date.UTC(2026, 10, 29, 12), ...body }) => ({ sender: { id: from }, recipient: { id: to }, timestamp: at, ...body });
const delivery = (...events) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: Date.UTC(2026, 10, 29, 12), messaging: events }] });
const dm = (mid, text, opts = {}) => event({ ...opts, message: { mid, text } });
const ingest = (app, ...events) => app.inbox.ingest(delivery(...events));

// ---------- the webhook ----------

test("inbox: a signed delivery is stored once per message id; a bad signature and unknown accounts change nothing", async (t) => {
  const p = await panel(t);
  const post = (payload, secret = SECRET) => {
    const body = JSON.stringify(payload);
    return fetch(`${p.base}/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sign(secret, Buffer.from(body)) }, body });
  };
  assert.equal((await post(delivery(dm("m1", "hola")), "another-secret-entirely")).status, 401);
  assert.equal(p.app.store.contactCount(), 0);
  assert.equal((await post(delivery(dm("m1", "hola")))).status, 200);
  assert.equal((await post(delivery(dm("m1", "hola")))).status, 200); // Meta delivers it again
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  assert.deepEqual(p.app.store.messagesOf(c.id).map((m) => [m.direction, m.text]), [["in", "hola"]]);
  assert.equal(c.unread, 1);
  // An account nobody connected here, a malformed id, nothing at all: ignored.
  await post({ object: "instagram", entry: [{ id: "999", messaging: [dm("m2", "x", { to: "999" })] }] });
  await post(delivery(dm("m3", "x", { from: "not-an-id" })));
  assert.equal(p.app.store.contactCount(), 1);
  // A comment in the same delivery format still goes to the automations.
  assert.equal((await post(commentPayload({ id: "c1", text: "DEMO" }))).status, 200);
  assert.equal(p.app.store.get("c1").status !== undefined, true);
});

test("inbox: what each kind of event becomes, with media never kept and text cut to its limit", () => {
  const now = Date.UTC(2026, 10, 29, 12);
  const events = parseMessaging(
    delivery(
      event({ message: { mid: "a", attachments: [{ type: "image", payload: { url: "https://lookaside.example/x.jpg" } }] } }),
      event({ message: { mid: "b", attachments: [{ type: "audio", payload: { url: "https://cdn.example/a" } }] } }),
      event({ message: { mid: "c", text: "¡qué buena!", reply_to: { story: { id: "s1", url: "https://cdn.example/s" } } } }),
      event({ message: { mid: "d", attachments: [{ type: "story_mention", payload: { url: "https://cdn.example/m" } }] } }),
      event({ message: { mid: "e", is_unsupported: true } }),
      event({ message: { mid: "f", is_deleted: true } }),
      event({ message: { mid: "g", text: "x".repeat(5000) } }),
      event({ from: ACCOUNT, to: PERSON, message: { mid: "h", text: "desde la app", is_echo: true } }),
      event({ read: { mid: "h" } }),
      event({ postback: { mid: "i", title: "Quiero info", payload: "INFO" } }),
      event({ message: { mid: "bad mid with spaces", text: "x" } }),
      event({ message: { mid: "j" } }), // nothing in it
    ),
    now,
  );
  assert.deepEqual(
    events.map((e) => [e.type, e.mid, e.kind ?? null, e.accountId, e.userId]),
    [
      ["message", "a", "photo", ACCOUNT, PERSON],
      ["message", "b", "audio", ACCOUNT, PERSON],
      ["message", "c", "story_reply", ACCOUNT, PERSON],
      ["message", "d", "story_mention", ACCOUNT, PERSON],
      ["message", "e", "unsupported", ACCOUNT, PERSON],
      ["deleted", "f", null, ACCOUNT, PERSON],
      ["message", "g", "text", ACCOUNT, PERSON],
      ["echo", "h", "text", ACCOUNT, PERSON],
      ["seen", "h", null, ACCOUNT, PERSON],
      ["postback", "i", "postback", ACCOUNT, PERSON],
    ],
  );
  assert.equal(events[6].text.length, 2000);
  assert.equal(JSON.stringify(events).includes("lookaside"), false);
});

test("inbox: an echo of our own message is not stored twice; one typed in the Instagram app is, as answered", async (t) => {
  const fetch = stubFetch([]);
  const p = await panel(t, { fetch });
  await p.login();
  const at = p.app.clock.t;
  ingest(p.app, dm("in-1", "hola", { at }));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  await p.post(`/panel/inbox/${c.id}/reply`, { text: "¡Hola! ¿En qué te ayudo?" });
  await p.app.processor.tick();
  // Our message comes back as an echo with the id Meta gave it ("mid_1" in the stub).
  ingest(p.app, event({ from: ACCOUNT, to: PERSON, at, message: { mid: "mid_1", text: "¡Hola! ¿En qué te ayudo?", is_echo: true } }));
  ingest(p.app, event({ from: ACCOUNT, to: PERSON, at: at + 1000, message: { mid: "app-1", text: "Te escribo desde el móvil", is_echo: true } }));
  const rows = p.app.store.messagesOf(c.id).map((m) => [m.direction, m.source, m.status, m.text]);
  assert.deepEqual(rows, [
    ["in", null, null, "hola"],
    ["out", "manual", "sent", "¡Hola! ¿En qué te ayudo?"],
    ["out", "instagram", "sent", "Te escribo desde el móvil"],
  ]);
  assert.equal(p.app.store.contactCount({ filter: "unanswered" }), 0);
  const thread = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.ok(thread.includes("Desde la app de Instagram"));
});

test("inbox: a private reply and the conversation that follows are one thread", async (t) => {
  const fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/messages")) return new Response(JSON.stringify({ recipient_id: PERSON, message_id: "dm-from-comment" }), { status: 200, headers: { "Content-Type": "application/json" } });
    return new Response(JSON.stringify({ id: "reply_1" }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const app = makeApp({ fetch });
  app.processor.ingest(commentPayload({ id: "c1", text: "DEMO", userId: "17840000000000001", username: "ana" }));
  await app.processor.tick();
  ingest(app, dm("later", "gracias!", { at: app.clock.t }));
  const c = app.store.contactByUser(ACCOUNT, PERSON);
  assert.equal(c.username, "ana");
  assert.deepEqual(app.store.messagesOf(c.id).map((m) => [m.direction, m.source, m.rule]), [
    ["out", "automation", "demo"],
    ["in", null, ""],
  ]);
});

test("inbox: read receipts count each message seen once, as a lower bound, and per automation", async (t) => {
  const fetch = async (url) => new Response(JSON.stringify(String(url).includes("/messages") ? { recipient_id: PERSON, message_id: "auto-1" } : { id: "r" }), { status: 200, headers: { "Content-Type": "application/json" } });
  const p = await panel(t, { fetch, rules: RULES });
  await p.login();
  p.app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  await p.app.processor.tick();
  ingest(p.app, event({ at: p.app.clock.t, read: { mid: "auto-1" } }));
  ingest(p.app, event({ at: p.app.clock.t, read: { mid: "auto-1" } })); // again
  const today = dayOf(p.app.clock.t);
  assert.equal(p.app.store.statTotals({ from: today }).opened, 1);
  const home = (await p.request("/panel")).text;
  assert.match(home, /<span class="funnel-label">Lo vieron, al menos<\/span>\n<span class="funnel-value"><strong>1<\/strong> <span class="muted">100\s%<\/span><\/span>/);
  assert.ok(home.includes("solo avisa quien tiene activadas las confirmaciones de lectura"));
});

test("inbox: usernames are asked for after the webhook, never during it", async (t) => {
  let release;
  const slow = new Promise((r) => (release = r));
  const fetch = async (url) => {
    if (String(url).includes(`/${PERSON}?fields=username`)) {
      await slow;
      return new Response(JSON.stringify({ username: "maria" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const app = makeApp({ fetch });
  assert.equal(ingest(app, dm("m1", "hola", { at: app.clock.t })), 1); // returns at once
  assert.equal(app.store.contactByUser(ACCOUNT, PERSON).username, null);
  await new Promise((r) => setImmediate(r));
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(app.store.contactByUser(ACCOUNT, PERSON).username, "maria");
});

// ---------- stored safely ----------

test("inbox: message text is sealed at rest, with a key of its own", async (t) => {
  const dbPath = join(tmp(t), "replybits.sqlite");
  const app = makeApp({ dbPath });
  ingest(app, dm("m1", "MI-SECRETO-INBOX-42", { at: app.clock.t }));
  assert.equal(app.store.messagesOf(1)[0].text, "MI-SECRETO-INBOX-42");
  app.store.close();
  for (const file of [dbPath, `${dbPath}-wal`]) if (existsSync(file)) assert.equal(readFileSync(file).includes("MI-SECRETO-INBOX-42"), false, file);
  // The general box cannot open it.
  const raw = new (await import("node:sqlite")).DatabaseSync(dbPath);
  const sealed = raw.prepare("SELECT text FROM messages").get().text;
  raw.close();
  assert.equal(app.box.tryOpen(sealed), null);
});

// ---------- replying ----------

// A conversation whose person wrote `ago` milliseconds ago.
const conversation = async (t, opts = {}, ago = 0) => {
  const p = await panel(t, opts);
  await p.login();
  ingest(p.app, dm("in-1", "¿Tenéis talla M?", { at: p.app.clock.t - ago }));
  return { p, c: p.app.store.contactByUser(ACCOUNT, PERSON) };
};

test("inbox: a reply goes through the queue to Meta, and is written to the history without its text", async (t) => {
  const { p, c } = await conversation(t);
  const res = await p.post(`/panel/inbox/${c.id}/reply`, { text: "Sí, nos queda una." });
  assert.equal(res.location, `/panel/inbox/${c.id}?m=inbox.sent`);
  await p.app.processor.tick();
  const call = p.app.fetch.messages().at(-1);
  assert.deepEqual(call.body, { recipient: { id: PERSON }, message: { text: "Sí, nos queda una." } });
  assert.equal(p.app.store.messagesOf(c.id).at(-1).status, "sent");
  const e = p.app.store.events().find((x) => x.kind === "inbox.reply");
  assert.deepEqual([e.username, e.args], ["admin", { n: c.id }]);
  assert.equal(JSON.stringify(p.app.store.events()).includes("nos queda"), false);
  // Too long for Instagram (1000 bytes), or empty: refused, nothing queued.
  assert.equal((await p.post(`/panel/inbox/${c.id}/reply`, { text: "ñ".repeat(501) })).status, 422);
  assert.equal((await p.post(`/panel/inbox/${c.id}/reply`, { text: "   " })).status, 422);
  assert.equal(p.app.store.messagesOf(c.id).length, 2);
});

test("inbox: the 24-hour window is the server's to decide, at the boundary and again when the message goes out", async (t) => {
  // They wrote 24 hours ago, less a minute. Replies up to 7 days are switched off here (see human-agent tests).
  const { p, c } = await conversation(t, { env: { humanAgent: false } }, DAY - 60_000);
  assert.ok((await p.request(`/panel/inbox/${c.id}`)).text.includes("Te quedan 1 min para responder."));
  // One millisecond before the end: accepted.
  p.app.clock.t = c.last_in_at + DAY - 1;
  assert.equal((await p.post(`/panel/inbox/${c.id}/reply`, { text: "a tiempo" })).location, `/panel/inbox/${c.id}?m=inbox.sent`);
  // One still in the queue when the window closes is not sent.
  p.app.inbox.queueReply(p.app.store.contact(c.id), "en la cola", "admin");
  p.app.clock.t = c.last_in_at + DAY + 1;
  await p.app.processor.tick();
  const queued = p.app.store.messagesOf(c.id).find((m) => m.text === "en la cola");
  assert.deepEqual([queued.status, queued.error], ["failed", "window_closed"]);
  assert.equal(p.app.fetch.messages().some((x) => x.body.message.text === "en la cola"), false);
  // At the end: refused, and the page says why with the box switched off.
  p.app.clock.t = c.last_in_at + DAY;
  const late = await p.post(`/panel/inbox/${c.id}/reply`, { text: "tarde" });
  assert.equal(late.status, 422);
  assert.match(late.text, /<textarea id="reply-text"[^>]*disabled>tarde<\/textarea>/);
  assert.ok(late.text.includes("Han pasado más de 24 horas"));
  // A new message from them opens it again.
  ingest(p.app, dm("in-2", "¿sigue?", { at: p.app.clock.t }));
  assert.equal((await p.post(`/panel/inbox/${c.id}/reply`, { text: "sí" })).status, 303);
});

test("inbox: dry run keeps the reply as simulated and sends nothing", async (t) => {
  const { p, c } = await conversation(t, { env: { dryRun: true } });
  await p.post(`/panel/inbox/${c.id}/reply`, { text: "probando" });
  await p.app.processor.tick();
  assert.equal(p.app.store.messagesOf(c.id).at(-1).status, "dry_run");
  assert.equal(p.app.fetch.messages().length, 0);
  assert.ok((await p.request(`/panel/inbox/${c.id}`)).text.includes("Simulado"));
});

test("inbox: replies share the hourly budget with the private replies, and a failure shows on the message", async (t) => {
  const fetch = stubFetch([undefined, metaError(400, { code: 100, message: "The user is not available" })]);
  const { p, c } = await conversation(t, { fetch, rules: RULES, env: { hourlyBudget: 1 } });
  p.app.processor.ingest(commentPayload({ id: "c1", text: "DEMO", userId: "17840000000000009" }));
  await p.app.processor.tick(); // the private reply spends the hour's only message
  await p.post(`/panel/inbox/${c.id}/reply`, { text: "en cola" });
  await p.app.processor.tick();
  assert.equal(p.app.store.messagesOf(c.id).at(-1).status, "queued");
  assert.equal(p.app.store.sentSince(p.app.clock.t - HOUR, ACCOUNT), 1);
  // Once the hour is spent (the sent private reply an hour older), it goes, and Meta's refusal is shown.
  p.app.clock.t += HOUR + 1;
  await p.app.processor.tick();
  // (the hour also ended the panel session: sign in again to look)
  p.dropCookie();
  await p.login();
  const last = p.app.store.messagesOf(c.id).find((m) => m.text === "en cola");
  assert.equal(last.status, "failed");
  assert.match((await p.request(`/panel/inbox/${c.id}`)).text, /Fallo<\/span><\/span> <span class="err">instagram 400 code 100: The user is not available<\/span>/);
});

// ---------- the pages ----------

test("inbox: who may do what; editors read and reply, only administrators delete, and deleting takes everything", async (t) => {
  const { p, c } = await conversation(t);
  p.addUser("editora", "editor", "ed-password-123");
  const ed = p.as("editora");
  await ed.login("ed-password-123", {}, { twoStep: false });
  assert.equal((await ed.request("/panel/inbox")).status, 200);
  assert.equal((await ed.request(`/panel/inbox/${c.id}`)).status, 200);
  assert.equal((await ed.post(`/panel/inbox/${c.id}/reply`, { text: "hola" })).status, 303);
  assert.equal((await ed.post(`/panel/inbox/${c.id}/close`)).status, 303);
  assert.equal(p.app.store.contact(c.id).closed, 1);
  assert.equal((await ed.request(`/panel/inbox/${c.id}/delete`)).status, 403);
  assert.equal((await ed.post(`/panel/inbox/${c.id}/delete`)).status, 403);
  assert.equal((await ed.request(`/panel/inbox/${c.id}`)).text.includes(`/panel/inbox/${c.id}/delete`), false);
  assert.equal(p.app.store.messagesOf(c.id).at(-1).sent_by, "editora");
  // The administrator: asked first, then the contact and every message go, and the history says so.
  assert.match((await p.request(`/panel/inbox/${c.id}/delete`)).text, /class="btn btn-danger btn-solid">Borrar la conversación</);
  assert.equal((await p.post(`/panel/inbox/${c.id}/delete`)).location, "/panel/inbox?m=inbox.deleted");
  assert.equal(p.app.store.contact(c.id), null);
  assert.equal(p.app.store.messagesOf(c.id).length, 0);
  assert.ok(p.app.store.events().some((e) => e.kind === "inbox.deleted" && e.username === "admin"));
  assert.equal((await p.request(`/panel/inbox/${c.id}`)).status, 404);
});

test("inbox: the list searches by username, filters and goes a page at a time; unread shows in the menu", async (t) => {
  const p = await panel(t);
  await p.login();
  const t0 = p.app.clock.t;
  for (let i = 0; i < 30; i++) {
    ingest(p.app, dm(`m${i}`, `hola ${i}`, { from: String(7000000000000000 + i), at: t0 - 1000 + i }));
    p.app.store.setContactUsername(p.app.store.contactByUser(ACCOUNT, String(7000000000000000 + i)).id, i === 7 ? "maria_shop" : `cliente${i}`, t0);
  }
  const first = (await p.request("/panel/inbox")).text;
  assert.ok(first.includes("30 conversaciones"));
  assert.equal([...first.matchAll(/class="convo /g)].length, 25);
  assert.match(first, /<span class="nav-count">30<span class="sr-only"> conversaciones sin leer<\/span><\/span>/);
  assert.equal([...(await p.request("/panel/inbox?page=2")).text.matchAll(/class="convo /g)].length, 5);
  const found = (await p.request("/panel/inbox?q=%40maria")).text;
  assert.ok(found.includes("@maria_shop") && found.includes("1 conversación"));
  assert.ok((await p.request("/panel/inbox?q=%25")).text.includes("No hay conversaciones")); // % is text
  // Open one: read. Answer it: no longer unanswered. Close another: only under Cerradas.
  const one = p.app.store.contactByUser(ACCOUNT, "7000000000000003");
  await p.request(`/panel/inbox/${one.id}`);
  assert.equal(p.app.store.contact(one.id).unread, 0);
  await p.post(`/panel/inbox/${one.id}/reply`, { text: "hola" });
  await p.app.processor.tick();
  await p.post(`/panel/inbox/${one.id + 1}/close`);
  assert.equal(p.app.store.contactCount({ filter: "unanswered" }), 28);
  assert.ok((await p.request("/panel/inbox?filter=closed")).text.includes("1 conversación"));
  assert.ok((await p.request("/panel/inbox?filter=nonsense")).text.includes("30 conversaciones"));
  // The background check: JSON, and it does not keep the session alive.
  const seen = () => p.app.store.sessions(p.app.store.userByName("admin").id)[0].last_seen;
  const before = seen();
  p.app.clock.t += 60_000;
  const state = await p.request("/panel/inbox/state");
  assert.equal(seen(), before);
  assert.equal(state.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(JSON.parse(state.text).unread, 28);
});

test("inbox: whatever a person writes is shown as text, never as markup", async (t) => {
  const p = await panel(t);
  await p.login();
  ingest(p.app, dm("m1", '<img src=x onerror=alert(1)><script>alert(2)</script>"&', { at: p.app.clock.t }));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  p.app.store.setContactUsername(c.id, "<b>evil</b>", p.app.clock.t);
  for (const path of ["/panel/inbox", `/panel/inbox/${c.id}`]) {
    const page = (await p.request(path)).text;
    assert.equal(page.includes("<script>alert(2)"), false, path);
    assert.equal(page.includes("<img src=x"), false, path);
    assert.ok(page.includes("&lt;img src=x onerror=alert(1)&gt;&lt;script&gt;alert(2)&lt;/script&gt;&quot;&amp;"), path);
    assert.ok(page.includes("@&lt;b&gt;evil&lt;/b&gt;"), path);
  }
});

test("inbox: conversations older than their days are pruned with the rest; the figures stay", async (t) => {
  const app = makeApp({ env: { conversationDays: 5 } });
  const t0 = app.clock.t;
  ingest(app, dm("old", "viejo", { from: "7000000000000001", at: t0 - 6 * DAY }));
  ingest(app, dm("new", "nuevo", { from: "7000000000000002", at: t0 }));
  app.clock.t = t0;
  app.prune();
  assert.equal(app.store.contactByUser(ACCOUNT, "7000000000000001"), null);
  assert.ok(app.store.contactByUser(ACCOUNT, "7000000000000002"));
  assert.equal(app.store.statTotals({}).dm_in, 2);
});

test("simulator: an incoming message goes into the inbox, marked simulated, and a reply to it is never sent", async (t) => {
  const p = await panel(t);
  await p.login();
  const res = await p.post("/panel/simulator/dm", { account: ACCOUNT, username: "prueba", text: "¿Precio?" });
  const id = res.location.match(/^\/panel\/inbox\/(\d+)\?m=inbox\.simulated$/)[1];
  const thread = (await p.request(`/panel/inbox/${id}`)).text;
  assert.ok(thread.includes("@prueba") && thread.includes("¿Precio?") && thread.includes("Simulada"));
  await p.post(`/panel/inbox/${id}/reply`, { text: "10 €" });
  await p.app.processor.tick();
  assert.equal(p.app.store.messagesOf(id).at(-1).status, "dry_run");
  assert.equal(p.app.fetch.messages().length, 0);
  assert.equal((await p.post("/panel/simulator/dm", { account: "nope", text: "x" })).location, "/panel/simulator?e=simulator.dm");
});

test("subscriptions: comments and messages; an app without the message fields keeps comments, and Cuentas says so", async (t) => {
  const asked = [];
  const fetch = async (url) => {
    const u = String(url);
    if (u.includes("/subscribed_apps")) {
      const fields = new URL(u).searchParams.get("subscribed_fields");
      asked.push(fields);
      if (fields !== "comments") return new Response(JSON.stringify({ error: { code: 100, message: "Invalid subscribed_fields" } }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const p = await panel(t, { fetch });
  await p.login();
  await p.app.inbox.resubscribe();
  // Every smaller set in turn (Meta named no field), down to the comments alone.
  assert.deepEqual(asked, FIELD_SETS);
  assert.deepEqual([asked[0], asked.includes(FIELDS_MESSAGES), asked.at(-1)], [FIELDS, true, "comments"]);
  assert.equal(p.app.store.account(ACCOUNT).subscribed_fields, "comments");
  const page = (await p.request("/panel/accounts")).text;
  assert.ok(page.includes("Solo comentarios") && page.includes("Invalid subscribed_fields"));
  // Once subscribed to everything, a new start asks nothing.
  p.app.store.setSubscription(ACCOUNT, FIELDS, null, p.app.clock.t);
  await p.app.inbox.resubscribe();
  assert.equal(asked.length, FIELD_SETS.length);
});

test("subscriptions: an account is never asked for message_echoes, which Meta's subscribed_apps refuses", async (t) => {
  // Meta's answer on a real account: message_echoes is not one of the fields subscribed_apps takes.
  const TAKES = new Set(["comment_poll_response", "comments", "follow", "live_comments", "mentions", "message_edit", "message_reactions", "messages", "messaging_optins", "messaging_postbacks", "messaging_referral", "messaging_seen"]);
  const asked = [];
  const fetch = async (url) => {
    const u = String(url);
    if (u.includes("/subscribed_apps")) {
      const fields = new URL(u).searchParams.get("subscribed_fields");
      asked.push(fields);
      const bad = fields.split(",").findIndex((f) => !TAKES.has(f));
      if (bad >= 0) return new Response(JSON.stringify({ error: { code: 100, message: `(#100) Param subscribed_fields[${bad}] must be one of {...}` } }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const p = await panel(t, { fetch });
  await p.login();
  assert.equal(await p.app.inbox.subscribe(p.app.store.account(ACCOUNT)), true);
  assert.deepEqual(asked, [FIELDS]);
  assert.equal(p.app.store.account(ACCOUNT).subscribed_fields, FIELDS);
  assert.ok(!FIELDS.includes("message_echoes") && !FIELDS_MESSAGES.includes("message_echoes"));
});

test("subscriptions: an app that refuses reactions and edits still gets the messages, and Cuentas says what is missing", async (t) => {
  const asked = [];
  const fetch = async (url) => {
    const u = String(url);
    if (u.includes("/subscribed_apps")) {
      const fields = new URL(u).searchParams.get("subscribed_fields");
      asked.push(fields);
      if (fields.includes("message_reactions")) return new Response(JSON.stringify({ error: { code: 100, message: "Invalid field message_edit" } }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const p = await panel(t, { fetch });
  await p.login();
  assert.equal(await p.app.inbox.subscribe(p.app.store.account(ACCOUNT)), true);
  // Without reactions and edits, after trying the bigger sets: the live comments and mentions stay.
  assert.equal(asked.at(-1), FIELDS_MESSAGES);
  assert.ok(FIELDS.includes("message_reactions") && FIELDS.includes("message_edit") && FIELDS_MESSAGES.includes("live_comments") && FIELDS_MESSAGES.includes("mentions"));
  assert.equal(p.app.store.account(ACCOUNT).subscribed_fields, FIELDS_MESSAGES);
  const page = (await p.request("/panel/accounts")).text;
  assert.ok(page.includes("Comentarios y mensajes, sin reacciones ni ediciones"));
});

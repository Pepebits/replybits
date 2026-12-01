import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { runInNewContext } from "node:vm";
import { ACCOUNT, metaError, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";
import { HEARTBEAT_MS, PADDING, createLive } from "../src/live.js";
import { MAY_HAVE_BEEN_SENT } from "../src/processor.js";
import { RETRY_UNSAFE } from "../src/inbox.js";

const PERSON = "6000000000000001";
const event = ({ from = PERSON, to = ACCOUNT, at, ...body }) => ({ sender: { id: from }, recipient: { id: to }, timestamp: at, ...body });
const delivery = (...events) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging: events }] });
const ingest = (app, ...events) => app.inbox.ingest(delivery(...events));
const dm = (mid, text, at, from = PERSON) => event({ from, at, message: { mid, text } });
const JSON_HEADERS = { Accept: "application/json" };

// A live stream as a browser holds it: the events read so far, parsed.
async function stream(p, path = "/panel/events") {
  const stop = new AbortController();
  const res = await fetch(p.base + path, { headers: { Cookie: p.cookie() }, signal: stop.signal, redirect: "manual" });
  const out = { res, text: "", events: [], close: () => stop.abort() };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        out.text += decoder.decode(value, { stream: true });
        out.events = out.text
          .split("\n\n")
          .slice(0, -1)
          .map((b) => ({ event: b.match(/^event: (.+)$/m)?.[1] ?? null, data: b.match(/^data: (.+)$/m)?.[1] ?? null }))
          .filter((e) => e.event)
          .map((e) => ({ ...e, data: JSON.parse(e.data) }));
      }
    } catch {
      // aborted
    }
  })();
  out.until = async (ok, ms = 2000) => {
    const end = Date.now() + ms;
    while (!ok(out)) {
      if (Date.now() > end) throw new Error(`timed out; got ${JSON.stringify(out.events)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  // The message events after the n-th event, for message `id`.
  out.about = (id, from = 0) => out.events.slice(from).filter((e) => e.event === "message" && e.data.id === id);
  return out;
}

// A signed-in panel with one conversation whose person wrote just now, and its live stream open.
async function setUp(t, opts = {}) {
  const p = await panel(t, opts);
  await p.login();
  ingest(p.app, dm("in-1", "hola", p.app.clock.t));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  p.app.live.check();
  const s = await stream(p);
  t.after(s.close);
  await s.until((x) => x.events.some((e) => e.event === "state"));
  // A change, then one check, then the message events it brought about message `id`.
  const after = async (change, id) => {
    const n = s.events.length;
    await change();
    p.app.live.check();
    const target = typeof id === "function" ? id() : id;
    await s.until((x) => x.about(target, n).length > 0);
    return s.about(target, n);
  };
  return { p, c, s, after };
}

// ---------- the stream: every change reaches the open pages ----------

test("chat live: a message event for every change of a reply sent from the panel: queued, sent, seen", async (t) => {
  const { p, c, s, after } = await setUp(t);
  let id = null;
  // Queued (as the composer does, without the send that follows it at once).
  await after(() => (id = p.app.inbox.queueReply(c, "en camino", "admin")), () => id);
  assert.equal(p.app.store.message(id).status, "queued");
  await after(() => p.app.processor.tick(), id);
  assert.equal(p.app.store.message(id).status, "sent");
  // A read receipt with Meta's timestamp, older than the last change here (the send, stamped by this machine's
  // clock), still counts as a change.
  assert.ok(p.app.clock.t + 1000 < p.app.store.inboxState().changed);
  await after(() => ingest(p.app, event({ at: p.app.clock.t + 1000, read: {} })), id);
  assert.ok(p.app.store.message(id).seen_at);
  assert.ok(s.events.some((e) => e.event === "conversations"));
});

test("chat live: a message event when a reply fails, and when it may have gone out", async (t) => {
  const fetch = stubFetch([metaError(400, { code: 100, message: "The user is not available" }), new Error("socket hang up")]);
  const { p, c, after } = await setUp(t, { fetch });
  const first = p.app.inbox.queueReply(c, "uno", "admin");
  await after(() => p.app.processor.tick(), first);
  assert.equal(p.app.store.message(first).status, "failed");
  const second = p.app.inbox.queueReply(c, "dos", "admin");
  await after(() => p.app.processor.tick(), second);
  assert.equal(p.app.store.message(second).error, MAY_HAVE_BEEN_SENT);
});

test("chat live: a message event for a reaction, an edit and an unsend; the list and the number for close and reopen", async (t) => {
  const { p, c, s, after } = await setUp(t);
  const id = p.app.store.messagesOf(c.id)[0].id;
  await after(() => ingest(p.app, event({ at: p.app.clock.t, reaction: { mid: "in-1", action: "react", reaction: "love", emoji: "❤️" } })), id);
  await after(() => ingest(p.app, event({ at: p.app.clock.t, message_edit: { mid: "in-1", text: "hola de nuevo", num_edit: 1 } })), id);
  await after(() => ingest(p.app, event({ at: p.app.clock.t, message: { mid: "in-1", is_deleted: true } })), id);
  assert.equal(p.app.store.message(id).kind, "deleted");
  for (const action of ["close", "reopen"]) {
    const n = s.events.length;
    await p.post(`/panel/inbox/${c.id}/${action}`);
    p.app.live.check();
    await s.until((x) => x.events.slice(n).some((e) => e.event === "conversations") && x.events.slice(n).some((e) => e.event === "unread"));
  }
});

test("chat live: an incoming message and an echo typed in the Instagram app reach the stream", async (t) => {
  const { p, c, s } = await setUp(t);
  const n = s.events.length;
  ingest(p.app, dm("in-2", "¿seguís?", p.app.clock.t + 1000), event({ from: ACCOUNT, to: PERSON, at: p.app.clock.t + 2000, message: { mid: "echo-1", text: "sí", is_echo: true } }));
  p.app.live.check();
  await s.until((x) => x.events.slice(n).filter((e) => e.event === "message" && e.data.conversation === c.id).length >= 2);
});

test("chat live: the stream opens with ready, its state and a padding comment, and pings as an event", async () => {
  // A stream opened on a stand-in response, the clock in the test's hands.
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const store = { inboxState: () => ({ latest: 3, changed: 5, unread: 1 }), inboxMark: () => "1:1:0:1:1:1", countsUnread: () => false };
    const live = createLive({ store });
    const req = new EventEmitter();
    const res = Object.assign(new EventEmitter(), { chunks: [], head: null, writableEnded: false, destroyed: false, writableLength: 0, writeHead(status, headers) { this.head = { status, headers }; }, write(c) { this.chunks.push(String(c)); return true; }, end() { this.writableEnded = true; } });
    assert.equal(live.open({ req, res, session: { idHash: "h", userId: 1 } }), null);
    assert.equal(res.head.status, 200);
    assert.equal(res.head.headers["Content-Type"], "text/event-stream");
    assert.equal(res.head.headers["Cache-Control"], "no-store, no-transform");
    assert.equal(res.head.headers["X-Accel-Buffering"], "no");
    const [retry, ready, state, pad] = res.chunks;
    assert.match(retry, /^retry: \d+\n\n$/);
    assert.equal(ready, `event: ready\ndata: {"heartbeat":${HEARTBEAT_MS}}\n\n`);
    assert.match(state, /^event: state\n/);
    assert.match(pad, /^: {2048}\n\n$/);
    assert.ok(PADDING >= 2048);
    // Within Cloudflare's 100 seconds of silence, and twice it still well under them.
    assert.ok(HEARTBEAT_MS * 2 < 100_000);
    const before = res.chunks.length;
    mock.timers.tick(HEARTBEAT_MS);
    assert.equal(res.chunks.slice(before).join(""), "event: ping\ndata: {}\n\n");
    live.closeAll();
  } finally {
    mock.timers.reset();
  }
});

// ---------- the page's script: when a stream is given up for asking ----------

test("chat live: the script gives up a stream that opened but brings nothing, or stops bringing pings", () => {
  const source = readFileSync(new URL("../src/panel/assets/panel.js", import.meta.url), "utf8");
  const part = source.match(/\/\/ <live-watch>([\s\S]*?)\/\/ <\/live-watch>/)[1];
  const watch = runInNewContext(`${part}\nliveWatch;`, {});
  const t0 = 1_000_000;
  // Nothing yet: waiting for 10 seconds, then given up (a proxy holds the whole stream back).
  assert.equal(watch({ now: t0 + 5000, openedAt: t0 }), "waiting");
  assert.equal(watch({ now: t0 + 10_001, openedAt: t0 }), "stale");
  // "ready" came: fine while something arrives at least every two heartbeats.
  assert.equal(watch({ now: t0 + 40_000, openedAt: t0, ready: true, lastAt: t0 + 15_000, heartbeat: 15_000 }), "ok");
  assert.equal(watch({ now: t0 + 45_001, openedAt: t0, ready: true, lastAt: t0 + 15_000, heartbeat: 15_000 }), "stale");
  // A silly heartbeat from a stream cannot make the page give up at once.
  assert.equal(watch({ now: t0 + 1500, openedAt: t0, ready: true, lastAt: t0, heartbeat: 0 }), "ok");
});

// ---------- sending from the composer, in the background ----------

test("chat live: a reply sent by the script gets JSON: the message as the thread shows it, queued", async (t) => {
  const { p, c } = await setUp(t);
  // The mark the page had before sending.
  const mark = JSON.parse((await p.request(`/panel/inbox/${c.id}/messages?after=0&since=0`)).text).mark;
  const res = await p.request(`/panel/inbox/${c.id}/reply`, { method: "POST", form: { csrf: await p.csrf(), text: "línea 1\r\nlínea 2" }, headers: JSON_HEADERS });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  const body = JSON.parse(res.text);
  assert.equal(body.ok, true);
  assert.deepEqual([body.message.side, body.message.by, body.message.body, body.message.status.kind], ["out", "you", "línea 1\nlínea 2", "queued"]);
  // It goes out at once; its status reaches the page: asked for since the mark it had, the changed message comes with
  // its new status.
  for (let i = 0; i < 100 && p.app.store.message(body.message.id).status === "queued"; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(p.app.store.message(body.message.id).status, "sent");
  const next = JSON.parse((await p.request(`/panel/inbox/${c.id}/messages?after=${body.message.id}&since=${mark}`)).text);
  assert.deepEqual(next.messages, []);
  assert.deepEqual(next.changed.map((v) => [v.id, v.status.kind]), [[body.message.id, "on"]]);
  assert.ok(next.mark > mark);
  // Nothing changed since: nothing comes again.
  assert.deepEqual(JSON.parse((await p.request(`/panel/inbox/${c.id}/messages?after=${body.message.id}&since=${next.mark}`)).text).changed, []);
});

test("chat live: a refused reply answers why in JSON and queues nothing: no token, a closed window, an empty text, an editor's role", async (t) => {
  const { p, c } = await setUp(t);
  const send = (text, csrf, who = p) => who.request(`/panel/inbox/${c.id}/reply`, { method: "POST", form: { csrf, text }, headers: JSON_HEADERS });
  const count = () => p.app.store.messagesOf(c.id).length;
  const n = count();
  const bad = await send("hola", "not-the-token");
  assert.equal(bad.status, 403);
  assert.equal(JSON.parse(bad.text).ok, false);
  assert.match(JSON.parse(bad.text).error, /\S/);
  const empty = await send("   ", await p.csrf());
  assert.equal(empty.status, 422);
  assert.equal(JSON.parse(empty.text).error, "Escribe el mensaje.");
  assert.equal(count(), n);
  // An editor may reply, as with the form.
  p.addUser("eva", "editor");
  const eva = p.as("eva");
  await eva.login("eva-password-123", {}, { twoStep: false });
  const ok = await send("de Eva", await eva.csrf(), eva);
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.text).message.by, "you");
  assert.equal(count(), n + 1);
  // The window closes (past the 7 days of a human agent too): refused, with the words the page shows.
  p.app.clock.t += 8 * 24 * 60 * 60_000;
  await p.login();
  const late = await send("tarde", await p.csrf());
  assert.equal(late.status, 422);
  assert.match(JSON.parse(late.text).error, /7 días/);
  assert.equal(count(), n + 1);
});

test("chat live: without the script a reply lands back at the newest message with the composer focused", async (t) => {
  const { p, c } = await setUp(t);
  const res = await p.post(`/panel/inbox/${c.id}/reply`, { text: "sin script" });
  assert.equal(res.status, 303);
  assert.equal(res.location, `/panel/inbox/${c.id}?m=inbox.sent`);
  const page = (await p.request(res.location)).text;
  // The flash says it is queued, and still the thread opens at its newest message (the reply) with the box ready.
  assert.match(page, /Mensaje en cola/);
  const last = p.app.store.messagesOf(c.id).at(-1);
  assert.match(page, new RegExp(`<li class="msg msg-out[^"]*msg-latest" id="msg-${last.id}">`));
  assert.match(page, /<textarea id="reply-text"[^>]*autofocus>/);
  // Opened any other way, the box does not take the focus.
  assert.doesNotMatch((await p.request(`/panel/inbox/${c.id}`)).text, /<textarea id="reply-text"[^>]*autofocus/);
});

// ---------- a failed reply, sent again ----------

test("chat live: a reply that failed for good can be sent again; one that may have gone out cannot", async (t) => {
  const fetch = stubFetch([metaError(400, { code: 100, message: "The user is not available" }), new Error("socket hang up")]);
  const { p, c } = await setUp(t, { fetch });
  const refused = p.app.inbox.queueReply(c, "uno", "admin");
  await p.app.processor.tick();
  const unknown = p.app.inbox.queueReply(c, "dos", "admin");
  await p.app.processor.tick();
  const page = (await p.request(`/panel/inbox/${c.id}`)).text;
  // The button is there for the one Meta refused only, and works without the script (a form of its own).
  assert.match(page, new RegExp(`<button class="btn msg-retry" type="submit" form="retry-form" name="message" value="${refused}">Volver a enviar</button>`));
  assert.doesNotMatch(page, new RegExp(`value="${unknown}">Volver a enviar`));
  assert.match(page, new RegExp(`<form id="retry-form" method="post" action="/panel/inbox/${c.id}/retry" hidden>`));
  assert.deepEqual(RETRY_UNSAFE.includes(MAY_HAVE_BEEN_SENT), true);
  const again = (id, json = true) => p.request(`/panel/inbox/${c.id}/retry`, { method: "POST", form: { csrf: "x", message: String(id) }, headers: json ? JSON_HEADERS : {} });
  // With the token.
  const retry = async (id, json = true) => p.request(`/panel/inbox/${c.id}/retry`, { method: "POST", form: { csrf: await p.csrf(), message: String(id) }, headers: json ? JSON_HEADERS : {} });
  assert.equal((await again(refused)).status, 403);
  const no = await retry(unknown);
  assert.equal(no.status, 422);
  assert.equal(p.app.store.message(unknown).status, "failed");
  const yes = await retry(refused);
  assert.equal(yes.status, 200);
  assert.equal(JSON.parse(yes.text).message.status.kind, "queued");
  assert.equal(p.app.store.messagesOf(c.id).filter((m) => m.text === "uno").length, 1, "the same message, not a copy");
  await p.app.processor.tick();
  assert.equal(p.app.store.message(refused).status, "sent");
  // Sent already: nothing to send again.
  assert.equal((await retry(refused)).status, 422);
  // Without the script: back to the thread, with a word on how it went.
  assert.equal((await retry(unknown, false)).location, `/panel/inbox/${c.id}?e=inbox.retry`);
});

// ---------- an echo that was our own reply goes away from the pages ----------

test("chat live: an echo stored before the reply's answer is taken out of the open pages", async (t) => {
  const { p, c } = await setUp(t);
  const id = p.app.inbox.queueReply(c, "rápido", "admin");
  // Meta's echo of it comes before the answer to the send, with the id Meta will answer.
  ingest(p.app, event({ from: ACCOUNT, to: PERSON, at: p.app.clock.t, message: { mid: "mid_1", text: "rápido", is_echo: true } }));
  const echo = p.app.store.messagesOf(c.id).at(-1);
  assert.notEqual(echo.id, id);
  const mark = JSON.parse((await p.request(`/panel/inbox/${c.id}/messages?after=${echo.id}&since=0`)).text).mark;
  await p.app.processor.tick();
  const next = JSON.parse((await p.request(`/panel/inbox/${c.id}/messages?after=${echo.id}&since=${mark}`)).text);
  assert.deepEqual(next.gone, [echo.id]);
  assert.deepEqual(next.changed.map((v) => v.id), [id]);
});

// ---------- a long conversation, and where the unread ones start ----------

test("chat live: a long conversation opens with its newest 100, and the older ones come a page at a time", async (t) => {
  const p = await panel(t);
  await p.login();
  const at = p.app.clock.t - 60 * 60_000;
  for (let i = 0; i < 130; i++) ingest(p.app, dm(`m-${i}`, `mensaje ${i}`, at + i * 1000));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  p.app.store.markRead(c.id);
  ingest(p.app, dm("u-1", "sin leer uno", at + 200_000), dm("u-2", "sin leer dos", at + 201_000));
  const page = (await p.request(`/panel/inbox/${c.id}`)).text;
  const shown = [...page.matchAll(/<li class="msg [^"]*" id="msg-(\d+)">/g)].map((m) => Number(m[1]));
  assert.equal(shown.length, 100);
  const first = shown[0];
  assert.match(page, new RegExp(`<a class="btn btn-soft" href="/panel/inbox/${c.id}\\?before=${first}" data-older="/panel/inbox/${c.id}/messages" data-failed="[^"]+">Ver mensajes anteriores</a>`));
  // The line where the unread start, before the first of the two.
  assert.match(page, /<li class="thread-new" id="thread-new" tabindex="-1"><span>Nuevos<\/span><\/li>(<li class="thread-day">[^]*?<\/li>)?<li class="msg msg-in[^"]*" id="msg-\d+">\n<span class="msg-avatar" aria-hidden="true">\?<\/span><div class="msg-body">\n<p class="msg-who">[^]*?<p class="bubble">sin leer uno<\/p>/);
  // A link before the thread takes the focus to that line (the view alone moves to the newest message).
  assert.match(page, /<p class="sr-only skip-new"><a href="#thread-new">Ir a los mensajes nuevos<\/a><\/p>/);
  // Opened again, nothing is unread: no line.
  assert.doesNotMatch((await p.request(`/panel/inbox/${c.id}`)).text, /thread-new/);
  // The script asks for the older ones: 50 at a time, oldest first, and whether there are more.
  const older = JSON.parse((await p.request(`/panel/inbox/${c.id}/messages?before=${first}`)).text);
  assert.equal(older.messages.length, 32);
  assert.equal(older.older, false);
  assert.equal(older.messages.at(-1).body, "mensaje 31");
  // Without the script, the link opens them as a page, without the live updates of the newest part.
  const earlier = (await p.request(`/panel/inbox/${c.id}?before=${first}`)).text;
  assert.match(earlier, /mensaje 0</);
  assert.doesNotMatch(earlier, /data-thread=/);
  assert.match(earlier, /Ver los mensajes más recientes/);
});

test("chat live: the composer carries what the script needs to keep the window's time left current", async (t) => {
  const { p, c } = await setUp(t);
  p.app.clock.t += 60 * 60_000;
  await p.login();
  const page = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.match(page, /<span id="window-note" class="compose-window" data-age="\d+" data-human="1" data-open="Te quedan \{left\} para responder\." data-human-text="[^"]+" data-closed="[^"]+" data-duration="\{&quot;day&quot;:\{&quot;one&quot;:&quot;\{n\} día&quot;,&quot;other&quot;:&quot;\{n\} días&quot;\}[^"]*">/);
  assert.match(page, /<span data-window-text>Te quedan 2[23] h \d+ min para responder\./);
  assert.match(page, /<span id="reply-keys" class="hint" hidden>Ctrl o ⌘ \+ Intro envía/);
  // The contact's panel shows the same window as a bar, which the script keeps current too.
  assert.match(page, /<progress class="window-bar" max="86400000" value="\d+" aria-labelledby="h-panel-window" data-window-bar><\/progress>/);
  assert.match(page, /<button type="button" class="btn chat-new" data-one="1 mensaje nuevo" data-many="\{n\} mensajes nuevos" hidden>/);
  assert.match(page, /<p class="notice notice-warn live-down" data-live-down="Reconectando…[^"]*" role="status" hidden><\/p>/);
});

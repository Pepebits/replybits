import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { ACCOUNT } from "./helpers.js";
import { panel } from "./panel-helper.js";
import { HEARTBEAT_MS, PER_USER } from "../src/live.js";
import { IDLE_MS } from "../src/panel/auth.js";
import { convoItem, convoView, esc } from "../src/panel/views.js";
import { withRequest } from "../src/panel/strings/index.js";

const PERSON = "6000000000000001";
const OTHER = "6000000000000002";
const event = ({ from = PERSON, to = ACCOUNT, at, ...body }) => ({ sender: { id: from }, recipient: { id: to }, timestamp: at, ...body });
const delivery = (...events) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging: events }] });
const ingest = (app, ...events) => app.inbox.ingest(delivery(...events));
const dm = (mid, text, at, from = PERSON) => event({ from, at, message: { mid, text } });
const react = (mid, at) => event({ at, reaction: { mid, action: "react", reaction: "love", emoji: "❤️" } });

// A live stream as a browser holds it: the events read so far, parsed, and a way to wait for more.
async function stream(p, path = "/panel/events", browser = p) {
  const stop = new AbortController();
  const res = await fetch(p.base + path, { headers: { Cookie: browser.cookie() }, signal: stop.signal, redirect: "manual" });
  const out = { res, text: "", events: [], ended: false, close: () => stop.abort() };
  if (res.status !== 200) return out;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        out.text += decoder.decode(value, { stream: true });
        const blocks = out.text.split("\n\n");
        out.events = blocks
          .slice(0, -1)
          .map((b) => ({ event: b.match(/^event: (.+)$/m)?.[1] ?? null, data: b.match(/^data: (.+)$/m)?.[1] ?? null, raw: b }))
          .filter((e) => e.event)
          .map((e) => ({ ...e, data: JSON.parse(e.data) }));
      }
    } catch {
      // aborted
    }
    out.ended = true;
  })();
  out.until = async (ok, ms = 2000) => {
    const end = Date.now() + ms;
    while (!ok(out)) {
      if (Date.now() > end) throw new Error(`timed out; got ${JSON.stringify(out.text)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  return out;
}
const tick = () => new Promise((r) => setTimeout(r, 20));

test("live: the stream needs a session, says so with 204, and is closed to other sites", async (t) => {
  const p = await panel(t);
  const anon = await fetch(`${p.base}/panel/events`, { redirect: "manual" });
  assert.equal(anon.status, 204);
  assert.equal(await anon.text(), "");
  await p.login();
  const cross = await p.status("/panel/events", { headers: { "Sec-Fetch-Site": "cross-site" } });
  assert.notEqual(cross.status, 200);
});

test("live: the stream's headers, its first lines, and it never keeps the session alive", async (t) => {
  const p = await panel(t);
  await p.login();
  const seen = () => p.app.store.sessions(p.app.store.userByName("admin").id)[0].last_seen;
  const before = seen();
  p.app.clock.t += 60_000;
  const s = await stream(p);
  t.after(s.close);
  assert.equal(s.res.status, 200);
  assert.equal(s.res.headers.get("content-type"), "text/event-stream");
  assert.equal(s.res.headers.get("cache-control"), "no-store, no-transform");
  assert.equal(s.res.headers.get("x-accel-buffering"), "no");
  assert.match(s.res.headers.get("content-security-policy"), /default-src 'none'/);
  await s.until((x) => x.events.some((e) => e.event === "state"));
  assert.match(s.text, /^retry: \d+\n\n/);
  assert.deepEqual(s.events[0], { event: "ready", data: { heartbeat: HEARTBEAT_MS }, raw: s.events[0].raw });
  assert.deepEqual(Object.keys(s.events.find((e) => e.event === "state").data).sort(), ["changed", "latest", "unread"]);
  assert.equal(seen(), before, "the stream does not count as using the session");
  // Nor do the JSON endpoints the page asks next.
  assert.equal((await p.request("/panel/inbox/rows")).status, 200);
  assert.equal((await p.request("/panel/inbox/state")).status, 200);
  assert.equal(seen(), before);
});

test("live: a new message, a reaction and the unread number go down the stream as ids and counts only", async (t) => {
  const p = await panel(t);
  await p.login();
  const at = p.app.clock.t;
  ingest(p.app, dm("in-1", "hola, esto es privado", at));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  p.app.live.check();
  const s = await stream(p);
  t.after(s.close);
  await s.until((x) => x.events.some((e) => e.event === "state"));
  ingest(p.app, dm("in-2", "texto secreto", at + 1000));
  p.app.live.check();
  await s.until((x) => x.events.some((e) => e.event === "unread"));
  const msg = s.events.find((e) => e.event === "message");
  assert.deepEqual(Object.keys(msg.data).sort(), ["conversation", "id"]);
  assert.equal(msg.data.conversation, c.id);
  assert.ok(s.events.some((e) => e.event === "conversations"));
  assert.deepEqual(s.events.find((e) => e.event === "unread").data, { count: 1 });
  // Nothing anyone wrote, no name, no account travels in the stream.
  for (const word of ["hola", "secreto", "privado", PERSON, ACCOUNT, "admin"]) assert.equal(s.text.includes(word), false, word);
  // A reaction changes a message already there: its id again.
  const id = msg.data.id;
  ingest(p.app, react("in-2", at + 2000));
  p.app.live.check();
  await s.until((x) => x.events.filter((e) => e.event === "message").length >= 2);
  assert.equal(s.events.filter((e) => e.event === "message").at(-1).data.id, id);
  // The webhook path pokes the check by itself: no need to wait for the next second.
  const n = s.events.length;
  const body = JSON.stringify(delivery(dm("in-3", "otro", at + 3000)));
  const { createHmac } = await import("node:crypto");
  const sig = `sha256=${createHmac("sha256", "test-app-secret-0123456789").update(body).digest("hex")}`;
  assert.equal((await fetch(`${p.base}/webhook`, { method: "POST", body, headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig } })).status, 200);
  await s.until((x) => x.events.length > n && x.events.slice(n).some((e) => e.event === "message"));
});

test("live: the menu's number leaves out the conversation open and in sight, in the stream and in the old check", async (t) => {
  const p = await panel(t);
  await p.login();
  const at = p.app.clock.t;
  ingest(p.app, dm("a-1", "uno", at), dm("b-1", "dos", at, OTHER));
  const a = p.app.store.contactByUser(ACCOUNT, PERSON);
  p.app.live.check();
  const open = await stream(p, `/panel/events?open=${a.id}`);
  const elsewhere = await stream(p);
  t.after(open.close);
  t.after(elsewhere.close);
  await open.until((x) => x.events.some((e) => e.event === "state"));
  await elsewhere.until((x) => x.events.some((e) => e.event === "state"));
  assert.equal(open.events.find((e) => e.event === "state").data.unread, 1);
  assert.equal(elsewhere.events.find((e) => e.event === "state").data.unread, 2);
  ingest(p.app, dm("a-2", "otra vez", at + 1000));
  p.app.live.check();
  await open.until((x) => x.events.some((e) => e.event === "unread"));
  await elsewhere.until((x) => x.events.some((e) => e.event === "unread"));
  assert.equal(open.events.find((e) => e.event === "unread").data.count, 1);
  assert.equal(elsewhere.events.find((e) => e.event === "unread").data.count, 2);
  // The polling fallback asks the same way.
  assert.equal(JSON.parse((await p.request(`/panel/inbox/state?open=${a.id}`)).text).unread, 1);
  assert.equal(JSON.parse((await p.request("/panel/inbox/state")).text).unread, 2);
  // The open conversation's script asks for its new messages as read: then nobody counts it.
  assert.equal(JSON.parse((await p.request(`/panel/inbox/${a.id}/messages?after=0`)).text).messages.length, 2);
  assert.ok(p.app.store.contact(a.id).unread > 0, "without read=1 nothing is marked read");
  await p.request(`/panel/inbox/${a.id}/messages?after=0&read=1`);
  assert.equal(p.app.store.contact(a.id).unread, 0);
  const cross = await p.request(`/panel/inbox/${a.id}/messages?after=0&read=1`, { headers: { "Sec-Fetch-Site": "cross-site" } });
  assert.notEqual(cross.status, 500);
  p.app.live.check();
  await elsewhere.until((x) => x.events.filter((e) => e.event === "unread").at(-1)?.data.count === 1);
});

test("live: at the cap a new stream replaces the user's oldest one, which is told so; a closed one is let go", async (t) => {
  const p = await panel(t);
  await p.login();
  const open = [];
  for (let i = 0; i < PER_USER; i++) {
    const s = await stream(p);
    open.push(s);
    await s.until((x) => x.events.length > 0);
  }
  assert.equal(p.app.live.count(), PER_USER);
  // Tabs that reconnect at once are never refused: the newest takes the place of the oldest.
  const newest = await stream(p);
  assert.equal(newest.res.status, 200);
  await open[0].until((x) => x.ended && x.events.some((e) => e.event === "replaced"));
  assert.equal(p.app.live.count(), PER_USER);
  assert.equal(open[1].ended, false);
  assert.ok(p.app.logs().some((l) => l.event === "live" && l.decision === "replace"));
  assert.ok(!p.app.logs().some((l) => l.event === "live" && l.decision === "reject"));
  // Another user still gets theirs, and is not counted with the first one.
  p.addUser("eva", "editor");
  const eva = p.as("eva");
  await eva.login("eva-password-123", {}, { twoStep: false });
  const hers = await stream(p, "/panel/events", eva);
  assert.equal(hers.res.status, 200);
  assert.equal(p.app.live.countOf(p.app.store.userByName("admin").id), PER_USER);
  hers.close();
  newest.close();
  for (const s of open) s.close();
  for (let i = 0; i < 100 && p.app.live.count() > 0; i++) await tick();
  assert.equal(p.app.live.count(), 0);
});

test("live: a stream whose reader stopped taking data is closed after two heartbeats, a healthy one stays", async () => {
  const { createLive } = await import("../src/live.js");
  const { EventEmitter } = await import("node:events");
  const store = { inboxState: () => ({ latest: 0, changed: 0, unread: 0 }), inboxMark: () => "", countsUnread: () => false };
  const lines = [];
  const live = createLive({ store, log: (event, f) => lines.push({ event, ...f }) });
  // A response whose socket takes nothing more once `full` is set, as one to a laptop that went to sleep.
  const fake = () => {
    const res = new EventEmitter();
    Object.assign(res, { full: false, writableEnded: false, destroyed: false, writableLength: 0, writeHead() {}, write() { return !this.full; }, end() { this.writableEnded = true; } });
    return res;
  };
  const dead = fake();
  const ok = fake();
  live.open({ req: new EventEmitter(), res: dead, session: { idHash: "a", userId: 1 } });
  live.open({ req: new EventEmitter(), res: ok, session: { idHash: "b", userId: 1 } });
  dead.full = true;
  live.beatAll(); // the ping that does not go through: blocked from now on
  live.beatAll();
  assert.equal(live.count(), 2);
  live.beatAll();
  assert.equal(live.count(), 1);
  assert.equal(dead.writableEnded, true);
  assert.equal(ok.writableEnded, false);
  assert.ok(lines.some((l) => l.reason === "stalled"));
  // A write that throws (a socket already torn down) closes the stream too.
  ok.write = () => {
    throw new Error("EPIPE");
  };
  live.beatAll();
  assert.equal(live.count(), 0);
  live.closeAll();
});

test("live: the stream ends with its session: sign-out and expiry", async (t) => {
  const p = await panel(t);
  await p.login();
  const s1 = await stream(p);
  await s1.until((x) => x.events.length > 0);
  await p.post("/panel/logout");
  await s1.until((x) => x.ended);
  await p.login();
  const s2 = await stream(p);
  await s2.until((x) => x.events.length > 0);
  // The idle time passes: the next check closes it, and sends it nothing first.
  p.app.clock.t += IDLE_MS + 1000;
  ingest(p.app, dm("late", "tarde", p.app.clock.t));
  p.app.live.check();
  await s2.until((x) => x.ended);
  assert.equal(s2.events.some((e) => e.event === "message"), false);
  assert.equal(p.app.live.count(), 0);
});

test("live: the conversation list as JSON, for the inbox and for the list beside a conversation", async (t) => {
  const p = await panel(t);
  await p.login();
  ingest(p.app, dm("a-1", "<b>uno</b>", p.app.clock.t), dm("b-1", "dos", p.app.clock.t + 1, OTHER));
  const a = p.app.store.contactByUser(ACCOUNT, PERSON);
  const page = JSON.parse((await p.request("/panel/inbox/rows")).text);
  assert.equal(page.rows.length, 2);
  assert.equal(page.total, "2 conversaciones");
  assert.deepEqual(Object.keys(page.rows[0]).sort(), ["closed", "count", "current", "id", "initials", "last", "name", "never", "simulated", "tint", "unread", "when", "you"]);
  assert.equal(page.rows.find((r) => r.id === a.id).last, "<b>uno</b>");
  const side = JSON.parse((await p.request(`/panel/inbox/rows?side=1&current=${a.id}`)).text);
  assert.equal(side.rows.find((r) => r.id === a.id).current, true);
  // The pages carry what the script needs.
  const list = (await p.request("/panel/inbox")).text;
  assert.match(list, /<div class="convos-live" data-rows="\/panel\/inbox\/rows">/);
  assert.match(list, /<nav id="side-nav" aria-label="[^"]+" data-events="\/panel\/events" data-alive="\/panel\/session\/alive" data-idle="\d+" data-unread-label="conversaciones sin leer">/);
  const thread = (await p.request(`/panel/inbox/${a.id}`)).text;
  assert.match(thread, new RegExp(`data-rows="/panel/inbox/rows\\?side=1&amp;current=${a.id}"`));
  // Every other page has the stream too, for the menu's number.
  assert.match((await p.request("/panel/automations")).text, /data-events="\/panel\/events"/);
});

// The list's markup exists twice, as the thread's does: written by the server, built by panel.js from the JSON.
test("live: the script builds a conversation of the list with the same markup the server writes", () => {
  const source = readFileSync(new URL("../src/panel/assets/panel.js", import.meta.url), "utf8");
  const part = source.match(/\/\/ <convo-builder>([\s\S]*?)\/\/ <\/convo-builder>/)[1];
  const build = runInNewContext(`${part}\nbuildConvo;`, {});
  const node = (tag) => ({
    tag,
    attrs: new Map(),
    children: [],
    set className(v) {
      this.attrs.set("class", v);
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
  const out = (n) => (n.text != null ? esc(n.text) : `<${n.tag}${[...n.attrs].map(([k, v]) => ` ${k}="${esc(v)}"`).join("")}>${n.children.map(out).join("")}</${n.tag}>`);
  const tidy = (s) => s.replace(/>\s+</g, "><");
  const at = Date.UTC(2026, 10, 29, 12);
  const cases = [
    [{ id: 1, user_id: PERSON, username: "ana", unread: 2, closed: 0, simulated: 0, last_at: at }, { direction: "in", kind: "text", text: '<i>hola</i> & "tú"' }, 1],
    [{ id: 2, user_id: OTHER, username: null, unread: 0, closed: 1, simulated: 1, last_at: at }, { direction: "out", kind: "photo", text: null }, null],
    [{ id: 3, user_id: OTHER, username: "b", unread: 0, closed: 0, simulated: 0, last_at: at }, null, null],
  ];
  withRequest({ lang: "en" }, () => {
    for (const [c, m, current] of cases) {
      const v = JSON.parse(JSON.stringify(convoView(c, m, current)));
      assert.equal(tidy(out(build(doc, v))), tidy(convoItem(v).toString()), `conversation ${c.id}`);
    }
  });
  const read = new Set([...part.matchAll(/\bv\.(\w+)/g)].map((x) => x[1]));
  const sent = new Set(Object.keys(withRequest({ lang: "es" }, () => convoView(cases[0][0], cases[0][1]))));
  assert.deepEqual([...read].sort(), [...sent].sort());
});

// Where EventSource does not exist, the inbox page asks /inbox/state every 5 seconds.
test("live: without EventSource the inbox goes back to asking now and then", async () => {
  const source = readFileSync(new URL("../src/panel/assets/panel.js", import.meta.url), "utf8");
  const asked = [];
  const intervals = [];
  const el = (data = {}) => ({ dataset: data, hidden: true, querySelector: () => null, querySelectorAll: () => [], closest: () => null, setAttribute() {}, addEventListener() {}, append() {}, replaceChildren() {} });
  const nav = el({ events: "/panel/events", unreadLabel: "sin leer" });
  const live = el({ live: "/panel/inbox/state", latest: "0", changed: "0" });
  const thread = el({ thread: "/panel/inbox/7/messages", convo: "7", after: "0" });
  const document = {
    documentElement: { lang: "es", dataset: {} },
    hidden: false,
    forms: [],
    querySelector: (sel) => (sel === "[data-live]" ? live : sel === "[data-thread]" ? thread : null),
    querySelectorAll: () => [],
    getElementById: (id) => (id === "side-nav" ? nav : null),
    addEventListener() {},
    createElement: () => el(),
  };
  const context = {
    document,
    window: { addEventListener() {} },
    location: { pathname: "/panel/inbox/7", hash: "", search: "" },
    CSS: { supports: () => true },
    HTMLButtonElement: { prototype: { commandForElement: null } },
    HTMLDialogElement: { prototype: { closedBy: "" } },
    HTMLElement: function () {},
    HTMLFormElement: function () {},
    Intl,
    TextEncoder,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => intervals.push(ms),
    clearInterval() {},
    fetch: async (url) => {
      asked.push(url);
      return { ok: true, json: async () => ({ latest: 0, changed: 0, unread: 0, messages: [], more: false }) };
    },
  };
  runInNewContext(source, context);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(asked, ["/panel/inbox/state?open=7"]);
  assert.deepEqual(intervals, [5000]);
});

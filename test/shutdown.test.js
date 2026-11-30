import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT, commentPayload, makeApp, metaError } from "./helpers.js";

// A stop or a crash between Meta taking a message and the service writing it down must never send it again.

const PERSON = "6000000000000001";
const RULES = {
  rules: [
    { name: "demo", keywords: ["DEMO"], media_id: "all", dm_text: "Hola https://example.test/demo" },
    { name: "precio", trigger: "dm", keywords: ["PRECIO"], dm_text: "Precios" },
  ],
};
const delivery = (mid, text, at) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging: [{ sender: { id: PERSON }, recipient: { id: ACCOUNT }, timestamp: at, message: { mid, text } }] }] });
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const settle = () => new Promise((r) => setImmediate(r));

// A Meta that holds every message until the test lets it answer. `sends` counts what reached it.
function slowMeta() {
  const sends = [];
  const waiting = [];
  const fetch = async (url, init = {}) => {
    if (String(url).includes("/messages")) {
      sends.push(JSON.parse(init.body));
      await new Promise((r) => waiting.push(r));
      return json({ recipient_id: PERSON, message_id: `mid-${sends.length}` });
    }
    return json({ id: "x" });
  };
  return { fetch, sends, answer: () => waiting.splice(0).forEach((r) => r()), waiting: () => waiting.length };
}
const quickMeta = (sends) => async (url, init = {}) => {
  if (String(url).includes("/messages")) {
    sends.push(JSON.parse(init.body));
    return json({ recipient_id: PERSON, message_id: `again-${sends.length}` });
  }
  return json({ id: "x" });
};
function tempDb(t) {
  const dir = mkdtempSync(join(tmpdir(), "rb-stop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "replybits.sqlite");
}
// The three kinds of message the queue sends first: a private reply to a comment, a message set off by a message, and
// a reply typed in the inbox.
const KINDS = {
  comment: (app) => app.processor.ingest(commentPayload({ id: "c-1", text: "DEMO" })),
  dm: (app) => app.inbox.ingest(delivery("in-1", "PRECIO", app.clock.t)),
  reply: (app) => {
    app.inbox.ingest(delivery("in-1", "hola", app.clock.t));
    app.inbox.queueReply(app.store.contactByUser(ACCOUNT, PERSON), "a mano", "admin");
  },
};
const rowOf = (app, kind) => {
  if (kind === "reply") {
    const m = app.store.messagesOf(app.store.contactByUser(ACCOUNT, PERSON).id).find((x) => x.text === "a mano");
    return [m.status, m.error];
  }
  const r = app.store.search({}).rows.find((x) => (kind === "comment" ? x.comment_id === "c-1" : x.trigger === "dm"));
  return [r.status, r.error];
};

for (const kind of Object.keys(KINDS)) {
  test(`shutdown: the database closes while a ${kind} is on its way; after the restart it is never sent again`, async (t) => {
    const dbPath = tempDb(t);
    const meta = slowMeta();
    const a = makeApp({ dbPath, rules: RULES, fetch: meta.fetch });
    KINDS[kind](a);
    await settle();
    const turn = a.processor.tick();
    while (!meta.waiting()) await settle();
    // What index.js did before: the store closed, then Meta answers 200.
    a.store.close();
    meta.answer();
    await turn.catch(() => {});
    assert.equal(meta.sends.length, 1);
    // The next start.
    const b = makeApp({ dbPath, rules: RULES, fetch: quickMeta(meta.sends) });
    await b.processor.tick();
    b.clock.t += 2 * 60 * 60_000;
    await b.processor.tick();
    assert.equal(meta.sends.length, 1, "one message to Meta for one trigger");
    assert.deepEqual(rowOf(b, kind), ["failed", "may_have_been_sent"]);
    assert.ok(b.logs().some((l) => l.event === "queue" && l.reason === "may_have_been_sent"));
    b.store.close();
  });

  test(`shutdown: the process dies (kill -9) while a ${kind} is on its way; the next start never sends it again`, async (t) => {
    const dbPath = tempDb(t);
    const meta = slowMeta();
    const a = makeApp({ dbPath, rules: RULES, fetch: meta.fetch });
    KINDS[kind](a);
    await settle();
    a.processor.tick();
    while (!meta.waiting()) await settle();
    // Nothing more from the first process: its answer never gets written. Another one opens the same file.
    const b = makeApp({ dbPath, rules: RULES, fetch: quickMeta(meta.sends) });
    b.processor.failClaims();
    await b.processor.tick();
    assert.equal(meta.sends.length, 1);
    assert.deepEqual(rowOf(b, kind), ["failed", "may_have_been_sent"]);
    b.store.close();
  });
}

test("shutdown: a clean stop waits for the message being sent, writes it down and starts nothing new", async (t) => {
  const meta = slowMeta();
  const app = makeApp({ dbPath: tempDb(t), rules: RULES, fetch: meta.fetch });
  app.processor.ingest(commentPayload({ id: "c-1", text: "DEMO" }));
  app.processor.ingest(commentPayload({ id: "c-2", text: "DEMO", userId: "u2" }));
  const turn = app.processor.tick();
  while (!meta.waiting()) await settle();
  const stopped = app.processor.stop(5000);
  setTimeout(meta.answer, 20);
  assert.equal(await stopped, true);
  await turn;
  assert.equal(meta.sends.length, 1);
  assert.equal(app.store.get("c-1").status, "sent");
  // The second comment waits for the next start, untouched.
  assert.equal(app.store.get("c-2").status, "queued");
  await app.processor.tick();
  assert.equal(meta.sends.length, 1);
  app.store.close();
});

test("shutdown: a stop does not wait past its bound; what was on its way is marked at the next start", async (t) => {
  const dbPath = tempDb(t);
  const meta = slowMeta();
  const a = makeApp({ dbPath, rules: RULES, fetch: meta.fetch });
  a.processor.ingest(commentPayload({ id: "c-1", text: "DEMO" }));
  a.processor.tick();
  while (!meta.waiting()) await settle();
  assert.equal(await a.processor.stop(30), false);
  a.store.close();
  meta.answer();
  const b = makeApp({ dbPath, rules: RULES, fetch: quickMeta(meta.sends) });
  await b.processor.tick();
  assert.equal(meta.sends.length, 1);
  assert.deepEqual([b.store.get("c-1").status, b.store.get("c-1").error], ["failed", "may_have_been_sent"]);
  b.store.close();
});

test("shutdown: a message Meta refused for its token is not taken any more and goes out once the token works", async () => {
  let refuse = true;
  const sends = [];
  const fetch = async (url, init = {}) => {
    if (String(url).includes("/messages")) {
      sends.push(1);
      if (refuse) return metaError(401, { code: 190, message: "Invalid OAuth access token" });
      return json({ recipient_id: PERSON, message_id: "m1" });
    }
    return json({ id: "x" });
  };
  const app = makeApp({ rules: RULES, fetch });
  app.processor.ingest(commentPayload({ id: "c-1", text: "DEMO" }));
  await app.processor.tick();
  assert.equal(app.store.get("c-1").status, "queued");
  refuse = false;
  app.clock.t += 11 * 60_000;
  await app.processor.tick();
  assert.equal(app.store.get("c-1").status, "sent");
  assert.equal(sends.length, 2);
});

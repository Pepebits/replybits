import { test } from "node:test";
import assert from "node:assert/strict";
import { MetaError, classify, createMeta, mayHaveArrived } from "../src/meta.js";
import { ACCOUNT, commentPayload, makeApp, metaError, stubFetch } from "./helpers.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const PERSON = "6000000000000001";
const page = (status, text = "Too many requests") => new Response(`<html><body><h1>${text}</h1></body></html>`, { status, headers: { "Content-Type": "text/html" } });
const dmIn = (app, mid = "in-1", text = "PRECIO") => app.inbox.ingest({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging: [{ sender: { id: PERSON }, recipient: { id: ACCOUNT }, timestamp: app.clock.t, message: { mid, text } }] }] });
const settle = () => new Promise((r) => setImmediate(r));

test("meta errors: each answer is classified, and a gateway's error on a message counts as possibly sent", () => {
  const cases = [
    [new MetaError(429, undefined), "hold"],
    [new MetaError(429, { code: 4, message: "Application request limit reached" }), "hold"],
    [new MetaError(400, { code: 17, message: "User request limit reached" }), "hold"],
    [new MetaError(400, { code: 32, message: "Page request limit reached" }), "hold"],
    [new MetaError(400, { code: 613, message: "Calls to this api have exceeded the rate limit" }), "retry"],
    [new MetaError(400, { code: 368, message: "The action attempted has been deemed abusive or is otherwise disallowed" }), "blocked"],
    [new MetaError(408, undefined), "retry"],
    [new MetaError(403, undefined), "unclear"],
    [new MetaError(400, undefined), "unclear"],
    [new MetaError(502, undefined), "retry"],
    [new MetaError(500, { code: 2, message: "Service temporarily unavailable" }), "retry"],
    [new MetaError(400, { code: 190, message: "Error validating access token" }), "auth"],
    [new MetaError(400, { code: 100, message: "Invalid parameter" }), "fatal"],
    [new MetaError(400, { code: 10, message: "This message is sent outside of allowed window" }), "fatal"],
    [new TypeError("fetch failed"), "retry"],
  ];
  for (const [err, kind] of cases) assert.equal(classify(err), kind, `${err.message}`);
  // A message: only no answer at all, or a 5xx that is not Meta's own, may have gone out.
  assert.equal(mayHaveArrived(new TypeError("fetch failed")), true);
  assert.equal(mayHaveArrived(new MetaError(502, undefined)), true);
  assert.equal(mayHaveArrived(new MetaError(504, undefined)), true);
  for (const e of [new MetaError(500, { code: 2, message: "x" }), new MetaError(429, undefined), new MetaError(408, undefined), new MetaError(403, undefined), new MetaError(400, { code: 368, message: "x" })]) assert.equal(mayHaveArrived(e), false, e.message);
});

test("meta errors: an answer that is not Meta's JSON keeps the start of its text, without the markup", async () => {
  const meta = createMeta({ fetch: async () => page(429, "Slow down please") });
  await assert.rejects(meta.sendMessage("IGx", ACCOUNT, PERSON, "hola"), (e) => e instanceof MetaError && e.status === 429 && e.code === null && /request failed \(Slow down please\)/.test(e.message) && !e.message.includes("<"));
});

test("meta errors: a 429 holds the account and the private reply goes out after it, once", async () => {
  const fetch = stubFetch([page(429)]);
  const app = makeApp({ fetch });
  app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  app.processor.ingest(commentPayload({ id: "c2", text: "DEMO", userId: "u2" }));
  await app.processor.tick();
  assert.equal(app.store.get("c1").status, "queued");
  assert.equal(fetch.messages().length, 1, "the hold stops the second one too");
  assert.ok(app.processor.heldUntil(ACCOUNT) > app.clock.t);
  app.clock.t += HOUR;
  await app.processor.tick();
  assert.deepEqual([app.store.get("c1").status, app.store.get("c2").status], ["sent", "sent"]);
  assert.equal(fetch.messages().length, 3);
});

test("meta errors: a temporary block (368) stops the account for an hour, then the message goes out", async () => {
  const fetch = stubFetch([metaError(400, { code: 368, message: "The action attempted has been deemed abusive" })]);
  const app = makeApp({ fetch });
  app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  app.processor.ingest(commentPayload({ id: "c2", text: "DEMO", userId: "u2" }));
  await app.processor.tick();
  assert.equal(app.store.get("c1").status, "queued");
  assert.equal(app.processor.heldUntil(ACCOUNT), app.clock.t + HOUR);
  assert.ok(app.logs().some((l) => l.event === "dm" && l.reason === "blocked" && l.level === "error"));
  app.clock.t += 30 * MIN;
  await app.processor.tick();
  assert.equal(fetch.messages().length, 1, "nothing during the block");
  app.clock.t += 31 * MIN;
  await app.processor.tick();
  assert.deepEqual([app.store.get("c1").status, app.store.get("c2").status], ["sent", "sent"]);
});

test("meta errors: an answer without Meta's error is tried a few times, then given up", async () => {
  const fetch = stubFetch([page(403, "Forbidden"), page(403, "Forbidden"), page(403, "Forbidden"), page(403, "Forbidden")]);
  const app = makeApp({ fetch });
  app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  for (let i = 0; i < 6; i++) {
    await app.processor.tick();
    app.clock.t += HOUR;
  }
  assert.equal(fetch.messages().length, 3);
  const row = app.store.get("c1");
  assert.equal(row.status, "failed");
  assert.match(row.error, /instagram 403: request failed \(Forbidden\)/);
});

test("meta errors: a message that got a gateway's 502 may have gone out and is never sent again; a 429 or a 408 is retried", async () => {
  const rules = { rules: [{ name: "precio", trigger: "dm", keywords: ["PRECIO"], dm_text: "Precios" }] };
  {
    const fetch = stubFetch([page(502, "Bad gateway")]);
    const app = makeApp({ fetch, rules });
    dmIn(app);
    await settle();
    await app.processor.tick();
    app.clock.t += HOUR;
    await app.processor.tick();
    assert.equal(fetch.messages().length, 1);
    const row = app.store.search({}).rows.find((r) => r.trigger === "dm");
    assert.deepEqual([row.status, row.error], ["failed", "may_have_been_sent"]);
  }
  for (const answer of [page(429), page(408, "Request timeout")]) {
    const fetch = stubFetch([answer]);
    const app = makeApp({ fetch, rules });
    dmIn(app);
    await settle();
    await app.processor.tick();
    app.clock.t += 10 * MIN;
    await app.processor.tick();
    assert.equal(fetch.messages().length, 2);
    assert.equal(app.store.search({}).rows.find((r) => r.trigger === "dm").status, "sent");
  }
  // A reply typed in the inbox: the same.
  {
    const fetch = stubFetch([page(429), page(504, "Gateway timeout")]);
    const app = makeApp({ fetch, rules: { rules: [] } });
    dmIn(app, "in-1", "hola");
    const c = app.store.contactByUser(ACCOUNT, PERSON);
    app.inbox.queueReply(c, "a mano", "admin");
    await app.processor.tick();
    app.clock.t += 10 * MIN;
    await app.processor.tick();
    app.clock.t += HOUR;
    await app.processor.tick();
    assert.equal(fetch.messages().length, 2);
    const m = app.store.messagesOf(c.id).find((x) => x.text === "a mano");
    assert.deepEqual([m.status, m.error], ["failed", "may_have_been_sent"]);
  }
});

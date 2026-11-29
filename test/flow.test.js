import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { sign } from "../src/signature.js";
import { makeState } from "../src/server.js";
import { ACCOUNT, IG_TOKEN, SECRET, UNIFIED_TOKEN, commentPayload, makeApp, metaError, stubFetch } from "./helpers.js";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

async function deliver(app, payload) {
  const queued = app.processor.ingest(payload);
  await app.processor.tick();
  return queued;
}

test("a matching comment gets one private reply and one public reply (Unified login token)", async () => {
  const app = makeApp();
  await deliver(app, commentPayload({ id: "c1", text: "quiero la demo!" }));
  const [dm, reply] = app.fetch.calls;
  assert.equal(app.fetch.calls.length, 2);
  assert.equal(dm.url, `https://graph.facebook.com/v26.0/${ACCOUNT}/messages`);
  assert.equal(dm.method, "POST");
  assert.equal(dm.headers.Authorization, `Bearer ${UNIFIED_TOKEN}`);
  assert.deepEqual(dm.body, { recipient: { comment_id: "c1" }, message: { text: "Hola. Tu demo: https://example.test/demo" } });
  assert.equal(reply.url, `https://graph.facebook.com/v26.0/c1/replies?message=Te+lo+envio+por+privado`);
  assert.equal(app.store.get("c1").status, "sent");
  assert.deepEqual(app.logs().filter((l) => l.event === "dm").map((l) => l.decision), ["sent"]);
});

test("an Instagram login token goes to graph.instagram.com/me", async () => {
  const app = makeApp({ env: { accessToken: IG_TOKEN } });
  await deliver(app, commentPayload());
  assert.equal(app.fetch.calls[0].url, "https://graph.instagram.com/v26.0/me/messages");
  assert.equal(app.fetch.calls[1].url, "https://graph.instagram.com/v26.0/c1/replies?message=Te+lo+envio+por+privado");
});

test("dedupe: a re-delivered webhook never sends twice", async () => {
  const app = makeApp();
  await deliver(app, commentPayload({ id: "c1" }));
  await deliver(app, commentPayload({ id: "c1" }));
  await deliver(app, commentPayload({ id: "c1", key: "comment_id" }));
  assert.equal(app.fetch.messages().length, 1);
  assert.equal(app.logs().filter((l) => l.reason === "duplicate_delivery").length, 2);
});

test("dedupe also holds while the first delivery is still queued", async () => {
  const app = makeApp();
  assert.equal(app.processor.ingest(commentPayload({ id: "c1" })), 1);
  assert.equal(app.processor.ingest(commentPayload({ id: "c1" })), 0);
  await app.processor.tick();
  assert.equal(app.fetch.messages().length, 1);
});

test("the account's own comments are never answered", async () => {
  const app = makeApp();
  await deliver(app, commentPayload({ id: "own1", userId: ACCOUNT, username: "myshop", text: "DEMO" }));
  assert.equal(app.fetch.calls.length, 0);
  assert.equal(app.store.get("own1"), null);
  assert.equal(app.logs().at(-1).reason, "own_comment");
});

test("comments without the keyword, or on another post, are ignored", async () => {
  const app = makeApp();
  await deliver(app, commentPayload({ id: "c1", text: "demos" }));
  await deliver(app, commentPayload({ id: "c2", text: "guia", mediaId: "MEDIA_2" }));
  assert.equal(app.fetch.calls.length, 0);
  assert.equal(app.store.get("c1").status, "ignored");
  await deliver(app, commentPayload({ id: "c3", text: "la GUÍA", mediaId: "MEDIA_1" }));
  assert.equal(app.fetch.messages().length, 1);
  assert.equal(app.fetch.messages()[0].body.message.text, "La guia: https://example.test/demo");
  assert.equal(app.fetch.calls.length, 1); // that rule has no public reply
});

test("cooldown: one DM per user per rule within N days, when the rule asks for it", async () => {
  const app = makeApp();
  await deliver(app, commentPayload({ id: "c1", text: "guia", mediaId: "MEDIA_1", userId: "u1" }));
  await deliver(app, commentPayload({ id: "c2", text: "guia", mediaId: "MEDIA_1", userId: "u1" }));
  await deliver(app, commentPayload({ id: "c3", text: "guia", mediaId: "MEDIA_1", userId: "u2" }));
  assert.equal(app.fetch.messages().length, 2);
  assert.equal(app.store.get("c2").status, "repeat");
  app.clock.t += 31 * DAY;
  await deliver(app, commentPayload({ id: "c4", text: "guia", mediaId: "MEDIA_1", userId: "u1" }));
  assert.equal(app.fetch.messages().length, 3);
  // The "demo" rule has no cooldown: one DM per comment.
  await deliver(app, commentPayload({ id: "d1", userId: "u1" }));
  await deliver(app, commentPayload({ id: "d2", userId: "u1" }));
  assert.equal(app.fetch.messages().length, 5);
});

test("dry run: logs what it would send and never calls Meta", async () => {
  const app = makeApp({ env: { dryRun: true } });
  await deliver(app, commentPayload({ id: "c1" }));
  await deliver(app, commentPayload({ id: "c1" }));
  await app.tokens.refreshIfDue();
  assert.equal(app.fetch.calls.length, 0);
  assert.equal(app.store.get("c1").status, "dry_run");
  const line = app.logs().find((l) => l.decision === "dry_run");
  assert.equal(line.would_send, "Hola. Tu demo: https://example.test/demo");
  assert.equal(line.would_reply, "Te lo envio por privado");
  assert.equal(app.logs().filter((l) => l.decision === "dry_run").length, 1);
});

test("retry: a 5xx and a network error are retried with backoff, then it goes out once", async () => {
  const fetch = stubFetch([metaError(500, { code: 2, message: "Service temporarily unavailable" }), new TypeError("fetch failed")]);
  const app = makeApp({ fetch });
  await deliver(app, commentPayload({ id: "c1" }));
  assert.equal(fetch.messages().length, 1);
  assert.equal(app.store.get("c1").status, "queued");
  assert.equal(app.store.get("c1").retry_at, app.clock.t + 2 * MIN);

  app.clock.t += MIN; // too early
  await app.processor.tick();
  assert.equal(fetch.messages().length, 1);

  app.clock.t += MIN;
  await app.processor.tick(); // second try: network error, wait 4 minutes
  assert.equal(fetch.messages().length, 2);
  assert.equal(app.store.get("c1").attempts, 2);

  app.clock.t += 4 * MIN;
  await app.processor.tick();
  assert.equal(fetch.messages().length, 3);
  assert.equal(app.store.get("c1").status, "sent");
  assert.deepEqual(app.logs().filter((l) => l.event === "dm").map((l) => l.decision), ["retry", "retry", "sent"]);
  assert.equal(fetch.calls.filter((c) => c.url.includes("/replies")).length, 1); // the public reply only after the DM

  app.clock.t += 60 * MIN;
  await app.processor.tick();
  assert.equal(fetch.messages().length, 3);
});

test("no retry when Meta refuses for good", async () => {
  const fetch = stubFetch([metaError(400, { code: 100, message: "Invalid parameter: comment was deleted" })]);
  const app = makeApp({ fetch });
  await deliver(app, commentPayload({ id: "c1" }));
  app.clock.t += DAY;
  await app.processor.tick();
  assert.equal(fetch.calls.length, 1);
  assert.equal(app.store.get("c1").status, "failed");
});

test("rate limit: Meta's code 4 stops every send for a while, then the queue drains", async () => {
  const fetch = stubFetch([metaError(400, { code: 4, message: "Application request limit reached" })]);
  const app = makeApp({ fetch });
  app.processor.ingest(commentPayload({ id: "c1" }));
  app.processor.ingest(commentPayload({ id: "c2", userId: "u2" }));
  await app.processor.tick();
  assert.equal(fetch.messages().length, 1); // c2 was not even tried
  assert.equal(app.processor.heldUntil(), app.clock.t + 5 * MIN);
  app.clock.t += 5 * MIN + 1;
  await app.processor.tick();
  assert.deepEqual([app.store.get("c1").status, app.store.get("c2").status], ["sent", "sent"]);
});

test("hourly budget: the rest waits for the next hour", async () => {
  const app = makeApp({ env: { hourlyBudget: 2 } });
  for (const n of [1, 2, 3]) app.processor.ingest(commentPayload({ id: `c${n}`, userId: `u${n}` }));
  await app.processor.tick();
  assert.equal(app.fetch.messages().length, 2);
  assert.equal(app.store.get("c3").status, "queued");
  app.clock.t += 61 * MIN;
  await app.processor.tick();
  assert.equal(app.store.get("c3").status, "sent");
});

test("a comment older than 7 days expires instead of being sent", async () => {
  const fetch = stubFetch([metaError(500, { message: "down" })]);
  const app = makeApp({ fetch });
  await deliver(app, commentPayload({ id: "c1" }));
  app.clock.t += 7 * DAY + MIN;
  await app.processor.tick();
  assert.equal(fetch.messages().length, 1);
  assert.equal(app.store.get("c1").status, "expired");
});

test("an invalid token keeps the comment queued and shows in /healthz state", async () => {
  const fetch = stubFetch([metaError(400, { code: 190, message: "Error validating access token" })]);
  const app = makeApp({ fetch });
  await deliver(app, commentPayload({ id: "c1" }));
  assert.equal(app.store.get("c1").status, "queued");
  assert.equal(app.store.get("c1").attempts, 0);
  assert.equal(app.processor.state.tokenOk, false);
  app.clock.t += 11 * MIN;
  await app.processor.tick();
  assert.equal(app.store.get("c1").status, "sent");
  assert.equal(app.processor.state.tokenOk, true);
});

test("logs never contain the token, the app secret or the verify token", async () => {
  const fetch = stubFetch([metaError(400, { code: 190, message: `Bad token ${UNIFIED_TOKEN} for secret ${SECRET}` })]);
  const app = makeApp({ fetch });
  await deliver(app, commentPayload({ id: "c1" }));
  app.clock.t += 11 * MIN;
  await app.processor.tick();
  const all = app.lines.join("\n");
  assert.ok(app.lines.length >= 3);
  for (const s of [UNIFIED_TOKEN, SECRET, app.config.verifyToken]) assert.equal(all.includes(s), false);
  for (const l of app.lines) JSON.parse(l);
  assert.equal(String(app.store.get("c1").error ?? "").includes(UNIFIED_TOKEN), false);
});

test("token refresh: an Instagram login token is renewed after a week, a Unified one never", async () => {
  const app = makeApp({ env: { accessToken: IG_TOKEN } });
  assert.equal(await app.tokens.refreshIfDue(), false);
  assert.equal(app.fetch.calls.length, 0);
  app.clock.t += 8 * DAY;
  assert.equal(await app.tokens.refreshIfDue(), true);
  assert.equal(app.fetch.calls[0].url, `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${IG_TOKEN}`);
  assert.equal(app.tokens.get(), `${IG_TOKEN}REFRESHED`);
  assert.equal(await app.tokens.refreshIfDue(), false);
  assert.equal(app.lines.join("\n").includes(IG_TOKEN), false);

  const unified = makeApp();
  unified.clock.t += 400 * DAY;
  assert.equal(await unified.tokens.refreshIfDue(), false);
  assert.equal(unified.fetch.calls.length, 0);
});

// ---------- over HTTP ----------

async function listen(app) {
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  return `http://127.0.0.1:${app.server.address().port}`;
}
const post = (base, body, signature) => fetch(`${base}/webhook`, { method: "POST", headers: { "Content-Type": "application/json", ...(signature ? { "X-Hub-Signature-256": signature } : {}) }, body });

test("http: webhook verification echoes hub.challenge only with the right verify token", async (t) => {
  const app = makeApp();
  const base = await listen(app);
  t.after(() => app.server.close());
  const good = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=verify-me-please&hub.challenge=1158201444`);
  assert.equal(good.status, 200);
  assert.equal(await good.text(), "1158201444");
  assert.equal((await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1`)).status, 403);
  assert.equal((await fetch(`${base}/webhook?hub.verify_token=verify-me-please&hub.challenge=1`)).status, 403);
});

test("http: an unsigned or badly signed webhook is refused and nothing is sent", async (t) => {
  const app = makeApp();
  const base = await listen(app);
  t.after(() => app.server.close());
  const body = JSON.stringify(commentPayload({ id: "c1" }));
  assert.equal((await post(base, body)).status, 401);
  assert.equal((await post(base, body, sign("wrong-secret", body))).status, 401);
  assert.equal((await post(base, body.replace("DEMO", "demo"), sign(SECRET, body))).status, 401);
  assert.equal(app.store.get("c1"), null);
  assert.equal(app.fetch.calls.length, 0);
});

test("http: a signed webhook is answered 200 and the DM goes out once, even if delivered twice", async (t) => {
  const app = makeApp();
  const base = await listen(app);
  t.after(() => app.server.close());
  const body = JSON.stringify(commentPayload({ id: "c1", text: "Démo" }));
  assert.equal((await post(base, body, sign(SECRET, body))).status, 200);
  assert.equal((await post(base, body, sign(SECRET, body))).status, 200);
  await new Promise((r) => setTimeout(r, 50));
  await app.processor.tick();
  assert.equal(app.fetch.messages().length, 1);
  const health = await (await fetch(`${base}/healthz`)).json();
  assert.deepEqual({ ok: health.ok, dry_run: health.dry_run, rules: health.rules, token: health.token, queued: health.queued }, { ok: true, dry_run: false, rules: 2, token: "ok", queued: 0 });
  assert.equal(JSON.stringify(health).includes(UNIFIED_TOKEN), false);
  assert.equal((await fetch(`${base}/nope`)).status, 404);
});

test("http: the login callback needs a state this service signed", async (t) => {
  const app = makeApp({ env: { accessToken: "" } });
  const base = await listen(app);
  t.after(() => app.server.close());
  assert.equal((await fetch(`${base}/auth/callback?code=abc&state=123.abc`)).status, 403);
  assert.equal(app.fetch.calls.length, 0);
  assert.equal(app.tokens.get(), null);
  assert.equal((await fetch(`${base}/auth/callback?state=${makeState(SECRET, app.clock.t)}`)).status, 400);
});

test("a rule with several messages sends one of them per comment, drawn by weight", async () => {
  const rules = { rules: [{ name: "demo", keywords: ["demo"], dm_text: [{ text: "first", weight: 3 }, { text: "second", weight: 1 }], public_reply: ["one", "two"] }] };
  const draws = [0.1, 0.9, 0.8, 0.2]; // message, public reply, message, public reply
  const app = makeApp({ rules, random: () => draws.shift() });
  await deliver(app, commentPayload({ id: "c1" }));
  await deliver(app, commentPayload({ id: "c2", userId: "u2" }));
  assert.deepEqual(app.fetch.messages().map((m) => m.body.message.text), ["first", "second"]);
  assert.deepEqual(app.fetch.calls.filter((c) => c.url.includes("/replies")).map((c) => new URL(c.url).searchParams.get("message")), ["two", "one"]);
});

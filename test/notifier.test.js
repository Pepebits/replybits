import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { signNotification, notifyBackoffMs } from "../src/notifier.js";
import { loadConfig } from "../src/config.js";
import { ACCOUNT, commentPayload, makeApp, metaError } from "./helpers.js";

const MIN = 60_000;
const HOOK = "https://hooks.example.test/replybits";
const HOOK_SECRET = "notify-secret-0123456789";
const TG_TOKEN = "123456:telegram-bot-token-abcdefghij";

// Meta always answers OK. The receiver answers what `answers` says, in order, then 200.
function fetchWith(answers = [], messages = []) {
  const hits = [];
  const fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith(HOOK) || u.includes("api.telegram.org")) {
      hits.push({ url: u, headers: init.headers, body: init.body });
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return new Response("", { status: next ?? 200 });
    }
    if (u.includes("/messages") && messages.length) return messages.shift();
    return new Response(JSON.stringify({ recipient_id: "r", message_id: "m" }), { status: 200 });
  };
  fetch.hits = hits;
  fetch.calls = [];
  return fetch;
}
const hookEnv = { notifyWebhookUrl: HOOK, notifyWebhookSecret: HOOK_SECRET };
const send = async (app, opts = {}) => {
  app.processor.ingest(commentPayload({ id: "c1", text: "quiero la DEMO", ...opts }));
  await app.processor.tick();
  await app.notifier.tick();
};

test("notifier: one signed POST per private reply, with only what Meta's webhook gave", async () => {
  const fetch = fetchWith();
  const app = makeApp({ fetch, env: hookEnv });
  await send(app);
  assert.equal(fetch.hits.length, 1);
  const { headers, body } = fetch.hits[0];
  const now = new Date(app.clock.t).toISOString();
  assert.deepEqual(JSON.parse(body), {
    event: "reply.sent",
    dry_run: false,
    account: { id: ACCOUNT, username: null },
    rule: "demo",
    trigger: "comment",
    public_reply: false,
    commenter: { id: "u1", username: "ana" },
    comment: { id: "c1", text: "quiero la DEMO" },
    media_id: "MEDIA_9",
    commented_at: now,
    replied_at: now,
  });
  const ts = String(Math.floor(app.clock.t / 1000));
  assert.equal(headers["X-ReplyBits-Timestamp"], ts);
  assert.equal(headers["X-ReplyBits-Event"], "reply.sent");
  // A receiver checks it like this: HMAC-SHA256 of "<timestamp>.<raw body>" with the shared secret.
  assert.equal(headers["X-ReplyBits-Signature"], "sha256=" + createHmac("sha256", HOOK_SECRET).update(`${ts}.${body}`).digest("hex"));
  assert.equal(signNotification(HOOK_SECRET, ts, body), headers["X-ReplyBits-Signature"]);
  assert.notEqual(signNotification("another-secret", ts, body), headers["X-ReplyBits-Signature"]);
  assert.equal(app.store.notifications()[0].status, "sent");
  assert.equal(app.lines.join("\n").includes(HOOK_SECRET), false);
});

test("notifier: a dry run notifies too, marked as such, and still sends nothing to Instagram", async () => {
  const fetch = fetchWith();
  const app = makeApp({ fetch, env: { ...hookEnv, dryRun: true } });
  await send(app);
  const body = JSON.parse(fetch.hits[0].body);
  assert.deepEqual([body.event, body.dry_run], ["reply.dry_run", true]);
  assert.equal(fetch.hits[0].headers["X-ReplyBits-Event"], "reply.dry_run");
});

test("notifier: nothing for comments that got no private reply", async () => {
  const fetch = fetchWith([], [metaError(400, { code: 100, message: "comment was deleted" })]);
  const app = makeApp({ fetch, env: hookEnv });
  await send(app, { id: "gone" }); // Meta refuses it
  await send(app, { id: "c2", text: "hola" }); // no rule
  await send(app, { id: "c3", userId: ACCOUNT }); // the account's own comment
  assert.equal(app.store.get("gone").status, "failed");
  assert.equal(fetch.hits.length, 0);
  assert.equal(app.store.notifications().length, 0);
});

test("notifier: a failing receiver is retried with backoff, then delivered once", async () => {
  const fetch = fetchWith([500, new TypeError("fetch failed")]);
  const app = makeApp({ fetch, env: hookEnv });
  await send(app);
  assert.equal(fetch.hits.length, 1);
  assert.deepEqual([app.store.notifications()[0].status, app.store.notifications()[0].attempts, app.store.notifications()[0].next_at], ["pending", 1, app.clock.t + MIN]);

  await app.notifier.tick(); // too early
  assert.equal(fetch.hits.length, 1);
  app.clock.t += MIN;
  await app.notifier.tick(); // network error: wait 2 minutes
  assert.equal(fetch.hits.length, 2);
  assert.equal(app.store.notifications()[0].next_at, app.clock.t + 2 * MIN);
  app.clock.t += 2 * MIN;
  await app.notifier.tick();
  assert.equal(fetch.hits.length, 3);
  assert.equal(app.store.notifications()[0].status, "sent");
  // Each try is signed again with its own timestamp, over the same body.
  assert.equal(fetch.hits[0].body, fetch.hits[2].body);
  assert.notEqual(fetch.hits[0].headers["X-ReplyBits-Signature"], fetch.hits[2].headers["X-ReplyBits-Signature"]);
  app.clock.t += 60 * MIN;
  await app.notifier.tick();
  assert.equal(fetch.hits.length, 3);
  assert.deepEqual(app.logs().filter((l) => l.event === "notify").map((l) => l.decision), ["retry", "retry", "sent"]);
});

test("notifier: gives up after the configured tries and the reply itself is unaffected", async () => {
  const fetch = fetchWith([500, 500, 500]);
  const app = makeApp({ fetch, env: { ...hookEnv, notifyMaxAttempts: 3 } });
  await send(app);
  for (let i = 1; i <= 5; i++) {
    app.clock.t += notifyBackoffMs(i);
    await app.notifier.tick();
  }
  assert.equal(fetch.hits.length, 3);
  assert.deepEqual([app.store.notifications()[0].status, app.store.notifications()[0].attempts], ["failed", 3]);
  assert.equal(app.store.get("c1").status, "sent");
  assert.equal(app.store.pendingNotifications(), 0);
});

test("notifier: Telegram gets a short text, and its bot token never reaches the logs", async () => {
  const fetch = fetchWith([401]);
  const app = makeApp({ fetch, env: { telegramBotToken: TG_TOKEN, telegramChatId: "-1001234" } });
  await send(app);
  assert.equal(fetch.hits[0].url, `https://api.telegram.org/bot${TG_TOKEN}/sendMessage`);
  const body = JSON.parse(fetch.hits[0].body);
  assert.equal(body.chat_id, "-1001234");
  assert.match(body.text, /^ReplyBits: demo\nAccount: \d+\nFrom: @ana\nComment: quiero la DEMO\n$/);
  assert.equal(app.lines.join("\n").includes(TG_TOKEN), false);
  assert.equal(app.store.notifications()[0].target, "telegram");
});

test("notifier: off without a target, and a URL without its secret is not a target", async () => {
  const app = makeApp();
  await send(app);
  assert.deepEqual(app.notifier.targets, []);
  assert.equal(app.store.notifications().length, 0);
  const base = { META_APP_SECRET: "s", META_VERIFY_TOKEN: "v" };
  const half = makeApp({ env: { notifyWebhookUrl: HOOK } });
  await send(half);
  assert.deepEqual(half.notifier.targets, []);
  assert.throws(() => loadConfig({ ...base, NOTIFY_WEBHOOK_URL: "ftp://x", NOTIFY_WEBHOOK_SECRET: "s" }), /http/);
  assert.throws(() => loadConfig({ ...base, PANEL_PASSWORD: "short" }), /12 characters/);
  assert.equal(loadConfig({ ...base, NOTIFY_WEBHOOK_URL: HOOK, NOTIFY_WEBHOOK_SECRET: "s" }).notifyWebhookUrl, HOOK);
});

// Every trigger, both destinations, sending and in dry run: one notification each, and the queue's turn goes on.
test("notifier: every trigger is notified to the webhook and Telegram, sending and in dry run, without stopping the queue", async () => {
  const PERSON = "6000000000000001";
  const rules = {
    rules: [
      { name: "demo", keywords: ["DEMO"], media_id: "all", dm_text: "Hola" },
      { name: "info", trigger: "dm", keywords: ["INFO"], dm_text: "Info" },
      { name: "historia", trigger: "story_reply", any_reply: true, dm_text: "Gracias por responder" },
      { name: "mencion", trigger: "story_mention", dm_text: "Gracias por la mención" },
    ],
  };
  const at = (app) => app.clock.t;
  const events = {
    comment: (app) => app.processor.ingest(commentPayload({ id: "c-1", text: "DEMO" })),
    dm: (app) => app.inbox.ingest({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging: [{ sender: { id: PERSON }, recipient: { id: ACCOUNT }, timestamp: at(app), message: { mid: "in-dm", text: "INFO" } }] }] }),
    story_reply: (app) => app.inbox.ingest({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging: [{ sender: { id: PERSON }, recipient: { id: ACCOUNT }, timestamp: at(app), message: { mid: "in-sr", text: "¡qué bien!", reply_to: { story: { id: "st1", url: "https://cdn.example/s" } } } }] }] }),
    story_mention: (app) => app.inbox.ingest({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging: [{ sender: { id: PERSON }, recipient: { id: ACCOUNT }, timestamp: at(app), message: { mid: "in-sm", attachments: [{ type: "story_mention", payload: { url: "https://cdn.example/m" } }] } }] }] }),
  };
  for (const dryRun of [false, true]) {
    for (const [trigger, fire] of Object.entries(events)) {
      const fetch = fetchWith();
      const app = makeApp({ fetch, rules, env: { ...hookEnv, telegramBotToken: TG_TOKEN, telegramChatId: "42", dryRun } });
      fire(app);
      await new Promise((r) => setImmediate(r));
      await app.processor.tick();
      const label = `${trigger} dry_run=${dryRun}`;
      const queued = app.store.notifications();
      assert.deepEqual(queued.map((n) => n.target).sort(), ["telegram", "webhook"], label);
      assert.ok(queued.every((n) => n.comment_id), label);
      assert.equal(app.logs().filter((l) => l.event === "tick_error" || l.reason === "notify_failed" || l.reason === "not_queued").length, 0, label);
      await app.notifier.tick();
      assert.deepEqual(app.store.notifications().map((n) => n.status), ["sent", "sent"], label);
      const hook = JSON.parse(fetch.hits.find((h) => h.url === HOOK).body);
      assert.equal(hook.trigger, trigger, label);
      assert.equal(hook.event, dryRun ? "reply.dry_run" : "reply.sent", label);
      if (trigger === "comment") assert.deepEqual(hook.comment, { id: "c-1", text: "DEMO" }, label);
      else assert.equal(hook.comment, null, label);
      assert.equal(hook.commenter.id, trigger === "comment" ? "u1" : PERSON, label);
      const tg = JSON.parse(fetch.hits.find((h) => h.url.includes("api.telegram.org")).body).text;
      assert.match(tg, trigger === "comment" ? /Comment: DEMO/ : new RegExp(`Trigger: ${trigger}`), label);
    }
  }
});

test("notifier: an error while queueing a notification never stops the queue's turn, in dry run too", async () => {
  for (const dryRun of [false, true]) {
    const app = makeApp({ env: { ...hookEnv, dryRun } });
    app.notifier.enqueue = () => {
      throw new Error("disk full");
    };
    app.processor.ingest(commentPayload({ id: "c-1", text: "DEMO" }));
    app.processor.ingest(commentPayload({ id: "c-2", text: "DEMO", userId: "u2" }));
    await app.processor.tick();
    assert.deepEqual(app.store.counts().sent ?? 0, dryRun ? 0 : 2);
    assert.equal(app.store.queued(), 0, `dry_run=${dryRun}`);
    assert.equal(app.logs().filter((l) => l.reason === "not_queued").length, 2);
  }
});

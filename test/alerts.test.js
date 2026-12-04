import { test } from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { ACCOUNT, IG_TOKEN, commentPayload, makeApp, metaError } from "./helpers.js";
import { panel } from "./panel-helper.js";
import { causeOf } from "../src/causes.js";
import { MetaError } from "../src/meta.js";
import { DELIVER_EVERY_MS } from "../src/alerts.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const DISABLED = { code: 200, message: "(#200) The account owner has disabled access to Instagram Direct Messaging Outside of Instagram App." };

// A Meta, a notifications receiver and a push service in one fetch. `meta`: the answers for /messages, in order (then
// OK). `receiver` / `pushStatus`: what the notifications webhook and the push service answer.
function world({ meta = [], receiver = 200, pushStatus = 201 } = {}) {
  const calls = { messages: 0, notify: [], push: 0 };
  const state = { receiver, pushStatus };
  const fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://hooks.example.test")) {
      calls.notify.push(JSON.parse(init.body));
      return new Response("", { status: state.receiver });
    }
    if (u.startsWith("https://push.example.test")) {
      calls.push++;
      return { status: state.pushStatus, body: null };
    }
    if (u.includes("/messages")) {
      calls.messages++;
      const next = meta.shift();
      if (next) return next;
      return json({ recipient_id: "6000000000000001", message_id: `mid-${calls.messages}` });
    }
    if (u.includes("refresh_access_token")) return state.refresh ?? json({ access_token: `${IG_TOKEN}NEW`, expires_in: 5184000 });
    return json({ id: "x" });
  };
  fetch.calls = calls;
  fetch.state = state;
  fetch.alerts = () => calls.notify.filter((n) => String(n.event).startsWith("alert."));
  return fetch;
}
const NOTIFY = { notifyWebhookUrl: "https://hooks.example.test/in", notifyWebhookSecret: "a-shared-secret-0123456789" };
const browser = () => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
};

test("alerts: Meta's own words map to plain causes, the messaging setting included", () => {
  assert.equal(causeOf(new MetaError(403, DISABLED)), "messaging_disabled");
  assert.equal(causeOf("instagram 403 code 200: (#200) The account owner has disabled access to Instagram Direct Messaging Outside of Instagram App."), "messaging_disabled");
  assert.equal(causeOf(new MetaError(400, { code: 190, message: "Error validating access token" })), "token_invalid");
  assert.equal(causeOf("instagram 400 code 368: The action attempted has been deemed abusive"), "blocked");
  assert.equal(causeOf(new MetaError(429, undefined)), "rate_limit");
  assert.equal(causeOf(new MetaError(400, { code: 10, error_subcode: 2018278, message: "outside of allowed window" })), "window");
  assert.equal(causeOf(new MetaError(403, { code: 200, message: "Permissions error" })), null);
  assert.equal(causeOf(null), null);
});

test("alerts: messaging turned off in Instagram is raised once with the fix, delivered once, and resolved by the next message that goes out", async () => {
  const fetch = world({ meta: [metaError(403, DISABLED)] });
  const app = makeApp({ fetch, env: NOTIFY });
  app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  await app.processor.tick();
  await app.notifier.tick();
  const [row] = app.alerts.active();
  assert.equal(row.kind, "messaging_disabled");
  assert.match(row.detail, /disabled access to Instagram Direct Messaging/);
  const words = app.alerts.words(row, "es");
  assert.match(words.fix, /Herramientas conectadas y activa «Permitir acceso a los mensajes»/);
  assert.deepEqual(fetch.alerts().map((n) => [n.event, n.alert.kind]), [["alert.raised", "messaging_disabled"]]);
  assert.match(fetch.alerts()[0].text, /^Aviso: /);
  // The same refusal again: the alert stays one, and is not delivered again.
  fetch.calls.notify.length = 0;
  app.alerts.metaResult(ACCOUNT, new MetaError(403, DISABLED));
  assert.equal(app.alerts.active().length, 1);
  await app.notifier.tick();
  assert.equal(fetch.alerts().length, 0);
  // A message that goes out ends it, and the end is delivered.
  app.processor.ingest(commentPayload({ id: "c2", text: "DEMO", userId: "u2" }));
  await app.processor.tick();
  await app.notifier.tick();
  assert.equal(app.alerts.active().length, 0);
  assert.deepEqual(fetch.alerts().map((n) => n.event), ["alert.resolved"]);
});

test("alerts: a condition that comes back within a day is shown again but delivered at most once a day", async () => {
  const fetch = world();
  const app = makeApp({ fetch, env: NOTIFY });
  const blocked = () => app.alerts.metaResult(ACCOUNT, new MetaError(400, { code: 368, message: "deemed abusive" }));
  blocked();
  app.alerts.metaResult(ACCOUNT, null);
  app.clock.t += HOUR;
  blocked();
  assert.equal(app.alerts.active().length, 1);
  await app.notifier.tick();
  assert.deepEqual(fetch.alerts().map((n) => n.event), ["alert.raised", "alert.resolved"]);
  // Its end is not delivered either, as its start was not.
  app.alerts.metaResult(ACCOUNT, null);
  await app.notifier.tick();
  assert.equal(fetch.alerts().length, 2);
  // A day later it is news again.
  app.clock.t += DELIVER_EVERY_MS;
  blocked();
  await app.notifier.tick();
  assert.equal(fetch.alerts().length, 3);
  // Nothing repeats it for a day: taken as over by the check.
  app.clock.t += DAY + MIN;
  app.alerts.check();
  assert.equal(app.alerts.active().filter((a) => a.kind === "blocked").length, 0);
});

test("alerts: a rejected token (190) is raised by the send and by the check, and clears when the token works", async () => {
  const fetch = world({ meta: [metaError(400, { code: 190, message: "Error validating access token" })] });
  const app = makeApp({ fetch });
  app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  await app.processor.tick();
  assert.deepEqual(app.alerts.active().map((a) => a.kind), ["token_invalid"]);
  app.accounts.setTokenOk(ACCOUNT, true);
  app.alerts.check();
  assert.equal(app.alerts.active().length, 0);
  app.accounts.setTokenOk(ACCOUNT, false);
  app.alerts.check();
  assert.deepEqual(app.alerts.active().map((a) => a.kind), ["token_invalid"]);
});

test("alerts: an Instagram token's expiry is stored on renewal, in a dry run too, warned 7 days before, and a failed renewal is raised", async () => {
  const fetch = world();
  const app = makeApp({ fetch, env: { accessToken: IG_TOKEN, dryRun: true } });
  app.clock.t += 8 * DAY;
  app.store.setSetting("webhook_at", app.clock.t + 365 * DAY);
  assert.equal(await app.accounts.refreshIfDue(), true);
  const ends = app.accounts.get(ACCOUNT).token_expires_at;
  assert.equal(ends, app.clock.t + 5184000 * 1000);
  app.alerts.check();
  assert.equal(app.alerts.active().length, 0);
  // The renewal keeps failing: raised once, and the expiry comes near.
  fetch.state.refresh = metaError(400, { code: 190, message: "Session has expired" });
  app.clock.t += 8 * DAY;
  await app.accounts.refreshIfDue();
  app.clock.t += 6 * HOUR;
  await app.accounts.refreshIfDue();
  assert.deepEqual(app.alerts.active().map((a) => a.kind), ["token_refresh_failed"]);
  app.clock.t = ends - 6 * DAY;
  app.alerts.check();
  assert.deepEqual(app.alerts.active().map((a) => a.kind).sort(), ["token_expiring", "token_refresh_failed"]);
  assert.match(app.alerts.words(app.alerts.active().find((a) => a.kind === "token_expiring"), "es").title, /caduca el \d{4}-\d{2}-\d{2}/);
  // A renewal that works ends both.
  fetch.state.refresh = null;
  await app.accounts.refreshIfDue();
  app.alerts.check();
  assert.equal(app.alerts.active().length, 0);
});

test("alerts: the queue is stuck only when something that could go out has waited too long", async () => {
  const app = makeApp({ fetch: world() });
  app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  app.clock.t += 10 * MIN;
  app.alerts.check();
  assert.equal(app.alerts.active().length, 0);
  app.clock.t += 6 * MIN;
  app.alerts.check();
  assert.deepEqual(app.alerts.active().map((a) => a.kind), ["queue_stuck"]);
  await app.processor.tick();
  app.alerts.check();
  assert.equal(app.alerts.active().length, 0);
  // Over the hourly budget, waiting is what it should do.
  app.config.hourlyBudget = 1;
  app.processor.ingest(commentPayload({ id: "c2", text: "DEMO", userId: "u2" }));
  app.clock.t += 30 * MIN;
  app.alerts.check();
  assert.equal(app.alerts.active().length, 0);
});

test("alerts: no webhook for too long while automations are on, cleared by the next one; never without automations", async () => {
  const app = makeApp({ fetch: world(), rules: null });
  app.store.saveAccount({ id: ACCOUNT, token: "EAAx" }, app.clock.t);
  app.clock.t += 49 * HOUR;
  app.alerts.check();
  assert.equal(app.alerts.active().length, 0, "no automation on");
  app.store.insertRule({ name: "demo", keywords: ["DEMO"], dmText: "Hola" }, app.clock.t);
  app.alerts.check();
  assert.deepEqual(app.alerts.active().map((a) => a.kind), ["webhook_silent"]);
  app.store.setSetting("webhook_at", app.clock.t);
  app.alerts.check();
  assert.equal(app.alerts.active().length, 0);
});

test("alerts: an account not subscribed to its messages, once a subscription was tried", async () => {
  const app = makeApp({ fetch: world() });
  app.alerts.check();
  assert.equal(app.alerts.active().length, 0, "never tried yet");
  app.store.setSubscription(ACCOUNT, "comments", "(#100) messages is not a valid field", app.clock.t);
  app.alerts.check();
  const [row] = app.alerts.active();
  assert.equal(row.kind, "not_subscribed");
  assert.match(row.detail, /not a valid field/);
  app.store.setSubscription(ACCOUNT, "comments,messages,messaging_seen,messaging_postbacks", null, app.clock.t);
  app.alerts.check();
  assert.equal(app.alerts.active().length, 0);
  // An account removed takes its alerts along.
  app.store.setSubscription(ACCOUNT, null, "x", app.clock.t);
  app.alerts.check();
  app.accounts.remove(ACCOUNT);
  app.alerts.check();
  assert.equal(app.alerts.active().length, 0);
});

test("alerts: failing notifications are told through browser notifications, failing browser notifications through the notifications", async () => {
  const fetch = world({ receiver: 500, pushStatus: 500 });
  const app = makeApp({ fetch, env: { ...NOTIFY, notifyMaxAttempts: 10 } });
  const admin = app.store.insertUser({ username: "boss", password: "x", role: "admin" }, app.clock.t);
  const editor = app.store.insertUser({ username: "eva", password: "x", role: "editor" }, app.clock.t);
  for (const [id, name] of [[admin, "a"], [editor, "e"]]) app.store.addPushSubscription({ userId: id, endpoint: `https://push.example.test/send/${name}`, ...browser(), label: null }, app.clock.t, 10);
  // A reply goes out; its notification fails three times.
  app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  await app.processor.tick();
  for (let i = 0; i < 3; i++) {
    await app.notifier.tick();
    app.clock.t += HOUR;
  }
  assert.deepEqual(app.alerts.active().map((a) => a.kind), ["notify_failing"]);
  await app.push.settled();
  // Only the administrator's browser was told, and the receiver was not asked to carry its own failure.
  assert.equal(fetch.calls.push, 1);
  assert.equal(fetch.alerts().length, 0);
  // The push service refuses three times: raised, and told through the (now working) receiver.
  fetch.state.receiver = 200;
  for (let i = 0; i < 2; i++) app.push.alert({ lead: "x", title: "y", tag: "t" });
  await app.push.settled();
  await app.notifier.tick();
  assert.deepEqual(fetch.alerts().map((n) => n.alert.kind), ["push_failing"]);
  assert.deepEqual(app.alerts.active().map((a) => a.kind), ["push_failing"], "a delivery that worked ends notify_failing");
  fetch.state.pushStatus = 201;
  app.push.alert({ lead: "x", title: "y", tag: "t" });
  await app.push.settled();
  assert.equal(app.alerts.active().length, 0);
});

test("alerts: a banner on every page and the list in Resumen; editors see only what touches their work, links only where they may go", async (t) => {
  const p = await panel(t);
  await p.login();
  p.app.alerts.raise("not_subscribed", { account: ACCOUNT, detail: "(#100) nope" });
  p.app.alerts.raise("notify_failing", { detail: "receiver answered 500" });
  const page = (await p.request("/panel/automations")).text;
  assert.match(page, /class="notice notice-error alert-banner" aria-labelledby="alert-banner-h"/);
  assert.match(page, /Hay 2 cosas que arreglar:/);
  assert.match(page, /href="\/panel#alerts"/);
  const home = (await p.request("/panel")).text;
  assert.match(home, /<section id="alerts"/);
  assert.match(home, /Los avisos salientes no llegan/);
  assert.match(home, /Detalle: \(#100\) nope/);
  assert.match(home, /href="\/panel\/accounts">Ir a arreglarlo/);
  // An editor: only the subscription, and no link to Cuentas.
  p.addUser("eva", "editor");
  const eva = p.as("eva");
  await eva.login("eva-password-123", {}, { twoStep: false });
  const hers = (await eva.request("/panel")).text;
  assert.match(hers, /Hay algo que arreglar:/);
  assert.doesNotMatch(hers, /Los avisos salientes no llegan/);
  assert.match(hers, /Solo un administrador puede arreglarlo\./);
  // Resolved: gone from both.
  p.app.alerts.resolve("not_subscribed", ACCOUNT);
  p.app.alerts.resolve("notify_failing");
  assert.doesNotMatch((await p.request("/panel/automations")).text, /alert-banner/);
  assert.match((await p.request("/panel")).text, /Todo en orden\./);
});

test("alerts: the log explains Meta's refusals in plain words", async (t) => {
  const p = await panel(t, { fetch: world({ meta: [metaError(403, DISABLED)] }) });
  await p.login();
  p.app.store.insertRule({ name: "demo", keywords: ["DEMO"], dmText: "Hola" }, p.app.clock.t);
  p.app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  await p.app.processor.tick();
  const log = (await p.request("/panel/log")).text;
  assert.match(log, /La cuenta no deja usar sus mensajes fuera de Instagram\./);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNT } from "./helpers.js";
import { panel } from "./panel-helper.js";
import { CANDIDATES, checkWebhook, configureWebhook } from "../src/webhooksetup.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// Meta's Graph API for an app made for Instagram login: it refuses message_echoes on the app's webhook (as seen in
// production), keeps what it accepted, and answers GET /<app>/subscriptions with it.
function graph({ refuseAll = false } = {}) {
  const state = { sub: null, posts: [], accountFields: null };
  const fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (/\/\d+\/subscriptions$/.test(u.pathname) && (init.method ?? "GET") === "POST") {
      const body = new URLSearchParams(init.body);
      const fields = body.get("fields");
      state.posts.push(fields);
      if (refuseAll) return json({ error: { code: 2200, message: "Callback verification failed with the following errors: HTTP Status Code = 502" } }, 400);
      if (fields.split(",").includes("message_echoes")) return json({ error: { code: 100, message: "(#100) Param fields[2] must be one of {comments, messages, ...} - got \"message_echoes\"." } }, 400);
      state.sub = { object: "instagram", callback_url: body.get("callback_url"), active: true, fields: fields.split(",").map((name) => ({ name, version: "v26.0" })) };
      return json({ success: true });
    }
    if (/\/\d+\/subscriptions$/.test(u.pathname)) {
      assert.match(u.searchParams.get("access_token"), /^\d+\|/);
      return json({ data: state.sub ? [state.sub] : [] });
    }
    if (u.pathname.endsWith("/subscribed_apps")) {
      state.accountFields = u.searchParams.get("subscribed_fields");
      return json({ success: true });
    }
    return json({ id: "x" });
  };
  fetch.state = state;
  return fetch;
}

test("webhook setup: message_echoes refused, the same fields go without it; the check says what is on and what is missing", async () => {
  const fetch = graph();
  const { createMeta } = await import("../src/meta.js");
  const meta = createMeta({ fetch });
  const app = { app_id: "123456", app_secret: "s3cret-s3cret-s3cret", verify_token: "verify-me-please" };
  const before = await checkWebhook({ meta, app, publicUrl: "https://dm.example.test" });
  assert.deepEqual([before.ok, before.found, before.missing.length > 0], [true, false, true]);
  const out = await configureWebhook({ meta, app, publicUrl: "https://dm.example.test" });
  assert.equal(out.ok, true);
  // Meta named message_echoes: the next set without it, the extra fields kept.
  const noEchoes = CANDIDATES.find((c) => !c.includes("message_echoes"));
  assert.equal(out.fields, noEchoes);
  assert.ok(!out.fields.includes("message_echoes") && out.fields.includes("live_comments") && out.fields.includes("mentions"));
  assert.match(out.refused[0].error, /message_echoes/);
  assert.deepEqual(fetch.state.posts, [CANDIDATES[0], noEchoes]);
  const after = await checkWebhook({ meta, app, publicUrl: "https://dm.example.test" });
  assert.deepEqual([after.found, after.sameUrl, after.active, after.missing, after.extrasMissing, after.echoes], [true, true, true, [], [], false]);
  assert.equal((await configureWebhook({ meta, app, publicUrl: "" })).reason, "no_public_url");
});

test("webhook setup: Ajustes shows what to paste with the token masked, checks, and sets it after asking, with a history entry", async (t) => {
  const fetch = graph();
  const p = await panel(t, { fetch });
  await p.login();
  const app = p.app.apps.list()[0];
  let page = (await p.request("/panel/settings/apps")).text;
  assert.match(page, /<span id="webhook-url-1" class="mono url">https:\/\/dm\.example\.test\/webhook<\/span>/);
  assert.match(page, /command="--copy" commandfor="webhook-url-1"/);
  assert.match(page, /data-copy-url="\/panel\/settings\/apps\/1\/verify-token"/);
  assert.ok(!page.includes(app.verify_token), "the verify token is never in the page");
  assert.match(page, /Termina en/);
  assert.match(page, /message_echoes no está disponible para este tipo de app/);
  assert.match(page, /Meta todavía no ha comprobado la dirección\./);
  // Meta checks the address: the app's card says so.
  await fetch_(p, `/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(app.verify_token)}&hub.challenge=42`);
  assert.match((await p.request("/panel/settings/apps")).text, /Meta comprobó la dirección el/);
  // Check: nothing there yet.
  const checked = await p.post("/panel/settings/apps/1/webhook/check");
  assert.equal(checked.location, "/panel/settings/apps?m=apps.checked#webhook-1");
  assert.match((await p.request(checked.location)).text, /Meta no tiene ningún webhook de Instagram para esta app\./);
  // Set: asked first, then done, without message_echoes.
  const ask = (await p.request("/panel/settings/apps/1/webhook/set")).text;
  assert.match(ask, /¿Configurar el webhook de «default» en Meta\?/);
  const set = await p.post("/panel/settings/apps/1/webhook/set");
  assert.equal(set.status, 200);
  assert.match(set.text, /Webhook configurado en Meta con los campos: comments, live_comments, mentions, messages, messaging_seen/);
  assert.match(set.text, /Están todos los campos necesarios\./);
  assert.ok(!fetch.state.sub.fields.some((f) => f.name === "message_echoes"));
  assert.equal(p.app.store.events(5, 0)[0].kind, "apps.webhook_set");
  // The copy button's value, for an administrator only, as JSON.
  const token = await p.request("/panel/settings/apps/1/verify-token", { method: "POST", form: { csrf: await p.csrf() }, headers: { Accept: "application/json" } });
  assert.deepEqual(JSON.parse(token.text), { ok: true, value: app.verify_token });
  assert.equal(token.headers.get("cache-control"), "no-store");
  p.addUser("eva", "editor");
  const eva = p.as("eva");
  await eva.login("eva-password-123", {}, { twoStep: false });
  const refused = await eva.request("/panel/settings/apps/1/verify-token", { method: "POST", form: { csrf: await eva.csrf() }, headers: { Accept: "application/json" } });
  assert.equal(refused.status, 403);
  assert.ok(!refused.text.includes(app.verify_token));
  assert.equal((await eva.post("/panel/settings/apps/1/webhook/set")).status, 403);
});

test("webhook setup: a refusal is shown with Meta's words and nothing is written to the history", async (t) => {
  const p = await panel(t, { fetch: graph({ refuseAll: true }) });
  await p.login();
  const set = await p.post("/panel/settings/apps/1/webhook/set");
  assert.equal(set.status, 502);
  assert.match(set.text, /Meta no ha aceptado el webhook\. instagram 400 code 2200: Callback verification failed/);
  assert.ok(!p.app.store.events(5, 0).some((e) => e.kind === "apps.webhook_set"));
});

test("webhook setup: an account is subscribed again from Cuentas, its fields listed, and the alert clears", async (t) => {
  const fetch = graph();
  const p = await panel(t, { fetch });
  await p.login();
  p.app.store.setSubscription(ACCOUNT, null, "(#100) nope", p.app.clock.t);
  p.app.alerts.check();
  assert.equal(p.app.alerts.active()[0].kind, "not_subscribed");
  const done = await p.post(`/panel/accounts/${ACCOUNT}/subscribe`);
  assert.equal(done.location, "/panel/accounts?m=accounts.subscribed");
  assert.equal(fetch.state.accountFields, "comments,live_comments,mentions,messages,messaging_seen,messaging_postbacks,message_reactions,message_edit");
  const page = (await p.request(done.location)).text;
  assert.match(page, /Cuenta suscrita otra vez a sus campos\./);
  assert.match(page, /<summary>Campos suscritos<\/summary><ul class="field-list"><li class="mono">comments<\/li>/);
  assert.equal(p.app.alerts.active().length, 0);
  assert.equal(p.app.store.events(5, 0)[0].kind, "accounts.resubscribed");
  // A bad address is a 404, never a 500.
  assert.equal((await p.post("/panel/accounts/%E0/subscribe")).status, 404);
  assert.equal((await p.request("/panel/accounts/%E0/delete")).status, 404);
});

const fetch_ = (p, path) => fetch(p.base + path);

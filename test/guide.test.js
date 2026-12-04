import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNT, UNIFIED_TOKEN } from "./helpers.js";
import { panel } from "./panel-helper.js";

// The first steps in Resumen: each read from real data, the figures out of the way until there is something to count,
// and a way to hide the list once everything is done.
const EMPTY = { appSecret: "", verifyToken: "", appId: "", accessToken: "", accountId: "" };
const states = (html) => [...html.matchAll(/<li class="check-step( check-done)?">/g)].map((m) => Boolean(m[1]));

test("guide: a new install shows the steps instead of zero tiles, and each step ticks itself from real data", async (t) => {
  const p = await panel(t, { env: EMPTY });
  await p.login();
  let home = (await p.request("/panel")).text;
  assert.deepEqual(states(home), [false, false, false, false, false, false]);
  assert.match(home, /0 de 6 hechos/);
  assert.doesNotMatch(home, /id="h-figures"/, "no figures yet");
  assert.match(home, /id="h-health"/, "the service's state stays");
  assert.match(home, /<a class="btn btn-primary" href="\/panel\/settings\/apps\/new">/, "the first step to do is the main button");
  const app = p.app.apps.add({ name: "shop", appId: "123456", appSecret: "a-secret-of-sixteen", verifyToken: "a-verify-token-of-16" });
  p.app.store.setSetting(`webhook_verified:${app.id}`, String(p.app.clock.t));
  p.app.accounts.save({ id: ACCOUNT, username: "shop", token: UNIFIED_TOKEN, appId: app.id });
  home = (await p.request("/panel")).text;
  assert.deepEqual(states(home), [true, true, true, false, false, false]);
  assert.match(home, /3 de 6 hechos/);
  p.app.store.setSubscription(ACCOUNT, "comments,messages,messaging_seen,messaging_postbacks", null, p.app.clock.t);
  p.app.store.insertRule({ name: "demo", keywords: ["DEMO"], dmText: "Hola" }, p.app.clock.t);
  p.app.store.setSetting("webhook_at", String(p.app.clock.t));
  home = (await p.request("/panel")).text;
  assert.deepEqual(states(home), [true, true, true, true, true, false]);
  assert.match(home, /id="h-figures"/, "Meta has sent something: the figures are back");
  p.app.store.setSetting("first_test_at", String(p.app.clock.t));
  home = (await p.request("/panel")).text;
  assert.match(home, /Todo listo\. ReplyBits ya responde en Instagram\./);
  const hidden = await p.post("/panel/guide/hide");
  assert.equal(hidden.location, "/panel?m=guide.hidden");
  home = (await p.request(hidden.location)).text;
  assert.doesNotMatch(home, /id="guide"/);
  assert.match(home, /Lista de primeros pasos ocultada\./);
});

test("guide: it cannot be hidden before it is done, and editors never see it", async (t) => {
  const p = await panel(t, { env: EMPTY });
  await p.login();
  await p.post("/panel/guide/hide");
  assert.match((await p.request("/panel")).text, /id="guide"/);
  p.addUser("eva", "editor");
  const eva = p.as("eva");
  await eva.login("eva-password-123", {}, { twoStep: false });
  assert.doesNotMatch((await eva.request("/panel")).text, /id="guide"/);
  assert.equal((await eva.post("/panel/guide/hide")).status, 403);
});

test("guide: a test code that set an automation off counts as the first test", async (t) => {
  const p = await panel(t);
  await p.login();
  assert.equal(p.app.store.anyTestRun(), false);
  p.app.store.addEvent("rules.tested", { name: "demo" }, null, p.app.clock.t);
  assert.equal(p.app.store.anyTestRun(), true);
});

test("guide: what an app is missing to connect an account is named as its form names it, with a link to the form", async (t) => {
  const p = await panel(t, { env: { loginConfigId: "" } });
  await p.login();
  const page = (await p.request("/panel/accounts")).text;
  assert.match(page, /A la app «default» le falta: Id de la configuración de inicio de sesión\. <a href="\/panel\/settings\/apps\/1">Completar la app<\/a>/);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { causeOf, personalAccount } from "../src/causes.js";
import { MetaError } from "../src/meta.js";
import { ACCOUNT, commentPayload, makeApp, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
// How Meta words a personal account, as seen around the API (it documents no single error): assumed, see causes.js.
const PERSONAL = { code: 10, error_subcode: 2207050, message: "(#10) The user is not an Instagram Business account" };

test("personal account: Meta's words for it are told apart from other refusals", () => {
  assert.equal(causeOf(new MetaError(400, PERSONAL)), "personal_account");
  assert.equal(causeOf("instagram 400 code 100: Only professional accounts can do this, please switch to a professional account"), "personal_account");
  assert.equal(personalAccount("The Instagram account is not a business or creator account"), true);
  assert.equal(personalAccount("Invalid OAuth access token"), false);
  assert.equal(causeOf(new MetaError(400, { code: 190, message: "Invalid OAuth access token" })), "token_invalid");
});

test("personal account: connecting it shows the four steps instead of Meta's raw error, in the panel and on the callback page", async (t) => {
  const fetch = async (url) => {
    const u = String(url);
    if (u.includes("/oauth/access_token")) return json({ access_token: "EAAnewTOKENabcdefghijklmnopqrstuvwxyz0123456789" });
    if (u.includes("/assigned_instagram_accounts")) return json({ error: PERSONAL }, 400);
    return json({ success: true });
  };
  const p = await panel(t, { fetch });
  await p.login();
  const state = () => p.app.connector.newState();
  const pasted = await p.post("/panel/accounts/connect", { callback: `https://dm.example.test/auth/callback?code=AQD1&state=${state()}` });
  assert.equal(pasted.status, 400);
  assert.match(pasted.text, /Esa cuenta de Instagram es personal\./);
  assert.match(pasted.text, /<h2 id="h-professional">Cambia la cuenta a profesional<\/h2>/);
  assert.equal(pasted.text.match(/<ol class="steps-list">([\s\S]*?)<\/ol>/)[1].match(/<li>/g).length, 4);
  assert.match(pasted.text, /Tipo de cuenta y herramientas/);
  assert.ok(!pasted.text.includes("not an Instagram Business"), "not Meta's raw words");
  // Meta's own login refusing it comes back by the callback.
  const base = `http://127.0.0.1:${p.app.server.address().port}`;
  const back = await globalThis.fetch(`${base}/auth/callback?state=${encodeURIComponent(state())}&error=access_denied&error_description=${encodeURIComponent("This is a personal account. Switch to a professional account to continue.")}`);
  assert.equal(back.status, 400);
  const body = await back.text();
  assert.match(body, /Esa cuenta de Instagram es personal\./);
  assert.match(body, /<ol class="steps-list">/);
  // No account shared: the same steps, as one likely reason.
  const none = makeApp({ fetch: async (url) => (String(url).includes("/oauth/access_token") ? json({ access_token: "EAAx0123456789abcdefghijklmnopqrstuvwxyz" }) : json({ data: [] })) });
  assert.equal((await none.connector.complete({ state: none.connector.newState(), code: "AQD" })).reason, "no_account_shared");
});

test("personal account: an account that turns personal later raises an alert, with the steps in Cuentas, and it clears", async (t) => {
  const refused = json({ error: PERSONAL }, 400);
  const p = await panel(t, { fetch: stubFetch([refused]), rules: { rules: [{ name: "demo", keywords: ["DEMO"], dm_text: "Hola" }] } });
  await p.login();
  p.app.processor.ingest(commentPayload({ id: "c1" }));
  await p.app.processor.tick();
  const alert = p.app.alerts.active().find((a) => a.kind === "personal_account");
  assert.equal(alert.account_id, ACCOUNT);
  const accounts = (await p.request("/panel/accounts")).text;
  assert.match(accounts, /Cambia la cuenta a profesional/);
  assert.match((await p.request("/panel/log")).text, /La cuenta es personal\./);
  p.app.processor.ingest(commentPayload({ id: "c2", userId: "u2" }));
  await p.app.processor.tick();
  assert.ok(!p.app.alerts.active().some((a) => a.kind === "personal_account"));
});

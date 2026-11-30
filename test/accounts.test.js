import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { createApp, databasePath } from "../src/app.js";
import { PENDING_ID } from "../src/accounts.js";
import { ACCOUNT, IG_TOKEN, SECRET, UNIFIED_TOKEN, commentPayload, makeApp, metaError, stubFetch, HEALTH_TOKEN } from "./helpers.js";

const MIN = 60_000;
const OTHER = "17841400000000002";
const OTHER_TOKEN = "EAAotherTOKENabcdefghijklmnopqrstuvwxyz0123456789";

// Two accounts, and three rules: one for every account, one only for each.
function twoAccounts(opts = {}) {
  const app = makeApp({ rules: null, ...opts });
  app.accounts.save({ id: OTHER, username: "second", token: OTHER_TOKEN });
  app.store.insertRule({ name: "everyone", keywords: ["demo"], dmText: "for all" }, app.clock.t);
  app.store.insertRule({ name: "first-only", keywords: ["precio"], accountId: ACCOUNT, dmText: "first price" }, app.clock.t);
  app.store.insertRule({ name: "second-only", keywords: ["precio"], accountId: OTHER, dmText: "second price" }, app.clock.t);
  return app;
}
const deliver = async (app, payload) => {
  app.processor.ingest(payload);
  await app.processor.tick();
};

test("routing: each comment is answered with the token and id of the account in entry.id", async () => {
  const app = twoAccounts();
  await deliver(app, commentPayload({ id: "a1", account: ACCOUNT }));
  await deliver(app, commentPayload({ id: "b1", account: OTHER }));
  const [first, second] = app.fetch.messages();
  assert.equal(first.url, `https://graph.facebook.com/v26.0/${ACCOUNT}/messages`);
  assert.equal(first.headers.Authorization, `Bearer ${UNIFIED_TOKEN}`);
  assert.equal(second.url, `https://graph.facebook.com/v26.0/${OTHER}/messages`);
  assert.equal(second.headers.Authorization, `Bearer ${OTHER_TOKEN}`);
  assert.equal(app.store.get("b1").account_id, OTHER);
  assert.equal(app.lines.join("\n").includes(OTHER_TOKEN), false);
});

test("routing: a rule for one account never answers another account's comments", async () => {
  const app = twoAccounts();
  await deliver(app, commentPayload({ id: "a1", text: "precio?", account: ACCOUNT }));
  await deliver(app, commentPayload({ id: "b1", text: "precio?", account: OTHER }));
  assert.deepEqual(app.fetch.messages().map((m) => m.body.message.text), ["first price", "second price"]);
  assert.equal(app.store.get("a1").rule, "first-only");
  // An account's own rule wins over a rule for every account with the same keyword.
  app.store.insertRule({ name: "second-demo", keywords: ["demo"], accountId: OTHER, dmText: "second demo" }, app.clock.t);
  await deliver(app, commentPayload({ id: "b2", account: OTHER }));
  await deliver(app, commentPayload({ id: "a2", account: ACCOUNT }));
  assert.equal(app.store.get("b2").rule, "second-demo");
  assert.equal(app.store.get("a2").rule, "everyone");
});

test("routing: a comment for an account nobody connected is logged and never answered", async () => {
  const app = twoAccounts();
  await deliver(app, commentPayload({ id: "x1", account: "999" }));
  assert.equal(app.fetch.calls.length, 0);
  assert.equal(app.store.get("x1").status, "ignored");
  assert.equal(app.logs().find((l) => l.comment_id === "x1").reason, "unknown_account");
});

test("each account has its own hourly budget", async () => {
  const app = twoAccounts({ env: { hourlyBudget: 1 } });
  for (const [id, account] of [["a1", ACCOUNT], ["a2", ACCOUNT], ["b1", OTHER]]) app.processor.ingest(commentPayload({ id, account, userId: id }));
  await app.processor.tick();
  assert.deepEqual(["a1", "a2", "b1"].map((id) => app.store.get(id).status), ["sent", "queued", "sent"]);
  app.clock.t += 61 * MIN;
  await app.processor.tick();
  assert.equal(app.store.get("a2").status, "sent");
});

test("a rate limit or a bad token stops one account and the other keeps sending", async () => {
  const app = twoAccounts({ fetch: stubFetch([metaError(400, { code: 4, message: "Application request limit reached" }), undefined, metaError(400, { code: 190, message: "Error validating access token" })]) });
  app.processor.ingest(commentPayload({ id: "a1", account: ACCOUNT }));
  app.processor.ingest(commentPayload({ id: "a2", account: ACCOUNT, userId: "u2" }));
  app.processor.ingest(commentPayload({ id: "b1", account: OTHER }));
  await app.processor.tick();
  assert.deepEqual(["a1", "a2", "b1"].map((id) => app.store.get(id).status), ["queued", "queued", "sent"]);
  assert.equal(app.processor.heldUntil(ACCOUNT), app.clock.t + 5 * MIN);
  assert.equal(app.processor.heldUntil(OTHER), 0);

  await deliver(app, commentPayload({ id: "b2", account: OTHER, userId: "u3" })); // code 190
  assert.equal(app.accounts.tokenState(app.accounts.get(OTHER)), "invalid");
  assert.equal(app.accounts.tokenState(app.accounts.get(ACCOUNT)), "ok");
  assert.equal(app.store.get("b2").status, "queued");
});

test("a comment whose account was removed fails instead of waiting for ever", async () => {
  const app = twoAccounts();
  app.processor.ingest(commentPayload({ id: "b1", account: OTHER }));
  app.accounts.remove(OTHER);
  await app.processor.tick();
  assert.equal(app.store.get("b1").status, "failed");
  assert.equal(app.fetch.calls.length, 0);
});

test("/healthz reports every account and never a token", async (t) => {
  const app = twoAccounts({ fetch: stubFetch([metaError(400, { code: 190, message: "bad token" })]) });
  await deliver(app, commentPayload({ id: "a1", account: ACCOUNT }));
  await deliver(app, commentPayload({ id: "b1", account: OTHER }));
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => app.server.close());
  const res = await fetch(`http://127.0.0.1:${app.server.address().port}/healthz`, { headers: { Authorization: `Bearer ${HEALTH_TOKEN}` } });
  const text = await res.text();
  const health = JSON.parse(text);
  assert.equal(health.token, "invalid");
  assert.equal(health.rules, 3);
  assert.deepEqual(
    health.accounts.map((a) => [a.id, a.username, a.token, a.sent_last_hour, a.hourly_budget, a.queued, Boolean(a.held_until)]),
    [[ACCOUNT, null, "invalid", 0, 700, 1, true], [OTHER, "second", "ok", 1, 700, 0, false]],
  );
  assert.equal(text.includes(UNIFIED_TOKEN) || text.includes(OTHER_TOKEN), false);
});

// ---------- migration from the single-account store ----------

// A database as the single-account version left it: no accounts or rules tables, no account_id column.
function legacyDatabase(dir, { token = UNIFIED_TOKEN, accountId = ACCOUNT } = {}) {
  const path = join(dir, "comenta-dm.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE comments (comment_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, media_id TEXT, rule TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, created_at INTEGER NOT NULL, sent_at INTEGER, error TEXT);
           CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const set = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
  if (token) set.run("token", token), set.run("token_at", "1764000000000");
  if (accountId) set.run("account_id", accountId);
  set.run("webhook_at", "1764400000000");
  db.prepare("INSERT INTO comments (comment_id, user_id, media_id, rule, status, created_at, sent_at) VALUES ('old1', 'u1', 'M1', 'demo', 'sent', 1764400000000, 1764400001000)").run();
  db.prepare("INSERT INTO comments (comment_id, user_id, media_id, rule, status, retry_at, created_at) VALUES ('old2', 'u2', 'M1', 'demo', 'queued', 1764400000000, ?)").run(Date.UTC(2026, 10, 29, 11));
  db.close();
  return path;
}
const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const RULES_FILE = { rules: [{ name: "demo", keywords: ["DEMO"], media_id: "all", dm_text: "Your demo", public_reply: ["Sent!"], cooldown_days: 30 }, { name: "off", keywords: ["x"], dm_text: "y", enabled: false }] };

test("migration: an existing single-account data volume starts and keeps working", async (t) => {
  const dir = tempDir(t);
  legacyDatabase(dir);
  writeFileSync(join(dir, "rules.json"), JSON.stringify(RULES_FILE));
  assert.equal(databasePath(dir), join(dir, "comenta-dm.sqlite")); // the file it already has is the one it opens
  const env = { accessToken: "", accountId: "", rulesFile: join(dir, "rules.json"), dataDir: dir };
  const app = makeApp({ rules: null, env, dbPath: databasePath(dir) });
  t.after(() => app.store.close());

  const [account] = app.accounts.list();
  assert.deepEqual([app.accounts.list().length, account.id, account.token, account.token_at], [1, ACCOUNT, UNIFIED_TOKEN, 1764000000000]);
  assert.equal(app.store.get("old1").account_id, ACCOUNT);
  assert.deepEqual(app.store.rules().map((r) => [r.name, r.enabled, r.account_id]), [["demo", true, null], ["off", false, null]]);
  assert.equal(app.getRules().length, 1);

  // The comment that was waiting goes out, and a new one is answered.
  await app.processor.tick();
  assert.equal(app.store.get("old2").status, "sent");
  await deliver(app, commentPayload({ id: "new1", userId: "u9" }));
  assert.equal(app.fetch.messages().at(-1).url, `https://graph.facebook.com/v26.0/${ACCOUNT}/messages`);
  assert.equal(app.lines.join("\n").includes(UNIFIED_TOKEN), false);
});

test("migration: runs once, so a removed account or rule does not come back on restart", async (t) => {
  const dir = tempDir(t);
  legacyDatabase(dir);
  writeFileSync(join(dir, "rules.json"), JSON.stringify(RULES_FILE));
  const env = { accessToken: "", accountId: "", rulesFile: join(dir, "rules.json"), dataDir: dir };
  let app = makeApp({ rules: null, env, dbPath: databasePath(dir) });
  app.accounts.remove(ACCOUNT);
  for (const r of app.store.rules()) app.store.deleteRule(r.id);
  app.store.close();
  app = makeApp({ rules: null, env, dbPath: databasePath(dir) });
  t.after(() => app.store.close());
  assert.equal(app.accounts.list().length, 0);
  assert.equal(app.store.rules().length, 0);
});

test("migration: the .env of a single-account install still creates its account", () => {
  const app = makeApp(); // IG_ACCESS_TOKEN and IG_ACCOUNT_ID, as before
  assert.deepEqual(app.accounts.list().map((a) => [a.id, a.token]), [[ACCOUNT, UNIFIED_TOKEN]]);
  const idOnly = makeApp({ env: { accessToken: "" } });
  assert.deepEqual(idOnly.accounts.list().map((a) => [a.id, idOnly.accounts.tokenState(a)]), [[ACCOUNT, "missing"]]);
  assert.equal(makeApp({ env: { accessToken: "", accountId: "" } }).accounts.list().length, 0);
});

test("migration: an Instagram login token stored without its account id takes the id of the first webhook", async (t) => {
  const dir = tempDir(t);
  legacyDatabase(dir, { token: IG_TOKEN, accountId: "" });
  const app = makeApp({ env: { accessToken: "", accountId: "" }, dbPath: databasePath(dir) });
  t.after(() => app.store.close());
  assert.equal(app.accounts.list()[0].id, PENDING_ID);
  await deliver(app, commentPayload({ id: "n1", userId: "u7" }));
  assert.deepEqual(app.accounts.list().map((a) => a.id), [ACCOUNT]);
  assert.equal(app.store.get("old1").account_id, ACCOUNT);
  assert.equal(app.store.get("n1").status, "sent");
  assert.equal(app.fetch.messages().at(-1).url, "https://graph.instagram.com/v26.0/me/messages");
});

test("a fresh install opens replybits.sqlite and starts with no accounts and no rules", (t) => {
  const dir = tempDir(t);
  assert.equal(databasePath(dir), join(dir, "replybits.sqlite"));
  const config = { ...makeApp().config, accessToken: "", accountId: "", dataDir: dir, rulesFile: join(dir, "missing.json") };
  const app = createApp({ config, write: () => {} });
  t.after(() => app.store.close());
  assert.equal(app.accounts.list().length, 0);
  assert.equal(app.getRules().length, 0);
});

// ---------- connecting accounts ----------

// Meta's side of the login: the code gives a token, and the token names the accounts that were shared.
function loginFetch(shared) {
  const calls = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method ?? "GET" });
    if (u.includes("/oauth/access_token")) return json({ access_token: OTHER_TOKEN });
    if (u.includes("/assigned_instagram_accounts")) return json({ data: shared });
    if (u.includes("/subscribed_apps")) return json({ success: true });
    return json({});
  };
  fetch.calls = calls;
  return fetch;
}

test("connect: one login can add several accounts, each subscribed to comments", async () => {
  const fetch = loginFetch([{ id: OTHER, username: "second" }, { id: "17841400000000003", username: "third" }]);
  const app = makeApp({ fetch });
  const out = await app.connector.complete({ state: app.connector.newState(), code: "the-code" });
  assert.equal(out.ok, true);
  assert.deepEqual(app.accounts.list().map((a) => [a.id, a.username, a.token]), [[ACCOUNT, null, UNIFIED_TOKEN], [OTHER, "second", OTHER_TOKEN], ["17841400000000003", "third", OTHER_TOKEN]]);
  assert.deepEqual(fetch.calls.filter((c) => c.url.includes("/subscribed_apps")).map((c) => c.url.split("?")[0]), [`https://graph.facebook.com/v26.0/${OTHER}/subscribed_apps`, "https://graph.facebook.com/v26.0/17841400000000003/subscribed_apps"]);
  assert.equal(app.lines.join("\n").includes(OTHER_TOKEN), false);
  assert.equal(app.lines.join("\n").includes("the-code"), false);
});

test("connect: a state works once, expires, and an empty login is refused", async () => {
  const app = makeApp({ fetch: loginFetch([]) });
  const state = app.connector.newState();
  assert.deepEqual(await app.connector.complete({ state: "1.bad", code: "c" }), { ok: false, status: 403, reason: "bad_state" });
  assert.equal((await app.connector.complete({ state, code: "c" })).reason, "no_account_shared");
  assert.equal((await app.connector.complete({ state, code: "c" })).reason, "bad_state"); // used
  assert.equal((await app.connector.complete({ state: app.connector.newState(undefined, app.clock.t - 16 * MIN), code: "c" })).reason, "bad_state");
  assert.equal((await app.connector.complete({ state: app.connector.newState(), error: "access_denied" })).reason, "denied");
});

test("connect: reads the code and state out of a pasted callback address", () => {
  const { connector } = makeApp();
  assert.deepEqual(connector.fromPastedUrl(" https://dm.example.test/auth/callback?code=AQD&state=9.abc#_=_ "), { state: "9.abc", code: "AQD", error: null });
  assert.equal(connector.fromPastedUrl("https://dm.example.test/auth/callback?error=access_denied&error_description=No&state=9.abc").error, "No");
  for (const bad of ["", "not a url", "https://dm.example.test/auth/callback", "https://dm.example.test/auth/callback?code=AQD"]) assert.equal(connector.fromPastedUrl(bad), null);
});

test("/healthz says only that the service is up, unless asked with HEALTH_TOKEN or an administrator's session", async (t) => {
  const { panel, PASSWORD } = await import("./panel-helper.js");
  const p = await panel(t);
  const get = (headers = {}) => fetch(`${p.base}/healthz`, { headers });
  // Anybody: the status code and { ok: true }, nothing about accounts, queues or the webhook.
  const open = await get();
  assert.equal(open.status, 200);
  assert.equal(open.headers.get("cache-control"), "no-store");
  assert.deepEqual(await open.json(), { ok: true });
  for (const auth of ["Bearer wrong-token-0123456789", `Bearer ${HEALTH_TOKEN}x`, `Basic ${HEALTH_TOKEN}`, HEALTH_TOKEN]) assert.deepEqual(await (await get({ Authorization: auth })).json(), { ok: true }, auth);
  assert.equal((await fetch(`${p.base}/healthz`, { method: "HEAD" })).status, 200);
  // The token: the details.
  const detail = await (await get({ Authorization: `Bearer ${HEALTH_TOKEN}` })).json();
  assert.equal(detail.accounts[0].id, ACCOUNT);
  // An administrator's session: the details. An editor's: not.
  await p.login(PASSWORD, {}, { twoStep: false });
  assert.ok(JSON.parse((await p.request("/healthz")).text).accounts);
  p.addUser("eva", "editor");
  const eva = p.as("eva");
  await eva.login("eva-password-123", {}, { twoStep: false });
  assert.deepEqual(JSON.parse((await eva.request("/healthz")).text), { ok: true });
  // Without HEALTH_TOKEN set, a bearer token is never enough.
  const q = await panel(t, { env: { healthToken: "" } });
  assert.deepEqual(await (await fetch(`${q.base}/healthz`, { headers: { Authorization: "Bearer " } })).json(), { ok: true });
});

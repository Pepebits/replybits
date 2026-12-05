import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNT, RULES, makeApp } from "./helpers.js";
import { panel } from "./panel-helper.js";
import { FIELDS } from "../src/inbox.js";
import { CONVERSATIONS, FIRST_LOOKBACK_MS, HOLD_MS, FAILURES_TO_ALERT, PER_CONVERSATION, RUN_MS } from "../src/appsync.js";
import { graphMessage, metaTime } from "../src/meta.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const ANA = "6100000000000001";
const LUIS = "6100000000000002";
const OWN = "tienda.demo";
// Meta's time format in the Conversations API: "2022-07-12T19:11:07+0000".
const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "+0000");
const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const err = (status, error) => new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } });

// One message as Meta gives it (fields id, created_time, from, to, message): from the account or from the person.
const own = (mid, at, text, person = ANA, username = "ana") => ({ id: mid, created_time: iso(at), from: { username: OWN, id: ACCOUNT }, to: { data: [{ username, id: person }] }, message: text });
const theirs = (mid, at, text, person = ANA, username = "ana") => ({ id: mid, created_time: iso(at), from: { username, id: person }, to: { data: [{ username: OWN, id: ACCOUNT }] }, message: text });

// The Graph API as the sync sees it. `convs`: [{ id, at, messages }] newest first, `messages` newest first as Meta lists
// them. Pages of `limit`, read with the `after` cursor. `fail`: a function that answers instead (or null to go on).
// Every call is kept; a POST to /messages (a send) is answered but must never come.
function graph({ convs = [], fail = null, idsOnly = false } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method ?? "GET";
    calls.push({ url: u, method, auth: init.headers?.Authorization ?? null });
    if (method === "POST") return ok({ recipient_id: ANA, message_id: "mid-sent" });
    const failed = fail?.(u, calls);
    if (failed) return failed;
    if (u.pathname.endsWith("/conversations")) {
      const limit = Number(u.searchParams.get("limit"));
      const from = Number(u.searchParams.get("after") ?? 0);
      const page = convs.slice(from, from + limit);
      const more = from + limit < convs.length;
      return ok({ data: page.map((c) => ({ id: c.id, updated_time: iso(c.at) })), ...(more ? { paging: { cursors: { before: "QVFIUb", after: String(from + limit) }, next: `https://graph.facebook.com/v26.0/${ACCOUNT}/conversations?after=${from + limit}` } } : { paging: { cursors: { before: "QVFIUb", after: "QVFIUend" } } }) });
    }
    const id = decodeURIComponent(u.pathname.split("/").pop());
    const fields = u.searchParams.get("fields") ?? "";
    if (fields.startsWith("messages")) {
      const c = convs.find((x) => x.id === id);
      if (!c) return err(400, { code: 100, message: "Unsupported get request." });
      const limit = Number(fields.match(/limit\((\d+)\)/)?.[1] ?? 20);
      const list = c.messages.slice(0, limit).map((m) => (idsOnly ? { id: m.id, created_time: m.created_time } : m));
      return ok({ messages: { data: list, paging: { cursors: { after: "x" } } }, id });
    }
    for (const c of convs) {
      const m = c.messages.find((x) => x.id === id);
      if (m) return ok(m);
    }
    return err(400, { code: 100, message: "Unsupported get request." });
  };
  fetch.calls = calls;
  fetch.sends = () => calls.filter((c) => c.method === "POST");
  fetch.lists = () => calls.filter((c) => c.url.pathname.endsWith("/conversations"));
  fetch.reads = () => calls.filter((c) => (c.url.searchParams.get("fields") ?? "").startsWith("messages"));
  return fetch;
}

// An app with the sync on and its account subscribed to messages.
function syncApp({ convs = [], fail = null, rules = RULES, env = {}, idsOnly = false } = {}) {
  const fetch = graph({ convs, fail, idsOnly });
  const app = makeApp({ fetch, rules, env: { appSync: true, appSyncMinutes: 5, ...env } });
  app.store.setSubscription(ACCOUNT, FIELDS, null, app.clock.t);
  app.store.saveAccount({ id: ACCOUNT, username: OWN }, app.clock.t);
  return { app, fetch };
}
const sync = (app) => app.appSync.syncAccount(ACCOUNT);
const thread = (app, person = ANA) => app.store.messagesOf(app.store.contactByUser(ACCOUNT, person).id);
const dm = (app, mid, text, at, person = ANA) => app.inbox.ingest({ object: "instagram", entry: [{ id: ACCOUNT, time: at, messaging: [{ sender: { id: person }, recipient: { id: ACCOUNT }, timestamp: at, message: { mid, text } }] }] });

test("app sync: Meta's message format is read, ids and times checked, and nothing empty kept", () => {
  assert.equal(metaTime("2022-07-12T19:11:07+0000"), Date.UTC(2022, 6, 12, 19, 11, 7));
  assert.equal(metaTime("1764400000"), 1764400000000);
  assert.equal(metaTime("not a time"), null);
  const m = graphMessage({ id: "aWdfZAG1faXRlbToxOklHTWVzc2FnZAUlE", created_time: "2026-11-29T11:00:00+0000", from: { username: OWN, id: ACCOUNT }, to: { data: [{ username: "ana", id: ANA }] }, message: "Hola" });
  assert.deepEqual(m, { mid: "aWdfZAG1faXRlbToxOklHTWVzc2FnZAUlE", at: Date.UTC(2026, 10, 29, 11), fromId: ACCOUNT, fromUsername: OWN, toId: ANA, toUsername: "ana", text: "Hola", kind: "text" });
  assert.equal(graphMessage({ id: "x1", created_time: "2026-11-29T11:00:00+0000", from: { id: ANA }, attachments: { data: [{ image_data: { url: "https://x" } }] } }).kind, "photo");
  assert.equal(graphMessage({ id: "x1", created_time: "2026-11-29T11:00:00+0000", from: { id: ANA } }), null);
  assert.equal(graphMessage({ id: "<script>", created_time: "2026-11-29T11:00:00+0000", message: "x" }), null);
  assert.equal(graphMessage({ id: "x1", created_time: "2026-11-29T11:00:00+0000", from: { id: "1; DROP", username: "<b>" }, message: "x" }).fromId, null);
});

test("app sync: conversations are paged with the cursor and paging stops at the last run's point", async () => {
  const start = Date.UTC(2026, 10, 29, 12);
  const at = (min) => start - min * MIN;
  // Three changed within the first day, then one older than the first run looks back: it is never read.
  const convs = [
    { id: "c-1", at: at(5), messages: [own("m-1b", at(5), "Te lo mando hoy"), theirs("m-1a", at(8), "¿Tenéis talla M?")] },
    { id: "c-2", at: at(30), messages: [own("m-2a", at(30), "Gracias a ti", LUIS, "luis")] },
    { id: "c-3", at: at(90), messages: [theirs("m-3a", at(90), "hola", "6100000000000003", "eva")] },
    { id: "c-old", at: start - FIRST_LOOKBACK_MS - HOUR, messages: [own("m-old", start - FIRST_LOOKBACK_MS - HOUR, "viejo")] },
  ];
  const { app, fetch } = syncApp({ convs });
  const out = await sync(app);
  assert.equal(out.ok, true);
  assert.equal(out.conversations, 3);
  assert.deepEqual(fetch.reads().map((c) => c.url.pathname.split("/").pop()), ["c-1", "c-2", "c-3"]);
  // Unified login token: graph.facebook.com, the account's id in the path, the token in the header only.
  const list = fetch.lists()[0].url;
  assert.equal(list.host, "graph.facebook.com");
  assert.equal(list.pathname, `/v26.0/${ACCOUNT}/conversations`);
  assert.equal(list.searchParams.get("platform"), "instagram");
  assert.equal(list.searchParams.get("access_token"), null);
  assert.match(fetch.lists()[0].auth, /^Bearer EAA/);
  assert.equal(app.store.contactByUser(ACCOUNT, ANA).username, "ana");
  assert.deepEqual(thread(app).map((m) => [m.direction, m.source, m.text, m.at]), [["in", null, "¿Tenéis talla M?", at(8)], ["out", "instagram", "Te lo mando hoy", at(5)]]);
  assert.equal(app.store.contactByUser(ACCOUNT, "6100000000000003").last_in_at, at(90));
  assert.equal(app.store.hasMessage(ACCOUNT, "m-old"), false);
  // The next run starts where this one ended, a little before: only the newest conversation is read again, and
  // nothing is stored twice.
  assert.equal(app.store.account(ACCOUNT).sync_since, at(5));
  app.clock.t += 5 * MIN;
  const before = fetch.reads().length;
  const again = await sync(app);
  assert.deepEqual(fetch.reads().slice(before).map((c) => c.url.pathname.split("/").pop()), ["c-1"]);
  assert.deepEqual([again.conversations, again.stored], [1, 0]);
  assert.equal(fetch.lists().length, 2);
});

test("app sync: past one page the cursor is followed, and a run never reads more than its limit", async () => {
  const start = Date.UTC(2026, 10, 29, 12);
  const convs = Array.from({ length: CONVERSATIONS + 30 }, (_, i) => ({ id: `c-${i}`, at: start - (i + 2) * MIN, messages: [own(`m-${i}`, start - (i + 2) * MIN, `hola ${i}`, String(6200000000000000 + i))] }));
  const { app, fetch } = syncApp({ convs });
  const out = await sync(app);
  assert.equal(out.conversations, CONVERSATIONS);
  assert.equal(fetch.reads().length, CONVERSATIONS);
  // The second page came by the cursor of the first, never by Meta's own address.
  assert.equal(fetch.lists().length, 2);
  assert.equal(fetch.lists()[1].url.searchParams.get("after"), "25");
  assert.equal(fetch.lists()[1].url.host, "graph.facebook.com");
  // Meta's 20 most recent messages of each, no more.
  assert.equal(fetch.reads()[0].url.searchParams.get("fields"), `messages.limit(${PER_CONVERSATION}){id,created_time,from,to,message,attachments}`);
  assert.equal(fetch.sends().length, 0);
});

test("app sync: without who sent each message, each one is asked for on its own", async () => {
  const start = Date.UTC(2026, 10, 29, 12);
  const convs = [{ id: "c-1", at: start - 5 * MIN, messages: [own("m-1b", start - 5 * MIN, "Vale"), theirs("m-1a", start - 9 * MIN, "¿Abrís mañana?")] }];
  const { app, fetch } = syncApp({ convs, idsOnly: true });
  await sync(app);
  assert.equal(fetch.calls.filter((c) => c.url.searchParams.get("fields") === "id,created_time,from,to,message,attachments").length, 2);
  assert.deepEqual(thread(app).map((m) => m.text), ["¿Abrís mañana?", "Vale"]);
});

test("app sync: nothing is stored twice, whether ReplyBits sent it, the webhook brought it or a run already did", async () => {
  const start = Date.UTC(2026, 10, 29, 12);
  const convs = [
    {
      id: "c-1",
      at: start - 3 * MIN,
      messages: [own("m-app-1", start - 3 * MIN, "Te escribo luego desde la tienda"), own("m-lost", start - 10 * MIN + 2000, "¿Te lo reservo?"), own("mid-sent", start - 15 * MIN, "Son 20 €"), theirs("m-in-1", start - 20 * MIN, "¿Precio?")],
    },
  ];
  const { app, fetch } = syncApp({ convs });
  // The person wrote by webhook, and a reply typed in the panel went out with Meta's id "mid-sent".
  dm(app, "m-in-1", "¿Precio?", start - 20 * MIN);
  app.clock.t = start - 15 * MIN;
  app.inbox.queueReply(app.store.contactByUser(ACCOUNT, ANA), "Son 20 €", "admin");
  await app.processor.tick();
  assert.equal(thread(app).at(-1).mid, "mid-sent");
  // A reply sent from here whose Meta id was never kept: the sync finds it by its text, close in time.
  app.clock.t = start - 10 * MIN;
  const lost = app.store.addMessage({ accountId: ACCOUNT, userId: ANA, direction: "out", kind: "text", text: "¿Te lo reservo?", at: start - 10 * MIN, source: "manual", sentBy: "admin", status: "sent" });
  app.clock.t = start;
  const out = await sync(app);
  assert.deepEqual([out.stored, out.adopted], [1, 1]);
  assert.deepEqual(thread(app).map((m) => [m.mid, m.source, m.text]), [["m-in-1", null, "¿Precio?"], ["mid-sent", "manual", "Son 20 €"], ["m-lost", "manual", "¿Te lo reservo?"], ["m-app-1", "instagram", "Te escribo luego desde la tienda"]]);
  assert.equal(app.store.message(lost).mid, "m-lost");
  // A second run, and the echo of the app's message coming by webhook after all: still one of each.
  app.clock.t += 6 * MIN;
  await sync(app);
  app.inbox.ingest({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging: [{ sender: { id: ACCOUNT }, recipient: { id: ANA }, timestamp: start - 3 * MIN, message: { mid: "m-app-1", text: "Te escribo luego desde la tienda", is_echo: true } }] }] });
  assert.equal(thread(app).length, 4);
  // The only send is the panel's reply.
  assert.equal(fetch.sends().length, 1);
});

test("app sync: a reply kept as 'may have been sent' that Meta shows is marked sent, never sent again", async () => {
  const start = Date.UTC(2026, 10, 29, 12);
  const convs = [{ id: "c-1", at: start - 9 * MIN, messages: [own("m-x", start - 9 * MIN, "Mañana abrimos a las 10")] }];
  const { app, fetch } = syncApp({ convs });
  dm(app, "m-in", "¿Horario?", start - 30 * MIN);
  const id = app.store.addMessage({ accountId: ACCOUNT, userId: ANA, direction: "out", kind: "text", text: "Mañana abrimos a las 10", at: start - 10 * MIN, source: "manual", sentBy: "admin", status: "queued" });
  app.store.replyDone(id, "failed", { error: "may_have_been_sent" });
  assert.equal(app.store.message(id).status, "failed");
  await sync(app);
  const row = app.store.message(id);
  assert.deepEqual([row.mid, row.status, row.error], ["m-x", "sent", null]);
  assert.equal(thread(app).filter((m) => m.text === "Mañana abrimos a las 10").length, 1);
  assert.equal(fetch.sends().length, 0);
});

test("app sync: a reply from the app stops the runs started before it and keeps DM automations quiet for 24 hours", async () => {
  const start = Date.UTC(2026, 10, 29, 12);
  const rules = { rules: [...RULES.rules, { name: "hola", trigger: "dm", keywords: ["HOLA"], dm_text: "¡Hola!" }] };
  const reply = start - 10 * MIN;
  const convs = [{ id: "c-1", at: reply, messages: [own("m-app", reply, "Ya te atiendo yo")] }];
  const { app, fetch } = syncApp({ convs, rules });
  dm(app, "m-in", "una duda", start - 40 * MIN);
  const c = app.store.contactByUser(ACCOUNT, ANA);
  const before = app.store.startRun({ ruleId: 1, version: 1, accountId: ACCOUNT, contactId: c.id, userId: ANA, status: "active", dueAt: start + HOUR, at: start - 30 * MIN });
  const after = app.store.startRun({ ruleId: 1, version: 1, accountId: ACCOUNT, contactId: c.id, userId: ANA, status: "waiting", dueAt: start + HOUR, at: start - 5 * MIN });
  assert.equal(app.store.contact(c.id).unread, 1);
  await sync(app);
  assert.equal(app.store.run(before).status, "stopped");
  assert.equal(app.store.run(after).status, "waiting");
  // Answered from the app: nothing unread, and a keyword now is left to the person answering.
  assert.equal(app.store.contact(c.id).unread, 0);
  assert.equal(app.store.manualReplySince(ACCOUNT, ANA, start - 24 * HOUR), true);
  assert.equal(app.processor.decide({ trigger: "dm", accountId: ACCOUNT, userId: ANA, text: "HOLA", commentId: "m:x" }).reason, "manual_conversation");
  // 24 hours after the app's reply the rule applies again.
  app.clock.t = reply + 24 * HOUR + MIN;
  assert.equal(app.processor.decide({ trigger: "dm", accountId: ACCOUNT, userId: ANA, text: "HOLA", commentId: "m:y" }).decision, "queue");
  assert.equal(app.logs().some((l) => l.event === "run" && l.reason === "manual_reply" && l.source === "app_sync"), true);
  assert.equal(fetch.sends().length, 0);
});

test("app sync: a message the webhook missed is stored, never sets off an automation nor a notification, unread only when unanswered", async () => {
  const start = Date.UTC(2026, 10, 29, 12);
  const rules = { rules: [...RULES.rules, { name: "hola", trigger: "dm", keywords: ["HOLA"], dm_text: "¡Hola!" }] };
  const convs = [
    { id: "c-1", at: start - 5 * MIN, messages: [theirs("m-late", start - 5 * MIN, "HOLA", ANA)] },
    { id: "c-2", at: start - 6 * MIN, messages: [own("m-own", start - 6 * MIN, "Sí, hay", LUIS, "luis"), theirs("m-luis", start - 8 * MIN, "HOLA ¿hay stock?", LUIS, "luis")] },
  ];
  const { app, fetch } = syncApp({ convs, rules });
  let notified = 0;
  let poked = 0;
  app.live.setIncoming((rows) => (notified += rows.length));
  app.live.check();
  const poke = app.live.poke;
  app.live.poke = () => (poked++, poke());
  const latest = app.store.inboxState().latest;
  await sync(app);
  // The open pages hear of it at once: new messages, the list moved.
  assert.equal(poked, 1);
  assert.ok(app.store.inboxState().latest > latest);
  app.live.check();
  await app.processor.tick();
  assert.equal(notified, 0);
  assert.equal(app.store.get("m:m-late"), null);
  assert.equal(app.store.get("m:m-luis"), null);
  assert.equal(fetch.sends().length, 0);
  assert.equal(app.store.contactByUser(ACCOUNT, ANA).unread, 1);
  assert.equal(app.store.contactByUser(ACCOUNT, LUIS).unread, 0);
  assert.ok(thread(app).every((m) => m.synced_at === start));
});

test("app sync: a message newer than a minute waits for the next run, and a dry run still syncs", async () => {
  const start = Date.UTC(2026, 10, 29, 12);
  const convs = [{ id: "c-1", at: start - 10_000, messages: [own("m-new", start - 10_000, "recién enviado"), own("m-ok", start - 3 * MIN, "antes")] }];
  const { app, fetch } = syncApp({ convs, env: { dryRun: true } });
  await sync(app);
  assert.deepEqual(thread(app).map((m) => m.mid), ["m-ok"]);
  app.clock.t += 5 * MIN;
  await sync(app);
  assert.deepEqual(thread(app).map((m) => m.mid), ["m-ok", "m-new"]);
  assert.equal(fetch.sends().length, 0);
});

test("app sync: runs on its interval, never when switched off, and only for accounts that get their messages here", async () => {
  const start = Date.UTC(2026, 10, 29, 12);
  const { app, fetch } = syncApp({ convs: [{ id: "c-1", at: start - 3 * MIN, messages: [own("m-1", start - 3 * MIN, "hola")] }] });
  await app.appSync.tick();
  assert.equal(fetch.lists().length, 1);
  app.clock.t += 4 * MIN;
  await app.appSync.tick();
  assert.equal(fetch.lists().length, 1);
  app.clock.t += MIN;
  await app.appSync.tick();
  assert.equal(fetch.lists().length, 2);
  app.settings.save({ appSync: "false" });
  app.clock.t += HOUR;
  await app.appSync.tick();
  assert.equal(fetch.lists().length, 2);
  app.settings.save({ appSync: "true", appSyncMinutes: "1" });
  assert.equal(app.config.appSyncMinutes, 5);
  assert.deepEqual(app.settings.save({ appSyncMinutes: "1" }).errors, { appSyncMinutes: "range" });
  // Comments only: Meta does not send this account's messages here, there is nothing to sync.
  app.store.setSubscription(ACCOUNT, "comments", null, app.clock.t);
  await app.appSync.tick();
  assert.equal(fetch.lists().length, 2);
  assert.deepEqual(await app.appSync.syncAccount(ACCOUNT, { manual: true }), { ok: false, reason: "not_eligible" });
});

test("app sync: a rate limit holds the account, longer each time, and the run is tried again after it", async () => {
  let limited = 2;
  const start = Date.UTC(2026, 10, 29, 12);
  const { app, fetch } = syncApp({
    convs: [{ id: "c-1", at: start - 3 * MIN, messages: [own("m-1", start - 3 * MIN, "hola")] }],
    fail: (u) => (u.pathname.endsWith("/conversations") && limited-- > 0 ? err(400, { code: 80002, message: "There have been too many calls to this Instagram account." }) : null),
  });
  assert.equal((await sync(app)).cause, "rate_limit");
  const held = app.appSync.pausedUntil(ACCOUNT);
  assert.equal(held, start + HOLD_MS);
  assert.equal((await sync(app)).reason, "held");
  assert.equal(fetch.lists().length, 1);
  app.clock.t = held + 1;
  assert.equal((await sync(app)).cause, "rate_limit");
  assert.equal(app.appSync.pausedUntil(ACCOUNT), app.clock.t + 2 * HOLD_MS);
  app.clock.t = app.appSync.pausedUntil(ACCOUNT) + 1;
  assert.equal((await sync(app)).ok, true);
  assert.equal(app.appSync.pausedUntil(ACCOUNT), 0);
  assert.equal(app.store.account(ACCOUNT).sync_failures, 0);
});

test("app sync: failing runs raise an alert with a plain cause, and the next run that works resolves it", async () => {
  let failing = true;
  const start = Date.UTC(2026, 10, 29, 12);
  const { app } = syncApp({
    convs: [{ id: "c-1", at: start - 3 * MIN, messages: [own("m-1", start - 3 * MIN, "hola")] }],
    fail: (u) => (failing && u.pathname.endsWith("/conversations") ? err(500, { code: 2, message: "An unexpected error has occurred." }) : null),
  });
  for (let i = 1; i < FAILURES_TO_ALERT; i++) {
    await sync(app);
    app.clock.t += 5 * MIN;
  }
  assert.equal(app.alerts.active().length, 0);
  await sync(app);
  const [alert] = app.alerts.active();
  assert.deepEqual([alert.kind, alert.account_id, alert.detail], ["app_sync_failing", ACCOUNT, "meta"]);
  assert.match(app.alerts.words(alert, "es").fix, /^Meta ha respondido con un error\./);
  // Editors do not see it: only an administrator can fix it.
  assert.equal(app.alerts.active({ role: "editor" }).length, 0);
  failing = false;
  app.clock.t += 5 * MIN;
  await sync(app);
  assert.equal(app.alerts.active().length, 0);
});

test("app sync: a refused permission is told at once, in the owner's words", async () => {
  const { app } = syncApp({ fail: () => err(403, { code: 10, message: "(#10) Application does not have permission for this action" }) });
  const out = await sync(app);
  assert.equal(out.cause, "permission");
  const [alert] = app.alerts.active();
  assert.equal(alert.detail, "permission");
  assert.match(app.alerts.words(alert, "es").title, /Lo que respondes desde la app no llega a la bandeja de @tienda\.demo/);
  assert.match(app.alerts.words(alert, "es").fix, /instagram_business_manage_messages/);
  assert.match(app.alerts.words(alert, "en").fix, /Meta does not allow reading the conversations/);
  assert.equal(app.store.account(ACCOUNT).sync_error, "permission");
});

test("app sync: a conversation Meta will not give is skipped, the rest is read", async () => {
  const start = Date.UTC(2026, 10, 29, 12);
  const { app } = syncApp({ convs: [{ id: "c-gone", at: start - 2 * MIN, messages: null }, { id: "c-1", at: start - 3 * MIN, messages: [own("m-1", start - 3 * MIN, "hola")] }], fail: (u) => (u.pathname.endsWith("/c-gone") ? err(400, { code: 100, message: "Unsupported get request." }) : null) });
  const out = await sync(app);
  assert.equal(out.ok, true);
  assert.equal(out.stored, 1);
});

test("app sync: Sincronizar ahora is for administrators, with CSRF, and says what came of it", async (t) => {
  const start = Date.UTC(2026, 10, 29, 12);
  const fetch = graph({ convs: [{ id: "c-1", at: start - 3 * MIN, messages: [own("m-1", start - 3 * MIN, "Desde el móvil")] }] });
  const p = await panel(t, { fetch, env: { appSync: true, appSyncMinutes: 5 } });
  await p.login();
  p.app.store.setSubscription(ACCOUNT, FIELDS, null, p.app.clock.t);
  p.app.store.saveAccount({ id: ACCOUNT, username: OWN }, p.app.clock.t);
  const before = (await p.request("/panel/accounts")).text;
  assert.match(before, /Mensajes de la app/);
  assert.match(before, /Todavía no se ha sincronizado\./);
  // Without the form's token: refused, nothing read.
  const bare = await p.request(`/panel/accounts/${ACCOUNT}/sync`, { method: "POST", form: {} });
  assert.equal(bare.status, 403);
  assert.equal(fetch.lists().length, 0);
  const done = await p.post(`/panel/accounts/${ACCOUNT}/sync`);
  assert.equal(done.status, 303);
  assert.equal(done.location, `/panel/accounts?m=accounts.synced#sync-${ACCOUNT}`);
  const page = (await p.request(done.location)).text;
  assert.match(page, /Sincronizado\. Lo que respondiste desde la app ya está en la bandeja\./);
  assert.match(page, /Última sincronización: /);
  assert.equal(p.app.store.events(5, 0)[0].kind, "accounts.synced");
  // In the conversation, on the account's side, labelled as typed in the app.
  const c = p.app.store.contactByUser(ACCOUNT, ANA);
  const thread = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.match(thread, /Desde la app de Instagram/);
  assert.match(thread, /Desde el móvil/);
  // An editor is refused; an account that does not exist is a 404.
  await p.addUser("eli", "editor");
  const eli = p.as("eli");
  await eli.login("eli-password-123", {}, { twoStep: false });
  assert.equal((await eli.post(`/panel/accounts/${ACCOUNT}/sync`)).status, 403);
  assert.equal((await p.post("/panel/accounts/999/sync")).status, 404);
  assert.equal(fetch.sends().length, 0);
});

test("app sync: Ajustes switches it and sets the interval", async (t) => {
  const p = await panel(t, { env: { appSync: true, appSyncMinutes: 5 } });
  await p.login();
  let page = (await p.request("/panel/settings")).text;
  assert.match(page, /Respuestas desde la app de Instagram/);
  assert.match(page, /Cada 5 minutos se leen tus conversaciones/);
  const saved = await p.post("/panel/settings/behaviour", { appSyncMinutes: "10" });
  assert.equal(saved.location, "/panel/settings?m=settings.saved#app-sync");
  assert.equal(p.app.config.appSyncMinutes, 10);
  assert.equal((await p.post("/panel/settings/behaviour", { appSyncMinutes: "0" })).status, 422);
  const off = await p.post("/panel/settings/behaviour", { appSync: "0" });
  assert.equal(off.location, "/panel/settings?m=settings.saved#app-sync");
  assert.equal(p.app.config.appSync, false);
  page = (await p.request("/panel/settings")).text;
  assert.match(page, /Lo que respondes desde la app de Instagram no aparece en la bandeja\./);
});

test("app sync: a run that takes too long stops, keeps what it stored and tries again at the next one", async () => {
  const start = Date.UTC(2026, 10, 29, 12);
  const convs = Array.from({ length: 30 }, (_, i) => ({ id: `c-${i}`, at: start - (i + 2) * MIN, messages: [own(`m-${i}`, start - (i + 2) * MIN, `hola ${i}`, String(6200000000000000 + i))] }));
  let app;
  // Meta answers, but each answer takes half a minute.
  const built = syncApp({ convs, fail: () => ((app.clock.t += 30_000), null) });
  app = built.app;
  const out = await sync(app);
  assert.deepEqual([out.ok, out.cause], [false, "timeout"]);
  const read = built.fetch.reads().length;
  assert.ok(read > 0 && read < convs.length);
  assert.ok(built.fetch.calls.length <= RUN_MS / 30_000 + 1);
  assert.equal(app.store.account(ACCOUNT).sync_since, null);
  assert.equal(app.store.account(ACCOUNT).sync_error, "timeout");
  assert.ok(app.store.hasMessage(ACCOUNT, "m-0"));
});

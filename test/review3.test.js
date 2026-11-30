// Regression tests for the third security review: each one failed before its fix.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNT, commentPayload, makeApp, metaError, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";
import { parseRules, importRules } from "../src/rules.js";
import { normalizeGraph } from "../src/flows.js";
import { createMediaList } from "../src/media.js";
import { openStore } from "../src/store.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const PERSON = "6100000000000009";
const OTHER = "6100000000000010";
let seq = 0;
// The tick a delivery starts by itself runs on its own: wait for it to end before looking.
const settle = () => new Promise((r) => setTimeout(r, 40));
const delivery = (...messaging) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging }] });
const dm = (text, from = PERSON) => ({ sender: { id: from }, recipient: { id: ACCOUNT }, message: { mid: `r3-${++seq}`, text } });
const tap = (payload, from = PERSON) => ({ sender: { id: from }, recipient: { id: ACCOUNT }, postback: { mid: `r3pb-${++seq}`, title: "Sí", payload } });
const textOf = (body) => body.message.text ?? body.message.attachment?.payload?.text;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// Meta's answers: each message gets an id of its own. `before(text)` may throw, or wait, before Meta answers.
function graphFetch(before = async () => {}) {
  let n = 0;
  const f = stubFetch();
  const wrapped = async (url, init) => {
    if (String(url).includes("/messages")) {
      const body = JSON.parse(init.body);
      const res = await f(url, init);
      await before(textOf(body), body);
      if (!res.ok) return res;
      return json({ recipient_id: body.recipient.id ?? PERSON, message_id: `out-${++n}` });
    }
    return f(url, init);
  };
  wrapped.calls = f.calls;
  wrapped.messages = f.messages;
  return wrapped;
}

// A "dm" automation with these steps, its store and a way to write to it.
function setUp(steps, { fetch = graphFetch(), env = {}, rule = { name: "precio", trigger: "dm", keywords: ["PRECIO"], dm_text: "x" } } = {}) {
  const app = makeApp({ rules: null, fetch, env });
  const id = app.store.insertRule(parseRules({ rules: [rule] }, { keepDisabled: true })[0], app.clock.t);
  const { graph, errors } = normalizeGraph({ steps });
  assert.deepEqual(errors, []);
  app.store.publishFlow(id, graph, {}, app.clock.t);
  const send = async (...events) => {
    app.inbox.ingest(delivery(...events));
    await settle();
  };
  const sent = (text) => fetch.messages().filter((c) => textOf(c.body) === text).length;
  const payloads = () => fetch.messages()[0].body.message.attachment.payload.buttons.map((b) => b.payload);
  return { app, id, send, sent, payloads, fetch };
}
const TWO = [
  { id: "s1", type: "start", next: "s2" },
  { id: "s2", type: "message", variants: [{ text: "¿Lo quieres?" }], buttons: [{ id: "b1", title: "Sí", kind: "continue", next: "s3" }, { id: "b2", title: "Otro", kind: "continue", next: "s4" }], next: null },
  { id: "s3", type: "message", variants: [{ text: "SEGUNDO" }], buttons: [], next: null },
  { id: "s4", type: "message", variants: [{ text: "OTRO CAMINO" }], buttons: [], next: null },
];

// ---------- 1. a step message is never sent twice ----------

test("review3: a step message Meta took is sent once when writing it down fails, and written down on the next turn", async () => {
  const { app, send, sent, payloads } = setUp(TWO);
  await send(dm("PRECIO"));
  const original = app.store.runMessage;
  app.store.runMessage = () => {
    throw new Error("database is locked");
  };
  await send(tap(payloads()[0]));
  assert.equal(sent("SEGUNDO"), 1, "one send in the tick where the bookkeeping failed");
  app.store.runMessage = original;
  app.clock.t += MIN;
  await app.processor.tick();
  assert.equal(sent("SEGUNDO"), 1, "never sent again");
  const [run] = app.store.runs();
  assert.equal(run.sent_steps.includes("s3"), true);
  assert.equal(app.store.messagesOf(run.contact_id).filter((m) => m.text === "SEGUNDO").length, 1);
});

test("review3: a run sends one message per turn of the queue at most", async () => {
  const { app, send, sent } = setUp([
    { id: "s1", type: "start", next: "s2" },
    { id: "s2", type: "message", variants: [{ text: "UNO" }], buttons: [], next: "s3" },
    { id: "s3", type: "message", variants: [{ text: "DOS" }], buttons: [], next: "s4" },
    { id: "s4", type: "message", variants: [{ text: "TRES" }], buttons: [], next: null },
  ]);
  await send(dm("PRECIO"));
  // One tick: the first message (the trigger's), then one step of the run.
  assert.deepEqual([sent("UNO"), sent("DOS"), sent("TRES")], [1, 1, 0]);
  await app.processor.tick();
  assert.deepEqual([sent("UNO"), sent("DOS"), sent("TRES")], [1, 1, 1]);
});

// ---------- 5. no answer from Meta is final for ordinary messages ----------

test("review3: a message whose send got no answer is marked 'may have been sent' and never retried", async () => {
  let fail = true;
  const fetch = graphFetch(async (text) => {
    if (fail && (text === "SEGUNDO" || text === "a mano" || text === "x")) throw new TypeError("fetch failed");
  });
  // A step message.
  {
    const { app, send, sent, payloads } = setUp(TWO, { fetch });
    fail = false;
    await send(dm("PRECIO"));
    fail = true;
    await send(tap(payloads()[0]));
    app.clock.t += HOUR;
    await app.processor.tick();
    assert.equal(fetch.messages().filter((c) => textOf(c.body) === "SEGUNDO").length, 1);
    const [run] = app.store.runs();
    assert.deepEqual([run.status, run.error], ["failed", "may_have_been_sent"]);
    // A reply typed in the inbox.
    const c = app.store.contact(run.contact_id);
    app.inbox.queueReply(c, "a mano", "admin");
    await app.processor.tick();
    app.clock.t += HOUR;
    await app.processor.tick();
    assert.equal(fetch.messages().filter((x) => textOf(x.body) === "a mano").length, 1);
    const m = app.store.messagesOf(c.id).find((x) => x.text === "a mano");
    assert.deepEqual([m.status, m.error], ["failed", "may_have_been_sent"]);
  }
  // A message set off by a direct message (no steps: its first message).
  {
    const f2 = graphFetch(async (text) => {
      if (text === "Tu precio") throw new TypeError("fetch failed");
    });
    const app = makeApp({ fetch: f2, rules: { rules: [{ name: "p", trigger: "dm", keywords: ["PRECIO"], dm_text: "Tu precio" }] } });
    app.inbox.ingest(delivery(dm("PRECIO")));
    await settle();
    await app.processor.tick();
    app.clock.t += HOUR;
    await app.processor.tick();
    assert.equal(f2.messages().length, 1);
    const row = app.store.search({}).rows.find((r) => r.trigger === "dm");
    assert.deepEqual([row.status, row.error], ["failed", "may_have_been_sent"]);
  }
});

// ---------- 6. a tap during a send is kept ----------

test("review3: a tap that arrives while a step message is going out is not overwritten by it", async () => {
  let during = null;
  const fetch = graphFetch(async (text) => {
    if (text === "SEGUNDO" && during) {
      const go = during;
      during = null;
      await go();
    }
  });
  const { app, send, sent, payloads } = setUp(TWO, { fetch });
  await send(dm("PRECIO"));
  const [b1, b2] = payloads();
  // While "SEGUNDO" is on its way, the person taps the other button.
  during = async () => app.inbox.ingest(delivery(tap(b2)));
  await send(tap(b1));
  // The first tap's message went out once, and the second tap's way was followed after it.
  const [run] = app.store.runs();
  assert.deepEqual(run.taps.sort(), ["s2.b1", "s2.b2"]);
  assert.deepEqual(run.sent_steps.sort(), ["s2", "s3", "s4"]);
  assert.equal(sent("SEGUNDO"), 1);
  assert.equal(sent("OTRO CAMINO"), 1);
  assert.equal(run.status, "done");
});

// ---------- 4. switched off, a manual reply, old taps ----------

test("review3: switching an automation off stops its runs, a tap never revives an ended run, and a reply by hand stops them", async () => {
  const wait = [
    { id: "s1", type: "start", next: "s2" },
    { id: "s2", type: "message", variants: [{ text: "Hola" }], buttons: [{ id: "b1", title: "Sí", kind: "continue", next: "s4" }], next: "s3" },
    { id: "s3", type: "wait", minutes: 30, next: "s4" },
    { id: "s4", type: "message", variants: [{ text: "RECORDATORIO" }], buttons: [], next: null },
  ];
  {
    const { app, id, send, sent } = setUp(wait);
    await send(dm("PRECIO"));
    app.store.setRuleEnabled(id, false, app.clock.t);
    assert.equal(app.store.runs()[0].status, "stopped");
    app.store.setRuleEnabled(id, true, app.clock.t);
    app.clock.t += HOUR;
    await app.processor.tick();
    assert.equal(sent("RECORDATORIO"), 0);
  }
  {
    // Off while a run is due: the runner stops it rather than sending.
    const { app, id, send, sent, payloads } = setUp(wait);
    await send(dm("PRECIO"));
    const [payload] = payloads();
    app.store.setRuleEnabled(id, false, app.clock.t);
    app.inbox.ingest(delivery(tap(payload)));
    await settle();
    await app.processor.tick();
    assert.equal(sent("RECORDATORIO"), 0, "a tap does not revive it");
  }
  {
    // A reply typed in the inbox stops the person's runs.
    const { app, send, sent } = setUp(wait);
    await send(dm("PRECIO"));
    const [run] = app.store.runs();
    app.inbox.queueReply(app.store.contact(run.contact_id), "Te contesto yo", "admin");
    assert.equal(app.store.runs()[0].status, "stopped");
    app.clock.t += HOUR;
    await app.processor.tick();
    assert.equal(sent("RECORDATORIO"), 0);
  }
  {
    // So does one typed in the Instagram app (its echo).
    const { app, send, sent } = setUp(wait);
    await send(dm("PRECIO"));
    app.inbox.ingest(delivery({ sender: { id: ACCOUNT }, recipient: { id: PERSON }, message: { mid: `app-${++seq}`, text: "Desde el móvil", is_echo: true } }));
    assert.equal(app.store.runs()[0].status, "stopped");
    app.clock.t += HOUR;
    await app.processor.tick();
    assert.equal(sent("RECORDATORIO"), 0);
  }
  {
    // A run that ended (nobody tapped, the wait ran out) is never brought back by a late tap.
    const { app, send, sent, payloads } = setUp([
      { id: "s1", type: "start", next: "s2" },
      { id: "s2", type: "message", variants: [{ text: "Hola" }], buttons: [{ id: "b1", title: "Sí", kind: "continue", next: "s3" }], next: null },
      { id: "s3", type: "message", variants: [{ text: "TARDE" }], buttons: [], next: null },
    ]);
    await send(dm("PRECIO"));
    const [payload] = payloads();
    const run = app.store.runs()[0];
    app.store.moveRun(run.id, { status: "too_late", due_at: null }, { now: app.clock.t });
    await send(tap(payload));
    assert.equal(sent("TARDE"), 0);
    assert.equal(app.store.runs()[0].status, "too_late");
  }
});

// ---------- 2. "the next post" ----------

test("review3: 'the next post' binds only to the account's own new post, confirmed by Instagram, from a keyword comment", async () => {
  const answers = new Map(); // media id -> Instagram's answer, or an Error
  const f = stubFetch();
  const fetch = async (url, init) => {
    const m = String(url).match(/\/(\w+)\?fields=id%2Ctimestamp%2Cowner/);
    if (m) {
      f.calls.push({ url: String(url) });
      const a = answers.get(m[1]);
      if (a instanceof Error) throw a;
      return a ? json(a) : json({ error: { code: 100, message: "Unsupported get request" } }, 400);
    }
    return f(url, init);
  };
  fetch.calls = f.calls;
  fetch.messages = f.messages;
  const app = makeApp({ rules: null, fetch });
  const r = parseRules({ rules: [{ name: "giveaway", keywords: ["WIN"], dm_text: "prize link", media_mode: "next" }] }, { keepDisabled: true })[0];
  const id = app.store.insertRule({ ...r, nextSince: app.clock.t, nextKnown: ["NEWEST_KNOWN_1"] }, app.clock.t);
  const later = new Date(app.clock.t + MIN).toISOString();
  app.clock.t += 2 * MIN;
  const bound = () => app.store.rule(id).media_mode === "these";
  // The reviewer's case: a stranger's comment, no keyword, on an old post. Nothing is asked and nothing binds.
  app.processor.ingest(commentPayload({ id: "c-old", text: "hi", userId: "attacker", mediaId: "17000000000000001" }));
  await app.processor.settled?.();
  assert.equal(bound(), false);
  // The keyword on an old post of the account: published before it started waiting.
  answers.set("17000000000000002", { id: "17000000000000002", timestamp: "2024-01-01T00:00:00+0000", owner: { id: ACCOUNT } });
  app.processor.ingest(commentPayload({ id: "c-2", text: "WIN", userId: "u2", mediaId: "17000000000000002" }));
  // On another account's post (no owner given).
  answers.set("17000000000000003", { id: "17000000000000003", timestamp: later });
  app.processor.ingest(commentPayload({ id: "c-3", text: "WIN", userId: "u3", mediaId: "17000000000000003" }));
  // When Instagram cannot be asked.
  answers.set("17000000000000004", new TypeError("fetch failed"));
  app.processor.ingest(commentPayload({ id: "c-4", text: "WIN", userId: "u4", mediaId: "17000000000000004" }));
  await app.processor.settled?.();
  assert.equal(bound(), false);
  assert.deepEqual(["c-2", "c-3", "c-4"].map((x) => app.store.get(x).status), ["ignored", "ignored", "ignored"]);
  const why = app.logs().filter((l) => l.event === "rule_bound").map((l) => l.reason);
  assert.deepEqual(why.sort(), ["check_failed", "not_the_accounts_post", "published_before"]);
  // The account's own post, published after: bound, and that comment answered.
  answers.set("17000000000000005", { id: "17000000000000005", timestamp: later, owner: { id: ACCOUNT } });
  app.processor.ingest(commentPayload({ id: "c-5", text: "WIN", userId: "u5", mediaId: "17000000000000005" }));
  await app.processor.settled?.();
  assert.deepEqual(app.store.rule(id).media_ids, ["17000000000000005"]);
  assert.equal(app.store.get("c-5").status, "queued");
  assert.equal(app.store.statTotals({}).matched, 1);
});

// ---------- 3. test codes ----------

test("review3: a test code belongs to its first sender, works three times, and waits for room in the hourly budget", async (t) => {
  const p = await panel(t, { env: { hourlyBudget: 10 } });
  const app = p.app;
  const id = app.store.insertRule(parseRules({ rules: [{ name: "precio", trigger: "dm", keywords: ["PRECIO"], dm_text: "Tu precio", enabled: false }] }, { keepDisabled: true })[0], app.clock.t);
  const code = app.testCodes.issue(id, { userId: 1, username: "admin" }).code;
  const tests = () => app.store.search({}).rows.filter((r) => r.test).length;
  app.inbox.ingest(delivery(dm(code)));
  assert.equal(tests(), 1);
  // Somebody else with the same code: a wrong code, nothing runs.
  app.inbox.ingest(delivery(dm(code, OTHER)));
  assert.equal(tests(), 1);
  // Its sender twice more: then it is used up.
  app.inbox.ingest(delivery(dm(code)));
  app.inbox.ingest(delivery(dm(code)));
  app.inbox.ingest(delivery(dm(code)));
  assert.equal(tests(), 3);
  // A new code, with nine of the ten messages of the hour already sent: no test starts.
  const again = app.testCodes.issue(id, { userId: 1, username: "admin" }).code;
  for (let i = 0; i < 9; i++) app.store.insert({ commentId: `s-${i}`, userId: `u${i}`, accountId: ACCOUNT, mediaId: null, text: "x" }, "precio", "sent", app.clock.t);
  app.store.search({}).rows.filter((r) => r.comment_id.startsWith("s-")).forEach((r) => app.store.markSent(r.comment_id, app.clock.t));
  app.inbox.ingest(delivery(dm(again, "6100000000000077")));
  assert.equal(tests(), 3);
  assert.ok(app.logs().some((l) => l.event === "test_run" && l.reason === "hourly_budget_low"));
  // The panel says plainly that it sends for real.
  await p.login();
  const page = (await p.request(`/panel/automations/${id}`)).text;
  assert.match(page, /el mensaje llega a Instagram aunque esté activo el modo prueba/);
  assert.match(page, /3 veces como mucho y solo para la primera cuenta que lo use/);
});

// ---------- 7. unsends ----------

test("review3: only the person who wrote a message can unsend it", () => {
  const app = makeApp();
  app.inbox.ingest(delivery(dm("mío")));
  const mid = `r3-${seq}`;
  const c = app.store.contactByUser(ACCOUNT, PERSON);
  app.inbox.ingest(delivery({ sender: { id: OTHER }, recipient: { id: ACCOUNT }, message: { mid, is_deleted: true } }));
  assert.equal(app.store.messagesOf(c.id)[0].text, "mío");
  app.inbox.ingest(delivery({ sender: { id: PERSON }, recipient: { id: ACCOUNT }, message: { mid, is_deleted: true } }));
  assert.equal(app.store.messagesOf(c.id)[0].kind, "deleted");
});

// ---------- 8. publishing, imports, the posts list ----------

test("review3: publishing needs the page's revision; an import is checked as the form is", async (t) => {
  const p = await panel(t);
  await p.login();
  await p.post("/panel/automations", { name: "demo", trigger: "comment", keywords: "DEMO", dm_text: "Hola", enabled: "1", media_mode: "all" });
  const rule = p.app.store.ruleByName("demo");
  const g = { steps: [{ id: "s1", type: "start", next: "s2" }, { id: "s2", type: "message", variants: [{ text: "Otro texto" }], buttons: [], next: null }] };
  const out = await p.post(`/panel/automations/${rule.id}/flow/publish`, { graph: JSON.stringify(g) });
  assert.equal(out.status, 409);
  assert.equal(p.app.store.flow(rule.id).version, 1);
  // Imports: a post id that is not one, too many posts, an account that is not connected, a waiting start of its own.
  const store = p.app.store;
  const bad = (rules, opts) => assert.throws(() => importRules(store, { rules }, p.app.clock.t, opts));
  bad([{ name: "a", keywords: ["A"], dm_text: "x", media_ids: ["../../etc"] }]);
  bad([{ name: "b", keywords: ["B"], dm_text: "x", media_ids: Array.from({ length: 51 }, (_, i) => String(1000 + i)) }]);
  bad([{ name: "c", keywords: ["C"], dm_text: "x", account_id: "999999" }], { accountExists: () => false });
  importRules(store, { rules: [{ name: "d", keywords: ["D"], dm_text: "x", media_mode: "next", next_since: 1, next_known: ["17900000000000001"] }] }, p.app.clock.t, { knownIds: ["K1"] });
  const d = store.ruleByName("d");
  assert.deepEqual([d.next_since, d.next_known], [p.app.clock.t, ["K1"]]);
  // The panel's import does the same.
  const res = await p.post("/panel/automations/import", { json: JSON.stringify({ rules: [{ name: "e", keywords: ["E"], dm_text: "x", account_id: "424242" }] }) });
  assert.equal(res.status, 422);
  assert.equal(store.ruleByName("e"), null);
});

test("review3: a posts list that failed is not asked for again within a minute", async () => {
  let asked = 0;
  let clock = 1_000_000;
  const meta = {
    recentMedia: async () => {
      asked++;
      throw new Error("down");
    },
  };
  const accounts = { get: () => ({ id: ACCOUNT, token: "EAAx" }) };
  const list = createMediaList({ accounts, meta, log: Object.assign(() => {}, { redact: (s) => s }), now: () => clock, wait: 50 });
  await list.forAccounts([ACCOUNT]);
  await list.forAccounts([ACCOUNT]);
  assert.equal(asked, 1);
  clock += 61_000;
  await list.forAccounts([ACCOUNT]);
  assert.equal(asked, 2);
});

// ---------- layout ----------

test("review3: an unnamed contact fits on one line in the list, and is read out in full", async (t) => {
  const p = await panel(t);
  await p.login();
  p.app.inbox.ingest(delivery(dm("hola", "6100000000002791")));
  const page = (await p.request("/panel/contacts")).text;
  assert.match(page, /<span class="one-line" aria-hidden="true">Sin nombre · …2791<\/span><span class="sr-only">Persona sin nombre \(…2791\)<\/span>/);
});

test("review3: the canvas toolbar has its icons from the page and an add-step menu", async (t) => {
  const p = await panel(t);
  await p.login();
  await p.post("/panel/automations", { name: "demo", trigger: "comment", keywords: "DEMO", dm_text: "Hola", enabled: "1", media_mode: "all" });
  const rule = p.app.store.ruleByName("demo");
  const page = (await p.request(`/panel/automations/${rule.id}/flow/edit`)).text;
  assert.match(page, /<template data-flow-icons><span data-icon="plus"><svg[^]*data-icon="zoomOut"[^]*data-icon="zoomReset"[^]*data-icon="zoomIn"/);
  const { readFileSync } = await import("node:fs");
  const script = readFileSync(new URL("../src/panel/assets/flow-editor.js", import.meta.url), "utf8");
  assert.match(script, /"aria-haspopup": "menu"[^\n]*id: "flow-add"|id: "flow-add", "aria-haspopup": "menu"/);
  assert.match(script, /role: "menuitem",[\s\S]{0,80}"data-add": type/);
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(script), false);
});

// A store opened on an older file gets the new columns.
test("review3: runs and test codes from before get their new columns", () => {
  const store = openStore(":memory:");
  const id = store.startRun({ ruleId: 1, version: 1, userId: "u", status: "active", at: 1 });
  assert.equal(store.run(id).rev, 0);
  assert.ok(store.claimRun(id, 0, 2));
  assert.equal(store.claimRun(id, 0, 3), null);
  store.close();
});

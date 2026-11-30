import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, dayOf } from "../src/store.js";
import { parseRules } from "../src/rules.js";
import { TEST_ATTEMPTS, TEST_CODE_MS, createTestCodes } from "../src/testcodes.js";
import { ACCOUNT, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";

const HOUR = 60 * 60 * 1000;
const OWNER = "6100000000000001";
const STRANGER = "6100000000000002";
let seq = 0;
const delivery = (...messaging) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging }] });
const dm = (text, { from = OWNER, to = ACCOUNT } = {}) => ({ sender: { id: from }, recipient: { id: to }, message: { mid: `tc-${++seq}`, text } });
const settle = () => new Promise((r) => setImmediate(r));
const ids = () => {
  let n = 0;
  const f = stubFetch();
  const wrapped = async (url, init) => {
    const res = await f(url, init);
    if (String(url).includes("/messages")) return new Response(JSON.stringify({ recipient_id: JSON.parse(init.body).recipient.id ?? null, message_id: `tco-${++n}` }), { status: 200 });
    return res;
  };
  wrapped.calls = f.calls;
  wrapped.messages = f.messages;
  return wrapped;
};
const RULE = { name: "precio", trigger: "dm", keywords: ["PRECIO"], dm_text: "Nuestros precios", cooldown_days: 30 };
const codeOf = (page) => page.match(/<p class="test-code-value mono">(\d{3})<\/p>/)?.[1] ?? null;

async function setUp(t, { env = {}, rule = RULE } = {}) {
  const p = await panel(t, { fetch: ids(), env });
  await p.login();
  const id = p.app.store.insertRule(parseRules({ rules: [rule] }, { keepDisabled: true })[0], p.app.clock.t);
  const ask = async () => {
    const res = await p.post(`/panel/automations/${id}/test`);
    assert.equal(res.location, `/panel/automations/${id}?m=rules.test_code#test`);
    return codeOf((await p.request(`/panel/automations/${id}?m=rules.test_code`)).text);
  };
  const send = async (text, opts) => {
    p.app.inbox.ingest(delivery(dm(text, opts)));
    await settle();
    await p.app.processor.tick();
  };
  return { p, id, ask, send };
}

test("test code: the page says it sends for real, and a code runs the automation for its sender even in dry run and switched off", async (t) => {
  const { p, id, ask, send } = await setUp(t, { env: { dryRun: true }, rule: { ...RULE, enabled: false } });
  const before = (await p.request(`/panel/automations/${id}`)).text;
  assert.match(before, /<section id="test" class="card card-measure" aria-labelledby="h-test">/);
  assert.match(before, /Pedir un código de prueba \(envía de verdad, aunque esté el modo prueba\)/);
  assert.equal(codeOf(before), null);
  const code = await ask();
  assert.match(code, /^\d{3}$/);
  const page = (await p.request(`/panel/automations/${id}`)).text;
  assert.match(page, /Pedir otro código \(envía de verdad/);
  assert.match((await p.request(`/panel/automations/${id}?m=rules.test_code`)).text, /role="status">Código de prueba listo/);
  await send(` ${code} `);
  assert.deepEqual(p.app.fetch.messages().map((c) => [c.body.recipient, c.body.message.text]), [[{ id: OWNER }, "Nuestros precios"]]);
  // It can be used again until it expires.
  await send(code);
  assert.equal(p.app.fetch.messages().length, 2);
  // The history says who asked for it.
  const history = (await p.request("/panel/settings/history")).text;
  assert.match(history, /Código de prueba pedido: precio/);
  assert.match(history, /Automatización probada en la cuenta real: precio/);
  const tested = p.app.store.events(10).find((e) => e.kind === "rules.tested");
  assert.equal(tested.username, "admin");
  // The log marks the runs as tests.
  const log = (await p.request("/panel/log")).text;
  assert.match(log, /<span class="badge badge-test">Prueba<\/span>/);
  assert.doesNotMatch(log, /<option value="test">/);
  // The conversation keeps the code and the answer, marked as a test.
  const thread = p.app.store.messagesOf(p.app.store.contactByUser(ACCOUNT, OWNER).id);
  assert.deepEqual(thread.map((m) => [m.direction, m.test]), [["in", 1], ["out", 1], ["in", 1], ["out", 1]]);
});

test("test code: a test is out of every figure, the waiting days and the daily cap", async (t) => {
  const { p, ask, send } = await setUp(t, { env: { personDailyCap: 1 } });
  const code = await ask();
  await send(code);
  await send(code);
  const today = dayOf(p.app.clock.t);
  assert.deepEqual(p.app.store.statTotals({ from: today, to: today }), {});
  assert.equal(p.app.store.people({ from: today, to: today, trigger: "reached" }), 0);
  p.app.store.markSeen(ACCOUNT, OWNER, null, p.app.clock.t);
  assert.deepEqual(p.app.store.statTotals({ from: today, to: today }), {});
  // A real message right after: the waiting days of 30 and the cap of 1 did not start with the tests.
  await send("¿PRECIO?");
  assert.equal(p.app.fetch.messages().length, 3);
  assert.equal(p.app.store.statTotals({ from: today, to: today }).sent, 1);
});

test("test code: it expires after 15 minutes, a new one cancels the old, and a comment automation answers with a message", async (t) => {
  const { p, ask, send } = await setUp(t, { rule: { name: "demo", keywords: ["DEMO"], dm_text: "Tu demo", public_reply: "Hecho" } });
  const first = await ask();
  let second = await ask();
  while (second === first) second = await ask();
  await send(first);
  assert.equal(p.app.fetch.messages().length, 0);
  await send(second);
  assert.deepEqual(p.app.fetch.messages().map((c) => c.body.recipient), [{ id: OWNER }]);
  assert.equal(p.app.fetch.calls.filter((c) => c.url.includes("/replies")).length, 0);
  p.app.clock.t += TEST_CODE_MS + 1;
  await send(second);
  assert.equal(p.app.fetch.messages().length, 1);
  assert.match((await p.request("/panel/automations/1")).text, /Ahora no hay ningún código/);
});

test("test code: wrong codes are limited per sender, and a code only works on the automation's account", async (t) => {
  const { p, ask, send } = await setUp(t, { rule: { ...RULE, account_id: ACCOUNT } });
  const code = await ask();
  const wrong = String((Number(code) + 1) % 1000).padStart(3, "0");
  for (let i = 0; i < TEST_ATTEMPTS; i++) await send(wrong, { from: STRANGER });
  await send(code, { from: STRANGER });
  assert.equal(p.app.fetch.messages().length, 0);
  // Another sender is not held back by the first one's tries.
  await send(code);
  assert.equal(p.app.fetch.messages().length, 1);
  // A quarter of an hour later the stranger may try again (a new code, the old one has expired).
  p.app.clock.t += TEST_CODE_MS + 1;
  const again = await ask();
  await send(again, { from: STRANGER });
  assert.equal(p.app.fetch.messages().length, 2);
  // Codes are random and unique among the ones waiting.
  const store = p.app.store;
  const codes = createTestCodes({ store, now: () => p.app.clock.t, random: () => 7 });
  assert.equal(codes.issue(1, {}).code, "007");
  assert.equal(codes.issue(2, {}), null);
  assert.ok(HOUR > TEST_CODE_MS);
});

test("test code: editors may ask for one; it takes the session's token; an unknown automation is not a page", async (t) => {
  const { p, id } = await setUp(t);
  p.addUser("editora", "editor", "ed-password-123");
  const ed = p.as("editora");
  await ed.login("ed-password-123", {}, { twoStep: false });
  assert.equal((await ed.post(`/panel/automations/${id}/test`)).status, 303);
  assert.equal(p.app.store.events(5).find((e) => e.kind === "rules.test_code").username, "editora");
  assert.equal((await ed.request(`/panel/automations/${id}/test`, { method: "POST", form: { csrf: "nope" } })).status, 403);
  assert.equal((await ed.post("/panel/automations/999/test")).status, 404);
  // Asking is a POST: a GET is no page, and for an editor not even one to ask about.
  assert.equal((await ed.request(`/panel/automations/${id}/test`)).status, 403);
  assert.equal((await p.request(`/panel/automations/${id}/test`)).status, 404);
});

test("test code: a hostile automation name is shown as text in the history", async (t) => {
  const { p, ask } = await setUp(t, { rule: { ...RULE, name: '<img src=x onerror="alert(1)">' } });
  await ask();
  const history = (await p.request("/panel/settings/history")).text;
  assert.ok(history.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
  assert.equal(history.includes("<img src=x"), false);
});

test("test code: a database from before gets the codes and the test marks, with every old row counted as before", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-testcode-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "old.sqlite");
  const old = openStore(path);
  old.insert({ commentId: "c1", userId: "u1", mediaId: null, accountId: ACCOUNT, text: "DEMO" }, "demo", "sent", 1);
  old.addMessage({ accountId: ACCOUNT, userId: "u1", mid: "m1", direction: "in", kind: "text", text: "hola", at: 1 });
  old.close();
  const raw = new DatabaseSync(path);
  raw.exec("ALTER TABLE comments DROP COLUMN test; ALTER TABLE messages DROP COLUMN test; DROP TABLE test_codes;");
  raw.close();
  const store = openStore(path);
  assert.equal(store.get("c1").test, 0);
  assert.equal(store.messagesOf(store.contactByUser(ACCOUNT, "u1").id)[0].test, 0);
  assert.equal(store.setTestCode(1, "123", { userId: 1, username: "admin" }, 10, 20), true);
  assert.equal(store.testCodeByCode("123", 15).rule_id, 1);
  store.close();
});

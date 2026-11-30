import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ACCOUNT, commentPayload, makeApp, stubFetch } from "./helpers.js";
import { parseRules } from "../src/rules.js";
import { normalizeGraph, readPayload } from "../src/flows.js";
import { openStore, dayOf } from "../src/store.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const PERSON = "6100000000000009";
let seq = 0;
const settle = () => new Promise((r) => setImmediate(r));
const delivery = (...messaging) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging }] });
const dm = (text, from = PERSON) => ({ sender: { id: from }, recipient: { id: ACCOUNT }, timestamp: undefined, message: { mid: `rn-${++seq}`, text } });
const tap = (payload, from = PERSON) => ({ sender: { id: from }, recipient: { id: ACCOUNT }, postback: { mid: `pb-${++seq}`, title: "Sí", payload } });
// Meta's answers name the person by the id the message went to, and give each message an id of its own.
function ids() {
  let n = 0;
  const f = stubFetch();
  const wrapped = async (url, init) => {
    const res = await f(url, init);
    if (String(url).includes("/messages")) {
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ recipient_id: body.recipient.id ?? PERSON, message_id: `out-${++n}` }), { status: 200 });
    }
    return res;
  };
  wrapped.calls = f.calls;
  wrapped.messages = f.messages;
  return wrapped;
}
// A seeded generator: the same draws every time.
export function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function setUp({ rule = { name: "precio", trigger: "dm", keywords: ["PRECIO"], dm_text: "x" }, graph, env = {}, random } = {}) {
  const app = makeApp({ rules: null, fetch: ids(), env, random });
  const id = app.store.insertRule(parseRules({ rules: [rule] }, { keepDisabled: true })[0], app.clock.t);
  const publish = (g) => {
    const { graph: clean, errors } = normalizeGraph(g);
    assert.deepEqual(errors, []);
    return app.store.publishFlow(id, clean, {}, app.clock.t);
  };
  if (graph) publish(graph);
  const send = async (text, from) => {
    app.inbox.ingest(delivery(dm(text, from)));
    await settle();
    await app.processor.tick();
  };
  const later = async (ms) => {
    app.clock.t += ms;
    await app.processor.tick();
  };
  const sent = () => app.fetch.messages().map((c) => c.body.message.text ?? c.body.message.attachment?.payload?.text);
  return { app, id, publish, send, later, sent };
}

// Message with a "continue" button; after sending, a wait of an hour, then: did they tap? no -> a reminder.
const BUTTON_FLOW = {
  steps: [
    { id: "s1", type: "start", next: "s2" },
    { id: "s2", type: "message", variants: [{ text: "¿Quieres el enlace?" }], buttons: [{ id: "b1", title: "Sí, mándalo", kind: "continue", next: "s3" }, { id: "b2", title: "Web", kind: "link", url: "https://example.test/web" }], next: "s4" },
    { id: "s3", type: "message", variants: [{ text: "Aquí lo tienes: https://example.test/precios" }], buttons: [], next: null },
    { id: "s4", type: "wait", minutes: 60, next: "s5" },
    { id: "s5", type: "condition", test: "tapped", button: "s2.b1", yes: null, no: "s6" },
    { id: "s6", type: "message", variants: [{ text: "¿Sigues ahí?" }], buttons: [], next: null },
  ],
};

test("runs: a message with buttons goes as a template; nobody taps, so after the wait the reminder goes", async () => {
  const { app, id, send, later, sent } = setUp({ graph: BUTTON_FLOW });
  await send("PRECIO");
  const first = app.fetch.messages()[0].body;
  assert.equal(first.recipient.id, PERSON);
  assert.equal(first.message.attachment.type, "template");
  assert.equal(first.message.attachment.payload.template_type, "button");
  const [b1, b2] = first.message.attachment.payload.buttons;
  assert.deepEqual([b1.type, b1.title, b2.type, b2.title, b2.url], ["postback", "Sí, mándalo", "web_url", "Web", "https://example.test/web"]);
  const p = readPayload(b1.payload);
  const run = app.store.run(p.runId);
  // It went on at once to the wait, and stands after it, due in an hour.
  assert.deepEqual([run.status, run.step, run.due_at - app.clock.t, p.stepId, p.buttonId, run.version], ["active", "s5", HOUR, "s2", "b1", 2]);
  // The wait: nothing yet.
  await app.processor.tick();
  assert.equal(app.store.run(run.id).status, "active");
  assert.equal(app.fetch.messages().length, 1);
  await later(59 * MIN);
  assert.equal(app.fetch.messages().length, 1);
  // The person wrote in the meantime, so the window is open; after the hour the reminder goes.
  await send("hola?");
  await later(2 * MIN);
  assert.deepEqual(sent(), ["¿Quieres el enlace?", "¿Sigues ahí?"]);
  const done = app.store.run(run.id);
  assert.equal(done.status, "waiting"); // the button can still be tapped for a while
  // The reminder is in the conversation, as the automation's, with the run.
  const thread = app.store.messagesOf(app.store.contactByUser(ACCOUNT, PERSON).id);
  assert.deepEqual(thread.filter((m) => m.direction === "out").map((m) => [m.source, m.rule, m.text]), [["automation", "precio", "¿Quieres el enlace?"], ["automation", "precio", "¿Sigues ahí?"]]);
  // Per step and day: reached, sent, the condition's way out.
  const steps = app.store.stepTotals({ ruleId: id });
  assert.deepEqual(steps.s2, { reached: 1, sent: 1 });
  assert.deepEqual(steps.s4, { reached: 1 });
  assert.deepEqual(steps.s5, { reached: 1, no: 1 });
  assert.deepEqual(steps.s6, { reached: 1, sent: 1 });
  // A run that waited too long for its tap is done.
  await later(8 * 24 * HOUR);
  assert.equal(app.store.run(run.id).status, "done");
});

test("runs: a tap arrives as a postback and moves the run down that button, leaving the wait; each button once", async () => {
  const { app, id, send, later, sent } = setUp({ graph: BUTTON_FLOW });
  await send("PRECIO");
  const payload = app.fetch.messages()[0].body.message.attachment.payload.buttons[0].payload;
  await later(10 * MIN);
  app.inbox.ingest(delivery(tap(payload)));
  await settle();
  await app.processor.tick();
  assert.deepEqual(sent(), ["¿Quieres el enlace?", "Aquí lo tienes: https://example.test/precios"]);
  const run = app.store.run(readPayload(payload).runId);
  assert.deepEqual([run.status, run.taps], ["done", ["s2.b1"]]);
  // Tapped again: nothing more.
  app.inbox.ingest(delivery(tap(payload)));
  await settle();
  await later(2 * HOUR);
  assert.equal(app.fetch.messages().length, 2);
  assert.equal(app.store.stepTotals({ ruleId: id }).s2["tapped:b1"], 1);
  // A payload from someone else, or made up, moves nothing.
  assert.equal(app.processor.onPostback({ accountId: ACCOUNT, userId: "6100000000000099", payload }), false);
  assert.equal(app.processor.onPostback({ accountId: ACCOUNT, userId: PERSON, payload: "RB1:999:s2:b1" }), false);
  assert.equal(app.processor.onPostback({ accountId: ACCOUNT, userId: PERSON, payload: "<script>" }), false);
});

test("runs: after a comment the window is not open, so a later message is too late and the run ends", async () => {
  const graph = {
    steps: [
      { id: "s1", type: "start", next: "s2" },
      { id: "s2", type: "message", variants: [{ text: "Gracias por comentar" }], buttons: [], next: "s3" },
      { id: "s3", type: "wait", minutes: 30, next: "s4" },
      { id: "s4", type: "message", variants: [{ text: "¿Lo viste?" }], buttons: [], next: null },
    ],
  };
  const { app, id, later } = setUp({ rule: { name: "demo", keywords: ["DEMO"], dm_text: "x" }, graph });
  app.processor.ingest(commentPayload({ id: "c-late", userId: PERSON, text: "DEMO" }));
  await app.processor.tick();
  assert.equal(app.fetch.messages()[0].body.recipient.comment_id, "c-late");
  await later(31 * MIN);
  assert.equal(app.fetch.messages().length, 1);
  const [run] = app.store.runs({ ruleId: id });
  assert.equal(run.status, "too_late");
  assert.deepEqual(app.store.stepTotals({ ruleId: id }).s4, { reached: 1, too_late: 1 });
});

test("runs: a split sends people down its paths by weight (seeded), and a tag step and a tag condition use the contact's tags", async () => {
  const graph = {
    steps: [
      { id: "s1", type: "start", next: "s2" },
      { id: "s2", type: "message", variants: [{ text: "Hola" }], buttons: [], next: "s3" },
      { id: "s3", type: "split", paths: [{ weight: 3, next: "s4" }, { weight: 1, next: "s5" }] },
      { id: "s4", type: "tag", action: "add", tag: "grupo A", next: "s6" },
      { id: "s5", type: "tag", action: "add", tag: "grupo B", next: "s6" },
      { id: "s6", type: "condition", test: "tag", tag: "GRUPO A", yes: "s7", no: null },
      { id: "s7", type: "message", variants: [{ text: "Eres del grupo A" }], buttons: [], next: null },
    ],
  };
  const { app, id, send } = setUp({ graph, random: seeded(42) });
  for (let i = 0; i < 40; i++) await send("PRECIO", String(6200000000000000 + i));
  const s = app.store.stepTotals({ ruleId: id });
  assert.equal(s.s3.reached, 40);
  assert.equal(s.s3.path0 + s.s3.path1, 40);
  assert.ok(s.s3.path0 > s.s3.path1, JSON.stringify(s.s3));
  assert.equal(s.s4.tagged, s.s3.path0);
  assert.equal(s.s6.yes, s.s3.path0);
  assert.equal(s.s7.sent, s.s3.path0);
  // The same seed, the same paths: the draws are not left to chance in the test.
  const again = setUp({ graph, random: seeded(42) });
  for (let i = 0; i < 40; i++) await again.send("PRECIO", String(6200000000000000 + i));
  assert.deepEqual(again.app.store.stepTotals({ ruleId: again.id }).s3, s.s3);
  // The tags are on the contacts.
  const tagged = app.store.tags().map((x) => [x.name, x.contacts]);
  assert.deepEqual(tagged, [["grupo A", s.s3.path0], ["grupo B", s.s3.path1]]);
});

test("runs: a run keeps the version it started with when a new one is published mid-run", async () => {
  const { app, id, publish, send, later, sent } = setUp({
    graph: {
      steps: [
        { id: "s1", type: "start", next: "s2" },
        { id: "s2", type: "message", variants: [{ text: "Uno" }], buttons: [], next: "s3" },
        { id: "s3", type: "wait", minutes: 10, next: "s4" },
        { id: "s4", type: "message", variants: [{ text: "Dos, versión vieja" }], buttons: [], next: null },
      ],
    },
  });
  await send("PRECIO");
  const out = publish({
    steps: [
      { id: "s1", type: "start", next: "s2" },
      { id: "s2", type: "message", variants: [{ text: "Uno" }], buttons: [], next: "s3" },
      { id: "s3", type: "wait", minutes: 10, next: "s4" },
      { id: "s4", type: "message", variants: [{ text: "Dos, versión nueva" }], buttons: [], next: null },
    ],
  });
  assert.equal(out.version, 3);
  // A new person starts on the new version.
  await send("PRECIO", "6100000000000077");
  await later(11 * MIN);
  assert.deepEqual(sent().sort(), ["Dos, versión nueva", "Dos, versión vieja", "Uno", "Uno"]);
  assert.deepEqual(app.store.runs({ ruleId: id }).map((r) => r.version), [2, 3]);
  // The old version stayed while a run needed it, and goes at the next publish once none does.
  publish({ steps: [{ id: "s1", type: "start", next: "s2" }, { id: "s2", type: "message", variants: [{ text: "Uno" }], buttons: [], next: null }] });
  assert.deepEqual(app.store.flowVersions(id).map((v) => v.version), [4]);
});

test("runs: dry run and the simulator follow the steps and keep every message as simulated; a test run is counted nowhere", async () => {
  const graph = {
    steps: [
      { id: "s1", type: "start", next: "s2" },
      { id: "s2", type: "message", variants: [{ text: "Hola" }], buttons: [], next: "s3" },
      { id: "s3", type: "tag", action: "add", tag: "simulado", next: "s4" },
      { id: "s4", type: "message", variants: [{ text: "Segundo" }], buttons: [], next: null },
    ],
  };
  const { app, id, later } = setUp({ graph, env: { dryRun: true } });
  const c = app.inbox.simulate({ accountId: ACCOUNT, username: "sim", text: "PRECIO" });
  await settle();
  await app.processor.tick();
  await later(0);
  assert.equal(app.fetch.messages().length, 0);
  const out = app.store.messagesOf(c.id).filter((m) => m.direction === "out");
  assert.deepEqual(out.map((m) => [m.text, m.status]), [["Hola", "dry_run"], ["Segundo", "dry_run"]]);
  assert.deepEqual(app.store.tagsOf([c.id]).get(c.id).map((x) => x.name), ["simulado"]);
  assert.deepEqual(app.store.stepTotals({ ruleId: id }).s4, { reached: 1, dry_run: 1 });
  // Simulated messages are not counted as sent anywhere; the first one is the run's one simulated reply.
  const totals = app.store.statTotals({});
  assert.equal(totals.dm_out ?? 0, 0);
  assert.equal(totals.dry_run, 1);

  // A test code: sent for real even in dry run, following the steps, and no step counts it.
  const t = setUp({ graph, env: { dryRun: true } });
  t.app.testCodes.issue(t.id, { userId: null, username: "admin" });
  const code = t.app.store.testCode(t.id, t.app.clock.t).code;
  await t.send(code);
  await t.later(0);
  assert.deepEqual(t.sent(), ["Hola", "Segundo"]);
  assert.deepEqual(t.app.store.stepTotals({ ruleId: t.id }), {});
  assert.equal(t.app.store.runs({ ruleId: t.id })[0].test, 1);
});

test("runs: archiving stops the runs in flight; deleting takes runs, versions and step figures with it", async () => {
  const { app, id, send, later } = setUp({ graph: BUTTON_FLOW });
  await send("PRECIO");
  app.store.archiveRule(id, app.clock.t);
  await later(2 * HOUR);
  assert.equal(app.fetch.messages().length, 1);
  assert.equal(app.store.runs({ ruleId: id })[0].status, "stopped");
  app.store.restoreRule(id, app.clock.t);
  app.store.archiveRule(id, app.clock.t);
  app.store.deleteRule(id);
  assert.deepEqual([app.store.runs({ ruleId: id }), app.store.flowVersions(id), app.store.stepTotals({ ruleId: id })], [[], [], {}]);
});

test("migration: an automation from before steps becomes a start and its message, variants kept, as version 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "rb-flow-"));
  try {
    const path = join(dir, "replybits.sqlite");
    const first = openStore(path);
    first.insertRule(parseRules({ rules: [{ name: "vieja", keywords: ["A"], dm_variants: [{ text: "uno", weight: 3 }, { text: "dos", weight: 1 }] }] })[0], 1);
    first.close();
    // Back to the shape before steps.
    const raw = new DatabaseSync(path);
    raw.exec("DROP TABLE flow_versions; DROP TABLE runs; DROP TABLE step_stats; ALTER TABLE rules DROP COLUMN flow_version; ALTER TABLE rules DROP COLUMN flow_draft; ALTER TABLE rules DROP COLUMN flow_rev;");
    raw.close();
    const store = openStore(path);
    const r = store.ruleByName("vieja");
    const f = store.flow(r.id);
    assert.equal(f.version, 1);
    assert.equal(f.draft, null);
    assert.deepEqual(
      f.graph.steps.map((s) => [s.id, s.type, s.next, s.variants]),
      [
        ["s1", "start", "s2", undefined],
        ["s2", "message", null, [{ text: "uno", weight: 3 }, { text: "dos", weight: 1 }]],
      ],
    );
    store.close();
    // Opening it again changes nothing.
    const again = openStore(path);
    assert.deepEqual(again.flowVersions(r.id).map((v) => v.version), [1]);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs: the automation form still edits a one-message automation, as a new version", () => {
  const { app, id } = setUp();
  const r = parseRules({ rules: [{ name: "precio", trigger: "dm", keywords: ["PRECIO"], dm_text: "Nuevo texto" }] })[0];
  app.store.updateRule(id, r, app.clock.t);
  const f = app.store.flow(id);
  assert.equal(f.version, 2);
  assert.equal(f.graph.steps[1].variants[0].text, "Nuevo texto");
  assert.equal(dayOf(app.clock.t).length, 10);
});

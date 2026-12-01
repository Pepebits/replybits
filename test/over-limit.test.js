import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, dayOf } from "../src/store.js";
import { ACCOUNT, commentPayload, makeApp, metaError, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const PERSON = "6000000000000001";

// "demo" asks for a private message over the limit; "reel" does not.
const RULES = {
  rules: [
    { name: "demo", keywords: ["DEMO"], dm_text: "Tu demo: https://example.test/demo", over_limit: true },
    { name: "reel", keywords: ["GUIA"], dm_text: "La guía: https://example.test/guia" },
  ],
};
const replies = (fetch) => fetch.calls.filter((c) => c.url.includes("/replies"));
const replyText = (call) => new URL(call.url).searchParams.get("message");
const dm = (mid, text, at, from = PERSON) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: at, messaging: [{ sender: { id: from }, recipient: { id: ACCOUNT }, timestamp: at, message: { mid, text } }] }] });
const statOf = (app, metric) => app.store.statTotals({})[metric] ?? 0;

// One comment sent, so the account is at its budget of 1 for the hour; then `n` more comments wait.
async function overBudget(app, comments) {
  app.processor.ingest(commentPayload({ id: "c0", text: "DEMO", userId: "17840000000000099" }));
  await app.processor.tick();
  assert.equal(app.store.get("c0").status, "sent");
  for (const [id, text, userId] of comments) app.processor.ingest(commentPayload({ id, text, userId }));
  await app.processor.tick();
}

test("over limit: only an automation that asks for it, only past the threshold, and within its own budget", async () => {
  const fetch = stubFetch();
  const app = makeApp({ fetch, rules: RULES, env: { hourlyBudget: 1, publicReplyBudget: 2, overLimitMinutes: 30 } });
  await overBudget(app, [
    ["c1", "DEMO", PERSON],
    ["c2", "demo", "17840000000000002"],
    ["c3", "DEMO!", "17840000000000003"],
    ["c4", "GUIA", "17840000000000004"],
  ]);
  const before = replies(fetch).length;
  // 29 minutes in the queue: not yet.
  app.clock.t += 29 * MIN;
  await app.processor.tick();
  assert.equal(replies(fetch).length, before);
  assert.deepEqual(["c1", "c2", "c3", "c4"].map((id) => app.store.get(id).status), ["queued", "queued", "queued", "queued"]);
  // Past 30 minutes: two public replies (the budget), the oldest first, and only for "demo".
  app.clock.t += 2 * MIN;
  await app.processor.tick();
  const asked = replies(fetch).slice(before);
  assert.equal(asked.length, 2);
  assert.deepEqual(asked.map((c) => new URL(c.url).pathname.split("/").at(-2)), ["c1", "c2"]);
  // The default text, in the installation's language, with the first keyword.
  assert.match(replyText(asked[0]), /«DEMO» por privado/);
  assert.deepEqual(["c1", "c2", "c3", "c4"].map((id) => app.store.get(id).status), ["asked", "asked", "queued", "queued"]);
  assert.equal(statOf(app, "asked"), 2);
  // The budget is per hour: the next turn adds nothing.
  await app.processor.tick();
  assert.equal(replies(fetch).length, before + 2);
  // An hour later the private replies' budget is free again: c3 is sent as a private reply, not asked about.
  app.clock.t += HOUR;
  await app.processor.tick();
  assert.equal(app.store.get("c3").status, "sent");
  assert.equal(replies(fetch).length, before + 2);
  assert.ok(app.logs().some((l) => l.event === "over_limit" && l.decision === "asked" && l.comment_id === "c1"));
});

test("over limit: the owner's texts are used, and a refused public reply is never tried again", async () => {
  const stub = stubFetch();
  let refuse = true;
  // Meta refuses c1's public reply (a deleted comment, say); c2's goes out with the owner's text.
  const fetch = async (url, init) => {
    if (refuse && String(url).includes("/c1/replies")) {
      stub.calls.push({ url: String(url), method: "POST" });
      return metaError(400, { code: 100, message: "comment gone" });
    }
    return stub(url, init);
  };
  fetch.calls = stub.calls;
  fetch.messages = stub.messages;
  const rules = { rules: [{ ...RULES.rules[0], over_limit_variants: [{ text: "Escríbenos {keyword} por DM", weight: 1 }] }] };
  const app = makeApp({ fetch, rules, env: { hourlyBudget: 1, publicReplyBudget: 5 } });
  await overBudget(app, [
    ["c1", "DEMO", PERSON],
    ["c2", "DEMO", "17840000000000002"],
  ]);
  app.clock.t += 31 * MIN;
  await app.processor.tick();
  assert.equal(app.store.get("c1").status, "queued");
  assert.equal(app.store.get("c1").ask_failed, 1);
  assert.equal(app.store.get("c2").status, "asked");
  assert.equal(replyText(replies(fetch).at(-1)), "Escríbenos DEMO por DM");
  refuse = false;
  const n = replies(fetch).length;
  await app.processor.tick();
  assert.equal(replies(fetch).length, n, "c1 is not asked again");
  assert.equal(app.store.get("c1").status, "queued");
});

test("over limit: the person who then writes the keyword gets the automation once, even over the budget", async () => {
  const fetch = stubFetch();
  const app = makeApp({ fetch, rules: RULES, env: { hourlyBudget: 1, publicReplyBudget: 5 } });
  await overBudget(app, [["c1", "DEMO", PERSON]]);
  app.clock.t += 31 * MIN;
  await app.processor.tick();
  assert.equal(app.store.get("c1").status, "asked");
  // A message without the keyword is an ordinary message: nothing runs.
  app.inbox.ingest(dm("m0", "hola", app.clock.t));
  await app.processor.tick();
  assert.equal(app.store.get("m:m0"), null);
  // With the keyword: "demo" runs for them as a message, although the account is still at its hourly budget.
  const sends = fetch.messages().length;
  app.inbox.ingest(dm("m1", "quiero la demo", app.clock.t));
  await app.processor.tick();
  const row = app.store.get("m:m1");
  assert.equal(row.status, "sent");
  assert.equal(row.trigger, "dm");
  assert.equal(row.rule, "demo");
  assert.equal(row.asked_of, "c1");
  const sent = fetch.messages().slice(sends);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.recipient, { id: PERSON });
  assert.equal(sent[0].body.message.text, "Tu demo: https://example.test/demo");
  assert.equal(app.store.get("c1").wrote_at, app.clock.t);
  assert.equal(statOf(app, "asked_wrote"), 1);
  // Counted under the comment's day and automation, next to its "asked".
  assert.equal(app.store.statTotals({ from: dayOf(app.store.get("c1").created_at), to: dayOf(app.store.get("c1").created_at) }).asked_wrote, 1);
  // Writing it again does not run it again: "demo" is a comment automation, and the asked comment is answered.
  app.inbox.ingest(dm("m2", "DEMO", app.clock.t + 1000));
  await app.processor.tick();
  assert.equal(app.store.get("m:m2"), null);
  assert.equal(fetch.messages().length, sends + 1);
  // The same delivery twice is stored once.
  app.inbox.ingest(dm("m1", "quiero la demo", app.clock.t));
  assert.equal(statOf(app, "asked_wrote"), 1);
});

test("over limit: more than 7 days later, the message is an ordinary one", async () => {
  const fetch = stubFetch();
  const app = makeApp({ fetch, rules: RULES, env: { hourlyBudget: 1 } });
  await overBudget(app, [["c1", "DEMO", PERSON]]);
  app.clock.t += 31 * MIN;
  await app.processor.tick();
  app.clock.t += 7 * DAY + MIN;
  app.inbox.ingest(dm("m1", "DEMO", app.clock.t));
  await app.processor.tick();
  assert.equal(app.store.get("m:m1"), null);
  assert.equal(app.store.get("c1").wrote_at, null);
});

test("over limit: the daily cap, test codes, dry run and switched-off or archived automations", async (t) => {
  // The daily cap: someone already at it is not sent the automation, but did write.
  {
    const fetch = stubFetch();
    const app = makeApp({ fetch, rules: RULES, env: { hourlyBudget: 1, personDailyCap: 1 } });
    await overBudget(app, [["c1", "DEMO", PERSON]]);
    app.clock.t += 31 * MIN;
    await app.processor.tick();
    // Another automated message reached them today.
    app.store.insert({ commentId: "other", userId: PERSON, accountId: ACCOUNT, mediaId: null, text: "x" }, "reel", "sent", app.clock.t);
    const sends = fetch.messages().length;
    app.inbox.ingest(dm("m1", "DEMO", app.clock.t));
    await app.processor.tick();
    assert.equal(app.store.get("m:m1").status, "limited");
    assert.equal(fetch.messages().length, sends);
    assert.equal(statOf(app, "asked_wrote"), 1);
  }
  // Dry run: nothing is sent, so the queue never reaches the budget and nothing is asked in public; the comment is
  // simulated as always.
  {
    const fetch = stubFetch();
    const app = makeApp({ fetch, rules: RULES, env: { hourlyBudget: 1, dryRun: true } });
    app.processor.ingest(commentPayload({ id: "c1", text: "DEMO", userId: PERSON }));
    app.clock.t += 31 * MIN;
    await app.processor.askToWrite();
    assert.equal(replies(fetch).length, 0);
    await app.processor.tick();
    assert.equal(app.store.get("c1").status, "dry_run");
    assert.equal(replies(fetch).length, 0);
  }
  // Switched off or archived, from the store as the service runs: its queued comments are never asked about, and an
  // asked comment of an automation switched off since is not run by a message.
  {
    const fetch = stubFetch();
    const p = await panel(t, { fetch, env: { hourlyBudget: 1, publicReplyBudget: 5 } });
    const app = p.app;
    const id = app.store.insertRule({ name: "demo", keywords: ["DEMO"], dmVariants: [{ text: "Tu demo", weight: 1 }], overLimit: true }, app.clock.t);
    const off = app.store.insertRule({ name: "off", keywords: ["OFF"], dmVariants: [{ text: "x", weight: 1 }], overLimit: true, enabled: false }, app.clock.t);
    const gone = app.store.insertRule({ name: "gone", keywords: ["GONE"], dmVariants: [{ text: "x", weight: 1 }], overLimit: true }, app.clock.t);
    assert.equal(app.store.rule(id).over_limit, true);
    await overBudget(app, [
      ["c1", "DEMO", PERSON],
      ["c3", "GONE", "17840000000000003"],
    ]);
    app.store.archiveRule(gone, app.clock.t);
    app.store.insert({ commentId: "c2", userId: "17840000000000002", accountId: ACCOUNT, mediaId: null, text: "OFF" }, "off", "queued", app.clock.t);
    app.clock.t += 31 * MIN;
    await app.processor.tick();
    assert.equal(app.store.get("c1").status, "asked");
    assert.equal(app.store.get("c2").status, "queued");
    assert.equal(app.store.get("c3").status, "queued");
    assert.equal(off > 0, true);
    // Switched off after asking: the message is an ordinary one.
    app.store.setRuleEnabled(id, false, app.clock.t);
    app.inbox.ingest(dm("m1", "DEMO", app.clock.t));
    await app.processor.tick();
    assert.equal(app.store.get("m:m1"), null);
    assert.equal(app.store.get("c1").wrote_at, null);
    // Switched on again: a test code sent by the same person runs the test alone, never the asked automation. (A test
    // needs a tenth of the hourly budget left: the budget is raised for it.)
    app.config.hourlyBudget = 100;
    app.store.setRuleEnabled(id, true, app.clock.t);
    const code = app.testCodes.issue(id, { userId: 1, username: "admin" });
    app.inbox.ingest(dm("m2", code.code, app.clock.t));
    await app.processor.tick();
    assert.equal(app.store.get("c1").wrote_at, null);
    assert.equal(app.store.get(`t:m2`).test, 1);
    // Then the keyword: now it runs.
    app.inbox.ingest(dm("m3", "DEMO", app.clock.t));
    await app.processor.tick();
    assert.equal(app.store.get("m:m3").status, "sent");
  }
});

test("over limit: the form, the settings and the summary", async (t) => {
  const p = await panel(t, { env: { hourlyBudget: 1 } });
  await p.login();
  const form = (await p.request("/panel/automations/new?form=full")).text;
  assert.match(form, /name="over_limit" value="1"/);
  assert.match(form, /data-for="comment"[^>]*>\s*<legend>Si se pasa del límite por hora/);
  // The hint names the placeholder as it is typed.
  assert.ok(form.includes("{keyword} se cambia por la primera palabra clave"));
  const out = await p.post("/panel/automations", { name: "demo", trigger: "comment", keywords: "DEMO", dm_text: "Hola", over_limit: "1", over_limit_reply: ["Escribe {keyword}", ""], over_weight: ["3", "1"], enabled: "1", media_mode: "all" });
  assert.equal(out.location, "/panel/automations?m=rules.created");
  const rule = p.app.store.ruleByName("demo");
  assert.equal(rule.over_limit, true);
  assert.deepEqual(rule.over_limit_variants, [{ text: "Escribe {keyword}", weight: 3 }]);
  // Only comments: a message automation drops it.
  await p.post(`/panel/automations/${rule.id}`, { name: "demo", trigger: "dm", keywords: "DEMO", dm_text: "Hola", over_limit: "1", over_limit_reply: "x", enabled: "1" });
  assert.equal(p.app.store.rule(rule.id).over_limit, false);
  // Settings: the threshold and the budget, in range.
  const settings = (await p.request("/panel/settings")).text;
  assert.match(settings, /id="overLimitMinutes"[^>]*value="30"/);
  assert.match(settings, /id="publicReplyBudget"[^>]*value="20"/);
  const bad = await p.post("/panel/settings/behaviour", { overLimitMinutes: "2", publicReplyBudget: "20" });
  assert.equal(bad.status, 422);
  const ok = await p.post("/panel/settings/behaviour", { overLimitMinutes: "45", publicReplyBudget: "10" });
  assert.equal(ok.location, "/panel/settings?m=settings.saved#over-limit");
  assert.equal(p.app.config.overLimitMinutes, 45);
  assert.equal(p.app.config.publicReplyBudget, 10);
  // The summary: shown once an automation asks; the figure counts.
  await p.post(`/panel/automations/${rule.id}`, { name: "demo", trigger: "comment", keywords: "DEMO", dm_text: "Hola", over_limit: "1", enabled: "1", media_mode: "all" });
  p.app.store.insert({ commentId: "c1", userId: PERSON, accountId: ACCOUNT, mediaId: null, text: "DEMO" }, "demo", "queued", p.app.clock.t);
  p.app.store.markAsked("c1", p.app.clock.t);
  const home = (await p.request("/panel")).text;
  assert.match(home, /id="h-asked"/);
  assert.match(home, /Se les pidió escribir<\/dt><dd><span class="num">1</);
  // The log can filter by it.
  const log = (await p.request("/panel/log?status=asked")).text;
  assert.match(log, /<option value="asked" selected>Se le pidió escribir/);
});

test("over limit: a database from before gets the new columns, and its rows keep working", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-over-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "old.sqlite");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE comments (comment_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, media_id TEXT, rule TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, created_at INTEGER NOT NULL, sent_at INTEGER, error TEXT);
    CREATE TABLE rules (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, account_id TEXT, keywords TEXT NOT NULL, media_id TEXT, dm_text TEXT NOT NULL, dm_variants TEXT NOT NULL DEFAULT '[]', public_replies TEXT NOT NULL DEFAULT '[]', cooldown_days REAL NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO rules (name, keywords, dm_text, created_at, updated_at) VALUES ('demo', '["DEMO"]', 'Hola', 1, 1);
    INSERT INTO comments (comment_id, user_id, rule, status, retry_at, created_at) VALUES ('c1', 'u1', 'demo', 'queued', 1, 1);`);
  old.close();
  const store = openStore(file);
  t.after(() => store.close());
  const rule = store.ruleByName("demo");
  assert.equal(rule.over_limit, false);
  assert.deepEqual(rule.over_limit_variants, []);
  const c = store.get("c1");
  assert.equal(c.asked_at, null);
  assert.equal(c.ask_failed, 0);
  assert.equal(c.asked_of, null);
  store.updateRule(rule.id, { name: "demo", keywords: ["DEMO"], dmVariants: [{ text: "Hola", weight: 1 }], overLimit: true, overLimitVariants: [{ text: "x", weight: 2 }] }, 2);
  assert.equal(store.rule(rule.id).over_limit, true);
  assert.equal(store.markAsked("c1", 5), true);
  assert.equal(store.markAsked("c1", 6), false);
  assert.equal(store.get("c1").status, "asked");
});

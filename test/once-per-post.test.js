import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRules } from "../src/rules.js";
import { commentPayload, makeApp, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

test("once per post: one answer per person and post; another post the same day is fine; other people are fine", async () => {
  const fetch = stubFetch();
  const app = makeApp({ fetch, rules: { rules: [{ name: "demo", keywords: ["DEMO"], dm_text: "Tu demo", once_per_post: true, cooldown_days: 30 }] } });
  app.processor.ingest(commentPayload({ id: "a1", mediaId: "P1" }));
  app.processor.ingest(commentPayload({ id: "a2", mediaId: "P1" }));
  app.processor.ingest(commentPayload({ id: "a3", mediaId: "P2" }));
  app.processor.ingest(commentPayload({ id: "b1", mediaId: "P1", userId: "u2" }));
  await app.processor.tick();
  assert.deepEqual(["a1", "a2", "a3", "b1"].map((id) => app.store.get(id).status), ["sent", "repeat", "sent", "sent"]);
  assert.ok(app.logs().some((l) => l.comment_id === "a2" && l.reason === "once_per_post"));
  // A month later, the same post still counts.
  app.clock.t += 40 * DAY;
  app.processor.ingest(commentPayload({ id: "a4", mediaId: "P1" }));
  assert.equal(app.store.get("a4").status, "repeat");
});

test("once per post vs waiting days vs daily cap", async () => {
  const days = makeApp({ rules: { rules: [{ name: "demo", keywords: ["DEMO"], dm_text: "x", cooldown_days: 1 }] } });
  days.processor.ingest(commentPayload({ id: "a1", mediaId: "P1" }));
  days.processor.ingest(commentPayload({ id: "a2", mediaId: "P2" }));
  // Waiting days count across posts: the second post waits.
  assert.equal(days.store.get("a2").status, "repeat");
  const capped = makeApp({ rules: { rules: [{ name: "demo", keywords: ["DEMO"], dm_text: "x", once_per_post: true }] }, env: { personDailyCap: 2 } });
  for (const [id, media] of [["c1", "P1"], ["c2", "P2"], ["c3", "P3"]]) capped.processor.ingest(commentPayload({ id, mediaId: media }));
  // A new post each time, but the daily cap still stops the third.
  assert.deepEqual(["c1", "c2", "c3"].map((id) => capped.store.get(id).status), ["queued", "queued", "limited"]);
});

test("once per post: rules file field, only with a post, kept by the store and the log's pruning", () => {
  const [a, b, c] = parseRules({ rules: [
    { name: "a", keywords: ["x"], dm_text: "x", once_per_post: true },
    { name: "b", trigger: "dm", keywords: ["x"], dm_text: "x", once_per_post: true },
    { name: "c", trigger: "mention", dm_text: "x", once_per_post: true },
  ] });
  assert.deepEqual([a.oncePerPost, b.oncePerPost, c.oncePerPost], [true, false, true]);
  const app = makeApp({ rules: null });
  app.store.insertRule(a, app.clock.t);
  assert.equal(app.store.ruleByName("a").once_per_post, true);
  app.store.insert({ commentId: "old", userId: "u1", mediaId: "P1", accountId: null, text: "x" }, "a", "sent", app.clock.t);
  app.store.prune({ now: app.clock.t + 100 * DAY, days: 30 });
  assert.ok(app.store.get("old"), "kept for once per post");
  app.store.prune({ now: app.clock.t + 400 * DAY, days: 30 });
  assert.equal(app.store.get("old"), null);
});

test("once per post: the form's radio choice, saved, shown, ignored for a direct message, and the simulator says why", async (t) => {
  const p = await panel(t);
  await p.login();
  const blank = (await p.request("/panel/automations/new?form=full")).text;
  assert.match(blank, /<fieldset class="choices repeat-choice">\s*<legend>A la misma persona<\/legend>/);
  assert.match(blank, /type="radio" id="repeat-days" name="once_per_post" value="0" aria-describedby="repeat-days-hint" checked>/);
  assert.match(blank, /type="radio" id="repeat-post" name="once_per_post" value="1" aria-describedby="repeat-post-hint">/);
  await p.post("/panel/automations", { name: "post", trigger: "comment", keywords: "demo", dm_text: "x", once_per_post: "1", cooldown_days: "bad", enabled: "1" });
  const r = p.app.store.ruleByName("post");
  assert.deepEqual([r.once_per_post, r.cooldown_days], [true, 0]);
  assert.match((await p.request(`/panel/automations/${r.id}`)).text, /id="repeat-post" name="once_per_post" value="1" aria-describedby="repeat-post-hint" checked>/);
  await p.post("/panel/automations", { name: "dm", trigger: "dm", keywords: "demo", dm_text: "x", once_per_post: "1", enabled: "1" });
  assert.equal(p.app.store.ruleByName("dm").once_per_post, false);
  p.app.processor.ingest(commentPayload({ id: "s1", mediaId: "P1", userId: "u9" }));
  const sim = await p.post("/panel/simulator", { trigger: "comment", text: "demo", media: "P1", user: "u9" });
  assert.match(sim.text, /ya recibió su mensaje en esta publicación/);
});

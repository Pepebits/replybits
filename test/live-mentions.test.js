import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNT, makeApp, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";
import { parseComments, parseMentions } from "../src/webhook.js";
import { FIELDS, FIELD_SETS, refusedField, subscriptionOf } from "../src/inbox.js";
import { importRules, parseRules, rulesFromStore } from "../src/rules.js";

const PERSON = "6000000000000001";
const settle = () => new Promise((r) => setImmediate(r));

// Meta's examples (webhooks/examples): a live comment is a comment with field "live_comments"; a mention in a post has
// the post's id only, a mention in a comment the comment's id too. Neither mention carries an author or a text.
const liveComment = ({ id = "17900000000000001", text = "quiero la DEMO", from = PERSON, username = "ana" } = {}) => ({
  object: "instagram",
  entry: [{ id: ACCOUNT, time: 1764400000, changes: [{ field: "live_comments", value: { from: { id: from, username }, comment_id: id, text, media: { id: "18000000000000001", media_product_type: "LIVE" } } }] }],
});
const mentionIn = (value) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1764400000, changes: [{ field: "mentions", value }] }] });
const MEDIA = "17918195224117851";
const COMMENT = "17894227972186120";

const RULES = {
  rules: [
    { name: "directo", trigger: "live_comment", keywords: ["DEMO"], dm_text: "Tu demo del directo", public_reply: "never posted", media_id: "M1" },
    { name: "menciones", trigger: "mention", keywords: ["ignored"], dm_text: "Gracias por mencionarnos" },
  ],
};

test("live comments: parsed with their trigger, a mention's field is not a comment", () => {
  const [c] = parseComments(liveComment());
  assert.deepEqual(c, { trigger: "live_comment", accountId: ACCOUNT, commentId: "17900000000000001", userId: PERSON, username: "ana", mediaId: "18000000000000001", text: "quiero la DEMO", own: false });
  assert.deepEqual(parseComments(mentionIn({ media_id: MEDIA })), []);
});

test("mentions: a post's mention has the post only, a comment's the comment too; junk is dropped", () => {
  assert.deepEqual(parseMentions(mentionIn({ media_id: MEDIA })), [{ trigger: "mention", accountId: ACCOUNT, mediaId: MEDIA, commentId: null, userId: null, username: null, text: null, own: false }]);
  assert.deepEqual(parseMentions(mentionIn({ comment_id: COMMENT, media_id: MEDIA }))[0].commentId, COMMENT);
  // An author, when it comes, is read and checked.
  const withFrom = parseMentions(mentionIn({ comment_id: COMMENT, media_id: MEDIA, from: { id: PERSON, username: "ana" }, text: "@shop mira" }))[0];
  assert.deepEqual([withFrom.userId, withFrom.username, withFrom.text], [PERSON, "ana", "@shop mira"]);
  assert.deepEqual(parseMentions(mentionIn({ comment_id: "<script>", media_id: "x" })), []);
  assert.deepEqual(parseMentions(mentionIn({})), []);
  assert.deepEqual(parseMentions({ object: "page", entry: [] }), []);
  // The comments webhook never reads a mention.
  assert.deepEqual(parseMentions({ object: "instagram", entry: [{ id: ACCOUNT, changes: [{ field: "comments", value: { comment_id: COMMENT, media_id: MEDIA } }] }] }), []);
});

test("rules file: live_comment and mention are read, a mention has no keywords, a live comment keeps no post or public reply, and they round-trip", () => {
  const [live, men] = parseRules(RULES);
  assert.deepEqual([live.trigger, live.keywords, live.mediaIds, live.publicVariants], ["live_comment", ["DEMO"], [], []]);
  assert.deepEqual([men.trigger, men.keywords], ["mention", []]);
  assert.throws(() => parseRules({ rules: [{ name: "x", trigger: "live_comment", dm_text: "a" }] }), /at least one keyword/);
  const app = makeApp({ rules: null });
  importRules(app.store, RULES, app.clock.t);
  const back = rulesFromStore(app.store)();
  assert.deepEqual(back.map((r) => [r.name, r.trigger, r.keywords]), [["directo", "live_comment", ["DEMO"]], ["menciones", "mention", []]]);
});

test("live comments: answered with a private reply to the comment, never a public one, notified as live_comment", async () => {
  const fetch = stubFetch();
  const app = makeApp({ fetch, rules: RULES, env: { notifyWebhookUrl: "https://hooks.example.test/in", notifyWebhookSecret: "hook-secret-0123456789abcdef" } });
  assert.equal(app.processor.ingest(liveComment()), 1);
  await app.processor.tick();
  const sent = fetch.messages();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.recipient, { comment_id: "17900000000000001" });
  assert.equal(sent[0].body.message.text, "Tu demo del directo");
  assert.ok(!fetch.calls.some((c) => c.url.includes("/replies")), "no public reply under a live comment");
  const row = app.store.get("17900000000000001");
  assert.deepEqual([row.trigger, row.status, row.text], ["live_comment", "sent", "quiero la DEMO"]);
  const note = JSON.parse(app.store.notifications()[0].payload);
  assert.deepEqual([note.trigger, note.comment], ["live_comment", { id: "17900000000000001", text: "quiero la DEMO" }]);
  // Counted as received, and under its own trigger.
  const totals = app.store.statTriggers({ from: "2026-01-01", to: "2027-01-01" });
  assert.equal(totals.live_comment.received, 1);
  assert.equal(totals.live_comment.sent, 1);
  // A plain comment with the keyword is not this automation's.
  app.processor.ingest({ object: "instagram", entry: [{ id: ACCOUNT, changes: [{ field: "comments", value: { comment_id: "c2", text: "DEMO", from: { id: PERSON }, media: { id: "M1" } } }] }] });
  assert.equal(app.store.get("c2").status, "ignored");
});

test("live comments: once the live video is over Meta refuses the private reply, which is never tried again", async () => {
  const refusal = new Response(JSON.stringify({ error: { code: 10, error_subcode: 2534022, message: "This action can only be done during the live broadcast" } }), { status: 400, headers: { "Content-Type": "application/json" } });
  const fetch = stubFetch([refusal]);
  const app = makeApp({ fetch, rules: RULES });
  app.processor.ingest(liveComment());
  await app.processor.tick();
  await app.processor.tick();
  assert.equal(fetch.messages().length, 1);
  assert.equal(app.store.get("17900000000000001").status, "failed");
});

test("mentions: in a comment, its author is read from Instagram and answered privately; in a post, kept in the log with nothing sent", async () => {
  const fetch = stubFetch();
  const inner = fetch;
  const reads = [];
  const wrapped = async (url, init = {}) => {
    const u = String(url);
    if (u.includes(`/${COMMENT}?`)) {
      reads.push(u);
      return new Response(JSON.stringify({ id: COMMENT, text: "mirad @shop", from: { id: PERSON, username: "ana" }, media: { id: MEDIA } }), { status: 200 });
    }
    return inner(url, init);
  };
  wrapped.calls = fetch.calls;
  wrapped.messages = fetch.messages;
  const app = makeApp({ fetch: wrapped, rules: RULES });
  app.processor.ingest(mentionIn({ comment_id: COMMENT, media_id: MEDIA }));
  await app.processor.settled();
  await settle();
  await app.processor.tick();
  assert.equal(reads.length, 1);
  assert.match(reads[0], /fields=id%2Ctext%2Cfrom%2Cusername%2Cmedia/);
  const sent = fetch.messages();
  assert.equal(sent.length, 1);
  // The private reply goes to the comment itself, not to the row's own id.
  assert.deepEqual(sent[0].body.recipient, { comment_id: COMMENT });
  const row = app.store.get(`n:${COMMENT}`);
  assert.deepEqual([row.trigger, row.status, row.user_id, row.username, row.text], ["mention", "sent", PERSON, "ana", "mirad @shop"]);
  // The same delivery again: nothing new.
  app.processor.ingest(mentionIn({ comment_id: COMMENT, media_id: MEDIA }));
  await app.processor.settled();
  await app.processor.tick();
  assert.equal(fetch.messages().length, 1);

  // A mention in a post's caption: nothing to answer.
  app.processor.ingest(mentionIn({ media_id: MEDIA }));
  await app.processor.tick();
  const post = app.store.get(`n:p:${MEDIA}`);
  assert.deepEqual([post.status, post.error, post.rule, post.user_id], ["ignored", "nothing_to_answer", "menciones", ""]);
  assert.equal(fetch.messages().length, 1);
  assert.ok(app.logs().some((l) => l.event === "comment" && l.trigger === "mention" && l.reason === "nothing_to_answer"));
});

test("mentions: a comment on another account's post is read as the account's mentioned comment and answered", async () => {
  // As in production: reading the comment by its id is refused ("does not exist"), mentioned_comment gives its author.
  const fetch = stubFetch();
  const asked = [];
  const wrapped = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("mentioned_comment")) {
      asked.push(u);
      return new Response(JSON.stringify({ id: ACCOUNT, mentioned_comment: { id: COMMENT, text: "mirad @shop", timestamp: "2026-12-05T01:03:00+0000", from: { id: PERSON, username: "ana" }, username: "ana", media: { id: MEDIA } } }), { status: 200 });
    }
    if (u.includes(`/${COMMENT}?`)) return new Response(JSON.stringify({ error: { code: 100, message: "Unsupported get request. Object does not exist" } }), { status: 400 });
    return fetch(url, init);
  };
  wrapped.calls = fetch.calls;
  wrapped.messages = fetch.messages;
  const app = makeApp({ fetch: wrapped, rules: RULES });
  app.processor.ingest(mentionIn({ comment_id: COMMENT, media_id: MEDIA }));
  await app.processor.settled();
  await settle();
  await app.processor.tick();
  assert.equal(asked.length, 1);
  assert.match(asked[0], new RegExp(`/${ACCOUNT}\\?`));
  assert.match(decodeURIComponent(asked[0]), new RegExp(`mentioned_comment\\.comment_id\\(${COMMENT}\\)\\{id,text,timestamp,username,from,media\\}`));
  const sent = fetch.messages();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.recipient, { comment_id: COMMENT });
  const row = app.store.get(`n:${COMMENT}`);
  assert.deepEqual([row.status, row.user_id, row.username], ["sent", PERSON, "ana"]);
});

test("mentions: a comment Instagram does not let the account read is left unanswered, and a mention without an automation is only logged", async () => {
  const fetch = stubFetch();
  const wrapped = async (url, init = {}) => (String(url).includes(`/${COMMENT}?`) ? new Response(JSON.stringify({ error: { code: 100, message: "Unsupported get request." } }), { status: 400 }) : fetch(url, init));
  wrapped.calls = fetch.calls;
  wrapped.messages = fetch.messages;
  const app = makeApp({ fetch: wrapped, rules: RULES });
  app.processor.ingest(mentionIn({ comment_id: COMMENT, media_id: MEDIA }));
  await app.processor.settled();
  await app.processor.tick();
  assert.equal(fetch.messages().length, 0);
  assert.deepEqual([app.store.get(`n:${COMMENT}`).status, app.store.get(`n:${COMMENT}`).error], ["ignored", "comment_unreadable"]);
  const bare = makeApp({ rules: { rules: [{ name: "demo", keywords: ["DEMO"], dm_text: "x" }] } });
  bare.processor.ingest(mentionIn({ media_id: MEDIA }));
  assert.equal(bare.store.get(`n:p:${MEDIA}`), null);
  assert.ok(bare.logs().some((l) => l.trigger === "mention" && l.reason === "no_rule_matched"));
});

test("mentions: an author in the webhook is used as is, the daily cap still counts", async () => {
  const fetch = stubFetch();
  const app = makeApp({ fetch, rules: RULES, env: { personDailyCap: 1 } });
  app.processor.ingest(mentionIn({ comment_id: COMMENT, media_id: MEDIA, from: { id: PERSON, username: "ana" } }));
  await settle();
  await app.processor.tick();
  app.processor.ingest(mentionIn({ comment_id: "17894227972186121", media_id: MEDIA, from: { id: PERSON, username: "ana" } }));
  await app.processor.tick();
  assert.equal(fetch.messages().length, 1);
  assert.equal(app.store.get("n:17894227972186121").status, "limited");
  assert.ok(!fetch.calls.some((c) => c.url.includes(`/${COMMENT}?`)), "nothing to read");
});

test("subscriptions: a refused extra field never takes the other one or the messages along", async () => {
  // Meta names the field it refuses, as it does for message_echoes.
  for (const refused of ["mentions", "live_comments"]) {
    const asked = [];
    const fetch = async (url) => {
      const u = String(url);
      if (u.includes("/subscribed_apps")) {
        const fields = new URL(u).searchParams.get("subscribed_fields");
        asked.push(fields);
        const bad = fields.split(",").indexOf(refused);
        if (bad >= 0) return new Response(JSON.stringify({ error: { code: 100, message: `(#100) Param subscribed_fields[${bad}] must be one of {...}` } }), { status: 400, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const app = makeApp({ fetch, rules: RULES });
    assert.equal(await app.inbox.subscribe(app.store.account(ACCOUNT)), true);
    assert.equal(asked.length, 2, refused);
    const s = subscriptionOf(app.store.account(ACCOUNT).subscribed_fields);
    assert.deepEqual([s.messages, s.extras, s.live, s.mentions], [true, true, refused !== "live_comments", refused !== "mentions"], refused);
  }
  assert.equal(FIELD_SETS[0], FIELDS);
  assert.equal(refusedField("comments,mentions", "nothing named"), null);
});

test("alerts: an automation for live comments or mentions whose account lacks that field raises an alert, and it clears", async (t) => {
  const p = await panel(t);
  await p.login();
  const store = p.app.store;
  store.insertRule(parseRules({ rules: [{ name: "directo", trigger: "live_comment", keywords: ["DEMO"], dm_text: "x" }] })[0], p.app.clock.t);
  store.setSubscription(ACCOUNT, "comments,mentions,messages,messaging_seen,messaging_postbacks,message_reactions,message_edit", null, p.app.clock.t);
  p.app.alerts.check();
  const row = p.app.alerts.active().find((a) => a.kind === "fields_missing");
  assert.equal(row.detail, "live_comments");
  const home = (await p.request("/panel")).text;
  assert.match(home, /no recibe live_comments/);
  const accounts = (await p.request("/panel/accounts")).text;
  assert.match(accounts, /Sin live_comments/);
  store.setSubscription(ACCOUNT, FIELDS, null, p.app.clock.t);
  p.app.alerts.check();
  assert.ok(!p.app.alerts.active().some((a) => a.kind === "fields_missing"));
});

test("panel: the form, the simulator, the list and the log know live comments and mentions, apart from story mentions", async (t) => {
  const p = await panel(t);
  await p.login();
  const blank = (await p.request("/panel/automations/new?form=full")).text;
  assert.match(blank, /value="live_comment" aria-describedby="trigger-live_comment-hint"/);
  assert.match(blank, /Una mención en un post o comentario/);
  assert.match(blank, /Una mención en una historia/);
  assert.match(blank, /<div class="field" data-for="comment live_comment dm story_reply">\s*<label for="keywords">/);
  const made = await p.post("/panel/automations", { name: "menciones", trigger: "mention", keywords: "x", dm_text: "¡Gracias!", public_reply: "no", enabled: "1" });
  assert.equal(made.location, "/panel/automations?m=rules.created");
  assert.deepEqual([p.app.store.ruleByName("menciones").keywords, p.app.store.ruleByName("menciones").public_variants], [[], []]);
  await p.post("/panel/automations", { name: "directo", trigger: "live_comment", keywords: "DEMO", dm_text: "Tu demo", enabled: "1" });
  const live = await p.post("/panel/simulator", { trigger: "live_comment", text: "la demo", account: "" });
  assert.match(live.text, /Instagram solo la deja enviar mientras dura el directo/);
  const men = await p.post("/panel/simulator", { trigger: "mention", text: "", account: "" });
  assert.match(men.text, /Aquí la mención está en un comentario/);
  assert.match((await p.request("/panel/automations?trigger=mention")).text, /menciones/);
  // The log: a live comment shows its text, a mention without a comment says why nothing went out.
  p.app.processor.ingest(liveComment());
  p.app.processor.ingest(mentionIn({ media_id: MEDIA }));
  const log = (await p.request("/panel/log")).text;
  assert.match(log, /En un directo:<\/span> quiero la DEMO/);
  assert.match(log, /Mención en una publicación: no hay comentario al que responder\./);
});

test("webhook check: Ajustes lists live_comments and mentions apart when the app does not have them", async () => {
  const { checkWebhook, NEEDED } = await import("../src/webhooksetup.js");
  const meta = { appSubscriptions: async () => [{ object: "instagram", callbackUrl: "https://dm.example.test/webhook", active: true, fields: ["comments", "messages", "messaging_seen", "messaging_postbacks", "message_reactions", "message_edit"] }] };
  const out = await checkWebhook({ meta, app: { app_id: "1", app_secret: "s" }, publicUrl: "https://dm.example.test" });
  assert.deepEqual([out.missing, out.extrasMissing], [[], ["live_comments", "mentions"]]);
  assert.ok(NEEDED.includes("live_comments") && NEEDED.includes("mentions"));
});

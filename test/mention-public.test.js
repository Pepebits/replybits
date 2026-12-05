import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNT, makeApp, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";
import { MetaError, privateReplyRefused } from "../src/meta.js";
import { causeOf } from "../src/causes.js";
import { importRules, parseRules, rulesFromStore } from "../src/rules.js";
import { normalizeGraph } from "../src/flows.js";

// A mention in a comment on another account's post: Instagram refuses the private reply (seen in production on
// 2026-12-05, in Spanish), so the automation's public reply goes under the comment with the mentions endpoint.
const PERSON = "6000000000000001";
const MEDIA = "17918195224117851";
const COMMENT = "17894227972186120";
const REPLY = "17846319838254687";
const settle = () => new Promise((r) => setImmediate(r));
const mentionIn = (value) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1764400000, changes: [{ field: "mentions", value }] }] });
const fromAna = { comment_id: COMMENT, media_id: MEDIA, from: { id: PERSON, username: "ana" } };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const REFUSED_ES = () => json(400, { error: { code: 100, message: "(#100) El comentario no es válido para una respuesta privada", type: "OAuthException" } });
const REFUSED_EN = () => json(400, { error: { code: 100, message: "(#100) The comment is not valid for a private reply", type: "OAuthException" } });

const RULES = (extra = {}) => ({ rules: [{ name: "menciones", trigger: "mention", dm_text: "Gracias por mencionarnos", public_reply: "¡Gracias, {username}! Te esperamos", ...extra }] });

// The stub, with the mentions endpoint answered by `onMention` (Meta's { id } by default) and every call kept.
function fetchWith(messages = [], onMention = () => json(200, { id: REPLY })) {
  const inner = stubFetch(messages);
  const mentions = [];
  const fetch = async (url, init = {}) => {
    if (String(url).endsWith("/mentions")) {
      mentions.push({ url: String(url), method: init.method, body: Object.fromEntries(new URLSearchParams(init.body)) });
      const out = onMention(mentions.length);
      if (out instanceof Error) throw out;
      return out;
    }
    return inner(url, init);
  };
  return Object.assign(fetch, { calls: inner.calls, messages: inner.messages, mentions });
}
async function mentionOnce(app) {
  app.processor.ingest(mentionIn(fromAna));
  await app.processor.settled();
  await settle();
  await app.processor.tick();
}

test("mention reply: Meta's refusal is read in Spanish and English, code 100 only, and nothing broader", () => {
  const err = (code, message, status = 400) => new MetaError(status, { code, message });
  assert.equal(privateReplyRefused(err(100, "(#100) El comentario no es válido para una respuesta privada")), true);
  assert.equal(privateReplyRefused(err(100, "(#100) The comment is not valid for a private reply")), true);
  assert.equal(privateReplyRefused(err(100, "(#100) Comment is not valid for private replies")), true);
  // Other code 100 refusals, another code with the same words, a gateway, a plain error: not this.
  assert.equal(privateReplyRefused(err(100, "Unsupported get request. Object does not exist")), false);
  assert.equal(privateReplyRefused(err(100, "(#100) Param recipient must be non-empty")), false);
  assert.equal(privateReplyRefused(err(10, "(#10) The comment is not valid for a private reply")), false);
  assert.equal(privateReplyRefused(err(100, "not valid for a private reply", 502)), false);
  assert.equal(privateReplyRefused(new Error("The comment is not valid for a private reply")), false);
  // The plain cause, from the error or from the text it left.
  assert.equal(causeOf(err(100, "(#100) El comentario no es válido para una respuesta privada")), "private_reply_refused");
  assert.equal(causeOf("instagram 400 code 100: (#100) El comentario no es válido para una respuesta privada"), "private_reply_refused");
  assert.equal(causeOf("instagram 400 code 100: Unsupported get request. Object does not exist"), "not_found");
});

test("mention reply: on the account's own post the private reply goes out as before, with no public reply", async () => {
  const fetch = fetchWith();
  const app = makeApp({ fetch, rules: RULES() });
  await mentionOnce(app);
  assert.equal(fetch.messages().length, 1);
  assert.deepEqual(fetch.messages()[0].body.recipient, { comment_id: COMMENT });
  assert.equal(fetch.mentions.length, 0);
  const row = app.store.get(`n:${COMMENT}`);
  assert.deepEqual([row.status, row.public_reply, row.reply_id], ["sent", 0, null]);
});

test("mention reply: refused privately, the public reply goes once through the mentions endpoint, counted and notified as public", async () => {
  for (const refusal of [REFUSED_ES, REFUSED_EN]) {
    const fetch = fetchWith([refusal()]);
    const app = makeApp({ fetch, rules: RULES(), env: { notifyWebhookUrl: "https://hooks.example.test/in", notifyWebhookSecret: "hook-secret-0123456789abcdef" } });
    await mentionOnce(app);
    assert.equal(fetch.messages().length, 1, "one private try");
    assert.equal(fetch.mentions.length, 1);
    const [m] = fetch.mentions;
    assert.equal(m.method, "POST");
    assert.equal(m.url, `https://graph.facebook.com/v26.0/${ACCOUNT}/mentions`);
    assert.deepEqual(m.body, { comment_id: COMMENT, media_id: MEDIA, message: "¡Gracias, @ana! Te esperamos" });
    const row = app.store.get(`n:${COMMENT}`);
    assert.deepEqual([row.status, row.public_reply, row.reply_id, row.error], ["sent", 1, REPLY, null]);
    // Never again: not the public reply, not the private one.
    await app.processor.tick();
    app.processor.ingest(mentionIn(fromAna));
    await app.processor.settled();
    await app.processor.tick();
    assert.deepEqual([fetch.messages().length, fetch.mentions.length], [1, 1]);
    // Counted as sent for mentions, never against the hourly budget of private messages.
    const totals = app.store.statTriggers({ from: "2026-01-01", to: "2027-01-01" });
    assert.equal(totals.mention.sent, 1);
    assert.equal(app.store.sentSince(0, ACCOUNT), 0);
    const note = JSON.parse(app.store.notifications()[0].payload);
    assert.deepEqual([note.event, note.trigger, note.public_reply, note.comment.id], ["reply.sent", "mention", true, `n:${COMMENT}`]);
    assert.ok(app.logs().some((l) => l.event === "dm" && l.decision === "public" && l.reason === "private_reply_not_allowed"));
    assert.ok(app.logs().some((l) => l.event === "public_reply" && l.decision === "sent" && l.reply_id === REPLY));
  }
});

test("mention reply: refused privately with buttons, the text is not tried again: straight to the public reply", async () => {
  const fetch = fetchWith([REFUSED_ES()]);
  const app = makeApp({ fetch, rules: null });
  const id = app.store.insertRule(parseRules(RULES(), { keepDisabled: true })[0], app.clock.t);
  const { graph, errors } = normalizeGraph({ steps: [{ id: "s1", type: "start", next: "s2" }, { id: "s2", type: "message", variants: [{ text: "Hola" }], buttons: [{ id: "b1", title: "Web", kind: "link", url: "https://example.test" }], next: null }] });
  assert.deepEqual(errors, []);
  app.store.publishFlow(id, graph, {}, app.clock.t);
  await mentionOnce(app);
  assert.equal(fetch.messages().length, 1);
  assert.equal(fetch.messages()[0].body.message.attachment.payload.template_type, "button");
  assert.ok(!app.logs().some((l) => l.reason === "buttons_refused"));
  assert.equal(fetch.mentions.length, 1);
  assert.equal(app.store.get(`n:${COMMENT}`).status, "sent");
});

test("mention reply: without a public reply the mention is left unanswered with a note, not a failure", async () => {
  const fetch = fetchWith([REFUSED_ES()]);
  const app = makeApp({ fetch, rules: RULES({ public_reply: undefined }) });
  await mentionOnce(app);
  assert.equal(fetch.mentions.length, 0);
  const row = app.store.get(`n:${COMMENT}`);
  assert.deepEqual([row.status, row.error, row.public_reply], ["ignored", "private_reply_not_allowed", 1]);
  await app.processor.tick();
  assert.equal(fetch.messages().length, 1);
});

test("mention reply: a public reply that got no answer may have been posted, and is never tried again", async () => {
  const fetch = fetchWith([REFUSED_ES()], () => new TypeError("fetch failed"));
  const app = makeApp({ fetch, rules: RULES() });
  await mentionOnce(app);
  app.clock.t += 60 * 60_000;
  await app.processor.tick();
  assert.deepEqual([fetch.messages().length, fetch.mentions.length], [1, 1]);
  const row = app.store.get(`n:${COMMENT}`);
  assert.deepEqual([row.status, row.error], ["failed", "may_have_been_sent"]);
});

test("mention reply: Meta's transient error on the public reply retries the public reply only, never the private one", async () => {
  const fetch = fetchWith([REFUSED_ES()], (n) => (n === 1 ? json(500, { error: { code: 2, message: "Service temporarily unavailable" } }) : json(200, { id: REPLY })));
  const app = makeApp({ fetch, rules: RULES() });
  await mentionOnce(app);
  assert.equal(app.store.get(`n:${COMMENT}`).status, "queued");
  app.clock.t += 60 * 60_000;
  await app.processor.tick();
  assert.deepEqual([fetch.messages().length, fetch.mentions.length], [1, 2]);
  assert.deepEqual([app.store.get(`n:${COMMENT}`).status, app.store.get(`n:${COMMENT}`).reply_id], ["sent", REPLY]);
});

test("mention reply: other refusals of the private reply stay what they were, with no public reply", async () => {
  for (const [res, status] of [
    [json(400, { error: { code: 100, message: "Unsupported get request. Object does not exist" } }), "failed"],
    [json(400, { error: { code: 10, error_subcode: 2534022, message: "This message is sent outside of allowed window." } }), "failed"],
    [json(400, { error: { code: 613, error_subcode: 2534040, message: "Calls to this api have exceeded the rate limit." } }), "queued"],
  ]) {
    const fetch = fetchWith([res]);
    const app = makeApp({ fetch, rules: RULES() });
    await mentionOnce(app);
    assert.equal(fetch.mentions.length, 0);
    const row = app.store.get(`n:${COMMENT}`);
    assert.deepEqual([row.status, row.public_reply], [status, 0]);
  }
  // A comment (not a mention) refused with those words is not answered in public either.
  const fetch = fetchWith([REFUSED_ES()]);
  const app = makeApp({ fetch, rules: { rules: [{ name: "demo", keywords: ["DEMO"], dm_text: "x" }] } });
  app.processor.ingest({ object: "instagram", entry: [{ id: ACCOUNT, changes: [{ field: "comments", value: { id: "c1", text: "DEMO", from: { id: PERSON, username: "ana" }, media: { id: MEDIA } } }] }] });
  await app.processor.tick();
  assert.deepEqual([fetch.mentions.length, app.store.get("c1").status], [0, "failed"]);
});

test("mention reply: the rules file keeps a mention's public reply, with weights, and round-trips", () => {
  const file = { rules: [{ name: "m", trigger: "mention", dm_text: "Gracias", public_variants: [{ text: "Gracias {username}", weight: 3 }, { text: "¡Gracias!", weight: 1 }] }] };
  const [r] = parseRules(file);
  assert.deepEqual(r.publicVariants, [{ text: "Gracias {username}", weight: 3 }, { text: "¡Gracias!", weight: 1 }]);
  assert.deepEqual(parseRules({ rules: [{ name: "m", trigger: "mention", dm_text: "a", public_reply: "b" }] })[0].publicReplies, ["b"]);
  // Other triggers without one still drop it.
  assert.deepEqual(parseRules({ rules: [{ name: "l", trigger: "live_comment", keywords: ["x"], dm_text: "a", public_reply: "b" }] })[0].publicVariants, []);
  const app = makeApp({ rules: null });
  importRules(app.store, file, app.clock.t);
  const stored = app.store.ruleByName("m");
  assert.deepEqual(stored.public_variants, file.rules[0].public_variants);
  const [back] = parseRules({ rules: [stored] });
  assert.deepEqual(back.publicVariants, file.rules[0].public_variants);
  assert.deepEqual(rulesFromStore(app.store)()[0].publicVariants, file.rules[0].public_variants);
});

test("mention reply: the form has its own field for a mention, checked by the server", async (t) => {
  const p = await panel(t);
  await p.login();
  const page = (await p.request("/panel/automations/new?form=full")).text;
  assert.match(page, /<fieldset class="variants" data-variants data-item="Respuesta \{n\}" data-for="mention"/);
  assert.match(page, /Respuesta pública \(cuando no se puede responder por privado\)/);
  assert.match(page, /Instagram solo deja mandar un mensaje privado por una mención en tus publicaciones\./);
  assert.match(page, /<details class="form-section" data-for="comment mention"/);
  // Saved from its own field, not from the comment's.
  const ok = await p.post("/panel/automations", { name: "m", trigger: "mention", dm_text: "Gracias", public_reply: "de comentario", mention_reply: ["Gracias {username}", "Hola"], mention_weight: ["3", "1"], enabled: "1" });
  assert.equal(ok.location, "/panel/automations?m=rules.created");
  assert.deepEqual(p.app.store.ruleByName("m").public_variants, [{ text: "Gracias {username}", weight: 3 }, { text: "Hola", weight: 1 }]);
  const edit = (await p.request(`/panel/automations/${p.app.store.ruleByName("m").id}`)).text;
  assert.match(edit, /<textarea id="mention-text-0" name="mention_reply"[^>]*>Gracias \{username\}<\/textarea>/);
  // A bad weight and a text too long are refused, said in the field.
  const bad = await p.post("/panel/automations", { name: "m2", trigger: "mention", dm_text: "Gracias", mention_reply: "x", mention_weight: "0", enabled: "1" });
  assert.equal(bad.status, 422);
  assert.match(bad.text, /id="err-mention"/);
  const long = await p.post("/panel/automations", { name: "m3", trigger: "mention", dm_text: "Gracias", mention_reply: "x".repeat(1001), enabled: "1" });
  assert.equal(long.status, 422);
  assert.match(long.text, /La respuesta pasa de 1000 caracteres/);
  // A comment automation never takes the mention's field.
  await p.post("/panel/automations", { name: "c", trigger: "comment", keywords: "DEMO", dm_text: "x", public_reply: "pública", mention_reply: "no", enabled: "1" });
  assert.deepEqual(p.app.store.ruleByName("c").public_reply, ["pública"]);
});

test("mention reply: the simulator shows both cases, and the log says why it went in public", async (t) => {
  const fetch = fetchWith([REFUSED_ES()]);
  const p = await panel(t, { fetch });
  await p.login();
  await p.post("/panel/automations", { name: "m", trigger: "mention", dm_text: "Gracias por mencionarnos", mention_reply: "¡Gracias, {username}!", enabled: "1" });
  const page = (await p.request("/panel/simulator")).text;
  assert.match(page, /<fieldset class="choices" data-for="mention">\s*<legend>Dónde está la mención<\/legend>/);
  const own = await p.post("/panel/simulator", { trigger: "mention", where: "own", account: ACCOUNT, username: "ana" });
  assert.match(own.text, /Se enviaría este mensaje privado/);
  assert.match(own.text, /Gracias por mencionarnos/);
  assert.ok(!own.text.includes("¡Gracias, @ana!"), "no public reply on the account's own post");
  const other = await p.post("/panel/simulator", { trigger: "mention", where: "other", account: ACCOUNT, username: "ana" });
  assert.match(other.text, /Instagram no deja responder por privado a una mención en la publicación de otra cuenta\./);
  assert.match(other.text, /Se publicaría esta respuesta debajo del comentario/);
  assert.match(other.text, /¡Gracias, @ana!/);
  assert.ok(!other.text.includes("Se enviaría este mensaje privado"));
  // Without a public reply, it says it would stay unanswered.
  const id = p.app.store.ruleByName("m").id;
  await p.post(`/panel/automations/${id}`, { name: "m", trigger: "mention", dm_text: "Gracias por mencionarnos", enabled: "1" });
  const none = await p.post("/panel/simulator", { trigger: "mention", where: "other", account: ACCOUNT });
  assert.match(none.text, /Se quedaría sin responder: la automatización no tiene respuesta pública\./);
  // The real thing, in the log: sent, in public, with why.
  await p.post(`/panel/automations/${id}`, { name: "m", trigger: "mention", dm_text: "Gracias por mencionarnos", mention_reply: "¡Gracias, {username}!", enabled: "1" });
  await mentionOnce(p.app);
  assert.equal(fetch.mentions.length, 1);
  const log = (await p.request("/panel/log")).text;
  assert.match(log, /Respuesta pública debajo del comentario: Instagram no deja responder por privado a una mención en la publicación de otra cuenta\./);
});

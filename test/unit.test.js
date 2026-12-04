import { test } from "node:test";
import assert from "node:assert/strict";
import { sign, verifySignature } from "../src/signature.js";
import { matchesKeyword, parseRules, findRule, pickVariant } from "../src/rules.js";
import { parseComments } from "../src/webhook.js";
import { classify, MetaError } from "../src/meta.js";
import { createLogger } from "../src/log.js";
import { makeState, validState } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { deviceLabel } from "../src/panel/views.js";
import { pageCount, pageNumber, pageWindow } from "../src/panel/paging.js";
import { ACCOUNT, RULES, SECRET, commentPayload } from "./helpers.js";

test("signature: accepts the HMAC of the raw body, refuses anything else", () => {
  const body = Buffer.from(JSON.stringify(commentPayload()));
  assert.equal(verifySignature(SECRET, body, sign(SECRET, body)), true);
  assert.equal(verifySignature(SECRET, body, sign("another-secret", body)), false);
  assert.equal(verifySignature(SECRET, Buffer.from(body.toString() + " "), sign(SECRET, body)), false);
  assert.equal(verifySignature(SECRET, body, undefined), false);
  assert.equal(verifySignature(SECRET, body, "sha256=abc"), false);
  assert.equal(verifySignature(SECRET, body, sign(SECRET, body).replace("sha256=", "sha1=")), false);
  assert.equal(verifySignature("", body, sign("", body)), false);
});

test("keyword: whole word, any case, with or without accents", () => {
  for (const t of ["DEMO", "demo", "Démo!!", "quiero la DEMO ya", "¿demo?", "demo.", "DEMO🔥", "  demo\n"]) assert.equal(matchesKeyword("DEMO", t), true, t);
  for (const t of ["demos", "lademo", "democracia", "de mo", "", "d e m o"]) assert.equal(matchesKeyword("DEMO", t), false, t);
  assert.equal(matchesKeyword("guía", "quiero la GUIA"), true);
  assert.equal(matchesKeyword("guia", "la guía, porfa"), true);
  assert.equal(matchesKeyword("info ya", "Info, ya!"), true);
  assert.equal(matchesKeyword("info ya", "ya info"), false);
  assert.equal(matchesKeyword("!!", "anything"), false);
});

test("rules: a rule for one post wins over a rule for every post", () => {
  const rules = parseRules({
    rules: [
      { name: "all", keywords: ["demo"], dm_text: "a" },
      { name: "one", keywords: ["demo"], media_id: "M1", dm_text: "b" },
      { name: "off", keywords: ["hola"], dm_text: "c", enabled: false },
    ],
  });
  assert.equal(findRule(rules, { text: "demo", mediaId: "M1" }).name, "one");
  assert.equal(findRule(rules, { text: "demo", mediaId: "M2" }).name, "all");
  assert.equal(findRule(rules, { text: "hola", mediaId: "M2" }), null);
  assert.equal(findRule(parseRules(RULES), { text: "guia", mediaId: "OTHER" }), null);
});

test("rules: bad files are refused", () => {
  assert.throws(() => parseRules({}), /expected/);
  assert.throws(() => parseRules({ rules: [{ name: "x", keywords: [], dm_text: "a" }] }), /keyword/);
  assert.throws(() => parseRules({ rules: [{ name: "x", keywords: ["a"] }] }), /dm_text/);
  assert.throws(() => parseRules({ rules: [{ name: "x", keywords: ["a"], dm_text: "y".repeat(1001) }] }), /1000/);
  assert.throws(() => parseRules({ rules: [{ name: "x", keywords: ["a"], dm_text: "a" }, { name: "x", keywords: ["b"], dm_text: "b" }] }), /duplicated/);
});

test("webhook: reads both payload shapes and marks the account's own comments", () => {
  assert.deepEqual(parseComments(commentPayload({ id: "c9", key: "comment_id" }), ACCOUNT), [{ trigger: "comment", accountId: ACCOUNT, commentId: "c9", userId: "u1", username: "ana", mediaId: "MEDIA_9", text: "DEMO", own: false }]);
  assert.equal(parseComments(commentPayload({ id: "c9" }), ACCOUNT)[0].commentId, "c9");
  assert.equal(parseComments(commentPayload({ userId: ACCOUNT }))[0].own, true); // from.id === entry.id
  assert.equal(parseComments(commentPayload({ account: "222" }))[0].accountId, "222");
  assert.deepEqual(parseComments(commentPayload({ field: "mentions" }), ACCOUNT), []);
  assert.deepEqual(parseComments({ object: "page", entry: [] }, ACCOUNT), []);
  assert.deepEqual(parseComments({ object: "instagram", entry: [{ id: ACCOUNT, messaging: [{ sender: { id: "u1" } }] }] }, ACCOUNT), []);
  assert.deepEqual(parseComments(null, ACCOUNT), []);
});

test("errors: which ones are retried", () => {
  const e = (status, error) => classify(new MetaError(status, error));
  assert.equal(e(500, { message: "oops" }), "retry");
  assert.equal(e(400, { code: 613, message: "Calls to this api have exceeded the rate limit" }), "retry");
  assert.equal(e(400, { code: 4, error_subcode: 2534040, message: "limit" }), "retry");
  assert.equal(e(400, { code: 4, message: "Application request limit reached" }), "hold");
  assert.equal(e(400, { code: 80002, message: "limit" }), "hold");
  assert.equal(e(400, { code: 190, message: "Invalid OAuth access token" }), "auth");
  assert.equal(e(400, { code: 100, message: "The thread owner has archived or deleted this conversation, or the thread does not exist." }), "throttled");
  assert.equal(e(400, { code: 100, message: "Object with ID does not exist" }), "fatal");
  assert.equal(classify(new TypeError("fetch failed")), "retry");
});

test("log: one JSON line, tokens and secrets never written", () => {
  const lines = [];
  const log = createLogger((l) => lines.push(l), () => 0);
  log.addSecret("my-app-secret");
  log("x", { error: "bad EAAGm0PX4ZCpsBAKtokenvalue1234567890 and my-app-secret", url: "https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=IGQVJabc", nested: { t: "IGQVJXabcdefghijklmnopqrstuvwxyz0123" } });
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /EAAGm0|my-app-secret|IGQVJ/);
  assert.equal(JSON.parse(lines[0]).event, "x");
  assert.equal(JSON.parse(lines[0]).ts, "1970-01-01T00:00:00.000Z");
});

test("login state: signed and short-lived", () => {
  const s = makeState(SECRET, 7, 1000);
  assert.equal(validState(SECRET, s, 2000), 7); // the app the login was started for
  assert.equal(validState("other", s, 2000), null);
  assert.equal(validState(SECRET, s, 1000 + 16 * 60_000), null);
  assert.equal(validState(SECRET, s.replace(".7.", ".8."), 2000), null); // another app cannot reuse it
  assert.equal(validState(SECRET, "9999999999999.7.abc.deadbeef", 2000), null);
  assert.notEqual(makeState(SECRET, 7, 1000), s); // two logins started at the same instant are two logins
  assert.equal(validState(SECRET, "9999999999999.deadbeef", 2000), null);
  assert.equal(validState(SECRET, null, 2000), null);
});

test("config: the Meta app is optional but never half set, DRY_RUN is read", () => {
  assert.equal(loadConfig({}).appSecret, ""); // the app can be added in the panel
  assert.throws(() => loadConfig({ META_APP_SECRET: "s" }), /go together/);
  assert.throws(() => loadConfig({ META_VERIFY_TOKEN: "v" }), /go together/);
  const c = loadConfig({ META_APP_SECRET: "s", META_VERIFY_TOKEN: "v", DRY_RUN: "true", PUBLIC_URL: "https://x.test/" });
  assert.equal(c.dryRun, true);
  assert.equal(c.publicUrl, "https://x.test");
  assert.equal(c.port, 8787);
  assert.equal(loadConfig({ META_APP_SECRET: "s", META_VERIFY_TOKEN: "v" }).dryRun, false);
});

test("rules: one message or several, with or without weights", () => {
  const [one, many] = parseRules({
    rules: [
      { name: "one", keywords: ["a"], dm_text: "hola", public_reply: "gracias" },
      { name: "many", keywords: ["b"], dm_text: ["uno", { text: "dos", weight: 3 }, "  "], public_reply: [{ text: "x", weight: 2 }, "y"] },
    ],
  });
  assert.deepEqual([one.dmVariants, one.dmText, one.publicVariants], [[{ text: "hola", weight: 1 }], "hola", [{ text: "gracias", weight: 1 }]]);
  assert.deepEqual(many.dmVariants, [{ text: "uno", weight: 1 }, { text: "dos", weight: 3 }]);
  assert.deepEqual(many.publicReplies, ["x", "y"]);
  const rule = (extra) => ({ rules: [{ name: "x", keywords: ["a"], dm_text: "a", ...extra }] });
  for (const weight of [0, 101, 1.5, "abc", -1]) assert.throws(() => parseRules(rule({ dm_text: [{ text: "a", weight }] })), /weight/, String(weight));
  assert.throws(() => parseRules(rule({ dm_text: ["ok", "y".repeat(1001)] })), /1000/);
  assert.throws(() => parseRules(rule({ dm_text: ["", "  "] })), /dm_text/);
});

test("rules: the draw follows the weights", () => {
  const list = [{ text: "a", weight: 3 }, { text: "b", weight: 1 }];
  // random() in [0, 1) lands in a's three quarters or in b's last one.
  assert.deepEqual([0, 0.5, 0.7499, 0.75, 0.999].map((r) => pickVariant(list, () => r)), ["a", "a", "a", "b", "b"]);
  assert.equal(pickVariant([{ text: "only", weight: 1 }], () => 0.9), "only");
  assert.equal(pickVariant([], () => 0.5), null);
  let seed = 1;
  const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const counts = { a: 0, b: 0 };
  for (let i = 0; i < 4000; i++) counts[pickVariant(list, random)]++;
  assert.ok(Math.abs(counts.a / 4000 - 0.75) < 0.03, JSON.stringify(counts));
});

test("panel: a User-Agent becomes a short browser and system label", () => {
  const ua = {
    mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
    edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
    firefox: "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
    android: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    chromeIos: "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1",
  };
  assert.equal(deviceLabel(ua.mac), "Chrome · macOS");
  assert.equal(deviceLabel(ua.iphone), "Safari · iPhone");
  assert.equal(deviceLabel(ua.edge), "Edge · Windows");
  assert.equal(deviceLabel(ua.firefox), "Firefox · Linux");
  assert.equal(deviceLabel(ua.android), "Chrome · Android");
  assert.equal(deviceLabel(ua.chromeIos), "Chrome · iPad");
  assert.equal(deviceLabel("curl/8.7.1"), "curl/8.7.1");
  assert.equal(deviceLabel("x".repeat(60)), `${"x".repeat(39)}…`);
  assert.equal(deviceLabel(null), "");
});

test("panel: page arithmetic", () => {
  assert.deepEqual([pageCount(0, 50), pageCount(50, 50), pageCount(51, 50), pageCount(130, 50)], [1, 1, 2, 3]);
  assert.deepEqual(["", "abc", "-1", "0", "2.9", "3", "1e308", "Infinity", null].map((v) => pageNumber(v, 3)), [1, 1, 1, 1, 2, 3, 3, 1, 1]);
  assert.deepEqual(pageWindow(1, 1), [1]);
  assert.deepEqual(pageWindow(2, 3), [1, 2, 3]);
  assert.deepEqual(pageWindow(1, 12), [1, 2, null, 12]);
  assert.deepEqual(pageWindow(7, 12), [1, null, 6, 7, 8, null, 12]);
  assert.deepEqual(pageWindow(4, 12), [1, 2, 3, 4, 5, null, 12]); // a gap of one page shows that page
  assert.deepEqual(pageWindow(12, 12), [1, null, 11, 12]);
});

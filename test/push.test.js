import { test } from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";
import { encrypt, newVapidKey, validKeys, vapidJwt, vapidPublicKey } from "../src/webpush.js";
import { notification, validEndpoint } from "../src/push.js";

const PERSON = "6000000000000001";
const event = ({ from = PERSON, to = ACCOUNT, at, ...body }) => ({ sender: { id: from }, recipient: { id: to }, timestamp: at, ...body });
const delivery = (...events) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging: events }] });
const ingest = (app, ...events) => app.inbox.ingest(delivery(...events));
const dm = (mid, text, at, from = PERSON) => event({ from, at, message: { mid, text } });
const echo = (mid, text, at) => event({ from: ACCOUNT, to: PERSON, at, message: { mid, text, is_echo: true } });
const ENDPOINT = "https://push.example.test/send/abc123";

// RFC 8291, appendix A: the published example, byte for byte.
test("push: encryption matches RFC 8291's test vector", () => {
  const out = encrypt({
    p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
    plaintext: "When I grow up, I want to be a watermelon",
    salt: Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"),
    serverPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  });
  assert.equal(
    out.toString("base64url"),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});

// A browser of the tests: its keys, and how it reads what it is sent.
function browserKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  const decrypt = (body) => {
    const salt = body.subarray(0, 16);
    const idlen = body.readUInt8(20);
    const asPublic = body.subarray(21, 21 + idlen);
    const shared = ecdh.computeSecret(asPublic);
    const ikm = Buffer.from(hkdfSync("sha256", shared, auth, Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), asPublic]), 32));
    const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
    const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
    const data = body.subarray(21 + idlen);
    const d = createDecipheriv("aes-128-gcm", cek, nonce);
    d.setAuthTag(data.subarray(data.length - 16));
    const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
    assert.equal(plain.at(-1), 2, "the last record's delimiter");
    return JSON.parse(plain.subarray(0, -1).toString("utf8"));
  };
  return { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url"), decrypt };
}

test("push: the VAPID token is an ES256 JWT that node:crypto verifies with the public key the page gets", () => {
  const jwk = newVapidKey();
  const now = Date.UTC(2026, 10, 30, 12);
  const token = vapidJwt({ jwk, audience: "https://push.example.test", subject: "mailto:a@example.test", now });
  const [h, c, sig] = token.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url")), { typ: "JWT", alg: "ES256" });
  assert.deepEqual(JSON.parse(Buffer.from(c, "base64url")), { aud: "https://push.example.test", exp: now / 1000 + 12 * 3600, sub: "mailto:a@example.test" });
  assert.equal(Buffer.from(sig, "base64url").length, 64);
  // The key the browser is given (the uncompressed point) verifies it.
  const point = Buffer.from(vapidPublicKey(jwk), "base64url");
  assert.equal(point.length, 65);
  const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") }, format: "jwk" });
  assert.equal(verify("sha256", Buffer.from(`${h}.${c}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")), true);
  assert.equal(verify("sha256", Buffer.from(`${h}.${c}x`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")), false);
});

test("push: only http(s) addresses and real P-256 keys are taken", () => {
  for (const ok of [ENDPOINT, "http://localhost:9000/push"]) assert.equal(validEndpoint(ok), true, ok);
  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "ftp://x.test/a", "https://user:pw@x.test/a", "", "https://x.test/a b", `https://x.test/${"a".repeat(2100)}`]) assert.equal(validEndpoint(bad), false, bad);
  const k = browserKeys();
  assert.equal(validKeys(k.p256dh, k.auth), true);
  assert.equal(validKeys(k.p256dh, Buffer.alloc(8).toString("base64url")), false);
  assert.equal(validKeys(Buffer.alloc(65, 4).toString("base64url"), k.auth), false);
});

test("push: what a notification says, with and without the preview", () => {
  const contact = { id: 7, username: "ana", user_id: PERSON };
  assert.deepEqual(notification({ lang: "es", preview: false, contact, message: { kind: "text", text: "secreto" } }), { title: "Nuevo mensaje en ReplyBits", body: "", url: "/panel/inbox/7", tag: "c7" });
  assert.deepEqual(notification({ lang: "en", preview: true, contact, message: { kind: "text", text: "\nfirst line\nsecond" } }), { title: "New message from @ana", body: "first line", url: "/panel/inbox/7", tag: "c7" });
  assert.equal(notification({ lang: "en", preview: true, contact, message: { kind: "photo", text: null } }).body, "Photo: open it in Instagram");
  assert.equal([...notification({ lang: "es", preview: true, contact, message: { kind: "text", text: "x".repeat(500) } }).body].length, 140);
});

// A panel whose push service answers here: each request kept, with the status a test asks for.
async function pushPanel(t, status = () => 201) {
  const base = stubFetch();
  const sent = [];
  const fetch = async (url, init = {}) => {
    if (String(url).startsWith("https://push.example.test/")) {
      sent.push({ url: String(url), init, body: Buffer.from(init.body) });
      return new Response(null, { status: status(sent.length) });
    }
    return base(url, init);
  };
  const p = await panel(t, { fetch });
  await p.login();
  return { p, sent };
}
const subscribe = async (p, keys, endpoint = ENDPOINT) => p.post("/panel/account/push", { endpoint, p256dh: keys.p256dh, auth: keys.auth });

test("push: a browser subscribes with its CSRF token; the address and keys are kept sealed; Mi cuenta lists it", async (t) => {
  const { p } = await pushPanel(t);
  const k = browserKeys();
  const refused = await p.request("/panel/account/push", { method: "POST", form: { endpoint: ENDPOINT, p256dh: k.p256dh, auth: k.auth, csrf: "wrong" } });
  assert.equal(refused.status, 403);
  assert.equal(p.app.store.pushSubscriptionsOf(p.app.store.userByName("admin").id).length, 0);
  const ok = await subscribe(p, k);
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.text), { ok: true });
  const bad = await p.post("/panel/account/push", { endpoint: "javascript:alert(1)", p256dh: k.p256dh, auth: k.auth });
  assert.equal(bad.status, 422);
  const page = (await p.request("/panel/account")).text;
  assert.match(page, /id="notifications"/);
  assert.match(page, /data-push data-key="[\w-]{87}" data-mine="[0-9a-f]{64}"/);
  assert.match(page, /href="\/panel\/account\/push\/\d+\/delete" data-ask/);
  assert.equal(page.includes("push.example.test"), false, "the address never goes back to a page");
  // On disk: nothing readable.
  const raw = p.app.store.pushTargets(p.app.store.userByName("admin").id)[0];
  assert.equal(raw.endpoint, ENDPOINT);
});

test("push: the address and keys are sealed in the database file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rb-push-"));
  try {
    const { makeApp } = await import("./helpers.js");
    const app = makeApp({ dbPath: join(dir, "db.sqlite") });
    const k = browserKeys();
    const user = app.store.insertUser({ username: "ana", password: "x", role: "editor" }, Date.now());
    assert.ok(app.push.subscribe(user, { endpoint: ENDPOINT, p256dh: k.p256dh, auth: k.auth, label: "Chrome · macOS" }).ok);
    app.store.close();
    const raw = new DatabaseSync(join(dir, "db.sqlite")).prepare("SELECT * FROM push_subscriptions").get();
    assert.equal(JSON.stringify(raw).includes("push.example.test"), false);
    assert.equal(JSON.stringify(raw).includes(k.p256dh), false);
    assert.equal(raw.label, "Chrome · macOS");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("push: a message from a person is sent encrypted, signed, without following redirects; the preview decides what it says", async (t) => {
  const { p, sent } = await pushPanel(t);
  const k = browserKeys();
  await subscribe(p, k);
  ingest(p.app, dm("in-1", "hola\nsegunda línea", p.app.clock.t));
  p.app.live.check();
  await p.app.push.settled();
  assert.equal(sent.length, 1);
  const { init } = sent[0];
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  assert.ok(init.signal);
  assert.equal(init.headers["Content-Encoding"], "aes128gcm");
  assert.equal(init.headers.TTL, "86400");
  assert.match(init.headers.Authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/);
  const claims = JSON.parse(Buffer.from(init.headers.Authorization.split(".")[1], "base64url"));
  assert.equal(claims.aud, "https://push.example.test");
  assert.equal(claims.sub, "https://dm.example.test");
  // The push service sees ciphertext only.
  assert.equal(sent[0].body.includes(Buffer.from("hola")), false);
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  assert.deepEqual(k.decrypt(sent[0].body), { title: "Nuevo mensaje en ReplyBits", body: "", url: `/panel/inbox/${c.id}`, tag: `c${c.id}` });
  // With the preview on: who wrote and the first line.
  assert.equal((await p.post("/panel/account/notifications", { preview: "1" })).location, "/panel/account?m=push.saved#notifications");
  p.app.store.setContactUsername(c.id, "ana", p.app.clock.t);
  ingest(p.app, dm("in-2", "¿tenéis talla M?\nGracias", p.app.clock.t + 1000));
  p.app.live.check();
  await p.app.push.settled();
  assert.deepEqual(k.decrypt(sent[1].body), { title: "Nuevo mensaje de @ana", body: "¿tenéis talla M?", url: `/panel/inbox/${c.id}`, tag: `c${c.id}` });
  // A delivery is remembered.
  assert.ok(p.app.store.pushSubscriptionsOf(p.app.store.userByName("admin").id)[0].last_ok_at);
});

test("push: nothing for the account's own messages, a simulated person, or a conversation open and in sight", async (t) => {
  const { p, sent } = await pushPanel(t);
  await subscribe(p, browserKeys());
  const at = p.app.clock.t;
  ingest(p.app, echo("out-1", "desde la app", at));
  p.app.live.check();
  // The simulator's person.
  const res = await p.post("/panel/simulator/dm", { account: ACCOUNT, username: "prueba", text: "hola" });
  assert.equal(res.status, 303);
  p.app.live.check();
  await p.app.push.settled();
  assert.equal(sent.length, 0);
  // Open and in sight in a tab: its stream says so.
  ingest(p.app, dm("in-1", "hola", at + 1000));
  p.app.live.check();
  await p.app.push.settled();
  assert.equal(sent.length, 1);
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  const stop = new AbortController();
  const s = await fetch(`${p.base}/panel/events?open=${c.id}`, { headers: { Cookie: p.cookie() }, signal: stop.signal });
  assert.equal(s.status, 200);
  ingest(p.app, dm("in-2", "otra", at + 2000));
  p.app.live.check();
  await p.app.push.settled();
  assert.equal(sent.length, 1, "not while it is open");
  stop.abort();
  for (let i = 0; i < 100 && p.app.live.count(); i++) await new Promise((r) => setTimeout(r, 10));
  ingest(p.app, dm("in-3", "y otra", at + 3000));
  p.app.live.check();
  await p.app.push.settled();
  assert.equal(sent.length, 2, "once it is closed again");
});

test("push: a subscription the push service says is gone (404, 410) is removed; another failure keeps it", async (t) => {
  const codes = [500, 410];
  const { p, sent } = await pushPanel(t, (n) => codes[n - 1] ?? 201);
  await subscribe(p, browserKeys());
  const id = p.app.store.userByName("admin").id;
  ingest(p.app, dm("in-1", "uno", p.app.clock.t));
  p.app.live.check();
  await p.app.push.settled();
  assert.equal(p.app.store.pushSubscriptionsOf(id).length, 1);
  ingest(p.app, dm("in-2", "dos", p.app.clock.t + 1000));
  p.app.live.check();
  await p.app.push.settled();
  assert.equal(sent.length, 2);
  assert.equal(p.app.store.pushSubscriptionsOf(id).length, 0);
});

test("push: removing a browser asks first, only one's own, and a test goes to every browser of the user", async (t) => {
  const { p, sent } = await pushPanel(t);
  await subscribe(p, browserKeys());
  const id = p.app.store.userByName("admin").id;
  const sub = p.app.store.pushSubscriptionsOf(id)[0];
  assert.equal((await p.post("/panel/account/push/test")).location, "/panel/account?m=push.test#notifications");
  await p.app.push.settled();
  assert.equal(sent.length, 1);
  // Another user cannot see or remove it.
  p.addUser("eva", "editor");
  const eva = p.as("eva");
  await eva.login("eva-password-123", {}, { twoStep: false });
  assert.equal((await eva.request(`/panel/account/push/${sub.id}/delete`)).status, 404);
  await eva.post(`/panel/account/push/${sub.id}/delete`);
  assert.equal(p.app.store.pushSubscriptionsOf(id).length, 1);
  assert.equal((await eva.post("/panel/account/push/remove", { endpoint: ENDPOINT })).text, JSON.stringify({ ok: true, removed: false }));
  assert.equal((await eva.post("/panel/account/push/test")).location, "/panel/account?m=push.none#notifications");
  // The owner: a page that asks, then the removal.
  const asked = await p.request(`/panel/account/push/${sub.id}/delete`);
  assert.equal(asked.status, 200);
  assert.match(asked.text, /¿Dejar de enviar avisos a este navegador\?/);
  assert.equal((await p.post(`/panel/account/push/${sub.id}/delete`)).location, "/panel/account?m=push.removed#notifications");
  assert.equal(p.app.store.pushSubscriptionsOf(id).length, 0);
  // Deleting a user takes their browsers with them.
  await subscribe(eva, browserKeys(), "https://push.example.test/send/eva");
  const evaId = p.app.store.userByName("eva").id;
  assert.equal(p.app.store.pushSubscriptionsOf(evaId).length, 1);
  p.app.store.deleteUser(evaId);
  assert.equal(p.app.store.pushTargets(evaId).length, 0);
});

test("push: the service worker and the manifest, with their headers and scope, and the page's policy", async (t) => {
  const { p } = await pushPanel(t);
  const sw = await fetch(`${p.base}/panel/sw.js`);
  assert.equal(sw.status, 200);
  assert.equal(sw.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(sw.headers.get("service-worker-allowed"), "/panel/");
  assert.equal(sw.headers.get("cache-control"), "no-cache");
  assert.equal(sw.headers.get("x-content-type-options"), "nosniff");
  assert.equal(sw.headers.get("content-security-policy"), "default-src 'none'");
  const code = await sw.text();
  assert.match(code, /addEventListener\("push"/);
  assert.match(code, /addEventListener\("notificationclick"/);
  assert.equal(/addEventListener\("fetch"/.test(code), false, "it answers no request");
  const manifest = await fetch(`${p.base}/panel/manifest.webmanifest`);
  assert.equal(manifest.headers.get("content-type"), "application/manifest+json; charset=utf-8");
  const m = await manifest.json();
  assert.equal(m.scope, "/panel/");
  assert.equal(m.display, "standalone");
  const page = await p.request("/panel/account");
  const csp = page.headers.get("content-security-policy");
  assert.match(csp, /worker-src 'self'/);
  assert.match(csp, /manifest-src 'self'/);
  assert.match(csp, /trusted-types replybits-sw/);
  assert.match(page.text, /<link rel="manifest" href="\/panel\/manifest.webmanifest">/);
  // The page registers it with that scope, through the one policy, and asks for permission only on a click.
  const script = (await (await fetch(`${p.base}/panel/assets/panel.js`)).text());
  assert.match(script, /serviceWorker\.register\(scriptUrl\(\), \{ scope: "\/panel\/" \}\)/);
  assert.match(script, /createPolicy\("replybits-sw"/);
  const ask = script.indexOf("Notification.requestPermission()");
  assert.ok(ask > 0 && script.lastIndexOf('addEventListener("click"', ask) > script.indexOf("const pushBoxes"));
  assert.equal(script.split("Notification.requestPermission(").length, 2, "asked in one place only");
});

test("push: the VAPID key is made once and kept sealed", async () => {
  const { makeApp } = await import("./helpers.js");
  const dir = mkdtempSync(join(tmpdir(), "rb-vapid-"));
  try {
    const first = makeApp({ dbPath: join(dir, "db.sqlite") });
    const key = first.push.publicKey;
    first.store.close();
    const again = makeApp({ dbPath: join(dir, "db.sqlite") });
    assert.equal(again.push.publicKey, key);
    again.store.close();
    const raw = new DatabaseSync(join(dir, "db.sqlite")).prepare("SELECT value FROM settings WHERE key = 'push_vapid_key'").get().value;
    assert.match(raw, /^enc:v1:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

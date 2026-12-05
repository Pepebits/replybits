import { test } from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createHash, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT, stubFetch } from "./helpers.js";
import { panel, PASSWORD } from "./panel-helper.js";
import { encrypt, newVapidKey, validKeys, vapidJwt, vapidPublicKey } from "../src/webpush.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { PUSH_HOSTS, checkEndpoint, notification, pinnedLookup, publicAddress, validEndpoint } from "../src/push.js";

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

test("push: only https addresses with a name and real P-256 keys are taken", () => {
  for (const ok of [ENDPOINT, "https://push.example.test:443/a"]) assert.equal(validEndpoint(ok), true, ok);
  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "ftp://x.test/a", "https://user:pw@x.test/a", "", "https://x.test/a b", `https://x.test/${"a".repeat(2100)}`, "http://localhost:9000/push", "http://push.example.test/a", "https://localhost/a", "https://a.localhost/a", "https://127.0.0.1/a", "https://[::1]/a", "https://10.0.0.1/a", "https://0x7f000001/a", "https://push.example.test:8443/a", "https://intranet/a"])
    assert.equal(validEndpoint(bad), false, bad);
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
    assert.ok((await app.push.subscribe(user, { endpoint: ENDPOINT, p256dh: k.p256dh, auth: k.auth, label: "Chrome · macOS" })).ok);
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
  // The home screen icon is the real logo as a PNG: iPhone and iPad take nothing else, and Android wants 192 and 512.
  assert.deepEqual(m.icons.filter((i) => i.type === "image/png").map((i) => i.sizes), ["192x192", "512x512"]);
  for (const name of ["apple-touch-icon.png", "icon-192.png", "icon-512.png"]) {
    const icon = await fetch(`${p.base}/panel/assets/${name}`);
    assert.equal(icon.status, 200, name);
    assert.equal(icon.headers.get("content-type"), "image/png");
    assert.deepEqual([...new Uint8Array(await icon.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47], `${name} is a PNG`);
  }
  const page = await p.request("/panel/account");
  assert.match(page.text, /<link rel="apple-touch-icon" href="\/panel\/assets\/apple-touch-icon.png">/);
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

// ---------- the server never reaches its own network (an editor's subscription is enough to ask it to) ----------
const mapResolve = (answers) => async (host) => {
  const a = typeof answers === "function" ? answers(host) : answers[host];
  if (!a) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  return a.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
};

test("push: addresses inside the network are never public, however they are written", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.17.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::", "::1", "fd00::1", "fe80::1%eth0", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "::127.0.0.1", "", "not-an-ip"])
    assert.equal(publicAddress(a), false, a);
  for (const a of ["8.8.8.8", "142.250.184.10", "2606:4700::1111", "2a00:1450:4003:80e::200a", "::ffff:8.8.8.8", "64:ff9b::808:808"]) assert.equal(publicAddress(a), true, a);
});

test("push: only the browsers' push services by default; every address a name has must be public", async () => {
  const resolve = mapResolve({ "fcm.googleapis.com": ["142.250.184.10"], "updates.push.services.mozilla.com": ["34.117.65.55", "2600:1901:0:6b30::"], "evil.example.org": ["93.184.216.34"], "web.push.apple.com": ["17.0.0.1", "127.0.0.1"], "wns2-par02p.notify.windows.com": ["10.0.0.1"] });
  assert.deepEqual(PUSH_HOSTS, ["fcm.googleapis.com", "push.services.mozilla.com", "notify.windows.com", "push.apple.com"]);
  assert.deepEqual(await checkEndpoint("https://fcm.googleapis.com/fcm/send/abc", { resolve }), { address: "142.250.184.10", family: 4 });
  assert.ok(await checkEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x", { resolve }));
  // Not a push service; one private address among public ones; a private answer; no answer.
  assert.equal(await checkEndpoint("https://evil.example.org/x", { resolve }), null);
  assert.equal(await checkEndpoint("https://web.push.apple.com/x", { resolve }), null);
  assert.equal(await checkEndpoint("https://wns2-par02p.notify.windows.com/w/?token=x", { resolve }), null);
  assert.equal(await checkEndpoint("https://gone.fcm.googleapis.com/x", { resolve }), null);
  // A look-alike domain is not under the push service's.
  assert.equal(validEndpoint("https://evilfcm.googleapis.com.evil.example/x", { hosts: PUSH_HOSTS }), false);
  assert.equal(validEndpoint("https://xfcm.googleapis.com/x", { hosts: PUSH_HOSTS }), false);
  // "*": any public name, still never an inside address.
  assert.ok(await checkEndpoint("https://evil.example.org/x", { hosts: ["*"], resolve }));
  assert.equal(await checkEndpoint("https://web.push.apple.com/x", { hosts: ["*"], resolve }), null);
});

test("push: the connection goes to the address that was checked", () => {
  const to = { address: "203.0.113.9", family: 4 };
  const one = [];
  pinnedLookup(to)("push.example.test", { family: 0 }, (...a) => one.push(a));
  pinnedLookup(to)("push.example.test", { all: true }, (...a) => one.push(a));
  pinnedLookup(to)("push.example.test", (...a) => one.push(a));
  assert.deepEqual(one, [[null, "203.0.113.9", 4], [null, [{ address: "203.0.113.9", family: 4 }]], [null, "203.0.113.9", 4]]);
});

test("push: an editor cannot point the server at the inside of its network, and every refusal looks the same", async (t) => {
  // A service inside the network, listening for what the server would send it.
  const hits = [];
  const inside = createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(404);
    res.end();
  });
  inside.listen(0, "127.0.0.1");
  await once(inside, "listening");
  t.after(() => inside.close());
  const port = inside.address().port;
  const stub = stubFetch();
  // The test's fetch would reach the inside service for real, if the server ever asked.
  const fetch = (url, init) => (/^https?:\/\/(127\.0\.0\.1|localhost)/.test(String(url)) ? globalThis.fetch(String(url).replace(/^https:/, "http:"), init) : stub(url, init));
  const resolve = mapResolve((host) => ({ "inside.push.example.test": ["10.0.0.5"], "meta.push.example.test": ["169.254.169.254"], "both.push.example.test": ["203.0.113.7", "127.0.0.1"], "v6.push.example.test": ["::1"], "mapped.push.example.test": ["::ffff:127.0.0.1"], "push.example.test": ["203.0.113.7"] })[host]);
  const p = await panel(t, { fetch, resolve });
  p.addUser("eva", "editor");
  const eva = p.as("eva");
  await eva.login("eva-password-123", {}, { twoStep: false });
  const k = browserKeys();
  const tries = [`http://127.0.0.1:${port}/internal/admin?x=1`, `https://127.0.0.1:${port}/x`, `https://localhost:${port}/x`, "https://[::1]/x", "https://169.254.169.254/latest/meta-data", "http://push.example.test/send/a", "https://inside.push.example.test/a", "https://meta.push.example.test/a", "https://both.push.example.test/a", "https://v6.push.example.test/a", "https://mapped.push.example.test/a", "https://nowhere.push.example.test/a", "https://evil.example.org/a", `https://push.example.test:${port}/a`];
  const answers = new Set();
  for (const endpoint of tries) {
    const out = await eva.post("/panel/account/push", { endpoint, p256dh: k.p256dh, auth: k.auth });
    assert.equal(out.status, 422, endpoint);
    answers.add(out.text);
  }
  assert.equal(answers.size, 1, "one answer for every refused address");
  assert.deepEqual(JSON.parse([...answers][0]), { ok: false, error: "El navegador ha dado una dirección de avisos que no es válida." });
  const evaId = p.app.store.userByName("eva").id;
  assert.equal(p.app.store.pushSubscriptionsOf(evaId).length, 0);
  // Nothing to test either, and the inside service never heard from the server.
  await eva.post("/panel/account/push/test");
  await p.app.push.settled();
  assert.deepEqual(hits, []);
  // Its own browser, on a push service: still taken.
  assert.equal((await eva.post("/panel/account/push", { endpoint: ENDPOINT, p256dh: k.p256dh, auth: k.auth })).status, 200);
});

test("push: a name that turns private after it was taken is not contacted, and its row stays", async (t) => {
  let answer = ["203.0.113.7"];
  const base = stubFetch();
  const sent = [];
  const fetch = async (url, init, to) => {
    if (String(url).startsWith("https://push.example.test/")) {
      sent.push({ url: String(url), to });
      return new Response(null, { status: 404 });
    }
    return base(url, init);
  };
  const p = await panel(t, { fetch, resolve: async () => answer.map((address) => ({ address, family: 4 })) });
  await p.login();
  await subscribe(p, browserKeys());
  const id = p.app.store.userByName("admin").id;
  // The name now points inside: no request, no change in the list (a 404 would have removed it).
  answer = ["127.0.0.1"];
  await p.post("/panel/account/push/test");
  await p.app.push.settled();
  assert.equal(sent.length, 0);
  assert.equal(p.app.store.pushSubscriptionsOf(id).length, 1);
  assert.ok(p.app.logs().some((l) => l.event === "push" && l.reason === "endpoint_refused"));
  // Back to a public address: the request goes to the address that was checked.
  answer = ["203.0.113.8"];
  await p.post("/panel/account/push/test");
  await p.app.push.settled();
  assert.deepEqual(sent.map((x) => x.to), [{ address: "203.0.113.8", family: 4 }]);
});

// ---------- browser notifications end with the sessions that turned them on ----------
async function twoBrowsers(t) {
  const base = stubFetch();
  const sent = [];
  const fetch = async (url, init) => {
    if (String(url).startsWith("https://push.example.test/")) {
      sent.push(String(url));
      return new Response(null, { status: 201 });
    }
    return base(url, init);
  };
  const p = await panel(t, { fetch });
  await p.login(PASSWORD, {}, { twoStep: false });
  // Somebody else signed in as the same user (a stolen cookie, a laptop left open).
  const other = p.as("admin");
  await other.login(PASSWORD, {}, { twoStep: false });
  const id = p.app.store.userByName("admin").id;
  const endpoints = () => p.app.store.pushTargets(id).map((x) => x.endpoint.split("/").pop()).sort();
  const message = async (mid) => {
    sent.length = 0;
    ingest(p.app, dm(mid, "secreto", p.app.clock.t));
    p.app.live.check();
    await p.app.push.settled();
    return sent.map((u) => u.split("/").pop()).sort();
  };
  return { p, other, id, endpoints, message };
}

test("push: changing one's password or closing the other sessions stops the other browsers' notifications", async (t) => {
  const { p, other, id, endpoints, message } = await twoBrowsers(t);
  assert.equal((await subscribe(other, browserKeys(), "https://push.example.test/send/other")).status, 200);
  assert.equal((await subscribe(p, browserKeys(), "https://push.example.test/send/mine")).status, 200);
  // A browser registered before sessions were kept with it: nobody can say whose it is.
  p.app.store.addPushSubscription({ userId: id, endpoint: "https://push.example.test/send/older", ...browserKeys(), label: null }, p.app.clock.t, 10);
  assert.deepEqual(await message("m1"), ["mine", "older", "other"]);
  assert.equal((await p.post("/panel/account/sessions/others")).location, "/panel/account?m=security.others");
  assert.deepEqual(endpoints(), ["mine"]);
  assert.deepEqual(await message("m2"), ["mine"]);
  // Back in with the old password, then the owner changes it.
  await other.login(PASSWORD, {}, { twoStep: false });
  await subscribe(other, browserKeys(), "https://push.example.test/send/other");
  const changed = await p.post("/panel/account/password", { current: PASSWORD, new: "a-brand-new-password-1", confirm: "a-brand-new-password-1" });
  assert.equal(changed.location, "/panel/account?m=security.password");
  assert.deepEqual(endpoints(), ["mine"]);
  assert.deepEqual(await message("m3"), ["mine"]);
  // Mi cuenta says so.
  assert.match((await p.request("/panel/account")).text, /Cambiar tu contraseña o cerrar tus demás sesiones quita los avisos de los demás navegadores/);
});

test("push: signing out, or closing one session, stops that browser's notifications only", async (t) => {
  const { p, other, id, endpoints, message } = await twoBrowsers(t);
  await subscribe(other, browserKeys(), "https://push.example.test/send/other");
  await subscribe(p, browserKeys(), "https://push.example.test/send/mine");
  assert.deepEqual(endpoints(), ["mine", "other"]);
  // The other browser's session, by its row in Mi cuenta.
  const hashes = p.app.panel.auth.sessions(id).map((s) => s.idHash);
  assert.equal(hashes.length, 2);
  const myHash = createHash("sha256").update(p.cookie().split("=")[1]).digest("hex");
  const key = hashes.find((h) => h !== myHash).slice(0, 16);
  assert.match((await p.request("/panel/account")).text, new RegExp(`/panel/account/sessions/${key}/delete`));
  assert.equal((await p.post(`/panel/account/sessions/${key}/delete`)).location, "/panel/account?m=security.session");
  assert.deepEqual(endpoints(), ["mine"]);
  assert.deepEqual(await message("m1"), ["mine"]);
  // Signing out takes this browser's along.
  const out = await p.post("/panel/logout");
  assert.equal(out.headers.get("clear-site-data"), '"storage", "cache"');
  assert.deepEqual(endpoints(), []);
  assert.deepEqual(await message("m2"), []);
});

test("push: an administrator's reset of a password or a second step, disabling, deleting and PANEL_PASSWORD stop every browser of that user", async (t) => {
  const base = stubFetch();
  const p = await panel(t, { fetch: async (url, init) => (String(url).startsWith("https://push.example.test/") ? new Response(null, { status: 201 }) : base(url, init)) });
  await p.login(PASSWORD, {}, { twoStep: false });
  const add = (userId, name) => p.app.store.addPushSubscription({ userId, endpoint: `https://push.example.test/send/${name}`, ...browserKeys(), label: null, sessionHash: "x".repeat(64) }, p.app.clock.t, 10);
  const count = (userId) => p.app.store.pushSubscriptionsOf(userId).length;
  const eva = p.addUser("eva", "editor");
  const act = (action, form = {}) => p.post(`/panel/settings/users/${eva}/${action}`, { me_password: PASSWORD, ...form });
  for (const [action, form] of [["password", { new: "another-password-1", confirm: "another-password-1" }], ["two-step", {}], ["disable", {}], ["delete", {}]]) {
    add(eva, `eva-${action}`);
    assert.equal(count(eva), 1, action);
    const res = await act(action, form);
    assert.equal(res.status, 303, action);
    assert.equal(count(eva), 0, action);
    if (action === "disable") await act("enable");
  }
  // From the command line and the environment, through the same functions.
  const ana = p.addUser("ana", "admin");
  add(ana, "ana-1");
  p.app.panel.auth.totp.reset(ana);
  assert.equal(count(ana), 0);
  const admin = p.app.store.userByName("admin").id;
  add(admin, "admin-1");
  const { createAuth } = await import("../src/panel/auth.js");
  createAuth({ config: { ...p.app.config, panelPassword: "a-new-env-password-1" }, store: p.app.store, box: p.app.box, log: p.app.log, now: () => p.app.clock.t });
  assert.equal(count(admin), 0);
});

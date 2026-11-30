import { test } from "node:test";
import assert from "node:assert/strict";
import { createAuth, ADDRESS_MAX_FAILS } from "../src/panel/auth.js";
import { loadConfig } from "../src/config.js";
import { makeApp } from "./helpers.js";
import { panel, PASSWORD } from "./panel-helper.js";

// The visitor's address behind proxies: Cloudflare, then Caddy, then the service. Every header can be sent by anybody;
// only what the proxy adds counts.

const CF = "104.16.0.5"; // a Cloudflare edge
const CLIENT = "198.51.100.7";
const req = (headers = {}, peer = "127.0.0.1") => ({ headers, socket: { remoteAddress: peer } });
const authWith = (env) => {
  const app = makeApp({ env });
  return createAuth({ config: app.config, store: app.store, box: app.box, log: app.log, now: () => app.clock.t });
};

test("client ip: without TRUST_PROXY every header is ignored", () => {
  const auth = authWith({});
  assert.deepEqual(auth.clientAddress(req({ "x-forwarded-for": "6.6.6.6", "cf-connecting-ip": "6.6.6.6", "x-real-ip": "6.6.6.6" })), { ip: "127.0.0.1", source: "connection" });
});

test("client ip: TRUST_PROXY=true keeps reading the last X-Forwarded-For entry, as before", () => {
  const auth = authWith({ trustProxy: true });
  // Behind Cloudflare and Caddy that is Cloudflare's address: the reason for the settings below.
  assert.deepEqual(auth.clientAddress(req({ "x-forwarded-for": `${CLIENT}, ${CF}` })), { ip: CF, source: "forwarded", hop: 1 });
  assert.equal(auth.visitor(req({ "x-forwarded-for": "2001:db8::1" })), "2001:db8::1");
  // Junk is not an address: the connection's is used.
  assert.deepEqual(auth.clientAddress(req({ "x-forwarded-for": "<script>" })), { ip: "127.0.0.1", source: "connection" });
});

test("client ip: TRUST_PROXY=2 reads the entry Cloudflare added, whatever the visitor put before it", () => {
  const auth = authWith({ trustProxy: true, proxyHops: 2 });
  assert.equal(auth.visitor(req({ "x-forwarded-for": `${CLIENT}, ${CF}` })), CLIENT);
  assert.equal(auth.visitor(req({ "x-forwarded-for": `6.6.6.6, 7.7.7.7, ${CLIENT}, ${CF}` })), CLIENT);
  // Straight to Caddy, without Cloudflare: Caddy's own entry is the only one.
  assert.equal(auth.visitor(req({ "x-forwarded-for": CLIENT })), CLIENT);
});

test("client ip: CLIENT_IP_HEADER is read only from the proxy, and a spoofed one is not believed from anywhere else", () => {
  const auth = authWith({ trustProxy: true, clientIpHeader: "x-real-ip" });
  assert.deepEqual(auth.clientAddress(req({ "x-real-ip": CLIENT, "x-forwarded-for": `6.6.6.6, ${CF}` })), { ip: CLIENT, source: "header", header: "x-real-ip" });
  // From the Docker network (a proxy on the host): trusted too.
  assert.equal(auth.visitor(req({ "x-real-ip": CLIENT }, "172.18.0.1")), CLIENT);
  assert.equal(auth.visitor(req({ "x-real-ip": CLIENT }, "::ffff:172.18.0.1")), CLIENT);
  // From a public address (somebody reaching the port directly): the header means nothing.
  assert.equal(auth.visitor(req({ "x-real-ip": "6.6.6.6" }, "203.0.113.50")), "203.0.113.50");
  // A header that is not an address falls back to X-Forwarded-For.
  assert.equal(auth.visitor(req({ "x-real-ip": "evil", "x-forwarded-for": CLIENT })), CLIENT);
  // TRUSTED_PROXIES names the proxy: anything else is the connection, header or not.
  const strict = authWith({ trustProxy: true, clientIpHeader: "cf-connecting-ip", trustedProxies: ["10.0.0.2"] });
  assert.equal(strict.visitor(req({ "cf-connecting-ip": "6.6.6.6", "x-forwarded-for": "6.6.6.6" })), "127.0.0.1");
  assert.equal(strict.visitor(req({ "cf-connecting-ip": CLIENT }, "10.0.0.2")), CLIENT);
});

test("client ip: the variables are checked at start", () => {
  const base = { PANEL_PASSWORD: "" };
  assert.deepEqual(((c) => [c.trustProxy, c.proxyHops])(loadConfig({ ...base, TRUST_PROXY: "true" })), [true, 1]);
  assert.deepEqual(((c) => [c.trustProxy, c.proxyHops])(loadConfig({ ...base, TRUST_PROXY: "2" })), [true, 2]);
  assert.deepEqual(((c) => [c.trustProxy, c.proxyHops])(loadConfig({ ...base })), [false, 1]);
  assert.equal(loadConfig({ ...base, TRUST_PROXY: "true", CLIENT_IP_HEADER: "X-Real-IP" }).clientIpHeader, "x-real-ip");
  assert.throws(() => loadConfig({ ...base, CLIENT_IP_HEADER: "X-Real-IP" }), /TRUST_PROXY/);
  assert.throws(() => loadConfig({ ...base, TRUST_PROXY: "true", CLIENT_IP_HEADER: "X Real: IP" }), /CLIENT_IP_HEADER/);
  assert.throws(() => loadConfig({ ...base, TRUST_PROXY: "true", TRUSTED_PROXIES: "caddy" }), /TRUSTED_PROXIES/);
});

test("client ip: behind Cloudflare, one visitor's wrong passwords no longer lock everybody out", async (t) => {
  const p = await panel(t, { env: { trustProxy: true, clientIpHeader: "x-real-ip" } });
  // Many names, so only the address's own counter fills up.
  const attacker = { "X-Real-IP": "203.0.113.66", "X-Forwarded-For": `203.0.113.66, ${CF}` };
  for (let i = 0; i < ADDRESS_MAX_FAILS; i++) await p.password(`guess-${i}`, attacker, `name${i}`);
  assert.equal((await p.password("another-guess", attacker, "admin")).status, 429);
  // The owner, through the same Cloudflare edge, signs in.
  const owner = { "X-Real-IP": CLIENT, "X-Forwarded-For": `${CLIENT}, ${CF}` };
  assert.equal((await p.login(PASSWORD, owner, { twoStep: false })).location, "/panel");
  // The session and the history keep the real address.
  assert.equal(p.app.store.sessions(p.app.store.userByName("admin").id)[0].ip, CLIENT);
});

test("client ip: Ajustes shows the address the server sees and where it was read", async (t) => {
  {
    const p = await panel(t, { env: { trustProxy: true, clientIpHeader: "x-real-ip" } });
    await p.login(PASSWORD, { "X-Real-IP": CLIENT }, { twoStep: false });
    const page = (await p.request("/panel/settings", { headers: { "X-Real-IP": CLIENT } })).text;
    assert.match(page, new RegExp(`id="address"[\\s\\S]*<strong class="mono">${CLIENT.replaceAll(".", "\\.")}</strong>`));
    assert.match(page, /Leída de la cabecera x-real-ip/);
  }
  {
    const p = await panel(t);
    await p.login(PASSWORD, {}, { twoStep: false });
    const page = (await p.request("/panel/settings", { headers: { "X-Forwarded-For": "6.6.6.6" } })).text;
    assert.match(page, /<strong class="mono">127\.0\.0\.1<\/strong>/);
    assert.match(page, /Es la de la conexión/);
    assert.equal(page.includes("6.6.6.6"), false);
  }
});

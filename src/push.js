import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { encrypt, newVapidKey, validKeys, vapidHeader, vapidPublicKey } from "./webpush.js";
import { fill, strings } from "./panel/strings/index.js";

// Browser notifications for the panel's users: "a new message" on each browser that said yes, when somebody writes to
// an account here. Encrypted end to end (see webpush.js): the push service never reads who wrote or what.
//
// Sent after the message is stored, from the live check (live.js), never while a webhook waits; a few at a time.
// Never for the account's own messages, a simulated person, a test code, or a conversation the user has open and in
// sight. Who wrote and the start of the text only when the user asked for them (Mi cuenta); otherwise only that there
// is a new message.
//
// The server makes a request to whatever address a browser gives, so the address is held to what a push service
// looks like: HTTPS on the standard port, a name (never an IP address), on one of the push services' domains
// (PUSH_HOSTS), and resolving only to public addresses. The name is resolved again before every message, every address
// it gives is checked, and the connection goes to the address that was checked, so a name that changes its answer
// in between cannot point the server at the inside of its own network.

export const MAX_PER_USER = 10;
const CONCURRENCY = 4;
const QUEUE_MAX = 500;
const TIMEOUT_MS = 10_000;
const TTL_S = 24 * 60 * 60;
const KEY = "push_vapid_key";
// The push services of the browsers people use: Chrome, Edge's Chromium, Brave, Opera and Samsung Internet (Google),
// Firefox (Mozilla), Edge on Windows (Microsoft) and Safari (Apple). A name matches itself and any name under it.
// PUSH_HOSTS replaces the list; "*" takes any public name.
export const PUSH_HOSTS = ["fcm.googleapis.com", "push.services.mozilla.com", "notify.windows.com", "push.apple.com"];

// Addresses a push service never has: this machine, private and shared networks, link-local, multicast, reserved and
// unspecified ones. IPv6 forms that carry an IPv4 address (mapped, NAT64) are judged by that address.
const BLOCKED = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]]) BLOCKED.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 96], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], ["2001::", 32], ["2002::", 16]]) BLOCKED.addSubnet(net, bits, "ipv6");
const CARRIES_V4 = new BlockList();
CARRIES_V4.addSubnet("::ffff:0:0", 96, "ipv6");
CARRIES_V4.addSubnet("64:ff9b::", 96, "ipv6");
// The last 32 bits of an IPv6 address, as an IPv4 address.
function lastV4(a) {
  const dotted = a.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const [head, tail = ""] = a.split("::");
  const groups = a.includes("::") ? [...(head ? head.split(":") : []), ...Array(8).fill("0"), ...(tail ? tail.split(":") : [])].slice(-8) : head.split(":");
  const [hi, lo] = groups.slice(-2).map((g) => parseInt(g || "0", 16));
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}
export function publicAddress(address) {
  const a = String(address ?? "").split("%")[0];
  const family = isIP(a);
  if (family === 4) return !BLOCKED.check(a, "ipv4");
  if (family !== 6) return false;
  if (CARRIES_V4.check(a, "ipv6")) return publicAddress(lastV4(a));
  return !BLOCKED.check(a, "ipv6");
}

const hostAllowed = (hostname, hosts) => hosts.includes("*") || hosts.some((h) => hostname === h || hostname.endsWith(`.${h}`));

// A push service's address, as far as it can be told without the network: HTTPS on the standard port, no user or
// password, a name and not an IP address, of a sane length; and with `hosts`, one of those domains.
export function validEndpoint(v, { hosts = null } = {}) {
  const s = String(v ?? "");
  if (!s || s.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(s)) return false;
  let u;
  try {
    u = new URL(s);
  } catch {
    return false;
  }
  const name = u.hostname.toLowerCase().replace(/\.$/, "");
  if (u.protocol !== "https:" || u.username || u.password || !name || (u.port && u.port !== "443")) return false;
  if (isIP(name.replace(/^\[|\]$/g, "")) || name === "localhost" || name.endsWith(".localhost") || !name.includes(".")) return false;
  return !hosts || hostAllowed(name, hosts);
}

const systemResolve = (host) => lookup(host, { all: true, verbatim: true });
// Where to connect for an endpoint: its first address, when every address its name has is public; else null. A name
// that does not resolve is null too: nothing tells one reason from another.
export async function checkEndpoint(endpoint, { hosts = PUSH_HOSTS, resolve = systemResolve } = {}) {
  if (!validEndpoint(endpoint, { hosts })) return null;
  let found;
  try {
    found = await resolve(new URL(endpoint).hostname.replace(/\.$/, ""));
  } catch {
    return null;
  }
  const list = (Array.isArray(found) ? found : [found]).filter(Boolean);
  if (!list.length || !list.every((r) => publicAddress(r.address))) return null;
  return { address: list[0].address.split("%")[0], family: isIP(list[0].address.split("%")[0]) };
}

// A POST to a push service over HTTPS, connected to the address that was checked (the certificate is still checked
// against the name). Never follows a redirect. Answers as much of a fetch Response as deliver() reads.
export function pinnedLookup(to) {
  return (host, opts, cb) => {
    const done = typeof opts === "function" ? opts : cb;
    if (opts?.all) return done(null, [{ address: to.address, family: to.family }]);
    return done(null, to.address, to.family);
  };
}
export function pinnedPost(url, init, to) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const body = Buffer.from(init.body ?? "");
    const req = httpsRequest(
      { protocol: "https:", hostname: u.hostname, port: u.port || 443, path: `${u.pathname}${u.search}`, method: init.method ?? "POST", headers: { ...init.headers, "Content-Length": String(body.length) }, servername: u.hostname, lookup: pinnedLookup(to), signal: init.signal, agent: false },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode, body: null }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

// What a notification says, in the user's language. `preview`: who wrote and the first line of what they wrote.
export function notification({ lang, preview, contact, message }) {
  const w = strings(lang);
  const url = `/panel/inbox/${Number(contact.id)}`;
  const tag = `c${Number(contact.id)}`;
  if (!preview) return { title: w.push.generic, body: "", url, tag };
  const name = contact.username ? `@${contact.username}` : fill(w.inbox.unknown, { id: String(contact.user_id).slice(-4) });
  const kind = Object.hasOwn(w.inbox.kinds, message?.kind) ? w.inbox.kinds[message.kind] : w.inbox.kinds.other;
  const text = message?.text ? String(message.text).split("\n").find((l) => l.trim()) ?? "" : "";
  const first = message?.kind === "text" || message?.kind === "postback" ? text : text ? `${kind} · ${text}` : kind;
  return { title: fill(w.push.from, { name }), body: [...first.trim()].length > 140 ? `${[...first.trim()].slice(0, 139).join("")}…` : first.trim(), url, tag };
}

// `post`: how a message reaches a push service (tests pass their own). `resolve`: name to addresses, as dns.lookup
// with { all: true } answers.
// `onResult(ok, error)`: what came of each delivery that reached a push service (the alerts listen).
export function createPush({ store, config, log, post = pinnedPost, resolve = systemResolve, now = Date.now, watching = () => false, onResult = () => {} }) {
  const hosts = () => (Array.isArray(config.pushHosts) && config.pushHosts.length ? config.pushHosts : PUSH_HOSTS);
  // The server's key, made on the first start and kept sealed with the other secrets.
  let jwk = null;
  try {
    jwk = JSON.parse(store.getSecret(KEY) ?? "null");
  } catch {
    jwk = null;
  }
  if (!jwk?.d) {
    jwk = newVapidKey();
    store.setSecret(KEY, JSON.stringify(jwk));
  }
  log.addSecret?.(jwk.d);
  const publicKey = vapidPublicKey(jwk);
  // Who the push services may write to about this server: its public address, else a placeholder they accept.
  const subject = () => (/^https:\/\//.test(config.publicUrl ?? "") ? config.publicUrl : "mailto:replybits@localhost");

  // A browser said yes. { ok, id } or { error }: "endpoint", "keys", "full". An address that is refused for any reason
  // (its form, its domain, what its name resolves to, a name that does not resolve) gets the same "endpoint".
  // `still`: asked after the name is resolved, before anything is written (the session may have ended meanwhile).
  // `sessionHash`: the session that asked, which takes the browser along when it ends (see revokePush in store.js).
  async function subscribe(userId, { endpoint, p256dh, auth, label, sessionHash = null }, { still = () => true } = {}) {
    if (!validKeys(p256dh, auth)) return { error: "keys" };
    const to = await checkEndpoint(endpoint, { hosts: hosts(), resolve });
    if (!still()) return { error: "gone" };
    if (!to) return { error: "endpoint" };
    const id = store.addPushSubscription({ userId, endpoint, p256dh, auth, label: String(label ?? "").slice(0, 80) || null, sessionHash }, now(), MAX_PER_USER);
    return id === null ? { error: "full" } : { ok: true, id };
  }

  const queue = [];
  let busy = 0;
  const idle = [];
  function pump() {
    while (busy < CONCURRENCY && queue.length) {
      const job = queue.shift();
      busy++;
      deliver(job)
        .catch((e) => {
          log("push", { level: "warn", decision: "fail", error: String(e.message ?? e).slice(0, 200) });
          onResult(false, String(e.message ?? e).slice(0, 200));
        })
        .finally(() => {
          busy--;
          pump();
          if (!busy && !queue.length) idle.splice(0).forEach((r) => r());
        });
    }
  }
  function enqueue(job) {
    if (queue.length >= QUEUE_MAX) return log("push", { level: "warn", decision: "skip", reason: "queue_full" });
    queue.push(job);
    pump();
  }
  // One message to one browser. The address is checked again first and the connection goes where the check said;
  // one that no longer passes is skipped and kept, so nothing about the inside of the network shows in the list. Never
  // follows a redirect; a subscription the push service says is gone is removed.
  async function deliver({ target, payload, topic }) {
    const to = await checkEndpoint(target.endpoint, { hosts: hosts(), resolve });
    if (!to) return log("push", { level: "warn", decision: "skip", reason: "endpoint_refused" });
    const origin = new URL(target.endpoint).origin;
    const body = encrypt({ p256dh: target.p256dh, auth: target.auth, plaintext: JSON.stringify(payload) });
    const res = await post(target.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "aes128gcm",
        TTL: String(TTL_S),
        Urgency: "high",
        ...(topic ? { Topic: topic } : {}),
        Authorization: vapidHeader({ jwk, audience: origin, subject: subject(), now: now() }),
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }, to);
    await res.body?.cancel?.().catch(() => {});
    if (res.status >= 200 && res.status < 300) {
      store.pushDelivered(target.id, now());
      onResult(true);
      return;
    }
    if (res.status === 404 || res.status === 410) {
      store.removePushById(target.id);
      log("push", { decision: "removed", reason: `gone_${res.status}` });
      return;
    }
    log("push", { level: "warn", decision: "fail", status: res.status });
    onResult(false, `push service answered ${res.status}`);
  }

  // From the live check: the new messages people wrote, already stored. One notification per conversation and user.
  function notify(rows) {
    if (!rows.length || !store.hasPushSubscriptions()) return;
    const last = new Map();
    for (const r of rows) if (r.direction === "in" && !r.test && !r.simulated) last.set(r.contact_id, r.id);
    if (!last.size) return;
    for (const userId of store.pushUsers()) {
      const user = store.user(userId);
      if (!user || user.disabled) continue;
      const targets = store.pushTargets(userId);
      for (const [contactId, messageId] of last) {
        // Already looking at it.
        if (watching(userId, contactId)) continue;
        const contact = store.contact(contactId);
        if (!contact || contact.simulated) continue;
        const payload = notification({ lang: user.lang ?? config.language, preview: Boolean(user.push_preview), contact, message: user.push_preview ? store.message(messageId) : null });
        for (const target of targets) enqueue({ target, payload, topic: `c${contactId}` });
      }
    }
  }
  // A test, from Mi cuenta: to every browser of this user.
  function test(userId) {
    const user = store.user(userId);
    const w = strings(user?.lang ?? config.language);
    const targets = store.pushTargets(userId);
    for (const target of targets) enqueue({ target, payload: { title: w.push.testTitle, body: w.push.testBody, url: "/panel/account", tag: "test" }, topic: "test" });
    return targets.length;
  }

  // An alert to the owner: to every browser of every active administrator. Never personal data, so whatever their
  // preview setting.
  function alert({ lead, title, body = "", tag, url = "/panel" }) {
    if (!store.hasPushSubscriptions()) return 0;
    let n = 0;
    for (const userId of store.pushUsers()) {
      const user = store.user(userId);
      if (!user || user.disabled || user.role !== "admin") continue;
      for (const target of store.pushTargets(userId)) {
        enqueue({ target, payload: { title: `${lead}: ${title}`, body, url, tag }, topic: "alert" });
        n++;
      }
    }
    return n;
  }

  return { publicKey, subscribe, notify, test, alert, setOnResult: (fn) => (onResult = fn), settled: () => (busy || queue.length ? new Promise((r) => idle.push(r)) : Promise.resolve()) };
}

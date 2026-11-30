import { encrypt, newVapidKey, validKeys, vapidHeader, vapidPublicKey } from "./webpush.js";
import { fill, strings } from "./panel/strings/index.js";

// Browser notifications for the panel's users: "a new message" on each browser that said yes, when somebody writes to
// an account here. Encrypted end to end (see webpush.js): the push service never reads who wrote or what.
//
// Sent after the message is stored, from the live check (live.js), never while a webhook waits; a few at a time.
// Never for the account's own messages, a simulated person, a test code, or a conversation the user has open and in
// sight. Who wrote and the start of the text only when the user asked for them (Mi cuenta); otherwise only that there
// is a new message.

export const MAX_PER_USER = 10;
const CONCURRENCY = 4;
const QUEUE_MAX = 500;
const TIMEOUT_MS = 10_000;
const TTL_S = 24 * 60 * 60;
const KEY = "push_vapid_key";

// A push service's address: http(s), no user or password in it, of a sane length.
export function validEndpoint(v) {
  const s = String(v ?? "");
  if (!s || s.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(s)) return false;
  try {
    const u = new URL(s);
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && Boolean(u.hostname);
  } catch {
    return false;
  }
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

export function createPush({ store, config, log, fetch = globalThis.fetch, now = Date.now, watching = () => false }) {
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

  // A browser said yes. { ok, id } or { error }: "endpoint", "keys", "full".
  function subscribe(userId, { endpoint, p256dh, auth, label }) {
    if (!validEndpoint(endpoint)) return { error: "endpoint" };
    if (!validKeys(p256dh, auth)) return { error: "keys" };
    const id = store.addPushSubscription({ userId, endpoint, p256dh, auth, label: String(label ?? "").slice(0, 80) || null }, now(), MAX_PER_USER);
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
        .catch((e) => log("push", { level: "warn", decision: "fail", error: String(e.message ?? e).slice(0, 200) }))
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
  // One message to one browser. Never follows a redirect; a subscription the push service says is gone is removed.
  async function deliver({ target, payload, topic }) {
    const origin = new URL(target.endpoint).origin;
    const body = encrypt({ p256dh: target.p256dh, auth: target.auth, plaintext: JSON.stringify(payload) });
    const res = await fetch(target.endpoint, {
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
    });
    await res.body?.cancel?.().catch(() => {});
    if (res.status >= 200 && res.status < 300) {
      store.pushDelivered(target.id, now());
      return;
    }
    if (res.status === 404 || res.status === 410) {
      store.removePushById(target.id);
      log("push", { decision: "removed", reason: `gone_${res.status}` });
      return;
    }
    log("push", { level: "warn", decision: "fail", status: res.status });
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

  return { publicKey, subscribe, notify, test, settled: () => (busy || queue.length ? new Promise((r) => idle.push(r)) : Promise.resolve()) };
}

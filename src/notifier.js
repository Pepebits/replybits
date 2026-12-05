import { createHmac } from "node:crypto";

const MIN = 60_000;
// 1, 2, 4, 8 ... minutes between tries.
export const notifyBackoffMs = (attempts) => Math.min(60 * MIN, 2 ** (attempts - 1) * MIN);

// "sha256=<hex>": HMAC-SHA256 of "<timestamp>.<raw body>" with the shared secret. The timestamp (seconds) travels in
// X-ReplyBits-Timestamp, so a receiver can refuse a copy of an old delivery.
export const signNotification = (secret, timestamp, body) => "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

const line = (label, value) => (value ? `${label}: ${value}\n` : "");

// Tells the outside world that a private reply went out (or would have, in a dry run). Deliveries wait in SQLite,
// so a restart or a receiver that is down loses nothing until the tries run out.
// `onResult(ok, { attempts, final, error })`: what came of each delivery (the alerts listen).
export function createNotifier({ store, config, log, fetch = globalThis.fetch, now = Date.now, timeoutMs = 10_000, onResult = () => {} }) {
  // Read on every use: the panel can change them while the service runs.
  const targets = () => [config.notifyWebhookUrl && config.notifyWebhookSecret ? "webhook" : null, config.telegramBotToken && config.telegramChatId ? "telegram" : null].filter(Boolean);
  log.addSecret(config.notifyWebhookSecret);
  log.addSecret(config.telegramBotToken);
  let current = null;

  async function deliver(n) {
    if (!targets().includes(n.target)) throw new Error(`${n.target} is not configured`);
    if (n.target === "webhook") {
      const ts = String(Math.floor(now() / 1000));
      const res = await fetch(config.notifyWebhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "ReplyBits",
          "X-ReplyBits-Event": JSON.parse(n.payload).event,
          "X-ReplyBits-Delivery": String(n.id),
          "X-ReplyBits-Timestamp": ts,
          "X-ReplyBits-Signature": signNotification(config.notifyWebhookSecret, ts, n.payload),
        },
        body: n.payload,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`receiver answered ${res.status}`);
      return;
    }
    const p = JSON.parse(n.payload);
    // An alert to the owner carries its own words.
    const text = String(p.event ?? "").startsWith("alert.") ? `ReplyBits: ${p.text}` :
      `${p.dry_run ? "ReplyBits (dry run)" : "ReplyBits"}: ${p.rule}\n` +
      line("Account", p.account.username ? `@${p.account.username}` : p.account.id) +
      line("From", p.commenter?.username ? `@${p.commenter.username}` : p.commenter?.id) +
      // A message, a story reply or a story mention has no comment: its text stays in the inbox. A live comment or a
      // mention has one, and says what it was.
      (p.trigger && p.trigger !== "comment" ? line("Trigger", p.trigger) : "") +
      (p.comment ? line("Comment", p.comment.text) : "") +
      // A mention Instagram allowed no private reply to: answered in public under the comment.
      (p.public_reply ? line("Reply", "public, under the comment") : "");
    const res = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: config.telegramChatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`telegram answered ${res.status}`);
  }

  async function run() {
    {
      for (const n of store.dueNotifications(now())) {
        const base = { id: n.id, target: n.target, comment_id: n.comment_id };
        try {
          await deliver(n);
          store.notificationSent(n.id, now());
          log("notify", { ...base, decision: "sent", attempts: n.attempts + 1 });
          onResult(true, { attempts: n.attempts + 1 });
        } catch (e) {
          const error = log.redact(String(e.message ?? e));
          const attempts = n.attempts + 1;
          if (attempts >= config.notifyMaxAttempts) {
            store.notificationFailed(n.id, error);
            log("notify", { ...base, level: "error", decision: "fail", reason: "too_many_attempts", attempts, error });
            onResult(false, { attempts, final: true, error });
          } else {
            const wait = notifyBackoffMs(attempts);
            store.notificationRetry(n.id, now() + wait, error);
            log("notify", { ...base, level: "warn", decision: "retry", attempts, retry_in_s: Math.round(wait / 1000), error });
            onResult(false, { attempts, final: false, error });
          }
        }
      }
    }
  }

  // Sends what is due. Safe to call as often as you like: a call made while one is running waits for that one, which
  // then looks once more for what was queued in the meantime.
  let again = false;
  async function loop() {
    do {
      again = false;
      await run();
    } while (again);
  }
  function tick() {
    if (!targets().length && !store.pendingNotifications()) return Promise.resolve();
    if (current) again = true;
    current ??= loop().finally(() => (current = null));
    return current;
  }

  return {
    get targets() {
      return targets();
    },
    // `key`: what the delivery is about (the comment's id, or the queue's id of a message), kept with it. A payload
    // whose comment is null (any trigger but a comment) needs it.
    enqueue(payload, key = payload.comment?.id ?? null) {
      const body = JSON.stringify(payload);
      for (const t of targets()) store.addNotification(String(key ?? ""), t, body, now());
    },
    tick,
    setOnResult: (fn) => (onResult = fn),
    // Resolves when the deliveries going on now have ended (for a clean stop).
    settled: () => (current ? current.catch(() => {}) : Promise.resolve()),
    // Fire and forget, after the queue of replies moved.
    kick: () => void tick().catch((e) => log("notify_error", { level: "error", error: String(e.message ?? e) })),
  };
}

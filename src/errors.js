import { randomBytes } from "node:crypto";
import { parseDsn } from "./settings.js";

const HOUR = 60 * 60_000;
// The folder the service runs from. Paths in a stack are sent from there on, never with what is above it.
const ROOT = new URL("../", import.meta.url).pathname;
const shortPath = (file) => (file.startsWith(ROOT) ? file.slice(ROOT.length) : file.startsWith("node:") ? file : file.split("/").pop());
export const MAX_PER_HOUR = 30;
const SAME_AGAIN_MS = 10 * 60_000;

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/g;
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?!\.?\d)/g;
const IPV6 = /(?<![\w:])(?:[0-9a-fA-F]{1,4}:){2,7}(?::?[0-9a-fA-F]{1,4}){1,7}(?![\w:])|(?<![\w:])::(?:[0-9a-fA-F]{1,4}:){0,6}[0-9a-fA-F]{1,4}(?![\w:])/g;
const BOT = /(?<!\d)\d{6,}:[\w-]{30,}/g;
const URL_SECRET = /(\w+:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/g;
// Fields of a log line that may travel. Comment text, usernames and commenter ids never do.
const TAGS = ["decision", "reason", "status", "kind", "target", "attempts", "path", "name"];

// Optional error reporting to a Sentry-compatible server (GlitchTip, Sentry). Off without a DSN: nothing is built
// or sent. On, it sends only what this service logs as an error and what crashes it: the event name, the error text
// with tokens, e-mail and IP addresses taken out, and a few labels. No request bodies, no cookies, no comment text.
export function createReporter({ config, log, fetch = globalThis.fetch, now = Date.now, release = "replybits", timeoutMs = 5000 }) {
  const sent = []; // times of the last deliveries
  const recent = new Map(); // fingerprint -> last time
  const scrub = (s) => log.redact(String(s ?? "")).replace(BOT, "[token]").replace(URL_SECRET, "$1[credentials]@").replace(EMAIL, "[email]").replace(IPV4, "[ip]").replace(IPV6, (m) => (/^\d{1,2}:\d{2}(:\d{2})?$/.test(m) ? m : "[ip]")).slice(0, 2000);

  function allowed(fingerprint) {
    const t = now();
    while (sent.length && sent[0] < t - HOUR) sent.shift();
    if (sent.length >= MAX_PER_HOUR) return false;
    if ((recent.get(fingerprint) ?? 0) > t - SAME_AGAIN_MS) return false;
    if (recent.size > 500) for (const [k, v] of recent) if (v < t - SAME_AGAIN_MS) recent.delete(k);
    recent.set(fingerprint, t);
    sent.push(t);
    return true;
  }

  // Resolves true when the server took the event. Never throws and never logs an error (that would loop).
  async function send(event, { force = false } = {}) {
    const dsn = parseDsn(config.errorDsn);
    if (!dsn) return false;
    const message = scrub(event.message);
    if (!force && !allowed(`${event.name}:${message}`)) return false;
    const id = randomBytes(16).toString("hex");
    const tags = Object.fromEntries(Object.entries(event.tags ?? {}).filter(([k, v]) => TAGS.includes(k) && v != null).map(([k, v]) => [k, scrub(v).slice(0, 200)]));
    const body = {
      event_id: id,
      timestamp: now() / 1000,
      platform: "node",
      level: event.level ?? "error",
      logger: "replybits",
      release,
      environment: config.environment ?? "production",
      tags: { event: event.name, ...tags },
      ...(event.stack
        ? { exception: { values: [{ type: event.type ?? "Error", value: message, stacktrace: { frames: frames(event.stack) } }] } }
        : { message: { formatted: `${event.name}: ${message}` } }),
    };
    const envelope = `${JSON.stringify({ event_id: id, sent_at: new Date(now()).toISOString() })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify(body)}\n`;
    try {
      const res = await fetch(dsn.url, {
        method: "POST",
        headers: { "Content-Type": "application/x-sentry-envelope", "X-Sentry-Auth": `Sentry sentry_version=7, sentry_client=${release.replace("@", "/")}, sentry_key=${dsn.key}`, "User-Agent": "ReplyBits" },
        body: envelope,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  // "at fn (file:///app/src/x.js:10:5)" lines -> frames, oldest first, with paths inside the project only.
  function frames(stack) {
    return String(stack)
      .split("\n")
      .slice(1, 30)
      .map((l) => l.match(/^\s*at (?:(.+?) \()?(?:file:\/\/)?(.+?):(\d+):(\d+)\)?$/))
      .filter(Boolean)
      .map((m) => ({ function: m[1] ?? "<anonymous>", filename: shortPath(m[2]), lineno: Number(m[3]), colno: Number(m[4]), in_app: !m[2].startsWith("node:") }))
      .reverse();
  }

  return {
    enabled: () => Boolean(parseDsn(config.errorDsn)),
    // Every log line with level "error" comes through here.
    fromLog(name, fields) {
      if (fields?.level !== "error") return;
      void send({ name, message: fields.error ?? fields.reason ?? name, tags: fields });
    },
    exception: (name, error) => send({ name, message: error?.message ?? String(error), stack: error?.stack, type: error?.name }),
    // The button in the panel: goes out even when the hourly limit is reached.
    test: () => send({ name: "test", level: "info", message: "Test event sent from the panel" }, { force: true }),
    scrub,
  };
}

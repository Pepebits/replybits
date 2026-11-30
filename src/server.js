import { createServer as httpServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { t, fill, strings } from "./panel/strings/index.js";
import { CODE, destination, isRobot } from "./links.js";
import { addressKey } from "./panel/auth.js";

export { makeState, validState } from "./connect.js";

const MAX_BODY = 1024 * 1024;
const HOUR = 60 * 60_000;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function createServer({ config, processor, inbox = null, live = null, store, accounts, apps, connector, panel, log, getRules, now = Date.now }) {
  const send = (res, status, body, type = "text/plain; charset=utf-8") => {
    res.writeHead(status, { "Content-Type": type, "X-Content-Type-Options": "nosniff" });
    res.end(body);
  };

  async function webhook(req, res) {
    const raw = await readBody(req);
    // Any of the apps set up here may have signed it.
    const app = apps.forSignature(raw, req.headers["x-hub-signature-256"]);
    if (!app) {
      log("webhook", { level: "warn", decision: "reject", reason: "bad_signature" });
      return send(res, 401, "bad signature");
    }
    let payload;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      log("webhook", { level: "warn", decision: "reject", reason: "bad_json" });
      return send(res, 400, "bad json");
    }
    store.setSetting("webhook_at", now());
    // Stored before the 200, so a comment Meta was told we have is never lost. Sending happens after.
    const queued = processor.ingest(payload, { appId: app.id });
    // Direct messages, echoes, read receipts and buttons, stored the same way, before the answer.
    const changed = inbox?.ingest(payload, { appId: app.id });
    send(res, 200, "ok");
    // The panel's open tabs hear of it now, not at the next check.
    if (changed) live?.poke();
    if (queued) processor.tick().catch((e) => log("tick_error", { level: "error", error: String(e.message ?? e) }));
  }

  // Meta's login comes back here with ?code=... The same code can also be pasted into the panel.
  // The page is in the viewer's language, as the panel's are.
  async function authCallback(req, url, res) {
    const p = url.searchParams;
    const out = await connector.complete({ state: p.get("state"), code: p.get("code"), error: p.get("error") ? p.get("error_description") || p.get("error") : null });
    return panel.inContext(req, () => callbackPage(res, out));
  }
  function callbackPage(res, out) {
    const message = out.ok
      ? fill(t.callback.ok, { names: out.accounts.map((a) => (a.username ? `@${a.username}` : a.id)).join(", ") })
      : fill(t.accounts.fail[out.reason] ?? t.accounts.fail.meta_error, { detail: out.detail });
    panel.message(res, out.ok ? 200 : out.status, { title: t.callback.title, message, isError: !out.ok, link: panel.enabled() ? { href: "/panel/accounts", label: t.callback.panel } : null });
  }

  // A counted link: /l/<code>. Public, outside the panel and its sessions. The destination is the one stored for the
  // code, never anything in the request. A valid code always redirects: the limit only decides what is counted, so
  // nobody can stop real links from working. Each visitor (a whole /64 for IPv6) counts at most LINK_COUNTS clicks a
  // minute on one code; the table of who opened what is bounded and gives up its oldest entries first.
  const LINK_COUNTS = 5;
  const MAX_KEYS = 10_000;
  const counted = new Map();
  const visitorOf = (req) => panel?.auth?.visitor?.(req) ?? req.socket?.remoteAddress ?? "unknown";
  const mayCount = (req, code) => {
    const minute = Math.floor(now() / 60_000);
    const key = `${addressKey(visitorOf(req))}|${code}`;
    const seen = counted.get(key);
    const n = seen && seen.minute === minute ? seen.n + 1 : 1;
    counted.delete(key); // back to the end: the oldest entries are the first ones
    counted.set(key, { minute, n });
    while (counted.size > MAX_KEYS) counted.delete(counted.keys().next().value);
    return n <= LINK_COUNTS;
  };
  const LINK_HEADERS = { "Referrer-Policy": "no-referrer", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex" };
  function openLink(req, res, code) {
    const words = strings(config.language).links;
    const plain = (status, text, extra = {}) => {
      res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", ...LINK_HEADERS, ...extra });
      res.end(req.method === "HEAD" ? undefined : text);
    };
    // A malformed code costs nothing: no lookup, no entry in the table.
    if (!CODE.test(code)) return plain(404, words.gone);
    const known = store.link(code);
    if (!known || known.expires_at <= now()) return plain(404, words.gone);
    // Only a GET by a person counts, within the limit: a HEAD or a link preview is sent on without a click.
    const count = req.method === "GET" && !isRobot(req.headers["user-agent"]) && mayCount(req, code);
    const url = destination(store.openLink(code, now(), { count }) ?? "");
    if (!url) return plain(404, words.gone);
    res.writeHead(302, { Location: url, ...LINK_HEADERS });
    res.end();
  }

  // Who may read the details of /healthz: HEALTH_TOKEN as a bearer token, or an administrator's panel session (read
  // without counting as using it). Anybody else gets { ok: true } and the status code.
  const digest = (v) => createHash("sha256").update(String(v)).digest();
  const mayReadHealth = (req) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""))?.[1];
    if (config.healthToken && bearer && timingSafeEqual(digest(bearer), digest(config.healthToken))) return true;
    const session = panel?.enabled?.() ? panel.auth?.session?.(req, { touch: false }) : null;
    return Boolean(session && session.stage === "full" && session.user?.role === "admin");
  };
  function health() {
    const list = accounts.list().map((a) => {
      const held = processor.heldUntil(a.id);
      return {
        id: a.id,
        username: a.username ?? null,
        token: accounts.tokenState(a),
        sent_last_hour: store.sentSince(now() - HOUR, a.id),
        hourly_budget: config.hourlyBudget,
        queued: store.queued(a.id),
        ...(held > now() ? { held_until: new Date(held).toISOString() } : {}),
      };
    });
    // The top-level `token` sums the accounts up: one bad token is enough to say so.
    const token = !list.some((a) => a.token !== "missing") ? "missing" : list.some((a) => a.token === "invalid") ? "invalid" : "ok";
    const body = { ok: true, dry_run: config.dryRun, rules: getRules().length, apps: apps.list().length, token, queued: store.queued(), accounts: list, notifications_pending: store.pendingNotifications() };
    const at = Number(store.getSetting("webhook_at") ?? 0);
    if (at) body.last_webhook = new Date(at).toISOString();
    if (processor.heldUntil() > now()) body.held_until = new Date(processor.heldUntil()).toISOString();
    return body;
  }

  const server = httpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/healthz") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        return res.end(req.method === "HEAD" ? undefined : JSON.stringify(mayReadHealth(req) ? health() : { ok: true }));
      }
      if (url.pathname === "/webhook" && req.method === "GET") {
        // Meta's check when the webhook is saved: echo hub.challenge if the verify token is ours.
        const ok = url.searchParams.get("hub.mode") === "subscribe" && apps.knowsVerifyToken(url.searchParams.get("hub.verify_token") ?? "");
        log("webhook_verify", { decision: ok ? "accept" : "reject" });
        return ok ? send(res, 200, url.searchParams.get("hub.challenge") ?? "") : send(res, 403, "forbidden");
      }
      if (url.pathname === "/webhook" && req.method === "POST") return await webhook(req, res);
      if (url.pathname === "/auth/callback" && req.method === "GET") return await authCallback(req, url, res);
      if (url.pathname.startsWith("/l/") && (req.method === "GET" || req.method === "HEAD")) return openLink(req, res, url.pathname.slice(3));
      if (panel.enabled() && (url.pathname === "/panel" || url.pathname.startsWith("/panel/"))) return await panel.handle(req, res, url);
      if (panel.enabled() && url.pathname === "/" && req.method === "GET") {
        res.writeHead(302, { Location: "/panel" });
        return res.end();
      }
      send(res, 404, "not found");
    } catch (e) {
      log("http_error", { level: "error", error: String(e.message ?? e) });
      if (!res.headersSent) send(res, 500, "error");
      else res.end();
    }
  });
  // Live streams never end by themselves: closing the server ends them first, or it would wait for them forever.
  const closeServer = server.close.bind(server);
  server.close = (done) => {
    live?.closeAll();
    return closeServer(done);
  };
  return server;
}

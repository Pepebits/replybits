import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const SESSION_MS = 12 * 60 * 60_000;
const FORM_MS = 30 * 60_000;
const WINDOW_MS = 15 * 60_000;
export const MAX_FAILS = 5; // per visitor, per 15 minutes
const MAX_FAILS_ALL = 40; // from everybody together: slows a spread-out guess

const sha = (s) => createHash("sha256").update(String(s)).digest();
const eq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

// One password, no accounts. The session is a signed cookie: "<expiry>.<random>.<hmac>". Logging out moves an
// epoch kept in SQLite, which ends every session at once.
export function createAuth({ config, store, now = Date.now }) {
  // Changing PANEL_PASSWORD or the app secret ends every session.
  const key = createHmac("sha256", config.appSecret).update(`replybits-panel:${config.panelPassword}`).digest();
  const epoch = () => store.getSetting("panel_epoch") ?? "0";
  const mac = (purpose, data) => createHmac("sha256", key).update(`${purpose}:${epoch()}:${data}`).digest("base64url");

  const isHttps = (req) => Boolean(req.socket?.encrypted) || String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() === "https";
  // "__Host-" makes the browser refuse the cookie unless it is Secure, for this host only and for every path.
  const cookieName = (req) => (isHttps(req) ? "__Host-replybits" : "replybits");
  const readCookie = (req) => {
    const name = cookieName(req);
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return null;
  };
  const cookie = (req, value, maxAge) => `${cookieName(req)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? "; Secure" : ""}`;

  const fails = new Map(); // visitor -> { n, until }
  const bucket = (id) => {
    const b = fails.get(id);
    if (b && b.until > now()) return b;
    const fresh = { n: 0, until: now() + WINDOW_MS };
    fails.set(id, fresh);
    if (fails.size > 5000) for (const [k, v] of fails) if (v.until <= now()) fails.delete(k);
    return fresh;
  };
  const visitor = (req) => {
    const forwarded = config.trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",").pop().trim() : "";
    return forwarded || req.socket?.remoteAddress || "unknown";
  };

  return {
    // The session id (its random part) when the cookie is ours and still valid, else null.
    session(req) {
      const [exp, id, sig] = String(readCookie(req) ?? "").split(".");
      if (!exp || !id || !sig || !(Number(exp) > now())) return null;
      return eq(sig, mac("session", `${exp}.${id}`)) ? id : null;
    },
    startSession(req) {
      const body = `${now() + SESSION_MS}.${randomBytes(18).toString("base64url")}`;
      return cookie(req, `${body}.${mac("session", body)}`, SESSION_MS / 1000);
    },
    endSessions(req) {
      store.setSetting("panel_epoch", Number(epoch()) + 1);
      return cookie(req, "", 0);
    },

    // The token every form of a signed-in page carries. Tied to the session, so another site cannot make one.
    csrf: (sessionId) => mac("csrf", sessionId),
    validCsrf: (sessionId, token) => Boolean(sessionId) && Boolean(token) && eq(token, mac("csrf", sessionId)),
    // The login form has no session yet: it carries a signed expiry instead.
    formToken() {
      const exp = String(now() + FORM_MS);
      return `${exp}.${mac("login-form", exp)}`;
    },
    validFormToken(token) {
      const [exp, sig] = String(token ?? "").split(".");
      return Boolean(exp && sig) && Number(exp) > now() && eq(sig, mac("login-form", exp));
    },

    // A browser says where a request comes from. Writes from another site are refused before anything else.
    sameOrigin(req) {
      const site = req.headers["sec-fetch-site"];
      if (site && site !== "same-origin" && site !== "none") return false;
      const origin = req.headers.origin;
      if (!origin) return true;
      try {
        return new URL(origin).host === req.headers.host;
      } catch {
        return false;
      }
    },

    // Minutes still to wait, or 0 when this visitor may try a password.
    blockedFor(req) {
      const mine = bucket(visitor(req));
      const all = bucket("*");
      const until = mine.n >= MAX_FAILS ? mine.until : all.n >= MAX_FAILS_ALL ? all.until : 0;
      return until ? Math.max(1, Math.ceil((until - now()) / 60_000)) : 0;
    },
    checkPassword(req, password) {
      // Hashed first so the comparison takes the same time whatever the length.
      const ok = timingSafeEqual(sha(password), sha(config.panelPassword));
      if (ok) fails.delete(visitor(req));
      else {
        bucket(visitor(req)).n++;
        bucket("*").n++;
      }
      return ok;
    },
  };
}

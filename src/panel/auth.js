import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import * as totp from "../totp.js";

const MIN = 60_000;
export const PASSWORD_MIN = 12;
export const IDLE_MS = 30 * MIN; // a session nobody uses
export const ABSOLUTE_MS = 12 * 60 * MIN; // a session, however much it is used
export const PENDING_MS = 5 * MIN; // between the password and the code
export const ENROLL_MS = 15 * MIN; // to set up the authenticator app
const FORM_MS = 30 * MIN;
const WINDOW_MS = 15 * MIN;
export const MAX_FAILS = 5; // per visitor, and for the second step from everybody together
const LOCK_FIRST_MS = 15 * MIN;
const LOCK_REPEAT_MS = 60 * MIN;
const LOCK_LONG_MS = 24 * 60 * MIN;
// Wrong codes at the second step, whoever sends them: reaching that step takes the password, so nobody without it
// can use this to keep the owner out, and somebody with it cannot keep guessing from many addresses.
const SECOND = "second";
export const RECOVERY_CODES = 10;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const eq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

// "scrypt$N$r$p$salt$hash"
const encode = (salt, key) => `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
export function hashPasswordSync(password) {
  const salt = randomBytes(16);
  return encode(salt, scryptSync(String(password), salt, 32, SCRYPT));
}
export const hashPassword = (password) =>
  new Promise((resolve, reject) => {
    const salt = randomBytes(16);
    scrypt(String(password), salt, 32, SCRYPT, (e, key) => (e ? reject(e) : resolve(encode(salt, key))));
  });
function parts(stored) {
  const [name, N, r, p, salt, key] = String(stored ?? "").split("$");
  if (name !== "scrypt" || !key) return null;
  return { opts: { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem }, salt: Buffer.from(salt, "base64"), key: Buffer.from(key, "base64") };
}
export const verifyPassword = (password, stored) =>
  new Promise((resolve) => {
    const h = parts(stored);
    if (!h) return resolve(false);
    scrypt(String(password), h.salt, h.key.length, h.opts, (e, key) => resolve(!e && timingSafeEqual(key, h.key)));
  });
export function verifyPasswordSync(password, stored) {
  const h = parts(stored);
  if (!h) return false;
  try {
    return timingSafeEqual(scryptSync(String(password), h.salt, h.key.length, h.opts), h.key);
  } catch {
    return false;
  }
}
// scrypt takes about 32 MB and a tenth of a second per password. Two at a time and a short queue, so a burst of
// sign-in attempts cannot use up the memory: the rest are told to come back.
const MAX_HASHING = 2;
const MAX_WAITING = 20;
let hashing = 0;
const waiting = [];
export class Busy extends Error {}
async function oneAtATime(work) {
  if (hashing >= MAX_HASHING) {
    if (waiting.length >= MAX_WAITING) throw new Busy("too many sign-ins at once");
    await new Promise((resolve) => waiting.push(resolve));
  } else hashing++;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else hashing--;
  }
}

// Checked when there is no password to check, so the answer takes as long either way.
const DUMMY = hashPasswordSync("x".repeat(PASSWORD_MIN));

const newRecoveryCode = () => {
  const s = randomBytes(5).toString("hex");
  return `${s.slice(0, 5)}-${s.slice(5)}`;
};
const cleanRecovery = (code) => String(code ?? "").toLowerCase().replace(/[^0-9a-f]/g, "");

// One owner: a password kept as a scrypt hash, a second step with an authenticator app, sessions in the database
// and a lock on failed sign-ins that a restart does not clear.
export function createAuth({ config, store, box, log, now = Date.now }) {
  // PANEL_PASSWORD sets the password the first time, and again whenever its value changes: the way back in when the
  // password is lost. The value seen last is kept as its own scrypt hash, never as the text.
  if (config.panelPassword && !verifyPasswordSync(config.panelPassword, store.getSetting("panel_pw_env"))) {
    const first = store.getSetting("panel_pw") === null;
    store.setSetting("panel_pw", hashPasswordSync(config.panelPassword));
    store.setSetting("panel_pw_env", hashPasswordSync(config.panelPassword));
    store.deleteOtherSessions(null);
    if (!first) store.addEvent("auth.password_from_env", {}, null, now());
    log("panel", { decision: first ? "password_set" : "password_replaced", source: "env" });
  }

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
  // A session cookie: it goes when the browser closes. The server ends it on its own clock anyway.
  const cookie = (req, value, gone = false) => `${cookieName(req)}=${value}; Path=/; HttpOnly; SameSite=Lax${gone ? "; Max-Age=0" : ""}${isHttps(req) ? "; Secure" : ""}`;
  let warned = false;
  const visitor = (req) => {
    if (!config.trustProxy && !warned && req.headers["x-forwarded-for"]) {
      warned = true;
      log("panel", { level: "warn", decision: "note", reason: "x_forwarded_for_without_TRUST_PROXY: every visitor counts as one, set TRUST_PROXY=true behind your proxy" });
    }
    const forwarded = config.trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",").pop().trim() : "";
    return (forwarded || req.socket?.remoteAddress || "unknown").slice(0, 64);
  };

  // ---------- failed sign-ins ----------
  const attempt = (key) => {
    const a = store.attempt(key);
    if (!a) return { key, failures: 0, first_at: now(), locked_until: null, lock_count: 0 };
    // Failures older than the window are forgotten. How many times it was locked is not.
    if (a.first_at < now() - WINDOW_MS && !(a.locked_until > now())) return { ...a, failures: 0, first_at: now(), locked_until: null };
    return a;
  };
  const keysFor = (req, step) => (step === "second" ? [`ip:${visitor(req)}`, SECOND] : [`ip:${visitor(req)}`]);
  const lockedUntil = (req, step) => Math.max(...keysFor(req, step).map((k) => attempt(k).locked_until ?? 0));
  function fail(req, step = "password") {
    for (const key of keysFor(req, step)) {
      const a = attempt(key);
      if (a.locked_until > now()) continue; // already locked: nothing more to count or to write down
      a.failures++;
      if (a.failures >= MAX_FAILS) {
        a.locked_until = now() + (a.lock_count === 0 ? LOCK_FIRST_MS : a.lock_count === 1 || key !== SECOND ? LOCK_REPEAT_MS : LOCK_LONG_MS);
        a.lock_count++;
        a.failures = 0;
        a.first_at = now();
        store.addEvent(key === SECOND ? "auth.locked_second" : "auth.locked", {}, visitor(req), now());
        log("panel", { level: "warn", decision: "lock", reason: key === SECOND ? "too_many_wrong_codes" : "too_many_failures" });
      }
      store.saveAttempt(a);
    }
  }
  // One password check at a time per visitor: the failures are counted one by one, never in a burst.
  const checking = new Set();

  // ---------- sessions ----------
  function start(req, stage) {
    const id = randomBytes(32).toString("base64url");
    store.insertSession({ idHash: sha(id), stage, csrf: randomBytes(24).toString("base64url"), now: now(), ip: visitor(req), userAgent: String(req.headers["user-agent"] ?? "").slice(0, 200) });
    return cookie(req, id);
  }
  function current(req) {
    const id = readCookie(req);
    if (!id) return null;
    const s = store.session(sha(id));
    if (!s) return null;
    const idle = s.stage === "full" ? IDLE_MS : s.stage === "enroll" ? ENROLL_MS : PENDING_MS;
    if (s.last_seen < now() - idle || s.created_at < now() - ABSOLUTE_MS) {
      store.deleteSession(s.id_hash);
      return null;
    }
    // A step that is not finished counts from the password, however many pages are opened.
    if (s.stage === "full") store.touchSession(s.id_hash, now());
    return { idHash: s.id_hash, stage: s.stage, csrf: s.csrf, createdAt: s.created_at, lastSeen: s.last_seen, ip: s.ip, userAgent: s.user_agent };
  }

  const secret = () => store.getSecret("totp_secret");

  return {
    enabled: () => store.getSetting("panel_pw") !== null,
    visitor,
    isHttps,

    session: current,
    // A new session at every step: the id a browser had before signing in is never the one it has after.
    begin(req, stage) {
      const old = readCookie(req);
      if (old) store.deleteSession(sha(old));
      return start(req, stage);
    },
    end(req, session) {
      if (session) store.deleteSession(session.idHash);
      return cookie(req, "", true);
    },
    sessions: () => store.sessions().map((s) => ({ key: s.id_hash.slice(0, 16), idHash: s.id_hash, createdAt: s.created_at, lastSeen: s.last_seen, ip: s.ip, userAgent: s.user_agent })),
    // `key` is the short name a page shows, never the cookie.
    endByKey(key) {
      const hit = store.sessions().find((s) => s.id_hash.slice(0, 16) === key);
      return hit ? store.deleteSession(hit.id_hash) : false;
    },
    endOthers: (session) => store.deleteOtherSessions(session?.idHash ?? null),
    cleanUp() {
      store.deleteSessionsBefore(now() - IDLE_MS, now() - ABSOLUTE_MS);
      store.pruneAttempts(now() - 24 * 60 * MIN);
      store.pruneEvents(now());
    },

    validCsrf: (session, token) => Boolean(session) && Boolean(token) && eq(token, session.csrf),
    // The login form has no session yet: it carries a signed expiry instead.
    formToken() {
      const exp = String(now() + FORM_MS);
      return `${exp}.${box.mac("login-form", exp)}`;
    },
    validFormToken(token) {
      const [exp, sig] = String(token ?? "").split(".");
      return Boolean(exp && sig) && Number(exp) > now() && eq(sig, box.mac("login-form", exp));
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

    // Minutes still to wait, or 0 when this visitor may try. `step` is "password" or "second".
    blockedFor(req, step = "password") {
      const until = lockedUntil(req, step);
      return until > now() ? Math.max(1, Math.ceil((until - now()) / MIN)) : 0;
    },
    fail,
    // Passing both steps forgets this visitor's failures and the wrong codes. How often it was locked stays.
    succeed(req) {
      for (const key of keysFor(req, "second")) {
        const a = store.attempt(key);
        if (a) store.saveAttempt({ ...a, failures: 0, locked_until: null });
      }
    },

    async checkPassword(req, password) {
      const who = visitor(req);
      if (checking.has(who)) throw new Busy("one sign-in at a time");
      checking.add(who);
      try {
        const stored = store.getSetting("panel_pw");
        const ok = await oneAtATime(() => verifyPassword(String(password).slice(0, 1024), stored ?? DUMMY));
        return ok && stored !== null;
      } finally {
        checking.delete(who);
      }
    },
    async setPassword(password) {
      store.setSetting("panel_pw", await oneAtATime(() => hashPassword(password)));
    },

    totp: {
      enabled: () => Boolean(secret()),
      // The secret of an enrolment that is not confirmed yet. The one in use stays until the new one proves itself.
      pending() {
        let s = store.getSecret("totp_pending");
        if (!s) {
          s = totp.newSecret();
          store.setSecret("totp_pending", s);
        }
        let host = "panel";
        try {
          host = new URL(config.publicUrl).host;
        } catch {
          // no public address yet
        }
        return { secret: s, uri: totp.uri(s, host) };
      },
      // A setup that starts gets a secret nobody has seen before.
      forgetPending: () => store.deleteSetting("totp_pending"),
      // The recovery codes, shown once, when the code proves the app has the new secret. Else null.
      confirm(code) {
        const s = store.getSecret("totp_pending");
        const step = s ? totp.verify(s, code, 0, now()) : null;
        if (step === null) return null;
        store.setSecret("totp_secret", s);
        store.setSetting("totp_last_step", step);
        store.deleteSetting("totp_pending");
        return this.newRecoveryCodes();
      },
      check(code) {
        const s = secret();
        const step = s ? totp.verify(s, code, Number(store.getSetting("totp_last_step") ?? 0), now()) : null;
        if (step === null) return false;
        store.setSetting("totp_last_step", step);
        return true;
      },
      newRecoveryCodes() {
        const codes = Array.from({ length: RECOVERY_CODES }, newRecoveryCode);
        store.replaceRecoveryCodes(codes.map((c) => box.mac("recovery-code", cleanRecovery(c))));
        return codes;
      },
      // Kept as a keyed hash: a copy of the database without the key cannot be searched for the codes.
      useRecoveryCode: (code) => cleanRecovery(code).length === 10 && store.useRecoveryCode(box.mac("recovery-code", cleanRecovery(code)), now()),
      recoveryLeft: () => store.recoveryCodesLeft(),
      // Back to the password alone. The sessions stay: whoever asks for this has just proved both steps.
      disable() {
        store.deleteSetting("totp_secret");
        store.deleteSetting("totp_pending");
        store.deleteSetting("totp_last_step");
        store.replaceRecoveryCodes([]);
      },
      // From the command line, when the phone and the recovery codes are gone.
      reset() {
        store.deleteSetting("totp_secret");
        store.deleteSetting("totp_pending");
        store.deleteSetting("totp_last_step");
        store.replaceRecoveryCodes([]);
        store.deleteOtherSessions(null);
      },
    },
  };
}

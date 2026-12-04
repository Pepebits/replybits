import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { BlockList, isIP } from "node:net";
import * as totp from "../totp.js";

const MIN = 60_000;
export const PASSWORD_MIN = 12;
export const IDLE_MS = 30 * MIN; // a session nobody uses, unless Ajustes says otherwise (5 minutes to 12 hours)
export const IDLE_MAX_MS = 12 * 60 * MIN;
export const ABSOLUTE_MS = 12 * 60 * MIN; // a session, however much it is used
// "Recordar este navegador" at sign-in: that browser's session lasts this long however much it is used, its cookie
// outlives the browser closing, and it is still ended by the idle time, from Mi cuenta and by every change that ends
// sessions. The second step is asked as always.
export const REMEMBER_MS = 30 * 24 * 60 * MIN;
export const PENDING_MS = 5 * MIN; // between the password and the code
export const ENROLL_MS = 15 * MIN; // to set up the authenticator app
const FORM_MS = 30 * MIN;
const WINDOW_MS = 15 * MIN;
export const MAX_FAILS = 5; // per visitor and name, and per user at the second step
// Per visitor, whatever the names: higher, so one person at a shared address (an office, a proxy without
// TRUST_PROXY) does not lock everybody else there after a few typos, but a spray over many names still stops.
export const ADDRESS_MAX_FAILS = 20;
const LOCK_FIRST_MS = 15 * MIN;
const LOCK_REPEAT_MS = 60 * MIN;
const LOCK_LONG_MS = 24 * 60 * MIN;
// Wrong passwords for one username, from any address. Higher than per visitor, and the lock never grows: it slows a
// guesser spread over many addresses to 10 tries every 15 minutes. Every wrong password counts, from anywhere; the
// lock is only not applied to an address this user signed in from in the last 30 days, so somebody who only knows
// the name cannot keep the user out from where they usually work. From a new address they wait 15 minutes at most,
// and PANEL_PASSWORD lifts it. Names share 1024 counters, the same for names that exist and names that do not, so
// the lock says nothing about which exist and the table stays small.
export const USER_MAX_FAILS = 10;
export const KNOWN_ADDRESS_MS = 30 * 24 * 60 * MIN;
// A first password an administrator chose works this long; unused by then, it stops working.
export const FIRST_PASSWORD_MS = 7 * 24 * 60 * MIN;

// The part of an address one visitor controls: the address itself for IPv4, the first 64 bits for IPv6.
// "2001:db8:1:2::5" and "2001:db8:1:2:ffff::1" are the same /64.
export function addressKey(ip) {
  const a = String(ip ?? "");
  if (!a.includes(":") || /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(a)) return a.replace(/^::ffff:/i, "");
  const [head, tail = ""] = a.split("%")[0].split("::");
  const left = head ? head.split(":") : [];
  const right = a.includes("::") && tail ? tail.split(":") : [];
  const groups = a.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(":")}::/64`;
}
const USER_LOCK_MS = 15 * MIN;
const USER_BUCKETS = 1024;

// Usernames: 3 to 32 of a-z, 0-9, dot, dash and underscore, starting with a letter or a digit. Kept lower-cased.
// No e-mail addresses: a short name is enough, and the history keeps it.
export const USERNAME = /^[a-z0-9][a-z0-9._-]{2,31}$/;
export const cleanUsername = (s) => String(s ?? "").trim().toLowerCase();
export const ROLES = ["admin", "editor"];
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

// Checked when there is no password to check, so the answer takes as long either way. Made from random bytes at
// start: no password is known to match it.
const DUMMY = hashPasswordSync(randomBytes(32).toString("base64"));

const newRecoveryCode = () => {
  const s = randomBytes(5).toString("hex");
  return `${s.slice(0, 5)}-${s.slice(5)}`;
};
const cleanRecovery = (code) => String(code ?? "").toLowerCase().replace(/[^0-9a-f]/g, "");

// Users, each with a password kept as a scrypt hash, an optional second step with an authenticator app, sessions in
// the database and locks on failed sign-ins that a restart does not clear. Every function that acts on a session, a
// code or a secret takes the user it acts on; none reaches another user's.
export function createAuth({ config, store, box, log, now = Date.now }) {
  const bucket = (name) => Buffer.from(box.mac("login-user", cleanUsername(name)), "base64url").readUInt16BE(0) % USER_BUCKETS;
  const userKey = (name) => `user:${bucket(name)}`;

  // PANEL_PASSWORD: the first user, and the way back in. A new value (the value seen last is kept as its own scrypt
  // hash, never as the text) becomes the password of PANEL_USERNAME (default "admin"), who is made an active
  // administrator if it was not, or created. That user's sessions end.
  if (config.panelPassword && !verifyPasswordSync(config.panelPassword, store.getSetting("panel_pw_env"))) {
    const name = cleanUsername(config.panelUsername || "admin");
    const first = store.userCount() === 0;
    const hash = hashPasswordSync(config.panelPassword);
    store.tx(() => {
      const u = store.userByName(name);
      if (!u) {
        store.insertUser({ username: name, password: hash, role: "admin" }, now());
        if (!first) store.addEvent("users.created_from_env", { name }, null, now());
      } else {
        store.updateUser(u.id, { password: hash, role: "admin", disabled: 0, must_change: 0, must_change_until: null }, now());
        store.deleteUserSessions(u.id);
        store.revokePush(u.id);
        store.addEvent("auth.password_from_env", { name }, null, now());
        if (u.role !== "admin" || u.disabled) store.addEvent("users.restored_from_env", { name }, null, now());
      }
      store.setSetting("panel_pw_env", hashPasswordSync(config.panelPassword));
    });
    store.clearAttempt(userKey(name));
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
  // A remembered browser's cookie stays until the session's own end.
  const cookie = (req, value, gone = false, maxAge = null) => `${cookieName(req)}=${value}; Path=/; HttpOnly; SameSite=Lax${gone ? "; Max-Age=0" : maxAge ? `; Max-Age=${Math.floor(maxAge / 1000)}` : ""}${isHttps(req) ? "; Secure" : ""}`;
  // The idle time Ajustes gives, kept within its bounds.
  const idleMs = () => {
    const m = Number(config.sessionIdleMinutes);
    return Number.isFinite(m) && m >= 5 ? Math.min(IDLE_MAX_MS, m * MIN) : IDLE_MS;
  };
  const lifetime = (s) => (s.remember ? REMEMBER_MS : ABSOLUTE_MS);
  let warned = false;
  // Where the proxy connects from: TRUSTED_PROXIES, else this machine or a private network (a proxy on the same host, or
  // in the same Docker network, which is how the container sees one on the host).
  const proxies = new BlockList();
  const ranges = config.trustedProxies?.length ? config.trustedProxies : ["127.0.0.0/8", "::1/128", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7", "fe80::/10"];
  for (const r of ranges) {
    const [net, bits] = r.split("/");
    const family = isIP(net) === 6 ? "ipv6" : "ipv4";
    if (!isIP(net)) continue;
    if (bits === undefined) proxies.addAddress(net, family);
    else proxies.addSubnet(net, Number(bits), family);
  }
  const fromProxy = (peer) => {
    const a = String(peer ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
    return isIP(a) ? proxies.check(a, isIP(a) === 6 ? "ipv6" : "ipv4") : false;
  };
  const anIp = (v) => {
    const a = String(v ?? "").trim().replace(/^\[(.*)\]$/, "$1");
    return isIP(a) ? a : null;
  };
  // The visitor's address and where it was read: { ip, source, hop }. source is "header" (CLIENT_IP_HEADER, sent by
  // the proxy), "forwarded" (X-Forwarded-For, the entry `hop` places from the end, as TRUST_PROXY says), or
  // "connection" (whoever connected: without TRUST_PROXY, or when the headers say nothing usable).
  // A header is only believed with TRUST_PROXY on: anybody can send one, only the proxy's copy counts. CLIENT_IP_HEADER
  // only from the proxy's own address; X-Forwarded-For as before, from anyone, unless TRUSTED_PROXIES is set.
  const clientAddress = (req) => {
    const peer = req.socket?.remoteAddress ?? null;
    if (!config.trustProxy && !warned && req.headers["x-forwarded-for"]) {
      warned = true;
      log("panel", { level: "warn", decision: "note", reason: "x_forwarded_for_without_TRUST_PROXY: every visitor counts as one, set TRUST_PROXY=true behind your proxy" });
    }
    if (config.trustProxy) {
      if (config.clientIpHeader && fromProxy(peer)) {
        const ip = anIp(String(req.headers[config.clientIpHeader] ?? "").split(",")[0]);
        if (ip) return { ip, source: "header", header: config.clientIpHeader };
      }
      if (!config.trustedProxies?.length || fromProxy(peer)) {
        const list = String(req.headers["x-forwarded-for"] ?? "").split(",").map((v) => v.trim()).filter(Boolean);
        const hops = Math.max(1, Number(config.proxyHops) || 1);
        const ip = list.length ? anIp(list[Math.max(0, list.length - hops)]) : null;
        if (ip) return { ip, source: "forwarded", hop: hops };
      }
    }
    return { ip: String(peer ?? "unknown").slice(0, 64), source: "connection" };
  };
  // The address, as the history, the sessions and the sign-in limits use it.
  const visitor = (req) => clientAddress(req).ip.slice(0, 64);

  // ---------- failed sign-ins ----------
  const attempt = (key) => {
    const a = store.attempt(key);
    if (!a) return { key, failures: 0, first_at: now(), locked_until: null, lock_count: 0 };
    // Failures older than the window are forgotten. How many times it was locked is not.
    if (a.first_at < now() - WINDOW_MS && !(a.locked_until > now())) return { ...a, failures: 0, first_at: now(), locked_until: null };
    return a;
  };
  // What counts a failure: the visitor's address (a whole /64 for IPv6, so one network cannot make endless
  // counters); at the password step also the username's counter, at the second step that user's own counter. `who`
  // is { name } or { userId }.
  // At the password step a visitor's failures are counted per name too ("ipname:"): signing in as oneself never
  // forgives them, and guessing one name from a shared address locks that name there at the fifth try while the
  // others at that address go on.
  const keysFor = (req, step, who = {}) => {
    const address = addressKey(visitor(req));
    const keys = [`ip:${address}`];
    if (step === "second" && who.userId != null) keys.push(`second:${who.userId}`);
    if (step === "password") keys.push(`ipname:${address}:${bucket(who.name ?? "")}`);
    if (step === "password" && who.name) keys.push(userKey(who.name));
    return keys;
  };
  // An address this user signed in from lately: the name's lock does not hold it back (its failures still count).
  const knownAddress = (req, name) => {
    const user = store.userByName(cleanUsername(name));
    return Boolean(user) && store.knownAddress(user.id, visitor(req), now() - KNOWN_ADDRESS_MS);
  };
  const lockedUntil = (req, step, who) => {
    const keys = keysFor(req, step, who).filter((k) => !(k.startsWith("user:") && knownAddress(req, who.name)));
    return Math.max(...keys.map((k) => attempt(k).locked_until ?? 0));
  };
  function fail(req, step = "password", who = {}) {
    for (const key of keysFor(req, step, who)) {
      const a = attempt(key);
      if (a.locked_until > now()) continue; // already locked: nothing more to count or to write down
      a.failures++;
      const byName = key.startsWith("user:");
      const limit = byName ? USER_MAX_FAILS : key.startsWith("ip:") ? ADDRESS_MAX_FAILS : MAX_FAILS;
      if (a.failures >= limit) {
        const second = key.startsWith("second:");
        // A name: always 15 minutes. A visitor: 15 minutes, then an hour. A user's codes: 15 minutes, an hour, a day.
        let lock = LOCK_REPEAT_MS;
        if (byName) lock = USER_LOCK_MS;
        else if (a.lock_count === 0) lock = LOCK_FIRST_MS;
        else if (second && a.lock_count >= 2) lock = LOCK_LONG_MS;
        a.locked_until = now() + lock;
        a.lock_count++;
        a.failures = 0;
        a.first_at = now();
        // The history names the user only when it exists: a typed name that matches nobody is not written down.
        const known = who.userId != null ? store.user(who.userId) : who.name ? store.userByName(who.name) : null;
        const kind = second ? "auth.locked_second" : byName ? "auth.locked_user" : "auth.locked";
        store.addEvent(kind, known && kind !== "auth.locked" ? { name: known.username } : {}, visitor(req), now());
        log("panel", { level: "warn", decision: "lock", reason: second ? "too_many_wrong_codes" : byName ? "too_many_failures_for_a_name" : "too_many_failures" });
      }
      store.saveAttempt(a);
    }
  }
  // One password check at a time per visitor: the failures are counted one by one, never in a burst.
  const checking = new Set();
  const hashCheck = async (req, password, stored) => {
    const who = visitor(req);
    if (checking.has(who)) throw new Busy("one sign-in at a time");
    checking.add(who);
    try {
      return await oneAtATime(() => verifyPassword(String(password).slice(0, 1024), stored));
    } finally {
      checking.delete(who);
    }
  };

  // ---------- sessions ----------
  function start(req, stage, userId, { remember = false } = {}) {
    const id = randomBytes(32).toString("base64url");
    store.insertSession({ idHash: sha(id), stage, userId, remember, csrf: randomBytes(24).toString("base64url"), now: now(), ip: visitor(req), userAgent: String(req.headers["user-agent"] ?? "").slice(0, 200) });
    // Only a full session's cookie outlives the browser: the steps before it last minutes.
    return cookie(req, id, false, remember && stage === "full" ? REMEMBER_MS : null);
  }
  // The session and its user, read from the database on every request. A session whose user is gone or disabled
  // ends here.
  function current(req, { touch = true } = {}) {
    const id = readCookie(req);
    if (!id) return null;
    const s = store.session(sha(id));
    if (!s) return null;
    const idle = s.stage === "full" ? idleMs() : s.stage === "enroll" ? ENROLL_MS : PENDING_MS;
    const user = s.user_id == null ? null : store.user(s.user_id);
    if (!user || user.disabled || s.last_seen < now() - idle || s.created_at < now() - lifetime(s)) {
      store.deleteSession(s.id_hash);
      return null;
    }
    // A step that is not finished counts from the password, however many pages are opened.
    if (s.stage === "full" && touch) store.touchSession(s.id_hash, now());
    return { idHash: s.id_hash, stage: s.stage, csrf: s.csrf, createdAt: s.created_at, lastSeen: s.last_seen, ip: s.ip, userAgent: s.user_agent, remember: Boolean(s.remember), userId: user.id, user };
  }

  const secretOf = (userId) => {
    const u = store.user(userId);
    return u?.totp_secret ? box.tryOpen(u.totp_secret) : null;
  };
  const codeHashes = (userId, code) => [box.mac("recovery-code", `${userId}:${cleanRecovery(code)}`), box.mac("recovery-code", cleanRecovery(code))];

  return {
    enabled: () => store.userCount() > 0,
    visitor,
    clientAddress,
    isHttps,
    // True once a request came with X-Forwarded-For while TRUST_PROXY is off, since the start.
    proxyWarning: () => warned,
    userKey,

    session: current,
    // Whether a session may still read the panel, as current() would judge it now, without counting as using it: for a
    // live stream, which must end when its session does.
    alive(idHash) {
      const s = store.session(idHash);
      if (!s || s.stage !== "full" || s.user_id == null) return false;
      const user = store.user(s.user_id);
      return Boolean(user && !user.disabled && s.last_seen >= now() - idleMs() && s.created_at >= now() - lifetime(s));
    },
    // A new session at every step: the id a browser had before signing in is never the one it has after.
    // `remember`: "Recordar este navegador" was ticked at sign-in; it goes along from step to step.
    begin(req, stage, userId, { remember = false } = {}) {
      const old = readCookie(req);
      if (old) store.deleteSession(sha(old));
      return start(req, stage, userId, { remember });
    },
    idleMs,
    // Signing out: the session, and the browser notifications it turned on (the browser forgets its subscription too,
    // with Clear-Site-Data).
    end(req, session) {
      if (session)
        store.tx(() => {
          store.deleteSession(session.idHash);
          store.revokePush(session.userId, { only: session.idHash });
        });
      return cookie(req, "", true);
    },
    // A user's signed-in sessions. `key` is the short name a page shows, never the cookie.
    sessions: (userId) => store.sessions(userId).map((s) => ({ key: s.id_hash.slice(0, 16), idHash: s.id_hash, createdAt: s.created_at, lastSeen: s.last_seen, ip: s.ip, userAgent: s.user_agent, rememberedUntil: s.remember ? s.created_at + REMEMBER_MS : null })),
    // One session ends with the browser notifications it turned on.
    endByKey(userId, key) {
      const hit = store.sessions(userId).find((s) => s.id_hash.slice(0, 16) === key);
      return hit ? store.tx(() => (store.revokePush(userId, { only: hit.id_hash }), store.deleteSession(hit.id_hash))) : false;
    },
    // The other sessions of the same user, and every browser notification but this session's: whoever had one of them
    // (a stolen session) must not keep reading the messages' first lines. Used by a password change too.
    endOthers: (session) => store.tx(() => (store.revokePush(session.userId, { keep: session.idHash }), store.deleteUserSessions(session.userId, session.idHash))),
    endUser: (userId) => store.deleteUserSessions(userId),
    cleanUp() {
      store.deleteSessionsBefore(now() - idleMs(), now() - ABSOLUTE_MS, now() - REMEMBER_MS);
      store.pruneAttempts(now() - 24 * 60 * MIN);
      store.pruneEvents(now());
      store.pruneKnownAddresses(now() - KNOWN_ADDRESS_MS);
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
    blockedFor(req, step = "password", who = {}) {
      const until = lockedUntil(req, step, who);
      return until > now() ? Math.max(1, Math.ceil((until - now()) / MIN)) : 0;
    },
    fail,
    // Passing both steps forgets this user's wrong codes, and remembers the address for the name's lock. It does not
    // forget the address's failures, nor the name's: those may be somebody else's guesses at other names from the
    // same address, and signing in as oneself must not wipe them. They fade with the 15-minute window.
    succeed(req, user) {
      const a = store.attempt(`second:${user.id}`);
      if (a) store.saveAttempt({ ...a, failures: 0, locked_until: null });
      store.rememberAddress(user.id, visitor(req), now());
    },

    // The user, when the name exists, is not disabled and the password is right; else null. An unknown name is
    // checked against a dummy hash, so every answer takes as long and says the same.
    async checkLogin(req, name, password) {
      const user = USERNAME.test(cleanUsername(name)) ? store.userByName(cleanUsername(name)) : null;
      const ok = await hashCheck(req, password, user?.password ?? DUMMY);
      // A first password somebody else chose stops working after FIRST_PASSWORD_MS: an administrator sets another.
      const expired = Boolean(user?.must_change) && user.must_change_until != null && user.must_change_until < now();
      return ok && user && !user.disabled && !expired ? user : null;
    },
    // The signed-in user's own password again, before something sensitive. Never true for a user that is gone.
    async checkPassword(req, user, password) {
      const row = user ? store.user(user.id) : null;
      const ok = await hashCheck(req, password, row?.password ?? DUMMY);
      return Boolean(row) && ok;
    },
    // A new hash, one at a time with the checks: an administrator setting someone's password.
    hash: (password) => oneAtATime(() => hashPassword(password)),
    async setPassword(userId, password, { mustChange = false } = {}) {
      store.updateUser(userId, { password: await oneAtATime(() => hashPassword(password)), must_change: mustChange ? 1 : 0, must_change_until: mustChange ? now() + FIRST_PASSWORD_MS : null }, now());
    },

    // Each user's own authenticator app and recovery codes.
    totp: {
      enabled: (userId) => Boolean(secretOf(userId)),
      // The secret of an enrolment that is not confirmed yet. The one in use stays until the new one proves itself.
      pending(userId) {
        const u = store.user(userId);
        let s = u?.totp_pending ? box.tryOpen(u.totp_pending) : null;
        if (!s) {
          s = totp.newSecret();
          store.updateUser(userId, { totp_pending: box.seal(s) }, now());
        }
        let host = "panel";
        try {
          host = new URL(config.publicUrl).host;
        } catch {
          // no public address yet
        }
        return { secret: s, uri: totp.uri(s, `${u.username}@${host}`) };
      },
      // A setup that starts gets a secret nobody has seen before.
      forgetPending: (userId) => store.updateUser(userId, { totp_pending: null }, now()),
      // The recovery codes, shown once, when the code proves the app has the new secret. Else null.
      confirm(userId, code) {
        const u = store.user(userId);
        const s = u?.totp_pending ? box.tryOpen(u.totp_pending) : null;
        const step = s ? totp.verify(s, code, 0, now()) : null;
        if (step === null) return null;
        store.updateUser(userId, { totp_secret: box.seal(s), totp_last_step: step, totp_pending: null }, now());
        return this.newRecoveryCodes(userId);
      },
      check(userId, code) {
        const s = secretOf(userId);
        const step = s ? totp.verify(s, code, Number(store.user(userId)?.totp_last_step ?? 0), now()) : null;
        if (step === null) return false;
        store.updateUser(userId, { totp_last_step: step }, now());
        return true;
      },
      newRecoveryCodes(userId) {
        const codes = Array.from({ length: RECOVERY_CODES }, newRecoveryCode);
        store.replaceRecoveryCodes(userId, codes.map((c) => codeHashes(userId, c)[0]));
        return codes;
      },
      // Kept as a keyed hash with the user's id: a copy of the database without the key cannot be searched for the
      // codes, and one user's code is no use to another. Codes from before users were kept without the id.
      useRecoveryCode: (userId, code) => cleanRecovery(code).length === 10 && store.useRecoveryCode(userId, codeHashes(userId, code), now()),
      recoveryLeft: (userId) => store.recoveryCodesLeft(userId),
      // Back to the password alone. The sessions stay: whoever asks for this has just proved both steps.
      disable(userId) {
        store.tx(() => {
          store.updateUser(userId, { totp_secret: null, totp_pending: null, totp_last_step: 0 }, now());
          store.replaceRecoveryCodes(userId, []);
        });
      },
      // By an administrator or from the command line, when the phone and the codes are gone. The user's sessions end.
      reset(userId) {
        store.tx(() => {
          store.updateUser(userId, { totp_secret: null, totp_pending: null, totp_last_step: 0 }, now());
          store.replaceRecoveryCodes(userId, []);
          store.deleteUserSessions(userId);
          store.revokePush(userId);
        });
      },
    },
  };
}

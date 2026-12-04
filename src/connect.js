import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { personalAccount } from "./causes.js";

const STATE_TTL_MS = 15 * 60_000;

export const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

// The login link is made on the server and carries a signed, short-lived state that names the Meta app it is for,
// so nobody else can start a login that this service would accept. "<expiry>.<app row>.<random>.<hmac>"
const stateSig = (key, exp, app, nonce) => createHmac("sha256", key).update(`login-state:${exp}:${app}:${nonce}`).digest("hex");
export const makeState = (key, app, now = Date.now()) => {
  const exp = String(now + STATE_TTL_MS);
  const nonce = randomBytes(9).toString("base64url");
  return `${exp}.${app}.${nonce}.${stateSig(key, exp, app, nonce)}`;
};
// The app row the state was made for, or null.
export const validState = (key, state, now = Date.now()) => {
  const [exp, app, nonce, sig] = String(state ?? "").split(".");
  if (!exp || !app || !nonce || !sig || !(Number(exp) > now) || !/^\d+$/.test(app)) return null;
  return safeEqual(sig, stateSig(key, exp, app, nonce)) ? Number(app) : null;
};

// Connecting an Instagram account: the login link, and what to do with the code Meta sends back. The code reaches
// us either on /auth/callback or pasted into the panel, when the owner's browser cannot reach this server.
export function createConnector({ config, store, meta, accounts, apps, box, log, now = Date.now, subscribe = async (a) => (await meta.subscribeAccount(a.token, a.id), true) }) {
  const key = box.derive("login-state");
  const redirectUri = () => `${config.publicUrl}/auth/callback`;
  // What an app still needs before it can give a login link.
  const missing = (app) => [["PUBLIC_URL", config.publicUrl], ["App ID", app?.app_id], ["Login configuration ID", app?.login_config_id]].filter(([, v]) => !v).map(([k]) => k);

  return {
    get redirectUri() {
      return redirectUri();
    },
    missing,
    // A state for that app, as the login link carries it.
    newState: (app = apps.first(), at = now()) => makeState(key, app.id, at),
    loginUrl: (app) => (!app || missing(app).length ? null : meta.loginUrl({ appId: app.app_id, configId: app.login_config_id, redirectUri: redirectUri(), state: makeState(key, app.id, now()) })),

    // { ok: true, accounts, unsubscribed } or { ok: false, status, reason, detail? }
    async complete({ state, code, error = null }) {
      // The states used in the last minutes. A state is good for 15, so the list never needs to be long.
      const used = JSON.parse(store.getSetting("login_states") ?? "[]").filter((s) => Number(String(s).split(".")[0]) > now());
      const app = apps.get(validState(key, state, now()) ?? 0);
      if (!app || used.includes(state)) {
        log("login", { level: "warn", decision: "reject", reason: "bad_state" });
        return { ok: false, status: 403, reason: "bad_state" };
      }
      // Only a login this service started may say why it was refused.
      if (error) {
        const detail = String(error).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
        // A personal account: the steps to switch it, instead of Meta's words.
        const reason = personalAccount(detail) ? "personal_account" : "denied";
        log("login", { level: "warn", decision: "reject", reason, error: detail });
        return { ok: false, status: 400, reason, detail };
      }
      if (!code) return { ok: false, status: 400, reason: "missing_code" };
      store.setSetting("login_states", JSON.stringify([...used, state].slice(-200))); // a state works once
      try {
        const { token, expiresIn } = await meta.exchangeCode({ appId: app.app_id, appSecret: app.app_secret, redirectUri: redirectUri(), code });
        const expiresAt = expiresIn ? now() + expiresIn * 1000 : null;
        log.addSecret(token);
        const shared = await meta.assignedAccounts(token);
        if (!shared.length) {
          log("login", { level: "error", decision: "reject", reason: "no_account_shared" });
          return { ok: false, status: 400, reason: "no_account_shared" };
        }
        const connected = [];
        const unsubscribed = [];
        const partial = [];
        for (const a of shared) {
          const id = String(a.id);
          accounts.save({ id, username: a.username ?? null, token, appId: app.id, expiresAt });
          // Comments and messages; an app without the message fields ticked keeps at least the comments.
          if (!(await subscribe(accounts.get(id)))) {
            const fields = store.account(id)?.subscribed_fields;
            (fields ? partial : unsubscribed).push(a.username ?? id);
            log("login", { level: "error", decision: "subscribe_failed", account_id: id, fields: fields ?? null });
          }
          connected.push({ id, username: a.username ?? null });
          store.addEvent("accounts.connected", { name: a.username ? `@${a.username}` : id, app: app.name }, null, now());
          log("login", { decision: "connected", account_id: id, username: a.username ?? null, app: app.name });
        }
        return { ok: true, accounts: connected, unsubscribed, partial };
      } catch (e) {
        const personal = personalAccount(e.message ?? e, e.subcode ?? null);
        log("login", { level: "error", decision: "fail", ...(personal ? { reason: "personal_account" } : {}), error: String(e.message ?? e) });
        return personal ? { ok: false, status: 400, reason: "personal_account" } : { ok: false, status: 502, reason: "meta_error" };
      }
    },

    // The address the owner copied from the browser after Meta's login.
    fromPastedUrl(text) {
      let url;
      try {
        url = new URL(String(text ?? "").trim());
      } catch {
        return null;
      }
      const p = url.searchParams;
      if (!p.get("state") || !(p.get("code") || p.get("error"))) return null;
      return { state: p.get("state"), code: p.get("code"), error: p.get("error") ? p.get("error_description") || p.get("error") : null };
    },
  };
}

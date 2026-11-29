import { createHmac, timingSafeEqual } from "node:crypto";

const STATE_TTL_MS = 15 * 60_000;

export const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

// The login link is made on the server and carries a signed, short-lived state, so nobody else can start a login
// that this service would accept.
export const makeState = (secret, now = Date.now()) => {
  const exp = String(now + STATE_TTL_MS);
  return `${exp}.${createHmac("sha256", secret).update(`login-state:${exp}`).digest("hex")}`;
};
export const validState = (secret, state, now = Date.now()) => {
  const [exp, sig] = String(state ?? "").split(".");
  if (!exp || !sig || !(Number(exp) > now)) return false;
  return safeEqual(sig, createHmac("sha256", secret).update(`login-state:${exp}`).digest("hex"));
};

// Connecting an Instagram account: the login link, and what to do with the code Meta sends back. The code reaches
// us either on /auth/callback or pasted into the panel, when the owner's browser cannot reach this server.
export function createConnector({ config, store, meta, accounts, log, now = Date.now }) {
  const redirectUri = `${config.publicUrl}/auth/callback`;
  const missing = () => [["META_APP_ID", config.appId], ["META_LOGIN_CONFIG_ID", config.loginConfigId], ["PUBLIC_URL", config.publicUrl]].filter(([, v]) => !v).map(([k]) => k);

  return {
    redirectUri,
    missing,
    loginUrl: () => (missing().length ? null : meta.loginUrl({ appId: config.appId, configId: config.loginConfigId, redirectUri, state: makeState(config.appSecret, now()) })),

    // { ok: true, accounts, unsubscribed } or { ok: false, status, reason, detail? }
    async complete({ state, code, error = null }) {
      if (error) {
        log("login", { level: "warn", decision: "reject", reason: "denied", error });
        return { ok: false, status: 400, reason: "denied", detail: error };
      }
      if (!validState(config.appSecret, state, now()) || store.getSetting("login_state") === state) {
        log("login", { level: "warn", decision: "reject", reason: "bad_state" });
        return { ok: false, status: 403, reason: "bad_state" };
      }
      if (!code || !config.appId) return { ok: false, status: 400, reason: "missing_code" };
      store.setSetting("login_state", state); // a state works once
      try {
        const token = await meta.exchangeCode({ appId: config.appId, appSecret: config.appSecret, redirectUri, code });
        log.addSecret(token);
        const shared = await meta.assignedAccounts(token);
        if (!shared.length) {
          log("login", { level: "error", decision: "reject", reason: "no_account_shared" });
          return { ok: false, status: 400, reason: "no_account_shared" };
        }
        const connected = [];
        const unsubscribed = [];
        for (const a of shared) {
          const id = String(a.id);
          accounts.save({ id, username: a.username ?? null, token });
          try {
            await meta.subscribeAccount(token, id);
          } catch (e) {
            unsubscribed.push(a.username ?? id);
            log("login", { level: "error", decision: "subscribe_failed", account_id: id, error: String(e.message ?? e) });
          }
          connected.push({ id, username: a.username ?? null });
          log("login", { decision: "connected", account_id: id, username: a.username ?? null });
        }
        return { ok: true, accounts: connected, unsubscribed };
      } catch (e) {
        log("login", { level: "error", decision: "fail", error: String(e.message ?? e) });
        return { ok: false, status: 502, reason: "meta_error" };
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

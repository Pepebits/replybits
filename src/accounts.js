import { createHash } from "node:crypto";
import { isUnifiedToken } from "./meta.js";

const DAY = 24 * 60 * 60 * 1000;
export const REFRESH_AFTER_MS = 7 * DAY; // an Instagram login token lasts 60 days
export const IG_TOKEN_MS = 60 * DAY;
// An account carried over from a single-account install that never stored its id. It takes the id of the first
// signed webhook that arrives.
export const PENDING_ID = "pending";

const hash = (s) => createHash("sha256").update(s).digest("hex");

// The connected Instagram accounts and their tokens, in SQLite.
export function createAccounts({ store, meta, config, log, now = Date.now }) {
  // Once: what a single-account install kept in `settings` (and in .env) becomes the first account.
  if (!store.getSetting("accounts_migrated")) {
    const token = store.getSetting("token");
    const id = config.accountId || store.getSetting("account_id") || (token ? PENDING_ID : "");
    if (id && !store.accounts().length) {
      store.saveAccount({ id, token }, Number(store.getSetting("token_at")) || now());
      const comments = store.adoptComments(id);
      log("account_migrated", { account_id: id, token: token ? "present" : "missing", comments });
    }
    store.setSetting("accounts_migrated", now());
  }
  // The copy the single-account install kept in `settings` was not sealed. The account has it now.
  if (store.getSetting("token") !== null && store.accounts().some((a) => a.token)) {
    store.deleteSetting("token");
    store.compact();
  }
  // A new value in IG_ACCESS_TOKEN (different from the one seen last time) replaces the stored token.
  if (config.accessToken && store.getSetting("token_seed") !== hash(config.accessToken)) {
    const all = store.accounts();
    const id = config.accountId || (all.length === 1 ? all[0].id : PENDING_ID);
    store.saveAccount({ id, token: config.accessToken }, now());
    store.setSetting("token_seed", hash(config.accessToken));
    log("token_loaded", { source: "env", account_id: id, kind: isUnifiedToken(config.accessToken) ? "unified" : "instagram" });
  }

  const known = (a) => {
    if (a?.token) log.addSecret(a.token);
    return a;
  };
  const list = () => store.accounts().map(known);

  let onRefresh = () => {};
  const accounts = {
    setRefreshListener: (fn) => (onRefresh = fn),
    list,
    get: (id) => known(store.account(id)),
    // The account a webhook entry belongs to, or null when nobody connected it here.
    resolve(entryId) {
      if (!entryId) return null;
      const hit = accounts.get(entryId);
      if (hit) return hit;
      if (!/^\d+$/.test(entryId) || !store.account(PENDING_ID)) return null;
      store.renameAccount(PENDING_ID, entryId);
      log("account_identified", { account_id: entryId });
      return accounts.get(entryId);
    },
    // `expiresAt`: when the token stops working, when known.
    save({ id, username = null, token = null, appId = null, expiresAt = null }) {
      if (token) log.addSecret(token);
      // The same account, now with its real id.
      if (store.account(PENDING_ID) && !store.account(id) && store.accounts().length === 1) store.renameAccount(PENDING_ID, id);
      store.saveAccount({ id, username, token, appId, expiresAt }, now());
      return accounts.get(id);
    },
    remove: (id) => store.deleteAccount(id),
    setTokenOk: (id, ok) => store.setTokenOk(id, ok),
    // "ok" | "invalid" | "missing"
    tokenState: (a) => (!a?.token ? "missing" : a.token_ok ? "ok" : "invalid"),

    // Unified login tokens have no refresh. Instagram login tokens are renewed once they are a week old, in a dry run
    // too: a renewal sends nothing to anybody, and a token left alone for 60 days stops working. Each renewal stores
    // when the new token ends, and tells `onRefresh` (the alerts) what came of it.
    async refreshIfDue() {
      let any = false;
      for (const a of list()) {
        if (!a.token || isUnifiedToken(a.token)) continue;
        const age = now() - Number(a.token_at ?? 0);
        if (age < REFRESH_AFTER_MS) continue;
        try {
          const fresh = await meta.refreshToken(a.token);
          accounts.save({ id: a.id, token: fresh.token, expiresAt: now() + (fresh.expiresIn ? fresh.expiresIn * 1000 : IG_TOKEN_MS) });
          log("token_refreshed", { account_id: a.id, age_days: Math.floor(age / DAY) });
          onRefresh(a.id, null);
          any = true;
        } catch (e) {
          log("token_refresh_failed", { level: "error", account_id: a.id, error: String(e.message ?? e) });
          onRefresh(a.id, e);
        }
      }
      return any;
    },

    // Asks Instagram for the username of the accounts that have a token and no name yet.
    async fillUsernames() {
      if (config.dryRun) return;
      for (const a of list()) {
        if (!a.token || a.username || a.id === PENDING_ID) continue;
        try {
          const info = await meta.accountInfo(a.token, a.id);
          if (info.username) store.saveAccount({ id: a.id, username: info.username }, now());
        } catch (e) {
          log("account_info_failed", { level: "warn", account_id: a.id, error: String(e.message ?? e) });
        }
      }
    },
  };

  // What the single-account code and its tests asked for: the first account's token and id.
  const tokens = {
    get: () => list()[0]?.token ?? null,
    accountId: () => list()[0]?.id ?? "",
    set: (token, accountId) => accounts.save({ id: accountId || list()[0]?.id || PENDING_ID, token }),
    refreshIfDue: accounts.refreshIfDue,
  };
  return { accounts, tokens };
}

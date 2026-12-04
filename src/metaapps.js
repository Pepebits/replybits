import { createHash } from "node:crypto";
import { safeEqual } from "./connect.js";
import { verifySignature } from "./signature.js";

const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
export const DEFAULT_NAME = "default";

// The Meta apps this install answers for. Each one has its own App ID, secret, verify token and login
// configuration, and every Instagram account remembers the app it was connected through. They all share the same
// webhook address: the signature of a delivery tells which app sent it.
export function createMetaApps({ store, config, log, now = Date.now }) {
  const known = (a) => {
    if (a) {
      log.addSecret(a.app_secret);
      log.addSecret(a.verify_token);
    }
    return a;
  };
  const list = () => store.metaApps().map(known);

  // META_* in the environment: the first app, and again whenever those variables change.
  if (config.appSecret && config.verifyToken) {
    const seen = sha([config.appId, config.appSecret, config.loginConfigId, config.verifyToken].join("\n"));
    if (store.getSetting("env_seen:META_APP") !== seen) {
      const all = store.metaApps();
      const mine = all.find((a) => a.name === DEFAULT_NAME) ?? all.find((a) => config.appId && a.app_id === config.appId);
      const values = { name: mine?.name ?? DEFAULT_NAME, appId: config.appId, appSecret: config.appSecret, loginConfigId: config.loginConfigId, verifyToken: config.verifyToken };
      if (mine) {
        store.updateMetaApp(mine.id, values, now());
        store.addEvent("apps.from_env", { name: mine.name }, null, now());
      } else store.insertMetaApp(values, now());
      store.setSetting("env_seen:META_APP", seen);
      log("meta_app", { decision: mine ? "updated_from_env" : "created_from_env", name: values.name });
    }
  }

  const clean = (v) => String(v ?? "").trim();
  // Form values -> a row, or the errors by field. Empty secrets keep the ones `current` has.
  function read(input, current = null) {
    const a = {
      name: clean(input.name),
      appId: clean(input.appId),
      appSecret: clean(input.appSecret) || current?.app_secret || "",
      loginConfigId: clean(input.loginConfigId),
      verifyToken: clean(input.verifyToken) || current?.verify_token || "",
    };
    const errors = {};
    if (!a.name || a.name.length > 60) errors.name = "name";
    else if (store.metaApps().some((x) => x.name.toLowerCase() === a.name.toLowerCase() && x.id !== current?.id)) errors.name = "taken";
    if (!/^\d{5,25}$/.test(a.appId)) errors.appId = "digits";
    if (a.loginConfigId && !/^\d{5,25}$/.test(a.loginConfigId)) errors.loginConfigId = "digits";
    if (a.appSecret.length < 16 || /\s/.test(a.appSecret)) errors.appSecret = "short";
    if (a.verifyToken.length < 16 || /\s/.test(a.verifyToken)) errors.verifyToken = "short";
    return { app: a, errors };
  }

  return {
    list,
    get: (id) => known(store.metaApp(id)),
    first: () => list()[0] ?? null,
    read,
    add(input, ip = null) {
      const { app, errors } = read(input);
      if (Object.keys(errors).length) return { errors };
      const id = store.insertMetaApp(app, now());
      store.addEvent("apps.added", { name: app.name }, ip, now());
      log("meta_app", { decision: "added", name: app.name });
      return { errors, id };
    },
    update(id, input, ip = null) {
      const current = store.metaApp(id);
      if (!current) return { errors: { name: "missing" } };
      const { app, errors } = read(input, current);
      if (Object.keys(errors).length) return { errors };
      store.updateMetaApp(id, app, now());
      store.addEvent("apps.changed", { name: app.name }, ip, now());
      log("meta_app", { decision: "changed", name: app.name });
      return { errors, id: Number(id) };
    },
    // An app with accounts stays: removing it would leave them with nobody to check their webhooks.
    remove(id, ip = null) {
      const current = store.metaApp(id);
      if (!current) return { ok: false, reason: "missing" };
      if (store.accountsOfApp(id) > 0) return { ok: false, reason: "in_use" };
      store.deleteMetaApp(id);
      store.addEvent("apps.removed", { name: current.name }, ip, now());
      log("meta_app", { decision: "removed", name: current.name });
      return { ok: true };
    },
    accountsOf: (id) => store.accountsOfApp(id),
    // With one app only, the accounts that name no app are its accounts.
    adoptAccounts() {
      const all = store.metaApps();
      return all.length === 1 ? store.adoptAccounts(all[0].id) : 0;
    },
    // The app whose secret signed this webhook body, or null.
    forSignature: (raw, header) => list().find((a) => verifySignature(a.app_secret, raw, header)) ?? null,
    // Meta's check when a webhook is saved: any app's verify token is good.
    knowsVerifyToken(token) {
      return this.verifyTokenOwner(token) !== null;
    },
    // The app whose verify token it is, or null.
    verifyTokenOwner(token) {
      let hit = null;
      for (const a of list()) if (safeEqual(token ?? "", a.verify_token)) hit ??= a; // every app is compared, whatever the result
      return hit;
    },
  };
}

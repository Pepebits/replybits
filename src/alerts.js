import { causeOf } from "./causes.js";
import { PENDING_ID } from "./accounts.js";
import { fill, strings } from "./panel/strings/index.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// What can go wrong that the owner must hear about, and who sees it in the panel: "all" (editors too, it stops their
// work: nothing goes out, or nothing comes in) or "admin" (only an administrator can fix it). `account`: one alert per
// account. `href`: the page where it is fixed. The order is the order the panel lists them in.
export const ALERT_KINDS = {
  token_invalid: { audience: "all", account: true, href: "/accounts" },
  messaging_disabled: { audience: "all", account: true, href: "/accounts" },
  personal_account: { audience: "all", account: true, href: "/accounts#professional" },
  blocked: { audience: "all", account: true, href: "/log" },
  not_subscribed: { audience: "all", account: true, href: "/accounts" },
  fields_missing: { audience: "all", account: true, href: "/settings/apps" },
  queue_stuck: { audience: "all", account: false, href: "/log" },
  webhook_silent: { audience: "all", account: false, href: "/settings/apps" },
  token_refresh_failed: { audience: "admin", account: true, href: "/accounts" },
  app_sync_failing: { audience: "admin", account: true, href: "/accounts" },
  token_expiring: { audience: "admin", account: true, href: "/accounts" },
  notify_failing: { audience: "admin", account: false, href: "/settings/notifications" },
  push_failing: { audience: "admin", account: false, href: "/account#notifications" },
};
const ORDER = Object.keys(ALERT_KINDS);
// The same condition is delivered at most once in this long, however often it comes and goes.
export const DELIVER_EVERY_MS = DAY;
// An Instagram login token: renewed after a week, it lasts 60 days. The alert comes this long before it ends.
export const EXPIRY_WARNING_MS = 7 * DAY;
// A Meta block or messaging turned off that nothing has confirmed again for this long is taken as over.
const EVENT_ALERT_MS = DAY;
// Browser notifications that fail this many times in a row.
const PUSH_FAILURES = 3;
// An outgoing notification still failing at its third try.
const NOTIFY_ATTEMPTS = 3;

// The webhook field each of these triggers needs, besides comments.
const TRIGGER_FIELD = { live_comment: "live_comments", mention: "mentions" };

const keyOf = (kind, account) => (ALERT_KINDS[kind]?.account ? `${kind}:${account ?? ""}` : kind);
const short = (s) => (s == null ? null : String(s).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300));

// The owner's alerts. Conditions are checked on a schedule (check(), every minute) and on events (a refusal from Meta,
// a failed refresh, a notification that did not go out). Each one is a row: raised once, kept up to date while it
// lasts, resolved by itself when the condition clears. Shown in the panel (a banner on every page and the list in
// Resumen) and delivered through the outgoing notifications (Telegram, the webhook) and browser notifications to the
// administrators: once when it starts and once when it ends, and never more than once a day for the same condition.
// `minutes` and `hours`: how long the queue may wait and the webhook be silent before it counts.
// `push` may be a function that gives it (it is made after the alerts).
export function createAlerts({ store, config, log, now = Date.now, accounts, getRules = () => [], notifier = null, push: pushOf = null, processor = null }) {
  let pushFailures = 0;
  const pusher = () => (typeof pushOf === "function" ? pushOf() : pushOf);
  const queueMinutes = () => (Number(config.alertQueueMinutes) > 0 ? Number(config.alertQueueMinutes) : 15);
  const webhookHours = () => (Number(config.alertWebhookHours) > 0 ? Number(config.alertWebhookHours) : 48);

  const nameOf = (accountId) => {
    if (!accountId) return "";
    const a = accounts.get(accountId);
    return a?.username ? `@${a.username}` : String(accountId);
  };
  // The words of an alert, in a language: { title, fix }.
  function words(row, lang = config.language) {
    const w = strings(lang).alerts;
    const k = w.kinds[row.kind] ?? { title: row.kind, fix: "" };
    // The sync's cause is a word, explained in the alert's language.
    const detail = row.kind === "app_sync_failing" && Object.hasOwn(w.syncCauses ?? {}, row.detail ?? "") ? w.syncCauses[row.detail] : (row.detail ?? "");
    const vars = { account: nameOf(row.account_id), detail, minutes: String(queueMinutes()), hours: String(webhookHours()), when: row.detail ?? "" };
    return { title: fill(k.title, vars), fix: fill(k.fix, vars) };
  }

  function deliver(row, state) {
    const w = words(row);
    const lead = strings(config.language).alerts[state === "raised" ? "raisedLead" : "resolvedLead"];
    // A notification that cannot go out is not told through itself, nor a browser notification through browsers.
    if (notifier && row.kind !== "notify_failing") {
      const a = row.account_id ? accounts.get(row.account_id) : null;
      notifier.enqueue(
        {
          event: `alert.${state}`,
          alert: { kind: row.kind, state, title: w.title, fix: w.fix, started_at: new Date(row.started_at).toISOString(), ...(state === "resolved" ? { resolved_at: new Date(row.resolved_at).toISOString() } : {}) },
          account: a ? { id: a.id, username: a.username ?? null } : null,
          text: `${lead}: ${w.title}${state === "raised" && w.fix ? `\n${w.fix}` : ""}`,
        },
        `alert:${row.key}:${state}:${state === "raised" ? row.started_at : row.resolved_at}`,
      );
      notifier.kick?.();
    }
    const push = pusher();
    if (push && row.kind !== "push_failing") push.alert({ lead, title: w.title, body: state === "raised" ? w.fix : "", tag: `alert-${row.key}`, url: "/panel#alerts" });
  }

  // Starts a condition, or keeps one going. True when it started now.
  function raise(kind, { account = null, detail = null } = {}) {
    if (!ALERT_KINDS[kind]) throw new Error(`unknown alert ${kind}`);
    const key = keyOf(kind, account);
    const row = store.alert(key);
    const at = now();
    if (row && row.resolved_at == null) {
      if (row.detail !== short(detail) || at - row.seen_at > MIN) store.saveAlert({ ...row, detail: short(detail) ?? row.detail, seen_at: at });
      return false;
    }
    const next = { key, kind, account_id: ALERT_KINDS[kind].account ? String(account ?? "") : null, detail: short(detail), started_at: at, seen_at: at, resolved_at: null, notified_at: row?.notified_at ?? null };
    const due = next.notified_at == null || at - next.notified_at >= DELIVER_EVERY_MS;
    if (due) next.notified_at = at;
    store.saveAlert(next);
    log("alert", { level: "warn", decision: "raised", kind, ...(next.account_id ? { account_id: next.account_id } : {}), delivered: due });
    if (due) deliver(next, "raised");
    return true;
  }
  // Ends a condition. True when one was going on. Its end is delivered only when its start was.
  function resolve(kind, account = null) {
    const row = store.alert(keyOf(kind, account));
    if (!row || row.resolved_at != null) return false;
    const done = { ...row, resolved_at: now() };
    store.saveAlert(done);
    log("alert", { decision: "resolved", kind, ...(row.account_id ? { account_id: row.account_id } : {}) });
    if (row.notified_at != null && row.notified_at >= row.started_at) deliver(done, "resolved");
    return true;
  }
  const set = (on, kind, opts = {}) => (on ? raise(kind, opts) : resolve(kind, opts.account ?? null));

  // The conditions read from the data, every minute.
  function check() {
    const list = accounts.list().filter((a) => a.id !== PENDING_ID);
    const ids = new Set(list.map((a) => String(a.id)));
    for (const a of list) {
      const has = Boolean(a.token);
      set(has && !a.token_ok, "token_invalid", { account: a.id });
      const ends = Number(a.token_expires_at ?? 0);
      set(has && a.token_ok && ends > 0 && ends - now() < EXPIRY_WARNING_MS, "token_expiring", { account: a.id, detail: ends ? new Date(ends).toISOString().slice(0, 10) : null });
      const fields = String(a.subscribed_fields ?? "").split(",");
      // Only once a subscription was tried (at the start, or when it was connected): never for an account the service
      // has not got to yet.
      const tried = a.subscribed_at != null || a.subscribe_error != null;
      set(has && a.token_ok && tried && !fields.includes("messages"), "not_subscribed", { account: a.id, detail: a.subscribe_error ?? null });
      // An automation for live comments or mentions that covers this account, while the account does not get that field.
      const wanted = new Set(getRules().filter((r) => r.enabled !== false && !r.archived_at && (r.accountId == null || r.accountId === a.id)).map((r) => TRIGGER_FIELD[r.trigger]).filter(Boolean));
      const lacking = [...wanted].filter((f) => !fields.includes(f));
      set(has && a.token_ok && tried && fields.includes("comments") && lacking.length > 0, "fields_missing", { account: a.id, detail: lacking.join(", ") });
    }
    for (const row of store.alerts()) {
      if (row.resolved_at != null) continue;
      // An account that is gone takes its alerts along.
      if (row.account_id && !ids.has(row.account_id)) resolve(row.kind, row.account_id);
      // A refusal nothing has repeated for a day.
      else if ((row.kind === "blocked" || row.kind === "messaging_disabled" || row.kind === "personal_account") && now() - row.seen_at > EVENT_ALERT_MS) resolve(row.kind, row.account_id);
    }
    if (processor) {
      const due = processor.oldestDue();
      set(due != null && now() - due > queueMinutes() * MIN, "queue_stuck", { detail: due != null ? new Date(due).toISOString() : null });
    }
    const on = getRules().some((r) => r.enabled !== false && !r.archived_at);
    const connected = list.filter((a) => a.token);
    const since = Math.max(Number(store.getSetting("webhook_at") ?? 0), ...connected.map((a) => Number(a.connected_at ?? 0)), 0);
    set(on && connected.length > 0 && since > 0 && now() - since > webhookHours() * HOUR, "webhook_silent", {});
    if (notifier && !notifier.targets.length) resolve("notify_failing");
  }

  // What a send to Meta came to, for an account: an answer ends a block or a refusal; some refusals start one.
  function metaResult(accountId, err) {
    if (!accountId) return;
    if (!err) {
      resolve("blocked", accountId);
      resolve("messaging_disabled", accountId);
      resolve("personal_account", accountId);
      return;
    }
    const cause = causeOf(err);
    const detail = String(err.message ?? err);
    if (cause === "blocked") raise("blocked", { account: accountId, detail });
    else if (cause === "messaging_disabled") raise("messaging_disabled", { account: accountId, detail });
    else if (cause === "personal_account") raise("personal_account", { account: accountId, detail });
    else if (cause === "token_invalid") raise("token_invalid", { account: accountId, detail });
  }
  // The same Meta, telling the alerts what came of every message sent to a person. The alerts' own bookkeeping never
  // changes what the send came to: an error there is logged and forgotten.
  const quietly = (accountId, err) => {
    try {
      metaResult(accountId, err);
    } catch (e) {
      log("alert", { level: "warn", decision: "skip", reason: "not_recorded", error: String(e.message ?? e) });
    }
  };
  const watched = (fn) =>
    async function (token, accountId, ...rest) {
      let out;
      try {
        out = await fn(token, accountId, ...rest);
      } catch (e) {
        quietly(accountId, e);
        throw e;
      }
      quietly(accountId, null);
      return out;
    };
  const watchMeta = (meta) => ({ ...meta, privateReply: watched(meta.privateReply), sendMessage: watched(meta.sendMessage) });

  return {
    raise,
    resolve,
    check,
    metaResult,
    watchMeta,
    words,
    // A token renewal, done or failed.
    refreshResult: (accountId, err = null) => (err ? raise("token_refresh_failed", { account: accountId, detail: String(err.message ?? err) }) : resolve("token_refresh_failed", accountId)),
    // An outgoing notification: delivered, or failed (`attempts` so far, `final` when it will not be tried again).
    notifyResult(ok, { attempts = 0, final = false, error = null } = {}) {
      if (ok) resolve("notify_failing");
      else if (final || attempts >= NOTIFY_ATTEMPTS) raise("notify_failing", { detail: error });
    },
    // A browser notification: delivered, or refused by its push service (not "gone", which only removes it).
    pushResult(ok, error = null) {
      if (ok) {
        pushFailures = 0;
        resolve("push_failing");
      } else if (++pushFailures >= PUSH_FAILURES) raise("push_failing", { detail: error });
    },
    // The alerts going on now, in the panel's order. `role`: an editor sees only the ones about their work.
    active({ role = "admin" } = {}) {
      return store
        .alerts()
        .filter((r) => r.resolved_at == null && ALERT_KINDS[r.kind] && (role === "admin" || ALERT_KINDS[r.kind].audience === "all"))
        .sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.started_at - b.started_at);
    },
  };
}

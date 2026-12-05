import { PENDING_ID } from "./accounts.js";
import { MetaError, classify } from "./meta.js";
import { subscriptionOf } from "./inbox.js";

// Messages the owner types in the Instagram app. Meta does not let this app subscribe to message_echoes (the field is
// not offered to apps on Instagram login or Unified login), so they never come by webhook. Every few minutes the sync
// reads the conversations Meta changed since the last run (the Conversations API) and stores what the account sent
// that is not here yet, as typed in the Instagram app, and anything the person wrote that the webhook missed. It only
// reads: it never sends, and nothing it stores sets off an automation.
// https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/conversations-api
//
// Limits, per account and run: CONVERSATIONS conversations, in pages of PAGE_SIZE; Meta's 20 most recent messages of
// each (it gives details of those only); at most MESSAGES stored. Meta allows 2 calls a second per account to this API:
// calls are spaced CALL_GAP_MS apart. A run gives up after RUN_MS. A rate limit holds the account (HOLD_MS, doubling up
// to HOLD_MAX_MS); any other failure is tried again at the next run.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const DEFAULT_MINUTES = 5;
export const PAGE_SIZE = 25;
export const CONVERSATIONS = 50;
export const PER_CONVERSATION = 20;
export const MESSAGES = 500;
export const CALL_GAP_MS = 500;
export const CALL_TIMEOUT_MS = 10_000;
export const RUN_MS = 4 * MIN;
export const HOLD_MS = 15 * MIN;
export const HOLD_MAX_MS = 4 * HOUR;
// The first run of an account looks back this far.
export const FIRST_LOOKBACK_MS = DAY;
// Conversations changed up to this long before the last one read are listed again: Meta's times and ours differ.
export const OVERLAP_MS = 2 * MIN;
// A message this recent is left for the next run: a reply sent from here may not have its Meta id written down yet.
export const SETTLE_MS = MIN;
// A message the sync finds that this service sent without keeping Meta's id: the same text this close in time.
export const ADOPT_MS = 10 * MIN;
// Failed runs in a row before the owner is told. A refused permission or token is told at once.
export const FAILURES_TO_ALERT = 3;
// Why a run failed, as the panel explains it (strings: accounts.sync.causes, alerts.syncCauses).
export const SYNC_CAUSES = ["permission", "token", "rate_limit", "timeout", "meta"];

// A failure as a cause word.
export function syncCause(err) {
  if (!(err instanceof MetaError)) return err?.name === "TimeoutError" || err?.name === "AbortError" || err?.code === "SYNC_TIMEOUT" ? "timeout" : "meta";
  if (err.code === 190) return "token";
  if ([3, 10, 200, 230].includes(err.code) || (err.code >= 200 && err.code <= 299)) return "permission";
  if (classify(err) === "hold" || err.code === 613) return "rate_limit";
  return "meta";
}

export function createAppSync({ store, accounts, meta, config, log, alerts = null, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onChange = () => {}, heldUntil = () => 0 }) {
  // Per account: until when it must not call Meta after a rate limit, and how many in a row.
  const holds = new Map();
  const running = new Map();
  const minutes = () => (Number.isInteger(config.appSyncMinutes) && config.appSyncMinutes > 0 ? config.appSyncMinutes : DEFAULT_MINUTES);
  const enabled = () => config.appSync !== false;

  // An account the sync can read: a working token, a real id, and Meta sending its messages here.
  const eligible = (a) => Boolean(a && a.id !== PENDING_ID && a.token && a.token_ok && subscriptionOf(a.subscribed_fields).messages);
  const holdOf = (id) => holds.get(String(id)) ?? { until: 0, strikes: 0 };
  const pausedUntil = (id) => Math.max(holdOf(id).until, Number(heldUntil(id)) || 0);

  // The person of a conversation and whether each message is the account's own. The account is known by its id, or
  // by its username when Meta names it with another id (assumed possible with Unified login).
  function sides(account, list) {
    const own = (m) => m.fromId === String(account.id) || Boolean(account.username && m.fromUsername && m.fromUsername.toLowerCase() === String(account.username).toLowerCase());
    let person = null;
    let username = null;
    for (const m of list) {
      if (own(m)) {
        if (!person && m.toId && m.toId !== String(account.id)) [person, username] = [m.toId, m.toUsername];
      } else if (m.fromId && m.fromId !== String(account.id)) {
        [person, username] = [m.fromId, m.fromUsername];
        break;
      }
    }
    return { person, username, own };
  }

  // One conversation's messages into the inbox. Returns { stored, adopted }.
  function store1(account, list, budget, runAt) {
    const { person, username, own } = sides(account, list);
    const out = { stored: 0, adopted: 0, person };
    if (!person) return out;
    // The inbox keeps conversations this many days: older messages would only come back after every prune.
    const oldest = runAt - Math.max(1, Number(config.conversationDays) || 30) * DAY;
    for (const m of list) {
      if (out.stored >= budget) break;
      if (m.at > runAt - SETTLE_MS || m.at < oldest) continue;
      if (store.hasMessage(account.id, m.mid)) continue;
      const at = Math.min(m.at, runAt);
      if (own(m)) {
        if (m.toId && m.toId !== person) continue;
        if (store.adoptSent(account.id, person, m.mid, m.text, at, ADOPT_MS)) {
          out.adopted++;
          continue;
        }
        const id = store.addMessage({ accountId: account.id, userId: person, username, mid: m.mid, direction: "out", kind: m.kind, text: m.text, at, source: "instagram", status: "sent", syncedAt: runAt });
        if (id === null) continue;
        out.stored++;
        // Answered by hand in the app: the person's runs started before it stop, and what they wrote up to then was seen.
        const c = store.contactByUser(account.id, person);
        if (c) {
          const stopped = store.stopRunsOf(c.id, runAt, { before: at });
          if (stopped) log("run", { account_id: account.id, decision: "stop", reason: "manual_reply", source: "app_sync", runs: stopped });
          store.readUpTo(c.id, at);
        }
      } else {
        if (m.fromId !== person) continue;
        const id = store.addMessage({ accountId: account.id, userId: person, username, mid: m.mid, direction: "in", kind: m.kind, text: m.text, at, syncedAt: runAt });
        if (id !== null) out.stored++;
      }
    }
    return out;
  }

  // One run for one account. { ok, stored, adopted, conversations, cause? }
  async function run(account, { deadline }) {
    const runAt = now();
    const since = Math.max(0, Number(account.sync_since ?? 0) ? Number(account.sync_since) - OVERLAP_MS : runAt - FIRST_LOOKBACK_MS);
    let after = null;
    let newest = 0;
    let seen = 0;
    let stored = 0;
    let adopted = 0;
    let calls = 0;
    const pause = async () => {
      if (now() > deadline) throw Object.assign(new Error("sync run took too long"), { code: "SYNC_TIMEOUT" });
      if (calls++ > 0) await sleep(CALL_GAP_MS);
    };
    paging: for (let page = 0; page < Math.ceil(CONVERSATIONS / PAGE_SIZE) + 1; page++) {
      await pause();
      const { items, after: next } = await meta.conversations(account.token, account.id, { after, limit: PAGE_SIZE, timeoutMs: CALL_TIMEOUT_MS });
      for (const c of items) {
        // Newest first: past the last run's point, the rest is older still.
        if (c.updatedAt != null && c.updatedAt < since) break paging;
        if (seen >= CONVERSATIONS || stored >= MESSAGES) break paging;
        seen++;
        if (c.updatedAt != null) newest = Math.max(newest, c.updatedAt);
        await pause();
        let list;
        try {
          list = await meta.conversationMessages(account.token, c.id, { limit: PER_CONVERSATION, timeoutMs: CALL_TIMEOUT_MS, pause });
        } catch (err) {
          // A conversation Meta will not give (gone, or not one this token may read) is skipped; anything that stops
          // every call (a limit, the token, a permission) ends the run.
          if (err instanceof MetaError && err.code === 100) {
            log("app_sync", { level: "warn", account_id: account.id, decision: "skip", reason: "conversation_unreadable", error: log.redact(String(err.message ?? err)).slice(0, 200) });
            continue;
          }
          throw err;
        }
        const got = store1(account, list, MESSAGES - stored, runAt);
        stored += got.stored;
        adopted += got.adopted;
      }
      if (!next || seen >= CONVERSATIONS || stored >= MESSAGES) break;
      after = next;
    }
    // The next run lists again from the newest change read, never from after what was left to settle.
    const mark = newest ? Math.min(newest, runAt - SETTLE_MS) : null;
    return { ok: true, stored, adopted, conversations: seen, since: mark };
  }

  function failed(account, err) {
    const cause = syncCause(err);
    const at = now();
    if (cause === "rate_limit") {
      const h = holdOf(account.id);
      h.strikes++;
      h.until = at + Math.min(HOLD_MAX_MS, HOLD_MS * 2 ** (h.strikes - 1));
      holds.set(String(account.id), h);
    }
    store.setSyncResult(account.id, { at, ok: false, error: cause });
    const failures = Number(store.account(account.id)?.sync_failures ?? 1);
    log("app_sync", { level: "warn", account_id: account.id, decision: "fail", cause, failures, error: log.redact(String(err?.message ?? err)).slice(0, 300) });
    if (alerts && (cause === "permission" || cause === "token" || failures >= FAILURES_TO_ALERT)) alerts.raise("app_sync_failing", { account: account.id, detail: cause });
    return { ok: false, cause, stored: 0, adopted: 0, conversations: 0 };
  }

  // Syncs one account now. `manual`: asked for from the panel, before its interval. { ok, stored, adopted, cause?,
  // reason? } where reason is "off", "not_eligible", "held" (with `until`) or "running".
  async function syncAccount(id, { manual = false } = {}) {
    const account = accounts.get(String(id));
    if (!eligible(account)) return { ok: false, reason: "not_eligible" };
    if (!manual && !enabled()) return { ok: false, reason: "off" };
    if (pausedUntil(account.id) > now()) return { ok: false, reason: "held", until: pausedUntil(account.id) };
    if (running.has(account.id)) return running.get(account.id);
    const job = (async () => {
      let out;
      try {
        out = await run(account, { deadline: now() + RUN_MS });
      } catch (err) {
        return failed(account, err);
      }
      holds.delete(String(account.id));
      store.setSyncResult(account.id, { at: now(), ok: true, since: out.since });
      alerts?.resolve("app_sync_failing", account.id);
      if (out.stored || out.adopted) {
        log("app_sync", { account_id: account.id, decision: "stored", messages: out.stored, matched_own: out.adopted, conversations: out.conversations, ...(manual ? { manual: true } : {}) });
        try {
          onChange(out);
        } catch (err) {
          log("app_sync", { level: "warn", account_id: account.id, decision: "notify_failed", error: String(err.message ?? err) });
        }
      }
      return out;
    })()
      .catch((err) => {
        log("app_sync", { level: "error", account_id: account.id, decision: "fail", error: String(err?.message ?? err) });
        return { ok: false, cause: "meta", stored: 0, adopted: 0, conversations: 0 };
      })
      .finally(() => running.delete(account.id));
    running.set(account.id, job);
    return job;
  }

  // Every account whose interval has passed, one after another. Safe to call often (index.js: every 30 seconds).
  async function tick() {
    if (!enabled()) return;
    for (const a of accounts.list()) {
      if (!eligible(a)) continue;
      const last = Number(a.sync_tried_at ?? 0);
      if (now() - last < minutes() * MIN) continue;
      await syncAccount(a.id);
    }
  }

  return {
    tick,
    syncAccount,
    eligible,
    enabled,
    minutes,
    pausedUntil,
    // Resolves once the runs going now have ended (for tests and a clean stop).
    settled: () => Promise.all([...running.values()]),
  };
}

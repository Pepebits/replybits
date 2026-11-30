import { findRule, parseRules, pickVariant } from "./rules.js";
import { parseComments } from "./webhook.js";
import { classify } from "./meta.js";
import { linkUrl, newCode, rewriteLinks } from "./links.js";
import { WINDOW_MS } from "./store.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const REPLY_WINDOW_MS = 7 * DAY; // a private reply is allowed up to 7 days after the comment
const HOLD_MS = 5 * MIN; // Meta's rate limit: stop for 5 minutes, doubling up to an hour
const AUTH_HOLD_MS = 10 * MIN;
// Automated messages one person may get from one account in a day, whatever set them off, when the setting is not
// there: the guard against two automated accounts answering each other for ever.
export const DEFAULT_DAILY_CAP = 5;
// What a message in the inbox can set off, by its kind. Any other kind (a photo, a voice note, a button) sets off
// nothing.
const MESSAGE_TRIGGER = { text: "dm", story_reply: "story_reply", story_mention: "story_mention" };

// 2, 4, 8 ... minutes, capped at an hour.
export const backoffMs = (attempts) => Math.min(HOUR, 2 ** attempts * MIN);

export function createProcessor({ store, meta, accounts, getRules, notifier, inbox = null, config, log, now = Date.now, random = Math.random, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  // Per account: until when it must not call Meta, and which accounts already logged "over budget".
  const holds = new Map();
  const overBudget = new Set();
  const holdOf = (id) => {
    if (!holds.has(id)) holds.set(id, { until: 0, strikes: 0 });
    return holds.get(id);
  };
  let running = false;
  // Messages Meta took whose bookkeeping failed here: never sent again, only written down again on the next turn.
  const unrecordedDm = new Set();
  const unrecordedReply = new Map();

  const dailyCap = () => (Number.isInteger(config.personDailyCap) && config.personDailyCap > 0 ? config.personDailyCap : DEFAULT_DAILY_CAP);

  // What one comment or message would do, without storing or sending anything. The simulator and ingest() share it.
  // `c.trigger`: what it is (comment when missing). `c.first`: a direct message from someone who never wrote before.
  function decide(c, { anyAccount = false } = {}) {
    const trigger = c.trigger ?? "comment";
    if (c.own) return { decision: "skip", reason: "own_comment" };
    const account = c.accountId ? accounts.get(c.accountId) : null;
    if (!account && !anyAccount) return { decision: "skip", reason: "unknown_account", status: "ignored" };
    const rule = findRule(getRules(), { ...c, trigger });
    if (!rule) return { decision: "skip", reason: "no_rule_matched", status: "ignored", account };
    // Somebody is answering this conversation by hand: a message typed to them is not the automation's.
    if (trigger === "dm" && c.accountId && store.manualReplySince(c.accountId, c.userId, now() - DAY)) return { decision: "skip", reason: "manual_conversation", rule, account };
    const since = rule.cooldownDays ? now() - rule.cooldownDays * DAY : null;
    if (since !== null && store.hasRecent(c.userId, rule.name, since, c.commentId)) return { decision: "skip", reason: "user_cooldown", status: "repeat", rule, account };
    if (store.automatedSince(c.accountId ?? null, c.userId, now() - DAY) >= dailyCap()) return { decision: "skip", reason: "daily_cap", status: "limited", rule, account, cap: dailyCap() };
    return { decision: "queue", status: "queued", rule, account };
  }

  // A message the inbox has just stored for the first time: a direct message, a story reply or a story mention may set
  // off an automation. Stored like a comment, with the message's id, and sent by the same queue. `first`: the person
  // had never written before. Returns whether one was queued.
  function fromMessage(e, { first = false } = {}) {
    const trigger = Object.hasOwn(MESSAGE_TRIGGER, e.kind ?? "") ? MESSAGE_TRIGGER[e.kind] : null;
    if (!trigger || e.type !== "message") return false;
    const c = { trigger, first, accountId: e.accountId, commentId: `m:${e.mid}`, userId: e.userId, username: null, mediaId: null, text: e.text ?? "", own: e.userId === e.accountId };
    const base = { account_id: c.accountId, user_id: c.userId, trigger };
    const d = decide(c);
    if (!d.status || d.status === "ignored") {
      if (d.reason !== "no_rule_matched") log("message_trigger", { ...base, decision: d.decision, reason: d.reason, ...(d.rule ? { rule: d.rule.name } : {}) });
      return false;
    }
    if (!store.insert(c, d.rule.name, d.status, now())) return false;
    log("message_trigger", { ...base, rule: d.rule.name, decision: d.decision, ...(d.reason ? { reason: d.reason } : {}) });
    if (d.decision !== "queue") return false;
    setImmediate(() => tick().catch((err) => log("tick_error", { level: "error", error: String(err.message ?? err) })));
    return true;
  }

  // A test code that matched (see testcodes.js): the automation runs for the code's sender, as a message inside their
  // window, marked as a test. It skips the waiting period and the daily cap, and is kept out of every figure. The
  // history says who asked for the code.
  function runTest(e, { match, rule }) {
    if (rule.archived_at) return false;
    const trigger = rule.trigger === "comment" ? "dm" : rule.trigger;
    const c = { trigger, test: true, ruleId: rule.id, accountId: e.accountId, commentId: `t:${e.mid}`, userId: e.userId, username: null, mediaId: null, text: "" };
    if (!store.insert(c, rule.name, "queued", now())) return false;
    store.addEvent("rules.tested", { name: rule.name }, { ip: null, id: match.user_id ?? null, username: match.username ?? null }, now());
    log("test_run", { account_id: e.accountId, rule: rule.name, decision: "queue" });
    setImmediate(() => tick().catch((err) => log("tick_error", { level: "error", error: String(err.message ?? err) })));
    return true;
  }

  // Automations waiting for the next post: the first comment on a post the service had not seen when they started
  // waiting (not among the account's posts then, no comment on it before) binds every one of them to that post. Any
  // comment binds, keyword or not: it only says the post is new.
  function bindNext(c) {
    if (!c.mediaId) return;
    for (const r of getRules()) {
      if (r.mediaMode !== "next" || r.trigger !== "comment" || r.id == null || (r.accountId != null && r.accountId !== c.accountId)) continue;
      if (r.nextKnown.includes(c.mediaId) || store.mediaSeenBefore(c.mediaId, r.nextSince ?? 0)) continue;
      if (!store.bindNextPost(r.id, c.mediaId, now())) continue;
      store.addEvent("rules.bound", { name: r.name }, null, now());
      log("rule_bound", { account_id: c.accountId, rule: r.name, media_id: c.mediaId });
    }
  }

  // Webhook payload in, one decision per comment. Nothing is sent here: matched comments are queued in SQLite.
  // `appId` is the Meta app whose secret signed the delivery, when the caller knows it.
  function ingest(payload, { appId = null } = {}) {
    let queued = 0;
    for (const c of parseComments(payload)) {
      // An account kept from an older install learns its id here.
      const account = c.accountId ? accounts.resolve(c.accountId) : null;
      const base = { account_id: c.accountId, comment_id: c.commentId, user_id: c.userId, username: c.username, media_id: c.mediaId };
      // One app's secret must not speak for an account that was connected through another app.
      if (appId !== null && account?.app_id != null && account.app_id !== appId) {
        log("comment", { ...base, level: "warn", decision: "reject", reason: "signed_by_another_app" });
        continue;
      }
      if (account && !c.own) bindNext(c);
      const d = decide(c);
      if (!d.status) {
        log("comment", { ...base, decision: d.decision, reason: d.reason });
        continue;
      }
      if (!store.insert(c, d.rule?.name ?? null, d.status, now())) {
        log("comment", { ...base, decision: "skip", reason: "duplicate_delivery" });
        continue;
      }
      if (d.decision === "queue") queued++;
      log("comment", { ...base, ...(d.rule ? { rule: d.rule.name } : {}), decision: d.decision, ...(d.reason ? { reason: d.reason } : {}), ...(d.reason === "user_cooldown" ? { cooldown_days: d.rule.cooldownDays } : {}), ...(d.reason === "daily_cap" ? { cap: d.cap } : {}) });
    }
    return queued;
  }

  const notify = (job, account, dryRun) =>
    notifier?.enqueue({
      event: dryRun ? "reply.dry_run" : "reply.sent",
      dry_run: dryRun,
      account: { id: account.id, username: account.username ?? null },
      rule: job.rule,
      trigger: job.trigger ?? "comment",
      commenter: { id: job.user_id, username: job.username ?? null },
      comment: job.trigger ? null : { id: job.comment_id, text: job.text ?? null },
      media_id: job.media_id ?? null,
      commented_at: new Date(job.created_at).toISOString(),
      replied_at: new Date(now()).toISOString(),
    });

  // The message with its links sent through this installation, when the automation counts clicks: one code per
  // person and destination, the same again on a retry. A message the codes would make too long goes as it was.
  const MAX_TEXT = 1000;
  const counted = (rule) => rule.trackClicks && Boolean(config.publicUrl);
  function withCountedLinks(job, rule, text) {
    if (!counted(rule)) return text;
    const own = new URL(config.publicUrl).host;
    const out = rewriteLinks(text, (url) => linkUrl(config.publicUrl, store.linkCode(job, url, newCode(), now(), config.linkDays * DAY)), own);
    // Instagram counts bytes, as the inbox's replies do.
    if (Buffer.byteLength(out, "utf8") <= MAX_TEXT) return out;
    log("dm", { level: "warn", comment_id: job.comment_id, rule: job.rule, decision: "note", reason: "counted_links_too_long" });
    return text;
  }
  // What the simulator and a dry run show: the same message with a placeholder for each person's code.
  const preview = (rule, text) => (counted(rule) ? rewriteLinks(text, () => linkUrl(config.publicUrl, "…"), new URL(config.publicUrl).host) : text);

  async function sendOne(job, account) {
    const base = { account_id: job.account_id, comment_id: job.comment_id, user_id: job.user_id, media_id: job.media_id, rule: job.rule };
    if (unrecordedDm.has(job.comment_id)) {
      store.markSent(job.comment_id, now());
      unrecordedDm.delete(job.comment_id);
      return log("dm", { ...base, decision: "sent", reason: "recorded_late" });
    }
    // A test runs the automation as it is stored, switched on or not.
    const stored = job.test ? store.rule(job.rule_id) : null;
    const rule = job.test ? (stored ? parseRules([stored], { keepDisabled: true })[0] : null) : getRules().find((r) => r.name === job.rule);
    if (!rule) {
      store.markDone(job.comment_id, "failed", "rule removed");
      return log("dm", { ...base, decision: "fail", reason: "rule_removed" });
    }
    // A message, a story reply or a mention is answered by an ordinary message, inside the person's 24-hour window. A
    // made-up person from the simulator is never written to.
    const message = Boolean(job.trigger);
    const contact = message ? store.contactByUser(job.account_id, job.user_id) : null;
    if (message && !contact) {
      store.markDone(job.comment_id, "failed", "contact deleted");
      return log("dm", { ...base, decision: "fail", reason: "contact_deleted" });
    }
    if (message && now() - (contact.last_in_at ?? 0) > WINDOW_MS) {
      store.markDone(job.comment_id, "failed", "window_closed");
      return log("dm", { ...base, decision: "fail", reason: "window_closed" });
    }
    // A rule can hold several messages: one is drawn for each comment, by weight. Only a comment gets a public reply.
    const dm = pickVariant(rule.dmVariants, random);
    const reply = message ? null : pickVariant(rule.publicVariants, random);
    // Dry run holds everything but a test: a test is the one way to send while it is on.
    if ((config.dryRun && !job.test) || contact?.simulated) {
      store.markDone(job.comment_id, "dry_run");
      log("dm", { ...base, decision: "dry_run", would_send: dm && preview(rule, dm), would_reply: reply });
      return job.test ? undefined : notify(job, account, true);
    }
    const hold = holdOf(account.id);
    if (!account.token) {
      hold.until = now() + AUTH_HOLD_MS;
      return log("dm", { ...base, level: "error", decision: "wait", reason: "no_access_token" });
    }
    const text = withCountedLinks(job, rule, dm);
    let sent;
    try {
      sent = message ? await meta.sendMessage(account.token, account.id, job.user_id, text) : await meta.privateReply(account.token, account.id, job.comment_id, text);
    } catch (e) {
      return onError(job, base, e, account);
    }
    // Meta took it: it is sent. What follows is bookkeeping; a local error there is logged, never a reason to send
    // the message again.
    hold.strikes = 0;
    try {
      // A message whose links were rewritten counts its person as having got a counted link.
      store.markSent(job.comment_id, now(), { linked: text !== dm });
    } catch (e) {
      unrecordedDm.add(job.comment_id);
      log("dm", { ...base, level: "error", decision: "sent", reason: "not_recorded", error: String(e.message ?? e) });
    }
    inbox?.recordAutomationDm(job, sent, text);
    try {
      if (!account.token_ok) accounts.setTokenOk(account.id, true);
      if (!job.test) notify(job, account, false);
    } catch (e) {
      log("dm", { ...base, level: "error", decision: "sent", reason: "notify_failed", error: String(e.message ?? e) });
    }
    log("dm", { ...base, decision: "sent", message_id: sent.messageId, attempts: job.attempts + 1 });
    if (!reply) return;
    try {
      await meta.publicReply(account.token, job.comment_id, reply);
      log("public_reply", { ...base, decision: "sent" });
    } catch (e) {
      log("public_reply", { ...base, level: "error", decision: "fail", error: String(e.message ?? e) });
    }
  }

  // A reply typed in the inbox. Simulated in dry run and for a simulated contact; refused once the person's 24-hour
  // window has closed, whatever the page said when it was typed.
  async function sendReply(m, account) {
    const base = { account_id: m.account_id, message: m.id };
    if (unrecordedReply.has(m.id)) {
      store.replyDone(m.id, "sent", unrecordedReply.get(m.id));
      unrecordedReply.delete(m.id);
      return log("reply", { ...base, decision: "sent", reason: "recorded_late" });
    }
    const contact = store.contact(m.contact_id);
    if (!contact) {
      store.replyDone(m.id, "failed", { error: "contact deleted" });
      return log("reply", { ...base, decision: "fail", reason: "contact_deleted" });
    }
    if (config.dryRun || contact.simulated) {
      store.replyDone(m.id, "dry_run");
      return log("reply", { ...base, decision: "dry_run" });
    }
    if (now() - (contact.last_in_at ?? 0) > WINDOW_MS) {
      store.replyDone(m.id, "failed", { error: "window_closed" });
      return log("reply", { ...base, decision: "fail", reason: "window_closed" });
    }
    const hold = holdOf(account.id);
    if (!account.token) {
      hold.until = now() + AUTH_HOLD_MS;
      return log("reply", { ...base, level: "error", decision: "wait", reason: "no_access_token" });
    }
    let sent;
    try {
      sent = await meta.sendMessage(account.token, account.id, contact.user_id, m.text);
    } catch (e) {
      const kind = classify(e);
      const error = log.redact(String(e.message ?? e)).slice(0, 300);
      if (kind === "auth") {
        hold.until = now() + AUTH_HOLD_MS;
        accounts.setTokenOk(account.id, false);
        return log("reply", { ...base, level: "error", decision: "wait", reason: "token_invalid", error });
      }
      if (kind === "hold") {
        hold.strikes++;
        hold.until = now() + Math.min(HOUR, HOLD_MS * 2 ** (hold.strikes - 1));
      }
      const attempts = m.attempts + 1;
      if (kind === "fatal" || attempts >= config.maxAttempts) {
        store.replyDone(m.id, "failed", { error });
        return log("reply", { ...base, level: "error", decision: "fail", attempts, error });
      }
      store.replyRetry(m.id, attempts, now() + (kind === "throttled" ? HOUR : backoffMs(attempts)), error);
      return log("reply", { ...base, level: "warn", decision: "retry", reason: kind, attempts, error });
    }
    // Meta took it: it is sent, whatever happens next here. A local error is logged, never retried as a send.
    hold.strikes = 0;
    try {
      store.replyDone(m.id, "sent", { mid: sent.messageId, at: now() });
    } catch (e) {
      unrecordedReply.set(m.id, { mid: sent.messageId, at: now() });
      log("reply", { ...base, level: "error", decision: "sent", reason: "not_recorded", error: String(e.message ?? e) });
    }
    log("reply", { ...base, decision: "sent", attempts: m.attempts + 1 });
  }

  function onError(job, base, e, account) {
    const kind = classify(e);
    const error = log.redact(String(e.message ?? e));
    const hold = holdOf(account.id);
    if (kind === "auth") {
      // Not this comment's fault: it keeps its tries and waits for a working token.
      hold.until = now() + AUTH_HOLD_MS;
      accounts.setTokenOk(account.id, false);
      return log("dm", { ...base, level: "error", decision: "wait", reason: "token_invalid", error });
    }
    if (kind === "hold") {
      hold.strikes++;
      hold.until = now() + Math.min(HOUR, HOLD_MS * 2 ** (hold.strikes - 1));
    }
    const attempts = job.attempts + 1;
    if (kind === "fatal" || attempts >= config.maxAttempts) {
      store.markDone(job.comment_id, "failed", error);
      return log("dm", { ...base, level: "error", decision: "fail", reason: kind === "fatal" ? "meta_refused" : "too_many_attempts", attempts, error });
    }
    const wait = kind === "throttled" ? HOUR : backoffMs(attempts);
    store.retryLater(job.comment_id, attempts, now() + wait, error);
    log("dm", { ...base, level: "warn", decision: "retry", reason: kind, attempts, retry_in_s: Math.round(wait / 1000), ...(kind === "hold" ? { hold_until: new Date(hold.until).toISOString() } : {}), error });
  }

  // The accounts that cannot send right now: held by Meta, or at the hour's budget.
  function blocked() {
    const out = [];
    for (const a of accounts.list()) {
      if (holdOf(a.id).until > now()) {
        out.push(a.id);
        continue;
      }
      if (config.dryRun) continue;
      if (store.sentSince(now() - HOUR, a.id) >= config.hourlyBudget) {
        if (!overBudget.has(a.id)) log("queue", { level: "warn", account_id: a.id, decision: "wait", reason: "hourly_budget_reached", budget: config.hourlyBudget, queued: store.queued(a.id) });
        overBudget.add(a.id);
        out.push(a.id);
      } else overBudget.delete(a.id);
    }
    return out;
  }

  // Sends what is due, oldest first, one at a time, each account inside its own budget. Safe to call often.
  async function tick() {
    if (running) return;
    running = true;
    try {
      const expired = store.expire(now() - REPLY_WINDOW_MS, now() - WINDOW_MS);
      if (expired) log("queue", { decision: "expire", reason: "older_than_7_days", comments: expired });
      for (;;) {
        const stop = blocked();
        const job = store.nextDue(now(), stop);
        // A reply typed in the inbox shares the queue and the hourly budget: the older of the two goes first.
        const reply = store.nextReplyDue(now(), stop);
        if (reply && (!job || reply.at < job.created_at)) {
          const account = accounts.get(reply.account_id);
          if (!account) store.replyDone(reply.id, "failed", { error: "account removed" });
          else await sendReply(reply, account);
          if (config.sendGapMs > 0 && !config.dryRun) await sleep(config.sendGapMs);
          continue;
        }
        if (!job) break;
        const account = job.account_id ? accounts.get(job.account_id) : null;
        if (!account) {
          store.markDone(job.comment_id, "failed", "account removed");
          log("dm", { account_id: job.account_id, comment_id: job.comment_id, rule: job.rule, decision: "fail", reason: "account_removed" });
          continue;
        }
        await sendOne(job, account);
        if (config.sendGapMs > 0 && !config.dryRun) await sleep(config.sendGapMs);
      }
    } finally {
      running = false;
    }
    notifier?.kick();
  }

  return {
    ingest,
    fromMessage,
    runTest,
    decide,
    preview,
    tick,
    heldUntil: (accountId = null) => (accountId === null ? Math.max(0, ...[...holds.values()].map((h) => h.until)) : holdOf(accountId).until),
    // Kept for the single-account callers: true while every stored token works.
    state: {
      get tokenOk() {
        return accounts.list().every((a) => !a.token || a.token_ok);
      },
    },
  };
}

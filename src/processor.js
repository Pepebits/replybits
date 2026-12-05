import { byComment, findRule, matchesKeyword, parseRules, pickVariant } from "./rules.js";
import { parseComments, parseMentions } from "./webhook.js";
import { MetaError, classify, mayHaveArrived, privateReplyRefused, tagRefused } from "./meta.js";
import { MAX_STEPS, TAP_WAIT_MS, TEXT_BUTTONS_MAX, firstMessage, outputs, payloadOf, pickIndex, readPayload } from "./flows.js";
import { linkUrl, newCode, rewriteLinks } from "./links.js";
import { WINDOW_MS } from "./store.js";
import { strings } from "./panel/strings/index.js";
import { replyWindow } from "./inbox.js";
import { fillUsername, fitUsername } from "./username.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const REPLY_WINDOW_MS = 7 * DAY; // a private reply is allowed up to 7 days after the comment
const HOLD_MS = 5 * MIN; // Meta's rate limit: stop for 5 minutes, doubling up to an hour
const AUTH_HOLD_MS = 10 * MIN;
// Meta blocked the account for a while (code 368): every call stops for an hour, then one message tries again.
const BLOCK_HOLD_MS = HOUR;
// An answer that is not Meta's (a proxy's page, an undocumented limit) is tried this many times at most.
const UNCLEAR_ATTEMPTS = 3;
// Automated messages one person may get from one account in a day, whatever set them off, when the setting is not
// there: the guard against two automated accounts answering each other for ever.
export const DEFAULT_DAILY_CAP = 5;
// Over the hourly budget (see askToWrite): minutes a comment waits before it is asked about, and public replies per
// hour and account, when the settings are not there.
export const DEFAULT_OVER_LIMIT_MINUTES = 30;
export const DEFAULT_PUBLIC_REPLY_BUDGET = 20;
// How long a person asked to write is waited for: a private message with the keyword in this time is that
// automation's run. The same 7 days Instagram allows for a private reply to the comment.
export const ASKED_MS = 7 * DAY;
// What a message whose send got no answer from Meta is marked with: it may have gone out, so it is never sent again.
export const MAY_HAVE_BEEN_SENT = "may_have_been_sent";
// A run taken for sending whose bookkeeping never came back (the service stopped in between) is given up after this:
// it may have been sent, so it is never sent again.
const CLAIM_STALE_MS = HOUR;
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
  // When the turn running now started, or null.
  let turnStarted = null;
  // A clean stop: no new turn starts, and the one running ends after the message it is sending (see stop()).
  let stopping = false;
  let turn = null;
  // When the last turn of the queue ended (0 before the first one): /healthz and the alerts read it.
  let lastTick = 0;
  // Messages Meta took whose bookkeeping failed here: never sent again, only written down again on the next turn.
  const unrecordedDm = new Set();
  // Mentions answered in public whose bookkeeping failed: their reply's id, by row.
  const unrecordedPublic = new Map();
  const unrecordedReply = new Map();
  // Step messages Meta took whose bookkeeping failed, by run: the arguments to write them down with.
  const unrecordedRun = new Map();

  // Meta's holds on an account: a rate limit (5 minutes, doubling up to an hour) or a block (an hour).
  function holdFor(hold, kind) {
    if (kind === "hold") {
      hold.strikes++;
      hold.until = now() + Math.min(HOUR, HOLD_MS * 2 ** (hold.strikes - 1));
    } else if (kind === "blocked") {
      hold.strikes++;
      hold.until = now() + BLOCK_HOLD_MS;
    }
  }
  // Whether a failed send is given up: Meta refused it for good, or it has had its tries.
  const giveUp = (kind, attempts) => kind === "fatal" || attempts >= (kind === "unclear" ? Math.min(UNCLEAR_ATTEMPTS, config.maxAttempts) : config.maxAttempts);
  // How long until the next try.
  const waitFor = (kind, attempts) => (kind === "throttled" ? HOUR : kind === "blocked" ? BLOCK_HOLD_MS : backoffMs(attempts));

  const dailyCap = () => (Number.isInteger(config.personDailyCap) && config.personDailyCap > 0 ? config.personDailyCap : DEFAULT_DAILY_CAP);
  const overLimitMinutes = () => (Number.isInteger(config.overLimitMinutes) && config.overLimitMinutes > 0 ? config.overLimitMinutes : DEFAULT_OVER_LIMIT_MINUTES);
  const publicReplyBudget = () => (Number.isInteger(config.publicReplyBudget) && config.publicReplyBudget > 0 ? config.publicReplyBudget : DEFAULT_PUBLIC_REPLY_BUDGET);
  // Public replies asking for a private message that Meta took but whose bookkeeping failed: never posted again.
  const unrecordedAsk = new Set();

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
    // Once per post: an answer on this post already went to this person (another post, the same day, is fine). Or the
    // waiting days, across posts. Either way the daily cap below still counts.
    if (rule.oncePerPost) {
      if (c.mediaId && store.answeredOnPost(c.userId, rule.name, c.mediaId, c.commentId)) return { decision: "skip", reason: "once_per_post", status: "repeat", rule, account };
    } else {
      const since = rule.cooldownDays ? now() - rule.cooldownDays * DAY : null;
      if (since !== null && store.hasRecent(c.userId, rule.name, since, c.commentId)) return { decision: "skip", reason: "user_cooldown", status: "repeat", rule, account };
    }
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
    // Someone asked under their comment to write the keyword: this message is that automation's run.
    if (trigger === "dm" && !c.own) {
      const asked = fromAsked(c, base);
      if (asked !== null) return asked;
    }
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

  // A private message from someone a comment of theirs asked to write (see askToWrite), with one of that automation's
  // keywords: it runs that automation for them, as a message, once. The automation must still be there, switched on
  // and not archived. The daily cap counts as for any automated message; a conversation answered by hand is left to
  // the person answering it. null when no asked comment fits: the message then goes on as any other.
  function fromAsked(c, base) {
    if (!c.accountId) return null;
    const rows = store.askedFor(c.accountId, c.userId, now() - ASKED_MS);
    if (!rows.length) return null;
    const rules = getRules();
    for (const row of rows) {
      const rule = (row.rule_id ? rules.find((r) => r.id === row.rule_id) : null) ?? rules.find((r) => r.id == null && r.name === row.rule);
      if (!rule || rule.trigger !== "comment" || !rule.keywords.some((k) => matchesKeyword(k, c.text, rule.plurals))) continue;
      if (store.manualReplySince(c.accountId, c.userId, now() - DAY)) {
        log("message_trigger", { ...base, rule: rule.name, decision: "skip", reason: "manual_conversation" });
        return false;
      }
      const capped = store.automatedSince(c.accountId, c.userId, now() - DAY) >= dailyCap();
      const status = capped ? "limited" : "queued";
      if (!store.claimAsked(row.comment_id, { ...c, ruleId: rule.id ?? row.rule_id ?? 0, askedOf: row.comment_id }, rule.name, status, now())) return false;
      log("message_trigger", { ...base, rule: rule.name, decision: capped ? "skip" : "queue", reason: capped ? "daily_cap" : "asked_wrote", asked_comment: row.comment_id });
      if (capped) return false;
      setImmediate(() => tick().catch((err) => log("tick_error", { level: "error", error: String(err.message ?? err) })));
      return true;
    }
    return null;
  }

  // The public reply that asks for a private message: one of the automation's texts, or the default one, with
  // {keyword} as its first keyword.
  function askText(rule, username = null) {
    const keyword = rule.keywords[0] ?? "";
    const text = pickVariant(rule.overLimitVariants ?? [], random) ?? strings(config.language).rules.overLimit.defaultText;
    return fillUsername(text.replaceAll("{keyword}", keyword), username);
  }

  // Over the hourly budget: a comment of an automation that allows it, queued longer than the threshold, gets a public
  // reply asking the person to write the keyword by private message, and leaves the queue as "asked". Those public
  // replies have their own budget per hour and account; past it, comments stay queued and expire as before. Never in
  // dry run (nothing is sent, so the queue never reaches the budget). A public reply Meta took is never posted again;
  // one that failed is never tried again.
  async function askToWrite() {
    for (const id of unrecordedAsk) {
      try {
        store.markAsked(id, now());
        unrecordedAsk.delete(id);
      } catch {}
    }
    if (config.dryRun) return;
    const names = getRules().filter((r) => r.trigger === "comment" && r.overLimit).map((r) => r.name);
    if (!names.length) return;
    const byName = new Map(getRules().map((r) => [r.name, r]));
    for (const a of accounts.list()) {
      const hold = holdOf(a.id);
      if (!a.token || hold.until > now()) continue;
      if (store.sentSince(now() - HOUR, a.id) < config.hourlyBudget) continue;
      let left = publicReplyBudget() - store.askedSince(a.id, now() - HOUR);
      if (left <= 0) continue;
      for (const row of store.overdue(a.id, now() - overLimitMinutes() * MIN, names, left)) {
        if (left <= 0 || holdOf(a.id).until > now()) break;
        if (unrecordedAsk.has(row.comment_id)) continue;
        const rule = byName.get(row.rule);
        if (!rule) continue;
        const base = { account_id: a.id, comment_id: row.comment_id, user_id: row.user_id, media_id: row.media_id, rule: row.rule };
        left--;
        try {
          await meta.publicReply(a.token, row.comment_id, askText(rule, row.username));
        } catch (e) {
          const kind = classify(e);
          const error = log.redact(String(e.message ?? e)).slice(0, 300);
          if (kind === "auth") {
            hold.until = now() + AUTH_HOLD_MS;
            accounts.setTokenOk(a.id, false);
            log("over_limit", { ...base, level: "error", decision: "wait", reason: "token_invalid", error });
            break;
          }
          if (kind === "hold" || kind === "blocked") {
            holdFor(hold, kind);
            log("over_limit", { ...base, level: kind === "blocked" ? "error" : "warn", decision: "wait", reason: kind, error });
            break;
          }
          // Anything else, a timeout included, may or may not have been posted: it is not tried again.
          store.askFailed(row.comment_id, error);
          log("over_limit", { ...base, level: "warn", decision: "fail", error });
          continue;
        }
        try {
          store.markAsked(row.comment_id, now());
        } catch (e) {
          unrecordedAsk.add(row.comment_id);
          log("over_limit", { ...base, level: "error", decision: "asked", reason: "not_recorded", error: String(e.message ?? e) });
        }
        log("over_limit", { ...base, decision: "asked", waited_min: Math.round((now() - row.created_at) / MIN) });
      }
    }
  }

  // A test code that matched (see testcodes.js): the automation runs for the code's sender, as a message inside their
  // window, marked as a test. It skips the waiting period and the daily cap, and is kept out of every figure. The
  // history says who asked for the code.
  // A test sends for real and counts in the hourly budget, as Meta counts it: with less than a tenth of the budget left,
  // no new test starts, so a test never takes what the queue needs. `use`: takes one use of the code for its sender.
  function runTest(e, { match, rule }, use = () => true) {
    if (rule.archived_at) return false;
    if (!config.dryRun && store.sentSince(now() - HOUR, e.accountId) >= config.hourlyBudget * 0.9) {
      log("test_run", { account_id: e.accountId, rule: rule.name, decision: "skip", reason: "hourly_budget_low" });
      return false;
    }
    if (!use(match, e.userId)) {
      log("test_run", { account_id: e.accountId, rule: rule.name, decision: "skip", reason: "code_used_up" });
      return false;
    }
    const trigger = byComment(rule.trigger) ? "dm" : rule.trigger;
    const c = { trigger, test: true, ruleId: rule.id, accountId: e.accountId, commentId: `t:${e.mid}`, userId: e.userId, username: null, mediaId: null, text: "" };
    if (!store.insert(c, rule.name, "queued", now())) return false;
    store.addEvent("rules.tested", { name: rule.name }, { ip: null, id: match.user_id ?? null, username: match.username ?? null }, now());
    // The first steps in Resumen: a test has reached the service.
    if (!store.getSetting("first_test_at")) store.setSetting("first_test_at", String(now()));
    log("test_run", { account_id: e.accountId, rule: rule.name, decision: "queue" });
    setImmediate(() => tick().catch((err) => log("tick_error", { level: "error", error: String(err.message ?? err) })));
    return true;
  }

  // Automations waiting for the next post: a comment with one of their keywords, on a post Instagram confirms is the
  // account's own and was published after they started waiting, binds them to that post; then that comment is
  // matched again and answered. The check is asked to Instagram beside the webhook, never in its way. When it cannot be
  // made (no token, an error, no answer in time) nothing is bound and the automation does not run: the log says why.
  const checks = new Map(); // media id -> promise of its info, for a few minutes
  const pendingChecks = new Set();
  function bindNext(c) {
    // A live video is never "the next post": only an ordinary comment binds one.
    if (!c.mediaId || (c.trigger ?? "comment") !== "comment") return;
    const waiting = getRules().filter((r) => r.mediaMode === "next" && r.trigger === "comment" && r.id != null && (r.accountId == null || r.accountId === c.accountId) && !r.nextKnown.includes(c.mediaId) && r.keywords.some((k) => matchesKeyword(k, c.text, r.plurals)));
    if (!waiting.length) return;
    const p = confirmNext(c, waiting.map((r) => r.id))
      .catch((err) => log("rule_bound", { level: "error", account_id: c.accountId, media_id: c.mediaId, decision: "skip", reason: "error", error: String(err.message ?? err) }))
      .finally(() => pendingChecks.delete(p));
    pendingChecks.add(p);
  }
  const mediaInfo = (account, mediaId) => {
    const hit = checks.get(mediaId);
    if (hit && now() - hit.at < 10 * MIN) return hit.p;
    const p = meta.mediaInfo(account.token, mediaId);
    checks.set(mediaId, { at: now(), p });
    if (checks.size > 500) checks.delete(checks.keys().next().value);
    return p;
  };
  async function confirmNext(c, ruleIds) {
    const base = { account_id: c.accountId, media_id: c.mediaId, comment_id: c.commentId };
    const account = accounts.get(c.accountId);
    if (!account?.token || config.dryRun) {
      // Dry run sends nothing and asks nothing; a post it cannot check is never taken as the next one.
      return log("rule_bound", { ...base, decision: "skip", reason: account?.token ? "dry_run" : "no_access_token" });
    }
    let info = null;
    try {
      info = await mediaInfo(account, c.mediaId);
    } catch (e) {
      return log("rule_bound", { ...base, level: "warn", decision: "skip", reason: "check_failed", error: log.redact(String(e.message ?? e)).slice(0, 200) });
    }
    if (!info) return log("rule_bound", { ...base, decision: "skip", reason: "unreadable_post" });
    if (info.owner !== String(account.id)) return log("rule_bound", { ...base, decision: "skip", reason: "not_the_accounts_post" });
    let bound = false;
    for (const id of ruleIds) {
      const r = store.rule(id);
      if (!r || r.media_mode !== "next" || r.archived_at || !r.enabled) continue;
      if (info.timestamp < (r.next_since ?? Infinity)) {
        log("rule_bound", { ...base, rule: r.name, decision: "skip", reason: "published_before" });
        continue;
      }
      if (!store.bindNextPost(r.id, c.mediaId, now())) continue;
      bound = true;
      store.addEvent("rules.bound", { name: r.name }, null, now());
      log("rule_bound", { ...base, rule: r.name, decision: "bound" });
    }
    if (!bound) return;
    // The comment that showed the post is answered now, as if the automation had been bound when it came.
    const d = decide(c);
    if (d.status === "queued" && store.rematch(c.commentId, d.rule.name, now())) {
      log("comment", { ...base, user_id: c.userId, rule: d.rule.name, decision: "queue", reason: "post_bound" });
      setImmediate(() => tick().catch((err) => log("tick_error", { level: "error", error: String(err.message ?? err) })));
    }
  }

  // Webhook payload in, one decision per comment. Nothing is sent here: matched comments are queued in SQLite.
  // `appId` is the Meta app whose secret signed the delivery, when the caller knows it.
  function ingest(payload, { appId = null } = {}) {
    let queued = 0;
    for (const c of parseComments(payload)) {
      // An account kept from an older install learns its id here.
      const account = c.accountId ? accounts.resolve(c.accountId) : null;
      const base = { account_id: c.accountId, comment_id: c.commentId, user_id: c.userId, username: c.username, media_id: c.mediaId, ...(c.trigger && c.trigger !== "comment" ? { trigger: c.trigger } : {}) };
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
    for (const m of parseMentions(payload)) mention(m, appId);
    return queued;
  }

  // ---------- mentions ----------
  // Another account mentioned this one. In a comment, the comment is answered with a private reply, as any comment:
  // its author is the person. Instagram only allows that on the account's own posts: on another account's post the
  // private reply is refused, and the automation's public reply goes under the comment instead (mentionInPublic). Meta's example names no author, so unless the webhook has one it is read from Instagram
  // (the comment's `from`) beside the webhook, never in its way. In a post (no comment) there is nothing to answer: when
  // an automation for mentions would have taken it, it is kept in the log as such and nothing is sent. So is a comment
  // Instagram does not let this account read. A mention with no automation for it is only logged.
  // The row's id is "n:<comment id>" (or "n:p:<post id>"): the same comment may also come as a comment, and Meta allows
  // one private reply per comment, so whichever is answered first is the one that goes out.
  const NOTHING = "nothing_to_answer";
  const UNREADABLE = "comment_unreadable";
  // A mention on another account's post: Instagram allows no private reply to it (see mentionInPublic).
  const PRIVATE_NOT_ALLOWED = "private_reply_not_allowed";
  function mention(m, appId) {
    const account = m.accountId ? accounts.resolve(m.accountId) : null;
    const base = { account_id: m.accountId, trigger: "mention", media_id: m.mediaId, ...(m.commentId ? { comment_id: m.commentId } : {}) };
    if (appId !== null && account?.app_id != null && account.app_id !== appId) return log("comment", { ...base, level: "warn", decision: "reject", reason: "signed_by_another_app" });
    if (m.own) return log("comment", { ...base, decision: "skip", reason: "own_comment" });
    if (!account) return log("comment", { ...base, decision: "skip", reason: "unknown_account" });
    const rule = findRule(getRules(), { trigger: "mention", accountId: m.accountId, mediaId: m.mediaId, text: "" });
    if (!rule) return log("comment", { ...base, decision: "skip", reason: "no_rule_matched" });
    const unanswered = (note, extra = {}) => {
      const row = { trigger: "mention", note, accountId: m.accountId, commentId: m.commentId ? `n:${m.commentId}` : `n:p:${m.mediaId}`, userId: extra.userId ?? m.userId ?? "", username: extra.username ?? m.username, mediaId: m.mediaId, text: extra.text ?? m.text };
      if (!store.insert(row, rule.name, "ignored", now())) return log("comment", { ...base, decision: "skip", reason: "duplicate_delivery" });
      log("comment", { ...base, rule: rule.name, decision: "skip", reason: note });
    };
    if (!m.commentId) return unanswered(NOTHING);
    const answer = (who) => {
      const c = { trigger: "mention", accountId: m.accountId, commentId: `n:${m.commentId}`, userId: who.userId, username: who.username ?? null, mediaId: who.mediaId ?? m.mediaId, text: who.text ?? "", own: who.userId === m.accountId };
      const d = decide(c);
      const at = { ...base, user_id: c.userId, username: c.username };
      if (!d.status) return log("comment", { ...at, decision: d.decision, reason: d.reason });
      if (!store.insert(c, d.rule?.name ?? null, d.status, now())) return log("comment", { ...at, decision: "skip", reason: "duplicate_delivery" });
      log("comment", { ...at, ...(d.rule ? { rule: d.rule.name } : {}), decision: d.decision, ...(d.reason ? { reason: d.reason } : {}), ...(d.reason === "daily_cap" ? { cap: d.cap } : {}) });
      if (d.decision === "queue") setImmediate(() => tick().catch((err) => log("tick_error", { level: "error", error: String(err.message ?? err) })));
    };
    if (m.userId) return answer(m);
    if (!account.token) return unanswered(UNREADABLE);
    // Reading a comment sends nothing: it is asked in dry run too.
    const p = meta
      .commentInfo(account.token, m.commentId, { accountId: account.id })
      .then((info) => (info?.userId ? answer({ ...info, mediaId: info.mediaId ?? m.mediaId }) : unanswered(UNREADABLE)))
      .catch((err) => {
        log("comment", { ...base, level: "warn", decision: "skip", reason: UNREADABLE, error: log.redact(String(err.message ?? err)).slice(0, 200) });
        try {
          unanswered(UNREADABLE);
        } catch {}
      })
      .finally(() => pendingChecks.delete(p));
    pendingChecks.add(p);
  }

  // The outgoing notification (webhook, Telegram) for a message that went out or would have. For any trigger but a
  // comment or a live comment, `comment` is null; the delivery is kept under the queue's id of the job. A failure here is logged and
  // never stops the queue: the message is already sent (or simulated).
  // `publicReply`: a mention answered with a public reply under the comment, not a private message.
  const notify = (job, account, dryRun, { publicReply = false } = {}) => {
    try {
      notifier?.enqueue(
        {
          event: dryRun ? "reply.dry_run" : "reply.sent",
          dry_run: dryRun,
          account: { id: account.id, username: account.username ?? null },
          rule: job.rule,
          trigger: job.trigger ?? "comment",
          public_reply: publicReply,
          commenter: { id: job.user_id, username: job.username ?? null },
          comment: byComment(job.trigger) ? { id: job.comment_id, text: job.text ?? null } : null,
          media_id: job.media_id ?? null,
          commented_at: new Date(job.created_at).toISOString(),
          replied_at: new Date(now()).toISOString(),
        },
        job.comment_id,
      );
    } catch (e) {
      log("notify", { level: "error", comment_id: job.comment_id, rule: job.rule, decision: "fail", reason: "not_queued", error: String(e.message ?? e).slice(0, 200) });
    }
  };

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
    // A test runs the automation as it is stored, switched on or not.
    const stored = job.test ? store.rule(job.rule_id) : null;
    const rule = job.test ? (stored ? parseRules([stored], { keepDisabled: true })[0] : null) : getRules().find((r) => r.name === job.rule);
    if (!rule) {
      store.markDone(job.comment_id, "failed", "rule removed");
      return log("dm", { ...base, decision: "fail", reason: "rule_removed" });
    }
    // A message, a story reply or a mention is answered by an ordinary message, inside the person's 24-hour window. A
    // made-up person from the simulator is never written to.
    const message = !byComment(job.trigger);
    const contact = message ? store.contactByUser(job.account_id, job.user_id) : null;
    if (message && !contact) {
      store.markDone(job.comment_id, "failed", "contact deleted");
      return log("dm", { ...base, decision: "fail", reason: "contact_deleted" });
    }
    if (message && now() - (contact.last_in_at ?? 0) > WINDOW_MS) {
      store.markDone(job.comment_id, "failed", "window_closed");
      return log("dm", { ...base, decision: "fail", reason: "window_closed" });
    }
    // The automation's steps, as they are published now: its first message is this one. A rule from a rules file
    // read by tests has none, and sends its message as before.
    const flow = flowFor(job);
    const first = flow?.first ?? null;
    const step = flow ? { ruleId: flow.ruleId, step: first.id } : null;
    // A rule can hold several messages: one is drawn for each comment, by weight. Only a comment gets a public reply.
    // {username}: the commenter's name from the webhook, or the contact's for a message. Filled before anything else,
    // and only while the message stays inside Instagram's limit; otherwise the placeholder goes.
    const who = message ? (contact?.username ?? job.username) : job.username;
    const drawn = pickVariant(first ? first.variants : rule.dmVariants, random);
    const dm = drawn && fitUsername(drawn, who, { chars: first?.buttons?.length ? TEXT_BUTTONS_MAX : Infinity });
    const drawnReply = job.trigger ? null : pickVariant(rule.publicVariants, random);
    const reply = drawnReply && fillUsername(drawnReply, job.username);
    // A run is kept when there is something after the first message: a next step, or a button that continues.
    const more = Boolean(first && (first.next || first.buttons.some((b) => b.kind === "continue")));
    // Dry run holds everything but a test: a test is the one way to send while it is on.
    if ((config.dryRun && !job.test) || contact?.simulated) {
      store.markDone(job.comment_id, "dry_run", null, { flow: step, at: now() });
      log("dm", { ...base, decision: "dry_run", would_send: dm && preview(rule, dm), would_reply: reply });
      // In a conversation the steps after it go on, kept as simulated too. A comment has no conversation to go on in.
      if (more && contact) {
        const id = store.startRun({ ruleId: flow.ruleId, version: flow.version, accountId: job.account_id, contactId: contact.id, userId: contact.user_id, commentId: job.comment_id, trigger: job.trigger, step: first.id, status: "sending", at: now(), dry: true, test: job.test });
        store.runMessage(store.run(id), { text: preview(rule, dm), status: "dry_run", rule: rule.name }, afterMessage(first, [], [first.id], now()), { now: now() });
      }
      return job.test ? undefined : notify(job, account, true);
    }
    const hold = holdOf(account.id);
    if (!account.token) {
      hold.until = now() + AUTH_HOLD_MS;
      return log("dm", { ...base, level: "error", decision: "wait", reason: "no_access_token" });
    }
    const text = withCountedLinks(job, rule, dm);
    // The run, made before the message so its buttons can name it. A retry finds the one it made before.
    const runId = more ? (store.runByComment(job.comment_id)?.id ?? store.startRun({ ruleId: flow.ruleId, version: flow.version, accountId: job.account_id, userId: job.user_id, commentId: job.comment_id, trigger: job.trigger, step: first.id, status: "sending", at: now(), test: job.test })) : null;
    const buttons = first ? buttonsOf(first, runId, job, rule) : [];
    // Taken before Meta is called, written down in its own transaction: if the service stops before the answer is
    // written, the next start finds it taken and never sends it again (see failClaims).
    if (!store.claimComment(job.comment_id, now())) return log("dm", { ...base, decision: "skip", reason: "claimed" });
    // A mention Instagram already refused to answer privately: only its public reply is tried again.
    if (job.trigger === "mention" && job.public_reply) return mentionInPublic(job, account, rule, base, runId);
    let sent;
    try {
      const body = buttons.length ? { text, buttons } : text;
      sent = message ? await meta.sendMessage(account.token, account.id, job.user_id, body) : await privateReplyWithButtons(account, job, body, base);
    } catch (e) {
      // A mention on another account's post: Instagram allows no private reply there, only a public one under it.
      if (job.trigger === "mention" && privateReplyRefused(e)) return mentionInPublic(job, account, rule, base, runId, e);
      // An ordinary message that timed out, lost its connection or got a gateway's error may have reached Meta: it is
      // never sent again. (A private reply to a comment keeps retrying: Meta refuses a second one for the same comment.)
      if (message && mayHaveArrived(e)) return mayHaveBeenSent(job, base, e, { step, runId });
      return onError(job, base, e, account, { step, runId });
    }
    // Meta took it: it is sent. What follows is bookkeeping; a local error there is logged, never a reason to send
    // the message again.
    hold.strikes = 0;
    try {
      // A message whose links were rewritten counts its person as having got a counted link.
      store.markSent(job.comment_id, now(), { linked: text !== dm || buttons.some((b) => b.counted), flow: step });
    } catch (e) {
      unrecordedDm.add(job.comment_id);
      log("dm", { ...base, level: "error", decision: "sent", reason: "not_recorded", error: String(e.message ?? e) });
    }
    inbox?.recordAutomationDm(job, sent, text);
    if (runId) {
      try {
        // The person, as Meta names them in its answer: the one the next steps write to.
        const who = store.contactByUser(job.account_id, sent.recipientId ?? job.user_id);
        store.moveRun(runId, who ? { contact_id: who.id, ...afterMessage(first, [], [first.id], now()) } : { status: "done", due_at: null, error: "no conversation" }, { now: now() });
      } catch (e) {
        log("run", { ...base, level: "error", decision: "not_recorded", error: String(e.message ?? e) });
      }
    }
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

  // A mention in a comment on another account's post: Instagram refuses the private reply (it only allows one for
  // comments on the account's own posts), so the automation's public reply goes under the comment instead, with the
  // mentions endpoint. Without a public reply (or without the post's id) the mention stays unanswered, with a note. The
  // row is marked first, so a retry goes straight to the public reply and the private one is never tried again. A
  // public reply Meta took is never posted again, and one whose send got no answer "may have been sent", as a message.
  // `refusal`: Meta's refusal of the private reply, the first time.
  async function mentionInPublic(job, account, rule, base, runId, refusal = null) {
    const hold = holdOf(account.id);
    if (refusal) {
      // Meta answered: no hold to grow.
      hold.strikes = 0;
      store.markPublicOnly(job.comment_id);
      log("dm", { ...base, decision: "public", reason: PRIVATE_NOT_ALLOWED, error: log.redact(String(refusal.message ?? refusal)).slice(0, 200) });
    }
    // No private message, so no conversation for the steps after it.
    if (runId) {
      try {
        store.moveRun(runId, { status: "done", due_at: null, error: "no conversation" }, { now: now() });
      } catch (e) {
        log("run", { ...base, level: "error", decision: "not_recorded", error: String(e.message ?? e) });
      }
    }
    const drawn = pickVariant(rule.publicVariants, random);
    if (!drawn || !/^\d{1,32}$/.test(String(job.media_id ?? ""))) {
      store.markDone(job.comment_id, "ignored", PRIVATE_NOT_ALLOWED);
      return log("public_reply", { ...base, trigger: "mention", decision: "skip", reason: drawn ? "no_post" : "no_public_reply" });
    }
    let reply;
    try {
      reply = await meta.mentionReply(account.token, account.id, { commentId: commentOf(job), mediaId: job.media_id, text: fillUsername(drawn, job.username) });
    } catch (e) {
      if (mayHaveArrived(e)) return mayHaveBeenSent(job, base, e);
      return onError(job, base, e, account);
    }
    // Meta took it: it is sent. What follows is bookkeeping, never a reason to post it again.
    hold.strikes = 0;
    try {
      store.markSent(job.comment_id, now(), { replyId: reply.id });
    } catch (e) {
      unrecordedPublic.set(job.comment_id, reply.id);
      log("public_reply", { ...base, level: "error", decision: "sent", reason: "not_recorded", error: String(e.message ?? e) });
    }
    try {
      if (!job.test) notify(job, account, false, { publicReply: true });
    } catch (e) {
      log("public_reply", { ...base, level: "error", decision: "sent", reason: "notify_failed", error: String(e.message ?? e) });
    }
    log("public_reply", { ...base, trigger: "mention", decision: "sent", reply_id: reply.id, attempts: job.attempts + 1 });
  }

  // Meta refused a reply tagged human agent: the app does not have that feature. The setting goes off at once, so no
  // other reply is tried with it, and Ajustes and the composer say why. Written to the history.
  function humanAgentRefused(error) {
    if (!config.humanAgent) return;
    config.humanAgent = false;
    store.setSetting("cfg:humanAgent", "false");
    store.setSetting("human_agent_refused", JSON.stringify({ at: now(), error: String(error).slice(0, 300) }));
    store.addEvent("settings.human_agent_refused", {}, null, now());
    log("settings", { level: "warn", decision: "changed", name: "HUMAN_AGENT", reason: "meta_refused" });
  }

  // A reply typed in the inbox. Simulated in dry run and for a simulated contact; refused once the person's window has
  // closed, whatever the page said when it was typed: 24 hours, or 7 days tagged human agent while that setting is on.
  // Only replies typed by a person go through here: automations never use the human agent tag.
  async function sendReply(m, account) {
    const base = { account_id: m.account_id, message: m.id };
    const contact = store.contact(m.contact_id);
    if (!contact) {
      store.replyDone(m.id, "failed", { error: "contact deleted" });
      return log("reply", { ...base, decision: "fail", reason: "contact_deleted" });
    }
    if (config.dryRun || contact.simulated) {
      store.replyDone(m.id, "dry_run");
      return log("reply", { ...base, decision: "dry_run" });
    }
    const window = replyWindow(contact, now(), Boolean(config.humanAgent));
    if (window.kind !== "standard" && window.kind !== "human_agent") {
      store.replyDone(m.id, "failed", { error: "window_closed" });
      return log("reply", { ...base, decision: "fail", reason: "window_closed" });
    }
    const tag = window.kind === "human_agent" ? "HUMAN_AGENT" : null;
    const hold = holdOf(account.id);
    if (!account.token) {
      hold.until = now() + AUTH_HOLD_MS;
      return log("reply", { ...base, level: "error", decision: "wait", reason: "no_access_token" });
    }
    // Taken before Meta is called, as a private reply is.
    if (!store.claimReply(m.id, now())) return log("reply", { ...base, decision: "skip", reason: "claimed" });
    let sent;
    try {
      sent = await meta.sendMessage(account.token, account.id, contact.user_id, m.text, tag ? { tag } : undefined);
    } catch (e) {
      const kind = classify(e);
      const error = log.redact(String(e.message ?? e)).slice(0, 300);
      if (mayHaveArrived(e)) {
        store.replyDone(m.id, "failed", { error: MAY_HAVE_BEEN_SENT });
        return log("reply", { ...base, level: "error", decision: "fail", reason: "may_have_been_sent", error });
      }
      if (tag && kind !== "auth" && tagRefused(e)) {
        humanAgentRefused(error);
        store.replyDone(m.id, "failed", { error: "human_agent_refused" });
        return log("reply", { ...base, level: "warn", decision: "fail", reason: "human_agent_refused", error });
      }
      if (kind === "auth") {
        hold.until = now() + AUTH_HOLD_MS;
        accounts.setTokenOk(account.id, false);
        store.unclaimReply(m.id);
        return log("reply", { ...base, level: "error", decision: "wait", reason: "token_invalid", error });
      }
      holdFor(hold, kind);
      const attempts = m.attempts + 1;
      if (giveUp(kind, attempts)) {
        store.replyDone(m.id, "failed", { error });
        return log("reply", { ...base, level: "error", decision: "fail", attempts, error });
      }
      store.replyRetry(m.id, attempts, now() + waitFor(kind, attempts), error);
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
    log("reply", { ...base, decision: "sent", attempts: m.attempts + 1, ...(tag ? { tag: "human_agent" } : {}) });
  }

  // A message whose send ended without an answer from Meta (a timeout, a dropped connection): it may have gone out, so
  // it is final, written down as such and never tried again.
  function mayHaveBeenSent(job, base, e, { step = null, runId = null } = {}) {
    const error = log.redact(String(e.message ?? e)).slice(0, 300);
    store.markDone(job.comment_id, "failed", MAY_HAVE_BEEN_SENT, { flow: step, at: now() });
    if (runId) store.moveRun(runId, { status: "failed", due_at: null, error: MAY_HAVE_BEEN_SENT }, { now: now() });
    return log("dm", { ...base, level: "error", decision: "fail", reason: "may_have_been_sent", error });
  }

  function onError(job, base, e, account, { step = null, runId = null } = {}) {
    const kind = classify(e);
    const error = log.redact(String(e.message ?? e));
    const hold = holdOf(account.id);
    if (kind === "auth") {
      // Not this comment's fault: it keeps its tries and waits for a working token.
      hold.until = now() + AUTH_HOLD_MS;
      accounts.setTokenOk(account.id, false);
      store.unclaimComment(job.comment_id);
      return log("dm", { ...base, level: "error", decision: "wait", reason: "token_invalid", error });
    }
    holdFor(hold, kind);
    const attempts = job.attempts + 1;
    if (giveUp(kind, attempts)) {
      store.markDone(job.comment_id, "failed", error, { flow: step, at: now() });
      if (runId) store.moveRun(runId, { status: "failed", due_at: null, error: error.slice(0, 300) }, { now: now() });
      return log("dm", { ...base, level: "error", decision: "fail", reason: kind === "fatal" ? "meta_refused" : "too_many_attempts", attempts, error });
    }
    const wait = waitFor(kind, attempts);
    store.retryLater(job.comment_id, attempts, now() + wait, error);
    log("dm", { ...base, level: kind === "blocked" ? "error" : "warn", decision: "retry", reason: kind, attempts, retry_in_s: Math.round(wait / 1000), ...(kind === "hold" || kind === "blocked" ? { hold_until: new Date(hold.until).toISOString() } : {}), error });
  }

  // The comment a private reply goes to: a mention's row keeps it after "n:".
  const commentOf = (job) => (job.trigger === "mention" && String(job.comment_id).startsWith("n:") ? String(job.comment_id).slice(2) : job.comment_id);

  // ---------- an automation's steps ----------
  // The published steps of the automation that set this job off, when it has them and they start with a message.
  function flowFor(job) {
    if (!job.rule_id) return null;
    const r = store.rule(job.rule_id);
    if (!r?.flow_version) return null;
    const graph = store.flowVersion(r.id, r.flow_version);
    const first = firstMessage(graph);
    return first ? { ruleId: r.id, version: r.flow_version, graph, first } : null;
  }
  // A message's buttons as the send API takes them: a link (counted, when the automation counts clicks) or a payload
  // that names the run, the message and the button. Without a run (dry run, a test without one) a continue button has
  // nowhere to go and is left out.
  function buttonsOf(step, runId, job, rule) {
    return step.buttons
      .filter((b) => b.title && (b.kind === "link" ? b.url : runId))
      .map((b) => {
        if (b.kind !== "link") return { title: b.title, payload: payloadOf(runId, step.id, b.id) };
        const url = withCountedLinks(job, rule, b.url);
        return { title: b.title, url, counted: url !== b.url };
      });
  }
  // A private reply with buttons. Meta documents only text for private replies; when it refuses the buttons, the
  // message goes as text, with the links of its link buttons written under it, and the log says so.
  async function privateReplyWithButtons(account, job, body, base) {
    if (typeof body === "string") return meta.privateReply(account.token, account.id, commentOf(job), body);
    try {
      return await meta.privateReply(account.token, account.id, commentOf(job), body);
    } catch (e) {
      if (!(e instanceof MetaError) || e.status !== 400 || classify(e) !== "fatal" || privateReplyRefused(e)) throw e;
      log("dm", { ...base, level: "warn", decision: "retry", reason: "buttons_refused", error: log.redact(String(e.message ?? e)).slice(0, 200) });
      const links = body.buttons.filter((b) => b.url).map((b) => `${b.title}: ${b.url}`);
      return meta.privateReply(account.token, account.id, commentOf(job), [body.text, ...links].join("\n"));
    }
  }
  // Whether a run still has a button to wait for: a continue button of a message it sent, not tapped yet.
  const openButtons = (graph, sentSteps, taps) =>
    sentSteps.some((sid) => graph.steps.find((s) => s.id === sid)?.buttons?.some((b) => b.kind === "continue" && b.next && !taps.includes(`${sid}.${b.id}`)));
  // Where a run goes after a message: its next step now, or, with nothing after it, waiting for a tap or done.
  function afterMessage(step, taps, sentSteps, at, graph = null) {
    if (step.next) return { step: step.next, status: "active", due_at: at, last_sent_at: at, sent_steps: sentSteps, attempts: 0 };
    const open = graph ? openButtons(graph, sentSteps, taps) : step.buttons.some((b) => b.kind === "continue" && b.next);
    return { step: null, status: open ? "waiting" : "done", due_at: open ? at + TAP_WAIT_MS : null, last_sent_at: at, sent_steps: sentSteps, attempts: 0 };
  }
  // What a condition asks, about this run and its person.
  // `pending`: tags this turn put on or took off, not written yet: they count already.
  function conditionHolds(cond, run, contact, pending = []) {
    if (cond.test === "tapped") return cond.button ? run.taps.includes(cond.button) : run.taps.length > 0;
    if (cond.test === "clicked") return store.linkClicked(run.comment_id);
    if (cond.test === "replied") return Boolean(contact) && store.repliedSince(contact.id, run.started_at);
    if (cond.test === "tag") {
      if (!contact || !cond.tag) return false;
      const key = cond.tag.toLocaleLowerCase();
      const last = pending.findLast((t) => t.name.toLocaleLowerCase() === key);
      return last ? last.action === "add" : store.contactHasTag(contact.id, cond.tag);
    }
    return false;
  }

  // A run whose step is due: it goes through the steps that send nothing (a condition, a split, a tag) at once, stops
  // at a wait until it is due, and sends at most one message per turn.
  async function stepRun(run) {
    const base = { account_id: run.account_id, run: run.id, rule_id: run.rule_id };
    const at = now();
    const end = (status, extra = {}, opts = {}) => store.moveRun(run.id, { status, due_at: null, ...extra }, { now: at, ...opts });
    const rule = store.rule(run.rule_id);
    // Archived, deleted or switched off: the run stops where it is. A test run goes on while its automation is off, as
    // the test itself does.
    if (!rule || rule.archived_at || (!rule.enabled && !run.test)) {
      end("stopped");
      return log("run", { ...base, decision: "stop", reason: rule && !rule.archived_at ? "rule_off" : "rule_gone" });
    }
    if (run.status === "waiting") {
      end("done");
      return log("run", { ...base, decision: "done", reason: "no_tap" });
    }
    const graph = store.flowVersion(run.rule_id, run.version);
    if (!graph) {
      end("failed", { error: "version gone" });
      return log("run", { ...base, level: "warn", decision: "fail", reason: "version_gone" });
    }
    const byId = new Map(graph.steps.map((s) => [s.id, s]));
    const contact = run.contact_id ? store.contact(run.contact_id) : null;
    const bumps = [];
    const tags = [];
    let cur = run.step;
    for (let i = 0; i <= MAX_STEPS; i++) {
      const s = cur ? byId.get(cur) : null;
      if (!s) {
        const open = openButtons(graph, run.sent_steps, run.taps);
        store.moveRun(run.id, { step: null, status: open ? "waiting" : "done", due_at: open ? (run.last_sent_at ?? at) + TAP_WAIT_MS : null }, { bumps, tags, now: at });
        return log("run", { ...base, decision: open ? "wait_tap" : "done" });
      }
      if (s.type === "message") {
        if (bumps.length || tags.length || cur !== run.step) store.moveRun(run.id, { step: s.id }, { bumps, tags, now: at });
        return sendStep(store.run(run.id), s, graph, rule);
      }
      bumps.push([s.id, "reached"]);
      if (s.type === "wait") {
        store.moveRun(run.id, { step: s.next, status: "active", due_at: at + s.minutes * 60_000 }, { bumps, tags, now: at });
        return log("run", { ...base, decision: "wait", step: s.id, minutes: s.minutes });
      }
      if (s.type === "condition") {
        const yes = conditionHolds(s, run, contact, tags);
        bumps.push([s.id, yes ? "yes" : "no"]);
        cur = yes ? s.yes : s.no;
      } else if (s.type === "split") {
        const k = pickIndex(s.paths.map((p) => p.weight), random);
        bumps.push([s.id, `path${k}`]);
        cur = s.paths[k].next;
      } else if (s.type === "tag") {
        if (contact && s.tag) {
          tags.push({ action: s.action, name: s.tag });
          bumps.push([s.id, "tagged"]);
        }
        cur = s.next;
      } else cur = s.next;
    }
    end("failed", { error: "too many steps" }, { bumps, tags });
  }

  // One message of a run, after the first: only inside the person's 24-hour window, checked now. Outside it the run
  // ends as "too late".
  async function sendStep(run, s, graph, rule) {
    const base = { account_id: run.account_id, run: run.id, rule_id: run.rule_id, step: s.id };
    const at = now();
    const contact = run.contact_id ? store.contact(run.contact_id) : null;
    const account = run.account_id ? accounts.get(run.account_id) : null;
    if (!contact || !account) {
      store.moveRun(run.id, { status: "failed", due_at: null, error: contact ? "account removed" : "contact deleted" }, { bumps: [[s.id, "reached"], [s.id, "failed"]], now: at });
      return log("run", { ...base, decision: "fail", reason: contact ? "account_removed" : "contact_deleted" });
    }
    if (at - (contact.last_in_at ?? 0) > WINDOW_MS) {
      store.moveRun(run.id, { status: "too_late", due_at: null }, { bumps: [[s.id, "reached"], [s.id, "too_late"]], now: at });
      return log("run", { ...base, decision: "too_late", reason: "window_closed" });
    }
    const parsed = getRules().find((r) => r.id === rule.id) ?? { trackClicks: rule.track_clicks, name: rule.name };
    const job = { comment_id: run.comment_id ?? `r:${run.id}`, rule_id: run.rule_id, rule: rule.name, account_id: run.account_id, user_id: contact.user_id };
    const variant = fitUsername(pickVariant(s.variants, random), contact.username, { chars: s.buttons?.length ? TEXT_BUTTONS_MAX : Infinity });
    const sentSteps = [...new Set([...run.sent_steps, s.id])];
    const after = afterMessage(s, run.taps, sentSteps, at, graph);
    if (run.dry || (config.dryRun && !run.test) || contact.simulated) {
      store.runMessage(run, { text: preview(parsed, variant), status: "dry_run", rule: rule.name }, after, { bumps: [[s.id, "reached"], [s.id, "dry_run"]], now: at });
      return log("run", { ...base, decision: "dry_run" });
    }
    const hold = holdOf(account.id);
    if (!account.token) {
      hold.until = at + AUTH_HOLD_MS;
      return log("run", { ...base, level: "error", decision: "wait", reason: "no_access_token" });
    }
    // The run is taken for this message before Meta is called: while it is "sending" nothing else picks it, and only
    // the run as it was read here can take it (a tap since then moved it on).
    const claimed = store.claimRun(run.id, run.rev, at);
    if (!claimed) return log("run", { ...base, decision: "skip", reason: "moved" });
    const text = withCountedLinks(job, parsed, variant);
    const buttons = buttonsOf(s, run.id, job, parsed);
    // Back to "active" for another try later; or ended.
    const release = (fields, bumps = []) => store.moveRun(run.id, { status: "active", ...fields }, { bumps, now: now(), expectRev: claimed.rev });
    let sent;
    try {
      sent = await meta.sendMessage(account.token, account.id, contact.user_id, buttons.length ? { text, buttons } : text);
    } catch (e) {
      const kind = classify(e);
      const error = log.redact(String(e.message ?? e)).slice(0, 300);
      // No answer from Meta, or a gateway's error: it may have gone out, so it is never sent again.
      if (mayHaveArrived(e)) {
        release({ status: "failed", due_at: null, error: MAY_HAVE_BEEN_SENT }, [[s.id, "reached"], [s.id, "failed"]]);
        return log("run", { ...base, level: "error", decision: "fail", reason: "may_have_been_sent", error });
      }
      if (kind === "auth") {
        hold.until = now() + AUTH_HOLD_MS;
        accounts.setTokenOk(account.id, false);
        release({ due_at: now() + AUTH_HOLD_MS });
        return log("run", { ...base, level: "error", decision: "wait", reason: "token_invalid", error });
      }
      holdFor(hold, kind);
      const attempts = run.attempts + 1;
      if (giveUp(kind, attempts)) {
        release({ status: "failed", due_at: null, attempts, error }, [[s.id, "reached"], [s.id, "failed"]]);
        return log("run", { ...base, level: "error", decision: "fail", attempts, error });
      }
      release({ attempts, error, due_at: now() + waitFor(kind, attempts) });
      return log("run", { ...base, level: "warn", decision: "retry", reason: kind, attempts, error });
    }
    // Meta took it: it is sent. If writing it down fails, the next turn only writes it down; it is never sent again.
    hold.strikes = 0;
    const record = [claimed, { mid: sent.messageId, text, status: "sent", rule: rule.name }, { ...after, last_sent_at: now() }, { bumps: [[s.id, "reached"], [s.id, "sent"]], now: now() }];
    try {
      store.runMessage(...record);
    } catch (e) {
      unrecordedRun.set(run.id, record);
      log("run", { ...base, level: "error", decision: "sent", reason: "not_recorded", error: String(e.message ?? e) });
    }
    log("run", { ...base, decision: "sent", message_id: sent.messageId });
  }

  // A tap on a continue button: the run of that message goes down that button's way, whatever it was doing (a wait
  // is left). Each button is followed once per run. The tap itself is a message in, so it opened the window.
  function onPostback(e) {
    const p = readPayload(e.payload);
    if (!p) return false;
    const run = store.run(p.runId);
    const contact = run?.contact_id ? store.contact(run.contact_id) : null;
    const base = { account_id: e.accountId, run: p.runId };
    // Only a run still going: a finished, stopped, failed or too late one is never brought back by a tap. Nor is one of
    // an automation switched off, archived or deleted since (a test run goes on while it is off).
    const rule = run ? store.rule(run.rule_id) : null;
    if (!run || !contact || run.account_id !== String(e.accountId) || contact.user_id !== String(e.userId) || !["active", "waiting", "sending"].includes(run.status) || !rule || rule.archived_at || (!rule.enabled && !run.test)) {
      log("postback", { ...base, decision: "skip", reason: "no_run" });
      return false;
    }
    const graph = store.flowVersion(run.rule_id, run.version);
    const step = graph?.steps.find((s) => s.id === p.stepId && s.type === "message");
    const button = step?.buttons.find((b) => b.id === p.buttonId && b.kind === "continue");
    const key = `${p.stepId}.${p.buttonId}`;
    if (!button || !run.sent_steps.includes(p.stepId) || run.taps.includes(key)) {
      log("postback", { ...base, decision: "skip", reason: button ? "already_tapped" : "no_button" });
      return false;
    }
    const fields = { taps: [...run.taps, key], ...(button.next ? { step: button.next, status: "active", due_at: now(), attempts: 0 } : {}) };
    // Only over the run as read here: a run that moved in between is read again by the next delivery of the tap.
    if (!store.moveRun(run.id, fields, { bumps: [[p.stepId, `tapped:${p.buttonId}`]], now: now(), expectRev: run.rev })) {
      log("postback", { ...base, decision: "skip", reason: "moved" });
      return false;
    }
    log("postback", { ...base, decision: "tapped", step: p.stepId, button: p.buttonId });
    if (button.next) setImmediate(() => tick().catch((err) => log("tick_error", { level: "error", error: String(err.message ?? err) })));
    return true;
  }

  // The accounts that cannot send right now: held by Meta, or at the hour's budget. `held`: only the ones Meta holds.
  function blocked() {
    const out = [];
    const held = [];
    for (const a of accounts.list()) {
      if (holdOf(a.id).until > now()) {
        out.push(a.id);
        held.push(a.id);
        continue;
      }
      if (config.dryRun) continue;
      if (store.sentSince(now() - HOUR, a.id) >= config.hourlyBudget) {
        if (!overBudget.has(a.id)) log("queue", { level: "warn", account_id: a.id, decision: "wait", reason: "hourly_budget_reached", budget: config.hourlyBudget, queued: store.queued(a.id) });
        overBudget.add(a.id);
        out.push(a.id);
      } else overBudget.delete(a.id);
    }
    out.held = held;
    return out;
  }

  // Sends what is due, oldest first, one at a time, each account inside its own budget. Safe to call often.
  // Messages Meta took whose bookkeeping failed (the database was busy or gone): written down now, never sent again.
  function recordLate() {
    for (const [id, replyId] of unrecordedPublic) {
      try {
        store.markSent(id, now(), { replyId });
        unrecordedPublic.delete(id);
        log("public_reply", { comment_id: id, decision: "sent", reason: "recorded_late" });
      } catch {}
    }
    for (const id of unrecordedDm) {
      try {
        store.markSent(id, now());
        unrecordedDm.delete(id);
        log("dm", { comment_id: id, decision: "sent", reason: "recorded_late" });
      } catch {}
    }
    for (const [id, fields] of unrecordedReply) {
      try {
        store.replyDone(id, "sent", fields);
        unrecordedReply.delete(id);
        log("reply", { message: id, decision: "sent", reason: "recorded_late" });
      } catch {}
    }
  }
  // Private replies and inbox replies still taken for sending when no send is going on here: the service stopped (or
  // the database failed) between calling Meta and writing down its answer. They may have gone out, so they end as
  // "may have been sent" and are never sent again. Runs at the start of every turn, so also on the first one after a
  // start.
  function failClaims() {
    recordLate();
    let comments = 0;
    let replies = 0;
    for (const row of store.claimedComments()) {
      if (unrecordedDm.has(row.comment_id) || unrecordedPublic.has(row.comment_id)) continue;
      store.markDone(row.comment_id, "failed", MAY_HAVE_BEEN_SENT, { at: now() });
      const run = store.runByComment(row.comment_id);
      if (run && run.status === "sending") store.moveRun(run.id, { status: "failed", due_at: null, error: MAY_HAVE_BEEN_SENT }, { now: now() });
      comments++;
    }
    for (const row of store.claimedReplies()) {
      if (unrecordedReply.has(row.id)) continue;
      store.replyDone(row.id, "failed", { error: MAY_HAVE_BEEN_SENT });
      replies++;
    }
    if (comments || replies) log("queue", { level: "warn", decision: "fail", reason: "may_have_been_sent", comments, replies });
    return comments + replies;
  }

  async function tick() {
    if (running || stopping) return;
    running = true;
    turnStarted = now();
    let done;
    turn = new Promise((r) => (done = r));
    try {
      failClaims();
      // Each run takes one turn per tick at most, so it sends one message per tick at most.
      const seenRuns = new Set();
      // Step messages Meta took whose bookkeeping failed: written down now, never sent again.
      for (const [id, record] of unrecordedRun) {
        try {
          store.runMessage(...record);
          unrecordedRun.delete(id);
          log("run", { run: id, decision: "sent", reason: "recorded_late" });
        } catch {}
      }
      // A run taken for sending and never written down (the service stopped in between) may have been sent: given up.
      const stale = store.failStaleClaims(now() - CLAIM_STALE_MS, [...unrecordedRun.keys()]);
      if (stale) log("run", { decision: "fail", reason: "may_have_been_sent", runs: stale });
      const expired = store.expire(now() - REPLY_WINDOW_MS, now() - WINDOW_MS);
      if (expired) log("queue", { decision: "expire", reason: "older_than_7_days", comments: expired });
      await askToWrite();
      for (;;) {
        if (stopping) break;
        const stop = blocked();
        // A person who wrote because a public reply asked them to started the conversation: the hourly budget of private
        // replies does not hold their message back, only Meta's own holds do.
        const job = store.nextDue(now(), stop) ?? store.nextAskedDue(now(), stop.held);
        // A reply typed in the inbox shares the queue and the hourly budget: the older of the two goes first.
        const reply = store.nextReplyDue(now(), stop);
        if (reply && (!job || reply.at < job.created_at)) {
          const account = accounts.get(reply.account_id);
          if (!account) store.replyDone(reply.id, "failed", { error: "account removed" });
          else await sendReply(reply, account);
          if (config.sendGapMs > 0 && !config.dryRun) await sleep(config.sendGapMs);
          continue;
        }
        if (!job) {
          // Then the runs: steps due now, after what came in.
          const run = store.nextRunDue(now(), stop, [...seenRuns]);
          if (!run) break;
          seenRuns.add(run.id);
          await stepRun(run);
          continue;
        }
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
      turn = null;
      turnStarted = null;
      lastTick = now();
      done();
    }
    if (!stopping) notifier?.kick();
  }

  // A clean stop: no new turn, and the running one ends after the message it is sending. Resolves true once it has, or
  // false after `ms` (the message then stays taken, and the next start marks it "may have been sent").
  async function stop(ms = 20_000) {
    stopping = true;
    if (!turn) return true;
    let timer;
    const out = await Promise.race([turn.then(() => true), new Promise((r) => (timer = setTimeout(() => r(false), ms)))]);
    clearTimeout(timer);
    return out;
  }

  return {
    ingest,
    fromMessage,
    askToWrite,
    // Resolves once the checks of "the next post" asked for so far have ended (for tests and a clean stop).
    settled: () => Promise.all([...pendingChecks]),
    runTest,
    onPostback,
    stepRun,
    decide,
    preview,
    tick,
    stop,
    failClaims,
    lastTick: () => lastTick,
    turnStarted: () => turnStarted,
    // When the oldest message that could go out now was due, or null: neither held by Meta nor over the hourly budget.
    oldestDue: () => store.oldestDue(now(), blocked()),
    heldUntil: (accountId = null) => (accountId === null ? Math.max(0, ...[...holds.values()].map((h) => h.until)) : holdOf(accountId).until),
    // Kept for the single-account callers: true while every stored token works.
    state: {
      get tokenOk() {
        return accounts.list().every((a) => !a.token || a.token_ok);
      },
    },
  };
}

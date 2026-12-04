import { randomBytes } from "node:crypto";
import { parseMessaging } from "./messages.js";

const DAY = 24 * 60 * 60 * 1000;
// Instagram's human agent rule: a reply written by a person may go up to 7 days after the person's last message,
// tagged HUMAN_AGENT. The app needs the Human Agent feature approved by Meta. Automations never use it.
// https://developers.facebook.com/docs/features-reference/human-agent
export const HUMAN_AGENT_MS = 7 * DAY;
// Instagram's limit for a text message: 1000 bytes of UTF-8.
export const REPLY_MAX_BYTES = 1000;
export const replyTooLong = (text) => Buffer.byteLength(String(text), "utf8") > REPLY_MAX_BYTES;
// A message typed in a form, as it is kept and sent: its line breaks as "\n" (a browser sends "\r\n"), every space
// and empty line inside it as typed, only the whitespace around the whole message taken off.
export const typedText = (v) => String(v ?? "").replace(/\r\n?/g, "\n").trim();
// The webhook fields an account is subscribed to (POST /<account>/subscribed_apps). Meta refuses message_echoes
// there: it is not one of the fields that call takes, so it is only switched on for the app (APP_FIELDS).
// Reactions (message_reactions) and edits (message_edit) are asked for too; an app that refuses those two still gets
// the rest, and failing that its comments.
// Comments on live videos (live_comments) and mentions of the account in a post or a comment (mentions) are asked for
// with every set: an app that refuses one of them keeps the other and everything else. Meta's table has no "mentions"
// field for Instagram login (mentions come inside "comments" there), so such an app may refuse it.
// https://developers.facebook.com/documentation/instagram-platform/webhooks/fields
export const EXTRA_FIELDS = ["live_comments", "mentions"];
const withExtras = (list, extras = EXTRA_FIELDS) => ["comments", ...extras, ...list.split(",").filter((f) => f !== "comments")].join(",");
const BASE_ALL = "comments,messages,messaging_seen,messaging_postbacks,message_reactions,message_edit";
const BASE_MESSAGES = "comments,messages,messaging_seen,messaging_postbacks";
export const FIELDS = withExtras(BASE_ALL);
export const FIELDS_MESSAGES = withExtras(BASE_MESSAGES);
export const FIELDS_COMMENTS = "comments";
// Every set tried, biggest first: with both extra fields, with one, with none, at each of the three levels.
const extraSets = [EXTRA_FIELDS, ["live_comments"], ["mentions"], []];
export const FIELD_SETS = [BASE_ALL, BASE_MESSAGES, FIELDS_COMMENTS].flatMap((base) => extraSets.map((x) => withExtras(base, x)));
// The fields `set-webhook` switches on for the app itself. Echoes are the account's own messages, sent from here or
// from the Instagram app; without them a reply typed in the app does not show in the inbox.
export const APP_FIELDS = withExtras("comments,messages,message_echoes,messaging_seen,messaging_postbacks,message_reactions,message_edit");
export const APP_FIELDS_MESSAGES = withExtras("comments,messages,message_echoes,messaging_seen,messaging_postbacks");
// The field a refusal names, when Meta's words say which one ("Param subscribed_fields[2] must be one of ...",
// "Param fields[2] ... got "message_echoes""), or null. `fields`: the list that was asked for.
export function refusedField(fields, error) {
  const text = String(error ?? "");
  const list = String(fields).split(",");
  const got = text.match(/got \\?"([a-z_]{1,40})\\?"/)?.[1];
  if (got && list.includes(got)) return got;
  const i = text.match(/fields\[(\d{1,2})\]/)?.[1];
  return i != null && Number(i) < list.length ? list[Number(i)] : null;
}
// The next set to try after one was refused: the first smaller one that has none of the fields Meta named.
export function nextFieldSet(sets, tried, named) {
  return sets.find((f) => !tried.has(f) && !f.split(",").some((n) => named.has(n))) ?? null;
}
// What an account's subscription has: messages, reactions and edits, and each extra field.
export const subscriptionOf = (fields) => {
  const list = String(fields ?? "").split(",").filter(Boolean);
  return { comments: list.includes("comments"), messages: list.includes("messages"), extras: list.includes("message_reactions"), live: list.includes("live_comments"), mentions: list.includes("mentions") };
};
// A reply typed in the panel that failed for good may be sent again by its user, unless its error says it may have
// gone out (processor.js: MAY_HAVE_BEEN_SENT) or there is nobody to send it to any more.
export const RETRY_UNSAFE = ["may_have_been_sent", "contact deleted", "account removed"];
export const retryable = (m) => Boolean(m) && m.direction === "out" && m.source === "manual" && m.status === "failed" && !m.claimed_at && !RETRY_UNSAFE.includes(m.error ?? "");
// The setting that holds when the last messaging event arrived (see heard()).
export const WEBHOOK_SEEN = "inbox_webhook_at";

// Which rule lets a reply typed in the inbox go out now, and for how long. `humanAgent`: the setting. { kind, left }:
// "standard" inside 24 hours of the person's last message; "human_agent" from then up to 7 days, when the setting is
// on; "closed" after that; "never" when the person has not written.
export function replyWindow(contact, now, humanAgent) {
  if (!contact?.last_in_at) return { kind: "never", left: 0 };
  const age = now - contact.last_in_at;
  if (age < DAY) return { kind: "standard", left: Math.max(0, DAY - age), age };
  if (humanAgent && age < HUMAN_AGENT_MS) return { kind: "human_agent", left: HUMAN_AGENT_MS - age, age };
  return { kind: "closed", left: 0, age };
}

// Direct messages: what arrives by webhook goes into contacts and messages; usernames are asked for afterwards,
// never while a webhook waits.
export function createInbox({ store, accounts, meta, config, log, now = Date.now }) {
  // What a new incoming message may set off (the processor's fromMessage), set once both exist.
  let onMessage = () => false;
  // Whether a message is a test code (see testcodes.js), and what runs the test.
  let testCodes = { check: () => null };
  let onTest = () => false;
  // A tap on a button of an automation's message: the run it belongs to moves on.
  let onPostback = () => false;
  // An account here, and connected through the app that signed the delivery.
  const accountFor = (id, appId) => {
    const a = accounts.get(id);
    if (!a) return null;
    if (appId !== null && a.app_id != null && a.app_id !== appId) return null;
    return a;
  };

  // When Meta last delivered a messaging event for an account here: the empty inbox says when none ever came. Written
  // at most once a minute.
  let heardAt = 0;
  const heard = () => {
    if (now() - heardAt < 60_000) return;
    heardAt = now();
    store.setSetting(WEBHOOK_SEEN, String(heardAt));
  };

  // A delivery of the messaging webhooks. Returns how many events changed something.
  function ingest(payload, { appId = null } = {}) {
    let changed = 0;
    for (const e of parseMessaging(payload, now())) {
      const base = { account_id: e.accountId, user_id: e.userId, kind: e.type };
      if (!accountFor(e.accountId, appId)) {
        log("dm_in", { ...base, decision: "skip", reason: "unknown_account" });
        continue;
      }
      heard();
      if (e.type === "deleted") {
        if (store.unsendMessage(e.accountId, e.userId, e.mid, now())) changed++;
        continue;
      }
      // A reaction or an edit changes a message already there: nothing new, nothing unread, nothing set off.
      if (e.type === "reaction") {
        const done = store.reactTo(e.accountId, e.userId, e.mid, e.reaction, e.emoji, now());
        log("dm_reaction", { ...base, decision: done ? (e.reaction ? "stored" : "removed") : "skip", ...(done ? {} : { reason: "no_message" }) });
        if (done) changed++;
        continue;
      }
      if (e.type === "edit") {
        const done = store.editMessage(e.accountId, e.userId, e.mid, e.text, now());
        log("dm_edit", { ...base, decision: done ? "stored" : "skip", ...(done ? {} : { reason: "no_message" }) });
        if (done) changed++;
        continue;
      }
      if (e.type === "seen") {
        const n = store.markSeen(e.accountId, e.userId, e.mid, e.at);
        if (n) log("dm_seen", { ...base, messages: n });
        changed += n ? 1 : 0;
        continue;
      }
      const out = e.type === "echo";
      // Whether the person had never written before this message: a "first message only" automation needs it.
      const first = !out && !store.contactByUser(e.accountId, e.userId)?.last_in_at;
      // A test code is kept in the conversation like any message, out of the figures, and sets off its test alone.
      const test = e.type === "message" ? testOf(e) : null;
      // Our own message coming back as an echo has the id we stored when it went out: it is not stored twice.
      const id = store.addMessage({ accountId: e.accountId, userId: e.userId, mid: e.mid, direction: out ? "out" : "in", kind: e.kind, text: e.text, at: e.at, source: out ? "instagram" : null, status: out ? "sent" : null, test: Boolean(test?.match) });
      if (id === null) {
        log("dm_in", { ...base, decision: "skip", reason: "duplicate_delivery" });
        continue;
      }
      changed++;
      log("dm_in", { ...base, decision: "stored", message_kind: e.kind });
      // Somebody answered from the Instagram app: the person's automation runs stop there. Not while a message of
      // theirs is going out, whose echo this most likely is.
      if (out) {
        const c = store.contactByUser(e.accountId, e.userId);
        const stopped = c ? store.stopRunsOf(c.id, now(), { exceptSending: true }) : 0;
        if (stopped) log("run", { account_id: e.accountId, decision: "stop", reason: "manual_reply", runs: stopped });
      }
      if (test?.match) tested(e, test);
      else if (e.type === "message" && !test?.locked) triggered(e, first);
      else if (e.type === "postback") tapped(e);
    }
    if (changed) setImmediate(() => fillUsernames().catch((err) => log("username_failed", { level: "warn", error: String(err.message ?? err) })));
    return changed;
  }

  // An automation set off by a message: a failure there is logged, never a reason to lose the message itself.
  function triggered(e, first, extra = {}) {
    try {
      onMessage(e, { first, ...extra });
    } catch (err) {
      log("message_trigger", { level: "error", account_id: e.accountId, decision: "fail", error: String(err.message ?? err) });
    }
  }

  function tapped(e) {
    try {
      onPostback(e);
    } catch (err) {
      log("postback", { level: "error", account_id: e.accountId, decision: "fail", error: String(err.message ?? err) });
    }
  }

  function testOf(e) {
    try {
      return testCodes.check(e);
    } catch (err) {
      log("test_run", { level: "error", account_id: e.accountId, decision: "fail", error: String(err.message ?? err) });
      return null;
    }
  }
  function tested(e, test) {
    try {
      onTest(e, test);
    } catch (err) {
      log("test_run", { level: "error", account_id: e.accountId, decision: "fail", error: String(err.message ?? err) });
    }
  }

  // Usernames, a few at a time and once a day at most per contact. Never while a webhook waits.
  let filling = false;
  async function fillUsernames() {
    if (filling || config.dryRun) return;
    filling = true;
    try {
      for (const c of store.contactsWithoutUsername(now() - DAY)) {
        const a = accounts.get(c.account_id);
        store.setContactUsername(c.id, null, now());
        if (!a?.token) continue;
        try {
          const username = await meta.userProfile(a.token, c.user_id);
          if (username) store.setContactUsername(c.id, username, now());
        } catch (err) {
          log("username_failed", { level: "warn", account_id: c.account_id, error: log.redact(String(err.message ?? err)) });
        }
      }
    } finally {
      filling = false;
    }
  }

  // A private reply that went out is the start of a conversation: it goes in the same thread as anything the
  // person writes later. Meta's answer names the person; without it, the commenter's id is used.
  function recordAutomationDm(job, sent, text) {
    try {
      const id = store.addMessage({ accountId: job.account_id, userId: sent.recipientId ?? job.user_id, username: job.username ?? null, mid: sent.messageId, direction: "out", kind: "text", text, at: now(), source: "automation", ruleId: job.rule_id ?? 0, rule: job.rule ?? "", trigger: job.trigger ?? null, status: "sent", test: Boolean(job.test) });
      // Its echo came in first: that row is this message.
      if (id === null && sent.messageId) store.claimEcho(job.account_id, sent.messageId, { ruleId: job.rule_id ?? 0, rule: job.rule ?? "" });
    } catch (err) {
      log("dm_out", { level: "warn", comment_id: job.comment_id, decision: "not_recorded", error: String(err.message ?? err) });
    }
  }

  // A reply typed in the panel, queued like the private replies. `who`: the panel user, for the message.
  // Somebody answering by hand takes over: the person's automation runs that are going stop.
  const queueReply = (contact, text, who) => {
    const id = store.addMessage({ accountId: contact.account_id, userId: contact.user_id, direction: "out", kind: "text", text, at: now(), source: "manual", sentBy: who, status: "queued" });
    const stopped = store.stopRunsOf(contact.id, now());
    if (stopped) log("run", { account_id: contact.account_id, decision: "stop", reason: "manual_reply", runs: stopped });
    return id;
  };

  // The simulator's incoming message: stored as a real one, from a made-up person, marked simulated. A reply to it is
  // never sent.
  function simulate({ accountId, username, text }) {
    const userId = `9${String(parseInt(randomBytes(6).toString("hex"), 16)).padStart(15, "0").slice(0, 15)}`;
    const at = now();
    const mid = `sim-${randomBytes(12).toString("hex")}`;
    const body = String(text).slice(0, 2000);
    store.addMessage({ accountId, userId, username: username || null, mid, direction: "in", kind: "text", text: body, at, simulated: true });
    // It sets off the automations as a real one would; what they answer is simulated, never sent.
    triggered({ type: "message", accountId, userId, mid, kind: "text", text: body, at }, true);
    return store.contactByUser(accountId, userId);
  }

  // Each account told to send its comments and messages here. An account whose app does not have the message fields
  // ticked yet keeps at least its comments. Nothing here stops the service: what failed is shown under Accounts.
  // A refusal that names a field drops that field from every set tried after it; one that names none goes to the next
  // smaller set.
  async function subscribe(account) {
    let error = null;
    const tried = new Set();
    const named = new Set();
    let fields = FIELDS;
    while (fields) {
      tried.add(fields);
      try {
        await meta.subscribeAccount(account.token, account.id, fields);
        store.setSubscription(account.id, fields, error, now());
        // Without reactions, edits, live comments or mentions the inbox still works: only the comments without the
        // messages count as a failure here.
        return fields.split(",").includes("messages");
      } catch (err) {
        const why = log.redact(String(err.message ?? err)).slice(0, 300);
        error ??= why;
        const refused = refusedField(fields, why);
        if (refused && refused !== "comments") named.add(refused);
        const next = nextFieldSet(FIELD_SETS, tried, named);
        if (!next) store.setSubscription(account.id, null, why, now());
        else log("subscribe", { level: "warn", account_id: account.id, decision: "fallback", fields: next, ...(refused ? { refused } : {}), error: why });
        fields = next;
      }
    }
    return false;
  }
  // At start: the accounts not subscribed to every field yet. Asking again is harmless.
  async function resubscribe() {
    for (const a of accounts.list()) if (a.token && a.subscribed_fields !== FIELDS) await subscribe(a);
  }

  return { setTrigger: (fn) => (onMessage = fn), setPostback: (fn) => (onPostback = fn), setTests: (codes, run) => ((testCodes = codes), (onTest = run)), ingest, fillUsernames, recordAutomationDm, queueReply, simulate, subscribe, resubscribe, windowLeft: (contact) => replyWindow(contact, now(), Boolean(config.humanAgent)).left, window: (contact) => replyWindow(contact, now(), Boolean(config.humanAgent)) };
}

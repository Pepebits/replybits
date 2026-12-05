import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { COMMENT_TRIGGERS, byComment, statTrigger } from "./rules.js";
import { MAX_TAGS, MAX_CONTACT_TAGS, TAGGED_DAYS_MAX, cleanTag } from "./tags.js";
import { TAP_WAIT_MS, firstMessage, graphFromVariants, graphJson, isSimple, parseGraph } from "./flows.js";
import { copyBeforeMigration } from "./backup.js";

// The schema this code writes, kept in the file as PRAGMA user_version. 0 is every release before 1.5.0, which never
// set it. Raised by one with every release that changes a table, so a release can tell a file written by a newer one.
//   1: 1.5.0 (alerts, a token's expiry, remembered sessions)
//   2: 1.6.0 (an automation's plurals and its once per post)
//   3: 1.7.0 (messages typed in the Instagram app, brought in by the sync)
//   4: 1.8.0 (a mention answered with a public reply)
export const SCHEMA_VERSION = 4;
// The copies taken before a migration, next to the database: this many, the newest.
export const MIGRATION_COPIES = 3;

// comments.status: ignored (no rule, or an account we do not know) | repeat (cooldown) | limited (the person's
// automated messages for the day are used up) | queued | sent | dry_run | failed | expired | asked (over the hourly
// budget, the person was asked in a public reply to write the keyword by private message)
const SCHEMA = `
CREATE TABLE IF NOT EXISTS comments (
  comment_id TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  media_id   TEXT,
  rule       TEXT,
  status     TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  retry_at   INTEGER,
  created_at INTEGER NOT NULL,
  sent_at    INTEGER,
  error      TEXT
);
CREATE INDEX IF NOT EXISTS comments_due ON comments (status, retry_at);
CREATE INDEX IF NOT EXISTS comments_user ON comments (user_id, rule, status);
CREATE INDEX IF NOT EXISTS comments_sent ON comments (sent_at);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS accounts (
  id           TEXT PRIMARY KEY,
  username     TEXT,
  token        TEXT,
  token_at     INTEGER,
  token_ok     INTEGER NOT NULL DEFAULT 1,
  connected_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rules (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL UNIQUE,
  account_id     TEXT,
  keywords       TEXT NOT NULL,
  media_id       TEXT,
  dm_text        TEXT NOT NULL,
  dm_variants    TEXT NOT NULL DEFAULT '[]',
  public_replies TEXT NOT NULL DEFAULT '[]',
  cooldown_days  REAL NOT NULL DEFAULT 0,
  enabled        INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id TEXT NOT NULL,
  target     TEXT NOT NULL,
  payload    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',
  attempts   INTEGER NOT NULL DEFAULT 0,
  next_at    INTEGER,
  created_at INTEGER NOT NULL,
  sent_at    INTEGER,
  error      TEXT
);
CREATE INDEX IF NOT EXISTS notifications_due ON notifications (status, next_at);
CREATE TABLE IF NOT EXISTS meta_apps (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL UNIQUE,
  app_id          TEXT NOT NULL,
  app_secret      TEXT NOT NULL,
  login_config_id TEXT,
  verify_token    TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash    TEXT PRIMARY KEY,
  stage      TEXT NOT NULL,
  csrf       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  ip         TEXT,
  user_agent TEXT
);
CREATE TABLE IF NOT EXISTS login_attempts (
  key          TEXT PRIMARY KEY,
  failures     INTEGER NOT NULL,
  first_at     INTEGER NOT NULL,
  locked_until INTEGER,
  lock_count   INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS recovery_codes (code_hash TEXT PRIMARY KEY, used_at INTEGER);
CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  username       TEXT NOT NULL UNIQUE,
  password       TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('admin', 'editor')),
  disabled       INTEGER NOT NULL DEFAULT 0,
  must_change    INTEGER NOT NULL DEFAULT 0,
  totp_secret    TEXT,
  totp_pending   TEXT,
  totp_last_step INTEGER NOT NULL DEFAULT 0,
  last_login     INTEGER,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
-- Where each user signed in from lately. Kept apart from the history, so nothing written there can push it out.
CREATE TABLE IF NOT EXISTS known_addresses (
  user_id INTEGER NOT NULL,
  ip      TEXT NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, ip)
);
-- Figures per day that outlive the log: what came in, what went out, what was clicked. Written in the same
-- transaction as the change they count. day is UTC (YYYY-MM-DD); rule_id is 0 and rule '' when no automation matched,
-- rule_id is 0 when the automation is not in the database (a rules file read by tests). trigger: what set an
-- automation off (comment_keyword, dm_keyword, story_reply, story_mention) or inbox; metric: see STAT_METRICS.
CREATE TABLE IF NOT EXISTS daily_stats (
  day        TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT '',
  rule_id    INTEGER NOT NULL DEFAULT 0,
  rule       TEXT NOT NULL DEFAULT '',
  trigger    TEXT NOT NULL,
  metric     TEXT NOT NULL,
  value      INTEGER NOT NULL,
  PRIMARY KEY (day, account_id, rule_id, rule, trigger, metric)
) WITHOUT ROWID;
-- Who did what, per day, as a keyed hash: distinct people over a period cannot be added up from daily counts. Kept
-- PEOPLE_DAYS days, never the Instagram id itself. trigger says what they did: comment_keyword (commented), inbox
-- (wrote a direct message), reached (got an automated private message), seen (a read receipt for one), linked (got
-- one with counted links), clicked (opened one of those links).
CREATE TABLE IF NOT EXISTS daily_people (
  day        TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT '',
  rule_id    INTEGER NOT NULL DEFAULT 0,
  rule       TEXT NOT NULL DEFAULT '',
  trigger    TEXT NOT NULL,
  person     TEXT NOT NULL,
  PRIMARY KEY (day, rule_id, rule, account_id, trigger, person)
) WITHOUT ROWID;
-- Counted links: a random code per person and destination, sent in place of the destination. Kept until expires_at.
CREATE TABLE IF NOT EXISTS links (
  code           TEXT PRIMARY KEY,
  url            TEXT NOT NULL,
  rule_id        INTEGER NOT NULL DEFAULT 0,
  rule           TEXT NOT NULL DEFAULT '',
  account_id     TEXT,
  comment_id     TEXT,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  clicks         INTEGER NOT NULL DEFAULT 0,
  first_click_at INTEGER
);
CREATE INDEX IF NOT EXISTS links_comment ON links (comment_id, url);
-- Clicks per day and destination, kept after the links themselves expire.
CREATE TABLE IF NOT EXISTS link_stats (
  day      TEXT NOT NULL,
  rule_id  INTEGER NOT NULL DEFAULT 0,
  rule     TEXT NOT NULL DEFAULT '',
  url      TEXT NOT NULL,
  clicks   INTEGER NOT NULL DEFAULT 0,
  clickers INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, rule_id, rule, url)
) WITHOUT ROWID;
-- The inbox: one contact per account and person (their Instagram-scoped id), and their messages both ways.
-- last_in_at opens Instagram's 24-hour window; a reply is only possible inside it.
CREATE TABLE IF NOT EXISTS contacts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id  TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  username    TEXT,
  username_at INTEGER,
  first_at    INTEGER NOT NULL,
  last_at     INTEGER NOT NULL,
  last_in_at  INTEGER,
  last_out_at INTEGER,
  unread      INTEGER NOT NULL DEFAULT 0,
  closed      INTEGER NOT NULL DEFAULT 0,
  simulated   INTEGER NOT NULL DEFAULT 0,
  UNIQUE (account_id, user_id)
);
CREATE INDEX IF NOT EXISTS contacts_last ON contacts (last_at);
-- direction: in | out. kind: text, photo, audio, video, file, post, story_reply, story_mention, postback, unsupported,
-- deleted, other. text is sealed with its own key. source (out): automation | manual | instagram (sent from the app).
-- status (out): queued | sent | dry_run | failed. Media is never stored: only its kind.
CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id  INTEGER NOT NULL,
  account_id  TEXT NOT NULL,
  mid         TEXT,
  direction   TEXT NOT NULL,
  kind        TEXT NOT NULL,
  text        TEXT,
  at          INTEGER NOT NULL,
  source      TEXT,
  rule_id     INTEGER NOT NULL DEFAULT 0,
  rule        TEXT NOT NULL DEFAULT '',
  sent_by     TEXT,
  status      TEXT,
  error       TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0,
  retry_at    INTEGER,
  sent_at     INTEGER,
  seen_at     INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_mid ON messages (account_id, mid) WHERE mid IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_contact ON messages (contact_id, at);
CREATE INDEX IF NOT EXISTS messages_due ON messages (status, retry_at);
-- A code to test one automation on the real account: sent by private message to the account, it runs the automation
-- for its sender. One per automation (a new one replaces the old), until expires_at. user_id and username: who asked
-- for it, kept for the history.
CREATE TABLE IF NOT EXISTS test_codes (
  rule_id    INTEGER PRIMARY KEY,
  code       TEXT NOT NULL,
  user_id    INTEGER,
  username   TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
-- Tags the owner puts on contacts: free text, at most MAX_TAGS per installation and MAX_CONTACT_TAGS per contact.
CREATE TABLE IF NOT EXISTS tags (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS contact_tags (
  contact_id INTEGER NOT NULL,
  tag_id     INTEGER NOT NULL,
  at         INTEGER NOT NULL,
  PRIMARY KEY (contact_id, tag_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS contact_tags_tag ON contact_tags (tag_id);
-- An automation's steps (see flows.js): every published version, as canonical JSON. A run keeps the version it
-- started with; versions are pruned to the ones that still have runs plus the latest.
CREATE TABLE IF NOT EXISTS flow_versions (
  rule_id    INTEGER NOT NULL,
  version    INTEGER NOT NULL,
  graph      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  username   TEXT,
  PRIMARY KEY (rule_id, version)
) WITHOUT ROWID;
-- Each person's place in an automation. status: sending (its first message is going out) | active (step due at
-- due_at) | waiting (nothing left but a tap on a button, until due_at) | done | too_late (a message fell outside
-- the 24-hour window) | failed | stopped (the automation was archived or deleted). comment_id: the row that set it
-- off. taps: the buttons tapped, as "s2.b1". dry: nothing is sent (dry run, a simulated person). test: a test run.
CREATE TABLE IF NOT EXISTS runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id      INTEGER NOT NULL,
  version      INTEGER NOT NULL,
  account_id   TEXT,
  contact_id   INTEGER,
  user_id      TEXT NOT NULL,
  comment_id   TEXT,
  trigger      TEXT,
  step         TEXT,
  status       TEXT NOT NULL,
  due_at       INTEGER,
  started_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  last_sent_at INTEGER,
  attempts     INTEGER NOT NULL DEFAULT 0,
  taps         TEXT NOT NULL DEFAULT '[]',
  sent_steps   TEXT NOT NULL DEFAULT '[]',
  dry          INTEGER NOT NULL DEFAULT 0,
  test         INTEGER NOT NULL DEFAULT 0,
  error        TEXT
);
CREATE INDEX IF NOT EXISTS runs_due ON runs (status, due_at);
CREATE INDEX IF NOT EXISTS runs_contact ON runs (contact_id);
CREATE INDEX IF NOT EXISTS runs_rule ON runs (rule_id, status);
-- Each step's figures per day (UTC), counted with what they count: reached, sent, dry_run, failed, too_late,
-- tapped:b1, yes, no, path0..path3, tagged. Test runs are never counted.
CREATE TABLE IF NOT EXISTS step_stats (
  day     TEXT NOT NULL,
  rule_id INTEGER NOT NULL,
  step    TEXT NOT NULL,
  metric  TEXT NOT NULL,
  value   INTEGER NOT NULL,
  PRIMARY KEY (day, rule_id, step, metric)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS events (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  at   INTEGER NOT NULL,
  kind TEXT NOT NULL,
  args TEXT NOT NULL DEFAULT '{}',
  ip   TEXT
);
-- Browser notifications: one row per panel user and browser that said yes. The push service's address and the
-- browser's keys are sealed; endpoint_hash finds a row by its address. label: the browser, as a person reads it.
-- last_ok_at: the last message the push service took.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL,
  endpoint_hash TEXT NOT NULL UNIQUE,
  endpoint      TEXT NOT NULL,
  p256dh        TEXT NOT NULL,
  auth          TEXT NOT NULL,
  label         TEXT,
  created_at    INTEGER NOT NULL,
  last_ok_at    INTEGER
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user ON push_subscriptions (user_id);
-- The owner's alerts (alerts.js): one row per condition (its kind, and the account when it is about one). A row stays
-- once resolved, so a condition that comes back within a day is not delivered again. detail: Meta's words, cut short.
-- notified_at: when it was last delivered (Telegram, the webhook, browser notifications).
CREATE TABLE IF NOT EXISTS alerts (
  key         TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  account_id  TEXT,
  detail      TEXT,
  started_at  INTEGER NOT NULL,
  seen_at     INTEGER NOT NULL,
  resolved_at INTEGER,
  notified_at INTEGER
);
-- Quick replies: texts the business saves to put in the composer with one tap, at most QUICK_MAX of them. Its own
-- words, not anybody's personal data: stored as they are. position: their order in the bar.
CREATE TABLE IF NOT EXISTS quick_replies (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT NOT NULL,
  text       TEXT NOT NULL,
  position   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

// Columns added after the first release. An older database gets them on start.
const ADDED = {
  // trigger: what set the row off (see TRIGGERS in rules.js); NULL is a comment, as every row was before. A row of
  // another trigger stands for a direct message, a story reply or a mention: its text stays in the inbox, sealed.
  // test: 1 for a run asked for with a test code. It is kept out of every figure and of the waiting periods.
  comments: { account_id: "TEXT", username: "TEXT", text: "TEXT", rule_id: "INTEGER", trigger: "TEXT", test: "INTEGER NOT NULL DEFAULT 0",
    // Over the hourly budget: when the public reply asking the person to write went out, whether it could not (it is
    // never tried twice), and when that person then wrote the keyword by private message.
    asked_at: "INTEGER", ask_failed: "INTEGER NOT NULL DEFAULT 0", wrote_at: "INTEGER",
    // The private message such a person then wrote: the asked comment it answers.
    asked_of: "TEXT",
    // When the queue took it to send, just before calling Meta; cleared with whatever came of it. A queued row still
    // claimed when the service starts may have gone out: it is never sent again (see failClaims).
    claimed_at: "INTEGER",
    // A mention Instagram does not let this account answer privately (on another account's post): 1 once that is
    // known, so a retry goes straight to the public reply and the private one is never tried again. reply_id: the
    // public reply's comment id, as Meta gave it.
    public_reply: "INTEGER NOT NULL DEFAULT 0", reply_id: "TEXT" },
  // trigger: comment | dm | story_reply | story_mention. first_only (dm): only someone who never wrote before.
  // any_reply (story_reply): any reply, without keywords.
  rules: { dm_variants: "TEXT NOT NULL DEFAULT '[]'", track_clicks: "INTEGER NOT NULL DEFAULT 0", trigger: "TEXT NOT NULL DEFAULT 'comment'", first_only: "INTEGER NOT NULL DEFAULT 0", any_reply: "INTEGER NOT NULL DEFAULT 0",
    // media_mode: all | these (media_ids, a JSON list) | next (waits for the next post: next_since is when it started
    // waiting, next_known the posts the account already had then). media_id keeps the first of media_ids.
    media_mode: "TEXT NOT NULL DEFAULT 'all'", media_ids: "TEXT NOT NULL DEFAULT '[]'", next_since: "INTEGER", next_known: "TEXT NOT NULL DEFAULT '[]'",
    // When it was archived: it never runs, leaves the main list and keeps its name and figures. NULL: not archived.
    archived_at: "INTEGER",
    // The published version of its steps (flow_versions), the draft being edited (canonical JSON, NULL when there is
    // none) and the draft's revision, which tells one tab's save from another's.
    flow_version: "INTEGER", flow_draft: "TEXT", flow_rev: "INTEGER NOT NULL DEFAULT 0",
    // Comments only: over the hourly budget, ask in a public reply for a private message (over_limit), with these
    // texts to draw from ([{ text, weight }], empty for the default one).
    over_limit: "INTEGER NOT NULL DEFAULT 0", over_limit_replies: "TEXT NOT NULL DEFAULT '[]'",
    // Its keywords also match their plural (rules.js: pluralsOf). Off for every automation made before.
    plurals: "INTEGER NOT NULL DEFAULT 0",
    // One answer per person and post, instead of the waiting days (comments, live comments and mentions).
    once_per_post: "INTEGER NOT NULL DEFAULT 0" },
  // The webhook fields the account was last subscribed to, and why the last try failed.
  // token_expires_at: when the token stops working, when known (Instagram login tokens: 60 days from when they were
  // issued or renewed).
  accounts: { app_id: "INTEGER", subscribed_fields: "TEXT", subscribe_error: "TEXT", subscribed_at: "INTEGER", token_expires_at: "INTEGER",
    // The sync of messages typed in the Instagram app (appsync.js): when it last worked, when it last tried, why it
    // last failed (a cause word, see SYNC_CAUSES), how many runs in a row failed, and the newest conversation change
    // it has read (Meta's updated_time), where the next run stops paging.
    sync_at: "INTEGER", sync_tried_at: "INTEGER", sync_error: "TEXT", sync_failures: "INTEGER NOT NULL DEFAULT 0", sync_since: "INTEGER" },
  // test: 1 for a message of a test run, or the code that asked for it: never counted.
  // run_id: a message sent by a step of a run after its first one.
  // rev: moves on with every change, so a change made over a run read before another one is refused (a tap that came
  // while a message was going out). claimed_at: when a message of the run was taken for sending.
  runs: { rev: "INTEGER NOT NULL DEFAULT 0", claimed_at: "INTEGER" },
  // A code is the first sender's who uses it, for a few uses only.
  test_codes: { sender: "TEXT", uses: "INTEGER NOT NULL DEFAULT 0" },
  messages: { test: "INTEGER NOT NULL DEFAULT 0", run_id: "INTEGER",
    // The person's reaction to this message (a short name such as love, and its emoji), NULL when there is none or it
    // was taken back. edited_at: when the person last edited it (its text is then the new one, sealed as any text).
    // changed_at: the last reaction, edit or unsend, for the page's live check.
    reaction: "TEXT", reaction_emoji: "TEXT", edited_at: "INTEGER", changed_at: "INTEGER",
    // A reply typed in the inbox, taken to send (as comments.claimed_at).
    claimed_at: "INTEGER",
    // When the sync brought it in (appsync.js): a message the webhook never delivered. Such a message never sets off
    // an automation nor a browser notification.
    synced_at: "INTEGER" },
  // The hashed person a counted link was made for, as daily_people keeps it.
  links: { person: "TEXT" },
  // Panel users: whose session, whose recovery code, who did it (with the name at the time, kept after a delete).
  // remember: 1 when "Recordar este navegador" was ticked at sign-in: the session lasts 30 days, not 12 hours.
  sessions: { user_id: "INTEGER", remember: "INTEGER NOT NULL DEFAULT 0" },
  // theme: light | dark | auto, NULL meaning auto. lang: a panel language, NULL meaning the installation's.
  // push_preview: 1 when the user's browser notifications may show who wrote and the start of the message.
  users: { must_change_until: "INTEGER", theme: "TEXT", lang: "TEXT", push_preview: "INTEGER NOT NULL DEFAULT 0" },
  recovery_codes: { user_id: "INTEGER" },
  // The session (its id_hash) that registered the browser, so ending that session, or every other one, takes it along.
  push_subscriptions: { session_hash: "TEXT" },
  events: { user_id: "INTEGER", username: "TEXT" },
  // An internal note about the person, only for the panel's users: sealed with its own key, as message text is.
  // note_at and note_by: when and by whom it was last edited (the history keeps the same, never the text).
  contacts: { note: "TEXT", note_at: "INTEGER", note_by: "TEXT" },
};
// The single owner of older versions, kept under these settings until it becomes the first user.
const OWNER_KEYS = ["panel_pw", "totp_secret", "totp_pending", "totp_last_step"];

const DAY = 24 * 60 * 60 * 1000;
const sha256 = (v) => createHash("sha256").update(String(v)).digest("hex");
// A comment row stays at least this long, whatever the log's retention: Meta can deliver a webhook again, and the
// row is what tells a second delivery from a new comment. Past the 7 days in which a private reply is allowed, a late
// delivery could not be answered anyway; one more day covers clocks and time zones.
export const DEDUP_DAYS = 8;
// The history of changes: this long, and never more than this many entries.
export const EVENT_DAYS = 180;
export const EVENT_MAX = 2000;
export const EVENT_NOISY_MAX = 1000;

// The people table keeps this many days: twice the longest period with a figure of its own (90), so a period can
// be compared with the one before it.
export const PEOPLE_DAYS = 180;
// What daily_stats counts. received: a comment stored (a repeated delivery is not). matched: it matched an automation
// and was queued. repeat: it matched, inside the person's waiting days. sent / dry_run / failed / expired: what came of
// a queued one, counted on the day the comment arrived. clicks: a counted link opened; clickers: opened for the first
// time by its person. limited: it matched, but the person's automated messages for the day were used up (the loop
// guard). dm_in / dm_out: inbox messages received and sent (trigger "inbox"). opened: a message sent by
// the account and seen, by a read receipt, on the day it was seen; only people who share read receipts send one, so
// it is a lower bound. new_contact: someone wrote or was written to for the first time. asked: a queued comment that
// waited too long over the hourly budget got a public reply asking for a private message, counted on the day the
// comment arrived; asked_wrote: that person then wrote the keyword, counted on the same day as its "asked".
export const STAT_METRICS = ["received", "matched", "repeat", "limited", "sent", "dry_run", "failed", "expired", "asked", "asked_wrote", "clicks", "clickers", "dm_in", "dm_out", "opened", "new_contact"];
// What daily_people records, besides commenting (see the table).
export const PEOPLE_TRIGGERS = ["comment_keyword", "inbox", "reached", "seen", "linked", "clicked"];
export const TRIGGERS = ["comment_keyword", "live_comment", "dm_keyword", "story_reply", "story_mention", "mention", "inbox"];
// The triggers of automation runs, as daily_stats keeps them: every one but the inbox.
export const RUN_TRIGGERS = TRIGGERS.filter((k) => k !== "inbox");
export { MAX_TAGS, MAX_CONTACT_TAGS, TAG_MAX, TAGGED_DAYS_MAX, cleanTag } from "./tags.js";
// Instagram's standard messaging window: a reply is possible up to 24 hours after the person's last message.
export const WINDOW_MS = 24 * 60 * 60 * 1000;
// Quick replies: how many, and how long a title may be. Their text has the reply's own limit (REPLY_MAX_BYTES).
export const QUICK_MAX = 20;
export const QUICK_TITLE_MAX = 40;
// An internal note about a contact: at most this many characters.
export const NOTE_MAX = 2000;
// The filters of the inbox's list (see inboxWhere).
export const INBOX_FILTERS = ["all", "unread", "window", "unanswered", "closed"];
// The UTC day of a time, as daily_stats keeps it.
export const dayOf = (ms) => new Date(Number(ms)).toISOString().slice(0, 10);

// How long a row of an automation answering once per post is kept (without its text) after the log's days, so the
// same person on the same post is still known.
export const ONCE_PER_POST_DAYS = 365;

// Without a box (tests of the queue alone) values are stored as they come.
const PLAIN = { seal: (v) => v, open: (v) => v, tryOpen: (v) => v, isSealed: () => true };

// Stored messages are [{ text, weight }]. `dm_text` and `public_reply` keep the plain texts, as a rules file has them.
const asVariants = (json) => JSON.parse(json).map((v) => (typeof v === "string" ? { text: v, weight: 1 } : v));
const ruleRow = (r) => ({
  id: r.id,
  name: r.name,
  account_id: r.account_id,
  keywords: JSON.parse(r.keywords),
  media_id: r.media_id,
  dm_text: r.dm_text,
  dm_variants: asVariants(r.dm_variants).length ? asVariants(r.dm_variants) : [{ text: r.dm_text, weight: 1 }],
  public_reply: asVariants(r.public_replies).map((v) => v.text),
  public_variants: asVariants(r.public_replies),
  cooldown_days: r.cooldown_days,
  trigger: r.trigger ?? "comment",
  first_only: Boolean(r.first_only),
  any_reply: Boolean(r.any_reply),
  plurals: Boolean(r.plurals),
  once_per_post: Boolean(r.once_per_post),
  media_mode: r.media_mode ?? (r.media_id ? "these" : "all"),
  media_ids: r.media_ids ? JSON.parse(r.media_ids) : r.media_id ? [r.media_id] : [],
  next_since: r.next_since ?? null,
  next_known: r.next_known ? JSON.parse(r.next_known) : [],
  archived_at: r.archived_at ?? null,
  flow_version: r.flow_version ?? null,
  has_draft: r.flow_draft != null,
  flow_rev: r.flow_rev ?? 0,
  track_clicks: Boolean(r.track_clicks),
  over_limit: Boolean(r.over_limit),
  over_limit_variants: r.over_limit_replies ? asVariants(r.over_limit_replies) : [],
  enabled: Boolean(r.enabled),
  updated_at: r.updated_at,
});

// The post columns of a rule as parseRules() returns it (or a shorter one with only mediaId): mode, list, since, known.
const mediaOf = (r, now) => {
  const ids = r.mediaIds ?? (r.mediaId != null ? [r.mediaId] : []);
  const mode = r.mediaMode ?? (ids.length ? "these" : "all");
  return [mode, JSON.stringify(mode === "these" ? ids : []), mode === "next" ? (r.nextSince ?? now) : null, JSON.stringify(mode === "next" ? (r.nextKnown ?? []) : [])];
};
const firstPost = (r) => (r.mediaMode === "next" ? null : (r.mediaIds?.[0] ?? r.mediaId ?? null));
// A rule as parseRules() returns it, or a shorter one with only dmText / publicReplies.
const dmOf = (r) => r.dmVariants ?? [{ text: r.dmText, weight: 1 }];
const publicOf = (r) => r.publicVariants ?? (r.publicReplies ?? []).map((text) => ({ text, weight: 1 }));
const overOf = (r) => [r.trigger === "comment" || r.trigger == null ? (r.overLimit ? 1 : 0) : 0, JSON.stringify(r.trigger === "comment" || r.trigger == null ? (r.overLimitVariants ?? []) : [])];

// `box` seals what must not be readable in a copy of the file: account tokens, app secrets and the secret settings.
export function openStore(path, { box = PLAIN, now = Date.now } = {}) {
  const db = new DatabaseSync(path);
  // A file a newer release wrote may have tables or values this code does not know: starting on it could undo them.
  // A file an older release wrote is copied first (next to it), then brought up to date.
  const version = db.prepare("PRAGMA user_version").get().user_version;
  if (version > SCHEMA_VERSION) {
    db.close();
    throw new Error(
      `the database was written by a newer release of ReplyBits (schema ${version}, this release knows up to ${SCHEMA_VERSION}): start the newer release again, or restore the copy taken before that upgrade (the *.pre-schema-*.sqlite files next to the database)`,
    );
  }
  const fresh = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get();
  const migration = !fresh && version < SCHEMA_VERSION ? { from: version, to: SCHEMA_VERSION, copy: null } : null;
  if (migration && path !== ":memory:") migration.copy = copyBeforeMigration(db, path, { from: version, to: SCHEMA_VERSION, keep: MIGRATION_COPIES, now: now() });
  // secure_delete: what is deleted or replaced is overwritten in the file, not left in a free page.
  // temp_store: SQLite's temporary tables and sorts (VACUUM, a big ORDER BY, the CSV export) in memory, never in a temp
  // folder: the container's file system is read-only (docker-compose.yml), with /data the only place it can write.
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON; PRAGMA temp_store = MEMORY;");
  db.exec(SCHEMA);
  for (const [table, cols] of Object.entries(ADDED)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [name, type] of Object.entries(cols)) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS comments_account ON comments (account_id, created_at)");
  db.exec("CREATE INDEX IF NOT EXISTS comments_person ON comments (user_id, created_at)");
  db.exec("CREATE INDEX IF NOT EXISTS comments_media ON comments (media_id, created_at)");
  // An automation for one post, from before posts were a list: that post is its list.
  db.exec("UPDATE rules SET media_mode = 'these', media_ids = json_array(media_id) WHERE media_id IS NOT NULL AND media_id != '' AND media_mode = 'all' AND media_ids = '[]'");
  db.exec("CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id)");
  // The live check reads the last change every second, and the messages changed since then.
  db.exec("CREATE INDEX IF NOT EXISTS messages_changed ON messages (changed_at)");

  // Several writes that stand or fall together. Inside another transaction it simply joins it.
  let depth = 0;
  const tx = (work) => {
    if (depth > 0) return work();
    db.exec("BEGIN IMMEDIATE");
    depth++;
    try {
      const out = work();
      db.exec("COMMIT");
      return out;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    } finally {
      depth--;
    }
  };

  // From one owner to users: the owner becomes "admin", an administrator with the same password hash, the same
  // authenticator secret (moved sealed, as it was), its recovery codes and its open sessions. Then the old settings
  // go, so nothing reads a stale copy. Once, in one transaction.
  const setting = (key) => db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key)?.value ?? null;
  // With users already there (an older version ran again in between), the owner's settings are only a stale copy.
  if (db.prepare(`SELECT COUNT(*) AS n FROM users`).get().n > 0) for (const key of OWNER_KEYS) db.prepare(`DELETE FROM settings WHERE key = ?`).run(key);
  if (setting("panel_pw") !== null && db.prepare(`SELECT COUNT(*) AS n FROM users`).get().n === 0) {
    tx(() => {
      const at = Date.now();
      const id = Number(
        db
          .prepare(`INSERT INTO users (username, password, role, totp_secret, totp_pending, totp_last_step, created_at, updated_at) VALUES ('admin', ?, 'admin', ?, ?, ?, ?, ?)`)
          .run(setting("panel_pw"), setting("totp_secret"), setting("totp_pending"), Number(setting("totp_last_step") ?? 0), at, at).lastInsertRowid,
      );
      db.prepare(`UPDATE sessions SET user_id = ? WHERE user_id IS NULL`).run(id);
      db.prepare(`UPDATE recovery_codes SET user_id = ? WHERE user_id IS NULL`).run(id);
      for (const key of OWNER_KEYS) db.prepare(`DELETE FROM settings WHERE key = ?`).run(key);
    });
  }

  const cache = new Map();
  const q = (sql) => {
    let s = cache.get(sql);
    if (!s) cache.set(sql, (s = db.prepare(sql)));
    return s;
  };
  let rulesVersion = 0;

  // Tokens written before they were sealed. The file is then rewritten, so the old pages do not keep them.
  const open = db.prepare(`SELECT id, token FROM accounts WHERE token IS NOT NULL`).all().filter((a) => !box.isSealed(a.token));
  for (const a of open) db.prepare(`UPDATE accounts SET token = ? WHERE id = ?`).run(box.seal(a.token), a.id);
  // The write-ahead log reset, after deleting something that must not linger in it.
  const checkpoint = () => {
    if (path !== ":memory:") db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  };
  // Rewrites the whole file, so nothing an older version wrote unsealed stays in a free page or in the log.
  const compact = () => {
    if (path !== ":memory:") db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
  };
  if (open.length) compact();
  if (version !== SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  // A token sealed with another key reads as missing: the account shows up as needing a new login.
  const accountRow = (a) => (a ? { ...a, token: a.token ? box.tryOpen(a.token) : null } : null);
  const appRow = (a) => (a ? { ...a, app_secret: box.tryOpen(a.app_secret) ?? "", verify_token: box.tryOpen(a.verify_token) ?? "" } : null);

  // History kinds anybody can write many of. See pruneEvents.
  const NOISY = "kind LIKE 'rules.%' OR kind LIKE 'push.%' OR kind LIKE 'auth.locked%' OR kind IN ('auth.login', 'auth.recovery_used', 'auth.session_closed', 'auth.sessions_closed', 'inbox.reply')";
  const isNoisy = (kind) => /^(rules|push)\./.test(kind) || /^auth\.locked/.test(kind) || ["auth.login", "auth.recovery_used", "auth.session_closed", "auth.sessions_closed", "inbox.reply"].includes(kind);
  let noisyWritten = 0;
  const pruneNoisy = (max) => db.prepare(`DELETE FROM events WHERE (${NOISY}) AND id NOT IN (SELECT id FROM events WHERE (${NOISY}) ORDER BY id DESC LIMIT ?)`).run(max);

  // ---------- figures ----------
  const OUTCOMES = ["sent", "dry_run", "failed", "expired", "asked"];
  // A commenter as daily_people keeps them: a keyed hash, cut short. Without a box (tests of the queue alone), a plain
  // hash.
  const personOf = (userId) => (box.mac ? box.mac("stats-person", String(userId)) : createHash("sha256").update(String(userId)).digest("base64url")).slice(0, 16);
  const ruleIdOf = (name) => (name ? (q(`SELECT id FROM rules WHERE name = ?`).get(name)?.id ?? 0) : 0);
  // `row` has account_id, rule and rule_id, as a comment row does. A comment row's own trigger, when it has one.
  const bump = (at, row, metric, n = 1, trigger = statTrigger(row.trigger ?? "comment")) =>
    q(`INSERT INTO daily_stats (day, account_id, rule_id, rule, trigger, metric, value) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (day, account_id, rule_id, rule, trigger, metric) DO UPDATE SET value = value + excluded.value`).run(dayOf(at), row.account_id ?? "", row.rule_id ?? 0, row.rule ?? "", trigger, metric, n);
  const seenPerson = (at, row, person, trigger) =>
    q(`INSERT OR IGNORE INTO daily_people (day, account_id, rule_id, rule, trigger, person) VALUES (?, ?, ?, ?, ?, ?)`).run(dayOf(at), row.account_id ?? "", row.rule_id ?? 0, row.rule ?? "", trigger, person);
  const seen = (at, row, userId, trigger = "comment_keyword") => seenPerson(at, row, personOf(userId), trigger);
  // Every figure one comment row stands for. `people`: also who commented, when the day is still kept. A row of
  // another trigger is a message the inbox already counted as received: only what the automation did with it counts.
  const countComment = (row, { people = false } = {}) => {
    if (row.test) return;
    if (byComment(row.trigger)) bump(row.created_at, row, "received");
    if (row.status === "repeat" || row.status === "limited") bump(row.created_at, row, row.status);
    else if (row.status === "queued" || OUTCOMES.includes(row.status)) {
      bump(row.created_at, row, "matched");
      if (OUTCOMES.includes(row.status)) bump(row.created_at, row, row.status);
    }
    if (people && row.user_id != null && row.user_id !== "") seen(row.created_at, row, row.user_id, statTrigger(row.trigger ?? "comment"));
  };
  // Once: the figures of what the log still holds when this table is new. Marked in the same transaction, so a
  // second run (every start calls it) does nothing.
  const backfillStats = (now = Date.now()) =>
    tx(() => {
      if (setting("stats_backfilled") !== null) return 0;
      db.prepare(`UPDATE comments SET rule_id = COALESCE((SELECT id FROM rules WHERE rules.name = comments.rule), 0) WHERE rule_id IS NULL`).run();
      const keepPeople = dayOf(now - PEOPLE_DAYS * DAY);
      const rows = db.prepare(`SELECT account_id, rule, rule_id, created_at, status, user_id, trigger FROM comments`).all();
      for (const row of rows) countComment(row, { people: dayOf(row.created_at) >= keepPeople });
      db.prepare(`INSERT INTO settings (key, value) VALUES ('stats_backfilled', ?)`).run(String(now));
      return rows.length;
    });
  // Once more, for what the inbox and the links still hold when the people of each step started being kept: who
  // wrote, who was reached, who saw it, who clicked, and each contact's first day. Marked in the same transaction.
  const backfillPeople = (now = Date.now()) =>
    tx(() => {
      if (setting("stats_backfilled_people") !== null) return 0;
      const keep = dayOf(now - PEOPLE_DAYS * DAY);
      let n = 0;
      for (const m of db.prepare(`SELECT m.at, m.account_id, m.direction, m.source, m.status, m.rule_id, m.rule, m.seen_at, c.user_id FROM messages m JOIN contacts c ON c.id = m.contact_id`).all()) {
        if (dayOf(m.at) < keep) continue;
        const row = { account_id: m.account_id, rule_id: m.rule_id, rule: m.rule };
        if (m.direction === "in") seen(m.at, { account_id: m.account_id }, m.user_id, "inbox");
        else if (m.source === "automation" && m.status === "sent") {
          seen(m.at, row, m.user_id, "reached");
          if (m.seen_at) seen(m.seen_at, row, m.user_id, "seen");
        }
        n++;
      }
      for (const c of db.prepare(`SELECT account_id, first_at FROM contacts`).all()) bump(c.first_at, { account_id: c.account_id }, "new_contact", 1, "inbox");
      db.prepare(`INSERT INTO settings (key, value) VALUES ('stats_backfilled_people', ?)`).run(String(now));
      return n;
    });
  // WHERE for the figures: days from..to (inclusive, YYYY-MM-DD; null for no bound), and one automation by its id.
  const statWhere = ({ from = null, to = null, ruleId = null, trigger = null } = {}, alias = "") => {
    const where = [];
    const args = [];
    if (from) where.push(`${alias}day >= ?`), args.push(from);
    if (to) where.push(`${alias}day <= ?`), args.push(to);
    if (ruleId != null) where.push(`${alias}rule_id = ?`), args.push(Number(ruleId));
    if (trigger) where.push(`${alias}trigger = ?`), args.push(trigger);
    return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", args };
  };
  // An automation in the figures: by its id when it has one, else by its name.
  const RULE_KEY = "CASE WHEN rule_id > 0 THEN 'id:' || rule_id ELSE 'name:' || rule END";

  // WHERE for the log page and its counter. `since`: rows older than that are past the log's retention, kept only
  // for a waiting period or to spot a repeated delivery, and are not shown; a queued comment always is.
  const filter = ({ account, rule, status, q: text, since = null } = {}) => {
    const where = [];
    const args = [];
    if (since !== null) where.push("(created_at >= ? OR status = 'queued')"), args.push(since);
    if (account) where.push("account_id = ?"), args.push(account);
    if (rule) where.push("rule = ?"), args.push(rule);
    if (status) where.push("status = ?"), args.push(status);
    if (text) where.push("(text LIKE ? ESCAPE '\\' OR username LIKE ? ESCAPE '\\')"), args.push(...Array(2).fill(`%${String(text).replace(/[\\%_]/g, "\\$&")}%`));
    return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", args };
  };

  // WHERE for the list of automations. `archived`: true for the archive, false for the main list, null for both.
  // `q`: part of the name. `trigger`: one of TRIGGERS in rules.js. `account`: an account's id, or "*" for the ones
  // for every account. `state`: on | off.
  const ruleWhere = ({ archived = null, q: text = "", trigger = null, account = null, state = null } = {}) => {
    const where = [];
    const args = [];
    if (archived === true) where.push("archived_at IS NOT NULL");
    if (archived === false) where.push("archived_at IS NULL");
    if (text) where.push("name LIKE ? ESCAPE '\\'"), args.push(`%${String(text).replace(/[\\%_]/g, "\\$&")}%`);
    if (trigger) where.push("trigger = ?"), args.push(trigger);
    if (account === "*") where.push("account_id IS NULL");
    else if (account) where.push("account_id = ?"), args.push(String(account));
    if (state === "on") where.push("enabled = 1");
    if (state === "off") where.push("enabled = 0");
    return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", args };
  };

  // The automations that reached a contact: an automated message to them that was not a test.
  const REACHED = "SELECT 1 FROM (SELECT contact_id, rule_id FROM messages WHERE source = 'automation' AND test = 0 AND rule_id > 0 UNION ALL SELECT contact_id, rule_id FROM runs WHERE test = 0) x WHERE x.contact_id = c.id";
  const sameTag = (name) => {
    const key = String(name).normalize("NFC").toLocaleLowerCase();
    return q(`SELECT * FROM tags`).all().find((x) => x.name.toLocaleLowerCase() === key) ?? null;
  };
  // ---------- inbox ----------
  const texts = box.sealer ? box.sealer("messages") : { seal: (v) => v, tryOpen: (v) => v };
  const messageRow = (m) => (m ? { ...m, text: m.text == null ? null : texts.tryOpen(m.text) } : null);
  const notes = box.sealer ? box.sealer("notes") : { seal: (v) => v, tryOpen: (v) => v };
  // "all", "unanswered" (their last message is newer than the account's, and it is open) or "closed".
  // "window": unanswered and still inside the 24 hours in which a reply can go (`now` is the time to count from).
  const inboxWhere = ({ q: text = "", filter = "all", now = Date.now() } = {}) => {
    const where = [];
    const args = [];
    if (filter === "unread") where.push("closed = 0 AND unread > 0");
    if (filter === "unanswered") where.push("closed = 0 AND last_in_at IS NOT NULL AND last_in_at > COALESCE(last_out_at, 0)");
    if (filter === "window") where.push("closed = 0 AND last_in_at > ? AND last_in_at > COALESCE(last_out_at, 0)"), args.push(now - WINDOW_MS);
    if (filter === "closed") where.push("closed = 1");
    if (text) where.push("username LIKE ? ESCAPE '\\'"), args.push(`%${String(text).replace(/^@/, "").replace(/[\\%_]/g, "\\$&")}%`);
    return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", args };
  };
  // WHERE for the contacts page: part of the username, a tag (its id) and an automation (its id) that reached them.
  const directoryWhere = ({ q: text = "", tag = null, rule = null } = {}) => {
    const where = [];
    const args = [];
    if (text) where.push("c.username LIKE ? ESCAPE '\\'"), args.push(`%${String(text).replace(/^@/, "").replace(/[\\%_]/g, "\\$&")}%`);
    if (tag != null) where.push("EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.contact_id = c.id AND ct.tag_id = ?)"), args.push(Number(tag));
    if (rule != null) where.push(`EXISTS (${REACHED} AND x.rule_id = ?)`), args.push(Number(rule));
    return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", args };
  };
  // A contact, made the first time a person writes or is written to.
  const contactFor = (accountId, userId, at, { username = null, simulated = false, test = false } = {}) => {
    if (!test && !q(`SELECT 1 FROM contacts WHERE account_id = ? AND user_id = ?`).get(String(accountId), String(userId))) bump(at, { account_id: accountId }, "new_contact", 1, "inbox");
    q(`INSERT INTO contacts (account_id, user_id, username, first_at, last_at, simulated) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (account_id, user_id) DO UPDATE SET username = COALESCE(excluded.username, username)`).run(String(accountId), String(userId), username, at, at, simulated ? 1 : 0);
    return q(`SELECT * FROM contacts WHERE account_id = ? AND user_id = ?`).get(String(accountId), String(userId));
  };
  // An automated message counts under what set its automation off; anything else under the inbox.
  const outTrigger = (source, trigger = null) => (source === "automation" ? statTrigger(trigger ?? "comment") : "inbox");

  // The comment and its figures, together: a stored comment is always counted, a repeated delivery never. False when
  // the comment was already there. `c.trigger`: what set it off, when it was not a comment; such a row keeps no text,
  // the message is in the inbox. Inside a transaction (see insert).
  const insertComment = (c, rule, status, now) => {
    const ruleId = c.ruleId ?? ruleIdOf(rule);
    const trigger = c.trigger && c.trigger !== "comment" ? String(c.trigger) : null;
    // A live comment keeps its text as a comment does: it is not in the inbox.
    const keepText = byComment(trigger);
    const added =
      q(`INSERT OR IGNORE INTO comments (comment_id, user_id, media_id, rule, status, retry_at, created_at, account_id, username, text, rule_id, trigger, test, asked_of, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        c.commentId,
        c.userId,
        c.mediaId,
        rule,
        status,
        status === "queued" ? now : null,
        now,
        c.accountId ?? null,
        c.username ?? null,
        keepText ? (c.text ?? null) : null,
        ruleId,
        trigger,
        c.test ? 1 : 0,
        c.askedOf ?? null,
        // Why a row that is not answered was kept: a mention with nothing to answer (see the processor).
        c.note ?? null,
      ).changes > 0;
    if (added) countComment({ account_id: c.accountId, rule, rule_id: ruleId, created_at: now, status, user_id: c.userId, trigger, test: c.test }, { people: true });
    return added;
  };

  backfillStats();
  backfillPeople();

  // ---------- automation steps ----------
  const bumpStep = (at, ruleId, step, metric, n = 1) =>
    q(`INSERT INTO step_stats (day, rule_id, step, metric, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT (day, rule_id, step, metric) DO UPDATE SET value = value + excluded.value`).run(dayOf(at), Number(ruleId), String(step), String(metric), n);
  const versions = new Map();
  const flowVersion = (ruleId, version) => {
    const key = `${ruleId}:${version}`;
    if (!versions.has(key)) {
      const row = q(`SELECT graph FROM flow_versions WHERE rule_id = ? AND version = ?`).get(Number(ruleId), Number(version));
      if (!row) return null;
      versions.set(key, parseGraph(row.graph));
    }
    return versions.get(key);
  };
  // A new published version: the draft is gone, the revision moves on, and the automation's message columns follow
  // its first message, for the lists and the rules file.
  const writeVersion = (ruleId, graph, username, at) => {
    const version = (q(`SELECT MAX(version) AS v FROM flow_versions WHERE rule_id = ?`).get(Number(ruleId)).v ?? 0) + 1;
    q(`INSERT INTO flow_versions (rule_id, version, graph, created_at, username) VALUES (?, ?, ?, ?, ?)`).run(Number(ruleId), version, graphJson(graph), at, username);
    const first = firstMessage(graph);
    const variants = first?.variants?.length ? first.variants : [{ text: "", weight: 1 }];
    q(`UPDATE rules SET flow_version = ?, flow_draft = NULL, flow_rev = flow_rev + 1, dm_text = ?, dm_variants = ? WHERE id = ?`).run(version, variants[0].text, JSON.stringify(variants), Number(ruleId));
    // Versions no run needs any more go; the latest stays.
    q(`DELETE FROM flow_versions WHERE rule_id = ? AND version < ? AND version NOT IN (SELECT version FROM runs WHERE rule_id = ? AND status IN ('sending', 'active', 'waiting'))`).run(Number(ruleId), version, Number(ruleId));
    return version;
  };
  // Once per automation: one that was a single message becomes a graph of a start and that message, version 1.
  tx(() => {
    for (const r of db.prepare(`SELECT id, dm_text, dm_variants FROM rules WHERE flow_version IS NULL`).all()) {
      const list = asVariants(r.dm_variants);
      writeVersion(r.id, graphFromVariants(list.length ? list : [{ text: r.dm_text, weight: 1 }]), null, Date.now());
    }
  });
  // A message's mark of change (changed_at): a reaction, an edit, an unsend, its status (queued, sent, failed, seen),
  // its author found. Always above the last one given, whatever clock the change came with (Meta's timestamps may be
  // older than the last change here), so the live check, which asks for what changed after the last mark it saw, never
  // misses one.
  let lastChange = Number(q(`SELECT MAX(changed_at) AS n FROM messages`).get().n ?? 0);
  const stamp = (at = Date.now()) => (lastChange = Math.max(Number(at) || Date.now(), lastChange + 1));
  // Messages that went away while a page may show them (an echo that turned out to be a reply sent from here): their
  // ids and their conversation, for the open pages to take out. Kept in memory, the last few hundred: a page loaded
  // after a restart has never seen them.
  const gone = [];
  const forget = (id, contactId) => {
    gone.push({ id: Number(id), contact: Number(contactId), mark: stamp() });
    if (gone.length > 500) gone.splice(0, gone.length - 500);
  };
  const runRow = (r) => (r ? { ...r, taps: JSON.parse(r.taps ?? "[]"), sent_steps: JSON.parse(r.sent_steps ?? "[]") } : null);

  return {
    // ---------- inbox ----------
    // One message, stored once: a second delivery of the same Meta id (or our own message coming back as an echo)
    // returns null. Its contact and the day's figures change in the same write. `m`: { accountId, userId, username,
    // mid, direction, kind, text, at, source, ruleId, rule, sentBy, status, simulated, syncedAt }
    addMessage(m) {
      return tx(() => {
        if (m.mid && q(`SELECT 1 FROM messages WHERE account_id = ? AND mid = ?`).get(String(m.accountId), String(m.mid))) return null;
        const c = contactFor(m.accountId, m.userId, m.at, { username: m.username, simulated: m.simulated, test: m.test });
        const id = Number(
          q(`INSERT INTO messages (contact_id, account_id, mid, direction, kind, text, at, source, rule_id, rule, sent_by, status, retry_at, sent_at, test, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            c.id,
            String(m.accountId),
            m.mid ?? null,
            m.direction,
            m.kind ?? "text",
            texts.seal(m.text ?? null),
            m.at,
            m.source ?? null,
            m.ruleId ?? 0,
            m.rule ?? "",
            m.sentBy ?? null,
            m.status ?? null,
            m.status === "queued" ? m.at : null,
            m.status === "sent" ? m.at : null,
            m.test ? 1 : 0,
            m.syncedAt ?? null,
          ).lastInsertRowid,
        );
        // A test (the code that asks for it, the message it sends) changes the conversation, never a figure.
        const counts = !m.test;
        if (m.direction === "in") {
          // A new message from the person opens the conversation again. One the sync brought in late is unread only
          // when nothing was sent to the person after it: an answered one was seen in the Instagram app.
          const unread = m.syncedAt != null && m.at <= Number(c.last_out_at ?? 0) ? 0 : 1;
          q(`UPDATE contacts SET last_at = MAX(last_at, ?), last_in_at = MAX(COALESCE(last_in_at, 0), ?), unread = unread + ?, closed = 0 WHERE id = ?`).run(m.at, m.at, unread, c.id);
          if (counts) bump(m.at, { account_id: m.accountId }, "dm_in", 1, "inbox");
          if (counts) seen(m.at, { account_id: m.accountId }, m.userId, "inbox");
        } else {
          q(`UPDATE contacts SET last_at = MAX(last_at, ?), last_out_at = MAX(COALESCE(last_out_at, 0), ?) WHERE id = ?`).run(m.at, m.at, c.id);
          if (!counts) return id;
          // A message kept as simulated (dry run, a simulated person) went to nobody: it is not counted as sent.
          if (m.status !== "queued" && m.status !== "dry_run") bump(m.at, { account_id: m.accountId, rule_id: m.ruleId, rule: m.rule }, "dm_out", 1, outTrigger(m.source, m.trigger));
          // An automated private message that went out: its person was reached by that automation.
          if (m.source === "automation" && m.status === "sent") seen(m.at, { account_id: m.accountId, rule_id: m.ruleId, rule: m.rule }, m.userId, "reached");
        }
        return id;
      });
    },
    // The person deleted their message: it stays as a mark, without its text, and no longer edited.
    // Only their own message: the sender must be the person of that conversation on that account.
    unsendMessage: (accountId, userId, mid, at = Date.now()) => {
      const gone =
        q(`UPDATE messages SET kind = 'deleted', text = NULL, edited_at = NULL, changed_at = ? WHERE account_id = ? AND mid = ? AND direction = 'in' AND contact_id = (SELECT id FROM contacts WHERE account_id = ? AND user_id = ?)`).run(stamp(at), String(accountId), String(mid), String(accountId), String(userId)).changes > 0;
      // secure_delete has zeroed the old text; the write-ahead log still has it until it is reset.
      if (gone) checkpoint();
      return gone;
    },
    // The person edited their message: the new text replaces the old one, sealed, and the message says it was edited.
    // Only their own message, never one already deleted. Not a new message: nothing unread, nothing counted.
    editMessage: (accountId, userId, mid, text, at) => {
      const done = q(`UPDATE messages SET text = ?, edited_at = ?, changed_at = ? WHERE account_id = ? AND mid = ? AND direction = 'in' AND kind != 'deleted' AND contact_id = (SELECT id FROM contacts WHERE account_id = ? AND user_id = ?)`).run(
        texts.seal(text),
        at,
        stamp(at),
        String(accountId),
        String(mid),
        String(accountId),
        String(userId),
      ).changes > 0;
      // The old text is gone from the file; the write-ahead log is reset so it does not linger there either.
      if (done) checkpoint();
      return done;
    },
    // The person reacted to a message of their conversation, or took the reaction back (`reaction` null). A mark on that
    // message: never a message itself, never unread, never counted.
    reactTo: (accountId, userId, mid, reaction, emoji, at) =>
      q(`UPDATE messages SET reaction = ?, reaction_emoji = ?, changed_at = ? WHERE account_id = ? AND mid = ? AND contact_id = (SELECT id FROM contacts WHERE account_id = ? AND user_id = ?)`).run(
        reaction,
        reaction ? emoji : null,
        stamp(at),
        String(accountId),
        String(mid),
        String(accountId),
        String(userId),
      ).changes > 0,
    // A read receipt: every message the account sent to that person up to the one seen counts as opened, once.
    markSeen(accountId, userId, mid, at) {
      return tx(() => {
        const c = q(`SELECT id FROM contacts WHERE account_id = ? AND user_id = ?`).get(String(accountId), String(userId));
        if (!c) return 0;
        const upTo = mid ? q(`SELECT at FROM messages WHERE account_id = ? AND mid = ?`).get(String(accountId), String(mid))?.at : null;
        const marked = q(`UPDATE messages SET seen_at = ?, changed_at = ? WHERE contact_id = ? AND direction = 'out' AND seen_at IS NULL AND status = 'sent' AND at <= ? RETURNING rule_id, rule, source, test`).all(at, stamp(at), c.id, upTo ?? at);
        for (const m of marked) {
          if (m.test) continue;
          bump(at, { account_id: accountId, rule_id: m.rule_id, rule: m.rule }, "opened", 1, outTrigger(m.source));
          if (m.source === "automation") seen(at, { account_id: accountId, rule_id: m.rule_id, rule: m.rule }, userId, "seen");
        }
        return marked.length;
      });
    },
    contact: (id) => q(`SELECT * FROM contacts WHERE id = ?`).get(Number(id)) ?? null,
    contactByUser: (accountId, userId) => q(`SELECT * FROM contacts WHERE account_id = ? AND user_id = ?`).get(String(accountId), String(userId)) ?? null,
    contactsPage(f = {}, limit = 25, offset = 0) {
      const { sql, args } = inboxWhere(f);
      return db.prepare(`SELECT * FROM contacts ${sql} ORDER BY last_at DESC, id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
    },
    contactCount(f = {}) {
      const { sql, args } = inboxWhere(f);
      return db.prepare(`SELECT COUNT(*) AS n FROM contacts ${sql}`).get(...args).n;
    },
    // The last message of each contact on the list, by contact id.
    lastMessages(ids) {
      if (!ids.length) return new Map();
      const rows = db.prepare(`SELECT m.* FROM messages m JOIN (SELECT contact_id, MAX(id) AS id FROM messages WHERE contact_id IN (${ids.map(() => "?").join(",")}) GROUP BY contact_id) last ON last.id = m.id`).all(...ids);
      return new Map(rows.map((r) => [r.contact_id, messageRow(r)]));
    },
    // The newest `limit` messages of a contact, oldest first.
    messagesOf: (contactId, limit = 200) => q(`SELECT * FROM (SELECT * FROM messages WHERE contact_id = ? ORDER BY at DESC, id DESC LIMIT ?) ORDER BY at, id`).all(Number(contactId), limit).map(messageRow),
    // The `limit` messages of a contact just before the message `id` (in the thread's order), oldest first: the
    // thread's older part, asked for a page at a time. Empty when `id` is not one of theirs.
    messagesBefore(contactId, id, limit = 50) {
      const at = q(`SELECT at FROM messages WHERE id = ? AND contact_id = ?`).get(Number(id), Number(contactId))?.at;
      if (at == null) return [];
      return q(`SELECT * FROM (SELECT * FROM messages WHERE contact_id = ? AND (at < ? OR (at = ? AND id < ?)) ORDER BY at DESC, id DESC LIMIT ?) ORDER BY at, id`).all(Number(contactId), at, at, Number(id), limit).map(messageRow);
    },
    // How many messages a contact has.
    messageCount: (contactId) => q(`SELECT COUNT(*) AS n FROM messages WHERE contact_id = ?`).get(Number(contactId)).n,
    // A contact's messages changed after the mark `since` (see stamp), up to the message `upTo`, oldest first.
    messagesChanged: (contactId, since, upTo, limit = 50) =>
      q(`SELECT * FROM messages WHERE contact_id = ? AND changed_at > ? AND id <= ? ORDER BY id LIMIT ?`).all(Number(contactId), Number(since), Number(upTo), limit).map(messageRow),
    // Messages of a contact that went away after the mark `since`: their ids.
    goneSince: (contactId, since) => gone.filter((g) => g.contact === Number(contactId) && g.mark > Number(since)).map((g) => g.id),
    message: (id) => messageRow(q(`SELECT * FROM messages WHERE id = ?`).get(Number(id))),
    markRead: (id) => q(`UPDATE contacts SET unread = 0 WHERE id = ? AND unread > 0`).run(Number(id)).changes > 0,
    setClosed: (id, closed) => q(`UPDATE contacts SET closed = ? WHERE id = ?`).run(closed ? 1 : 0, Number(id)).changes > 0,
    // Something new since: the newest message id, and how many open conversations have something unread.
    // `changed`: the last reaction, edit or unsend anywhere.
    // Whether Meta has ever brought a message here: one from a person, or the account's own from the Instagram app.
    // Messages the service wrote itself (automations, replies, the simulator) do not count.
    messageArrived: () => Boolean(q(`SELECT 1 FROM messages m JOIN contacts c ON c.id = m.contact_id WHERE c.simulated = 0 AND (m.direction = 'in' OR m.source = 'instagram') LIMIT 1`).get()),
    inboxState: () => ({ latest: q(`SELECT MAX(id) AS n FROM messages`).get().n ?? 0, unread: q(`SELECT COUNT(*) AS n FROM contacts WHERE unread > 0 AND closed = 0`).get().n, changed: Math.max(lastChange, q(`SELECT MAX(changed_at) AS n FROM messages`).get().n ?? 0) }),
    // What the live updates compare from one check to the next (see live.js). It moves with anything the list of
    // conversations shows: a new one, one gone, a last message, an unread count, a closed mark, a name found.
    inboxMark: () => {
      const s = q(`SELECT COUNT(*) AS n, COALESCE(SUM(unread), 0) AS u, COALESCE(SUM(closed), 0) AS c, COALESCE(MAX(last_at), 0) AS l, COALESCE(SUM(username IS NOT NULL), 0) AS names, COALESCE(MAX(id), 0) AS top FROM contacts`).get();
      return `${s.n}:${s.u}:${s.c}:${s.l}:${s.names}:${s.top}`;
    },
    // The messages written after the one with id `after`, as ids, with what the browser notifications need to tell a
    // person's real message from the rest: oldest first, at most `limit`.
    messageIdsAfter: (after, limit = 200) =>
      q(`SELECT m.id, m.contact_id, m.direction, m.kind, m.test, m.synced_at, c.simulated FROM messages m JOIN contacts c ON c.id = m.contact_id WHERE m.id > ? ORDER BY m.id LIMIT ?`).all(Number(after), limit),
    // The messages changed (a reaction, an edit, an unsend) after `since`, as ids only.
    messageIdsChanged: (since, limit = 200) => q(`SELECT id, contact_id FROM messages WHERE changed_at > ? ORDER BY changed_at, id LIMIT ?`).all(Number(since), limit),
    // Whether the menu's number counts this conversation: open, with something unread.
    countsUnread: (id) => Boolean(q(`SELECT 1 FROM contacts WHERE id = ? AND unread > 0 AND closed = 0`).get(Number(id))),
    // A conversation's messages after the one with id `after`, oldest first, at most `limit`.
    messagesAfter: (contactId, after, limit = 50) => q(`SELECT * FROM messages WHERE contact_id = ? AND id > ? ORDER BY id LIMIT ?`).all(Number(contactId), Number(after), limit).map(messageRow),
    // A contact and every message and tag of theirs go together.
    // Everything kept about the person, in one transaction: their messages, tags, runs and the contact itself, and of
    // what the queue and the figures keep (on that account): their comments lose their text, name and error and keep
    // only a keyed hash in place of their id (the row still tells a repeated delivery from a new comment), what was
    // still queued for them fails as "contact deleted", their counted links and their rows among the people counted go,
    // and so do pending notifications and test-code tries that name them. The figures keep their totals.
    deleteContact(id) {
      const gone = tx(() => {
        const c = q(`SELECT account_id, user_id FROM contacts WHERE id = ?`).get(Number(id));
        q(`DELETE FROM messages WHERE contact_id = ?`).run(Number(id));
        q(`DELETE FROM contact_tags WHERE contact_id = ?`).run(Number(id));
        q(`DELETE FROM runs WHERE contact_id = ?`).run(Number(id));
        if (c) {
          const person = personOf(c.user_id);
          const mine = `SELECT comment_id FROM comments WHERE user_id = ? AND (account_id = ? OR account_id IS NULL)`;
          q(`DELETE FROM notifications WHERE status = 'pending' AND comment_id IN (${mine})`).run(String(c.user_id), c.account_id);
          q(`DELETE FROM links WHERE person = ? OR comment_id IN (${mine})`).run(person, String(c.user_id), c.account_id);
          q(`DELETE FROM daily_people WHERE person = ? AND account_id = ?`).run(person, c.account_id ?? "");
          q(`UPDATE comments SET status = 'failed', error = 'contact deleted', retry_at = NULL WHERE status = 'queued' AND claimed_at IS NULL AND user_id = ? AND (account_id = ? OR account_id IS NULL)`).run(String(c.user_id), c.account_id);
          q(`UPDATE comments SET user_id = ?, username = NULL, text = NULL, error = CASE WHEN error = 'contact deleted' THEN error ELSE NULL END WHERE user_id = ? AND (account_id = ? OR account_id IS NULL)`).run(`deleted:${person}`, String(c.user_id), c.account_id);
          q(`UPDATE test_codes SET sender = NULL WHERE sender = ?`).run(String(c.user_id));
          q(`DELETE FROM login_attempts WHERE key = ?`).run(`test:${c.account_id}:${c.user_id}`);
        }
        return q(`DELETE FROM contacts WHERE id = ?`).run(Number(id)).changes > 0;
      });
      // secure_delete has zeroed the pages; the write-ahead log still has them until it is reset.
      if (gone) checkpoint();
      return gone;
    },
    // ---------- contacts and tags ----------
    // The contacts page: newest message first. Each row has its messages in and out.
    directoryPage(f = {}, limit = 25, offset = 0) {
      const { sql, args } = directoryWhere(f);
      return db
        .prepare(`SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.contact_id = c.id AND m.direction = 'in') AS msgs_in, (SELECT COUNT(*) FROM messages m WHERE m.contact_id = c.id AND m.direction = 'out') AS msgs_out FROM contacts c ${sql} ORDER BY c.last_at DESC, c.id DESC LIMIT ? OFFSET ?`)
        .all(...args, limit, offset);
    },
    directoryCount(f = {}) {
      const { sql, args } = directoryWhere(f);
      return db.prepare(`SELECT COUNT(*) AS n FROM contacts c ${sql}`).get(...args).n;
    },
    // Messages in and out of one contact.
    contactCounts: (id) => {
      const r = q(`SELECT SUM(direction = 'in') AS msgs_in, SUM(direction = 'out') AS msgs_out FROM messages WHERE contact_id = ?`).get(Number(id));
      return { in: r.msgs_in ?? 0, out: r.msgs_out ?? 0 };
    },
    // The automations that reached each contact, by contact id: [{ ruleId, rule }].
    automationsOf(ids) {
      const out = new Map(ids.map((id) => [id, []]));
      if (!ids.length) return out;
      const marks = ids.map(() => "?").join(",");
      const rows = db
        .prepare(`SELECT DISTINCT contact_id, rule_id, rule FROM (SELECT contact_id, rule_id, rule FROM messages WHERE contact_id IN (${marks}) AND source = 'automation' AND test = 0 AND rule_id > 0 UNION SELECT r.contact_id, r.rule_id, COALESCE(u.name, '') FROM runs r LEFT JOIN rules u ON u.id = r.rule_id WHERE r.contact_id IN (${marks}) AND r.test = 0) ORDER BY rule`)
        .all(...ids, ...ids);
      for (const r of rows) if (!out.get(r.contact_id).some((x) => x.ruleId === r.rule_id)) out.get(r.contact_id).push({ ruleId: r.rule_id, rule: r.rule });
      return out;
    },
    // Every tag, by name, with how many contacts have it.
    tags: () => q(`SELECT t.id, t.name, t.created_at, (SELECT COUNT(*) FROM contact_tags ct WHERE ct.tag_id = t.id) AS contacts FROM tags t ORDER BY t.name COLLATE NOCASE`).all(),
    tag: (id) => q(`SELECT * FROM tags WHERE id = ?`).get(Number(id)) ?? null,
    // Names are told apart without case, in any alphabet ("Ó" is "ó"). There are never more than MAX_TAGS.
    tagByName: (name) => sameTag(name),
    tagCount: () => q(`SELECT COUNT(*) AS n FROM tags`).get().n,
    // The tags of each contact, by contact id: [{ id, name }].
    tagsOf(ids) {
      const out = new Map(ids.map((id) => [id, []]));
      if (!ids.length) return out;
      for (const r of db.prepare(`SELECT ct.contact_id, t.id, t.name FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id IN (${ids.map(() => "?").join(",")}) ORDER BY t.name COLLATE NOCASE`).all(...ids)) out.get(r.contact_id).push({ id: r.id, name: r.name });
      return out;
    },
    // A tag on a contact, made when no tag has that name yet. { ok, added } or { ok: false, reason }: bad_name,
    // no_contact, contact_full (MAX_CONTACT_TAGS), installation_full (MAX_TAGS).
    addContactTag(contactId, name, now) {
      const clean = cleanTag(name);
      if (!clean) return { ok: false, reason: "bad_name" };
      return tx(() => {
        if (!q(`SELECT 1 FROM contacts WHERE id = ?`).get(Number(contactId))) return { ok: false, reason: "no_contact" };
        let tag = sameTag(clean);
        if (tag && q(`SELECT 1 FROM contact_tags WHERE contact_id = ? AND tag_id = ?`).get(Number(contactId), tag.id)) return { ok: true, added: false, tag };
        if (q(`SELECT COUNT(*) AS n FROM contact_tags WHERE contact_id = ?`).get(Number(contactId)).n >= MAX_CONTACT_TAGS) return { ok: false, reason: "contact_full" };
        if (!tag) {
          if (q(`SELECT COUNT(*) AS n FROM tags`).get().n >= MAX_TAGS) return { ok: false, reason: "installation_full" };
          const id = Number(q(`INSERT INTO tags (name, created_at) VALUES (?, ?)`).run(clean, now).lastInsertRowid);
          tag = { id, name: clean, created_at: now };
        }
        q(`INSERT INTO contact_tags (contact_id, tag_id, at) VALUES (?, ?, ?)`).run(Number(contactId), tag.id, now);
        return { ok: true, added: true, tag };
      });
    },
    // ---------- a contact's internal note ----------
    // { text, at, by }, the text opened; text is "" when there is none (or it was sealed with another key).
    noteOf(id) {
      const r = q(`SELECT note, note_at, note_by FROM contacts WHERE id = ?`).get(Number(id));
      if (!r) return null;
      return { text: r.note ? (notes.tryOpen(r.note) ?? "") : "", at: r.note_at ?? null, by: r.note_by ?? null };
    },
    // An empty text clears it. False when there is no such contact.
    setNote(id, text, by, now) {
      const clean = String(text ?? "");
      const changed = q(`UPDATE contacts SET note = ?, note_at = ?, note_by = ? WHERE id = ?`).run(clean ? notes.seal(clean) : null, now, by ?? null, Number(id)).changes > 0;
      // secure_delete overwrote the old sealed text in the file; the write-ahead log has it until it is reset.
      if (changed) checkpoint();
      return changed;
    },
    // How the conversation started: the first message stored of a contact, with who wrote it. null with none.
    firstMessage: (id) => q(`SELECT direction, source, rule_id, rule, at FROM messages WHERE contact_id = ? ORDER BY at, id LIMIT 1`).get(Number(id)) ?? null,
    // The automations that reached one contact, with what came of the latest time each did: [{ ruleId, rule, status,
    // at }], newest first. status: a run's (sending, active, waiting, done, too_late, failed, stopped) or, for an
    // automation of one message, that message's (queued, sent, dry_run, failed, seen). Test runs are left out.
    contactAutomations(id) {
      const by = new Map();
      const keep = (ruleId, rule, status, at, run) => {
        const had = by.get(ruleId);
        if (!had || at > had.at || (at === had.at && run)) by.set(ruleId, { ruleId, rule: rule || had?.rule || "", status, at });
        else if (!had.rule && rule) had.rule = rule;
      };
      for (const m of q(`SELECT rule_id, rule, status, seen_at, at FROM messages WHERE contact_id = ? AND source = 'automation' AND test = 0 AND rule_id > 0`).all(Number(id))) keep(m.rule_id, m.rule, m.seen_at ? "seen" : (m.status ?? "sent"), m.at, false);
      for (const r of q(`SELECT r.rule_id, COALESCE(u.name, '') AS rule, r.status, r.updated_at FROM runs r LEFT JOIN rules u ON u.id = r.rule_id WHERE r.contact_id = ? AND r.test = 0`).all(Number(id))) keep(r.rule_id, r.rule, r.status, r.updated_at, true);
      return [...by.values()].sort((a, b) => b.at - a.at || a.rule.localeCompare(b.rule));
    },
    // ---------- quick replies ----------
    quickReplies: () => q(`SELECT id, title, text, position, created_at, updated_at FROM quick_replies ORDER BY position, id`).all(),
    quickReply: (id) => q(`SELECT id, title, text, position, created_at, updated_at FROM quick_replies WHERE id = ?`).get(Number(id)) ?? null,
    quickReplyCount: () => q(`SELECT COUNT(*) AS n FROM quick_replies`).get().n,
    // A new one at the end. null when there are QUICK_MAX already.
    addQuickReply(title, text, now) {
      return tx(() => {
        if (q(`SELECT COUNT(*) AS n FROM quick_replies`).get().n >= QUICK_MAX) return null;
        const at = q(`SELECT COALESCE(MAX(position), 0) + 1 AS n FROM quick_replies`).get().n;
        return Number(q(`INSERT INTO quick_replies (title, text, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(String(title), String(text), at, now, now).lastInsertRowid);
      });
    },
    updateQuickReply: (id, title, text, now) => q(`UPDATE quick_replies SET title = ?, text = ?, updated_at = ? WHERE id = ?`).run(String(title), String(text), now, Number(id)).changes > 0,
    deleteQuickReply: (id) => q(`DELETE FROM quick_replies WHERE id = ?`).run(Number(id)).changes > 0,
    removeContactTag: (contactId, tagId) => q(`DELETE FROM contact_tags WHERE contact_id = ? AND tag_id = ?`).run(Number(contactId), Number(tagId)).changes > 0,
    // A tag, and every contact's copy of it.
    deleteTag: (id) =>
      tx(() => {
        q(`DELETE FROM contact_tags WHERE tag_id = ?`).run(Number(id));
        return q(`DELETE FROM tags WHERE id = ?`).run(Number(id)).changes > 0;
      }),
    // Usernames are asked for later, a few at a time, at most once a day per contact.
    contactsWithoutUsername: (before, limit = 5) => q(`SELECT * FROM contacts WHERE username IS NULL AND simulated = 0 AND (username_at IS NULL OR username_at < ?) ORDER BY last_at DESC LIMIT ?`).all(before, limit),
    setContactUsername: (id, username, at) => q(`UPDATE contacts SET username = COALESCE(?, username), username_at = ? WHERE id = ?`).run(username, at, Number(id)),
    // Replies typed in the inbox wait in the same queue as private replies.
    nextReplyDue(now, blocked = []) {
      const skip = blocked.length ? `AND account_id NOT IN (${blocked.map(() => "?").join(",")})` : "";
      return messageRow(db.prepare(`SELECT * FROM messages WHERE status = 'queued' AND claimed_at IS NULL AND retry_at <= ? ${skip} ORDER BY at, id LIMIT 1`).get(now, ...blocked) ?? null);
    },
    // Taken for sending, in its own transaction, before Meta is called. False when it is not a queued reply any more.
    claimReply: (id, now) => tx(() => q(`UPDATE messages SET claimed_at = ? WHERE id = ? AND status = 'queued' AND claimed_at IS NULL`).run(now, Number(id)).changes > 0),
    // Back to the queue as it was, untried (no token, the token refused).
    unclaimReply: (id) => q(`UPDATE messages SET claimed_at = NULL WHERE id = ?`).run(Number(id)),
    claimedReplies: () => q(`SELECT id, account_id FROM messages WHERE status = 'queued' AND claimed_at IS NOT NULL`).all(),
    // What came of a queued reply. Only a change from "queued" counts. Meta may send its echo of the message before
    // the answer to the send arrives: that echo row, with the same Meta id, is the same message, and gives way to
    // this one (the reply as the panel user typed it), already counted.
    replyDone(id, status, { mid = null, error = null, at = null } = {}) {
      return tx(() => {
        const before = q(`SELECT * FROM messages WHERE id = ?`).get(Number(id));
        if (!before || before.status !== "queued") return false;
        const echo = mid ? q(`SELECT id FROM messages WHERE account_id = ? AND mid = ? AND id != ?`).get(before.account_id, String(mid), Number(id)) : null;
        if (echo) {
          q(`DELETE FROM messages WHERE id = ?`).run(echo.id);
          forget(echo.id, before.contact_id);
        }
        q(`UPDATE messages SET status = ?, mid = COALESCE(?, mid), error = ?, retry_at = NULL, sent_at = ?, claimed_at = NULL, changed_at = ? WHERE id = ?`).run(status, mid, error, status === "sent" ? at : null, stamp(), Number(id));
        // A simulated reply is counted apart from the real ones, as simulated private replies are.
        if (status === "sent" && !echo) bump(before.at, { account_id: before.account_id }, "dm_out", 1, "inbox");
        if (status === "dry_run") bump(before.at, { account_id: before.account_id }, "dry_run", 1, "inbox");
        return true;
      });
    },
    // An automated private reply whose echo arrived first: the echo row becomes the automation's message.
    claimEcho: (accountId, mid, { ruleId = 0, rule = "" } = {}) =>
      tx(() => {
        const row = q(`UPDATE messages SET source = 'automation', rule_id = ?, rule = ?, changed_at = ? WHERE account_id = ? AND mid = ? AND direction = 'out' RETURNING at, contact_id`).get(ruleId, rule, stamp(), String(accountId), String(mid));
        if (!row) return false;
        const c = q(`SELECT user_id FROM contacts WHERE id = ?`).get(row.contact_id);
        if (c) seen(row.at, { account_id: accountId, rule_id: ruleId, rule }, c.user_id, "reached");
        return true;
      }),
    replyRetry: (id, attempts, retryAt, error) => q(`UPDATE messages SET attempts = ?, retry_at = ?, error = ?, claimed_at = NULL, changed_at = ? WHERE id = ?`).run(attempts, retryAt, error, stamp(), Number(id)),
    // A reply typed here that failed for good, sent again by its user: the same message back in the queue, as if just
    // typed. Never one that may have gone out (`unsafe`, the errors that say so), never one that is not a failed reply
    // typed in the panel. False when it is not one it can send again.
    requeueReply: (id, now, unsafe = []) =>
      q(`UPDATE messages SET status = 'queued', error = NULL, attempts = 0, retry_at = ?, claimed_at = NULL, changed_at = ? WHERE id = ? AND direction = 'out' AND source = 'manual' AND status = 'failed' AND claimed_at IS NULL AND COALESCE(error, '') NOT IN (${unsafe.map(() => "?").join(",") || "''"})`).run(now, stamp(now), Number(id), ...unsafe).changes > 0,
    queuedReplies: (accountId = null) =>
      accountId === null ? q(`SELECT COUNT(*) AS n FROM messages WHERE status = 'queued'`).get().n : q(`SELECT COUNT(*) AS n FROM messages WHERE status = 'queued' AND account_id = ?`).get(String(accountId)).n,
    // The webhook fields an account is subscribed to, or why it could not be.
    setSubscription: (accountId, fields, error, at) => q(`UPDATE accounts SET subscribed_fields = ?, subscribe_error = ?, subscribed_at = ? WHERE id = ?`).run(fields, error, at, String(accountId)),

    // ---------- the sync of messages typed in the Instagram app (appsync.js) ----------
    hasMessage: (accountId, mid) => Boolean(q(`SELECT 1 FROM messages WHERE account_id = ? AND mid = ?`).get(String(accountId), String(mid))),
    // A message the sync found that this service sent itself, stored without Meta's id (Meta's answer did not say it, or
    // the send timed out and was kept as "may have been sent"): the same person, the same text, sent within `windowMs`
    // of it. That row gets the id, and one kept as "may have been sent" is now sent. True when one did: nothing new is
    // stored then.
    adoptSent(accountId, userId, mid, text, at, windowMs) {
      return tx(() => {
        const c = q(`SELECT id FROM contacts WHERE account_id = ? AND user_id = ?`).get(String(accountId), String(userId));
        if (!c || text == null) return false;
        const rows = q(`SELECT id, text, at, sent_at, status FROM messages WHERE contact_id = ? AND direction = 'out' AND mid IS NULL AND source IN ('manual', 'automation') AND (status = 'sent' OR (status = 'failed' AND error = 'may_have_been_sent')) AND COALESCE(sent_at, at) BETWEEN ? AND ? ORDER BY ABS(COALESCE(sent_at, at) - ?), id`).all(c.id, at - windowMs, at + windowMs, at);
        const row = rows.find((r) => texts.tryOpen(r.text) === text);
        if (!row) return false;
        if (row.status === "failed") q(`UPDATE messages SET mid = ?, status = 'sent', error = NULL, sent_at = ?, changed_at = ? WHERE id = ?`).run(String(mid), at, stamp(), row.id);
        else q(`UPDATE messages SET mid = ?, changed_at = ? WHERE id = ?`).run(String(mid), stamp(), row.id);
        return true;
      });
    },
    // A reply from the Instagram app at `at`: whatever the person wrote up to then was seen there. Unread stays when
    // they wrote again after it.
    readUpTo: (contactId, at) =>
      q(`UPDATE contacts SET unread = 0 WHERE id = ? AND unread > 0 AND NOT EXISTS (SELECT 1 FROM messages WHERE contact_id = ? AND direction = 'in' AND at > ?)`).run(Number(contactId), Number(contactId), Number(at)).changes > 0,
    // What a run of the sync came to for an account. `ok`: it worked (`since` moves on when given); otherwise `error`
    // (a cause word) and one more failure in a row.
    setSyncResult(accountId, { at, ok, error = null, since = null }) {
      if (ok) return q(`UPDATE accounts SET sync_at = ?, sync_tried_at = ?, sync_error = NULL, sync_failures = 0, sync_since = COALESCE(?, sync_since) WHERE id = ?`).run(at, at, since, String(accountId));
      return q(`UPDATE accounts SET sync_tried_at = ?, sync_error = ?, sync_failures = sync_failures + 1 WHERE id = ?`).run(at, error, String(accountId));
    },

    // ---------- figures (see daily_stats) ----------
    backfillStats,
    backfillPeople,
    // { metric: total } over the days.
    statTotals(f = {}) {
      const { sql, args } = statWhere(f);
      return Object.fromEntries(db.prepare(`SELECT metric, SUM(value) AS n FROM daily_stats ${sql} GROUP BY metric`).all(...args).map((r) => [r.metric, r.n]));
    },
    // [{ day, metric, n }] over the days.
    statDays(f = {}) {
      const { sql, args } = statWhere(f);
      return db.prepare(`SELECT day, metric, SUM(value) AS n FROM daily_stats ${sql} GROUP BY day, metric ORDER BY day`).all(...args);
    },
    // Distinct people over the days (only days still kept in daily_people count). `f.trigger`: what they did (see
    // daily_people); without it, who commented.
    people(f = {}) {
      const { sql, args } = statWhere({ trigger: "comment_keyword", ...f });
      return db.prepare(`SELECT COUNT(DISTINCT person) AS n FROM daily_people ${sql}`).get(...args).n;
    },
    // Per automation: [{ key, ruleId, rule, metrics: {...}, people }], automations only (not "no automation").
    statRules(f = {}) {
      const { sql, args } = statWhere(f);
      const only = `${sql}${sql ? " AND" : " WHERE"} rule != ''`;
      const out = new Map();
      for (const r of db.prepare(`SELECT ${RULE_KEY} AS key, MAX(rule_id) AS rule_id, MAX(rule) AS rule, metric, SUM(value) AS n FROM daily_stats ${only} GROUP BY key, metric`).all(...args)) {
        if (!out.has(r.key)) out.set(r.key, { key: r.key, ruleId: r.rule_id, rule: r.rule, metrics: {}, people: 0 });
        out.get(r.key).metrics[r.metric] = r.n;
      }
      for (const r of db.prepare(`SELECT ${RULE_KEY} AS key, COUNT(DISTINCT person) AS n FROM daily_people ${only} AND trigger IN (${RUN_TRIGGERS.map(() => "?").join(", ")}) GROUP BY key`).all(...args, ...RUN_TRIGGERS)) if (out.has(r.key)) out.get(r.key).people = r.n;
      return [...out.values()];
    },
    // People reached by an automation in the days who wrote a direct message to the account on that day or later.
    repliedAfterReach(f = {}) {
      const { sql, args } = statWhere({ ...f, trigger: "reached" }, "r.");
      return db
        .prepare(`SELECT COUNT(DISTINCT r.person) AS n FROM daily_people r ${sql} AND EXISTS (SELECT 1 FROM daily_people w WHERE w.trigger = 'inbox' AND w.person = r.person AND w.account_id = r.account_id AND w.day >= r.day)`)
        .get(...args).n;
    },
    // [{ day, trigger, metric, n }] over the days.
    statDaysBy(f = {}) {
      const { sql, args } = statWhere(f);
      return db.prepare(`SELECT day, trigger, metric, SUM(value) AS n FROM daily_stats ${sql} GROUP BY day, trigger, metric ORDER BY day`).all(...args);
    },
    // Per automation and trigger of people: { key: { trigger: n } }, for the table of automations.
    peopleByRule(f = {}) {
      const { sql, args } = statWhere(f);
      const only = `${sql}${sql ? " AND" : " WHERE"} rule != ''`;
      const out = {};
      for (const r of db.prepare(`SELECT ${RULE_KEY} AS key, trigger, COUNT(DISTINCT person) AS n FROM daily_people ${only} GROUP BY key, trigger`).all(...args)) (out[r.key] ??= {})[r.trigger] = r.n;
      return out;
    },
    // Per trigger: { trigger: { metric: total } }.
    statTriggers(f = {}) {
      const { sql, args } = statWhere(f);
      const out = {};
      for (const r of db.prepare(`SELECT trigger, metric, SUM(value) AS n FROM daily_stats ${sql} GROUP BY trigger, metric`).all(...args)) (out[r.trigger] ??= {})[r.metric] = r.n;
      return out;
    },
    // The first day with any figure, or null.
    firstStatDay: (ruleId = null) => (ruleId == null ? q(`SELECT MIN(day) AS d FROM daily_stats`).get().d : q(`SELECT MIN(day) AS d FROM daily_stats WHERE rule_id = ?`).get(Number(ruleId)).d) ?? null,
    // Clicks per destination of one automation over the days: [{ url, clicks, clickers }].
    linkTotals({ from = null, to = null, ruleId }) {
      const { sql, args } = statWhere({ from, to, ruleId });
      return db.prepare(`SELECT url, SUM(clicks) AS clicks, SUM(clickers) AS clickers FROM link_stats ${sql} GROUP BY url ORDER BY clicks DESC, url LIMIT 50`).all(...args).map((r) => ({ ...r }));
    },

    // ---------- counted links ----------
    // The code that stands for `url` in the message to this comment's person: the one made before (a retry sends the
    // same link), or `fresh` stored now. `row` is the comment row.
    linkCode(row, url, fresh, now, ttlMs) {
      const had = q(`SELECT code FROM links WHERE comment_id = ? AND url = ? AND expires_at > ?`).get(row.comment_id, url, now);
      if (had) return had.code;
      q(`INSERT INTO links (code, url, rule_id, rule, account_id, comment_id, created_at, expires_at, person) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(fresh, url, row.rule_id ?? 0, row.rule ?? "", row.account_id ?? null, row.comment_id, now, now + ttlMs, row.user_id != null ? personOf(row.user_id) : null);
      return fresh;
    },
    // A link opened: its destination, or null when the code is unknown or expired. `count` false (a link preview
    // robot) only looks it up. The first counted click of a code is its person's first: a clicker.
    openLink(code, now, { count = true } = {}) {
      const link = q(`SELECT * FROM links WHERE code = ? AND expires_at > ?`).get(String(code), now);
      if (!link || !count) return link ? link.url : null;
      tx(() => {
        const first = link.clicks === 0;
        q(`UPDATE links SET clicks = clicks + 1, first_click_at = COALESCE(first_click_at, ?) WHERE code = ?`).run(now, link.code);
        bump(now, link, "clicks");
        if (first) bump(now, link, "clickers");
        if (first && link.person) seenPerson(now, link, link.person, "clicked");
        q(`INSERT INTO link_stats (day, rule_id, rule, url, clicks, clickers) VALUES (?, ?, ?, ?, 1, ?)
           ON CONFLICT (day, rule_id, rule, url) DO UPDATE SET clicks = clicks + 1, clickers = clickers + excluded.clickers`).run(dayOf(now), link.rule_id, link.rule, link.url, first ? 1 : 0);
      });
      return link.url;
    },
    link: (code) => q(`SELECT * FROM links WHERE code = ?`).get(String(code)) ?? null,

    // ---------- comments ----------
    // False when the comment was already there: a re-delivered webhook.
    // The comment and its figures, together: a stored comment is always counted, a repeated delivery never.
    // `c.trigger`: what set it off, when it was not a comment. Such a row keeps no text: the message is in the inbox.
    insert: (c, rule, status, now) => tx(() => insertComment(c, rule, status, now)),
    get: (id) => q(`SELECT * FROM comments WHERE comment_id = ?`).get(id) ?? null,
    // Whether this person already got (or is about to get) this automation's answer on this post.
    answeredOnPost: (userId, rule, mediaId, exceptId) =>
      Boolean(q(`SELECT 1 FROM comments WHERE user_id = ? AND rule = ? AND media_id = ? AND comment_id != ? AND status IN ('sent', 'queued', 'dry_run') AND test = 0 LIMIT 1`).get(String(userId), rule, String(mediaId), exceptId ?? "")),
    hasRecent: (userId, rule, since, exceptId) =>
      Boolean(q(`SELECT 1 FROM comments WHERE user_id = ? AND rule = ? AND comment_id != ? AND status IN ('sent', 'queued', 'dry_run') AND test = 0 AND created_at >= ? LIMIT 1`).get(userId, rule, exceptId, since)),
    // Automated messages for one person of one account since then, whatever set them off: the loop guard counts them.
    automatedSince: (accountId, userId, since) =>
      q(`SELECT COUNT(*) AS n FROM comments WHERE account_id IS ? AND user_id = ? AND status IN ('sent', 'queued', 'dry_run') AND test = 0 AND created_at >= ?`).get(accountId == null ? null : String(accountId), String(userId), since).n,
    // Whether somebody answered this person by hand since then: from the inbox, or from the Instagram app.
    manualReplySince: (accountId, userId, since) =>
      Boolean(
        q(`SELECT 1 FROM messages m JOIN contacts c ON c.id = m.contact_id WHERE c.account_id = ? AND c.user_id = ? AND m.direction = 'out' AND m.source IN ('manual', 'instagram') AND m.at >= ? AND (m.status IS NULL OR m.status IN ('sent', 'queued')) LIMIT 1`).get(
          String(accountId),
          String(userId),
          since,
        ),
      ),
    // The oldest comment that is due, leaving out the accounts that cannot send right now.
    nextDue(now, blocked = []) {
      const skip = blocked.length ? `AND (account_id IS NULL OR account_id NOT IN (${blocked.map(() => "?").join(",")}))` : "";
      return db.prepare(`SELECT * FROM comments WHERE status = 'queued' AND claimed_at IS NULL AND retry_at <= ? ${skip} ORDER BY created_at LIMIT 1`).get(now, ...blocked) ?? null;
    },
    // Taken for sending, in its own transaction, before Meta is called. False when it is not queued and free any more.
    claimComment: (id, now) => tx(() => q(`UPDATE comments SET claimed_at = ? WHERE comment_id = ? AND status = 'queued' AND claimed_at IS NULL`).run(now, id).changes > 0),
    // Back to the queue as it was, untried (no token, the token refused).
    unclaimComment: (id) => q(`UPDATE comments SET claimed_at = NULL WHERE comment_id = ?`).run(id),
    claimedComments: () => q(`SELECT comment_id, account_id, rule FROM comments WHERE status = 'queued' AND claimed_at IS NOT NULL`).all(),
    // Private messages sent since then: private replies and replies typed in the inbox share the hourly budget. A
    // mention answered in public is not a private message.
    sentSince: (since, accountId = null) =>
      accountId === null
        ? q(`SELECT COUNT(*) AS n FROM comments WHERE status = 'sent' AND public_reply = 0 AND sent_at >= ?`).get(since).n + q(`SELECT COUNT(*) AS n FROM messages WHERE (source = 'manual' OR run_id IS NOT NULL) AND status = 'sent' AND sent_at >= ?`).get(since).n
        : q(`SELECT COUNT(*) AS n FROM comments WHERE status = 'sent' AND public_reply = 0 AND sent_at >= ? AND account_id = ?`).get(since, accountId).n +
          q(`SELECT COUNT(*) AS n FROM messages WHERE (source = 'manual' OR run_id IS NOT NULL) AND status = 'sent' AND sent_at >= ? AND account_id = ?`).get(since, accountId).n,
    // ---------- over the hourly budget ----------
    // The queued comments of one account that came in before `before`, oldest first, of these automations (by name),
    // never asked about before. Messages, story replies, mentions and tests are never among them.
    overdue: (accountId, before, rules, limit = 50) =>
      rules.length
        ? db.prepare(`SELECT * FROM comments WHERE status = 'queued' AND claimed_at IS NULL AND trigger IS NULL AND test = 0 AND ask_failed = 0 AND account_id = ? AND created_at <= ? AND rule IN (${rules.map(() => "?").join(",")}) ORDER BY created_at LIMIT ?`).all(String(accountId), before, ...rules, limit)
        : [],
    // The oldest queued message of a person who wrote because they were asked to, leaving out the accounts Meta holds.
    nextAskedDue(now, held = []) {
      const skip = held.length ? `AND account_id NOT IN (${held.map(() => "?").join(",")})` : "";
      return db.prepare(`SELECT * FROM comments WHERE status = 'queued' AND claimed_at IS NULL AND asked_of IS NOT NULL AND retry_at <= ? ${skip} ORDER BY created_at LIMIT 1`).get(now, ...held) ?? null;
    },
    // Public replies asking for a private message, from one account since then: they have their own budget.
    askedSince: (accountId, since) => q(`SELECT COUNT(*) AS n FROM comments WHERE asked_at >= ? AND account_id = ?`).get(since, String(accountId)).n,
    // The public reply went out: the comment leaves the queue as "asked", counted with the change.
    markAsked: (id, now) =>
      tx(() => {
        const before = q(`SELECT * FROM comments WHERE comment_id = ?`).get(id);
        if (before?.status !== "queued") return false;
        q(`UPDATE comments SET status = 'asked', asked_at = ?, retry_at = NULL, error = NULL WHERE comment_id = ?`).run(now, id);
        if (!before.test) bump(before.created_at, before, "asked");
        return true;
      }),
    // The public reply could not go out: it is never tried again, and the comment stays queued as before.
    askFailed: (id, error) => q(`UPDATE comments SET ask_failed = 1, error = ? WHERE comment_id = ?`).run(error, id),
    // The comments of this person on this account that asked them to write, since then, not answered yet, newest first.
    askedFor: (accountId, userId, since) =>
      q(`SELECT * FROM comments WHERE status = 'asked' AND wrote_at IS NULL AND account_id = ? AND user_id = ? AND asked_at >= ? ORDER BY asked_at DESC`).all(String(accountId), String(userId), since),
    // The person wrote the keyword: the asked comment is answered, once, and the message's own row (`c`, a dm
    // trigger) is stored with `status`, together. False when another delivery got there first.
    claimAsked: (askedId, c, rule, status, now) =>
      tx(() => {
        const before = q(`SELECT * FROM comments WHERE comment_id = ? AND status = 'asked' AND wrote_at IS NULL`).get(askedId);
        if (!before) return false;
        if (!insertComment(c, rule, status, now)) return false;
        q(`UPDATE comments SET wrote_at = ? WHERE comment_id = ?`).run(now, askedId);
        if (!before.test) bump(before.created_at, before, "asked_wrote");
        return true;
      }),
    queued: (accountId = null) =>
      accountId === null ? q(`SELECT COUNT(*) AS n FROM comments WHERE status = 'queued'`).get().n : q(`SELECT COUNT(*) AS n FROM comments WHERE status = 'queued' AND account_id = ?`).get(accountId).n,
    // What came of a queued comment, counted with the change. Only a change from "queued" counts, so nothing is
    // counted twice.
    // `linked`: the message carried counted links; its person counts as having got one.
    // `flow`: { ruleId, step }, the first message of an automation's steps: its step counts too.
    // `replyId`: a mention answered with a public reply, the new comment's id (null when Meta gave none): kept with it.
    markSent: (id, now, { linked = false, flow = null, replyId } = {}) =>
      tx(() => {
        const before = q(`SELECT * FROM comments WHERE comment_id = ?`).get(id);
        q(`UPDATE comments SET status = 'sent', sent_at = ?, error = NULL, claimed_at = NULL WHERE comment_id = ?`).run(now, id);
        if (replyId !== undefined) q(`UPDATE comments SET public_reply = 1, reply_id = ? WHERE comment_id = ?`).run(replyId, id);
        if (before?.status !== "queued" || before.test) return;
        if (flow) {
          bumpStep(now, flow.ruleId, flow.step, "reached");
          bumpStep(now, flow.ruleId, flow.step, "sent");
        }
        bump(before.created_at, before, "sent");
        if (linked) seen(now, before, before.user_id, "linked");
      }),
    markDone: (id, status, error = null, { flow = null, at = null } = {}) =>
      tx(() => {
        const before = q(`SELECT * FROM comments WHERE comment_id = ?`).get(id);
        q(`UPDATE comments SET status = ?, error = ?, retry_at = NULL, claimed_at = NULL WHERE comment_id = ?`).run(status, error, id);
        if (before?.status === "queued" && !before.test && OUTCOMES.includes(status)) {
          bump(before.created_at, before, status);
          if (flow) {
            bumpStep(at ?? before.created_at, flow.ruleId, flow.step, "reached");
            bumpStep(at ?? before.created_at, flow.ruleId, flow.step, status === "expired" ? "too_late" : status);
          }
        }
      }),
    // Instagram refused the private reply to this mention: from now on only the public reply is tried.
    markPublicOnly: (id) => q(`UPDATE comments SET public_reply = 1 WHERE comment_id = ?`).run(id),
    retryLater: (id, attempts, retryAt, error) => q(`UPDATE comments SET attempts = ?, retry_at = ?, error = ?, claimed_at = NULL WHERE comment_id = ?`).run(attempts, retryAt, error, id),
    // A comment can be answered for 7 days (`before`); a message, a story reply or a mention only inside the person's
    // 24-hour window (`beforeWindow`).
    expire: (before, beforeWindow = before) =>
      tx(() => {
        const gone = q(`UPDATE comments SET status = 'expired', retry_at = NULL WHERE status = 'queued' AND (created_at < ? OR (trigger IS NOT NULL AND trigger NOT IN (${COMMENT_TRIGGERS.map((k) => `'${k}'`).join(", ")}) AND created_at < ?)) RETURNING account_id, rule, rule_id, created_at, trigger, test`).all(before, beforeWindow);
        for (const row of gone) if (!row.test) bump(row.created_at, row, "expired");
        return gone.length;
      }),
    // The log keeps `days` days: an older row is deleted, unless something still needs it. Then it stays, without the
    // comment text, the username or the error, only as long as that need lasts:
    //  - while it is queued (the queue expires it after 7 days, then it goes like any other);
    //  - for DEDUP_DAYS after it came in, so a webhook delivered again is not answered twice;
    //  - while the waiting period of its rule still counts it: a sent, queued or simulated row of a rule that exists,
    //    younger than that rule's cooldown_days today, or (a rule answering once per post) younger than
    //    ONCE_PER_POST_DAYS. A deleted or renamed rule protects nothing.
    // Notifications already delivered or given up go at `days` too. Pending ones carry their own payload.
    // `conversationDays`: how long the inbox keeps a message (a queued reply stays until it is sent or fails).
    // `taggedDays`: how long a contact with a tag is kept after its last message, when that is longer than
    // `conversationDays` (never more than TAGGED_DAYS_MAX).
    prune({ now, days, conversationDays = null, taggedDays = 0 }) {
      const before = now - days * DAY;
      const needed = `status = 'queued' OR created_at >= ? OR (status IN ('sent', 'queued', 'dry_run') AND EXISTS (SELECT 1 FROM rules r WHERE r.name = comments.rule AND ((r.cooldown_days > 0 AND comments.created_at >= ? - r.cooldown_days * ${DAY}) OR (r.once_per_post = 1 AND comments.created_at >= ?))))`;
      const deleted = q(`DELETE FROM comments WHERE created_at < ? AND NOT (${needed})`).run(before, now - DEDUP_DAYS * DAY, now, now - ONCE_PER_POST_DAYS * DAY).changes;
      const stripped = q(`UPDATE comments SET text = NULL, username = NULL, error = NULL WHERE created_at < ? AND status != 'queued' AND (text IS NOT NULL OR username IS NOT NULL OR error IS NOT NULL)`).run(before).changes;
      const notes = q(`DELETE FROM notifications WHERE status != 'pending' AND created_at < ?`).run(before).changes;
      // The figures stay. Who commented is kept PEOPLE_DAYS, and a counted link until it expires.
      q(`DELETE FROM daily_people WHERE day < ?`).run(dayOf(now - PEOPLE_DAYS * DAY));
      q(`DELETE FROM links WHERE expires_at <= ?`).run(now);
      q(`DELETE FROM test_codes WHERE expires_at <= ?`).run(now);
      let messages = 0;
      if (conversationDays) {
        const old = now - conversationDays * DAY;
        messages = q(`DELETE FROM messages WHERE at < ? AND (status IS NULL OR status != 'queued')`).run(old).changes;
        // A contact with no messages left goes, and its tags with it. A tagged one may stay longer, if the owner chose.
        const keepTagged = Math.min(TAGGED_DAYS_MAX, Math.max(conversationDays, Number(taggedDays) || 0));
        const oldTagged = now - keepTagged * DAY;
        messages += q(
          `DELETE FROM contacts WHERE last_at < ? AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = contacts.id) AND (last_at < ? OR NOT EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.contact_id = contacts.id))`,
        ).run(old, oldTagged).changes;
        q(`DELETE FROM contact_tags WHERE NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = contact_tags.contact_id)`).run();
        // Finished runs are kept as long as conversations; runs whose person is gone go with them.
        q(`DELETE FROM runs WHERE (status NOT IN ('sending', 'active', 'waiting') AND updated_at < ?) OR (contact_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = runs.contact_id))`).run(old);
        q(`DELETE FROM flow_versions WHERE version < (SELECT r.flow_version FROM rules r WHERE r.id = flow_versions.rule_id) AND version NOT IN (SELECT version FROM runs WHERE runs.rule_id = flow_versions.rule_id AND status IN ('sending', 'active', 'waiting'))`).run();
      }
      // secure_delete has zeroed what went; the write-ahead log still holds the old pages until it is reset.
      if (deleted || stripped || notes || messages) checkpoint();
      return { deleted, stripped };
    },
    // How many entries the log stops showing when its retention goes from `from` days to `to`.
    leavingLog: (now, from, to) =>
      to >= from ? 0 : q(`SELECT COUNT(*) AS n FROM comments WHERE status != 'queued' AND created_at < ? AND created_at >= ?`).get(now - to * DAY, now - from * DAY).n,
    // Figures for what the log shows: rows since `since` (and the queue), as `search` does.
    counts(accountId = null, since = null) {
      const where = [];
      const args = [];
      if (accountId !== null) where.push("account_id = ?"), args.push(accountId);
      if (since !== null) where.push("(created_at >= ? OR status = 'queued')"), args.push(since);
      const rows = db.prepare(`SELECT status, COUNT(*) AS n FROM comments ${where.length ? `WHERE ${where.join(" AND ")}` : ""} GROUP BY status`).all(...args);
      const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
      return { comments: rows.reduce((a, r) => a + r.n, 0), sent: by.sent ?? 0, dryRun: by.dry_run ?? 0, failed: by.failed ?? 0, queued: by.queued ?? 0 };
    },
    // Rules a page at a time, for the panel; the matching always uses them all.
    // `f`: the list's filters (see ruleWhere).
    rulesPage: (limit, offset, f = {}) => {
      const { sql, args } = ruleWhere(f);
      return db.prepare(`SELECT * FROM rules ${sql} ORDER BY id LIMIT ? OFFSET ?`).all(...args, limit, offset).map(ruleRow);
    },
    ruleCount: (f = {}) => {
      const { sql, args } = ruleWhere(f);
      return db.prepare(`SELECT COUNT(*) AS n FROM rules ${sql}`).get(...args).n;
    },
    rulesWhere: (f = {}) => {
      const { sql, args } = ruleWhere(f);
      return db.prepare(`SELECT * FROM rules ${sql} ORDER BY id`).all(...args).map(ruleRow);
    },
    search(f = {}, limit = 50, offset = 0) {
      const { sql, args } = filter(f);
      return {
        total: db.prepare(`SELECT COUNT(*) AS n FROM comments ${sql}`).get(...args).n,
        rows: db.prepare(`SELECT * FROM comments ${sql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`).all(...args, limit, offset),
      };
    },

    // ---------- accounts ----------
    accounts: () => q(`SELECT * FROM accounts ORDER BY connected_at, id`).all().map(accountRow),
    account: (id) => accountRow(q(`SELECT * FROM accounts WHERE id = ?`).get(String(id)) ?? null),
    // New account, or a new token / username for one we have. Empty values keep what was stored.
    // `expiresAt`: when that token stops working, when known; a new token without one has no known expiry.
    saveAccount({ id, username = null, token = null, appId = null, expiresAt = null }, now) {
      q(`INSERT INTO accounts (id, username, token, token_at, token_ok, connected_at, app_id, token_expires_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           username = COALESCE(excluded.username, username),
           app_id = COALESCE(excluded.app_id, app_id),
           token_at = CASE WHEN excluded.token IS NULL THEN token_at ELSE excluded.token_at END,
           token_ok = CASE WHEN excluded.token IS NULL THEN token_ok ELSE 1 END,
           token_expires_at = CASE WHEN excluded.token IS NULL THEN token_expires_at ELSE excluded.token_expires_at END,
           token = COALESCE(excluded.token, token)`).run(String(id), username, token ? box.seal(token) : null, token ? now : null, now, appId, token && Number.isFinite(expiresAt) ? expiresAt : null);
    },
    // ---------- the owner's alerts (alerts.js) ----------
    alert: (key) => q(`SELECT * FROM alerts WHERE key = ?`).get(String(key)) ?? null,
    alerts: () => q(`SELECT * FROM alerts ORDER BY started_at, key`).all(),
    saveAlert: (a) =>
      q(`INSERT INTO alerts (key, kind, account_id, detail, started_at, seen_at, resolved_at, notified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET detail = excluded.detail, started_at = excluded.started_at, seen_at = excluded.seen_at, resolved_at = excluded.resolved_at, notified_at = excluded.notified_at`).run(
        a.key, a.kind, a.account_id ?? null, a.detail ?? null, a.started_at, a.seen_at, a.resolved_at ?? null, a.notified_at ?? null),
    deleteAlert: (key) => q(`DELETE FROM alerts WHERE key = ?`).run(String(key)).changes > 0,
    // The oldest message due to go out (a private reply or a reply typed in the inbox), of an account that may send now:
    // when it was due, or null. A queue that works keeps this within seconds of now.
    oldestDue(now, blocked = []) {
      const skip = (col) => (blocked.length ? `AND (${col} IS NULL OR ${col} NOT IN (${blocked.map(() => "?").join(",")}))` : "");
      const a = db.prepare(`SELECT MIN(COALESCE(retry_at, created_at)) AS at FROM comments WHERE status = 'queued' AND claimed_at IS NULL AND COALESCE(retry_at, created_at) <= ? ${skip("account_id")}`).get(now, ...blocked).at;
      const b = db.prepare(`SELECT MIN(retry_at) AS at FROM messages WHERE status = 'queued' AND claimed_at IS NULL AND retry_at <= ? ${skip("account_id")}`).get(now, ...blocked).at;
      const both = [a, b].filter((v) => v != null);
      return both.length ? Math.min(...both) : null;
    },
    setTokenOk: (id, ok) => q(`UPDATE accounts SET token_ok = ? WHERE id = ?`).run(ok ? 1 : 0, String(id)),
    // An account kept from an older install without its id takes the id of the first webhook it gets.
    renameAccount(from, to) {
      q(`UPDATE accounts SET id = ? WHERE id = ?`).run(String(to), String(from));
      q(`UPDATE comments SET account_id = ? WHERE account_id = ?`).run(String(to), String(from));
      q(`UPDATE rules SET account_id = ? WHERE account_id = ?`).run(String(to), String(from));
      rulesVersion++;
    },
    // The account, and every conversation with it, together.
    deleteAccount(id) {
      const gone = tx(() => {
        q(`DELETE FROM messages WHERE account_id = ?`).run(String(id));
        q(`DELETE FROM contact_tags WHERE contact_id IN (SELECT id FROM contacts WHERE account_id = ?)`).run(String(id));
        q(`DELETE FROM runs WHERE account_id = ?`).run(String(id));
        q(`DELETE FROM contacts WHERE account_id = ?`).run(String(id));
        return q(`DELETE FROM accounts WHERE id = ?`).run(String(id)).changes > 0;
      });
      if (gone) checkpoint();
      return gone;
    },
    adoptComments: (accountId) => q(`UPDATE comments SET account_id = ? WHERE account_id IS NULL`).run(String(accountId)).changes,

    // ---------- rules ----------
    rulesVersion: () => rulesVersion,
    rules: () => q(`SELECT * FROM rules ORDER BY id`).all().map(ruleRow),
    rule: (id) => {
      const r = q(`SELECT * FROM rules WHERE id = ?`).get(Number(id));
      return r ? ruleRow(r) : null;
    },
    ruleByName: (name) => {
      const r = q(`SELECT * FROM rules WHERE name = ?`).get(name);
      return r ? ruleRow(r) : null;
    },
    // `r` is one rule as parseRules() returns it.
    insertRule(r, now) {
      rulesVersion++;
      return tx(() => {
        const id = Number(
        q(`INSERT INTO rules (name, account_id, keywords, media_id, dm_text, dm_variants, public_replies, cooldown_days, enabled, created_at, updated_at, track_clicks, trigger, first_only, any_reply, media_mode, media_ids, next_since, next_known, over_limit, over_limit_replies, plurals, once_per_post) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          r.name,
          r.accountId ?? null,
          JSON.stringify(r.keywords),
          firstPost(r),
          dmOf(r)[0]?.text ?? "",
          JSON.stringify(dmOf(r)),
          JSON.stringify(publicOf(r)),
          r.cooldownDays ?? 0,
          r.enabled === false ? 0 : 1,
          now,
          now,
          r.trackClicks ? 1 : 0,
          r.trigger ?? "comment",
          r.firstOnly ? 1 : 0,
          r.anyReply ? 1 : 0,
          ...mediaOf(r, now),
          ...overOf(r),
          r.plurals ? 1 : 0,
          r.oncePerPost ? 1 : 0,
        ).lastInsertRowid,
        );
        // Its steps: a start and its message. A graph given with it (a copy) is that graph instead.
        writeVersion(id, r.graph ?? graphFromVariants(dmOf(r)), null, now);
        return id;
      });
    },
    // `r.dmVariants` edits the first message only while the steps are that one message (isSimple); otherwise the
    // steps are edited on their own page and the message columns keep following them.
    updateRule(id, r, now) {
      rulesVersion++;
      const before = q(`SELECT flow_version, flow_draft FROM rules WHERE id = ?`).get(Number(id));
      const published = before?.flow_version ? flowVersion(id, before.flow_version) : null;
      const simple = isSimple(published) && (before.flow_draft == null || isSimple(parseGraph(before.flow_draft)));
      if (published && !simple) r = { ...r, dmVariants: firstMessage(published)?.variants?.length ? firstMessage(published).variants : [{ text: "", weight: 1 }] };
      return tx(() => {
        const changed =
          q(`UPDATE rules SET name = ?, account_id = ?, keywords = ?, media_id = ?, dm_text = ?, dm_variants = ?, public_replies = ?, cooldown_days = ?, enabled = ?, updated_at = ?, track_clicks = ?, trigger = ?, first_only = ?, any_reply = ?, media_mode = ?, media_ids = ?, next_since = ?, next_known = ?, over_limit = ?, over_limit_replies = ?, plurals = ?, once_per_post = ? WHERE id = ?`).run(
          r.name,
          r.accountId ?? null,
          JSON.stringify(r.keywords),
          firstPost(r),
          dmOf(r)[0]?.text ?? "",
          JSON.stringify(dmOf(r)),
          JSON.stringify(publicOf(r)),
          r.cooldownDays ?? 0,
          r.enabled === false ? 0 : 1,
          now,
          r.trackClicks ? 1 : 0,
          r.trigger ?? "comment",
          r.firstOnly ? 1 : 0,
          r.anyReply ? 1 : 0,
          ...mediaOf(r, now),
          ...overOf(r),
          r.plurals ? 1 : 0,
          r.oncePerPost ? 1 : 0,
          Number(id),
        ).changes > 0;
        if (changed && r.enabled === false) this.stopRuns(id, now);
        if (changed && simple && JSON.stringify(firstMessage(published).variants) !== JSON.stringify(dmOf(r).map((v) => ({ text: v.text, weight: v.weight ?? 1 })))) {
          const g = structuredClone(published);
          firstMessage(g).variants = dmOf(r).map((v) => ({ text: v.text, weight: v.weight ?? 1 }));
          writeVersion(id, g, null, now);
        }
        return changed;
      });
    },
    // Archived: out of the matching and of the main list, name and figures kept. Restored: back, switched off.
    archiveRule(id, now) {
      rulesVersion++;
      q(`UPDATE runs SET status = 'stopped', due_at = NULL, updated_at = ?, rev = rev + 1 WHERE rule_id = ? AND status IN ('sending', 'active', 'waiting')`).run(now, Number(id));
      return q(`UPDATE rules SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL`).run(now, now, Number(id)).changes > 0;
    },
    restoreRule(id, now) {
      rulesVersion++;
      return q(`UPDATE rules SET archived_at = NULL, enabled = 0, updated_at = ? WHERE id = ? AND archived_at IS NOT NULL`).run(now, Number(id)).changes > 0;
    },
    // A rule waiting for the next post, bound to the one that came: from now on it answers on that post alone.
    bindNextPost(id, mediaId, now) {
      rulesVersion++;
      return q(`UPDATE rules SET media_mode = 'these', media_ids = ?, media_id = ?, next_since = NULL, next_known = '[]', updated_at = ? WHERE id = ? AND media_mode = 'next'`).run(JSON.stringify([String(mediaId)]), String(mediaId), now, Number(id)).changes > 0;
    },
    // A comment stored with no automation, matched now that one was bound to its post: queued, and counted as matched
    // with it, once.
    rematch: (id, rule, now) =>
      tx(() => {
        const before = q(`SELECT * FROM comments WHERE comment_id = ?`).get(id);
        if (!before || before.status !== "ignored" || before.trigger != null) return false;
        const ruleId = ruleIdOf(rule);
        q(`UPDATE comments SET status = 'queued', rule = ?, rule_id = ?, retry_at = ? WHERE comment_id = ?`).run(rule, ruleId, now, id);
        if (!before.test) bump(before.created_at, { ...before, rule, rule_id: ruleId }, "matched");
        return true;
      }),
    // Whether any comment on this post came in before then: a post seen before is not "the next post".
    mediaSeenBefore: (mediaId, before) => Boolean(q(`SELECT 1 FROM comments WHERE media_id = ? AND created_at < ? LIMIT 1`).get(String(mediaId), before)),
    // Switched off, its runs stop where they are (test runs go on, as the test does).
    setRuleEnabled(id, enabled, now) {
      rulesVersion++;
      return tx(() => {
        const changed = q(`UPDATE rules SET enabled = ?, updated_at = ? WHERE id = ?`).run(enabled ? 1 : 0, now, Number(id)).changes > 0;
        if (changed && !enabled) this.stopRuns(id, now);
        return changed;
      });
    },
    deleteRule(id) {
      rulesVersion++;
      q(`DELETE FROM test_codes WHERE rule_id = ?`).run(Number(id));
      q(`DELETE FROM runs WHERE rule_id = ?`).run(Number(id));
      q(`DELETE FROM flow_versions WHERE rule_id = ?`).run(Number(id));
      q(`DELETE FROM step_stats WHERE rule_id = ?`).run(Number(id));
      for (const k of [...versions.keys()]) if (k.startsWith(`${id}:`)) versions.delete(k);
      return q(`DELETE FROM rules WHERE id = ?`).run(Number(id)).changes > 0;
    },

    // ---------- automation steps (see flows.js) ----------
    // The published graph, the draft (or null) and the draft's revision.
    flow(ruleId) {
      const r = q(`SELECT flow_version, flow_draft, flow_rev FROM rules WHERE id = ?`).get(Number(ruleId));
      if (!r) return null;
      const graph = r.flow_version ? flowVersion(ruleId, r.flow_version) : null;
      return { version: r.flow_version, graph, draft: parseGraph(r.flow_draft), rev: r.flow_rev };
    },
    flowVersion,
    // A draft saved over the one with revision `baseRev`. Another tab that saved in between makes it a conflict:
    // nothing is written.
    saveDraft(ruleId, graph, baseRev, now) {
      return tx(() => {
        const r = q(`SELECT flow_rev FROM rules WHERE id = ?`).get(Number(ruleId));
        if (!r) return { ok: false, gone: true };
        if (baseRev != null && Number(baseRev) !== r.flow_rev) return { ok: false, conflict: true, rev: r.flow_rev };
        q(`UPDATE rules SET flow_draft = ?, flow_rev = flow_rev + 1, updated_at = ? WHERE id = ?`).run(graphJson(graph), now, Number(ruleId));
        return { ok: true, rev: r.flow_rev + 1 };
      });
    },
    discardDraft(ruleId, baseRev = null) {
      return tx(() => {
        const r = q(`SELECT flow_rev FROM rules WHERE id = ?`).get(Number(ruleId));
        if (!r) return { ok: false, gone: true };
        if (baseRev != null && Number(baseRev) !== r.flow_rev) return { ok: false, conflict: true, rev: r.flow_rev };
        q(`UPDATE rules SET flow_draft = NULL, flow_rev = flow_rev + 1 WHERE id = ?`).run(Number(ruleId));
        return { ok: true, rev: r.flow_rev + 1 };
      });
    },
    // The graph goes live as a new version. Runs in flight keep theirs.
    publishFlow(ruleId, graph, { baseRev = null, username = null } = {}, now) {
      rulesVersion++;
      return tx(() => {
        const r = q(`SELECT flow_rev FROM rules WHERE id = ?`).get(Number(ruleId));
        if (!r) return { ok: false, gone: true };
        if (baseRev != null && Number(baseRev) !== r.flow_rev) return { ok: false, conflict: true, rev: r.flow_rev };
        const version = writeVersion(ruleId, graph, username, now);
        q(`UPDATE rules SET updated_at = ? WHERE id = ?`).run(now, Number(ruleId));
        return { ok: true, version, rev: r.flow_rev + 1 };
      });
    },
    flowVersions: (ruleId) => q(`SELECT version, created_at, username FROM flow_versions WHERE rule_id = ? ORDER BY version`).all(Number(ruleId)),
    // Each step's figures over the days: { step: { metric: n } }.
    stepTotals({ ruleId, from = null, to = null }) {
      const { sql, args } = statWhere({ from, to, ruleId });
      const out = {};
      for (const r of db.prepare(`SELECT step, metric, SUM(value) AS n FROM step_stats ${sql} GROUP BY step, metric`).all(...args)) (out[r.step] ??= {})[r.metric] = r.n;
      return out;
    },

    // ---------- runs ----------
    startRun(r) {
      return Number(
        q(`INSERT INTO runs (rule_id, version, account_id, contact_id, user_id, comment_id, trigger, step, status, due_at, started_at, updated_at, dry, test) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          Number(r.ruleId),
          Number(r.version),
          r.accountId ?? null,
          r.contactId ?? null,
          String(r.userId),
          r.commentId ?? null,
          r.trigger ?? null,
          r.step ?? null,
          r.status ?? "sending",
          r.dueAt ?? null,
          r.at,
          r.at,
          r.dry ? 1 : 0,
          r.test ? 1 : 0,
        ).lastInsertRowid,
      );
    },
    run: (id) => runRow(q(`SELECT * FROM runs WHERE id = ?`).get(Number(id))),
    runByComment: (commentId) => runRow(q(`SELECT * FROM runs WHERE comment_id = ? ORDER BY id DESC LIMIT 1`).get(String(commentId)) ?? null),
    runs: (f = {}) => db.prepare(`SELECT * FROM runs ${f.ruleId != null ? "WHERE rule_id = ?" : ""} ORDER BY id`).all(...(f.ruleId != null ? [Number(f.ruleId)] : [])).map(runRow),
    // The oldest run with a step due, leaving out the accounts that cannot send right now.
    // `except`: runs already taken this turn.
    nextRunDue(now, blocked = [], except = []) {
      const skip = blocked.length ? `AND (account_id IS NULL OR account_id NOT IN (${blocked.map(() => "?").join(",")}))` : "";
      const done = except.length ? `AND id NOT IN (${except.map(() => "?").join(",")})` : "";
      return runRow(db.prepare(`SELECT * FROM runs WHERE status IN ('active', 'waiting') AND due_at <= ? ${skip} ${done} ORDER BY due_at, id LIMIT 1`).get(now, ...blocked, ...except.map(Number)) ?? null);
    },
    // A run taken for sending its message: only from "active" at revision `rev`. The run as taken, or null.
    claimRun(id, rev, now) {
      const changed = q(`UPDATE runs SET status = 'sending', claimed_at = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND rev = ? AND status = 'active'`).run(now, now, Number(id), Number(rev)).changes;
      return changed ? runRow(q(`SELECT * FROM runs WHERE id = ?`).get(Number(id))) : null;
    },
    // Runs taken for sending before then and never written down: they may have been sent, so they end as failed.
    // `keep`: runs whose bookkeeping is still being retried.
    failStaleClaims(before, keep = []) {
      const k = keep.length ? `AND id NOT IN (${keep.map(() => "?").join(",")})` : "";
      return db.prepare(`UPDATE runs SET status = 'failed', due_at = NULL, error = 'may_have_been_sent', rev = rev + 1 WHERE status = 'sending' AND claimed_at IS NOT NULL AND claimed_at < ? ${k}`).run(before, ...keep.map(Number)).changes;
    },
    // Somebody answered this person by hand: their runs that are going stop. `exceptSending`: not while one of their
    // messages is going out (an echo then is most likely that message).
    // `before`: only the runs started up to then (a reply the sync found, at the time it was really sent).
    stopRunsOf(contactId, now, { exceptSending = false, before = null } = {}) {
      if (exceptSending && q(`SELECT 1 FROM runs r JOIN contacts c ON c.id = ? WHERE r.status = 'sending' AND (r.contact_id = c.id OR (r.contact_id IS NULL AND r.account_id = c.account_id AND r.user_id = c.user_id)) LIMIT 1`).get(Number(contactId))) return 0;
      // A private reply or an automated message still waiting in the queue for this person is going out too.
      if (exceptSending && q(`SELECT 1 FROM comments m JOIN contacts c ON c.id = ? WHERE m.status = 'queued' AND m.account_id = c.account_id AND m.user_id = c.user_id LIMIT 1`).get(Number(contactId))) return 0;
      if (before != null) return q(`UPDATE runs SET status = 'stopped', due_at = NULL, updated_at = ?, rev = rev + 1 WHERE contact_id = ? AND status IN ('active', 'waiting') AND started_at <= ?`).run(now, Number(contactId), Number(before)).changes;
      return q(`UPDATE runs SET status = 'stopped', due_at = NULL, updated_at = ?, rev = rev + 1 WHERE contact_id = ? AND status IN ('active', 'waiting')`).run(now, Number(contactId)).changes;
    },
    // A run moves on, with the figures of the steps it went through and the tags it put on or took off, in one write.
    // `fields`: any of step, status, due_at, contact_id, attempts, error, last_sent_at, taps, dry. `bumps`: [[step,
    // metric]], not counted for a test run. `tags`: [{ action, name }].
    // `expectRev`: only when the run is still at that revision; false and nothing written otherwise.
    moveRun(id, fields, { bumps = [], tags = [], now, expectRev = null }) {
      return tx(() => {
        const run = q(`SELECT * FROM runs WHERE id = ?`).get(Number(id));
        if (!run) return false;
        if (expectRev != null && run.rev !== Number(expectRev)) return false;
        const allowed = ["step", "status", "due_at", "contact_id", "attempts", "error", "last_sent_at", "taps", "sent_steps", "dry"];
        const keys = Object.keys(fields).filter((k) => allowed.includes(k));
        const values = keys.map((k) => (k === "taps" || k === "sent_steps" ? JSON.stringify(fields[k]) : fields[k]));
        db.prepare(`UPDATE runs SET ${[...keys.map((k) => `${k} = ?`), "updated_at = ?", "rev = rev + 1"].join(", ")} WHERE id = ?`).run(...values, now, Number(id));
        if (!run.test) for (const [step, metric] of bumps) bumpStep(now, run.rule_id, step, metric);
        const contact = fields.contact_id ?? run.contact_id;
        for (const t of tags) {
          if (!contact) continue;
          if (t.action === "remove") {
            const tag = sameTag(t.name);
            if (tag) q(`DELETE FROM contact_tags WHERE contact_id = ? AND tag_id = ?`).run(contact, tag.id);
          } else this.addContactTag(contact, t.name, now);
        }
        return true;
      });
    },
    // A message a step sent (or kept, in dry run): in the conversation, in the figures, and the run moved on, together.
    runMessage(run, m, fields, { bumps = [], now }) {
      return tx(() => {
        const contact = q(`SELECT * FROM contacts WHERE id = ?`).get(Number(run.contact_id));
        const id = contact
          ? this.addMessage({ accountId: contact.account_id, userId: contact.user_id, mid: m.mid ?? null, direction: "out", kind: "text", text: m.text, at: now, source: "automation", ruleId: run.rule_id, rule: m.rule, trigger: run.trigger, status: m.status, test: Boolean(run.test) })
          : null;
        if (id != null) q(`UPDATE messages SET run_id = ?, sent_at = ? WHERE id = ?`).run(run.id, m.status === "sent" ? now : null, id);
        // Its echo came in first: that row is this message.
        else if (contact && m.mid) {
          this.claimEcho(contact.account_id, m.mid, { ruleId: run.rule_id, rule: m.rule });
          q(`UPDATE messages SET run_id = ?, sent_at = ?, status = 'sent', changed_at = ? WHERE account_id = ? AND mid = ?`).run(run.id, now, stamp(now), contact.account_id, String(m.mid));
        }
        // The run as it was when the message was taken. A tap moved it on in between: the tap's way stands, and only
        // the message is added to what the run has sent.
        if (!this.moveRun(run.id, fields, { bumps, now, expectRev: run.rev ?? null })) {
          const cur = runRow(q(`SELECT * FROM runs WHERE id = ?`).get(Number(run.id)));
          if (cur) {
            const merged = { sent_steps: [...new Set([...cur.sent_steps, ...(fields.sent_steps ?? [])])], last_sent_at: fields.last_sent_at ?? now };
            if (cur.status === "sending") Object.assign(merged, { status: fields.status, step: fields.step, due_at: fields.due_at });
            this.moveRun(run.id, merged, { bumps, now });
          }
        }
        return id;
      });
    },
    // Runs whose automation is gone or archived stop where they are.
    stopRuns: (ruleId, now) => q(`UPDATE runs SET status = 'stopped', due_at = NULL, updated_at = ?, rev = rev + 1 WHERE rule_id = ? AND status IN ('active', 'waiting') AND test = 0`).run(now, Number(ruleId)).changes,
    // For a condition: whether a counted link sent in this run was opened, whether the person wrote back since.
    linkClicked: (commentId) => Boolean(commentId && q(`SELECT 1 FROM links WHERE comment_id = ? AND clicks > 0 LIMIT 1`).get(String(commentId))),
    repliedSince: (contactId, since) => Boolean(q(`SELECT 1 FROM messages WHERE contact_id = ? AND direction = 'in' AND kind != 'postback' AND at > ? LIMIT 1`).get(Number(contactId), since)),
    contactHasTag: (contactId, name) => {
      const tag = sameTag(name);
      return Boolean(tag && q(`SELECT 1 FROM contact_tags WHERE contact_id = ? AND tag_id = ?`).get(Number(contactId), tag.id));
    },

    // ---------- outgoing notifications ----------
    addNotification: (commentId, target, payload, now) => q(`INSERT INTO notifications (comment_id, target, payload, next_at, created_at) VALUES (?, ?, ?, ?, ?)`).run(commentId, target, payload, now, now),
    dueNotifications: (now, limit = 20) => q(`SELECT * FROM notifications WHERE status = 'pending' AND next_at <= ? ORDER BY id LIMIT ?`).all(now, limit),
    notificationSent: (id, now) => q(`UPDATE notifications SET status = 'sent', sent_at = ?, attempts = attempts + 1, next_at = NULL, error = NULL WHERE id = ?`).run(now, id),
    notificationRetry: (id, nextAt, error) => q(`UPDATE notifications SET attempts = attempts + 1, next_at = ?, error = ? WHERE id = ?`).run(nextAt, error, id),
    notificationFailed: (id, error) => q(`UPDATE notifications SET status = 'failed', attempts = attempts + 1, next_at = NULL, error = ? WHERE id = ?`).run(error, id),
    notifications: (status = null) => (status ? q(`SELECT * FROM notifications WHERE status = ? ORDER BY id`).all(status) : q(`SELECT * FROM notifications ORDER BY id`).all()),
    pendingNotifications: () => q(`SELECT COUNT(*) AS n FROM notifications WHERE status = 'pending'`).get().n,

    // ---------- Meta apps ----------
    metaApps: () => q(`SELECT * FROM meta_apps ORDER BY id`).all().map(appRow),
    metaApp: (id) => appRow(q(`SELECT * FROM meta_apps WHERE id = ?`).get(Number(id)) ?? null),
    insertMetaApp: (a, now) =>
      Number(q(`INSERT INTO meta_apps (name, app_id, app_secret, login_config_id, verify_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(a.name, a.appId, box.seal(a.appSecret), a.loginConfigId || null, box.seal(a.verifyToken), now, now).lastInsertRowid),
    updateMetaApp: (id, a, now) =>
      q(`UPDATE meta_apps SET name = ?, app_id = ?, app_secret = ?, login_config_id = ?, verify_token = ?, updated_at = ? WHERE id = ?`).run(a.name, a.appId, box.seal(a.appSecret), a.loginConfigId || null, box.seal(a.verifyToken), now, Number(id)).changes > 0,
    deleteMetaApp: (id) => q(`DELETE FROM meta_apps WHERE id = ?`).run(Number(id)).changes > 0,
    // Accounts connected before apps were kept apart belong to the app that was there.
    adoptAccounts: (id) => q(`UPDATE accounts SET app_id = ? WHERE app_id IS NULL`).run(Number(id)).changes,
    accountsOfApp: (id) => q(`SELECT COUNT(*) AS n FROM accounts WHERE app_id = ?`).get(Number(id)).n,

    // ---------- panel sessions ----------
    // Every session belongs to one user. The queries below that take a user never reach another user's sessions.
    insertSession: (s) =>
      q(`INSERT INTO sessions (id_hash, stage, csrf, created_at, last_seen, ip, user_agent, user_id, remember) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(s.idHash, s.stage, s.csrf, s.now, s.now, s.ip ?? null, s.userAgent ?? null, s.userId, s.remember ? 1 : 0),
    session: (idHash) => q(`SELECT * FROM sessions WHERE id_hash = ?`).get(idHash) ?? null,
    touchSession: (idHash, now) => q(`UPDATE sessions SET last_seen = ? WHERE id_hash = ?`).run(now, idHash),
    deleteSession: (idHash) => q(`DELETE FROM sessions WHERE id_hash = ?`).run(idHash).changes > 0,
    // A user's sessions, all of them or all but one (`keep`, an id hash).
    deleteUserSessions: (userId, keep = null) => q(`DELETE FROM sessions WHERE user_id = ? AND id_hash != ?`).run(userId, keep ?? "").changes,
    // Sessions unused since `lastSeen`, or older than `created` (`rememberedCreated` for a remembered browser's).
    deleteSessionsBefore: (lastSeen, created, rememberedCreated = created) =>
      q(`DELETE FROM sessions WHERE last_seen < ? OR (remember = 0 AND created_at < ?) OR created_at < ? OR user_id IS NULL`).run(lastSeen, created, rememberedCreated).changes,
    // Signed-in sessions: of one user, or of everybody (`null`).
    sessions: (userId = null) =>
      userId === null ? q(`SELECT * FROM sessions WHERE stage = 'full' ORDER BY last_seen DESC`).all() : q(`SELECT * FROM sessions WHERE stage = 'full' AND user_id = ? ORDER BY last_seen DESC`).all(userId),

    // ---------- failed sign-ins ----------
    attempt: (key) => q(`SELECT * FROM login_attempts WHERE key = ?`).get(key) ?? null,
    saveAttempt: (a) =>
      q(`INSERT INTO login_attempts (key, failures, first_at, locked_until, lock_count) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET failures = excluded.failures, first_at = excluded.first_at, locked_until = excluded.locked_until, lock_count = excluded.lock_count`).run(a.key, a.failures, a.first_at, a.locked_until ?? null, a.lock_count ?? 0),
    clearAttempt: (key) => q(`DELETE FROM login_attempts WHERE key = ?`).run(key),
    pruneAttempts: (before) => q(`DELETE FROM login_attempts WHERE first_at < ? AND (locked_until IS NULL OR locked_until < ?)`).run(before, before),

    // ---------- recovery codes ----------
    // A user's codes. Each hash is keyed with the user's id, so two users never share one.
    replaceRecoveryCodes(userId, hashes) {
      tx(() => {
        q(`DELETE FROM recovery_codes WHERE user_id = ?`).run(userId);
        for (const h of hashes) q(`INSERT INTO recovery_codes (code_hash, user_id) VALUES (?, ?)`).run(h, userId);
      });
    },
    // True once per code, and only for its own user. `hashes`: the forms a code may have been kept in.
    useRecoveryCode: (userId, hashes, now) =>
      hashes.some((h) => q(`UPDATE recovery_codes SET used_at = ? WHERE code_hash = ? AND user_id = ? AND used_at IS NULL`).run(now, h, userId).changes > 0),
    recoveryCodesLeft: (userId) => q(`SELECT COUNT(*) AS n FROM recovery_codes WHERE used_at IS NULL AND user_id = ?`).get(userId).n,

    // ---------- panel users ----------
    // Usernames are stored lower-cased; every lookup lower-cases too.
    users: () => q(`SELECT * FROM users ORDER BY username`).all(),
    usersPage: (limit, offset) => q(`SELECT * FROM users ORDER BY username LIMIT ? OFFSET ?`).all(limit, offset),
    userCount: () => q(`SELECT COUNT(*) AS n FROM users`).get().n,
    activeAdmins: () => q(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0`).get().n,
    user: (id) => q(`SELECT * FROM users WHERE id = ?`).get(Number(id)) ?? null,
    userByName: (name) => q(`SELECT * FROM users WHERE username = ?`).get(String(name).toLowerCase()) ?? null,
    // `mustChangeUntil`: when a first password chosen by somebody else stops working.
    insertUser: (u, now) =>
      Number(
        q(`INSERT INTO users (username, password, role, must_change, must_change_until, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
          String(u.username).toLowerCase(),
          u.password,
          u.role,
          u.mustChange ? 1 : 0,
          u.mustChange ? (u.mustChangeUntil ?? null) : null,
          now,
          now,
        ).lastInsertRowid,
      ),
    // Only these columns can be changed, one call at a time.
    updateUser(id, fields, now) {
      const allowed = ["password", "role", "disabled", "must_change", "must_change_until", "totp_secret", "totp_pending", "totp_last_step", "last_login", "theme", "lang", "push_preview"];
      const keys = Object.keys(fields).filter((k) => allowed.includes(k));
      if (!keys.length) return false;
      return db.prepare(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => fields[k]), now, Number(id)).changes > 0;
    },
    // The user, their sessions and their recovery codes go together.
    deleteUser: (id) =>
      tx(() => {
        q(`DELETE FROM sessions WHERE user_id = ?`).run(Number(id));
        q(`DELETE FROM recovery_codes WHERE user_id = ?`).run(Number(id));
        q(`DELETE FROM known_addresses WHERE user_id = ?`).run(Number(id));
        q(`DELETE FROM push_subscriptions WHERE user_id = ?`).run(Number(id));
        return q(`DELETE FROM users WHERE id = ?`).run(Number(id)).changes > 0;
      }),
    sessionCount: (userId) => q(`SELECT COUNT(*) AS n FROM sessions WHERE stage = 'full' AND user_id = ?`).get(userId).n,
    tx,

    // ---------- browser notifications ----------
    // A browser's subscription for a user. The same address again (the same browser asking twice, or another user
    // signing in on it) moves it to this user with the new keys. Returns its id, or null past `max` for the user.
    addPushSubscription({ userId, endpoint, p256dh, auth, label, sessionHash = null }, now, max) {
      return tx(() => {
        const hash = sha256(endpoint);
        const had = q(`SELECT id FROM push_subscriptions WHERE endpoint_hash = ?`).get(hash);
        if (had) {
          q(`UPDATE push_subscriptions SET user_id = ?, p256dh = ?, auth = ?, label = ?, created_at = ?, session_hash = ? WHERE id = ?`).run(Number(userId), box.seal(p256dh), box.seal(auth), label ?? null, now, sessionHash, had.id);
          return had.id;
        }
        if (q(`SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?`).get(Number(userId)).n >= max) return null;
        return Number(q(`INSERT INTO push_subscriptions (user_id, endpoint_hash, endpoint, p256dh, auth, label, created_at, session_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(Number(userId), hash, box.seal(endpoint), box.seal(p256dh), box.seal(auth), label ?? null, now, sessionHash).lastInsertRowid);
      });
    },
    // How this connection runs, as SQLite reports it.
    pragmas: () => ({ journal_mode: db.prepare("PRAGMA journal_mode").get().journal_mode, temp_store: db.prepare("PRAGMA temp_store").get().temp_store, secure_delete: db.prepare("PRAGMA secure_delete").get().secure_delete }),
    // A consistent copy of the whole database in a new file, taken while the service runs (see backup.js).
    backup: (dest) => db.prepare("VACUUM INTO ?").run(String(dest)),
    // A user's browsers stop getting notifications: all of them; all but those this session registered (`keep`); or
    // only those (`only`). A browser registered before sessions were kept with it counts as another session's.
    revokePush(userId, { keep = null, only = null } = {}) {
      if (only) return q(`DELETE FROM push_subscriptions WHERE user_id = ? AND session_hash = ?`).run(Number(userId), String(only)).changes;
      if (keep) return q(`DELETE FROM push_subscriptions WHERE user_id = ? AND (session_hash IS NULL OR session_hash != ?)`).run(Number(userId), String(keep)).changes;
      return q(`DELETE FROM push_subscriptions WHERE user_id = ?`).run(Number(userId)).changes;
    },
    // A user's subscriptions as their page lists them: never the address or the keys.
    pushSubscriptionsOf: (userId) => q(`SELECT id, label, created_at, last_ok_at FROM push_subscriptions WHERE user_id = ? ORDER BY id`).all(Number(userId)),
    // The hashes of a user's subscription addresses: a browser's page script tells by it whether its own is still kept.
    pushHashesOf: (userId) => q(`SELECT endpoint_hash FROM push_subscriptions WHERE user_id = ?`).all(Number(userId)).map((r) => r.endpoint_hash),
    // Every subscription of a user, opened, for sending.
    pushTargets: (userId) =>
      q(`SELECT * FROM push_subscriptions WHERE user_id = ?`)
        .all(Number(userId))
        .map((r) => ({ id: r.id, userId: r.user_id, endpoint: box.tryOpen(r.endpoint), p256dh: box.tryOpen(r.p256dh), auth: box.tryOpen(r.auth) }))
        .filter((r) => r.endpoint && r.p256dh && r.auth),
    // The users with at least one subscription.
    pushUsers: () => q(`SELECT DISTINCT user_id FROM push_subscriptions`).all().map((r) => r.user_id),
    hasPushSubscriptions: () => Boolean(q(`SELECT 1 FROM push_subscriptions LIMIT 1`).get()),
    pushDelivered: (id, now) => q(`UPDATE push_subscriptions SET last_ok_at = ? WHERE id = ?`).run(now, Number(id)),
    // Removed by its id, only the user's own (`userId`), or by its address (the browser said no more, or the push service
    // said it is gone).
    removePushSubscription: (id, userId) => q(`DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?`).run(Number(id), Number(userId)).changes > 0,
    removePushEndpoint: (endpoint, userId = null) =>
      (userId == null ? q(`DELETE FROM push_subscriptions WHERE endpoint_hash = ?`).run(sha256(endpoint)) : q(`DELETE FROM push_subscriptions WHERE endpoint_hash = ? AND user_id = ?`).run(sha256(endpoint), Number(userId))).changes > 0,
    removePushById: (id) => q(`DELETE FROM push_subscriptions WHERE id = ?`).run(Number(id)).changes > 0,

    // ---------- history of what was changed, never with the values ----------
    // `who`: an address, or { ip, id, username } when a signed-in user did it. The username is copied, so the
    // history still reads after that user is deleted.
    addEvent: (kind, args, who, now) => {
      const w = who !== null && typeof who === "object" ? who : { ip: who ?? null };
      q(`INSERT INTO events (at, kind, args, ip, user_id, username) VALUES (?, ?, ?, ?, ?, ?)`).run(now, kind, JSON.stringify(args ?? {}), w.ip ?? null, w.id ?? null, w.username ?? null);
      // A burst of noisy entries is trimmed as it comes, not only at the hourly clean-up.
      if (isNoisy(kind) && ++noisyWritten % 100 === 0) pruneNoisy(EVENT_NOISY_MAX);
    },
    events: (limit = 50, offset = 0) => q(`SELECT * FROM events ORDER BY id DESC LIMIT ? OFFSET ?`).all(limit, offset).map((e) => ({ ...e, args: JSON.parse(e.args) })),
    eventCount: () => q(`SELECT COUNT(*) AS n FROM events`).get().n,
    // Where a user signed in from, and when last.
    rememberAddress: (userId, ip, now) =>
      q(`INSERT INTO known_addresses (user_id, ip, last_at) VALUES (?, ?, ?) ON CONFLICT (user_id, ip) DO UPDATE SET last_at = excluded.last_at`).run(userId, String(ip), now),
    knownAddress: (userId, ip, since) => Boolean(q(`SELECT 1 FROM known_addresses WHERE user_id = ? AND ip = ? AND last_at >= ?`).get(userId, String(ip), since)),
    pruneKnownAddresses: (before) => q(`DELETE FROM known_addresses WHERE last_at < ?`).run(before).changes,
    // Kept EVENT_DAYS days. Within that, the noisy kinds (rule edits, sign-ins, locks: anyone signed in, or anyone
    // at all, can make many) keep their own EVENT_NOISY_MAX latest, and everything else (users, roles, passwords,
    // second steps, settings, apps) its own EVENT_MAX: a flood of one never pushes out the other.
    pruneEvents: (now, { days = EVENT_DAYS, max = EVENT_MAX, noisyMax = EVENT_NOISY_MAX } = {}) => {
      q(`DELETE FROM events WHERE at < ?`).run(now - days * DAY);
      pruneNoisy(noisyMax);
      q(`DELETE FROM events WHERE NOT (${NOISY}) AND id NOT IN (SELECT id FROM events WHERE NOT (${NOISY}) ORDER BY id DESC LIMIT ?)`).run(max);
    },

    // ---------- test codes ----------
    // A new code for an automation replaces the one it had. False when another automation has that code right now.
    setTestCode(ruleId, code, { userId = null, username = null }, now, expiresAt) {
      return tx(() => {
        if (q(`SELECT 1 FROM test_codes WHERE code = ? AND expires_at > ? AND rule_id != ?`).get(String(code), now, Number(ruleId))) return false;
        q(`INSERT INTO test_codes (rule_id, code, user_id, username, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (rule_id) DO UPDATE SET code = excluded.code, user_id = excluded.user_id, username = excluded.username, created_at = excluded.created_at, expires_at = excluded.expires_at, sender = NULL, uses = 0`).run(Number(ruleId), String(code), userId, username, now, expiresAt);
        return true;
      });
    },
    testCode: (ruleId, now) => q(`SELECT * FROM test_codes WHERE rule_id = ? AND expires_at > ?`).get(Number(ruleId), now) ?? null,
    // One use of a code by this sender: the first sender takes it, nobody else can, and it works TEST_USES times at
    // most. False when it cannot be used.
    useTestCode: (ruleId, sender, max, now) =>
      q(`UPDATE test_codes SET sender = COALESCE(sender, ?), uses = uses + 1 WHERE rule_id = ? AND expires_at > ? AND (sender IS NULL OR sender = ?) AND uses < ?`).run(String(sender), Number(ruleId), now, String(sender), max).changes > 0,
    testCodeByCode: (code, now) => q(`SELECT * FROM test_codes WHERE code = ? AND expires_at > ?`).get(String(code), now) ?? null,
    anyTestCode: (now) => Boolean(q(`SELECT 1 FROM test_codes WHERE expires_at > ? LIMIT 1`).get(now)),
    pruneTestCodes: (now) => q(`DELETE FROM test_codes WHERE expires_at <= ?`).run(now).changes,

    // ---------- settings ----------
    getSecret: (key) => {
      const v = q(`SELECT value FROM settings WHERE key = ?`).get(key)?.value;
      return v == null ? null : box.tryOpen(v);
    },
    setSecret: (key, value) => q(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(key, box.seal(String(value))),
    getSetting: (key) => q(`SELECT value FROM settings WHERE key = ?`).get(key)?.value ?? null,
    setSetting: (key, value) => q(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(key, String(value)),
    deleteSetting: (key) => q(`DELETE FROM settings WHERE key = ?`).run(key),
    compact,
    anyComment: () => Boolean(q(`SELECT 1 FROM comments LIMIT 1`).get()),
    // Whether a test code has ever set an automation off here (the first steps in Resumen).
    anyTestRun: () => Boolean(q(`SELECT 1 FROM settings WHERE key = 'first_test_at'`).get() || q(`SELECT 1 FROM comments WHERE test = 1 LIMIT 1`).get() || q(`SELECT 1 FROM events WHERE kind = 'rules.tested' LIMIT 1`).get()),
    // A small write, for /healthz: throws when the database cannot be written (a full disk, a read-only file).
    probe: (at) => q(`INSERT INTO settings (key, value) VALUES ('health_probe', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(String(at)),
    // The schema brought up to date at this start ({ from, to, copy }), or null.
    migration,
    schemaVersion: () => db.prepare("PRAGMA user_version").get().user_version,
    close: () => {
      cache.clear();
      db.close();
    },
  };
}

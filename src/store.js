import { DatabaseSync } from "node:sqlite";

// comments.status: ignored (no rule, or an account we do not know) | repeat (cooldown) | queued | sent | dry_run |
// failed | expired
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
CREATE TABLE IF NOT EXISTS events (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  at   INTEGER NOT NULL,
  kind TEXT NOT NULL,
  args TEXT NOT NULL DEFAULT '{}',
  ip   TEXT
);
`;

// Columns added after the first release. An older database gets them on start.
const ADDED = { comments: { account_id: "TEXT", username: "TEXT", text: "TEXT" }, rules: { dm_variants: "TEXT NOT NULL DEFAULT '[]'" }, accounts: { app_id: "INTEGER" } };

const DAY = 24 * 60 * 60 * 1000;
// A comment row stays at least this long, whatever the log's retention: Meta can deliver a webhook again, and the
// row is what tells a second delivery from a new comment. Past the 7 days in which a private reply is allowed, a late
// delivery could not be answered anyway; one more day covers clocks and time zones.
export const DEDUP_DAYS = 8;
// The history of changes: this long, and never more than this many entries.
export const EVENT_DAYS = 180;
export const EVENT_MAX = 2000;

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
  enabled: Boolean(r.enabled),
  updated_at: r.updated_at,
});

// A rule as parseRules() returns it, or a shorter one with only dmText / publicReplies.
const dmOf = (r) => r.dmVariants ?? [{ text: r.dmText, weight: 1 }];
const publicOf = (r) => r.publicVariants ?? (r.publicReplies ?? []).map((text) => ({ text, weight: 1 }));

// `box` seals what must not be readable in a copy of the file: account tokens, app secrets and the secret settings.
export function openStore(path, { box = PLAIN } = {}) {
  const db = new DatabaseSync(path);
  // secure_delete: what is deleted or replaced is overwritten in the file, not left in a free page.
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;");
  db.exec(SCHEMA);
  for (const [table, cols] of Object.entries(ADDED)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [name, type] of Object.entries(cols)) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS comments_account ON comments (account_id, created_at)");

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
  // Rewrites the whole file, so nothing an older version wrote unsealed stays in a free page or in the log.
  const compact = () => {
    if (path !== ":memory:") db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
  };
  if (open.length) compact();
  // A token sealed with another key reads as missing: the account shows up as needing a new login.
  const accountRow = (a) => (a ? { ...a, token: a.token ? box.tryOpen(a.token) : null } : null);
  const appRow = (a) => (a ? { ...a, app_secret: box.tryOpen(a.app_secret) ?? "", verify_token: box.tryOpen(a.verify_token) ?? "" } : null);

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

  return {
    // ---------- comments ----------
    // False when the comment was already there: a re-delivered webhook.
    insert: (c, rule, status, now) =>
      q(`INSERT OR IGNORE INTO comments (comment_id, user_id, media_id, rule, status, retry_at, created_at, account_id, username, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        c.commentId,
        c.userId,
        c.mediaId,
        rule,
        status,
        status === "queued" ? now : null,
        now,
        c.accountId ?? null,
        c.username ?? null,
        c.text ?? null,
      ).changes > 0,
    get: (id) => q(`SELECT * FROM comments WHERE comment_id = ?`).get(id) ?? null,
    hasRecent: (userId, rule, since, exceptId) =>
      Boolean(q(`SELECT 1 FROM comments WHERE user_id = ? AND rule = ? AND comment_id != ? AND status IN ('sent', 'queued', 'dry_run') AND created_at >= ? LIMIT 1`).get(userId, rule, exceptId, since)),
    // The oldest comment that is due, leaving out the accounts that cannot send right now.
    nextDue(now, blocked = []) {
      const skip = blocked.length ? `AND (account_id IS NULL OR account_id NOT IN (${blocked.map(() => "?").join(",")}))` : "";
      return db.prepare(`SELECT * FROM comments WHERE status = 'queued' AND retry_at <= ? ${skip} ORDER BY created_at LIMIT 1`).get(now, ...blocked) ?? null;
    },
    sentSince: (since, accountId = null) =>
      accountId === null
        ? q(`SELECT COUNT(*) AS n FROM comments WHERE status = 'sent' AND sent_at >= ?`).get(since).n
        : q(`SELECT COUNT(*) AS n FROM comments WHERE status = 'sent' AND sent_at >= ? AND account_id = ?`).get(since, accountId).n,
    queued: (accountId = null) =>
      accountId === null ? q(`SELECT COUNT(*) AS n FROM comments WHERE status = 'queued'`).get().n : q(`SELECT COUNT(*) AS n FROM comments WHERE status = 'queued' AND account_id = ?`).get(accountId).n,
    markSent: (id, now) => q(`UPDATE comments SET status = 'sent', sent_at = ?, error = NULL WHERE comment_id = ?`).run(now, id),
    markDone: (id, status, error = null) => q(`UPDATE comments SET status = ?, error = ?, retry_at = NULL WHERE comment_id = ?`).run(status, error, id),
    retryLater: (id, attempts, retryAt, error) => q(`UPDATE comments SET attempts = ?, retry_at = ?, error = ? WHERE comment_id = ?`).run(attempts, retryAt, error, id),
    expire: (before) => q(`UPDATE comments SET status = 'expired', retry_at = NULL WHERE status = 'queued' AND created_at < ?`).run(before).changes,
    // The log keeps `days` days: an older row is deleted, unless something still needs it. Then it stays, without the
    // comment text, the username or the error, only as long as that need lasts:
    //  - while it is queued (the queue expires it after 7 days, then it goes like any other);
    //  - for DEDUP_DAYS after it came in, so a webhook delivered again is not answered twice;
    //  - while the waiting period of its rule still counts it: a sent, queued or simulated row of a rule that exists,
    //    younger than that rule's cooldown_days today. A deleted or renamed rule protects nothing.
    // Notifications already delivered or given up go at `days` too. Pending ones carry their own payload.
    prune({ now, days }) {
      const before = now - days * DAY;
      const needed = `status = 'queued' OR created_at >= ? OR (status IN ('sent', 'queued', 'dry_run') AND EXISTS (SELECT 1 FROM rules r WHERE r.name = comments.rule AND r.cooldown_days > 0 AND comments.created_at >= ? - r.cooldown_days * ${DAY}))`;
      const deleted = q(`DELETE FROM comments WHERE created_at < ? AND NOT (${needed})`).run(before, now - DEDUP_DAYS * DAY, now).changes;
      const stripped = q(`UPDATE comments SET text = NULL, username = NULL, error = NULL WHERE created_at < ? AND status != 'queued' AND (text IS NOT NULL OR username IS NOT NULL OR error IS NOT NULL)`).run(before).changes;
      const notes = q(`DELETE FROM notifications WHERE status != 'pending' AND created_at < ?`).run(before).changes;
      // secure_delete has zeroed what went; the write-ahead log still holds the old pages until it is reset.
      if ((deleted || stripped || notes) && path !== ":memory:") db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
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
    rulesPage: (limit, offset) => q(`SELECT * FROM rules ORDER BY id LIMIT ? OFFSET ?`).all(limit, offset).map(ruleRow),
    ruleCount: () => q(`SELECT COUNT(*) AS n FROM rules`).get().n,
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
    saveAccount({ id, username = null, token = null, appId = null }, now) {
      q(`INSERT INTO accounts (id, username, token, token_at, token_ok, connected_at, app_id) VALUES (?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           username = COALESCE(excluded.username, username),
           app_id = COALESCE(excluded.app_id, app_id),
           token_at = CASE WHEN excluded.token IS NULL THEN token_at ELSE excluded.token_at END,
           token_ok = CASE WHEN excluded.token IS NULL THEN token_ok ELSE 1 END,
           token = COALESCE(excluded.token, token)`).run(String(id), username, token ? box.seal(token) : null, token ? now : null, now, appId);
    },
    setTokenOk: (id, ok) => q(`UPDATE accounts SET token_ok = ? WHERE id = ?`).run(ok ? 1 : 0, String(id)),
    // An account kept from an older install without its id takes the id of the first webhook it gets.
    renameAccount(from, to) {
      q(`UPDATE accounts SET id = ? WHERE id = ?`).run(String(to), String(from));
      q(`UPDATE comments SET account_id = ? WHERE account_id = ?`).run(String(to), String(from));
      q(`UPDATE rules SET account_id = ? WHERE account_id = ?`).run(String(to), String(from));
      rulesVersion++;
    },
    deleteAccount: (id) => q(`DELETE FROM accounts WHERE id = ?`).run(String(id)).changes > 0,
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
      return Number(
        q(`INSERT INTO rules (name, account_id, keywords, media_id, dm_text, dm_variants, public_replies, cooldown_days, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          r.name,
          r.accountId ?? null,
          JSON.stringify(r.keywords),
          r.mediaId ?? null,
          dmOf(r)[0].text,
          JSON.stringify(dmOf(r)),
          JSON.stringify(publicOf(r)),
          r.cooldownDays ?? 0,
          r.enabled === false ? 0 : 1,
          now,
          now,
        ).lastInsertRowid,
      );
    },
    updateRule(id, r, now) {
      rulesVersion++;
      return (
        q(`UPDATE rules SET name = ?, account_id = ?, keywords = ?, media_id = ?, dm_text = ?, dm_variants = ?, public_replies = ?, cooldown_days = ?, enabled = ?, updated_at = ? WHERE id = ?`).run(
          r.name,
          r.accountId ?? null,
          JSON.stringify(r.keywords),
          r.mediaId ?? null,
          dmOf(r)[0].text,
          JSON.stringify(dmOf(r)),
          JSON.stringify(publicOf(r)),
          r.cooldownDays ?? 0,
          r.enabled === false ? 0 : 1,
          now,
          Number(id),
        ).changes > 0
      );
    },
    setRuleEnabled(id, enabled, now) {
      rulesVersion++;
      return q(`UPDATE rules SET enabled = ?, updated_at = ? WHERE id = ?`).run(enabled ? 1 : 0, now, Number(id)).changes > 0;
    },
    deleteRule(id) {
      rulesVersion++;
      return q(`DELETE FROM rules WHERE id = ?`).run(Number(id)).changes > 0;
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
    insertSession: (s) => q(`INSERT INTO sessions (id_hash, stage, csrf, created_at, last_seen, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(s.idHash, s.stage, s.csrf, s.now, s.now, s.ip ?? null, s.userAgent ?? null),
    session: (idHash) => q(`SELECT * FROM sessions WHERE id_hash = ?`).get(idHash) ?? null,
    touchSession: (idHash, now) => q(`UPDATE sessions SET last_seen = ? WHERE id_hash = ?`).run(now, idHash),
    deleteSession: (idHash) => q(`DELETE FROM sessions WHERE id_hash = ?`).run(idHash).changes > 0,
    deleteOtherSessions: (idHash) => q(`DELETE FROM sessions WHERE id_hash != ?`).run(idHash ?? "").changes,
    deleteSessionsBefore: (lastSeen, created) => q(`DELETE FROM sessions WHERE last_seen < ? OR created_at < ?`).run(lastSeen, created).changes,
    sessions: () => q(`SELECT * FROM sessions WHERE stage = 'full' ORDER BY last_seen DESC`).all(),

    // ---------- failed sign-ins ----------
    attempt: (key) => q(`SELECT * FROM login_attempts WHERE key = ?`).get(key) ?? null,
    saveAttempt: (a) =>
      q(`INSERT INTO login_attempts (key, failures, first_at, locked_until, lock_count) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET failures = excluded.failures, first_at = excluded.first_at, locked_until = excluded.locked_until, lock_count = excluded.lock_count`).run(a.key, a.failures, a.first_at, a.locked_until ?? null, a.lock_count ?? 0),
    clearAttempt: (key) => q(`DELETE FROM login_attempts WHERE key = ?`).run(key),
    pruneAttempts: (before) => q(`DELETE FROM login_attempts WHERE first_at < ? AND (locked_until IS NULL OR locked_until < ?)`).run(before, before),

    // ---------- recovery codes ----------
    replaceRecoveryCodes(hashes) {
      q(`DELETE FROM recovery_codes`).run();
      for (const h of hashes) q(`INSERT INTO recovery_codes (code_hash) VALUES (?)`).run(h);
    },
    // True once per code.
    useRecoveryCode: (hash, now) => q(`UPDATE recovery_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL`).run(now, hash).changes > 0,
    recoveryCodesLeft: () => q(`SELECT COUNT(*) AS n FROM recovery_codes WHERE used_at IS NULL`).get().n,

    // ---------- history of what was changed, never with the values ----------
    addEvent: (kind, args, ip, now) => q(`INSERT INTO events (at, kind, args, ip) VALUES (?, ?, ?, ?)`).run(now, kind, JSON.stringify(args ?? {}), ip ?? null),
    events: (limit = 50, offset = 0) => q(`SELECT * FROM events ORDER BY id DESC LIMIT ? OFFSET ?`).all(limit, offset).map((e) => ({ ...e, args: JSON.parse(e.args) })),
    eventCount: () => q(`SELECT COUNT(*) AS n FROM events`).get().n,
    // Kept EVENT_DAYS days, and never more than EVENT_MAX entries: a burst cannot push out last month's changes
    // unless it is larger than that.
    pruneEvents: (now, { days = EVENT_DAYS, max = EVENT_MAX } = {}) => {
      q(`DELETE FROM events WHERE at < ?`).run(now - days * DAY);
      q(`DELETE FROM events WHERE id <= (SELECT COALESCE(MAX(id), 0) FROM events) - ?`).run(max);
    },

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
    close: () => {
      cache.clear();
      db.close();
    },
  };
}

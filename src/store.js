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
`;

// Columns added after the first release. An older database gets them on start.
const ADDED = { comments: { account_id: "TEXT", username: "TEXT", text: "TEXT" }, rules: { dm_variants: "TEXT NOT NULL DEFAULT '[]'" } };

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

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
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

  // WHERE for the log page and its counter.
  const filter = ({ account, rule, status, q: text } = {}) => {
    const where = [];
    const args = [];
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
    // After the retention time: unmatched comments go, the rest lose the comment text and the username.
    prune(before) {
      const gone = q(`DELETE FROM comments WHERE status = 'ignored' AND created_at < ?`).run(before).changes;
      const cleared = q(`UPDATE comments SET text = NULL, username = NULL WHERE created_at < ? AND (text IS NOT NULL OR username IS NOT NULL)`).run(before).changes;
      q(`DELETE FROM notifications WHERE status != 'pending' AND created_at < ?`).run(before);
      return gone + cleared;
    },
    counts(accountId = null) {
      const where = accountId === null ? "" : "WHERE account_id = ?";
      const rows = db.prepare(`SELECT status, COUNT(*) AS n FROM comments ${where} GROUP BY status`).all(...(accountId === null ? [] : [accountId]));
      const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
      return { comments: rows.reduce((a, r) => a + r.n, 0), sent: by.sent ?? 0, dryRun: by.dry_run ?? 0, failed: by.failed ?? 0, queued: by.queued ?? 0 };
    },
    search(f = {}, limit = 50, offset = 0) {
      const { sql, args } = filter(f);
      return {
        total: db.prepare(`SELECT COUNT(*) AS n FROM comments ${sql}`).get(...args).n,
        rows: db.prepare(`SELECT * FROM comments ${sql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`).all(...args, limit, offset),
      };
    },

    // ---------- accounts ----------
    accounts: () => q(`SELECT * FROM accounts ORDER BY connected_at, id`).all(),
    account: (id) => q(`SELECT * FROM accounts WHERE id = ?`).get(String(id)) ?? null,
    // New account, or a new token / username for one we have. Empty values keep what was stored.
    saveAccount({ id, username = null, token = null }, now) {
      q(`INSERT INTO accounts (id, username, token, token_at, token_ok, connected_at) VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT (id) DO UPDATE SET
           username = COALESCE(excluded.username, username),
           token_at = CASE WHEN excluded.token IS NULL THEN token_at ELSE excluded.token_at END,
           token_ok = CASE WHEN excluded.token IS NULL THEN token_ok ELSE 1 END,
           token = COALESCE(excluded.token, token)`).run(String(id), username, token, token ? now : null, now);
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

    // ---------- settings ----------
    getSetting: (key) => q(`SELECT value FROM settings WHERE key = ?`).get(key)?.value ?? null,
    setSetting: (key, value) => q(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(key, String(value)),
    deleteSetting: (key) => q(`DELETE FROM settings WHERE key = ?`).run(key),
    close: () => {
      cache.clear();
      db.close();
    },
  };
}

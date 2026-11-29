// Everything comes from the environment. Secrets are never logged (src/log.js).

const bool = (v) => /^(1|true|yes|on)$/i.test(String(v ?? "").trim());
const int = (v, d) => (Number.isFinite(Number(v)) && String(v ?? "").trim() !== "" ? Number(v) : d);
const str = (v) => String(v ?? "").trim();

export function loadConfig(env = process.env) {
  const c = {
    appId: str(env.META_APP_ID),
    appSecret: str(env.META_APP_SECRET),
    loginConfigId: str(env.META_LOGIN_CONFIG_ID),
    verifyToken: str(env.META_VERIFY_TOKEN),
    // Single-account setup from before the panel. Read once, to create the first account.
    accessToken: str(env.IG_ACCESS_TOKEN),
    accountId: str(env.IG_ACCOUNT_ID),
    publicUrl: str(env.PUBLIC_URL).replace(/\/+$/, ""),
    port: int(env.PORT, 8787),
    // Imported once into the database when it has no rules. After that the panel is where rules live.
    rulesFile: env.RULES_FILE || "./rules.json",
    dataDir: env.DATA_DIR || "./data",
    dryRun: bool(env.DRY_RUN),
    graphVersion: env.GRAPH_VERSION || "v26.0",
    // Instagram allows 750 private replies an hour per account. Stay under it.
    hourlyBudget: int(env.HOURLY_BUDGET, 700),
    sendGapMs: int(env.SEND_GAP_MS, 1000),
    maxAttempts: int(env.MAX_ATTEMPTS, 12),
    // Comment text and usernames are kept this long for the panel's log.
    retentionDays: int(env.LOG_RETENTION_DAYS, 30),
    // The panel is off without a password.
    panelPassword: str(env.PANEL_PASSWORD),
    // true when a reverse proxy sets X-Forwarded-For, so the login limit counts per visitor.
    trustProxy: bool(env.TRUST_PROXY),
    notifyWebhookUrl: str(env.NOTIFY_WEBHOOK_URL),
    notifyWebhookSecret: str(env.NOTIFY_WEBHOOK_SECRET),
    telegramBotToken: str(env.NOTIFY_TELEGRAM_BOT_TOKEN),
    telegramChatId: str(env.NOTIFY_TELEGRAM_CHAT_ID),
    notifyMaxAttempts: int(env.NOTIFY_MAX_ATTEMPTS, 6),
  };
  const missing = [];
  if (!c.appSecret) missing.push("META_APP_SECRET");
  if (!c.verifyToken) missing.push("META_VERIFY_TOKEN");
  if (missing.length) throw new Error(`missing env: ${missing.join(", ")}`);
  if (c.panelPassword && c.panelPassword.length < 12) throw new Error("PANEL_PASSWORD must have at least 12 characters");
  if (c.notifyWebhookUrl && !/^https?:\/\//i.test(c.notifyWebhookUrl)) throw new Error("NOTIFY_WEBHOOK_URL must start with http:// or https://");
  if (c.notifyWebhookUrl && !c.notifyWebhookSecret) throw new Error("NOTIFY_WEBHOOK_SECRET is needed with NOTIFY_WEBHOOK_URL");
  return c;
}

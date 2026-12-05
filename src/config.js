// What the environment sets. The values under "Settings" in the panel start from here and then live in the
// database (src/settings.js); the rest is read from the environment only. Secrets are never logged (src/log.js).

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
    // Automated messages one person may get from one account in a day, whatever set them off: stops two automated
    // accounts from answering each other for ever.
    personDailyCap: int(env.PERSON_DAILY_CAP, 5),
    // Replies typed in the inbox between 24 hours and 7 days after the person's last message, tagged human agent. On
    // unless set to false: it needs Meta's approval of the Human Agent feature, and it turns itself off when Meta
    // refuses it.
    humanAgent: str(env.HUMAN_AGENT) === "" ? true : bool(env.HUMAN_AGENT),
    // Messages typed in the Instagram app, read back every this many minutes (2 to 60). On unless set to false. Then
    // changed under Settings.
    appSync: str(env.APP_SYNC) === "" ? true : bool(env.APP_SYNC),
    appSyncMinutes: int(env.APP_SYNC_MINUTES, 5),
    // Over the hourly budget: after this many minutes in the queue, a comment of an automation that allows it gets a
    // public reply asking the person to write the keyword by private message.
    overLimitMinutes: int(env.OVER_LIMIT_MINUTES, 30),
    // Those public replies per hour and account: kept small, so a busy post does not fill with the same text.
    publicReplyBudget: int(env.PUBLIC_REPLY_BUDGET, 20),
    sendGapMs: int(env.SEND_GAP_MS, 1000),
    maxAttempts: int(env.MAX_ATTEMPTS, 12),
    // Comment text and usernames are kept this long for the panel's log.
    retentionDays: int(env.LOG_RETENTION_DAYS, 30),
    // How long a counted link keeps working after it is sent.
    linkDays: int(env.LINK_RETENTION_DAYS, 90),
    // How long the inbox keeps a conversation's messages.
    conversationDays: int(env.CONVERSATION_RETENTION_DAYS, 30),
    // How long a contact with a tag is kept after its last message, when longer than the conversations (0: the same).
    taggedContactDays: int(env.TAGGED_CONTACT_RETENTION_DAYS, 0),
    // The first user's password, and the way back in: a new value resets the password of PANEL_USERNAME.
    panelPassword: str(env.PANEL_PASSWORD),
    panelUsername: str(env.PANEL_USERNAME).toLowerCase() || "admin",
    // true (or a number of proxies) when a reverse proxy sets X-Forwarded-For, so the login limit counts per visitor.
    // true is one proxy: the last entry of X-Forwarded-For is the visitor. N: the Nth entry from the end (Cloudflare,
    // then Caddy: 2).
    trustProxy: bool(env.TRUST_PROXY) || /^[1-9]$/.test(str(env.TRUST_PROXY)),
    proxyHops: /^[1-9]$/.test(str(env.TRUST_PROXY)) ? Number(str(env.TRUST_PROXY)) : 1,
    // With TRUST_PROXY: a header the proxy sets to the visitor's address (X-Real-IP, CF-Connecting-IP), read instead of
    // X-Forwarded-For when the request comes from the proxy (TRUSTED_PROXIES, by default this machine or a private
    // network, where a proxy on the same host or Docker network connects from).
    clientIpHeader: str(env.CLIENT_IP_HEADER).toLowerCase(),
    trustedProxies: str(env.TRUSTED_PROXIES).split(",").map((v) => v.trim()).filter(Boolean),
    // The push services browser notifications may go to: domains, comma-separated (a name matches itself and any name
    // under it). Empty: the browsers' own (see PUSH_HOSTS in push.js). "*": any public name.
    pushHosts: str(env.PUSH_HOSTS).split(",").map((h) => h.trim().toLowerCase().replace(/^\*?\./, "")).filter(Boolean),
    notifyWebhookUrl: str(env.NOTIFY_WEBHOOK_URL),
    notifyWebhookSecret: str(env.NOTIFY_WEBHOOK_SECRET),
    telegramBotToken: str(env.NOTIFY_TELEGRAM_BOT_TOKEN),
    telegramChatId: str(env.NOTIFY_TELEGRAM_CHAT_ID),
    notifyMaxAttempts: int(env.NOTIFY_MAX_ATTEMPTS, 6),
    // The owner's alerts: a message due to go out that waited this many minutes (and could have gone: neither held by
    // Meta nor over the hourly budget), and no webhook for this many hours while automations are on.
    alertQueueMinutes: int(env.ALERT_QUEUE_MINUTES, 15),
    alertWebhookHours: int(env.ALERT_WEBHOOK_HOURS, 48),
    // /healthz answers only { "ok": true } to anybody; with "Authorization: Bearer <this>" (or an administrator's panel
    // session) it gives the state of every account, the queues and the webhook.
    healthToken: str(env.HEALTH_TOKEN),
    // Seals tokens and secrets in the database. Without it a key is made and kept in the data folder.
    secretKey: str(env.REPLYBITS_SECRET_KEY),
    // Optional: a Sentry or GlitchTip project that receives this service's errors.
    errorDsn: str(env.ERROR_REPORTING_DSN),
    environment: str(env.REPLYBITS_ENVIRONMENT) || "production",
    // A panel session nobody uses ends after this many minutes (5 to 720). Then changed under Settings.
    sessionIdleMinutes: int(env.SESSION_IDLE_MINUTES, 30),
    // The panel's language for anyone who has not picked one: es or en. Then changed under Settings.
    language: str(env.PANEL_LANGUAGE).toLowerCase() || "es",
  };
  // The text each variable had, to tell a value that was set from a default and a new value from the one seen
  // at the last start.
  c.fromEnv = {
    dryRun: str(env.DRY_RUN),
    hourlyBudget: str(env.HOURLY_BUDGET),
    personDailyCap: str(env.PERSON_DAILY_CAP),
    humanAgent: str(env.HUMAN_AGENT),
    appSync: str(env.APP_SYNC),
    appSyncMinutes: str(env.APP_SYNC_MINUTES),
    overLimitMinutes: str(env.OVER_LIMIT_MINUTES),
    publicReplyBudget: str(env.PUBLIC_REPLY_BUDGET),
    retentionDays: str(env.LOG_RETENTION_DAYS),
    linkDays: str(env.LINK_RETENTION_DAYS),
    conversationDays: str(env.CONVERSATION_RETENTION_DAYS),
    taggedContactDays: str(env.TAGGED_CONTACT_RETENTION_DAYS),
    notifyWebhookUrl: c.notifyWebhookUrl,
    notifyWebhookSecret: c.notifyWebhookSecret,
    telegramBotToken: c.telegramBotToken,
    telegramChatId: c.telegramChatId,
    errorDsn: c.errorDsn,
    language: str(env.PANEL_LANGUAGE),
    sessionIdleMinutes: str(env.SESSION_IDLE_MINUTES),
  };
  if (Boolean(c.appSecret) !== Boolean(c.verifyToken)) throw new Error("META_APP_SECRET and META_VERIFY_TOKEN go together: set both, or neither and add the app in the panel");
  if (c.panelPassword && c.panelPassword.length < 12) throw new Error("PANEL_PASSWORD must have at least 12 characters");
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(c.panelUsername)) throw new Error("PANEL_USERNAME: 3 to 32 of a-z, 0-9, dot, dash and underscore, starting with a letter or a digit");
  if (c.healthToken && c.healthToken.length < 16) throw new Error("HEALTH_TOKEN must have at least 16 characters (openssl rand -base64 24)");
  if (c.clientIpHeader && !/^[a-z0-9-]{1,64}$/.test(c.clientIpHeader)) throw new Error("CLIENT_IP_HEADER: a header name, such as X-Real-IP or CF-Connecting-IP");
  if (c.clientIpHeader && !c.trustProxy) throw new Error("CLIENT_IP_HEADER needs TRUST_PROXY=true: the header is only read from your proxy");
  for (const p of c.trustedProxies) if (!/^[0-9a-f.:]+(\/\d{1,3})?$/i.test(p)) throw new Error(`TRUSTED_PROXIES: "${p}" is not an address or a range such as 172.16.0.0/12`);
  if (c.notifyWebhookUrl && !/^https?:\/\//i.test(c.notifyWebhookUrl)) throw new Error("NOTIFY_WEBHOOK_URL must start with http:// or https://");
  return c;
}

import { createHash } from "node:crypto";
import { hint } from "./secretbox.js";

const sha = (s) => createHash("sha256").update(String(s)).digest("hex");

// The values the panel can change. Each one starts from its environment variable and then lives in the database:
// a variable only counts again when its text is different from the one seen at the last start, so an old .env
// never undoes a change made in the panel.
export const FIELDS = [
  { key: "dryRun", env: "DRY_RUN", type: "bool" },
  { key: "hourlyBudget", env: "HOURLY_BUDGET", type: "int", min: 1, max: 750 },
  { key: "personDailyCap", env: "PERSON_DAILY_CAP", type: "int", min: 1, max: 100 },
  { key: "humanAgent", env: "HUMAN_AGENT", type: "bool" },
  // The sync of messages typed in the Instagram app (appsync.js): on or off, and every how many minutes.
  { key: "appSync", env: "APP_SYNC", type: "bool" },
  { key: "appSyncMinutes", env: "APP_SYNC_MINUTES", type: "int", min: 2, max: 60 },
  { key: "overLimitMinutes", env: "OVER_LIMIT_MINUTES", type: "int", min: 5, max: 1440 },
  { key: "publicReplyBudget", env: "PUBLIC_REPLY_BUDGET", type: "int", min: 1, max: 200 },
  { key: "retentionDays", env: "LOG_RETENTION_DAYS", type: "int", min: 1, max: 3650 },
  { key: "linkDays", env: "LINK_RETENTION_DAYS", type: "int", min: 7, max: 3650 },
  { key: "conversationDays", env: "CONVERSATION_RETENTION_DAYS", type: "int", min: 1, max: 3650 },
  // A tagged contact may be kept longer than its messages, up to two years.
  { key: "taggedContactDays", env: "TAGGED_CONTACT_RETENTION_DAYS", type: "int", min: 0, max: 730 },
  { key: "notifyWebhookUrl", env: "NOTIFY_WEBHOOK_URL", type: "url" },
  { key: "notifyWebhookSecret", env: "NOTIFY_WEBHOOK_SECRET", type: "secret", min: 16 },
  { key: "telegramBotToken", env: "NOTIFY_TELEGRAM_BOT_TOKEN", type: "secret", pattern: /^\d{5,}:[\w-]{30,}$/ },
  { key: "telegramChatId", env: "NOTIFY_TELEGRAM_CHAT_ID", type: "text", pattern: /^-?\d{1,20}$|^@\w{4,64}$/ },
  { key: "errorDsn", env: "ERROR_REPORTING_DSN", type: "secret", dsn: true },
  { key: "language", env: "PANEL_LANGUAGE", type: "choice", choices: ["es", "en"] },
  // Minutes a panel session may go unused: 5 minutes to 12 hours.
  { key: "sessionIdleMinutes", env: "SESSION_IDLE_MINUTES", type: "int", min: 5, max: 720 },
];
const BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));

// https://<key>@<host>/<project>, as Sentry and GlitchTip give it.
export function parseDsn(dsn) {
  let u;
  try {
    u = new URL(String(dsn ?? "").trim());
  } catch {
    return null;
  }
  const parts = u.pathname.split("/").filter(Boolean);
  const project = parts.pop();
  if (!/^https?:$/.test(u.protocol) || !u.username || !project || !/^\w+$/.test(project)) return null;
  const prefix = parts.length ? `/${parts.join("/")}` : "";
  return { key: u.username, project, url: `${u.protocol}//${u.host}${prefix}/api/${project}/envelope/` };
}

// Text from a form or a variable -> the value, or { error: <code> }.
export function parseValue(field, text) {
  const v = String(text ?? "").trim();
  if (field.type === "bool") return { value: /^(1|true|yes|on)$/i.test(v) };
  if (field.type === "choice") return field.choices.includes(v.toLowerCase()) ? { value: v.toLowerCase() } : { error: "invalid" };
  if (v === "") return { value: "" };
  if (/[\u0000-\u001f\u007f]/.test(v)) return { error: "invalid" };
  if (field.type === "int") {
    const n = Number(v);
    return Number.isInteger(n) && n >= field.min && n <= field.max ? { value: n } : { error: "range" };
  }
  if (field.type === "url") {
    try {
      const u = new URL(v);
      return /^https?:$/.test(u.protocol) && !u.username && !u.password ? { value: v } : { error: "url" };
    } catch {
      return { error: "url" };
    }
  }
  if (field.dsn && !parseDsn(v)) return { error: "dsn" };
  if (field.min && v.length < field.min) return { error: "short" };
  if (field.pattern && !field.pattern.test(v)) return { error: "invalid" };
  if (v.length > 2000) return { error: "invalid" };
  return { value: v };
}

export function createSettings({ store, config, log, now = Date.now }) {
  const isSecret = (f) => f.type === "secret";
  const stored = (f) => (isSecret(f) ? store.getSecret(`cfg:${f.key}`) : store.getSetting(`cfg:${f.key}`));
  const write = (f, value) => {
    const text = f.type === "bool" ? (value ? "true" : "false") : String(value);
    if (text === "" && f.type !== "bool") store.deleteSetting(`cfg:${f.key}`);
    else if (isSecret(f)) store.setSecret(`cfg:${f.key}`, text);
    else store.setSetting(`cfg:${f.key}`, text);
  };
  const apply = (f, value) => {
    config[f.key] = value;
    if (isSecret(f) && value) log.addSecret(value);
  };

  for (const f of FIELDS) {
    const env = config.fromEnv?.[f.key] ?? "";
    if (env !== "" && store.getSetting(`env_seen:${f.env}`) !== sha(env)) {
      const parsed = parseValue(f, env);
      if (parsed.error) log("settings", { level: "warn", decision: "skip", name: f.env, reason: `invalid_${parsed.error}` });
      else {
        const before = stored(f);
        write(f, parsed.value);
        if (before !== null) {
          store.addEvent("settings.from_env", { name: f.env }, null, now());
          log("settings", { decision: "imported", name: f.env });
        }
      }
      store.setSetting(`env_seen:${f.env}`, sha(env));
    }
    const text = stored(f);
    if (text === null) {
      // A choice from the environment that is not one of its values falls back to the first one.
      apply(f, f.type === "choice" && !f.choices.includes(config[f.key]) ? f.choices[0] : (config[f.key] ?? (f.type === "bool" ? false : "")));
      continue;
    }
    const parsed = parseValue(f, text);
    if (!parsed.error) apply(f, parsed.value);
  }

  return {
    fields: FIELDS,
    get: (key) => config[key],
    // What a page may show: never a secret, only whether there is one and how it ends.
    view: () => Object.fromEntries(FIELDS.map((f) => [f.key, isSecret(f) ? { configured: Boolean(config[f.key]), hint: config[f.key] ? hint(config[f.key]) : null } : { value: config[f.key] }])),
    // `values` is { key: text }. An empty secret keeps the stored one, unless its key is in `clear`. Returns the
    // errors by key; nothing is saved when there is one.
    save(values, { clear = [], ip = null } = {}) {
      const next = {};
      const errors = {};
      for (const [key, text] of Object.entries(values)) {
        const f = BY_KEY.get(key);
        if (!f) continue;
        if (isSecret(f) && String(text ?? "").trim() === "") {
          if (clear.includes(key)) next[key] = "";
          continue;
        }
        const parsed = parseValue(f, text);
        if (parsed.error) errors[key] = parsed.error;
        else next[key] = parsed.value;
      }
      const after = (key) => (key in next ? next[key] : config[key]);
      // A field that is already wrong keeps its own reason.
      if (after("notifyWebhookUrl") && !after("notifyWebhookSecret")) errors.notifyWebhookSecret ??= "needed";
      if (Boolean(after("telegramBotToken")) !== Boolean(after("telegramChatId"))) errors[after("telegramBotToken") ? "telegramChatId" : "telegramBotToken"] ??= "needed";
      if (Object.keys(errors).length) return { errors, changed: [] };
      const changed = [];
      for (const [key, value] of Object.entries(next)) {
        if (config[key] === value) continue;
        const f = BY_KEY.get(key);
        write(f, value);
        apply(f, value);
        changed.push(key);
        store.addEvent("settings.changed", { name: f.env }, ip, now());
        log("settings", { decision: "changed", name: f.env });
      }
      return { errors, changed };
    },
  };
}

import { createApp } from "../src/app.js";
import { parseRules } from "../src/rules.js";

export const ACCOUNT = "17841400000000000";
export const SECRET = "test-app-secret-0123456789";
export const UNIFIED_TOKEN = "EAAtestTOKENabcdefghijklmnopqrstuvwxyz0123456789";
export const IG_TOKEN = "IGtestTOKENabcdefghijklmnopqrstuvwxyz0123456789";

export const RULES = {
  rules: [
    { name: "demo", keywords: ["DEMO"], media_id: "all", dm_text: "Hola. Tu demo: https://example.test/demo", public_reply: "Te lo envio por privado" },
    { name: "reel", keywords: ["guía", "info ya"], media_id: "MEDIA_1", dm_text: "La guia: https://example.test/demo", cooldown_days: 30 },
  ],
};

// A "comments" webhook as Meta sends it. `key` is "id" (Instagram login) or "comment_id" (Unified login).
export const commentPayload = ({ id = "c1", text = "DEMO", userId = "u1", username = "ana", mediaId = "MEDIA_9", key = "id", field = "comments", account = ACCOUNT } = {}) => ({
  object: "instagram",
  entry: [{ id: account, time: 1764400000, changes: [{ field, value: { [key]: id, text, from: { id: userId, username }, media: { id: mediaId } } }] }],
});

const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
export const metaError = (status, error) => new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } });

// A fetch that never leaves the process. `responses` are used in order for /messages, then it answers OK.
export function stubFetch(responses = []) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method ?? "GET", headers: init.headers ?? {}, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body });
    if (u.includes("/messages")) {
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next ?? ok({ recipient_id: "igsid_1", message_id: "mid_1" });
    }
    if (u.includes("refresh_access_token")) return ok({ access_token: `${IG_TOKEN}REFRESHED`, expires_in: 5184000 });
    return ok({ id: "reply_1" });
  };
  fetch.calls = calls;
  fetch.messages = () => calls.filter((c) => c.url.includes("/messages"));
  return fetch;
}

// /healthz's details are for HEALTH_TOKEN (or an administrator's session): the test apps have this one.
export const HEALTH_TOKEN = "health-token-for-tests-0123456789";
export const healthOf = async (base) => (await fetch(`${base}/healthz`, { headers: { Authorization: `Bearer ${HEALTH_TOKEN}` } })).json();

// Names as a test's DNS answers them: every name has one public address (from a documentation range), unless the test
// passes its own `resolve`.
export const publicResolve = async () => [{ address: "203.0.113.7", family: 4 }];

// `rules: null` uses the rules kept in the store, as the real service does. `dbPath` lets a test reopen a file.
// Browser notifications go through `fetch` too, to the push service at push.example.test.
export function makeApp({ fetch = stubFetch(), env = {}, rules = RULES, start = Date.UTC(2026, 10, 29, 12), dbPath = ":memory:", random, resolve = publicResolve } = {}) {
  const clock = { t: start };
  const lines = [];
  const config = {
    appId: "123456",
    appSecret: SECRET,
    loginConfigId: "999",
    verifyToken: "verify-me-please",
    accessToken: UNIFIED_TOKEN,
    accountId: ACCOUNT,
    publicUrl: "https://dm.example.test",
    port: 0,
    dryRun: false,
    graphVersion: "v26.0",
    hourlyBudget: 700,
    personDailyCap: 5,
    humanAgent: true,
    overLimitMinutes: 30,
    publicReplyBudget: 20,
    sendGapMs: 0,
    maxAttempts: 12,
    retentionDays: 30,
    linkDays: 90,
    conversationDays: 30,
    panelPassword: "",
    trustProxy: false,
    pushHosts: ["push.example.test"],
    healthToken: HEALTH_TOKEN,
    notifyWebhookUrl: "",
    notifyWebhookSecret: "",
    telegramBotToken: "",
    telegramChatId: "",
    notifyMaxAttempts: 6,
    sessionIdleMinutes: 30,
    secretKey: "test-master-key-0123456789abcdefghij",
    errorDsn: "",
    environment: "test",
    ...env,
  };
  const parsed = rules ? parseRules(rules) : null;
  const app = createApp({ config, fetch, now: () => clock.t, random, sleep: async () => {}, write: (l) => lines.push(l), dbPath, pushPost: fetch, resolve, ...(parsed ? { getRules: () => parsed } : {}) });
  return { ...app, fetch, clock, lines, config, logs: () => lines.map((l) => JSON.parse(l)) };
}

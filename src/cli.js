// Setup helpers, run by hand:
//   node src/cli.js login-url     prints the link to connect an Instagram account, valid 15 minutes
//   node src/cli.js set-webhook   sets the app's webhook through Meta's API (instead of the dashboard)
// The panel shows the same login link under Accounts.
import { loadConfig } from "./config.js";
import { createMeta } from "./meta.js";
import { makeState } from "./connect.js";

const config = loadConfig();
const meta = createMeta({ version: config.graphVersion });
const need = (...keys) => {
  const names = { appId: "META_APP_ID", loginConfigId: "META_LOGIN_CONFIG_ID", publicUrl: "PUBLIC_URL" };
  const missing = keys.filter((k) => !config[k]).map((k) => names[k]);
  if (missing.length) {
    console.error(`Missing in the environment: ${missing.join(", ")}`);
    process.exit(1);
  }
};

const cmd = process.argv[2];
if (cmd === "login-url") {
  need("appId", "loginConfigId", "publicUrl");
  console.log(meta.loginUrl({ appId: config.appId, configId: config.loginConfigId, redirectUri: `${config.publicUrl}/auth/callback`, state: makeState(config.appSecret) }));
} else if (cmd === "set-webhook") {
  need("appId", "publicUrl");
  try {
    await meta.setAppWebhook({ appId: config.appId, appSecret: config.appSecret, callbackUrl: `${config.publicUrl}/webhook`, verifyToken: config.verifyToken });
    console.log(`Webhook set: ${config.publicUrl}/webhook (field: comments)`);
  } catch (e) {
    console.error(`Meta refused: ${String(e.message ?? e).split(config.appSecret).join("[redacted]")}`);
    process.exit(1);
  }
} else {
  console.error("Usage: node src/cli.js login-url | set-webhook");
  process.exit(1);
}

// Setup helpers, run by hand (in Docker: docker compose exec replybits node src/cli.js <command>):
//   apps                       lists the Meta apps set up here
//   login-url [app name]       prints the link to connect an Instagram account, valid 15 minutes
//   set-webhook [app name]     sets that app's webhook through Meta's API (instead of the dashboard)
//   reset-2fa                  turns the second step off (authenticator and recovery codes), when the phone is lost
// Without an app name, the first app is used. The panel shows the same login links under Accounts.
import { loadConfig } from "./config.js";
import { createApp } from "./app.js";

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

let app;
try {
  app = createApp({ config: loadConfig(), write: () => {} });
} catch (e) {
  fail(e.message);
}
const { apps, connector, meta, store } = app;
const config = app.config;
const [cmd, name] = process.argv.slice(2);
const pick = () => {
  const found = name ? apps.list().find((a) => a.name === name) : apps.first();
  if (!found) fail(name ? `No Meta app called "${name}". Run: node src/cli.js apps` : "No Meta app yet. Add one in the panel (Settings) or set META_APP_ID, META_APP_SECRET and META_VERIFY_TOKEN.");
  return found;
};

if (cmd === "apps") {
  for (const a of apps.list()) console.log(`${a.name}\tapp id ${a.app_id}\t${apps.accountsOf(a.id)} account(s)`);
  if (!apps.list().length) console.log("No Meta app yet.");
} else if (cmd === "login-url") {
  const found = pick();
  const missing = connector.missing(found);
  if (missing.length) fail(`Missing for "${found.name}": ${missing.join(", ")}`);
  console.log(connector.loginUrl(found));
} else if (cmd === "set-webhook") {
  const found = pick();
  if (!config.publicUrl) fail("Missing in the environment: PUBLIC_URL");
  try {
    await meta.setAppWebhook({ appId: found.app_id, appSecret: found.app_secret, callbackUrl: `${config.publicUrl}/webhook`, verifyToken: found.verify_token });
    console.log(`Webhook set for "${found.name}": ${config.publicUrl}/webhook (field: comments)`);
  } catch (e) {
    fail(`Meta refused: ${app.log.redact(String(e.message ?? e))}`);
  }
} else if (cmd === "reset-2fa") {
  app.panel.auth.totp.reset();
  store.addEvent("auth.totp_reset_cli", {}, null, Date.now());
  console.log("Two-step sign-in turned off and every session closed. Turn it on again under Seguridad.");
} else {
  fail("Usage: node src/cli.js apps | login-url [app] | set-webhook [app] | reset-2fa");
}
store.close();

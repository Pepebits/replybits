// Setup helpers, run by hand (in Docker: docker compose exec replybits node src/cli.js <command>):
//   apps                       lists the Meta apps set up here
//   login-url [app name]       prints the link to connect an Instagram account, valid 15 minutes
//   set-webhook [app name]     sets that app's webhook through Meta's API (instead of the dashboard)
//   users                      lists the panel's users: name, role, second step, disabled
//   reset-2fa [username]       turns that user's second step off (authenticator and recovery codes) and ends their
//                              sessions, when the phone is lost. Without a name: PANEL_USERNAME, else "admin"
//   set-role <username> admin|editor
//   backup <file> [--with-key] a consistent copy of the database, taken while the service runs, in a new file (in
//                              Docker, under /data). Says where the secret key is; the key goes in <file>.key only
//                              with --with-key. See "Backups and restore" in the README.
// Without an app name, the first app is used. The panel shows the same login links under Accounts.
// No command takes or prints a password: a new PANEL_PASSWORD is the way back in (see the README).
import { loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { APP_FIELDS as FIELDS, APP_FIELDS_MESSAGES as FIELDS_MESSAGES } from "./inbox.js";
import { backup, writeKey } from "./backup.js";
import { loadMasterKey } from "./secretbox.js";
import { databasePath } from "./app.js";
import { join } from "node:path";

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
const flags = process.argv.slice(2).filter((a) => a.startsWith("--"));
const [cmd, name, extra] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
// A panel user by name, or the end of the command.
const user = (username) => {
  const found = store.userByName(String(username ?? "").toLowerCase());
  if (!found) fail(`No user called "${username}". Run: node src/cli.js users`);
  return found;
};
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
  const set = (fields) => meta.setAppWebhook({ appId: found.app_id, appSecret: found.app_secret, callbackUrl: `${config.publicUrl}/webhook`, verifyToken: found.verify_token, fields });
  // Reactions and edits are newer fields: an app that refuses them still gets the rest.
  let fields = FIELDS;
  try {
    try {
      await set(FIELDS);
    } catch (e) {
      console.log(`Meta refused the fields ${FIELDS} (${app.log.redact(String(e.message ?? e))}); trying without reactions and edits.`);
      fields = FIELDS_MESSAGES;
      await set(FIELDS_MESSAGES);
    }
    console.log(`Webhook set for "${found.name}": ${config.publicUrl}/webhook (fields: ${fields})`);
  } catch (e) {
    fail(`Meta refused: ${app.log.redact(String(e.message ?? e))}`);
  }
} else if (cmd === "users") {
  for (const u of store.users()) console.log(`${u.username}\t${u.role}\t${u.totp_secret ? "two-step on" : "two-step off"}${u.disabled ? "\tdisabled" : ""}`);
  if (!store.userCount()) console.log("No users yet. Set PANEL_PASSWORD and start the service.");
} else if (cmd === "reset-2fa") {
  const u = user(name ?? config.panelUsername ?? "admin");
  app.panel.auth.totp.reset(u.id);
  store.addEvent("users.totp_reset_cli", { name: u.username }, null, Date.now());
  console.log(`Two-step sign-in turned off for ${u.username} and their sessions closed. They can turn it on again under My account (Mi cuenta).`);
} else if (cmd === "set-role") {
  const u = user(name);
  const out = app.panel.users.setRole(u.id, extra);
  if (!out.ok) fail(out.reason === "last_admin" ? "There must be at least one active admin left." : "Usage: node src/cli.js set-role <username> admin|editor");
  // The role by its key: the history shows it in the reader's language.
  store.addEvent("users.role", { name: u.username, role: extra }, null, Date.now());
  console.log(`${u.username} is now ${extra}. Their sessions were closed.`);
} else if (cmd === "backup") {
  const master = loadMasterKey({ secretKey: config.secretKey, dataDir: config.dataDir });
  let out;
  try {
    out = backup({ store, box: app.box, dbPath: databasePath(config.dataDir), dest: name });
  } catch (e) {
    fail(`No copy made: ${e.message}`);
  }
  if (out.integrity !== "ok" || !out.opens) fail(`The copy at ${out.path} did not check out (integrity: ${out.integrity}; the key opens it: ${out.opens ? "yes" : "no"}). Delete it and try again.`);
  console.log(`Copy written: ${out.path} (${out.bytes} bytes, checked: integrity ok, the current key opens it).`);
  console.log(
    master.source === "env"
      ? "The secret key is in REPLYBITS_SECRET_KEY, not in the copy. The copy cannot be read without it: keep the key somewhere apart from the copy."
      : `The secret key is in ${join(config.dataDir, ".secret_key")}, not in the copy. The copy cannot be read without it: keep a copy of that file apart from the copy (or move the key to REPLYBITS_SECRET_KEY).`,
  );
  if (flags.includes("--with-key")) {
    try {
      console.log(`The key, as asked (--with-key), is in ${writeKey(`${out.path}.key`, master.key)}: move it somewhere apart from the copy: whoever has both can read every token and secret in it.`);
    } catch (e) {
      fail(`The copy is made, but the key could not be written: ${e.message}`);
    }
  }
} else {
  fail("Usage: node src/cli.js apps | login-url [app] | set-webhook [app] | users | reset-2fa [username] | set-role <username> admin|editor | backup <file> [--with-key]");
}
store.close();

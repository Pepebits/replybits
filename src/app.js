import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "./log.js";
import { openStore } from "./store.js";
import { createMeta } from "./meta.js";
import { createAccounts } from "./accounts.js";
import { createConnector } from "./connect.js";
import { createNotifier } from "./notifier.js";
import { createProcessor } from "./processor.js";
import { createServer } from "./server.js";
import { createPanel } from "./panel/index.js";
import { importRules, rulesFromStore } from "./rules.js";
import { createBox, loadMasterKey } from "./secretbox.js";
import { createSettings } from "./settings.js";
import { createMetaApps } from "./metaapps.js";
import { createReporter } from "./errors.js";
import { createInbox } from "./inbox.js";
import { createTestCodes } from "./testcodes.js";
import { createMediaList } from "./media.js";
import { createLive } from "./live.js";
import { createPush } from "./push.js";
import { createAlerts } from "./alerts.js";
import { createAppSync } from "./appsync.js";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

// The database file. An install that started under the service's earlier name keeps the file it has.
export function databasePath(dataDir) {
  const old = join(dataDir, "comenta-dm.sqlite");
  return existsSync(old) ? old : join(dataDir, "replybits.sqlite");
}

// Once, when the database has no rules: the rules file of a single-account install moves into SQLite.
function importRulesFile(store, config, log, now) {
  if (store.getSetting("rules_imported") || store.rules().length || !config.rulesFile || !existsSync(config.rulesFile)) return;
  try {
    const { added } = importRules(store, JSON.parse(readFileSync(config.rulesFile, "utf8")), now());
    store.setSetting("rules_imported", now());
    log("rules_imported", { file: config.rulesFile, rules: added });
  } catch (e) {
    log("rules_error", { level: "error", file: config.rulesFile, error: String(e.message ?? e) });
  }
}

// Wires the pieces together. Tests pass their own fetch, clock, store path and rules.
// `pushPost` and `resolve`: how browser notifications reach a push service and how its name is resolved (see push.js).
export function createApp({ config, fetch = globalThis.fetch, now = Date.now, random, sleep, write, dbPath, getRules, pushPost, resolve } = {}) {
  const log = createLogger(write, now);
  for (const s of [config.appSecret, config.verifyToken, config.accessToken, config.panelPassword, config.secretKey, config.healthToken]) log.addSecret(s);
  const inMemory = dbPath === ":memory:";
  if (!dbPath) {
    mkdirSync(config.dataDir, { recursive: true });
    dbPath = databasePath(config.dataDir);
  }
  const master = loadMasterKey({ secretKey: config.secretKey, dataDir: inMemory ? null : (config.dataDir ?? null) });
  log.addSecret(master.key);
  const box = createBox(master.key);
  const store = openStore(dbPath, { box, now });
  if (store.migration) log("schema", { decision: "migrated", from: store.migration.from, to: store.migration.to, copy: store.migration.copy?.path ?? null });
  // A database sealed with another key would lose every token without a word. Better not to start.
  const check = store.getSetting("key_check");
  if (check === null) store.setSecret("key_check", "replybits");
  else if (box.tryOpen(check) !== "replybits") {
    store.close();
    throw new Error("the secret key does not open this database: set REPLYBITS_SECRET_KEY (or restore data/.secret_key) to the key it was created with");
  }
  const settings = createSettings({ store, config, log, now });
  const reporter = createReporter({ config, log, fetch, now, release: `replybits@${VERSION}` });
  log.onLine = reporter.fromLog;
  const meta = createMeta({ fetch, version: config.graphVersion });
  const apps = createMetaApps({ store, config, log, now });
  const { accounts, tokens } = createAccounts({ store, meta, config, log, now });
  apps.adoptAccounts();
  if (!getRules) {
    importRulesFile(store, config, log, now);
    getRules = rulesFromStore(store);
  }
  const notifier = createNotifier({ store, config, log, fetch, now });
  // The log's retention, applied now. At start, once a day, and when the setting changes in the panel.
  const prune = () => {
    const out = store.prune({ now: now(), days: config.retentionDays, conversationDays: config.conversationDays, taggedDays: Number(config.taggedContactDays) || 0 });
    if (out.deleted || out.stripped) log("prune", { decision: "retention", days: config.retentionDays, deleted: out.deleted, stripped: out.stripped });
    return out;
  };
  const inbox = createInbox({ store, accounts, meta, config, log, now });
  // The owner's alerts: they hear what came of every message sent, every token renewal and every notification.
  let processor = null;
  let push = null;
  const alerts = createAlerts({ store, config, log, now, accounts, getRules: () => getRules(), notifier, push: () => push, processor: { oldestDue: () => processor?.oldestDue() ?? null } });
  accounts.setRefreshListener(alerts.refreshResult);
  notifier.setOnResult(alerts.notifyResult);
  processor = createProcessor({ store, meta: alerts.watchMeta(meta), accounts, getRules, notifier, inbox, config, log, now, random, sleep });
  inbox.setTrigger(processor.fromMessage);
  inbox.setPostback(processor.onPostback);
  const testCodes = createTestCodes({ store, now });
  inbox.setTests(testCodes, (e, test) => processor.runTest(e, test, testCodes.use));
  // The panel's live updates: what changed in the inbox, told to every open tab.
  const live = createLive({ store, log });
  // Browser notifications for the panel's users, set off by the same checks.
  push = createPush({ store, config, log, now, watching: live.watching, onResult: alerts.pushResult, ...(pushPost ? { post: pushPost } : {}), ...(resolve ? { resolve } : {}) });
  live.setIncoming(push.notify);
  // Messages typed in the Instagram app, read back every few minutes. It only reads.
  const appSync = createAppSync({ store, accounts, meta, config, log, alerts, now, sleep, heldUntil: (id) => processor.heldUntil(id), onChange: () => {
    live.poke();
    setImmediate(() => inbox.fillUsernames().catch((err) => log("username_failed", { level: "warn", error: String(err.message ?? err) })));
  } });
  const media = createMediaList({ accounts, meta, log, now });
  const connector = createConnector({ config, store, meta, accounts, apps, box, log, now, subscribe: inbox.subscribe });
  const panel = createPanel({ config, store, accounts, apps, settings, reporter, processor, connector, notifier, inbox, testCodes, media, box, keySource: master.source, log, now, prune, live, push, alerts, meta, appSync });
  const server = createServer({ config, processor, inbox, live, store, accounts, apps, connector, panel, log, getRules, now, alerts, version: VERSION });
  return { config, log, store, box, settings, reporter, meta, apps, accounts, tokens, notifier, processor, inbox, testCodes, connector, panel, server, live, push, alerts, appSync, getRules, prune, version: VERSION };
}

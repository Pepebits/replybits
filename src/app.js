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
export function createApp({ config, fetch = globalThis.fetch, now = Date.now, random, sleep, write, dbPath, getRules } = {}) {
  const log = createLogger(write, now);
  for (const s of [config.appSecret, config.verifyToken, config.accessToken, config.panelPassword]) log.addSecret(s);
  if (!dbPath) {
    mkdirSync(config.dataDir, { recursive: true });
    dbPath = databasePath(config.dataDir);
  }
  const store = openStore(dbPath);
  const meta = createMeta({ fetch, version: config.graphVersion });
  const { accounts, tokens } = createAccounts({ store, meta, config, log, now });
  if (!getRules) {
    importRulesFile(store, config, log, now);
    getRules = rulesFromStore(store);
  }
  const notifier = createNotifier({ store, config, log, fetch, now });
  const processor = createProcessor({ store, meta, accounts, getRules, notifier, config, log, now, random, sleep });
  const connector = createConnector({ config, store, meta, accounts, log, now });
  const panel = createPanel({ config, store, accounts, processor, connector, log, now });
  const server = createServer({ config, processor, store, accounts, connector, panel, log, getRules, now });
  return { log, store, meta, accounts, tokens, notifier, processor, connector, panel, server, getRules };
}

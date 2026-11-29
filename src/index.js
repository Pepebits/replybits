import { loadConfig } from "./config.js";
import { createApp } from "./app.js";

const HOUR = 60 * 60 * 1000;

let config;
try {
  config = loadConfig();
} catch (e) {
  console.error(JSON.stringify({ ts: new Date().toISOString(), event: "fatal", error: e.message }));
  process.exit(1);
}

const app = createApp({ config });
const { log, processor, accounts, notifier, store, server } = app;
const guard = (name, fn) => () => Promise.resolve().then(fn).catch((e) => log(name, { level: "error", error: String(e.message ?? e) }));
const daily = async () => {
  await accounts.refreshIfDue();
  await accounts.fillUsernames();
};

// The queues: what is due goes out every few seconds. Retries, budgets and pending notifications live in SQLite,
// so a restart loses nothing.
const timers = [
  setInterval(guard("tick_error", () => processor.tick()), 5000),
  setInterval(guard("notify_error", () => notifier.tick()), 15_000),
  setInterval(guard("token_refresh_failed", daily), 6 * HOUR),
  setInterval(guard("prune_error", () => store.prune(Date.now() - config.retentionDays * 24 * HOUR)), 24 * HOUR),
];
guard("token_refresh_failed", daily)();
guard("tick_error", () => processor.tick())();
guard("prune_error", () => store.prune(Date.now() - config.retentionDays * 24 * HOUR))();

server.listen(config.port, "0.0.0.0", () => {
  log("started", {
    port: config.port,
    dry_run: config.dryRun,
    rules: app.getRules().length,
    accounts: accounts.list().map((a) => ({ id: a.id, token: accounts.tokenState(a) })),
    panel: app.panel.enabled ? "on" : "off (set PANEL_PASSWORD)",
    notify: notifier.targets,
  });
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    log("stopping", { signal: sig });
    timers.forEach(clearInterval);
    server.close(() => {
      store.close();
      process.exit(0);
    });
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

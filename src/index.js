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

let app;
try {
  app = createApp({ config });
} catch (e) {
  console.error(JSON.stringify({ ts: new Date().toISOString(), event: "fatal", error: e.message }));
  process.exit(1);
}
const { log, processor, accounts, notifier, store, server, reporter } = app;
const guard = (name, fn) => () => Promise.resolve().then(fn).catch((e) => log(name, { level: "error", error: String(e.message ?? e) }));
const daily = async () => {
  await accounts.refreshIfDue();
  await accounts.fillUsernames();
  await app.inbox.fillUsernames();
};

// The queues: what is due goes out every few seconds. Retries, budgets and pending notifications live in SQLite,
// so a restart loses nothing.
const timers = [
  setInterval(guard("tick_error", () => processor.tick()), 5000),
  setInterval(guard("notify_error", () => notifier.tick()), 15_000),
  setInterval(guard("token_refresh_failed", daily), 6 * HOUR),
  setInterval(guard("prune_error", () => app.prune()), 24 * HOUR),
  setInterval(guard("cleanup_error", () => app.panel.cleanUp()), HOUR),
];
// The panel's live updates (and the browser notifications they set off): the inbox looked at once a second.
app.live.start();
guard("cleanup_error", () => app.panel.cleanUp())();
guard("token_refresh_failed", daily)();
guard("tick_error", () => processor.tick())();
// Every account subscribed to comments and messages; one that is already is left alone. Failures show in Cuentas.
guard("subscribe_error", () => app.inbox.resubscribe())();
guard("prune_error", () => app.prune())();

server.listen(config.port, "0.0.0.0", () => {
  log("started", {
    port: config.port,
    dry_run: config.dryRun,
    rules: app.getRules().length,
    accounts: accounts.list().map((a) => ({ id: a.id, token: accounts.tokenState(a) })),
    apps: app.apps.list().length,
    panel: app.panel.enabled() ? "on" : "off (set PANEL_PASSWORD)",
    notify: notifier.targets,
    error_reporting: reporter.enabled() ? "on" : "off",
  });
  if (!app.apps.list().length) log("meta_app", { level: "warn", decision: "none", reason: "add a Meta app in the panel (Settings) or set META_APP_SECRET and META_VERIFY_TOKEN" });
});

// What nothing caught: reported when error reporting is on, then the process ends and Docker starts it again.
process.on("unhandledRejection", (e) => {
  log("unhandled_rejection", { level: "warn", error: String(e?.message ?? e) });
  void reporter.exception("unhandled_rejection", e);
});
process.on("uncaughtException", (e) => {
  log("fatal", { level: "warn", error: String(e?.message ?? e) });
  reporter.exception("uncaught_exception", e).finally(() => process.exit(1));
  setTimeout(() => process.exit(1), 6000).unref();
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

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
const { log, processor, accounts, notifier, store, server, reporter, alerts } = app;
const guard = (name, fn) => () => Promise.resolve().then(fn).catch((e) => log(name, { level: "error", error: String(e.message ?? e) }));
// Every 6 hours: tokens renewed, names filled in, and every account's subscription to its webhook fields asked again
// when it is missing some (an account that lost it is subscribed again, and the alerts say so if that fails).
const daily = async () => {
  await accounts.refreshIfDue();
  await accounts.fillUsernames();
  await app.inbox.fillUsernames();
  await app.inbox.resubscribe();
  alerts.check();
};

// The queues: what is due goes out every few seconds. Retries, budgets and pending notifications live in SQLite,
// so a restart loses nothing.
const timers = [
  setInterval(guard("tick_error", () => processor.tick()), 5000),
  setInterval(guard("notify_error", () => notifier.tick()), 15_000),
  setInterval(guard("token_refresh_failed", daily), 6 * HOUR),
  setInterval(guard("prune_error", () => app.prune()), 24 * HOUR),
  setInterval(guard("cleanup_error", () => app.panel.cleanUp()), HOUR),
  // Messages typed in the Instagram app: each account read back once its interval (Ajustes) has passed.
  setInterval(guard("app_sync_error", () => app.appSync.tick()), 30_000),
  // The owner's alerts: what the data says, every minute.
  setInterval(guard("alert_error", () => alerts.check()), 60_000),
];
// The panel's live updates (and the browser notifications they set off): the inbox looked at once a second.
app.live.start();
// What a stop left taken for sending (between Meta's answer and writing it down) is never sent again.
guard("tick_error", () => processor.failClaims())();
guard("cleanup_error", () => app.panel.cleanUp())();
guard("token_refresh_failed", daily)();
guard("tick_error", () => processor.tick())();
// Every account subscribed to comments and messages; one that is already is left alone. Failures show in Cuentas and
// as an alert.
guard("subscribe_error", () => app.inbox.resubscribe().then(() => alerts.check()))();
guard("prune_error", () => app.prune())();
guard("app_sync_error", () => app.appSync.tick())();

server.listen(config.port, "0.0.0.0", () => {
  log("started", {
    version: app.version,
    schema: store.schemaVersion(),
    port: server.address()?.port ?? config.port,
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

// A clean stop: no new connections and no new turn of the queues; the message being sent goes out and is written down
// (up to STOP_MS), then the database closes. A message still on its way after that stays taken, and the next start
// marks it "may have been sent" instead of sending it again. docker-compose.yml gives the container 30 seconds.
const STOP_MS = 20_000;
const within = (promise, ms) => {
  let timer;
  return Promise.race([promise.then(() => true), new Promise((r) => (timer = setTimeout(() => r(false), ms)))]).finally(() => clearTimeout(timer));
};
let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    log("stopping", { signal: sig });
    timers.forEach(clearInterval);
    setTimeout(() => process.exit(0), STOP_MS + 5000).unref();
    const closed = new Promise((r) => server.close(r));
    server.closeIdleConnections?.();
    const [sent] = await Promise.all([processor.stop(STOP_MS), within(closed, STOP_MS), within(notifier.settled(), STOP_MS)]);
    if (!sent) log("stopping", { level: "warn", reason: "send_in_flight", detail: "marked may_have_been_sent at the next start" });
    app.live.stop();
    store.close();
    process.exit(0);
  });
}

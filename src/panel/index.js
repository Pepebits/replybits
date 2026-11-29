import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { strings, fill } from "./strings.js";
import { Busy, PASSWORD_MIN, createAuth } from "./auth.js";
import { accountsPage, appFormPage, asks, confirmPage, homePage, logPage, loginCodePage, loginPage, messagePage, recoveryCodesPage, ruleFormPage, rulesPage, securityPage, settingsPage, setupPage, simulatorPage } from "./views.js";
import { qrSvgPath } from "../qr.js";
import { pageCount, pageNumber } from "./paging.js";
import { MAX_WEIGHT, importRules, normalize } from "../rules.js";

const BASE = "/panel";
const HOUR = 60 * 60_000;
const MAX_FORM = 256 * 1024;
const PER_PAGE = 50;
const RULES_PER_PAGE = 50;
const EVENTS_PER_PAGE = 25;
const DAY = 24 * HOUR;
const t = strings();

const ASSETS = {
  "panel.css": "text/css; charset=utf-8",
  "panel.js": "text/javascript; charset=utf-8",
  "icon.svg": "image/svg+xml",
  "fonts/inter.woff2": "font/woff2",
  "fonts/hanken-grotesk.woff2": "font/woff2",
  "fonts/jetbrains-mono.woff2": "font/woff2",
};
const assetDir = fileURLToPath(new URL("./assets/", import.meta.url));

// Sent with every panel page. No inline script or style, nothing from other origins, never inside a frame.
const SECURITY = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), geolocation=(), microphone=()",
  "Cache-Control": "no-store",
  Vary: "Cookie, Sec-Fetch-Site",
};

function readForm(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_FORM) {
        reject(new Error("form too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", reject);
  });
}

const lines = (s) => String(s ?? "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

// The web panel: sign in with a password and a code from an authenticator app, then accounts, rules, the log, the
// simulator, the settings and the security page. Same process, same port as the webhook, under /panel.
export function createPanel({ config, store, accounts, apps, settings, reporter, processor, connector, box, keySource, log, now = Date.now, prune = () => ({ deleted: 0, stripped: 0 }) }) {
  const auth = createAuth({ config, store, box, log, now });
  // The history of changes: what and from where, never the values.
  const record = (req, kind, args = {}) => store.addEvent(kind, args, auth.visitor(req), now());
  const assets = new Map();
  const asset = (name) => {
    if (!assets.has(name)) assets.set(name, readFileSync(assetDir + name));
    return assets.get(name);
  };

  const page = (res, status, body, headers = {}) => {
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...SECURITY, ...headers });
    res.end(body);
  };
  const redirect = (res, to, headers = {}) => {
    res.writeHead(303, { Location: to, ...SECURITY, ...headers });
    res.end();
  };

  const accountRows = () =>
    accounts.list().map((a) => ({
      appName: a.app_id ? (apps.get(a.app_id)?.name ?? null) : null,
      id: a.id,
      username: a.username,
      connected_at: a.connected_at,
      tokenState: accounts.tokenState(a),
      sentLastHour: store.sentSince(now() - HOUR, a.id),
      budget: config.hourlyBudget,
      queued: store.queued(a.id),
      heldUntil: processor.heldUntil(a.id) > now() ? processor.heldUntil(a.id) : null,
    }));
  const view = (session) => ({ csrf: session.csrf, dryRun: config.dryRun });
  // What the log shows: the days it keeps, and the queue.
  const since = () => now() - config.retentionDays * DAY;
  const FLASH = {
    "rules.saved": t.rules.saved,
    "rules.created": t.rules.created,
    "rules.deleted": t.rules.deleted,
    "rules.toggled": t.rules.toggled,
    "accounts.removed": t.accounts.removed,
    "settings.saved": t.settings.saved,
    "settings.same": t.settings.same,
    "apps.saved": t.apps.saved,
    "apps.removed": t.apps.removed,
    "errors.sent": t.settings.errors.testOk,
    "security.password": t.security.passwordChanged,
    "security.session": t.security.sessionClosed,
    "security.others": t.security.othersClosed,
    "security.off": t.security.twoOffDone,
  };
  const ERR = { "apps.in_use": t.apps.inUse, "errors.failed": t.settings.errors.testFailed };

  const links = () => apps.list().map((a) => ({ name: a.name, url: connector.loginUrl(a), missing: connector.missing(a) }));
  const showAccounts = (res, session, extra = {}, status = 200) => page(res, status, accountsPage({ ...view(session), accounts: accountRows(), links: links(), callbackUrl: connector.redirectUri, ...extra }));
  const appRows = () => apps.list().map((a) => ({ id: a.id, name: a.name, appId: a.app_id, loginConfigId: a.login_config_id ?? "", accounts: apps.accountsOf(a.id) }));
  const showSettings = (res, session, extra = {}, status = 200) =>
    page(res, status, settingsPage({ ...view(session), values: settings.view(), apps: appRows(), keySource, webhookUrl: config.publicUrl ? `${config.publicUrl}/webhook` : null, reporting: reporter.enabled(), ...extra }));
  const showSecurity = (res, session, { historyPage = 1, ...extra } = {}, status = 200) => {
    const eventTotal = store.eventCount();
    const eventPages = pageCount(eventTotal, EVENTS_PER_PAGE);
    const eventPage = pageNumber(historyPage, eventPages);
    const events = store.events(EVENTS_PER_PAGE, (eventPage - 1) * EVENTS_PER_PAGE);
    return page(res, status, securityPage({ ...view(session), twoStep: auth.totp.enabled(), sessions: auth.sessions(), currentKey: session.idHash.slice(0, 16), recoveryLeft: auth.totp.recoveryLeft(), events, eventPage, eventPages, eventTotal, eventsPer: EVENTS_PER_PAGE, ...extra }));
  };
  const settingErrors = (errors) => Object.fromEntries(Object.entries(errors).map(([k, code]) => [k, t.settings.err[code] ?? t.settings.err.invalid]));
  const appErrors = (errors) => Object.fromEntries(Object.entries(errors).map(([k, code]) => [k, t.apps.err[code] ?? t.apps.err.name]));
  // A destructive action asked on a page of its own: where a link goes when the page's script did not open the dialog.
  const ask = (res, session, question, status = 200, extra = {}) => page(res, status, confirmPage({ ...view(session), ask: question, ...extra }));
  const showRules = (res, session, { page: asked = 1, ...extra } = {}, status = 200) => {
    const total = store.ruleCount();
    const pages = pageCount(total, RULES_PER_PAGE);
    const n = pageNumber(asked, pages);
    return page(res, status, rulesPage({ ...view(session), rules: store.rulesPage(RULES_PER_PAGE, (n - 1) * RULES_PER_PAGE), accounts: accountRows(), page: n, pages, total, per: RULES_PER_PAGE, ...extra }));
  };

  // The rule form as text fields -> one rule ready for the store, or the errors to show next to each field.
  function readRule(form, currentId = null) {
    // Each message comes with its weight, in the same order. Empty messages are dropped.
    const variants = (textKey, weightKey) => {
      const weights = form.getAll(weightKey);
      return form
        .getAll(textKey)
        .map((text, i) => ({ text: String(text).replace(/\r\n/g, "\n").trim(), weight: String(weights[i] ?? "").trim() === "" ? 1 : Number(weights[i]) }))
        .filter((v) => v.text);
    };
    const badWeight = (list) => list.some((v) => !Number.isInteger(v.weight) || v.weight < 1 || v.weight > MAX_WEIGHT);
    const raw = {
      name: String(form.get("name") ?? "").trim(),
      account_id: String(form.get("account_id") ?? "").trim() || null,
      keywords: lines(form.get("keywords")),
      media_id: String(form.get("media_id") ?? "").trim() || null,
      dm_variants: variants("dm_text", "dm_weight"),
      public_variants: variants("public_reply", "public_weight"),
      cooldown_days: String(form.get("cooldown_days") ?? "").trim() === "" ? 0 : Number(form.get("cooldown_days")),
      enabled: form.get("enabled") === "1",
    };
    const errors = {};
    if (!raw.name) errors.name = t.rules.err.name;
    else {
      const same = store.ruleByName(raw.name);
      if (same && same.id !== currentId) errors.name = t.rules.err.nameTaken;
    }
    if (!raw.keywords.some((k) => normalize(k))) errors.keywords = t.rules.err.keywords;
    if (!raw.dm_variants.length) errors.dm = t.rules.err.dm;
    else if (raw.dm_variants.some((v) => v.text.length > 1000)) errors.dm = t.rules.err.dmLong;
    if (badWeight(raw.dm_variants)) errors.dmWeight = t.rules.err.weight;
    if (badWeight(raw.public_variants)) errors.publicWeight = t.rules.err.weight;
    if (!Number.isFinite(raw.cooldown_days) || raw.cooldown_days < 0) errors.cooldown = t.rules.err.cooldown;
    const previous = currentId === null ? null : store.rule(currentId)?.account_id;
    if (raw.account_id && raw.account_id !== previous && !accounts.get(raw.account_id)) errors.account = t.rules.err.account;
    const rule = { name: raw.name, accountId: raw.account_id, keywords: raw.keywords.filter((k) => normalize(k)), mediaId: raw.media_id, dmVariants: raw.dm_variants, publicVariants: raw.public_variants, cooldownDays: raw.cooldown_days, enabled: raw.enabled };
    return { raw, rule, errors };
  }

  async function signedIn(req, res, url, session) {
    const path = url.pathname.slice(BASE.length).replace(/\/+$/, "") || "/";
    const get = req.method === "GET";
    let form = null;
    if (req.method === "POST") {
      form = await readForm(req);
      if (!auth.sameOrigin(req) || !auth.validCsrf(session, form.get("csrf"))) {
        log("panel", { level: "warn", decision: "reject", reason: "bad_csrf", path: url.pathname });
        return page(res, 403, messagePage({ title: t.errors.forbiddenTitle, message: t.errors.csrf, isError: true, link: { href: BASE, label: t.nav.home } }));
      }
    } else if (!get) return page(res, 405, messagePage({ title: t.errors.notFoundTitle, message: t.errors.notFound, isError: true }), { Allow: "GET, POST" });
    let m;

    if (path === "/logout" && form) return logout(req, res, session);
    if (path === "/login" || path === "/login/code" || path === "/setup") return redirect(res, BASE);

    if (path === "/" && get) {
      const rows = accountRows();
      return page(res, 200, homePage({ ...view(session), twoStep: auth.totp.enabled(), days: config.retentionDays, counts: store.counts(null, since()), accounts: rows, recent: store.search({ since: since() }, 8).rows, lastWebhook: Number(store.getSetting("webhook_at") ?? 0), pendingNotifications: store.pendingNotifications() }));
    }

    if (path === "/accounts" && get) return showAccounts(res, session, { flash: FLASH[url.searchParams.get("m")] ?? null });
    if (path === "/accounts/connect" && form) {
      const pasted = String(form.get("callback") ?? "");
      const parsed = connector.fromPastedUrl(pasted);
      if (!parsed) return showAccounts(res, session, { error: t.accounts.fail.bad_url, pasted }, 400);
      const out = await connector.complete(parsed);
      if (!out.ok) return showAccounts(res, session, { error: fill(t.accounts.fail[out.reason] ?? t.accounts.fail.meta_error, { detail: out.detail }) }, out.status);
      const names = (list) => list.map((a) => (typeof a === "string" ? a : a.username ? `@${a.username}` : a.id)).join(", ");
      return showAccounts(res, session, { flash: fill(t.accounts.connectedOk, { names: names(out.accounts) }), error: out.unsubscribed.length ? fill(t.accounts.subscribeFailed, { names: names(out.unsubscribed) }) : null });
    }
    if ((m = path.match(/^\/accounts\/([^/]+)\/delete$/)) && get) {
      const account = accounts.get(decodeURIComponent(m[1]));
      return account ? ask(res, session, asks.removeAccount(account)) : notFound(res);
    }
    if ((m = path.match(/^\/accounts\/([^/]+)\/delete$/)) && form) {
      const id = decodeURIComponent(m[1]);
      const gone = accounts.get(id);
      if (accounts.remove(id)) {
        record(req, "accounts.removed", { name: gone?.username ? `@${gone.username}` : id });
        log("panel", { decision: "account_removed", account_id: id });
      }
      return redirect(res, `${BASE}/accounts?m=accounts.removed`);
    }

    if (path === "/rules" && get) return showRules(res, session, { flash: FLASH[url.searchParams.get("m")] ?? null, page: url.searchParams.get("page") });
    if (path === "/rules/new" && get) {
      const blank = { name: "", account_id: null, keywords: [], media_id: null, dm_variants: [], public_variants: [], cooldown_days: 0, enabled: true };
      return page(res, 200, ruleFormPage({ ...view(session), rule: blank, accounts: accountRows(), isNew: true }));
    }
    if (path === "/rules" && form) {
      const { raw, rule, errors } = readRule(form);
      if (Object.keys(errors).length) return page(res, 422, ruleFormPage({ ...view(session), rule: raw, accounts: accountRows(), errors, isNew: true }));
      const id = store.insertRule(rule, now());
      record(req, "rules.created", { name: rule.name });
      log("panel", { decision: "rule_created", rule: rule.name, id });
      return redirect(res, `${BASE}/rules?m=rules.created`);
    }
    if (path === "/rules/import" && form) {
      const text = String(form.get("json") ?? "");
      try {
        const out = importRules(store, JSON.parse(text), now());
        record(req, "rules.imported", { n: out.added });
        log("panel", { decision: "rules_imported", added: out.added, skipped: out.skipped.length });
        return showRules(res, session, { flash: fill(t.rules.imported, { added: out.added }) + (out.skipped.length ? ` ${fill(t.rules.importSkipped, { names: out.skipped.join(", ") })}` : "") });
      } catch (e) {
        return showRules(res, session, { error: fill(t.rules.importBad, { error: String(e.message ?? e) }), importText: text }, 422);
      }
    }
    if ((m = path.match(/^\/rules\/(\d+)$/))) {
      const current = store.rule(m[1]);
      if (!current) return notFound(res);
      if (get) return page(res, 200, ruleFormPage({ ...view(session), rule: current, accounts: accountRows(), isNew: false }));
      const { raw, rule, errors } = readRule(form, current.id);
      if (Object.keys(errors).length) return page(res, 422, ruleFormPage({ ...view(session), rule: { ...raw, id: current.id }, accounts: accountRows(), errors, isNew: false }));
      store.updateRule(current.id, rule, now());
      record(req, "rules.changed", { name: rule.name });
      log("panel", { decision: "rule_updated", rule: rule.name, id: current.id });
      return redirect(res, `${BASE}/rules?m=rules.saved`);
    }
    if ((m = path.match(/^\/rules\/(\d+)\/delete$/)) && get) {
      const current = store.rule(m[1]);
      return current ? ask(res, session, asks.deleteRule(current)) : notFound(res);
    }
    if ((m = path.match(/^\/rules\/(\d+)\/(toggle|delete)$/)) && form) {
      const current = store.rule(m[1]);
      if (!current) return notFound(res);
      if (m[2] === "delete") store.deleteRule(current.id);
      else store.setRuleEnabled(current.id, !current.enabled, now());
      record(req, m[2] === "delete" ? "rules.removed" : current.enabled ? "rules.paused" : "rules.resumed", { name: current.name });
      log("panel", { decision: m[2] === "delete" ? "rule_deleted" : "rule_toggled", rule: current.name, id: current.id });
      return redirect(res, `${BASE}/rules?m=rules.${m[2] === "delete" ? "deleted" : "toggled"}`);
    }

    if (path === "/log" && get) {
      const p = url.searchParams;
      const filters = { account: p.get("account") || "", rule: p.get("rule") || "", status: p.get("status") || "", q: (p.get("q") || "").slice(0, 100) };
      const shown = { ...filters, since: since() };
      const pages = pageCount(store.search(shown, 0).total, PER_PAGE);
      const n = pageNumber(p.get("page"), pages);
      const { rows, total } = store.search(shown, PER_PAGE, (n - 1) * PER_PAGE);
      return page(res, 200, logPage({ ...view(session), rows, total, page: n, pages, per: PER_PAGE, days: config.retentionDays, filters, accounts: accountRows(), ruleNames: store.rules().map((r) => r.name) }));
    }

    if (path === "/simulator" && get) return page(res, 200, simulatorPage({ ...view(session), accounts: accountRows() }));
    if (path === "/simulator" && form) {
      const input = { text: String(form.get("text") ?? ""), account: String(form.get("account") ?? ""), media: String(form.get("media") ?? "").trim(), user: String(form.get("user") ?? "").trim() };
      // Nothing is stored: decide() only reads.
      const result = processor.decide({ accountId: input.account || null, commentId: "", userId: input.user || "simulator", mediaId: input.media || null, text: input.text, own: Boolean(input.account) && input.user === input.account }, { anyAccount: !input.account });
      return page(res, 200, simulatorPage({ ...view(session), accounts: accountRows(), input, result }));
    }

    // ---------- settings ----------
    if (path === "/settings" && get) return showSettings(res, session, { flash: FLASH[url.searchParams.get("m")] ?? null, error: ERR[url.searchParams.get("e")] ?? null });
    if ((m = path.match(/^\/settings\/(behaviour|notify|errors)$/)) && form) {
      const keys = { behaviour: ["dryRun", "hourlyBudget", "retentionDays"], notify: ["notifyWebhookUrl", "notifyWebhookSecret", "telegramBotToken", "telegramChatId"], errors: ["errorDsn"] }[m[1]];
      const values = Object.fromEntries(keys.map((k) => [k, String(form.get(k) ?? "")]));
      // Fewer days deletes log entries at once: that is asked first, with what was typed carried along. Nothing is
      // saved or deleted until the answer comes back with `confirm`.
      const from = config.retentionDays;
      const to = m[1] === "behaviour" ? Number(values.retentionDays) : from;
      const leaving = Number.isInteger(to) && to >= 1 && to < from ? store.leavingLog(now(), from, to) : 0;
      if (leaving > 0 && form.get("confirm") !== "1") return ask(res, session, asks.retentionDown(values, to, leaving));
      const out = settings.save(values, { clear: keys.filter((k) => form.get(`clear_${k}`) === "1"), ip: auth.visitor(req) });
      // A new retention applies now, after the answer has gone out.
      if (out.changed.includes("retentionDays"))
        setImmediate(() => {
          prune();
          if (leaving > 0) record(req, "log.trimmed", { days: config.retentionDays, n: leaving });
        });
      if (Object.keys(out.errors).length) return showSettings(res, session, { errors: settingErrors(out.errors), typed: values, error: t.settings.notSaved }, 422);
      return redirect(res, `${BASE}/settings?m=${out.changed.length ? "settings.saved" : "settings.same"}#${m[1]}`);
    }
    if ((m = path.match(/^\/settings\/clear\/(\w+)$/)) && get) {
      const question = asks.clearSecret(settings.view(), m[1]);
      return question ? ask(res, session, question) : redirect(res, `${BASE}/settings`);
    }
    if (path === "/settings/dry-run-off" && get) return config.dryRun ? ask(res, session, asks.dryRunOff(settings.view())) : redirect(res, `${BASE}/settings#behaviour`);
    if (path === "/settings/errors/test" && form) return redirect(res, `${BASE}/settings?${(await reporter.test()) ? "m=errors.sent" : "e=errors.failed"}#errors`);
    if (path === "/settings/apps/new" && get) return page(res, 200, appFormPage({ ...view(session), app: { name: "", appId: "", loginConfigId: "" }, isNew: true, webhookUrl: config.publicUrl ? `${config.publicUrl}/webhook` : null, callbackUrl: connector.redirectUri }));
    const appInput = () => ({ name: form.get("name"), appId: form.get("app_id"), appSecret: form.get("app_secret"), loginConfigId: form.get("login_config_id"), verifyToken: form.get("verify_token") });
    if (path === "/settings/apps" && form) {
      const out = apps.add(appInput(), auth.visitor(req));
      if (Object.keys(out.errors).length) return page(res, 422, appFormPage({ ...view(session), app: { name: form.get("name") ?? "", appId: form.get("app_id") ?? "", loginConfigId: form.get("login_config_id") ?? "" }, errors: appErrors(out.errors), isNew: true, webhookUrl: config.publicUrl ? `${config.publicUrl}/webhook` : null, callbackUrl: connector.redirectUri }));
      return redirect(res, `${BASE}/settings?m=apps.saved#apps`);
    }
    if ((m = path.match(/^\/settings\/apps\/(\d+)$/))) {
      const current = appRows().find((a) => a.id === Number(m[1]));
      if (!current) return notFound(res);
      const shared = { ...view(session), isNew: false, webhookUrl: config.publicUrl ? `${config.publicUrl}/webhook` : null, callbackUrl: connector.redirectUri };
      if (get) return page(res, 200, appFormPage({ ...shared, app: current }));
      const out = apps.update(current.id, appInput(), auth.visitor(req));
      if (Object.keys(out.errors).length) return page(res, 422, appFormPage({ ...shared, app: { ...current, name: form.get("name") ?? "", appId: form.get("app_id") ?? "", loginConfigId: form.get("login_config_id") ?? "" }, errors: appErrors(out.errors) }));
      return redirect(res, `${BASE}/settings?m=apps.saved#apps`);
    }
    if ((m = path.match(/^\/settings\/apps\/(\d+)\/delete$/)) && get) {
      const current = appRows().find((a) => a.id === Number(m[1]));
      return current ? ask(res, session, asks.removeApp(current)) : notFound(res);
    }
    if ((m = path.match(/^\/settings\/apps\/(\d+)\/delete$/)) && form) {
      const out = apps.remove(m[1], auth.visitor(req));
      return redirect(res, `${BASE}/settings?${out.ok ? "m=apps.removed" : out.reason === "in_use" ? "e=apps.in_use" : ""}#apps`);
    }

    // ---------- security ----------
    if (path === "/security" && get) return showSecurity(res, session, { flash: FLASH[url.searchParams.get("m")] ?? null, historyPage: url.searchParams.get("h") });
    if (path === "/security/password" && form) {
      const next = String(form.get("new") ?? "");
      const errors = {};
      if (auth.blockedFor(req)) return showSecurity(res, session, { error: fill(t.login.limited, { minutes: auth.blockedFor(req) }) }, 429);
      if (!(await auth.checkPassword(req, String(form.get("current") ?? "")))) {
        auth.fail(req);
        errors.current = t.security.err.current;
      } else if (next.length < PASSWORD_MIN || next.length > 256) errors.new = fill(t.security.err.short, { min: PASSWORD_MIN });
      else if (next !== String(form.get("confirm") ?? "")) errors.confirm = t.security.err.confirm;
      if (Object.keys(errors).length) return showSecurity(res, session, { errors }, 422);
      await auth.setPassword(next);
      auth.endOthers(session);
      record(req, "auth.password_changed");
      log("panel", { decision: "password_changed" });
      return redirect(res, `${BASE}/security?m=security.password`);
    }
    if (path === "/security/recovery" && get) return auth.totp.enabled() ? ask(res, session, asks.newRecovery()) : redirect(res, `${BASE}/security`);
    if (path === "/security/recovery" && form) {
      if (auth.blockedFor(req, "second")) return showSecurity(res, session, { error: fill(t.login.limited, { minutes: auth.blockedFor(req, "second") }) }, 429);
      if (!auth.totp.check(form.get("code"))) {
        auth.fail(req, "second");
        return ask(res, session, asks.newRecovery({ recoveryCode: t.login2.wrong }), 422, { error: t.login2.wrong });
      }
      record(req, "auth.recovery_new");
      return page(res, 200, recoveryCodesPage({ ...view(session), codes: auth.totp.newRecoveryCodes() }));
    }
    if (path === "/security/authenticator" && form) {
      if (auth.blockedFor(req)) return showSecurity(res, session, { error: fill(t.login.limited, { minutes: auth.blockedFor(req) }) }, 429);
      // Turning it on takes the password. Moving to another app takes the password and a code of the current one.
      const on = auth.totp.enabled();
      const ok = (await auth.checkPassword(req, String(form.get("password") ?? ""))) && (!on || auth.totp.check(form.get("code")));
      if (!ok) {
        auth.fail(req);
        return showSecurity(res, session, { errors: { replace: on ? t.security.err.replace : t.security.err.current } }, 422);
      }
      auth.totp.forgetPending(); // a secret somebody else may have looked at is never offered again
      return redirect(res, `${BASE}/setup`, { "Set-Cookie": auth.begin(req, "enroll") });
    }
    if (path === "/security/two-step/off" && get) return auth.totp.enabled() ? ask(res, session, asks.twoStepOff()) : redirect(res, `${BASE}/security`);
    if (path === "/security/two-step/off" && form) {
      if (auth.blockedFor(req, "second")) return showSecurity(res, session, { error: fill(t.login.limited, { minutes: auth.blockedFor(req, "second") }) }, 429);
      const ok = auth.totp.enabled() && (await auth.checkPassword(req, String(form.get("password") ?? ""))) && auth.totp.check(form.get("code"));
      if (!ok) {
        auth.fail(req, "second");
        return ask(res, session, asks.twoStepOff({ off: t.security.err.replace }), 422, { error: t.security.err.replace });
      }
      auth.totp.disable();
      record(req, "auth.totp_disabled");
      log("panel", { level: "warn", decision: "totp_disabled" });
      return redirect(res, `${BASE}/security?m=security.off`);
    }
    if (path === "/security/sessions/others" && get) return ask(res, session, asks.closeOthers());
    if (path === "/security/sessions/others" && form) {
      if (auth.endOthers(session)) record(req, "auth.sessions_closed");
      return redirect(res, `${BASE}/security?m=security.others`);
    }
    if ((m = path.match(/^\/security\/sessions\/([0-9a-f]{16})\/delete$/)) && get) {
      const mine = m[1] === session.idHash.slice(0, 16);
      return mine || auth.sessions().some((x) => x.key === m[1]) ? ask(res, session, asks.closeSession(m[1], mine)) : notFound(res);
    }
    if ((m = path.match(/^\/security\/sessions\/([0-9a-f]{16})\/delete$/)) && form) {
      if (m[1] === session.idHash.slice(0, 16)) return logout(req, res, session);
      if (auth.endByKey(m[1])) record(req, "auth.session_closed");
      return redirect(res, `${BASE}/security?m=security.session`);
    }

    return notFound(res);
  }

  function logout(req, res, session) {
    log("panel", { decision: "logout" });
    return redirect(res, `${BASE}/login`, { "Set-Cookie": auth.end(req, session), "Clear-Site-Data": '"cookies", "storage", "cache"' });
  }

  // Between the password and the panel: the code of the authenticator app, or setting that app up the first time.
  async function halfway(req, res, url, session) {
    const path = url.pathname.slice(BASE.length).replace(/\/+$/, "") || "/";
    const home = session.stage === "pending" ? "/login/code" : "/setup";
    let form = null;
    if (req.method === "POST") {
      form = await readForm(req);
      if (!auth.sameOrigin(req) || !auth.validCsrf(session, form.get("csrf"))) return page(res, 403, messagePage({ title: t.errors.forbiddenTitle, message: t.errors.csrf, isError: true, link: { href: `${BASE}${home}`, label: t.login2.back } }));
    } else if (req.method !== "GET") return notFound(res);
    if (path === "/logout" && form) return logout(req, res, session);
    // Leaving the setup: only a full session starts one, so it goes back to being one.
    if (path === "/setup/cancel" && form && session.stage === "enroll") return redirect(res, `${BASE}/security`, { "Set-Cookie": auth.begin(req, "full") });
    if (path !== home && !(path === "/login/recovery" && session.stage === "pending" && form)) return redirect(res, `${BASE}${home}`);
    const wait = auth.blockedFor(req, "second");
    const limited = () => fill(t.login.limited, { minutes: wait });

    if (session.stage === "pending") {
      const show = (status, extra = {}) => page(res, status, loginCodePage({ csrf: session.csrf, ...extra }));
      if (!form) return show(200);
      if (wait) return show(429, { error: limited() });
      const recovery = path === "/login/recovery";
      const ok = recovery ? auth.totp.useRecoveryCode(form.get("recovery")) : auth.totp.check(form.get("code"));
      if (!ok) {
        auth.fail(req, "second");
        log("panel", { level: "warn", decision: "reject", reason: recovery ? "bad_recovery_code" : "bad_code" });
        return show(401, { error: recovery ? t.login2.wrongRecovery : t.login2.wrong, recoveryOpen: recovery });
      }
      auth.succeed(req);
      record(req, recovery ? "auth.recovery_used" : "auth.login", recovery ? { left: auth.totp.recoveryLeft() } : {});
      log("panel", { decision: "login", second_step: recovery ? "recovery_code" : "totp" });
      return redirect(res, recovery ? `${BASE}/security` : BASE, { "Set-Cookie": auth.begin(req, "full") });
    }

    const pending = auth.totp.pending();
    const show = (status, extra = {}) => page(res, status, setupPage({ csrf: session.csrf, secret: pending.secret, uri: pending.uri, qr: qrSvgPath(pending.uri), ...extra }));
    if (!form) return show(200);
    if (wait) return show(429, { error: limited() });
    const replaced = auth.totp.enabled();
    const codes = auth.totp.confirm(form.get("code"));
    if (!codes) {
      auth.fail(req, "second");
      return show(422, { error: t.setup.wrong });
    }
    auth.succeed(req);
    auth.endOthers(null);
    const cookie = auth.begin(req, "full");
    record(req, replaced ? "auth.totp_replaced" : "auth.totp_enabled");
    log("panel", { decision: replaced ? "totp_replaced" : "totp_enabled" });
    return page(res, 200, recoveryCodesPage({ codes, first: true }), { "Set-Cookie": cookie });
  }

  const notFound = (res) => page(res, 404, messagePage({ title: t.errors.notFoundTitle, message: t.errors.notFound, isError: true, link: { href: BASE, label: t.nav.home } }));

  async function login(req, res) {
    if (req.method === "GET") return page(res, 200, loginPage({ formToken: auth.formToken() }));
    if (req.method !== "POST") return notFound(res);
    const form = await readForm(req);
    const again = (status, error, headers = {}) => page(res, status, loginPage({ formToken: auth.formToken(), error }), headers);
    const wait = auth.blockedFor(req);
    if (wait) {
      log("panel", { level: "warn", decision: "reject", reason: "login_rate_limited" });
      return again(429, fill(t.login.limited, { minutes: wait }), { "Retry-After": String(wait * 60) });
    }
    if (!auth.sameOrigin(req) || !auth.validFormToken(form.get("form"))) return again(403, t.login.expired);
    if (!(await auth.checkPassword(req, String(form.get("password") ?? "")))) {
      auth.fail(req);
      log("panel", { level: "warn", decision: "reject", reason: "bad_password" });
      return again(401, t.login.wrong);
    }
    // With the second step on, the failures are only forgotten once it is passed too.
    if (auth.totp.enabled()) return redirect(res, `${BASE}/login/code`, { "Set-Cookie": auth.begin(req, "pending") });
    auth.succeed(req);
    record(req, "auth.login");
    log("panel", { decision: "login", second_step: "off" });
    return redirect(res, BASE, { "Set-Cookie": auth.begin(req, "full") });
  }

  return {
    enabled: () => auth.enabled(),
    auth,
    cleanUp: () => auth.cleanUp(),
    // A small page in the panel's look, for the login callback.
    message: (res, status, opts) => page(res, status, messagePage(opts)),
    async handle(req, res, url) {
      if (url.pathname.startsWith(`${BASE}/assets/`)) {
        const name = url.pathname.slice(`${BASE}/assets/`.length);
        if (req.method !== "GET" || !Object.hasOwn(ASSETS, name)) return notFound(res);
        res.writeHead(200, { "Content-Type": ASSETS[name], "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin" });
        return res.end(asset(name));
      }
      const session = auth.session(req);
      if (!session) {
        if (url.pathname === `${BASE}/login`) {
          try {
            return await login(req, res);
          } catch (e) {
            if (!(e instanceof Busy)) throw e;
            return page(res, 503, messagePage({ title: t.errors.busyTitle, message: t.errors.busy, isError: true }), { "Retry-After": "5" });
          }
        }
        return redirect(res, `${BASE}/login`);
      }
      try {
        return await (session.stage === "full" ? signedIn(req, res, url, session) : halfway(req, res, url, session));
      } catch (e) {
        if (!(e instanceof Busy)) throw e;
        return page(res, 503, messagePage({ title: t.errors.busyTitle, message: t.errors.busy, isError: true }), { "Retry-After": "5" });
      }
    },
  };
}

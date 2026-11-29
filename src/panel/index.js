import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createAuth } from "./auth.js";
import { strings, fill } from "./strings.js";
import { accountsPage, homePage, logPage, loginPage, messagePage, ruleFormPage, rulesPage, simulatorPage } from "./views.js";
import { MAX_WEIGHT, importRules, normalize } from "../rules.js";

const BASE = "/panel";
const HOUR = 60 * 60_000;
const MAX_FORM = 256 * 1024;
const PER_PAGE = 50;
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

// The web panel: sign in with one password, then accounts, rules, the log and the simulator. Same process, same
// port as the webhook, under /panel.
export function createPanel({ config, store, accounts, processor, connector, log, now = Date.now }) {
  const auth = createAuth({ config, store, now });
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
      id: a.id,
      username: a.username,
      connected_at: a.connected_at,
      tokenState: accounts.tokenState(a),
      sentLastHour: store.sentSince(now() - HOUR, a.id),
      budget: config.hourlyBudget,
      queued: store.queued(a.id),
      heldUntil: processor.heldUntil(a.id) > now() ? processor.heldUntil(a.id) : null,
    }));
  const view = (session) => ({ csrf: auth.csrf(session), dryRun: config.dryRun });
  const FLASH = { "rules.saved": t.rules.saved, "rules.created": t.rules.created, "rules.deleted": t.rules.deleted, "rules.toggled": t.rules.toggled, "accounts.removed": t.accounts.removed };

  const showAccounts = (res, session, extra = {}, status = 200) =>
    page(res, status, accountsPage({ ...view(session), accounts: accountRows(), loginUrl: connector.loginUrl(), missingEnv: connector.missing(), callbackUrl: connector.redirectUri, ...extra }));
  const showRules = (res, session, extra = {}, status = 200) => page(res, status, rulesPage({ ...view(session), rules: store.rules(), accounts: accountRows(), ...extra }));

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

    if (path === "/logout" && form) {
      log("panel", { decision: "logout" });
      return redirect(res, `${BASE}/login`, { "Set-Cookie": auth.endSessions(req), "Clear-Site-Data": '"cookies", "storage", "cache"' });
    }
    if (path === "/login") return redirect(res, BASE);

    if (path === "/" && get) {
      const rows = accountRows();
      return page(res, 200, homePage({ ...view(session), counts: store.counts(), accounts: rows, recent: store.search({}, 8).rows, lastWebhook: Number(store.getSetting("webhook_at") ?? 0), pendingNotifications: store.pendingNotifications() }));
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
    if ((m = path.match(/^\/accounts\/([^/]+)\/delete$/)) && form) {
      const id = decodeURIComponent(m[1]);
      if (accounts.remove(id)) log("panel", { decision: "account_removed", account_id: id });
      return redirect(res, `${BASE}/accounts?m=accounts.removed`);
    }

    if (path === "/rules" && get) return showRules(res, session, { flash: FLASH[url.searchParams.get("m")] ?? null });
    if (path === "/rules/new" && get) {
      const blank = { name: "", account_id: null, keywords: [], media_id: null, dm_variants: [], public_variants: [], cooldown_days: 0, enabled: true };
      return page(res, 200, ruleFormPage({ ...view(session), rule: blank, accounts: accountRows(), isNew: true }));
    }
    if (path === "/rules" && form) {
      const { raw, rule, errors } = readRule(form);
      if (Object.keys(errors).length) return page(res, 422, ruleFormPage({ ...view(session), rule: raw, accounts: accountRows(), errors, isNew: true }));
      const id = store.insertRule(rule, now());
      log("panel", { decision: "rule_created", rule: rule.name, id });
      return redirect(res, `${BASE}/rules?m=rules.created`);
    }
    if (path === "/rules/import" && form) {
      const text = String(form.get("json") ?? "");
      try {
        const out = importRules(store, JSON.parse(text), now());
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
      log("panel", { decision: "rule_updated", rule: rule.name, id: current.id });
      return redirect(res, `${BASE}/rules?m=rules.saved`);
    }
    if ((m = path.match(/^\/rules\/(\d+)\/(toggle|delete)$/)) && form) {
      const current = store.rule(m[1]);
      if (!current) return notFound(res);
      if (m[2] === "delete") store.deleteRule(current.id);
      else store.setRuleEnabled(current.id, !current.enabled, now());
      log("panel", { decision: m[2] === "delete" ? "rule_deleted" : "rule_toggled", rule: current.name, id: current.id });
      return redirect(res, `${BASE}/rules?m=rules.${m[2] === "delete" ? "deleted" : "toggled"}`);
    }

    if (path === "/log" && get) {
      const p = url.searchParams;
      const filters = { account: p.get("account") || "", rule: p.get("rule") || "", status: p.get("status") || "", q: (p.get("q") || "").slice(0, 100) };
      const n = Math.max(1, Math.floor(Number(p.get("page")) || 1));
      const { rows, total } = store.search(filters, PER_PAGE, (n - 1) * PER_PAGE);
      return page(res, 200, logPage({ ...view(session), rows, total, page: n, pages: Math.max(1, Math.ceil(total / PER_PAGE)), filters, accounts: accountRows(), ruleNames: store.rules().map((r) => r.name) }));
    }

    if (path === "/simulator" && get) return page(res, 200, simulatorPage({ ...view(session), accounts: accountRows() }));
    if (path === "/simulator" && form) {
      const input = { text: String(form.get("text") ?? ""), account: String(form.get("account") ?? ""), media: String(form.get("media") ?? "").trim(), user: String(form.get("user") ?? "").trim() };
      // Nothing is stored: decide() only reads.
      const result = processor.decide({ accountId: input.account || null, commentId: "", userId: input.user || "simulator", mediaId: input.media || null, text: input.text, own: Boolean(input.account) && input.user === input.account }, { anyAccount: !input.account });
      return page(res, 200, simulatorPage({ ...view(session), accounts: accountRows(), input, result }));
    }

    return notFound(res);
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
    if (!auth.checkPassword(req, String(form.get("password") ?? ""))) {
      log("panel", { level: "warn", decision: "reject", reason: "bad_password" });
      return again(401, t.login.wrong);
    }
    log("panel", { decision: "login" });
    return redirect(res, BASE, { "Set-Cookie": auth.startSession(req) });
  }

  return {
    enabled: Boolean(config.panelPassword),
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
        if (url.pathname === `${BASE}/login`) return login(req, res);
        return redirect(res, `${BASE}/login`);
      }
      return signedIn(req, res, url, session);
    },
  };
}

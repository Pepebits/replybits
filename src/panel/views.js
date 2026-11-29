import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { strings, fill } from "./strings.js";
import { WORDMARK } from "./wordmark.js";
import { PENDING_ID } from "../accounts.js";

// Server-rendered HTML. Everything interpolated into html`...` is escaped unless it is already html`...` or raw().
class Safe {
  constructor(s) {
    this.s = s;
  }
  toString() {
    return this.s;
  }
}
export const raw = (s) => new Safe(String(s));
export const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const put = (v) => (v instanceof Safe ? v.s : Array.isArray(v) ? v.map(put).join("") : v == null || v === false || v === true ? "" : esc(v));
export const html = (parts, ...vals) => new Safe(parts.reduce((out, p, i) => out + p + (i < vals.length ? put(vals[i]) : ""), ""));

const t = strings();
const BASE = "/panel";
// Changes when the stylesheet or the script change, so a browser never keeps an old copy of them.
const V = createHash("sha256").update(readFileSync(new URL("./assets/panel.css", import.meta.url))).update(readFileSync(new URL("./assets/panel.js", import.meta.url))).digest("hex").slice(0, 10);
const attr = (name, on) => (on ? raw(` ${name}`) : "");

// Dates leave the server in UTC inside <time>. The page's script rewrites them in the reader's own time zone.
const fmt = new Intl.DateTimeFormat("es-ES", { dateStyle: "short", timeStyle: "short", timeZone: "UTC" });
const when = (ms) => (ms ? html`<time datetime="${new Date(Number(ms)).toISOString()}">${fmt.format(new Date(Number(ms)))} UTC</time>` : t.time.never);

const accountName = (a) => (a?.username ? `@${a.username}` : a?.id === PENDING_ID ? t.accounts.pendingId : (a?.id ?? ""));
const badge = (kind, label) => html`<span class="badge badge-${kind}">${label}</span>`;
const statusBadge = (s) => badge(s, t.status[s] ?? s);
const csrfField = (csrf) => html`<input type="hidden" name="csrf" value="${csrf}">`;

function page({ title, body, nav = null, csrf = null, dryRun = false, flash = null, error = null, narrow = false }) {
  const link = (key, href) => html`<li><a href="${href}"${nav === key ? raw(' aria-current="page"') : ""}>${t.nav[key]}</a></li>`;
  return html`<!doctype html>
<html lang="${t.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex, nofollow">
<title>${title} · ${t.brand}</title>
<link rel="icon" href="${BASE}/assets/icon.svg" type="image/svg+xml">
<link rel="preload" href="${BASE}/assets/fonts/inter.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${BASE}/assets/panel.css?v=${V}">
<script src="${BASE}/assets/panel.js?v=${V}" defer></script>
</head>
<body${narrow ? raw(' class="narrow"') : ""}>
<a class="skip" href="#main">${t.skip}</a>
<div class="shell">
<header class="side">
<a class="brand" href="${BASE}"><img src="${BASE}/assets/icon.svg" width="40" height="40" alt=""><span><strong class="brand-name">${t.brand}</strong><span class="brand-tag">${t.tagline}</span></span></a>
${
  csrf
    ? html`<nav aria-label="${t.nav.label}"><ul>
${link("home", BASE)}${link("accounts", `${BASE}/accounts`)}${link("rules", `${BASE}/rules`)}${link("log", `${BASE}/log`)}${link("simulator", `${BASE}/simulator`)}
</ul></nav>
<form class="logout" method="post" action="${BASE}/logout">${csrfField(csrf)}<button type="submit" class="btn btn-small">${t.nav.logout}</button></form>`
    : ""
}
</header>
<div class="main">
<div class="topbar"><h1>${title}</h1>${csrf ? html`<p class="meta">${dryRun ? badge("dry_run", t.dryRun.badge) : badge("sent", t.dryRun.live)}</p>` : ""}</div>
<main id="main" class="content">
${dryRun && csrf ? html`<p class="notice notice-warn">${t.dryRun.note}</p>` : ""}
${flash ? html`<p class="notice notice-ok" role="status">${flash}</p>` : ""}
${error ? html`<p class="notice notice-error" role="alert">${error}</p>` : ""}
${body}
</main>
<footer class="foot">
<span>© ${new Date().getFullYear()} ${t.brand}</span>
<a href="https://pepebits.com" rel="external" class="signature"><span>${t.footer.product}</span>${raw(WORDMARK)}<span class="sr-only">${t.footer.srOnly}</span></a>
</footer>
</div>
</div>
</body>
</html>`.toString();
}

// ---------- pages without a session ----------

export const loginPage = ({ formToken, error = null }) =>
  page({
    title: t.login.title,
    narrow: true,
    error,
    body: html`<form method="post" action="${BASE}/login" class="card form">
<input type="hidden" name="form" value="${formToken}">
<div class="field">
<label for="password">${t.login.password}</label>
<input type="password" id="password" name="password" autocomplete="current-password" required autofocus enterkeyhint="go">
</div>
<button type="submit" class="btn btn-primary">${t.login.submit}</button>
</form>`,
  });

export const messagePage = ({ title, message, isError = false, link = null }) =>
  page({
    title,
    narrow: true,
    ...(isError ? { error: message } : { flash: message }),
    body: link ? html`<p><a class="btn" href="${link.href}">${link.label}</a></p>` : "",
  });

// ---------- shared pieces ----------

function logTable(rows, accounts, id) {
  if (!rows.length) return html`<p class="empty">${t.log.none}</p>`;
  const byId = new Map(accounts.map((a) => [a.id, a]));
  return html`<div class="table-wrap" tabindex="0" role="region" aria-labelledby="${id}">
<table>
<caption id="${id}" class="sr-only">${t.log.caption}</caption>
<thead><tr><th scope="col">${t.log.when}</th><th scope="col">${t.log.account}</th><th scope="col">${t.log.from}</th><th scope="col">${t.log.comment}</th><th scope="col">${t.log.rule}</th><th scope="col">${t.log.decision}</th></tr></thead>
<tbody>
${rows.map(
  (c) => html`<tr>
<td class="nowrap">${when(c.created_at)}</td>
<td class="nowrap">${byId.has(c.account_id) ? accountName(byId.get(c.account_id)) : (c.account_id ?? "")}</td>
<td class="nowrap">${c.username ? `@${c.username}` : c.user_id}</td>
<td class="text">${c.text ?? html`<span class="muted">${t.log.textGone}</span>`}</td>
<td>${c.rule ?? html`<span class="muted">${t.log.noRule}</span>`}</td>
<td>${statusBadge(c.status)}${c.attempts > 0 ? html` <span class="muted nowrap">${fill(t.log.attempts, { n: c.attempts })}</span>` : ""}${c.error ? html`<div class="err">${c.error}</div>` : ""}</td>
</tr>`,
)}
</tbody>
</table>
</div>`;
}

const tokenBadge = (state) => badge(`token-${state}`, { ok: t.accounts.tokenOk, invalid: t.accounts.tokenInvalid, missing: t.accounts.tokenMissing }[state]);

function confirmDialog({ id, title, body, action, csrf, confirm, cancel }) {
  return html`<dialog id="${id}" closedby="any" aria-labelledby="${id}-title">
<h2 id="${id}-title">${title}</h2>
<p>${body}</p>
<div class="actions">
<form method="dialog"><button type="submit" class="btn" autofocus>${cancel}</button></form>
<form method="post" action="${action}">${csrfField(csrf)}<button type="submit" class="btn btn-danger">${confirm}</button></form>
</div>
</dialog>`;
}

// The share of the draws each message gets, from the weights: [3, 1] -> [75, 25].
const chances = (list) => {
  const total = list.reduce((sum, v) => sum + (Number(v.weight) || 0), 0);
  return list.map((v) => (total > 0 ? Math.round(((Number(v.weight) || 0) * 100) / total) : 0));
};

// One or several messages to draw from, each with its weight. There is always an empty one at the end, and the
// page's script adds more.
function variantGroup({ key, name, legend, hint, item, add, list, required, maxlength, rows, errors }) {
  const shown = [...list, { text: "", weight: 1 }];
  const pct = chances(list);
  const errs = errors.filter(Boolean);
  return html`<fieldset class="variants" data-variants data-item="${item}"${errs.length ? raw(` aria-describedby="${key}-hint err-${key}"`) : raw(` aria-describedby="${key}-hint"`)}>
<legend>${legend}${required ? raw(' <span aria-hidden="true">*</span>') : ""}</legend>
<p id="${key}-hint" class="hint">${hint} ${t.rules.weightHint}</p>
${errs.length ? html`<p id="err-${key}" class="field-error">${errs.join(" ")}</p>` : ""}
${shown.map(
  (v, i) => html`<div class="variant">
<div class="field">
<label for="${key}-text-${i}">${fill(item, { n: i + 1 })}</label>
<textarea id="${key}-text-${i}" name="${name}" rows="${rows}" maxlength="${maxlength}"${attr("required", required && i === 0)}${i === 0 && required ? raw(` data-count="${key}-count"`) : ""}>${v.text}</textarea>
${i === 0 && required ? html`<output id="${key}-count" for="${key}-text-0" class="hint"></output>` : ""}
</div>
<div class="field field-weight">
<label for="${key}-weight-${i}">${t.rules.weight}</label>
<input type="number" id="${key}-weight-${i}" name="${key}_weight" min="1" max="100" step="1" inputmode="numeric" value="${v.weight}">
${i < list.length && list.length > 1 ? html`<span class="hint">${fill(t.rules.chance, { pct: pct[i] })}</span>` : ""}
</div>
</div>`,
)}
<button type="button" class="btn btn-small" data-add-variant hidden>${add}</button>
</fieldset>`;
}

// ---------- signed-in pages ----------

export function homePage({ csrf, dryRun, counts, accounts, recent, lastWebhook, pendingNotifications }) {
  const tile = (label, n, hint, kind = "") => html`<div class="stat ${kind}"><dt>${label}</dt><dd><span class="num">${n}</span><span class="hint">${hint}</span></dd></div>`;
  return page({
    title: t.home.title,
    nav: "home",
    csrf,
    dryRun,
    body: html`<dl class="stats">
${tile(t.home.comments, counts.comments, t.home.commentsHint)}
${tile(t.home.sent, counts.sent, dryRun && counts.dryRun ? fill(t.home.sentDry, { n: counts.dryRun }) : t.home.sentHint, "stat-sent")}
${tile(t.home.failed, counts.failed, t.home.failedHint, counts.failed ? "stat-failed" : "")}
${tile(t.home.queued, counts.queued, t.home.queuedHint)}
</dl>
<p class="muted">${lastWebhook ? raw(fill(esc(t.home.lastWebhook), { when: when(lastWebhook) })) : t.home.noWebhook}${pendingNotifications ? html` · ${fill(t.home.notifications, { n: pendingNotifications })}` : ""}</p>
<section aria-labelledby="h-accounts">
<h2 id="h-accounts">${t.home.accounts}</h2>
${
  accounts.length
    ? html`<ul class="tiles">${accounts.map(
        (a) => html`<li class="tile"><strong>${accountName(a)}</strong><span>${t.accounts.token}: ${tokenBadge(a.tokenState)}</span><span class="muted">${t.accounts.lastHour}: ${fill(t.accounts.lastHourOf, { sent: a.sentLastHour, budget: a.budget })}</span>${
          a.heldUntil ? html`<span class="muted">${raw(fill(esc(t.accounts.held), { when: when(a.heldUntil) }))}</span>` : ""
        }</li>`,
      )}</ul>`
    : html`<p class="empty">${t.home.noAccounts} <a href="${BASE}/accounts#connect">${t.home.connect}</a></p>`
}
</section>
<section aria-labelledby="h-recent">
<h2 id="h-recent">${t.home.recent}</h2>
${logTable(recent, accounts, "cap-recent")}
<p><a href="${BASE}/log">${t.home.seeAll}</a></p>
</section>`,
  });
}

export function accountsPage({ csrf, dryRun, accounts, loginUrl, missingEnv, callbackUrl, flash = null, error = null, pasted = "" }) {
  const rows = accounts.map(
    (a) => html`<tr>
<th scope="row" class="nowrap">${accountName(a)}</th>
<td class="mono">${a.id === PENDING_ID ? html`<span class="muted">${t.accounts.pendingId}</span>` : a.id}</td>
<td>${tokenBadge(a.tokenState)}${a.heldUntil ? html`<div class="muted">${raw(fill(esc(t.accounts.held), { when: when(a.heldUntil) }))}</div>` : ""}</td>
<td class="nowrap">${fill(t.accounts.lastHourOf, { sent: a.sentLastHour, budget: a.budget })}</td>
<td>${a.queued}</td>
<td class="nowrap">${when(a.connected_at)}</td>
<td><button type="button" class="btn btn-small" commandfor="rm-${a.id}" command="show-modal">${t.accounts.remove}</button>
${confirmDialog({ id: `rm-${a.id}`, title: fill(t.accounts.removeTitle, { name: accountName(a) }), body: t.accounts.removeBody, action: `${BASE}/accounts/${encodeURIComponent(a.id)}/delete`, csrf, confirm: t.accounts.remove, cancel: t.accounts.cancel })}</td>
</tr>`,
  );
  return page({
    title: t.accounts.title,
    nav: "accounts",
    csrf,
    dryRun,
    flash,
    error,
    body: html`${
      accounts.length
        ? html`<div class="table-wrap" tabindex="0" role="region" aria-labelledby="cap-accounts">
<table>
<caption id="cap-accounts" class="sr-only">${t.accounts.title}</caption>
<thead><tr><th scope="col">${t.accounts.account}</th><th scope="col">${t.accounts.id}</th><th scope="col">${t.accounts.token}</th><th scope="col">${t.accounts.lastHour}</th><th scope="col">${t.accounts.queued}</th><th scope="col">${t.accounts.connected}</th><th scope="col">${t.accounts.actions}</th></tr></thead>
<tbody>${rows}</tbody>
</table>
</div>`
        : html`<p class="empty">${t.accounts.none}</p>`
    }
<section id="connect" aria-labelledby="h-connect" class="card">
<h2 id="h-connect">${t.accounts.connectTitle}</h2>
${
  loginUrl
    ? html`<h3>${t.accounts.step1}</h3>
<p>${t.accounts.step1Body}</p>
<p><a class="btn btn-primary" href="${loginUrl}" target="_blank" rel="noopener noreferrer">${t.accounts.openLink}</a></p>
<h3>${t.accounts.step2}</h3>
<p>${fill(t.accounts.step2Body, { callback: callbackUrl })}</p>
<form method="post" action="${BASE}/accounts/connect" class="form">
${csrfField(csrf)}
<div class="field">
<label for="callback">${t.accounts.pasteLabel}</label>
<input type="url" id="callback" name="callback" required autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" aria-describedby="callback-hint" value="${pasted}">
<span id="callback-hint" class="hint">${fill(t.accounts.pasteHint, { callback: callbackUrl })}</span>
</div>
<button type="submit" class="btn">${t.accounts.pasteSubmit}</button>
</form>`
    : html`<p>${fill(t.accounts.missingEnv, { names: missingEnv.join(", ") })}</p>`
}
</section>`,
  });
}

export function rulesPage({ csrf, dryRun, rules, accounts, flash = null, error = null, importText = "" }) {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const who = (r) => (r.account_id == null ? t.rules.allAccounts : byId.has(r.account_id) ? accountName(byId.get(r.account_id)) : fill(t.rules.goneAccount, { id: r.account_id }));
  return page({
    title: t.rules.title,
    nav: "rules",
    csrf,
    dryRun,
    flash,
    error,
    body: html`<p><a class="btn btn-primary" href="${BASE}/rules/new">${t.rules.new}</a></p>
${
  rules.length
    ? html`<div class="table-wrap" tabindex="0" role="region" aria-labelledby="cap-rules">
<table>
<caption id="cap-rules" class="sr-only">${t.rules.title}</caption>
<thead><tr><th scope="col">${t.rules.name}</th><th scope="col">${t.rules.keywords}</th><th scope="col">${t.rules.account}</th><th scope="col">${t.rules.media}</th><th scope="col">${t.rules.dm}</th><th scope="col">${t.rules.enabled}</th><th scope="col">${t.rules.actions}</th></tr></thead>
<tbody>
${rules.map(
  (r) => html`<tr>
<th scope="row"><a href="${BASE}/rules/${r.id}">${r.name}</a></th>
<td>${r.keywords.map((k) => html`<span class="chip">${k}</span>`)}</td>
<td class="nowrap">${who(r)}</td>
<td class="mono">${r.media_id ?? t.rules.allMedia}</td>
<td class="text">${r.dm_text}${r.dm_variants.length > 1 ? html` <span class="badge badge-more">${fill(t.rules.more, { n: r.dm_variants.length - 1 })}</span>` : ""}</td>
<td>${badge(r.enabled ? "on" : "off", r.enabled ? t.rules.on : t.rules.off)}</td>
<td><div class="row-actions">
<form method="post" action="${BASE}/rules/${r.id}/toggle">${csrfField(csrf)}<button type="submit" class="btn btn-small">${r.enabled ? t.rules.turnOff : t.rules.turnOn}</button></form>
<button type="button" class="btn btn-small" commandfor="del-${r.id}" command="show-modal">${t.rules.delete}</button>
</div>
${confirmDialog({ id: `del-${r.id}`, title: fill(t.rules.deleteTitle, { name: r.name }), body: t.rules.deleteBody, action: `${BASE}/rules/${r.id}/delete`, csrf, confirm: t.rules.delete, cancel: t.rules.cancel })}</td>
</tr>`,
)}
</tbody>
</table>
</div>`
    : html`<p class="empty">${t.rules.none}</p>`
}
<section aria-labelledby="h-import" class="card">
<h2 id="h-import">${t.rules.importTitle}</h2>
<p>${t.rules.importBody}</p>
<form method="post" action="${BASE}/rules/import" class="form">
${csrfField(csrf)}
<div class="field">
<label for="import-file">${t.rules.importFile}</label>
<input type="file" id="import-file" accept=".json,application/json" data-fill="import-json">
</div>
<div class="field">
<label for="import-json">${t.rules.importText}</label>
<textarea id="import-json" name="json" rows="6" required spellcheck="false" autocorrect="off" autocapitalize="none" class="mono">${importText}</textarea>
</div>
<button type="submit" class="btn">${t.rules.importSubmit}</button>
</form>
</section>`,
  });
}

export function ruleFormPage({ csrf, dryRun, rule, accounts, errors = {}, isNew }) {
  const e = (key) => (errors[key] ? html`<span id="err-${key}" class="field-error">${errors[key]}</span>` : "");
  const bad = (key, hint) => {
    const ids = [hint, errors[key] ? `err-${key}` : ""].filter(Boolean).join(" ");
    return raw(`${ids ? ` aria-describedby="${ids}"` : ""}${errors[key] ? ' aria-invalid="true"' : ""}`);
  };
  const known = new Set(accounts.map((a) => a.id));
  return page({
    title: isNew ? t.rules.new : t.rules.edit,
    nav: "rules",
    csrf,
    dryRun,
    error: Object.keys(errors).length ? Object.values(errors)[0] : null,
    body: html`<form method="post" action="${isNew ? `${BASE}/rules` : `${BASE}/rules/${rule.id}`}" class="card form form-wide">
${csrfField(csrf)}
<div class="field">
<label for="name">${t.rules.name} <span aria-hidden="true">*</span></label>
<input type="text" id="name" name="name" required maxlength="80" autocomplete="off" value="${rule.name}"${bad("name", "name-hint")}>
<span id="name-hint" class="hint">${t.rules.nameHint}</span>${e("name")}
</div>
<div class="field">
<label for="account_id">${t.rules.account}</label>
<select id="account_id" name="account_id"${bad("account", "")}>
<option value=""${attr("selected", !rule.account_id)}>${t.rules.allAccounts}</option>
${accounts.map((a) => html`<option value="${a.id}"${attr("selected", rule.account_id === a.id)}>${accountName(a)}</option>`)}
${rule.account_id && !known.has(rule.account_id) ? html`<option value="${rule.account_id}" selected>${fill(t.rules.goneAccount, { id: rule.account_id })}</option>` : ""}
</select>${e("account")}
</div>
<div class="field">
<label for="keywords">${t.rules.keywords} <span aria-hidden="true">*</span></label>
<textarea id="keywords" name="keywords" rows="3" required${bad("keywords", "keywords-hint")}>${rule.keywords.join("\n")}</textarea>
<span id="keywords-hint" class="hint">${t.rules.keywordsHint}</span>${e("keywords")}
</div>
<div class="field">
<label for="media_id">${t.rules.media}</label>
<input type="text" id="media_id" name="media_id" inputmode="numeric" autocomplete="off" spellcheck="false" maxlength="40" value="${rule.media_id ?? ""}" aria-describedby="media-hint">
<span id="media-hint" class="hint">${t.rules.mediaHint}</span>
</div>
${variantGroup({ key: "dm", name: "dm_text", legend: t.rules.dm, hint: t.rules.dmHint, item: t.rules.dmItem, add: t.rules.dmAdd, list: rule.dm_variants, required: true, maxlength: 1000, rows: 4, errors: [errors.dm, errors.dmWeight] })}
${variantGroup({ key: "public", name: "public_reply", legend: t.rules.publicReplies, hint: t.rules.publicRepliesHint, item: t.rules.publicItem, add: t.rules.publicAdd, list: rule.public_variants, required: false, maxlength: 1000, rows: 2, errors: [errors.publicWeight] })}
<div class="field">
<label for="cooldown_days">${t.rules.cooldown}</label>
<input type="number" id="cooldown_days" name="cooldown_days" min="0" max="3650" step="1" value="${rule.cooldown_days}"${bad("cooldown", "cooldown-hint")}>
<span id="cooldown-hint" class="hint">${t.rules.cooldownHint}</span>${e("cooldown")}
</div>
<div class="check">
<input type="checkbox" id="enabled" name="enabled" value="1"${attr("checked", rule.enabled)}>
<label for="enabled">${t.rules.enabled}</label>
</div>
<div class="actions actions-start">
<button type="submit" class="btn btn-primary">${isNew ? t.rules.create : t.rules.save}</button>
<a class="btn" href="${BASE}/rules">${t.rules.cancel}</a>
</div>
</form>`,
  });
}

export function logPage({ csrf, dryRun, rows, total, page: n, pages, filters, accounts, ruleNames }) {
  const opt = (value, label, current) => html`<option value="${value}"${attr("selected", String(current ?? "") === String(value))}>${label}</option>`;
  const qs = (p) => {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...filters, page: p })) if (v && !(k === "page" && v === 1)) u.set(k, v);
    const s = u.toString();
    return `${BASE}/log${s ? `?${s}` : ""}`;
  };
  return page({
    title: t.log.title,
    nav: "log",
    csrf,
    dryRun,
    body: html`<search>
<form method="get" action="${BASE}/log" class="filters" aria-label="${t.log.filters}">
<div class="field"><label for="f-account">${t.log.account}</label>
<select id="f-account" name="account">${opt("", t.log.any, filters.account)}${accounts.map((a) => opt(a.id, accountName(a), filters.account))}</select></div>
<div class="field"><label for="f-rule">${t.log.rule}</label>
<select id="f-rule" name="rule">${opt("", t.log.any, filters.rule)}${ruleNames.map((r) => opt(r, r, filters.rule))}</select></div>
<div class="field"><label for="f-status">${t.log.status}</label>
<select id="f-status" name="status">${opt("", t.log.any, filters.status)}${Object.entries(t.status).map(([k, v]) => opt(k, v, filters.status))}</select></div>
<div class="field"><label for="f-q">${t.log.search}</label>
<input type="search" id="f-q" name="q" value="${filters.q ?? ""}" maxlength="100" autocorrect="off" autocapitalize="none" spellcheck="false"></div>
<div class="actions actions-start"><button type="submit" class="btn btn-primary">${t.log.apply}</button><a class="btn" href="${BASE}/log">${t.log.clear}</a></div>
</form>
</search>
<p class="muted">${fill(t.log.total, { n: total })}${pages > 1 ? html` · ${fill(t.log.page, { page: n, pages })}` : ""}</p>
${logTable(rows, accounts, "cap-log")}
${
  pages > 1
    ? html`<nav class="pager" aria-label="${t.log.page.replace(/\s*\{.*$/, "")}">${n > 1 ? html`<a class="btn" href="${qs(n - 1)}" rel="prev">${t.log.prev}</a>` : ""}${n < pages ? html`<a class="btn" href="${qs(n + 1)}" rel="next">${t.log.next}</a>` : ""}</nav>`
    : ""
}`,
  });
}

// The messages a rule would draw from, each with its chance when there is more than one.
function draws(list) {
  const pct = chances(list);
  return html`<ul class="draws">${list.map((v, i) => html`<li><p class="bubble">${v.text}</p>${list.length > 1 ? html`<span class="hint">${fill(t.rules.chance, { pct: pct[i] })}</span>` : ""}</li>`)}</ul>`;
}

export function simulatorPage({ csrf, dryRun, accounts, input = {}, result = null }) {
  const s = t.simulator;
  const outcome = () => {
    if (!result) return "";
    const rule = result.rule?.name;
    const message = result.decision === "queue" ? fill(s.matched, { rule }) : fill(s.reasons[result.reason] ?? result.reason, { rule, days: result.rule?.cooldownDays });
    return html`<section aria-labelledby="h-result" class="card result ${result.decision === "queue" ? "result-hit" : ""}">
<h2 id="h-result">${s.result}</h2>
<p role="status">${message}</p>
${
  result.decision === "queue"
    ? html`<h3>${result.rule.dmVariants.length > 1 ? s.wouldSendOne : s.wouldSend}</h3>
${draws(result.rule.dmVariants)}
${result.rule.publicVariants.length ? html`<h3>${result.rule.publicVariants.length > 1 ? s.wouldReplyOne : s.wouldReply}</h3>${draws(result.rule.publicVariants)}` : ""}`
    : ""
}
</section>`;
  };
  return page({
    title: s.title,
    nav: "simulator",
    csrf,
    dryRun,
    body: html`<p>${s.intro}</p>
<form method="post" action="${BASE}/simulator" class="card form form-wide">
${csrfField(csrf)}
<div class="field">
<label for="text">${s.text} <span aria-hidden="true">*</span></label>
<textarea id="text" name="text" rows="3" required maxlength="2200">${input.text ?? ""}</textarea>
</div>
<div class="field">
<label for="account">${s.account}</label>
<select id="account" name="account">
<option value="">${s.anyAccount}</option>
${accounts.map((a) => html`<option value="${a.id}"${attr("selected", input.account === a.id)}>${accountName(a)}</option>`)}
</select>
</div>
<div class="field">
<label for="media">${s.media}</label>
<input type="text" id="media" name="media" inputmode="numeric" autocomplete="off" spellcheck="false" maxlength="40" value="${input.media ?? ""}" aria-describedby="sim-media-hint">
<span id="sim-media-hint" class="hint">${s.mediaHint}</span>
</div>
<div class="field">
<label for="user">${s.user}</label>
<input type="text" id="user" name="user" inputmode="numeric" autocomplete="off" spellcheck="false" maxlength="40" value="${input.user ?? ""}" aria-describedby="sim-user-hint">
<span id="sim-user-hint" class="hint">${s.userHint}</span>
</div>
<button type="submit" class="btn btn-primary">${s.submit}</button>
</form>
${outcome()}`,
  });
}

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { t, fill, requestContext } from "./strings/index.js";
import { WORDMARK } from "./wordmark.js";
import { iconSvg } from "./icons.js";
import { pageWindow } from "./paging.js";
import { DEDUP_DAYS, EVENT_DAYS, EVENT_MAX, EVENT_NOISY_MAX, MAX_CONTACT_TAGS, MAX_TAGS, NOTE_MAX, PEOPLE_DAYS, QUICK_MAX, QUICK_TITLE_MAX, TAG_MAX, TAGGED_DAYS_MAX } from "../store.js";
import { PASSWORD_MIN } from "./auth.js";
import { PENDING_ID } from "../accounts.js";
import { retryable, subscriptionOf } from "../inbox.js";
import { NO_KEYWORDS, TRIGGERS, byComment } from "../rules.js";
import { causeOf } from "../causes.js";
import { fillUsername } from "../username.js";
import { ADDABLE, CARD_HEAD, CARD_W, CONDITIONS, MAX_BUTTONS, MAX_PATHS, MAX_STEPS, MAX_VARIANTS, ROW_H, ROW_TEXT, TEXT_MAX, TITLE_MAX, URL_MAX, WAIT_MAX, cardHeight, outputs } from "../flows.js";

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

const BASE = "/panel";
// Changes when the stylesheet or the script change, so a browser never keeps an old copy of them.
const V = createHash("sha256").update(readFileSync(new URL("./assets/panel.css", import.meta.url))).update(readFileSync(new URL("./assets/panel.js", import.meta.url))).update(readFileSync(new URL("./assets/flow-editor.js", import.meta.url))).digest("hex").slice(0, 10);
const attr = (name, on) => (on ? raw(` ${name}`) : "");

// Dates leave the server in UTC inside <time>, written the way the page's language writes them. The page's script
// rewrites them in the reader's own time zone, in the same language. Numbers follow the language too.
const formats = new Map();
const format = (kind, make) => {
  const key = `${kind}:${t.lang}`;
  if (!formats.has(key)) formats.set(key, make(t.lang));
  return formats.get(key);
};
const dateFmt = () => format("date", (lang) => new Intl.DateTimeFormat(lang, { dateStyle: "short", timeStyle: "short", timeZone: "UTC" }));
// A conversation's times: the hour under each message, the day on the line between days.
const timeFmt = () => format("time", (lang) => new Intl.DateTimeFormat(lang, { timeStyle: "short", timeZone: "UTC" }));
const dayFmt = () => format("day", (lang) => new Intl.DateTimeFormat(lang, { dateStyle: "long", timeZone: "UTC" }));
const when = (ms) => (ms ? html`<time datetime="${new Date(Number(ms)).toISOString()}">${dateFmt().format(new Date(Number(ms)))} UTC</time>` : t.time.never);
const num = (n) => (Number.isFinite(Number(n)) ? format("number", (lang) => new Intl.NumberFormat(lang)).format(Number(n)) : n);

const accountName = (a) => (a?.username ? `@${a.username}` : a?.id === PENDING_ID ? t.accounts.pendingId : (a?.id ?? ""));
const badge = (kind, label) => html`<span class="badge badge-${kind}">${label}</span>`;
const statusBadge = (s) => badge(s, t.status[s] ?? s);
const roleBadge = (role) => badge(role === "admin" ? "admin" : "editor", t.users.roles[role] ?? role);
const csrfField = (csrf) => html`<input type="hidden" name="csrf" value="${csrf}">`;
const icon = (name, size) => raw(iconSvg(name, size));
// A card's footer strip: its actions at the right, the main one last; `note` sits at the left.
const foot = (actions, note = "") => html`<div class="card-foot">${note ? html`<p class="foot-note">${note}</p>` : ""}${actions}</div>`;
// A card's heading: its words, and a badge after them when there is one.
const titled = (text, after = "") => html`<span>${text}${after}</span>`;
// What deletes or switches off for good keeps the warning sign in front, so the danger is not told by colour alone.
const dangerTitled = (text, after = "") => html`${icon("danger", 24)}<span>${text}${after}</span>`;

// A User-Agent as a person reads it: "Mozilla/5.0 (iPhone; …) … Safari/604.1" -> "Safari · iPhone". One that says
// nothing known comes back cut to 40 characters.
export function deviceLabel(ua) {
  const s = String(ua ?? "").trim();
  if (!s) return "";
  const app = [
    [/Edg(A|iOS)?\//, "Edge"],
    [/OPR\/|Opera/, "Opera"],
    [/SamsungBrowser\//, "Samsung Internet"],
    [/Firefox\/|FxiOS\//, "Firefox"],
    [/Chrome\/|CriOS\/|Chromium\//, "Chrome"],
    [/Version\/[\d.]+.*Safari\//, "Safari"],
  ].find(([re]) => re.test(s))?.[1];
  const os = [
    [/iPhone/, "iPhone"],
    [/iPad/, "iPad"],
    [/Android/, "Android"],
    [/CrOS/, "ChromeOS"],
    [/Windows/, "Windows"],
    [/Macintosh|Mac OS X/, "macOS"],
    [/Linux/, "Linux"],
  ].find(([re]) => re.test(s))?.[1];
  if (app || os) return [app, os].filter(Boolean).join(" · ");
  return s.length > 40 ? `${s.slice(0, 39)}…` : s;
}
// The short label, with the whole string one tap away when they differ.
const browser = (ua) => {
  const label = deviceLabel(ua);
  return !label || label === String(ua).trim() ? label : html`<details class="ua"><summary>${label}</summary><p class="mono">${ua}</p></details>`;
};

// The themes a user can pick. "auto" follows the device.
export const THEMES = ["auto", "light", "dark"];
// The menu: key, path, administrators only. Room for more sections below the simulator.
const NAV = [
  ["home", "", false],
  ["inbox", "/inbox", false],
  ["contacts", "/contacts", false],
  ["accounts", "/accounts", true],
  ["rules", "/automations", false],
  ["log", "/log", false],
  ["simulator", "/simulator", false],
  ["settings", "/settings", true],
];
const NAV_HREF = { ...Object.fromEntries(NAV.map(([key, path]) => [key, BASE + path])), account: `${BASE}/account` };

// `bare` is a signed-in step that is not the panel yet: no menu, only a way out.
// `me` is the signed-in user ({ username, role }): the menu shows only what that role can open. The server checks
// it again on every request; hiding a link is only for the eye.
// `subtitle` goes before the title in the window's name (a tab of Ajustes). `before` goes above the notices (tabs).
// The theme and whether the menu is folded come with the request (requestContext), as the language does: the page
// is sent already in them, with no script.
// `unread`: open conversations with something not read yet, a number next to the inbox in the menu.
// `actions`: controls for the whole page, in its header row (the period of the figures).
// `editor`: the automation canvas, the one page that loads flow-editor.js.
function page({ title, subtitle = null, body, before = "", actions = "", nav = null, csrf = null, dryRun = false, me = null, unread = 0, flash = null, error = null, narrow = false, bare = false, editor = false }) {
  const ctx = requestContext();
  const theme = THEMES.includes(ctx.theme) ? ctx.theme : "auto";
  const menu = Boolean(csrf) && !bare;
  const folded = menu && ctx.nav === "folded";
  // Where the fold button comes back to: this page, or the section's own page after a form was sent.
  const back = ctx.here ?? NAV_HREF[nav] ?? BASE;
  const admin = me?.role === "admin";
  const current = (key) => (nav === key ? raw(' aria-current="page"') : "");
  const waiting = unread || ctx.unread || 0;
  const count = (key) => (key === "inbox" && waiting > 0 ? html` <span class="nav-count">${num(waiting)}<span class="sr-only"> ${t.inbox.unreadNav}</span></span>` : "");
  const link = ([key, path, adminOnly]) => (adminOnly && !admin ? "" : html`<li><a href="${BASE + path}"${current(key)}>${icon(key)}<span class="side-label">${t.nav[key]}${count(key)}</span></a></li>`);
  return html`<!doctype html>
<html lang="${t.lang}" data-theme="${theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="${theme === "auto" ? "light dark" : theme}">
<meta name="robots" content="noindex, nofollow">
<title>${error ? `${t.errorPrefix} ` : ""}${subtitle ? `${subtitle} · ` : ""}${title} · ${t.brand}</title>
<link rel="icon" href="${BASE}/assets/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="${BASE}/assets/apple-touch-icon.png">
<meta name="apple-mobile-web-app-title" content="ReplyBits">
<meta name="theme-color" content="#1c1b1b">
<link rel="manifest" href="${BASE}/manifest.webmanifest">
<link rel="preload" href="${BASE}/assets/fonts/inter.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${BASE}/assets/panel.css?v=${V}">
<script src="${BASE}/assets/panel.js?v=${V}" defer></script>
${editor ? html`<script src="${BASE}/assets/flow-editor.js?v=${V}" defer></script>
` : ""}</head>
<body${narrow ? raw(' class="narrow"') : ""}>
<a class="skip" href="#main">${t.skip}</a>
<div class="shell${folded ? " folded" : ""}">
<header class="side">
<div class="side-top">
<a class="brand" href="${BASE}"><img src="${BASE}/assets/icon.svg" width="40" height="40" alt=""><span class="side-label"><strong class="brand-name">${t.brand}</strong><span class="brand-tag">${t.tagline}</span></span></a>
</div>
${
  menu
    ? html`<nav id="side-nav" aria-label="${t.nav.label}" data-events="${BASE}/events" data-alive="${BASE}/session/alive" data-idle="${ctx.idleMs ?? ""}" data-unread-label="${t.inbox.unreadNav}"><ul>
${NAV.map(link)}
</ul></nav>
<div class="side-foot">
${me ? html`<a class="whoami" href="${BASE}/account"${current("account")}><span class="avatar" aria-hidden="true">${[...me.username][0]?.toUpperCase() ?? "?"}</span><span class="side-label"><span class="sr-only">${t.nav.account}: </span><strong class="whoami-name">${me.username}</strong><span class="sr-only">, </span><span class="whoami-role">${t.users.roles[me.role] ?? me.role}</span></span></a>` : ""}
<form method="post" action="${BASE}/logout">${csrfField(csrf)}<button type="submit" class="side-icon side-out btn-icon">${icon("signOut")}<span class="btn-label">${t.nav.logout}</span></button></form>
</div>`
    : ""
}
</header>
<div class="main">
${
  menu
    ? html`<div class="fold-anchor"><form method="post" action="${BASE}/account/sidebar" class="fold">${csrfField(csrf)}<input type="hidden" name="nav" value="${folded ? "open" : "folded"}"><input type="hidden" name="back" value="${back}"><button type="submit" class="fold-handle btn-icon" aria-expanded="${folded ? "false" : "true"}" aria-controls="side-nav"><span class="btn-label">${folded ? t.nav.expand : t.nav.collapse}</span></button></form></div>`
    : ""
}
<main id="main">
<div class="topbar"><h1>${title}</h1>${actions ? html`<div class="topbar-actions">${actions}</div>` : ""}${menu ? html`<p class="meta">${dryRun ? badge("dry_run", t.dryRun.badge) : badge("sent", t.dryRun.live)}</p>` : ""}</div>
<div class="content">
${before}
${menu && ctx.alerts?.length ? alertBanner(ctx.alerts) : ""}
${dryRun && menu ? html`<p class="notice notice-warn">${admin && nav !== "settings" ? t.dryRun.note : t.dryRun.noteEditor}</p>` : ""}
${flash ? html`<p class="notice notice-ok" data-page-flash role="status">${flash}</p>` : ""}
${error ? html`<p class="notice notice-error" tabindex="-1" data-page-error role="alert">${error}</p>` : ""}
${body}
</div>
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

// The owner's alerts on every page of the panel, above everything else: what is wrong, in a few words, and a link to
// the list in Resumen with how to fix each one. Plain content, not a live region: it is there when the page loads.
const BANNER_MAX = 3;
function alertBanner(list) {
  const a = t.alerts;
  return html`<section class="notice notice-error alert-banner" aria-labelledby="alert-banner-h">
<p id="alert-banner-h" class="alert-banner-title">${list.length === 1 ? a.bannerOne : fill(a.bannerMany, { n: num(list.length) })}</p>
<ul>${list.slice(0, BANNER_MAX).map((x) => html`<li>${x.title}</li>`)}${list.length > BANNER_MAX ? html`<li>${fill(a.more, { n: num(list.length - BANNER_MAX) })}</li>` : ""}</ul>
<p><a href="${BASE}#alerts">${a.bannerLink}</a></p>
</section>`;
}
// The list in Resumen: each alert, since when, how to fix it and where.
function alertList(list) {
  const a = t.alerts;
  return html`<section id="alerts" class="alerts" aria-labelledby="h-alerts">
<h3 id="h-alerts">${a.title}</h3>
${
  list.length
    ? html`<ul class="alert-list" role="list">${list.map(
        (x) => html`<li class="alert-item">
<p class="alert-item-title"><strong>${x.title}</strong></p>
<p class="muted">${raw(fill(esc(a.since), { when: when(x.startedAt) }))}</p>
<p>${x.fix}</p>
${x.detail ? html`<p class="muted alert-detail">${fill(a.detail, { detail: x.detail })}</p>` : ""}
${x.href ? html`<p><a href="${BASE}${x.href}">${a.fixLink}</a></p>` : html`<p class="muted">${a.askAdmin}</p>`}
</li>`,
      )}</ul>`
    : html`<p class="empty">${a.none}</p>`
}
<p class="hint">${a.delivery}</p>
</section>`;
}

// The tabs of Ajustes: real pages, so they work without the page's script. The open one is aria-current="page";
// on a page below a tab (one app, one user) that tab is aria-current="true".
const SETTINGS_TABS = [
  ["general", ""],
  ["apps", "/apps"],
  ["notify", "/notifications"],
  ["log", "/log"],
  ["users", "/users"],
  ["history", "/history"],
];
export const SETTINGS_TAB_KEYS = SETTINGS_TABS.map(([k]) => k);
const settingsTabs = (currentTab, below = false) =>
  html`<nav class="tabs" aria-label="${t.settings.tabs.label}"><ul>${SETTINGS_TABS.map(
    ([key, path]) => html`<li><a href="${BASE}/settings${path}"${key === currentTab ? raw(` aria-current="${below ? "true" : "page"}"`) : ""}>${t.settings.tabs[key]}</a></li>`,
  )}</ul></nav>`;
// One tab of Ajustes: the page is called Ajustes, the window also names the tab.
const settingsTab = (tab, opts) => page({ title: t.settings.title, subtitle: t.settings.tabs[tab], nav: "settings", before: settingsTabs(tab), ...opts });

// ---------- pages without a session ----------

// The name comes back after a failed attempt, so only the password is typed again.
export const loginPage = ({ formToken, error = null, username = "", remember = false }) =>
  page({
    title: t.login.title,
    narrow: true,
    error,
    body: html`<form method="post" action="${BASE}/login" class="card form">
<input type="hidden" name="form" value="${formToken}">
<div class="field">
<label for="username">${t.login.username}</label>
<input type="text" id="username" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required maxlength="64" enterkeyhint="next" value="${username}"${attr("autofocus", !username)}>
</div>
<div class="field">
<label for="password">${t.login.password}</label>
<input type="password" id="password" name="password" autocomplete="current-password" required enterkeyhint="go"${attr("autofocus", Boolean(username))}>
</div>
<div class="field">
<label class="check"><input type="checkbox" id="remember" name="remember" value="1" aria-describedby="remember-hint"${attr("checked", remember)}><span>${t.login.remember}</span></label>
<span id="remember-hint" class="hint">${t.login.rememberHint}</span>
</div>
${foot(html`<button type="submit" class="btn btn-primary">${t.login.submit}</button>`)}
</form>`,
  });

export const messagePage = ({ title, message, isError = false, link = null, professional = false }) =>
  page({
    title,
    narrow: true,
    ...(isError ? { error: message } : { flash: message }),
    body: html`${professional ? professionalSteps() : ""}${link ? html`<p><a class="btn" href="${link.href}">${link.label}</a></p>` : ""}`,
  });

// The four steps in the Instagram app to switch a personal account to a professional one, as Instagram's help puts
// them (help.instagram.com/502981923235522). The names of the menus change between versions of the app.
const professionalSteps = () => {
  const p = t.accounts.professional;
  return html`<section id="professional" class="card card-measure" aria-labelledby="h-professional">
<h2 id="h-professional">${p.title}</h2>
<p>${p.intro}</p>
<ol class="steps-list">${p.steps.map((s) => html`<li>${s}</li>`)}</ol>
<p class="hint">${p.note} <a href="https://help.instagram.com/502981923235522" target="_blank" rel="noopener noreferrer external">${p.help}<span class="sr-only"> ${t.rules.newTab}</span></a></p>
</section>`;
};

// ---------- between the password and the panel ----------

const codeInput = (id, name, label, { autofocus = false, describedBy = null } = {}) => html`<div class="field">
<label for="${id}">${label}</label>
<input type="text" id="${id}" name="${name}" class="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" maxlength="7" required autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="go"${attr("autofocus", autofocus)}${describedBy ? raw(` aria-describedby="${describedBy}"`) : ""}>
</div>`;
const wayOut = (csrf) => html`<form method="post" action="${BASE}/logout" class="way-out">${csrfField(csrf)}<button type="submit" class="btn">${t.login2.cancel}</button></form>`;

export const loginCodePage = ({ csrf, error = null, recoveryOpen = false }) =>
  page({
    title: t.login2.title,
    narrow: true,
    bare: true,
    csrf,
    error,
    body: html`<form method="post" action="${BASE}/login/code" class="card form">
${csrfField(csrf)}
<p id="code-intro">${t.login2.intro}</p>
${codeInput("code", "code", t.login2.code, { autofocus: !recoveryOpen, describedBy: "code-intro" })}
${foot(html`<button type="submit" class="btn btn-primary">${t.login2.submit}</button>`)}
</form>
<details class="card"${attr("open", recoveryOpen)}>
<summary>${t.login2.recoveryTitle}</summary>
<form method="post" action="${BASE}/login/recovery" class="form">
${csrfField(csrf)}
<p id="recovery-intro">${t.login2.recoveryIntro}</p>
<div class="field">
<label for="recovery">${t.login2.recovery}</label>
<input type="text" id="recovery" name="recovery" class="code" required maxlength="20" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" aria-describedby="recovery-intro">
</div>
${foot(html`<button type="submit" class="btn btn-primary">${t.login2.recoverySubmit}</button>`)}
</form>
</details>
${wayOut(csrf)}`,
  });

export const setupPage = ({ csrf, secret, uri, qr, error = null }) =>
  page({
    title: t.setup.title,
    narrow: true,
    bare: true,
    csrf,
    error,
    body: html`<div class="card">
<p>${t.setup.intro}</p>
<h2>${t.setup.step1}</h2>
<p class="qr"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${qr.size} ${qr.size}" width="220" height="220" role="img" aria-label="${t.setup.qrAlt}" shape-rendering="crispEdges"><rect width="${qr.size}" height="${qr.size}" fill="#fff"/><path d="${qr.d}" fill="#000"/></svg></p>
<p>${t.setup.manual}</p>
<p class="secret mono">${secret.match(/.{1,4}/g).join(" ")}</p>
<p><a href="${uri}">${t.setup.openApp}</a></p>
</div>
<form method="post" action="${BASE}/setup" class="card form">
${csrfField(csrf)}
<h2>${t.setup.step2}</h2>
${codeInput("code", "code", t.setup.code, { autofocus: true })}
${foot(html`<button type="submit" class="btn btn-primary">${t.setup.submit}</button>`)}
</form>
<form method="post" action="${BASE}/setup/cancel" class="way-out">${csrfField(csrf)}<button type="submit" class="btn">${t.setup.cancel}</button></form>`,
  });

// A password somebody else chose (the first one, or one an administrator set) is replaced before the panel opens.
// The name goes with the form, hidden, so a password manager saves the new password under the right user.
export const forcedPasswordPage = ({ csrf, username, error = null, errors = {} }) =>
  page({
    title: t.forced.title,
    narrow: true,
    bare: true,
    csrf,
    error,
    body: html`<form method="post" action="${BASE}/password" class="card form">
${csrfField(csrf)}
<p id="forced-intro">${t.forced.intro}</p>
<input type="text" name="username" value="${username}" autocomplete="username" hidden>
<div class="field">
<label for="new">${t.security.new}</label>
<input type="password" id="new" name="new" autocomplete="new-password" minlength="${PASSWORD_MIN}" maxlength="256" required autofocus aria-describedby="new-hint${errors.new ? " err-new" : ""}"${errors.new ? raw(' aria-invalid="true"') : ""}>
<span id="new-hint" class="hint">${fill(t.users.passwordHint, { min: PASSWORD_MIN })}</span>${errors.new ? html`<span id="err-new" class="field-error">${errors.new}</span>` : ""}
</div>
${foot(html`<button type="submit" class="btn btn-primary">${t.forced.submit}</button>`)}
</form>
${wayOut(csrf)}`,
  });

// Right after the second step is set up there is a new session and no menu yet (`first`).
export const recoveryCodesPage = ({ csrf = null, dryRun = false, me = null, codes, first = false }) =>
  page({
    title: t.recovery.title,
    narrow: first,
    nav: first ? null : "account",
    csrf,
    dryRun,
    me,
    body: html`<div class="card">
<p>${t.recovery.intro}${first ? "" : ` ${t.recovery.replaced}`}</p>
<ul class="codes mono" aria-label="${t.recovery.caption}">${codes.map((c) => html`<li>${c}</li>`)}</ul>
${foot(html`<a class="btn btn-primary" href="${first ? BASE : `${BASE}/account`}">${t.recovery.done}</a>`)}
</div>`,
  });

// ---------- shared pieces ----------

// A cell for dataTable(): `head` makes it the row's header, `cls` its class.
const cell = (v, cls = "", head = false) => ({ v, cls, head });
const ACTIONS = "cell-actions";

// A data table in a focusable scroller. Where it is narrow, CSS shows each row as a card with the column name before
// each value (data-label). Changing `display` drops table semantics in some browsers, so the roles are explicit.
function dataTable({ id, caption, cols, rows }) {
  const one = (c, i) => {
    const cls = c.cls ? raw(` class="${c.cls}"`) : "";
    return c.head ? html`<th scope="row" role="rowheader"${cls}>${c.v}</th>` : html`<td role="cell" data-label="${cols[i]}"${cls}>${c.v}</td>`;
  };
  return html`<div class="table-wrap" tabindex="0" role="region" aria-labelledby="${id}">
<table role="table">
<caption id="${id}" class="sr-only">${caption}</caption>
<thead role="rowgroup"><tr role="row">${cols.map((c) => html`<th scope="col" role="columnheader">${c}</th>`)}</tr></thead>
<tbody role="rowgroup">
${rows.map((r) => html`<tr role="row">${r.map(one)}</tr>\n`)}</tbody>
</table>
</div>`;
}

function logTable(rows, accounts, id) {
  if (!rows.length) return html`<p class="empty">${t.log.none}</p>`;
  const byId = new Map(accounts.map((a) => [a.id, a]));
  return dataTable({
    id,
    caption: t.log.caption,
    cols: [t.log.when, t.log.account, t.log.from, t.log.comment, t.log.rule, t.log.decision],
    rows: rows.map((c) => [
      cell(when(c.created_at), "nowrap"),
      cell(byId.has(c.account_id) ? accountName(byId.get(c.account_id)) : (c.account_id ?? ""), "nowrap"),
      cell(c.username ? `@${c.username}` : c.user_id, "nowrap"),
      cell(c.trigger && !byComment(c.trigger) ? html`<span class="muted">${t.log.fromTrigger[c.trigger] ?? c.trigger}</span>` : html`${c.trigger ? html`<span class="muted">${t.log.fromTrigger[c.trigger] ?? c.trigger}:</span> ` : ""}${c.text ?? html`<span class="muted">${t.log.textGone}</span>`}`, "text"),
      cell(c.rule ?? html`<span class="muted">${t.log.noRule}</span>`),
      cell(html`${statusBadge(c.status)}${c.test ? html` ${badge("test", t.log.test)}` : ""}${c.attempts > 0 ? html` <span class="muted nowrap">${fill(t.log.attempts, { n: c.attempts })}</span>` : ""}${c.public_reply && c.status !== "ignored" ? html`<div class="muted">${t.log.publicReply}</div>` : ""}${c.error && Object.hasOwn(t.log.notes, c.error) ? html`<div class="muted">${t.log.notes[c.error]}</div>` : c.error ? html`${causeOf(c.error) ? html`<div class="err">${t.causes[causeOf(c.error)]}</div>` : ""}<div class="err">${c.error}</div>` : ""}`),
    ]),
  });
}

const tokenBadge = (state) => badge(`token-${state}`, { ok: t.accounts.tokenOk, invalid: t.accounts.tokenInvalid, missing: t.accounts.tokenMissing }[state]);

// ---------- confirmations ----------

// What a destructive action asks before it runs. The same words go in the dialog and in the page that stands in for
// it without the page's script. `href` is that page (a GET), `action` the POST that does it.
// A secret goes with the plain field it pairs with (no webhook URL without its secret, no chat without its bot), and
// the other plain fields of its form are sent as they are, so they keep their values.
const SECRETS = {
  notifyWebhookSecret: { group: "notify", label: () => t.settings.notify.webhookSecret, empty: ["notifyWebhookUrl"], keep: ["telegramChatId"], also: () => t.settings.clearWebhook },
  telegramBotToken: { group: "notify", label: () => t.settings.notify.telegramToken, empty: ["telegramChatId"], keep: ["notifyWebhookUrl"], also: () => t.settings.clearTelegram },
  errorDsn: { group: "errors", label: () => t.settings.errors.dsn, empty: [], keep: [], also: () => "" },
};
export const asks = {
  deleteContact: (c) => ({ id: `del-contact-${c.id}`, nav: "inbox", action: `${BASE}/inbox/${c.id}/delete`, back: `${BASE}/inbox/${c.id}`, title: fill(t.inbox.deleteTitle, { name: contactName(c) }), body: t.inbox.deleteBody, confirm: t.inbox.deleteConfirm }),
  // The contacts page's own: deleting a person, a tag, and the download of the list (not destructive: a plain tone).
  deleteQuick: (r) => ({ id: `del-quick-${r.id}`, nav: "inbox", action: `${BASE}/inbox/replies/${r.id}/delete`, back: `${BASE}/inbox/replies#quick-${r.id}`, title: fill(t.quick.deleteTitle, { name: r.title }), body: t.quick.deleteBody, confirm: t.quick.deleteConfirm }),
  deleteContactRecord: (c) => ({ id: `del-person-${c.id}`, nav: "contacts", action: `${BASE}/contacts/${c.id}/delete`, back: `${BASE}/contacts/${c.id}`, title: fill(t.contacts.deleteTitle, { name: contactName(c) }), body: t.contacts.deleteBody, confirm: t.contacts.deleteConfirm }),
  deleteTag: (tag) => ({ id: `del-tag-${tag.id}`, nav: "contacts", action: `${BASE}/contacts/tags/${tag.id}/delete`, back: `${BASE}/contacts`, title: fill(t.contacts.tagDeleteTitle, { name: tag.name }), body: t.contacts.tagDeleteBody, confirm: t.contacts.tagDeleteConfirm }),
  exportContacts: (filters = {}) => {
    const hidden = Object.fromEntries(["q", "tag", "rule"].filter((k) => filters[k] != null && filters[k] !== "").map((k) => [k, String(filters[k])]));
    const qs = new URLSearchParams(hidden).toString();
    return { id: "export-contacts", tone: "plain", nav: "contacts", href: `${BASE}/contacts/export${qs ? `?${qs}` : ""}`, action: `${BASE}/contacts/export`, back: `${BASE}/contacts${qs ? `?${qs}` : ""}`, title: t.contacts.exportTitle, body: t.contacts.exportBody, confirm: t.contacts.exportConfirm, hidden };
  },
  deleteStep: (r, s) => ({ id: `del-step-${s.id}`, step: s.id, nav: "rules", action: `${BASE}/automations/${r.id}/flow/steps/${s.id}/delete`, back: `${BASE}/automations/${r.id}/flow/form#step-${s.id}`, title: fill(t.flows.editor.deleteAsk, { step: stepName(s) }), body: t.flows.editor.deleteBody, confirm: t.flows.editor.deleteConfirm }),
  discardDraft: (r) => ({ id: `discard-${r.id}`, nav: "rules", action: `${BASE}/automations/${r.id}/flow/discard`, back: `${BASE}/automations/${r.id}/flow`, title: t.flows.discardAsk, body: t.flows.discardBody, confirm: t.flows.discardConfirm }),
  deleteRule: (r) => ({ id: `del-${r.id}`, nav: "rules", action: `${BASE}/automations/${r.id}/delete`, back: `${BASE}/automations?view=archived`, title: fill(t.rules.deleteTitle, { name: r.name }), body: t.rules.deleteBody, confirm: t.rules.deleteConfirm }),
  removeAccount: (a) => ({ id: `rm-${a.id}`, nav: "accounts", action: `${BASE}/accounts/${encodeURIComponent(a.id)}/delete`, back: `${BASE}/accounts`, title: fill(t.accounts.removeTitle, { name: accountName(a) }), body: t.accounts.removeBody, confirm: t.accounts.removeConfirm }),
  setWebhook: (a, url) => ({ id: `webhook-set-${a.id}`, tone: "plain", icon: "link", nav: "settings", href: `${BASE}/settings/apps/${a.id}/webhook/set`, action: `${BASE}/settings/apps/${a.id}/webhook/set`, back: `${BASE}/settings/apps#webhook-${a.id}`, title: fill(t.apps.webhook.askTitle, { name: a.name }), body: fill(t.apps.webhook.askBody, { url }), confirm: t.apps.webhook.askConfirm }),
  removeApp: (a) => ({ id: `rm-app-${a.id}`, nav: "settings", action: `${BASE}/settings/apps/${a.id}/delete`, back: `${BASE}/settings/apps`, title: fill(t.apps.removeTitle, { name: a.name }), body: t.apps.removeBody, confirm: t.apps.removeConfirm }),
  removeBrowser: (x) => ({ id: `push-${x.id}`, nav: "account", action: `${BASE}/account/push/${x.id}/delete`, back: `${BASE}/account#notifications`, title: t.push.removeAsk, body: t.push.removeBody, confirm: t.push.removeConfirm }),
  closeSession: (key, mine) => ({ id: `close-${key}`, nav: "account", action: `${BASE}/account/sessions/${key}/delete`, back: `${BASE}/account#sessions`, title: mine ? t.security.closeAskMine : t.security.closeAsk, body: mine ? t.security.closeBodyMine : t.security.closeBody, confirm: t.security.closeConfirm }),
  closeOthers: () => ({ id: "close-others", nav: "account", action: `${BASE}/account/sessions/others`, back: `${BASE}/account#sessions`, title: t.security.closeOthersAsk, body: t.security.closeOthersBody, confirm: t.security.closeOthers }),
  twoStepOff: (errors = {}) => ({
    id: "two-step-off",
    nav: "account",
    action: `${BASE}/account/two-step/off`,
    back: `${BASE}/account#danger`,
    title: t.security.offAsk,
    body: t.security.offAskBody,
    confirm: t.security.offSubmit,
    fields: html`${input({ id: "off-password", name: "password", label: t.security.password, type: "password", extra: ' autocomplete="current-password"', required: true })}
${input({ id: "off-code", name: "code", label: t.security.code, error: errors.off, extra: CODE, required: true })}`,
  }),
  newRecovery: (errors = {}) => ({
    id: "recovery-new",
    nav: "account",
    action: `${BASE}/account/recovery`,
    back: `${BASE}/account#recovery`,
    title: t.security.recoveryAsk,
    body: t.security.recoveryAskBody,
    confirm: t.security.recoveryNew,
    fields: input({ id: "recovery-code", name: "code", label: t.security.code, error: errors.recoveryCode, extra: CODE, required: true }),
  }),
  // null when there is nothing stored to clear.
  clearSecret: (values, key) => {
    const s = SECRETS[key];
    if (!s || !values[key]?.configured) return null;
    const hidden = { ...Object.fromEntries(s.keep.map((k) => [k, values[k]?.value ?? ""])), ...Object.fromEntries(s.empty.map((k) => [k, ""])), [`clear_${key}`]: "1" };
    return { id: `clear-${key}`, nav: "settings", href: `${BASE}/settings/clear/${key}`, action: `${BASE}/settings/${s.group}`, back: `${BASE}/settings/notifications#${s.group}`, title: fill(t.settings.clearAsk, { label: s.label() }), body: `${t.settings.clearBody} ${s.also()}`.trim(), confirm: t.settings.clearConfirm, hidden };
  },
  // Lowering the log's retention deletes entries for good. `typed` is what the form sent, kept for the answer.
  retentionDown: (typed, to, n) => ({
    id: "retention-down",
    nav: "settings",
    action: `${BASE}/settings/behaviour`,
    back: `${BASE}/settings/log`,
    title: fill(t.settings.behaviour.retentionAsk, { days: dayCount(to) }),
    body: fill(n === 1 ? t.settings.behaviour.retentionAskOne : t.settings.behaviour.retentionAskMany, { n, days: dayCount(to) }),
    confirm: t.settings.behaviour.retentionConfirm,
    hidden: { retentionDays: typed.retentionDays ?? "", ...(typed.linkDays != null ? { linkDays: typed.linkDays } : {}), confirm: "1" },
  }),
  // An administrator acting on another user: the acting administrator's own password (and code, when their second
  // step is on) goes with the answer. `meTotp`: whether to ask for the code. `errors.me`: the re-entry was wrong.
  userRole: (u, meTotp, errors = {}) =>
    userAsk(u, "role", meTotp, errors, html`<div class="field">
<label for="role-new-${u.id}">${t.users.roleNew}</label>
<select id="role-new-${u.id}" name="role">${ROLE_LIST.map((r) => html`<option value="${r}"${attr("selected", r !== u.role)}>${t.users.roles[r]}</option>`)}</select>
</div>`),
  userPassword: (u, meTotp, errors = {}) =>
    userAsk(u, "password", meTotp, errors, html`${input({ id: `pw-new-${u.id}`, name: "new", label: fill(t.users.passwordNew, { name: u.username }), type: "password", hint: fill(t.users.passwordHint, { min: PASSWORD_MIN }), error: errors.new, extra: ` autocomplete="new-password" minlength="${PASSWORD_MIN}" maxlength="256"`, required: true })}
${input({ id: `pw-confirm-${u.id}`, name: "confirm", label: t.users.confirm, type: "password", error: errors.confirm, extra: ` autocomplete="new-password" minlength="${PASSWORD_MIN}" maxlength="256"`, required: true })}`),
  userTwoStep: (u, meTotp, errors = {}) => userAsk(u, "two-step", meTotp, errors),
  userDelete: (u, meTotp, errors = {}) => userAsk(u, "delete", meTotp, errors),
  userDisable: (u, meTotp, errors = {}) => userAsk(u, "disable", meTotp, errors),
  userEnable: (u, meTotp, errors = {}) => userAsk(u, "enable", meTotp, errors),
  dryRunOff: (values) => ({
    id: "dry-run-off",
    nav: "settings",
    href: `${BASE}/settings/dry-run-off`,
    action: `${BASE}/settings/behaviour`,
    back: `${BASE}/settings#dry-run`,
    title: t.settings.behaviour.dryRunAsk,
    body: t.settings.behaviour.dryRunAskBody,
    confirm: t.settings.behaviour.dryRunConfirm,
    hidden: { dryRun: "" },
  }),
};

const dayCount = (n) => (Number(n) === 1 ? t.settings.behaviour.oneDay : fill(t.settings.behaviour.manyDays, { n }));
const ROLE_LIST = ["admin", "editor"];
const USER_ASK = {
  role: { title: "roleAsk", body: "roleBody", confirm: "roleConfirm" },
  password: { title: "passwordAsk", body: "passwordBody", confirm: "passwordConfirm" },
  "two-step": { title: "twoStepAsk", body: "twoStepBody", confirm: "twoStepConfirm" },
  delete: { title: "deleteAsk", body: "deleteBody", confirm: "deleteConfirm" },
  disable: { title: "disableAsk", body: "disableBody", confirm: "disableConfirm" },
  enable: { title: "enableAsk", body: "enableBody", confirm: "enableConfirm" },
};
// The acting administrator's own password (and code), in a block of its own: it is not the user's.
const proveIt = (id, meTotp, errors = {}) => html`<fieldset class="prove">
<legend>${t.users.proveTitle}</legend>
${input({ id: `${id}-me`, name: "me_password", label: t.users.me, type: "password", error: errors.me, extra: ' autocomplete="current-password"', required: true })}
${meTotp ? input({ id: `${id}-code`, name: "me_code", label: t.users.meCode, extra: CODE, required: true }) : ""}
</fieldset>`;
function userAsk(u, kind, meTotp, errors, fields = "") {
  const id = `user-${kind}-${u.id}`;
  const w = USER_ASK[kind];
  return {
    id,
    nav: "settings",
    action: `${BASE}/settings/users/${u.id}/${kind}`,
    back: `${BASE}/settings/users/${u.id}`,
    title: fill(t.users[w.title], { name: u.username }),
    body: t.users[w.body],
    confirm: t.users[w.confirm],
    fields: html`${fields}
${proveIt(id, meTotp, errors)}`,
  };
}

// The form that does it. In the dialog, Cancel closes it and has the first focus; on the page, it goes back.
function askForm(a, csrf, inDialog) {
  return html`<form method="post" action="${a.action}" class="form ask-form">
${csrfField(csrf)}${Object.entries(a.hidden ?? {}).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}
<p id="${a.id}-body">${a.body}</p>
${a.fields ?? ""}
${foot(html`${inDialog ? html`<button type="button" class="btn" commandfor="${a.id}" command="close" autofocus>${t.confirm.cancel}</button>` : html`<a class="btn" href="${a.back}">${t.confirm.cancel}</a>`}
<button type="submit" class="${a.tone === "plain" ? "btn btn-primary" : "btn btn-danger btn-solid"}">${a.confirm}</button>`)}
</form>`;
}

function askDialog(a, csrf) {
  return html`<dialog id="${a.id}" class="ask${a.tone === "plain" ? " ask-plain" : ""}" closedby="any" aria-labelledby="${a.id}-title" aria-describedby="${a.id}-body">
<h1 id="${a.id}-title">${icon(a.tone === "plain" ? (a.icon ?? "download") : "danger", 24)}<span>${a.title}</span></h1>
${askForm(a, csrf, true)}
</dialog>`;
}

// What is left of a text's limit: a plain span under the field (read with it, never as a live region, so typing is not
// interrupted at every key), and a status read only when the text comes near its limit or goes over it.
const counter = (id) =>
  html`<span id="${id}" class="hint count" data-left="${t.count.left}" data-over="${t.count.over}"></span><span id="${id}-live" class="sr-only" role="status" data-near="${t.count.near}" data-over="${t.count.overSaid}"></span>`;

// A button's words, after its icon. In a table row (`row`) screen readers also hear which row it acts on.
const btnContent = (label, iconName = null, row = null) =>
  html`${iconName ? icon(iconName) : ""}<span class="btn-label">${label}</span>${row ? html`<span class="sr-only">${fill(t.confirm.row, { name: row })}</span>` : ""}`;

// The button that opens the dialog. Until the page's script runs it is a link to the page that asks the same, so the
// question is still asked with no script, or in a browser without invoker commands.
function askTrigger(a, { label, iconName = null, row = null, cls = "btn btn-danger" }) {
  const c = iconName ? `${cls} btn-icon` : cls;
  const inner = btnContent(label, iconName, row);
  return html`<a class="${c}" href="${a.href ?? a.action}" data-ask>${inner}</a><button type="button" class="${c}" commandfor="${a.id}" command="show-modal" data-ask hidden>${inner}</button>`;
}

// The same question as a page of its own.
export function confirmPage({ csrf, dryRun, me = null, ask, error = null }) {
  return page({ title: ask.title, nav: ask.nav, csrf, dryRun, me, error, body: html`<div class="card ${ask.tone === "plain" ? "card-measure" : "card-danger"} ask-page">${askForm(ask, csrf, false)}</div>` });
}

// The share of the draws each message gets, from the weights: [3, 1] -> [75, 25].
const chances = (list) => {
  const total = list.reduce((sum, v) => sum + (Number(v.weight) || 0), 0);
  return list.map((v) => (total > 0 ? Math.round(((Number(v.weight) || 0) * 100) / total) : 0));
};

// One or several messages to draw from, each with its weight. There is always an empty one at the end, and the
// page's script adds more.
function variantGroup({ key, for: only = null, name, legend, hint, item, add, list, required, maxlength, rows, errors }) {
  const shown = [...list, { text: "", weight: 1 }];
  const pct = chances(list);
  const errs = errors.filter(Boolean);
  return html`<fieldset class="variants" data-variants data-item="${item}"${only ? html` data-for="${only}"` : ""}${errs.length ? raw(` aria-describedby="${key}-hint err-${key}"`) : raw(` aria-describedby="${key}-hint"`)}>
<legend>${legend}${required ? raw(' <span aria-hidden="true">*</span>') : ""}</legend>
<p id="${key}-hint" class="hint">${hint} ${t.rules.weightHint}</p>
${errs.length ? html`<p id="err-${key}" class="field-error">${errs.join(" ")}</p>` : ""}
${shown.map(
  (v, i) => html`<div class="variant">
<div class="field">
<label for="${key}-text-${i}">${fill(item, { n: i + 1 })}</label>
<textarea id="${key}-text-${i}" name="${name}" rows="${rows}" maxlength="${maxlength}"${attr("required", required && i === 0)}${i === 0 && required ? raw(` data-count="${key}-count" aria-describedby="${key}-count"`) : ""}>${v.text}</textarea>
${i === 0 && required ? counter(`${key}-count`) : ""}
</div>
<div class="field field-weight">
<label for="${key}-weight-${i}">${t.rules.weight}</label>
<input type="number" id="${key}-weight-${i}" name="${key}_weight" min="1" max="100" step="1" inputmode="numeric" value="${v.weight}">
${i < list.length && list.length > 1 ? html`<span class="hint">${fill(t.rules.chance, { pct: pct[i] })}</span>` : ""}
</div>
</div>`,
)}
<button type="button" class="btn" data-add-variant hidden>${add}</button>
</fieldset>`;
}

// Links through a long list: where we are, then first, previous, a few numbers, next and last. Plain links, so it
// works without the page's script. `href(n)` is the address of page n, with the list's filters kept.
function pager({ label, page: n, pages, total, per, href }) {
  if (pages <= 1) return "";
  const p = t.pager;
  const item = (to, text, rel = null) => html`<li${rel ? "" : raw(' class="pager-end"')}><a class="btn" href="${href(to)}"${rel ? raw(` rel="${rel}"`) : ""}>${text}</a></li>`;
  return html`<nav class="pager" aria-label="${label}">
<p class="pager-where">${fill(p.range, { from: num((n - 1) * per + 1), to: num(Math.min(total, n * per)), total: num(total) })} · ${fill(p.page, { page: n, pages })}</p>
<ul>
${n > 1 ? html`${item(1, p.first)}${item(n - 1, p.prev, "prev")}` : ""}
${pageWindow(n, pages).map((k) =>
  k === null
    ? html`<li class="pager-gap" aria-hidden="true">…</li>`
    : html`<li><a class="btn${k === n ? " btn-primary" : ""}" href="${href(k)}" aria-label="${fill(p.goTo, { n: k })}"${k === n ? raw(' aria-current="page"') : ""}>${k}</a></li>`,
)}
${n < pages ? html`${item(n + 1, p.next, "next")}${item(pages, p.last)}` : ""}
</ul>
</nav>`;
}


// ---------- signed-in pages ----------

// ---------- figures ----------

// A day as the page's language writes it, short: "30 nov", "Nov 30".
const shortDay = (day) => format("day", (lang) => new Intl.DateTimeFormat(lang, { day: "numeric", month: "short", timeZone: "UTC" })).format(new Date(`${day}T00:00:00Z`));
const longDay = (day) => format("longDay", (lang) => new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeZone: "UTC" })).format(new Date(`${day}T00:00:00Z`));
const pct = (rate) => format("pct", (lang) => new Intl.NumberFormat(lang, { style: "percent", maximumFractionDigits: 1 })).format(rate);
const MINUS = "−";

// The period links: plain links, the open one marked. `href(p)` is the page for period p.
const periodNav = (current, href) =>
  html`<nav class="tabs periods" aria-label="${t.stats.periodLabel}"><ul>${["7", "30", "90", "all"].map(
    (p) => html`<li><a href="${href(p)}"${p === current ? raw(' aria-current="page"') : ""}>${t.stats.periods[p]}</a></li>`,
  )}</ul></nav>`;

// How a figure compares with the period before: an arrow and the words, never colour alone. `worse`: a rise is bad
// news (failures), which only changes the colour class.
function delta(d, period, { worse = false } = {}) {
  if (period === "all") return "";
  const n = Number(period);
  if (!d) return html`<span class="delta delta-none">${fill(t.stats.vs.none, { n })}</span>`;
  if (d.dir === "same") return html`<span class="delta delta-same">${icon("trendSame", 18)}<span>${fill(t.stats.vs.same, { n })}</span></span>`;
  const sign = d.diff > 0 ? "+" : MINUS;
  const words =
    d.unit === "percent"
      ? fill(t.stats.vs.pct, { sign, pct: num(Math.abs(d.pct)), n })
      : d.unit === "points"
        ? fill(t.stats.vs.points, { sign, diff: num(Math.abs(d.diff)), n })
        : fill(t.stats.vs.count, { sign, diff: num(Math.abs(d.diff)), n });
  const good = (d.dir === "up") !== worse;
  return html`<span class="delta ${good ? "delta-good" : "delta-bad"}">${icon(d.dir === "up" ? "trendUp" : "trendDown", 18)}<span>${words}</span></span>`;
}

// One figure: its name, the number, what it is (when its name does not say it all), and how it compares.
const figure = (label, value, hint, d, period, { kind = "", worse = false } = {}) =>
  html`<div class="stat ${kind}"><dt>${label}</dt><dd><span class="num">${value}</span>${hint ? html`<span class="hint">${hint}</span>` : ""}${delta(d, period, { worse })}</dd></div>`;
const rate = (v) => (v == null ? "—" : pct(v));

// Why the click rate has no number: no automation counts clicks, or nobody got a counted link in the period.
const clickRateHint = (v, countsClicks) => (v != null ? t.stats.clickRateHint : countsClicks ? t.stats.clickRateNone : t.stats.clickRateOff);

// The eight tiles of a page of figures, in a grid of four, two or one columns: never one left on its own. `rule`: one
// automation's.
function figureTiles(f, { rule = false, countsClicks = false } = {}) {
  const s = t.stats;
  const T = f.tiles;
  const p = f.period;
  const peopleHint = (hint) => (p === "all" ? `${hint} ${fill(s.peopleAll, { days: PEOPLE_DAYS })}` : hint);
  const tiles = rule
    ? [
        figure(s.runs, num(T.comments.value), s.runsHint, T.comments.delta, p),
        figure(s.reach, num(T.reach.value), peopleHint(s.reachHint), T.reach.delta, p),
        figure(s.sent, num(T.sent.value), T.dryRun ? fill(s.sentDry, { n: num(T.dryRun) }) : s.sentHint, T.sent.delta, p, { kind: "stat-sent" }),
        figure(s.seen, num(T.seen.value), s.seenHint, T.seen.delta, p),
        figure(s.replyRate, rate(T.replyRate.value), T.replyRate.value == null ? s.replyRateNone : s.replyRateHint, T.replyRate.delta, p),
        figure(s.clickRate, rate(T.clickRate.value), clickRateHint(T.clickRate.value, countsClicks), T.clickRate.delta, p),
        figure(s.clickers, num(T.clickers.value), s.clickersHint, T.clickers.delta, p),
        figure(s.failed, num(T.failed.value), s.failedHint, T.failed.delta, p, { kind: T.failed.value ? "stat-failed" : "", worse: true }),
      ]
    : [
        figure(s.messages, num(T.messages.value), s.messagesHint, T.messages.delta, p),
        figure(s.writers, num(T.writers.value), peopleHint(s.writersHint), T.writers.delta, p),
        figure(s.newContacts, num(T.newContacts.value), s.newContactsHint, T.newContacts.delta, p),
        figure(s.comments, num(T.comments.value), "", T.comments.delta, p),
        figure(s.reach, num(T.reach.value), peopleHint(s.reachHint), T.reach.delta, p),
        figure(s.replyRate, rate(T.replyRate.value), T.replyRate.value == null ? s.replyRateNone : s.replyRateHint, T.replyRate.delta, p),
        figure(s.clickRate, rate(T.clickRate.value), clickRateHint(T.clickRate.value, countsClicks), T.clickRate.delta, p),
        figure(s.failed, num(T.failed.value), s.failedHint, T.failed.delta, p, { kind: T.failed.value ? "stat-failed" : "", worse: true }),
      ];
  return html`<dl class="stats stats-grid">${tiles}</dl>`;
}

// A round top for the chart's scale: 1, 2 or 5 times a power of ten.
const niceMax = (v) => {
  if (v <= 4) return 4;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 5, 10].map((m) => m * p).find((m) => m >= v);
};

// Messages in and out per day (or week) as lines drawn here, with the same numbers as a table. Each day is a column
// that takes the pointer and the keyboard focus and then shows its numbers: CSS alone shows it, so it works without
// the page's script, which only makes the days one stop for the Tab key (arrows move between them). Colours come from
// classes, so each theme and forced colours give their own.
function chart(f, id) {
  const s = t.stats;
  const { list, size } = f.chart;
  const series = ["received", "sent", ...(list.some((b) => b.dry_run) ? ["dry_run"] : [])];
  const W = 720;
  const H = 260;
  const L = 48;
  const R = 12;
  const TOP = 14;
  const B = 30;
  const plotW = W - L - R;
  const plotH = H - TOP - B;
  const max = niceMax(Math.max(0, ...list.flatMap((b) => series.map((k) => b[k]))));
  const r1 = (v) => Math.round(v * 10) / 10;
  const y = (v) => r1(TOP + plotH - (v / max) * plotH);
  const slot = plotW / list.length;
  const x = (i) => r1(L + i * slot + slot / 2);
  const base = TOP + plotH;
  const totals = Object.fromEntries(series.map((k) => [k, list.reduce((a, b) => a + b[k], 0)]));
  const ticks = [0, max / 4, max / 2, (3 * max) / 4, max];
  const labelAt = [...new Set([0, Math.floor((list.length - 1) / 2), list.length - 1])];
  const title = size === 1 ? s.chart.byDay : s.chart.byWeek;
  const desc = fill(s.chart.desc, { received: num(totals.received), sent: num(totals.sent), from: longDay(list[0].from), to: longDay(list.at(-1).to) }) + (totals.dry_run ? ` ${fill(s.chart.descDry, { n: num(totals.dry_run) })}` : "") + ` ${s.chart.keys}`;
  const points = (k) => list.map((b, i) => `${x(i)},${y(b[k])}`).join(" ");
  const area = `${x(0)},${base} ${points("received")} ${x(list.length - 1)},${base}`;
  const dayWords = (b) => (size === 1 ? longDay(b.from) : fill(s.chart.weekOf, { day: longDay(b.from) }));
  // The numbers of one day, beside its column: to the right, or to the left near the right edge.
  const tip = (b, i) => {
    const lines = [dayWords(b), ...series.map((k) => `${s.chart[k]}: ${num(b[k])}`)];
    const w = 170;
    const h = 16 + lines.length * 18;
    const tx = x(i) + 10 + w > W ? x(i) - 10 - w : x(i) + 10;
    return html`<g class="chart-tip"><rect class="chart-tip-box" x="${r1(tx)}" y="${TOP}" width="${w}" height="${h}"/>${lines.map(
      (line, j) => html`<text class="chart-tip-text${j === 0 ? " chart-tip-day" : ""}" x="${r1(tx + 10)}" y="${TOP + 22 + j * 18}">${line}</text>`,
    )}</g>`;
  };
  const dayLabel = (b) => `${dayWords(b)}: ${series.map((k) => `${num(b[k])} ${s.chart[`${k}Word`]}`).join(", ")}`;
  const svg = html`<svg class="chart-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="group" aria-labelledby="${id}-title ${id}-desc" xmlns="http://www.w3.org/2000/svg">
<title id="${id}-title">${title}</title>
<desc id="${id}-desc">${desc}</desc>
${ticks.map((v) => html`<line class="chart-grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="chart-axis" x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${num(Math.round(v))}</text>`)}
<polygon class="chart-area" points="${area}"/>
${series.map((k) => html`<polyline class="chart-line chart-${k.replace("_", "-")}" points="${points(k)}"/>`)}
${labelAt.map((i) => html`<text class="chart-axis" x="${x(i)}" y="${H - 8}" text-anchor="${i === 0 ? "start" : i === list.length - 1 ? "end" : "middle"}">${shortDay(list[i].from)}</text>`)}
<g class="chart-days" data-chart-days>${list.map(
    (b, i) => html`<g class="chart-day" tabindex="0" role="img" aria-label="${dayLabel(b)}"><rect class="chart-hit" x="${r1(L + i * slot)}" y="${TOP}" width="${r1(slot)}" height="${plotH}"/><line class="chart-cursor" x1="${x(i)}" x2="${x(i)}" y1="${TOP}" y2="${base}"/>${series.map(
      (k) => html`<circle class="chart-dot chart-${k.replace("_", "-")}" cx="${x(i)}" cy="${y(b[k])}" r="4"/>`,
    )}${tip(b, i)}</g>`,
  )}</g>
</svg>`;
  const legend = html`<ul class="legend">${series.map((k) => html`<li><span class="swatch chart-${k.replace("_", "-")}" aria-hidden="true"></span>${s.chart[k]} <strong>${num(totals[k])}</strong></li>`)}</ul>`;
  const table = dataTable({
    id: `${id}-cap`,
    caption: title,
    cols: [size === 1 ? s.chart.day : s.chart.week, ...series.map((k) => s.chart[k])],
    rows: [...list].reverse().map((b) => [cell(longDay(b.from), "nowrap", true), ...series.map((k) => cell(num(b[k])))]),
  });
  return html`<section class="card chart-card" aria-labelledby="${id}-h">
<h2 id="${id}-h">${titled(title)}</h2>
<p class="hint">${s.chart.note}</p>
<figure class="chart">
<div class="chart-box">${svg}</div>
<figcaption>${legend}</figcaption>
</figure>
<details class="chart-data"><summary>${s.chart.table}</summary>${table}</details>
</section>`;
}

// A bar of `part` out of `whole`, drawn and said: the count and the share are always written beside it.
const bar = (part, whole) => {
  const w = whole > 0 ? Math.max(part > 0 ? 1 : 0, Math.round((part / whole) * 1000) / 10) : 0;
  return html`<svg class="bar" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true" focusable="false"><rect class="bar-track" x="0" y="0" width="100" height="10"/><rect class="bar-fill" x="0" y="0" width="${w}" height="10"/></svg>`;
};

// What people did with the automated messages: got one, saw it (at least), opened a link, wrote back.
function funnel(f, { countsClicks }) {
  const s = t.stats.funnel;
  const x = f.funnel;
  const row = (label, n, whole, note) => html`<li class="funnel-row">
<span class="funnel-label">${label}</span>
<span class="funnel-value"><strong>${num(n)}</strong> <span class="muted">${whole > 0 ? pct(n / whole) : "—"}</span></span>
${bar(n, whole)}
${note ? html`<span class="hint funnel-note">${note}</span>` : ""}
</li>`;
  return html`<section class="card funnel" aria-labelledby="h-funnel">
<h2 id="h-funnel">${titled(s.title)}</h2>
${
  x.reached
    ? html`<ol class="funnel-rows">
${row(s.reached, x.reached, x.reached, s.reachedNote)}
${row(s.seen, x.seen, x.reached, s.seenNote)}
${row(s.clicked, x.clicked, x.linked, x.linked ? fill(s.clickedNote, { n: num(x.linked) }) : countsClicks ? s.clickedNone : s.clickedOff)}
${row(s.replied, x.replied, x.reached, s.repliedNote)}
</ol>`
    : html`<p class="empty">${s.none}</p>`
}
</section>`;
}

// What set the automations off, as bars: only "comment with a keyword" today.
function triggerCard(triggers) {
  const s = t.stats.triggers;
  const list = Object.entries(triggers).filter(([, n]) => n > 0);
  if (!list.length) return "";
  const total = list.reduce((a, [, n]) => a + n, 0);
  return html`<section class="card" aria-labelledby="h-triggers">
<h2 id="h-triggers">${titled(s.title)}</h2>
<ol class="funnel-rows">${list.map(
    ([k, n]) => html`<li class="funnel-row"><span class="funnel-label">${Object.hasOwn(s.names, k) ? s.names[k] : k}</span><span class="funnel-value"><strong>${num(n)}</strong> <span class="muted">${pct(n / total)}</span></span>${bar(n, total)}</li>`,
  )}</ol>
</section>`;
}

// Over the hourly limit: how many people were asked in a public reply to write, and how many then did.
function askedCard(f) {
  const s = t.stats.asked;
  const a = f.asked;
  return html`<section class="card" aria-labelledby="h-asked">
<h2 id="h-asked">${titled(s.title)}</h2>
<dl class="stats">
<div class="stat"><dt>${s.asked}</dt><dd><span class="num">${num(a.asked)}</span><span class="hint">${s.askedHint}</span></dd></div>
<div class="stat"><dt>${s.wrote}</dt><dd><span class="num">${num(a.wrote)}</span><span class="hint">${a.asked ? html`${fill(s.share, { pct: pct(a.wrote / a.asked) })}. ` : ""}${s.wroteHint}</span></dd></div>
</dl>
</section>`;
}

// The days a period covers, said in words.
const rangeLine = (f) => fill(t.stats.range, { from: longDay(f.range.current.from), to: longDay(f.range.current.to) });
const plural = (n, one, many) => fill(Number(n) === 1 ? one : many, { n: num(n) });

// The first steps, until they are all done (then one line and a button to hide it). An ordered list: each step says
// in words whether it is done, and the first one still to do carries the main button.
function guideCard(g, csrf) {
  const w = t.guide;
  const total = g.steps.length;
  const done = g.steps.filter((s) => s.done).length;
  const next = g.steps.find((s) => !s.done)?.key ?? null;
  return html`<section id="guide" class="card guide" aria-labelledby="h-guide">
<h2 id="h-guide">${titled(w.title)}</h2>
${
  g.done
    ? html`<p>${w.allDone}</p>${foot(html`<form method="post" action="${BASE}/guide/hide">${csrfField(csrf)}<button type="submit" class="btn">${w.hide}</button></form>`)}`
    : html`<p>${w.intro}</p>
<p class="guide-count"><progress max="${total}" value="${done}" aria-labelledby="guide-count"></progress> <span id="guide-count">${fill(w.count, { done: num(done), total: num(total) })}</span></p>
<ol class="checklist" role="list">${g.steps.map(
        (s) => html`<li class="check-step${s.done ? " check-done" : ""}">
<span class="check-mark" aria-hidden="true">${s.done ? icon("check", 18) : ""}</span>
<div class="check-body">
<p class="check-title"><strong>${w.steps[s.key].title}</strong> ${s.done ? badge("on", w.done) : badge("off", w.todo)}</p>
${s.done ? "" : html`<p class="hint">${w.steps[s.key].hint}</p><p><a class="btn${s.key === next ? " btn-primary" : ""}" href="${BASE}${s.href}">${btnContent(w.go, null, w.steps[s.key].title)}</a></p>`}
</div>
</li>`,
      )}</ol>`
}
</section>`;
}

export function homePage({ csrf, dryRun, me = null, twoStep = true, figures: f, top = [], triggers = {}, overview, countsClicks = false, overLimit = false, health, accounts, recent, alerts = [], guide = null, flash = null }) {
  const s = t.stats;
  const admin = me?.role === "admin";
  // An editor does not see the accounts: their tokens and the way to connect them are an administrator's.
  const accountTiles = () => html`<h3 id="h-accounts">${t.home.accounts}</h3>
${
  accounts.length
    ? html`<ul class="tiles">${accounts.map(
        (a) => html`<li class="tile"><strong>${accountName(a)}</strong><span>${t.accounts.token}: ${tokenBadge(a.tokenState)}</span><span class="muted">${t.accounts.lastHour}: ${fill(t.accounts.lastHourOf, { sent: a.sentLastHour, budget: a.budget })}</span>${
          a.heldUntil ? html`<span class="muted">${raw(fill(esc(t.accounts.held), { when: when(a.heldUntil) }))}</span>` : ""
        }</li>`,
      )}</ul>`
    : html`<p class="empty">${t.home.noAccounts} <a href="${BASE}/accounts#connect">${t.home.connect}</a></p>`
}`;
  const ruleLink = (r) => (r.current ? html`<a href="${BASE}/automations/${r.current.id}">${r.current.name}</a>${r.current.archived ? html` ${badge("archived", t.rules.archivedBadge)}` : ""}` : html`${r.rule} <span class="muted">${s.top.gone}</span>`);
  const topTable = top.length
    ? dataTable({
        id: "cap-top",
        caption: s.top.caption,
        cols: [s.top.name, s.top.reached, s.top.sent, s.top.seen, s.top.clicked, s.top.clickRate],
        rows: top.map((r) => [
          cell(ruleLink(r), "", true),
          cell(num(r.reached)),
          cell(html`${num(r.metrics.sent ?? 0)}${r.metrics.dry_run ? html` <span class="muted nowrap">${fill(s.top.dry, { n: num(r.metrics.dry_run) })}</span>` : ""}`),
          cell(rate(r.seenRate)),
          cell(num(r.clicked)),
          cell(rate(r.clickRate)),
        ]),
      })
    : html`<p class="empty">${s.top.none}</p>`;
  const h = health;
  const o = overview;
  // Nothing to count yet, with steps still to do: the list takes the place of the figures.
  const quiet = Boolean(guide && !guide.done && guide.empty);
  return page({
    title: t.home.title,
    nav: "home",
    csrf,
    dryRun,
    me,
    flash,
    actions: quiet ? "" : periodNav(f.period, (p) => `${BASE}${p === "30" ? "" : `?period=${p}`}`),
    body: html`${twoStep ? "" : html`<p class="notice notice-warn">${t.security.twoOffNote} <a href="${BASE}/account#two-step">${t.security.twoOffLink}</a></p>`}
${guide ? guideCard(guide, csrf) : ""}
${quiet ? "" : html`<p class="overview"><a href="${BASE}/contacts">${plural(o.contacts, s.overview.contactsOne, s.overview.contacts)}</a><span aria-hidden="true"> · </span><a href="${BASE}/automations">${plural(o.active, s.overview.activeOne, s.overview.active)}</a><span aria-hidden="true"> · </span><a href="${BASE}/inbox?filter=window">${plural(o.replyable, s.overview.replyableOne, s.overview.replyable)}</a></p>
<section aria-labelledby="h-figures" class="figures">
<h2 id="h-figures" class="sr-only">${s.title}</h2>
<p class="muted">${rangeLine(f)}</p>
${figureTiles(f, { countsClicks })}
</section>
${chart(f, "chart-home")}
<div class="dash-pair">
${funnel(f, { countsClicks })}
${triggerCard(triggers)}
</div>
${overLimit || f.asked?.asked ? askedCard(f) : ""}
<section aria-labelledby="h-top">
<h2 id="h-top">${s.top.title}</h2>
<p class="hint">${s.top.note}</p>
${topTable}
<p><a href="${BASE}/automations">${s.top.all}</a></p>
</section>
`}
<section aria-labelledby="h-health" class="card">
<h2 id="h-health">${titled(s.health.title)}</h2>
<dl class="facts">
<div><dt>${s.health.queued}</dt><dd>${num(h.queued)}</dd></div>
<div><dt>${s.health.lastWebhook}</dt><dd>${h.lastWebhook ? when(h.lastWebhook) : t.home.noWebhook}</dd></div>
<div><dt>${s.health.pending}</dt><dd>${num(h.pendingNotifications)}</dd></div>
</dl>
${alertList(alerts)}
${admin ? accountTiles() : ""}
</section>
${quiet ? "" : html`<section aria-labelledby="h-recent">
<h2 id="h-recent">${t.home.recent}</h2>
${logTable(recent, accounts, "cap-recent")}
<p><a href="${BASE}/log">${t.home.seeAll}</a></p>
</section>`}`,
  });
}

// An automation's own figures, above its form: the same tiles, chart and steps, and the clicks per link.
function ruleFigures(rule, f, links) {
  const s = t.stats;
  const clicks = Boolean(rule.track_clicks || f.tiles.clickers.value);
  return html`<section aria-labelledby="h-rule-figures" class="figures">
<h2 id="h-rule-figures">${titled(s.ruleTitle)}</h2>
<p class="muted">${rangeLine(f)}</p>
${figureTiles(f, { rule: true, countsClicks: Boolean(rule.track_clicks) })}
</section>
${chart(f, "chart-rule")}
${funnel(f, { countsClicks: Boolean(rule.track_clicks) })}
${
  clicks
    ? html`<section class="card" aria-labelledby="h-links">
<h2 id="h-links">${titled(s.links.title)}</h2>
${
  links.length
    ? dataTable({ id: "cap-links", caption: s.links.caption, cols: [s.links.url, s.links.clicks, s.links.clickers], rows: links.map((l) => [cell(l.url, "mono", true), cell(num(l.clicks)), cell(num(l.clickers))]) })
    : html`<p class="empty">${s.links.none}</p>`
}
</section>`
    : ""
}`;
}

// Which events an account sends here: comments and messages, comments only, or none yet, with Meta's reason.
const subscription = (a) => {
  const w = t.accounts.subscribed;
  const s = subscriptionOf(a.subscribedFields);
  const state = s.messages && s.extras ? badge("on", w.all) : s.messages ? badge("on", w.noExtras) : a.subscribedFields ? badge("dry_run", w.comments) : a.subscribeError ? badge("failed", w.none) : badge("off", w.unknown);
  // Comments on live videos and mentions: said only when one of them is missing.
  const lacking = a.subscribedFields ? [s.live ? null : "live_comments", s.mentions ? null : "mentions"].filter(Boolean) : [];
  return html`${state}${lacking.length ? html`<div class="muted">${fill(w.without, { fields: lacking.join(", ") })}</div>` : ""}${a.subscribeError ? html`<div class="err">${a.subscribeError}</div>` : ""}`;
};

// The sync of messages typed in the Instagram app, for one account: when it last worked, why it failed, and the button
// that runs it now.
const syncCell = (a, csrf) => {
  const s = a.sync;
  const w = t.accounts.sync;
  if (!s || a.id === PENDING_ID) return "";
  const title = html`<div class="sync-title"><strong>${w.title}</strong></div>`;
  if (!s.can) return html`<div id="sync-${a.id}">${title}<div class="muted">${w.unavailable}</div></div>`;
  const state = s.at ? html`<div>${raw(fill(esc(w.last), { when: when(s.at) }))}</div>` : html`<div class="muted">${w.never}</div>`;
  const failure = s.error ? html`<div class="err">${raw(fill(esc(w.failedAt), { when: when(s.failedAt) }))} ${w.causes[s.error] ?? ""}</div>` : "";
  const held = s.heldUntil ? html`<div class="muted">${raw(fill(esc(w.held), { when: when(s.heldUntil) }))}</div>` : "";
  const off = s.on ? "" : html`<div class="muted">${w.off}</div>`;
  return html`<div id="sync-${a.id}">${title}${state}${failure}${held}${off}</div><form method="post" action="${BASE}/accounts/${encodeURIComponent(a.id)}/sync" class="inline-form">${csrfField(csrf)}<button type="submit" class="btn">${btnContent(w.now, null, accountName(a))}</button></form>`;
};

export function accountsPage({ csrf, dryRun, me = null, accounts, links, callbackUrl, flash = null, error = null, pasted = "", professional = false }) {
  const ready = links.filter((l) => l.url);
  const rows = accounts.map((a) => [
    cell(html`${accountName(a)}${a.appName ? html`<div class="muted">${t.accounts.app}: ${a.appName}</div>` : ""}`, "nowrap", true),
    cell(a.id === PENDING_ID ? html`<span class="muted">${t.accounts.pendingId}</span>` : a.id, "mono"),
    cell(html`${tokenBadge(a.tokenState)}${a.tokenExpiresAt ? html`<div class="muted">${raw(fill(esc(t.accounts.expires), { when: when(a.tokenExpiresAt) }))}</div>` : ""}${a.heldUntil ? html`<div class="muted">${raw(fill(esc(t.accounts.held), { when: when(a.heldUntil) }))}</div>` : ""}`),
    cell(html`${subscription(a)}${a.subscribedFields ? html`<details class="fields-more"><summary>${t.accounts.fieldsTitle}</summary><ul class="field-list">${a.subscribedFields.split(",").map((f) => html`<li class="mono">${f}</li>`)}</ul></details>` : ""}${
      a.id !== PENDING_ID && a.tokenState !== "missing" ? html`<form method="post" action="${BASE}/accounts/${encodeURIComponent(a.id)}/subscribe" class="inline-form">${csrfField(csrf)}<button type="submit" class="btn">${btnContent(t.accounts.resubscribe, null, accountName(a))}</button></form>` : ""
    }${syncCell(a, csrf)}`),
    cell(fill(t.accounts.lastHourOf, { sent: a.sentLastHour, budget: a.budget }), "nowrap"),
    cell(a.queued),
    cell(when(a.connected_at), "nowrap"),
    cell(
      html`<div class="row-actions">${askTrigger(asks.removeAccount(a), { label: t.accounts.remove, iconName: "unlink", row: accountName(a) })}</div>
${askDialog(asks.removeAccount(a), csrf)}`,
      ACTIONS,
    ),
  ]);
  return page({
    title: t.accounts.title,
    nav: "accounts",
    csrf,
    dryRun,
    me,
    flash,
    error,
    body: html`${professional ? professionalSteps() : ""}${
      accounts.length
        ? dataTable({
            id: "cap-accounts",
            caption: t.accounts.title,
            cols: [t.accounts.account, t.accounts.id, t.accounts.token, t.accounts.webhook, t.accounts.lastHour, t.accounts.queued, t.accounts.connected, t.accounts.actions],
            rows,
          })
        : html`<p class="empty">${t.accounts.none}</p>`
    }
<section id="connect" aria-labelledby="h-connect" class="card card-measure">
<h2 id="h-connect">${t.accounts.connectTitle}</h2>
${
  !links.length
    ? html`<p>${t.accounts.noApps}</p>${foot(html`<a class="btn btn-primary" href="${BASE}/settings/apps/new">${t.accounts.goSettings}</a>`)}`
    : html`${links.filter((l) => !l.url).map((l) => {
        // The fields by the names the app's form gives them, and a link to that form (PUBLIC_URL is in the environment).
        const names = l.missing.map((k) => ({ "App ID": t.apps.appId, "Login configuration ID": t.apps.loginConfigId })[k] ?? k);
        return html`<p class="hint">${fill(t.accounts.missingFor, { name: l.name, names: names.join(", ") })}${l.missing.some((k) => k !== "PUBLIC_URL") ? html` <a href="${BASE}/settings/apps/${l.id}">${t.accounts.editApp}</a>` : ""}</p>`;
      })}
${
  ready.length
    ? html`<h3>${t.accounts.step1}</h3>
<p>${t.accounts.step1Body}</p>
<p class="actions actions-start">${ready.map((l) => html`<a class="btn btn-primary" href="${l.url}" target="_blank" rel="noopener noreferrer">${links.length > 1 ? fill(t.accounts.openLinkApp, { name: l.name }) : t.accounts.openLink}</a>`)}</p>
<h3>${t.accounts.step2}</h3>
<p>${fill(t.accounts.step2Body, { callback: callbackUrl })}</p>
<form method="post" action="${BASE}/accounts/connect" class="form">
${csrfField(csrf)}
<div class="field">
<label for="callback">${t.accounts.pasteLabel}</label>
<input type="url" id="callback" name="callback" required autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" aria-describedby="callback-hint" value="${pasted}">
<span id="callback-hint" class="hint">${fill(t.accounts.pasteHint, { callback: callbackUrl })}</span>
</div>
${foot(html`<button type="submit" class="btn btn-primary">${t.accounts.pasteSubmit}</button>`)}
</form>`
    : ""
}`
}
</section>`,
  });
}

// On or off, and pressing it switches: a plain form POST, so it works without the page's script. The state is the
// thumb's side, the fill and the word next to it, never colour alone.
const ruleSwitch = (r, csrf) =>
  html`<form method="post" action="${BASE}/automations/${r.id}/toggle" class="switch-form">${csrfField(csrf)}<button type="submit" class="switch" role="switch" aria-checked="${r.enabled ? "true" : "false"}"><span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span><span class="switch-state" aria-hidden="true">${r.enabled ? t.rules.on : t.rules.off}</span><span class="sr-only">${fill(t.rules.switchName, { name: r.name })}</span></button></form>`;

// `figures`: per automation id, { runs, clickRate, counts } over the last 30 days. `sort`: name | runs | clicks.
// `filters`: { q, trigger, account, state, view }; view "archived" is the archive. `counts`: { active, archived }.
export function rulesPage({ csrf, dryRun, me = null, rules, accounts, figures: per30 = new Map(), sort = "name", filters = {}, counts = { active: rules.length, archived: 0 }, anyRules = rules.length > 0, flash = null, error = null, importText = "", page: n = 1, pages = 1, total = rules.length, per = 50 }) {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const admin = me?.role === "admin";
  const archive = filters.view === "archived";
  const who = (r) => (r.account_id == null ? t.rules.allAccounts : byId.has(r.account_id) ? accountName(byId.get(r.account_id)) : fill(t.rules.goneAccount, { id: r.account_id }));
  // The list's address with its filters and sort, for the sort links, the tabs and the pages.
  const listHref = (more = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...filters, sort, ...more })) if (v && !(k === "sort" && v === "name") && !(k === "page" && Number(v) === 1)) q.set(k, v);
    return `${BASE}/automations${q.size ? `?${q}` : ""}`;
  };
  const filtered = ["q", "trigger", "account", "state"].some((k) => filters[k]);
  const opt = (value, label, current) => html`<option value="${value}"${attr("selected", String(current ?? "") === String(value))}>${label}</option>`;
  const words = (r) => (NO_KEYWORDS.includes(r.trigger) ? html`<span class="muted">${t.rules.noKeywordsMention}</span>` : r.trigger === "story_reply" && r.any_reply ? html`<span class="muted">${t.rules.anyReplyShort}</span>` : html`${r.keywords.map((k) => html`<span class="chip">${k}</span>`)}${r.plurals ? html` <span class="muted">${t.rules.pluralsShort}</span>` : ""}`);
  // A row's actions: copy and archive in the main list; restore, and delete for good (administrators), in the archive.
  const actions = (r) =>
    archive
      ? html`<div class="row-actions"><form method="post" action="${BASE}/automations/${r.id}/restore">${csrfField(csrf)}<button type="submit" class="btn btn-icon">${btnContent(t.rules.restore, "restore", r.name)}</button></form>${admin ? askTrigger(asks.deleteRule(r), { label: t.rules.delete, iconName: "trash", row: r.name }) : ""}</div>
${admin ? askDialog(asks.deleteRule(r), csrf) : ""}`
      : html`<div class="row-actions"><a class="btn btn-icon" href="${BASE}/automations/${r.id}/duplicate">${btnContent(t.rules.duplicate, "copy", r.name)}</a><form method="post" action="${BASE}/automations/${r.id}/archive">${csrfField(csrf)}<button type="submit" class="btn btn-icon">${btnContent(t.rules.archive, "archive", r.name)}</button></form></div>`;
  return page({
    title: t.rules.title,
    nav: "rules",
    csrf,
    dryRun,
    me,
    flash,
    error,
    body: html`<p><a class="btn btn-primary" href="${BASE}/automations/new">${t.rules.new}</a></p>
${
  anyRules
    ? html`<nav class="tabs" aria-label="${t.rules.views}"><ul>
<li><a href="${listHref({ view: "", page: 1 })}"${archive ? "" : raw(' aria-current="page"')}>${t.rules.viewActive} <span class="tab-count">${num(counts.active)}</span></a></li>
<li><a href="${listHref({ view: "archived", page: 1 })}"${archive ? raw(' aria-current="page"') : ""}>${t.rules.viewArchived} <span class="tab-count">${num(counts.archived)}</span></a></li>
</ul></nav>
${archive ? html`<p class="hint">${admin ? t.rules.archiveNote : t.rules.archiveNoteEditor}</p>` : ""}
<search>
<form method="get" action="${BASE}/automations" class="filters filters-wide" aria-label="${t.rules.filters}">
${sort !== "name" ? html`<input type="hidden" name="sort" value="${sort}">` : ""}${archive ? html`<input type="hidden" name="view" value="archived">` : ""}
<div class="field"><label for="f-q">${t.rules.search}</label>
<input type="search" id="f-q" name="q" value="${filters.q ?? ""}" maxlength="80" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false"></div>
<div class="field"><label for="f-trigger">${t.rules.trigger}</label>
<select id="f-trigger" name="trigger">${opt("", t.log.any, filters.trigger)}${TRIGGERS.map((k) => opt(k, t.rules.triggers[k], filters.trigger))}</select></div>
<div class="field"><label for="f-account">${t.rules.account}</label>
<select id="f-account" name="account">${opt("", t.log.any, filters.account)}${opt("*", t.rules.allAccounts, filters.account)}${accounts.map((a) => opt(a.id, accountName(a), filters.account))}${filters.account && filters.account !== "*" && !byId.has(filters.account) ? opt(filters.account, fill(t.rules.goneAccount, { id: filters.account }), filters.account) : ""}</select></div>
<div class="field"><label for="f-state">${t.rules.state}</label>
<select id="f-state" name="state">${opt("", t.log.any, filters.state)}${opt("on", t.rules.on, filters.state)}${opt("off", t.rules.off, filters.state)}</select></div>
${foot(html`${filtered ? html`<a class="btn" href="${listHref({ q: "", trigger: "", account: "", state: "", page: 1 })}">${t.log.clear}</a>` : ""}<button type="submit" class="btn btn-primary">${t.log.apply}</button>`)}
</form>
</search>
<nav class="tabs sorts" aria-label="${t.rules.sortLabel}"><ul>${["name", "runs", "clicks"].map(
        (k) => html`<li><a href="${listHref({ sort: k, page: 1 })}"${k === sort ? raw(' aria-current="page"') : ""}>${t.rules.sorts[k]}</a></li>`,
      )}</ul></nav>
<p class="hint">${t.rules.figuresNote}</p>
${filtered ? html`<p class="muted" role="status">${fill(Number(total) === 1 ? t.rules.shownOne : t.rules.shown, { n: num(total) })}</p>` : ""}`
    : ""
}
${
  rules.length
    ? dataTable({
        id: "cap-rules",
        caption: archive ? t.rules.viewArchived : t.rules.title,
        cols: [t.rules.name, t.rules.trigger, t.rules.keywords, t.rules.account, t.rules.media, t.rules.dm, t.rules.runs, t.rules.clickRate, archive ? t.rules.archivedOn : t.rules.enabled, t.rules.actions],
        rows: rules.map((r) => [
          cell(html`<a href="${BASE}/automations/${r.id}${archive ? "" : "/flow/edit"}">${r.name}</a>`, "", true),
          cell(html`${t.rules.triggers[r.trigger] ?? r.trigger}${r.first_only ? html`<div class="muted">${t.rules.firstOnlyShort}</div>` : ""}`),
          cell(words(r)),
          cell(who(r), "nowrap"),
          cell(r.trigger !== "comment" ? html`<span class="muted">—</span>` : r.media_mode === "next" ? t.rules.mediaNext : r.media_ids?.length > 1 ? fill(t.rules.postsCount, { n: r.media_ids.length }) : (r.media_ids?.[0] ?? t.rules.allMedia), r.media_ids?.length === 1 ? "mono" : ""),
          cell(html`${r.dm_text || html`<span class="muted">${t.rules.noMessage}</span>`}${r.dm_variants.length > 1 ? html` <span class="badge badge-more">${fill(t.rules.more, { n: r.dm_variants.length - 1 })}</span>` : ""}`, "text"),
          cell(num(per30.get(r.id)?.runs ?? 0)),
          cell(r.track_clicks || per30.get(r.id)?.linked ? rate(per30.get(r.id)?.clickRate ?? null) : html`<span class="muted">${t.rules.noClicks}</span>`, "nowrap"),
          cell(archive ? when(r.archived_at) : ruleSwitch(r, csrf), archive ? "nowrap" : ""),
          cell(actions(r), ACTIONS),
        ]),
      })
    : html`<p class="empty">${filtered ? t.rules.noneFiltered : archive ? t.rules.noneArchived : t.rules.none}</p>`
}
${pager({ label: t.rules.pages, page: n, pages, total, per, href: (k) => listHref({ page: k }) })}
<section aria-labelledby="h-import" class="card card-measure">
<h2 id="h-import">${t.rules.importTitle}</h2>
<p>${t.rules.importBody}</p>
<form method="post" action="${BASE}/automations/import" class="form">
${csrfField(csrf)}
<div class="field">
<label for="import-file">${t.rules.importFile}</label>
<input type="file" id="import-file" accept=".json,application/json" data-fill="import-json">
</div>
<div class="field">
<label for="import-json">${t.rules.importText}</label>
<textarea id="import-json" name="json" rows="6" required spellcheck="false" autocorrect="off" autocapitalize="none" class="mono">${importText}</textarea>
</div>
${foot(html`<button type="submit" class="btn btn-primary">${t.rules.importSubmit}</button>`)}
</form>
</section>`,
  });
}

// What sets an automation off: four choices, each with what it answers. The fields a trigger does not use are hidden
// by CSS while another is picked (data-for); without :has() they all show, and the server ignores the ones that do
// not apply.
function triggerChoice(current, error = null) {
  const r = t.rules;
  return html`<fieldset class="choices trigger-choice"${error ? raw(' aria-describedby="err-trigger"') : ""}>
<legend>${r.trigger}</legend>
${TRIGGERS.map(
  (k) => html`<label class="check check-block"><input type="radio" name="trigger" value="${k}" aria-describedby="trigger-${k}-hint"${attr("checked", current === k)}><span>${r.triggers[k]}<span id="trigger-${k}-hint" class="hint">${r.triggerHints[k]}</span></span></label>`,
)}
${error ? html`<span id="err-trigger" class="field-error">${error}</span>` : ""}
${Object.entries(r.triggerWhy).map(([k, why]) => html`<p class="trigger-why" data-for="${k}">${why}</p>`)}
<span class="sr-only" role="status" data-trigger-say></span>
</fieldset>`;
}

// ---------- the preview beside an automation's form ----------
// "Así lo verá la persona": what the person writes, the public reply under it (a comment, or a mention on another
// account's post, said as such) and the private message
// with its first button, from the same data the simulator uses (the automation's first texts, {username} filled with
// an example name). The page's script builds the same markup from the form as the owner types (buildPreview in
// panel.js; a test compares the two). Without the script it shows what is saved. It is not a live region: nothing is
// read out while typing.
// `input`: { trigger, keyword, anyReply, message, reply, button, account }. `w`: t.rules.preview.
export function previewModel(input, w) {
  const trigger = TRIGGERS.includes(input.trigger) ? input.trigger : "comment";
  const name = w.sample;
  const account = input.account || w.yourAccount;
  const keyword = String(input.keyword ?? "").trim();
  const said =
    trigger === "story_mention"
      ? w.storyMention
      : trigger === "mention"
        ? fill(w.mentionText, { account })
        : keyword || (trigger === "story_reply" && input.anyReply ? w.anyText : w.noKeyword);
  // A mention's public reply is for when no private one is allowed (another account's post): each says where it goes.
  const reply = (trigger === "comment" || trigger === "mention") && String(input.reply ?? "").trim() ? fillUsername(String(input.reply).trim(), name) : null;
  const message = String(input.message ?? "").trim() ? fillUsername(String(input.message).trim(), name) : null;
  return {
    where: w.where[trigger],
    who: `@${name}`,
    said,
    replyWhere: reply && trigger === "mention" ? w.mentionReplyWhere : null,
    replyWho: reply ? account : null,
    reply,
    dmWhere: trigger === "mention" ? w.mentionDmWhere : w.dmWhere,
    message: message ?? (input.later ? w.messageLater : w.noMessage),
    empty: !message,
    button: message && input.button ? String(input.button) : null,
  };
}
export const previewBody = (m) =>
  html`<p class="preview-where">${m.where}</p><div class="preview-in"><p class="preview-who">${m.who}</p><p class="bubble preview-bubble">${m.said}</p></div>${m.replyWhere ? html`<p class="preview-where">${m.replyWhere}</p>` : ""}${m.reply ? html`<div class="preview-reply"><p class="preview-who">${m.replyWho}</p><p class="bubble preview-bubble">${m.reply}</p></div>` : ""}<p class="preview-where">${m.dmWhere}</p><div class="preview-out"><p class="bubble preview-bubble${m.empty ? " bubble-note" : ""}">${m.message}</p>${m.button ? html`<p class="preview-button">${m.button}</p>` : ""}</div>`;
function previewCard(rule, accounts, { steps = null, later = false } = {}) {
  const w = t.rules.preview;
  const a = rule.account_id ? accounts.find((x) => x.id === rule.account_id) : accounts.length === 1 ? accounts[0] : null;
  const locked = Boolean(steps?.locked);
  const input = {
    trigger: rule.trigger ?? "comment",
    keyword: rule.keywords?.[0] ?? "",
    anyReply: Boolean(rule.any_reply),
    message: locked ? (steps.first?.text ?? "") : (rule.dm_variants?.[0]?.text ?? ""),
    reply: rule.public_variants?.[0]?.text ?? "",
    button: steps?.first?.button ?? null,
    account: a ? accountName(a) : "",
    later,
  };
  // What the script needs to build it again: the words, and what the form does not hold (a message kept in the steps,
  // the first button, the one account there is).
  const data = { words: w, locked, message: locked ? input.message : null, button: input.button, account: accounts.length === 1 ? accountName(accounts[0]) : "", later };
  return html`<aside class="card preview" aria-labelledby="h-preview" data-preview="${JSON.stringify(data)}">
<h2 id="h-preview">${w.title}</h2>
<p class="hint">${fill(w.note, { name: `@${w.sample}` })}</p>
<div class="preview-body" data-preview-body>${previewBody(previewModel(input, w))}</div>
</aside>`;
}

// The automation's steps, from its page: how many, and the way to see and edit them.
const stepsCard = (rule, steps) =>
  html`<section id="steps" class="card card-measure" aria-labelledby="h-steps">
<h2 id="h-steps">${titled(t.flows.stepsTitle)}</h2>
<p>${fill(t.flows.stepsIntro, { n: steps.count })}</p>
${steps.draft ? html`<p class="notice notice-warn">${t.flows.draftNote}</p>` : ""}
${foot(html`<a class="btn" href="${BASE}/automations/${rule.id}/flow/form">${t.flows.editForm}</a><a class="btn" href="${BASE}/automations/${rule.id}/flow/edit">${btnContent(t.flows.edit, "edit")}</a><a class="btn btn-primary" href="${BASE}/automations/${rule.id}/flow">${t.flows.stepsOpen}</a>`)}
</section>`;

// Testing an automation on the real account: the code to send, where and until when, and the button for a new one. It
// sends for real even in dry run, and the button says so.
function testPanel(rule, test, csrf) {
  const s = t.rules.test;
  const where = test.accounts.length ? test.accounts.map((a) => accountName(a)).join(", ") : null;
  return html`<section id="test" class="card card-measure" aria-labelledby="h-test">
<h2 id="h-test">${titled(s.title)}</h2>
<p>${s.intro}</p>
<p class="notice notice-warn">${s.real}</p>
${
  test.code
    ? html`<div class="test-code"><p class="test-code-label">${s.code}</p><p class="test-code-value mono">${test.code.code}</p></div>
<p>${raw(fill(esc(where ? s.sendTo : s.sendToAny), { account: esc(where ?? ""), when: when(test.code.expires_at) }))}</p>
<p class="hint">${s.after}</p>`
    : html`<p class="hint">${where ? s.none : s.noAccounts}</p>`
}
${foot(
  html`<form method="post" action="${BASE}/automations/${rule.id}/test">${csrfField(csrf)}<button type="submit" class="btn btn-primary">${test.code ? s.again : s.ask}</button></form>`,
  test.code ? s.replaces : "",
)}
</section>`;
}

// Which posts a comment automation answers on: every post, some picked from the accounts' latest posts (caption, type
// and date; no pictures, which live on Instagram's servers), or the next one published. Ids can also be typed: the
// way when Instagram did not send the list, and for older posts. `posts`: [{ account, list }], list null when it did
// not come.
function postChoice(rule, posts, error = null) {
  const r = t.rules;
  const mode = rule.media_mode ?? (rule.media_ids?.length ? "these" : "all");
  const saved = new Set(rule.media_ids ?? []);
  const listed = new Set(posts.flatMap((p) => p.list?.map((m) => m.id) ?? []));
  const unlisted = [...saved].filter((id) => !listed.has(id));
  const radio = (value, hint) => html`<label class="check check-block"><input type="radio" name="media_mode" value="${value}" aria-describedby="media-${value}-hint"${attr("checked", mode === value)}><span>${r.mediaModes[value]}<span id="media-${value}-hint" class="hint">${hint}</span></span></label>`;
  const item = (m) => {
    const name = m.caption || r.postNoCaption;
    return html`<li class="post-item">
<label class="check check-block"><input type="checkbox" name="media_ids" value="${m.id}"${attr("checked", saved.has(m.id))}><span><span class="post-caption">${name}</span><span class="hint">${r.postTypes[m.type] ?? m.type}${m.timestamp ? html` · ${when(m.timestamp)}` : ""}</span></span></label>
${m.permalink ? html`<a class="post-link" href="${m.permalink}" target="_blank" rel="noopener noreferrer external">${r.postOpen}<span class="sr-only">: ${name} ${r.newTab}</span></a>` : ""}
</li>`;
  };
  const list = (p) => html`<div class="post-group">
<p class="post-account">${accountName(p.account)}</p>
${p.list === null ? html`<p class="hint">${r.postsUnavailable}</p>` : p.list.length ? html`<ul class="post-items">${p.list.map(item)}</ul>` : html`<p class="hint">${r.postsNone}</p>`}
</div>`;
  const waitingSince = mode === "next" && rule.next_since ? html`<p class="hint">${raw(fill(esc(r.waitingSince), { when: when(rule.next_since) }))}</p>` : "";
  return html`<fieldset class="choices post-choice" data-for="comment"${error ? raw(' aria-describedby="err-posts"') : ""}>
<legend>${r.media}</legend>
${radio("all", r.mediaHints.all)}
${radio("these", r.mediaHints.these)}
${radio("next", r.mediaHints.next)}
${waitingSince}
<div class="posts" data-posts>
${posts.map(list)}
${unlisted.length ? html`<div class="post-group"><p class="post-account">${r.postsSaved}</p><ul class="post-items">${unlisted.map((id) => html`<li class="post-item"><label class="check"><input type="checkbox" name="media_ids" value="${id}" checked><span class="mono">${fill(r.postById, { id })}</span></label></li>`)}</ul></div>` : ""}
<div class="field">
<label for="media_other">${r.postOther}</label>
<textarea id="media_other" name="media_other" rows="2" inputmode="numeric" autocomplete="off" spellcheck="false" class="mono" aria-describedby="media-other-hint"></textarea>
<span id="media-other-hint" class="hint">${r.postOtherHint}</span>
</div>
</div>
${error ? html`<span id="err-posts" class="field-error">${error}</span>` : ""}
</fieldset>`;
}

// Over the hourly limit (comments only): whether to ask in a public reply for a private message, and with which texts.
// `overLimit`: the installation's threshold and budget, said in the hint.
function overLimitChoice(rule, errors, { minutes = 30, budget = 20 } = {}) {
  const o = t.rules.overLimit;
  return html`<fieldset class="choices over-limit" data-for="comment">
<legend>${o.legend}</legend>
<label class="check"><input type="checkbox" id="over_limit" name="over_limit" value="1" aria-describedby="over-limit-hint"${attr("checked", rule.over_limit)}><span>${o.toggle}</span></label>
<p id="over-limit-hint" class="hint">${fill(o.toggleHint, { minutes, budget })}</p>
${variantGroup({ key: "over", name: "over_limit_reply", legend: o.texts, hint: fill(o.textsHint, { default: o.defaultText, keyword: "{keyword}", username: "{username}" }), item: o.item, add: o.add, list: rule.over_limit_variants ?? [], required: false, maxlength: 1000, rows: 2, errors: [errors.overWeight, errors.overText] })}
</fieldset>`;
}

// A group of the automation's form: a disclosure, open when it holds an error or what most edits touch. `only`: the
// triggers it is for (data-for), hidden while another is picked.
const section = (key, open, body, only = null) =>
  html`<details class="form-section"${only ? raw(` data-for="${only}"`) : ""}${attr("open", Boolean(open))}>
<summary>${t.rules.sections[key]}</summary>
<div class="form-section-body">
${body}
</div>
</details>`;
// The account and the keywords: in the whole form and in a new automation's first step.
function accountField(rule, accounts, invalid = "", error = "") {
  const known = new Set(accounts.map((a) => a.id));
  return html`<div class="field">
<label for="account_id">${t.rules.account}</label>
<select id="account_id" name="account_id"${invalid}>
<option value=""${attr("selected", !rule.account_id)}>${t.rules.allAccounts}</option>
${accounts.map((a) => html`<option value="${a.id}"${attr("selected", rule.account_id === a.id)}>${accountName(a)}</option>`)}
${rule.account_id && !known.has(rule.account_id) ? html`<option value="${rule.account_id}" selected>${fill(t.rules.goneAccount, { id: rule.account_id })}</option>` : ""}
</select>${error}
</div>`;
}
const keywordsField = (rule, invalid = "", error = "") =>
  html`<div class="field" data-for="comment live_comment dm story_reply">
<label for="keywords">${t.rules.keywords}</label>
<textarea id="keywords" name="keywords" rows="3"${invalid}>${rule.keywords.join("\n")}</textarea>
<span id="keywords-hint" class="hint">${t.rules.keywordsHint} ${t.rules.keywordsWhen}</span>${error}
</div>
<div class="field" data-for="comment live_comment dm story_reply">
<label class="check"><input type="checkbox" id="plurals" name="plurals" value="1" aria-describedby="plurals-hint"${attr("checked", rule.plurals)}><span>${t.rules.plurals}</span></label>
<span id="plurals-hint" class="hint">${t.rules.pluralsHint}</span>
</div>`;

export function ruleFormPage({ csrf, dryRun, me = null, rule, accounts, errors = {}, isNew, figures: f = null, links = [], publicUrl = "", linkDays = 90, test = null, flash = null, posts = [], copyOf = null, steps = null, copyId = null, overLimit = {} }) {
  const e = (key) => (errors[key] ? html`<span id="err-${key}" class="field-error">${errors[key]}</span>` : "");
  const bad = (key, hint) => {
    const ids = [hint, errors[key] ? `err-${key}` : ""].filter(Boolean).join(" ");
    return raw(`${ids ? ` aria-describedby="${ids}"` : ""}${errors[key] ? ' aria-invalid="true"' : ""}`);
  };
  return page({
    title: isNew ? t.rules.new : t.rules.edit,
    nav: "rules",
    csrf,
    dryRun,
    me,
    actions: !isNew && f ? periodNav(f.period, (p) => `${BASE}/automations/${rule.id}${p === "30" ? "" : `?period=${p}`}`) : "",
    flash,
    error: Object.keys(errors).length ? Object.values(errors)[0] : null,
    body: html`${copyOf ? html`<p class="notice notice-ok">${fill(t.rules.copyNote, { name: copyOf })}</p>` : ""}${
      !isNew && rule.archived_at
        ? html`<div class="notice notice-warn archived-note"><p>${raw(fill(esc(t.rules.archivedNote), { when: when(rule.archived_at) }))}</p><form method="post" action="${BASE}/automations/${rule.id}/restore">${csrfField(csrf)}<button type="submit" class="btn">${btnContent(t.rules.restore, "restore")}</button></form></div>`
        : ""
    }
${!isNew && f ? ruleFigures(rule, f, links) : ""}
${!isNew ? html`<p class="flow-nav"><a class="btn" href="${BASE}/automations/${rule.id}/flow/edit">${btnContent(t.flows.editSteps, "edit")}</a></p>` : ""}
<div class="with-preview">
<form method="post" action="${isNew ? `${BASE}/automations` : `${BASE}/automations/${rule.id}`}" class="card card-measure form rule-form" id="settings" aria-label="${isNew ? t.rules.new : t.rules.edit}">
${csrfField(csrf)}${copyId ? html`<input type="hidden" name="copy_of" value="${copyId}">` : ""}
${section("basics", true, html`<div class="field">
<label for="name">${t.rules.name} <span aria-hidden="true">*</span></label>
<input type="text" id="name" name="name" required maxlength="80" autocomplete="off" value="${rule.name}"${bad("name", "name-hint")}>
<span id="name-hint" class="hint">${t.rules.nameHint}</span>${e("name")}
</div>
${triggerChoice(rule.trigger ?? "comment", errors.trigger)}
<div class="field" data-for="dm">
<label class="check"><input type="checkbox" id="first_only" name="first_only" value="1" aria-describedby="first-only-hint"${attr("checked", rule.first_only)}><span>${t.rules.firstOnly}</span></label>
<span id="first-only-hint" class="hint">${t.rules.firstOnlyHint}</span>
</div>
<div class="field" data-for="story_reply">
<label class="check"><input type="checkbox" id="any_reply" name="any_reply" value="1" aria-describedby="any-reply-hint"${attr("checked", rule.any_reply)}><span>${t.rules.anyReply}</span></label>
<span id="any-reply-hint" class="hint">${t.rules.anyReplyHint}</span>
</div>
${accountField(rule, accounts, bad("account", ""), e("account"))}
${keywordsField(rule, bad("keywords", "keywords-hint"), e("keywords"))}`)}
${section("posts", errors.posts, postChoice(rule, posts, errors.posts), "comment")}
${section("message", true, steps?.locked ? html`<div class="field"><p class="label-like">${t.rules.dm}</p><p class="notice notice-warn">${t.flows.messageLocked}${!isNew ? html` <a href="${BASE}/automations/${rule.id}/flow/edit">${t.flows.editSteps}</a>` : ""}</p></div>` : variantGroup({ key: "dm", name: "dm_text", legend: t.rules.dm, hint: t.rules.dmHint, item: t.rules.dmItem, add: t.rules.dmAdd, list: rule.dm_variants, required: true, maxlength: 1000, rows: 4, errors: [errors.dm, errors.dmWeight] }))}
${section("public", errors.publicWeight || errors.overWeight || errors.overText || errors.mentionWeight || errors.mentionText, html`${variantGroup({ key: "public", for: "comment", name: "public_reply", legend: t.rules.publicReplies, hint: t.rules.publicRepliesHint, item: t.rules.publicItem, add: t.rules.publicAdd, list: rule.public_variants, required: false, maxlength: 1000, rows: 2, errors: [errors.publicWeight] })}
${variantGroup({ key: "mention", for: "mention", name: "mention_reply", legend: t.rules.mentionReplies, hint: t.rules.mentionRepliesHint, item: t.rules.publicItem, add: t.rules.publicAdd, list: rule.public_variants, required: false, maxlength: 1000, rows: 2, errors: [errors.mentionWeight, errors.mentionText] })}
${overLimitChoice(rule, errors, overLimit)}`, "comment mention")}
${section("more", errors.cooldown, html`<fieldset class="choices repeat-choice">
<legend>${t.rules.repeat}</legend>
<label class="check check-block" data-for="comment live_comment mention"><input type="radio" id="repeat-days" name="once_per_post" value="0" aria-describedby="repeat-days-hint"${attr("checked", !rule.once_per_post)}><span>${t.rules.repeatDays}<span id="repeat-days-hint" class="hint">${t.rules.repeatDaysHint}</span></span></label>
<div class="field repeat-days">
<label for="cooldown_days">${t.rules.cooldown}</label>
<input type="number" id="cooldown_days" name="cooldown_days" min="0" max="3650" step="1" value="${rule.cooldown_days}"${bad("cooldown", "cooldown-hint")}>
<span id="cooldown-hint" class="hint">${t.rules.cooldownHint}</span>${e("cooldown")}
</div>
<label class="check check-block" data-for="comment live_comment mention"><input type="radio" id="repeat-post" name="once_per_post" value="1" aria-describedby="repeat-post-hint"${attr("checked", rule.once_per_post)}><span>${t.rules.repeatPost}<span id="repeat-post-hint" class="hint">${t.rules.repeatPostHint}</span></span></label>
</fieldset>
<div class="field">
<label class="check"><input type="checkbox" id="track_clicks" name="track_clicks" value="1" aria-describedby="track-hint${publicUrl ? "" : " track-off"}"${attr("checked", rule.track_clicks)}${attr("disabled", !publicUrl)}><span>${t.rules.track}</span></label>
<span id="track-hint" class="hint">${fill(t.rules.trackHint, { example: `${publicUrl || "https://…"}/l/…`, days: linkDays })}</span>
${publicUrl ? "" : html`<span id="track-off" class="hint">${t.rules.trackNeedsUrl}</span>`}
</div>`)}
<div class="field">
<label class="check"><input type="checkbox" id="enabled" name="enabled" value="1"${attr("checked", rule.enabled)}${bad("enabled", "")}><span>${t.rules.enabled}</span></label>${e("enabled")}
</div>
${foot(html`<a class="btn" href="${BASE}/automations${rule.archived_at ? "?view=archived" : ""}">${t.rules.cancel}</a>
${!isNew ? html`<a class="btn" href="${BASE}/automations/${rule.id}/duplicate">${btnContent(t.rules.duplicate, "copy")}</a>` : ""}
<button type="submit" class="btn btn-primary">${isNew ? t.rules.create : t.rules.save}</button>`)}
</form>
${previewCard(rule, accounts, { steps })}
</div>
${!isNew && steps ? stepsCard(rule, steps) : ""}
${!isNew && test && rule.id && !rule.archived_at ? testPanel(rule, test, csrf) : ""}`,
  });
}

// A new automation, first step: its name, what sets it off and, for the triggers that use them, its words and account.
// "Crear" stores it switched off and opens the canvas with its message selected (the page's script says so in
// `then`); without the script it opens the steps form. The whole form is one link away.
export function ruleStartPage({ csrf, dryRun, me = null, rule, accounts, errors = {} }) {
  const r = t.rules;
  const e = (key) => (errors[key] ? html`<span id="err-${key}" class="field-error">${errors[key]}</span>` : "");
  const bad = (key, hint) => {
    const ids = [hint, errors[key] ? `err-${key}` : ""].filter(Boolean).join(" ");
    return raw(`${ids ? ` aria-describedby="${ids}"` : ""}${errors[key] ? ' aria-invalid="true"' : ""}`);
  };
  return page({
    title: r.new,
    nav: "rules",
    csrf,
    dryRun,
    me,
    error: Object.keys(errors).length ? Object.values(errors)[0] : null,
    body: html`<ol class="progress-steps" aria-label="${r.start.progress}">
<li aria-current="step"><span class="progress-n" aria-hidden="true">1</span>${r.start.stepBasics}</li>
<li><span class="progress-n" aria-hidden="true">2</span>${r.start.stepSteps}</li>
</ol>
<div class="with-preview">
<form method="post" action="${BASE}/automations" class="card card-measure form rule-form rule-start" aria-labelledby="h-rule-start">
<h2 id="h-rule-start">${r.start.title}</h2>
<p class="hint">${r.start.intro}</p>
${csrfField(csrf)}<input type="hidden" name="quick" value="1"><input type="hidden" name="then" value="form" data-then>
<div class="field">
<label for="name">${r.name} <span aria-hidden="true">*</span></label>
<input type="text" id="name" name="name" required maxlength="80" autocomplete="off" value="${rule.name}"${bad("name", "name-hint")}>
<span id="name-hint" class="hint">${r.nameHint}</span>${e("name")}
</div>
${triggerChoice(rule.trigger ?? "comment", errors.trigger)}
<div class="field" data-for="story_reply">
<label class="check"><input type="checkbox" id="any_reply" name="any_reply" value="1" aria-describedby="any-reply-hint"${attr("checked", rule.any_reply)}><span>${r.anyReply}</span></label>
<span id="any-reply-hint" class="hint">${r.anyReplyHint}</span>
</div>
${keywordsField(rule, bad("keywords", "keywords-hint"), e("keywords"))}
${accountField(rule, accounts, bad("account", ""), e("account"))}
${foot(html`<a class="btn" href="${BASE}/automations">${r.cancel}</a><a class="btn" href="${BASE}/automations/new?form=full">${t.flows.editForm}</a><button type="submit" class="btn btn-primary">${r.start.create}</button>`)}
</form>
${previewCard(rule, accounts, { later: true })}
</div>`,
  });
}

export function logPage({ csrf, dryRun, me = null, rows, total, page: n, pages, per = 50, filters, accounts, ruleNames, days = 30 }) {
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
    me,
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
${foot(html`<a class="btn" href="${BASE}/log">${t.log.clear}</a><button type="submit" class="btn btn-primary">${t.log.apply}</button>`)}
</form>
</search>
<p class="muted">${fill(Number(days) === 1 ? t.log.totalOne : t.log.total, { n: num(total), days })}</p>
${logTable(rows, accounts, "cap-log")}
${pager({ label: t.log.pages, page: n, pages, total, per, href: qs })}`,
  });
}

// The messages a rule would draw from, each with its chance when there is more than one.
function draws(list, show = (text) => text) {
  const pct = chances(list);
  return html`<ul class="draws">${list.map((v, i) => html`<li><p class="bubble">${show(v.text)}</p>${list.length > 1 ? html`<span class="hint">${fill(t.rules.chance, { pct: pct[i] })}</span>` : ""}</li>`)}</ul>`;
}

// `preview(text)`: the private message as it would go out, its counted links included.
export function simulatorPage({ csrf, dryRun, me = null, accounts, input = {}, result = null, steps = null, preview = (text) => text, named = (text) => text }) {
  const s = t.simulator;
  const outcome = () => {
    if (!result) return "";
    const rule = result.rule?.name;
    const message = result.decision === "queue" ? fill(s.matched, { rule }) : fill(Object.hasOwn(s.reasons, result.reason) ? s.reasons[result.reason] : result.reason, { rule, days: result.rule?.cooldownDays, cap: result.cap });
    return html`<section aria-labelledby="h-result" class="card result ${result.decision === "queue" ? "result-hit" : ""}">
<h2 id="h-result">${s.result}</h2>
<p role="status">${message}</p>
${
  result.decision === "queue" && result.rule.trigger === "mention" && input.where === "other"
    ? html`<p class="hint">${s.mentionOtherNote}</p>
${result.rule.publicVariants.length ? html`<h3>${result.rule.publicVariants.length > 1 ? s.wouldMentionReplyOne : s.wouldMentionReply}</h3>${draws(result.rule.publicVariants, named)}` : html`<p>${s.mentionNoReply}</p>`}`
    : result.decision === "queue"
    ? html`<h3>${result.rule.dmVariants.length > 1 ? s.wouldSendOne : s.wouldSend}</h3>
${draws(result.rule.dmVariants, preview)}
${result.rule.trackClicks && result.rule.dmVariants.some((v) => preview(v.text) !== v.text) ? html`<p class="hint">${s.countedNote}</p>` : ""}
${result.rule.trigger === "live_comment" ? html`<p class="hint">${s.liveNote}</p>` : result.rule.trigger === "mention" ? html`<p class="hint">${s.mentionNote}</p>` : !byComment(result.rule.trigger) ? html`<p class="hint">${s.messageNote}</p>` : ""}
${steps && steps.steps.length > 2 ? html`<h3>${t.flows.simulatorSteps}</h3>${flowList(steps, { id: "sim-steps", rule: { trigger: result.rule.trigger } })}` : ""}
${result.rule.publicVariants.length && result.rule.trigger === "comment" ? html`<h3>${result.rule.publicVariants.length > 1 ? s.wouldReplyOne : s.wouldReply}</h3>${draws(result.rule.publicVariants, named)}` : ""}`
    : ""
}
</section>`;
  };
  return page({
    title: s.title,
    nav: "simulator",
    csrf,
    dryRun,
    me,
    body: html`<p>${s.intro}</p>
<form method="post" action="${BASE}/simulator" class="card card-measure form rule-form">
${csrfField(csrf)}
<fieldset class="choices">
<legend>${s.trigger}</legend>
${TRIGGERS.map((k) => html`<label class="check"><input type="radio" name="trigger" value="${k}"${attr("checked", (input.trigger ?? "comment") === k)}><span>${s.triggers[k]}</span></label>`)}
</fieldset>
<div class="field" data-for="comment live_comment dm story_reply">
<label for="text">${s.text}</label>
<textarea id="text" name="text" rows="3" maxlength="2200" aria-describedby="sim-text-hint">${input.text ?? ""}</textarea>
<span id="sim-text-hint" class="hint">${s.textHint}</span>
</div>
<div class="field" data-for="dm">
<label class="check"><input type="checkbox" id="sim-first" name="first" value="1"${attr("checked", input.first)}><span>${s.first}</span></label>
</div>
<fieldset class="choices" data-for="mention">
<legend>${s.mentionWhere}</legend>
<label class="check"><input type="radio" name="where" value="own"${attr("checked", input.where !== "other")}><span>${s.mentionOwn}</span></label>
<label class="check"><input type="radio" name="where" value="other"${attr("checked", input.where === "other")}><span>${s.mentionOther}</span></label>
</fieldset>
<div class="field">
<label for="account">${s.account}</label>
<select id="account" name="account">
<option value="">${s.anyAccount}</option>
${accounts.map((a) => html`<option value="${a.id}"${attr("selected", input.account === a.id)}>${accountName(a)}</option>`)}
</select>
</div>
<div class="field" data-for="comment">
<label for="media">${s.media}</label>
<input type="text" id="media" name="media" inputmode="numeric" autocomplete="off" spellcheck="false" maxlength="40" value="${input.media ?? ""}" aria-describedby="sim-media-hint">
<span id="sim-media-hint" class="hint">${s.mediaHint}</span>
</div>
<div class="field">
<label for="user">${s.user}</label>
<input type="text" id="user" name="user" inputmode="numeric" autocomplete="off" spellcheck="false" maxlength="40" value="${input.user ?? ""}" aria-describedby="sim-user-hint">
<span id="sim-user-hint" class="hint">${s.userHint}</span>
</div>
<div class="field">
<label for="sim-username">${s.username}</label>
<input type="text" id="sim-username" name="username" maxlength="31" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" value="${input.username ?? ""}" aria-describedby="sim-username-hint">
<span id="sim-username-hint" class="hint">${fill(s.usernameHint, { username: "{username}", sample: `@${s.sampleUsername}` })}</span>
</div>
${foot(html`<button type="submit" class="btn btn-primary">${s.submit}</button>`)}
</form>
${outcome()}
<section aria-labelledby="h-sim-dm" class="card card-measure">
<h2 id="h-sim-dm">${titled(s.dmTitle)}</h2>
<p>${s.dmIntro}</p>
${
  accounts.length
    ? html`<form method="post" action="${BASE}/simulator/dm" class="form">
${csrfField(csrf)}
<div class="field">
<label for="dm-account">${s.account}</label>
<select id="dm-account" name="account">${accounts.map((a) => html`<option value="${a.id}">${accountName(a)}</option>`)}</select>
</div>
<div class="field">
<label for="dm-username">${s.dmUsername}</label>
<input type="text" id="dm-username" name="username" maxlength="30" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" aria-describedby="dm-username-hint">
<span id="dm-username-hint" class="hint">${s.dmUsernameHint}</span>
</div>
<div class="field">
<label for="dm-text">${s.dmText} <span aria-hidden="true">*</span></label>
<textarea id="dm-text" name="text" rows="3" required maxlength="1000"></textarea>
</div>
${foot(html`<button type="submit" class="btn btn-primary">${s.dmSubmit}</button>`)}
</form>`
    : html`<p class="empty">${t.accounts.none}</p>`
}
</section>`,
  });
}

// ---------- inbox ----------

// Who a contact is: their username, or the end of their id until Instagram tells us the name.
const contactName = (c) => (c.username ? `@${c.username}` : fill(t.inbox.unknown, { id: String(c.user_id).slice(-4) }));
// The same, short enough for a table cell: "No name · …2791" on one line; the full form is what is read out.
const shortContactName = (c) =>
  c.username ? `@${c.username}` : html`<span class="one-line" aria-hidden="true">${fill(t.inbox.unknownShort, { id: String(c.user_id).slice(-4) })}</span><span class="sr-only">${contactName(c)}</span>`;
// What a message says: its text, or what it holds when it is not text. Media is never shown from Meta's servers.
const messageBody = (m) => {
  const what = Object.hasOwn(t.inbox.kinds, m.kind) ? t.inbox.kinds[m.kind] : t.inbox.kinds.other;
  if (m.kind === "text" || m.kind === "postback") return m.text ?? what;
  return m.text ? `${what} · ${m.text}` : what;
};
// Who wrote it, in words: never only the side of the screen or the colour.
const author = (m, c, me) => {
  const x = t.inbox.who;
  if (m.direction === "in") return contactName(c);
  if (m.source === "automation") return fill(x.automation, { rule: m.rule || "—" });
  if (m.source === "instagram") return x.instagram;
  return m.sent_by && m.sent_by !== me?.username ? fill(x.user, { name: m.sent_by }) : x.you;
};
// What came of a message the account sent, as a kind and words. null for nothing to say. The kinds: on (sent),
// sent (seen), queued, dry_run, failed. Each has its own icon next to the words (see STATUS_ICONS).
const replyStatus = (m) => {
  const s = t.inbox.status;
  if (m.status === "failed") return { kind: "failed", label: s.failed };
  if (m.status === "queued") return { kind: "queued", label: s.queued };
  if (m.status === "dry_run") return { kind: "dry_run", label: s.dry_run };
  if (m.seen_at) return { kind: "sent", label: s.seen };
  return m.status === "sent" ? { kind: "on", label: s.sent } : null;
};
// The icons of a message: an automation's, any other of the account's, then one per status. The page's script gets
// copies of them in this order (#msg-icons) and picks them by the same names.
const STATUS_ICONS = { on: "check", sent: "checks", failed: "alert", queued: "history", dry_run: "simulator" };
const MSG_ICONS = ["rules", "send", ...Object.values(STATUS_ICONS)];
// A reaction in words, with its emoji after them: never the emoji alone.
const reactionText = (m, c) => {
  if (!m.reaction) return null;
  const r = t.inbox.reactions;
  const name = Object.hasOwn(r, m.reaction) ? r[m.reaction] : r.other;
  return fill(t.inbox.reacted, { who: contactName(c), name, emoji: m.reaction_emoji ?? "" }).trim();
};
// Who wrote a message, as a kind: the person, an automation, you, another user of the panel, the Instagram app.
const authorKind = (m, me) => {
  if (m.direction === "in") return "person";
  if (m.source === "automation") return "automation";
  if (m.source === "instagram") return "instagram";
  return m.sent_by && m.sent_by !== me?.username ? "user" : "you";
};
// The letters in a person's round badge: the first of the first two parts of their username ("lucia.cafe" -> "LC",
// "nerea" -> "N"), or "?" before Instagram tells it.
export const initials = (c) => {
  if (!c.username) return "?";
  const parts = String(c.username).split(/[._\-]+/).filter(Boolean);
  return (parts.length > 1 ? [...parts[0]][0] + [...parts[1]][0] : [...(parts[0] ?? c.username)][0]).toLocaleUpperCase(t.lang);
};
// One of AVATAR_TINTS colours for a person, the same every time: from their Instagram id, never from the name, so it
// does not change when the name shows up.
const AVATAR_TINTS = 6;
export const tint = (c) => {
  let h = 0;
  for (const ch of String(c.user_id ?? c.id ?? "")) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h % AVATAR_TINTS;
};
const avatar = (c, cls = "") => html`<span class="avatar avatar-t${tint(c)}${cls ? ` ${cls}` : ""}" aria-hidden="true">${initials(c)}</span>`;
// One message as the thread shows it: what the server's markup and the page's script (live updates) are both built
// from. The script gets exactly these fields as JSON and puts each one in as text. `avatar`: the person's initials on
// their messages, null on the account's.
export function messageView(m, c, me) {
  const i = t.inbox;
  const at = new Date(Number(m.at));
  const status = m.direction === "out" ? replyStatus(m) : null;
  return {
    id: m.id,
    side: m.direction === "in" ? "in" : "out",
    by: authorKind(m, me),
    avatar: m.direction === "in" ? initials(c) : null,
    who: author(m, c, me),
    body: messageBody(m),
    note: m.kind !== "text" && m.kind !== "postback",
    deleted: m.kind === "deleted",
    edited: m.edited_at && m.kind !== "deleted" ? i.edited : null,
    reaction: reactionText(m, c),
    time: { iso: at.toISOString(), text: `${timeFmt().format(at)} UTC` },
    status,
    error: m.status === "failed" && m.error ? (Object.hasOwn(i.errors, m.error) ? i.errors[m.error] : m.error) : null,
    // A reply of the panel that failed for good and may be sent again: the words of its button (see retryable).
    retry: retryable(m) ? i.chat.retry : null,
  };
}
// A message's status under its bubble: an icon and the words, never a colour alone.
const statusItem = (s) => html`<span class="msg-status msg-status-${s.kind}">${icon(STATUS_ICONS[s.kind] ?? "check", 16)}<span>${s.label}</span></span>`;
// The markup of one message, from its view. The page's script builds the same, node by node (see panel.js).
// The person's messages sit at the left on a grey bubble, the account's at the right on a yellow one (an
// automation's with "Automatic · its name" above it); who wrote it is always in words, read out even where a run of
// one author shows it once. Under the bubble, small: the time and what came of it.
// `cont`: it follows a message by the same author a few minutes before, in the same run.
export const messageItem = (v, { latest = false, cont = false } = {}) => html`<li class="msg msg-${v.side}${v.by === "automation" ? " msg-auto" : ""}${v.deleted ? " msg-deleted" : ""}${cont ? " msg-cont" : ""}${latest ? " msg-latest" : ""}" id="msg-${v.id}">
${v.avatar ? html`<span class="msg-avatar" aria-hidden="true">${v.avatar}</span>` : ""}<div class="msg-body">
<p class="msg-who">${v.side === "out" ? icon(v.by === "automation" ? "rules" : "send", 16) : ""}<span>${v.who}</span></p>
<p class="bubble${v.note ? " bubble-note" : ""}">${v.body}</p>
${v.reaction ? html`<p class="msg-reaction">${v.reaction}</p>` : ""}
<p class="msg-meta"><time datetime="${v.time.iso}" data-fmt="time">${v.time.text}</time>${v.edited ? html` <span class="msg-edited">${v.edited}</span>` : ""}${v.status ? html` ${statusItem(v.status)}` : ""}${v.error ? html` <span class="err">${v.error}</span>` : ""}${v.retry ? html` <button class="btn msg-retry" type="submit" form="retry-form" name="message" value="${v.id}">${v.retry}</button>` : ""}</p>
</div>
</li>`;
// Messages further apart than this start a new run, with their author's name again.
const RUN_MS = 10 * 60_000;
// The line between two days of a conversation. In UTC here; the page's script redraws it in the reader's time zone.
const dayItem = (iso) => html`<li class="thread-day"><time datetime="${iso.slice(0, 10)}" data-fmt="day">${dayFmt().format(new Date(iso))}</time></li>`;
// Where a conversation opened with something unread starts: a line before the first message not read yet. It can be
// reached from the link above the thread (tabindex -1: focus lands there, the Tab order does not change).
const unreadItem = () => html`<li class="thread-new" id="thread-new" tabindex="-1"><span>${t.inbox.chat.unread}</span></li>`;
// The first of the last `n` messages the person wrote, among these: where the unread ones start. null when none.
const firstUnread = (views, n) => {
  if (!(n > 0)) return null;
  let seen = 0;
  let id = null;
  for (let k = views.length - 1; k >= 0 && seen < n; k--) {
    if (views[k].side !== "in") continue;
    seen++;
    id = views[k].id;
  }
  return id;
};
// A conversation's messages, with the line between days and the runs of one author. `freshId`: the first unread one.
function threadItems(views, latestId, freshId = null) {
  const out = [];
  let prev = null;
  for (const v of views) {
    const day = v.time.iso.slice(0, 10);
    const at = Date.parse(v.time.iso);
    if (v.id === freshId) out.push(unreadItem());
    if (day !== prev?.day) out.push(dayItem(v.time.iso));
    const cont = Boolean(prev) && day === prev.day && v.side === prev.side && v.who === prev.who && at - prev.at < RUN_MS;
    out.push(messageItem(v, { latest: v.id === latestId, cont }));
    prev = { day, at, side: v.side, who: v.who };
  }
  return out;
}
// How long is left, in words: "menos de 1 min", "59 min", "1 h", "23 h 59 min", "1 día", "1 día y 1 h", "7 días".
// Whole minutes, rounded down; a part that is zero is left out; days take the language's plural. The page's script
// has the same function (duration in panel.js, which a test compares with this one) to keep it current.
export const duration = (ms, words, lang) => {
  const put = (s, o) => String(s ?? "").replace(/\{(\w+)\}/g, (m, k) => (k in o ? String(o[k]) : m));
  const minutes = Math.floor(Math.max(0, Number(ms) || 0) / 60_000);
  if (minutes < 1) return String(words.lessThanMinute);
  if (minutes < 60) return put(words.minutes, { m: minutes });
  if (minutes < 24 * 60) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m ? put(words.hours, { h, m }) : put(words.hour, { h });
  }
  const d = Math.floor(minutes / (24 * 60));
  const h = Math.floor((minutes % (24 * 60)) / 60);
  const days = put(words.day[new Intl.PluralRules(lang).select(d)] ?? words.day.other, { n: d });
  return h ? put(words.dayHours, { days, h }) : days;
};
const left = (ms) => duration(ms, t.inbox.duration, t.lang);
// What the composer says about the window: which rule lets the reply go now and for how long, or why it cannot.
// `refused`: when and why Meta refused the 7-day replies, when it did.
function windowNote(c, w, { humanAgent, refused }) {
  const i = t.inbox;
  if (w.kind === "standard") return html`<span data-window-text>${fill(i.windowOpen, { left: left(w.left) })}</span>`;
  if (w.kind === "human_agent") return html`<span data-window-text>${fill(i.windowHuman, { left: left(w.left) })}</span>`;
  if (w.kind === "never") return i.windowNever;
  if (w.age > 7 * 24 * 60 * 60_000) return i.windowClosed7;
  if (refused) return html`${i.windowClosed} ${raw(fill(esc(i.windowRefused), { when: when(refused.at), error: esc(refused.error) }))}`;
  return humanAgent ? i.windowClosed : `${i.windowClosed} ${i.windowOff}`;
}
// "5 min ago", "yesterday": in the page's language. The page's script keeps it current (data-fmt="ago").
const ago = (ms, now) => {
  const s = Math.round((Number(ms) - now) / 1000);
  const rtf = format("rel", (lang) => new Intl.RelativeTimeFormat(lang, { numeric: "auto" }));
  const a = Math.abs(s);
  const [n, unit] = a < 60 ? [0, "minute"] : a < 3600 ? [Math.round(s / 60), "minute"] : a < 86_400 ? [Math.round(s / 3600), "hour"] : [Math.round(s / 86_400), "day"];
  return html`<time datetime="${new Date(Number(ms)).toISOString()}" data-fmt="ago">${rtf.format(n, unit)}</time>`;
};

// One conversation of the list as the list shows it: what the server's markup and the page's script (live updates)
// are both built from, as conversation() and buildConvo() in panel.js. Every field is text. `unread`: the count in
// words, read out; `count`: the same number, shown.
export function convoView(c, m, current = null) {
  const unread = c.unread > 0 && !c.closed;
  const at = c.last_at ? new Date(Number(c.last_at)) : null;
  return {
    id: c.id,
    current: c.id === current,
    name: contactName(c),
    initials: initials(c),
    tint: tint(c),
    unread: unread ? fill(t.inbox.unreadCount, { n: num(c.unread) }) : null,
    count: unread ? String(num(c.unread)) : null,
    closed: c.closed ? t.inbox.closedBadge : null,
    simulated: c.simulated ? t.inbox.simulatedBadge : null,
    you: m && m.direction === "out" ? `${t.inbox.who.youShort} ` : null,
    last: m ? messageBody(m) : "",
    when: at ? { iso: at.toISOString(), text: `${dateFmt().format(at)} UTC` } : null,
    never: at ? null : t.time.never,
  };
}
// The markup of one conversation of the list, from its view. The page's script builds the same, node by node.
// The person's initials in their colour, the name and when on the first line, the last message on the second (both
// cut with "…" on one line, the full text still there), and the unread count in a circle: the number shown, the words
// read out. Unread is also the name in bold: never the colour alone.
export const convoItem = (v) => html`<li data-convo="${v.id}"><a class="convo${v.unread ? " convo-unread" : ""}" href="${BASE}/inbox/${v.id}"${v.current ? raw(' aria-current="page"') : ""}>
<span class="avatar avatar-t${v.tint}" aria-hidden="true">${v.initials}</span>
<span class="convo-top"><strong class="convo-name">${v.name}</strong>${v.closed ? html` <span class="pill pill-off">${v.closed}</span>` : ""}${v.simulated ? html` <span class="pill pill-sim">${v.simulated}</span>` : ""}<span class="convo-when">${v.when ? html`<time datetime="${v.when.iso}" data-fmt="when">${v.when.text}</time>` : v.never}</span></span>
<span class="convo-bottom"><span class="convo-last">${v.you ? html`<span class="convo-who">${v.you}</span>` : ""}${v.last}</span>${v.unread ? html`<span class="convo-count"><span aria-hidden="true">${v.count}</span><span class="sr-only">${v.unread}</span></span>` : ""}</span>
</a></li>`;
// The list of conversations. `current`: the one open beside it.
function conversationList(contacts, last, current = null) {
  if (!contacts.length) return html`<p class="empty">${t.inbox.none}</p>`;
  return html`<ul class="convos">${contacts.map((c) => convoItem(convoView(c, last.get(c.id), current)))}</ul>`;
}

// What a live page listens to: the newest message the server has. The page's script asks for it now and then, and
// when it changes offers to reload. Without the script the page is just a page.
// `changed`: the last reaction, edit or unsend the page knows of; a later one also offers to reload. The words for
// the menu's unread number go with it, for the script that keeps that number up to date.
const liveNotice = (latest, changed = 0) =>
  html`<p class="notice notice-ok live" data-live="${BASE}/inbox/state" data-latest="${latest}" data-changed="${changed}" data-text="${t.inbox.live.text}" data-changed-text="${t.inbox.live.changed}" data-reload="${t.inbox.live.reload}" data-unread-label="${t.inbox.unreadNav}" role="status" hidden></p>`;

// The inbox with no conversation at all: when one shows up, that nothing shows before the first message, and what
// may be keeping messages out (`setup`: no account, an account not subscribed to its messages, nothing ever heard).
function inboxEmpty(setup, admin) {
  const e = t.inbox.empty;
  const problems = [
    setup.accounts ? "" : html`<li>${e.noAccounts}</li>`,
    setup.unsubscribed.map((a) => html`<li>${fill(e.unsubscribed, { name: accountName(a) })}</li>`),
    setup.accounts && !setup.heard ? html`<li>${e.unheard}</li>` : "",
  ].flat().filter(Boolean);
  return html`<section class="card card-measure empty-state" aria-labelledby="h-inbox-empty">
<h2 id="h-inbox-empty">${titled(e.title)}</h2>
<p>${e.body}</p>
<p>${e.wait}</p>
${problems.length ? html`<div class="notice notice-warn empty-checks"><p>${e.check}</p><ul>${problems}</ul>${admin ? "" : html`<p>${e.askAdmin}</p>`}</div>` : ""}
${foot(html`<a class="btn" href="${e.guideUrl}" rel="external">${btnContent(e.guide, "link")}</a>${admin ? html`<a class="btn" href="${BASE}/accounts">${btnContent(e.accounts, "accounts")}</a>` : ""}<a class="btn btn-primary" href="${BASE}/simulator#h-sim-dm">${btnContent(e.simulate, "simulator")}</a>`)}
</section>`;
}

// Where the page's script asks for the same list again, as JSON: the same filters and page.
const rowsHref = (f, n) => {
  const u = new URLSearchParams();
  if (f.filter && f.filter !== "all") u.set("filter", f.filter);
  if (f.q) u.set("q", f.q);
  if (n > 1) u.set("page", n);
  const s = u.toString();
  return `${BASE}/inbox/rows${s ? `?${s}` : ""}`;
};
const inboxHref = (f, k = 1) => {
  const u = new URLSearchParams();
  if (f.filter && f.filter !== "all") u.set("filter", f.filter);
  if (f.q) u.set("q", f.q);
  if (k > 1) u.set("page", k);
  const s = u.toString();
  return `${BASE}/inbox${s ? `?${s}` : ""}`;
};
// The segments of the list: links, the open one aria-current="page", drawn as one control. "Unread" carries the number
// the menu shows (kept current by the page's script, data-unread-segment).
const SEGMENTS = ["all", "unread", "window", "closed"];
function segments(filters, unreadAll) {
  const i = t.inbox;
  return html`<nav class="segmented" aria-label="${i.filtersLabel}"><ul>${SEGMENTS.map(
    (f) =>
      html`<li><a href="${inboxHref({ ...filters, filter: f })}"${filters.filter === f ? raw(' aria-current="page"') : ""}><span class="segment-label">${i.segments[f]}</span>${
        f === "unread" ? html`<span class="segment-count" data-unread-segment${attr("hidden", !(unreadAll > 0))}>${unreadAll > 0 ? num(unreadAll) : ""}</span>` : ""
      }</a></li>`,
  )}</ul></nav>`;
}
// The search above the list: by username, with the filter kept. Its label is read out; the magnifier and the button
// say it on screen.
const inboxSearch = (filters) => html`<search>
<form method="get" action="${BASE}/inbox" class="list-search">
${filters.filter !== "all" ? html`<input type="hidden" name="filter" value="${filters.filter}">` : ""}
<label for="inbox-q" class="sr-only">${t.inbox.search}</label>
<span class="list-search-field"><input type="search" id="inbox-q" name="q" value="${filters.q}" maxlength="64" placeholder="${t.inbox.searchPlaceholder}" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false"><button type="submit" class="list-search-go">${icon("search", 20)}<span class="sr-only">${t.inbox.searchSubmit}</span></button></span>
${filters.q ? html`<a class="btn btn-soft" href="${inboxHref({ ...filters, q: "" })}">${t.log.clear}</a>` : ""}
</form>
</search>`;

export function inboxPage({ csrf, dryRun, me = null, pushKey = null, pushMine = [], unread = 0, unreadAll = 0, contacts, last, filters, setup = null, page: n = 1, pages = 1, total = 0, per = 25, latest = 0, changed = 0, flash = null, error = null }) {
  const i = t.inbox;
  return page({
    title: i.title,
    nav: "inbox",
    csrf,
    dryRun,
    me,
    unread,
    flash,
    error,
    body: html`${liveNotice(latest, changed)}
<p class="notice notice-warn live-down" data-live-down="${i.chat.reconnecting}" role="status" hidden></p>
${pushKey ? html`<div class="notice push-offer" data-push data-offer data-key="${pushKey}" data-mine="${pushMine.join(" ")}" data-sw="${BASE}/sw.js" data-csrf="${csrf}" data-failed="${t.push.failed}" hidden>
<p>${t.push.offer}</p>
<p class="push-actions"><button type="button" class="btn btn-primary" data-push-on>${btnContent(t.push.offerYes, "bell")}</button><button type="button" class="btn" data-push-later>${t.push.offerNo}</button><a class="btn" href="${BASE}/account#notifications">${t.push.offerMore}</a></p>
<p class="push-state" role="status" data-push-status></p>
</div>` : ""}
${
  setup
    ? inboxEmpty(setup, me?.role === "admin")
    : html`<div class="inbox inbox-home">
<section class="inbox-list" aria-labelledby="h-list">
<h2 id="h-list" class="sr-only">${i.listLabel}</h2>
${segments(filters, unreadAll)}
${inboxSearch(filters)}
<div class="convos-live" data-rows="${rowsHref(filters, n)}">
<p class="muted list-total" data-total>${fill(total === 1 ? i.totalOne : i.total, { n: num(total) })}</p>
${contacts.length ? conversationList(contacts, last) : html`<p class="empty">${i.none} <a href="${BASE}/inbox">${i.noneClear}</a></p>`}
</div>
${pager({ label: i.pages, page: n, pages, total, per, href: (k) => inboxHref(filters, k) })}
<p id="inbox-announce" class="sr-only" aria-live="polite" data-one="${i.live.announceList}" data-many="${i.live.announceListMany}"></p>
</section>
<div class="inbox-pick" aria-hidden="true"><p>${i.pick}</p></div>
</div>`
}`,
  });
}

// The status of an automation that reached a person, in words, with a kind for its shape (see contactAutomations).
const AUTO_STATUS = { sending: "running", active: "running", waiting: "running", queued: "running", done: "done", sent: "sent", seen: "seen", dry_run: "sim", too_late: "failed", failed: "failed", stopped: "stopped" };
const autoStatus = (s) => {
  const kind = AUTO_STATUS[s] ?? "sent";
  return html`<span class="pill pill-${kind}">${t.inbox.panel.status[kind]}</span>`;
};
// The window to reply as a bar and in words: how much is left and when it ends, exactly. null when it is shut.
function windowBlock(w, now) {
  const p = t.inbox.panel;
  const open = w.kind === "standard" || w.kind === "human_agent";
  const total = w.kind === "human_agent" ? 7 * 24 * 60 * 60_000 : 24 * 60 * 60_000;
  const leftMs = Math.max(0, Number(w.left) || 0);
  return html`<section class="panel-block" aria-labelledby="h-panel-window">
<h3 id="h-panel-window" class="panel-label">${p.window}</h3>
${
  open
    ? html`<p class="panel-window"><strong data-window-left>${left(leftMs)}</strong><span>${w.kind === "human_agent" ? p.windowHuman : p.windowStandard}</span></p>
<progress class="window-bar" max="${total}" value="${Math.min(total, leftMs)}" aria-labelledby="h-panel-window" data-window-bar></progress>
<p class="hint">${p.windowUntil} ${when(now + leftMs)}</p>`
    : html`<p class="panel-window panel-window-shut"><strong>${p.windowShut}</strong></p>`
}
</section>`;
}
// What the header says under the name: when the person last wrote and how the conversation started, only when an
// automation started it.
function chatSub(c, first, now) {
  const p = t.inbox.panel;
  const wrote = c.last_in_at ? html`${p.wrote} ${ago(c.last_in_at, now)}` : p.neverWrote;
  const by = first && first.direction === "out" && first.source === "automation" && first.rule ? html` · ${fill(p.arrivedBy, { rule: first.rule })}` : "";
  return html`${wrote}${by}`;
}
// The same in plain text, for the subtitle's title: it is cut to one line on screen.
const subText = (c, first, now) => chatSub(c, first, now).toString().replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
// Instagram's page of a person, when their username is one Instagram allows.
const profileUrl = (c) => (c.username && /^[A-Za-z0-9._]{1,30}$/.test(c.username) ? `https://www.instagram.com/${c.username}/` : null);

// The contact beside the conversation: who they are, the window to reply, tags, automations that reached them and the
// internal note. A popover: on a wide screen it stays in the page as a third column; on a narrower one it opens over
// the page from "Details" and closes with Escape, a click outside or its own button. Plain forms, so it works without
// the page's script; a browser without popovers shows it below the conversation.
function contactPanel({ c, csrf, me, account, counts, automations, rules, tags, allTags, note, w, now }) {
  const p = t.inbox.panel;
  const k = t.contacts;
  const url = profileUrl(c);
  const back = `${BASE}/inbox/${c.id}`;
  return html`<aside id="contact-panel" class="contact-panel" popover aria-labelledby="h-panel">
<div class="panel-head">
${avatar(c, "avatar-lg")}
<h2 id="h-panel" class="panel-name">${contactName(c)}</h2>
${url ? html`<p class="panel-profile"><a href="${url}" rel="external noopener noreferrer">${p.profile}<span class="sr-only"> (${contactName(c)})</span></a></p>` : ""}
<button type="button" class="btn btn-soft panel-close" popovertarget="contact-panel" popovertargetaction="hide">${btnContent(p.close, "close")}</button>
</div>
<dl class="panel-facts">
<div><dt>${p.firstContact}</dt><dd>${when(c.first_at)}</dd></div>
<div><dt>${p.messages}</dt><dd>${fill(p.counts, { in: num(counts.in), out: num(counts.out) })}</dd></div>
<div><dt>${t.inbox.account}</dt><dd>${account ? accountName(account) : c.account_id}</dd></div>
</dl>
${windowBlock(w, now)}
<section class="panel-block" aria-labelledby="h-thread-tags">
<h3 id="h-thread-tags" class="panel-label">${k.tags}</h3>
${tagEditor({ contact: c, tags, allTags, csrf, back, headingId: "h-thread-tags" })}
</section>
<section class="panel-block" aria-labelledby="h-panel-autos">
<h3 id="h-panel-autos" class="panel-label">${p.automations}</h3>
${
  automations.length
    ? html`<ul class="panel-autos">${automations.map(
        (a) => html`<li><span class="panel-auto-name">${rules.has(a.ruleId) ? html`<a href="${BASE}/automations/${a.ruleId}">${rules.get(a.ruleId)}</a>` : fill(k.goneRule, { name: a.rule })}</span>${autoStatus(a.status)}<span class="hint">${when(a.at)}</span></li>`,
      )}</ul>`
    : html`<p class="muted">${k.noAutomations}</p>`
}
</section>
<section class="panel-block" aria-labelledby="h-panel-note">
<h3 id="h-panel-note" class="panel-label">${p.note}</h3>
<form method="post" action="${BASE}/contacts/${c.id}/note" class="panel-note">
${csrfField(csrf)}<input type="hidden" name="back" value="${back}">
<label for="note-text" class="sr-only">${p.note}</label>
<textarea id="note-text" name="note" rows="4" maxlength="${NOTE_MAX}" data-count="note-count" aria-describedby="note-hint note-count">${note?.text ?? ""}</textarea>
<p class="hint" id="note-hint">${fill(p.noteHint, { n: num(NOTE_MAX) })}${note?.at ? html` ${fill(p.noteEdited, { who: note.by ?? "—" })} ${when(note.at)}.` : ""}</p>
<p class="panel-note-foot">${counter("note-count")}<button type="submit" class="btn btn-soft">${p.noteSave}</button></p>
</form>
</section>
<p class="panel-more"><a href="${BASE}/contacts/${c.id}">${p.full}</a></p>
${me?.role === "admin" ? html`<p class="panel-danger">${askTrigger(asks.deleteContact(c), { label: t.inbox.delete, iconName: "trash" })}</p>` : ""}
</aside>`;
}

// The bar of quick replies above the text box. Without the page's script each is a link that opens the conversation
// with its text in the box; the script turns the row into a toolbar of buttons that put it where the cursor is.
function quickBar(c, quick) {
  const q = t.quick;
  return html`<div class="quick-bar" data-quick data-label="${q.bar}">
<span class="quick-label sr-only" id="quick-label">${q.bar}</span>
${
  quick.length
    ? html`<ul class="quick-list" aria-labelledby="quick-label">${quick.map((r) => html`<li><a class="chip-btn" href="${BASE}/inbox/${c.id}?quick=${r.id}#reply-text" data-text="${r.text}">${r.title}</a></li>`)}</ul>`
    : html`<span class="hint">${q.none}</span>`
}
<a class="btn btn-soft btn-icon quick-edit" href="${BASE}/inbox/replies">${btnContent(quick.length ? q.edit : q.add, quick.length ? "edit" : "plus")}</a>
</div>`;
}

// `older`: there are messages before these. `earlier`: these are the older part of the thread (a page without the
// script), not its newest. `fresh`: how many messages were unread when it was opened. `focus`: back from sending.
// `note`: the internal note ({ text, at, by }). `first`: the conversation's first message. `quick`: the quick replies.
export function threadPage({ csrf, dryRun, me = null, unread = 0, unreadAll = 0, contact: c, messages, older = false, earlier = false, fresh = 0, focus = false, account, list = [], last = new Map(), window: w = { kind: "never", left: 0 }, humanAgent = false, refused = null, draft = "", errors = {}, latest = 0, changed = 0, tags = [], allTags = [], note = null, counts = { in: 0, out: 0 }, automations = [], rules = new Map(), first = null, quick = [], now = Date.now(), flash = null, error = null }) {
  const i = t.inbox;
  const admin = me?.role === "admin";
  const del = asks.deleteContact(c);
  const open = w.kind === "standard" || w.kind === "human_agent";
  const toggle = c.closed
    ? html`<form method="post" action="${BASE}/inbox/${c.id}/reopen">${csrfField(csrf)}<button type="submit" class="btn btn-soft btn-icon">${btnContent(i.reopen, "restore")}</button></form>`
    : html`<form method="post" action="${BASE}/inbox/${c.id}/close">${csrfField(csrf)}<button type="submit" class="btn btn-soft btn-icon">${btnContent(i.close, "archive")}</button></form>`;
  // The page opens at the newest message (after a reply too), unless it has an error to say at the top.
  const newest = !error || errors.text ? messages.at(-1)?.id : null;
  const lastId = messages.reduce((n, m) => Math.max(n, m.id), 0);
  const views = messages.map((m) => messageView(m, c, me));
  const freshId = earlier ? null : firstUnread(views, fresh);
  // What the page's script needs to keep the composer's window current as time passes: how long ago the person wrote,
  // whether the 7 days apply, and the words.
  const windowData = open
    ? html` data-age="${Math.max(0, Number(w.age) || 0)}" data-human="${humanAgent ? "1" : ""}" data-open="${i.windowOpen}" data-human-text="${i.windowHuman}" data-closed="${humanAgent ? i.windowClosed7 : `${i.windowClosed} ${i.windowOff}`}" data-duration="${JSON.stringify(i.duration)}"`
    : "";
  // The composer, kept at the foot of the conversation: the quick replies, the text and the button, then one line with
  // the window and the keys. Line breaks and spaces are kept as typed. With the script it is sent in the background
  // (data-chat: the words it shows while doing it).
  const composer = html`<form method="post" action="${BASE}/inbox/${c.id}/reply" class="chat-compose${open ? " chat-compose-open" : ""}" aria-labelledby="h-reply" data-chat data-you="${i.who.you}" data-sending="${i.chat.sending}" data-unknown="${i.chat.unknown}" data-failed="${i.chat.failed}" data-announce-sent="${i.chat.announceSent}" data-announce-failed="${i.chat.announceFailed}">
${csrfField(csrf)}
${open ? "" : html`<p id="window-note" class="notice notice-warn">${windowNote(c, w, { humanAgent, refused })}</p>`}
${dryRun || c.simulated ? html`<p class="hint compose-sim">${c.simulated ? i.simulatedReply : i.dryRunReply}</p>` : ""}
${open ? quickBar(c, quick) : ""}
<div class="compose-row">
<label for="reply-text" id="h-reply" class="sr-only">${i.reply}</label>
<textarea id="reply-text" name="text" rows="1" maxlength="1000" required placeholder="${i.placeholder}" data-count="reply-count" data-bytes="1000" data-unit="${i.bytes}" aria-describedby="window-note reply-hint reply-count${errors.text ? " err-reply" : ""}"${errors.text ? raw(' aria-invalid="true"') : ""}${attr("disabled", !open)}${attr("autofocus", open && (focus || Boolean(errors.text)))}>${draft}</textarea>
<button type="submit" class="btn btn-primary compose-send"${attr("disabled", !open)}>${btnContent(i.send, "send")}</button>
</div>
<p class="compose-foot">${open ? html`<span id="window-note" class="compose-window"${windowData}>${w.kind === "human_agent" ? html`${badge("human", i.windowHumanBadge)} ` : ""}${windowNote(c, w, { humanAgent, refused })}</span>` : ""}${counter("reply-count")}<span id="reply-hint" class="sr-only">${i.textHint}</span><span id="reply-keys" class="hint" hidden>${i.chat.sendKeys}</span></p>
${errors.text ? html`<p id="err-reply" class="field-error">${errors.text}</p>` : ""}
</form>`;
  return page({
    title: contactName(c),
    subtitle: null,
    nav: "inbox",
    csrf,
    dryRun,
    me,
    unread,
    flash,
    error,
    body: html`${liveNotice(latest, changed)}
<div class="inbox inbox-open">
<section class="inbox-list convos-side" aria-labelledby="h-side" data-rows="${BASE}/inbox/rows?side=1&amp;current=${c.id}">
<h2 id="h-side" class="sr-only">${i.listLabel}</h2>
${segments({ filter: "all", q: "" }, unreadAll)}
${inboxSearch({ filter: "all", q: "" })}
${conversationList(list, last, c.id)}
<p class="list-all"><a href="${BASE}/inbox">${i.all}</a></p>
</section>
<div class="inbox-thread">
<p class="back-link"><a href="${BASE}/inbox">${icon("sidebarFold", 18)}<span>${i.back}</span></a></p>
<section class="card chat" aria-labelledby="h-thread">
<div class="chat-head">
${avatar(c)}
<div class="chat-title"><h2 id="h-thread" class="chat-name">${contactName(c)}</h2><p class="chat-sub" title="${subText(c, first, now)}">${chatSub(c, first, now)}</p></div>
${c.closed ? badge("off", i.closedBadge) : ""}${c.simulated ? badge("dry_run", i.simulatedBadge) : ""}
<div class="chat-actions"><button type="button" class="btn btn-soft chat-details" popovertarget="contact-panel">${btnContent(i.panel.details, "info")}</button>${toggle}</div>
</div>
${freshId ? html`<p class="sr-only skip-new"><a href="#thread-new">${i.chat.toUnread}</a></p>` : ""}
<div class="chat-scroll" tabindex="0" role="region" aria-label="${i.messages}">
${older ? html`<p class="thread-older"><a class="btn btn-soft" href="${BASE}/inbox/${c.id}?before=${messages[0].id}" data-older="${BASE}/inbox/${c.id}/messages" data-failed="${i.chat.olderFailed}">${i.chat.older}</a></p>` : ""}
<p class="empty"${attr("hidden", messages.length > 0)}>${i.noMessages}</p>
${
  earlier
    ? html`<ol class="thread" data-convo="${c.id}" role="list">${threadItems(views, newest)}</ol>
<p class="thread-older"><a class="btn btn-soft" href="${BASE}/inbox/${c.id}">${i.chat.newest}</a></p>`
    : html`<ol class="thread" data-thread="${BASE}/inbox/${c.id}/messages" data-convo="${c.id}" data-after="${lastId}" data-changed="${changed}" data-one="${fill(i.live.announceOne, { name: contactName(c) })}" data-many="${i.live.announceMany}" role="list"${attr("hidden", !messages.length)}>${threadItems(views, newest, freshId)}</ol>
<button type="button" class="btn chat-new" data-one="${i.chat.newOne}" data-many="${i.chat.newMany}" hidden><span></span> <span aria-hidden="true">↓</span></button>`
}
</div>
<template id="msg-icons">${MSG_ICONS.map((n) => icon(n, 16))}</template>
<p id="thread-announce" class="sr-only" aria-live="polite"></p>
<p class="notice notice-warn live-down" data-live-down="${i.chat.reconnecting}" role="status" hidden></p>
<form id="retry-form" method="post" action="${BASE}/inbox/${c.id}/retry" hidden>${csrfField(csrf)}</form>
${composer}
</section>
</div>
${contactPanel({ c, csrf, me, account, counts, automations, rules, tags, allTags, note, w, now })}
</div>
${admin ? askDialog(del, csrf) : ""}`,
  });
}

// ---------- quick replies ----------

// The business's saved replies, each a form of its own (title and text, Save, Delete asked first), and one to add
// another while there are fewer than QUICK_MAX. `typed`/`errors`: by id, or "new", what a refused form sent and why.
export function quickRepliesPage({ csrf, dryRun, me = null, replies, typed = {}, errors = {}, flash = null, error = null }) {
  const q = t.quick;
  const fields = (key, r, err = {}) => {
    const v = typed[key] ?? r ?? { title: "", text: "" };
    const id = `quick-${key}`;
    return html`<div class="field">
<label for="${id}-title">${q.title}</label>
<input type="text" id="${id}-title" name="title" value="${v.title}" maxlength="${QUICK_TITLE_MAX}" required autocomplete="off" aria-describedby="${id}-title-hint${err.title ? ` err-${id}-title` : ""}"${err.title ? raw(' aria-invalid="true"') : ""}>
<span id="${id}-title-hint" class="hint">${fill(q.titleHint, { n: QUICK_TITLE_MAX })}</span>
${err.title ? html`<span id="err-${id}-title" class="field-error">${err.title}</span>` : ""}
</div>
<div class="field">
<label for="${id}-text">${q.text}</label>
<textarea id="${id}-text" name="text" rows="3" maxlength="1000" required data-count="${id}-count" data-bytes="1000" data-unit="${t.inbox.bytes}" aria-describedby="${id}-text-hint${err.text ? ` err-${id}-text` : ""}"${err.text ? raw(' aria-invalid="true"') : ""}>${v.text}</textarea>
<span id="${id}-text-hint" class="hint">${q.textHint} ${counter(`${id}-count`)}</span>
${err.text ? html`<span id="err-${id}-text" class="field-error">${err.text}</span>` : ""}
</div>`;
  };
  return page({
    title: q.title_page,
    nav: "inbox",
    csrf,
    dryRun,
    me,
    flash,
    error,
    body: html`<p class="back-link back-always"><a href="${BASE}/inbox">${icon("sidebarFold", 18)}<span>${t.inbox.back}</span></a></p>
<p class="hint quick-intro">${fill(q.intro, { n: QUICK_MAX })}</p>
${
  replies.length
    ? html`<ul class="quick-items" aria-label="${q.listLabel}">${replies.map(
        (r) => html`<li class="card quick-item" id="quick-${r.id}">
<form method="post" action="${BASE}/inbox/replies/${r.id}" class="form" aria-label="${fill(q.editLabel, { name: r.title })}">
${csrfField(csrf)}
${fields(r.id, r, errors[r.id])}
${foot(html`${askTrigger(asks.deleteQuick(r), { label: q.delete, iconName: "trash", row: r.title })}<button type="submit" class="btn btn-primary">${btnContent(q.save, null, r.title)}</button>`)}
</form>
${askDialog(asks.deleteQuick(r), csrf)}
</li>`,
      )}</ul>`
    : html`<p class="empty">${q.empty}</p>`
}
${
  replies.length < QUICK_MAX
    ? html`<section class="card quick-new" aria-labelledby="h-quick-new">
<h2 id="h-quick-new">${titled(q.new)}</h2>
<form method="post" action="${BASE}/inbox/replies" class="form">
${csrfField(csrf)}
${fields("new", null, errors.new)}
${foot(html`<button type="submit" class="btn btn-primary">${btnContent(q.addSubmit, "plus")}</button>`)}
</form>
</section>`
    : html`<p class="notice notice-warn">${fill(q.err.full, { n: QUICK_MAX })}</p>`
}`,
  });
}

// ---------- an automation's steps ----------

const stepNo = (s) => Number(String(s.id).slice(1));
export const stepName = (s) => fill(t.flows.stepTyped, { n: stepNo(s), type: t.flows.types[s.type] ?? s.type });
// A text in one short line, for a card: its first line, never its lines run together. "…" when there is more.
const cut = (s, n) => {
  const [first, ...rest] = String(s ?? "").trim().split("\n");
  const chars = [...first.replace(/\s+/g, " ").trim()];
  return chars.length > n || rest.length ? `${chars.slice(0, n - 1).join("")}…` : chars.join("");
};
const waitText = (m) => {
  const s = t.flows.sum;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return h ? (mm ? fill(s.hoursMin, { h, m: mm }) : fill(s.hours, { h })) : fill(s.mins, { m: mm });
};
const pathPct = (step, i) => {
  const total = step.paths.reduce((a, p) => a + p.weight, 0);
  return total ? Math.round((step.paths[i].weight * 100) / total) : 0;
};
// A way out, in words: "After sending", "Button “Yes”", "Path 2 (25 %)".
export function outLabel(step, o) {
  const x = t.flows.outs;
  if (o.button) return o.button.title ? fill(x.button, { title: o.button.title }) : fill(x.buttonBlank, { n: o.button.id.slice(1) });
  if (o.key === "yes" || o.key === "no") return x[o.key];
  if (/^p\d$/.test(o.key)) return fill(x.path, { n: Number(o.key.slice(1)) + 1, pct: pathPct(step, Number(o.key.slice(1))) });
  return step.type === "message" ? x.sent : x.next;
}
// What a step does, in one short line (the card) or in full (the list).
function stepSummary(step, graph, rule, full = false) {
  const s = t.flows.sum;
  switch (step.type) {
    case "start":
      return [fill(s.start, { trigger: t.rules.triggers[rule?.trigger ?? "comment"] ?? "" })];
    case "message": {
      const texts = step.variants.length ? step.variants.map((v) => v.text) : [s.noText];
      const lines = full ? texts : [cut(texts[0], 30)];
      if (!full && step.variants.length > 1) lines.push(fill(s.moreTexts, { n: step.variants.length - 1 }));
      if (full) for (const b of step.buttons) lines.push(b.kind === "link" ? fill(s.linkButton, { title: b.title, url: b.url }) : fill(s.continueButton, { title: b.title }));
      else if (step.buttons.length) lines.push(step.buttons.length === 1 ? s.buttonsOne : fill(s.buttons, { n: step.buttons.length }));
      return lines;
    }
    case "wait":
      return [fill(s.wait, { time: waitText(step.minutes) })];
    case "condition": {
      if (step.test === "tapped" && step.button) {
        const [sid, bid] = step.button.split(".");
        const b = graph.steps.find((x) => x.id === sid)?.buttons?.find((x) => x.id === bid);
        return [fill(s.tests.tappedOne, { title: b?.title ?? bid })];
      }
      return [fill(s.tests[step.test] ?? s.tests.replied, { tag: step.tag || s.noTag })];
    }
    case "split":
      return [step.paths.map((_, i) => `${pathPct(step, i)} %`).join(" · ")];
    case "tag":
      return [fill(step.action === "remove" ? s.tagRemove : s.tagAdd, { tag: step.tag || s.noTag })];
    default:
      return [];
  }
}
// A step's figures in the period, in words. `runs`: the automation's runs (for the start).
function stepFigure(step, totals = {}, runs = 0) {
  const f = t.flows.fig;
  const m = totals[step.id] ?? {};
  const n = (k) => m[k] ?? 0;
  const extra = [n("too_late") ? fill(f.late, { n: num(n("too_late")) }) : "", n("failed") ? fill(f.failed, { n: num(n("failed")) }) : ""].filter(Boolean);
  let main;
  if (step.type === "start") main = fill(f.runs, { n: num(runs) });
  else if (step.type === "message") {
    const tapped = Object.entries(m).filter(([k]) => k.startsWith("tapped:")).reduce((a, [, v]) => a + v, 0);
    main = [fill(f.sent, { n: num(n("sent")) }), n("dry_run") ? fill(f.dry, { n: num(n("dry_run")) }) : "", step.buttons.some((b) => b.kind === "continue") ? fill(f.tapped, { n: num(tapped) }) : ""].filter(Boolean).join(" · ");
  } else if (step.type === "condition") main = fill(f.yesNo, { yes: num(n("yes")), no: num(n("no")) });
  else if (step.type === "split") main = fill(f.paths, { list: step.paths.map((_, i) => num(n(`path${i}`))).join(" · ") });
  else if (step.type === "tag") main = fill(f.tagged, { n: num(n("tagged")) });
  else main = fill(f.reached, { n: num(n("reached")) });
  return [main, ...extra].join(" · ");
}

// A line from a way out (x1, y1) to a card: into its left side when the card is to the right, else into its top.
export function edgePath(x1, y1, to) {
  if (to.x >= x1 - 20) {
    const x2 = to.x - 6;
    const y2 = to.y + 15;
    const bend = Math.max(40, Math.abs(x2 - x1) / 2);
    return `M${x1} ${y1} C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`;
  }
  const x2 = to.x + CARD_W / 2;
  const y2 = to.y - 6;
  return `M${x1} ${y1} C${x1 + 60} ${y1} ${x2} ${Math.min(y2 - 40, y1 + 60)} ${x2} ${y2}`;
}

// The steps drawn by the server: cards where the editor left them, a line from each way out to the step it leads to.
// Read-only; the list after it says the same in text. `figures`: { totals, runs } to write each step's figures.
// `bad`: ids of steps with an error, framed in red and marked with words.
export function flowSvg(graph, { id = "flow", rule = null, figures = null, bad = new Set() } = {}) {
  const fig = figures ? ROW_H : 0;
  const height = (s) => cardHeight(s) + fig;
  const byId = new Map(graph.steps.map((s) => [s.id, s]));
  const W = Math.max(...graph.steps.map((s) => s.x + CARD_W)) + 80;
  const H = Math.max(...graph.steps.map((s) => s.y + height(s))) + 40;
  const rowY = (s, i) => s.y + CARD_HEAD + fig + ROW_H * i + ROW_TEXT;
  const edges = graph.steps.flatMap((s) =>
    outputs(s)
      .map((o, i) => [o, i])
      .filter(([o]) => o.to && byId.has(o.to))
      .map(([o, i]) => {
        const to = byId.get(o.to);
        return html`<path class="flow-edge" d="${edgePath(s.x + CARD_W, rowY(s, i) - 5, to)}" marker-end="url(#${id}-arrow)"/>`;
      }),
  );
  const card = (s) => {
    const outs = outputs(s);
    const wrong = bad.has(s.id);
    return html`<g class="flow-card flow-${s.type}${wrong ? " flow-card-bad" : ""}">
<rect class="flow-card-box" x="${s.x}" y="${s.y}" width="${CARD_W}" height="${height(s)}"/>
<rect class="flow-card-head" x="${s.x}" y="${s.y}" width="${CARD_W}" height="30"/>
<text class="flow-card-title" x="${s.x + 12}" y="${s.y + 20}">${wrong ? "! " : ""}${stepName(s)}</text>
${stepSummary(s, graph, rule)
  .slice(0, 1)
  .map((line) => html`<text class="flow-card-text" x="${s.x + 12}" y="${s.y + 50}">${line}</text>`)}
${figures ? html`<rect class="flow-card-pill" x="${s.x + 8}" y="${s.y + CARD_HEAD + 1}" width="${CARD_W - 16}" height="22" rx="11"/><text class="flow-card-fig" x="${s.x + 18}" y="${s.y + CARD_HEAD + 16}">${cut(stepFigure(s, figures.totals, figures.runs), 34)}</text>` : ""}
${outs.map((o, i) => html`<text class="flow-out" x="${s.x + 12}" y="${rowY(s, i)}">${cut(outLabel(s, o), o.to ? 26 : 19)}${o.to ? "" : html` · ${t.flows.endShort}`}</text><circle class="flow-port${o.to ? "" : " flow-port-open"}" cx="${s.x + CARD_W}" cy="${rowY(s, i) - 5}" r="6"/>`)}
</g>`;
  };
  return html`<svg class="flow-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="${id}-title ${id}-desc" xmlns="http://www.w3.org/2000/svg">
<title id="${id}-title">${t.flows.svgTitle}</title>
<desc id="${id}-desc">${fill(t.flows.svgDesc, { n: graph.steps.length })}</desc>
<defs><marker id="${id}-arrow" class="flow-arrow" viewBox="0 0 10 10" refX="4" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z"/></marker></defs>
${edges}
${graph.steps.map(card)}
</svg>`;
}

// The same steps in text: what each one does, where each way out goes and, with `figures`, its figures.
export function flowList(graph, { id = "flow", rule = null, figures = null, errorsFor = () => [] } = {}) {
  const byId = new Map(graph.steps.map((s) => [s.id, s]));
  return html`<ol class="flow-list">${graph.steps.map((s) => {
    const errs = errorsFor(s.id);
    return html`<li class="flow-item${errs.length ? " flow-item-bad" : ""}" id="${id}-${s.id}">
<h3 class="flow-item-title">${stepName(s)}</h3>
${stepSummary(s, graph, rule, true).map((line) => html`<p class="flow-item-text">${line}</p>`)}
${figures ? html`<p class="flow-item-fig">${stepFigure(s, figures.totals, figures.runs)}</p>` : ""}
${errs.map((e) => html`<p class="field-error">${e}</p>`)}
<ul class="flow-outs">${outputs(s).map((o) => html`<li>${outLabel(s, o)}: ${o.to && byId.has(o.to) ? stepName(byId.get(o.to)) : t.flows.ends}</li>`)}</ul>
</li>`;
  })}</ol>`;
}

// An error of a graph, in words, with the step it is about.
export const flowError = (e, graph = null) => {
  const msg = fill(Object.hasOwn(t.flows.err, e.code) ? t.flows.err[e.code] : t.flows.err.malformed, { n: e.n, username: "{username}" });
  const s = e.step && graph ? graph.steps.find((x) => x.id === e.step) : null;
  return s ? fill(t.flows.err.where, { step: stepName(s), error: msg }) : msg;
};

const flowBase = (rule) => `${BASE}/automations/${rule.id}/flow`;
const backToRule = (rule) => html`<p class="back-link back-always"><a href="${BASE}/automations/${rule.id}">${icon("sidebarFold", 18)}<span>${rule.name}</span></a></p>`;

// The published steps, read-only, with each step's figures for the period: drawn, then in text.
export function flowViewPage({ csrf, dryRun, me = null, rule, flow, figures: f, totals, runs, version, flash = null, error = null }) {
  const k = t.flows;
  const discard = asks.discardDraft(rule);
  return page({
    title: fill(k.viewTitle, { name: rule.name }),
    nav: "rules",
    csrf,
    dryRun,
    me,
    flash,
    error,
    actions: periodNav(f.period, (p) => `${flowBase(rule)}${p === "30" ? "" : `?period=${p}`}`),
    body: html`${backToRule(rule)}
<div class="notice notice-ok flow-banner">
<p>${fill(k.published, { v: flow.version })}${version ? html` <span class="muted">${version.username ? raw(fill(esc(k.publishedBy), { when: when(version.created_at), name: esc(version.username) })) : raw(fill(esc(k.publishedAt), { when: when(version.created_at) }))}</span>` : ""}</p>
<p class="flow-banner-actions"><a class="btn btn-primary" href="${flowBase(rule)}/edit">${btnContent(k.edit, "edit")}</a><a class="btn" href="${flowBase(rule)}/form">${k.editForm}</a></p>
</div>
${flow.draft ? html`<div class="notice notice-warn flow-banner"><p>${k.draftNote}</p><p class="flow-banner-actions"><a class="btn" href="${flowBase(rule)}/edit">${k.draftOpen}</a>${askTrigger(discard, { label: k.discard, cls: "btn btn-danger" })}</p></div>${askDialog(discard, csrf)}` : ""}
<p class="muted">${fill(k.figuresNote, { range: rangeLine(f) })}</p>
<div class="flow-diagram" tabindex="0" role="region" aria-label="${k.svgTitle}">${flowSvg(flow.graph, { id: "flow-view", rule, figures: { totals, runs } })}</div>
<section class="card" aria-labelledby="h-flow-list">
<h2 id="h-flow-list">${titled(k.listTitle)}</h2>
${flowList(flow.graph, { id: "flow-view", rule, figures: { totals, runs } })}
</section>`,
  });
}

// The canvas editor. Without the page's script it shows the draft drawn and in text, read-only, with the way to the
// form; flow-editor.js turns it into the canvas. Everything the script needs comes in data- attributes.
export function flowEditorPage({ csrf, dryRun, me = null, rule, graph, rev, hasDraft, tags = [], errors = [], accounts = [], testable = false, waiting = false, select = null, flash = null, error = null }) {
  const k = t.flows;
  const discard = asks.discardDraft(rule);
  const bad = new Set(errors.map((e) => e.step).filter(Boolean));
  const errorsFor = (sid) => errors.filter((e) => e.step === sid).map((e) => flowError(e));
  const words = { flows: t.flows, triggers: t.rules.triggers, cancel: t.confirm.cancel, trigger: rule.trigger };
  const settings = `${BASE}/automations/${rule.id}`;
  return page({
    title: fill(k.editTitle, { name: rule.name }),
    nav: "rules",
    editor: true,
    csrf,
    dryRun,
    me,
    flash,
    error: error ?? (errors.length ? k.editor.publishErrors : null),
    body: html`<p class="back-link back-always"><a href="${BASE}/automations${rule.archived_at ? "?view=archived" : ""}">${icon("sidebarFold", 18)}<span>${t.rules.title}</span></a></p>
<nav class="flow-nav" aria-label="${k.editor.more}"><a class="btn" href="${settings}#settings">${btnContent(k.editor.settings, "settings")}</a><a class="btn" href="${flowBase(rule)}">${btnContent(k.view, "chart")}</a><a class="btn" href="${flowBase(rule)}/form">${k.editForm}</a></nav>
${waiting ? html`<p class="notice notice-warn">${k.editor.waiting}</p>` : ""}
<section class="flow-editor" aria-labelledby="h-flow-editor" data-flow-editor data-graph="${JSON.stringify(graph)}" data-rev="${rev}" data-draft-url="${flowBase(rule)}/draft" data-view-url="${flowBase(rule)}" data-tags="${JSON.stringify(tags.map((x) => x.name))}" data-words="${JSON.stringify(words)}" data-max-steps="${MAX_STEPS}"${select ? raw(` data-select="${esc(select)}"`) : ""}>
<h2 id="h-flow-editor" class="sr-only">${k.editor.canvas}</h2>
<p class="hint flow-hint" data-flow-intro hidden>${k.editor.intro}</p>
<p class="notice notice-warn" data-flow-noscript>${k.editor.noScript} <a href="${flowBase(rule)}/form">${k.editForm}</a></p>
<p class="sr-only" role="status" data-flow-status></p>
<template data-flow-icons>${["plus", "zoomOut", "zoomReset", "zoomIn", "move", "undo", "redo"].map((n) => html`<span data-icon="${n}">${icon(n)}</span>`)}</template>
<template data-flow-start>${startFacts(rule, accounts, { settings, testable })}</template>
<div class="flow-static" data-flow-static>
<div class="flow-diagram" tabindex="0" role="region" aria-label="${k.svgTitle}">${flowSvg(graph, { id: "flow-draft", rule, bad })}</div>
<section class="card" aria-labelledby="h-flow-draft-list">
<h2 id="h-flow-draft-list">${titled(k.listTitle)}</h2>
${flowList(graph, { id: "flow-draft", rule, errorsFor })}
</section>
</div>
</section>
<form method="post" action="${flowBase(rule)}/publish" class="card card-measure flow-publish" aria-labelledby="h-flow-publish" data-flow-publish>
${csrfField(csrf)}<input type="hidden" name="rev" value="${rev}" data-flow-rev>
<h2 id="h-flow-publish">${titled(k.editor.publish)}</h2>
<p>${k.editor.publishHint}</p>
<div data-flow-errors${errors.length ? raw(' role="alert"') : ""}>${errors.length ? html`<p class="field-error">${k.editor.publishErrors}</p><ul class="flow-errors">${errors.map((e) => html`<li>${flowError(e, graph)}</li>`)}</ul>` : ""}</div>
${foot(html`<a class="btn" href="${flowBase(rule)}/form">${k.editForm}</a><a class="btn" href="${flowBase(rule)}">${k.view}</a>${hasDraft ? askTrigger(discard, { label: k.discard, cls: "btn btn-danger" }) : ""}<button type="submit" class="btn btn-primary">${k.editor.publish}</button>`)}
</form>
${hasDraft ? askDialog(discard, csrf) : ""}`,
  });
}

// What the start card's panel says about the automation: what sets it off, its words, account and the rest of its
// settings, with the ways to change them and to test it. Server-made, so the canvas only clones it.
function startFacts(rule, accounts, { settings, testable }) {
  const r = t.rules;
  const f = t.flows.facts;
  const a = rule.account_id ? accounts.find((x) => x.id === rule.account_id) : null;
  const comment = rule.trigger === "comment";
  const fact = (label, value) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`;
  const words = NO_KEYWORDS.includes(rule.trigger) ? r.noKeywordsMention : rule.trigger === "story_reply" && rule.any_reply ? r.anyReplyShort : `${rule.keywords.join(", ") || f.none}${rule.plurals && rule.keywords.length ? ` (${r.pluralsShort})` : ""}`;
  const posts = rule.media_mode === "next" ? r.mediaNext : rule.media_ids?.length ? fill(r.postsCount, { n: rule.media_ids.length }) : r.allMedia;
  return html`<dl class="flow-facts">
${fact(r.trigger, `${r.triggers[rule.trigger] ?? rule.trigger}${rule.first_only ? ` (${r.firstOnlyShort})` : ""}`)}
${fact(r.keywords, words)}
${fact(r.account, rule.account_id == null ? r.allAccounts : a ? accountName(a) : fill(r.goneAccount, { id: rule.account_id }))}
${comment ? fact(r.media, posts) : ""}
${comment || rule.trigger === "mention" ? fact(comment ? r.publicReplies : r.mentionReplies, rule.public_variants?.length ? fill(f.texts, { n: rule.public_variants.length }) : f.none) : ""}
${comment ? fact(r.overLimit.legend, rule.over_limit ? f.yes : f.no) : ""}
${rule.once_per_post && byComment(rule.trigger) ? fact(r.repeat, r.repeatPost) : fact(r.cooldown, String(rule.cooldown_days ?? 0))}
${fact(r.track, rule.track_clicks ? f.yes : f.no)}
${fact(f.state, rule.archived_at ? r.archivedBadge : rule.enabled ? r.on : r.off)}
</dl>
<p class="flow-facts-links"><a class="btn" href="${settings}#settings">${btnContent(t.flows.editor.settings, "settings")}</a>${testable ? html`<a class="btn" href="${settings}#test">${f.test}</a>` : ""}</p>`;
}

// The form editor: every step a card of fields, every way out a "then go to" select. The same data as the canvas.
export function flowFormPage({ csrf, dryRun, me = null, rule, graph, rev, hasDraft, tags = [], errors = [], waiting = false, flash = null, error = null }) {
  const k = t.flows;
  const F = k.fields;
  const discard = asks.discardDraft(rule);
  const errsOf = (sid) => errors.filter((e) => e.step === sid);
  const bad = (sid, field) => errsOf(sid).some((e) => e.field === field || (field === "b" && /^b\d$/.test(e.field ?? "")));
  const inv = (on) => (on ? raw(' aria-invalid="true"') : "");
  const others = (s) => graph.steps.filter((x) => x.id !== s.id && x.type !== "start");
  const opt = (value, label, current) => html`<option value="${value}"${attr("selected", String(current ?? "") === String(value))}>${label}</option>`;
  const goTo = (s, o, name) => html`<div class="field">
<label for="${name}">${fill(F.thenGoTo, { out: outLabel(s, o) })}</label>
<select id="${name}" name="${name}"${inv(errsOf(s.id).some((e) => e.field === o.key && e.code === "bad_ref"))}>${opt("", k.editor.nowhere, o.to)}${others(s).map((x) => opt(x.id, stepName(x), o.to))}</select>
</div>`;
  const tagList = html`<datalist id="flow-tag-names">${tags.map((x) => html`<option value="${x.name}"></option>`)}</datalist>`;
  const fields = (s) => {
    const p = s.id;
    if (s.type === "start") return html`<p class="hint">${k.sum.start.replace("{trigger}", t.rules.triggers[rule.trigger] ?? "")}. ${k.editor.startNote}</p>${goTo(s, { key: "next", to: s.next }, `${p}.next`)}`;
    if (s.type === "message") {
      const variants = [...s.variants, ...(s.variants.length < MAX_VARIANTS ? [{ text: "", weight: 1 }] : [])];
      const buttons = [...s.buttons, ...Array.from({ length: MAX_BUTTONS - s.buttons.length }, (_, i) => ({ id: `b${s.buttons.length + i + 1}`, title: "", kind: "continue", url: "", next: null, blank: true }))];
      return html`<fieldset class="variants">
<legend>${t.rules.dm}</legend>
<p class="hint" id="${p}-text-hint">${F.textHint}</p>
${variants.map(
  (v, i) => html`<div class="variant">
<div class="field"><label for="${p}-text-${i}">${fill(F.text, { n: i + 1 })}</label>
<textarea id="${p}-text-${i}" name="${p}.text" rows="3" maxlength="${TEXT_MAX}" aria-describedby="${p}-text-hint"${inv(bad(p, "variants"))}>${v.text}</textarea></div>
<div class="field field-weight"><label for="${p}-weight-${i}">${F.weight}</label>
<input type="number" id="${p}-weight-${i}" name="${p}.weight" min="1" max="100" step="1" inputmode="numeric" value="${v.weight}"></div>
</div>`,
)}
</fieldset>
<fieldset class="variants" data-buttons data-add="${F.addButton}">
<legend>${F.buttons}</legend>
<p class="hint">${k.buttonsNote}</p>
${buttons.map(
  (b, i) => html`<div class="flow-button">
<p class="flow-button-name">${fill(F.button, { n: i + 1 })}</p>
<input type="hidden" name="${p}.b${i + 1}.id" value="${b.id}">
<div class="field"><label for="${p}-b${i + 1}-title">${F.title}</label>
<input type="text" id="${p}-b${i + 1}-title" name="${p}.b${i + 1}.title" maxlength="${TITLE_MAX}" value="${b.title}" aria-describedby="${p}-b${i + 1}-title-hint"${inv(bad(p, b.id))}><span class="hint" id="${p}-b${i + 1}-title-hint">${F.titleHint}</span></div>
<div class="field"><label for="${p}-b${i + 1}-kind">${F.kind}</label>
<select id="${p}-b${i + 1}-kind" name="${p}.b${i + 1}.kind">${opt("continue", F.kinds.continue, b.kind)}${opt("link", F.kinds.link, b.kind)}</select></div>
<div class="field"><label for="${p}-b${i + 1}-url">${F.url}</label>
<input type="url" id="${p}-b${i + 1}-url" name="${p}.b${i + 1}.url" maxlength="${URL_MAX}" value="${b.url ?? ""}" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" aria-describedby="${p}-b${i + 1}-url-hint"><span class="hint" id="${p}-b${i + 1}-url-hint">${F.urlHint}</span></div>
${goTo(s, { key: b.id, to: b.kind === "continue" ? b.next : null, button: b.title ? b : { id: b.id, title: "" } }, `${p}.b${i + 1}.next`)}
</div>`,
)}
</fieldset>
${goTo(s, { key: "next", to: s.next }, `${p}.next`)}`;
    }
    if (s.type === "wait")
      return html`<div class="flow-wait">
<div class="field"><label for="${p}-hours">${F.hours}</label><input type="number" id="${p}-hours" name="${p}.hours" min="0" max="23" step="1" inputmode="numeric" value="${Math.floor(s.minutes / 60)}" aria-describedby="${p}-wait-hint"${inv(bad(p, "minutes"))}></div>
<div class="field"><label for="${p}-mins">${F.mins}</label><input type="number" id="${p}-mins" name="${p}.mins" min="0" max="59" step="1" inputmode="numeric" value="${s.minutes % 60}" aria-describedby="${p}-wait-hint"${inv(bad(p, "minutes"))}></div>
</div>
<p class="hint" id="${p}-wait-hint">${F.waitHint}</p>
${goTo(s, { key: "next", to: s.next }, `${p}.next`)}`;
    if (s.type === "condition") {
      const buttons = graph.steps.filter((x) => x.type === "message").flatMap((m) => m.buttons.filter((b) => b.kind === "continue").map((b) => [`${m.id}.${b.id}`, `${stepName(m)} · ${b.title || b.id}`]));
      return html`<div class="field"><label for="${p}-test">${F.test}</label>
<select id="${p}-test" name="${p}.test">${CONDITIONS.map((c) => opt(c, F.tests[c], s.test))}</select></div>
<div class="field"><label for="${p}-button">${F.whichButton}</label>
<select id="${p}-button" name="${p}.button"${inv(bad(p, "button"))}>${opt("", F.anyButton, s.button)}${buttons.map(([v, l]) => opt(v, l, s.button))}</select></div>
<div class="field"><label for="${p}-tag">${F.tag}</label>
<input type="text" id="${p}-tag" name="${p}.tag" list="flow-tag-names" maxlength="32" value="${s.tag}" autocomplete="off" aria-describedby="${p}-tag-hint"${inv(bad(p, "tag"))}><span class="hint" id="${p}-tag-hint">${F.tagHint}</span></div>
${goTo(s, { key: "yes", to: s.yes }, `${p}.yes`)}
${goTo(s, { key: "no", to: s.no }, `${p}.no`)}`;
    }
    if (s.type === "split") {
      const paths = [...s.paths, ...Array.from({ length: MAX_PATHS - s.paths.length }, () => ({ weight: "", next: null }))];
      return html`<p class="hint">${F.pathsHint}</p>
${paths.map(
  (q, i) => html`<div class="flow-path">
<div class="field field-weight"><label for="${p}-p${i}-weight">${fill(F.pathWeight, { n: i + 1 })}</label><input type="number" id="${p}-p${i}-weight" name="${p}.p${i}.weight" min="1" max="100" step="1" inputmode="numeric" value="${q.weight}"${inv(bad(p, "paths"))}></div>
${goTo({ ...s, paths: paths.map((x) => ({ weight: Number(x.weight) || 0, next: x.next })) }, { key: `p${i}`, to: q.next }, `${p}.p${i}.next`)}
</div>`,
)}`;
    }
    return html`<div class="field"><label for="${p}-action">${F.action}</label>
<select id="${p}-action" name="${p}.action">${opt("add", F.actions.add, s.action)}${opt("remove", F.actions.remove, s.action)}</select></div>
<div class="field"><label for="${p}-tag">${F.tag}</label>
<input type="text" id="${p}-tag" name="${p}.tag" list="flow-tag-names" maxlength="32" value="${s.tag}" autocomplete="off" aria-describedby="${p}-tag-hint"${inv(bad(p, "tag"))}><span class="hint" id="${p}-tag-hint">${F.tagHint}</span></div>
${goTo(s, { key: "next", to: s.next }, `${p}.next`)}`;
  };
  const dels = graph.steps.filter((s) => s.type !== "start").map((s) => asks.deleteStep(rule, s));
  return page({
    title: fill(k.formTitle, { name: rule.name }),
    nav: "rules",
    csrf,
    dryRun,
    me,
    flash,
    error: error ?? (errors.length ? k.editor.publishErrors : null),
    body: html`${backToRule(rule)}
<p>${k.form.intro} <a href="${flowBase(rule)}/edit">${k.editCanvas}</a> · <a href="${flowBase(rule)}">${k.view}</a> · <a href="${BASE}/automations/${rule.id}#settings">${k.editor.settings}</a></p>
${waiting ? html`<p class="notice notice-warn">${k.editor.waiting}</p>` : ""}
${errors.length ? html`<div class="notice notice-error" role="alert"><ul class="flow-errors">${errors.map((e) => html`<li>${e.step ? html`<a href="#step-${e.step}">${flowError(e, graph)}</a>` : flowError(e, graph)}</li>`)}</ul></div>` : ""}
<form method="post" action="${flowBase(rule)}/form" class="flow-form" aria-label="${fill(k.formTitle, { name: rule.name })}">
${csrfField(csrf)}<input type="hidden" name="rev" value="${rev}">
${tagList}
${graph.steps.map(
  (s, i) => html`<section class="card card-measure flow-step${errsOf(s.id).length ? " flow-step-bad" : ""}" id="step-${s.id}" aria-labelledby="h-step-${s.id}" data-summary="${stepSummary(s, graph, rule).join(" · ")}">
<h2 id="h-step-${s.id}">${titled(stepName(s))}</h2>
<input type="hidden" name="step" value="${s.id}"><input type="hidden" name="${s.id}.type" value="${s.type}"><input type="hidden" name="${s.id}.x" value="${s.x}"><input type="hidden" name="${s.id}.y" value="${s.y}">
${errsOf(s.id).map((e) => html`<p class="field-error">${flowError(e)}</p>`)}
${fields(s)}
${s.type !== "start" ? foot(askTrigger(dels.find((d) => d.step === s.id), { label: k.form.deleteStep, cls: "btn btn-danger" })) : ""}
</section>`,
)}
<section class="card card-measure" aria-labelledby="h-flow-add">
<h2 id="h-flow-add">${titled(k.form.addStep)}</h2>
${
  graph.steps.length < MAX_STEPS
    ? html`<div class="field"><label for="flow-add-type">${k.form.addType}</label><select id="flow-add-type" name="add_type">${ADDABLE.map((x) => opt(x, k.types[x], "message"))}</select></div>
${foot(html`<button type="submit" class="btn" name="do" value="add">${k.form.addSubmit}</button>`)}`
    : html`<p class="hint">${fill(k.editor.full, { n: MAX_STEPS })}</p>`
}
</section>
<div class="card card-measure flow-form-foot">
<p class="hint">${k.editor.publishHint}</p>
${foot(html`${hasDraft ? askTrigger(discard, { label: k.discard, cls: "btn btn-danger" }) : ""}<button type="submit" class="btn" name="do" value="save">${k.form.save}</button><button type="submit" class="btn btn-primary" name="do" value="publish">${k.editor.publish}</button>`)}
</div>
</form>
${dels.map((d) => askDialog(d, csrf))}
${hasDraft ? askDialog(discard, csrf) : ""}`,
  });
}

// ---------- contacts ----------

// A contact's tags as chips, each with a button that takes it off, and a field that adds one: an existing tag from
// the list or a new one. Plain forms, so they work without the page's script. `back`: the page to come back to.
export function tagEditor({ contact: c, tags, allTags, csrf, back, headingId = "h-tags" }) {
  const k = t.contacts;
  const listId = `tag-names-${c.id}`;
  return html`<div class="tag-editor">
<p class="hint" id="${headingId}-hint">${fill(k.tagsHint, { max: MAX_CONTACT_TAGS, total: MAX_TAGS })}</p>
${
  tags.length
    ? html`<ul class="tag-chips" aria-label="${k.tags}">${tags.map(
        (tag) => html`<li class="tag-chip">${icon("tag", 18)}<span class="tag-name">${tag.name}</span><form method="post" action="${BASE}/contacts/${c.id}/tags/${tag.id}/remove">${csrfField(csrf)}<input type="hidden" name="back" value="${back}"><button type="submit" class="tag-remove"><span class="sr-only">${fill(k.tagRemove, { name: tag.name })}</span>${icon("close", 18)}</button></form></li>`,
      )}</ul>`
    : html`<p class="muted">${k.noTags}</p>`
}
${
  tags.length < MAX_CONTACT_TAGS
    ? html`<form method="post" action="${BASE}/contacts/${c.id}/tags" class="tag-add">
${csrfField(csrf)}<input type="hidden" name="back" value="${back}">
<div class="field">
<label for="tag-new-${c.id}">${k.tagLabel}</label>
<input type="text" id="tag-new-${c.id}" name="tag" list="${listId}" maxlength="${TAG_MAX}" required autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="tag-new-${c.id}-hint">
<span id="tag-new-${c.id}-hint" class="hint">${fill(k.tagHint, { n: TAG_MAX })}</span>
<datalist id="${listId}">${allTags.filter((x) => !tags.some((y) => y.id === x.id)).map((x) => html`<option value="${x.name}"></option>`)}</datalist>
</div>
<button type="submit" class="btn">${btnContent(k.tagAdd, "tag")}</button>
</form>`
    : ""
}
</div>`;
}

const chips = (tags) => (tags.length ? html`<span class="chips">${tags.map((x) => html`<span class="chip">${x.name}</span>`)}</span>` : html`<span class="muted">${t.contacts.noTags}</span>`);
const reachedBy = (list, rules) =>
  list.length
    ? html`${list.map((r, i) => html`${i ? ", " : ""}${rules.has(r.ruleId) ? html`<a href="${BASE}/automations/${r.ruleId}">${rules.get(r.ruleId)}</a>` : fill(t.contacts.goneRule, { name: r.rule })}`)}`
    : html`<span class="muted">${t.contacts.noAutomations}</span>`;

// The contacts: search by username, filter by tag and by automation, 25 a page. `rules`: Map id -> name of the
// automations there are now. `tags`: every tag with its count. `keep`: { days, tagged } of the retention.
export function contactsPage({ csrf, dryRun, me = null, contacts, tagsOf, automationsOf, accounts, rules, tags, filters, keep, page: n = 1, pages = 1, total = 0, per = 25, flash = null, error = null }) {
  const k = t.contacts;
  const admin = me?.role === "admin";
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const href = (p, f = filters) => {
    const u = new URLSearchParams();
    for (const key of ["q", "tag", "rule"]) if (f[key] != null && f[key] !== "") u.set(key, f[key]);
    if (p > 1) u.set("page", p);
    return `${BASE}/contacts${u.size ? `?${u}` : ""}`;
  };
  const filtered = ["q", "tag", "rule"].some((key) => filters[key] != null && filters[key] !== "");
  const opt = (value, label, current) => html`<option value="${value}"${attr("selected", String(current ?? "") === String(value))}>${label}</option>`;
  const exportAsk = asks.exportContacts(filters);
  const rows = contacts.map((c) => [
    cell(html`<a href="${BASE}/contacts/${c.id}">${shortContactName(c)}</a>${c.simulated ? html` ${badge("dry_run", t.inbox.simulatedBadge)}` : ""}`, "", true),
    cell(byId.has(c.account_id) ? accountName(byId.get(c.account_id)) : c.account_id, "nowrap"),
    cell(when(c.first_at), "nowrap"),
    cell(when(c.last_at), "nowrap"),
    cell(fill(k.counts, { in: num(c.msgs_in), out: num(c.msgs_out) }), "nowrap"),
    cell(reachedBy(automationsOf.get(c.id) ?? [], rules)),
    cell(chips(tagsOf.get(c.id) ?? [])),
  ]);
  const tagRow = (tag) => html`<li class="tag-chip">${icon("tag", 18)}<a class="tag-name" href="${href(1, { ...filters, tag: tag.id })}">${tag.name}</a><span class="muted tag-uses">${fill(tag.contacts === 1 ? k.tagUsesOne : k.tagUses, { n: num(tag.contacts) })}</span>${
    admin ? askTrigger(asks.deleteTag(tag), { label: k.tagDelete, iconName: "trash", row: tag.name, cls: "btn btn-danger tag-delete" }) : ""
  }</li>`;
  return page({
    title: k.title,
    nav: "contacts",
    csrf,
    dryRun,
    me,
    flash,
    error,
    body: html`<p class="hint">${fill(k.stored, { days: keep.days })}${keep.tagged > keep.days ? ` ${fill(k.storedTagged, { days: keep.tagged })}` : ""}${admin ? ` ${k.storedWhere}` : ""}</p>
<search>
<form method="get" action="${BASE}/contacts" class="filters filters-wide" aria-label="${k.filters}">
<div class="field"><label for="c-q">${k.search}</label>
<input type="search" id="c-q" name="q" value="${filters.q ?? ""}" maxlength="64" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false"></div>
<div class="field"><label for="c-tag">${k.tag}</label>
<select id="c-tag" name="tag">${opt("", t.log.any, filters.tag)}${tags.map((x) => opt(x.id, x.name, filters.tag))}</select></div>
<div class="field"><label for="c-rule">${k.rule}</label>
<select id="c-rule" name="rule">${opt("", t.log.any, filters.rule)}${[...rules].map(([id, name]) => opt(id, name, filters.rule))}</select></div>
${foot(html`${filtered ? html`<a class="btn" href="${BASE}/contacts">${t.log.clear}</a>` : ""}<button type="submit" class="btn btn-primary">${t.log.apply}</button>`)}
</form>
</search>
<div class="list-head"><p class="muted" role="status">${fill(total === 1 ? k.totalOne : k.total, { n: num(total) })}</p>${admin && total > 0 ? html`<p>${askTrigger(exportAsk, { label: k.export, cls: "btn" })}</p>` : ""}</div>
${admin && total > 0 ? askDialog(exportAsk, csrf) : ""}
${
  contacts.length
    ? dataTable({ id: "cap-contacts", caption: k.caption, cols: [k.contact, k.account, k.firstAt, k.lastAt, k.messages, k.automations, k.tags], rows })
    : html`<p class="empty">${filtered ? k.none : k.noneYet}</p>`
}
${pager({ label: k.pages, page: n, pages, total, per, href })}
<section class="card" aria-labelledby="h-all-tags">
<h2 id="h-all-tags">${titled(k.allTags)}</h2>
${tags.length ? html`<p class="hint">${fill(k.allTagsCount, { n: tags.length, max: MAX_TAGS })}</p><ul class="tag-chips tag-list">${tags.map(tagRow)}</ul>` : html`<p class="muted">${k.allTagsNone}</p>`}
${admin ? tags.map((x) => askDialog(asks.deleteTag(x), csrf)) : ""}
</section>`,
  });
}

// One contact: what is kept about them, their tags, and the way to the conversation. The card and the tags share the
// page's column, side by side where there is room, as the summary's cards do; the danger zone is a form card.
export function contactPage({ csrf, dryRun, me = null, contact: c, account, counts, automations, rules, tags, allTags, flash = null, error = null }) {
  const k = t.contacts;
  const admin = me?.role === "admin";
  const del = asks.deleteContactRecord(c);
  return page({
    title: contactName(c),
    nav: "contacts",
    csrf,
    dryRun,
    me,
    flash,
    error,
    body: html`<p class="back-link back-always"><a href="${BASE}/contacts">${icon("sidebarFold", 18)}<span>${k.back}</span></a></p>
<div class="dash-pair contact-pair">
<section class="card" aria-labelledby="h-person">
<h2 id="h-person">${titled(k.card, c.simulated ? html` ${badge("dry_run", t.inbox.simulatedBadge)}` : "")}</h2>
<dl class="facts">
<div><dt>${k.account}</dt><dd>${account ? accountName(account) : c.account_id}</dd></div>
<div><dt>${k.firstAt}</dt><dd>${when(c.first_at)}</dd></div>
<div><dt>${k.lastAt}</dt><dd>${when(c.last_at)}</dd></div>
<div><dt>${k.msgsIn}</dt><dd>${num(counts.in)}</dd></div>
<div><dt>${k.msgsOut}</dt><dd>${num(counts.out)}</dd></div>
<div><dt>${k.reachedBy}</dt><dd>${reachedBy(automations, rules)}</dd></div>
</dl>
${foot(html`<a class="btn btn-primary" href="${BASE}/inbox/${c.id}">${btnContent(k.conversation, "inbox")}</a>`)}
</section>
<section class="card" aria-labelledby="h-tags">
<h2 id="h-tags">${titled(k.tags)}</h2>
${tagEditor({ contact: c, tags, allTags, csrf, back: `${BASE}/contacts/${c.id}` })}
</section>
</div>
${
  admin
    ? html`<section class="card card-danger card-measure" aria-labelledby="h-person-delete">
<h2 id="h-person-delete" class="with-icon">${dangerTitled(k.delete)}</h2>
<p>${k.deleteBody}</p>
${foot(askTrigger(del, { label: k.delete, cls: "btn btn-danger" }))}
${askDialog(del, csrf)}
</section>`
    : ""
}`,
  });
}

// ---------- settings and my account ----------

// One labelled input with its hint and its error wired for screen readers.
function input({ id, name = id, label, type = "text", value = "", hint = null, error = null, extra = "", required = false }) {
  const ids = [hint ? `${id}-hint` : "", error ? `err-${id}` : ""].filter(Boolean).join(" ");
  return html`<div class="field">
<label for="${id}">${label}${required ? html` <span aria-hidden="true">*</span>` : ""}</label>
<input type="${type}" id="${id}" name="${name}" value="${value}"${attr("required", required)}${raw(extra)}${ids ? raw(` aria-describedby="${ids}"`) : ""}${error ? raw(' aria-invalid="true"') : ""}>
${hint ? html`<span id="${id}-hint" class="hint">${hint}</span>` : ""}${error ? html`<span id="err-${id}" class="field-error">${error}</span>` : ""}
</div>`;
}
const NO_FILL = ' autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false"';
// A secret is never sent back to the page: the field is empty and says whether one is stored.
// One that is stored can be cleared: a button that asks first (its dialog goes after the form, `ask`).
function secretInput({ id, label, state, hint = "", error = null, ask = null }) {
  const stored = state?.configured ? `${fill(t.settings.secretSet, { hint: state.hint })} ${t.settings.secretKeep}` : t.settings.secretNone;
  return html`${input({ id, label, type: "password", hint: `${hint} ${stored}`.trim(), error, extra: NO_FILL })}${
    ask ? html`<p class="clear-secret">${askTrigger(ask, { label: t.settings.clear, row: label })}</p>` : ""
  }`;
}

// The values a Ajustes form shows: what was typed when it came back with errors, else what is saved.
const typedOr = (values, typed) => (key) => typed[key] ?? values[key].value ?? "";

// Ajustes · General: dry run, how fast it sends, the panel's language, and where the encryption key lives.
export function settingsPage({ csrf, dryRun, me = null, proxyWarning = false, address = null, values, keySource, refused = null, errors = {}, typed = {}, flash = null, error = null }) {
  const v = typedOr(values, typed);
  const s = t.settings;
  const dryOn = Boolean(values.dryRun.value);
  const dryAsk = asks.dryRunOff(values);
  const lang = v("language");
  return settingsTab("general", {
    csrf,
    dryRun,
    me,
    flash,
    error,
    body: html`${proxyWarning ? html`<p class="notice notice-error" role="alert">${s.proxyWarning}</p>` : ""}<section id="dry-run" class="card card-measure">
<h2>${titled(s.behaviour.dryRun, html` ${dryOn ? badge("dry_run", s.errors.on) : badge("off", s.errors.off)}`)}</h2>
<p>${dryOn ? s.behaviour.dryRunOn : s.behaviour.dryRunOff}</p>
${foot(
  dryOn
    ? askTrigger(dryAsk, { label: s.behaviour.dryRunStop })
    : html`<form method="post" action="${BASE}/settings/behaviour">${csrfField(csrf)}<input type="hidden" name="dryRun" value="1"><button type="submit" class="btn btn-primary">${s.behaviour.dryRunStart}</button></form>`,
)}
${dryOn ? askDialog(dryAsk, csrf) : ""}
</section>

<section id="behaviour" class="card card-measure">
<h2>${titled(s.behaviour.title)}</h2>
<form method="post" action="${BASE}/settings/behaviour" class="form">
${csrfField(csrf)}
${input({ id: "hourlyBudget", label: s.behaviour.hourlyBudget, type: "number", value: v("hourlyBudget"), hint: s.behaviour.hourlyBudgetHint, error: errors.hourlyBudget, extra: ' min="1" max="750" step="1" inputmode="numeric"', required: true })}
${input({ id: "personDailyCap", label: s.behaviour.personDailyCap, type: "number", value: v("personDailyCap"), hint: s.behaviour.personDailyCapHint, error: errors.personDailyCap, extra: ' min="1" max="100" step="1" inputmode="numeric"', required: true })}
${foot(html`<button type="submit" class="btn btn-primary">${s.save}</button>`)}
</form>
</section>

<section id="over-limit" class="card card-measure" aria-labelledby="h-over-limit">
<h2 id="h-over-limit">${titled(s.overLimit.title)}</h2>
<p>${s.overLimit.intro}</p>
<form method="post" action="${BASE}/settings/behaviour" class="form">
${csrfField(csrf)}
${input({ id: "overLimitMinutes", label: s.overLimit.minutes, type: "number", value: v("overLimitMinutes"), hint: s.overLimit.minutesHint, error: errors.overLimitMinutes, extra: ' min="5" max="1440" step="1" inputmode="numeric"', required: true })}
${input({ id: "publicReplyBudget", label: s.overLimit.budget, type: "number", value: v("publicReplyBudget"), hint: s.overLimit.budgetHint, error: errors.publicReplyBudget, extra: ' min="1" max="200" step="1" inputmode="numeric"', required: true })}
${foot(html`<button type="submit" class="btn btn-primary">${s.save}</button>`)}
</form>
</section>

<section id="app-sync" class="card card-measure" aria-labelledby="h-app-sync">
<h2 id="h-app-sync">${titled(s.appSync.title, html` ${values.appSync.value !== false ? badge("on", s.errors.on) : badge("off", s.errors.off)}`)}</h2>
<p>${values.appSync.value !== false ? fill(s.appSync.on, { minutes: String(Number(values.appSyncMinutes.value) || 5) }) : s.appSync.off}</p>
<p class="hint">${s.appSync.help}</p>
${
  values.appSync.value !== false
    ? html`<form method="post" action="${BASE}/settings/behaviour" class="form">
${csrfField(csrf)}
${input({ id: "appSyncMinutes", label: s.appSync.minutes, type: "number", value: v("appSyncMinutes") || "5", hint: s.appSync.minutesHint, error: errors.appSyncMinutes, extra: ' min="2" max="60" step="1" inputmode="numeric"', required: true })}
${foot(html`<button type="submit" class="btn btn-primary">${s.save}</button>`)}
</form>`
    : ""
}
${foot(html`<form method="post" action="${BASE}/settings/behaviour">${csrfField(csrf)}<input type="hidden" name="appSync" value="${values.appSync.value !== false ? "0" : "1"}"><button type="submit" class="btn${values.appSync.value !== false ? "" : " btn-primary"}">${values.appSync.value !== false ? s.appSync.turnOff : s.appSync.turnOn}</button></form>`)}
</section>

<section id="human-agent" class="card card-measure" aria-labelledby="h-human-agent">
<h2 id="h-human-agent">${titled(s.humanAgent.title, html` ${values.humanAgent.value ? badge("on", s.errors.on) : badge("off", s.errors.off)}`)}</h2>
${refused && !values.humanAgent.value ? html`<p class="notice notice-error">${raw(fill(esc(s.humanAgent.refused), { when: when(refused.at), error: esc(refused.error) }))}</p>` : ""}
<p>${values.humanAgent.value ? s.humanAgent.on : s.humanAgent.off}</p>
<p class="hint">${s.humanAgent.help}</p>
${foot(html`<form method="post" action="${BASE}/settings/behaviour">${csrfField(csrf)}<input type="hidden" name="humanAgent" value="${values.humanAgent.value ? "0" : "1"}"><button type="submit" class="btn${values.humanAgent.value ? "" : " btn-primary"}">${values.humanAgent.value ? s.humanAgent.turnOff : s.humanAgent.turnOn}</button></form>`)}
</section>

<section id="session" class="card card-measure" aria-labelledby="h-session">
<h2 id="h-session">${titled(s.session.title)}</h2>
<form method="post" action="${BASE}/settings/behaviour" class="form">
${csrfField(csrf)}
${input({ id: "sessionIdleMinutes", label: s.session.idle, type: "number", value: v("sessionIdleMinutes"), hint: s.session.idleHint, error: errors.sessionIdleMinutes, extra: ' min="5" max="720" step="1" inputmode="numeric"', required: true })}
${foot(html`<button type="submit" class="btn btn-primary">${s.save}</button>`)}
</form>
</section>

<section id="language" class="card card-measure">
<h2>${titled(s.language.title)}</h2>
<form method="post" action="${BASE}/settings/behaviour" class="form">
${csrfField(csrf)}
<div class="field">
<label for="language-default">${s.language.label}</label>
<select id="language-default" name="language" aria-describedby="language-default-hint">${Object.entries(t.langNames).map(([code, name]) => html`<option value="${code}" lang="${code}"${attr("selected", lang === code)}>${name}</option>`)}</select>
<span id="language-default-hint" class="hint">${s.language.hint}</span>
</div>
${foot(html`<button type="submit" class="btn btn-primary">${s.save}</button>`)}
</form>
</section>

<section class="card card-measure" aria-labelledby="h-key">
<h2 id="h-key">${titled(s.key.title)}</h2>
<p${keySource === "file" ? raw(' class="notice notice-warn"') : ""}>${s.key[keySource] ?? s.key.env}</p>
<p class="hint">${s.envOnly}</p>
</section>
${
  address
    ? html`
<section id="address" class="card card-measure" aria-labelledby="h-address">
<h2 id="h-address">${titled(s.address.title)}</h2>
<p>${s.address.seen} <strong class="mono">${address.ip}</strong></p>
<p>${fill(s.address.from[address.source] ?? s.address.from.connection, { header: address.header ?? "", hop: String(address.hop ?? 1) })}</p>
<p class="hint">${s.address.hint}</p>
</section>`
    : ""
}`,
  });
}

// Ajustes · Apps de Meta.
export function settingsAppsPage({ csrf, dryRun, me = null, apps, webhookUrl, flash = null, error = null }) {
  const appRows = apps.map((a) => [
    cell(a.name, "", true),
    cell(a.appId, "mono"),
    cell(num(a.accounts)),
    cell(
      html`<div class="row-actions"><a class="btn btn-icon" href="${BASE}/settings/apps/${a.id}">${btnContent(t.apps.edit, "edit", a.name)}</a>${askTrigger(asks.removeApp(a), { label: t.apps.remove, iconName: "trash", row: a.name })}</div>
${askDialog(asks.removeApp(a), csrf)}`,
      ACTIONS,
    ),
  ]);
  return settingsTab("apps", {
    csrf,
    dryRun,
    me,
    flash,
    error,
    body: html`<section id="apps" class="card">
<h2 id="h-apps">${titled(t.apps.title)}</h2>
<p>${t.apps.intro}</p>
${
  apps.length
    ? dataTable({ id: "cap-apps", caption: t.apps.title, cols: [t.apps.name, t.apps.appId, t.apps.accounts, t.apps.actions], rows: appRows })
    : html`<p class="notice notice-warn">${t.apps.none}</p>`
}
${foot(html`<a class="btn btn-primary" href="${BASE}/settings/apps/new">${t.apps.add}</a>`)}
</section>
${apps.map((a) => webhookCard(a, webhookUrl, csrf))}`,
  });
}

// A copy button for the text of another element, or (`url`) for a value the server gives only when asked (a secret
// that is never in the page). The bubble next to it is the live region that says it worked.
const copyButton = (target, row, url = null) =>
  html`<span class="copy"><button type="button" class="btn btn-icon copy-button" command="--copy" commandfor="${target}"${url ? raw(` data-copy-url="${esc(url)}"`) : ""} data-copied-text="${t.apps.webhook.copied}" data-failed-text="${t.apps.webhook.copyFailed}">${btnContent(t.apps.webhook.copy, "copy", row)}</button><span class="tip" role="status"></span></span>`;

// One app's webhook: what to paste in Meta, what Meta has (the last check) and the buttons that check and set it.
function webhookCard(a, url, csrf) {
  const w = t.apps.webhook;
  const c = a.check;
  const ask = url ? asks.setWebhook(a, url) : null;
  const list = (names) => (names.length ? html`<ul class="field-list">${names.map((n) => html`<li class="mono">${n}</li>`)}</ul>` : html`<p class="muted">${w.none}</p>`);
  const status = !c
    ? ""
    : !c.ok
      ? html`<p class="notice notice-error">${fill(w.checkFailed, { error: c.error })}</p>`
      : html`<div class="webhook-status">
<p class="muted">${raw(fill(esc(w.checkedAt), { when: when(c.at) }))}</p>
${!c.found ? html`<p class="notice notice-error">${w.notFound}</p>` : ""}
${c.found && !c.sameUrl ? html`<p class="notice notice-error">${fill(w.otherUrl, { url: c.callbackUrl ?? "" })}</p>` : ""}
${c.found && !c.active ? html`<p class="notice notice-error">${w.inactive}</p>` : ""}
${c.found ? html`<h4>${w.active}</h4>${list(c.fields)}${c.missing.length ? html`<h4>${w.missing}</h4>${list(c.missing)}` : html`<p>${badge("on", w.allThere)}</p>`}` : ""}
${c.found && c.extrasMissing?.length ? html`<h4>${w.extrasMissing}</h4>${list(c.extrasMissing)}<p class="hint">${w.extrasHint}</p>` : ""}
</div>`;
  return html`<section id="webhook-${a.id}" class="card card-measure" aria-labelledby="h-webhook-${a.id}">
<h2 id="h-webhook-${a.id}">${titled(fill(w.title, { name: a.name }))}</h2>
<p>${w.intro}</p>
${
  url
    ? html`<dl class="facts facts-stack">
<div><dt>${w.url}</dt><dd class="copy-row"><span id="webhook-url-${a.id}" class="mono url">${url}</span>${copyButton(`webhook-url-${a.id}`, w.url)}</dd></div>
<div><dt>${w.token}</dt><dd class="copy-row"><span id="webhook-token-${a.id}" class="mono">${fill(w.tokenMasked, { hint: a.verifyHint ?? "" })}</span>${copyButton(`webhook-token-${a.id}`, w.token, `${BASE}/settings/apps/${a.id}/verify-token`)}</dd></div>
</dl>`
    : html`<p class="notice notice-warn">${w.noUrl}</p>`
}
<h3>${w.fields}</h3>
${list(a.needed)}
<p class="hint">${w.echoes}</p>
<p>${a.verifiedAt ? raw(fill(esc(w.verified), { when: when(a.verifiedAt) })) : w.notVerified} ${a.lastDelivery ? raw(fill(esc(w.lastDelivery), { when: when(a.lastDelivery) })) : w.noDelivery}</p>
${status}
${foot(html`<form method="post" action="${BASE}/settings/apps/${a.id}/webhook/check">${csrfField(csrf)}<button type="submit" class="btn">${btnContent(w.check, null, a.name)}</button></form>${ask ? askTrigger(ask, { label: w.configure, row: a.name, cls: "btn btn-primary" }) : ""}`)}
${ask ? askDialog(ask, csrf) : ""}
</section>`;
}

// Ajustes · Avisos: outgoing notifications and error reporting.
export function settingsNotifyPage({ csrf, dryRun, me = null, https = true, values, reporting, errors = {}, typed = {}, flash = null, error = null }) {
  const v = typedOr(values, typed);
  const s = t.settings;
  const clear = Object.fromEntries(Object.keys(SECRETS).map((k) => [k, asks.clearSecret(values, k)]));
  return settingsTab("notify", {
    csrf,
    dryRun,
    me,
    flash,
    error,
    body: html`<section id="notify" class="card card-measure">
<h2>${titled(s.notify.title)}</h2>
<p>${s.notify.intro}</p>
<form method="post" action="${BASE}/settings/notify" class="form">
${csrfField(csrf)}
${input({ id: "notifyWebhookUrl", label: s.notify.webhookUrl, type: "url", value: v("notifyWebhookUrl"), hint: s.notify.webhookUrlHint, error: errors.notifyWebhookUrl, extra: NO_FILL })}
${secretInput({ id: "notifyWebhookSecret", label: s.notify.webhookSecret, state: values.notifyWebhookSecret, hint: s.notify.webhookSecretHint, error: errors.notifyWebhookSecret, ask: clear.notifyWebhookSecret })}
${secretInput({ id: "telegramBotToken", label: s.notify.telegramToken, state: values.telegramBotToken, error: errors.telegramBotToken, ask: clear.telegramBotToken })}
${input({ id: "telegramChatId", label: s.notify.telegramChat, value: v("telegramChatId"), hint: s.notify.telegramChatHint, error: errors.telegramChatId, extra: NO_FILL })}
${foot(html`<button type="submit" class="btn btn-primary">${s.save}</button>`)}
</form>
${[clear.notifyWebhookSecret, clear.telegramBotToken].filter(Boolean).map((a) => askDialog(a, csrf))}
</section>

<section id="browser-notifications" class="card card-measure" aria-labelledby="h-browser-notifications">
<h2 id="h-browser-notifications">${titled(t.push.title)}</h2>
<p>${t.push.settingsBody}</p>
${https ? "" : html`<p class="notice notice-warn">${t.push.settingsNoHttps}</p>`}
${foot(html`<a class="btn" href="${BASE}/account#notifications">${t.push.settingsLink}</a>`)}
</section>

<section id="errors" class="card card-measure">
<h2>${titled(s.errors.title, html` ${reporting ? badge("on", s.errors.on) : badge("off", s.errors.off)}`)}</h2>
<p>${s.errors.intro}</p>
<form id="errors-form" method="post" action="${BASE}/settings/errors" class="form">
${csrfField(csrf)}
${secretInput({ id: "errorDsn", label: s.errors.dsn, state: values.errorDsn, hint: s.errors.dsnHint, error: errors.errorDsn, ask: clear.errorDsn })}
</form>
${foot(html`${reporting ? html`<form method="post" action="${BASE}/settings/errors/test">${csrfField(csrf)}<button type="submit" class="btn">${s.errors.test}</button></form>` : ""}<button type="submit" form="errors-form" class="btn btn-primary">${s.save}</button>`)}
${clear.errorDsn ? askDialog(clear.errorDsn, csrf) : ""}
</section>`,
  });
}

// Ajustes · Registro: how long the log keeps what it shows.
export function settingsLogPage({ csrf, dryRun, me = null, values, errors = {}, typed = {}, flash = null, error = null }) {
  const v = typedOr(values, typed);
  const s = t.settings;
  return settingsTab("log", {
    csrf,
    dryRun,
    me,
    flash,
    error,
    body: html`<section id="retention" class="card card-measure">
<h2>${titled(s.tabs.log)}</h2>
<form method="post" action="${BASE}/settings/behaviour" class="form">
${csrfField(csrf)}
${input({ id: "retentionDays", label: s.behaviour.retentionDays, type: "number", value: v("retentionDays"), hint: fill(s.behaviour.retentionDaysHint, { dedup: DEDUP_DAYS }), error: errors.retentionDays, extra: ' min="1" max="3650" step="1" inputmode="numeric"', required: true })}
${input({ id: "conversationDays", label: s.behaviour.conversationDays, type: "number", value: v("conversationDays"), hint: s.behaviour.conversationDaysHint, error: errors.conversationDays, extra: ' min="1" max="3650" step="1" inputmode="numeric"', required: true })}
${input({ id: "taggedContactDays", label: s.behaviour.taggedContactDays, type: "number", value: v("taggedContactDays") === "" ? 0 : v("taggedContactDays"), hint: s.behaviour.taggedContactDaysHint, error: errors.taggedContactDays, extra: ` min="0" max="${TAGGED_DAYS_MAX}" step="1" inputmode="numeric"`, required: true })}
${input({ id: "linkDays", label: s.behaviour.linkDays, type: "number", value: v("linkDays"), hint: s.behaviour.linkDaysHint, error: errors.linkDays, extra: ' min="7" max="3650" step="1" inputmode="numeric"', required: true })}
${foot(html`<button type="submit" class="btn btn-primary">${s.save}</button>`)}
</form>
</section>`,
  });
}

// Ajustes · Historial: what was changed, by whom and from where, for the whole installation.
export function historyPage({ csrf, dryRun, me = null, events, page: n = 1, pages = 1, total = events.length, per = 25 }) {
  const s = t.security;
  // A role is kept as its key ("admin") and shown in the reader's language; older entries kept the words.
  const args = (e) => ({ ...e.args, ...(e.args?.role ? { role: t.users.roles[e.args.role] ?? e.args.role } : {}) });
  return settingsTab("history", {
    csrf,
    dryRun,
    me,
    body: html`<section id="history" class="card">
<h2 id="h-history">${titled(s.historyTitle)}</h2>
<p class="hint">${fill(s.historyNote, { days: EVENT_DAYS, max: num(EVENT_MAX), noisy: num(EVENT_NOISY_MAX) })}</p>
${
  events.length
    ? dataTable({
        id: "cap-history",
        caption: s.historyTitle,
        cols: [s.when, s.who, s.what, s.from],
        rows: events.map((e) => [
          cell(when(e.at), "nowrap"),
          cell(e.username ?? html`<span class="muted">${e.ip ? s.nobody : s.system}</span>`),
          cell(fill(t.events[e.kind] ?? e.kind, args(e))),
          cell(e.ip ?? html`<span class="muted">${s.system}</span>`, "mono"),
        ]),
      })
    : html`<p class="empty">${s.historyNone}</p>`
}
${pager({ label: s.historyPages, page: n, pages, total, per, href: (k) => `${BASE}/settings/history${k > 1 ? `?page=${k}` : ""}` })}
</section>`,
  });
}

export function appFormPage({ csrf, dryRun, me = null, app, errors = {}, isNew, webhookUrl, callbackUrl }) {
  const a = t.apps;
  const keep = isNew ? "" : ` ${t.settings.secretKeep}`;
  return page({
    title: isNew ? a.newTitle : fill(a.editTitle, { name: app.name }),
    nav: "settings",
    before: settingsTabs("apps", true),
    csrf,
    dryRun,
    me,
    error: Object.keys(errors).length ? t.settings.notSaved : null,
    body: html`<form method="post" action="${isNew ? `${BASE}/settings/apps` : `${BASE}/settings/apps/${app.id}`}" class="card card-measure form">
${csrfField(csrf)}
${input({ id: "name", label: a.name, value: app.name, hint: a.nameHint, error: errors.name, extra: ' maxlength="60" autocomplete="off"', required: true })}
${input({ id: "app_id", label: a.appId, value: app.appId, hint: a.appIdHint, error: errors.appId, extra: ` inputmode="numeric" pattern="[0-9]+"${NO_FILL}`, required: true })}
${input({ id: "app_secret", label: a.appSecret, type: "password", hint: a.appSecretHint + keep, error: errors.appSecret, extra: NO_FILL, required: isNew })}
${input({ id: "verify_token", label: a.verifyToken, type: "password", hint: a.verifyTokenHint + keep, error: errors.verifyToken, extra: NO_FILL, required: isNew })}
${input({ id: "login_config_id", label: a.loginConfigId, value: app.loginConfigId, hint: a.loginConfigIdHint, error: errors.loginConfigId, extra: ` inputmode="numeric" pattern="[0-9]*"${NO_FILL}` })}
${webhookUrl ? html`<p class="hint">${fill(a.inMeta, { webhook: webhookUrl, callback: callbackUrl })}</p>` : ""}
${foot(html`<a class="btn" href="${BASE}/settings/apps">${a.back}</a>
<button type="submit" class="btn btn-primary">${isNew ? a.create : a.save}</button>`)}
</form>`,
  });
}

const CODE = ' class="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" maxlength="7"';

// The language and theme of this user. The language may follow the installation's; the theme may follow the device,
// and then says which one the device asks for now (CSS shows the right words, with no script).
function preferences(csrf, prefs, defaultLang) {
  const s = t.security;
  const themeChoice = (value) => html`<label class="check"><input type="radio" name="theme" value="${value}"${attr("checked", (prefs.theme ?? "auto") === value)}><span>${s.themes[value]}${
    value === "auto" ? html` <span class="muted now-light">(${s.themeNow.light})</span><span class="muted now-dark">(${s.themeNow.dark})</span>` : ""
  }</span></label>`;
  return html`<section id="preferences" class="card card-measure">
<h2>${titled(s.prefsTitle)}</h2>
<form method="post" action="${BASE}/account/preferences" class="form" data-live-theme data-saved="${s.themeSaved}" data-failed="${s.themeFailed}">
${csrfField(csrf)}
<div class="field">
<label for="pref-lang">${s.language}</label>
<select id="pref-lang" name="lang">
<option value=""${attr("selected", !prefs.lang)}>${fill(s.languageDefault, { name: t.langNames[defaultLang] ?? defaultLang })}</option>
${Object.entries(t.langNames).map(([code, name]) => html`<option value="${code}" lang="${code}"${attr("selected", prefs.lang === code)}>${name}</option>`)}
</select>
</div>
<fieldset class="choices">
<legend>${s.theme}</legend>
${THEMES.map(themeChoice)}
<p id="theme-hint" class="hint" hidden>${s.themeHint}</p>
</fieldset>
<p class="sr-only" role="status" data-theme-status></p>
${foot(html`<button type="submit" class="btn btn-primary">${s.prefsSubmit}</button>`)}
</form>
</section>`;
}

// Browser notifications, in Mi cuenta. The switch for this browser is the page's script's (it needs the browser's
// permission, asked only on a click): without the script the card says what is needed and still lists the browsers
// that get them, each with a way to remove it, the preview setting and a test.
function notificationsCard(csrf, n) {
  const p = t.push;
  const rows = n.browsers.map((b) => [
    cell(b.label || p.browser, "", true),
    cell(when(b.created_at), "nowrap"),
    cell(b.last_ok_at ? when(b.last_ok_at) : t.time.never, "nowrap"),
    cell(html`<div class="row-actions">${askTrigger(asks.removeBrowser(b), { label: p.remove, iconName: "trash", row: b.label || p.browser })}</div>
${askDialog(asks.removeBrowser(b), csrf)}`, ACTIONS),
  ]);
  return html`<section id="notifications" class="card card-measure" aria-labelledby="h-notifications">
<h2 id="h-notifications">${titled(p.title)}</h2>
<p>${p.intro}</p>
<p class="hint">${p.needs}</p>
${n.key ? html`<div class="push-switch" data-push data-key="${n.key}" data-mine="${(n.mine ?? []).join(" ")}" data-sw="${BASE}/sw.js" data-csrf="${csrf}" data-reload data-on-text="${p.stateOn}" data-off-text="${p.stateOff}" data-denied="${p.denied}" data-unsupported="${p.unsupported}" data-insecure="${p.insecure}" data-failed="${p.failed}" hidden>
<p class="push-state" role="status" data-push-status></p>
<p class="push-actions"><button type="button" class="btn btn-primary" data-push-on hidden>${btnContent(p.on, "bell")}</button><button type="button" class="btn" data-push-off hidden>${p.off}</button></p>
</div>` : ""}
<form method="post" action="${BASE}/account/notifications" class="form">
${csrfField(csrf)}
<div class="field"><label class="check"><input type="checkbox" name="preview" value="1" aria-describedby="push-preview-hint"${attr("checked", n.preview)}><span>${p.previewLabel}</span></label>
<p id="push-preview-hint" class="hint">${p.previewHint}</p></div>
${foot(html`<button type="submit" class="btn btn-primary">${p.previewSubmit}</button>`)}
</form>
<h3 id="h-push-browsers">${p.listTitle}</h3>
<p class="hint">${p.revokeHint}</p>
${rows.length ? dataTable({ id: "cap-push", caption: p.listTitle, cols: [p.browser, p.since, p.lastOk, t.accounts.actions], rows }) : html`<p class="empty">${p.none}</p>`}
${rows.length ? html`<form method="post" action="${BASE}/account/push/test">${csrfField(csrf)}${foot(html`<button type="submit" class="btn">${btnContent(p.test, "send")}</button>`)}</form>` : ""}
</section>`;
}

// Mi cuenta: the signed-in user's own language, theme, password, second step and sessions. Editors too.
export function accountPage({ csrf, dryRun, me = null, notifications = { key: null, preview: false, browsers: [] }, twoStep = true, sessions, currentKey, recoveryLeft, prefs = { lang: null, theme: "auto" }, defaultLang = "es", idleMinutes = 30, errors = {}, flash = null, error = null }) {
  const s = t.security;
  const sessionRows = sessions.map((x) => [
    cell(html`${x.ip ?? ""}${x.key === currentKey ? html` ${badge("on", s.thisSession)}` : ""}`, "mono"),
    cell(html`${browser(x.userAgent)}${x.rememberedUntil ? html`<div class="muted">${raw(fill(esc(s.rememberedUntil), { when: when(x.rememberedUntil) }))}</div>` : ""}`),
    cell(when(x.createdAt), "nowrap"),
    cell(when(x.lastSeen), "nowrap"),
    cell(html`<div class="row-actions">${askTrigger(asks.closeSession(x.key, x.key === currentKey), { label: s.close, iconName: "signOut", row: [x.ip, deviceLabel(x.userAgent)].filter(Boolean).join(" · ") })}</div>
${askDialog(asks.closeSession(x.key, x.key === currentKey), csrf)}`, ACTIONS),
  ]);
  const recovery = asks.newRecovery();
  const off = asks.twoStepOff();
  return page({
    title: s.title,
    nav: "account",
    csrf,
    dryRun,
    me,
    flash,
    error,
    body: html`${preferences(csrf, prefs, defaultLang)}
${notificationsCard(csrf, notifications)}

<section id="password" class="card card-measure">
<h2>${titled(s.passwordTitle)}</h2>
<form method="post" action="${BASE}/account/password" class="form">
${csrfField(csrf)}
${input({ id: "current", label: s.current, type: "password", error: errors.current, extra: ' autocomplete="current-password"', required: true })}
${input({ id: "new", label: s.new, type: "password", hint: fill(s.newHint, { min: 12 }), error: errors.new, extra: ' autocomplete="new-password" minlength="12" maxlength="256"', required: true })}
${input({ id: "confirm", label: s.confirm, type: "password", error: errors.confirm, extra: ' autocomplete="new-password" minlength="12" maxlength="256"', required: true })}
${foot(html`<button type="submit" class="btn btn-primary">${s.passwordSubmit}</button>`)}
</form>
</section>

<section id="two-step" class="group card-measure" aria-labelledby="h-two">
<div class="card">
<h2 id="h-two">${titled(s.twoTitle, html` ${twoStep ? badge("on", s.twoOn) : badge("failed", s.twoOff)}`)}</h2>
${
  twoStep
    ? html`<p>${fill(s.recoveryLeft, { n: recoveryLeft, total: 10 })}</p>
${recoveryLeft <= 3 ? html`<p class="notice notice-warn">${s.recoveryLow}</p>` : ""}`
    : html`<p class="notice notice-warn">${s.twoOffNote}</p>
<p>${s.onIntro}</p>
<form method="post" action="${BASE}/account/authenticator" class="form">
${csrfField(csrf)}
${input({ id: "replace-password", name: "password", label: s.password, type: "password", error: errors.replace, extra: ' autocomplete="current-password"', required: true })}
${foot(html`<button type="submit" class="btn btn-primary">${s.onSubmit}</button>`)}
</form>`
}
</div>
${
  twoStep
    ? html`<div class="group-grid">
<section id="recovery" class="card">
<h3 class="card-title">${titled(s.recoveryTitle)}</h3>
<p class="hint">${s.recoveryNewHint}</p>
${foot(askTrigger(recovery, { label: s.recoveryNewOpen }))}
${askDialog(recovery, csrf)}
</section>
<section id="replace" class="card">
<h3 class="card-title">${titled(s.replaceTitle)}</h3>
<p class="hint">${s.replaceHint}</p>
<form method="post" action="${BASE}/account/authenticator" class="form">
${csrfField(csrf)}
${input({ id: "replace-password", name: "password", label: s.password, type: "password", extra: ' autocomplete="current-password"', required: true })}
${input({ id: "replace-code", name: "code", label: s.code, error: errors.replace, extra: CODE, required: true })}
${foot(html`<button type="submit" class="btn btn-primary">${s.replaceSubmit}</button>`)}
</form>
</section>
</div>
<section id="danger" class="card card-danger">
<h3 class="with-icon">${dangerTitled(s.offTitle)}</h3>
<p>${s.offHint}</p>
${foot(askTrigger(off, { label: s.offOpen }))}
${askDialog(off, csrf)}
</section>`
    : ""
}
</section>

<section id="sessions" class="card">
<h2 id="h-sessions">${titled(s.sessionsTitle)}</h2>
${dataTable({ id: "cap-sessions", caption: s.sessionsTitle, cols: [s.sessionFrom, s.sessionBrowser, s.sessionStarted, s.sessionSeen, t.accounts.actions], rows: sessionRows })}
<p class="hint">${fill(s.sessionsNote, { minutes: num(idleMinutes) })}</p>
${sessions.length > 1 ? html`${foot(askTrigger(asks.closeOthers(), { label: s.closeOthers }))}${askDialog(asks.closeOthers(), csrf)}` : ""}
</section>`,
  });
}


// ---------- users ----------

export function usersPage({ csrf, dryRun, me = null, meTotp = false, users, page: n = 1, pages = 1, total = users.length, per = 50, typed = {}, errors = {}, flash = null, error = null }) {
  const u = t.users;
  const rows = users.map((x) => [
    cell(html`<a href="${BASE}/settings/users/${x.id}">${x.username}</a>${x.id === me?.id ? html` <span class="muted">(${u.you})</span>` : ""}`, "", true),
    cell(roleBadge(x.role)),
    cell(x.totp_secret ? badge("on", u.on) : badge("off", u.off)),
    cell(x.disabled ? badge("failed", u.disabled) : badge("on", u.active)),
    cell(when(x.last_login), "nowrap"),
    cell(x.sessions),
    cell(html`<div class="row-actions"><a class="btn btn-icon" href="${BASE}/settings/users/${x.id}">${btnContent(u.manage, "edit", x.username)}</a></div>`, ACTIONS),
  ]);
  return settingsTab("users", {
    csrf,
    dryRun,
    me,
    flash,
    error,
    body: html`<p>${u.intro}</p>
${dataTable({ id: "cap-users", caption: u.title, cols: [u.username, u.role, u.twoStep, u.state, u.lastLogin, u.sessions, u.actions], rows })}
${pager({ label: u.pages, page: n, pages, total, per, href: (k) => `${BASE}/settings/users${k > 1 ? `?page=${k}` : ""}` })}
<section id="add" class="card card-measure">
<h2>${titled(u.addTitle)}</h2>
<p>${u.addIntro}</p>
<form method="post" action="${BASE}/settings/users" class="form">
${csrfField(csrf)}
${input({ id: "username", label: u.username, value: typed.username ?? "", hint: u.usernameHint, error: errors.username, extra: ' autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="32"', required: true })}
<div class="field">
<label for="role">${u.role}</label>
<select id="role" name="role">${ROLE_LIST.map((r) => html`<option value="${r}"${attr("selected", (typed.role ?? "editor") === r)}>${u.roles[r]}</option>`)}</select>
</div>
${input({ id: "password", label: u.password, type: "password", hint: fill(u.passwordHint, { min: PASSWORD_MIN }), error: errors.password, extra: ` autocomplete="new-password" minlength="${PASSWORD_MIN}" maxlength="256"`, required: true })}
${input({ id: "confirm", label: u.confirm, type: "password", error: errors.confirm, extra: ` autocomplete="new-password" minlength="${PASSWORD_MIN}" maxlength="256"`, required: true })}
${proveIt("add", meTotp, errors)}
${foot(html`<button type="submit" class="btn btn-primary">${u.add}</button>`)}
</form>
</section>`,
  });
}

// One user, and what an administrator can do to them. Their own password and second step are not here when it is
// the administrator's own account: those go through Mi cuenta, with the current password.
export function userPage({ csrf, dryRun, me = null, user: x, meTotp = false, sessions = 0, now = Date.now(), flash = null, error = null }) {
  const u = t.users;
  const self = x.id === me?.id;
  const role = asks.userRole(x, meTotp);
  const pw = asks.userPassword(x, meTotp);
  const two = asks.userTwoStep(x, meTotp);
  const del = asks.userDelete(x, meTotp);
  const dis = asks.userDisable(x, meTotp);
  const ena = asks.userEnable(x, meTotp);
  return page({
    title: x.username,
    nav: "settings",
    before: settingsTabs("users", true),
    csrf,
    dryRun,
    me,
    flash,
    error,
    body: html`<section class="card card-measure">
<h2>${titled(x.username, html` ${roleBadge(x.role)}${x.disabled ? html` ${badge("failed", u.disabled)}` : ""}`)}</h2>
<dl class="facts">
<div><dt>${u.lastLogin}</dt><dd>${when(x.last_login)}</dd></div>
<div><dt>${u.sessions}</dt><dd>${sessions}</dd></div>
<div><dt>${u.twoStep}</dt><dd>${x.totp_secret ? u.on : u.off}</dd></div>
</dl>
${self ? html`<p class="notice notice-warn">${u.youNote}</p>` : ""}
</section>

<section id="role" class="card card-measure">
<h2>${titled(u.roleTitle)}</h2>
<p>${u.roleText[x.role]}</p>
${foot(askTrigger(role, { label: u.roleOpen, cls: "btn" }))}
${askDialog(role, csrf)}
</section>
${
  self
    ? ""
    : html`<div class="group-grid card-measure">
<section id="password" class="card card-measure">
<h2>${titled(u.passwordTitle)}</h2>
<p>${u.passwordIntro}</p>
${x.must_change ? html`<p class="notice notice-warn">${x.must_change_until != null && x.must_change_until < now ? u.firstExpired : raw(fill(esc(u.firstPending), { when: when(x.must_change_until) }))}</p>` : ""}
${foot(askTrigger(pw, { label: u.passwordOpen }))}
${askDialog(pw, csrf)}
</section>
<section id="two-step" class="card">
<h2>${titled(u.twoStepTitle)}</h2>
<p>${x.totp_secret ? u.twoStepOnText : u.twoStepOffText}</p>
${x.totp_secret ? html`${foot(askTrigger(two, { label: u.twoStepOpen }))}${askDialog(two, csrf)}` : ""}
</section>
</div>`
}
<section id="state" class="card card-measure">
<h2>${titled(u.stateTitle)}</h2>
<p>${x.disabled ? u.stateOffText : u.stateOnText}</p>
${foot(x.disabled ? askTrigger(ena, { label: u.enableOpen, cls: "btn btn-primary" }) : askTrigger(dis, { label: u.disableOpen }))}
${askDialog(x.disabled ? ena : dis, csrf)}
</section>

<section id="delete" class="card card-danger card-measure">
<h2 class="with-icon">${dangerTitled(u.deleteTitle)}</h2>
<p>${u.deleteIntro}</p>
${foot(askTrigger(del, { label: u.deleteOpen }))}
${askDialog(del, csrf)}
</section>`,
  });
}

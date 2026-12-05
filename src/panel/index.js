import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LANGS, t, fill, withRequest, requestContext, validLang, DEFAULT_LANG } from "./strings/index.js";
import { HUMAN_AGENT_MS, RETRY_UNSAFE, WEBHOOK_SEEN, replyTooLong, retryable, typedText } from "../inbox.js";
import { PENDING_ID } from "../accounts.js";
import { ALERT_KINDS } from "../alerts.js";
import { NEEDED, checkWebhook, configureWebhook } from "../webhooksetup.js";
import { hint } from "../secretbox.js";
import { Busy, PASSWORD_MIN, ROLES, USERNAME, cleanUsername, createAuth } from "./auth.js";
import { createUsers } from "./users.js";
import { THEMES, deviceLabel, convoView, messageView, quickRepliesPage, contactPage, contactsPage, flowEditorPage, flowError, flowFormPage, flowViewPage, inboxPage, threadPage, accountPage, accountsPage, appFormPage, asks, confirmPage, forcedPasswordPage, historyPage, homePage, userPage, usersPage, logPage, loginCodePage, loginPage, messagePage, recoveryCodesPage, ruleFormPage, ruleStartPage, rulesPage, settingsAppsPage, settingsLogPage, settingsNotifyPage, settingsPage, setupPage, simulatorPage } from "./views.js";
import { qrSvgPath } from "../qr.js";
import { byTrigger, figures, parsePeriod, topRules } from "./stats.js";
import { pageCount, pageNumber } from "./paging.js";
import { INBOX_FILTERS, MAX_CONTACT_TAGS, MAX_TAGS, NOTE_MAX, QUICK_MAX, QUICK_TITLE_MAX, TAG_MAX, dayOf } from "../store.js";
import { ADDABLE, MAX_STEPS, STEP_ID, blankStep, checkPublish, firstMessage, isSimple, normalizeGraph, removeStep, unwritten } from "../flows.js";
import { USERNAME_OK, fillUsername, filledLength } from "../username.js";
import { MAX_POSTS, MAX_WEIGHT, MEDIA_MODES, NO_KEYWORDS, canHave, POST_ID, TRIGGERS, importRules, needsKeywords, normalize } from "../rules.js";

const BASE = "/panel";
const HOUR = 60 * 60_000;
const MAX_FORM = 256 * 1024;
const PER_PAGE = 50;
const RULES_PER_PAGE = 50;
const EVENTS_PER_PAGE = 25;
const DAY = 24 * HOUR;
const YEAR_S = 365 * 24 * 60 * 60;

// Who may open what, checked before any page runs, for GET and POST alike. A request that matches no line here is
// for administrators only, so a page added later without a line is closed to editors until somebody opens it on
// purpose. `sample` is a path the tests use to try each line.
export const ACCESS = [
  { method: "POST", path: /^\/logout$/, role: "editor", sample: "/logout" },
  { method: "GET", path: /^\/(login|login\/code|setup|password)$/, role: "editor", sample: "/login" },
  { method: "GET", path: /^\/$/, role: "editor", sample: "/" },
  // An open tab that somebody is using says so now and then (panel.js): the request itself counts as using the session.
  { method: "POST", path: /^\/session\/alive$/, role: "editor", sample: "/session/alive" },
  // Hiding the first steps in Resumen once they are all done: administrators, who are the ones who see them.
  { method: "POST", path: /^\/guide\/hide$/, role: "admin", sample: "/guide/hide" },
  { method: "GET", path: /^\/automations$/, role: "editor", sample: "/automations" },
  { method: "POST", path: /^\/automations$/, role: "editor", sample: "/automations" },
  { method: "GET", path: /^\/automations\/new$/, role: "editor", sample: "/automations/new" },
  { method: "POST", path: /^\/automations\/import$/, role: "editor", sample: "/automations/import" },
  { method: "GET", path: /^\/automations\/\d+$/, role: "editor", sample: "/automations/1" },
  { method: "POST", path: /^\/automations\/\d+$/, role: "editor", sample: "/automations/1" },
  // A copy opens the form (nothing is stored until it is sent). Archiving and restoring are for editors too; deleting
  // for good, only from the archive, is for administrators.
  { method: "GET", path: /^\/automations\/\d+\/duplicate$/, role: "editor", sample: "/automations/1/duplicate" },
  { method: "POST", path: /^\/automations\/\d+\/(toggle|archive|restore)$/, role: "editor", sample: "/automations/1/toggle" },
  { method: "GET", path: /^\/automations\/\d+\/delete$/, role: "admin", sample: "/automations/1/delete" },
  { method: "POST", path: /^\/automations\/\d+\/delete$/, role: "admin", sample: "/automations/1/delete" },
  // Its steps: the published view, the canvas, the form, the draft the canvas saves, publishing, discarding the
  // draft and deleting a step from it. Editors too, as for the automation's form.
  { method: "GET", path: /^\/automations\/\d+\/flow(\/edit|\/form)?$/, role: "editor", sample: "/automations/1/flow" },
  { method: "POST", path: /^\/automations\/\d+\/flow\/(form|draft|publish|discard)$/, role: "editor", sample: "/automations/1/flow/draft" },
  { method: "GET", path: /^\/automations\/\d+\/flow\/discard$/, role: "editor", sample: "/automations/1/flow/discard" },
  { method: "GET", path: /^\/automations\/\d+\/flow\/steps\/s\d{1,3}\/delete$/, role: "editor", sample: "/automations/1/flow/steps/s2/delete" },
  { method: "POST", path: /^\/automations\/\d+\/flow\/steps\/s\d{1,3}\/delete$/, role: "editor", sample: "/automations/1/flow/steps/s2/delete" },
  // A code to test an automation on the real account: editors too, it sends one message to an account they control.
  { method: "POST", path: /^\/automations\/\d+\/test$/, role: "editor", sample: "/automations/1/test" },
  { method: "GET", path: /^\/log$/, role: "editor", sample: "/log" },
  // The inbox: read and reply, editors too. Deleting a contact is for administrators.
  { method: "GET", path: /^\/inbox$/, role: "editor", sample: "/inbox" },
  { method: "GET", path: /^\/inbox\/state$/, role: "editor", sample: "/inbox/state" },
  // The live updates: a stream of ids and counts for every open tab, and the list of conversations again as JSON.
  // Neither keeps a session alive. `stream`: the tests read only its headers.
  { method: "GET", path: /^\/events$/, role: "editor", sample: "/events", stream: true },
  { method: "GET", path: /^\/inbox\/rows$/, role: "editor", sample: "/inbox/rows" },
  { method: "GET", path: /^\/inbox\/\d+$/, role: "editor", sample: "/inbox/1" },
  // The open conversation's script asks for what came in since: editors read the inbox too.
  { method: "GET", path: /^\/inbox\/\d+\/messages$/, role: "editor", sample: "/inbox/1/messages" },
  // retry: a reply of the panel that failed for good, sent again (never one that may have gone out).
  { method: "POST", path: /^\/inbox\/\d+\/(reply|close|reopen|retry)$/, role: "editor", sample: "/inbox/1/reply" },
  { method: "GET", path: /^\/inbox\/\d+\/delete$/, role: "admin", sample: "/inbox/1/delete" },
  // Quick replies: the business's saved texts for the composer. Editors too: they write the same replies by hand, and
  // a saved text sends nothing by itself. Deleting one is asked first.
  { method: "GET", path: /^\/inbox\/replies$/, role: "editor", sample: "/inbox/replies" },
  { method: "POST", path: /^\/inbox\/replies$/, role: "editor", sample: "/inbox/replies" },
  { method: "POST", path: /^\/inbox\/replies\/\d+$/, role: "editor", sample: "/inbox/replies/1" },
  { method: "GET", path: /^\/inbox\/replies\/\d+\/delete$/, role: "editor", sample: "/inbox/replies/1/delete" },
  { method: "POST", path: /^\/inbox\/replies\/\d+\/delete$/, role: "editor", sample: "/inbox/replies/1/delete" },
  { method: "POST", path: /^\/inbox\/\d+\/delete$/, role: "admin", sample: "/inbox/1/delete" },
  // Contacts: read and tag, editors too. Deleting a person or a tag, and the download of the list, administrators.
  { method: "GET", path: /^\/contacts$/, role: "editor", sample: "/contacts" },
  { method: "GET", path: /^\/contacts\/\d+$/, role: "editor", sample: "/contacts/1" },
  { method: "POST", path: /^\/contacts\/\d+\/tags$/, role: "editor", sample: "/contacts/1/tags" },
  { method: "POST", path: /^\/contacts\/\d+\/tags\/\d+\/remove$/, role: "editor", sample: "/contacts/1/tags/1/remove" },
  // The internal note about a person: whoever answers them, editors too.
  { method: "POST", path: /^\/contacts\/\d+\/note$/, role: "editor", sample: "/contacts/1/note" },
  { method: "GET", path: /^\/contacts\/\d+\/delete$/, role: "admin", sample: "/contacts/1/delete" },
  { method: "POST", path: /^\/contacts\/\d+\/delete$/, role: "admin", sample: "/contacts/1/delete" },
  { method: "GET", path: /^\/contacts\/tags\/\d+\/delete$/, role: "admin", sample: "/contacts/tags/1/delete" },
  { method: "POST", path: /^\/contacts\/tags\/\d+\/delete$/, role: "admin", sample: "/contacts/tags/1/delete" },
  { method: "GET", path: /^\/contacts\/export$/, role: "admin", sample: "/contacts/export" },
  { method: "POST", path: /^\/contacts\/export$/, role: "admin", sample: "/contacts/export" },
  { method: "POST", path: /^\/simulator\/dm$/, role: "editor", sample: "/simulator/dm" },
  { method: "GET", path: /^\/simulator$/, role: "editor", sample: "/simulator" },
  { method: "POST", path: /^\/simulator$/, role: "editor", sample: "/simulator" },
  // Mi cuenta acts on the signed-in user only: every handler below takes session.userId.
  { method: "GET", path: /^\/account$/, role: "editor", sample: "/account" },
  { method: "POST", path: /^\/account\/(password|authenticator|preferences|sidebar)$/, role: "editor", sample: "/account/preferences" },
  { method: "GET", path: /^\/account\/(recovery|two-step\/off|sessions\/others)$/, role: "editor", sample: "/account/recovery" },
  { method: "POST", path: /^\/account\/(recovery|two-step\/off|sessions\/others)$/, role: "editor", sample: "/account/recovery" },
  // Browser notifications, this user's own: a browser says yes or no (the page's script, JSON), the preview setting, a
  // test, and a browser removed from the list (asked first).
  { method: "POST", path: /^\/account\/(push|push\/remove|push\/test|notifications)$/, role: "editor", sample: "/account/notifications" },
  { method: "GET", path: /^\/account\/push\/\d+\/delete$/, role: "editor", sample: "/account/push/1/delete" },
  { method: "POST", path: /^\/account\/push\/\d+\/delete$/, role: "editor", sample: "/account/push/1/delete" },
  { method: "GET", path: /^\/account\/sessions\/[0-9a-f]{16}\/delete$/, role: "editor", sample: "/account/sessions/0123456789abcdef/delete" },
  { method: "POST", path: /^\/account\/sessions\/[0-9a-f]{16}\/delete$/, role: "editor", sample: "/account/sessions/0123456789abcdef/delete" },
  // Addresses of earlier versions: a GET there only redirects to where the page is now (see MOVED).
  { method: "GET", path: /^\/(rules|security)(\/.*)?$/, role: "editor", sample: "/rules" },
  { method: "GET", path: /^\/users(\/.*)?$/, role: "admin", sample: "/users" },
  // Administrators only. Listed so the tests try each one; leaving a line out would close it all the same.
  { method: "GET", path: /^\/accounts$/, role: "admin", sample: "/accounts" },
  { method: "POST", path: /^\/accounts\/connect$/, role: "admin", sample: "/accounts/connect" },
  { method: "GET", path: /^\/accounts\/[^/]+\/delete$/, role: "admin", sample: "/accounts/1/delete" },
  { method: "POST", path: /^\/accounts\/[^/]+\/delete$/, role: "admin", sample: "/accounts/1/delete" },
  // An account subscribed to its webhook fields again.
  { method: "POST", path: /^\/accounts\/[^/]+\/subscribe$/, role: "admin", sample: "/accounts/1/subscribe" },
  // Its messages typed in the Instagram app, read back now.
  { method: "POST", path: /^\/accounts\/[^/]+\/sync$/, role: "admin", sample: "/accounts/1/sync" },
  // Ajustes and its tabs.
  { method: "GET", path: /^\/settings$/, role: "admin", sample: "/settings" },
  { method: "GET", path: /^\/settings\/(apps|notifications|log|history)$/, role: "admin", sample: "/settings/notifications" },
  { method: "POST", path: /^\/settings\/(behaviour|notify|errors)$/, role: "admin", sample: "/settings/behaviour" },
  { method: "GET", path: /^\/settings\/clear\/\w+$/, role: "admin", sample: "/settings/clear/errorDsn" },
  { method: "GET", path: /^\/settings\/dry-run-off$/, role: "admin", sample: "/settings/dry-run-off" },
  { method: "POST", path: /^\/settings\/errors\/test$/, role: "admin", sample: "/settings/errors/test" },
  { method: "GET", path: /^\/settings\/apps\/new$/, role: "admin", sample: "/settings/apps/new" },
  { method: "POST", path: /^\/settings\/apps$/, role: "admin", sample: "/settings/apps" },
  { method: "GET", path: /^\/settings\/apps\/\d+$/, role: "admin", sample: "/settings/apps/1" },
  { method: "POST", path: /^\/settings\/apps\/\d+$/, role: "admin", sample: "/settings/apps/1" },
  { method: "GET", path: /^\/settings\/apps\/\d+\/delete$/, role: "admin", sample: "/settings/apps/1/delete" },
  // An app's webhook: checked (GET /<app>/subscriptions) and set in Meta (asked first), and its verify token for the
  // copy button (JSON, never in a page).
  { method: "POST", path: /^\/settings\/apps\/\d+\/webhook\/check$/, role: "admin", sample: "/settings/apps/1/webhook/check" },
  { method: "GET", path: /^\/settings\/apps\/\d+\/webhook\/set$/, role: "admin", sample: "/settings/apps/1/webhook/set" },
  { method: "POST", path: /^\/settings\/apps\/\d+\/webhook\/set$/, role: "admin", sample: "/settings/apps/1/webhook/set" },
  { method: "POST", path: /^\/settings\/apps\/\d+\/verify-token$/, role: "admin", sample: "/settings/apps/1/verify-token" },
  { method: "POST", path: /^\/settings\/apps\/\d+\/delete$/, role: "admin", sample: "/settings/apps/1/delete" },
  { method: "GET", path: /^\/settings\/users$/, role: "admin", sample: "/settings/users" },
  { method: "POST", path: /^\/settings\/users$/, role: "admin", sample: "/settings/users" },
  { method: "GET", path: /^\/settings\/users\/\d+$/, role: "admin", sample: "/settings/users/1" },
  { method: "GET", path: /^\/settings\/users\/\d+\/(role|password|two-step|delete|disable|enable)$/, role: "admin", sample: "/settings/users/1/role" },
  { method: "POST", path: /^\/settings\/users\/\d+\/(role|password|two-step|delete|disable|enable)$/, role: "admin", sample: "/settings/users/1/enable" },
];
const RANK = { editor: 1, admin: 2 };
// The role a request needs: its line in ACCESS, or administrator.
export const needs = (method, path) => ACCESS.find((a) => a.method === method && a.path.test(path))?.role ?? "admin";

// Where a page of an earlier version lives now, for a GET to its old address; null when the path did not move.
// The query string goes along, so filters and page numbers survive. A fragment never reaches the server: the page's
// script takes the old #anchors of Ajustes to their tabs.
export function movedTo(path, search = new URLSearchParams()) {
  const qs = (p) => (String(p) ? `?${p}` : "");
  let m;
  if ((m = path.match(/^\/rules(\/.*)?$/))) return `${BASE}/automations${m[1] ?? ""}${qs(search)}`;
  if ((m = path.match(/^\/users(\/.*)?$/))) return `${BASE}/settings/users${m[1] ?? ""}${qs(search)}`;
  if ((m = path.match(/^\/security(\/.*)?$/))) {
    // Its history was a list with its own pages (?h=): now a tab of Ajustes.
    if (!m[1] && search.has("h")) return `${BASE}/settings/history${qs(new URLSearchParams({ page: search.get("h") }))}`;
    return `${BASE}/account${m[1] ?? ""}${qs(search)}`;
  }
  return null;
}

// Each viewer's look, kept in cookies so the sign-in page has it too: the theme, the language and whether the menu
// is folded. Not secret, but never trusted: a value that is not one of these is ignored.
export const PREFS = {
  theme: { cookie: "replybits-theme", values: THEMES },
  lang: { cookie: "replybits-lang", values: Object.keys(LANGS) },
  nav: { cookie: "replybits-nav", values: ["folded"] },
};
export function readPrefs(header) {
  const jar = new Map();
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) jar.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return Object.fromEntries(Object.entries(PREFS).map(([key, p]) => [key, p.values.includes(jar.get(p.cookie)) ? jar.get(p.cookie) : null]));
}
// The panel path a form came from, to go back to after it; null for anything else (another site, another part of
// the server, a path that climbs out of /panel).
export function safeBack(value) {
  const s = String(value ?? "");
  if (!s.startsWith(BASE) || /[\\\u0000-\u001f\u007f]/.test(s)) return null;
  let u;
  try {
    u = new URL(s, "http://panel.invalid");
  } catch {
    return null;
  }
  if (u.origin !== "http://panel.invalid" || !(u.pathname === BASE || u.pathname.startsWith(`${BASE}/`))) return null;
  return u.pathname + u.search;
}

const ASSETS = {
  "panel.css": "text/css; charset=utf-8",
  "panel.js": "text/javascript; charset=utf-8",
  // The automation canvas: loaded only on its own page.
  "flow-editor.js": "text/javascript; charset=utf-8",
  "icon.svg": "image/svg+xml",
  // Home screen icons: iPhone and iPad take only a PNG (apple-touch-icon), and the manifest offers 192 and 512 px.
  "apple-touch-icon.png": "image/png",
  "icon-192.png": "image/png",
  "icon-512.png": "image/png",
  "fonts/inter.woff2": "font/woff2",
  "fonts/hanken-grotesk-600.woff2": "font/woff2",
  "fonts/hanken-grotesk-700.woff2": "font/woff2",
  "fonts/hanken-grotesk.woff2": "font/woff2",
  "fonts/jetbrains-mono.woff2": "font/woff2",
};
const assetDir = fileURLToPath(new URL("./assets/", import.meta.url));
// The service worker, at the top of /panel/ so its scope is the whole panel and nothing else. Never cached for long:
// a browser checks it again on every visit. It may only load what it is: no requests, no frames, nothing else.
const SW_HEADERS = {
  "Content-Type": "text/javascript; charset=utf-8",
  "Cache-Control": "no-cache",
  "Service-Worker-Allowed": `${BASE}/`,
  "Content-Security-Policy": "default-src 'none'",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
};
// What a phone needs to add the panel to its home screen (and, on iPhone and iPad, to get notifications at all).
const MANIFEST = JSON.stringify({
  name: "ReplyBits",
  short_name: "ReplyBits",
  start_url: `${BASE}`,
  scope: `${BASE}/`,
  display: "standalone",
  background_color: "#1c1b1b",
  theme_color: "#1c1b1b",
  icons: [
    { src: `${BASE}/assets/icon-192.png`, sizes: "192x192", type: "image/png", purpose: "any maskable" },
    { src: `${BASE}/assets/icon-512.png`, sizes: "512x512", type: "image/png", purpose: "any maskable" },
    { src: `${BASE}/assets/icon.svg`, sizes: "any", type: "image/svg+xml" },
  ],
});

// Sent with every panel page. No inline script or style, nothing from other origins, never inside a frame.
const SECURITY = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types replybits-sw",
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

// A request a browser says came from another site. A browser that sends no Sec-Fetch-Site (older ones) is taken
// at its word, as sameOrigin() does for forms.
const crossSite = (req) => {
  const site = req.headers["sec-fetch-site"];
  return Boolean(site) && site !== "same-origin" && site !== "none";
};

// A CSV of rows, every cell quoted. A cell that a spreadsheet would read as a formula (= + - @, a tab or a carriage
// return first) starts with an apostrophe, so it stays text. A byte-order mark first, so spreadsheets read UTF-8.
export const csvCell = (v) => {
  const s = String(v ?? "");
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
};
export const toCsv = (rows) => `\ufeff${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;

// A positive id from the address, or null.
const idParam = (v) => (/^\d{1,15}$/.test(String(v ?? "")) && Number(v) > 0 ? Number(v) : null);
const lines = (s) => String(s ?? "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

// The web panel: sign in with a password and a code from an authenticator app, then accounts, rules, the log, the
// simulator, the settings and each user's own account page. Same process, same port as the webhook, under /panel.
// How long "Sincronizar ahora" waits for its run before the page comes back.
const SYNC_WAIT_MS = 8000;

export function createPanel({ config, store, accounts, apps, settings, reporter, processor, connector, inbox, testCodes = null, media = null, box, keySource, log, now = Date.now, prune = () => ({ deleted: 0, stripped: 0 }), live = null, push = null, alerts = null, meta = null, appSync = null }) {
  const auth = createAuth({ config, store, box, log, now });
  // A live stream lasts as long as its session, judged as a request would judge it.
  live?.setAlive(auth.alive);
  const users = createUsers({ store, now });
  // The installation's language: Ajustes → General, for anyone who did not pick one.
  const defaultLang = () => validLang(config.language) ?? DEFAULT_LANG;
  // A preference cookie: a year, or gone when the value is the default.
  const prefCookie = (req, key, value) => `${PREFS[key].cookie}=${value ?? ""}; Path=/; Max-Age=${value ? YEAR_S : 0}; HttpOnly; SameSite=Lax${auth.isHttps(req) ? "; Secure" : ""}`;
  // The copies of a user's theme and language. A default is sent only to delete a copy the browser still has.
  const userPrefCookies = (req, u) => {
    const had = readPrefs(req.headers.cookie);
    const want = { theme: THEMES.includes(u.theme) && u.theme !== "auto" ? u.theme : null, lang: validLang(u.lang) };
    return Object.entries(want)
      .filter(([key, value]) => value || had[key])
      .map(([key, value]) => prefCookie(req, key, value));
  };
  // This page's address without the one-off message it was opened with (?m=, ?e=).
  const hereOf = (url) => {
    const q = new URLSearchParams(url.searchParams);
    q.delete("m");
    q.delete("e");
    return url.pathname + (q.size ? `?${q}` : "");
  };
  // What every page of this request is made with. Signed in, the user's own choices count and the cookies are only
  // their copy; before that, the cookies. The language falls back to the installation's, the theme to the device.
  const contextFor = (req, url, session) => {
    const cookies = readPrefs(req.headers.cookie);
    const u = session?.user ?? null;
    return {
      lang: (u ? validLang(u.lang) : cookies.lang) ?? defaultLang(),
      theme: (u ? (THEMES.includes(u.theme) ? u.theme : null) : cookies.theme) ?? "auto",
      nav: cookies.nav,
      // Where the menu's fold button comes back to. A page answering a form goes back to its section instead.
      here: req.method === "GET" && url ? hereOf(url) : null,
    };
  };
  // Who did it: the address, and the signed-in user when there is one (set in handle()).
  const who = (req) => ({ ip: auth.visitor(req), id: req.actor?.id ?? null, username: req.actor?.username ?? null });
  // The history of changes: what, by whom and from where, never the values.
  const record = (req, kind, args = {}) => store.addEvent(kind, args, who(req), now());
  const assets = new Map();
  const asset = (name) => {
    if (!assets.has(name)) assets.set(name, readFileSync(assetDir + name));
    return assets.get(name);
  };

  const page = (res, status, body, headers = {}) => {
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...SECURITY, ...headers });
    res.end(body);
  };
  const sendJson = (res, status, body, headers = {}) => {
    res.writeHead(status, { ...SECURITY, "Content-Type": "application/json; charset=utf-8", ...headers });
    res.end(JSON.stringify(body));
  };
  const redirect = (res, to, headers = {}) => {
    res.writeHead(303, { Location: to, ...SECURITY, ...headers });
    res.end();
  };

  // What an empty inbox needs to say: the accounts, those not subscribed to their messages (the webhook "messages"
  // field), and whether Meta has ever delivered a messaging event here.
  const inboxSetup = () => {
    const list = accounts.list().filter((a) => a.id !== PENDING_ID);
    return {
      accounts: list.length,
      unsubscribed: list.filter((a) => !String(a.subscribed_fields ?? "").split(",").includes("messages")).map((a) => ({ id: a.id, username: a.username })),
      heard: Boolean(store.getSetting(WEBHOOK_SEEN)) || store.messageArrived(),
    };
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
      queued: store.queued(a.id) + store.queuedReplies(a.id),
      subscribedFields: a.subscribed_fields ?? null,
      subscribeError: a.subscribe_error ?? null,
      heldUntil: processor.heldUntil(a.id) > now() ? processor.heldUntil(a.id) : null,
      tokenExpiresAt: a.token ? (a.token_expires_at ?? null) : null,
      // The sync of messages typed in the Instagram app: whether it can read this account, when it last worked, why it
      // last failed, and until when it waits after a rate limit.
      sync: appSync
        ? { can: appSync.eligible(a), on: appSync.enabled(), at: a.sync_at ?? null, error: a.sync_error ?? null, failedAt: a.sync_error ? (a.sync_tried_at ?? null) : null, heldUntil: appSync.pausedUntil(a.id) > now() ? appSync.pausedUntil(a.id) : null }
        : null,
    }));
  // The first steps in Resumen, each read from real data: { steps: [{ key, done, href }], done, empty }. `empty`: there
  // is nothing to count yet (no account, or nothing ever came in), so the figures give way to the list.
  const guide = () => {
    const list = apps.list();
    const connected = accounts.list().filter((a) => a.id !== PENDING_ID && a.token);
    const heard = Boolean(store.getSetting("webhook_at"));
    const verified = heard || list.some((a) => store.getSetting(`webhook_verified:${a.id}`));
    const first = list[0];
    const steps = [
      { key: "keys", done: list.some((a) => a.app_secret && a.verify_token), href: first ? `/settings/apps/${first.id}` : "/settings/apps/new" },
      { key: "webhook", done: verified, href: first ? `/settings/apps#webhook-${first.id}` : "/settings/apps" },
      { key: "account", done: connected.length > 0, href: "/accounts#connect" },
      { key: "subscribed", done: connected.some((a) => String(a.subscribed_fields ?? "").split(",").includes("messages")), href: "/accounts" },
      { key: "automation", done: store.rules().some((r) => r.enabled && !r.archived_at), href: "/automations/new" },
      { key: "test", done: store.anyTestRun(), href: "/automations" },
    ];
    return { steps, done: steps.every((s) => s.done), empty: !connected.length || (!heard && !store.anyComment()) };
  };
  // The alerts this user sees, in the page's language: an editor only the ones about their work, and a link only to a
  // page their role opens. The details Meta gave are only for the kinds that come from Meta or a receiver.
  const WITH_DETAIL = new Set(["token_invalid", "messaging_disabled", "personal_account", "blocked", "not_subscribed", "fields_missing", "token_refresh_failed", "notify_failing", "push_failing"]);
  const alertsFor = (user) =>
    (alerts?.active({ role: user.role }) ?? []).map((row) => {
      const w = alerts.words(row, t.lang);
      const href = ALERT_KINDS[row.kind]?.href ?? null;
      const path = href ? href.split("#")[0] : null;
      return { key: row.key, kind: row.kind, title: w.title, fix: w.fix, startedAt: row.started_at, detail: WITH_DETAIL.has(row.kind) ? row.detail : null, href: path && RANK[user.role] >= RANK[needs("GET", path)] ? href : null };
    });
  const view = (session) => ({ csrf: session.csrf, dryRun: config.dryRun, me: { id: session.user.id, username: session.user.username, role: session.user.role } });
  // What the log shows: the days it keeps, and the queue.
  const since = () => now() - config.retentionDays * DAY;
  // The message a redirect asks for (?m= and ?e=), in the language of the page that shows it.
  const FLASH = {
    "rules.saved": () => t.rules.saved,
    "rules.created": () => t.rules.created,
    "rules.created_steps": () => t.rules.createdSteps,
    "rules.deleted": () => t.rules.deleted,
    "rules.toggled": () => t.rules.toggled,
    "rules.test_code": () => t.rules.test.issued,
    "rules.archived": () => t.rules.archivedOk,
    "rules.restored": () => t.rules.restoredOk,
    "accounts.removed": () => t.accounts.removed,
    "accounts.subscribed": () => t.accounts.resubscribed,
    "accounts.synced": () => t.accounts.sync.done,
    "accounts.sync_running": () => t.accounts.sync.running,
    "guide.hidden": () => t.guide.hidden,
    "apps.checked": () => t.apps.webhook.checked,
    "settings.saved": () => t.settings.saved,
    "settings.same": () => t.settings.same,
    "apps.saved": () => t.apps.saved,
    "apps.removed": () => t.apps.removed,
    "errors.sent": () => t.settings.errors.testOk,
    "security.password": () => t.security.passwordChanged,
    "security.session": () => t.security.sessionClosed,
    "security.others": () => t.security.othersClosed,
    "security.off": () => t.security.twoOffDone,
    "account.saved": () => t.security.prefsSaved,
    "push.saved": () => t.push.previewSaved,
    "push.removed": () => t.push.removed,
    "push.test": () => t.push.testSent,
    "push.none": () => t.push.testNone,
    "users.added": () => t.users.added,
    "users.saved": () => t.users.saved,
    "users.deleted": () => t.users.deleted,
    "inbox.sent": () => t.inbox.queued,
    "inbox.retried": () => t.inbox.chat.retried,
    "inbox.closed": () => t.inbox.closedOk,
    "inbox.reopened": () => t.inbox.reopenedOk,
    "inbox.deleted": () => t.inbox.deleted,
    "inbox.simulated": () => t.simulator.dmDone,
    "contacts.tagged": () => t.contacts.tagged,
    "contacts.untagged": () => t.contacts.untagged,
    "contacts.deleted": () => t.contacts.deleted,
    "contacts.noted": () => t.inbox.panel.noteSaved,
    "quick.added": () => t.quick.added,
    "quick.saved": () => t.quick.saved,
    "quick.deleted": () => t.quick.deleted,
    "tags.deleted": () => t.contacts.tagDeleted,
    "flows.saved": () => t.flows.form.saved,
    "flows.discarded": () => t.flows.discarded,
    "flows.deleted": () => t.flows.deletedOk,
    "flows.nothing": () => t.flows.editor.nothing,
  };
  const ERR = {
    "tags.bad_name": () => fill(t.contacts.err.bad_name, { n: TAG_MAX }),
    "tags.contact_full": () => fill(t.contacts.err.contact_full, { n: MAX_CONTACT_TAGS }),
    "tags.installation_full": () => fill(t.contacts.err.installation_full, { n: MAX_TAGS }),
    "tags.no_contact": () => t.contacts.err.no_contact,
    "contacts.note_long": () => fill(t.inbox.panel.noteLong, { n: NOTE_MAX }),
    "accounts.no_token": () => t.accounts.noToken, "accounts.subscribe_failed": () => t.accounts.resubscribeFailed, "accounts.sync_failed": () => t.accounts.sync.failed, "accounts.sync_held": () => t.accounts.sync.heldNow, "accounts.sync_unavailable": () => t.accounts.sync.unavailableNow, "rules.not_archived": () => t.rules.deleteFromArchive, "rules.unwritten": () => t.rules.err.unwritten, "apps.in_use": () => t.apps.inUse, "errors.failed": () => t.settings.errors.testFailed, "simulator.dm": () => t.simulator.dmBad, "inbox.retry": () => t.inbox.chat.retryRefused };
  const flashOf = (url) => (Object.hasOwn(FLASH, url.searchParams.get("m") ?? "") ? FLASH[url.searchParams.get("m")]() : null);
  const errorOf = (url) => (Object.hasOwn(ERR, url.searchParams.get("e") ?? "") ? ERR[url.searchParams.get("e")]() : null);

  const links = () => apps.list().map((a) => ({ id: a.id, name: a.name, url: connector.loginUrl(a), missing: connector.missing(a) }));
  // The connect errors that come with the steps to switch an account to professional: a personal account, and Meta
  // sharing none (a personal account is never offered to share).
  const PROFESSIONAL_STEPS = new Set(["personal_account", "no_account_shared"]);
  const showAccounts = (res, session, extra = {}, status = 200) => page(res, status, accountsPage({ ...view(session), accounts: accountRows(), links: links(), callbackUrl: connector.redirectUri, professional: Boolean(alerts?.active().some((a) => a.kind === "personal_account")), ...extra }));
  // A path segment as it was typed, or null when it is not valid percent-encoding (a 404, never a 500).
  const safeDecode = (v) => {
    try {
      return decodeURIComponent(v);
    } catch {
      return null;
    }
  };
  // The last check of an app's webhook, as Ajustes keeps it.
  const lastCheck = (id) => {
    try {
      return JSON.parse(store.getSetting(`webhook_check:${id}`) ?? "null");
    } catch {
      return null;
    }
  };
  const appRows = () =>
    apps.list().map((a) => ({
      id: a.id,
      name: a.name,
      appId: a.app_id,
      loginConfigId: a.login_config_id ?? "",
      accounts: apps.accountsOf(a.id),
      verifyHint: a.verify_token ? hint(a.verify_token) : null,
      verifiedAt: Number(store.getSetting(`webhook_verified:${a.id}`) ?? 0) || null,
      lastDelivery: Number(store.getSetting(`webhook_at:${a.id}`) ?? 0) || null,
      check: lastCheck(a.id),
      needed: NEEDED,
    }));
  // When and why Meta refused the replies tagged human agent, while that is why they are off. null otherwise.
  const humanAgentRefused = () => {
    if (config.humanAgent) return null;
    try {
      const r = JSON.parse(store.getSetting("human_agent_refused") ?? "null");
      return r && Number.isFinite(r.at) ? { at: r.at, error: String(r.error ?? "") } : null;
    } catch {
      return null;
    }
  };
  // The tabs of Ajustes, by the key of their page.
  const webhookUrl = () => (config.publicUrl ? `${config.publicUrl}/webhook` : null);
  const SETTINGS = {
    general: (req) => [settingsPage, { proxyWarning: auth.proxyWarning(), address: req ? auth.clientAddress(req) : null, values: settings.view(), keySource, refused: humanAgentRefused() }],
    apps: () => [settingsAppsPage, { apps: appRows(), webhookUrl: webhookUrl() }],
    notify: () => [settingsNotifyPage, { values: settings.view(), reporting: reporter.enabled(), https: /^https:\/\//.test(config.publicUrl ?? "") }],
    log: () => [settingsLogPage, { values: settings.view() }],
  };
  // `extra.req`: the request, for what a tab shows about it (the visitor's address on General).
  const showSettings = (res, session, tab, { req = null, ...extra } = {}, status = 200) => {
    const [render, data] = SETTINGS[tab](req);
    return page(res, status, render({ ...view(session), ...data, ...extra }));
  };
  const showHistory = (res, session, asked) => {
    const total = store.eventCount();
    const pages = pageCount(total, EVENTS_PER_PAGE);
    const n = pageNumber(asked, pages);
    return page(res, 200, historyPage({ ...view(session), events: store.events(EVENTS_PER_PAGE, (n - 1) * EVENTS_PER_PAGE), page: n, pages, total, per: EVENTS_PER_PAGE }));
  };
  // Mi cuenta: the signed-in user's own preferences and security.
  const showAccount = (res, session, extra = {}, status = 200) => {
    const id = session.userId;
    const prefs = { lang: validLang(session.user.lang), theme: THEMES.includes(session.user.theme) ? session.user.theme : "auto" };
    const notifications = { key: push?.publicKey ?? null, preview: Boolean(session.user.push_preview), browsers: store.pushSubscriptionsOf(id), mine: store.pushHashesOf(id) };
    return page(res, status, accountPage({ ...view(session), notifications, twoStep: auth.totp.enabled(id), sessions: auth.sessions(id), currentKey: session.idHash.slice(0, 16), recoveryLeft: auth.totp.recoveryLeft(id), prefs, defaultLang: defaultLang(), idleMinutes: Math.round(auth.idleMs() / 60_000), ...extra }));
  };
  const settingErrors = (errors) => Object.fromEntries(Object.entries(errors).map(([k, code]) => [k, t.settings.err[code] ?? t.settings.err.invalid]));
  const appErrors = (errors) => Object.fromEntries(Object.entries(errors).map(([k, code]) => [k, t.apps.err[code] ?? t.apps.err.name]));
  // A destructive action asked on a page of its own: where a link goes when the page's script did not open the dialog.
  const ask = (res, session, question, status = 200, extra = {}) => page(res, status, confirmPage({ ...view(session), ask: question, ...extra }));
  const USERS_PER_PAGE = 50;
  const showUsers = (res, session, { page: asked = 1, ...extra } = {}, status = 200) => {
    const total = store.userCount();
    const pages = pageCount(total, USERS_PER_PAGE);
    const n = pageNumber(asked, pages);
    const list = store.usersPage(USERS_PER_PAGE, (n - 1) * USERS_PER_PAGE).map((u) => ({ ...u, sessions: store.sessionCount(u.id) }));
    return page(res, status, usersPage({ ...view(session), meTotp: auth.totp.enabled(session.userId), users: list, page: n, pages, total, per: USERS_PER_PAGE, ...extra }));
  };
  const showUser = (res, session, user, extra = {}, status = 200) =>
    page(res, status, userPage({ ...view(session), user, meTotp: auth.totp.enabled(session.userId), sessions: store.sessionCount(user.id), now: now(), ...extra }));
  const hashOne = (password) => auth.hash(password);
  const USER_ACTIONS = { role: asks.userRole, password: asks.userPassword, "two-step": asks.userTwoStep, delete: asks.userDelete, disable: asks.userDisable, enable: asks.userEnable };
  const forbidden = (res) => page(res, 403, messagePage({ title: t.errors.forbiddenTitle, message: t.errors.role, isError: true, link: { href: BASE, label: t.nav.home } }));
  // After a wait (a password check takes about a tenth of a second), the request is judged again as it would be now:
  // the session still there, its user still there and active, the role still enough for this page. One check, used
  // after every await in a handler that changes something.
  const stillAllowed = (session, method, path) => {
    const s = store.session(session.idHash);
    const u = s && s.user_id != null ? store.user(s.user_id) : null;
    return Boolean(u && !u.disabled && s.stage === "full" && RANK[u.role] >= RANK[needs(method, path)]);
  };
  // The acting administrator proves it is them: their own password, and their code when their second step is on. A
  // wrong one changes nothing and counts as a failed sign-in. null when it may go on.
  async function reauth(req, session, form, path) {
    const me = session.user;
    const meTotp = auth.totp.enabled(me.id);
    const mine = { name: me.username };
    const wait = Math.max(auth.blockedFor(req, "password", mine), meTotp ? auth.blockedFor(req, "second", { userId: me.id }) : 0);
    if (wait) return { error: fill(t.login.limited, { minutes: wait }), status: 429 };
    const ok = await auth.checkPassword(req, me, String(form.get("me_password") ?? ""));
    if (!stillAllowed(session, req.method, path)) return { denied: true };
    if (!ok) {
      auth.fail(req, "password", mine);
      return { error: t.users.err.me, status: 422 };
    }
    if (meTotp && !auth.totp.check(me.id, form.get("me_code"))) {
      auth.fail(req, "second", { userId: me.id });
      return { error: t.users.err.me, status: 422 };
    }
    return null;
  }
  // The automations, with their runs and click rate over the last 30 days. Sorted by name in the database, a page
  // at a time; by a figure, all of them sorted here and then cut into pages.
  const SORTS = ["name", "runs", "clicks"];
  // The list's filters from the address: anything that is not one of the choices is no filter.
  const ruleFilters = (params) => {
    const get = (k) => String(params?.get(k) ?? "");
    const account = get("account");
    return {
      q: get("q").trim().slice(0, 80),
      trigger: TRIGGERS.includes(get("trigger")) ? get("trigger") : "",
      account: account === "*" || accounts.get(account) || store.ruleCount({ account }) > 0 ? account : "",
      state: ["on", "off"].includes(get("state")) ? get("state") : "",
      view: get("view") === "archived" ? "archived" : "",
    };
  };
  // "<name> (copy)", or "(copy 2)" and on when that is taken too: names are unique, archived ones included.
  const copyName = (name) => {
    for (let i = 1; ; i++) {
      const candidate = fill(i === 1 ? t.rules.copyName : t.rules.copyNameN, { name, n: i }).slice(0, 80);
      if (!store.ruleByName(candidate)) return candidate;
    }
  };
  const showRules = (res, session, { page: asked = 1, sort: wanted = "name", filters = {}, ...extra } = {}, status = 200) => {
    const sort = SORTS.includes(wanted) ? wanted : "name";
    const archived = filters.view === "archived";
    const f = { archived, q: filters.q || "", trigger: filters.trigger || null, account: filters.account || null, state: filters.state || null };
    const total = store.ruleCount(f);
    const pages = pageCount(total, RULES_PER_PAGE);
    const n = pageNumber(asked, pages);
    const per30 = new Map(topRules(store, { period: "30", now: now(), limit: Infinity }).filter((r) => r.ruleId > 0).map((r) => [r.ruleId, r]));
    let rules;
    if (sort === "name") rules = store.rulesPage(RULES_PER_PAGE, (n - 1) * RULES_PER_PAGE, f);
    else {
      const key = (r) => (sort === "runs" ? (per30.get(r.id)?.runs ?? 0) : (per30.get(r.id)?.clickRate ?? -1));
      rules = store.rulesWhere(f).sort((a, b) => key(b) - key(a) || a.name.localeCompare(b.name)).slice((n - 1) * RULES_PER_PAGE, n * RULES_PER_PAGE);
    }
    const counts = { active: store.ruleCount({ archived: false }), archived: store.ruleCount({ archived: true }) };
    return page(res, status, rulesPage({ ...view(session), rules, figures: per30, sort, filters: { q: f.q, trigger: f.trigger ?? "", account: f.account ?? "", state: f.state ?? "", view: archived ? "archived" : "" }, counts, anyRules: counts.active + counts.archived > 0, accounts: accountRows(), page: n, pages, total, per: RULES_PER_PAGE, ...extra }));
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
    // What sets it off decides which fields count (canHave): a post only under a comment, a public reply under a
    // comment or for a mention (its own field: the one for when no private reply is allowed), no words for a mention. Whatever else comes with the form (from a page without its script, or made up) is dropped here.
    const typedTrigger = String(form.get("trigger") ?? "comment");
    const trigger = TRIGGERS.includes(typedTrigger) ? typedTrigger : "comment";
    const can = canHave(trigger);
    const raw = {
      name: String(form.get("name") ?? "").trim(),
      trigger,
      first_only: can.firstOnly && form.get("first_only") === "1",
      any_reply: can.anyReply && form.get("any_reply") === "1",
      plurals: can.keywords && form.get("plurals") === "1",
      account_id: String(form.get("account_id") ?? "").trim() || null,
      keywords: can.keywords ? lines(form.get("keywords")) : [],
      // Which posts: every one, the ones ticked in the list plus any id typed, or the next one published.
      media_mode: can.posts && MEDIA_MODES.includes(String(form.get("media_mode") ?? "")) ? String(form.get("media_mode")) : "all",
      media_ids: can.posts ? [...new Set([...form.getAll("media_ids"), ...lines(form.get("media_other"))].map((v) => String(v).trim()).filter(Boolean))] : [],
      dm_variants: variants("dm_text", "dm_weight"),
      public_variants: !can.publicReply ? [] : trigger === "mention" ? variants("mention_reply", "mention_weight") : variants("public_reply", "public_weight"),
      // Over the hourly limit: ask in a public reply for a private message. Comments only.
      over_limit: can.overLimit && form.get("over_limit") === "1",
      over_limit_variants: can.overLimit ? variants("over_limit_reply", "over_weight") : [],
      cooldown_days: String(form.get("cooldown_days") ?? "").trim() === "" ? 0 : Number(form.get("cooldown_days")),
      // Once per post instead of the waiting days: only where there is a post.
      once_per_post: can.oncePerPost && form.get("once_per_post") === "1",
      enabled: form.get("enabled") === "1",
      // Without PUBLIC_URL the box is off and not sent: what was stored stays.
      track_clicks: config.publicUrl ? form.get("track_clicks") === "1" : Boolean(currentId !== null && store.rule(currentId)?.track_clicks),
    };
    const errors = {};
    // The message is edited here only while the steps are that one message; otherwise it is in the steps. A copy of an
    // automation with steps brings them along.
    const copyId = currentId === null && /^\d{1,9}$/.test(String(form.get("copy_of") ?? "")) && store.rule(form.get("copy_of")) ? Number(form.get("copy_of")) : null;
    const locked = stepsLocked(currentId ?? copyId);
    if (!TRIGGERS.includes(typedTrigger)) errors.trigger = t.rules.err.trigger;
    if (!raw.name) errors.name = t.rules.err.name;
    else {
      const same = store.ruleByName(raw.name);
      if (same && same.id !== currentId) errors.name = t.rules.err.nameTaken;
    }
    if (needsKeywords(trigger, raw.any_reply) && !raw.keywords.some((k) => normalize(k))) errors.keywords = trigger === "story_reply" ? t.rules.err.keywordsReply : t.rules.err.keywords;
    if (locked) raw.dm_variants = (store.flow(currentId ?? copyId)?.graph?.steps ?? []).find((s) => s.type === "message")?.variants ?? [];
    else if (!raw.dm_variants.length) errors.dm = t.rules.err.dm;
    else if (raw.dm_variants.some((v) => filledLength(v.text) > 1000)) errors.dm = t.rules.err.dmLong;
    if (!locked && badWeight(raw.dm_variants)) errors.dmWeight = t.rules.err.weight;
    if (raw.enabled && notWritten(currentId ?? copyId)) errors.enabled = t.rules.err.unwritten;
    if (badWeight(raw.public_variants)) errors[trigger === "mention" ? "mentionWeight" : "publicWeight"] = t.rules.err.weight;
    if (trigger === "mention" && raw.public_variants.some((v) => filledLength(v.text) > 1000)) errors.mentionText = t.rules.err.replyLong;
    if (badWeight(raw.over_limit_variants)) errors.overWeight = t.rules.err.weight;
    if (raw.over_limit_variants.some((v) => filledLength(v.text) > 1000)) errors.overText = t.rules.err.dmLong;
    if (!raw.once_per_post && (!Number.isFinite(raw.cooldown_days) || raw.cooldown_days < 0)) errors.cooldown = t.rules.err.cooldown;
    if (raw.once_per_post && (!Number.isFinite(raw.cooldown_days) || raw.cooldown_days < 0)) raw.cooldown_days = 0;
    if (raw.media_mode === "these") {
      if (!raw.media_ids.length) errors.posts = t.rules.err.posts;
      else if (raw.media_ids.some((id) => !POST_ID.test(id))) errors.posts = t.rules.err.postId;
      else if (raw.media_ids.length > MAX_POSTS) errors.posts = fill(t.rules.err.tooManyPosts, { n: MAX_POSTS });
    }
    if (raw.media_mode !== "these") raw.media_ids = [];
    // Waiting for the next post: since when, and what the accounts already had then. Kept while it keeps waiting.
    const before = currentId === null ? null : store.rule(currentId);
    const waiting = before?.media_mode === "next" && raw.media_mode === "next";
    const nextSince = raw.media_mode === "next" ? (waiting ? before.next_since : now()) : null;
    const nextKnown = raw.media_mode === "next" ? (waiting ? before.next_known : (media?.knownIds(accounts.list().map((a) => a.id)) ?? [])) : [];
    const previous = currentId === null ? null : store.rule(currentId)?.account_id;
    if (raw.account_id && raw.account_id !== previous && !accounts.get(raw.account_id)) errors.account = t.rules.err.account;
    const rule = { name: raw.name, trigger, firstOnly: raw.first_only, anyReply: raw.any_reply, plurals: raw.plurals, accountId: raw.account_id, keywords: raw.keywords.filter((k) => normalize(k)), mediaIds: raw.media_ids, mediaMode: raw.media_mode, nextSince, nextKnown, dmVariants: raw.dm_variants, publicVariants: raw.public_variants, overLimit: raw.over_limit, overLimitVariants: raw.over_limit_variants, cooldownDays: raw.cooldown_days, oncePerPost: raw.once_per_post, trackClicks: raw.track_clicks, enabled: raw.enabled };
    if (copyId !== null) rule.graph = store.flow(copyId).graph;
    return { raw: { ...raw, copy_of: copyId }, rule, errors, locked };
  }
  // The first step of a new automation: its name, what sets it off and, for the triggers that use them, its words and
  // account. Everything else keeps its default; the message is written on the canvas, and the automation stays off until
  // its steps are published.
  function readStart(form) {
    const typedTrigger = String(form.get("trigger") ?? "");
    const trigger = TRIGGERS.includes(typedTrigger) ? typedTrigger : "comment";
    const can = canHave(trigger);
    const raw = {
      name: String(form.get("name") ?? "").trim().slice(0, 80),
      trigger,
      any_reply: can.anyReply && form.get("any_reply") === "1",
      plurals: can.keywords && form.get("plurals") === "1",
      account_id: String(form.get("account_id") ?? "").trim() || null,
      keywords: can.keywords ? lines(form.get("keywords")) : [],
    };
    const errors = {};
    if (!TRIGGERS.includes(typedTrigger)) errors.trigger = t.rules.err.trigger;
    if (!raw.name) errors.name = t.rules.err.name;
    else if (store.ruleByName(raw.name)) errors.name = t.rules.err.nameTaken;
    if (needsKeywords(trigger, raw.any_reply) && !raw.keywords.some((k) => normalize(k))) errors.keywords = trigger === "story_reply" ? t.rules.err.keywordsReply : t.rules.err.keywords;
    if (raw.account_id && !accounts.get(raw.account_id)) errors.account = t.rules.err.account;
    const rule = { name: raw.name, trigger, firstOnly: false, anyReply: raw.any_reply, plurals: raw.plurals, accountId: raw.account_id, keywords: raw.keywords.filter((k) => normalize(k)), mediaIds: [], mediaMode: "all", nextSince: null, nextKnown: [], dmVariants: [], publicVariants: [], overLimit: false, overLimitVariants: [], cooldownDays: 0, trackClicks: false, enabled: false };
    return { raw, rule, errors };
  }
  // Whether an automation's message is in its steps only: more than one message, buttons, a draft, or steps that were
  // never published with a message (one created from its first step writes it on the canvas).
  const stepsLocked = (id) => {
    const f = id != null ? store.flow(id) : null;
    return Boolean(f?.graph) && !(isSimple(f.graph) && !f.draft && !unwritten(f.graph));
  };
  // An automation that cannot be switched on yet: its steps were never published with a message.
  const notWritten = (id) => id != null && unwritten(store.flow(id)?.graph);
  const stepsOf = (id) => {
    const f = store.flow(id);
    // `first`: the first message as published, its first text and first button, for the form's preview.
    const m = f?.graph ? firstMessage(f.graph) : null;
    return f?.graph ? { id, count: (f.draft ?? f.graph).steps.length, locked: stepsLocked(id), draft: Boolean(f.draft), first: m ? { text: m.variants?.[0]?.text ?? "", button: m.buttons?.[0]?.title ?? null } : null } : null;
  };

  // ---------- contacts ----------
  const CONTACTS_PER_PAGE = 25;
  const EXPORT_MAX = 100_000;
  // The contacts page's filters from the address (or the export form): anything that is not a tag or an
  // automation that exists is no filter.
  const contactFilters = (params) => {
    const get = (k) => String(params?.get(k) ?? "").trim();
    const tag = /^\d{1,9}$/.test(get("tag")) && store.tag(get("tag")) ? Number(get("tag")) : null;
    const rule = /^\d{1,9}$/.test(get("rule")) && store.rule(get("rule")) ? Number(get("rule")) : null;
    return { q: get("q").slice(0, 64), tag, rule };
  };
  const ruleNames = () => new Map(store.rules().map((r) => [r.id, r.name]));
  const keepDays = () => ({ days: config.conversationDays, tagged: Math.max(config.conversationDays, Number(config.taggedContactDays) || 0) });
  // ---------- an automation's steps ----------
  // The steps form -> the same raw graph the canvas sends: { steps: [...] }, for normalizeGraph().
  function graphFromForm(form) {
    const get = (k) => form.get(k);
    const steps = [];
    for (const id of form.getAll("step").slice(0, MAX_STEPS + 5)) {
      const k = (f) => `${id}.${f}`;
      const type = String(get(k("type")) ?? "");
      const s = { id, type, x: get(k("x")), y: get(k("y")) };
      if (type === "message") {
        const weights = form.getAll(k("weight"));
        s.variants = form.getAll(k("text")).map((text, i) => ({ text, weight: String(weights[i] ?? "").trim() === "" ? 1 : weights[i] }));
        s.buttons = [];
        for (let i = 1; i <= 3; i++) {
          const b = (f) => get(k(`b${i}.${f}`));
          const title = String(b("title") ?? "").trim();
          const url = String(b("url") ?? "").trim();
          if (!title && !url) continue;
          s.buttons.push({ id: b("id") || `b${i}`, title, kind: b("kind") === "link" ? "link" : "continue", url, next: b("next") });
        }
        s.next = get(k("next"));
      } else if (type === "wait") {
        const h = String(get(k("hours")) ?? "").trim();
        const m = String(get(k("mins")) ?? "").trim();
        s.minutes = h === "" && m === "" ? "" : Number(h || 0) * 60 + Number(m || 0);
        s.next = get(k("next"));
      } else if (type === "condition") Object.assign(s, { test: get(k("test")), button: get(k("button")), tag: get(k("tag")), yes: get(k("yes")), no: get(k("no")) });
      else if (type === "split") s.paths = [0, 1, 2, 3].filter((i) => String(get(k(`p${i}.weight`)) ?? "").trim() !== "").map((i) => ({ weight: get(k(`p${i}.weight`)), next: get(k(`p${i}.next`)) }));
      else if (type === "tag") Object.assign(s, { action: get(k("action")), tag: get(k("tag")), next: get(k("next")) });
      else s.next = get(k("next"));
      steps.push(s);
    }
    return { steps };
  }
  // The graph being edited: the draft, or the published one when there is none.
  const editing = (flow) => flow.draft ?? flow.graph;
  const flowTotals = (rule, period) => {
    const f = figures(store, { period, now: now(), ruleId: rule.id });
    const m = store.statTotals({ ...f.range.current, ruleId: rule.id });
    return { f, totals: store.stepTotals({ ruleId: rule.id, ...f.range.current }), runs: (m.matched ?? 0) + (m.repeat ?? 0) + (m.limited ?? 0) };
  };
  const json = (req) => /\bapplication\/json\b/.test(String(req.headers.accept ?? ""));
  // A graph's errors for the canvas: each with its step and the words to show.
  const errorList = (errors, graph) => errors.map((e) => ({ step: e.step ?? null, field: e.field ?? null, code: e.code, message: flowError(e, graph) }));
  // Publishes a graph that is well formed, when it also has what publishing needs. { ok, version } or { errors }.
  // An automation created from its first step, never published with a message, is switched on by its first publish:
  // `on` says so.
  function publish(req, rule, graph, baseRev) {
    const errors = checkPublish(graph);
    if (errors.length) return { errors };
    const wake = !rule.enabled && !rule.archived_at && notWritten(rule.id);
    const out = store.publishFlow(rule.id, graph, { baseRev, username: req.actor?.username ?? null }, now());
    if (out.conflict) return { conflict: true };
    record(req, "rules.flow_published", { name: rule.name, v: out.version });
    log("panel", { decision: "flow_published", id: rule.id, version: out.version });
    if (wake) {
      store.setRuleEnabled(rule.id, true, now());
      record(req, "rules.resumed", { name: rule.name });
    }
    return { ...out, on: wake };
  }
  // What an automation's page shows besides its form: whether clicks can be counted, and (an existing one) its
  // figures for the period in the address.
  // One conversation, with the list beside it on a wide screen.
  const INBOX_PER_PAGE = 25;
  // Messages one live check appends at most; past it the page offers to reload.
  const LIVE_MAX = 50;
  // A conversation opens with its newest THREAD_SIZE messages; the older ones come OLDER_PAGE at a time.
  const THREAD_SIZE = 100;
  const OLDER_PAGE = 50;
  // The inbox's list filters from the address: anything that is not one of them is no filter.
  const inboxFilters = (p) => ({ filter: INBOX_FILTERS.includes(p.get("filter")) ? p.get("filter") : "all", q: String(p.get("q") ?? "").trim().slice(0, 64), now: now() });
  // A quick reply's fields from its form: the title and the text, or what is wrong with them.
  const readQuick = (form) => {
    const title = String(form.get("title") ?? "").replace(/\s+/g, " ").trim();
    const text = typedText(form.get("text"));
    const errors = {};
    if (!title) errors.title = t.quick.err.title;
    else if ([...title].length > QUICK_TITLE_MAX) errors.title = fill(t.quick.err.titleLong, { n: QUICK_TITLE_MAX });
    if (!text) errors.text = t.quick.err.text;
    else if (replyTooLong(text)) errors.text = t.inbox.err.long;
    return { title, text, errors };
  };
  const showQuick = (res, session, extra = {}, status = 200) => page(res, status, quickRepliesPage({ ...view(session), replies: store.quickReplies(), ...extra }));
  const showThread = (res, session, contact, extra = {}, status = 200) => {
    const list = store.contactsPage({}, 15, 0);
    const state = store.inboxState();
    const a = accounts.get(contact.account_id);
    const { before = null, ...rest } = extra;
    // The older part of the thread (`before`), or its newest part.
    const rows = before ? store.messagesBefore(contact.id, before, THREAD_SIZE + 1) : store.messagesOf(contact.id, THREAD_SIZE + 1);
    const older = rows.length > THREAD_SIZE;
    const messages = older ? rows.slice(1) : rows;
    return page(
      res,
      status,
      threadPage({ ...view(session), contact, tags: store.tagsOf([contact.id]).get(contact.id), allTags: store.tags(), note: store.noteOf(contact.id), counts: store.contactCounts(contact.id), automations: store.contactAutomations(contact.id), rules: ruleNames(), first: store.firstMessage(contact.id), quick: store.quickReplies(), now: now(), unreadAll: state.unread, messages, older, earlier: Boolean(before), account: a ? { id: a.id, username: a.username } : null, list, last: store.lastMessages(list.map((c) => c.id)), window: inbox.window(contact), humanAgent: Boolean(config.humanAgent), refused: humanAgentRefused(), latest: state.latest, changed: state.changed, ...rest }),
    );
  };
  // The latest posts of every connected account, for the form's list. Never makes the page wait more than a moment:
  // an account whose list did not come in time has null, and the form offers the id field instead.
  const postsFor = async () => (media ? media.forAccounts(accounts.list().map((a) => a.id)) : []);
  const ruleExtras = (rule = null, url = null) => {
    const extras = { publicUrl: config.publicUrl, linkDays: config.linkDays, overLimit: { minutes: config.overLimitMinutes || 30, budget: config.publicReplyBudget || 20 } };
    if (!rule) return extras;
    extras.steps = stepsOf(rule.id);
    // Where a test code goes: the automation's own account, or any connected one.
    extras.test = { code: testCodes?.active(rule.id) ?? null, accounts: rule.account_id ? accountRows().filter((a) => a.id === rule.account_id) : accountRows() };
    const period = parsePeriod(url?.searchParams.get("period"));
    const f = figures(store, { period, now: now(), ruleId: rule.id });
    return { ...extras, figures: f, links: store.linkTotals({ ...f.range.current, ruleId: rule.id }) };
  };

  async function signedIn(req, res, url, session) {
    const path = url.pathname.slice(BASE.length).replace(/\/+$/, "") || "/";
    const get = req.method === "GET";
    let form = null;
    if (req.method === "POST") {
      // A change may have ended sessions (closed from Mi cuenta, a user disabled, a password changed): their live
      // streams end with them, not at their next heartbeat.
      res.on("finish", () => live?.sweep());
      form = await readForm(req);
      if (!auth.sameOrigin(req) || !auth.validCsrf(session, form.get("csrf"))) {
        log("panel", { level: "warn", decision: "reject", reason: "bad_csrf", path: url.pathname });
        // A page's script that sends a form in the background reads why in JSON.
        if (json(req)) return sendJson(res, 403, { ok: false, error: t.errors.csrf });
        return page(res, 403, messagePage({ title: t.errors.forbiddenTitle, message: t.errors.csrf, isError: true, link: { href: BASE, label: t.nav.home } }));
      }
    } else if (!get) return page(res, 405, messagePage({ title: t.errors.notFoundTitle, message: t.errors.notFound, isError: true }), { Allow: "GET, POST" });
    // The role, read from the database with the session on this very request, against the line in ACCESS.
    if (!(RANK[session.user.role] >= RANK[needs(req.method, path)])) {
      log("panel", { level: "warn", decision: "reject", reason: "role", path: url.pathname });
      if (json(req)) return sendJson(res, 403, { ok: false, error: t.errors.role });
      return page(res, 403, messagePage({ title: t.errors.forbiddenTitle, message: t.errors.role, isError: true, link: { href: BASE, label: t.nav.home } }));
    }
    const me = session.user;
    let m;
    // The number next to the inbox in the menu, and the alerts, for every page of this request.
    requestContext().unread = store.inboxState().unread;
    requestContext().alerts = alertsFor(me);
    requestContext().idleMs = auth.idleMs();

    if (path === "/logout" && form) return logout(req, res, session);
    if (path === "/login" || path === "/login/code" || path === "/setup" || path === "/password") return redirect(res, BASE);
    if (get && (m = movedTo(path, url.searchParams))) return redirect(res, m);

    if (path === "/" && get) {
      const period = parsePeriod(url.searchParams.get("period"));
      // Each automation with its name today, when it still exists.
      const top = topRules(store, { period, now: now() }).map((r) => {
        const current = r.ruleId > 0 ? store.rule(r.ruleId) : store.ruleByName(r.rule);
        return { ...r, current: current ? { id: current.id, name: current.name, archived: Boolean(current.archived_at) } : null };
      });
      const health = { queued: store.queued() + store.queuedReplies(), lastWebhook: Number(store.getSetting("webhook_at") ?? 0), pendingNotifications: store.pendingNotifications() };
      const all = store.rules();
      // The line above the figures: who is in the inbox, what is switched on, who is waiting for a reply right now.
      const overview = { contacts: store.contactCount(), active: all.filter((r) => r.enabled && !r.archived_at).length, replyable: store.contactCount({ filter: "window", now: now() }) };
      return page(
        res,
        200,
        homePage({ ...view(session), flash: flashOf(url), guide: me.role === "admin" && !store.getSetting("guide_hidden") ? guide() : null, twoStep: auth.totp.enabled(me.id), figures: figures(store, { period, now: now() }), top, triggers: byTrigger(store, { period, now: now() }), overview, countsClicks: all.some((r) => r.track_clicks), overLimit: all.some((r) => r.over_limit && !r.archived_at), health, accounts: accountRows(), recent: store.search({ since: since() }, 8).rows, alerts: requestContext().alerts }),
      );
    }

    if (path === "/session/alive" && form) {
      res.writeHead(204, { ...SECURITY, "Cache-Control": "no-store" });
      return res.end();
    }
    if (path === "/guide/hide" && form) {
      if (guide().done) store.setSetting("guide_hidden", String(now()));
      return redirect(res, `${BASE}?m=guide.hidden`);
    }
    if (path === "/accounts" && get) return showAccounts(res, session, { flash: flashOf(url), error: errorOf(url) });
    if (path === "/accounts/connect" && form) {
      const pasted = String(form.get("callback") ?? "");
      const parsed = connector.fromPastedUrl(pasted);
      if (!parsed) return showAccounts(res, session, { error: t.accounts.fail.bad_url, pasted }, 400);
      const out = await connector.complete(parsed);
      if (!out.ok) return showAccounts(res, session, { error: fill(t.accounts.fail[out.reason] ?? t.accounts.fail.meta_error, { detail: out.detail }), professional: PROFESSIONAL_STEPS.has(out.reason) }, out.status);
      const names = (list) => list.map((a) => (typeof a === "string" ? a : a.username ? `@${a.username}` : a.id)).join(", ");
      const problems = [out.unsubscribed.length ? fill(t.accounts.subscribeFailed, { names: names(out.unsubscribed) }) : "", out.partial?.length ? fill(t.accounts.messagesNotSubscribed, { names: names(out.partial) }) : ""].filter(Boolean);
      return showAccounts(res, session, { flash: fill(t.accounts.connectedOk, { names: names(out.accounts) }), error: problems.join(" ") || null });
    }
    if ((m = path.match(/^\/accounts\/([^/]+)\/subscribe$/)) && form) {
      const account = accounts.get(safeDecode(m[1]) ?? "");
      if (!account) return notFound(res);
      if (!account.token) return redirect(res, `${BASE}/accounts?e=accounts.no_token`);
      const ok = await inbox.subscribe(account);
      if (!stillAllowed(session, req.method, path)) return forbidden(res);
      record(req, "accounts.resubscribed", { name: account.username ? `@${account.username}` : account.id });
      alerts?.check();
      return redirect(res, `${BASE}/accounts?${ok ? "m=accounts.subscribed" : "e=accounts.subscribe_failed"}`);
    }
    if ((m = path.match(/^\/accounts\/([^/]+)\/sync$/)) && form) {
      const account = accounts.get(safeDecode(m[1]) ?? "");
      if (!account) return notFound(res);
      if (!appSync?.eligible(account)) return redirect(res, `${BASE}/accounts?e=accounts.sync_unavailable#sync`);
      // A run reads up to a few dozen conversations: the page waits a few seconds for it, then lets it finish alone.
      const job = appSync.syncAccount(account.id, { manual: true });
      const out = await Promise.race([job, new Promise((r) => setTimeout(() => r({ ok: false, reason: "running" }), SYNC_WAIT_MS).unref())]);
      if (!stillAllowed(session, req.method, path)) return forbidden(res);
      record(req, "accounts.synced", { name: account.username ? `@${account.username}` : account.id });
      const to = out.ok ? "m=accounts.synced" : out.reason === "running" ? "m=accounts.sync_running" : out.reason === "held" ? "e=accounts.sync_held" : out.reason === "not_eligible" ? "e=accounts.sync_unavailable" : "e=accounts.sync_failed";
      return redirect(res, `${BASE}/accounts?${to}#sync-${encodeURIComponent(account.id)}`);
    }
    if ((m = path.match(/^\/accounts\/([^/]+)\/delete$/)) && get) {
      const account = accounts.get(safeDecode(m[1]) ?? "");
      return account ? ask(res, session, asks.removeAccount(account)) : notFound(res);
    }
    if ((m = path.match(/^\/accounts\/([^/]+)\/delete$/)) && form) {
      const id = safeDecode(m[1]) ?? "";
      const gone = accounts.get(id);
      if (accounts.remove(id)) {
        record(req, "accounts.removed", { name: gone?.username ? `@${gone.username}` : id });
        log("panel", { decision: "account_removed", account_id: id });
      }
      return redirect(res, `${BASE}/accounts?m=accounts.removed`);
    }

    if (path === "/automations" && get) return showRules(res, session, { flash: flashOf(url), error: errorOf(url), page: url.searchParams.get("page"), sort: url.searchParams.get("sort"), filters: ruleFilters(url.searchParams) });
    if (path === "/automations/new" && get) {
      // The first step, short: then the canvas. The whole form, for whoever prefers it, with ?form=full.
      if (url.searchParams.get("form") !== "full") return page(res, 200, ruleStartPage({ ...view(session), rule: { name: "", trigger: "comment", any_reply: false, account_id: null, keywords: [] }, accounts: accountRows() }));
      const blank = { name: "", trigger: "comment", first_only: false, any_reply: false, account_id: null, keywords: [], media_mode: "all", media_ids: [], dm_variants: [], public_variants: [], over_limit: false, over_limit_variants: [], cooldown_days: 0, enabled: true };
      return page(res, 200, ruleFormPage({ ...view(session), ...ruleExtras(), rule: blank, accounts: accountRows(), isNew: true , posts: await postsFor() }));
    }
    if (path === "/automations" && form && form.get("quick") === "1") {
      const { raw, rule, errors } = readStart(form);
      if (Object.keys(errors).length) return page(res, 422, ruleStartPage({ ...view(session), rule: raw, accounts: accountRows(), errors }));
      const id = store.insertRule(rule, now());
      record(req, "rules.created", { name: rule.name });
      log("panel", { decision: "rule_created", rule: rule.name, id, from: "start" });
      // With the page's script (it sets `then`), the canvas with the message selected; without it, the steps form.
      return redirect(res, form.get("then") === "canvas" ? `${BASE}/automations/${id}/flow/edit?m=rules.created_steps&step=s2` : `${BASE}/automations/${id}/flow/form?m=rules.created_steps#step-s2`);
    }
    if (path === "/automations" && form) {
      const { raw, rule, errors } = readRule(form);
      if (Object.keys(errors).length) return page(res, 422, ruleFormPage({ ...view(session), ...ruleExtras(), ...(raw.copy_of ? { steps: stepsOf(raw.copy_of), copyId: raw.copy_of } : {}), rule: raw, accounts: accountRows(), errors, isNew: true , posts: await postsFor() }));
      const id = store.insertRule(rule, now());
      record(req, "rules.created", { name: rule.name });
      log("panel", { decision: "rule_created", rule: rule.name, id });
      return redirect(res, `${BASE}/automations?m=rules.created`);
    }
    if (path === "/automations/import" && form) {
      const text = String(form.get("json") ?? "");
      try {
        const out = importRules(store, JSON.parse(text), now(), { accountExists: (id) => Boolean(accounts.get(id)), knownIds: media?.knownIds(accounts.list().map((a) => a.id)) ?? [] });
        record(req, "rules.imported", { n: out.added });
        log("panel", { decision: "rules_imported", added: out.added, skipped: out.skipped.length });
        return showRules(res, session, { flash: fill(t.rules.imported, { added: out.added }) + (out.skipped.length ? ` ${fill(t.rules.importSkipped, { names: out.skipped.join(", ") })}` : "") });
      } catch (e) {
        return showRules(res, session, { error: fill(t.rules.importBad, { error: String(e.message ?? e) }), importText: text }, 422);
      }
    }
    if ((m = path.match(/^\/automations\/(\d+)$/))) {
      const current = store.rule(m[1]);
      if (!current) return notFound(res);
      if (get) return page(res, 200, ruleFormPage({ ...view(session), ...ruleExtras(current, url), rule: current, accounts: accountRows(), isNew: false, flash: flashOf(url) , posts: await postsFor() }));
      const { raw, rule, errors } = readRule(form, current.id);
      if (Object.keys(errors).length) return page(res, 422, ruleFormPage({ ...view(session), ...ruleExtras(current), rule: { ...raw, id: current.id }, accounts: accountRows(), errors, isNew: false , posts: await postsFor() }));
      store.updateRule(current.id, rule, now());
      record(req, "rules.changed", { name: rule.name });
      log("panel", { decision: "rule_updated", rule: rule.name, id: current.id });
      return redirect(res, `${BASE}/automations?m=rules.saved`);
    }
    // ---------- an automation's steps ----------
    if ((m = path.match(/^\/automations\/(\d+)\/flow(?:\/(edit|form|draft|publish|discard)|\/steps\/(s\d{1,3})\/delete)?$/))) {
      const rule = store.rule(m[1]);
      const flow = rule ? store.flow(rule.id) : null;
      if (!rule || !flow?.graph) return notFound(res);
      const action = m[3] ? "delete" : (m[2] ?? "view");
      const base = `${BASE}/automations/${rule.id}/flow`;
      const tags = store.tags();
      const showForm = (graph, extra = {}, status = 200) => page(res, status, flowFormPage({ ...view(session), rule, graph, rev: store.flow(rule.id).rev, hasDraft: Boolean(store.flow(rule.id).draft), tags, waiting: !rule.enabled && unwritten(store.flow(rule.id).graph), ...extra }));
      // The canvas: with the card in the address (?step=) selected, and what the start card's panel says about the
      // automation's settings.
      const showCanvas = (extra = {}, status = 200) => {
        const now_ = store.flow(rule.id);
        const step = url.searchParams.get("step");
        return page(res, status, flowEditorPage({ ...view(session), rule, graph: editing(now_), rev: now_.rev, hasDraft: Boolean(now_.draft), tags, accounts: accountRows(), testable: Boolean(testCodes) && !rule.archived_at, waiting: !rule.enabled && unwritten(now_.graph), select: STEP_ID.test(step ?? "") ? step : null, ...extra }));
      };
      if (action === "view" && get) {
        const { f, totals, runs } = flowTotals(rule, parsePeriod(url.searchParams.get("period")));
        const version = store.flowVersions(rule.id).find((v) => v.version === flow.version) ?? null;
        const m_ = url.searchParams.get("m");
        const flash = m_ === "flows.published" ? fill(t.flows.publishedOk, { v: flow.version }) : m_ === "flows.published_on" ? `${fill(t.flows.publishedOk, { v: flow.version })} ${t.flows.publishedOn}` : flashOf(url);
        return page(res, 200, flowViewPage({ ...view(session), rule, flow, figures: f, totals, runs, version, flash, error: errorOf(url) }));
      }
      if (action === "edit" && get) return showCanvas({ flash: flashOf(url) });
      if (action === "form" && get) return showForm(editing(flow), { flash: flashOf(url) });
      if (action === "discard" && get) return ask(res, session, asks.discardDraft(rule));
      if (action === "delete" && get) {
        const step = editing(flow).steps.find((s) => s.id === m[3] && s.type !== "start");
        return step ? ask(res, session, asks.deleteStep(rule, step)) : notFound(res);
      }
      if (!form) return notFound(res);
      if (action === "discard") {
        store.discardDraft(rule.id);
        record(req, "rules.flow_discarded", { name: rule.name });
        return redirect(res, `${base}?m=flows.discarded`);
      }
      if (action === "delete") {
        const graph = editing(flow);
        if (!graph.steps.some((s) => s.id === m[3] && s.type !== "start")) return notFound(res);
        store.saveDraft(rule.id, removeStep(graph, m[3]), null, now());
        return redirect(res, `${base}/form?m=flows.deleted`);
      }
      // The canvas's autosave: JSON in, JSON out. The draft is checked as any graph is, whichever editor sent it.
      if (action === "draft") {
        let raw;
        try {
          raw = JSON.parse(String(form.get("graph") ?? ""));
        } catch {
          return sendJson(res, 422, { ok: false, errors: errorList([{ code: "malformed" }]) });
        }
        const { graph, errors } = normalizeGraph(raw);
        if (!graph) return sendJson(res, 422, { ok: false, errors: errorList(errors, null) });
        const out = store.saveDraft(rule.id, graph, form.get("rev") ?? -1, now());
        if (out.conflict) return sendJson(res, 409, { ok: false, conflict: true, message: t.flows.editor.conflict });
        return sendJson(res, 200, { ok: true, rev: out.rev });
      }
      if (action === "publish") {
        // The canvas may send the graph with it, so nothing typed in the last moment is lost; the form publishes the
        // draft as stored.
        let graph = editing(flow);
        // Publishing is always over the revision the page had: without one it is a conflict, never a way around it.
        if (!/^\d{1,9}$/.test(String(form.get("rev") ?? ""))) return json(req) ? sendJson(res, 409, { ok: false, conflict: true, message: t.flows.editor.conflict }) : showCanvas({ error: t.flows.err.conflict }, 409);
        let rev = form.get("rev");
        if (form.has("graph")) {
          let raw = null;
          try {
            raw = JSON.parse(String(form.get("graph")));
          } catch {}
          const out = normalizeGraph(raw);
          if (!out.graph) return json(req) ? sendJson(res, 422, { ok: false, errors: errorList(out.errors, null) }) : showCanvas({ errors: out.errors }, 422);
          const saved = store.saveDraft(rule.id, out.graph, rev, now());
          if (saved.conflict) return json(req) ? sendJson(res, 409, { ok: false, conflict: true, message: t.flows.editor.conflict }) : showCanvas({ error: t.flows.err.conflict }, 409);
          graph = out.graph;
          rev = saved.rev;
        } else if (!flow.draft) return json(req) ? sendJson(res, 200, { ok: true, version: flow.version, url: base }) : redirect(res, `${base}?m=flows.nothing`);
        const out = publish(req, rule, graph, rev);
        if (out.conflict) return json(req) ? sendJson(res, 409, { ok: false, conflict: true, message: t.flows.editor.conflict }) : showCanvas({ error: t.flows.err.conflict }, 409);
        if (out.errors) return json(req) ? sendJson(res, 422, { ok: false, errors: errorList(out.errors, graph) }) : showCanvas({ errors: out.errors }, 422);
        const done = `${base}?m=flows.published${out.on ? "_on" : ""}`;
        return json(req) ? sendJson(res, 200, { ok: true, version: out.version, url: done }) : redirect(res, done);
      }
      // The form: save, publish, or add a step. Whatever it sends is checked as the canvas's is.
      const { graph, errors, typed: partial } = normalizeGraph(graphFromForm(form));
      const typed = graph ?? partial ?? editing(flow);
      if (!graph) return showForm(typed, { errors }, 422);
      const todo = String(form.get("do") ?? "save");
      let next = graph;
      if (todo === "add") {
        const type = ADDABLE.includes(String(form.get("add_type"))) ? String(form.get("add_type")) : "message";
        if (graph.steps.length >= MAX_STEPS) return showForm(graph, { errors: [{ step: null, code: "too_many_steps", n: MAX_STEPS }] }, 422);
        next = { steps: [...graph.steps, blankStep(type, graph)] };
      }
      const saved = store.saveDraft(rule.id, next, form.get("rev") ?? -1, now());
      if (saved.conflict) return showForm(next, { error: t.flows.err.conflict }, 409);
      if (todo === "add") return redirect(res, `${base}/form?m=flows.saved#step-${next.steps.at(-1).id}`);
      if (todo !== "publish") return redirect(res, `${base}/form?m=flows.saved`);
      const out = publish(req, rule, next, saved.rev);
      if (out.errors) return showForm(next, { errors: out.errors }, 422);
      if (out.conflict) return showForm(next, { error: t.flows.err.conflict }, 409);
      return redirect(res, `${base}?m=flows.published${out.on ? "_on" : ""}`);
    }
    // A new test code for this automation, replacing the one it had. Shown on its page until it expires.
    if ((m = path.match(/^\/automations\/(\d+)\/test$/)) && form) {
      const current = store.rule(m[1]);
      if (!current || !testCodes || current.archived_at) return notFound(res);
      const out = testCodes.issue(current.id, { userId: me.id, username: me.username });
      if (!out) return page(res, 503, messagePage({ title: t.errors.busyTitle, message: t.errors.busy, isError: true, link: { href: `${BASE}/automations/${current.id}`, label: t.rules.cancel } }), { "Retry-After": "5" });
      record(req, "rules.test_code", { name: current.name });
      log("panel", { decision: "test_code", rule: current.name, id: current.id });
      return redirect(res, `${BASE}/automations/${current.id}?m=rules.test_code#test`);
    }
    // A copy: the form filled with this automation, switched off and named "<name> (copy)", stored only when sent.
    if ((m = path.match(/^\/automations\/(\d+)\/duplicate$/)) && get) {
      const current = store.rule(m[1]);
      if (!current) return notFound(res);
      const copy = { ...current, id: undefined, name: copyName(current.name), enabled: false, archived_at: null, next_since: null, next_known: [] };
      return page(res, 200, ruleFormPage({ ...view(session), ...ruleExtras(), steps: stepsOf(current.id), copyId: current.id, rule: copy, accounts: accountRows(), isNew: true, copyOf: current.name, posts: await postsFor() }));
    }
    // Deleting for good: only an archived automation, and only an administrator (see ACCESS), after asking.
    if ((m = path.match(/^\/automations\/(\d+)\/delete$/)) && get) {
      const current = store.rule(m[1]);
      if (!current) return notFound(res);
      return current.archived_at ? ask(res, session, asks.deleteRule(current)) : redirect(res, `${BASE}/automations?e=rules.not_archived`);
    }
    if ((m = path.match(/^\/automations\/(\d+)\/(toggle|delete|archive|restore)$/)) && form) {
      const current = store.rule(m[1]);
      if (!current) return notFound(res);
      const action = m[2];
      if (action === "delete" && !current.archived_at) return redirect(res, `${BASE}/automations?e=rules.not_archived`);
      if (action === "toggle" && !current.enabled && notWritten(current.id)) return redirect(res, `${BASE}/automations?e=rules.unwritten`);
      if (action === "delete") store.deleteRule(current.id);
      else if (action === "archive") store.archiveRule(current.id, now());
      else if (action === "restore") store.restoreRule(current.id, now());
      else store.setRuleEnabled(current.id, !current.enabled, now());
      const kind = { delete: "rules.removed", archive: "rules.archived", restore: "rules.restored" }[action] ?? (current.enabled ? "rules.paused" : "rules.resumed");
      record(req, kind, { name: current.name });
      log("panel", { decision: `rule_${action === "toggle" ? "toggled" : action === "delete" ? "deleted" : `${action}d`}`, rule: current.name, id: current.id });
      // Back to the list it was done from: the archive for a restore or a delete, the main list otherwise.
      const flash = { delete: "deleted", archive: "archived", restore: "restored", toggle: "toggled" }[action];
      return redirect(res, `${BASE}/automations?${action === "delete" ? "view=archived&" : ""}m=rules.${flash}`);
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

    // ---------- inbox ----------
    // What the page's script asks for now and then: is there something new. JSON, never cached.
    // `open`: the conversation open and in sight in that tab, which the menu's number then leaves out.
    if (path === "/inbox/state" && get) {
      const state = store.inboxState();
      const open = idParam(url.searchParams.get("open"));
      if (open && store.countsUnread(open)) state.unread = Math.max(0, state.unread - 1);
      // `list`: a mark that moves with anything the list of conversations shows (counts, never names).
      return sendJson(res, 200, { ...state, list: store.inboxMark() });
    }
    // The live stream of this tab (see live.js): ids and counts only.
    if (path === "/events" && get) {
      if (!live || crossSite(req)) return notFound(res);
      const refused = live.open({ req, res, session, open: idParam(url.searchParams.get("open")), headers: SECURITY });
      if (refused) return sendJson(res, refused, { ok: false }, { "Retry-After": "60" });
      return;
    }
    // The list of conversations again, as the inbox page (its filters and page) or the list beside a conversation
    // (`side`, `current`) shows it: the fields the page's script builds each one from (see convoView), never HTML.
    if (path === "/inbox/rows" && get) {
      const p = url.searchParams;
      if (p.get("side") === "1") {
        const list = store.contactsPage({}, 15, 0);
        const last = store.lastMessages(list.map((c) => c.id));
        const current = idParam(p.get("current"));
        return sendJson(res, 200, { rows: list.map((c) => convoView(c, last.get(c.id), current)) });
      }
      const filters = inboxFilters(p);
      const total = store.contactCount(filters);
      const n = pageNumber(p.get("page"), pageCount(total, INBOX_PER_PAGE));
      const contacts = store.contactsPage(filters, INBOX_PER_PAGE, (n - 1) * INBOX_PER_PAGE);
      const last = store.lastMessages(contacts.map((c) => c.id));
      return sendJson(res, 200, { rows: contacts.map((c) => convoView(c, last.get(c.id))), total: fill(total === 1 ? t.inbox.totalOne : t.inbox.total, { n: new Intl.NumberFormat(t.lang).format(total) }) });
    }
    if (path === "/inbox" && get) {
      const p = url.searchParams;
      const filters = inboxFilters(p);
      const total = store.contactCount(filters);
      const pages = pageCount(total, INBOX_PER_PAGE);
      const n = pageNumber(p.get("page"), pages);
      const contacts = store.contactsPage(filters, INBOX_PER_PAGE, (n - 1) * INBOX_PER_PAGE);
      // An empty inbox says why it may stay empty: an account not asked for its messages, or nothing ever arrived.
      const setup = total === 0 && filters.filter === "all" && !filters.q ? inboxSetup() : null;
      return page(res, 200, inboxPage({ ...view(session), unreadAll: store.inboxState().unread, pushKey: push?.publicKey ?? null, pushMine: store.pushHashesOf(me.id), contacts, setup, last: store.lastMessages(contacts.map((c) => c.id)), filters, page: n, pages, total, per: INBOX_PER_PAGE, latest: store.inboxState().latest, changed: store.inboxState().changed, flash: flashOf(url), error: errorOf(url) }));
    }
    // The open conversation's script: the messages after the last one it has, as the fields the page builds them from
    // (see messageView), never HTML. As /inbox/state, it does not keep the session alive. `read=1`: the conversation is
    // in sight, so what came in is read, as when the page is opened (from the panel itself, never from another site).
    // `since`: the page's mark of the last change it has (see store.stamp); `changed` then has its messages changed after
    // it (a status, a reaction, an edit), `gone` the ids of those that went away, and `mark` the mark to send next time.
    // `before`: the messages just before that one instead, a page at a time, for the older part of the thread.
    if ((m = path.match(/^\/inbox\/(\d+)\/messages$/)) && get) {
      const contact = store.contact(m[1]);
      if (!contact) return sendJson(res, 404, { messages: [], more: false });
      const num = (k) => (/^\d{1,15}$/.test(url.searchParams.get(k) ?? "") ? Number(url.searchParams.get(k)) : null);
      const before = idParam(url.searchParams.get("before"));
      if (before) {
        const rows = store.messagesBefore(contact.id, before, OLDER_PAGE + 1);
        return sendJson(res, 200, { messages: rows.slice(-OLDER_PAGE).map((r) => messageView(r, contact, me)), older: rows.length > OLDER_PAGE });
      }
      if (url.searchParams.get("read") === "1" && !crossSite(req)) store.markRead(contact.id);
      const after = num("after") ?? 0;
      const since = num("since");
      // The mark first: a change after it comes again next time, never goes missing.
      const mark = store.inboxState().changed;
      const rows = store.messagesAfter(contact.id, after, LIVE_MAX + 1);
      const out = { messages: rows.slice(0, LIVE_MAX).map((r) => messageView(r, contact, me)), more: rows.length > LIVE_MAX, mark };
      if (since !== null) {
        const changed = store.messagesChanged(contact.id, since, after, LIVE_MAX + 1);
        out.changed = changed.slice(0, LIVE_MAX).map((r) => messageView(r, contact, me));
        out.gone = store.goneSince(contact.id, since);
        if (changed.length > LIVE_MAX) out.more = true;
      }
      return sendJson(res, 200, out);
    }
    // ---------- quick replies ----------
    if (path === "/inbox/replies" && get) return showQuick(res, session, { flash: flashOf(url), error: errorOf(url) });
    if (path === "/inbox/replies" && form) {
      const typed = readQuick(form);
      if (Object.keys(typed.errors).length) return showQuick(res, session, { typed: { new: typed }, errors: { new: typed.errors }, error: t.quick.err.form }, 422);
      if (!stillAllowed(session, req.method, path)) return forbidden(res);
      if (store.addQuickReply(typed.title, typed.text, now()) == null) return showQuick(res, session, { typed: { new: typed }, error: fill(t.quick.err.full, { n: QUICK_MAX }) }, 422);
      record(req, "quick.added", { name: typed.title });
      return redirect(res, `${BASE}/inbox/replies?m=quick.added`);
    }
    if ((m = path.match(/^\/inbox\/replies\/(\d+)(\/delete)?$/))) {
      const reply = store.quickReply(m[1]);
      if (!reply) return notFound(res);
      if (m[2]) {
        if (get) return ask(res, session, asks.deleteQuick(reply));
        if (!stillAllowed(session, req.method, path)) return forbidden(res);
        store.deleteQuickReply(reply.id);
        record(req, "quick.deleted", { name: reply.title });
        return redirect(res, `${BASE}/inbox/replies?m=quick.deleted`);
      }
      if (!form) return notFound(res);
      const typed = readQuick(form);
      if (Object.keys(typed.errors).length) return showQuick(res, session, { typed: { [reply.id]: typed }, errors: { [reply.id]: typed.errors }, error: t.quick.err.form }, 422);
      if (!stillAllowed(session, req.method, path)) return forbidden(res);
      store.updateQuickReply(reply.id, typed.title, typed.text, now());
      record(req, "quick.changed", { name: typed.title });
      return redirect(res, `${BASE}/inbox/replies?m=quick.saved#quick-${reply.id}`);
    }
    if ((m = path.match(/^\/inbox\/(\d+)(?:\/(reply|close|reopen|retry|delete))?$/))) {
      const contact = store.contact(m[1]);
      if (!contact) return notFound(res);
      const action = m[2] ?? null;
      // The history names the conversation by its number here, never the person.
      const n = contact.id;
      if (!action) {
        if (!get) return notFound(res);
        // Opening the conversation is reading it, when it was opened from the panel itself (or typed in): a link on
        // another site must not mark anything read.
        // What was unread when it was opened: the thread marks where it starts.
        const fresh = contact.closed ? 0 : contact.unread;
        if (!crossSite(req)) store.markRead(contact.id);
        requestContext().unread = store.inboxState().unread;
        // `before`: the older part of the thread, for a browser without the page's script.
        const before = idParam(url.searchParams.get("before"));
        // Back from sending a reply: the composer is ready for the next one.
        const sent = url.searchParams.get("m") === "inbox.sent" || url.searchParams.get("m") === "inbox.retried";
        // A quick reply picked without the page's script: its text in the composer, ready to be changed and sent.
        const quick = idParam(url.searchParams.get("quick"));
        const draft = quick ? (store.quickReply(quick)?.text ?? "") : "";
        return showThread(res, session, store.contact(contact.id), { flash: flashOf(url), error: errorOf(url), fresh: before ? 0 : fresh, before, focus: sent || Boolean(draft), draft });
      }
      if (action === "delete" && get) return ask(res, session, asks.deleteContact(contact));
      if (!form) return notFound(res);
      // A reply of the panel that failed for good, sent again: the same message back in the queue. Only when nothing
      // says it may have gone out, and while the window is open.
      if (action === "retry") {
        const id = idParam(form.get("message"));
        const row = id ? store.message(id) : null;
        const w = inbox.window(contact);
        const ok = Boolean(row && row.contact_id === contact.id && retryable(row) && (w.kind === "standard" || w.kind === "human_agent") && stillAllowed(session, req.method, path) && store.requeueReply(id, now(), RETRY_UNSAFE));
        if (!ok) return json(req) ? sendJson(res, 422, { ok: false, error: t.inbox.chat.retryRefused }) : redirect(res, `${BASE}/inbox/${contact.id}?e=inbox.retry`);
        record(req, "inbox.reply", { n });
        log("panel", { decision: "reply_requeued", account_id: contact.account_id });
        setImmediate(() => processor.tick().catch((e) => log("tick_error", { level: "error", error: String(e.message ?? e) })));
        return json(req) ? sendJson(res, 200, { ok: true, message: messageView(store.message(id), contact, me) }) : redirect(res, `${BASE}/inbox/${contact.id}?m=inbox.retried`);
      }
      if (action === "close" || action === "reopen") {
        store.setClosed(contact.id, action === "close");
        record(req, action === "close" ? "inbox.closed" : "inbox.reopened", { n });
        return redirect(res, `${BASE}/inbox/${contact.id}?m=inbox.${action === "close" ? "closed" : "reopened"}`);
      }
      if (action === "delete") {
        store.deleteContact(contact.id);
        record(req, "inbox.deleted", { n });
        log("panel", { decision: "contact_deleted" });
        return redirect(res, `${BASE}/inbox?m=inbox.deleted`);
      }
      // A reply: text only, within Instagram's limit, and only while the person's 24-hour window is open, as the
      // server sees it now. It goes out through the queue, with the private replies and their hourly budget.
      const text = typedText(form.get("text"));
      let problem = null;
      // Inside 24 hours, or up to 7 days as a human agent while that setting is on.
      const w = inbox.window(contact);
      if (w.kind === "never") problem = t.inbox.windowNever;
      else if (w.kind === "closed") problem = w.age >= HUMAN_AGENT_MS ? t.inbox.windowClosed7 : t.inbox.windowClosed;
      else if (!text) problem = t.inbox.err.empty;
      else if (replyTooLong(text)) problem = t.inbox.err.long;
      // The page's script sends it in the background (Accept: application/json) and reads the answer: the message as
      // the thread shows it, or why it was refused. Nothing is queued then.
      if (problem) return json(req) ? sendJson(res, 422, { ok: false, error: problem }) : showThread(res, session, contact, { draft: text, errors: { text: problem }, error: problem }, 422);
      if (!stillAllowed(session, req.method, path)) return json(req) ? sendJson(res, 403, { ok: false, error: t.errors.role }) : forbidden(res);
      const id = inbox.queueReply(contact, text, me.username);
      record(req, "inbox.reply", { n });
      log("panel", { decision: "reply_queued", account_id: contact.account_id });
      setImmediate(() => processor.tick().catch((e) => log("tick_error", { level: "error", error: String(e.message ?? e) })));
      if (json(req)) return sendJson(res, 200, { ok: true, message: messageView(store.message(id), store.contact(contact.id), me) });
      return redirect(res, `${BASE}/inbox/${contact.id}?m=inbox.sent`);
    }

    // ---------- contacts ----------
    if (path === "/contacts" && get) {
      const f = contactFilters(url.searchParams);
      const total = store.directoryCount(f);
      const pages = pageCount(total, CONTACTS_PER_PAGE);
      const n = pageNumber(url.searchParams.get("page"), pages);
      const list = store.directoryPage(f, CONTACTS_PER_PAGE, (n - 1) * CONTACTS_PER_PAGE);
      const ids = list.map((c) => c.id);
      return page(
        res,
        200,
        contactsPage({ ...view(session), contacts: list, tagsOf: store.tagsOf(ids), automationsOf: store.automationsOf(ids), accounts: accountRows(), rules: ruleNames(), tags: store.tags(), filters: { q: f.q, tag: f.tag ?? "", rule: f.rule ?? "" }, keep: keepDays(), page: n, pages, total, per: CONTACTS_PER_PAGE, flash: flashOf(url), error: errorOf(url) }),
      );
    }
    if (path === "/contacts/export") {
      const f = contactFilters(get ? url.searchParams : form);
      if (get) return ask(res, session, { ...asks.exportContacts({ q: f.q, tag: f.tag, rule: f.rule }), body: `${t.contacts.exportBody} ${fill(store.directoryCount(f) === 1 ? t.contacts.totalOne : t.contacts.total, { n: store.directoryCount(f) })}.` });
      const rows = store.directoryPage(f, EXPORT_MAX, 0);
      const ids = rows.map((c) => c.id);
      const tags = store.tagsOf(ids);
      const reached = store.automationsOf(ids);
      const names = new Map(accounts.list().map((a) => [a.id, a.username ? `@${a.username}` : a.id]));
      const c = t.contacts.csv;
      const iso = (ms) => (ms ? new Date(Number(ms)).toISOString() : "");
      const lines = [[c.id, c.username, c.account, c.first, c.last, c.in, c.out, c.automations, c.tags]];
      for (const r of rows) lines.push([r.id, r.username ?? "", names.get(r.account_id) ?? r.account_id, iso(r.first_at), iso(r.last_at), r.msgs_in, r.msgs_out, (reached.get(r.id) ?? []).map((x) => x.rule).join("; "), (tags.get(r.id) ?? []).map((x) => x.name).join("; ")]);
      record(req, "contacts.exported", { n: rows.length });
      log("panel", { decision: "contacts_exported", n: rows.length });
      res.writeHead(200, { ...SECURITY, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="replybits-contacts-${dayOf(now())}.csv"` });
      return res.end(toCsv(lines));
    }
    if ((m = path.match(/^\/contacts\/tags\/(\d+)\/delete$/))) {
      const tag = store.tag(m[1]);
      if (!tag) return notFound(res);
      if (get) return ask(res, session, asks.deleteTag(tag));
      store.deleteTag(tag.id);
      record(req, "tags.deleted", { name: tag.name });
      return redirect(res, `${BASE}/contacts?m=tags.deleted`);
    }
    if ((m = path.match(/^\/contacts\/(\d+)(?:\/(delete|tags|note)|\/tags\/(\d+)\/remove)?$/))) {
      const contact = store.contact(m[1]);
      if (!contact) return notFound(res);
      const action = m[3] ? "remove" : (m[2] ?? null);
      if (!action) {
        if (!get) return notFound(res);
        const a = accounts.get(contact.account_id);
        return page(
          res,
          200,
          contactPage({ ...view(session), contact, account: a ? { id: a.id, username: a.username } : null, counts: store.contactCounts(contact.id), automations: store.automationsOf([contact.id]).get(contact.id), rules: ruleNames(), tags: store.tagsOf([contact.id]).get(contact.id), allTags: store.tags(), flash: flashOf(url), error: errorOf(url) }),
        );
      }
      if (action === "delete") {
        if (get) return ask(res, session, asks.deleteContactRecord(contact));
        store.deleteContact(contact.id);
        record(req, "contacts.deleted", { n: contact.id });
        log("panel", { decision: "contact_deleted" });
        return redirect(res, `${BASE}/contacts?m=contacts.deleted`);
      }
      if (!form) return notFound(res);
      // Back to the page the form was on: the contact or the conversation.
      const back = safeBack(form.get("back")) ?? `${BASE}/contacts/${contact.id}`;
      const join = (key) => `${back}${back.includes("?") ? "&" : "?"}${key}`;
      // The internal note: sealed in the database, never in the history (only that it changed).
      if (action === "note") {
        const text = String(form.get("note") ?? "").replace(/\r\n?/g, "\n").trim();
        if ([...text].length > NOTE_MAX) return redirect(res, join("e=contacts.note_long"));
        if (!stillAllowed(session, req.method, path)) return forbidden(res);
        store.setNote(contact.id, text, me.username, now());
        record(req, "contacts.note", { n: contact.id });
        return redirect(res, join("m=contacts.noted"));
      }
      if (action === "remove") {
        store.removeContactTag(contact.id, m[3]);
        return redirect(res, join("m=contacts.untagged"));
      }
      const out = store.addContactTag(contact.id, form.get("tag"), now());
      if (!out.ok) return redirect(res, join(`e=tags.${out.reason}`));
      return redirect(res, join("m=contacts.tagged"));
    }
    if (path === "/simulator" && get) return page(res, 200, simulatorPage({ ...view(session), accounts: accountRows() }));
    if (path === "/simulator" && form) {
      const typedTrigger = String(form.get("trigger") ?? "comment");
      const trigger = TRIGGERS.includes(typedTrigger) ? typedTrigger : "comment";
      const input = { trigger, first: trigger === "dm" && form.get("first") === "1", text: NO_KEYWORDS.includes(trigger) ? "" : String(form.get("text") ?? "").replace(/\r\n?/g, "\n"), account: String(form.get("account") ?? ""), media: trigger === "comment" ? String(form.get("media") ?? "").trim() : "", user: String(form.get("user") ?? "").trim(), username: String(form.get("username") ?? "").trim().replace(/^@/, "").slice(0, 30), where: trigger === "mention" && form.get("where") === "other" ? "other" : "own" };
      // {username} as it would be filled: the name typed, or an example.
      const named = (text) => fillUsername(text, USERNAME_OK.test(input.username) ? input.username : t.simulator.sampleUsername);
      // Nothing is stored: decide() only reads.
      const result = processor.decide({ trigger, first: input.first, accountId: input.account || null, commentId: "", userId: input.user || "simulator", mediaId: input.media || null, text: input.text, own: Boolean(input.account) && input.user === input.account }, { anyAccount: !input.account });
      return page(res, 200, simulatorPage({ ...view(session), accounts: accountRows(), input, result, steps: result.rule?.id ? (store.flow(result.rule.id)?.graph ?? null) : null, preview: (text) => (result.rule ? processor.preview(result.rule, named(text)) : named(text)), named }));
    }

    // An incoming message, made up: stored as a real one from a made-up person, marked simulated, then shown.
    if (path === "/simulator/dm" && form) {
      const accountId = String(form.get("account") ?? "");
      const text = typedText(form.get("text")).slice(0, 1000);
      const typed = String(form.get("username") ?? "").trim().replace(/^@/, "");
      if (!accounts.get(accountId) || !text) return redirect(res, `${BASE}/simulator?e=simulator.dm`);
      const contact = inbox.simulate({ accountId, username: /^[\w.]{1,30}$/.test(typed) ? typed : null, text });
      record(req, "inbox.simulated", { n: contact.id });
      return redirect(res, `${BASE}/inbox/${contact.id}?m=inbox.simulated`);
    }

    // ---------- settings: a page per tab ----------
    const TAB_PATHS = { "/settings": "general", "/settings/apps": "apps", "/settings/notifications": "notify", "/settings/log": "log" };
    if (Object.hasOwn(TAB_PATHS, path) && get) return showSettings(res, session, TAB_PATHS[path], { req, flash: flashOf(url), error: errorOf(url) });
    if (path === "/settings/history" && get) return showHistory(res, session, url.searchParams.get("page"));
    if ((m = path.match(/^\/settings\/(behaviour|notify|errors)$/)) && form) {
      // Only the fields this form sent: each tab saves its own. A secret's clear_ flag counts as sending it.
      const group = { behaviour: ["dryRun", "humanAgent", "appSync", "appSyncMinutes", "hourlyBudget", "personDailyCap", "overLimitMinutes", "publicReplyBudget", "retentionDays", "linkDays", "conversationDays", "taggedContactDays", "language", "sessionIdleMinutes"], notify: ["notifyWebhookUrl", "notifyWebhookSecret", "telegramBotToken", "telegramChatId"], errors: ["errorDsn"] }[m[1]];
      const keys = group.filter((k) => form.has(k) || form.has(`clear_${k}`));
      const values = Object.fromEntries(keys.map((k) => [k, String(form.get(k) ?? "")]));
      // The tab the form is on, and the block within it.
      const logOnly = keys.length > 0 && keys.every((k) => ["retentionDays", "linkDays", "conversationDays", "taggedContactDays"].includes(k));
      const tab = m[1] !== "behaviour" ? "notify" : logOnly ? "log" : "general";
      const block = m[1] !== "behaviour" ? m[1] : logOnly ? "retention" : keys.includes("dryRun") ? "dry-run" : keys.includes("humanAgent") ? "human-agent" : keys.some((k) => k === "appSync" || k === "appSyncMinutes") ? "app-sync" : keys.includes("language") ? "language" : keys.includes("sessionIdleMinutes") ? "session" : keys.includes("overLimitMinutes") ? "over-limit" : "behaviour";
      const tabPath = { general: "/settings", notify: "/settings/notifications", log: "/settings/log" }[tab];
      // Fewer days deletes log entries at once: that is asked first, with what was typed carried along. Nothing is
      // saved or deleted until the answer comes back with `confirm`.
      const from = config.retentionDays;
      const to = keys.includes("retentionDays") ? Number(values.retentionDays) : from;
      const leaving = Number.isInteger(to) && to >= 1 && to < from ? store.leavingLog(now(), from, to) : 0;
      if (leaving > 0 && form.get("confirm") !== "1") return ask(res, session, asks.retentionDown(values, to, leaving));
      const out = settings.save(values, { clear: keys.filter((k) => form.get(`clear_${k}`) === "1"), ip: who(req) });
      // A new retention applies now, after the answer has gone out.
      if (out.changed.includes("retentionDays"))
        setImmediate(() => {
          prune();
          if (leaving > 0) record(req, "log.trimmed", { days: config.retentionDays, n: leaving });
        });
      if (Object.keys(out.errors).length) return showSettings(res, session, tab, { req, errors: settingErrors(out.errors), typed: values, error: t.settings.notSaved }, 422);
      // Switched on again by hand: Meta's earlier refusal no longer explains anything.
      if (out.changed.includes("humanAgent") && config.humanAgent) store.deleteSetting("human_agent_refused");
      return redirect(res, `${BASE}${tabPath}?m=${out.changed.length ? "settings.saved" : "settings.same"}#${block}`);
    }
    if ((m = path.match(/^\/settings\/clear\/(\w+)$/)) && get) {
      const question = asks.clearSecret(settings.view(), m[1]);
      return question ? ask(res, session, question) : redirect(res, `${BASE}/settings/notifications`);
    }
    if (path === "/settings/dry-run-off" && get) return config.dryRun ? ask(res, session, asks.dryRunOff(settings.view())) : redirect(res, `${BASE}/settings#dry-run`);
    if (path === "/settings/errors/test" && form) return redirect(res, `${BASE}/settings/notifications?${(await reporter.test()) ? "m=errors.sent" : "e=errors.failed"}#errors`);
    if (path === "/settings/apps/new" && get) return page(res, 200, appFormPage({ ...view(session), app: { name: "", appId: "", loginConfigId: "" }, isNew: true, webhookUrl: config.publicUrl ? `${config.publicUrl}/webhook` : null, callbackUrl: connector.redirectUri }));
    const appInput = () => ({ name: form.get("name"), appId: form.get("app_id"), appSecret: form.get("app_secret"), loginConfigId: form.get("login_config_id"), verifyToken: form.get("verify_token") });
    if (path === "/settings/apps" && form) {
      const out = apps.add(appInput(), who(req));
      if (Object.keys(out.errors).length) return page(res, 422, appFormPage({ ...view(session), app: { name: form.get("name") ?? "", appId: form.get("app_id") ?? "", loginConfigId: form.get("login_config_id") ?? "" }, errors: appErrors(out.errors), isNew: true, webhookUrl: config.publicUrl ? `${config.publicUrl}/webhook` : null, callbackUrl: connector.redirectUri }));
      return redirect(res, `${BASE}/settings/apps?m=apps.saved`);
    }
    if ((m = path.match(/^\/settings\/apps\/(\d+)$/))) {
      const current = appRows().find((a) => a.id === Number(m[1]));
      if (!current) return notFound(res);
      const shared = { ...view(session), isNew: false, webhookUrl: config.publicUrl ? `${config.publicUrl}/webhook` : null, callbackUrl: connector.redirectUri };
      if (get) return page(res, 200, appFormPage({ ...shared, app: current }));
      const out = apps.update(current.id, appInput(), who(req));
      if (Object.keys(out.errors).length) return page(res, 422, appFormPage({ ...shared, app: { ...current, name: form.get("name") ?? "", appId: form.get("app_id") ?? "", loginConfigId: form.get("login_config_id") ?? "" }, errors: appErrors(out.errors) }));
      return redirect(res, `${BASE}/settings/apps?m=apps.saved`);
    }
    // ---------- an app's webhook ----------
    if ((m = path.match(/^\/settings\/apps\/(\d+)\/(webhook\/check|webhook\/set|verify-token)$/))) {
      const app = apps.get(Number(m[1]));
      if (!app) return json(req) ? sendJson(res, 404, { ok: false }) : notFound(res);
      const back = `${BASE}/settings/apps`;
      if (m[2] === "verify-token" && form) return sendJson(res, 200, { ok: true, value: app.verify_token }, { "Cache-Control": "no-store" });
      if (m[2] === "webhook/set" && get) return config.publicUrl ? ask(res, session, asks.setWebhook({ id: app.id, name: app.name }, `${config.publicUrl}/webhook`)) : redirect(res, `${back}#webhook-${app.id}`);
      if (m[2] === "webhook/check" && form) {
        const out = await checkWebhook({ meta, app, publicUrl: config.publicUrl, redact: log.redact });
        if (!stillAllowed(session, req.method, path)) return forbidden(res);
        store.setSetting(`webhook_check:${app.id}`, JSON.stringify({ ...out, at: now() }));
        log("panel", { decision: "webhook_checked", app: app.name, ok: out.ok, missing: out.missing ?? null });
        return redirect(res, `${back}?m=apps.checked#webhook-${app.id}`);
      }
      if (m[2] === "webhook/set" && form) {
        const out = await configureWebhook({ meta, app, publicUrl: config.publicUrl, redact: log.redact });
        if (!stillAllowed(session, req.method, path)) return forbidden(res);
        log("panel", { level: out.ok ? "info" : "warn", decision: out.ok ? "webhook_set" : "webhook_refused", app: app.name, fields: out.fields ?? null, refused: out.refused.map((r) => r.fields) });
        if (!out.ok) {
          store.setSetting(`webhook_check:${app.id}`, JSON.stringify({ ok: false, error: out.refused.at(-1)?.error ?? out.reason, at: now() }));
          return showSettings(res, session, "apps", { req, error: fill(t.apps.webhook.setFailed, { error: out.refused.at(-1)?.error ?? "" }) }, 502);
        }
        record(req, "apps.webhook_set", { name: app.name });
        const check = await checkWebhook({ meta, app, publicUrl: config.publicUrl, redact: log.redact });
        store.setSetting(`webhook_check:${app.id}`, JSON.stringify({ ...check, at: now() }));
        return showSettings(res, session, "apps", { req, flash: fill(t.apps.webhook.setOk, { fields: out.fields.split(",").join(", ") }) });
      }
      return notFound(res);
    }
    if ((m = path.match(/^\/settings\/apps\/(\d+)\/delete$/)) && get) {
      const current = appRows().find((a) => a.id === Number(m[1]));
      return current ? ask(res, session, asks.removeApp(current)) : notFound(res);
    }
    if ((m = path.match(/^\/settings\/apps\/(\d+)\/delete$/)) && form) {
      const out = apps.remove(m[1], who(req));
      return redirect(res, `${BASE}/settings/apps${out.ok ? "?m=apps.removed" : out.reason === "in_use" ? "?e=apps.in_use" : ""}`);
    }

    // ---------- my account ----------
    if (path === "/account" && get) return showAccount(res, session, { flash: flashOf(url) });
    // Language and theme: kept for the user, and copied to cookies for the sign-in page.
    // The page's script sends the theme alone (`only=theme`) as soon as one is picked, and asks for JSON: the answer is
    // then a small object instead of a page. Same checks, same cookies.
    if (path === "/account/preferences" && form) {
      const json = /\bapplication\/json\b/.test(String(req.headers.accept ?? ""));
      const themeOnly = form.get("only") === "theme";
      const theme = String(form.get("theme") ?? "auto");
      const lang = themeOnly ? (validLang(me.lang) ?? "") : String(form.get("lang") ?? "");
      if (!THEMES.includes(theme) || (lang && !validLang(lang))) {
        if (json) return sendJson(res, 422, { ok: false });
        return showAccount(res, session, { error: t.settings.err.invalid }, 422);
      }
      store.updateUser(me.id, { theme: theme === "auto" ? null : theme, lang: lang || null }, now());
      const cookies = userPrefCookies(req, { theme, lang });
      if (json) return sendJson(res, 200, { ok: true, theme }, { "Set-Cookie": cookies });
      return redirect(res, `${BASE}/account?m=account.saved`, { "Set-Cookie": cookies });
    }
    // The menu folded to its icons or open: only a cookie, then back to the page the button was on.
    if (path === "/account/sidebar" && form) {
      const folded = form.get("nav") === "folded";
      return redirect(res, safeBack(form.get("back")) ?? BASE, { "Set-Cookie": prefCookie(req, "nav", folded ? "folded" : null) });
    }
    if (path === "/account/password" && form) {
      const next = String(form.get("new") ?? "");
      const errors = {};
      const mine = { name: me.username };
      if (auth.blockedFor(req, "password", mine)) return showAccount(res, session, { error: fill(t.login.limited, { minutes: auth.blockedFor(req, "password", mine) }) }, 429);
      const currentOk = await auth.checkPassword(req, me, String(form.get("current") ?? ""));
      if (!stillAllowed(session, req.method, path)) return forbidden(res);
      if (!currentOk) {
        auth.fail(req, "password", mine);
        errors.current = t.security.err.current;
      } else if (next.length < PASSWORD_MIN || next.length > 256) errors.new = fill(t.security.err.short, { min: PASSWORD_MIN });
      else if (next !== String(form.get("confirm") ?? "")) errors.confirm = t.security.err.confirm;
      if (Object.keys(errors).length) return showAccount(res, session, { errors }, 422);
      await auth.setPassword(me.id, next);
      if (!stillAllowed(session, req.method, path)) return forbidden(res);
      auth.endOthers(session);
      record(req, "auth.password_changed");
      log("panel", { decision: "password_changed" });
      return redirect(res, `${BASE}/account?m=security.password`);
    }
    const second = { userId: me.id };
    if (path === "/account/recovery" && get) return auth.totp.enabled(me.id) ? ask(res, session, asks.newRecovery()) : redirect(res, `${BASE}/account`);
    if (path === "/account/recovery" && form) {
      if (auth.blockedFor(req, "second", second)) return showAccount(res, session, { error: fill(t.login.limited, { minutes: auth.blockedFor(req, "second", second) }) }, 429);
      if (!auth.totp.check(me.id, form.get("code"))) {
        auth.fail(req, "second", second);
        return ask(res, session, asks.newRecovery({ recoveryCode: t.login2.wrong }), 422, { error: t.login2.wrong });
      }
      record(req, "auth.recovery_new");
      return page(res, 200, recoveryCodesPage({ ...view(session), codes: auth.totp.newRecoveryCodes(me.id) }));
    }
    if (path === "/account/authenticator" && form) {
      const mine = { name: me.username };
      if (auth.blockedFor(req, "password", mine) || auth.blockedFor(req, "second", second)) return showAccount(res, session, { error: fill(t.login.limited, { minutes: Math.max(auth.blockedFor(req, "password", mine), auth.blockedFor(req, "second", second)) }) }, 429);
      // Turning it on takes the password. Moving to another app takes the password and a code of the current one.
      const on = auth.totp.enabled(me.id);
      const passwordOk = await auth.checkPassword(req, me, String(form.get("password") ?? ""));
      if (!stillAllowed(session, req.method, path)) return forbidden(res);
      if (!passwordOk) auth.fail(req, "password", mine);
      const ok = passwordOk && (!on || auth.totp.check(me.id, form.get("code")));
      if (!ok) {
        if (passwordOk) auth.fail(req, "second", second);
        return showAccount(res, session, { errors: { replace: on ? t.security.err.replace : t.security.err.current } }, 422);
      }
      auth.totp.forgetPending(me.id); // a secret somebody else may have looked at is never offered again
      return redirect(res, `${BASE}/setup`, { "Set-Cookie": auth.begin(req, "enroll", me.id, { remember: session.remember }) });
    }
    if (path === "/account/two-step/off" && get) return auth.totp.enabled(me.id) ? ask(res, session, asks.twoStepOff()) : redirect(res, `${BASE}/account`);
    if (path === "/account/two-step/off" && form) {
      if (auth.blockedFor(req, "second", second)) return showAccount(res, session, { error: fill(t.login.limited, { minutes: auth.blockedFor(req, "second", second) }) }, 429);
      const passwordOk = auth.totp.enabled(me.id) && (await auth.checkPassword(req, me, String(form.get("password") ?? "")));
      if (!stillAllowed(session, req.method, path)) return forbidden(res);
      const ok = passwordOk && auth.totp.check(me.id, form.get("code"));
      if (!ok) {
        auth.fail(req, "second", second);
        return ask(res, session, asks.twoStepOff({ off: t.security.err.replace }), 422, { error: t.security.err.replace });
      }
      auth.totp.disable(me.id);
      record(req, "auth.totp_disabled");
      log("panel", { level: "warn", decision: "totp_disabled" });
      return redirect(res, `${BASE}/account?m=security.off`);
    }
    // ---------- browser notifications ----------
    // A browser said yes: its subscription (from PushManager), for this user. The page's script sends it and reads JSON.
    if (path === "/account/push" && form) {
      if (!push) return sendJson(res, 404, { ok: false });
      const out = await push.subscribe(me.id, { endpoint: form.get("endpoint"), p256dh: form.get("p256dh"), auth: form.get("auth"), label: deviceLabel(req.headers["user-agent"]), sessionHash: session.idHash }, { still: () => stillAllowed(session, req.method, path) });
      if (out.error === "gone") return sendJson(res, 403, { ok: false });
      if (out.error) return sendJson(res, 422, { ok: false, error: t.push.err[out.error] });
      record(req, "push.subscribed");
      return sendJson(res, 200, { ok: true });
    }
    // The browser said no more: only its own address, only this user's.
    if (path === "/account/push/remove" && form) {
      const done = store.removePushEndpoint(String(form.get("endpoint") ?? ""), me.id);
      if (done) record(req, "push.removed");
      return sendJson(res, 200, { ok: true, removed: done });
    }
    if (path === "/account/notifications" && form) {
      store.updateUser(me.id, { push_preview: form.get("preview") === "1" ? 1 : 0 }, now());
      return redirect(res, `${BASE}/account?m=push.saved#notifications`);
    }
    if (path === "/account/push/test" && form) {
      const n = push ? push.test(me.id) : 0;
      return redirect(res, `${BASE}/account?m=${n ? "push.test" : "push.none"}#notifications`);
    }
    if ((m = path.match(/^\/account\/push\/(\d+)\/delete$/))) {
      const mine = store.pushSubscriptionsOf(me.id).find((x) => x.id === Number(m[1]));
      if (get) return mine ? ask(res, session, asks.removeBrowser(mine)) : notFound(res);
      if (mine && store.removePushSubscription(mine.id, me.id)) record(req, "push.removed");
      return redirect(res, `${BASE}/account?m=push.removed#notifications`);
    }
    if (path === "/account/sessions/others" && get) return ask(res, session, asks.closeOthers());
    if (path === "/account/sessions/others" && form) {
      if (auth.endOthers(session)) record(req, "auth.sessions_closed");
      return redirect(res, `${BASE}/account?m=security.others`);
    }
    if ((m = path.match(/^\/account\/sessions\/([0-9a-f]{16})\/delete$/)) && get) {
      const mine = m[1] === session.idHash.slice(0, 16);
      return mine || auth.sessions(me.id).some((x) => x.key === m[1]) ? ask(res, session, asks.closeSession(m[1], mine)) : notFound(res);
    }
    if ((m = path.match(/^\/account\/sessions\/([0-9a-f]{16})\/delete$/)) && form) {
      if (m[1] === session.idHash.slice(0, 16)) return logout(req, res, session);
      // Only one of this user's own sessions: a key of somebody else's matches nothing here.
      if (auth.endByKey(me.id, m[1])) record(req, "auth.session_closed");
      return redirect(res, `${BASE}/account?m=security.session`);
    }

    // ---------- users (administrators only, see ACCESS) ----------
    if (path === "/settings/users" && get) return showUsers(res, session, { flash: flashOf(url), page: url.searchParams.get("page") });
    if (path === "/settings/users" && form) {
      const typed = { username: cleanUsername(form.get("username")), role: String(form.get("role") ?? "") };
      const password = String(form.get("password") ?? "");
      const errors = {};
      if (!USERNAME.test(typed.username)) errors.username = t.users.err.username;
      else if (store.userByName(typed.username)) errors.username = t.users.err.taken;
      if (!ROLES.includes(typed.role)) errors.role = t.users.err.role;
      if (password.length < PASSWORD_MIN || password.length > 256) errors.password = fill(t.security.err.short, { min: PASSWORD_MIN });
      else if (password !== String(form.get("confirm") ?? "")) errors.confirm = t.security.err.confirm;
      // The fields first, so a typo does not cost the administrator's code; then who is asking.
      if (Object.keys(errors).length) return showUsers(res, session, { typed, errors, error: t.settings.notSaved }, 422);
      const proof = await reauth(req, session, form, path);
      if (proof?.denied) return forbidden(res);
      if (proof) return showUsers(res, session, { typed, errors: { me: proof.error }, error: proof.error }, proof.status);
      const hash = await hashOne(password);
      if (!stillAllowed(session, req.method, path)) return forbidden(res);
      const out = users.add({ username: typed.username, role: typed.role, hash });
      if (!out.ok) return showUsers(res, session, { typed, errors: { username: t.users.err[out.reason] ?? t.users.err.username }, error: t.settings.notSaved }, 422);
      record(req, "users.created", { name: typed.username, role: typed.role });
      log("panel", { decision: "user_created", role: typed.role });
      return redirect(res, `${BASE}/settings/users?m=users.added`);
    }
    if ((m = path.match(/^\/settings\/users\/(\d+)(?:\/([a-z-]+))?$/))) {
      const target = store.user(m[1]);
      if (!target) return notFound(res);
      const action = m[2] ?? null;
      const meTotp = auth.totp.enabled(me.id);
      const self = target.id === me.id;
      if (!action) return get ? showUser(res, session, target, { flash: flashOf(url), error: errorOf(url) }) : notFound(res);
      // Every action on a user asks first, with the acting administrator's own password; an unknown one is not a page.
      const question = Object.hasOwn(USER_ACTIONS, action) ? USER_ACTIONS[action] : null;
      if (!question) return notFound(res);
      // Another administrator's password and second step are reset here; one's own, in Mi cuenta.
      if (self && (action === "password" || action === "two-step")) return showUser(res, session, target, { error: t.users.err.self }, 409);
      if (get) return ask(res, session, question(target, meTotp));
      const again = (errors, status = 422) => ask(res, session, question(target, meTotp, errors), status, { error: errors.me ?? Object.values(errors)[0] });
      // A new password is checked before the administrator's code is spent on it.
      const next = String(form.get("new") ?? "");
      if (action === "password") {
        if (next.length < PASSWORD_MIN || next.length > 256) return again({ new: fill(t.security.err.short, { min: PASSWORD_MIN }) });
        if (next !== String(form.get("confirm") ?? "")) return again({ confirm: t.security.err.confirm });
      }
      const proof = await reauth(req, session, form, path);
      if (proof?.denied) return forbidden(res);
      if (proof) return again({ me: proof.error }, proof.status);
      const done = (to = `${BASE}/settings/users/${target.id}?m=users.saved`) => (self ? logout(req, res, session) : redirect(res, to));
      const refused = (out) => showUser(res, session, store.user(target.id) ?? target, { error: t.users.err[out.reason] ?? t.users.err.last_admin }, 409);
      if (action === "enable") {
        users.setDisabled(target.id, false);
        record(req, "users.enabled", { name: target.username });
        return redirect(res, `${BASE}/settings/users/${target.id}?m=users.saved`);
      }
      if (action === "disable") {
        const out = users.setDisabled(target.id, true);
        if (!out.ok) return refused(out);
        record(req, "users.disabled", { name: target.username });
        return done();
      }
      if (action === "role") {
        const role = String(form.get("role") ?? "");
        const out = users.setRole(target.id, role);
        if (!out.ok) return refused(out);
        record(req, "users.role", { name: target.username, role });
        return done();
      }
      if (action === "password") {
        const hash = await hashOne(next);
        if (!stillAllowed(session, req.method, path)) return forbidden(res);
        users.resetPassword(target.id, hash);
        record(req, "users.password_reset", { name: target.username });
        return done();
      }
      if (action === "two-step") {
        auth.totp.reset(target.id);
        record(req, "users.totp_reset", { name: target.username });
        return done();
      }
      // delete
      const out = users.remove(target.id);
      if (!out.ok) return refused(out);
      record(req, "users.deleted", { name: target.username });
      return done(`${BASE}/settings/users?m=users.deleted`);
    }

    return notFound(res);
  }

  function logout(req, res, session) {
    log("panel", { decision: "logout" });
    // This session's live streams end with it.
    setImmediate(() => live?.sweep());
    // The session cookie is ended by name. Clear-Site-Data leaves the other cookies alone: they only hold the theme
    // and the language, and the sign-in page that comes next should keep them.
    return redirect(res, `${BASE}/login`, { "Set-Cookie": auth.end(req, session), "Clear-Site-Data": '"storage", "cache"' });
  }

  // Where a session that is not the panel yet must be: the code, the authenticator setup, or a new password.
  const HOME = { pending: "/login/code", enroll: "/setup", change: "/password" };
  // After both steps: the panel, or first a password of one's own when somebody else chose the current one.
  // The session cookie, and the copies of the user's theme and language for the next sign-in page.
  const afterSignIn = (req, user, { remember = false } = {}) => {
    store.updateUser(user.id, { last_login: now() }, now());
    return [auth.begin(req, user.must_change ? "change" : "full", user.id, { remember }), ...userPrefCookies(req, user)];
  };

  // Between the password and the panel: the code of the authenticator app, setting that app up, or replacing a
  // password somebody else chose. Each stage opens its own page and nothing else.
  async function halfway(req, res, url, session) {
    const path = url.pathname.slice(BASE.length).replace(/\/+$/, "") || "/";
    const home = HOME[session.stage];
    if (!home) return logout(req, res, session);
    const user = session.user;
    let form = null;
    if (req.method === "POST") {
      form = await readForm(req);
      if (!auth.sameOrigin(req) || !auth.validCsrf(session, form.get("csrf"))) return page(res, 403, messagePage({ title: t.errors.forbiddenTitle, message: t.errors.csrf, isError: true, link: { href: `${BASE}${home}`, label: t.login2.back } }));
    } else if (req.method !== "GET") return notFound(res);
    if (path === "/logout" && form) return logout(req, res, session);
    // Leaving the setup: only a full session starts one, so it goes back to being one.
    if (path === "/setup/cancel" && form && session.stage === "enroll") return redirect(res, `${BASE}/account`, { "Set-Cookie": auth.begin(req, "full", user.id, { remember: session.remember }) });
    if (path !== home && !(path === "/login/recovery" && session.stage === "pending" && form)) return redirect(res, `${BASE}${home}`);

    if (session.stage === "change") {
      // Only while the password is still one somebody else chose: an old session of this stage cannot replace the
      // password the user has since picked.
      if (!user.must_change) return logout(req, res, session);
      const show = (status, extra = {}) => page(res, status, forcedPasswordPage({ csrf: session.csrf, username: user.username, ...extra }));
      if (!form) return show(200);
      const next = String(form.get("new") ?? "");
      if (next.length < PASSWORD_MIN || next.length > 256) return show(422, { errors: { new: fill(t.security.err.short, { min: PASSWORD_MIN }) } });
      if (await auth.checkPassword(req, user, next)) return show(422, { errors: { new: t.forced.same } });
      // The wait may have let another session of this stage finish first.
      if (!store.session(session.idHash) || !store.user(user.id)?.must_change) return logout(req, res, session);
      await auth.setPassword(user.id, next);
      // Any other session of this user, of any stage, ends: whoever else knew the first password is out.
      auth.endUser(user.id);
      record(req, "auth.password_forced");
      log("panel", { decision: "password_changed", reason: "first_sign_in" });
      return redirect(res, BASE, { "Set-Cookie": auth.begin(req, "full", user.id, { remember: session.remember }) });
    }

    const second = { userId: user.id };
    const wait = auth.blockedFor(req, "second", second);
    const limited = () => fill(t.login.limited, { minutes: wait });

    if (session.stage === "pending") {
      const show = (status, extra = {}) => page(res, status, loginCodePage({ csrf: session.csrf, ...extra }));
      if (!form) return show(200);
      if (wait) return show(429, { error: limited() });
      const recovery = path === "/login/recovery";
      const ok = recovery ? auth.totp.useRecoveryCode(user.id, form.get("recovery")) : auth.totp.check(user.id, form.get("code"));
      if (!ok) {
        auth.fail(req, "second", second);
        log("panel", { level: "warn", decision: "reject", reason: recovery ? "bad_recovery_code" : "bad_code" });
        return show(401, { error: recovery ? t.login2.wrongRecovery : t.login2.wrong, recoveryOpen: recovery });
      }
      auth.succeed(req, user);
      record(req, recovery ? "auth.recovery_used" : "auth.login", recovery ? { left: auth.totp.recoveryLeft(user.id) } : {});
      log("panel", { decision: "login", second_step: recovery ? "recovery_code" : "totp" });
      const cookie = afterSignIn(req, user, { remember: session.remember });
      return redirect(res, user.must_change ? `${BASE}/password` : recovery ? `${BASE}/account` : BASE, { "Set-Cookie": cookie });
    }

    const pending = auth.totp.pending(user.id);
    const show = (status, extra = {}) => page(res, status, setupPage({ csrf: session.csrf, secret: pending.secret, uri: pending.uri, qr: qrSvgPath(pending.uri), ...extra }));
    if (!form) return show(200);
    if (wait) return show(429, { error: limited() });
    const replaced = auth.totp.enabled(user.id);
    const codes = auth.totp.confirm(user.id, form.get("code"));
    if (!codes) {
      auth.fail(req, "second", second);
      return show(422, { error: t.setup.wrong });
    }
    auth.succeed(req, user);
    // A new app: this user's other sessions end, and this one starts again.
    auth.endUser(user.id);
    const cookie = auth.begin(req, "full", user.id, { remember: session.remember });
    record(req, replaced ? "auth.totp_replaced" : "auth.totp_enabled");
    log("panel", { decision: replaced ? "totp_replaced" : "totp_enabled" });
    return page(res, 200, recoveryCodesPage({ codes, first: true }), { "Set-Cookie": cookie });
  }

  const notFound = (res) => page(res, 404, messagePage({ title: t.errors.notFoundTitle, message: t.errors.notFound, isError: true, link: { href: BASE, label: t.nav.home } }));

  // Username and password. An unknown name, a wrong password and a disabled user get the same answer, after the
  // same scrypt work.
  async function login(req, res) {
    if (req.method === "GET") return page(res, 200, loginPage({ formToken: auth.formToken() }));
    if (req.method !== "POST") return notFound(res);
    const form = await readForm(req);
    const name = cleanUsername(form.get("username")).slice(0, 64);
    // "Recordar este navegador": carried through the second step, never instead of it.
    const remember = form.get("remember") === "1";
    const again = (status, error, headers = {}) => page(res, status, loginPage({ formToken: auth.formToken(), error, username: name, remember }), headers);
    const wait = auth.blockedFor(req, "password", { name });
    if (wait) {
      log("panel", { level: "warn", decision: "reject", reason: "login_rate_limited" });
      return again(429, fill(t.login.limited, { minutes: wait }), { "Retry-After": String(wait * 60) });
    }
    if (!auth.sameOrigin(req) || !auth.validFormToken(form.get("form"))) return again(403, t.login.expired);
    const user = await auth.checkLogin(req, name, String(form.get("password") ?? ""));
    if (!user) {
      auth.fail(req, "password", { name });
      log("panel", { level: "warn", decision: "reject", reason: "bad_password" });
      return again(401, t.login.wrong);
    }
    req.actor = { id: user.id, username: user.username };
    // With the second step on, the failures are only forgotten once it is passed too.
    if (auth.totp.enabled(user.id)) return redirect(res, `${BASE}/login/code`, { "Set-Cookie": auth.begin(req, "pending", user.id, { remember }) });
    auth.succeed(req, user);
    record(req, "auth.login");
    log("panel", { decision: "login", second_step: "off" });
    return redirect(res, user.must_change ? `${BASE}/password` : BASE, { "Set-Cookie": afterSignIn(req, user, { remember }) });
  }

  // A request, with its session (or none), inside its request context.
  async function route(req, res, url, session) {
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
    // Whoever this session belongs to, for the history.
    req.actor = { id: session.user.id, username: session.user.username };
    try {
      return await (session.stage === "full" ? signedIn(req, res, url, session) : halfway(req, res, url, session));
    } catch (e) {
      if (!(e instanceof Busy)) throw e;
      return page(res, 503, messagePage({ title: t.errors.busyTitle, message: t.errors.busy, isError: true }), { "Retry-After": "5" });
    }
  }

  return {
    enabled: () => auth.enabled(),
    auth,
    users,
    cleanUp: () => auth.cleanUp(),
    // A small page in the panel's look. Called inside inContext(), so it has the viewer's language and theme.
    message: (res, status, opts) => page(res, status, messagePage(opts)),
    // Runs `work` with the request's language, theme and menu, as the panel's own pages are.
    inContext: (req, work) => withRequest(contextFor(req, null, auth.session(req)), work),
    async handle(req, res, url) {
      if (url.pathname === `${BASE}/sw.js` && req.method === "GET") {
        res.writeHead(200, SW_HEADERS);
        return res.end(asset("sw.js"));
      }
      if (url.pathname === `${BASE}/manifest.webmanifest` && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" });
        return res.end(MANIFEST);
      }
      if (url.pathname.startsWith(`${BASE}/assets/`)) {
        const name = url.pathname.slice(`${BASE}/assets/`.length);
        if (req.method !== "GET" || !Object.hasOwn(ASSETS, name)) return notFound(res);
        res.writeHead(200, { "Content-Type": ASSETS[name], "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin" });
        return res.end(asset(name));
      }
      auth.visitor(req); // notes a proxy header that TRUST_PROXY does not trust, for the warning on Ajustes
      // Neither the inbox's background check (an open tab must not keep a session alive) nor a page opened from
      // another site (a link somebody else placed) counts as using the session.
      const path = url.pathname.replace(/\/+$/, "");
      const session = auth.session(req, { touch: !/^\/panel\/(inbox\/(state|rows|\d+\/messages)|events)$/.test(path) && !crossSite(req) });
      // A live stream without a session stops for good: 204 is how a browser's EventSource is told not to try again.
      if (!session && path === `${BASE}/events`) {
        res.writeHead(204, SECURITY);
        return res.end();
      }
      return withRequest(contextFor(req, url, session), () => route(req, res, url, session));
    },
  };
}

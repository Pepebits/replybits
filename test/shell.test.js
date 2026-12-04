import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore } from "../src/store.js";
import { LANGS } from "../src/panel/strings/index.js";
import { movedTo, readPrefs, safeBack } from "../src/panel/index.js";
import { makeApp } from "./helpers.js";
import { panel } from "./panel-helper.js";

const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-shell-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const ED = "ed-password-123";
const editor = async (p) => {
  p.addUser("editora", "editor", ED);
  const ed = p.as("editora");
  await ed.login(ED, {}, { twoStep: false });
  return ed;
};
const htmlTag = (page) => page.match(/<html[^>]*>/)[0];

// ---------- languages ----------

// Every text of a strings object by its path ("users › err › me"), with its {placeholders}.
const shape = (obj, prefix = []) =>
  Object.entries(obj).flatMap(([k, v]) => (v && typeof v === "object" ? shape(v, [...prefix, k]) : [[[...prefix, k].join(" › "), { text: String(v), vars: [...String(v).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",") }]]));

test("i18n: Spanish and English have the same keys and the same placeholders in each text", () => {
  const [es, en] = [new Map(shape(LANGS.es)), new Map(shape(LANGS.en))];
  assert.deepEqual([...es.keys()].filter((k) => !en.has(k)), [], "missing in en.js");
  assert.deepEqual([...en.keys()].filter((k) => !es.has(k)), [], "missing in es.js");
  const differ = [...es].filter(([k, v]) => en.get(k).vars !== v.vars).map(([k, v]) => `${k}: es {${v.vars}} en {${en.get(k).vars}}`);
  assert.deepEqual(differ, []);
  // Nothing left in Spanish by accident: the texts that are the same in both are names and symbols.
  const same = [...es].filter(([k, v]) => en.get(k).text === v.text).map(([k]) => k);
  const allowed = /^(brand|errorPrefix|langNames › |confirm › row|accounts › (lastHourOf|token)|apps › appId|settings › (errors › dsn|tabs › general)|rules › (name|postTypes › reel)|users › (roles › editor|off)$|inbox › (duration › (hours|hour|minutes)|bytes)$|flows › (outs › no|facts › no|sum › (hours|hoursMin|mins)|err › where)$)/;
  assert.deepEqual(same.filter((k) => !allowed.test(k)), []);
});

test("i18n: the sign-in page and an inner page in English, with dates and numbers to match", async (t) => {
  const p = await panel(t);
  // The installation's language, set in Ajustes, is what the sign-in page shows to a browser with no cookie.
  await p.login();
  assert.equal((await p.post("/panel/settings/behaviour", { language: "en" })).location, "/panel/settings?m=settings.saved#language");
  assert.equal(p.app.config.language, "en");
  const anon = p.as("nobody");
  const login = (await anon.request("/panel/login")).text;
  assert.match(htmlTag(login), /lang="en"/);
  assert.ok(login.includes("<h1>Sign in</h1>") && login.includes(">Username</label>"));
  // An inner page: the admin follows the installation's language.
  for (let i = 0; i < 1234; i++) p.app.store.insert({ commentId: `c${i}`, userId: "u", mediaId: null, text: "hola" }, null, "ignored", p.app.clock.t);
  const log = (await p.request("/panel/log")).text;
  assert.match(htmlTag(log), /lang="en"/);
  assert.ok(log.includes("<h1>Log</h1>"));
  assert.ok(log.includes("1,234 comments in the last 30 days"));
  assert.match(log, /<time datetime="[^"]+">11\/29\/26, 12:00 PM UTC<\/time>/);
  assert.ok(log.includes('href="/panel/automations"><svg') && log.includes("Automations</span>"));
  // A user's own language wins over the installation's.
  await p.post("/panel/account/preferences", { lang: "es", theme: "auto" });
  const mine = (await p.request("/panel/log")).text;
  assert.match(htmlTag(mine), /lang="es"/);
  assert.ok(mine.includes("1234 comentarios en los últimos 30 días")); // Spanish groups thousands from five digits
  assert.match(mine, /<time datetime="[^"]+">29\/11\/26, 12:00 UTC<\/time>/);
  // A setting that is not a language is refused.
  assert.equal((await p.post("/panel/settings/behaviour", { language: "fr" })).status, 422);
  assert.equal(p.app.config.language, "en");
});

test("i18n: the history shows a role in the reader's language, whatever language wrote it", async (t) => {
  const p = await panel(t);
  await p.login();
  p.app.store.addEvent("users.role", { name: "ana", role: "editor" }, null, p.app.clock.t);
  assert.ok((await p.request("/panel/settings/history")).text.includes("Rol de ana cambiado a Editor"));
  await p.post("/panel/account/preferences", { lang: "en", theme: "auto" });
  assert.ok((await p.request("/panel/settings/history")).text.includes("Role of ana changed to Editor"));
});

// ---------- theme and language per user ----------

test("preferences: theme and language are kept per user, copied to cookies, and the sign-in page follows them", async (t) => {
  const p = await panel(t);
  await p.login();
  const before = (await p.request("/panel/account")).text;
  assert.match(htmlTag(before), /lang="es" data-theme="auto"/);
  assert.ok(before.includes('<meta name="color-scheme" content="light dark">'));
  assert.match(before, /<input type="radio" name="theme" value="auto" checked>/);

  const saved = await p.post("/panel/account/preferences", { lang: "en", theme: "dark" });
  assert.equal(saved.location, "/panel/account?m=account.saved");
  const cookies = saved.headers.getSetCookie();
  assert.deepEqual(cookies.map((c) => c.split(";")[0]).sort(), ["replybits-lang=en", "replybits-theme=dark"]);
  for (const c of cookies) assert.match(c, /; Path=\/; Max-Age=31536000; HttpOnly; SameSite=Lax$/);
  const u = p.app.store.userByName("admin");
  assert.deepEqual([u.theme, u.lang], ["dark", "en"]);
  const after = (await p.request("/panel/account?m=account.saved")).text;
  assert.match(htmlTag(after), /lang="en" data-theme="dark"/);
  assert.ok(after.includes('<meta name="color-scheme" content="dark">'));
  assert.ok(after.includes('role="status">Preferences saved.'));

  // Signed out, the sign-in page keeps both.
  await p.post("/panel/logout");
  const login = (await p.request("/panel/login")).text;
  assert.match(htmlTag(login), /lang="en" data-theme="dark"/);

  // Back to the defaults: the user's columns are empty again and the cookies are deleted.
  await p.login();
  const reset = await p.post("/panel/account/preferences", { lang: "", theme: "auto" });
  assert.deepEqual(reset.headers.getSetCookie().map((c) => /Max-Age=0/.test(c)), [true, true]);
  assert.deepEqual([p.app.store.userByName("admin").theme, p.app.store.userByName("admin").lang], [null, null]);
  assert.equal(p.prefs.size, 0);

  // A value that is not one of the choices changes nothing.
  assert.equal((await p.post("/panel/account/preferences", { lang: "en", theme: "neon" })).status, 422);
  assert.equal((await p.post("/panel/account/preferences", { lang: "xx", theme: "dark" })).status, 422);
  assert.deepEqual([p.app.store.userByName("admin").theme, p.app.store.userByName("admin").lang], [null, null]);
});

test("preferences: signing in copies the user's choices to the browser, and another user's copies give way", async (t) => {
  const p = await panel(t);
  p.app.store.updateUser(p.app.store.userByName("admin").id, { theme: "light", lang: "en" }, p.app.clock.t);
  const ed = await editor(p);
  // The editor has none of their own: an old copy in this browser does not count once they are signed in.
  ed.prefs.set("replybits-theme", "dark");
  assert.match(htmlTag((await ed.request("/panel")).text), /lang="es" data-theme="auto"/);
  const first = await p.password();
  assert.ok(first.headers.getSetCookie().some((c) => c.startsWith("replybits-theme=light;")));
  assert.ok(first.headers.getSetCookie().some((c) => c.startsWith("replybits-lang=en;")));
});

test("preferences: the cookies are Secure over HTTPS and never trusted as they come", async (t) => {
  const p = await panel(t);
  await p.login();
  const https = { "X-Forwarded-Proto": "https" };
  // Over HTTPS the session cookie is another one; this only looks at the preference cookies of the answer.
  const page = (await p.request("/panel/account")).text;
  const res = await p.request("/panel/account/preferences", { method: "POST", form: { csrf: p.field(page, "csrf"), lang: "en", theme: "light" }, headers: https });
  for (const c of res.headers.getSetCookie().filter((x) => x.startsWith("replybits-"))) assert.match(c, /; SameSite=Lax; Secure$/);

  assert.deepEqual(readPrefs('replybits-theme=dark; replybits-lang=en; replybits-nav=folded'), { theme: "dark", lang: "en", nav: "folded" });
  assert.deepEqual(readPrefs('replybits-theme="><script>; replybits-lang=de; replybits-nav=1'), { theme: null, lang: null, nav: null });
  assert.deepEqual(readPrefs(undefined), { theme: null, lang: null, nav: null });
  const anon = p.as("nobody");
  const login = (await anon.request("/panel/login", { headers: { Cookie: 'replybits-theme=x"onload="alert(1); replybits-lang=../../etc' } })).text;
  assert.match(htmlTag(login), /^<html lang="es" data-theme="auto">$/);
  const dark = (await anon.request("/panel/login", { headers: { Cookie: "replybits-theme=dark; replybits-lang=en" } })).text;
  assert.match(htmlTag(dark), /^<html lang="en" data-theme="dark">$/);
});

// ---------- the menu ----------

test("menu: Salir is red with an icon, the name opens Mi cuenta, and Usuarios and Seguridad are gone from it", async (t) => {
  const p = await panel(t);
  await p.login();
  const home = (await p.request("/panel")).text;
  const nav = home.match(/<nav id="side-nav"[\s\S]*?<\/nav>/)[0];
  assert.deepEqual([...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), ["/panel", "/panel/inbox", "/panel/contacts", "/panel/accounts", "/panel/automations", "/panel/log", "/panel/simulator", "/panel/settings"]);
  // One row at the foot: the initial (decorative), name and role, as a link named for what it opens; then Salir.
  assert.match(home, /<a class="whoami" href="\/panel\/account"><span class="avatar" aria-hidden="true">A<\/span><span class="side-label"><span class="sr-only">Mi cuenta: <\/span><strong class="whoami-name">admin<\/strong><span class="sr-only">, <\/span><span class="whoami-role">Administrador<\/span><\/span><\/a>/);
  assert.match(home, /<form method="post" action="\/panel\/logout"><input type="hidden" name="csrf" value="[^"]+"><button type="submit" class="side-icon side-out btn-icon"><svg class="icon"[^>]*aria-hidden="true"[^>]*>.*?<\/svg><span class="btn-label">Salir<\/span><\/button><\/form>/);
  assert.equal(home.includes("whoami-caption"), false);
  assert.match((await p.request("/panel/account")).text, /<a class="whoami" href="\/panel\/account" aria-current="page">/);
});

test("menu: the fold button keeps its name, says its state, works without script and only goes back into the panel", async (t) => {
  const p = await panel(t);
  await p.login();
  const open = (await p.request("/panel/log?page=1")).text;
  assert.match(open, /<div class="shell">/);
  // A handle on the menu's edge, at the top of the page: named for what it does.
  assert.match(open, /<div class="side-top">\n<a class="brand"[^\n]*\n<\/div>/);
  assert.match(open, /<div class="main">\n<div class="fold-anchor"><form method="post" action="\/panel\/account\/sidebar" class="fold">/);
  assert.match(open, /<input type="hidden" name="nav" value="folded"><input type="hidden" name="back" value="\/panel\/log\?page=1"><button type="submit" class="fold-handle btn-icon" aria-expanded="true" aria-controls="side-nav"><span class="btn-label">Plegar el menú<\/span><\/button>/);
  const fold = await p.post("/panel/account/sidebar", { nav: "folded", back: "/panel/log?page=1" });
  assert.equal(fold.location, "/panel/log?page=1");
  assert.match(fold.headers.getSetCookie()[0], /^replybits-nav=folded; Path=\/; Max-Age=31536000; HttpOnly; SameSite=Lax$/);
  const folded = (await p.request("/panel/log")).text;
  assert.match(folded, /<div class="shell folded">/);
  assert.match(folded, /name="nav" value="open">[\s\S]*?aria-expanded="false" aria-controls="side-nav">[\s\S]*?<span class="btn-label">Desplegar el menú<\/span>/);
  // Every link keeps its words: the name of the link and the tooltip.
  assert.ok(folded.includes('<span class="side-label">Automatizaciones</span>'));
  assert.match((await p.post("/panel/account/sidebar", { nav: "open", back: "/panel" })).headers.getSetCookie()[0], /^replybits-nav=; .*Max-Age=0/);
  assert.match((await p.request("/panel")).text, /<div class="shell">/);

  // Anywhere else goes to the panel's front page instead.
  for (const back of ["https://evil.example/", "//evil.example/panel", "/\\evil.example", "/panel/../healthz", "/panelx", "javascript:alert(1)", "/panel\r\nSet-Cookie: x=1", "", "panel/log"]) {
    assert.equal((await p.post("/panel/account/sidebar", { nav: "folded", back })).location, "/panel", JSON.stringify(back));
  }
  assert.equal(safeBack("/panel/settings/users/3?m=x"), "/panel/settings/users/3?m=x");
  assert.equal(safeBack("/panel/%2e%2e/healthz"), null);
  // A form that came back with errors goes back to its section, never to the address it was sent to.
  const bad = await p.post("/panel/simulator", { text: "x" });
  assert.match(bad.text, /name="back" value="\/panel\/simulator"/);
  const wrong = await p.post("/panel/settings/behaviour", { hourlyBudget: "0" });
  assert.match(wrong.text, /name="back" value="\/panel\/settings"/);
});

// ---------- Ajustes in tabs ----------

test("settings: six tabs, each a page of its own with aria-current, and every block in its tab", async (t) => {
  const p = await panel(t);
  await p.login();
  const tabs = {
    "/panel/settings": ['id="dry-run"', 'id="behaviour"', 'id="language"', 'id="h-key"'],
    "/panel/settings/apps": ['id="apps"'],
    "/panel/settings/notifications": ['id="notify"', 'id="errors"'],
    "/panel/settings/log": ['id="retention"', 'name="retentionDays"'],
    "/panel/settings/users": ['id="add"', 'id="cap-users"'],
    "/panel/settings/history": ['id="history"'],
  };
  for (const [path, blocks] of Object.entries(tabs)) {
    const page = (await p.request(path)).text;
    const nav = page.match(/<nav class="tabs" aria-label="Secciones de Ajustes">[\s\S]*?<\/nav>/)[0];
    assert.equal([...nav.matchAll(/<a /g)].length, 6, path);
    assert.deepEqual([...nav.matchAll(/<a href="([^"]+)" aria-current="page">/g)].map((m) => m[1]), [path], path);
    for (const b of blocks) assert.ok(page.includes(b), `${path} ${b}`);
    assert.match(page, /<h1>Ajustes<\/h1>/);
  }
  // A page below a tab says which tab it is under.
  const app = (await p.request("/panel/settings/apps/new")).text;
  assert.match(app, /<a href="\/panel\/settings\/apps" aria-current="true">Apps de Meta<\/a>/);
  const user = (await p.request(`/panel/settings/users/${p.app.store.userByName("admin").id}`)).text;
  assert.match(user, /<a href="\/panel\/settings\/users" aria-current="true">Usuarios<\/a>/);
});

// ---------- who may open what ----------

test("access: an editor opens Mi cuenta and its forms, and none of the tabs of Ajustes", async (t) => {
  const p = await panel(t);
  await p.login();
  const ed = await editor(p);
  for (const path of ["/panel/settings", "/panel/settings/apps", "/panel/settings/notifications", "/panel/settings/log", "/panel/settings/users", "/panel/settings/history", "/panel/settings/users/1", "/panel/users", "/panel/users/1"]) {
    assert.equal((await ed.request(path)).status, 403, path);
  }
  for (const path of ["/panel/settings/users", "/panel/settings/users/1/role", "/panel/settings/behaviour"]) assert.equal((await ed.post(path, { role: "admin" })).status, 403, path);
  assert.equal((await ed.request("/panel/account")).status, 200);
  assert.equal((await ed.post("/panel/account/preferences", { lang: "en", theme: "light" })).location, "/panel/account?m=account.saved");
  assert.equal((await ed.post("/panel/account/sidebar", { nav: "folded", back: "/panel/log" })).location, "/panel/log");
  assert.equal(p.app.store.userByName("editora").theme, "light");
  assert.equal(p.app.store.userByName("admin").theme, null); // only their own
  // Their menu has no Ajustes; their account page has no tabs of Ajustes.
  const mine = (await ed.request("/panel/account")).text;
  assert.equal(mine.includes('href="/panel/settings'), false);
});

// ---------- old addresses ----------

test("old addresses: a GET to a page that moved lands on its new address, with its query; a POST does not move", async (t) => {
  const p = await panel(t);
  await p.login();
  const id = p.app.store.userByName("admin").id;
  const moves = {
    "/panel/rules": "/panel/automations",
    "/panel/rules?page=2": "/panel/automations?page=2",
    "/panel/rules/new": "/panel/automations/new",
    "/panel/rules/7": "/panel/automations/7",
    "/panel/rules/7/delete": "/panel/automations/7/delete",
    "/panel/security": "/panel/account",
    "/panel/security?m=security.password": "/panel/account?m=security.password",
    "/panel/security?h=3": "/panel/settings/history?page=3",
    "/panel/security/sessions/others": "/panel/account/sessions/others",
    "/panel/security/two-step/off": "/panel/account/two-step/off",
    "/panel/users": "/panel/settings/users",
    "/panel/users?page=2": "/panel/settings/users?page=2",
    [`/panel/users/${id}`]: `/panel/settings/users/${id}`,
    [`/panel/users/${id}/role`]: `/panel/settings/users/${id}/role`,
  };
  for (const [from, to] of Object.entries(moves)) {
    const res = await p.request(from);
    assert.deepEqual([res.status, res.location], [303, to], from);
  }
  assert.equal(movedTo("/automations"), null);
  assert.equal(movedTo("/rulesx"), null);
  // POST endpoints moved for good: the old ones are not pages any more.
  assert.equal((await p.post("/panel/rules", { name: "x" })).status, 404);
  assert.equal((await p.post("/panel/security/password", { current: "x" })).status, 404);
  // An editor is sent on from the pages they could open, and still kept out of Usuarios.
  const ed = await editor(p);
  assert.equal((await ed.request("/panel/rules")).location, "/panel/automations");
  assert.equal((await ed.request("/panel/security")).location, "/panel/account");
  assert.equal((await ed.request("/panel/users")).status, 403);
  // The page's script takes the old #anchors of Ajustes to their tabs.
  const script = (await p.request("/panel/assets/panel.js")).text;
  assert.ok(script.includes('apps: "/panel/settings/apps"') && script.includes('history: "/panel/settings/history"'));
});

// ---------- the database ----------

test("migration: a database from before themes and languages gets both columns, empty, and keeps its users", async (t) => {
  const path = join(tmp(t), "replybits.sqlite");
  const first = makeApp({ dbPath: path, env: { panelPassword: "correct-horse-battery" } });
  first.store.close();
  // Back to the previous shape: the users table without the two columns.
  const raw = new DatabaseSync(path);
  raw.exec("ALTER TABLE users DROP COLUMN theme; ALTER TABLE users DROP COLUMN lang;");
  assert.deepEqual(raw.prepare("PRAGMA table_info(users)").all().filter((c) => ["theme", "lang"].includes(c.name)), []);
  raw.close();

  const store = openStore(path);
  const cols = store.users().map((u) => [u.username, u.role, u.theme, u.lang]);
  assert.deepEqual(cols, [["admin", "admin", null, null]]);
  const id = store.userByName("admin").id;
  assert.equal(store.updateUser(id, { theme: "dark", lang: "en" }, Date.now()), true);
  assert.deepEqual([store.user(id).theme, store.user(id).lang], ["dark", "en"]);
  // Opening it again adds nothing twice.
  store.close();
  const again = openStore(path);
  assert.deepEqual([again.user(id).theme, again.user(id).lang], ["dark", "en"]);
  again.close();
});

test("preferences: the page's script saves the theme alone and gets JSON; same checks, same cookies, token required", async (t) => {
  const p = await panel(t);
  await p.login();
  await p.post("/panel/account/preferences", { lang: "en", theme: "auto" });
  const page = (await p.request("/panel/account")).text;
  assert.match(page, /<form method="post" action="\/panel\/account\/preferences" class="form" data-live-theme data-saved="Theme saved." data-failed="[^"]+">/);
  assert.match(page, /<p id="theme-hint" class="hint" hidden>/);
  const json = { Accept: "application/json" };
  const send = (form, headers = json) => p.request("/panel/account/preferences", { method: "POST", form, headers });
  const csrf = p.field(page, "csrf");

  // The theme changes, the language stays the one saved, whatever the select said.
  const ok = await send({ csrf, theme: "dark", only: "theme", lang: "es" });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("content-type"), /^application\/json/);
  assert.deepEqual(JSON.parse(ok.text), { ok: true, theme: "dark" });
  assert.deepEqual(ok.headers.getSetCookie().map((c) => c.split(";")[0]).sort(), ["replybits-lang=en", "replybits-theme=dark"]);
  assert.ok(ok.headers.get("content-security-policy").includes("require-trusted-types-for"));
  const u = p.app.store.userByName("admin");
  assert.deepEqual([u.theme, u.lang], ["dark", "en"]);

  // A value that is not a theme is refused, as JSON, and changes nothing.
  const bad = await send({ csrf, theme: "neon", only: "theme" });
  assert.equal(bad.status, 422);
  assert.deepEqual(JSON.parse(bad.text), { ok: false });
  assert.equal(p.app.store.userByName("admin").theme, "dark");

  // Without the session's token, or from another site, nothing changes.
  assert.equal((await send({ theme: "light", only: "theme" })).status, 403);
  assert.equal((await send({ csrf: "x".repeat(43), theme: "light", only: "theme" })).status, 403);
  assert.equal((await send({ csrf, theme: "light", only: "theme" }, { ...json, "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal(p.app.store.userByName("admin").theme, "dark");

  // Back to automatic: the theme cookie is deleted, the language's stays.
  const auto = await send({ csrf, theme: "auto", only: "theme" });
  assert.deepEqual(JSON.parse(auto.text), { ok: true, theme: "auto" });
  assert.equal(p.app.store.userByName("admin").theme, null);
  assert.ok(auto.headers.getSetCookie().some((c) => /^replybits-theme=;.*Max-Age=0/.test(c)));

  // A plain form post still answers with the redirect.
  assert.equal((await p.post("/panel/account/preferences", { lang: "en", theme: "light" })).location, "/panel/account?m=account.saved");
});

import { once } from "node:events";
import { codeAt } from "../src/totp.js";
import { makeApp } from "./helpers.js";
import { hashPasswordSync } from "../src/panel/auth.js";

export const PASSWORD = "correct-horse-battery";
// The id of the user PANEL_PASSWORD made.
export const adminId = (p) => p.app.store.userByName("admin").id;

// A form as a browser sends it: a list value becomes the same field several times.
const encode = (form) => {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) for (const x of Array.isArray(v) ? v : [v]) out.append(k, x);
  return out;
};

// A tiny browser: keeps the session cookie, never follows redirects, reads the CSRF token out of a page. It signs in
// as "admin" (PANEL_PASSWORD); `p.as(name)` is another browser for another user of the same app, and
// `p.addUser(name, role, password)` creates one, ready to sign in.
export async function panel(t, opts = {}) {
  const app = makeApp({ rules: null, ...opts, env: { panelPassword: PASSWORD, ...opts.env } });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => app.server.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const main = browser(app, base, "admin");
  const addUser = (username, role = "editor", password = `${username}-password-123`, { mustChange = false } = {}) =>
    app.store.insertUser({ username, password: hashPasswordSync(password), role, mustChange }, app.clock.t);
  return { ...main, as: (username) => browser(app, base, username), addUser };
}

function browser(app, base, as) {
  // The session cookie, and apart from it the preference cookies (theme, language, folded menu), as a browser keeps
  // them: one that comes back with Max-Age=0 is gone.
  let cookie = "";
  const prefs = new Map();
  const jar = () => [cookie, ...[...prefs].map(([k, v]) => `${k}=${v}`)].filter(Boolean).join("; ");
  const request = async (path, { method = "GET", form = null, headers = {} } = {}) => {
    const sent = jar();
    const res = await fetch(base + path, {
      method,
      redirect: "manual",
      headers: { ...(sent ? { Cookie: sent } : {}), ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}), ...headers },
      body: form ? encode(form).toString() : undefined,
    });
    for (const set of res.headers.getSetCookie()) {
      const pair = set.split(";")[0];
      const name = pair.slice(0, pair.indexOf("="));
      if (/^(__Host-)?replybits$/.test(name)) cookie = pair;
      else if (/;\s*Max-Age=0/i.test(set)) prefs.delete(name);
      else prefs.set(name, pair.slice(name.length + 1));
    }
    return { status: res.status, headers: res.headers, location: res.headers.get("location"), text: await res.text() };
  };
  // A GET whose answer may never end (a live stream): its status and headers, then the connection is dropped.
  const status = async (path, { headers = {} } = {}) => {
    const stop = new AbortController();
    const sent = jar();
    const res = await fetch(base + path, { redirect: "manual", signal: stop.signal, headers: { ...(sent ? { Cookie: sent } : {}), ...headers } });
    stop.abort();
    await res.body?.cancel().catch(() => {});
    return { status: res.status, headers: res.headers, location: res.headers.get("location") };
  };
  const field = (html, name) => html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1] ?? null;
  // The first step alone: the password.
  const password = async (value = PASSWORD, headers = {}, username = as) => {
    const form = field((await request("/panel/login")).text, "form");
    return request("/panel/login", { method: "POST", form: { form, username, password: value }, headers });
  };
  const state = { secret: null, recovery: [] };
  // The code the authenticator app shows right now. Each call moves the clock one step on: a code works once.
  const code = () => {
    app.clock.t += 30_000;
    return codeAt(state.secret, Math.floor(app.clock.t / 30_000));
  };
  const setUp = async (headers = {}) => {
    const page = (await request("/panel/setup", { headers })).text;
    state.secret = page.match(/class="secret mono">([A-Z2-7 ]+)</)[1].replaceAll(" ", "");
    const done = await request("/panel/setup", { method: "POST", form: { csrf: field(page, "csrf"), code: code() }, headers });
    state.recovery = [...done.text.matchAll(/<li>([0-9a-f]{5}-[0-9a-f]{5})<\/li>/g)].map((m) => m[1]);
    return done;
  };
  // Signs in. The first time it also turns the second step on (from Mi cuenta), unless `twoStep` is false; after
  // that every sign-in is password and code.
  const login = async (value = PASSWORD, headers = {}, { twoStep = true } = {}) => {
    const first = await password(value, headers);
    if (first.location === "/panel" && twoStep && !state.secret) {
      const token = field((await request("/panel", { headers })).text, "csrf");
      const go = await request("/panel/account/authenticator", { method: "POST", form: { csrf: token, password: value }, headers });
      if (go.location !== "/panel/setup") return go;
      return setUp(headers);
    }
    if (first.location !== "/panel/login/code") return first;
    const page = (await request("/panel/login/code", { headers })).text;
    return request("/panel/login/code", { method: "POST", form: { csrf: field(page, "csrf"), code: code() }, headers });
  };
  const csrf = async () => field((await request("/panel")).text, "csrf");
  const post = async (path, form = {}) => request(path, { method: "POST", form: { csrf: await csrf(), ...form } });
  return { app, base, username: as, prefs, request, status, password, login, setUp, code, state, csrf, post, field, cookie: () => cookie, dropCookie: () => (cookie = "") };
}

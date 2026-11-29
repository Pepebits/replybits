import { once } from "node:events";
import { codeAt } from "../src/totp.js";
import { makeApp } from "./helpers.js";

export const PASSWORD = "correct-horse-battery";

// A form as a browser sends it: a list value becomes the same field several times.
const encode = (form) => {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) for (const x of Array.isArray(v) ? v : [v]) out.append(k, x);
  return out;
};

// A tiny browser: keeps the session cookie, never follows redirects, reads the CSRF token out of a page.
export async function panel(t, opts = {}) {
  const app = makeApp({ rules: null, ...opts, env: { panelPassword: PASSWORD, ...opts.env } });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => app.server.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  let cookie = "";
  const request = async (path, { method = "GET", form = null, headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method,
      redirect: "manual",
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}), ...headers },
      body: form ? encode(form).toString() : undefined,
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: res.status, headers: res.headers, location: res.headers.get("location"), text: await res.text() };
  };
  const field = (html, name) => html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1] ?? null;
  // The first step alone: the password.
  const password = async (value = PASSWORD, headers = {}) => {
    const form = field((await request("/panel/login")).text, "form");
    return request("/panel/login", { method: "POST", form: { form, password: value }, headers });
  };
  const state = { secret: null, recovery: [] };
  // The code the authenticator app shows right now. Each call moves the clock one step on: a code works once.
  const code = () => {
    app.clock.t += 30_000;
    return codeAt(state.secret, Math.floor(app.clock.t / 30_000));
  };
  // Both steps. The first time, the second one is setting up the authenticator app.
  const login = async (value = PASSWORD, headers = {}) => {
    const first = await password(value, headers);
    if (first.location === "/panel/setup") {
      const page = (await request("/panel/setup")).text;
      state.secret = page.match(/class="secret mono">([A-Z2-7 ]+)</)[1].replaceAll(" ", "");
      const done = await request("/panel/setup", { method: "POST", form: { csrf: field(page, "csrf"), code: code() }, headers });
      state.recovery = [...done.text.matchAll(/<li>([0-9a-f]{5}-[0-9a-f]{5})<\/li>/g)].map((m) => m[1]);
      return done;
    }
    if (first.location !== "/panel/login/code") return first;
    const page = (await request("/panel/login/code")).text;
    return request("/panel/login/code", { method: "POST", form: { csrf: field(page, "csrf"), code: code() }, headers });
  };
  const csrf = async () => field((await request("/panel")).text, "csrf");
  const post = async (path, form = {}) => request(path, { method: "POST", form: { csrf: await csrf(), ...form } });
  return { app, base, request, password, login, code, state, csrf, post, field, cookie: () => cookie, dropCookie: () => (cookie = "") };
}

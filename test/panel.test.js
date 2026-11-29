import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { MAX_FAILS } from "../src/panel/auth.js";
import { ACCOUNT, UNIFIED_TOKEN, commentPayload, makeApp } from "./helpers.js";

const PASSWORD = "correct-horse-battery";
const OTHER = "17841400000000002";

// A form as a browser sends it: a list value becomes the same field several times.
const encode = (form) => {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) for (const x of Array.isArray(v) ? v : [v]) out.append(k, x);
  return out;
};

// A tiny browser: keeps the session cookie, never follows redirects, reads the CSRF token out of a page.
async function panel(t, opts = {}) {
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
  const login = async (password = PASSWORD) => {
    const form = field((await request("/panel/login")).text, "form");
    return request("/panel/login", { method: "POST", form: { form, password } });
  };
  const csrf = async () => field((await request("/panel")).text, "csrf");
  const post = async (path, form = {}) => request(path, { method: "POST", form: { csrf: await csrf(), ...form } });
  return { app, base, request, login, csrf, post, field, cookie: () => cookie, dropCookie: () => (cookie = "") };
}

const RULE = { name: "demo", account_id: "", keywords: "DEMO\ninfo ya", media_id: "", dm_text: "Hola. Tu demo: https://example.test/demo", public_reply: ["Te lo envio", "Mira tus mensajes"], cooldown_days: "30", enabled: "1" };

// ---------- auth ----------

test("panel: every page asks for the session, and assets are the only thing served without it", async (t) => {
  const p = await panel(t);
  for (const path of ["/panel", "/panel/accounts", "/panel/rules", "/panel/log", "/panel/simulator", "/panel/rules/1"]) {
    const res = await p.request(path);
    assert.deepEqual([res.status, res.location], [303, "/panel/login"], path);
  }
  assert.equal((await p.request("/panel/rules", { method: "POST", form: RULE })).status, 303);
  assert.equal(p.app.store.rules().length, 0);
  assert.equal((await p.request("/panel/assets/panel.css")).status, 200);
  // Nothing outside the list of assets can be read through that path.
  for (const path of ["/panel/assets/../index.js", "/panel/assets/%2e%2e/index.js", "/panel/assets/..%2findex.js", "/panel/assets/fonts/../../auth.js"]) {
    const res = await p.request(path);
    assert.ok(res.status === 303 || res.status === 404, path);
    assert.equal(res.text.includes("createPanel") || res.text.includes("createAuth"), false, path);
  }
  assert.equal((await p.request("/panel/assets/nope.css")).status, 404);
});

test("panel: off without PANEL_PASSWORD", async (t) => {
  const p = await panel(t, { env: { panelPassword: "" } });
  assert.equal((await p.request("/panel")).status, 404);
  assert.equal((await p.request("/panel/login")).status, 404);
  assert.equal((await p.request("/healthz")).status, 200);
});

test("panel: the right password opens a session with a signed, HttpOnly cookie", async (t) => {
  const p = await panel(t);
  const wrong = await p.login("not-the-password");
  assert.equal(wrong.status, 401);
  assert.equal(p.cookie(), "");
  const ok = await p.login();
  assert.deepEqual([ok.status, ok.location], [303, "/panel"]);
  assert.match(ok.headers.get("set-cookie"), /^replybits=\d+\.[\w-]+\.[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200$/);
  const home = await p.request("/panel");
  assert.equal(home.status, 200);
  assert.match(home.text, /<h1>Resumen<\/h1>/);
  assert.equal(p.app.lines.join("\n").includes(PASSWORD), false);
});

test("panel: behind HTTPS the cookie is Secure and bound to the host", async (t) => {
  const p = await panel(t);
  const form = p.field((await p.request("/panel/login")).text, "form");
  const res = await p.request("/panel/login", { method: "POST", form: { form, password: PASSWORD }, headers: { "X-Forwarded-Proto": "https" } });
  assert.match(res.headers.get("set-cookie"), /^__Host-replybits=.+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/);
});

test("panel: a forged, edited or expired cookie is not a session", async (t) => {
  const p = await panel(t);
  await p.login();
  const good = p.cookie();
  const [exp, id, sig] = good.split("=")[1].split(".");
  for (const bad of [`replybits=${Number(exp) + 1000}.${id}.${sig}`, `replybits=${exp}.${id}x.${sig}`, `replybits=${exp}.${id}.${"A".repeat(sig.length)}`, "replybits=1.2.3", "replybits="]) {
    assert.equal((await p.request("/panel", { headers: { Cookie: bad } })).status, 303, bad);
  }
  p.app.clock.t += 12 * 60 * 60_000 + 1;
  assert.equal((await p.request("/panel")).status, 303);
});

test("panel: logging out ends the session, even for a copy of the cookie", async (t) => {
  const p = await panel(t);
  await p.login();
  const stolen = p.cookie();
  const out = await p.post("/panel/logout");
  assert.deepEqual([out.status, out.location], [303, "/panel/login"]);
  assert.match(out.headers.get("clear-site-data"), /"cookies"/);
  assert.equal((await p.request("/panel", { headers: { Cookie: stolen } })).status, 303);
});

test("panel: the login is rate limited per visitor", async (t) => {
  const p = await panel(t);
  for (let i = 0; i < MAX_FAILS; i++) assert.equal((await p.login("wrong-password-" + i)).status, 401);
  const blocked = await p.login(); // even the right one has to wait now
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("retry-after"), "900");
  assert.equal(p.cookie(), "");
  p.app.clock.t += 15 * 60_000 + 1;
  assert.equal((await p.login()).status, 303);
});

test("panel: the login form needs its own signed token and the same origin", async (t) => {
  const p = await panel(t);
  assert.equal((await p.request("/panel/login", { method: "POST", form: { password: PASSWORD } })).status, 403);
  assert.equal((await p.request("/panel/login", { method: "POST", form: { form: "9999999999999.abc", password: PASSWORD } })).status, 403);
  const form = p.field((await p.request("/panel/login")).text, "form");
  assert.equal((await p.request("/panel/login", { method: "POST", form: { form, password: PASSWORD }, headers: { Origin: "https://evil.example" } })).status, 403);
  assert.equal(p.cookie(), "");
});

// ---------- CSRF and headers ----------

test("panel: a write without the session's CSRF token changes nothing", async (t) => {
  const p = await panel(t);
  await p.login();
  const token = await p.csrf();
  assert.equal((await p.request("/panel/rules", { method: "POST", form: RULE })).status, 403);
  assert.equal((await p.request("/panel/rules", { method: "POST", form: { ...RULE, csrf: token.slice(0, -2) + "xx" } })).status, 403);
  // The right token from another site is refused too.
  assert.equal((await p.request("/panel/rules", { method: "POST", form: { ...RULE, csrf: token }, headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await p.request("/panel/rules", { method: "POST", form: { ...RULE, csrf: token }, headers: { Origin: "https://evil.example" } })).status, 403);
  assert.equal(p.app.store.rules().length, 0);
  // A token from another session does not work in this one.
  const other = await panel(t);
  await other.login();
  assert.equal((await p.request("/panel/rules", { method: "POST", form: { ...RULE, csrf: await other.csrf() } })).status, 403);
  assert.equal((await p.request("/panel/rules", { method: "POST", form: { ...RULE, csrf: token } })).status, 303);
  assert.equal(p.app.store.rules().length, 1);
});

test("panel: pages forbid framing, inline script and caching, and never show a token", async (t) => {
  const p = await panel(t);
  await p.login();
  for (const path of ["/panel", "/panel/accounts", "/panel/rules", "/panel/log", "/panel/simulator"]) {
    const res = await p.request(path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get("content-security-policy"), /default-src 'none'.*script-src 'self'.*frame-ancestors 'none'/);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.doesNotMatch(res.text, /<script(?![^>]*\bsrc=)|\sstyle=|\son\w+=/, path);
    assert.equal(res.text.includes(UNIFIED_TOKEN), false, path);
  }
});

// ---------- rules ----------

test("rules: create, edit, switch off and delete from the panel", async (t) => {
  const p = await panel(t);
  await p.login();
  assert.deepEqual([(await p.post("/panel/rules", RULE)).location], ["/panel/rules?m=rules.created"]);
  const [rule] = p.app.store.rules();
  assert.deepEqual(
    { ...rule, id: 0, updated_at: 0 },
    {
      id: 0,
      name: "demo",
      account_id: null,
      keywords: ["DEMO", "info ya"],
      media_id: null,
      dm_text: RULE.dm_text,
      dm_variants: [{ text: RULE.dm_text, weight: 1 }],
      public_reply: ["Te lo envio", "Mira tus mensajes"],
      public_variants: [{ text: "Te lo envio", weight: 1 }, { text: "Mira tus mensajes", weight: 1 }],
      cooldown_days: 30,
      enabled: true,
      updated_at: 0,
    },
  );
  const list = await p.request("/panel/rules?m=rules.created");
  assert.match(list.text, /role="status">Regla creada\./);
  assert.match(list.text, /<span class="chip">info ya<\/span>/);

  // The queue uses the new rule at once.
  p.app.processor.ingest(commentPayload({ id: "c1", text: "Info, ya!" }));
  await p.app.processor.tick();
  assert.equal(p.app.fetch.messages()[0].body.message.text, RULE.dm_text);

  const form = await p.request(`/panel/rules/${rule.id}`);
  assert.match(form.text, /name="name" required maxlength="80" autocomplete="off" value="demo"/);
  assert.equal((await p.post(`/panel/rules/${rule.id}`, { ...RULE, name: "demo 2", account_id: ACCOUNT, media_id: "M1", dm_text: "Nuevo texto", enabled: "" })).location, "/panel/rules?m=rules.saved");
  const edited = p.app.store.rule(rule.id);
  assert.deepEqual([edited.name, edited.account_id, edited.media_id, edited.dm_text, edited.enabled], ["demo 2", ACCOUNT, "M1", "Nuevo texto", false]);
  assert.equal(p.app.getRules().length, 0); // switched off: out of the matching

  assert.equal((await p.post(`/panel/rules/${rule.id}/toggle`)).status, 303);
  assert.equal(p.app.store.rule(rule.id).enabled, true);
  assert.equal((await p.post(`/panel/rules/${rule.id}/delete`)).location, "/panel/rules?m=rules.deleted");
  assert.equal(p.app.store.rules().length, 0);
  assert.equal((await p.request(`/panel/rules/${rule.id}`)).status, 404);
  assert.equal((await p.post(`/panel/rules/${rule.id}/delete`)).status, 404);
});

test("rules: several messages with weights are saved, shown with their chance, and validated", async (t) => {
  const p = await panel(t);
  await p.login();
  const many = { ...RULE, dm_text: ["Hola, aqui tienes", "", "Buenas! Tu enlace"], dm_weight: ["3", "1", "1"], public_reply: ["Enviado", "Mira tu buzon"], public_weight: ["1", "4"] };
  assert.equal((await p.post("/panel/rules", many)).status, 303);
  const [rule] = p.app.store.rules();
  // The empty message in the middle is dropped together with its weight.
  assert.deepEqual(rule.dm_variants, [{ text: "Hola, aqui tienes", weight: 3 }, { text: "Buenas! Tu enlace", weight: 1 }]);
  assert.deepEqual(rule.public_variants, [{ text: "Enviado", weight: 1 }, { text: "Mira tu buzon", weight: 4 }]);
  assert.ok((await p.request("/panel/rules")).text.includes("+1 más"));
  const form = (await p.request(`/panel/rules/${rule.id}`)).text;
  assert.ok(form.includes("sale el 75 %") && form.includes("sale el 25 %") && form.includes("sale el 80 %"));
  assert.equal(form.match(/name="dm_text"/g).length, 3); // the two saved and an empty one to add another
  const sim = (await p.post("/panel/simulator", { text: "demo", account: ACCOUNT })).text;
  assert.ok(sim.includes("Se enviaría uno de estos mensajes privados"));
  assert.match(sim, /<p class="bubble">Hola, aqui tienes<\/p><span class="hint">sale el 75 %<\/span>/);

  for (const weight of ["0", "101", "1.5", "abc"]) {
    const bad = await p.post("/panel/rules", { ...many, name: "otra", dm_weight: [weight, "1", "1"] });
    assert.equal(bad.status, 422, weight);
    assert.ok(bad.text.includes("El peso tiene que ser un número entero del 1 al 100."), weight);
  }
  assert.equal((await p.post("/panel/rules", { ...many, name: "otra", public_weight: ["1", "-2"] })).status, 422);
  assert.equal(p.app.store.rules().length, 1);
});

test("rules: a bad form comes back with each error and what was typed", async (t) => {
  const p = await panel(t);
  await p.login();
  await p.post("/panel/rules", RULE);
  const res = await p.post("/panel/rules", { ...RULE, keywords: "!!\n??", dm_text: "x".repeat(1001), cooldown_days: "-1", account_id: "123" });
  assert.equal(res.status, 422);
  for (const message of ["Ya hay una regla con ese nombre.", "Pon al menos una palabra clave", "El mensaje pasa de 1000 caracteres.", "tienen que ser 0 o más", "Esa cuenta no está conectada."]) assert.ok(res.text.includes(message), message);
  assert.match(res.text, /id="name"[^>]*aria-describedby="name-hint err-name" aria-invalid="true"/);
  assert.equal((await p.post("/panel/rules", { ...RULE, name: "", dm_text: "" })).status, 422);
  assert.equal(p.app.store.rules().length, 1);
});

test("rules: whatever is typed is shown as text, never as markup", async (t) => {
  const p = await panel(t);
  await p.login();
  await p.post("/panel/rules", { ...RULE, name: '<img src=x onerror=alert(1)>', keywords: '"><script>alert(1)</script>', dm_text: "</textarea><script>alert(2)</script>" });
  const id = p.app.store.rules()[0].id;
  for (const path of ["/panel/rules", `/panel/rules/${id}`]) {
    const { text } = await p.request(path);
    assert.equal(text.includes("<script>alert"), false, path);
    assert.equal(text.includes("<img src=x"), false, path);
    assert.ok(text.includes("&lt;img src=x onerror=alert(1)&gt;"), path);
  }
});

test("rules: import of an existing rules.json adds the new ones and leaves the rest", async (t) => {
  const p = await panel(t);
  await p.login();
  await p.post("/panel/rules", RULE);
  const file = { rules: [{ name: "demo", keywords: ["otra"], dm_text: "no debe pisar" }, { name: "guia", keywords: ["guía"], media_id: "M1", dm_text: "La guia", public_reply: "Enviada", cooldown_days: 7 }, { name: "apagada", keywords: ["x"], dm_text: "y", enabled: false }] };
  const res = await p.post("/panel/rules/import", { json: JSON.stringify(file) });
  assert.equal(res.status, 200);
  assert.ok(res.text.includes("Reglas importadas: 2. Ya existían y no se han tocado: demo."));
  assert.deepEqual(p.app.store.rules().map((r) => [r.name, r.media_id, r.enabled, r.dm_text]), [["demo", null, true, RULE.dm_text], ["guia", "M1", true, "La guia"], ["apagada", null, false, "y"]]);
  const bad = await p.post("/panel/rules/import", { json: '{"rules":[{"name":"z"}]}' });
  assert.equal(bad.status, 422);
  assert.ok(bad.text.includes("No se pudo importar"));
  assert.equal((await p.post("/panel/rules/import", { json: "not json" })).status, 422);
  assert.equal(p.app.store.rules().length, 3);
});

// ---------- simulator, log, summary, accounts ----------

test("simulator: runs a typed comment through the rules and neither stores nor sends anything", async (t) => {
  const p = await panel(t);
  await p.login();
  p.app.accounts.save({ id: OTHER, username: "second", token: "EAAsecondTOKENabcdefghijklmnop0123456789" });
  await p.post("/panel/rules", RULE);
  await p.post("/panel/rules", { ...RULE, name: "solo-second", keywords: "precio", account_id: OTHER, media_id: "M1", cooldown_days: "0", public_reply: [] });

  const hit = await p.post("/panel/simulator", { text: "Quiero la démo!!", account: ACCOUNT });
  assert.ok(hit.text.includes("Salta la regla «demo»."));
  assert.ok(hit.text.includes(`<p class="bubble">${RULE.dm_text}</p>`));
  assert.ok(hit.text.includes("Se enviaría este mensaje privado"));
  assert.ok(hit.text.includes("Y una de estas respuestas públicas"));
  assert.match(hit.text, /<p class="bubble">Mira tus mensajes<\/p><span class="hint">sale el 50 %<\/span>/);
  assert.ok((await p.post("/panel/simulator", { text: "demos", account: ACCOUNT })).text.includes("Ninguna regla coincide"));
  // Rules of one account and one post only match there.
  assert.ok((await p.post("/panel/simulator", { text: "precio", account: OTHER, media: "M1" })).text.includes("Salta la regla «solo-second»."));
  assert.ok((await p.post("/panel/simulator", { text: "precio", account: OTHER, media: "M2" })).text.includes("Ninguna regla coincide"));
  assert.ok((await p.post("/panel/simulator", { text: "precio", account: ACCOUNT, media: "M1" })).text.includes("Ninguna regla coincide"));
  assert.ok((await p.post("/panel/simulator", { text: "precio", account: "", media: "M1" })).text.includes("Ninguna regla coincide"));
  assert.ok((await p.post("/panel/simulator", { text: "demo", account: "" })).text.includes("Salta la regla «demo»."));

  // Cooldown: someone who already got the message.
  p.app.processor.ingest(commentPayload({ id: "real1", userId: "777" }));
  await p.app.processor.tick();
  const before = [p.app.fetch.calls.length, p.app.store.counts().comments];
  assert.ok((await p.post("/panel/simulator", { text: "demo", account: ACCOUNT, user: "777" })).text.includes("ya recibió su mensaje hace menos de 30 días"));
  assert.ok((await p.post("/panel/simulator", { text: "demo", account: ACCOUNT, user: ACCOUNT })).text.includes("nunca se responde"));
  assert.deepEqual([p.app.fetch.calls.length, p.app.store.counts().comments], before);
  assert.equal((await p.request("/panel/simulator", { method: "POST", form: { text: "demo" } })).status, 403);
});

test("log and summary: comments, decisions, filters and the four numbers", async (t) => {
  const p = await panel(t, { env: { dryRun: true } });
  await p.login();
  p.app.accounts.save({ id: OTHER, username: "second" });
  await p.post("/panel/rules", { ...RULE, cooldown_days: "0" });
  p.app.processor.ingest(commentPayload({ id: "c1", text: "quiero la DEMO", username: "ana" }));
  p.app.processor.ingest(commentPayload({ id: "c2", text: "que bonito <b>todo</b>", username: "luis", userId: "u2" }));
  p.app.processor.ingest(commentPayload({ id: "c3", text: "demo", username: "eva", userId: "u3", account: OTHER }));
  await p.app.processor.tick();
  p.app.processor.ingest(commentPayload({ id: "c4", text: "demo porfa", username: "noa", userId: "u4" })); // still queued

  const home = (await p.request("/panel")).text;
  const numbers = [...home.matchAll(/<span class="num">(\d+)<\/span>/g)].map((m) => Number(m[1]));
  assert.deepEqual(numbers, [4, 0, 0, 1]); // comments, sent, failures, queue
  assert.ok(home.includes("2 simuladas en modo prueba"));
  assert.ok(home.includes("Modo prueba"));

  const rowsOf = (html) => [...html.matchAll(/<td class="text">(.*?)<\/td>/g)].map((m) => m[1]);
  const all = (await p.request("/panel/log")).text;
  assert.deepEqual(rowsOf(all), ["demo porfa", "demo", "que bonito &lt;b&gt;todo&lt;/b&gt;", "quiero la DEMO"]);
  assert.ok(all.includes("4 comentarios"));
  assert.deepEqual(rowsOf((await p.request("/panel/log?status=dry_run")).text), ["demo", "quiero la DEMO"]);
  assert.deepEqual(rowsOf((await p.request("/panel/log?status=ignored")).text), ["que bonito &lt;b&gt;todo&lt;/b&gt;"]);
  assert.deepEqual(rowsOf((await p.request(`/panel/log?account=${OTHER}`)).text), ["demo"]);
  assert.deepEqual(rowsOf((await p.request("/panel/log?rule=demo&status=queued")).text), ["demo porfa"]);
  assert.deepEqual(rowsOf((await p.request("/panel/log?q=LUIS")).text), ["que bonito &lt;b&gt;todo&lt;/b&gt;"]);
  assert.deepEqual(rowsOf((await p.request("/panel/log?q=porfa")).text), ["demo porfa"]);
  assert.deepEqual(rowsOf((await p.request("/panel/log?q=%25")).text), []); // % is text, not a wildcard
  assert.ok((await p.request("/panel/log?status=sent")).text.includes("No hay comentarios con estos filtros."));
});

test("log: after the retention time the text and the username are gone, the decision stays", async (t) => {
  const p = await panel(t);
  await p.login();
  await p.post("/panel/rules", RULE);
  p.app.processor.ingest(commentPayload({ id: "c1" }));
  p.app.processor.ingest(commentPayload({ id: "c2", text: "hola", userId: "u2" }));
  await p.app.processor.tick();
  p.app.store.prune(p.app.clock.t + 1);
  assert.deepEqual([p.app.store.get("c1").text, p.app.store.get("c1").username, p.app.store.get("c1").status], [null, null, "sent"]);
  assert.equal(p.app.store.get("c2"), null);
  assert.ok((await p.request("/panel/log")).text.includes("(texto borrado por antigüedad)"));
});

test("accounts: state of each one, the login link, a pasted callback address and disconnecting", async (t) => {
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  const fetch = async (url) => {
    const u = String(url);
    if (u.includes("/oauth/access_token")) return json({ access_token: "EAAnewTOKENabcdefghijklmnopqrstuvwxyz0123456789" });
    if (u.includes("/assigned_instagram_accounts")) return json({ data: [{ id: OTHER, username: "second" }] });
    return json({ success: true });
  };
  fetch.calls = [];
  const p = await panel(t, { fetch });
  await p.login();
  const page = (await p.request("/panel/accounts")).text;
  assert.ok(page.includes(ACCOUNT));
  assert.ok(page.includes("badge-token-ok"));
  assert.ok(page.includes("0 de 700"));
  const link = page.match(/href="(https:\/\/www\.facebook\.com\/dialog\/oauth\?[^"]+)"/)[1].replaceAll("&amp;", "&");
  const state = new URL(link).searchParams.get("state");
  assert.equal(new URL(link).searchParams.get("redirect_uri"), "https://dm.example.test/auth/callback");

  assert.equal((await p.post("/panel/accounts/connect", { callback: "https://dm.example.test/auth/callback" })).status, 400);
  const done = await p.post("/panel/accounts/connect", { callback: `https://dm.example.test/auth/callback?code=AQDcode123&state=${state}#_=_` });
  assert.equal(done.status, 200);
  assert.ok(done.text.includes("Conectada: @second."));
  assert.deepEqual(p.app.accounts.list().map((a) => a.id), [ACCOUNT, OTHER]);
  assert.equal(done.text.includes("EAAnewTOKEN"), false);
  const again = await p.post("/panel/accounts/connect", { callback: `https://dm.example.test/auth/callback?code=AQDcode123&state=${state}` });
  assert.equal(again.status, 403); // the same address does not work twice

  assert.equal((await p.post(`/panel/accounts/${OTHER}/delete`)).location, "/panel/accounts?m=accounts.removed");
  assert.deepEqual(p.app.accounts.list().map((a) => a.id), [ACCOUNT]);

  const noEnv = await panel(t, { env: { appId: "", loginConfigId: "" } });
  await noEnv.login();
  assert.ok((await noEnv.request("/panel/accounts")).text.includes("faltan estas variables: META_APP_ID, META_LOGIN_CONFIG_ID."));
});

test("the login callback page works without a session and says what happened", async (t) => {
  const p = await panel(t);
  const res = await p.request("/auth/callback?code=abc&state=123.abc");
  assert.equal(res.status, 403);
  assert.ok(res.text.includes("El enlace caducó o ya se usó."));
  assert.equal(res.headers.get("x-frame-options"), "DENY");
});

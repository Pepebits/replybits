import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_FAILS } from "../src/panel/auth.js";
import { ACCOUNT, UNIFIED_TOKEN, commentPayload, makeApp } from "./helpers.js";
import { PASSWORD, adminId, panel } from "./panel-helper.js";

const OTHER = "17841400000000002";

const RULE = { name: "demo", account_id: "", keywords: "DEMO\ninfo ya", media_id: "", dm_text: "Hola. Tu demo: https://example.test/demo", public_reply: ["Te lo envio", "Mira tus mensajes"], cooldown_days: "30", enabled: "1" };

// ---------- auth ----------

test("panel: every page asks for the session, and assets are the only thing served without it", async (t) => {
  const p = await panel(t);
  for (const path of ["/panel", "/panel/accounts", "/panel/automations", "/panel/log", "/panel/simulator", "/panel/automations/1"]) {
    const res = await p.request(path);
    assert.deepEqual([res.status, res.location], [303, "/panel/login"], path);
  }
  assert.equal((await p.request("/panel/automations", { method: "POST", form: RULE })).status, 303);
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

test("panel: the second step is off until the owner turns it on, and the panel says it should be on", async (t) => {
  const p = await panel(t);
  const wrong = await p.password("not-the-password");
  assert.equal(wrong.status, 401);
  assert.equal(p.cookie(), "");
  const first = await p.login(PASSWORD, {}, { twoStep: false });
  assert.deepEqual([first.status, first.location], [303, "/panel"]);
  assert.match(first.headers.get("set-cookie"), /^replybits=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax$/);
  const home = await p.request("/panel");
  assert.match(home.text, /<h1>Resumen<\/h1>/);
  assert.ok(home.text.includes("La verificación en dos pasos está desactivada: quien consiga la contraseña entra al panel."));
  const security = (await p.request("/panel/account")).text;
  assert.ok(security.includes("Desactivada") && security.includes("Activar la verificación en dos pasos"));
  assert.equal(security.includes("Códigos de recuperación sin usar"), false);
  // Turning it on asks for the password. Leaving the setup halfway changes nothing.
  assert.equal((await p.post("/panel/account/authenticator", { password: "nope-nope-nope" })).status, 422);
  assert.equal((await p.post("/panel/account/authenticator", { password: PASSWORD })).location, "/panel/setup");
  assert.equal((await p.request("/panel/automations")).location, "/panel/setup");
  const setup = (await p.request("/panel/setup")).text;
  const back = await p.request("/panel/setup/cancel", { method: "POST", form: { csrf: p.field(setup, "csrf") } });
  assert.equal(back.location, "/panel/account");
  assert.equal((await p.request("/panel")).status, 200);
  assert.equal(p.app.panel.auth.totp.enabled(adminId(p)), false);

  p.dropCookie();
  const done = await p.login(); // signs in and turns it on
  assert.equal(done.status, 200);
  assert.equal(p.state.recovery.length, 10);
  assert.equal((await p.request("/panel")).text.includes("La verificación en dos pasos está desactivada"), false);
  const logs = p.app.lines.join("\n");
  for (const secret of [PASSWORD, p.state.secret, ...p.state.recovery]) assert.equal(logs.includes(secret), false);

  // From now on: password, then the code.
  p.dropCookie();
  const again = await p.password();
  assert.equal(again.location, "/panel/login/code");
  assert.equal((await p.request("/panel")).location, "/panel/login/code");
  const page = (await p.request("/panel/login/code")).text;
  const bad = await p.request("/panel/login/code", { method: "POST", form: { csrf: p.field(page, "csrf"), code: "000000" } });
  assert.equal(bad.status, 401);
  const good = p.code();
  const ok = await p.request("/panel/login/code", { method: "POST", form: { csrf: p.field(page, "csrf"), code: good } });
  assert.deepEqual([ok.status, ok.location], [303, "/panel"]);
  assert.equal((await p.request("/panel")).status, 200);
  // The same code does not open a second session.
  p.dropCookie();
  await p.password();
  const replay = await p.request("/panel/login/code", { method: "POST", form: { csrf: p.field((await p.request("/panel/login/code")).text, "csrf"), code: good } });
  assert.equal(replay.status, 401);
});

test("panel: the session id changes at every step and the password step expires in five minutes", async (t) => {
  const p = await panel(t);
  await p.login();
  p.dropCookie();
  await p.password();
  const halfway = p.cookie();
  const page = (await p.request("/panel/login/code")).text;
  await p.request("/panel/login/code", { method: "POST", form: { csrf: p.field(page, "csrf"), code: p.code() } });
  assert.notEqual(p.cookie(), halfway);
  assert.equal((await p.request("/panel", { headers: { Cookie: halfway } })).location, "/panel/login"); // the old id is gone
  p.dropCookie();
  await p.password();
  p.app.clock.t += 5 * 60_000 + 1;
  assert.equal((await p.request("/panel/login/code")).location, "/panel/login");
});

test("panel: a recovery code opens the panel once", async (t) => {
  const p = await panel(t);
  await p.login();
  const [one] = p.state.recovery;
  const use = async (code) => {
    p.dropCookie();
    await p.password();
    return p.request("/panel/login/recovery", { method: "POST", form: { csrf: p.field((await p.request("/panel/login/code")).text, "csrf"), recovery: code } });
  };
  assert.equal((await use("00000-00000")).status, 401);
  const ok = await use(one.toUpperCase().replace("-", " "));
  assert.deepEqual([ok.status, ok.location], [303, "/panel/account"]);
  assert.ok((await p.request("/panel/account")).text.includes("Códigos de recuperación sin usar: 9 de 10."));
  assert.equal((await use(one)).status, 401);
  assert.ok(p.app.store.events().some((e) => e.kind === "auth.recovery_used" && e.args.left === 9));
});

test("panel: behind HTTPS the cookie is Secure and bound to the host", async (t) => {
  const p = await panel(t);
  const res = await p.password(PASSWORD, { "X-Forwarded-Proto": "https" });
  assert.match(res.headers.get("set-cookie"), /^__Host-replybits=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Secure$/);
});

test("panel: a made-up or edited cookie is not a session, and a session ends when idle and after 12 hours", async (t) => {
  const p = await panel(t);
  await p.login();
  const good = p.cookie();
  const id = good.split("=")[1];
  for (const bad of [`replybits=${id}x`, `replybits=${id.slice(0, -1)}`, `replybits=${"A".repeat(id.length)}`, "replybits=1.2.3", "replybits="]) {
    assert.equal((await p.request("/panel", { headers: { Cookie: bad } })).status, 303, bad);
  }
  // The database keeps a hash of the id, never the id.
  assert.equal(JSON.stringify(p.app.store.sessions()).includes(id), false);
  // Used every 20 minutes it lives on, until the 12 hours are over.
  for (let i = 0; i < 35; i++) {
    p.app.clock.t += 20 * 60_000;
    assert.equal((await p.request("/panel")).status, 200, `after ${i} visits`);
  }
  p.app.clock.t += 20 * 60_000 + 1;
  assert.equal((await p.request("/panel")).status, 303);
  p.dropCookie();
  await p.login();
  p.app.clock.t += 30 * 60_000 + 1;
  assert.equal((await p.request("/panel")).status, 303); // half an hour without use
});

test("panel: logging out ends the session, even for a copy of the cookie", async (t) => {
  const p = await panel(t);
  await p.login();
  const stolen = p.cookie();
  const out = await p.post("/panel/logout");
  assert.deepEqual([out.status, out.location], [303, "/panel/login"]);
  // The browser's storage and cache go; the cookies holding the theme and the language stay for the sign-in page.
  assert.match(out.headers.get("clear-site-data"), /"storage", "cache"/);
  assert.doesNotMatch(out.headers.get("clear-site-data"), /"cookies"/);
  assert.match(out.headers.getSetCookie()[0], /^replybits=; .*Max-Age=0/);
  assert.equal((await p.request("/panel", { headers: { Cookie: stolen } })).status, 303);
});

test("panel: the login is rate limited per visitor", async (t) => {
  const p = await panel(t);
  for (let i = 0; i < MAX_FAILS; i++) assert.equal((await p.password("wrong-password-" + i)).status, 401);
  const blocked = await p.password(); // even the right one has to wait now
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("retry-after"), "900");
  assert.equal(p.cookie(), "");
  p.app.clock.t += 15 * 60_000 + 1;
  assert.equal((await p.password()).status, 303);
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
  assert.equal((await p.request("/panel/automations", { method: "POST", form: RULE })).status, 403);
  assert.equal((await p.request("/panel/automations", { method: "POST", form: { ...RULE, csrf: token.slice(0, -2) + "xx" } })).status, 403);
  // The right token from another site is refused too.
  assert.equal((await p.request("/panel/automations", { method: "POST", form: { ...RULE, csrf: token }, headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await p.request("/panel/automations", { method: "POST", form: { ...RULE, csrf: token }, headers: { Origin: "https://evil.example" } })).status, 403);
  assert.equal(p.app.store.rules().length, 0);
  // A token from another session does not work in this one.
  const other = await panel(t);
  await other.login();
  assert.equal((await p.request("/panel/automations", { method: "POST", form: { ...RULE, csrf: await other.csrf() } })).status, 403);
  assert.equal((await p.request("/panel/automations", { method: "POST", form: { ...RULE, csrf: token } })).status, 303);
  assert.equal(p.app.store.rules().length, 1);
});

test("panel: pages forbid framing, inline script and caching, and never show a token", async (t) => {
  const p = await panel(t);
  await p.login();
  for (const path of ["/panel", "/panel/accounts", "/panel/automations", "/panel/log", "/panel/simulator"]) {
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
  assert.deepEqual([(await p.post("/panel/automations", RULE)).location], ["/panel/automations?m=rules.created"]);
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
      trigger: "comment",
      first_only: false,
      any_reply: false,
      plurals: false,
      once_per_post: false,
      media_mode: "all",
      media_ids: [],
      next_since: null,
      next_known: [],
      archived_at: null,
      // Its steps: a start and this message, published as version 1.
      flow_version: 1,
      has_draft: false,
      flow_rev: 1,
      // Over the hourly limit: off unless the form asks for it.
      over_limit: false,
      over_limit_variants: [],
      track_clicks: false,
      enabled: true,
      updated_at: 0,
    },
  );
  const list = await p.request("/panel/automations?m=rules.created");
  assert.match(list.text, /role="status">Automatización creada\./);
  assert.match(list.text, /<span class="chip">info ya<\/span>/);

  // The queue uses the new rule at once.
  p.app.processor.ingest(commentPayload({ id: "c1", text: "Info, ya!" }));
  await p.app.processor.tick();
  assert.equal(p.app.fetch.messages()[0].body.message.text, RULE.dm_text);

  const form = await p.request(`/panel/automations/${rule.id}`);
  assert.match(form.text, /name="name" required maxlength="80" autocomplete="off" value="demo"/);
  assert.equal((await p.post(`/panel/automations/${rule.id}`, { ...RULE, name: "demo 2", account_id: ACCOUNT, media_mode: "these", media_other: "M1", dm_text: "Nuevo texto", enabled: "" })).location, "/panel/automations?m=rules.saved");
  const edited = p.app.store.rule(rule.id);
  assert.deepEqual([edited.name, edited.account_id, edited.media_id, edited.dm_text, edited.enabled], ["demo 2", ACCOUNT, "M1", "Nuevo texto", false]);
  assert.equal(p.app.getRules().length, 0); // switched off: out of the matching

  assert.equal((await p.post(`/panel/automations/${rule.id}/toggle`)).status, 303);
  assert.equal(p.app.store.rule(rule.id).enabled, true);
  // Deleting for good only from the archive.
  assert.equal((await p.post(`/panel/automations/${rule.id}/delete`)).location, "/panel/automations?e=rules.not_archived");
  assert.equal((await p.post(`/panel/automations/${rule.id}/archive`)).location, "/panel/automations?m=rules.archived");
  assert.equal((await p.post(`/panel/automations/${rule.id}/delete`)).location, "/panel/automations?view=archived&m=rules.deleted");
  assert.equal(p.app.store.rules().length, 0);
  assert.equal((await p.request(`/panel/automations/${rule.id}`)).status, 404);
  assert.equal((await p.post(`/panel/automations/${rule.id}/delete`)).status, 404);
});

test("rules: several messages with weights are saved, shown with their chance, and validated", async (t) => {
  const p = await panel(t);
  await p.login();
  const many = { ...RULE, dm_text: ["Hola, aqui tienes", "", "Buenas! Tu enlace"], dm_weight: ["3", "1", "1"], public_reply: ["Enviado", "Mira tu buzon"], public_weight: ["1", "4"] };
  assert.equal((await p.post("/panel/automations", many)).status, 303);
  const [rule] = p.app.store.rules();
  // The empty message in the middle is dropped together with its weight.
  assert.deepEqual(rule.dm_variants, [{ text: "Hola, aqui tienes", weight: 3 }, { text: "Buenas! Tu enlace", weight: 1 }]);
  assert.deepEqual(rule.public_variants, [{ text: "Enviado", weight: 1 }, { text: "Mira tu buzon", weight: 4 }]);
  assert.ok((await p.request("/panel/automations")).text.includes("+1 más"));
  const form = (await p.request(`/panel/automations/${rule.id}`)).text;
  assert.ok(form.includes("sale el 75 %") && form.includes("sale el 25 %") && form.includes("sale el 80 %"));
  assert.equal(form.match(/name="dm_text"/g).length, 3); // the two saved and an empty one to add another
  const sim = (await p.post("/panel/simulator", { text: "demo", account: ACCOUNT })).text;
  assert.ok(sim.includes("Se enviaría uno de estos mensajes privados"));
  assert.match(sim, /<p class="bubble">Hola, aqui tienes<\/p><span class="hint">sale el 75 %<\/span>/);

  for (const weight of ["0", "101", "1.5", "abc"]) {
    const bad = await p.post("/panel/automations", { ...many, name: "otra", dm_weight: [weight, "1", "1"] });
    assert.equal(bad.status, 422, weight);
    assert.ok(bad.text.includes("El peso tiene que ser un número entero del 1 al 100."), weight);
  }
  assert.equal((await p.post("/panel/automations", { ...many, name: "otra", public_weight: ["1", "-2"] })).status, 422);
  assert.equal(p.app.store.rules().length, 1);
});

test("rules: a bad form comes back with each error and what was typed", async (t) => {
  const p = await panel(t);
  await p.login();
  await p.post("/panel/automations", RULE);
  const res = await p.post("/panel/automations", { ...RULE, keywords: "!!\n??", dm_text: "x".repeat(1001), cooldown_days: "-1", account_id: "123" });
  assert.equal(res.status, 422);
  for (const message of ["Ya hay una automatización con ese nombre.", "Pon al menos una palabra clave", "El mensaje pasa de 1000 caracteres.", "tienen que ser 0 o más", "Esa cuenta no está conectada."]) assert.ok(res.text.includes(message), message);
  assert.match(res.text, /id="name"[^>]*aria-describedby="name-hint err-name" aria-invalid="true"/);
  assert.equal((await p.post("/panel/automations", { ...RULE, name: "", dm_text: "" })).status, 422);
  assert.equal(p.app.store.rules().length, 1);
});

test("rules: whatever is typed is shown as text, never as markup", async (t) => {
  const p = await panel(t);
  await p.login();
  await p.post("/panel/automations", { ...RULE, name: '<img src=x onerror=alert(1)>', keywords: '"><script>alert(1)</script>', dm_text: "</textarea><script>alert(2)</script>" });
  const id = p.app.store.rules()[0].id;
  for (const path of ["/panel/automations", `/panel/automations/${id}`]) {
    const { text } = await p.request(path);
    assert.equal(text.includes("<script>alert"), false, path);
    assert.equal(text.includes("<img src=x"), false, path);
    assert.ok(text.includes("&lt;img src=x onerror=alert(1)&gt;"), path);
  }
});

test("rules: import of an existing rules.json adds the new ones and leaves the rest", async (t) => {
  const p = await panel(t);
  await p.login();
  await p.post("/panel/automations", RULE);
  const file = { rules: [{ name: "demo", keywords: ["otra"], dm_text: "no debe pisar" }, { name: "guia", keywords: ["guía"], media_id: "M1", dm_text: "La guia", public_reply: "Enviada", cooldown_days: 7 }, { name: "apagada", keywords: ["x"], dm_text: "y", enabled: false }] };
  const res = await p.post("/panel/automations/import", { json: JSON.stringify(file) });
  assert.equal(res.status, 200);
  assert.ok(res.text.includes("Automatizaciones importadas: 2. Ya existían y no se han tocado: demo."));
  assert.deepEqual(p.app.store.rules().map((r) => [r.name, r.media_id, r.enabled, r.dm_text]), [["demo", null, true, RULE.dm_text], ["guia", "M1", true, "La guia"], ["apagada", null, false, "y"]]);
  const bad = await p.post("/panel/automations/import", { json: '{"rules":[{"name":"z"}]}' });
  assert.equal(bad.status, 422);
  assert.ok(bad.text.includes("No se pudo importar"));
  assert.equal((await p.post("/panel/automations/import", { json: "not json" })).status, 422);
  assert.equal(p.app.store.rules().length, 3);
});

// ---------- simulator, log, summary, accounts ----------

test("simulator: runs a typed comment through the rules and neither stores nor sends anything", async (t) => {
  const p = await panel(t);
  await p.login();
  p.app.accounts.save({ id: OTHER, username: "second", token: "EAAsecondTOKENabcdefghijklmnop0123456789" });
  await p.post("/panel/automations", RULE);
  await p.post("/panel/automations", { ...RULE, name: "solo-second", keywords: "precio", account_id: OTHER, media_mode: "these", media_other: "M1", cooldown_days: "0", public_reply: [] });

  const hit = await p.post("/panel/simulator", { text: "Quiero la démo!!", account: ACCOUNT });
  assert.ok(hit.text.includes("Salta la automatización «demo»."));
  assert.ok(hit.text.includes(`<p class="bubble">${RULE.dm_text}</p>`));
  assert.ok(hit.text.includes("Se enviaría este mensaje privado"));
  assert.ok(hit.text.includes("Y una de estas respuestas públicas"));
  assert.match(hit.text, /<p class="bubble">Mira tus mensajes<\/p><span class="hint">sale el 50 %<\/span>/);
  assert.ok((await p.post("/panel/simulator", { text: "demos", account: ACCOUNT })).text.includes("Ninguna automatización coincide"));
  // Rules of one account and one post only match there.
  assert.ok((await p.post("/panel/simulator", { text: "precio", account: OTHER, media: "M1" })).text.includes("Salta la automatización «solo-second»."));
  assert.ok((await p.post("/panel/simulator", { text: "precio", account: OTHER, media: "M2" })).text.includes("Ninguna automatización coincide"));
  assert.ok((await p.post("/panel/simulator", { text: "precio", account: ACCOUNT, media: "M1" })).text.includes("Ninguna automatización coincide"));
  assert.ok((await p.post("/panel/simulator", { text: "precio", account: "", media: "M1" })).text.includes("Ninguna automatización coincide"));
  assert.ok((await p.post("/panel/simulator", { text: "demo", account: "" })).text.includes("Salta la automatización «demo»."));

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
  await p.post("/panel/automations", { ...RULE, cooldown_days: "0" });
  p.app.processor.ingest(commentPayload({ id: "c1", text: "quiero la DEMO", username: "ana" }));
  p.app.processor.ingest(commentPayload({ id: "c2", text: "que bonito <b>todo</b>", username: "luis", userId: "u2" }));
  p.app.processor.ingest(commentPayload({ id: "c3", text: "demo", username: "eva", userId: "u3", account: OTHER }));
  await p.app.processor.tick();
  p.app.processor.ingest(commentPayload({ id: "c4", text: "demo porfa", username: "noa", userId: "u4" })); // still queued

  const home = (await p.request("/panel")).text;
  const numbers = [...home.matchAll(/<span class="num">(\d+)<\/span>/g)].map((m) => Number(m[1]));
  // messages in, people who wrote, new contacts, comments, reach, failures (the two rates have none yet: "—")
  assert.deepEqual(numbers, [0, 0, 0, 4, 0, 0]);
  assert.match(home, /Simulados <strong>2<\/strong>/); // the chart's legend, apart from the real ones
  assert.match(home, /<dt>En cola<\/dt><dd>1<\/dd>/); // the queue is in the service's state, apart
  assert.ok(home.includes("Modo prueba"));

  const rowsOf = (html) => [...html.matchAll(/<td [^>]*class="text">(.*?)<\/td>/g)].map((m) => m[1]);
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

test("log: after the retention time a row goes, unless a waiting period, a repeated delivery or the queue needs it", async (t) => {
  const p = await panel(t, { rules: null });
  const { store, clock } = p.app;
  const DAY = 24 * 60 * 60 * 1000;
  const now = clock.t;
  store.insertRule({ name: "long", keywords: ["DEMO"], dmText: "a", cooldownDays: 60 }, now);
  store.insertRule({ name: "none", keywords: ["otra"], dmText: "b", cooldownDays: 0 }, now);
  const row = (id, rule, status, daysAgo, user = `u-${id}`) => store.insert({ commentId: id, userId: user, mediaId: null, accountId: ACCOUNT, username: `n-${id}`, text: `t-${id}` }, rule, status, now - daysAgo * DAY);
  row("cooling", "long", "sent", 40, "u-cool"); // its rule still counts it for 20 more days
  row("free", "none", "sent", 40); // no waiting period: nothing needs it
  row("unmatched", null, "ignored", 40);
  row("orphan", "deleted rule", "sent", 40); // its rule is gone: nothing to protect
  row("waiting", "long", "queued", 40); // never deleted while queued
  row("recent", "none", "sent", 3);
  row("older", "none", "sent", 10);

  assert.deepEqual(p.app.prune(), { deleted: 3, stripped: 1 });
  assert.deepEqual([store.get("free"), store.get("unmatched"), store.get("orphan")], [null, null, null]);
  const kept = store.get("cooling");
  assert.deepEqual([kept.status, kept.rule, kept.user_id, kept.text, kept.username, kept.error], ["sent", "long", "u-cool", null, null, null]);
  assert.equal(store.get("waiting").text, "t-waiting");
  // The waiting period still works on the row kept without text.
  assert.equal(p.app.processor.decide({ accountId: ACCOUNT, commentId: "new", userId: "u-cool", text: "DEMO" }).reason, "user_cooldown");
  // Past the retention, kept rows do not show in the log or its figures; the queue always does.
  const since = now - 30 * DAY;
  assert.deepEqual(store.search({ since }).rows.map((r) => r.comment_id).sort(), ["older", "recent", "waiting"]);
  assert.deepEqual(store.counts(null, since), { comments: 3, sent: 2, dryRun: 0, failed: 0, queued: 1 });

  // With one day, the last DEDUP_DAYS are still kept, without text, so a repeated delivery is not answered again.
  p.app.config.retentionDays = 1;
  assert.deepEqual(p.app.prune(), { deleted: 1, stripped: 1 });
  assert.equal(store.get("older"), null);
  assert.deepEqual([store.get("recent").text, store.get("recent").username], [null, null]);
  assert.equal(store.insert({ commentId: "recent", userId: "x", mediaId: null }, "none", "queued", now), false);
});

test("store: the history keeps 180 days, and a flood of noisy entries never pushes out the other changes", async () => {
  const { openStore, EVENT_NOISY_MAX } = await import("../src/store.js");
  const store = openStore(":memory:");
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2026, 10, 29);
  store.addEvent("settings.changed", { name: "old" }, null, now - 200 * DAY);
  store.addEvent("settings.changed", { name: "month" }, null, now - 30 * DAY);
  for (let i = 0; i < 2100; i++) store.addEvent("auth.locked", {}, null, now - 1000);
  store.pruneEvents(now);
  const all = store.events(5000);
  assert.equal(all.filter((e) => e.kind === "auth.locked").length, EVENT_NOISY_MAX);
  assert.ok(all.some((e) => e.args.name === "month"));
  assert.equal(all.some((e) => e.args.name === "old"), false);
  for (let i = 0; i < 2100; i++) store.addEvent("settings.changed", { name: `n${i}` }, null, now);
  store.pruneEvents(now);
  assert.equal(store.events(5000).filter((e) => e.kind === "settings.changed").length, 2000);
  store.close();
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
  assert.ok((await noEnv.request("/panel/accounts")).text.includes("A la app «default» le falta: App ID, Id de la configuración de inicio de sesión."));
});

test("the login callback page works without a session and says what happened", async (t) => {
  const p = await panel(t);
  const res = await p.request("/auth/callback?code=abc&state=123.abc");
  assert.equal(res.status, 403);
  assert.ok(res.text.includes("El enlace caducó o ya se usó."));
  assert.equal(res.headers.get("x-frame-options"), "DENY");
});

test("panel: every destructive action asks first, in a dialog and on a page of its own without script", async (t) => {
  const p = await panel(t, { env: { dryRun: true } });
  await p.login();
  await p.post("/panel/automations", RULE);
  const rule = p.app.store.rules()[0];
  await p.post(`/panel/automations/${rule.id}/archive`);
  const list = (await p.request("/panel/automations?view=archived")).text;
  // The trigger is a link to the page that asks, plus the button the script shows instead; the dialog does it.
  assert.ok(list.includes(`<a class="btn btn-danger btn-icon" href="/panel/automations/${rule.id}/delete" data-ask>`));
  assert.match(list, new RegExp(`<button type="button" class="btn btn-danger btn-icon" commandfor="del-${rule.id}" command="show-modal" data-ask hidden>`));
  assert.match(list, new RegExp(`<dialog id="del-${rule.id}" class="ask" closedby="any" aria-labelledby="del-${rule.id}-title" aria-describedby="del-${rule.id}-body">`));
  // Cancel closes without sending; the confirm button, the form's only submit, is what Enter presses.
  assert.match(list, new RegExp(`<div class="card-foot"><button type="button" class="btn" commandfor="del-${rule.id}" command="close" autofocus>Cancelar</button>\n<button type="submit" class="btn btn-danger btn-solid">Borrar la automatización para siempre</button></div>`));
  // Out of the main list; there it is archived, not deleted.
  assert.doesNotMatch((await p.request("/panel/automations")).text, new RegExp(`href="/panel/automations/${rule.id}"`));

  // Each one as a page: the same question, nothing done until it is sent.
  const pages = [`/panel/automations/${rule.id}/delete`, "/panel/account/sessions/others", "/panel/account/two-step/off", "/panel/account/recovery", "/panel/settings/dry-run-off"];
  for (const path of pages) {
    const res = await p.request(path);
    assert.equal(res.status, 200, path);
    assert.match(res.text, /class="btn btn-danger btn-solid"/, path);
  }
  assert.equal(p.app.store.rules().length, 1);
  assert.equal(p.app.config.dryRun, true);
  assert.match((await p.request("/panel/account/two-step/off")).text, /name="password"[\s\S]*name="code"/);
  assert.equal((await p.request("/panel/automations/999/delete")).status, 404);
  assert.equal((await p.request("/panel/settings/clear/notifyWebhookSecret")).location, "/panel/settings/notifications"); // nothing stored

  // A wrong code comes back to the same question, with the error.
  const wrong = await p.post("/panel/account/recovery", { code: "000000" });
  assert.equal(wrong.status, 422);
  assert.match(wrong.text, /<h1>¿Generar códigos de recuperación nuevos\?<\/h1>/);
  assert.match(wrong.text, /id="recovery-code"[^>]*aria-describedby="err-recovery-code" aria-invalid="true"/);

  // Turning the test mode off asks; turning it on does not.
  const off = (await p.request("/panel/settings/dry-run-off")).text;
  assert.match(off, /name="dryRun" value=""/);
  await p.post("/panel/settings/behaviour", { dryRun: "", hourlyBudget: "700", retentionDays: "30" });
  assert.equal(p.app.config.dryRun, false);
  assert.equal((await p.request("/panel/settings/dry-run-off")).location, "/panel/settings#dry-run");
  assert.ok(!(await p.request("/panel/settings")).text.includes('commandfor="dry-run-off"'));

  // Clearing a stored secret asks, and keeps the plain fields of its form as they are.
  assert.equal((await p.post("/panel/settings/notify", { notifyWebhookUrl: "https://hooks.example.test/in", notifyWebhookSecret: "a-long-webhook-secret-123", telegramBotToken: "", telegramChatId: "" })).status, 303);
  const ask = (await p.request("/panel/settings/clear/notifyWebhookSecret")).text;
  // The question's own form only (the menu has forms of its own).
  const sent = Object.fromEntries([...ask.slice(ask.indexOf("ask-form")).matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)">/g)].filter((m) => m[1] !== "csrf").map((m) => [m[1], m[2]]));
  assert.deepEqual(sent, { telegramChatId: "", notifyWebhookUrl: "", clear_notifyWebhookSecret: "1" }); // the URL goes with it
  assert.equal((await p.post("/panel/settings/notify", sent)).status, 303);
  assert.equal(p.app.settings.view().notifyWebhookSecret.configured, false);
});

test("settings: fewer log days asks first and keeps what was typed; more days or the same does not ask", async (t) => {
  const p = await panel(t);
  await p.login();
  const DAY = 24 * 60 * 60 * 1000;
  const now = p.app.clock.t;
  for (let i = 0; i < 5; i++) p.app.store.insert({ commentId: `c${i}`, userId: `u${i}`, mediaId: null, text: "hola" }, null, "ignored", now - (i * 5 + 1) * DAY); // 1, 6, 11, 16, 21 days ago
  // The Registro tab's form: the retention alone.
  const save = (form) => p.post("/panel/settings/behaviour", form);

  // 30 -> 10: three entries would go. The answer is the question, with the typed values; nothing changes yet.
  const ask = await save({ retentionDays: "10" });
  assert.equal(ask.status, 200);
  assert.match(ask.text, /<h1>¿Guardar solo 10 días de registro\?<\/h1>/);
  assert.match(ask.text, /Se borran ahora 3 entradas del registro/);
  for (const [k, v] of [["retentionDays", "10"], ["confirm", "1"]]) assert.ok(ask.text.includes(`name="${k}" value="${v}"`), k);
  assert.deepEqual([p.app.config.retentionDays, p.app.config.hourlyBudget, p.app.store.search({}).total], [30, 700, 5]);

  // Confirmed: saved, the entries are gone at once, and the history says so.
  const done = await save({ retentionDays: "10", confirm: "1" });
  assert.equal(done.location, "/panel/settings/log?m=settings.saved#retention");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([p.app.config.retentionDays, p.app.config.hourlyBudget, p.app.store.search({}).total], [10, 700, 2]);
  assert.ok(p.app.store.events().some((e) => e.kind === "log.trimmed" && e.args.n === 3 && e.args.days === 10));

  // More days, or the same, saves straight away.
  assert.equal((await save({ retentionDays: "20" })).status, 303);
  assert.equal((await save({ retentionDays: "20" })).status, 303);
  assert.equal(p.app.config.retentionDays, 20);
  // Fewer days with nothing to delete does not ask either.
  assert.equal((await save({ retentionDays: "15" })).status, 303);
  assert.equal(p.app.config.retentionDays, 15);
  // The figures do not depend on the log: the deleted entries still count in the summary.
  assert.match((await p.request("/panel?period=all")).text, /<dt>Comentarios<\/dt><dd><span class="num">5<\/span>/);
  assert.ok((await p.request("/panel/log")).text.includes("2 comentarios en los últimos 15 días"));
});

test("panel: long lists go a page at a time, with their filters, and any page number lands on a real page", async (t) => {
  const p = await panel(t);
  await p.login();
  const now = p.app.clock.t;
  for (let i = 0; i < 130; i++) p.app.store.insert({ commentId: `c${i}`, userId: `u${i}`, mediaId: null, text: i % 2 ? "par" : "impar" }, null, "ignored", now - i * 60_000);
  const first = (await p.request("/panel/log")).text;
  assert.match(first, /<nav class="pager" aria-label="Páginas del registro">/);
  assert.ok(first.includes("1–50 de 130 · Página 1 de 3"));
  assert.match(first, /href="\/panel\/log" aria-label="Página 1" aria-current="page">1<\/a>/);
  assert.match(first, /href="\/panel\/log\?page=2" rel="next">Siguiente<\/a>/);
  assert.ok(!first.includes('rel="prev"'));
  for (const odd of ["1e308", "999", "-3", "abc", "2.7"]) {
    const res = await p.request(`/panel/log?page=${odd}`);
    assert.equal(res.status, 200, odd);
  }
  assert.ok((await p.request("/panel/log?page=1e308")).text.includes("101–130 de 130 · Página 3 de 3"));
  // A filter stays in every link.
  const filtered = (await p.request("/panel/log?q=impar&page=2")).text;
  assert.ok(filtered.includes("51–65 de 65 · Página 2 de 2"));
  assert.match(filtered, /href="\/panel\/log\?q=impar" rel="prev">Anterior<\/a>/);

  // The history: a tab of Ajustes with its own pages. The old address with ?h= lands on the same page.
  for (let i = 0; i < 60; i++) p.app.store.addEvent("auth.locked", {}, "127.0.0.1", now);
  assert.equal((await p.request("/panel/security?h=2")).location, "/panel/settings/history?page=2");
  const history = (await p.request("/panel/settings/history?page=2")).text;
  assert.match(history, /<nav class="pager" aria-label="Páginas del historial">/);
  assert.ok(history.includes("26–50 de"));
  assert.match(history, /href="\/panel\/settings\/history" rel="prev">Anterior<\/a>/);
  assert.match(history, /href="\/panel\/settings\/history\?page=3" aria-label="Página 3">3<\/a>/);
});

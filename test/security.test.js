import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { createBox, loadMasterKey } from "../src/secretbox.js";
import { openStore } from "../src/store.js";
import { parseDsn } from "../src/settings.js";
import { MAX_PER_HOUR } from "../src/errors.js";
import { sign } from "../src/signature.js";
import { base32Decode, base32Encode, codeAt, verify } from "../src/totp.js";
import { qrMatrix, qrSvgPath } from "../src/qr.js";
import { MAX_FAILS, hashPasswordSync, verifyPassword } from "../src/panel/auth.js";
import { ACCOUNT, SECRET, UNIFIED_TOKEN, commentPayload, makeApp, healthOf } from "./helpers.js";
import { PASSWORD, adminId, panel } from "./panel-helper.js";

const KEY = "another-master-key-0123456789abcdefgh";
const SECOND = { name: "tienda", app_id: "7654321", app_secret: "second-app-secret-0123456789", verify_token: "second-verify-token-01", login_config_id: "88888" };
const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const raw = (path, sql) => {
  const db = new DatabaseSync(path);
  const rows = db.prepare(sql).all();
  db.close();
  return rows;
};

// ---------- sealing ----------

test("secretbox: seals with a fresh nonce, opens only with its key, and notices a changed value", () => {
  const box = createBox(KEY);
  const a = box.seal("EAAtoken");
  assert.notEqual(a, box.seal("EAAtoken"));
  assert.equal(a.includes("EAAtoken"), false);
  assert.equal(box.open(a), "EAAtoken");
  assert.equal(box.open("written before sealing"), "written before sealing");
  assert.equal(createBox(KEY + "x").tryOpen(a), null);
  const flipped = a.slice(0, -2) + (a.endsWith("AA") ? "BB" : "AA");
  assert.equal(box.tryOpen(flipped), null);
  assert.notEqual(box.mac("a", "x"), box.mac("b", "x")); // one key per purpose
});

test("secretbox: the key comes from the environment, or is made once and kept private in the data folder", (t) => {
  const dir = tmp(t);
  assert.deepEqual(loadMasterKey({ secretKey: KEY, dataDir: dir }), { key: KEY, source: "env" });
  assert.throws(() => loadMasterKey({ secretKey: "short", dataDir: dir }), /32 characters/);
  const made = loadMasterKey({ dataDir: dir });
  assert.equal(made.source, "file");
  assert.ok(made.key.length >= 32);
  assert.equal(statSync(join(dir, ".secret_key")).mode & 0o777, 0o600);
  assert.equal(loadMasterKey({ dataDir: dir }).key, made.key);
  assert.throws(() => loadMasterKey({}), /REPLYBITS_SECRET_KEY/);
});

test("tokens: stored sealed, and the ones an older version left readable are sealed on start", (t) => {
  const path = join(tmp(t), "replybits.sqlite");
  const old = openStore(path); // as before: nothing sealed
  old.saveAccount({ id: ACCOUNT, token: UNIFIED_TOKEN }, 1);
  old.setSetting("token", UNIFIED_TOKEN);
  old.setSetting("accounts_migrated", 1);
  old.close();
  assert.ok(readFileSync(path).includes(UNIFIED_TOKEN));

  const app = makeApp({ dbPath: path, env: { accessToken: "", accountId: "" } });
  assert.equal(app.accounts.get(ACCOUNT).token, UNIFIED_TOKEN);
  app.accounts.save({ id: "17841400000000009", token: "EAAsecondTOKENabcdefghijklmnop0123456789" });
  app.store.close();
  const bytes = Buffer.concat([readFileSync(path), ...["-wal"].map((x) => { try { return readFileSync(path + x); } catch { return Buffer.alloc(0); } })]);
  assert.equal(bytes.includes(UNIFIED_TOKEN), false);
  assert.equal(bytes.includes("EAAsecondTOKEN"), false);
  assert.deepEqual(raw(path, "SELECT value FROM settings WHERE key = 'token'"), []);
  for (const row of raw(path, "SELECT token FROM accounts")) assert.match(row.token, /^enc:v1:/);
});

test("a database sealed with another key does not start, and says why", (t) => {
  const path = join(tmp(t), "replybits.sqlite");
  makeApp({ dbPath: path }).store.close();
  assert.throws(() => makeApp({ dbPath: path, env: { secretKey: KEY } }), /does not open this database/);
  makeApp({ dbPath: path }).store.close(); // the right key still does
});

// ---------- second step ----------

test("totp: the RFC 6238 values, base32 both ways, one use per code and a little clock drift", () => {
  const secret = base32Encode(Buffer.from("12345678901234567890"));
  assert.equal(secret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.equal(base32Decode("gezd gnbv-gy3t qojq gezd gnbv gy3t qojq").toString(), "12345678901234567890");
  assert.deepEqual([59, 1111111109, 1234567890, 2000000000].map((s) => codeAt(secret, Math.floor(s / 30))), ["287082", "081804", "005924", "279037"]);
  assert.equal(verify(secret, "287 082", 0, 59_000), 1);
  assert.equal(verify(secret, "287082", 1, 59_000), null); // that step was used
  assert.equal(verify(secret, "287082", 0, 89_000), 1); // the code before, 30 s late
  assert.equal(verify(secret, "287082", 0, 125_000), null);
  for (const bad of ["", "28708", "abcdef", null, "2870821"]) assert.equal(verify(secret, bad, 0, 59_000), null);
  assert.throws(() => base32Decode("not base32 !"), /base32/);
});

test("qr: the right size for the text, the three finder patterns, and a refusal when it does not fit", () => {
  const corner = (m, x, y) => [0, 1, 2, 3, 4, 5, 6].map((i) => (m[y + i][x] && m[y][x + i] && m[y + 6][x + i] && m[y + i][x + 6] ? 1 : 0)).join("");
  for (const [text, size] of [["hola", 21], ["otpauth://totp/ReplyBits:dm.example.test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=ReplyBits&algorithm=SHA1&digits=6&period=30", 49]]) {
    const m = qrMatrix(text);
    assert.equal(m.length, size);
    for (const [x, y] of [[0, 0], [size - 7, 0], [0, size - 7]]) assert.equal(corner(m, x, y), "1111111");
    assert.equal(m[3][3] && !m[1][1] && m[size - 8][8], true); // centre dark, ring light, the fixed dark module
  }
  assert.equal(qrSvgPath("hola").size, 29);
  assert.throws(() => qrMatrix("x".repeat(300)), /too long/);
});

test("passwords are kept as scrypt hashes with their own salt", async () => {
  const a = hashPasswordSync(PASSWORD);
  assert.match(a, /^scrypt\$32768\$8\$1\$/);
  assert.notEqual(a, hashPasswordSync(PASSWORD));
  assert.equal(await verifyPassword(PASSWORD, a), true);
  assert.equal(await verifyPassword(PASSWORD + "x", a), false);
  assert.equal(await verifyPassword(PASSWORD, "not a hash"), false);
});

test("security page: changing the password needs the current one and closes the other sessions", async (t) => {
  const p = await panel(t);
  await p.login();
  const other = p.cookie();
  p.dropCookie();
  await p.login();
  assert.equal(p.app.store.sessions().length, 2);
  const next = "a-much-better-password";
  assert.equal((await p.post("/panel/account/password", { current: "nope-nope-nope", new: next, confirm: next })).status, 422);
  assert.equal((await p.post("/panel/account/password", { current: PASSWORD, new: "short", confirm: "short" })).status, 422);
  assert.equal((await p.post("/panel/account/password", { current: PASSWORD, new: next, confirm: next + "x" })).status, 422);
  const ok = await p.post("/panel/account/password", { current: PASSWORD, new: next, confirm: next });
  assert.equal(ok.location, "/panel/account?m=security.password");
  assert.equal((await p.request("/panel", { headers: { Cookie: other } })).status, 303);
  assert.equal((await p.request("/panel")).status, 200);
  p.dropCookie();
  assert.equal((await p.password(PASSWORD)).status, 401);
  assert.equal((await p.password(next)).location, "/panel/login/code");
  assert.equal(p.app.lines.join("\n").includes(next), false);
  assert.equal(JSON.stringify(p.app.store.events()).includes(next), false);
});

test("security page: sessions are listed and closed one by one, and new recovery codes need a code", async (t) => {
  const p = await panel(t);
  await p.login();
  const first = p.cookie();
  p.dropCookie();
  await p.login();
  const page = (await p.request("/panel/account")).text;
  assert.ok(page.includes("esta sesión"));
  const keys = [...new Set([...page.matchAll(/\/panel\/account\/sessions\/([0-9a-f]{16})\/delete/g)].map((m) => m[1]))];
  assert.equal(keys.length, 2);
  assert.equal(page.includes(p.cookie().split("=")[1]), false); // the page never carries a session id
  const mine = p.app.panel.auth.sessions(adminId(p)).find((s) => s.lastSeen === Math.max(...p.app.panel.auth.sessions(adminId(p)).map((x) => x.lastSeen))).key;
  await p.post(`/panel/account/sessions/${keys.find((k) => k !== mine)}/delete`);
  assert.equal((await p.request("/panel", { headers: { Cookie: first } })).status, 303);
  assert.equal((await p.request("/panel")).status, 200);

  const before = p.state.recovery[0];
  assert.equal((await p.post("/panel/account/recovery", { code: "000000" })).status, 422);
  const fresh = await p.post("/panel/account/recovery", { code: p.code() });
  assert.equal(fresh.status, 200);
  const codes = [...fresh.text.matchAll(/<li>([0-9a-f]{5}-[0-9a-f]{5})<\/li>/g)].map((m) => m[1]);
  assert.equal(codes.length, 10);
  assert.equal(codes.includes(before), false);
  assert.equal(p.app.panel.auth.totp.useRecoveryCode(adminId(p), before), false);
  assert.equal(JSON.stringify(raw === null ? [] : p.app.store.events()).includes(codes[0]), false);
});

test("security page: another authenticator app needs the password and a code, and the old one works until then", async (t) => {
  const p = await panel(t);
  await p.login();
  const old = p.state.secret;
  assert.equal((await p.post("/panel/account/authenticator", { password: PASSWORD, code: "000000" })).status, 422);
  assert.equal((await p.post("/panel/account/authenticator", { password: "wrong-wrong-wrong", code: p.code() })).status, 422);
  const go = await p.post("/panel/account/authenticator", { password: PASSWORD, code: p.code() });
  assert.equal(go.location, "/panel/setup");
  assert.equal((await p.request("/panel/automations")).location, "/panel/setup"); // not the panel until the new app proves itself
  const page = (await p.request("/panel/setup")).text;
  const next = page.match(/class="secret mono">([A-Z2-7 ]+)</)[1].replaceAll(" ", "");
  assert.notEqual(next, old);
  assert.equal(p.app.panel.auth.totp.check(adminId(p), p.code()), true); // the old app, still
  p.state.secret = next;
  const done = await p.request("/panel/setup", { method: "POST", form: { csrf: p.field(page, "csrf"), code: p.code() } });
  assert.equal(done.status, 200);
  p.state.secret = old;
  assert.equal(p.app.panel.auth.totp.check(adminId(p), p.code()), false);
  assert.ok(p.app.store.events().some((e) => e.kind === "auth.totp_replaced"));
});

test("failed sign-ins lock the visitor, the lock survives a restart, and wrong codes count too", async (t) => {
  const path = join(tmp(t), "replybits.sqlite");
  const p = await panel(t, { dbPath: path });
  await p.login();
  p.dropCookie();
  await p.password();
  const page = (await p.request("/panel/login/code")).text;
  for (let i = 0; i < MAX_FAILS; i++) assert.equal((await p.request("/panel/login/code", { method: "POST", form: { csrf: p.field(page, "csrf"), code: "00000" + i } })).status, 401);
  assert.equal((await p.request("/panel/login/code", { method: "POST", form: { csrf: p.field(page, "csrf"), code: p.code() } })).status, 429);
  p.app.server.close();
  p.app.store.close();

  // A new process, the same lock: the password still passes, that user's code step does not.
  const again = await panel(t, { dbPath: path, start: p.app.clock.t });
  again.state.secret = p.state.secret;
  assert.equal((await again.password()).location, "/panel/login/code");
  const codePage = (await again.request("/panel/login/code")).text;
  assert.equal((await again.request("/panel/login/code", { method: "POST", form: { csrf: again.field(codePage, "csrf"), code: again.code() } })).status, 429);
  again.app.clock.t += 15 * 60_000 + 1;
  again.dropCookie();
  await again.password();
  const fresh = (await again.request("/panel/login/code")).text;
  assert.equal((await again.request("/panel/login/code", { method: "POST", form: { csrf: again.field(fresh, "csrf"), code: again.code() } })).location, "/panel");
  // Wrong passwords for that name from this visitor: 15 minutes, and the second time an hour.
  for (let round = 0; round < 2; round++) {
    again.dropCookie();
    for (let i = 0; i < MAX_FAILS; i++) await again.password("wrong-password-" + i);
    assert.equal((await again.password()).status, 429);
    again.app.clock.t += 15 * 60_000 + 1;
  }
  assert.equal((await again.password()).status, 429);
  again.app.clock.t += 45 * 60_000;
  assert.equal((await again.password()).location, "/panel/login/code");
  assert.ok(again.app.store.events().filter((e) => e.kind === "auth.locked").length >= 2);
});

test("PANEL_PASSWORD sets the first password, and only a new value replaces the one changed in the panel", async (t) => {
  const path = join(tmp(t), "replybits.sqlite");
  const p = await panel(t, { dbPath: path });
  await p.login();
  const mine = "changed-in-the-panel-1";
  await p.post("/panel/account/password", { current: PASSWORD, new: mine, confirm: mine });
  p.app.server.close();
  p.app.store.close();

  const same = await panel(t, { dbPath: path }); // the .env still has the first one
  assert.equal((await same.password(PASSWORD)).status, 401);
  assert.equal((await same.password(mine)).location, "/panel/login/code");
  same.app.server.close();
  same.app.store.close();

  const reset = await panel(t, { dbPath: path, env: { panelPassword: "set-again-from-env-22" } });
  assert.equal((await reset.password(mine)).status, 401);
  assert.equal((await reset.password("set-again-from-env-22")).location, "/panel/login/code"); // the second step stays
  assert.ok(reset.app.store.events().some((e) => e.kind === "auth.password_from_env"));
  assert.deepEqual(raw(path, "SELECT value FROM settings WHERE key IN ('panel_pw', 'panel_pw_env')").every((r) => r.value.startsWith("scrypt$")), true);
});

// ---------- settings ----------

test("settings: start from the environment, then the panel wins until the variable changes", (t) => {
  const path = join(tmp(t), "replybits.sqlite");
  const fromEnv = (v) => ({ dryRun: v.dryRun ?? "", hourlyBudget: v.hourlyBudget ?? "", retentionDays: "", notifyWebhookUrl: "", notifyWebhookSecret: "", telegramBotToken: "", telegramChatId: "", errorDsn: "" });
  const a = makeApp({ dbPath: path, env: { dryRun: true, hourlyBudget: 500, fromEnv: fromEnv({ dryRun: "true", hourlyBudget: "500" }) } });
  assert.deepEqual([a.config.dryRun, a.config.hourlyBudget], [true, 500]);
  assert.deepEqual(a.settings.save({ dryRun: "", hourlyBudget: "300" }).changed, ["dryRun", "hourlyBudget"]);
  assert.deepEqual([a.config.dryRun, a.config.hourlyBudget], [false, 300]); // applied at once
  a.store.close();

  const b = makeApp({ dbPath: path, env: { dryRun: true, hourlyBudget: 500, fromEnv: fromEnv({ dryRun: "true", hourlyBudget: "500" }) } });
  assert.deepEqual([b.config.dryRun, b.config.hourlyBudget], [false, 300]); // the old .env does not undo it
  b.store.close();

  const c = makeApp({ dbPath: path, env: { dryRun: true, hourlyBudget: 650, fromEnv: fromEnv({ dryRun: "true", hourlyBudget: "650" }) } });
  assert.deepEqual([c.config.dryRun, c.config.hourlyBudget], [false, 650]); // a new value in .env does count
  assert.ok(c.store.events().some((e) => e.kind === "settings.from_env" && e.args.name === "HOURLY_BUDGET"));
});

test("settings: what does not make sense is refused whole, with the reason by field", () => {
  const app = makeApp();
  const bad = app.settings.save({ hourlyBudget: "9000", retentionDays: "0", notifyWebhookUrl: "ftp://x", errorDsn: "https://no-key.example/1" });
  assert.deepEqual(bad.errors, { hourlyBudget: "range", retentionDays: "range", notifyWebhookUrl: "url", errorDsn: "dsn" });
  assert.deepEqual(bad.changed, []);
  assert.equal(app.config.hourlyBudget, 700);
  assert.deepEqual(app.settings.save({ notifyWebhookUrl: "https://hooks.example.test/in" }).errors, { notifyWebhookSecret: "needed" });
  assert.deepEqual(app.settings.save({ notifyWebhookUrl: "https://user:pw@hooks.example.test/in", notifyWebhookSecret: "0123456789abcdef" }).errors, { notifyWebhookUrl: "url" });
  assert.deepEqual(app.settings.save({ telegramBotToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi" }).errors, { telegramChatId: "needed" });
  assert.deepEqual(app.settings.save({ notifyWebhookUrl: "https://hooks.example.test/in", notifyWebhookSecret: "0123456789abcdef" }).errors, {});
  assert.deepEqual(app.notifier.targets, ["webhook"]); // live, without a restart
});

test("settings page: saves, never sends a secret back, and writes the history without values", async (t) => {
  const path = join(tmp(t), "replybits.sqlite");
  const p = await panel(t, { dbPath: path });
  await p.login();
  const secret = "hook-secret-0123456789abcdef";
  const bot = "123456789:AAEabcdefghijklmnopqrstuvwxyz012345";
  const saved = await p.post("/panel/settings/notify", { notifyWebhookUrl: "https://hooks.example.test/in", notifyWebhookSecret: secret, telegramBotToken: bot, telegramChatId: "-100123456" });
  assert.equal(saved.location, "/panel/settings/notifications?m=settings.saved#notify");
  const page = (await p.request("/panel/settings/notifications")).text;
  assert.ok(page.includes('value="https://hooks.example.test/in"'));
  assert.ok(page.includes("termina en …cdef"));
  for (const hidden of [secret, bot, SECRET, "verify-me-please", p.state.secret]) assert.equal(page.includes(hidden), false);
  assert.deepEqual(p.app.notifier.targets, ["webhook", "telegram"]);
  // An empty secret keeps the stored one. The box to clear it removes it.
  await p.post("/panel/settings/notify", { notifyWebhookUrl: "https://hooks.example.test/other", notifyWebhookSecret: "", telegramBotToken: "", telegramChatId: "-100123456" });
  assert.equal(p.app.config.notifyWebhookSecret, secret);
  await p.post("/panel/settings/notify", { notifyWebhookUrl: "", notifyWebhookSecret: "", clear_notifyWebhookSecret: "1", telegramBotToken: "", clear_telegramBotToken: "1", telegramChatId: "" });
  assert.deepEqual(p.app.notifier.targets, []);

  const bad = await p.post("/panel/settings/behaviour", { dryRun: "1", hourlyBudget: "0", retentionDays: "30" });
  assert.equal(bad.status, 422);
  assert.ok(bad.text.includes("Fuera del rango permitido."));
  assert.equal(p.app.config.dryRun, false);
  await p.post("/panel/settings/behaviour", { dryRun: "1", hourlyBudget: "200", retentionDays: "7" });
  assert.deepEqual([p.app.config.dryRun, p.app.config.hourlyBudget, p.app.config.retentionDays], [true, 200, 7]);
  assert.ok((await p.request("/panel")).text.includes("Modo prueba"));

  const history = JSON.stringify(p.app.store.events());
  assert.ok(history.includes("NOTIFY_WEBHOOK_SECRET"));
  for (const hidden of [secret, bot, "hooks.example.test"]) assert.equal(history.includes(hidden), false);
  assert.equal(p.app.lines.join("\n").includes(secret), false);
  p.app.store.close();
  assert.equal(readFileSync(path).includes(secret), false);
});

// ---------- several Meta apps ----------

test("apps: each app signs its own webhooks and answers its own verify token", async (t) => {
  const app = makeApp({ env: { dryRun: true } });
  assert.deepEqual(app.apps.list().map((a) => [a.name, a.app_id]), [["default", "123456"]]);
  assert.deepEqual(app.apps.add({ name: "tienda", appId: SECOND.app_id, appSecret: SECOND.app_secret, loginConfigId: SECOND.login_config_id, verifyToken: SECOND.verify_token }).errors, {});
  app.accounts.save({ id: "17841400000000002", token: UNIFIED_TOKEN, appId: app.apps.list()[1].id });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => app.server.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const deliver = (payload, secret) => {
    const body = JSON.stringify(payload);
    return fetch(`${base}/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sign(secret, Buffer.from(body)) }, body });
  };
  assert.equal((await deliver(commentPayload({ id: "c1" }), SECRET)).status, 200);
  assert.equal((await deliver(commentPayload({ id: "c2", account: "17841400000000002" }), SECOND.app_secret)).status, 200);
  assert.equal((await deliver(commentPayload({ id: "c3" }), "some-other-secret-0123456789")).status, 401);
  assert.deepEqual(["c1", "c2", "c3"].map((id) => app.store.get(id)?.status ?? null), ["dry_run", "dry_run", null]);
  const check = (token) => fetch(`${base}/webhook?hub.mode=subscribe&hub.challenge=42&hub.verify_token=${token}`).then((r) => r.status);
  assert.deepEqual(await Promise.all([check("verify-me-please"), check(SECOND.verify_token), check("nope")]), [200, 200, 403]);
  assert.equal((await healthOf(base)).apps, 2);
});

test("apps: a login started for one app is finished with that app's secret, and its accounts remember it", async () => {
  const calls = [];
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  const fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("/oauth/access_token")) return json({ access_token: "EAAnewTOKENabcdefghijklmnopqrstuvwxyz0123456789" });
    if (String(url).includes("/assigned_instagram_accounts")) return json({ data: [{ id: "17841400000000002", username: "tienda" }] });
    return json({ success: true });
  };
  const app = makeApp({ fetch });
  const { id } = app.apps.add({ name: "tienda", appId: SECOND.app_id, appSecret: SECOND.app_secret, loginConfigId: SECOND.login_config_id, verifyToken: SECOND.verify_token });
  const second = app.apps.get(id);
  const link = new URL(app.connector.loginUrl(second));
  assert.equal(link.searchParams.get("client_id"), SECOND.app_id);
  assert.equal(link.searchParams.get("config_id"), SECOND.login_config_id);
  const out = await app.connector.complete({ state: link.searchParams.get("state"), code: "the-code" });
  assert.equal(out.ok, true);
  const exchange = new URL(calls.find((u) => u.includes("/oauth/access_token")));
  assert.deepEqual([exchange.searchParams.get("client_id"), exchange.searchParams.get("client_secret")], [SECOND.app_id, SECOND.app_secret]);
  assert.equal(app.store.account("17841400000000002").app_id, id);
  assert.deepEqual(app.apps.remove(id), { ok: false, reason: "in_use" });
  app.accounts.remove("17841400000000002");
  assert.deepEqual(app.apps.remove(id), { ok: true });
  // A state made for an app that is gone opens nothing.
  assert.equal((await app.connector.complete({ state: app.connector.newState(second), code: "c" })).reason, "bad_state");
  assert.equal(app.lines.join("\n").includes(SECOND.app_secret), false);
});

test("apps page: add, edit keeping the secrets, refuse a bad one, remove", async (t) => {
  const path = join(tmp(t), "replybits.sqlite");
  const p = await panel(t, { dbPath: path });
  await p.login();
  const bad = await p.post("/panel/settings/apps", { ...SECOND, app_id: "abc", app_secret: "short" });
  assert.equal(bad.status, 422);
  assert.ok(bad.text.includes("Debe ser un número") && bad.text.includes("Mínimo 16 caracteres"));
  assert.equal(bad.text.includes("short"), false);
  assert.equal((await p.post("/panel/settings/apps", SECOND)).location, "/panel/settings/apps?m=apps.saved");
  assert.equal((await p.post("/panel/settings/apps", { ...SECOND, app_id: "999999" })).status, 422); // same name
  const id = p.app.apps.list()[1].id;
  const form = (await p.request(`/panel/settings/apps/${id}`)).text;
  assert.ok(form.includes('value="7654321"'));
  for (const hidden of [SECOND.app_secret, SECOND.verify_token]) assert.equal(form.includes(hidden), false);
  await p.post(`/panel/settings/apps/${id}`, { name: "tienda 2", app_id: "7654321", app_secret: "", verify_token: "", login_config_id: "" });
  assert.deepEqual([p.app.apps.get(id).name, p.app.apps.get(id).app_secret, p.app.apps.get(id).verify_token], ["tienda 2", SECOND.app_secret, SECOND.verify_token]);
  const accounts = (await p.request("/panel/accounts")).text;
  assert.ok(accounts.includes("A la app «tienda 2» le falta: Id de la configuración de inicio de sesión."));
  assert.equal((await p.post(`/panel/settings/apps/${id}/delete`)).location, "/panel/settings/apps?m=apps.removed");
  assert.equal(p.app.apps.list().length, 1);
  assert.deepEqual(p.app.store.events().filter((e) => e.kind.startsWith("apps.")).map((e) => e.kind).reverse(), ["apps.added", "apps.changed", "apps.removed"]);
  p.app.store.close();
  const bytes = readFileSync(path);
  for (const hidden of [SECOND.app_secret, SECOND.verify_token, SECRET]) assert.equal(bytes.includes(hidden), false);
});

test("without any Meta app every webhook is refused and the panel says what to do", async (t) => {
  const p = await panel(t, { env: { appId: "", appSecret: "", verifyToken: "", loginConfigId: "", accessToken: "", accountId: "" } });
  const body = JSON.stringify(commentPayload());
  const res = await fetch(`${p.base}/webhook`, { method: "POST", headers: { "X-Hub-Signature-256": sign("", Buffer.from(body)) }, body });
  assert.equal(res.status, 401);
  assert.equal((await fetch(`${p.base}/webhook?hub.mode=subscribe&hub.challenge=1&hub.verify_token=`)).status, 403);
  await p.login();
  assert.ok((await p.request("/panel/settings/apps")).text.includes("Todavía no hay ninguna app de Meta."));
  assert.ok((await p.request("/panel/accounts")).text.includes("Antes de conectar una cuenta hay que añadir una app de Meta."));
});

// ---------- error reporting ----------

const DSN = "https://abc123publickey@errors.example.test/42";
function errorFetch(status = 200) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {}, body: String(init.body ?? "") });
    return new Response("{}", { status });
  };
  fetch.calls = calls;
  fetch.events = () => calls.filter((c) => c.url.includes("/envelope/")).map((c) => JSON.parse(c.body.trim().split("\n")[2]));
  return fetch;
}
const settle = () => new Promise((r) => setImmediate(r));

test("error reporting: a DSN is read as Sentry and GlitchTip write it", () => {
  assert.deepEqual(parseDsn(DSN), { key: "abc123publickey", project: "42", url: "https://errors.example.test/api/42/envelope/" });
  assert.equal(parseDsn("https://k@host.example/glitchtip/7").url, "https://host.example/glitchtip/api/7/envelope/");
  for (const bad of ["", "errors.example.test/42", "https://errors.example.test/42", "https://k@errors.example.test/", "ftp://k@errors.example.test/1"]) assert.equal(parseDsn(bad), null, bad);
});

test("error reporting: off without a DSN, and on it sends errors only, scrubbed and without comment data", async () => {
  const off = errorFetch();
  const quiet = makeApp({ fetch: off });
  quiet.log("tick_error", { level: "error", error: "boom" });
  await settle();
  assert.equal(off.calls.length, 0);
  assert.equal(quiet.reporter.enabled(), false);

  const fetch = errorFetch();
  const app = makeApp({ fetch, env: { errorDsn: DSN } });
  app.log("queue", { level: "warn", decision: "wait" });
  app.log("login", { decision: "connected", username: "ana" });
  app.log("send", {
    level: "error",
    decision: "fail",
    reason: "meta_error",
    username: "ana",
    user_id: "u1",
    text: "DEMO por favor",
    error: `Meta said no to ${UNIFIED_TOKEN} for ana@example.test from 203.0.113.9 via https://user:pw@proxy.example.test/x and bot 123456789:AAEabcdefghijklmnopqrstuvwxyz012345 with ${SECRET}`,
  });
  await settle();
  assert.equal(fetch.calls.length, 1);
  const call = fetch.calls[0];
  assert.equal(call.url, "https://errors.example.test/api/42/envelope/");
  assert.match(call.headers["X-Sentry-Auth"], /^Sentry sentry_version=7, sentry_client=replybits\/[\d.]+, sentry_key=abc123publickey$/);
  const lines = call.body.trim().split("\n");
  assert.equal(JSON.parse(lines[1]).type, "event");
  const event = JSON.parse(lines[2]);
  assert.equal(event.event_id, JSON.parse(lines[0]).event_id);
  assert.deepEqual([event.level, event.platform, event.environment, event.tags.event, event.tags.reason], ["error", "node", "test", "send", "meta_error"]);
  assert.match(event.release, /^replybits@\d+\.\d+\.\d+$/);
  for (const hidden of [UNIFIED_TOKEN, "ana", "u1", "DEMO por favor", "203.0.113.9", "user:pw", "AAEabc", SECRET]) assert.equal(call.body.includes(hidden), false, hidden);
  assert.ok(event.message.formatted.includes("[email]") && event.message.formatted.includes("[ip]") && event.message.formatted.includes("[credentials]@"));
});

test("error reporting: the same error is not sent again at once, and never more than the hourly limit", async () => {
  const fetch = errorFetch();
  const app = makeApp({ fetch, env: { errorDsn: DSN } });
  for (let i = 0; i < 5; i++) app.log("tick_error", { level: "error", error: "same thing" });
  await settle();
  assert.equal(fetch.calls.length, 1);
  app.clock.t += 10 * 60_000 + 1;
  app.log("tick_error", { level: "error", error: "same thing" });
  await settle();
  assert.equal(fetch.calls.length, 2);
  for (let i = 0; i < MAX_PER_HOUR + 20; i++) app.log("tick_error", { level: "error", error: `different ${i}` });
  await settle();
  assert.equal(fetch.calls.length, MAX_PER_HOUR);
  assert.equal(await app.reporter.test(), true); // the test button is not held back
});

test("error reporting: a crash carries its stack with paths inside the project only, and a server that is down breaks nothing", async () => {
  const fetch = errorFetch();
  const app = makeApp({ fetch, env: { errorDsn: DSN } });
  assert.equal(await app.reporter.exception("uncaught_exception", new TypeError("x is not a function")), true);
  const [event] = fetch.events();
  const frame = event.exception.values[0].stacktrace.frames.at(-1);
  assert.deepEqual([event.exception.values[0].type, event.exception.values[0].value], ["TypeError", "x is not a function"]);
  assert.equal(frame.filename.startsWith("/"), false);

  const down = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  const broken = makeApp({ fetch: down, env: { errorDsn: DSN } });
  broken.log("tick_error", { level: "error", error: "boom" });
  assert.equal(await broken.reporter.test(), false);
  assert.equal(broken.logs().filter((l) => l.level === "error").length, 1); // its own failure is not logged as an error: no loop
});

test("error reporting page: the DSN is saved sealed, the test button says how it went", async (t) => {
  const fetch = errorFetch();
  const p = await panel(t, { fetch });
  await p.login();
  assert.ok((await p.request("/panel/settings/notifications")).text.includes("Desactivado"));
  assert.equal((await p.post("/panel/settings/errors", { errorDsn: "not a dsn" })).status, 422);
  assert.equal((await p.post("/panel/settings/errors", { errorDsn: DSN })).location, "/panel/settings/notifications?m=settings.saved#errors");
  const page = (await p.request("/panel/settings/notifications")).text;
  assert.ok(page.includes("Activo") && page.includes("Enviar un evento de prueba"));
  assert.equal(page.includes("abc123publickey"), false);
  assert.equal((await p.post("/panel/settings/errors/test")).location, "/panel/settings/notifications?m=errors.sent#errors");
  assert.equal(fetch.events().at(-1).tags.event, "test");
  await p.post("/panel/settings/errors", { errorDsn: "", clear_errorDsn: "1" });
  assert.equal(p.app.reporter.enabled(), false);
});

test("a burst of sign-ins is queued and the excess turned away, so hashing cannot use up the memory", async (t) => {
  const p = await panel(t);
  const form = p.field((await p.request("/panel/login")).text, "form");
  const many = await Promise.all(Array.from({ length: 40 }, (_, i) => fetch(`${p.base}/panel/login`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ form, password: `guess-number-${i}` }) }).then((r) => r.status)));
  assert.ok(many.includes(503), JSON.stringify(many));
  assert.equal(many.every((s) => [401, 429, 503].includes(s)), true, JSON.stringify(many));
  assert.ok(many.filter((s) => s === 401).length <= 22);
});

// ---------- what the review found ----------

test("wrong passwords from the internet never lock the owner out of another address", async (t) => {
  const p = await panel(t, { env: { trustProxy: true } });
  await p.login(PASSWORD, { "X-Forwarded-For": "198.51.100.7" });
  p.dropCookie();
  for (let ip = 1; ip <= 12; ip++) for (let i = 0; i < MAX_FAILS; i++) await p.password(`guess-${ip}-${i}`, { "X-Forwarded-For": `203.0.113.${ip}` });
  assert.equal((await p.password("another-guess", { "X-Forwarded-For": "203.0.113.1" })).status, 429);
  assert.equal((await p.login(PASSWORD, { "X-Forwarded-For": "198.51.100.7" })).status, 303);
  assert.equal((await p.request("/panel", { headers: { "X-Forwarded-For": "198.51.100.7" } })).status, 200);
});

test("a burst of wrong passwords from one address counts one by one: five, then the lock", async (t) => {
  const p = await panel(t);
  const form = p.field((await p.request("/panel/login")).text, "form");
  const post = (i) => fetch(`${p.base}/panel/login`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ form, password: `guess-number-${i}` }) }).then((r) => r.status);
  let checked = 0;
  for (let round = 0; round < 12; round++) checked += (await Promise.all(Array.from({ length: 30 }, (_, i) => post(i)))).filter((s) => s === 401).length;
  assert.equal(checked, MAX_FAILS);
  assert.equal(p.app.store.events().filter((e) => e.kind === "auth.locked").length, 1);
});

test("wrong codes lock the second step for everybody with the password, longer each time", async (t) => {
  const p = await panel(t, { env: { trustProxy: true } });
  await p.login();
  const guess = async (ip, code) => {
    p.dropCookie();
    const first = await p.password(PASSWORD, { "X-Forwarded-For": ip });
    if (first.status !== 303) return first.status;
    const page = (await p.request("/panel/login/code", { headers: { "X-Forwarded-For": ip } })).text;
    return (await p.request("/panel/login/code", { method: "POST", form: { csrf: p.field(page, "csrf"), code }, headers: { "X-Forwarded-For": ip } })).status;
  };
  for (let i = 0; i < MAX_FAILS; i++) assert.equal(await guess(`203.0.113.${i + 1}`, "000000"), 401); // five addresses, one guess each
  assert.equal(await guess("203.0.113.99", p.code()), 429); // even the right code waits
  p.app.clock.t += 15 * 60_000 + 1;
  for (let i = 0; i < MAX_FAILS; i++) await guess(`203.0.113.${i + 20}`, "000000");
  p.app.clock.t += 15 * 60_000 + 1;
  assert.equal(await guess("203.0.113.98", p.code()), 429); // the second lock lasts an hour
  p.app.clock.t += 45 * 60_000;
  assert.equal(await guess("203.0.113.97", p.code()), 303);
  assert.ok(p.app.store.events().some((e) => e.kind === "auth.locked_second"));
});

test("a setup page somebody looked at and left is worthless: starting again gives a new secret", async (t) => {
  const p = await panel(t);
  const start = async () => {
    await p.post("/panel/account/authenticator", { password: PASSWORD });
    return (await p.request("/panel/setup")).text;
  };
  const secretOf = (page) => page.match(/class="secret mono">([A-Z2-7 ]+)</)[1];
  await p.login(PASSWORD, {}, { twoStep: false });
  const seen = await start();
  assert.equal(secretOf((await p.request("/panel/setup")).text), secretOf(seen)); // the same page, reloaded
  await p.request("/panel/setup/cancel", { method: "POST", form: { csrf: p.field(seen, "csrf") } });
  assert.notEqual(secretOf(await start()), secretOf(seen));
});

test("turning the second step off takes the password and a code, and is written down", async (t) => {
  const p = await panel(t);
  await p.login();
  assert.equal((await p.post("/panel/account/two-step/off", { password: PASSWORD, code: "000000" })).status, 422);
  assert.equal((await p.post("/panel/account/two-step/off", { password: "wrong-wrong-wrong", code: p.code() })).status, 422);
  assert.equal(p.app.panel.auth.totp.enabled(adminId(p)), true);
  const off = await p.post("/panel/account/two-step/off", { password: PASSWORD, code: p.code() });
  assert.equal(off.location, "/panel/account?m=security.off");
  assert.equal((await p.request("/panel")).status, 200); // the session that asked stays
  assert.equal(p.app.panel.auth.totp.useRecoveryCode(adminId(p), p.state.recovery[0]), false);
  assert.ok(p.app.store.events().some((e) => e.kind === "auth.totp_disabled"));
  p.dropCookie();
  assert.equal((await p.password()).location, "/panel"); // password alone again
  // Off, the form to turn it off does nothing even with the password.
  assert.equal((await p.post("/panel/account/two-step/off", { password: PASSWORD, code: "000000" })).status, 422);
});

test("recovery codes are kept as keyed hashes, useless without the master key", async (t) => {
  const path = join(tmp(t), "replybits.sqlite");
  const p = await panel(t, { dbPath: path });
  await p.login();
  const { createHash } = await import("node:crypto");
  const plain = p.state.recovery.map((c) => createHash("sha256").update(c.replace("-", "")).digest("hex"));
  const stored = raw(path, "SELECT code_hash FROM recovery_codes").map((r) => r.code_hash);
  assert.equal(stored.length, 10);
  assert.equal(stored.some((h) => plain.includes(h)), false);
});

test("an app's secret cannot speak for an account connected through another app", async (t) => {
  const app = makeApp({ env: { dryRun: true } });
  const { id } = app.apps.add({ name: "tienda", appId: SECOND.app_id, appSecret: SECOND.app_secret, loginConfigId: "", verifyToken: SECOND.verify_token });
  app.accounts.save({ id: "17841400000000002", token: UNIFIED_TOKEN, appId: id });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => app.server.close());
  const deliver = (payload, secret) => {
    const body = JSON.stringify(payload);
    return fetch(`http://127.0.0.1:${app.server.address().port}/webhook`, { method: "POST", headers: { "X-Hub-Signature-256": sign(secret, Buffer.from(body)) }, body });
  };
  await deliver(commentPayload({ id: "forged", account: "17841400000000002" }), SECRET); // signed by the first app
  await deliver(commentPayload({ id: "real", account: "17841400000000002" }), SECOND.app_secret);
  assert.deepEqual([app.store.get("forged"), app.store.get("real").status], [null, "dry_run"]);
  assert.ok(app.logs().some((l) => l.reason === "signed_by_another_app"));
});

test("the login callback says why Meta refused only for a login this service started, and each state works once", async () => {
  const app = makeApp();
  assert.equal((await app.connector.complete({ state: "1.1.x.bad", error: "<b>call this number</b>" })).reason, "bad_state");
  const a = app.connector.newState();
  const b = app.connector.newState();
  assert.equal((await app.connector.complete({ state: a, error: "x".repeat(900) })).detail.length, 200);
  assert.equal((await app.connector.complete({ state: a })).reason, "missing_code");
  assert.equal((await app.connector.complete({ state: b, code: "c" })).ok, false); // used now
  assert.equal((await app.connector.complete({ state: b, code: "c" })).reason, "bad_state");
});

test("error reports also drop IPv6 addresses, and a Telegram token must look like one", () => {
  const app = makeApp();
  assert.equal(app.reporter.scrub("refused by 2001:db8::8a2e:370:7334 and ::1 at 12:30:05"), "refused by [ip] and [ip] at 12:30:05");
  assert.deepEqual(app.settings.save({ telegramBotToken: "../../evil", telegramChatId: "-100123" }).errors, { telegramBotToken: "invalid" });
});

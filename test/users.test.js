import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { hashPasswordSync } from "../src/panel/auth.js";
import { ACCESS } from "../src/panel/index.js";
import { makeApp } from "./helpers.js";
import { PASSWORD, adminId, panel } from "./panel-helper.js";

const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-users-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const sha = (s) => createHash("sha256").update(s).digest("hex");
const ANA = "ana-password-123";

// ---------- from one owner to users ----------

test("users: an install with one owner becomes the user admin, with its password, second step, codes and sessions", async (t) => {
  const dbPath = join(tmp(t), "replybits.sqlite");
  // The old shape: the owner in settings, codes and sessions without a user.
  const old = makeApp({ dbPath, env: { panelPassword: "" } });
  const secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  old.store.setSetting("panel_pw", hashPasswordSync(PASSWORD));
  old.store.setSetting("panel_pw_env", hashPasswordSync(PASSWORD));
  old.store.setSecret("totp_secret", secret);
  old.store.setSetting("totp_last_step", "5");
  const code = "abcde-12345";
  const { DatabaseSync } = await import("node:sqlite");
  old.store.close();
  const raw = new DatabaseSync(dbPath);
  raw.prepare("INSERT INTO recovery_codes (code_hash) VALUES (?)").run(old.box.mac("recovery-code", code.replace("-", "")));
  raw.prepare("INSERT INTO sessions (id_hash, stage, csrf, created_at, last_seen) VALUES (?, 'full', 'csrf-token-0123456789', ?, ?)").run(sha("old-cookie"), old.clock.t, old.clock.t);
  raw.close();

  const p = await panel(t, { dbPath, start: old.clock.t });
  const admin = p.app.store.userByName("admin");
  assert.deepEqual([admin.role, admin.disabled, admin.totp_last_step], ["admin", 0, 5]);
  for (const key of ["panel_pw", "totp_secret", "totp_pending", "totp_last_step"]) assert.equal(p.app.store.getSetting(key), null, key);
  assert.equal(p.app.panel.auth.totp.enabled(admin.id), true);
  assert.equal(p.app.panel.auth.totp.recoveryLeft(admin.id), 1);
  // The open session goes on, as admin.
  assert.equal((await p.request("/panel", { headers: { Cookie: "replybits=old-cookie" } })).status, 200);
  // Same password; the old code works once.
  assert.equal((await p.password(PASSWORD)).location, "/panel/login/code");
  assert.equal(p.app.panel.auth.totp.useRecoveryCode(admin.id, code), true);
  assert.equal(p.app.panel.auth.totp.useRecoveryCode(admin.id, code), false);
});

test("users: an owner without a second step migrates too, and a fresh install makes admin from PANEL_PASSWORD", async (t) => {
  const dbPath = join(tmp(t), "replybits.sqlite");
  const old = makeApp({ dbPath, env: { panelPassword: "" } });
  old.store.setSetting("panel_pw", hashPasswordSync(PASSWORD));
  old.store.close();
  const p = await panel(t, { dbPath, env: { panelPassword: "" } });
  assert.equal(p.app.store.userCount(), 1);
  assert.equal(p.app.panel.auth.totp.enabled(adminId(p)), false);
  assert.equal((await p.password(PASSWORD)).location, "/panel");

  const fresh = await panel(t);
  assert.deepEqual(fresh.app.store.users().map((u) => [u.username, u.role]), [["admin", "admin"]]);
});

test("users: a new PANEL_PASSWORD resets PANEL_USERNAME, making it an active admin or creating it", async (t) => {
  const dbPath = join(tmp(t), "replybits.sqlite");
  const first = await panel(t, { dbPath });
  first.addUser("ana", "editor", ANA);
  await first.as("ana").login(ANA, {}, { twoStep: false });
  // Ana is then disabled: the way back in must make her an active admin again.
  first.app.store.updateUser(first.app.store.userByName("ana").id, { disabled: 1 }, first.app.clock.t);
  first.app.store.close();

  // The same value again: nothing happens.
  const same = makeApp({ dbPath, env: { panelPassword: PASSWORD, panelUsername: "ana" } });
  assert.equal(same.store.userByName("ana").role, "editor");
  same.store.close();
  // A new value for ana: an active admin with that password, sessions ended, written down.
  const next = "a-brand-new-password";
  const reset = makeApp({ dbPath, env: { panelPassword: next, panelUsername: "ana" } });
  const a = reset.store.userByName("ana");
  assert.deepEqual([a.role, a.disabled], ["admin", 0]);
  assert.equal(reset.store.sessions(a.id).length, 0);
  assert.ok(reset.store.events().some((e) => e.kind === "users.restored_from_env" && e.args.name === "ana"));
  assert.equal(JSON.stringify(reset.store.events()).includes(next), false);
  reset.store.close();
  // A name that does not exist is created as an admin.
  const made = makeApp({ dbPath, env: { panelPassword: "yet-another-password", panelUsername: "rescue" } });
  assert.equal(made.store.userByName("rescue").role, "admin");
  made.store.close();
});

// ---------- signing in ----------

test("users: an unknown name, a wrong password and a disabled user get the same answer, after the same work", async (t) => {
  const p = await panel(t);
  p.addUser("ana", "editor", ANA);
  p.app.store.updateUser(p.app.store.userByName("ana").id, { disabled: 1 }, p.app.clock.t);
  const clean = (r) => [r.status, r.text.replace(/name="form" value="[^"]+"/, "").replace(/name="username"[^>]*value="[^"]*"/, "")];
  const timed = async (fn) => {
    const t0 = performance.now();
    const r = await fn();
    return { r, ms: performance.now() - t0 };
  };
  const unknown = await timed(() => p.password("whatever-password", {}, "nobody-here"));
  const wrong = await timed(() => p.password("whatever-password", {}, "admin"));
  const disabled = await timed(() => p.password(ANA, {}, "ana"));
  assert.deepEqual(clean(unknown.r), clean(wrong.r));
  assert.deepEqual(clean(disabled.r), clean(wrong.r));
  assert.equal(unknown.r.status, 401);
  // scrypt runs every time: an unknown name is not answered faster.
  assert.ok(unknown.ms > wrong.ms / 3, JSON.stringify([unknown.ms, wrong.ms]));
  // Names count in shared buckets: no row per typed name.
  for (let i = 0; i < 30; i++) p.app.store.saveAttempt({ key: p.app.panel.auth.userKey(`random-${i}`), failures: 1, first_at: p.app.clock.t, locked_until: null, lock_count: 0 });
  assert.ok(p.app.panel.auth.userKey("x".repeat(40)).match(/^user:\d{1,4}$/));
});

test("users: ten wrong passwords for a name lock it, except from where that user signed in lately", async (t) => {
  const p = await panel(t, { env: { trustProxy: true } });
  p.addUser("ana", "editor", ANA);
  const ana = p.as("ana");
  await ana.login(ANA, { "X-Forwarded-For": "198.51.100.7" }, { twoStep: false });
  ana.dropCookie();
  for (let i = 0; i < 10; i++) await ana.password(`guess-${i}`, { "X-Forwarded-For": `203.0.113.${i}` }, "ana");
  assert.equal((await ana.password(ANA, { "X-Forwarded-For": "203.0.113.200" }, "ana")).status, 429);
  assert.equal((await ana.password(ANA, { "X-Forwarded-For": "198.51.100.7" }, "ana")).status, 303);
  assert.ok(p.app.store.events().some((e) => e.kind === "auth.locked_user" && e.args.name === "ana"));
});

test("users: a first password chosen by an administrator is replaced before the panel opens", async (t) => {
  const p = await panel(t);
  p.addUser("ana", "editor", ANA, { mustChange: true });
  const ana = p.as("ana");
  assert.equal((await ana.password(ANA, {}, "ana")).location, "/panel/password");
  assert.equal((await ana.request("/panel/automations")).location, "/panel/password");
  const page = (await ana.request("/panel/password")).text;
  const send = (value) => ana.request("/panel/password", { method: "POST", form: { csrf: ana.field(page, "csrf"), new: value } });
  assert.equal((await send(ANA)).status, 422); // the same one again
  assert.equal((await send("anas-very-own-password")).location, "/panel");
  assert.equal((await ana.request("/panel/automations")).status, 200);
  assert.equal(p.app.store.userByName("ana").must_change, 0);
});

test("users: each user's second step and recovery codes are their own", async (t) => {
  const p = await panel(t);
  await p.login();
  p.addUser("ana", "editor", ANA);
  const ana = p.as("ana");
  await ana.login(ANA);
  const [adminUser, anaUser] = ["admin", "ana"].map((n) => p.app.store.userByName(n));
  assert.notEqual(adminUser.totp_secret, anaUser.totp_secret);
  const auth = p.app.panel.auth;
  assert.equal(auth.totp.useRecoveryCode(adminUser.id, ana.state.recovery[0]), false);
  assert.equal(auth.totp.recoveryLeft(anaUser.id), 10);
  assert.equal(auth.totp.useRecoveryCode(anaUser.id, ana.state.recovery[0]), true);
  assert.equal(auth.totp.check(adminUser.id, ana.code()), false);
});

// ---------- who may open what ----------

test("users: an editor is refused every administrator page, GET and POST, and anything not listed", async (t) => {
  const p = await panel(t);
  await p.login();
  p.addUser("editora", "editor", "ed-password-123");
  const ed = p.as("editora");
  await ed.login("ed-password-123", {}, { twoStep: false });
  const results = [];
  for (const a of ACCESS) {
    if (a.sample === "/logout") continue;
    // A stream never ends by itself: only its status is read, then it is dropped.
    const res = a.stream ? await ed.status(`/panel${a.sample}`) : a.method === "GET" ? await ed.request(`/panel${a.sample}`) : await ed.post(`/panel${a.sample}`);
    results.push([a.method, a.sample, a.role, res.status]);
  }
  const wrong = results.filter(([, , role, status]) => (role === "admin") !== (status === 403));
  assert.deepEqual(wrong, [], JSON.stringify(results));
  // A path nobody listed is for administrators.
  assert.equal((await ed.request("/panel/not-listed")).status, 403);
  assert.equal((await ed.post("/panel/not-listed")).status, 403);
  assert.equal((await p.request("/panel/not-listed")).status, 404);
  // The menu shows only what an editor can open; the summary has no accounts.
  const home = (await ed.request("/panel")).text;
  for (const hidden of ["/panel/accounts", "/panel/settings", "/panel/settings/users"]) assert.equal(home.includes(`href="${hidden}"`), false, hidden);
  assert.ok(home.includes('href="/panel/automations"'));
  assert.equal(home.includes('id="h-accounts"'), false);
  // Mi cuenta has no history; it is a tab of Ajustes, closed to an editor.
  assert.equal((await ed.request("/panel/account")).text.includes('id="history"'), false);
  assert.equal((await ed.request("/panel/settings/history")).status, 403);
  assert.ok((await p.request("/panel/settings/history")).text.includes('id="history"'));
});

test("users: an editor cannot close, read or use another user's sessions, codes or second step", async (t) => {
  const p = await panel(t);
  await p.login();
  const adminPage = (await p.request("/panel/account")).text;
  const adminKey = adminPage.match(/\/panel\/account\/sessions\/([0-9a-f]{16})\/delete/)[1];
  p.addUser("editora", "editor", "ed-password-123");
  const ed = p.as("editora");
  await ed.login("ed-password-123", {}, { twoStep: false });
  const edPage = (await ed.request("/panel/account")).text;
  assert.equal(edPage.includes(adminKey), false);
  assert.equal((await ed.request(`/panel/account/sessions/${adminKey}/delete`)).status, 404);
  await ed.post(`/panel/account/sessions/${adminKey}/delete`);
  assert.equal((await p.request("/panel")).status, 200); // the admin's session is still there
  // The second step routes act on the editor alone: the admin's code does nothing for them.
  assert.equal((await ed.post("/panel/account/recovery", { code: p.code() })).status, 422); // checked against the editor's own (none)
  assert.equal(p.app.panel.auth.totp.recoveryLeft(adminId(p)), 10);
  await ed.post("/panel/account/sessions/others");
  assert.equal((await p.request("/panel")).status, 200);
});

// ---------- Usuarios ----------

const userAction = async (p, id, action, form) => {
  const page = (await p.request(`/panel/settings/users/${id}`)).text;
  return p.request(`/panel/settings/users/${id}/${action}`, { method: "POST", form: { csrf: p.field(page, "csrf"), ...form } });
};

test("users: an administrator adds, changes, disables and deletes users; each change ends that user's sessions", async (t) => {
  const p = await panel(t);
  await p.login();
  const csrf = await p.csrf();
  const add = (form) => p.request("/panel/settings/users", { method: "POST", form: { csrf, ...form } });
  assert.equal((await add({ username: "No Vale", role: "editor", password: ANA, confirm: ANA })).status, 422);
  assert.equal((await add({ username: "ana", role: "editor", password: "short", confirm: "short" })).status, 422);
  assert.equal((await add({ username: "Ana", role: "editor", password: ANA, confirm: ANA, me_password: PASSWORD, me_code: p.code() })).location, "/panel/settings/users?m=users.added");
  assert.equal((await add({ username: "ana", role: "editor", password: ANA, confirm: ANA, me_password: PASSWORD, me_code: p.code() })).status, 422); // taken
  const id = p.app.store.userByName("ana").id;
  assert.equal(p.app.store.userByName("ana").must_change, 1);
  const ana = p.as("ana");
  await ana.password(ANA, {}, "ana");
  const pg = (await ana.request("/panel/password")).text;
  await ana.request("/panel/password", { method: "POST", form: { csrf: ana.field(pg, "csrf"), new: "anas-own-password-1" } });
  assert.equal((await ana.request("/panel")).status, 200);

  const me = { me_password: PASSWORD, me_code: p.code() };
  // Wrong own password: nothing changes, and it counts as a failure.
  assert.equal((await userAction(p, id, "role", { role: "admin", me_password: "not-my-password", me_code: p.code() })).status, 422);
  assert.equal(p.app.store.user(id).role, "editor");
  assert.ok(p.app.store.attempt(`ip:127.0.0.1`).failures >= 1);
  assert.equal((await ana.request("/panel")).status, 200);
  // Role change: done, and ana's session is gone at her next request.
  assert.equal((await userAction(p, id, "role", { role: "admin", ...me })).location, `/panel/settings/users/${id}?m=users.saved`);
  assert.equal(p.app.store.user(id).role, "admin");
  assert.equal((await ana.request("/panel")).status, 303);
  // Disable: asks first without the password, ends sessions, and the sign-in says no.
  await ana.login("anas-own-password-1", {}, { twoStep: false });
  assert.equal((await userAction(p, id, "disable", { me_password: PASSWORD, me_code: p.code() })).location, `/panel/settings/users/${id}?m=users.saved`);
  assert.equal((await ana.request("/panel")).status, 303);
  assert.equal((await ana.password("anas-own-password-1", {}, "ana")).status, 401);
  assert.equal((await userAction(p, id, "enable", { me_password: PASSWORD, me_code: p.code() })).status, 303);
  // Password reset by the admin: ana must choose a new one.
  assert.equal((await userAction(p, id, "password", { new: "temporary-password-1", confirm: "temporary-password-1", me_password: PASSWORD, me_code: p.code() })).status, 303);
  assert.equal((await ana.password("temporary-password-1", {}, "ana")).location, "/panel/password");
  // Delete: the user, their sessions and codes go; the history keeps the name.
  assert.equal((await userAction(p, id, "delete", { me_password: PASSWORD, me_code: p.code() })).location, "/panel/settings/users?m=users.deleted");
  assert.equal(p.app.store.user(id), null);
  assert.equal(p.app.store.sessions(id).length, 0);
  const events = p.app.store.events(100);
  for (const kind of ["users.created", "users.role", "users.disabled", "users.enabled", "users.password_reset", "users.deleted"]) {
    const e = events.find((x) => x.kind === kind);
    assert.ok(e, kind);
    assert.equal(e.username, "admin", kind);
  }
  const all = JSON.stringify(events);
  for (const secret of [ANA, "anas-own-password-1", "temporary-password-1", PASSWORD]) assert.equal(all.includes(secret), false);
  // The history names who did it.
  assert.match((await p.request("/panel/settings/history")).text, /<td role="cell" data-label="Quién">admin<\/td>/);
});

test("users: there is always an active administrator, and one's own password goes through Mi cuenta", async (t) => {
  const p = await panel(t);
  await p.login();
  const me = adminId(p);
  const own = () => ({ me_password: PASSWORD, me_code: p.code() });
  assert.equal((await userAction(p, me, "delete", own())).status, 409);
  assert.equal((await userAction(p, me, "disable", own())).status, 409);
  assert.equal((await userAction(p, me, "role", { role: "editor", ...own() })).status, 409);
  assert.equal((await userAction(p, me, "password", { new: "x".repeat(20), confirm: "x".repeat(20), ...own() })).status, 409);
  assert.equal((await userAction(p, me, "two-step", own())).status, 409);
  assert.deepEqual([p.app.store.user(me).role, p.app.store.user(me).disabled], ["admin", 0]);
  // With a second active admin, the first may step down; their session ends.
  p.addUser("bea", "admin", "bea-password-123");
  assert.equal((await userAction(p, me, "role", { role: "editor", ...own() })).status, 303);
  assert.equal(p.app.store.user(me).role, "editor");
  assert.equal((await p.request("/panel")).status, 303);
  // The store refuses the last one too, whoever asks.
  const bea = p.app.store.userByName("bea").id;
  assert.deepEqual(p.app.panel.users.setRole(bea, "editor"), { ok: false, reason: "last_admin" });
  assert.deepEqual(p.app.panel.users.setDisabled(bea, true), { ok: false, reason: "last_admin" });
  assert.deepEqual(p.app.panel.users.remove(bea), { ok: false, reason: "last_admin" });
  assert.equal(p.app.store.user(bea).role, "admin");
});

test("users: /healthz says nothing about panel users", async (t) => {
  const p = await panel(t);
  p.addUser("zeta-tester", "editor");
  const body = (await p.request("/healthz")).text;
  assert.equal(body.includes("zeta-tester"), false);
  assert.equal(/"users?"/.test(body), false);
});

test("users: the command line lists users, resets a second step and changes a role, never with a password", async (t) => {
  const dir = tmp(t);
  const env = { ...process.env, DATA_DIR: dir, PANEL_PASSWORD: PASSWORD, REPLYBITS_SECRET_KEY: "cli-test-key-0123456789abcdefghijkl", META_APP_SECRET: "", META_VERIFY_TOKEN: "" };
  const cli = (...args) => {
    try {
      return { out: execFileSync(process.execPath, ["src/cli.js", ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), code: 0 };
    } catch (e) {
      return { out: String(e.stdout) + String(e.stderr), code: e.status };
    }
  };
  assert.match(cli("users").out, /^admin\tadmin\ttwo-step off$/m);
  assert.equal(cli("set-role", "admin", "editor").code, 1); // the last admin
  assert.match(cli("reset-2fa").out, /turned off for admin/);
  assert.equal(cli("reset-2fa", "nobody").code, 1);
  assert.equal(cli("users").out.includes(PASSWORD), false);
});

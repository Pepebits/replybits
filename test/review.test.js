// What the security review of users and roles found, each one tried the way it was found.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { MAX_FAILS, addressKey, hashPasswordSync } from "../src/panel/auth.js";
import { makeApp } from "./helpers.js";
import { PASSWORD, adminId, panel } from "./panel-helper.js";

const MALLORY = "mallory-password-1";
const ANA = "ana-password-123";
const userAction = async (p, id, action, form) => {
  const page = (await p.request(`/panel/settings/users/${id}`)).text;
  return p.request(`/panel/settings/users/${id}/${action}`, { method: "POST", form: { csrf: p.field(page, "csrf"), ...form } });
};
const failures = (p, key) => p.app.store.attempt(key)?.failures ?? 0;

test("review 1: signing in as oneself does not forgive guesses at another name from the same address", async (t) => {
  const p = await panel(t);
  p.addUser("mallory", "editor", MALLORY);
  const m = p.as("mallory");
  const statuses = [];
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < MAX_FAILS - 1; i++) statuses.push((await m.password(`guess-${round}-${i}`, {}, "admin")).status);
    m.dropCookie();
    assert.equal((await m.password(MALLORY, {}, "mallory")).location, "/panel"); // her own sign-in keeps working
    m.dropCookie();
  }
  // The fifth wrong guess at admin locks admin's name for this address; the rest are refused.
  assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401]);
  assert.ok(statuses.slice(5).every((s) => s === 429), JSON.stringify(statuses));
  assert.ok(p.app.store.events().some((e) => e.kind === "auth.locked"));
});

test("review 2: adding a user, disabling and enabling need the administrator's own password", async (t) => {
  const p = await panel(t);
  await p.login();
  const csrf = await p.csrf();
  const add = (form) => p.request("/panel/settings/users", { method: "POST", form: { csrf, username: "eve", role: "admin", password: "eves-own-password", confirm: "eves-own-password", ...form } });
  assert.equal((await add({})).status, 422);
  assert.equal(p.app.store.userByName("eve"), null);
  const before = failures(p, "ip:127.0.0.1");
  assert.equal((await add({ me_password: "not-my-password", me_code: p.code() })).status, 422);
  assert.equal(p.app.store.userByName("eve"), null);
  assert.equal(failures(p, "ip:127.0.0.1"), before + 1);
  assert.equal((await add({ me_password: PASSWORD, me_code: p.code() })).location, "/panel/settings/users?m=users.added");
  const eve = p.app.store.userByName("eve").id;

  for (const [action, disabled] of [["disable", 1], ["enable", 0]]) {
    p.app.clock.t += 16 * 60_000; // past the window of the failures above, so they do not add up to a lock
    await p.request("/panel"); // and the session stays in use
    const was = p.app.store.user(eve).disabled;
    assert.equal((await userAction(p, eve, action, {})).status, 422, action);
    assert.equal((await userAction(p, eve, action, { me_password: "not-my-password", me_code: p.code() })).status, 422, action);
    assert.equal(p.app.store.user(eve).disabled, was, action);
    assert.equal((await userAction(p, eve, action, { me_password: PASSWORD, me_code: p.code() })).status, 303, action);
    assert.equal(p.app.store.user(eve).disabled, disabled, action);
  }
});

test("review 3: a flood of rule toggles by an editor keeps the important history and the admin's known address", async (t) => {
  const p = await panel(t);
  await p.login();
  const csrf = await p.csrf();
  await p.request("/panel/settings/users", { method: "POST", form: { csrf, username: "ana", role: "editor", password: ANA, confirm: ANA, me_password: PASSWORD, me_code: p.code() } });
  p.app.store.updateUser(p.app.store.userByName("ana").id, { must_change: 0 }, p.app.clock.t);
  await p.post("/panel/settings/behaviour", { dryRun: "", hourlyBudget: "321", retentionDays: "30" });
  const ana = p.as("ana");
  await ana.login(ANA, {}, { twoStep: false });
  await ana.post("/panel/automations", { name: "r", account_id: "", keywords: "DEMO", media_id: "", dm_text: "hola", cooldown_days: "0", enabled: "1" });
  const rule = p.app.store.rules()[0].id;
  const token = await ana.csrf();
  for (let i = 0; i < 2500; i += 50) await Promise.all(Array.from({ length: 50 }, () => ana.request(`/panel/automations/${rule}/toggle`, { method: "POST", form: { csrf: token } })));
  p.app.panel.cleanUp();
  const kinds = p.app.store.events(5000).map((e) => e.kind);
  assert.ok(kinds.includes("users.created"));
  assert.ok(kinds.includes("settings.changed"));
  assert.ok(kinds.filter((k) => k.startsWith("rules.")).length <= 1000);
  assert.equal(p.app.store.knownAddress(adminId(p), "127.0.0.1", 0), true);
});

test("review 3: from a known address the name's failures still count, so the answer does not tell names apart", async (t) => {
  const p = await panel(t);
  await p.login(); // admin is known at 127.0.0.1
  const key = p.app.panel.auth.userKey("admin");
  const before = failures(p, key);
  p.dropCookie();
  await p.password("wrong-password-1");
  assert.equal(failures(p, key), before + 1);
});

test("review 4: an old session of the first-password stage cannot replace the password the user chose", async (t) => {
  const p = await panel(t);
  p.addUser("ana", "editor", ANA, { mustChange: true });
  const first = p.as("ana");
  const second = p.as("ana");
  await first.password(ANA, {}, "ana");
  await second.password(ANA, {}, "ana");
  const pageA = (await first.request("/panel/password")).text;
  const pageB = (await second.request("/panel/password")).text;
  assert.equal((await first.request("/panel/password", { method: "POST", form: { csrf: first.field(pageA, "csrf"), new: "anas-real-password" } })).location, "/panel");
  // The other one is out, and its form does nothing.
  const replay = await second.request("/panel/password", { method: "POST", form: { csrf: second.field(pageB, "csrf"), new: "someone-elses-pick" } });
  assert.equal(replay.location, "/panel/login");
  first.dropCookie();
  assert.equal((await first.password("anas-real-password", {}, "ana")).location, "/panel");
});

test("review 4: a first password nobody used stops working after seven days", async (t) => {
  const p = await panel(t);
  await p.login();
  const csrf = await p.csrf();
  await p.request("/panel/settings/users", { method: "POST", form: { csrf, username: "ana", role: "editor", password: ANA, confirm: ANA, me_password: PASSWORD, me_code: p.code() } });
  const id = p.app.store.userByName("ana").id;
  assert.ok((await p.request(`/panel/settings/users/${id}`)).text.includes("Aún no ha cambiado la contraseña inicial"));
  p.app.clock.t += 7 * 24 * 60 * 60 * 1000 + 1;
  assert.equal((await p.as("ana").password(ANA, {}, "ana")).status, 401);
  p.dropCookie();
  await p.login();
  assert.ok((await p.request(`/panel/settings/users/${id}`)).text.includes("La contraseña inicial caducó"));
});

test("review 5: a request that waited on a password check is judged again with the role as it is now", async (t) => {
  const p = await panel(t);
  await p.login();
  p.addUser("ana", "editor", ANA);
  const ana = p.app.store.userByName("ana").id;
  const auth = p.app.panel.auth;
  const original = auth.checkPassword;
  // While the check runs, the acting admin is made an editor.
  auth.checkPassword = async (...args) => {
    const ok = await original(...args);
    p.app.store.updateUser(adminId(p), { role: "editor" }, p.app.clock.t);
    return ok;
  };
  const res = await userAction(p, ana, "delete", { me_password: PASSWORD, me_code: p.code() });
  assert.equal(res.status, 403);
  assert.ok(p.app.store.user(ana));
  // Mi cuenta too: disabled during the check, the new password is not set.
  p.app.store.updateUser(adminId(p), { role: "admin" }, p.app.clock.t);
  auth.checkPassword = async (...args) => {
    const ok = await original(...args);
    p.app.store.updateUser(adminId(p), { disabled: 1 }, p.app.clock.t);
    return ok;
  };
  const hash = p.app.store.user(adminId(p)).password;
  const res2 = await p.post("/panel/account/password", { current: PASSWORD, new: "a-new-password-123", confirm: "a-new-password-123" });
  assert.notEqual(res2.status, 303);
  assert.equal(p.app.store.user(adminId(p)).password, hash);
});

test("review 6: checking the password of a user that is gone is false, whatever is typed", async (t) => {
  const p = await panel(t);
  const id = p.addUser("ana", "editor", ANA);
  p.app.store.deleteUser(id);
  const req = { headers: {}, socket: { remoteAddress: "192.0.2.1" } };
  for (const guess of [ANA, "x".repeat(12), ""]) assert.equal(await p.app.panel.auth.checkPassword(req, { id }, guess), false);
});

test("review 7: a user action that does not exist is a 404, before any password is asked or counted", async (t) => {
  const p = await panel(t);
  await p.login();
  const id = adminId(p);
  const before = failures(p, "ip:127.0.0.1");
  for (const path of [`/panel/settings/users/${id}`, `/panel/settings/users/${id}/nothing`]) assert.equal((await p.post(path, { me_password: "x" })).status, 404, path);
  assert.equal((await p.request(`/panel/settings/users/${id}/nothing`)).status, 404);
  assert.equal(failures(p, "ip:127.0.0.1"), before);
});

test("review 8: IPv6 visitors count per /64", () => {
  assert.equal(addressKey("2001:db8:1:2::5"), "2001:db8:1:2::/64");
  assert.equal(addressKey("2001:db8:1:2:ffff:ffff:ffff:1"), "2001:db8:1:2::/64");
  assert.equal(addressKey("2001:0db8:0001:0002:0:0:0:9"), "2001:db8:1:2::/64");
  assert.equal(addressKey("::1"), "0:0:0:0::/64");
  assert.equal(addressKey("fe80::1%eth0"), "fe80:0:0:0::/64");
  assert.equal(addressKey("192.0.2.7"), "192.0.2.7");
  assert.equal(addressKey("::ffff:192.0.2.7"), "192.0.2.7");
});

test("review 8: the old owner's settings go whenever users exist, even when an older version wrote them again", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "replybits.sqlite");
  const a = makeApp({ dbPath, env: { panelPassword: PASSWORD } });
  a.store.setSetting("panel_pw", hashPasswordSync("from-an-older-version"));
  a.store.setSetting("totp_last_step", "9");
  a.store.close();
  const b = makeApp({ dbPath, env: { panelPassword: PASSWORD } });
  assert.deepEqual([b.store.getSetting("panel_pw"), b.store.getSetting("totp_last_step")], [null, null]);
  assert.equal(b.store.userCount(), 1);
  b.store.close();
});

test("review 8: a typo in the new password does not spend the administrator's code", async (t) => {
  const p = await panel(t);
  await p.login();
  const ana = p.addUser("ana", "editor", ANA);
  const step = () => p.app.store.user(adminId(p)).totp_last_step;
  const before = step();
  const res = await userAction(p, ana, "password", { new: "a-new-password-1", confirm: "a-new-password-2", me_password: PASSWORD, me_code: p.code() });
  assert.equal(res.status, 422);
  assert.equal(step(), before);
});

test("review 8: Ajustes says so when a proxy sends X-Forwarded-For and TRUST_PROXY is off", async (t) => {
  const p = await panel(t);
  await p.login();
  assert.equal((await p.request("/panel/settings")).text.includes("TRUST_PROXY no está activado"), false);
  await p.request("/panel", { headers: { "X-Forwarded-For": "203.0.113.9" } });
  assert.ok((await p.request("/panel/settings")).text.includes("TRUST_PROXY no está activado"));
});

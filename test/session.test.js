import { test } from "node:test";
import assert from "node:assert/strict";
import { panel, PASSWORD } from "./panel-helper.js";
import { ABSOLUTE_MS, REMEMBER_MS } from "../src/panel/auth.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const signedIn = async (p) => (await p.request("/panel")).status === 200;

// Signs in with "Recordar este navegador" ticked, password and then the code (the second step is on).
async function rememberedLogin(p) {
  p.dropCookie();
  const form = p.field((await p.request("/panel/login")).text, "form");
  const first = await p.request("/panel/login", { method: "POST", form: { form, username: "admin", password: PASSWORD, remember: "1" } });
  assert.equal(first.location, "/panel/login/code", "the second step is still asked");
  assert.doesNotMatch(first.headers.get("set-cookie"), /Max-Age=\d{4,}/, "the step before the code is never remembered");
  const page = (await p.request("/panel/login/code")).text;
  const done = await p.request("/panel/login/code", { method: "POST", form: { csrf: p.field(page, "csrf"), code: p.code() } });
  assert.equal(done.location, "/panel");
  return done;
}

test("session: the idle time comes from Ajustes, 5 minutes to 12 hours, and applies at once", async (t) => {
  const p = await panel(t);
  await p.login();
  const page = (await p.request("/panel/settings")).text;
  assert.match(page, /<section id="session"/);
  assert.match(page, /id="sessionIdleMinutes" name="sessionIdleMinutes" value="30"/);
  for (const bad of ["4", "721", "x"]) assert.equal((await p.post("/panel/settings/behaviour", { sessionIdleMinutes: bad })).status, 422, bad);
  assert.equal((await p.post("/panel/settings/behaviour", { sessionIdleMinutes: "480" })).location, "/panel/settings?m=settings.saved#session");
  p.app.clock.t += 7 * HOUR;
  assert.ok(await signedIn(p), "7 hours without use, with 8 allowed");
  p.app.clock.t += 8 * HOUR + MIN;
  assert.equal(await signedIn(p), false);
  // The default again: 30 minutes.
  await p.login();
  await p.post("/panel/settings/behaviour", { sessionIdleMinutes: "30" });
  p.app.clock.t += 31 * MIN;
  assert.equal(await signedIn(p), false);
});

test("session: an open tab in use keeps the session (and its live stream) alive; the background checks never do", async (t) => {
  const p = await panel(t);
  await p.login();
  const session = p.app.store.sessions(p.app.store.userByName("admin").id)[0];
  for (let i = 0; i < 4; i++) {
    p.app.clock.t += 20 * MIN;
    assert.equal((await p.request("/panel/inbox/state")).status, 200);
    assert.equal((await p.post("/panel/session/alive")).status, 204);
  }
  assert.equal(p.app.live && p.app.panel.auth.alive(session.id_hash), true, "80 minutes later, the stream may go on");
  // Nobody at the tab: only the background checks.
  for (let i = 0; i < 2; i++) {
    p.app.clock.t += 20 * MIN;
    await p.request("/panel/inbox/state");
  }
  assert.equal(p.app.panel.auth.alive(session.id_hash), false);
  assert.equal(await signedIn(p), false);
  // Without its token the signal is refused like any other form.
  await p.login();
  const refused = await p.request("/panel/session/alive", { method: "POST", form: { csrf: "nope" } });
  assert.equal(refused.status, 403);
});

test("session: a remembered browser keeps its session 30 days, still asks the code, and can be signed out from Mi cuenta", async (t) => {
  const p = await panel(t);
  await p.login(); // turns the second step on
  await p.post("/panel/settings/behaviour", { sessionIdleMinutes: "720" });
  const done = await rememberedLogin(p);
  assert.match(done.headers.get("set-cookie"), new RegExp(`Max-Age=${REMEMBER_MS / 1000}`));
  const account = (await p.request("/panel/account")).text;
  assert.match(account, /Recordado hasta el/);
  // Used twice a day, it outlives the 12 hours of an ordinary session.
  for (let i = 0; i < 6; i++) {
    p.app.clock.t += 11 * HOUR;
    assert.ok(await signedIn(p), `after ${(i + 1) * 11} hours`);
  }
  assert.ok(p.app.clock.t > ABSOLUTE_MS);
  // Another browser without the box ends at 12 hours.
  const other = p.as("admin");
  other.state.secret = p.state.secret;
  await other.login();
  for (let i = 0; i < 2; i++) {
    p.app.clock.t += 7 * HOUR;
    await other.request("/panel");
  }
  assert.equal(await signedIn(other), false);
  // Mi cuenta closes the remembered one like any other.
  const key = p.app.panel.auth.sessions(p.app.store.userByName("admin").id)[0].key;
  assert.equal((await p.post(`/panel/account/sessions/${key}/delete`)).status, 303);
  assert.equal(await signedIn(p), false);
});

test("session: a remembered session still ends at 30 days and at the idle time", async (t) => {
  const p = await panel(t);
  await p.login();
  await rememberedLogin(p);
  p.app.clock.t += 31 * MIN;
  assert.equal(await signedIn(p), false, "the idle time holds");
  await rememberedLogin(p);
  await p.post("/panel/settings/behaviour", { sessionIdleMinutes: "720" });
  for (let i = 0; i < 61; i++) {
    p.app.clock.t += 12 * HOUR - MIN;
    if (!(await signedIn(p))) break;
  }
  assert.equal(await signedIn(p), false);
  assert.ok(p.app.clock.t <= Date.UTC(2026, 10, 29, 12) + REMEMBER_MS + 2 * DAY);
});

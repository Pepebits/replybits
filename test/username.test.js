import { test } from "node:test";
import assert from "node:assert/strict";
import { fillUsername, filledLength, fitUsername } from "../src/username.js";
import { parseRules } from "../src/rules.js";
import { normalizeGraph } from "../src/flows.js";
import { commentPayload, makeApp, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";

test("username: filled with @name, or taken out cleanly without one", () => {
  const cases = [
    ["Hola {username}, aquí tienes la guía", "ana", "Hola @ana, aquí tienes la guía", "Hola, aquí tienes la guía"],
    ["Hola @{username}, aquí tienes", "ana", "Hola @ana, aquí tienes", "Hola, aquí tienes"],
    ["¡Gracias, {username}!", "ana.lopez", "¡Gracias, @ana.lopez!", "¡Gracias!"],
    ["Gracias, {username}.", "ana", "Gracias, @ana.", "Gracias."],
    ["{username} mira tus mensajes", "ana", "@ana mira tus mensajes", "mira tus mensajes"],
    ["Te escribo {username} por privado", "ana", "Te escribo @ana por privado", "Te escribo por privado"],
    ["Hola {username}\nSegunda línea", "ana", "Hola @ana\nSegunda línea", "Hola\nSegunda línea"],
    ["Hola {username}", "ana", "Hola @ana", "Hola"],
    ["{username}", "ana", "@ana", ""],
    ["Sin marcador  y con  espacios", "ana", "Sin marcador  y con  espacios", "Sin marcador  y con  espacios"],
  ];
  for (const [text, name, filled, empty] of cases) {
    assert.equal(fillUsername(text, name), filled, text);
    assert.equal(fillUsername(text, null), empty, text);
    assert.ok(!/ {2}|@(?![\w.])/.test(fillUsername(text, null).replace("Sin marcador  y con  espacios", "")), `no double space or lone @: ${text}`);
  }
  // A name that is not an Instagram username is never put in: it is taken as missing.
  assert.equal(fillUsername("Hola {username}!", "<script>"), "Hola!");
  assert.equal(fillUsername("Hola {username}!", "@ana"), "Hola @ana!");
  assert.equal(fillUsername("Hola {username}!", "a".repeat(31)), "Hola!");
});

test("username: the limits count the longest name, and a send that would pass them goes without it", () => {
  assert.equal(filledLength("Hola {username}"), "Hola ".length + 31);
  assert.equal(filledLength("Hola @{username}"), "Hola ".length + 31);
  const near = `${"x".repeat(975)} {username}`;
  assert.equal(filledLength(near), 1007);
  assert.throws(() => parseRules({ rules: [{ name: "a", keywords: ["x"], dm_text: near }] }), /over 1000/);
  assert.equal(parseRules({ rules: [{ name: "a", keywords: ["x"], dm_text: `${"x".repeat(960)} {username}` }] }).length, 1);
  // Steps: 640 characters with buttons, the name counted.
  const step = (text, buttons = []) => normalizeGraph({ steps: [{ id: "s1", type: "start", next: "s2" }, { id: "s2", type: "message", variants: [{ text }], buttons }] });
  assert.ok(step(`${"x".repeat(620)} {username}`, [{ id: "b1", title: "Ver", kind: "link", url: "https://example.test" }]).errors.some((e) => e.code === "text_long_buttons"));
  assert.deepEqual(step(`${"x".repeat(600)} {username}`, [{ id: "b1", title: "Ver", kind: "link", url: "https://example.test" }]).errors, []);
  // At send time, a text whose bytes would pass Instagram's limit once filled goes without the name.
  const emoji = `${"é".repeat(486)} {username}`; // 972 bytes and a space, over 1000 with a 30-letter name
  assert.equal(fitUsername(emoji, "a".repeat(30)), `${"é".repeat(486)}`);
  assert.equal(fitUsername(emoji, "ana"), `${"é".repeat(486)} @ana`);
  assert.equal(fitUsername("Hola {username}", "ana", { chars: 8 }), "Hola");
});

test("username: a comment's private reply and public reply carry the commenter's name; without one they read cleanly", async () => {
  const rules = { rules: [{ name: "demo", keywords: ["DEMO"], dm_text: "Hola {username}, tu demo: https://example.test/d", public_reply: "¡Hecho, {username}! Mira tus mensajes" }] };
  const fetch = stubFetch();
  const app = makeApp({ fetch, rules });
  app.processor.ingest(commentPayload({ id: "c1", username: "ana.lopez" }));
  app.processor.ingest(commentPayload({ id: "c2", userId: "u2", username: null }));
  await app.processor.tick();
  const texts = fetch.messages().map((m) => m.body.message.text);
  assert.deepEqual(texts, ["Hola @ana.lopez, tu demo: https://example.test/d", "Hola, tu demo: https://example.test/d"]);
  const replies = fetch.calls.filter((c) => c.url.includes("/replies")).map((c) => new URL(c.url).searchParams.get("message"));
  assert.deepEqual(replies, ["¡Hecho, @ana.lopez! Mira tus mensajes", "¡Hecho! Mira tus mensajes"]);
});

test("username: a direct message uses the contact's name, and dry run shows the message filled", async () => {
  const rules = { rules: [{ name: "precio", trigger: "dm", keywords: ["precio"], dm_text: "{username} te paso los precios" }] };
  for (const dryRun of [false, true]) {
    const fetch = stubFetch();
    const app = makeApp({ fetch, rules, env: { dryRun } });
    const at = app.clock.t;
    app.inbox.ingest({ object: "instagram", entry: [{ id: "17841400000000000", time: 1, messaging: [{ sender: { id: "6000000000000001" }, recipient: { id: "17841400000000000" }, timestamp: at, message: { mid: "m1", text: "precio" } }] }] });
    const c = app.store.contactByUser("17841400000000000", "6000000000000001");
    app.store.setContactUsername(c.id, "luis_g", at);
    await new Promise((r) => setImmediate(r));
    await app.processor.tick();
    if (dryRun) assert.ok(app.logs().some((l) => l.decision === "dry_run" && l.would_send === "@luis_g te paso los precios"));
    else assert.equal(fetch.messages()[0].body.message.text, "@luis_g te paso los precios");
  }
});

test("username: the hints say it once, the form counts it, the simulator shows it filled", async (t) => {
  const p = await panel(t);
  await p.login();
  const form = (await p.request("/panel/automations/new?form=full")).text;
  assert.match(form, /\{username\} pone el usuario de la persona\./);
  const long = await p.post("/panel/automations", { name: "larga", trigger: "comment", keywords: "x", dm_text: `${"x".repeat(975)} {username}`, enabled: "1" });
  assert.equal(long.status, 422);
  assert.match(long.text, /\{username\} cuenta como 31\./);
  await p.post("/panel/automations", { name: "demo", trigger: "comment", keywords: "demo", dm_text: "Hola {username}, aquí tienes", public_reply: "Gracias {username}", enabled: "1" });
  const sim = await p.post("/panel/simulator", { trigger: "comment", text: "demo", account: "", username: "@<b>x</b>" });
  // A typed name that is not a username: the example, never the markup.
  assert.match(sim.text, /Hola @ana\.lopez, aquí tienes/);
  assert.ok(!sim.text.includes("<b>x</b>"));
  const named = await p.post("/panel/simulator", { trigger: "comment", text: "demo", account: "", username: "marta.r" });
  assert.match(named.text, /Hola @marta\.r, aquí tienes/);
  assert.match(named.text, /Gracias @marta\.r/);
});

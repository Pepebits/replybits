import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { panel } from "./panel-helper.js";
import { parseRules } from "../src/rules.js";
import { CARD_HEAD, CARD_W, ROW_H, ROW_TEXT, outputs } from "../src/flows.js";

const JSON_ACCEPT = { Accept: "application/json" };
const editor = readFileSync(new URL("../src/panel/assets/flow-editor.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/panel/assets/panel.css", import.meta.url), "utf8");
// The canvas's model, alone: the ways out, joining, and the history of changes.
const model = runInNewContext(`${editor.match(/\/\/ <flow-model>([\s\S]*?)\/\/ <\/flow-model>/)[1]}\n({ outputsOf, link, canLink, history });`, {});

const GRAPH = {
  steps: [
    { id: "s1", type: "start", x: 40, y: 40, next: "s2" },
    { id: "s2", type: "message", x: 40, y: 200, variants: [{ text: "Hola", weight: 1 }], buttons: [{ id: "b1", title: "Sí", kind: "continue", next: "s3" }], next: "s4" },
    { id: "s3", type: "message", x: 340, y: 200, variants: [{ text: "Aquí está", weight: 1 }], buttons: [], next: null },
    { id: "s4", type: "wait", x: 40, y: 420, minutes: 60, next: "s5" },
    { id: "s5", type: "condition", x: 40, y: 560, test: "replied", button: null, tag: "", yes: "s3", no: null },
  ],
};
const clone = (g) => JSON.parse(JSON.stringify(g));

async function signedIn(t) {
  const p = await panel(t);
  await p.login();
  return p;
}
const start = (p, form, headers = {}) => p.request("/panel/automations", { method: "POST", form, headers });

test("new automation: a short first step, the whole form one link away", async (t) => {
  const p = await signedIn(t);
  const page = (await p.request("/panel/automations/new")).text;
  assert.match(page, /<input type="hidden" name="quick" value="1"><input type="hidden" name="then" value="form" data-then>/);
  assert.match(page, /<li aria-current="step">/);
  for (const name of ["name", "trigger", "keywords", "account_id", "any_reply"]) assert.match(page, new RegExp(`name="${name}"`), name);
  // Nothing else on this page: posts, texts, waiting days, click counting, over-limit replies come later.
  for (const name of ["media_mode", "dm_text", "public_reply", "cooldown_days", "track_clicks", "over_limit", "enabled"]) assert.doesNotMatch(page, new RegExp(`name="${name}"`), name);
  assert.match(page, /href="\/panel\/automations\/new\?form=full">Editar con el formulario</);
  const full = (await p.request("/panel/automations/new?form=full")).text;
  for (const name of ["media_mode", "dm_text", "cooldown_days", "enabled"]) assert.match(full, new RegExp(`name="${name}"`), name);
  // The whole form in groups that open and close: the basics and the message open.
  assert.match(full, /<details class="form-section" open>\n<summary>Lo básico<\/summary>/);
  assert.match(full, /<details class="form-section" data-for="comment">\n<summary>Publicaciones<\/summary>/);
  assert.match(full, /<details class="form-section" open>\n<summary>Mensaje privado<\/summary>/);
  // The script sets "then" to the canvas; nothing else reads it.
  assert.match(readFileSync(new URL("../src/panel/assets/panel.js", import.meta.url), "utf8"), /querySelectorAll\("input\[data-then\]"\)\) then\.value = "canvas"/);
});

test("new automation: Crear stores it off and opens the canvas with its message selected", async (t) => {
  const p = await signedIn(t);
  const csrf = await p.csrf();
  const made = await start(p, { csrf, quick: "1", then: "canvas", name: "catalogo", trigger: "comment", keywords: "CATALOGO\nPRECIO", account_id: "" });
  const rule = p.app.store.ruleByName("catalogo");
  assert.equal(made.location, `/panel/automations/${rule.id}/flow/edit?m=rules.created_steps&step=s2`);
  assert.equal(rule.enabled, false);
  assert.deepEqual(rule.keywords, ["CATALOGO", "PRECIO"]);
  assert.equal(rule.media_mode, "all");
  const flow = p.app.store.flow(rule.id);
  assert.deepEqual(flow.graph.steps.map((s) => [s.id, s.type, s.next ?? null]), [["s1", "start", "s2"], ["s2", "message", null]]);
  assert.deepEqual(flow.graph.steps[1].variants, []);
  const canvas = (await p.request(made.location)).text;
  assert.match(canvas, /data-select="s2"/);
  assert.match(canvas, /Automatización creada y apagada/);
  assert.match(canvas, /Está apagada hasta que publiques sus pasos/);
  // The start card's panel: the settings in words, the ways to change them and to test.
  assert.match(canvas, /<template data-flow-start><dl class="flow-facts">[^]*<dt>Palabras clave<\/dt><dd>CATALOGO, PRECIO<\/dd>[^]*href="\/panel\/automations\/\d+#settings"/);
  // The list opens it on the canvas; the archive opens its settings.
  assert.match((await p.request("/panel/automations")).text, new RegExp(`<a href="/panel/automations/${rule.id}/flow/edit">catalogo</a>`));
  assert.match((await p.request("/panel/automations")).text, /sin mensaje todavía/);
});

test("new automation: without the page's script it opens the steps form, which works on its own", async (t) => {
  const p = await signedIn(t);
  const made = await start(p, { csrf: await p.csrf(), quick: "1", then: "form", name: "mencion", trigger: "story_mention", keywords: "" });
  const id = p.app.store.ruleByName("mencion").id;
  assert.equal(made.location, `/panel/automations/${id}/flow/form?m=rules.created_steps#step-s2`);
  const form = (await p.request(`/panel/automations/${id}/flow/form`)).text;
  assert.match(form, /Está apagada hasta que publiques sus pasos/);
  assert.match(form, /name="s2.text"/);
  // A typed message, published from the form: on at once.
  const rev = String(p.app.store.flow(id).rev);
  const out = await p.post(`/panel/automations/${id}/flow/form`, { rev, step: ["s1", "s2"], "s1.type": "start", "s1.x": "40", "s1.y": "40", "s1.next": "s2", "s2.type": "message", "s2.x": "40", "s2.y": "200", "s2.text": "¡Gracias por la mención!", "s2.weight": "1", "s2.next": "", do: "publish" });
  assert.equal(out.location, `/panel/automations/${id}/flow?m=flows.published_on`);
  assert.equal(p.app.store.rule(id).enabled, true);
  assert.match((await p.request(out.location)).text, /La automatización ya está activa\./);
});

test("new automation: what is missing comes back on the same short page", async (t) => {
  const p = await signedIn(t);
  const csrf = await p.csrf();
  let r = await start(p, { csrf, quick: "1", then: "canvas", name: "", trigger: "comment", keywords: "" });
  assert.equal(r.status, 422);
  assert.match(r.text, /Pon un nombre\./);
  assert.match(r.text, /Pon al menos una palabra clave/);
  assert.match(r.text, /name="quick" value="1"/);
  r = await start(p, { csrf, quick: "1", name: "x", trigger: "nope", keywords: "A" });
  assert.equal(r.status, 422);
  assert.match(r.text, /Elige qué la activa\./);
  r = await start(p, { csrf, quick: "1", name: "x", trigger: "dm", keywords: "A", account_id: "999" });
  assert.equal(r.status, 422);
  assert.match(r.text, /Esa cuenta no está conectada\./);
  r = await start(p, { csrf, quick: "1", name: "respuestas", trigger: "story_reply", keywords: "", any_reply: "1" });
  assert.equal(r.status, 303);
  r = await start(p, { csrf, quick: "1", name: "respuestas", trigger: "dm", keywords: "A" });
  assert.equal(r.status, 422);
  assert.match(r.text, /Ya hay una automatización con ese nombre\./);
  assert.equal(p.app.store.rules().length, 1);
  // Without the session's token, or from another site: nothing.
  assert.equal((await start(p, { quick: "1", name: "y", trigger: "dm", keywords: "A" })).status, 403);
  assert.equal((await start(p, { csrf, quick: "1", name: "y", trigger: "dm", keywords: "A" }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal(p.app.store.rules().length, 1);
});

test("new automation: editors create too; it stays off until its steps are published with a message", async (t) => {
  const p = await signedIn(t);
  p.addUser("editora", "editor", "ed-password-123");
  const ed = p.as("editora");
  await ed.login("ed-password-123", {}, { twoStep: false });
  assert.equal((await ed.request("/panel/automations/new")).status, 200);
  const made = await start(ed, { csrf: await ed.csrf(), quick: "1", then: "canvas", name: "bienvenida", trigger: "dm", keywords: "HOLA" });
  assert.equal(made.status, 303);
  const rule = p.app.store.ruleByName("bienvenida");
  // Not switched on before: neither the list's switch nor the settings form.
  assert.equal((await ed.post(`/panel/automations/${rule.id}/toggle`)).location, "/panel/automations?e=rules.unwritten");
  assert.equal(p.app.store.rule(rule.id).enabled, false);
  const settings = await ed.post(`/panel/automations/${rule.id}`, { name: "bienvenida", trigger: "dm", keywords: "HOLA", enabled: "1" });
  assert.equal(settings.status, 422);
  assert.match(settings.text, /Publica sus pasos con un mensaje antes de activarla\./);
  // The settings form saves without a message: it is written in the steps.
  assert.equal((await ed.post(`/panel/automations/${rule.id}`, { name: "bienvenida", trigger: "dm", keywords: "HOLA", cooldown_days: "2" })).location, "/panel/automations?m=rules.saved");
  assert.equal(p.app.store.rule(rule.id).cooldown_days, 2);
  // Publishing from the canvas with no text is refused; with one it goes live and on.
  const g = clone(p.app.store.flow(rule.id).graph);
  const pub = (graph) => ed.request(`/panel/automations/${rule.id}/flow/publish`, { method: "POST", form: { csrf: ed.state.csrf, graph: JSON.stringify(graph), rev: String(p.app.store.flow(rule.id).rev) }, headers: JSON_ACCEPT });
  ed.state.csrf = await ed.csrf();
  assert.equal((await pub(g)).status, 422);
  g.steps[1].variants = [{ text: "¡Hola!", weight: 1 }];
  const ok = await pub(g);
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.text).url, `/panel/automations/${rule.id}/flow?m=flows.published_on`);
  assert.equal(p.app.store.rule(rule.id).enabled, true);
  // Switched off by hand, a later publish leaves it off.
  await ed.post(`/panel/automations/${rule.id}/toggle`);
  assert.equal(p.app.store.rule(rule.id).enabled, false);
  g.steps[1].variants = [{ text: "¡Hola otra vez!", weight: 1 }];
  assert.equal(JSON.parse((await pub(g)).text).url, `/panel/automations/${rule.id}/flow?m=flows.published`);
  assert.equal(p.app.store.rule(rule.id).enabled, false);
});

test("canvas model: joining, cutting, moving and undoing give graphs the server stores as they are", async (t) => {
  const p = await signedIn(t);
  const id = p.app.store.insertRule(parseRules({ rules: [{ name: "pasos", trigger: "dm", keywords: ["A"], dm_text: "Hola" }] }, { keepDisabled: true })[0], p.app.clock.t);
  const csrf = await p.csrf();
  const draft = (graph) => p.request(`/panel/automations/${id}/flow/draft`, { method: "POST", form: { csrf, graph: JSON.stringify(graph), rev: String(p.app.store.flow(id).rev) }, headers: JSON_ACCEPT });
  const stored = async (g) => {
    const res = await draft(g);
    assert.equal(res.status, 200, res.text);
    return p.app.store.flow(id).draft;
  };
  const g = clone(GRAPH);
  const h = model.history();
  const original = await stored(g);
  // Cut "Después" of the wait (s4 -> s5).
  h.push(g.steps, "cut");
  assert.equal(model.link(g.steps, "s4", "next", null), true);
  assert.equal((await stored(g)).steps.find((s) => s.id === "s4").next, null);
  // Move the button's link from s3 to s5.
  h.push(g.steps, "move");
  assert.equal(model.link(g.steps, "s2", "b1", "s5"), true);
  const moved = await stored(g);
  assert.equal(moved.steps.find((s) => s.id === "s2").buttons[0].next, "s5");
  // Undo both: the stored graph is the first one again. Redo one: the cut is back.
  let e = h.undo(g.steps);
  g.steps = e.steps;
  e = h.undo(g.steps);
  g.steps = e.steps;
  assert.equal(h.canUndo(), false);
  assert.deepEqual(await stored(g), original);
  g.steps = h.redo(g.steps).steps;
  assert.equal((await stored(g)).steps.find((s) => s.id === "s4").next, null);
  assert.equal(h.canRedo(), true);
  // Never to the start, to itself, or round in a loop: refused here, and refused by the server when sent anyway.
  assert.equal(model.link(g.steps, "s3", "next", "s1"), false);
  assert.equal(model.link(g.steps, "s3", "next", "s3"), false);
  assert.equal(model.link(g.steps, "s4", "next", "s2"), false);
  assert.equal(model.link(g.steps, "s9", "next", "s3"), false);
  assert.equal(model.link(g.steps, "s3", "nope", "s4"), false);
  for (const [sid, key, to] of [["s3", "next", "s1"], ["s3", "next", "s3"], ["s4", "next", "s2"]]) {
    const forced = clone(g);
    const s = forced.steps.find((x) => x.id === sid);
    s[key] = to;
    const res = await draft(forced);
    assert.equal(res.status, 422, `${sid}.${key} -> ${to}`);
  }
});

test("canvas model: the same ways out, card size and rules as the server's", () => {
  for (const s of GRAPH.steps) assert.deepEqual(JSON.parse(JSON.stringify(model.outputsOf(s))), JSON.parse(JSON.stringify(outputs(s))), s.id);
  const constant = (name) => Number(editor.match(new RegExp(`const ${name} = (\\d+);`))[1]);
  assert.deepEqual([constant("CARD_W"), constant("CARD_HEAD"), constant("ROW_H"), constant("ROW_TEXT")], [CARD_W, CARD_HEAD, ROW_H, ROW_TEXT]);
  // A handle's 44 px target fits its row.
  assert.ok(ROW_H >= 44);
  assert.match(editor, /class: "flow-port-hit", cx: CARD_W, cy: y - 5, r: 22/);
  assert.match(editor, /class: "flow-link-del-hit", r: 22/);
  // The history drops what is ahead when something new is done, and keeps no copy twice.
  const h = model.history();
  h.push([{ id: "s1" }], "a");
  h.push([{ id: "s1" }], "a again");
  assert.equal(h.undo([{ id: "s2" }]).label, "a");
  assert.equal(h.canUndo(), false);
  h.push([{ id: "s3" }], "b");
  assert.equal(h.canRedo(), false);
});

test("canvas: links are keys after the cards, named in words, cut by Delete or their ×, and undo has its shortcuts", () => {
  assert.match(editor, /world\.append\(edges, cards, keys, ghost\)/);
  assert.match(editor, /class: "flow-link-key", d: [^\n]*tabindex: "0", role: "button", "aria-pressed"[^\n]*"aria-label": linkName\(L\)/);
  assert.match(editor, /"aria-keyshortcuts": "Control\+Z Meta\+Z"/);
  assert.match(editor, /"aria-keyshortcuts": "Control\+Shift\+Z Meta\+Shift\+Z Control\+Y"/);
  assert.match(editor, /e\.key === "Delete" \|\| e\.key === "Backspace"/);
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|DOMParser|eval\(|new Function/.test(editor), false);
  const es = readFileSync(new URL("../src/panel/strings/es.js", import.meta.url), "utf8");
  assert.match(es, /linkName: "Enlace de «\{from\}» \(\{out\}\) a «\{to\}»"/);
  // The selected line is thicker and teal, not only another colour; the × and the moving end have 44 px targets.
  assert.match(css, /\.flow-link-on \.flow-edge, \.flow-link-on:hover \.flow-edge \{ stroke: var\(--chart-sent\); stroke-width: 4; \}/);
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\) \{ \.flow-edge, \.flow-port, \.flow-link-del-face/);
});

test("menu: the open item is a square row from edge to edge, with a bar and bolder words", () => {
  assert.match(css, /\.side nav \{ margin-inline: -14px; \}/);
  assert.match(css, /\.side nav a \{[^}]*border-radius: 0;/);
  assert.match(css, /\.side nav a\[aria-current="page"\] \{ background: var\(--sidebar-current\); color: var\(--primary-bg\); font-weight: 700; box-shadow: inset 3px 0 0 var\(--primary-bg\); \}/);
  assert.match(css, /\.folded \.side nav \{ margin-inline: -16px; \}/);
  assert.match(css, /@media \(forced-colors: active\) \{[^]*\.side nav a\[aria-current="page"\] \{ border-left: 6px solid Highlight; \}/);
});

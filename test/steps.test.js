import { test } from "node:test";
import assert from "node:assert/strict";
import { panel } from "./panel-helper.js";
import { parseRules } from "../src/rules.js";
import { MAX_STEPS, normalizeGraph, checkPublish, wouldLoop } from "../src/flows.js";

const JSON_ACCEPT = { Accept: "application/json" };
const RULE = { name: "precio", trigger: "dm", keywords: ["PRECIO"], dm_text: "Hola" };

// The same graph, once as the canvas sends it and once as the form's fields.
const GRAPH = {
  steps: [
    { id: "s1", type: "start", x: 40, y: 40, next: "s2" },
    { id: "s2", type: "message", x: 40, y: 200, variants: [{ text: "¿Quieres el catálogo?", weight: 2 }, { text: "¿Te mando el catálogo?", weight: 1 }], buttons: [{ id: "b1", title: "Sí", kind: "continue", next: "s3" }, { id: "b2", title: "Web", kind: "link", url: "https://example.test/" }], next: "s4" },
    { id: "s3", type: "message", x: 340, y: 200, variants: [{ text: "Aquí está", weight: 1 }], buttons: [], next: "s7" },
    { id: "s4", type: "wait", x: 40, y: 420, minutes: 90, next: "s5" },
    { id: "s5", type: "condition", x: 40, y: 560, test: "tapped", button: "s2.b1", tag: "", yes: null, no: "s6" },
    { id: "s6", type: "split", x: 40, y: 720, paths: [{ weight: 50, next: "s7" }, { weight: 50, next: null }] },
    { id: "s7", type: "tag", x: 340, y: 720, action: "add", tag: "catálogo", next: null },
  ],
};
const FORM = {
  rev: null,
  step: ["s1", "s2", "s3", "s4", "s5", "s6", "s7"],
  "s1.type": "start", "s1.x": "40", "s1.y": "40", "s1.next": "s2",
  "s2.type": "message", "s2.x": "40", "s2.y": "200", "s2.text": ["¿Quieres el catálogo?", "¿Te mando el catálogo?", ""], "s2.weight": ["2", "1", "1"],
  "s2.b1.id": "b1", "s2.b1.title": "Sí", "s2.b1.kind": "continue", "s2.b1.url": "", "s2.b1.next": "s3",
  "s2.b2.id": "b2", "s2.b2.title": "Web", "s2.b2.kind": "link", "s2.b2.url": "https://example.test/", "s2.b2.next": "",
  "s2.b3.id": "b3", "s2.b3.title": "", "s2.b3.kind": "continue", "s2.b3.url": "", "s2.b3.next": "",
  "s2.next": "s4",
  "s3.type": "message", "s3.x": "340", "s3.y": "200", "s3.text": ["Aquí está", ""], "s3.weight": ["1", "1"], "s3.next": "s7",
  "s4.type": "wait", "s4.x": "40", "s4.y": "420", "s4.hours": "1", "s4.mins": "30", "s4.next": "s5",
  "s5.type": "condition", "s5.x": "40", "s5.y": "560", "s5.test": "tapped", "s5.button": "s2.b1", "s5.tag": "", "s5.yes": "", "s5.no": "s6",
  "s6.type": "split", "s6.x": "40", "s6.y": "720", "s6.p0.weight": "50", "s6.p0.next": "s7", "s6.p1.weight": "50", "s6.p1.next": "", "s6.p2.weight": "", "s6.p2.next": "", "s6.p3.weight": "", "s6.p3.next": "",
  "s7.type": "tag", "s7.x": "340", "s7.y": "720", "s7.action": "add", "s7.tag": "catálogo", "s7.next": "",
};

async function setUp(t, rule = RULE) {
  const p = await panel(t);
  await p.login();
  const id = p.app.store.insertRule(parseRules({ rules: [rule] }, { keepDisabled: true })[0], p.app.clock.t);
  const rev = () => p.app.store.flow(id).rev;
  const draft = (graph, r = rev(), headers = JSON_ACCEPT) => p.request(`/panel/automations/${id}/flow/draft`, { method: "POST", form: { csrf: p.state.csrf, graph: JSON.stringify(graph), rev: String(r) }, headers });
  p.state.csrf = await p.csrf();
  return { p, id, rev, draft };
}

test("steps: the canvas's JSON and the form's fields store the very same graph", async (t) => {
  const { p, id, rev, draft } = await setUp(t);
  const res = await draft(GRAPH);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.text), { ok: true, rev: rev() });
  const fromCanvas = JSON.stringify(p.app.store.flow(id).draft);
  // Shuffled, with strings for numbers: the canvas may send it in any order.
  await draft({ steps: [...GRAPH.steps].reverse().map((s) => ({ ...s, x: String(s.x), extra: "<ignored>" })) });
  assert.equal(JSON.stringify(p.app.store.flow(id).draft), fromCanvas);
  const other = p.app.store.insertRule(parseRules({ rules: [{ ...RULE, name: "otra" }] }, { keepDisabled: true })[0], p.app.clock.t);
  const saved = await p.post(`/panel/automations/${other}/flow/form`, { ...FORM, rev: String(p.app.store.flow(other).rev), do: "save" });
  assert.equal(saved.location, `/panel/automations/${other}/flow/form?m=flows.saved`);
  assert.equal(JSON.stringify(p.app.store.flow(other).draft), fromCanvas);
  // And the form shows it back as it came: every way out in its select.
  const page = (await p.request(`/panel/automations/${other}/flow/form`)).text;
  assert.match(page, /<select id="s5\.no" name="s5\.no"><option value="">Ningún paso \(termina aquí\)<\/option>.*<option value="s6" selected>Paso 6: Reparto<\/option>/);
  assert.match(page, /<label for="s2\.next">Luego ir a \(Después de enviar\)<\/label>/);
  assert.match(page, /name="s4\.hours"[^>]*value="1"/);
});

test("steps: a bad graph is refused whichever editor sent it", async (t) => {
  const { p, id, rev, draft } = await setUp(t);
  const base = structuredClone(GRAPH);
  const cases = {
    cycle: (g) => (g.steps[6].next = "s2"),
    bad_ref: (g) => (g.steps[3].next = "s99"),
    bad_wait: (g) => (g.steps[3].minutes = 24 * 60),
    bad_url: (g) => (g.steps[1].buttons[1].url = "javascript:alert(1)"),
    too_many_buttons: (g) => g.steps[1].buttons.push({ id: "b3", title: "a", kind: "continue" }, { id: "b4", title: "b", kind: "continue" }),
    text_long_buttons: (g) => (g.steps[1].variants[0].text = "x".repeat(641)),
    title_long: (g) => (g.steps[1].buttons[0].title = "x".repeat(21)),
    bad_paths: (g) => (g.steps[5].paths = [{ weight: 1, next: null }]),
    too_many_steps: (g) => {
      for (let i = 8; i <= MAX_STEPS + 1; i++) g.steps.push({ id: `s${i}`, type: "wait", minutes: 5, next: null });
    },
    too_big: (g) => (g.steps[1].variants = Array.from({ length: 200 }, () => ({ text: "x".repeat(400) }))),
  };
  for (const [code, change] of Object.entries(cases)) {
    const g = structuredClone(base);
    change(g);
    const res = await draft(g);
    assert.equal(res.status, 422, code);
    assert.ok(JSON.parse(res.text).errors.some((e) => e.code === code), `${code}: ${res.text}`);
  }
  assert.equal(p.app.store.flow(id).draft, null);
  // The form: a loop and a wait over 23 hours come back with the errors, next to their steps, and nothing is saved.
  const looped = await p.post(`/panel/automations/${id}/flow/form`, { ...FORM, "s7.next": "s2", rev: String(rev()), do: "save" });
  assert.equal(looped.status, 422);
  assert.match(looped.text, /Los pasos no pueden volver atrás/);
  const long = await p.post(`/panel/automations/${id}/flow/form`, { ...FORM, "s4.hours": "23", "s4.mins": "30", rev: String(rev()), do: "save" });
  assert.equal(long.status, 422);
  assert.match(long.text, /<a href="#step-s4">Paso 4: Espera: Una espera va de 1 minuto a 23 horas\.<\/a>/);
  assert.match(long.text, /id="s4-hours"[^>]*aria-invalid="true"/);
  assert.equal(p.app.store.flow(id).draft, null);
  // Not JSON at all.
  const junk = await p.request(`/panel/automations/${id}/flow/draft`, { method: "POST", form: { csrf: p.state.csrf, graph: "{nope", rev: String(rev()) }, headers: JSON_ACCEPT });
  assert.equal(junk.status, 422);
  // The editors leave out what would loop, too.
  assert.equal(wouldLoop(GRAPH.steps, "s7", "s2"), true);
  assert.equal(wouldLoop(GRAPH.steps, "s4", "s3"), false);
});

test("steps: publishing checks what a live graph needs, and says it next to each step; then the view shows the published version", async (t) => {
  const { p, id, rev, draft } = await setUp(t);
  const g = structuredClone(GRAPH);
  g.steps[2].variants = [];
  g.steps[6].tag = "";
  await draft(g);
  const refused = await p.request(`/panel/automations/${id}/flow/publish`, { method: "POST", form: { csrf: p.state.csrf, rev: String(rev()) }, headers: JSON_ACCEPT });
  assert.equal(refused.status, 422);
  assert.deepEqual(JSON.parse(refused.text).errors.map((e) => [e.step, e.code]), [["s3", "no_text"], ["s7", "no_tag"]]);
  assert.match(JSON.parse(refused.text).errors[0].message, /^Paso 3: Mensaje: Un mensaje necesita al menos un texto\.$/);
  // Without the script: the canvas page again, with the errors in words, the steps marked in the drawing and the list.
  const page = await p.post(`/panel/automations/${id}/flow/publish`, { rev: String(rev()) });
  assert.equal(page.status, 422);
  assert.match(page.text, /<ul class="flow-errors"><li>Paso 3: Mensaje: Un mensaje necesita al menos un texto\.<\/li>/);
  assert.match(page.text, /<g class="flow-card flow-message flow-card-bad">/);
  assert.equal(p.app.store.flow(id).version, 1);
  // The first step after the start is a message.
  assert.deepEqual(checkPublish(normalizeGraph({ steps: [{ id: "s1", type: "start", next: "s2" }, { id: "s2", type: "wait", minutes: 5, next: null }] }).graph).map((e) => e.code), ["first_message"]);
  // Fixed and sent with the graph, as the canvas does: published.
  const ok = await p.request(`/panel/automations/${id}/flow/publish`, { method: "POST", form: { csrf: p.state.csrf, rev: String(rev()), graph: JSON.stringify(GRAPH) }, headers: JSON_ACCEPT });
  assert.deepEqual(JSON.parse(ok.text), { ok: true, version: 2, url: `/panel/automations/${id}/flow?m=flows.published` });
  const f = p.app.store.flow(id);
  assert.deepEqual([f.version, f.draft], [2, null]);
  const viewPage = (await p.request(`/panel/automations/${id}/flow?m=flows.published`)).text;
  assert.match(viewPage, /role="status">Pasos publicados: versión 2\./);
  assert.match(viewPage, /Estás viendo la versión publicada: la versión 2\./);
  assert.match(viewPage, /<a class="btn btn-primary" href="\/panel\/automations\/\d+\/flow\/edit">/);
  assert.match(viewPage, /<svg class="flow-svg"[^>]*role="img" aria-labelledby="flow-view-title flow-view-desc"/);
  assert.match(viewPage, /<li>Botón «Sí»: Paso 3: Mensaje<\/li>/);
  assert.match(viewPage, /Enviados 0 · Pulsaron 0/);
  // The automation's message columns follow the first message.
  assert.equal(p.app.store.rule(id).dm_text, "¿Quieres el catálogo?");
  // History.
  assert.match((await p.request("/panel/settings/history")).text, /Pasos publicados: precio \(versión 2\)/);
  // Its form says the message is in the steps now, and saving the form does not touch them.
  const form = (await p.request(`/panel/automations/${id}`)).text;
  assert.match(form, /El mensaje está en los pasos/);
  assert.doesNotMatch(form, /name="dm_text"/);
  const saved = await p.post(`/panel/automations/${id}`, { name: "precio", trigger: "dm", keywords: "PRECIO", enabled: "1" });
  assert.equal(saved.location, "/panel/automations?m=rules.saved");
  assert.equal(p.app.store.flow(id).version, 2);
});

test("steps: a draft saved from another tab in between is a conflict, and nothing is written", async (t) => {
  const { p, id, rev, draft } = await setUp(t);
  const old = rev();
  assert.equal((await draft(GRAPH, old)).status, 200);
  const again = await draft({ steps: [GRAPH.steps[0], { ...GRAPH.steps[1], buttons: [], next: null }] }, old);
  assert.equal(again.status, 409);
  assert.equal(JSON.parse(again.text).conflict, true);
  assert.equal(p.app.store.flow(id).draft.steps.length, 7);
  // The form too.
  const form = await p.post(`/panel/automations/${id}/flow/form`, { ...FORM, rev: String(old), do: "save" });
  assert.equal(form.status, 409);
  assert.match(form.text, /Otra pestaña ha guardado este borrador/);
});

test("steps: adding and deleting a step with the form, deleting asks first, and discarding the draft asks too", async (t) => {
  const { p, id, rev } = await setUp(t);
  const add = await p.post(`/panel/automations/${id}/flow/form`, { step: ["s1", "s2"], "s1.type": "start", "s1.next": "s2", "s2.type": "message", "s2.text": "Hola", "s2.next": "", rev: String(rev()), do: "add", add_type: "wait" });
  assert.equal(add.location, `/panel/automations/${id}/flow/form?m=flows.saved#step-s3`);
  assert.deepEqual(p.app.store.flow(id).draft.steps.map((s) => s.type), ["start", "message", "wait"]);
  const page = (await p.request(`/panel/automations/${id}/flow/form`)).text;
  assert.match(page, /<dialog id="del-step-s3" class="ask"/);
  const asked = (await p.request(`/panel/automations/${id}/flow/steps/s3/delete`)).text;
  assert.match(asked, /¿Borrar el Paso 3: Espera\?/);
  // The start is never deleted.
  assert.equal((await p.request(`/panel/automations/${id}/flow/steps/s1/delete`)).status, 404);
  assert.equal((await p.post(`/panel/automations/${id}/flow/steps/s3/delete`)).location, `/panel/automations/${id}/flow/form?m=flows.deleted`);
  assert.deepEqual(p.app.store.flow(id).draft.steps.map((s) => s.id), ["s1", "s2"]);
  assert.match((await p.request(`/panel/automations/${id}/flow/discard`)).text, /¿Descartar el borrador\?/);
  assert.equal((await p.post(`/panel/automations/${id}/flow/discard`)).location, `/panel/automations/${id}/flow?m=flows.discarded`);
  assert.equal(p.app.store.flow(id).draft, null);
});

test("steps: the canvas page works without its script: the draft drawn and in text, the form one link away, its script only there", async (t) => {
  const { p, id, draft } = await setUp(t);
  await draft(GRAPH);
  const page = (await p.request(`/panel/automations/${id}/flow/edit`)).text;
  assert.match(page, /<script src="\/panel\/assets\/flow-editor\.js\?v=[0-9a-f]{10}" defer><\/script>/);
  assert.match(page, /data-flow-noscript>Sin scripts este es el borrador/);
  assert.match(page, /<svg class="flow-svg"/);
  assert.match(page, /<ol class="flow-list">/);
  assert.match(page, /data-graph="\{&quot;steps&quot;:/);
  assert.match(page, /<form method="post" action="\/panel\/automations\/\d+\/flow\/publish"/);
  // No other page loads its script.
  for (const path of ["/panel", `/panel/automations/${id}`, `/panel/automations/${id}/flow`, `/panel/automations/${id}/flow/form`]) assert.doesNotMatch((await p.request(path)).text, /flow-editor\.js/, path);
  const script = await p.request("/panel/assets/flow-editor.js");
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /^text\/javascript/);
  assert.doesNotMatch(script.text, /innerHTML|outerHTML|insertAdjacentHTML|DOMParser|eval\(|new Function|setAttribute\("style"/);
});

test("steps: hostile text is escaped in the drawing, the list, the form and the canvas's data", async (t) => {
  const { p, id, draft } = await setUp(t);
  const g = structuredClone(GRAPH);
  g.steps[1].variants[0].text = '</text><script>alert(1)</script><text>';
  g.steps[1].buttons[0].title = '"><img src=x>';
  g.steps[6].tag = "<b>x</b>";
  assert.equal((await draft(g)).status, 200);
  for (const path of [`/panel/automations/${id}/flow/edit`, `/panel/automations/${id}/flow/form`]) {
    const page = (await p.request(path)).text;
    assert.doesNotMatch(page, /<script>alert|<img src=x|<b>x<\/b>/, path);
    assert.match(page, /&lt;\/text&gt;&lt;script&gt;/, path);
  }
});

test("steps: editors edit and publish steps; nothing without the session's token", async (t) => {
  const { p, id } = await setUp(t);
  p.addUser("editora", "editor", "ed-password-123");
  const ed = p.as("editora");
  await ed.login("ed-password-123", {}, { twoStep: false });
  const token = await ed.csrf();
  const res = await ed.request(`/panel/automations/${id}/flow/draft`, { method: "POST", form: { csrf: token, graph: JSON.stringify(GRAPH), rev: String(p.app.store.flow(id).rev) }, headers: JSON_ACCEPT });
  assert.equal(res.status, 200);
  assert.equal((await ed.post(`/panel/automations/${id}/flow/publish`, { rev: String(p.app.store.flow(id).rev) })).location, `/panel/automations/${id}/flow?m=flows.published`);
  for (const path of ["draft", "publish", "form", "discard", "steps/s2/delete"]) {
    const r = await ed.request(`/panel/automations/${id}/flow/${path}`, { method: "POST", form: { graph: JSON.stringify(GRAPH), rev: "0" } });
    assert.equal(r.status, 403, path);
    const cross = await ed.request(`/panel/automations/${id}/flow/${path}`, { method: "POST", form: { csrf: token, rev: "0" }, headers: { "Sec-Fetch-Site": "cross-site" } });
    assert.equal(cross.status, 403, path);
  }
  assert.equal(p.app.store.flow(id).version, 2);
  // An automation that does not exist.
  assert.equal((await ed.request("/panel/automations/999/flow")).status, 404);
});

test("steps: the simulator shows the steps that follow the first message", async (t) => {
  const { p, id, draft } = await setUp(t);
  await draft(GRAPH);
  await p.post(`/panel/automations/${id}/flow/publish`, { rev: String(p.app.store.flow(id).rev) });
  const res = await p.post("/panel/simulator", { trigger: "dm", text: "PRECIO" });
  assert.match(res.text, /Y luego sigue con sus pasos:[\s\S]*<ol class="flow-list">[\s\S]*Paso 4: Espera/);
});

// With the page's script the form folds each step and hides the empty button slots, which then are not sent (their
// fields are disabled). Without it every slot is sent, empty. Both store the very same graph.
test("steps: the shorter form (script on) and the full form (script off) store the very same graph", async (t) => {
  const { p, id, rev } = await setUp(t);
  const full = await p.post(`/panel/automations/${id}/flow/form`, { ...FORM, rev: String(rev()), do: "save" });
  assert.equal(full.location, `/panel/automations/${id}/flow/form?m=flows.saved`);
  const withoutScript = JSON.stringify(p.app.store.flow(id).draft);
  const other = p.app.store.insertRule(parseRules({ rules: [{ ...RULE, name: "corta" }] }, { keepDisabled: true })[0], p.app.clock.t);
  const short = Object.fromEntries(Object.entries(FORM).filter(([k]) => !k.startsWith("s2.b3.")));
  await p.post(`/panel/automations/${other}/flow/form`, { ...short, rev: String(p.app.store.flow(other).rev), do: "save" });
  assert.equal(JSON.stringify(p.app.store.flow(other).draft), withoutScript);
  // A button added with "Add a button" is the next slot, sent whole.
  const added = { ...short, "s3.b1.id": "b1", "s3.b1.title": "Más", "s3.b1.kind": "link", "s3.b1.url": "https://example.test/mas", "s3.b1.next": "" };
  await p.post(`/panel/automations/${other}/flow/form`, { ...added, rev: String(p.app.store.flow(other).rev), do: "save" });
  assert.deepEqual(p.app.store.flow(other).draft.steps.find((s) => s.id === "s3").buttons, [{ id: "b1", title: "Más", kind: "link", url: "https://example.test/mas" }]);
  // The page carries what the script needs, and every slot is still there for a browser without it.
  const page = (await p.request(`/panel/automations/${id}/flow/form`)).text;
  assert.match(page, /<section class="card card-measure flow-step" id="step-s2" aria-labelledby="h-step-s2" data-summary="[^"]+">/);
  assert.match(page, /<fieldset class="variants" data-buttons data-add="Añadir un botón">/);
  assert.equal((page.match(/name="s3\.b\d\.title"/g) ?? []).length, 3);
  const script = (await (await fetch(`${p.base}/panel/assets/panel.js`)).text());
  assert.match(script, /f\.disabled = !on/);
  assert.match(script, /setAttribute\("hidden", "until-found"\)/);
});

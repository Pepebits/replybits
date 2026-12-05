import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { esc, previewBody, previewModel } from "../src/panel/views.js";
import { LANGS } from "../src/panel/strings/index.js";
import { panel } from "./panel-helper.js";

// The preview exists twice: written by the server from what is saved, and built by panel.js from the form as the owner
// types. Both come from the same model; this runs the script's own functions in a DOM of plain objects and compares.
const script = () => {
  const source = readFileSync(new URL("../src/panel/assets/panel.js", import.meta.url), "utf8");
  const part = source.match(/\/\/ <preview-builder>([\s\S]*?)\/\/ <\/preview-builder>/)[1];
  return runInNewContext(`${part}\n({ previewModel, buildPreview });`, {});
};
const node = (tag) => ({
  tag,
  cls: "",
  children: [],
  set className(v) {
    this.cls = v;
  },
  set textContent(v) {
    this.children = [{ text: String(v) }];
  },
  append(...n) {
    this.children.push(...n);
  },
});
const out = (n) => (n.text != null ? esc(n.text) : `<${n.tag} class="${esc(n.cls)}">${n.children.map(out).join("")}</${n.tag}>`);

const CASES = [
  { trigger: "comment", keyword: "DEMO", message: "Hola {username}, tu demo", reply: "¡Hecho, {username}!", button: "Ver la guía", account: "@tienda" },
  { trigger: "comment", keyword: "", message: "", reply: "", button: null, account: "" },
  { trigger: "live_comment", keyword: "precio", message: "Te paso <b>precios</b> & más", reply: "no se ve", button: null, account: "@tienda" },
  { trigger: "mention", keyword: "", message: "Gracias {username}", reply: "", button: "Abrir", account: "" },
  { trigger: "mention", keyword: "", message: "Gracias", reply: "¡Gracias, {username}!", button: null, account: "@tienda" },
  { trigger: "story_reply", keyword: "", anyReply: true, message: "Gracias", reply: "", account: "@a" },
  { trigger: "story_mention", keyword: "", message: "", reply: "", later: true, account: "@a" },
  { trigger: "dm", keyword: "hola", message: "@{username} bienvenida", reply: "", account: "@a" },
];

test("preview: the script builds the same model and markup the server writes, in both languages", () => {
  const { previewModel: model, buildPreview } = script();
  for (const lang of ["es", "en"]) {
    const w = LANGS[lang].rules.preview;
    for (const input of CASES) {
      const server = previewModel(input, w);
      const client = model(input, JSON.parse(JSON.stringify(w)));
      assert.deepEqual({ ...client }, server, `${lang} ${input.trigger}`);
      const built = buildPreview({ createElement: node }, client).map(out).join("");
      assert.equal(built, previewBody(server).toString().replace(/>\s+</g, "><"), `${lang} ${input.trigger}`);
    }
  }
  const m = previewModel(CASES[0], LANGS.es.rules.preview);
  assert.deepEqual([m.said, m.reply, m.message, m.button], ["DEMO", "¡Hecho, @ana.lopez!", "Hola @ana.lopez, tu demo", "Ver la guía"]);
  assert.equal(previewModel(CASES[2], LANGS.es.rules.preview).reply, null, "no public reply under a live comment");
  // A mention's public reply says it is for another account's post, and the private message for the account's own.
  const men = previewModel(CASES[4], LANGS.es.rules.preview);
  assert.deepEqual([men.replyWhere, men.reply, men.dmWhere], ["Si es en la publicación de otra cuenta, debajo del comentario", "¡Gracias, @ana.lopez!", "Si es en tu publicación, por privado"]);
});

test("preview: beside the settings form and the first step, from saved values, never a live region", async (t) => {
  const p = await panel(t);
  await p.login();
  await p.post("/panel/automations", { name: "demo", trigger: "comment", keywords: "DEMO", dm_text: "Hola {username}, aquí tienes", public_reply: "Te escribo, {username}", enabled: "1" });
  const id = p.app.store.ruleByName("demo").id;
  const page = (await p.request(`/panel/automations/${id}`)).text;
  const aside = page.match(/<aside class="card preview"[\s\S]*?<\/aside>/)[0];
  assert.match(aside, /<h2 id="h-preview">Así lo verá la persona<\/h2>/);
  assert.match(aside, /<p class="bubble preview-bubble">DEMO<\/p>/);
  assert.match(aside, /Te escribo, @ana\.lopez/);
  assert.match(aside, /Hola @ana\.lopez, aquí tienes/);
  assert.ok(!/aria-live|role="status"|role="log"/.test(aside), "not a live region");
  assert.match(page, /<div class="with-preview">\s*<form method="post" action="\/panel\/automations\/\d+" class="card card-measure form rule-form"/);
  assert.match(page, /<\/form>\s*<aside class="card preview"/, "the script finds the form just before it");
  const start = (await p.request("/panel/automations/new")).text;
  assert.match(start, /El mensaje lo escribes en el paso siguiente\./);
  // Markup in a saved text is text, in the page and in the data the script reads.
  await p.post(`/panel/automations/${id}`, { name: "demo", trigger: "comment", keywords: "<i>x</i>", dm_text: "<img src=x onerror=alert(1)>", enabled: "1" });
  const again = (await p.request(`/panel/automations/${id}`)).text;
  assert.ok(!again.includes("<img src=x"));
  assert.match(again, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

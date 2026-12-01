import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore } from "../src/store.js";
import { ACCOUNT, commentPayload } from "./helpers.js";
import { panel } from "./panel-helper.js";

const OTHER = "17841400000000099";
const RULE = { name: "demo", trigger: "comment", keywords: "DEMO\ninfo", media_mode: "all", dm_text: ["Hola", "Buenas"], dm_weight: ["3", "1"], public_reply: "Enviado", cooldown_days: "7", enabled: "1" };
const ED = "ed-password-123";

async function setUp(t) {
  const p = await panel(t);
  await p.login();
  p.app.accounts.save({ id: OTHER, username: "segunda", token: "EAAsecondTOKENabcdefghijklmnop0123456789" });
  assert.equal((await p.post("/panel/automations", RULE)).status, 303);
  const id = p.app.store.ruleByName("demo").id;
  return { p, id };
}
const editor = async (p) => {
  p.addUser("editora", "editor", ED);
  const ed = p.as("editora");
  await ed.login(ED, {}, { twoStep: false });
  return ed;
};

test("duplicate: opens the form with a copy, switched off and named as a copy; nothing is stored until it is sent", async (t) => {
  const { p, id } = await setUp(t);
  const form = (await p.request(`/panel/automations/${id}/duplicate`)).text;
  assert.match(form, /<form method="post" action="\/panel\/automations" class="card card-measure form rule-form"/);
  assert.match(form, /name="name" required maxlength="80" autocomplete="off" value="demo \(copia\)"/);
  assert.match(form, /<p class="notice notice-ok">Una copia de «demo», desactivada\. No se guarda nada hasta que la crees\.<\/p>/);
  assert.match(form, /<input type="checkbox" id="enabled" name="enabled" value="1"><span>/);
  assert.match(form, />DEMO\ninfo<\/textarea>/);
  assert.match(form, /value="3">/);
  assert.equal(p.app.store.rules().length, 1);
  // Sent as it is: a second automation, off. The next copy takes the next free name.
  assert.equal((await p.post("/panel/automations", { ...RULE, name: "demo (copia)", enabled: "" })).status, 303);
  const copy = p.app.store.ruleByName("demo (copia)");
  assert.deepEqual([copy.enabled, copy.keywords, copy.dm_variants.length, copy.cooldown_days], [false, ["DEMO", "info"], 2, 7]);
  assert.match((await p.request(`/panel/automations/${id}/duplicate`)).text, /value="demo \(copia 2\)"/);
  // Editors may copy; an unknown automation is not a page.
  const ed = await editor(p);
  assert.equal((await ed.request(`/panel/automations/${id}/duplicate`)).status, 200);
  assert.equal((await ed.request("/panel/automations/999/duplicate")).status, 404);
  // The list and the edit page offer it.
  assert.match((await p.request("/panel/automations")).text, new RegExp(`href="/panel/automations/${id}/duplicate"`));
  assert.match((await p.request(`/panel/automations/${id}`)).text, new RegExp(`href="/panel/automations/${id}/duplicate"`));
});

test("archive: an archived automation never runs, leaves the list, keeps its name and figures, and comes back switched off", async (t) => {
  const { p, id } = await setUp(t);
  p.app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  assert.equal((await p.post(`/panel/automations/${id}/archive`)).location, "/panel/automations?m=rules.archived");
  assert.equal(p.app.getRules().length, 0);
  p.app.processor.ingest(commentPayload({ id: "c2", text: "DEMO", userId: "u2" }));
  assert.equal(p.app.store.get("c2").status, "ignored");
  // Out of the main list, in the archive with its date; the tabs count both.
  const list = (await p.request("/panel/automations")).text;
  assert.doesNotMatch(list, new RegExp(`href="/panel/automations/${id}"`));
  assert.match(list, /En uso <span class="tab-count">0<\/span>/);
  const archive = (await p.request("/panel/automations?view=archived")).text;
  assert.match(archive, /aria-current="page">Archivadas <span class="tab-count">1<\/span>/);
  assert.match(archive, new RegExp(`action="/panel/automations/${id}/restore"`));
  // Its figures stay under its name, marked.
  assert.match((await p.request("/panel")).text, new RegExp(`<a href="/panel/automations/${id}">demo</a> <span class="badge badge-archived">archivada</span>`));
  // The name stays taken: a new one, or an import, cannot use it.
  const again = await p.post("/panel/automations", RULE);
  assert.equal(again.status, 422);
  assert.match(again.text, /Ya hay una automatización con ese nombre/);
  await p.post("/panel/automations/import", { json: JSON.stringify({ rules: [{ name: "demo", keywords: ["x"], dm_text: "y" }] }) });
  assert.equal(p.app.store.rules().length, 1);
  // Its page says so, with no test code to ask for.
  const page = (await p.request(`/panel/automations/${id}`)).text;
  assert.match(page, /Archivada el/);
  assert.doesNotMatch(page, /id="test"/);
  assert.equal((await p.post(`/panel/automations/${id}/test`)).status, 404);
  // Restored: back in the list, switched off.
  assert.equal((await p.post(`/panel/automations/${id}/restore`)).location, "/panel/automations?m=rules.restored");
  const back = p.app.store.rule(id);
  assert.deepEqual([back.archived_at, back.enabled], [null, false]);
  const history = (await p.request("/panel/settings/history")).text;
  assert.match(history, /Automatización archivada: demo/);
  assert.match(history, /Automatización recuperada: demo/);
});

test("delete: only from the archive, only administrators, after asking", async (t) => {
  const { p, id } = await setUp(t);
  const ed = await editor(p);
  // Not archived: nobody deletes it, the list says why.
  const early = await p.post(`/panel/automations/${id}/delete`);
  assert.equal(early.location, "/panel/automations?e=rules.not_archived");
  assert.match((await p.request(early.location)).text, /role="alert">Una automatización solo se borra para siempre desde el archivo/);
  assert.equal((await p.request(`/panel/automations/${id}/delete`)).location, "/panel/automations?e=rules.not_archived");
  // An editor archives and restores, never deletes, and is not offered it.
  assert.equal((await ed.post(`/panel/automations/${id}/archive`)).status, 303);
  assert.equal((await ed.request(`/panel/automations/${id}/delete`)).status, 403);
  assert.equal((await ed.post(`/panel/automations/${id}/delete`)).status, 403);
  const edArchive = (await ed.request("/panel/automations?view=archived")).text;
  assert.doesNotMatch(edArchive, new RegExp(`/panel/automations/${id}/delete`));
  assert.match(edArchive, /Solo los administradores las borran para siempre/);
  assert.equal(p.app.store.rules().length, 1);
  // An administrator, from the archive: asked first, then done.
  assert.match((await p.request(`/panel/automations/${id}/delete`)).text, /¿Borrar la automatización «demo» para siempre\?/);
  assert.equal((await p.request(`/panel/automations/${id}/delete`, { method: "POST", form: { csrf: "wrong" } })).status, 403);
  assert.equal((await p.post(`/panel/automations/${id}/delete`)).location, "/panel/automations?view=archived&m=rules.deleted");
  assert.equal(p.app.store.rules().length, 0);
  assert.match((await p.request("/panel/settings/history")).text, /Automatización borrada para siempre: demo/);
});

test("filters: by name, trigger, account and on or off, in the list and in the archive, and anything else is no filter", async (t) => {
  const { p } = await setUp(t);
  const add = (form) => p.post("/panel/automations", { ...RULE, ...form });
  await add({ name: "precio_dm", trigger: "dm", keywords: "PRECIO", account_id: OTHER });
  await add({ name: "100% mención", trigger: "story_mention", keywords: "", enabled: "" });
  await add({ name: "vieja", keywords: "VIEJA" });
  await p.post(`/panel/automations/${p.app.store.ruleByName("vieja").id}/archive`);
  const names = async (query) => [...(await p.request(`/panel/automations${query}`)).text.matchAll(/<th scope="row" role="rowheader"><a href="\/panel\/automations\/\d+(?:\/flow\/edit)?">([^<]+)<\/a>/g)].map((m) => m[1]).sort();
  assert.deepEqual(await names(""), ["100% mención", "demo", "precio_dm"]);
  assert.deepEqual(await names("?q=DM"), ["precio_dm"]);
  assert.deepEqual(await names("?q=%25"), ["100% mención"]); // a % is a character, not a wildcard
  assert.deepEqual(await names("?q=_"), ["precio_dm"]);
  assert.deepEqual(await names("?trigger=story_mention"), ["100% mención"]);
  assert.deepEqual(await names(`?account=${OTHER}`), ["precio_dm"]);
  assert.deepEqual(await names("?account=*"), ["100% mención", "demo"]);
  assert.deepEqual(await names("?state=off"), ["100% mención"]);
  assert.deepEqual(await names("?state=on&trigger=comment"), ["demo"]);
  assert.deepEqual(await names("?view=archived"), ["vieja"]);
  assert.deepEqual(await names("?view=archived&q=demo"), []);
  // Values that are not choices are ignored, and whatever was typed comes back as text.
  assert.deepEqual(await names("?trigger=fax&state=maybe&account=nobody"), ["100% mención", "demo", "precio_dm"]);
  const hostile = (await p.request(`/panel/automations?q=${encodeURIComponent('"><script>alert(1)</script>')}`)).text;
  assert.ok(hostile.includes('value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"'));
  assert.equal(hostile.includes("<script>alert(1)"), false);
  // Filters ride along in the sort links.
  assert.match((await p.request("/panel/automations?trigger=dm")).text, /href="\/panel\/automations\?trigger=dm&amp;sort=runs"/);
});

test("archive: a database from before has nothing archived", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-organise-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "old.sqlite");
  const old = openStore(path);
  old.insertRule({ name: "demo", keywords: ["A"], dmText: "x" }, 1);
  old.close();
  const raw = new DatabaseSync(path);
  raw.exec("ALTER TABLE rules DROP COLUMN archived_at;");
  raw.close();
  const store = openStore(path);
  assert.equal(store.ruleByName("demo").archived_at, null);
  assert.equal(store.ruleCount({ archived: false }), 1);
  assert.equal(store.archiveRule(store.ruleByName("demo").id, 5), true);
  assert.equal(store.ruleCount({ archived: true }), 1);
  store.close();
});

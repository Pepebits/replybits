import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { TRIGGERS, canHave, parseRules } from "../src/rules.js";
import { panel } from "./panel-helper.js";

// Everything a form could send, whatever its trigger.
const EVERYTHING = { keywords: "demo", plurals: "1", first_only: "1", any_reply: "1", media_mode: "these", media_other: "123", public_reply: "Te escribo", mention_reply: "Te escribo en público", over_limit: "1", over_limit_reply: "Escríbenos", once_per_post: "1", dm_text: "Hola", enabled: "1" };

test("trigger change: the server keeps only what each trigger can have, whatever the form sends", async (t) => {
  const p = await panel(t);
  await p.login();
  for (const trigger of TRIGGERS) {
    const name = `t-${trigger}`;
    const res = await p.post("/panel/automations", { ...EVERYTHING, name, trigger });
    assert.equal(res.location, "/panel/automations?m=rules.created", trigger);
    const r = p.app.store.ruleByName(name);
    const can = canHave(trigger);
    assert.deepEqual(
      [r.public_variants.length > 0, r.media_mode === "these", r.over_limit, r.once_per_post, r.keywords.length > 0, r.plurals, r.first_only, r.any_reply],
      [can.publicReply, can.posts, can.overLimit, can.oncePerPost, can.keywords, can.keywords, can.firstOnly, can.anyReply],
      trigger,
    );
  }
  // The rules file follows the same table.
  for (const trigger of TRIGGERS) {
    const [r] = parseRules({ rules: [{ name: "x", trigger, keywords: ["demo"], plurals: true, first_only: true, any_reply: true, media_id: "123", public_reply: "a", over_limit: true, once_per_post: true, dm_text: "b" }] });
    const can = canHave(trigger);
    assert.deepEqual([r.publicVariants.length > 0, r.mediaIds.length > 0, r.overLimit, r.oncePerPost, r.keywords.length > 0, r.plurals, r.firstOnly, r.anyReply], [can.publicReply, can.posts, can.overLimit, can.oncePerPost, can.keywords, can.keywords, can.firstOnly, can.anyReply], `file ${trigger}`);
  }
});

test("trigger change: one line why per trigger, shown for its trigger only, and one status region", async (t) => {
  const p = await panel(t);
  await p.login();
  for (const path of ["/panel/automations/new", "/panel/automations/new?form=full"]) {
    const page = (await p.request(path)).text;
    assert.match(page, /<p class="trigger-why" data-for="story_reply">En una historia no hay comentario al que responder en público\.<\/p>/, path);
    assert.ok(!/class="trigger-why" data-for="comment"/.test(page), "a comment can have everything");
    assert.equal(page.match(/data-trigger-say/g).length, 1, path);
    assert.match(page, /<span class="sr-only" role="status" data-trigger-say><\/span>/);
  }
  const css = readFileSync(new URL("../src/panel/assets/panel.css", import.meta.url), "utf8");
  for (const k of TRIGGERS) assert.ok(css.includes(`.rule-form:has(input[name="trigger"][value="${k}"]:checked) [data-for]:not([data-for~="${k}"])`), k);
});

test("trigger change: the script disables what the trigger cannot have, gives it back, and speaks once per change", () => {
  const source = readFileSync(new URL("../src/panel/assets/panel.js", import.meta.url), "utf8");
  const part = source.match(/\/\/ <trigger-change>([\s\S]*?)\/\/ <\/trigger-change>/)[1];
  // A DOM just big enough: elements with data-for ancestors.
  const box = (forList, parent = null) => ({ dataset: forList ? { for: forList } : {}, parentElement: parent, closest(sel) {
    for (let e = this; e; e = e.parentElement) if (sel === "[data-for]" && e.dataset.for) return e;
    return null;
  } });
  const control = (name, parent, type = "text") => ({ ...box(null, parent), name, type, disabled: false, dataset: {}, closest: box(null, parent).closest });
  const listeners = [];
  const radio = (value, checked) => ({ name: "trigger", type: "radio", value, checked, addEventListener: (_e, fn) => listeners.push(fn) });
  const form0 = box(null);
  const section = box("comment", form0);
  const inner = box("comment live_comment", section);
  const pub = control("public_reply", section);
  const nested = control("x", inner);
  const name = control("name", form0);
  const radios = [radio("comment", false), radio("dm", true)];
  const why = { textContent: "Sin respuesta pública." };
  const say = { textContent: "" };
  const events = [];
  const form = {
    querySelectorAll: (sel) => (sel.startsWith("input[name") ? radios : [pub, nested, name]),
    querySelector: (sel) => (sel === "[data-trigger-say]" ? say : sel.includes('data-for="dm"') ? why : null),
    dispatchEvent: (e) => events.push(e.detail.trigger),
  };
  const document = { querySelectorAll: () => [form] };
  runInNewContext(part, { document, CustomEvent: class { constructor(_n, o) { this.detail = o.detail; } } });
  assert.deepEqual([pub.disabled, nested.disabled, name.disabled, say.textContent], [true, true, false, ""], "on load: nothing said");
  radios[1].checked = false;
  radios[0].checked = true;
  listeners[0]();
  assert.deepEqual([pub.disabled, nested.disabled], [false, false]);
  radios[0].checked = false;
  radios[1].checked = true;
  listeners[1]();
  assert.deepEqual([pub.disabled, say.textContent], [true, "Sin respuesta pública."]);
  assert.deepEqual(events, ["dm", "comment", "dm"]);
});

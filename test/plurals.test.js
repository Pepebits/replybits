import { test } from "node:test";
import assert from "node:assert/strict";
import { findRule, matchesKeyword, parseRules, pluralsOf } from "../src/rules.js";
import { commentPayload, makeApp, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";

// [keyword, text, with plurals, without]: what "Count plurals" supports, and what it never does.
const TABLE = [
  // Spanish: a vowel takes -s, a consonant -es, a z becomes -ces. Accents and case do not matter.
  ["demo", "quiero las DEMOS", true, false],
  ["guía", "las guias", true, false],
  ["café", "dos cafés", true, false],
  ["mes", "hace tres meses", true, false],
  ["color", "qué colores hay", true, false],
  ["canción", "las canciones", true, false],
  ["voz", "tres voces", true, false],
  ["luz", "las luces", true, false],
  ["ley", "las leyes", true, false],
  // A keyword written in plural takes its singular.
  ["meses", "un mes", true, false],
  ["voces", "una voz", true, false],
  ["demos", "la demo", true, false],
  // English.
  ["box", "two boxes", true, false],
  ["book", "the books", true, false],
  ["city", "both cities", true, false],
  ["day", "three days", true, false],
  ["class", "the classes", true, false],
  ["church", "churches", true, false],
  // Phrases: every word may be plural.
  ["precio final", "los precios finales", true, false],
  ["info ya", "info ya", true, true],
  // Never: other words, letters inside a word, irregular plurals, short words, made-up endings.
  ["mes", "una mesa", false, false],
  ["mes", "what a mess", false, false],
  ["demo", "demostración", false, false],
  ["no", "nos vemos", false, false],
  ["me", "un mes", false, false],
  ["mes", "me", false, false],
  ["man", "two men", false, false],
  ["voz", "vozes", true, false],
  ["luz", "luzs", false, false],
  ["demo", "demoes", false, false],
  ["demo", "demo", true, true],
];

test("plurals: the table of what matches, with and without", () => {
  for (const [keyword, text, on, off] of TABLE) {
    assert.equal(matchesKeyword(keyword, text, true), on, `${keyword} / ${text} with plurals`);
    assert.equal(matchesKeyword(keyword, text, false), off, `${keyword} / ${text} without`);
  }
  assert.deepEqual(pluralsOf("voz"), ["vozes", "voces"]);
  assert.deepEqual(pluralsOf("no"), []);
  assert.deepEqual(pluralsOf("123"), []);
});

test("plurals: off by default and in older rules files; on per automation", () => {
  const [plain, counted, mention] = parseRules({
    rules: [
      { name: "a", keywords: ["demo"], dm_text: "x" },
      { name: "b", keywords: ["demo"], dm_text: "x", plurals: true },
      { name: "c", trigger: "mention", dm_text: "x", plurals: true },
    ],
  });
  assert.deepEqual([plain.plurals, counted.plurals, mention.plurals], [false, true, false]);
  assert.equal(findRule([plain], { text: "demos" }), null);
  assert.equal(findRule([plain, counted], { text: "demos" })?.name, "b");
});

test("plurals: a comment with the plural is answered only by an automation that counts it", async () => {
  const fetch = stubFetch();
  const app = makeApp({ fetch, rules: { rules: [{ name: "plural", keywords: ["GUÍA"], dm_text: "La guía", plurals: true }, { name: "exacta", keywords: ["precio"], dm_text: "Precios" }] } });
  app.processor.ingest(commentPayload({ id: "c1", text: "¿me pasas las guias?" }));
  app.processor.ingest(commentPayload({ id: "c2", text: "y los precios?", userId: "u2" }));
  await app.processor.tick();
  assert.deepEqual([app.store.get("c1").rule, app.store.get("c1").status], ["plural", "sent"]);
  assert.equal(app.store.get("c2").status, "ignored");
});

test("plurals: the form saves the choice, shows it in the list, and drops it for a trigger without keywords", async (t) => {
  const p = await panel(t);
  await p.login();
  const blank = (await p.request("/panel/automations/new?form=full")).text;
  assert.match(blank, /<input type="checkbox" id="plurals" name="plurals" value="1" aria-describedby="plurals-hint">/);
  const start = (await p.request("/panel/automations/new")).text;
  assert.match(start, /id="plurals"/);
  await p.post("/panel/automations", { name: "guias", trigger: "comment", keywords: "guía", plurals: "1", dm_text: "La guía", enabled: "1" });
  assert.equal(p.app.store.ruleByName("guias").plurals, true);
  assert.match((await p.request("/panel/automations")).text, /y plurales/);
  await p.post("/panel/automations", { name: "men", trigger: "story_mention", plurals: "1", dm_text: "Gracias", enabled: "1" });
  assert.equal(p.app.store.ruleByName("men").plurals, false);
  const quick = await p.post("/panel/automations", { quick: "1", then: "form", name: "rapida", trigger: "dm", keywords: "precio", plurals: "1" });
  assert.equal(quick.status, 303);
  assert.equal(p.app.store.ruleByName("rapida").plurals, true);
});

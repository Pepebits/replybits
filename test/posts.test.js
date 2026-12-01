import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore } from "../src/store.js";
import { createMeta } from "../src/meta.js";
import { CACHE_MS, createMediaList } from "../src/media.js";
import { ACCOUNT, UNIFIED_TOKEN, commentPayload, metaError, stubFetch } from "./helpers.js";
import { panel } from "./panel-helper.js";

const POSTS = [
  { id: "17900000000000001", caption: "Nuevo catálogo de invierno\n\n#moda", media_type: "IMAGE", timestamp: "2026-11-28T10:00:00+0000", permalink: "https://www.instagram.com/p/AAA/" },
  { id: "17900000000000002", caption: '<img src=x onerror="alert(1)">', media_type: "VIDEO", media_product_type: "REELS", timestamp: "2026-11-27T10:00:00+0000", permalink: "javascript:alert(1)" },
  { id: "17900000000000003", media_type: "CAROUSEL_ALBUM", timestamp: "2026-11-26T10:00:00+0000", permalink: "https://www.instagram.com/p/CCC/" },
  { id: "not-an-id", caption: "skipped" },
];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
// A fetch that answers the media list with `media` (a function of the URL), and everything else as the stub does.
const withMedia = (media) => {
  const f = stubFetch();
  const wrapped = async (url, init) => (String(url).includes("/media?") ? (wrapped.media++, media(String(url))) : f(url, init));
  wrapped.calls = f.calls;
  wrapped.messages = f.messages;
  wrapped.media = 0;
  return wrapped;
};

test("posts: the list asks for the latest 25, keeps only what is safe, and asks again without the fields a token refuses", async () => {
  const urls = [];
  const fetch = async (url) => {
    urls.push(String(url));
    if (String(url).includes("caption")) return json({ error: { code: 100, message: "Tried accessing nonexisting field (caption)" } }, 400);
    return json({ data: POSTS });
  };
  const list = await createMeta({ fetch }).recentMedia(UNIFIED_TOKEN, ACCOUNT);
  assert.equal(urls.length, 2);
  assert.match(urls[0], new RegExp(`/${ACCOUNT}/media\\?fields=id%2Ccaption%2Cmedia_type%2Cmedia_product_type%2Ctimestamp%2Cpermalink&limit=25$`));
  assert.match(urls[1], /fields=id%2Cmedia_type%2Ctimestamp%2Cpermalink&/);
  assert.deepEqual(
    list.map((m) => [m.id, m.type, m.permalink]),
    [
      ["17900000000000001", "image", "https://www.instagram.com/p/AAA/"],
      ["17900000000000002", "reel", null],
      ["17900000000000003", "carousel", "https://www.instagram.com/p/CCC/"],
    ],
  );
  assert.equal(list[0].caption, "Nuevo catálogo de invierno #moda");
  // Another error is not retried without fields: it is the caller's to handle.
  await assert.rejects(createMeta({ fetch: async () => json({ error: { code: 190, message: "bad token" } }, 401) }).recentMedia(UNIFIED_TOKEN, ACCOUNT));
});

test("posts: the list is kept five minutes per account, and a slow Instagram never holds the form", async () => {
  let calls = 0;
  let clock = 0;
  const accounts = { get: (id) => (id === ACCOUNT ? { id, username: "shop", token: UNIFIED_TOKEN } : id === "2" ? { id, username: null, token: null } : null) };
  const log = Object.assign(() => {}, { redact: (s) => s });
  const quick = { recentMedia: async () => (calls++, [{ id: "1" }]) };
  const media = createMediaList({ accounts, meta: quick, log, now: () => clock, wait: 50 });
  assert.deepEqual((await media.forAccounts([ACCOUNT, "2", "gone"])).map((p) => [p.account.id, p.list?.length ?? null]), [[ACCOUNT, 1], ["2", null]]);
  await media.forAccounts([ACCOUNT]);
  assert.equal(calls, 1);
  clock += CACHE_MS + 1;
  await media.forAccounts([ACCOUNT]);
  assert.equal(calls, 2);
  assert.deepEqual(media.knownIds([ACCOUNT]), ["1"]);
  // An answer that does not come in time: the page goes on without the list; the answer fills the cache later.
  let release;
  const slow = { recentMedia: () => new Promise((r) => (release = r)) };
  const late = createMediaList({ accounts, meta: slow, log, now: () => clock, wait: 20 });
  const started = Date.now();
  assert.equal((await late.forAccounts([ACCOUNT]))[0].list, null);
  assert.ok(Date.now() - started < 1000);
  release([{ id: "9" }]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual((await late.forAccounts([ACCOUNT]))[0].list, [{ id: "9" }]);
  // A failed answer is logged and shown as no list.
  const broken = createMediaList({ accounts, meta: { recentMedia: async () => Promise.reject(new Error("boom")) }, log, now: () => clock, wait: 50 });
  assert.equal((await broken.forAccounts([ACCOUNT]))[0].list, null);
});

test("posts: the form lists the latest posts as text with a link, picks several, and the automation answers on those alone", async (t) => {
  const fetch = withMedia(() => json({ data: POSTS }));
  const p = await panel(t, { fetch });
  await p.login();
  const form = (await p.request("/panel/automations/new?form=full")).text;
  assert.match(form, /<input type="radio" name="media_mode" value="all" aria-describedby="media-all-hint" checked>/);
  assert.match(form, /<input type="checkbox" name="media_ids" value="17900000000000001"><span><span class="post-caption">Nuevo catálogo de invierno #moda<\/span>/);
  assert.match(form, /<a class="post-link" href="https:\/\/www.instagram.com\/p\/AAA\/" target="_blank" rel="noopener noreferrer external">/);
  // No pictures, no unsafe link, a hostile caption shown as text.
  assert.equal(/<img[^>]+cdninstagram|<img src=x/.test(form), false);
  assert.ok(form.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
  assert.equal(form.includes("javascript:"), false);
  assert.match(form, /\(sin texto\)/);

  const made = await p.post("/panel/automations", { name: "catalogo", keywords: "CATALOGO", dm_text: "Aquí está", media_mode: "these", media_ids: ["17900000000000001", "17900000000000003"], media_other: "17900000000000099", enabled: "1" });
  assert.equal(made.location, "/panel/automations?m=rules.created");
  const rule = p.app.store.ruleByName("catalogo");
  assert.deepEqual([rule.media_mode, rule.media_ids, rule.media_id], ["these", ["17900000000000001", "17900000000000003", "17900000000000099"], "17900000000000001"]);
  assert.match((await p.request("/panel/automations")).text, />3 publicaciones</);
  // The edit form ticks the saved ones; the typed one not in the list shows as saved before.
  const edit = (await p.request(`/panel/automations/${rule.id}`)).text;
  assert.match(edit, /value="17900000000000003" checked>/);
  assert.match(edit, /value="17900000000000099" checked><span class="mono">Publicación 17900000000000099/);
  for (const [id, media] of [["c1", "17900000000000003"], ["c2", "17900000000000002"]]) p.app.processor.ingest(commentPayload({ id, text: "CATALOGO", mediaId: media, userId: id }));
  assert.deepEqual([p.app.store.get("c1").status, p.app.store.get("c2").status], ["queued", "ignored"]);
  // The list was asked for once in those five minutes.
  assert.equal(fetch.media, 1);
});

test("posts: without Instagram's answer the form offers the id field, and a wrong choice comes back with its error", async (t) => {
  const fetch = withMedia(() => metaError(500, { code: 1, message: "down" }));
  const p = await panel(t, { fetch });
  await p.login();
  const form = (await p.request("/panel/automations/new?form=full")).text;
  assert.match(form, /Instagram no ha mandado la lista ahora/);
  assert.match(form, /<textarea id="media_other" name="media_other"/);
  const none = await p.post("/panel/automations", { name: "x", keywords: "X", dm_text: "y", media_mode: "these" });
  assert.equal(none.status, 422);
  assert.match(none.text, /id="err-posts"/);
  const bad = await p.post("/panel/automations", { name: "x", keywords: "X", dm_text: "y", media_mode: "these", media_other: "123 456" });
  assert.match(bad.text, /solo lleva letras, cifras/);
  assert.equal((await p.post("/panel/automations", { name: "x", keywords: "X", dm_text: "y", media_mode: "these", media_other: "123\n456" })).status, 303);
  assert.deepEqual(p.app.store.ruleByName("x").media_ids, ["123", "456"]);
  // Any other value of the choice is every post.
  assert.equal((await p.post("/panel/automations", { name: "z", keywords: "Z", dm_text: "y", media_mode: "<b>" })).status, 303);
  assert.equal(p.app.store.ruleByName("z").media_mode, "all");
});

test("posts: an automation waiting for the next post binds to a new post of the account, confirmed by Instagram, from a comment with its keyword", async (t) => {
  // Instagram's answer about one post: the account's own, published now, unless listed otherwise.
  const owners = new Map([["17900000000000666", "someone-else"]]);
  const fetch = withMedia(() => json({ data: POSTS.slice(0, 2) }));
  const media = async (url, init) => {
    const m = String(url).match(/\/(\d+)\?fields=id%2Ctimestamp%2Cowner/);
    if (m) {
      fetch.calls.push({ url: String(url) });
      return json({ id: m[1], timestamp: new Date(p.app.clock.t).toISOString(), owner: { id: owners.get(m[1]) ?? ACCOUNT } });
    }
    return fetch(url, init);
  };
  media.calls = fetch.calls;
  media.messages = fetch.messages;
  const p = await panel(t, { fetch: media });
  await p.login();
  await p.request("/panel/automations/new?form=full"); // the list of posts the account had, cached
  p.app.clock.t += 60_000;
  for (const name of ["lanzamiento", "otra"]) assert.equal((await p.post("/panel/automations", { name, keywords: "QUIERO", dm_text: `De ${name}`, media_mode: "next", enabled: "1" })).status, 303);
  const waiting = p.app.store.ruleByName("lanzamiento");
  assert.deepEqual([waiting.media_mode, waiting.next_known], ["next", ["17900000000000001", "17900000000000002"]]);
  assert.match((await p.request("/panel/automations")).text, />Próxima publicación</);
  assert.match((await p.request(`/panel/automations/${waiting.id}`)).text, /Esperando una publicación nueva desde el/);
  p.app.clock.t += 60_000;
  const checked = () => fetch.calls.filter((c) => /fields=id%2Ctimestamp%2Cowner/.test(c.url)).length;
  // A post it already had: no check, no binding.
  p.app.processor.ingest(commentPayload({ id: "c-a", text: "QUIERO", mediaId: "17900000000000001", userId: "u-a" }));
  // A comment without the keyword on a new post: no check either.
  p.app.processor.ingest(commentPayload({ id: "c-b", text: "¡qué bonito!", mediaId: "17900000000000555", userId: "u-b" }));
  // Another account's post: checked, not bound.
  p.app.processor.ingest(commentPayload({ id: "c-c", text: "QUIERO", mediaId: "17900000000000666", userId: "u-c" }));
  await p.app.processor.settled();
  assert.equal(checked(), 1);
  assert.deepEqual(["c-a", "c-b", "c-c"].map((id) => p.app.store.get(id).status), ["ignored", "ignored", "ignored"]);
  assert.equal(p.app.store.ruleByName("lanzamiento").media_mode, "next");
  // The keyword on a new post of the account: both bound, and that very comment answered.
  p.app.processor.ingest(commentPayload({ id: "c-new", text: "QUIERO", mediaId: "17900000000000555", userId: "u-d" }));
  await p.app.processor.settled();
  for (const name of ["lanzamiento", "otra"]) assert.deepEqual([p.app.store.ruleByName(name).media_mode, p.app.store.ruleByName(name).media_ids], ["these", ["17900000000000555"]]);
  assert.equal(p.app.store.get("c-new").status, "queued");
  assert.equal(p.app.store.get("c-new").rule, "lanzamiento");
  p.app.processor.ingest(commentPayload({ id: "c-new-2", text: "QUIERO", mediaId: "17900000000000555", userId: "u-e" }));
  assert.equal(p.app.store.get("c-new-2").status, "queued");
  assert.match((await p.request("/panel/settings/history")).text, /Automatización atada a la publicación nueva que esperaba: lanzamiento/);
});

test("posts: a database from before keeps an automation for one post as a list of one", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "replybits-posts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "old.sqlite");
  const old = openStore(path);
  old.insertRule({ name: "uno", keywords: ["A"], dmText: "x", mediaId: "M1" }, 1);
  old.insertRule({ name: "todas", keywords: ["B"], dmText: "x" }, 1);
  old.close();
  const raw = new DatabaseSync(path);
  raw.exec("ALTER TABLE rules DROP COLUMN media_mode; ALTER TABLE rules DROP COLUMN media_ids; ALTER TABLE rules DROP COLUMN next_since; ALTER TABLE rules DROP COLUMN next_known;");
  raw.close();
  const store = openStore(path);
  assert.deepEqual(store.rules().map((r) => [r.name, r.media_mode, r.media_ids]), [["uno", "these", ["M1"]], ["todas", "all", []]]);
  store.close();
  // Opening it again changes nothing.
  const again = openStore(path);
  assert.deepEqual(again.ruleByName("uno").media_ids, ["M1"]);
  again.close();
});

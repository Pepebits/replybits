import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNT } from "./helpers.js";
import { panel } from "./panel-helper.js";

// Forms and live updates for screen readers: an error is in the window's title and takes the focus, counters are not
// live regions that speak at every key, and lists keep their meaning.
const PERSON = "6000000000000001";
const dm = (mid, text, at) => ({ object: "instagram", entry: [{ id: ACCOUNT, time: 1, messaging: [{ sender: { id: PERSON }, recipient: { id: ACCOUNT }, timestamp: at, message: { mid, text } }] }] });

test("a11y: a form that comes back with an error says so in the title, and the notice can take the focus", async (t) => {
  const p = await panel(t);
  await p.login();
  const bad = await p.post("/panel/settings/behaviour", { hourlyBudget: "0" });
  assert.equal(bad.status, 422);
  assert.match(bad.text, /<title>Error: General · Ajustes · ReplyBits<\/title>/);
  assert.match(bad.text, /<p class="notice notice-error" tabindex="-1" data-page-error role="alert">/);
  assert.match(bad.text, /id="hourlyBudget"[^>]*aria-invalid="true"/);
  const fine = await p.request("/panel/settings?m=settings.saved");
  assert.match(fine.text, /<title>General · Ajustes · ReplyBits<\/title>/);
  assert.match(fine.text, /data-page-flash role="status">/);
});

test("a11y: the reply's counter is plain text read with the field, with a status only near the limit", async (t) => {
  const p = await panel(t);
  await p.login();
  p.app.inbox.ingest(dm("m1", "hola", p.app.clock.t));
  const c = p.app.store.contactByUser(ACCOUNT, PERSON);
  const page = (await p.request(`/panel/inbox/${c.id}`)).text;
  assert.doesNotMatch(page, /<output/);
  assert.match(page, /aria-describedby="window-note reply-hint reply-count"/);
  assert.match(page, /<span id="reply-count" class="hint count" data-left="Quedan \{n\} de \{max\}" data-over="Sobran \{n\}\. El límite es \{max\}"><\/span><span id="reply-count-live" class="sr-only" role="status"/);
  assert.match(page, /<ol class="thread" [^>]*role="list"/);
});

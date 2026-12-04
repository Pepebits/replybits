import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { HEALTH_TOKEN, commentPayload, makeApp } from "./helpers.js";

const MIN = 60_000;

// /healthz fails (503) when the database cannot be written or the queue stopped, so a monitor or Docker notices. To
// anybody it still says only { ok }; the token gives what is wrong.
async function serve(t, opts = {}) {
  const app = makeApp(opts);
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => app.server.close());
  const base = `http://127.0.0.1:${app.server.address().port}/healthz`;
  const get = async (auth = false) => {
    const res = await fetch(base, auth ? { headers: { Authorization: `Bearer ${HEALTH_TOKEN}` } } : {});
    return { status: res.status, body: await res.json() };
  };
  return { app, get };
}

test("health: healthy says 200, with the version and how long the oldest message has waited", async (t) => {
  const { app, get } = await serve(t);
  assert.deepEqual(await get(), { status: 200, body: { ok: true } });
  const { status, body } = await get(true);
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.version, app.version);
  assert.equal(body.oldest_due_s, null);
  assert.equal(body.problems, undefined);
  await app.processor.tick();
  assert.equal((await get(true)).body.last_tick, new Date(app.clock.t).toISOString());
});

test("health: a queue that stopped turning is a 503, minimal without the token", async (t) => {
  const { app, get } = await serve(t);
  await app.processor.tick();
  app.clock.t += 90_000;
  assert.equal((await get()).status, 200);
  app.clock.t += MIN;
  assert.deepEqual(await get(), { status: 503, body: { ok: false } });
  const detail = await get(true);
  assert.deepEqual([detail.status, detail.body.ok, detail.body.problems], [503, false, ["queue"]]);
  await app.processor.tick();
  assert.equal((await get()).status, 200);
});

test("health: a message that could go out and has waited too long is a 503", async (t) => {
  const { app, get } = await serve(t);
  app.processor.ingest(commentPayload({ id: "c1", text: "DEMO" }));
  app.clock.t += 16 * MIN;
  assert.equal((await get(true)).body.oldest_due_s, 16 * 60);
  app.alerts.check();
  assert.deepEqual((await get(true)).body.problems, ["queue"]);
  await app.processor.tick();
  app.alerts.check();
  assert.equal((await get()).status, 200);
});

test("health: a database that cannot be written is a 503, logged once", async (t) => {
  const { app, get } = await serve(t);
  const probe = app.store.probe;
  app.store.probe = () => {
    throw new Error("attempt to write a readonly database");
  };
  assert.deepEqual(await get(), { status: 503, body: { ok: false } });
  assert.deepEqual((await get(true)).body.problems, ["database"]);
  assert.equal(app.logs().filter((l) => l.event === "health" && l.reason === "database").length, 1);
  app.store.probe = probe;
  assert.equal((await get()).status, 200);
  // Asked again 10 seconds later. HEAD answers the same status, without a body.
  app.store.probe = () => {
    throw new Error("disk I/O error");
  };
  assert.equal((await get()).status, 200, "a good write is trusted for 10 seconds");
  app.clock.t += 10_000;
  const head = await fetch(`http://127.0.0.1:${app.server.address().port}/healthz`, { method: "HEAD" });
  assert.equal(head.status, 503);
});

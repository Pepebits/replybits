import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_VERSION } from "../src/store.js";

// src/index.js as Docker runs it: it starts, answers /healthz, and stops cleanly on SIGTERM and SIGINT; a bad setting
// or a database from a newer release stops it at once with a line that says why.
const KEY = "index-test-secret-key-0123456789abcdef";
function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "rb-index-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
// The service, with its log lines as they come. `until(event)` waits for a line.
function run(dir, port, env = {}) {
  const child = spawn(process.execPath, ["src/index.js"], {
    env: { PATH: process.env.PATH, DATA_DIR: dir, PORT: String(port), REPLYBITS_SECRET_KEY: KEY, RULES_FILE: "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = [];
  let buffer = "";
  const read = (chunk) => {
    buffer += chunk;
    const parts = buffer.split("\n");
    buffer = parts.pop();
    for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
  };
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  const until = async (event, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!lines.some((l) => l.event === event)) {
      if (Date.now() > end) throw new Error(`no ${event} line; got ${JSON.stringify(lines)}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    return lines.find((l) => l.event === event);
  };
  return { child, lines, exited, until };
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`index: starts, answers /healthz, and stops cleanly on ${signal}`, async (t) => {
    const dir = tmp(t);
    const port = await freePort();
    const svc = run(dir, port);
    t.after(() => svc.child.kill("SIGKILL"));
    const started = await svc.until("started");
    assert.equal(started.port, port);
    assert.equal(started.schema, SCHEMA_VERSION);
    assert.match(started.version, /^\d+\.\d+\.\d+/);
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.deepEqual([res.status, await res.json()], [200, { ok: true }]);
    svc.child.kill(signal);
    assert.deepEqual(await svc.exited, { code: 0, signal: null });
    assert.ok(svc.lines.some((l) => l.event === "stopping" && l.signal === signal));
    assert.ok(!svc.lines.some((l) => l.level === "error"), JSON.stringify(svc.lines.filter((l) => l.level === "error")));
  });
}

test("index: a setting that cannot work stops it with a fatal line and code 1", async (t) => {
  const dir = tmp(t);
  const svc = run(dir, await freePort(), { PANEL_PASSWORD: "short" });
  assert.equal((await svc.exited).code, 1);
  assert.match((await svc.until("fatal")).error, /PANEL_PASSWORD must have at least 12 characters/);
});

test("index: a database from a newer release stops it before anything is written", async (t) => {
  const dir = tmp(t);
  const port = await freePort();
  const first = run(dir, port);
  await first.until("started");
  first.child.kill("SIGTERM");
  await first.exited;
  const db = new DatabaseSync(join(dir, "replybits.sqlite"));
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 5}`);
  db.close();
  const second = run(dir, port);
  assert.equal((await second.exited).code, 1);
  assert.match((await second.until("fatal")).error, /newer release of ReplyBits/);
});

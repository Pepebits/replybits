import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeApp } from "./helpers.js";
import { MIGRATION_COPIES, SCHEMA_VERSION } from "../src/store.js";
import { copyBeforeMigration } from "../src/backup.js";

// Databases as earlier releases wrote them, made by those releases' own code (scripts/migration-fixture.js). Each one
// must open with this release: the same data, every secret still readable, the schema brought up to date, and a copy
// of the file as it was left next to it.
const FIXTURES = ["1.0.0", "1.1.2", "1.2.0", "1.3.0", "1.4.0", "1.5.0", "1.6.0", "1.7.1"];
// The schema each release left in PRAGMA user_version: 0 before 1.5.0.
const SCHEMA_OF = { "1.5.0": 1, "1.6.0": 2, "1.7.1": 3 };
const KEY = "fixture-secret-key-0123456789abcdef0123456789";
const ACCOUNT = "17841400000000099";
// Nothing from the environment replaces what the file has.
const ENV = { secretKey: KEY, accessToken: "", accountId: "", appSecret: "", verifyToken: "", panelPassword: "" };

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "rb-migrate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const copiesIn = (dir) => readdirSync(dir).filter((f) => f.includes(".pre-schema-"));

for (const release of FIXTURES) {
  test(`migrations: a ${release} database opens with its data, a copy of it is kept, and a second start changes nothing`, (t) => {
    const dir = tmp(t);
    const dbPath = join(dir, "replybits.sqlite");
    copyFileSync(new URL(`./fixtures/${release}.sqlite`, import.meta.url), dbPath);
    const app = makeApp({ dbPath, rules: null, env: ENV });
    try {
      assert.equal(app.store.schemaVersion(), SCHEMA_VERSION);
      const from = SCHEMA_OF[release] ?? 0;
      assert.deepEqual({ from: app.store.migration.from, to: app.store.migration.to }, { from, to: SCHEMA_VERSION });
      assert.equal(copiesIn(dir).length, 1);
      assert.ok(app.logs().some((l) => l.event === "schema" && l.decision === "migrated"));
      // The account and its sealed token, the rules, the panel's first user and the answered comment.
      assert.match(app.accounts.get(ACCOUNT).token, /^IGfixtureTOKEN/);
      assert.deepEqual(app.store.rules().map((r) => r.name).sort(), ["demo", "guia"]);
      assert.ok(app.store.userByName("admin"));
      assert.equal(app.store.queued(), 0);
      assert.equal(app.apps.list().length, 1);
      // The copy is the file as the old release left it, with its own schema.
      const copy = new DatabaseSync(join(dir, copiesIn(dir)[0]), { readOnly: true });
      assert.equal(copy.prepare("PRAGMA user_version").get().user_version, from);
      assert.equal(copy.prepare("SELECT COUNT(*) AS n FROM rules").get().n, 2);
      copy.close();
      // A release with an inbox kept its message.
      if (release !== "1.0.0") assert.equal(app.store.contactCount(), 1);
      // The new tables work on the old file.
      app.alerts.raise("token_invalid", { account: ACCOUNT });
      assert.equal(app.alerts.active().length, 1);
      // 1.6.0: every automation keeps matching as before (no plurals, waiting days), and the new columns work.
      const guia = app.store.ruleByName("guia");
      assert.deepEqual([guia.plurals, guia.once_per_post, guia.cooldown_days], [false, false, 30]);
      app.store.updateRule(guia.id, { name: "guia", trigger: "live_comment", keywords: ["GUIA"], plurals: true, oncePerPost: true, dmVariants: [{ text: "x", weight: 1 }], enabled: true }, Date.UTC(2026, 11, 4));
      assert.deepEqual([app.store.ruleByName("guia").plurals, app.store.ruleByName("guia").once_per_post, app.store.ruleByName("guia").trigger], [true, true, "live_comment"]);
      // 1.7.0: the sync's columns start empty, and a synced message is stored with its mark.
      const acc = app.accounts.get(ACCOUNT);
      assert.deepEqual([acc.sync_at, acc.sync_since, acc.sync_failures, acc.sync_error], [null, null, 0, null]);
      app.store.setSyncResult(ACCOUNT, { at: Date.UTC(2026, 11, 5), ok: true, since: Date.UTC(2026, 11, 5) });
      assert.equal(app.accounts.get(ACCOUNT).sync_at, Date.UTC(2026, 11, 5));
      const synced = app.store.addMessage({ accountId: ACCOUNT, userId: "6000000000000002", mid: "fixture-sync-1", direction: "out", kind: "text", text: "hola", at: Date.UTC(2026, 11, 5), source: "instagram", status: "sent", syncedAt: Date.UTC(2026, 11, 5) });
      assert.equal(app.store.message(synced).synced_at, Date.UTC(2026, 11, 5));
      // 1.8.0: every comment kept was answered privately, and a mention answered in public is kept as such.
      assert.equal(app.store.search({}).rows.every((c) => c.public_reply === 0 && c.reply_id === null), true);
      app.store.insert({ trigger: "mention", accountId: ACCOUNT, commentId: "n:fixture-mention", userId: "6000000000000003", mediaId: "1", text: "@x" }, "demo", "queued", Date.UTC(2026, 11, 5));
      app.store.markSent("n:fixture-mention", Date.UTC(2026, 11, 5), { replyId: "17846319838254687" });
      assert.deepEqual([app.store.get("n:fixture-mention").public_reply, app.store.get("n:fixture-mention").reply_id], [1, "17846319838254687"]);
    } finally {
      app.store.close();
    }
    const again = makeApp({ dbPath, rules: null, env: ENV });
    assert.equal(again.store.migration, null);
    assert.equal(copiesIn(dir).length, 1);
    again.store.close();
  });
}

test("migrations: a database a newer release wrote is refused, with what to do, and left as it was", (t) => {
  const dir = tmp(t);
  const dbPath = join(dir, "replybits.sqlite");
  makeApp({ dbPath, rules: null }).store.close();
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  db.close();
  assert.throws(() => makeApp({ dbPath, rules: null }), new RegExp(`newer release of ReplyBits \\(schema ${SCHEMA_VERSION + 1}, this release knows up to ${SCHEMA_VERSION}\\).*pre-schema`));
  const after = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(after.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION + 1);
  after.close();
  assert.equal(copiesIn(dir).length, 0);
});

test("migrations: a new database starts at the current schema, with no copy", (t) => {
  const dir = tmp(t);
  const app = makeApp({ dbPath: join(dir, "replybits.sqlite"), rules: null });
  assert.equal(app.store.schemaVersion(), SCHEMA_VERSION);
  assert.equal(app.store.migration, null);
  assert.equal(copiesIn(dir).length, 0);
  app.store.close();
});

test("migrations: only the newest copies taken before a migration are kept", (t) => {
  const dir = tmp(t);
  const dbPath = join(dir, "replybits.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  for (let i = 0; i < MIGRATION_COPIES + 2; i++) copyBeforeMigration(db, dbPath, { from: 0, to: 1, keep: MIGRATION_COPIES, now: Date.UTC(2026, 11, 1 + i) });
  db.close();
  const left = copiesIn(dir).sort();
  assert.equal(left.length, MIGRATION_COPIES);
  assert.match(left.at(-1), /^replybits\.pre-schema-1-2026-12-05T00-00-00Z\.sqlite$/);
});

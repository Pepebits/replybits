import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commentPayload, makeApp } from "./helpers.js";

const KEY = "test-master-key-0123456789abcdefghij";
function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "rb-backup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const cliIn = (dir, extraEnv = {}) => (...args) => {
  const env = { ...process.env, DATA_DIR: dir, PANEL_PASSWORD: "", REPLYBITS_SECRET_KEY: KEY, META_APP_SECRET: "", META_VERIFY_TOKEN: "", ...extraEnv };
  try {
    return { out: execFileSync(process.execPath, ["src/cli.js", ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), code: 0 };
  } catch (e) {
    return { out: String(e.stdout) + String(e.stderr), code: e.status };
  }
};

test("backup: a checked copy while the service runs, without the key; it restores with the same key and only with it", async (t) => {
  const dir = tmp(t);
  // The running service, with data in it.
  const live = makeApp({ dbPath: join(dir, "replybits.sqlite"), rules: null });
  live.store.insertRule({ name: "demo", keywords: ["DEMO"], dmText: "Hola" }, live.clock.t);
  live.processor.ingest(commentPayload({ id: "c-1", text: "DEMO" }));
  await live.processor.tick();
  const cli = cliIn(dir);
  const out = cli("backup", join(dir, "copy.sqlite"));
  assert.equal(out.code, 0, out.out);
  assert.match(out.out, /Copy written: .*copy\.sqlite \(\d+ bytes, checked: integrity ok, the current key opens it\)/);
  assert.match(out.out, /The secret key is in REPLYBITS_SECRET_KEY, not in the copy/);
  assert.equal(existsSync(join(dir, "copy.sqlite.key")), false);
  const bytes = readFileSync(join(dir, "copy.sqlite"));
  assert.equal(bytes.includes(Buffer.from(KEY)), false);
  // The service keeps writing while and after the copy is taken.
  live.processor.ingest(commentPayload({ id: "c-2", text: "DEMO", userId: "u2" }));
  await live.processor.tick();
  // An existing file is never overwritten; a folder that is not there is said.
  assert.equal(cli("backup", join(dir, "copy.sqlite")).code, 1);
  assert.match(cli("backup", join(dir, "nope", "copy.sqlite")).out, /does not exist/);
  assert.equal(cli("backup").code, 1);
  live.store.close();
  // Restored into a new data folder: everything up to the copy is there.
  const restored = join(dir, "restored");
  mkdirSync(restored);
  copyFileSync(join(dir, "copy.sqlite"), join(restored, "replybits.sqlite"));
  const back = makeApp({ dbPath: join(restored, "replybits.sqlite"), rules: null });
  assert.equal(back.store.get("c-1").status, "sent");
  assert.equal(back.store.get("c-2"), null);
  assert.ok(back.accounts.list()[0].token, "tokens open with the same key");
  back.store.close();
  // Another key: the service refuses to start rather than lose every token.
  assert.throws(() => makeApp({ dbPath: join(restored, "replybits.sqlite"), rules: null, env: { secretKey: "another-key-0123456789abcdefghijklmn" } }), /secret key does not open this database/);
});

test("backup: with the key in the data folder it says so, and writes the key apart only when asked", (t) => {
  const dir = tmp(t);
  const cli = cliIn(dir, { REPLYBITS_SECRET_KEY: "" });
  assert.equal(cli("users").code, 0); // the first start makes data/.secret_key
  const plain = cli("backup", join(dir, "a.sqlite"));
  assert.equal(plain.code, 0, plain.out);
  assert.match(plain.out, /The secret key is in .*\.secret_key, not in the copy/);
  assert.equal(existsSync(join(dir, "a.sqlite.key")), false);
  const withKey = cli("backup", join(dir, "b.sqlite"), "--with-key");
  assert.equal(withKey.code, 0, withKey.out);
  assert.match(withKey.out, /The key, as asked \(--with-key\), is in .*b\.sqlite\.key/);
  assert.equal(readFileSync(join(dir, "b.sqlite.key"), "utf8"), readFileSync(join(dir, ".secret_key"), "utf8"));
  assert.equal(statSync(join(dir, "b.sqlite.key")).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(dir, "b.sqlite")).includes(readFileSync(join(dir, ".secret_key"), "utf8").trim()), false);
});

test("store: temporary tables and sorts stay in memory, so a read-only file system never stops VACUUM or a big sort", (t) => {
  const dir = tmp(t);
  const app = makeApp({ dbPath: join(dir, "replybits.sqlite") });
  // 2 is MEMORY.
  assert.deepEqual(app.store.pragmas(), { journal_mode: "wal", temp_store: 2, secure_delete: 1 });
  app.store.close();
});

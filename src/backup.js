import { existsSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

// A copy of the database that can be taken while the service runs: SQLite writes a consistent snapshot of it into a
// new file (VACUUM INTO), whatever is being written meanwhile. The copy is then opened on its own and checked: its
// pages (integrity_check) and that the secret key in use opens it. The key itself is never in the copy: tokens and
// secrets stay sealed with it, so the copy is no use without the key, and the key is kept apart.
export function backup({ store, box, dbPath, dest }) {
  const to = resolve(String(dest ?? ""));
  if (!dest) throw new Error("say where to write the copy: node src/cli.js backup /data/backup.sqlite");
  if (dbPath && resolve(dbPath) === to) throw new Error("the copy cannot be the database itself");
  if (existsSync(to)) throw new Error(`${to} already exists: choose a new name, or delete the old copy first`);
  if (!existsSync(dirname(to))) throw new Error(`the folder ${dirname(to)} does not exist`);
  store.backup(to);
  const copy = new DatabaseSync(to, { readOnly: true });
  try {
    const integrity = copy.prepare("PRAGMA integrity_check").all().map((r) => Object.values(r)[0]).join("; ");
    const check = copy.prepare(`SELECT value FROM settings WHERE key = 'key_check'`).get()?.value ?? null;
    return { path: to, bytes: statSync(to).size, integrity, opens: check !== null && box.tryOpen(check) === "replybits" };
  } finally {
    copy.close();
  }
}

// The key, written apart from the copy, readable by its owner only: only when asked for (--with-key).
export function writeKey(path, key) {
  const to = resolve(String(path));
  writeFileSync(to, `${key}\n`, { mode: 0o600, flag: "wx" });
  return to;
}

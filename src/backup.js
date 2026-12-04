import { existsSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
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

// Before a release changes the tables of an existing database: a copy of it as it was, next to it, named after the
// schema it goes to and the time ("replybits.pre-schema-1-2026-12-04T10-00-00Z.sqlite"). Only the newest `keep` stay.
// Restoring one means putting it back in place of the database, with the release that wrote it.
export function copyBeforeMigration(db, dbPath, { from, to, keep = 3, now = Date.now() }) {
  const dir = dirname(resolve(dbPath));
  const base = basename(dbPath).replace(/\.sqlite$/, "");
  const stamp = new Date(now).toISOString().replace(/\.\d+Z$/, "Z").replaceAll(":", "-");
  const prefix = `${base}.pre-schema-`;
  let dest = join(dir, `${prefix}${to}-${stamp}.sqlite`);
  for (let i = 2; existsSync(dest); i++) dest = join(dir, `${prefix}${to}-${stamp}-${i}.sqlite`);
  db.prepare("VACUUM INTO ?").run(dest);
  const copies = readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith(".sqlite"))
    .map((f) => ({ f, at: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.at - a.at || b.f.localeCompare(a.f));
  for (const { f } of copies.slice(keep)) unlinkSync(join(dir, f));
  return { path: dest, from, to };
}

// Makes a database the way an earlier release wrote it, for test/migrations.test.js. Run once per release, from a copy
// of that release's code (nothing here is run by the tests):
//
//   mkdir -p /tmp/rb-1.2.0 && git archive v1.2.0 src package.json | tar -x -C /tmp/rb-1.2.0
//   node scripts/migration-fixture.js /tmp/rb-1.2.0 test/fixtures/1.2.0.sqlite
//
// The release's own code writes everything: a panel user, a Meta app, an account with a sealed token, two rules, a
// comment that was answered and, when the release has an inbox, a message. The key is the one the tests use.
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

export const FIXTURE_KEY = "fixture-secret-key-0123456789abcdef0123456789";
export const FIXTURE_ACCOUNT = "17841400000000099";
const [from, out] = process.argv.slice(2);
if (!from || !out) throw new Error("usage: node scripts/migration-fixture.js <release folder> <out.sqlite>");
if (existsSync(out)) throw new Error(`${out} already exists`);

const { loadConfig } = await import(pathToFileURL(join(resolve(from), "src/config.js")));
const { createApp } = await import(pathToFileURL(join(resolve(from), "src/app.js")));
const dataDir = mkdtempSync(join(tmpdir(), "rb-fixture-"));
const config = loadConfig({
  META_APP_ID: "123456",
  META_APP_SECRET: "fixture-app-secret-0123456789",
  META_VERIFY_TOKEN: "fixture-verify-token-0123",
  IG_ACCESS_TOKEN: "IGfixtureTOKENabcdefghijklmnopqrstuvwxyz0123456789",
  IG_ACCOUNT_ID: FIXTURE_ACCOUNT,
  PUBLIC_URL: "https://dm.example.test",
  PANEL_PASSWORD: "fixture-password-123",
  REPLYBITS_SECRET_KEY: FIXTURE_KEY,
  DATA_DIR: dataDir,
  RULES_FILE: "",
  DRY_RUN: "true",
});
let t = Date.UTC(2026, 9, 1, 12);
const now = () => t;
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const fetch = async () => json({ id: "x", recipient_id: "6000000000000001", message_id: "mid-1" });
const app = createApp({ config, fetch, now, write: () => {}, dbPath: resolve(out), sleep: async () => {} });
const { store } = app;
const rules = [
  { name: "demo", keywords: ["DEMO"], media_id: "all", dm_text: "Hola. Tu demo: https://example.test/demo" },
  { name: "guia", keywords: ["GUIA"], media_id: "all", dm_text: "La guía: https://example.test/guia", cooldown_days: 30 },
];
const { importRules } = await import(pathToFileURL(join(resolve(from), "src/rules.js")));
importRules(store, { rules }, now());
const payload = { object: "instagram", entry: [{ id: FIXTURE_ACCOUNT, time: 1, changes: [{ field: "comments", value: { id: "fixture-c1", text: "DEMO", from: { id: "6000000000000001", username: "ana" }, media: { id: "MEDIA_1" } } }] }] };
app.processor.ingest(payload, { appId: app.apps?.list?.()[0]?.id ?? null });
await app.processor.tick();
if (app.inbox) {
  t += 60_000;
  app.inbox.ingest({ object: "instagram", entry: [{ id: FIXTURE_ACCOUNT, time: 1, messaging: [{ sender: { id: "6000000000000001" }, recipient: { id: FIXTURE_ACCOUNT }, timestamp: t, message: { mid: "fixture-m1", text: "hola" } }] }] });
}
store.close();
rmSync(dataDir, { recursive: true, force: true });
console.log(`written ${out}`);

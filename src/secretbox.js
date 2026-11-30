import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PREFIX = "enc:v1:";
export const MIN_KEY = 32;

// The master key. REPLYBITS_SECRET_KEY when it is set, else a key made once and kept next to the database
// (data/.secret_key, mode 600). With the key in the same folder a copy of the folder still opens every secret, so
// the panel says so and the docs tell how to move it to the environment.
export function loadMasterKey({ secretKey = "", dataDir = null } = {}) {
  if (secretKey) {
    if (secretKey.length < MIN_KEY) throw new Error(`REPLYBITS_SECRET_KEY must have at least ${MIN_KEY} characters (openssl rand -base64 32)`);
    return { key: secretKey, source: "env" };
  }
  if (!dataDir) throw new Error("REPLYBITS_SECRET_KEY is not set and there is no data folder to keep a generated key in");
  const file = join(dataDir, ".secret_key");
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString("base64url") + "\n", { mode: 0o600, flag: "wx" });
  try {
    chmodSync(file, 0o600);
  } catch {
    // a volume that does not keep modes: nothing else to do
  }
  const key = readFileSync(file, "utf8").trim();
  if (key.length < MIN_KEY) throw new Error(`${file} does not hold a valid key`);
  return { key, source: "file" };
}

// AES-256-GCM with a fresh nonce per value. `derive(purpose)` gives independent keys for signing (sessions, forms,
// login states), so no key is used for two things.
export function createBox(master) {
  const sub = (info) => Buffer.from(hkdfSync("sha256", Buffer.from(String(master)), Buffer.from("replybits"), Buffer.from(info), 32));
  const isSealed = (v) => typeof v === "string" && v.startsWith(PREFIX);
  const sealWith = (key) => (text) => {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    const body = Buffer.concat([c.update(String(text), "utf8"), c.final()]);
    return PREFIX + Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
  };
  // Throws when the value was sealed with another key or was changed.
  const openWith = (key) => (value) => {
    if (!isSealed(value)) return value;
    const buf = Buffer.from(value.slice(PREFIX.length), "base64url");
    if (buf.length < 28) throw new Error("not a sealed value");
    const d = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
  };
  const key = sub("secretbox");
  const seal = sealWith(key);
  const open = openWith(key);
  return {
    isSealed,
    seal: (text) => (text == null || text === "" ? text : seal(text)),
    open,
    // null instead of an error, for a value that may come from another key.
    tryOpen(value) {
      try {
        return open(value);
      } catch {
        return null;
      }
    },
    derive: (purpose) => sub(`derive:${purpose}`),
    // A box of its own for one kind of data (its own key from the master key): what it seals, only it opens.
    sealer(purpose) {
      const k = sub(`seal:${purpose}`);
      const sealIt = sealWith(k);
      const openIt = openWith(k);
      return {
        seal: (text) => (text == null || text === "" ? text : sealIt(text)),
        tryOpen(value) {
          try {
            return openIt(value);
          } catch {
            return null;
          }
        },
      };
    },
    mac: (purpose, data) => createHmac("sha256", sub(`derive:${purpose}`)).update(String(data)).digest("base64url"),
  };
}

// The last characters of a secret, to tell which one is stored without showing it.
export const hint = (value) => (value && String(value).length >= 12 ? `…${String(value).slice(-4)}` : "…");

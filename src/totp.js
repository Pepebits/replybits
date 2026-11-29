import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Time-based one-time passwords (RFC 6238): HMAC-SHA1, 6 digits, 30 seconds, as every authenticator app expects.
export const STEP = 30;
export const DIGITS = 6;
const WINDOW = 1; // one step before and after, for clocks that are a little off
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf) {
  let bits = "";
  for (const b of buf) bits += b.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i < bits.length; i += 5) out += ALPHABET[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  return out;
}
export function base32Decode(text) {
  let bits = "";
  for (const c of String(text).toUpperCase().replace(/[\s=-]/g, "")) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) throw new Error("not base32");
    bits += v.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

export const newSecret = () => base32Encode(randomBytes(20));

export function codeAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS).padStart(DIGITS, "0");
}

// The step the code belongs to, or null. A step at or before `lastStep` is refused, so a code works once.
export function verify(secret, code, lastStep = 0, nowMs = Date.now()) {
  const digits = String(code ?? "").replace(/\D/g, "");
  if (digits.length !== DIGITS) return null;
  const current = Math.floor(nowMs / 1000 / STEP);
  let hit = null;
  for (let step = current - WINDOW; step <= current + WINDOW; step++) {
    const same = timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(digits));
    if (same && step > lastStep && hit === null) hit = step;
  }
  return hit;
}

// What the QR code holds. Authenticator apps read the account name and the issuer from it.
export const uri = (secret, account, issuer = "ReplyBits") => `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP}`;

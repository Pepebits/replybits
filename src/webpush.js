import { createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from "node:crypto";

// Web Push with node:crypto alone: the server's identity (VAPID, RFC 8292) and the message's encryption (RFC 8291,
// "aes128gcm" of RFC 8188). The push service only ever sees ciphertext; the browser that subscribed decrypts it.

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const unb64u = (s) => Buffer.from(String(s), "base64url");

// ---------- VAPID ----------
// A new P-256 key pair as JWK (the private one, which holds the public x and y too).
export function newVapidKey() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d };
}
// The public key as the browser wants it (applicationServerKey): the uncompressed point, base64url.
export const vapidPublicKey = (jwk) => b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)]));

// The signed token for one push service: ES256 over header.claims, `aud` the service's origin, valid 12 hours.
// `subject`: a mailto: or https: address the push service may contact.
export function vapidJwt({ jwk, audience, subject, now = Date.now() }) {
  const header = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64u(JSON.stringify({ aud: audience, exp: Math.floor(now / 1000) + 12 * 60 * 60, sub: subject }));
  const data = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(data), { key: createPrivateKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" });
  return `${data}.${b64u(signature)}`;
}
export const vapidHeader = (opts) => `vapid t=${vapidJwt(opts)}, k=${vapidPublicKey(opts.jwk)}`;

// ---------- RFC 8291 ----------
const RECORD_SIZE = 4096;
// The browser's keys from its subscription: p256dh (its public key, 65 bytes) and auth (16 bytes), base64url.
export function validKeys(p256dh, auth) {
  try {
    const pub = unb64u(p256dh);
    const secret = unb64u(auth);
    if (pub.length !== 65 || pub[0] !== 4 || secret.length !== 16) return false;
    const probe = createECDH("prime256v1");
    probe.generateKeys();
    probe.computeSecret(pub); // throws when it is not a point of the curve
    return true;
  } catch {
    return false;
  }
}

// One message, encrypted for one subscription: the body to POST with Content-Encoding: aes128gcm. `salt` and
// `serverPrivate` are for the RFC's test vector only; a real message gets fresh ones every time.
export function encrypt({ p256dh, auth, plaintext, salt = randomBytes(16), serverPrivate = null }) {
  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  const ecdh = createECDH("prime256v1");
  if (serverPrivate) ecdh.setPrivateKey(unb64u(serverPrivate));
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  // IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info" || 0x00 || ua_public || as_public, 32)
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  // One record: the text, then the delimiter 0x02 of the last record.
  const body = Buffer.concat([Buffer.from(plaintext), Buffer.from([2])]);
  if (body.length + 16 > RECORD_SIZE) throw new Error("push message too long");
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const sealed = Buffer.concat([cipher.update(body), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  Buffer.from(salt).copy(head, 0);
  head.writeUInt32BE(RECORD_SIZE, 16);
  head.writeUInt8(asPublic.length, 20);
  return Buffer.concat([head, asPublic, sealed]);
}

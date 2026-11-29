import { createHmac, timingSafeEqual } from "node:crypto";

export const sign = (secret, rawBody) => "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");

// X-Hub-Signature-256: "sha256=<hex>", HMAC-SHA256 of the raw request body with the app secret.
export function verifySignature(secret, rawBody, header) {
  if (!secret || typeof header !== "string" || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(sign(secret, rawBody));
  const got = Buffer.from(header);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

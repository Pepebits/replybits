import { randomBytes } from "node:crypto";

// Counted links. With an automation's "count clicks" on, each link in its private message goes out as
// <PUBLIC_URL>/l/<code>: a random code, one per person and destination, kept in the database with the destination it
// stands for. Opening it counts a click and redirects there. The destination never comes from the request.

// 16 random bytes: 22 characters of base64url. Nobody guesses one.
export const newCode = () => randomBytes(16).toString("base64url");
export const CODE = /^[A-Za-z0-9_-]{22}$/;

// A web address in a message, up to the first space or quote. Punctuation that ends a sentence is not part of it.
const LINK = /https?:\/\/[^\s<>"'`]+/gi;
const TRAIL = /[.,;:!?)\]}»”’]+$/;

// The destination as stored: an http or https address without a user or password, or null.
export function destination(text) {
  try {
    const u = new URL(String(text));
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && u.hostname ? u.href : null;
  } catch {
    return null;
  }
}

// `text` with every link replaced by what `swap(destination)` returns. A link to `ownHost` (the installation itself)
// is left alone.
export function rewriteLinks(text, swap, ownHost = null) {
  return String(text).replace(LINK, (match) => {
    const trail = match.match(TRAIL)?.[0] ?? "";
    const url = destination(match.slice(0, match.length - trail.length));
    if (!url || (ownHost && new URL(url).host === ownHost)) return match;
    return swap(url) + trail;
  });
}

// Link previews and crawlers open links nobody clicked: they are sent on but not counted.
export const isRobot = (userAgent) => !userAgent || /bot|crawl|spider|preview|facebookexternalhit|facebot|meta-external|whatsapp|telegram|slack|discord|curl|wget|python|httpclient|headless/i.test(String(userAgent));

// The address of the link page for a code.
export const linkUrl = (publicUrl, code) => `${publicUrl}/l/${code}`;

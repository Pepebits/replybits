import { createHash } from "node:crypto";

// The "messages", "message_echoes", "messaging_seen" and "messaging_postbacks" webhooks, as Instagram sends them:
// { object: "instagram", entry: [{ id: "<account id>", time, messaging: [{ sender: { id }, recipient: { id },
//   timestamp, message: { mid, text, attachments: [{ type, payload: { url } }], is_echo, is_deleted,
//   is_unsupported, reply_to: { story: { id, url } }, quick_reply: { payload } } | read: { mid } |
//   postback: { mid, title, payload } }] }]
// An echo is a message the account itself sent: sender and recipient are the other way round.

export const MAX_TEXT = 2000; // Instagram allows 1000 bytes; anything longer than this is cut
const MAX_EVENTS = 1000; // Meta sends at most 1000 updates in one delivery
const ID = /^[0-9]{1,32}$/;
const MID = /^[\w.:=+/-]{1,300}$/;

// What a message holds when it is not text. Media itself is never stored: Meta's addresses expire.
const KINDS = new Map(Object.entries({
  image: "photo",
  audio: "audio",
  video: "video",
  file: "file",
  share: "post",
  ig_post: "post",
  media: "post",
  ig_reel: "reel",
  reel: "reel",
  story_mention: "story_mention",
  story: "story_mention",
  ig_story: "story_mention",
}));

const clip = (text) => (typeof text === "string" && text ? text.slice(0, MAX_TEXT) : null);
// Meta's times are milliseconds. One that is missing or far from now is now.
const timeOf = (ts, now) => {
  const n = Number(ts);
  // Never in the future: a time ahead of ours would keep the 24-hour window open longer than Instagram does.
  return Number.isFinite(n) && n <= now && now - n < 7 * 24 * 60 * 60 * 1000 ? n : now;
};

// Each usable event of a delivery, or nothing for what this service does not handle. Every id is checked; text is
// cut to MAX_TEXT. { type: "message" | "echo" | "deleted" | "seen" | "postback", accountId, userId, mid, kind, text, at }
export function parseMessaging(payload, now = Date.now()) {
  const out = [];
  if (payload?.object !== "instagram" || !Array.isArray(payload.entry)) return out;
  for (const entry of payload.entry) {
    for (const ev of Array.isArray(entry?.messaging) ? entry.messaging : []) {
      if (out.length >= MAX_EVENTS) return out;
      const from = String(ev?.sender?.id ?? "");
      const to = String(ev?.recipient?.id ?? "");
      if (!ID.test(from) || !ID.test(to)) continue;
      const at = timeOf(ev.timestamp, now);
      const m = ev.message;
      if (m && typeof m === "object") {
        const mid = String(m.mid ?? "");
        if (!MID.test(mid)) continue;
        const echo = m.is_echo === true;
        const accountId = echo ? from : to;
        const userId = echo ? to : from;
        if (m.is_deleted === true) {
          out.push({ type: "deleted", accountId, userId, mid, at });
          continue;
        }
        let kind = "text";
        const first = Array.isArray(m.attachments) ? m.attachments[0] : null;
        if (m.is_unsupported === true) kind = "unsupported";
        else if (m.reply_to?.story) kind = "story_reply";
        else if (first) kind = KINDS.get(String(first.type)) ?? "other";
        const text = clip(m.text);
        if (kind === "text" && !text) continue;
        out.push({ type: echo ? "echo" : "message", accountId, userId, mid, kind, text, at });
        continue;
      }
      if (ev.read && typeof ev.read === "object") {
        const mid = ev.read.mid == null ? null : String(ev.read.mid);
        if (mid !== null && !MID.test(mid)) continue;
        out.push({ type: "seen", accountId: to, userId: from, mid, at });
        continue;
      }
      if (ev.postback && typeof ev.postback === "object") {
        // Without Meta's id, one made from what identifies the tap, so a second delivery is still the same one.
        const given = String(ev.postback.mid ?? "");
        const mid = MID.test(given) ? given : `pb-${createHash("sha256").update(JSON.stringify([from, to, ev.timestamp ?? null, ev.postback.title ?? null, ev.postback.payload ?? null])).digest("base64url").slice(0, 32)}`;
        out.push({ type: "postback", accountId: to, userId: from, mid, kind: "postback", text: clip(ev.postback.title) ?? clip(ev.postback.payload), payload: typeof ev.postback.payload === "string" ? ev.postback.payload.slice(0, 1000) : null, at });
      }
    }
  }
  return out;
}

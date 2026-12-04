// The "comments" webhook:
// { object: "instagram", entry: [{ id: "<account id>", changes: [{ field: "comments",
//   value: { id | comment_id, text, from: { id, username }, media: { id } } }] }] }
// A Unified login app names the comment "comment_id". An older Instagram login app names it "id".
// `entry.id` says which of the connected accounts the comment belongs to.
// The "live_comments" webhook is the same, with field "live_comments": a comment on a live video of the account. It
// comes with `trigger: "live_comment"`, a comment with `trigger: "comment"`.
// https://developers.facebook.com/documentation/instagram-platform/webhooks/examples
export function parseComments(payload) {
  const out = [];
  if (payload?.object !== "instagram" || !Array.isArray(payload.entry)) return out;
  for (const entry of payload.entry) {
    const accountId = entry?.id == null ? null : String(entry.id);
    for (const ch of entry?.changes ?? []) {
      const v = ch?.value;
      const id = v?.id ?? v?.comment_id;
      const live = ch?.field === "live_comments";
      if ((ch?.field !== "comments" && !live) || !id || !v?.from?.id || typeof v.text !== "string" || !v.text) continue;
      const userId = String(v.from.id);
      out.push({
        trigger: live ? "live_comment" : "comment",
        accountId,
        commentId: String(id),
        userId,
        username: v.from.username ?? null,
        mediaId: v.media?.id ? String(v.media.id) : null,
        text: v.text,
        // The account's own comments, which includes our public replies.
        own: userId === accountId,
      });
    }
  }
  return out;
}

// The "mentions" webhook: another account mentioned this one in a post (`media_id` only) or in a comment
// (`comment_id` and the `media_id` it is under). Meta's example carries nothing else: no author, no text. Both are
// read when they come (as a comment's `from` and `text`), never needed.
// { object: "instagram", entry: [{ id: "<account id>", changes: [{ field: "mentions",
//   value: { media_id, comment_id? } }] }] }
// https://developers.facebook.com/documentation/instagram-platform/webhooks/examples
const MENTION_ID = /^[0-9]{1,32}$/;
export function parseMentions(payload) {
  const out = [];
  if (payload?.object !== "instagram" || !Array.isArray(payload.entry)) return out;
  for (const entry of payload.entry) {
    const accountId = entry?.id == null ? null : String(entry.id);
    for (const ch of entry?.changes ?? []) {
      const v = ch?.value;
      if (ch?.field !== "mentions" || !v || typeof v !== "object") continue;
      const mediaId = MENTION_ID.test(String(v.media_id ?? "")) ? String(v.media_id) : null;
      const commentId = MENTION_ID.test(String(v.comment_id ?? "")) ? String(v.comment_id) : null;
      if (!mediaId && !commentId) continue;
      const userId = MENTION_ID.test(String(v.from?.id ?? "")) ? String(v.from.id) : null;
      out.push({
        trigger: "mention",
        accountId,
        mediaId,
        commentId,
        userId,
        username: typeof v.from?.username === "string" ? v.from.username.slice(0, 64) : null,
        text: typeof v.text === "string" ? v.text.slice(0, 2200) : null,
        own: userId !== null && userId === accountId,
      });
    }
  }
  return out;
}

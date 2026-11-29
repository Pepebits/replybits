// The "comments" webhook:
// { object: "instagram", entry: [{ id: "<account id>", changes: [{ field: "comments",
//   value: { id | comment_id, text, from: { id, username }, media: { id } } }] }] }
// A Unified login app names the comment "comment_id". An older Instagram login app names it "id".
// `entry.id` says which of the connected accounts the comment belongs to.
export function parseComments(payload) {
  const out = [];
  if (payload?.object !== "instagram" || !Array.isArray(payload.entry)) return out;
  for (const entry of payload.entry) {
    const accountId = entry?.id == null ? null : String(entry.id);
    for (const ch of entry?.changes ?? []) {
      const v = ch?.value;
      const id = v?.id ?? v?.comment_id;
      if (ch?.field !== "comments" || !id || !v?.from?.id || typeof v.text !== "string" || !v.text) continue;
      const userId = String(v.from.id);
      out.push({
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

// Sends a fake, correctly signed "comments" webhook to a local instance. For trying DRY_RUN without Meta.
//   node --env-file=.env scripts/fake-comment.js "quiero la demo" [media_id] [user_id] [username]
// The account is IG_ACCOUNT_ID, or the made-up id below: it has to be one the service knows.
import { sign } from "../src/signature.js";

const [text = "DEMO", mediaId = "17900000000000001", userId = "1000000000000001", username = "test_customer"] = process.argv.slice(2);
const secret = process.env.META_APP_SECRET;
if (!secret) {
  console.error("META_APP_SECRET is missing (run it with node --env-file=.env ...)");
  process.exit(1);
}
const url = `http://127.0.0.1:${process.env.PORT || 8787}/webhook`;
const body = JSON.stringify({
  object: "instagram",
  entry: [
    {
      id: process.env.IG_ACCOUNT_ID || "17841400000000000",
      time: Math.floor(Date.now() / 1000),
      changes: [{ field: "comments", value: { id: `fake_${Date.now()}`, text, from: { id: userId, username }, media: { id: mediaId } } }],
    },
  ],
});
const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sign(secret, body) }, body });
console.log(res.status, await res.text());

// A local receiver for the outgoing notification, to try it without a real one:
//   NOTIFY_WEBHOOK_SECRET=... node scripts/notify-receiver.js [port]
// It checks the signature the way your own receiver should, and prints each delivery.
import { createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";

const secret = process.env.NOTIFY_WEBHOOK_SECRET;
if (!secret) {
  console.error("NOTIFY_WEBHOOK_SECRET is missing");
  process.exit(1);
}
const port = Number(process.argv[2] || 8788);
const MAX_AGE_S = 5 * 60;

createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const ts = String(req.headers["x-replybits-timestamp"] ?? "");
    const got = Buffer.from(String(req.headers["x-replybits-signature"] ?? ""));
    const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex"));
    const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < MAX_AGE_S;
    const ok = fresh && got.length === expected.length && timingSafeEqual(got, expected);
    console.log(JSON.stringify({ signature: ok ? "valid" : "INVALID", event: req.headers["x-replybits-event"], delivery: req.headers["x-replybits-delivery"], body: ok ? JSON.parse(body) : null }));
    res.writeHead(ok ? 204 : 401).end();
  });
}).listen(port, "127.0.0.1", () => console.log(`listening on http://127.0.0.1:${port}`));

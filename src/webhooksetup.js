import { APP_FIELDS, APP_FIELDS_MESSAGES, FIELDS } from "./inbox.js";

// The app's webhook, set and checked through Meta's API with the app's own token: what `cli.js set-webhook` and the
// button in Ajustes → Apps de Meta both do.
//
// message_echoes (the account's own messages, also the ones typed in the Instagram app) is asked for first, but Meta
// does not let every app type subscribe it: seen in production, an app made for Instagram API with Instagram login
// refuses it. The fields are then tried without it, and without reactions and edits after that.
export const ECHOES = "message_echoes";
const without = (list, name) => list.split(",").filter((f) => f !== name).join(",");
export const CANDIDATES = [APP_FIELDS, without(APP_FIELDS, ECHOES), without(APP_FIELDS_MESSAGES, ECHOES)];
// What the service needs from the app to work fully: the fields an account is subscribed to.
export const NEEDED = FIELDS.split(",");

export const callbackUrl = (publicUrl) => (publicUrl ? `${publicUrl}/webhook` : null);

// { ok: true, fields, refused: [{ fields, error }] } or { ok: false, refused }. `redact` takes secrets out of Meta's
// words before they are kept or shown.
export async function configureWebhook({ meta, app, publicUrl, redact = (s) => s }) {
  if (!publicUrl) return { ok: false, reason: "no_public_url", refused: [] };
  const refused = [];
  for (const fields of CANDIDATES) {
    try {
      await meta.setAppWebhook({ appId: app.app_id, appSecret: app.app_secret, callbackUrl: callbackUrl(publicUrl), verifyToken: app.verify_token, fields });
      return { ok: true, fields, refused };
    } catch (e) {
      refused.push({ fields, error: redact(String(e.message ?? e)).slice(0, 300) });
    }
  }
  return { ok: false, reason: "refused", refused };
}

// What Meta has for the app now: { ok: true, callbackUrl, sameUrl, active, fields, missing, echoes } or { ok: false,
// error }. `missing`: needed fields not switched on. `echoes`: whether message_echoes is on.
export async function checkWebhook({ meta, app, publicUrl, redact = (s) => s }) {
  try {
    const subs = await meta.appSubscriptions({ appId: app.app_id, appSecret: app.app_secret });
    const ig = subs.find((s) => s.object === "instagram") ?? null;
    const fields = ig?.fields ?? [];
    return {
      ok: true,
      found: Boolean(ig),
      callbackUrl: ig?.callbackUrl ?? null,
      sameUrl: Boolean(ig?.callbackUrl) && ig.callbackUrl === callbackUrl(publicUrl),
      active: Boolean(ig?.active),
      fields,
      missing: NEEDED.filter((f) => !fields.includes(f)),
      echoes: fields.includes(ECHOES),
    };
  } catch (e) {
    return { ok: false, error: redact(String(e.message ?? e)).slice(0, 300) };
  }
}

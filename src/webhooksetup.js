import { APP_FIELDS, APP_FIELDS_MESSAGES, EXTRA_FIELDS, FIELDS, nextFieldSet, refusedField } from "./inbox.js";

// The app's webhook, set and checked through Meta's API with the app's own token: what `cli.js set-webhook` and the
// button in Ajustes → Apps de Meta both do.
//
// message_echoes (the account's own messages, also the ones typed in the Instagram app) is asked for first, but Meta
// does not let every app type subscribe it: seen in production, an app made for Instagram API with Instagram login
// refuses it. The fields are then tried without it, and without reactions and edits after that. At each of those, with
// both extra fields (live_comments, mentions), with one of them, then with none: one Meta refuses never takes the
// other away.
export const ECHOES = "message_echoes";
const without = (list, ...names) => list.split(",").filter((f) => !names.includes(f)).join(",");
const extraSets = [[], ["mentions"], ["live_comments"], EXTRA_FIELDS];
export const CANDIDATES = [APP_FIELDS, without(APP_FIELDS, ECHOES), without(APP_FIELDS_MESSAGES, ECHOES)].flatMap((list) => extraSets.map((drop) => without(list, ...drop)));
// What the service needs from the app to work fully: the fields an account is subscribed to. The extra fields are
// only needed by the automations of those triggers: missing, they are listed apart.
export const NEEDED = FIELDS.split(",");
export const CORE = NEEDED.filter((f) => !EXTRA_FIELDS.includes(f));

export const callbackUrl = (publicUrl) => (publicUrl ? `${publicUrl}/webhook` : null);

// { ok: true, fields, refused: [{ fields, error }] } or { ok: false, refused }. `redact` takes secrets out of Meta's
// words before they are kept or shown.
export async function configureWebhook({ meta, app, publicUrl, redact = (s) => s }) {
  if (!publicUrl) return { ok: false, reason: "no_public_url", refused: [] };
  const refused = [];
  // A refusal that names a field skips every candidate with it.
  const tried = new Set();
  const named = new Set();
  for (let fields = CANDIDATES[0]; fields; fields = nextFieldSet(CANDIDATES, tried, named)) {
    tried.add(fields);
    try {
      await meta.setAppWebhook({ appId: app.app_id, appSecret: app.app_secret, callbackUrl: callbackUrl(publicUrl), verifyToken: app.verify_token, fields });
      return { ok: true, fields, refused };
    } catch (e) {
      const error = redact(String(e.message ?? e)).slice(0, 300);
      refused.push({ fields, error });
      const name = refusedField(fields, error);
      if (name && name !== "comments") named.add(name);
    }
  }
  return { ok: false, reason: "refused", refused };
}

// What Meta has for the app now: { ok: true, callbackUrl, sameUrl, active, fields, missing, extrasMissing, echoes } or
// { ok: false, error }. `missing`: needed fields not switched on. `echoes`: whether message_echoes is on.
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
      missing: CORE.filter((f) => !fields.includes(f)),
      // The extra fields not switched on: automations for live videos or mentions never go off without them.
      extrasMissing: EXTRA_FIELDS.filter((f) => !fields.includes(f)),
      echoes: fields.includes(ECHOES),
    };
  } catch (e) {
    return { ok: false, error: redact(String(e.message ?? e)).slice(0, 300) };
  }
}

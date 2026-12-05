// What a refusal from Meta means, in a word the panel can explain in plain language (strings: `causes`). Read from the
// error (a MetaError) or from the text it left in the log ("instagram 403 code 200: (#200) ..."). null when the reason
// is not one of those known; the panel then shows Meta's own text only.
export const CAUSES = ["token_invalid", "blocked", "messaging_disabled", "personal_account", "rate_limit", "hourly_cap", "throttled", "window", "not_found", "unavailable", "private_reply_refused"];

// Meta's words when it refuses a private reply to a comment that does not allow one (a mention on another account's
// post), in Spanish as seen in production and in English as assumed. Read with code 100 only (meta.js:
// privateReplyRefused).
export const PRIVATE_REPLY_REFUSED = /\bnot (a )?valid for (a )?private repl(y|ies)\b|no es v[aá]lido para (una )?respuesta privada/i;

// An Instagram account that is personal, not professional (business or creator): the API does not take it. Meta does
// not document one error for it; this is read from its words ("is not an Instagram Business account", "professional
// account", "business or creator") and from subcode 2207050 (seen named for it outside Meta's docs). Assumed until a
// real personal account is tried.
export const personalAccount = (text, subcode = null) => subcode === 2207050 || /not an? (instagram )?(business|professional)( or creator)? account|(switch|convert)[^.]{0,40}professional account|personal (instagram )?account|business or creator account/i.test(String(text ?? ""));

export function causeOf(err) {
  if (!err) return null;
  const text = String(err.message ?? err);
  const code = err.code ?? Number(text.match(/\bcode (\d+)\b/)?.[1] ?? NaN);
  const subcode = err.subcode ?? null;
  if (code === 190) return "token_invalid";
  if (code === 368) return "blocked";
  if (personalAccount(text, subcode)) return "personal_account";
  // Seen in production: the account turned off "Allow access to messages" (Connected tools) in the Instagram app.
  if (code === 200 && /disabled access to Instagram Direct Messaging/i.test(text)) return "messaging_disabled";
  if (code === 613 || subcode === 2534040) return "hourly_cap";
  if ([4, 17, 32, 80002, 80006].includes(code) || err.status === 429 || /^instagram 429\b/.test(text)) return "rate_limit";
  if (/thread does not exist/i.test(text)) return "throttled";
  if (code === 10 || subcode === 2018278 || /outside of allowed window/i.test(text)) return "window";
  if (code === 551 || /isn't available right now|not available right now/i.test(text)) return "unavailable";
  if (code === 100 && PRIVATE_REPLY_REFUSED.test(text)) return "private_reply_refused";
  if (code === 100 && /does not exist|cannot be loaded|unsupported get request/i.test(text)) return "not_found";
  return null;
}

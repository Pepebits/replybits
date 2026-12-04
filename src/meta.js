// The few Meta calls this service needs.
//
// Two kinds of token reach the same API:
// - Unified login (every Meta app created since late October 2026): a Facebook token ("EAA..."), used on
//   graph.facebook.com with the account's own id in the path. It has no refresh call.
// - Instagram login (older apps): an Instagram token ("IG..."), used on graph.instagram.com with "me". It lasts
//   60 days and is renewed with refresh_access_token.

export const isUnifiedToken = (token) => String(token ?? "").startsWith("EAA");

export class MetaError extends Error {
  // `raw`: the start of an answer that was not Meta's JSON (a proxy's page), to learn from in the log.
  constructor(status, error, raw = null) {
    const page = raw ? String(raw).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) : "";
    super(`instagram ${status}${error?.code ? ` code ${error.code}` : ""}: ${error?.message ?? (page ? `request failed (${page})` : "request failed")}`);
    this.status = status;
    this.code = error?.code ?? null;
    this.subcode = error?.error_subcode ?? null;
  }
}

// What to do with a failed private reply or message:
// - "auth":      the token is invalid or expired (code 190). Nothing sends until it is replaced.
// - "blocked":   Meta blocked the account for a while (368, a policy block). Stop every call for an hour.
// - "hold":      a rate limit for the app or the account (4, 17, 32, 80002, 80006, or an HTTP 429). Stop every call for
//                a while.
// - "throttled": too many new conversations lately ("thread does not exist"). Wait an hour for this one.
// - "retry":     the hourly cap on private replies (613, subcode 2534040), a timeout (408), a 5xx, Meta's own transient
//                errors (1, 2) or a network problem.
// - "unclear":   a 4xx without Meta's error in it (a proxy's page, a limit Meta has not documented). Tried again a few
//                times only.
// - "fatal":     anything else Meta refused (comment deleted, already answered, too old). Never retried.
// Whether a retry may send a message twice is not decided here: see mayHaveArrived.
export function classify(err) {
  if (!(err instanceof MetaError)) return "retry"; // fetch failed, timeout
  if (err.code === 190) return "auth";
  if (err.code === 368) return "blocked";
  if (err.subcode === 2534040 || err.code === 613) return "retry";
  if ([4, 17, 32, 80002, 80006].includes(err.code) || err.status === 429) return "hold";
  if (/thread does not exist/i.test(err.message)) return "throttled";
  if (err.status === 408 || err.status >= 500 || err.code === 1 || err.code === 2) return "retry";
  if (err.code == null && err.status >= 400) return "unclear";
  return "fatal";
}

// Whether an ordinary message may have reached the person although the send failed: no answer at all (a timeout, a
// dropped connection), or a 5xx that is not Meta's own error (a gateway that gave up while Meta may have taken it).
// Such a message is never sent again. A private reply to a comment is not judged by this: Meta refuses a second one.
export const mayHaveArrived = (err) => !(err instanceof MetaError) || (err.code == null && err.status >= 500);

// Whether Meta refused a message because of its human agent tag: the app does not have the Human Agent feature
// approved, or Instagram does not take the tag. Meta does not document the exact error for Instagram, so this is
// read from what it says: permission errors (10, 200, 230), subcode 2018278 (outside the allowed window), or a
// message that names the tag. Assumed, to be checked against a real refusal.
export function tagRefused(err) {
  if (!(err instanceof MetaError) || err.status >= 500) return false;
  if ([10, 200, 230].includes(err.code) || err.subcode === 2018278) return true;
  return /human[ _-]?agent|message tag|\btag\b/i.test(err.message);
}

// A message as the send API takes it. `m`: a text, or { text, buttons: [{ title, url } | { title, payload }] }. With
// buttons it is a button template (1 to 3 buttons, text up to 640 characters): a URL button opens a link, a
// postback button sends its payload back by the messaging_postbacks webhook.
// https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/messaging-api/button-template
export function messageBody(m) {
  if (typeof m === "string" || !m?.buttons?.length) return { text: typeof m === "string" ? m : m.text };
  const buttons = m.buttons.map((b) => (b.url ? { type: "web_url", url: b.url, title: b.title } : { type: "postback", title: b.title, payload: b.payload }));
  return { attachment: { type: "template", payload: { template_type: "button", text: m.text, buttons } } };
}

export function createMeta({ fetch = globalThis.fetch, version = "v26.0", timeoutMs = 15000 } = {}) {
  const FB = `https://graph.facebook.com/${version}`;
  const IG = `https://graph.instagram.com/${version}`;
  const base = (token) => (isUnifiedToken(token) ? FB : IG);
  // A Unified login token names the account in the path. An Instagram login token belongs to one account: "me".
  const me = (token, accountId) => {
    if (!isUnifiedToken(token)) return "/me";
    if (!/^\d+$/.test(String(accountId ?? ""))) throw new Error("the account id is needed with a Unified login token");
    return `/${accountId}`;
  };

  async function call(url, init = {}) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text().catch(() => "");
    let body = {};
    let raw = null;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      raw = text;
    }
    if (!res.ok || body?.error) throw new MetaError(res.status, body?.error, raw);
    return body;
  }
  const auth = (token, json) => ({ Authorization: `Bearer ${token}`, ...(json ? { "Content-Type": "application/json" } : {}) });

  return {
    // Private reply: a DM to whoever left the comment. One per comment, within 7 days of it.
    async privateReply(token, accountId, commentId, text) {
      const body = await call(`${base(token)}${me(token, accountId)}/messages`, {
        method: "POST",
        headers: auth(token, true),
        body: JSON.stringify({ recipient: { comment_id: commentId }, message: messageBody(text) }),
      });
      return { recipientId: body.recipient_id ?? null, messageId: body.message_id ?? null };
    },

    // A message to someone who wrote to the account, inside the 24-hour window. `recipientId`: their
    // Instagram-scoped id, as the messaging webhook gives it. `tag: "HUMAN_AGENT"`: a reply written by a person,
    // between 24 hours and 7 days after their last message (messaging_type MESSAGE_TAG, as the Send API takes it).
    async sendMessage(token, accountId, recipientId, text, { tag = null } = {}) {
      const body = await call(`${base(token)}${me(token, accountId)}/messages`, {
        method: "POST",
        headers: auth(token, true),
        body: JSON.stringify({ recipient: { id: String(recipientId) }, ...(tag ? { messaging_type: "MESSAGE_TAG", tag } : {}), message: messageBody(text) }),
      });
      return { recipientId: body.recipient_id ?? null, messageId: body.message_id ?? null };
    },

    // The username of someone who wrote to the account. Only works once they have written.
    async userProfile(token, userId) {
      if (!/^\d+$/.test(String(userId))) return null;
      const body = await call(`${base(token)}/${userId}?fields=username`, { headers: auth(token) });
      return typeof body.username === "string" ? body.username.slice(0, 64) : null;
    },

    // The account's latest posts and reels, newest first: [{ id, caption, type, timestamp, permalink }]. Meta documents
    // `caption` and `media_product_type` for Facebook login only; when a token refuses a field, the list is asked again
    // without them. Nothing here is trusted: ids are checked, captions cut, links kept only on instagram.com.
    async recentMedia(token, accountId, limit = 25) {
      const ask = (fields) => call(`${base(token)}${me(token, accountId)}/media?${new URLSearchParams({ fields, limit: String(limit) })}`, { headers: auth(token) });
      let body;
      try {
        body = await ask("id,caption,media_type,media_product_type,timestamp,permalink");
      } catch (e) {
        if (!(e instanceof MetaError) || e.code !== 100) throw e;
        body = await ask("id,media_type,timestamp,permalink");
      }
      const link = (u) => {
        try {
          const url = new URL(String(u));
          return url.protocol === "https:" && /(^|\.)instagram\.com$/.test(url.hostname) ? url.href : null;
        } catch {
          return null;
        }
      };
      return (Array.isArray(body.data) ? body.data : [])
        .filter((m) => /^\d{1,32}$/.test(String(m?.id ?? "")))
        .slice(0, limit)
        .map((m) => ({
          id: String(m.id),
          caption: typeof m.caption === "string" ? m.caption.replace(/\s+/g, " ").trim().slice(0, 140) : null,
          type: m.media_product_type === "REELS" ? "reel" : m.media_type === "VIDEO" ? "video" : m.media_type === "CAROUSEL_ALBUM" ? "carousel" : "image",
          timestamp: Number.isFinite(Date.parse(m.timestamp)) ? Date.parse(m.timestamp) : null,
          permalink: link(m.permalink),
        }));
    },

    // One post's id, owner and publication time: { id, owner, timestamp } or null. `owner` is only given for the
    // account's own posts (Meta's rule), so a post of another account has none. Nothing in the answer is trusted:
    // the id must be the one asked for, the owner digits, the time a date. A short timeout: it runs beside a webhook.
    // https://developers.facebook.com/documentation/instagram-platform/reference/instagram-media
    async mediaInfo(token, mediaId, { timeoutMs: wait = 5000 } = {}) {
      if (!/^\d{1,32}$/.test(String(mediaId ?? ""))) return null;
      const res = await fetch(`${base(token)}/${mediaId}?${new URLSearchParams({ fields: "id,timestamp,owner" })}`, { headers: auth(token), signal: AbortSignal.timeout(wait) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.error) throw new MetaError(res.status, body?.error);
      const owner = String(body?.owner?.id ?? body?.owner ?? "");
      const at = Date.parse(body?.timestamp);
      if (String(body?.id ?? "") !== String(mediaId) || !Number.isFinite(at)) return null;
      return { id: String(mediaId), owner: /^\d{1,32}$/.test(owner) ? owner : null, timestamp: at };
    },

    // One comment's author, text and post: { id, userId, username, text, mediaId } or null. For a mention in a comment,
    // whose webhook names no author. Meta documents `from` on a comment of the account's own posts; a comment on
    // another account's post may not be readable with this token (assumed until tried with a real mention): then the
    // answer is an error or has no author, and the mention is left unanswered. Nothing in the answer is trusted. A short
    // timeout: it runs beside a webhook.
    // https://developers.facebook.com/documentation/instagram-platform/reference/instagram-comment
    async commentInfo(token, commentId, { timeoutMs: wait = 5000 } = {}) {
      if (!/^\d{1,32}$/.test(String(commentId ?? ""))) return null;
      const res = await fetch(`${base(token)}/${commentId}?${new URLSearchParams({ fields: "id,text,from,username,media" })}`, { headers: auth(token), signal: AbortSignal.timeout(wait) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.error) throw new MetaError(res.status, body?.error);
      if (String(body?.id ?? "") !== String(commentId)) return null;
      const userId = String(body?.from?.id ?? "");
      const username = body?.from?.username ?? body?.username;
      const mediaId = String(body?.media?.id ?? "");
      return {
        id: String(commentId),
        userId: /^\d{1,32}$/.test(userId) ? userId : null,
        username: typeof username === "string" && /^[A-Za-z0-9._]{1,30}$/.test(username) ? username : null,
        text: typeof body?.text === "string" ? body.text.slice(0, 2200) : null,
        mediaId: /^\d{1,32}$/.test(mediaId) ? mediaId : null,
      };
    },

    // Public reply under the comment.
    async publicReply(token, commentId, text) {
      await call(`${base(token)}/${commentId}/replies?${new URLSearchParams({ message: text })}`, { method: "POST", headers: auth(token) });
    },

    // Instagram login tokens only: a new 60-day token, and how many seconds it lasts (null when Meta does not say).
    async refreshToken(token) {
      const body = await call(`https://graph.instagram.com/refresh_access_token?${new URLSearchParams({ grant_type: "ig_refresh_token", access_token: token })}`);
      if (!body.access_token) throw new Error("token refresh: no access_token in the answer");
      return { token: body.access_token, expiresIn: Number(body.expires_in) > 0 ? Number(body.expires_in) : null };
    },

    // Unified login: where the owner approves. The configuration carries the permissions, so there is no scope.
    loginUrl: ({ appId, configId, redirectUri, state }) =>
      `https://www.facebook.com/dialog/oauth?${new URLSearchParams({ client_id: appId, config_id: configId, redirect_uri: redirectUri, response_type: "code", state })}`,

    // Unified login: the code gives the final token, and how many seconds it lasts when Meta says (null: no end given).
    async exchangeCode({ appId, appSecret, redirectUri, code }) {
      const body = await call(`${FB}/oauth/access_token?${new URLSearchParams({ client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code })}`);
      if (!body.access_token) throw new Error("oauth: no access_token in the answer");
      return { token: body.access_token, expiresIn: Number(body.expires_in) > 0 ? Number(body.expires_in) : null };
    },

    // Unified login: the Instagram accounts the login shared. Empty without business_management in the configuration.
    async assignedAccounts(token) {
      const body = await call(`${FB}/me/assigned_instagram_accounts?fields=id,username`, { headers: auth(token) });
      return body.data ?? [];
    },

    // The account's id and username, to show a name next to a token that came from the environment.
    async accountInfo(token, accountId) {
      const body = await call(`${base(token)}${me(token, accountId)}?fields=${isUnifiedToken(token) ? "id,username" : "user_id,username"}`, { headers: auth(token) });
      return { id: String(body.user_id ?? body.id ?? ""), username: body.username ?? null };
    },

    // Tells Instagram to send this account's events to the app's webhook: `fields`, comma-separated.
    async subscribeAccount(token, accountId, fields = "comments") {
      await call(`${base(token)}${me(token, accountId)}/subscribed_apps?${new URLSearchParams({ subscribed_fields: fields })}`, { method: "POST", headers: auth(token) });
    },

    // The webhooks an app has (GET /<app id>/subscriptions with the app's own token): [{ object, callbackUrl, active,
    // fields: [names] }]. Nothing in the answer is trusted: names are kept as short words.
    async appSubscriptions({ appId, appSecret }) {
      const body = await call(`${FB}/${appId}/subscriptions?${new URLSearchParams({ access_token: `${appId}|${appSecret}` })}`);
      return (Array.isArray(body.data) ? body.data : []).map((s) => ({
        object: String(s?.object ?? ""),
        callbackUrl: typeof s?.callback_url === "string" ? s.callback_url.slice(0, 300) : null,
        active: s?.active !== false,
        fields: (Array.isArray(s?.fields) ? s.fields : []).map((f) => String(f?.name ?? f ?? "")).filter((n) => /^[a-z_]{1,40}$/.test(n)),
      }));
    },

    // Unified login: sets the app's webhook with the app's own token (App ID|App secret). Meta calls the callback
    // URL to check the verify token, so the service has to be reachable first.
    async setAppWebhook({ appId, appSecret, callbackUrl, verifyToken, fields = "comments" }) {
      const body = new URLSearchParams({ object: "instagram", callback_url: callbackUrl, verify_token: verifyToken, fields, access_token: `${appId}|${appSecret}` });
      return call(`${FB}/${appId}/subscriptions`, { method: "POST", body });
    },
  };
}

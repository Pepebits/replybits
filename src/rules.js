// Lowercase, no accents, anything that is not a letter or a digit becomes a space.
export const normalize = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

// Whole word (or whole phrase): DEMO matches "demo", "Démo!!" and "quiero la DEMO", not "demos".
export function matchesKeyword(keyword, text) {
  const kw = normalize(keyword);
  return kw !== "" && ` ${normalize(text)} `.includes(` ${kw} `);
}

const MAX_TEXT = 1000; // Instagram's limit for a text message without buttons

export const MAX_WEIGHT = 100;

// A message, or several to choose from at random. Each one is a text, or { text, weight }: a weight of 3 next to a
// weight of 1 comes out three times out of four. Without a weight every message has the same chance.
function variants(input, what) {
  const list = input == null ? [] : Array.isArray(input) ? input : [input];
  const out = [];
  for (const item of list) {
    const text = String((item && typeof item === "object" ? item.text : item) ?? "").trim();
    if (!text) continue;
    const weight = item && typeof item === "object" && item.weight != null && item.weight !== "" ? Number(item.weight) : 1;
    if (!Number.isInteger(weight) || weight < 1 || weight > MAX_WEIGHT) throw new Error(`${what}: "weight" must be a whole number from 1 to ${MAX_WEIGHT}`);
    out.push({ text, weight });
  }
  return out;
}

// One of the variants, by weight. `random` is Math.random, or a fixed value in tests.
export function pickVariant(list, random = Math.random) {
  if (!list?.length) return null;
  let at = random() * list.reduce((sum, v) => sum + v.weight, 0);
  for (const v of list) if ((at -= v.weight) < 0) return v.text;
  return list.at(-1).text;
}

// What sets an automation off. comment: a comment with a keyword (the only one before). live_comment: a comment with a
// keyword on a live video of the account. dm: a direct message with a keyword. story_reply: a reply to one of the
// account's stories, with a keyword or any. story_mention: a story that mentions the account; it has no words to match.
// mention: another account mentions this one in a post or in a comment (not in a story); no words to match either.
export const TRIGGERS = ["comment", "live_comment", "dm", "story_reply", "story_mention", "mention"];
// The triggers answered with a private reply to a comment (by its id), never inside a conversation's 24-hour window.
// Only "comment" may also have a public reply, posts to pick and the over-limit ask.
export const COMMENT_TRIGGERS = ["comment", "live_comment", "mention"];
// The triggers without words to match.
export const NO_KEYWORDS = ["story_mention", "mention"];
export const byComment = (trigger) => COMMENT_TRIGGERS.includes(trigger ?? "comment");
// The trigger as the figures keep it (daily_stats.trigger).
export const STAT_TRIGGER = { comment: "comment_keyword", live_comment: "live_comment", dm: "dm_keyword", story_reply: "story_reply", story_mention: "story_mention", mention: "mention" };
export const statTrigger = (trigger) => STAT_TRIGGER[TRIGGERS.includes(trigger) ? trigger : "comment"];
// Whether a trigger matches words: a story mention never does, a story reply may match any reply.
export const needsKeywords = (trigger, anyReply = false) => trigger === "comment" || trigger === "live_comment" || trigger === "dm" || (trigger === "story_reply" && !anyReply);

// Which posts a comment automation answers on: every post, these posts (a list of ids), or the next post published
// after it was saved (it waits, then binds to the first post it sees and becomes "these").
export const MEDIA_MODES = ["all", "these", "next"];
export const MAX_POSTS = 50;
// What the panel takes as a post id: Instagram's are digits. A stored id is never refused here, so an automation for
// one post never turns into one for every post.
export const POST_ID = /^[\w-]{1,64}$/;

// `keepDisabled` is for storing and importing: rules that are switched off stay in the list, marked.
export function parseRules(input, { keepDisabled = false } = {}) {
  const list = Array.isArray(input) ? input : input?.rules;
  if (!Array.isArray(list)) throw new Error('rules file: expected { "rules": [...] }');
  const names = new Set();
  return list
    .filter((r) => keepDisabled || r?.enabled !== false)
    .map((r, i) => {
      const name = String(r?.name ?? "").trim();
      if (!name) throw new Error(`rule ${i + 1}: "name" is required`);
      if (names.has(name)) throw new Error(`rule "${name}": duplicated name`);
      names.add(name);
      const trigger = r.trigger == null || r.trigger === "" ? "comment" : String(r.trigger);
      if (!TRIGGERS.includes(trigger)) throw new Error(`rule "${name}": "trigger" must be one of ${TRIGGERS.join(", ")}`);
      const anyReply = trigger === "story_reply" && (r.any_reply === true || r.any_reply === 1 || r.anyReply === true);
      const firstOnly = trigger === "dm" && (r.first_only === true || r.first_only === 1 || r.firstOnly === true);
      const keywords = NO_KEYWORDS.includes(trigger) ? [] : (Array.isArray(r.keywords) ? r.keywords : [r.keywords]).map((k) => String(k ?? "").trim()).filter((k) => normalize(k));
      if (needsKeywords(trigger, anyReply) && !keywords.length) throw new Error(`rule "${name}": at least one keyword`);
      const dmVariants = variants(r.dm_variants ?? r.dm_text, `rule "${name}": "dm_text"`);
      if (!dmVariants.length) throw new Error(`rule "${name}": "dm_text" is required`);
      if (dmVariants.some((v) => v.text.length > MAX_TEXT)) throw new Error(`rule "${name}": "dm_text" is over ${MAX_TEXT} characters`);
      // A post and a public reply only mean something under a comment. `media_ids` (a list) and `media_mode` are the
      // stored form; `media_id` (one id, or "all") is the rules file's.
      const listed = Array.isArray(r.media_ids) ? r.media_ids : r.media_id == null || r.media_id === "" || r.media_id === "all" ? [] : [r.media_id];
      const mediaIds = trigger === "comment" ? [...new Set(listed.map((m) => String(m ?? "").trim()).filter(Boolean))] : [];
      const wantedMode = r.media_mode == null || r.media_mode === "" ? (mediaIds.length ? "these" : "all") : String(r.media_mode);
      if (!MEDIA_MODES.includes(wantedMode)) throw new Error(`rule "${name}": "media_mode" must be one of ${MEDIA_MODES.join(", ")}`);
      const mediaMode = trigger !== "comment" ? "all" : wantedMode === "these" && !mediaIds.length ? "all" : wantedMode;
      const media = mediaMode === "these" ? mediaIds[0] : null;
      const publicVariants = trigger !== "comment" ? [] : variants(r.public_variants ?? r.public_reply, `rule "${name}": "public_reply"`);
      // Over the hourly budget, a public reply asking for a private message instead of waiting (comments only, off by
      // default). Its texts, or none for the default one.
      const overLimit = trigger === "comment" && (r.over_limit === true || r.over_limit === 1 || r.overLimit === true);
      const overLimitVariants = trigger !== "comment" ? [] : variants(r.over_limit_variants ?? r.overLimitVariants ?? r.over_limit_reply, `rule "${name}": "over_limit_reply"`);
      if (overLimitVariants.some((v) => v.text.length > MAX_TEXT)) throw new Error(`rule "${name}": "over_limit_reply" is over ${MAX_TEXT} characters`);
      const cooldown = Number(r.cooldown_days ?? 0);
      if (!Number.isFinite(cooldown) || cooldown < 0) throw new Error(`rule "${name}": "cooldown_days" must be 0 or more`);
      const account = r.account_id == null || r.account_id === "" || r.account_id === "all" ? null : String(r.account_id);
      return {
        ...(r.id != null ? { id: r.id } : {}),
        name,
        trigger,
        firstOnly,
        anyReply,
        keywords,
        mediaId: media,
        mediaIds: mediaMode === "these" ? mediaIds : [],
        mediaMode,
        nextSince: mediaMode === "next" ? Number(r.next_since ?? r.nextSince ?? 0) : null,
        nextKnown: mediaMode === "next" ? (Array.isArray(r.next_known) ? r.next_known : (r.nextKnown ?? [])).map(String) : [],
        accountId: account,
        dmVariants,
        dmText: dmVariants[0].text,
        publicVariants,
        publicReplies: publicVariants.map((v) => v.text),
        overLimit,
        overLimitVariants,
        cooldownDays: cooldown,
        // Links in the private message are sent through this installation, to count who opens them.
        trackClicks: r.track_clicks === true || r.track_clicks === 1 || r.trackClicks === true,
        enabled: r.enabled !== false,
      };
    });
}

// Only the rules of the event's trigger and account (or of every account) can match. A rule for one post wins over a
// rule for every post, and inside each of those a rule for one account wins over a rule for all. Then the oldest
// first. `first`: a direct message from someone who never wrote before; a "first message only" rule needs it, and
// wins over the others when it matches. A rule waiting for the next post matches nothing until it is bound to one.
export function findRule(rules, { text, mediaId, accountId = null, trigger = "comment", first = false }) {
  const words = (r) => (NO_KEYWORDS.includes(r.trigger) || (r.trigger === "story_reply" && r.anyReply) ? true : r.keywords.some((k) => matchesKeyword(k, text)));
  const mine = rules.filter((r) => r.enabled !== false && (r.trigger ?? "comment") === trigger && (r.accountId == null || r.accountId === accountId) && (!r.firstOnly || first) && r.mediaMode !== "next" && words(r));
  const ids = (r) => r.mediaIds ?? (r.mediaId != null ? [r.mediaId] : []);
  const post = (r) => mediaId != null && ids(r).includes(mediaId);
  const all = (r) => !ids(r).length;
  const own = (r) => r.accountId != null;
  const ordered = [...mine.filter((r) => r.firstOnly), ...mine.filter((r) => !r.firstOnly)];
  return ordered.find((r) => post(r) && own(r)) ?? ordered.find(post) ?? ordered.find((r) => all(r) && own(r)) ?? ordered.find(all) ?? null;
}

// The rules kept in SQLite, parsed once per change.
export function rulesFromStore(store) {
  let version = -1;
  let rules = [];
  return () => {
    if (store.rulesVersion() !== version) {
      version = store.rulesVersion();
      // An archived automation never runs.
      rules = parseRules(store.rules().filter((r) => !r.archived_at));
    }
    return rules;
  };
}

// Adds a rules file to the store. A rule whose name is already there is left as it is. A file is checked as the form
// is: post ids in their format and no more than MAX_POSTS, and (`accountExists`) an account that is connected. When
// an automation starts waiting for the next post is never the file's to say: it waits from now, with the posts the
// accounts have now (`knownIds`).
export function importRules(store, input, now, { accountExists = null, knownIds = [] } = {}) {
  const list = Array.isArray(input) ? input : input?.rules;
  const strip = (r) => {
    if (!r || typeof r !== "object") return r;
    const { id, next_since, nextSince, next_known, nextKnown, ...rest } = r;
    return rest;
  };
  const parsed = parseRules(Array.isArray(list) ? list.map(strip) : input, { keepDisabled: true });
  for (const r of parsed) {
    if (r.mediaIds.length > MAX_POSTS) throw new Error(`rule "${r.name}": more than ${MAX_POSTS} posts`);
    const bad = r.mediaIds.find((m) => !POST_ID.test(m));
    if (bad !== undefined) throw new Error(`rule "${r.name}": "${String(bad).slice(0, 40)}" is not a post id`);
    if (r.accountId != null && accountExists && !accountExists(r.accountId)) throw new Error(`rule "${r.name}": account ${String(r.accountId).slice(0, 40)} is not connected`);
    if (r.mediaMode === "next") Object.assign(r, { nextSince: now, nextKnown: [...knownIds] });
  }
  let added = 0;
  const skipped = [];
  for (const r of parsed) {
    if (store.ruleByName(r.name)) skipped.push(r.name);
    else {
      store.insertRule(r, now);
      added++;
    }
  }
  return { added, skipped };
}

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

// What sets an automation off. comment: a comment with a keyword (the only one before). dm: a direct message with a
// keyword. story_reply: a reply to one of the account's stories, with a keyword or any. story_mention: a story that
// mentions the account; it has no words to match.
export const TRIGGERS = ["comment", "dm", "story_reply", "story_mention"];
// The trigger as the figures keep it (daily_stats.trigger).
export const STAT_TRIGGER = { comment: "comment_keyword", dm: "dm_keyword", story_reply: "story_reply", story_mention: "story_mention" };
export const statTrigger = (trigger) => STAT_TRIGGER[TRIGGERS.includes(trigger) ? trigger : "comment"];
// Whether a trigger matches words: a story mention never does, a story reply may match any reply.
export const needsKeywords = (trigger, anyReply = false) => trigger === "comment" || trigger === "dm" || (trigger === "story_reply" && !anyReply);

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
      const keywords = trigger === "story_mention" ? [] : (Array.isArray(r.keywords) ? r.keywords : [r.keywords]).map((k) => String(k ?? "").trim()).filter((k) => normalize(k));
      if (needsKeywords(trigger, anyReply) && !keywords.length) throw new Error(`rule "${name}": at least one keyword`);
      const dmVariants = variants(r.dm_variants ?? r.dm_text, `rule "${name}": "dm_text"`);
      if (!dmVariants.length) throw new Error(`rule "${name}": "dm_text" is required`);
      if (dmVariants.some((v) => v.text.length > MAX_TEXT)) throw new Error(`rule "${name}": "dm_text" is over ${MAX_TEXT} characters`);
      // A post and a public reply only mean something under a comment.
      const media = trigger !== "comment" || r.media_id == null || r.media_id === "" || r.media_id === "all" ? null : String(r.media_id);
      const publicVariants = trigger !== "comment" ? [] : variants(r.public_variants ?? r.public_reply, `rule "${name}": "public_reply"`);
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
        accountId: account,
        dmVariants,
        dmText: dmVariants[0].text,
        publicVariants,
        publicReplies: publicVariants.map((v) => v.text),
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
// wins over the others when it matches.
export function findRule(rules, { text, mediaId, accountId = null, trigger = "comment", first = false }) {
  const words = (r) => (r.trigger === "story_mention" || (r.trigger === "story_reply" && r.anyReply) ? true : r.keywords.some((k) => matchesKeyword(k, text)));
  const mine = rules.filter((r) => r.enabled !== false && (r.trigger ?? "comment") === trigger && (r.accountId == null || r.accountId === accountId) && (!r.firstOnly || first) && words(r));
  const post = (r) => r.mediaId != null && r.mediaId === mediaId;
  const all = (r) => r.mediaId == null;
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
      rules = parseRules(store.rules());
    }
    return rules;
  };
}

// Adds a rules file to the store. A rule whose name is already there is left as it is.
export function importRules(store, input, now) {
  const parsed = parseRules(input, { keepDisabled: true });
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

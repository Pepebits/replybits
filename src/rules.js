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
      const keywords = (Array.isArray(r.keywords) ? r.keywords : [r.keywords]).map((k) => String(k ?? "").trim()).filter((k) => normalize(k));
      if (!keywords.length) throw new Error(`rule "${name}": at least one keyword`);
      const dmVariants = variants(r.dm_variants ?? r.dm_text, `rule "${name}": "dm_text"`);
      if (!dmVariants.length) throw new Error(`rule "${name}": "dm_text" is required`);
      if (dmVariants.some((v) => v.text.length > MAX_TEXT)) throw new Error(`rule "${name}": "dm_text" is over ${MAX_TEXT} characters`);
      const media = r.media_id == null || r.media_id === "" || r.media_id === "all" ? null : String(r.media_id);
      const publicVariants = variants(r.public_variants ?? r.public_reply, `rule "${name}": "public_reply"`);
      const cooldown = Number(r.cooldown_days ?? 0);
      if (!Number.isFinite(cooldown) || cooldown < 0) throw new Error(`rule "${name}": "cooldown_days" must be 0 or more`);
      const account = r.account_id == null || r.account_id === "" || r.account_id === "all" ? null : String(r.account_id);
      return {
        ...(r.id != null ? { id: r.id } : {}),
        name,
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

// Only the rules of the comment's account, or of every account, can match. A rule for one post wins over a rule
// for every post, and inside each of those a rule for one account wins over a rule for all. Then the oldest first.
export function findRule(rules, { text, mediaId, accountId = null }) {
  const mine = rules.filter((r) => r.enabled !== false && (r.accountId == null || r.accountId === accountId) && r.keywords.some((k) => matchesKeyword(k, text)));
  const post = (r) => r.mediaId != null && r.mediaId === mediaId;
  const all = (r) => r.mediaId == null;
  const own = (r) => r.accountId != null;
  return mine.find((r) => post(r) && own(r)) ?? mine.find(post) ?? mine.find((r) => all(r) && own(r)) ?? mine.find(all) ?? null;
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

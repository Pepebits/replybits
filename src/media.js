// The account's latest posts, for the automation form's list. Asked to Instagram at most once every CACHE_MS per
// account; a page waits for the answer WAIT_MS at most and is then shown without the list (the id field takes its
// place), while the answer keeps coming and fills the cache for the next look.
export const CACHE_MS = 5 * 60_000;
export const WAIT_MS = 1500;
// After a failed answer, the account is not asked again for this long.
export const FAILED_MS = 60_000;

export function createMediaList({ accounts, meta, log, now = Date.now, wait = WAIT_MS }) {
  const cache = new Map(); // account id -> { at, list }
  const pending = new Map(); // account id -> promise of the list
  const failed = new Map(); // account id -> when its last ask failed
  const fetchFor = (a) => {
    if (pending.has(a.id)) return pending.get(a.id);
    const p = meta
      .recentMedia(a.token, a.id)
      .then((list) => {
        cache.set(a.id, { at: now(), list });
        return list;
      })
      .catch((err) => {
        failed.set(a.id, now());
        log("media_list", { level: "warn", account_id: a.id, decision: "fallback", error: log.redact(String(err.message ?? err)).slice(0, 300) });
        return null;
      })
      .finally(() => pending.delete(a.id));
    pending.set(a.id, p);
    return p;
  };
  const fresh = (id) => {
    const c = cache.get(id);
    return c && now() - c.at < CACHE_MS ? c.list : null;
  };
  // The answer, or undefined once `ms` have passed. The timer keeps the process alive while the form waits, and is
  // cleared as soon as the answer comes.
  const within = async (promise, ms) => {
    let timer;
    try {
      return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms, undefined); })]);
    } finally {
      clearTimeout(timer);
    }
  };

  // [{ account, list }] for these account ids: `list` is null when Instagram did not answer in time (or at all), or
  // when the account has no working token.
  async function forAccounts(ids) {
    const out = [];
    await Promise.all(
      ids.map(async (id) => {
        const a = accounts.get(id);
        if (!a) return;
        let list = fresh(id);
        if (!list && a.token && !(now() - (failed.get(id) ?? -Infinity) < FAILED_MS)) list = (await within(fetchFor(a), wait)) ?? null;
        out.push({ account: { id: a.id, username: a.username ?? null }, list });
      }),
    );
    return ids.map((id) => out.find((o) => o.account.id === id)).filter(Boolean);
  }
  // The ids of every post already known for these accounts: what "the next post" must not be.
  const knownIds = (ids) => ids.flatMap((id) => fresh(id)?.map((m) => m.id) ?? cache.get(id)?.list?.map((m) => m.id) ?? []);
  return { forAccounts, knownIds, clear: () => cache.clear() };
}

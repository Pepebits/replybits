import { randomInt } from "node:crypto";

// Testing an automation on the real account. The panel asks for a code; the owner sends it by private message to the
// account from another account; the automation then runs for that sender, for real, whatever the dry-run setting and
// whether it is switched on. A code is three digits, random, valid for TEST_CODE_MS. The first sender who uses it takes
// it: from anyone else it is a wrong code. It works TEST_USES times at most. A new one for the same automation replaces
// the old. Wrong codes are counted per sender: past
// TEST_ATTEMPTS in TEST_CODE_MS that sender's codes are ignored until the count runs out.
export const TEST_CODE_MS = 15 * 60_000;
export const TEST_ATTEMPTS = 5;
export const TEST_USES = 3;
const CODE = /^\s*(\d{3})\s*$/;

export function createTestCodes({ store, now = Date.now, random = (n) => randomInt(n) }) {
  // A fresh code no other automation has right now. With 1000 codes and few automations a clash is rare: a few tries.
  function issue(ruleId, who) {
    for (let i = 0; i < 50; i++) {
      const code = String(random(1000)).padStart(3, "0");
      const at = now();
      if (store.setTestCode(ruleId, code, who, at, at + TEST_CODE_MS)) return { code, expiresAt: at + TEST_CODE_MS };
    }
    return null;
  }

  const key = (accountId, userId) => `test:${accountId}:${userId}`;
  const locked = (accountId, userId) => {
    const a = store.attempt(key(accountId, userId));
    return Boolean(a && now() - a.first_at < TEST_CODE_MS && a.failures >= TEST_ATTEMPTS);
  };
  const fail = (accountId, userId) => {
    const a = store.attempt(key(accountId, userId));
    const fresh = !a || now() - a.first_at >= TEST_CODE_MS;
    store.saveAttempt({ key: key(accountId, userId), failures: fresh ? 1 : a.failures + 1, first_at: fresh ? now() : a.first_at, locked_until: null, lock_count: 0 });
  };

  // What an incoming text message is to the tests: null (not a code, or no code is waiting), { locked } (this sender
  // used up their tries), { wrong } (a code that is not one, counted) or { match } (the code row and its automation).
  function check(e) {
    const m = CODE.exec(String(e.text ?? ""));
    if (!m || e.kind !== "text" || !store.anyTestCode(now())) return null;
    if (locked(e.accountId, e.userId)) return { locked: true };
    const row = store.testCodeByCode(m[1], now());
    const rule = row ? store.rule(row.rule_id) : null;
    // Taken by another sender, or used up: as wrong as a code that is not one.
    const taken = row && ((row.sender != null && row.sender !== String(e.userId)) || row.uses >= TEST_USES);
    if (!row || taken || !rule || rule.archived_at || (rule.account_id != null && rule.account_id !== String(e.accountId))) {
      fail(e.accountId, e.userId);
      return { wrong: true };
    }
    return { match: row, rule };
  }

  // One use of a matched code by its sender, at the moment the test runs. False when another delivery took the last.
  const use = (row, userId) => store.useTestCode(row.rule_id, userId, TEST_USES, now());
  return { issue, check, use, active: (ruleId) => store.testCode(ruleId, now()) };
}

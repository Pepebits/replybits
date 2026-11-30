import { FIRST_PASSWORD_MS, ROLES, USERNAME, cleanUsername } from "./auth.js";

// Changes to panel users. Each one runs in a transaction that also checks the rule that matters most: there is
// always at least one active administrator. A change that would break it is undone and refused ("last_admin").
// Changing someone's role, disabling or deleting them ends their sessions in the same transaction, so it applies
// from their next request. Disabling, deleting or resetting the password also stops their browser notifications.
export function createUsers({ store, now = Date.now }) {
  class Refused extends Error {}
  const guarded = (work) => {
    try {
      return store.tx(() => {
        const out = work();
        if (store.activeAdmins() < 1) throw new Refused("last_admin");
        return out;
      });
    } catch (e) {
      if (e instanceof Refused) return { ok: false, reason: e.message };
      throw e;
    }
  };

  return {
    // `hash` is the scrypt hash of the first password, which the user changes when signing in for the first time.
    add({ username, role, hash }) {
      const name = cleanUsername(username);
      if (!USERNAME.test(name)) return { ok: false, reason: "username" };
      if (!ROLES.includes(role)) return { ok: false, reason: "role" };
      if (store.userByName(name)) return { ok: false, reason: "taken" };
      return { ok: true, id: store.insertUser({ username: name, password: hash, role, mustChange: true, mustChangeUntil: now() + FIRST_PASSWORD_MS }, now()) };
    },
    setRole(id, role) {
      if (!ROLES.includes(role)) return { ok: false, reason: "role" };
      return guarded(() => {
        if (!store.updateUser(id, { role }, now())) throw new Refused("missing");
        store.deleteUserSessions(id);
        return { ok: true };
      });
    },
    setDisabled(id, disabled) {
      return guarded(() => {
        if (!store.updateUser(id, { disabled: disabled ? 1 : 0 }, now())) throw new Refused("missing");
        if (disabled) {
          store.deleteUserSessions(id);
          store.revokePush(id);
        }
        return { ok: true };
      });
    },
    remove(id) {
      return guarded(() => {
        if (!store.deleteUser(id)) throw new Refused("missing");
        return { ok: true };
      });
    },
    // A new password set by an administrator: the user's sessions end and they choose their own at the next sign-in.
    resetPassword(id, hash) {
      return store.tx(() => {
        if (!store.updateUser(id, { password: hash, must_change: 1, must_change_until: now() + FIRST_PASSWORD_MS }, now())) return { ok: false, reason: "missing" };
        store.deleteUserSessions(id);
        store.revokePush(id);
        return { ok: true };
      });
    },
  };
}

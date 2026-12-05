// Live updates for the panel: one Server-Sent Events stream per open, visible tab. What goes down the stream are ids
// and counts, never a message's content: the page asks the JSON endpoints it already had for that, with its session.
//
// The store is checked once a second (and right after a webhook is stored). A check compares the newest message, the
// last change and a mark of the conversation list with the previous check, and tells every stream what moved:
//   event: message        data: {"id":<message>,"conversation":<contact>}   a new or changed message
//   event: conversations  data: {}                                          the list of conversations changed
//   event: unread         data: {"count":<n>}                               the menu's number, for that tab
//   event: ping           data: {}                                          every HEARTBEAT_MS, the stream is alive
//   event: replaced       data: {}                                          a newer tab of the same user took its place
// A stream opens with `retry:`, an event "ready" ({ heartbeat }) and an event "state" ({ latest, changed, unread }), so
// a tab that comes back catches up, then a comment of PADDING bytes: a proxy that holds the first kilobytes of a
// response lets them through at once. The page counts on "ready" and the pings: a stream that opened but brings
// neither (a proxy that keeps it all, or compresses it and waits) is given up for asking now and then (panel.js).
// "ping" is an event, not a comment, because a page never sees a comment; it also keeps proxies from closing the
// stream (Cloudflare closes one idle for 100 seconds). Reading the stream never keeps a session alive, and the stream
// ends as soon as its session does.

export const HEARTBEAT_MS = 15_000;
export const PADDING = 2048;
export const RETRY_MS = 5_000;
// Streams one user may have open at once (one per visible tab), and in all. A user at the limit who opens another one
// gets it: their oldest stream is told it was replaced and closed (that tab goes on asking now and then, see panel.js).
// Tabs that reconnect together (a laptop waking up) then never lock each other out.
export const PER_USER = 5;
export const MAX_STREAMS = 200;
// Events a check sends at most; past it, the tabs are told to catch up instead.
const MAX_EVENTS = 200;
// A stream whose reader stopped reading: past this much waiting to go out, it is closed.
const STUCK_BYTES = 256 * 1024;
const CHECK_MS = 1000;
// A stream that still has not taken what it was sent after this many heartbeats in a row is a connection nobody reads
// any more (a laptop closed, a network gone without a word): it is closed instead of waiting for TCP to notice.
const STALLED_BEATS = 2;

// `alive(idHash)`: whether a session may still read the inbox, without counting as using it. `onIncoming(rows)`: the
// messages a check found that people wrote (for browser notifications), after they are stored.
export function createLive({ store, log = () => {}, alive = () => true, onIncoming = () => {} }) {
  const streams = new Set();
  let last = null;
  let timer = null;
  let poked = false;

  const snapshot = () => ({ ...store.inboxState(), list: store.inboxMark() });
  try {
    last = snapshot();
  } catch {
    last = null;
  }

  // The menu's number as one tab sees it: the conversation open and in sight in that tab is not counted.
  const unreadFor = (s, total) => Math.max(0, total - (s.open && store.countsUnread(s.open) ? 1 : 0));

  const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  function close(s) {
    if (!streams.delete(s)) return;
    clearInterval(s.beat);
    try {
      if (!s.res.writableEnded) s.res.end();
    } catch {
      s.res.destroy?.();
    }
  }
  // Writes to one stream. A reader that keeps the stream waiting gets nothing more until it has read what it had, then
  // one "sync" event to catch up; one that never reads is closed.
  function write(s, text) {
    if (s.res.writableEnded || s.res.destroyed) return close(s);
    if (s.blocked) {
      s.missed = true;
      if (s.res.writableLength > STUCK_BYTES) close(s);
      return;
    }
    try {
      if (!s.res.write(text)) s.blocked = true;
    } catch {
      close(s);
    }
  }
  // Every HEARTBEAT_MS: a ping, or the end of a stream whose session ended or whose reader is gone.
  function beat(s) {
    if (!alive(s.idHash)) return close(s);
    s.stalls = s.blocked ? s.stalls + 1 : 0;
    if (s.stalls >= STALLED_BEATS) {
      log("live", { level: "warn", decision: "close", reason: "stalled" });
      return close(s);
    }
    write(s, frame("ping", {}));
  }
  // Only to a stream whose session is still there: the stream of an ended session closes instead.
  function send(s, event, data) {
    if (!alive(s.idHash)) return close(s);
    write(s, frame(event, data));
  }

  // GET /panel/events. `open`: the conversation this tab has open and in sight, if any. Returns the HTTP status when
  // the stream is refused (too many), or null once it is open.
  function open({ req, res, session, open = null, headers = {} }) {
    const mine = [...streams].filter((s) => s.userId === session.userId);
    // The oldest first: Set keeps the order streams were added in.
    while (mine.length >= PER_USER) {
      const oldest = mine.shift();
      write(oldest, frame("replaced", {}));
      close(oldest);
      log("live", { decision: "replace", reason: "per_user" });
    }
    if (streams.size >= MAX_STREAMS) {
      log("live", { level: "warn", decision: "reject", reason: "total" });
      return 429;
    }
    // no-transform: neither Cloudflare nor Caddy (encode) may compress it, which would hold the events back.
    // X-Accel-Buffering: nginx passes it on as it comes.
    res.writeHead(200, { ...headers, "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
    req.socket?.setNoDelay?.(true);
    req.socket?.setKeepAlive?.(true, HEARTBEAT_MS);
    const s = { req, res, idHash: session.idHash, userId: session.userId, open: Number.isInteger(open) && open > 0 ? open : null, blocked: false, missed: false, stalls: 0, beat: null };
    streams.add(s);
    res.on("drain", () => {
      s.blocked = false;
      if (s.missed) {
        s.missed = false;
        sendState(s);
      }
    });
    res.on("close", () => close(s));
    res.on("error", () => close(s));
    req.on("close", () => close(s));
    s.beat = setInterval(() => beat(s), HEARTBEAT_MS);
    s.beat.unref?.();
    write(s, `retry: ${RETRY_MS}\n\n`);
    write(s, frame("ready", { heartbeat: HEARTBEAT_MS }));
    sendState(s);
    write(s, `:${" ".repeat(PADDING)}\n\n`);
    start();
    return null;
  }
  function sendState(s, now = null) {
    const st = now ?? store.inboxState();
    send(s, "state", { latest: st.latest, changed: st.changed, unread: unreadFor(s, st.unread) });
  }

  // One look at the store: what changed since the last one goes to every stream, and new messages people wrote to
  // onIncoming. Safe to call at any time; a first call only takes the starting point.
  function check() {
    poked = false;
    let now;
    try {
      now = snapshot();
    } catch (e) {
      log("live", { level: "warn", decision: "check_failed", error: String(e.message ?? e) });
      return;
    }
    if (!last) {
      last = now;
      return;
    }
    const before = last;
    last = now;
    const events = [];
    let incoming = [];
    if (now.latest > before.latest) {
      const rows = store.messageIdsAfter(before.latest, MAX_EVENTS + 1);
      for (const r of rows.slice(0, MAX_EVENTS)) events.push(["message", { id: r.id, conversation: r.contact_id }]);
      if (rows.length > MAX_EVENTS) events.push(["state", null]);
      // A message the sync brought in late is in the inbox, never a browser notification.
      incoming = rows.filter((r) => r.direction === "in" && !r.test && !r.simulated && !r.synced_at && r.kind !== "deleted");
    }
    if (now.changed > before.changed) {
      const rows = store.messageIdsChanged(before.changed, MAX_EVENTS + 1);
      for (const r of rows.slice(0, MAX_EVENTS)) events.push(["message", { id: r.id, conversation: r.contact_id }]);
      if (rows.length > MAX_EVENTS) events.push(["state", null]);
    }
    const listMoved = now.list !== before.list;
    if (listMoved || events.length) events.push(["conversations", {}]);
    for (const s of [...streams]) {
      if (!alive(s.idHash)) {
        close(s);
        continue;
      }
      for (const [event, data] of events) {
        if (event === "state") sendState(s, now);
        else write(s, frame(event, data));
      }
      // The number may move without a message (a conversation read or closed elsewhere): every tab gets its own.
      if (listMoved || events.length || now.unread !== before.unread) write(s, frame("unread", { count: unreadFor(s, now.unread) }));
    }
    if (incoming.length) {
      try {
        onIncoming(incoming);
      } catch (e) {
        log("live", { level: "warn", decision: "incoming_failed", error: String(e.message ?? e) });
      }
    }
  }

  // Soon, without waiting for the next second: after a webhook was stored.
  function poke() {
    if (poked) return;
    poked = true;
    setImmediate(check);
  }
  function start() {
    if (timer) return;
    timer = setInterval(check, CHECK_MS);
    timer.unref?.();
  }
  function stop() {
    clearInterval(timer);
    timer = null;
  }
  // The streams whose session ended (a sign-out, a session closed from Mi cuenta, a user disabled) close now.
  function sweep() {
    for (const s of [...streams]) if (!alive(s.idHash)) close(s);
  }
  function closeAll() {
    stop();
    for (const s of [...streams]) close(s);
  }
  // Whether a user has a conversation open and in sight in some tab: no browser notification for it then.
  const watching = (userId, contactId) => [...streams].some((s) => s.userId === userId && s.open === Number(contactId));

  return { open, check, poke, start, stop, sweep, closeAll, watching, beatAll: () => [...streams].forEach(beat), count: () => streams.size, countOf: (userId) => [...streams].filter((s) => s.userId === userId).length, setIncoming: (fn) => (onIncoming = fn), setAlive: (fn) => (alive = fn) };
}

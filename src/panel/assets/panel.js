// Small progressive touches. The panel works without this file: every confirmation is then a page of its own.
(() => {
  "use strict";

  // Old links to a block of Ajustes or of Seguridad (#apps, #notify, #history...) go to the tab that holds it now.
  // The server never sees a #fragment, so this is the one move it cannot make; without this script the link lands
  // on the first tab, with every tab in sight.
  const MOVED = {
    "/panel/settings": { apps: "/panel/settings/apps", notify: "/panel/settings/notifications#notify", errors: "/panel/settings/notifications#errors", retention: "/panel/settings/log" },
    "/panel/account": { history: "/panel/settings/history" },
  };
  const to = MOVED[location.pathname]?.[location.hash.slice(1)];
  if (to) location.replace(to);

  // Where the stylesheet cannot open a conversation at its newest message, the script does.
  const latestMessage = document.querySelector(".msg-latest");
  if (latestMessage && !CSS.supports("scroll-initial-target", "nearest") && !location.hash) latestMessage.scrollIntoView({ behavior: "instant", block: "nearest" });

  // The open tab of Ajustes in sight, when the row of tabs scrolls on a narrow screen.
  document.querySelector('.tabs [aria-current="page"], .tabs [aria-current="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });

  // <message-builder>
  // One message of a conversation, built node by node from the fields the server sends (its messageView): the same
  // markup the server writes (a test compares the two). Every field goes in as text, never as markup. `icon(kind)`
  // gives a copy of the icon for "auto" (an automation's message) or "out" (any other of the account's).
  const buildMessage = (doc, v, icon) => {
    const el = (tag, cls, text) => {
      const n = doc.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = String(text);
      return n;
    };
    const side = v.side === "in" ? "in" : "out";
    const auto = v.by === "automation";
    const li = el("li", `msg msg-${side}${auto ? " msg-auto" : ""}${v.deleted ? " msg-deleted" : ""}`);
    li.id = `msg-${Number(v.id)}`;
    if (v.avatar) {
      const avatar = el("span", "msg-avatar", v.avatar);
      avatar.setAttribute("aria-hidden", "true");
      li.append(avatar);
    }
    const body = el("div", "msg-body");
    const who = el("p", "msg-who");
    const mark = side === "out" ? icon(auto ? "auto" : "out") : null;
    if (mark) who.append(mark);
    who.append(el("span", null, v.who));
    body.append(who, el("p", `bubble${v.note ? " bubble-note" : ""}`, v.body));
    if (v.reaction) body.append(el("p", "msg-reaction", v.reaction));
    const meta = el("p", "msg-meta");
    const time = el("time", null, v.time.text);
    time.setAttribute("datetime", v.time.iso);
    time.setAttribute("data-fmt", "time");
    meta.append(time);
    if (v.edited) meta.append(doc.createTextNode(" "), el("span", "msg-edited", v.edited));
    if (v.status && /^[a-z_]{1,20}$/.test(v.status.kind)) meta.append(doc.createTextNode(" "), el("span", `badge badge-${v.status.kind}`, v.status.label));
    if (v.error) meta.append(doc.createTextNode(" "), el("span", "err", v.error));
    body.append(meta);
    li.append(body);
    return li;
  };
  // </message-builder>

  // Dates arrive in UTC: shown in the reader's own time zone, in the page's language. A message's time is the hour
  // alone ("time"); the line between days of a conversation is the day alone ("day").
  const lang = document.documentElement.lang || undefined;
  const formats = {
    full: new Intl.DateTimeFormat(lang, { dateStyle: "short", timeStyle: "short" }),
    time: new Intl.DateTimeFormat(lang, { timeStyle: "short" }),
    day: new Intl.DateTimeFormat(lang, { dateStyle: "long" }),
  };
  const localTime = (el) => {
    const d = new Date(el.dateTime);
    if (!Number.isNaN(d.getTime()) && el.dataset.fmt !== "day") el.textContent = (formats[el.dataset.fmt] ?? formats.full).format(d);
  };
  // A conversation's days and runs, in the reader's time zone: a line before each day's first message ("Today",
  // "Yesterday" or the date), and a message by the same author within a few minutes of the one before joins its run
  // (its name and initial are then only read out). The server draws the same in UTC; this redraws it.
  const RUN_MS = 10 * 60_000;
  const relative = new Intl.RelativeTimeFormat(lang, { numeric: "auto" });
  const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const dayLabel = (d) => {
    const today = new Date();
    const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 86_400_000);
    const text = days === 0 || days === -1 ? relative.format(days, "day") : formats.day.format(d);
    return text.charAt(0).toLocaleUpperCase(lang) + text.slice(1);
  };
  const regroup = (list) => {
    for (const line of list.querySelectorAll(":scope > .thread-day")) line.remove();
    let prev = null;
    for (const li of list.querySelectorAll(":scope > .msg")) {
      const at = new Date(li.querySelector("time")?.dateTime ?? "");
      if (Number.isNaN(at.getTime())) continue;
      const key = dayKey(at);
      const who = `${li.classList.contains("msg-in") ? "in" : "out"}|${li.querySelector(".msg-who")?.textContent ?? ""}`;
      if (key !== prev?.key) {
        const line = document.createElement("li");
        line.className = "thread-day";
        const time = document.createElement("time");
        time.dateTime = key;
        time.dataset.fmt = "day";
        time.textContent = dayLabel(at);
        line.append(time);
        li.before(line);
      }
      li.classList.toggle("msg-cont", key === prev?.key && who === prev.who && at - prev.at < RUN_MS);
      prev = { key, who, at };
    }
  };

  // <convo-builder>
  // One conversation of the list, built node by node from the fields the server sends (its convoView): the same markup
  // the server writes (a test compares the two). Every field goes in as text.
  const buildConvo = (doc, v) => {
    const el = (tag, cls, text) => {
      const n = doc.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = String(text);
      return n;
    };
    const li = el("li");
    li.setAttribute("data-convo", String(Number(v.id)));
    const a = el("a", `convo${v.unread ? " convo-unread" : ""}`);
    a.setAttribute("href", `/panel/inbox/${Number(v.id)}`);
    if (v.current) a.setAttribute("aria-current", "page");
    const top = el("span", "convo-top");
    top.append(el("strong", "convo-name", v.name));
    if (v.unread) top.append(doc.createTextNode(" "), el("span", "badge badge-count", v.unread));
    if (v.closed) top.append(doc.createTextNode(" "), el("span", "badge badge-off", v.closed));
    if (v.simulated) top.append(doc.createTextNode(" "), el("span", "badge badge-dry_run", v.simulated));
    const last = el("span", "convo-last");
    if (v.you) last.append(el("span", "convo-who", v.you));
    last.append(doc.createTextNode(String(v.last ?? "")));
    const at = el("span", "convo-when");
    if (v.when) {
      const time = el("time", null, v.when.text);
      time.setAttribute("datetime", v.when.iso);
      at.append(time);
    } else at.append(doc.createTextNode(String(v.never ?? "")));
    a.append(top, last, at);
    li.append(a);
    return li;
  };
  // </convo-builder>

  // Live updates, on every page of the panel. While the tab is in sight it listens to the server's stream
  // (/panel/events): ids and counts only, never content. The menu's unread number follows on any page, leaving out the
  // conversation open and in sight here. In an open conversation its new messages are added at the end and a changed
  // one is redrawn, both built from the JSON the page asks for, and said once to screen readers; the page keeps its
  // place unless the reader was already at the bottom. A list of conversations is redrawn in place. A hidden tab
  // listens to nothing. Where the stream is not available, or keeps failing, the inbox pages ask every 20 seconds as
  // before; without this script every page is still a page, current when it is loaded.
  const nav = document.getElementById("side-nav");
  if (nav?.dataset.events) {
    const live = document.querySelector("[data-live]");
    const thread = document.querySelector("[data-thread]");
    const openId = thread ? Number(thread.dataset.convo) || null : null;
    const lists = [...document.querySelectorAll("[data-rows]")];
    const announce = document.getElementById("thread-announce");
    const listAnnounce = document.getElementById("inbox-announce");
    const icons = document.getElementById("msg-icons");
    let latest = live ? Number(live.dataset.latest) || 0 : 0;
    let changed = live ? Number(live.dataset.changed) || 0 : 0;
    let after = thread ? Number(thread.dataset.after) || 0 : 0;
    const ask = (url) => fetch(url, { credentials: "same-origin", redirect: "manual", cache: "no-store", headers: { Accept: "application/json" } });
    const show = (text) => {
      if (!live) return;
      const again = document.createElement("a");
      again.href = location.pathname + location.search;
      again.textContent = live.dataset.reload;
      live.replaceChildren(document.createTextNode(`${text} `), again);
      live.hidden = false;
    };
    // The number next to the inbox in the menu.
    const badge = (n) => {
      const label = nav.querySelector('a[href="/panel/inbox"] .side-label');
      if (!label || !Number.isInteger(n) || n < 0) return;
      let count = label.querySelector(".nav-count");
      if (!n) return count?.remove();
      if (!count) {
        count = document.createElement("span");
        count.className = "nav-count";
        label.append(document.createTextNode(" "), count);
      }
      const words = document.createElement("span");
      words.className = "sr-only";
      words.textContent = ` ${nav.dataset.unreadLabel}`;
      count.replaceChildren(document.createTextNode(new Intl.NumberFormat(document.documentElement.lang || undefined).format(n)), words);
    };
    const icon = (kind) => {
      const svgs = icons?.content.querySelectorAll("svg");
      const svg = svgs?.[kind === "auto" ? 0 : 1];
      return svg ? svg.cloneNode(true) : null;
    };
    // The conversation scrolls in its own box on a desk, with the page on a phone.
    const scroller = thread?.closest(".chat-scroll");
    const atBottom = () =>
      scroller && scroller.scrollHeight > scroller.clientHeight + 1
        ? scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 120
        : window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120;
    // The open conversation's messages after `from`: the new ones at the end, the ones already here redrawn. Asked for
    // as read: the conversation is in sight. false when they could not all be shown here.
    const sync = async (from) => {
      const res = await ask(`${thread.dataset.thread}?after=${from}${document.hidden ? "" : "&read=1"}`);
      if (!res.ok) return false;
      const body = await res.json();
      const list = Array.isArray(body.messages) ? body.messages : [];
      const bottom = atBottom();
      let added = 0;
      for (const v of list) {
        const id = Number(v.id);
        const li = buildMessage(document, v, icon);
        localTime(li.querySelector("time"));
        const old = document.getElementById(`msg-${id}`);
        if (old) {
          li.className = old.className;
          li.classList.toggle("msg-deleted", Boolean(v.deleted));
          old.replaceWith(li);
        } else if (id > after) {
          thread.append(li);
          after = id;
          added++;
        }
      }
      if (added) {
        regroup(thread);
        thread.hidden = false;
        const empty = thread.previousElementSibling;
        if (empty?.matches(".empty")) empty.hidden = true;
        if (bottom) thread.lastElementChild.scrollIntoView({ block: "nearest" });
        if (announce) announce.textContent = added === 1 ? thread.dataset.one : thread.dataset.many.replace("{n}", String(added));
      }
      return !body.more;
    };
    // A list of conversations, redrawn in place from the same list as JSON: the same nodes move, so a link in focus
    // keeps it. A conversation with something new unread is said once on the inbox page.
    const redraw = async (box) => {
      const res = await ask(box.dataset.rows);
      if (!res.ok) return;
      const body = await res.json();
      const rows = Array.isArray(body.rows) ? body.rows : [];
      const total = box.querySelector("[data-total]");
      if (total && typeof body.total === "string") total.textContent = body.total;
      let ul = box.querySelector("ul.convos");
      if (!rows.length) return;
      if (!ul) {
        ul = document.createElement("ul");
        ul.className = "convos";
        const empty = box.querySelector(":scope > .empty");
        if (empty) empty.replaceWith(ul);
        else box.prepend(ul);
      }
      const before = new Map([...ul.children].map((li) => [li.dataset.convo, li]));
      const focused = document.activeElement;
      const fresh = [];
      rows.forEach((v, i) => {
        const li = buildConvo(document, v);
        for (const time of li.querySelectorAll("time")) localTime(time);
        const old = before.get(String(Number(v.id)));
        const wasUnread = old?.querySelector(".badge-count")?.textContent ?? "";
        if (v.unread && v.unread !== wasUnread) fresh.push(v.name);
        if (old) {
          // The old node stays (with its focus); only what is inside it changes.
          old.replaceChildren(...li.childNodes);
          before.delete(String(Number(v.id)));
        }
        const node = old ?? li;
        const at = ul.children[i];
        if (at !== node) {
          if (typeof ul.moveBefore === "function" && node.isConnected) ul.moveBefore(node, at ?? null);
          else ul.insertBefore(node, at ?? null);
        }
      });
      for (const li of before.values()) li.remove();
      if (focused instanceof HTMLElement && focused.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
      if (listAnnounce && fresh.length) listAnnounce.textContent = fresh.length === 1 ? listAnnounce.dataset.one.replace("{name}", fresh[0]) : listAnnounce.dataset.many.replace("{n}", String(fresh.length));
    };

    // What has to be done, gathered from the events of a moment and done once.
    const want = { append: false, list: false, ids: new Set() };
    let running = false;
    let again = false;
    const run = async () => {
      if (running) return void (again = true);
      running = true;
      try {
        do {
          again = false;
          const { append, list, ids } = { append: want.append, list: want.list, ids: [...want.ids] };
          want.append = false;
          want.list = false;
          want.ids.clear();
          if (thread && ids.length) {
            const first = Math.min(...ids);
            if (!(await sync(first - 1))) show(live?.dataset.text ?? "");
          } else if (thread && append) {
            if (!(await sync(after))) show(live?.dataset.text ?? "");
          }
          if (list) for (const box of lists) await redraw(box);
        } while (again);
      } catch {
        // offline for a moment: the next event tries again
      } finally {
        running = false;
      }
    };
    let soon = null;
    const later = () => {
      clearTimeout(soon);
      soon = setTimeout(run, 120);
    };
    const data = (e) => {
      try {
        return JSON.parse(e.data);
      } catch {
        return {};
      }
    };
    // A catch-up: where the page is against the server's newest message and last change.
    const caught = (state) => {
      if (Number.isInteger(state.unread)) badge(state.unread);
      if (Number(state.latest) > latest) {
        latest = Number(state.latest);
        want.append = true;
        want.list = true;
        later();
      }
      if (Number(state.changed) > changed) {
        changed = Number(state.changed);
        if (thread) show(live?.dataset.changedText ?? "");
        want.list = true;
        later();
      }
    };

    // The stream, while the tab is in sight. Three failures in a row without it opening, or a refusal, and the inbox
    // pages go back to asking now and then.
    let source = null;
    let failures = 0;
    let polling = false;
    let timer = null;
    const disconnect = () => {
      source?.close();
      source = null;
    };
    const check = async () => {
      try {
        const res = await ask(`${live.dataset.live}${openId ? `?open=${openId}` : ""}`);
        if (!res.ok) return stopPolling();
        caught(await res.json());
      } catch {
        // offline for a moment: the next turn tries again
      }
    };
    const stopPolling = () => {
      clearInterval(timer);
      timer = null;
    };
    const startPolling = () => {
      if (!live || timer) return;
      timer = setInterval(check, 20_000);
    };
    const fallBack = () => {
      disconnect();
      polling = true;
      if (!document.hidden) {
        check();
        startPolling();
      }
    };
    const connect = () => {
      if (source || polling || document.hidden) return;
      if (typeof EventSource !== "function") return fallBack();
      source = new EventSource(`${nav.dataset.events}${openId ? `?open=${openId}` : ""}`);
      source.addEventListener("open", () => (failures = 0));
      source.addEventListener("error", () => {
        if (source?.readyState === EventSource.CLOSED || ++failures >= 3) fallBack();
      });
      source.addEventListener("state", (e) => caught(data(e)));
      source.addEventListener("unread", (e) => badge(data(e).count));
      source.addEventListener("conversations", () => {
        if (!lists.length) return;
        want.list = true;
        later();
      });
      source.addEventListener("message", (e) => {
        const m = data(e);
        const id = Number(m.id);
        if (!Number.isInteger(id)) return;
        latest = Math.max(latest, id);
        if (!thread || Number(m.conversation) !== openId) return;
        if (id > after) want.append = true;
        else if (document.getElementById(`msg-${id}`)) want.ids.add(id);
        later();
      });
    };
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        disconnect();
        stopPolling();
      } else if (polling) {
        check();
        startPolling();
      } else connect();
    });
    // A page kept for the Back button closes its stream, and opens it again when it is shown.
    window.addEventListener("pagehide", () => {
      disconnect();
      stopPolling();
    });
    window.addEventListener("pageshow", (e) => {
      if (!e.persisted) return;
      if (polling) {
        check();
        startPolling();
      } else connect();
    });
    connect();
  }

  // Browser notifications: Mi cuenta's switch for this browser, and the inbox's offer. The browser is asked for its
  // permission only when the button is pressed, never on its own. The page knows its own browser is on the list by the
  // hash of its push address (data-mine); one that was removed from the list counts as off here.
  const pushBoxes = [...document.querySelectorAll("[data-push]")];
  if (pushBoxes.length) {
    const SW = "/panel/sw.js";
    const can = window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    // The one script address this page gives the browser goes through a Trusted Types policy that allows only it.
    let policy = null;
    const scriptUrl = () => {
      if (!window.trustedTypes) return SW;
      policy ??= window.trustedTypes.createPolicy("replybits-sw", {
        createScriptURL: (v) => {
          if (v !== SW) throw new TypeError("not the panel's service worker");
          return v;
        },
      });
      return policy.createScriptURL(SW);
    };
    let registration = null;
    const register = async () => (registration ??= await navigator.serviceWorker.register(scriptUrl(), { scope: "/panel/" }));
    const keyBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
    const hex = async (text) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const post = (url, box, fields) => fetch(url, { method: "POST", body: new URLSearchParams({ csrf: box.dataset.csrf, ...fields }), credentials: "same-origin", redirect: "manual", cache: "no-store", headers: { Accept: "application/json" } });
    const LATER = "replybits-push-later";
    const dismissed = () => {
      try {
        return localStorage.getItem(LATER) === "1";
      } catch {
        return false;
      }
    };
    // This browser's subscription when the server still keeps it for this user, else null.
    // Nothing is registered until a browser says yes: a page only looks.
    const mine = async (box) => {
      const reg = registration ?? (await navigator.serviceWorker.getRegistration("/panel/"));
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (!sub) return null;
      const kept = (box.dataset.mine ?? "").split(" ").filter(Boolean);
      return kept.includes(await hex(sub.endpoint)) ? sub : null;
    };
    for (const box of pushBoxes) {
      const status = box.querySelector("[data-push-status]");
      const on = box.querySelector("[data-push-on]");
      const off = box.querySelector("[data-push-off]");
      const later = box.querySelector("[data-push-later]");
      const offer = "offer" in box.dataset;
      const say = (text) => {
        if (status) status.textContent = text ?? "";
      };
      const draw = async () => {
        if (!can) {
          if (offer) return;
          box.hidden = false;
          return say(window.isSecureContext ? box.dataset.unsupported : box.dataset.insecure);
        }
        let sub = null;
        try {
          sub = await mine(box);
        } catch {
          sub = null;
        }
        const denied = Notification.permission === "denied";
        if (offer) {
          box.hidden = Boolean(sub) || denied || dismissed();
          return;
        }
        box.hidden = false;
        on.hidden = Boolean(sub) || denied;
        if (off) off.hidden = !sub;
        say(denied ? box.dataset.denied : sub ? box.dataset.onText : box.dataset.offText);
      };
      on?.addEventListener("click", async () => {
        on.disabled = true;
        try {
          const permission = await Notification.requestPermission();
          if (permission !== "granted") return void (await draw());
          const reg = await register();
          await navigator.serviceWorker.ready;
          const key = keyBytes(box.dataset.key);
          let sub = await reg.pushManager.getSubscription();
          // A subscription made for another key of the server cannot be reused.
          const same = sub?.options?.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey).every((b, i) => b === key[i]) : Boolean(sub);
          if (sub && !same) {
            await sub.unsubscribe();
            sub = null;
          }
          sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
          const keys = sub.toJSON().keys ?? {};
          const res = await post("/panel/account/push", box, { endpoint: sub.endpoint, p256dh: keys.p256dh ?? "", auth: keys.auth ?? "" });
          const body = await res.json().catch(() => ({}));
          if (!res.ok || body.ok !== true) throw new Error(typeof body.error === "string" ? body.error : "");
          if ("reload" in box.dataset) return location.reload();
          box.dataset.mine = `${box.dataset.mine ?? ""} ${await hex(sub.endpoint)}`.trim();
          await draw();
        } catch (e) {
          say((e instanceof Error && e.message && !/^[A-Z]\w+Error\b/.test(e.name ?? "") ? e.message : "") || box.dataset.failed);
        } finally {
          on.disabled = false;
        }
      });
      off?.addEventListener("click", async () => {
        off.disabled = true;
        try {
          const reg = registration ?? (await navigator.serviceWorker.getRegistration("/panel/"));
          const sub = reg ? await reg.pushManager.getSubscription() : null;
          if (sub) {
            const endpoint = sub.endpoint;
            await sub.unsubscribe();
            await post("/panel/account/push/remove", box, { endpoint });
          }
          location.reload();
        } catch {
          say(box.dataset.failed);
          off.disabled = false;
        }
      });
      later?.addEventListener("click", () => {
        try {
          localStorage.setItem(LATER, "1");
        } catch {
          // nowhere to remember it: the offer comes back next time
        }
        box.hidden = true;
      });
      draw();
    }
  }

  // The steps form, shorter. Each step folds to its name and a line of what it does; its button opens it. A step with an
  // error, the one in the address, a field the browser finds while searching the page or one it must show to say it is
  // invalid open by themselves. A message shows only the buttons it has, and "Add a button" for the next one, up to
  // three; the empty slots are left out of what is sent, which the server reads as no button, as it does an empty
  // slot. Without this script the form is as it was: every step open, every slot there.
  const stepsForm = document.querySelector("form.flow-form");
  if (stepsForm) {
    const steps = [...stepsForm.querySelectorAll("section.flow-step")];
    const setOpen = (section, open) => {
      const body = section.querySelector(":scope > .flow-step-body");
      const toggle = section.querySelector(":scope > h2 .flow-step-toggle");
      if (!body || !toggle) return;
      if (open) body.removeAttribute("hidden");
      else body.setAttribute("hidden", "until-found");
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
    };
    for (const section of steps) {
      const heading = section.querySelector(":scope > h2");
      if (!heading) continue;
      const body = document.createElement("div");
      body.className = "flow-step-body";
      body.id = `${section.id}-body`;
      while (heading.nextSibling) body.append(heading.nextSibling);
      section.append(body);
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "flow-step-toggle";
      toggle.setAttribute("aria-controls", body.id);
      const name = document.createElement("span");
      name.className = "flow-step-name";
      name.append(...heading.childNodes);
      const summary = document.createElement("span");
      summary.className = "flow-step-sum";
      summary.textContent = section.dataset.summary ?? "";
      toggle.append(name, summary);
      heading.append(toggle);
      toggle.addEventListener("click", () => setOpen(section, toggle.getAttribute("aria-expanded") !== "true"));
      body.addEventListener("beforematch", () => setOpen(section, true));
      setOpen(section, section.classList.contains("flow-step-bad") || location.hash === `#${section.id}`);
    }
    // A link to a step (the list of errors at the top) opens it.
    addEventListener("hashchange", () => {
      const section = steps.find((x) => `#${x.id}` === location.hash);
      if (section) setOpen(section, true);
    });
    // A field the browser must point at as invalid is never inside a folded step.
    stepsForm.addEventListener("invalid", (e) => {
      const section = e.target instanceof Element ? e.target.closest("section.flow-step") : null;
      if (section) setOpen(section, true);
    }, true);
    for (const set of stepsForm.querySelectorAll("fieldset[data-buttons]")) {
      const slots = [...set.querySelectorAll(":scope > .flow-button")];
      const used = (slot) => [...slot.querySelectorAll('input[type="text"], input[type="url"]')].some((f) => f.value.trim() !== "") || Boolean(slot.querySelector('[aria-invalid="true"]'));
      const show = (slot, on) => {
        slot.hidden = !on;
        for (const f of slot.querySelectorAll("input, select, textarea")) f.disabled = !on;
      };
      for (const slot of slots) show(slot, used(slot));
      const add = document.createElement("button");
      add.type = "button";
      add.className = "btn";
      add.textContent = set.dataset.add ?? "";
      const refresh = () => (add.hidden = !slots.some((x) => x.hidden));
      add.addEventListener("click", () => {
        const next = slots.find((x) => x.hidden);
        if (!next) return;
        show(next, true);
        refresh();
        next.querySelector('input[type="text"]')?.focus();
      });
      refresh();
      set.append(add);
    }
  }

  // The chart's days: without this script each one is a stop for the Tab key; with it they are one stop, and the
  // arrow keys (Home, End too) move from day to day. Each shows its numbers on focus, by CSS.
  for (const days of document.querySelectorAll("[data-chart-days]")) {
    const all = [...days.querySelectorAll(".chart-day")];
    if (!all.length) continue;
    all.forEach((d, i) => d.setAttribute("tabindex", i === all.length - 1 ? "0" : "-1"));
    days.addEventListener("keydown", (e) => {
      const i = all.indexOf(document.activeElement);
      if (i < 0 || e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented) return;
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: all.length - 1 }[e.key];
      if (to === undefined || to < 0 || to >= all.length) return;
      e.preventDefault();
      all[i].setAttribute("tabindex", "-1");
      all[to].setAttribute("tabindex", "0");
      all[to].focus();
    });
  }

  for (const el of document.querySelectorAll("time[datetime]")) localTime(el);
  for (const list of document.querySelectorAll("ol.thread")) regroup(list);

  // A destructive action asks in a dialog: the link to the page that asks the same gives way to the button that opens it.
  for (const button of document.querySelectorAll("button[data-ask][hidden]")) {
    const link = button.previousElementSibling;
    if (link && link.matches("a[data-ask]")) link.remove();
    button.hidden = false;
  }

  // <button commandfor="id" command="show-modal"> where the browser does not do it by itself.
  if (!("commandForElement" in HTMLButtonElement.prototype)) {
    document.addEventListener("click", (e) => {
      const button = e.target instanceof Element ? e.target.closest("button[commandfor]") : null;
      const target = button && document.getElementById(button.getAttribute("commandfor"));
      if (!(target instanceof HTMLDialogElement)) return;
      if (button.getAttribute("command") === "show-modal") target.showModal();
      else if (button.getAttribute("command") === "close") target.close();
    });
  }

  // A click on the backdrop closes a dialog where `closedby="any"` is not known yet. Press and release both outside.
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e, d) => {
      const r = d.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let down = false;
      dialog.addEventListener("pointerdown", (e) => (down = outside(e, dialog)));
      dialog.addEventListener("pointerup", (e) => {
        if (down && outside(e, dialog)) dialog.close();
      });
    }
  }

  // Escape hides the tooltip of an icon button, or of the folded menu, without moving the pointer or the focus. It
  // comes back on the next one.
  const TIPPED = ".btn-icon, .folded .side a, .folded .side button";
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    for (const b of document.querySelectorAll(TIPPED)) if (b.matches(":hover, :focus-visible")) b.dataset.tipOff = "";
  });
  const tipBack = (e) => {
    if (e.target instanceof Element && e.target.matches(TIPPED)) delete e.target.dataset.tipOff;
  };
  document.addEventListener("focusout", tipBack);
  document.addEventListener("pointerleave", tipBack, true);

  // Characters left in a text area with a limit.
  for (const area of document.querySelectorAll("textarea[data-count]")) {
    const out = document.getElementById(area.dataset.count);
    if (!out) continue;
    // A limit in bytes (Instagram's 1000 for a message) counts what is sent: UTF-8, line breaks as one "\n", without
    // the whitespace around the whole text, as the server counts it.
    const bytes = area.dataset.bytes ? Number(area.dataset.bytes) : 0;
    const utf8 = new TextEncoder();
    const show = () => (out.textContent = bytes ? `${utf8.encode(area.value.replace(/\r\n?/g, "\n").trim()).length} / ${bytes} ${area.dataset.unit ?? ""}`.trim() : `${area.value.length} / ${area.maxLength}`);
    area.addEventListener("input", show);
    show();
  }

  // "Add another message": a copy of the last, empty one, with its own number and ids.
  for (const group of document.querySelectorAll("[data-variants]")) {
    const button = group.querySelector("[data-add-variant]");
    if (!button) continue;
    button.hidden = false;
    button.addEventListener("click", () => {
      const all = group.querySelectorAll(".variant");
      const copy = all[all.length - 1].cloneNode(true);
      const n = all.length;
      for (const el of copy.querySelectorAll("[id]")) el.id = el.id.replace(/\d+$/, String(n));
      for (const el of copy.querySelectorAll("label[for]")) el.htmlFor = el.htmlFor.replace(/\d+$/, String(n));
      for (const el of copy.querySelectorAll("output, .field-weight .hint")) el.remove();
      const area = copy.querySelector("textarea");
      area.value = "";
      area.required = false;
      area.removeAttribute("data-count");
      copy.querySelector("input[type=number]").value = "1";
      copy.querySelector("label").textContent = group.dataset.item.replace("{n}", String(n + 1));
      button.before(copy);
      area.focus();
    });
  }

  // Picking a file fills the text area next to it, so the import is one plain form.
  for (const input of document.querySelectorAll("input[type=file][data-fill]")) {
    input.addEventListener("change", async () => {
      const target = document.getElementById(input.dataset.fill);
      const file = input.files && input.files[0];
      if (target && file) target.value = await file.text();
    });
  }

  // My account: a theme applies as soon as it is picked, and is saved in the background with the same form's token.
  // If the save fails, the theme that was saved comes back and the page says so. Without this script the form and
  // its Save button do it all, as before. The language still waits for Save: it changes the page's words.
  const prefs = document.querySelector("form[data-live-theme]");
  if (prefs) {
    const root = document.documentElement;
    const meta = document.querySelector('meta[name="color-scheme"]');
    const status = prefs.querySelector("[data-theme-status]");
    const hint = document.getElementById("theme-hint");
    const radios = [...prefs.querySelectorAll('input[name="theme"]')];
    if (hint) {
      hint.hidden = false;
      hint.closest("fieldset")?.setAttribute("aria-describedby", hint.id);
    }
    let saved = radios.find((r) => r.checked)?.value ?? "auto";
    let asked = 0;
    const apply = (theme) => {
      root.dataset.theme = theme;
      if (meta) meta.content = theme === "auto" ? "light dark" : theme;
      for (const r of radios) r.checked = r.value === theme;
    };
    const failed = () => {
      prefs.querySelector("[data-theme-error]")?.remove();
      const note = document.createElement("p");
      note.className = "notice notice-error";
      note.setAttribute("role", "alert");
      note.dataset.themeError = "";
      note.textContent = prefs.dataset.failed;
      prefs.prepend(note);
    };
    for (const radio of radios) {
      radio.addEventListener("change", async () => {
        if (!radio.checked) return;
        const theme = radio.value;
        const mine = ++asked;
        apply(theme);
        prefs.querySelector("[data-theme-error]")?.remove();
        if (status) status.textContent = "";
        let ok = false;
        try {
          const body = new URLSearchParams({ csrf: prefs.elements.csrf.value, theme, only: "theme" });
          const res = await fetch(prefs.action, { method: "POST", body, credentials: "same-origin", redirect: "manual", cache: "no-store", headers: { Accept: "application/json" } });
          ok = res.ok && (await res.json()).ok === true;
        } catch {
          ok = false;
        }
        if (mine !== asked) return; // a later choice is on its way: it decides
        if (ok) {
          saved = theme;
          if (status) status.textContent = prefs.dataset.saved;
        } else {
          apply(saved);
          failed();
        }
      });
    }
  }

  // A form sent once is not sent twice.
  document.addEventListener("submit", (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || form.method === "dialog" || e.submitter?.formMethod === "dialog") return;
    if (form.dataset.sent) e.preventDefault();
    form.dataset.sent = "1";
  });
  // Coming back with the browser's Back button brings the page as it was left: let its forms be sent again.
  window.addEventListener("pageshow", () => {
    for (const form of document.forms) delete form.dataset.sent;
  });
})();

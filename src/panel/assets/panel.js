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

  // `pageEnd(el)`: the page scrolled so that `el` ends just above the composer kept at the bottom of the screen.
  const pageEnd = (el, behavior = "instant") => {
    const stuck = document.querySelector(".chat-compose-open");
    if (!stuck || typeof getComputedStyle !== "function" || getComputedStyle(stuck).position !== "sticky") return el.scrollIntoView({ behavior, block: "end" });
    window.scrollBy({ top: el.getBoundingClientRect().bottom - (window.innerHeight - stuck.offsetHeight - 12), behavior });
  };

  // A new automation's first step: with this script the canvas can open next, so "Crear" goes there. Without it the
  // server sends the steps form instead.
  for (const then of document.querySelectorAll("input[data-then]")) then.value = "canvas";

  // <trigger-change>
  // An automation's form, when its trigger changes: what that trigger cannot have (the fields whose data-for leaves it
  // out, which the stylesheet hides) is disabled, so the form never sends it, and comes back as it was if the trigger
  // changes back. The line that says why (which the stylesheet shows) is read out once, by the form's one status
  // region, only when the trigger changes: never while typing. Without this script the hidden fields are sent and the
  // server drops them (canHave in rules.js).
  const applies = (el, trigger) => {
    for (let box = el.closest("[data-for]"); box; box = box.parentElement?.closest("[data-for]") ?? null) if (!box.dataset.for.split(" ").includes(trigger)) return false;
    return true;
  };
  for (const form of document.querySelectorAll("form.rule-form")) {
    const radios = [...form.querySelectorAll('input[name="trigger"]')];
    if (!radios.length) continue;
    const say = form.querySelector("[data-trigger-say]");
    const sync = (announce) => {
      const trigger = radios.find((r) => r.checked)?.value ?? "comment";
      for (const c of form.querySelectorAll("input, textarea, select, button")) {
        if (c.name === "trigger" || c.type === "hidden" || c.type === "submit") continue;
        if (!applies(c, trigger)) {
          if (!c.disabled) {
            c.disabled = true;
            c.dataset.triggerOff = "1";
          }
        } else if (c.dataset.triggerOff) {
          c.disabled = false;
          delete c.dataset.triggerOff;
        }
      }
      if (announce && say) say.textContent = form.querySelector(`.trigger-why[data-for="${trigger}"]`)?.textContent ?? "";
      form.dispatchEvent(new CustomEvent("rb:trigger", { detail: { trigger } }));
    };
    sync(false);
    for (const r of radios) r.addEventListener("change", () => sync(true));
  }
  // </trigger-change>

  // <preview-builder>
  // The preview beside an automation's form, from what the form holds now: the same model and the same markup the
  // server writes (previewModel and previewBody in views.js; a test compares the two). Every field goes in as text.
  // `input`: { trigger, keyword, anyReply, message, reply, button, account, later }. `w`: the page's words.
  const previewModel = (input, w) => {
    const put = (s, o) => String(s ?? "").replace(/\{(\w+)\}/g, (m, k) => (k in o ? String(o[k]) : ""));
    const trigger = Object.hasOwn(w.where, input.trigger) ? input.trigger : "comment";
    const name = w.sample;
    const named = (text) => text.replace(/@?\{username\}/g, `@${name}`);
    const account = input.account || w.yourAccount;
    const keyword = String(input.keyword ?? "").trim();
    const said = trigger === "story_mention" ? w.storyMention : trigger === "mention" ? put(w.mentionText, { account }) : keyword || (trigger === "story_reply" && input.anyReply ? w.anyText : w.noKeyword);
    const reply = (trigger === "comment" || trigger === "mention") && String(input.reply ?? "").trim() ? named(String(input.reply).trim()) : null;
    const message = String(input.message ?? "").trim() ? named(String(input.message).trim()) : null;
    return { where: w.where[trigger], who: `@${name}`, said, replyWhere: reply && trigger === "mention" ? w.mentionReplyWhere : null, replyWho: reply ? account : null, reply, dmWhere: trigger === "mention" ? w.mentionDmWhere : w.dmWhere, message: message ?? (input.later ? w.messageLater : w.noMessage), empty: !message, button: message && input.button ? String(input.button) : null };
  };
  const buildPreview = (doc, m) => {
    const node = (tag, cls, text) => {
      const n = doc.createElement(tag);
      n.className = cls;
      if (text != null) n.textContent = text;
      return n;
    };
    const said = (cls, who, text, extra = "") => {
      const box = node("div", cls);
      if (who != null) box.append(node("p", "preview-who", who));
      box.append(node("p", `bubble preview-bubble${extra}`, text));
      return box;
    };
    const out = [node("p", "preview-where", m.where), said("preview-in", m.who, m.said)];
    if (m.replyWhere) out.push(node("p", "preview-where", m.replyWhere));
    if (m.reply) out.push(said("preview-reply", m.replyWho, m.reply));
    out.push(node("p", "preview-where", m.dmWhere));
    const dm = said("preview-out", null, m.message, m.empty ? " bubble-note" : "");
    if (m.button) dm.append(node("p", "preview-button", m.button));
    out.push(dm);
    return out;
  };
  // </preview-builder>

  // Redrawn as the owner types, changes the trigger or picks an account. Not a live region: a screen reader finds it
  // when it gets there, and nothing is read out while typing.
  for (const aside of document.querySelectorAll("[data-preview]")) {
    const form = aside.previousElementSibling?.matches("form.rule-form") ? aside.previousElementSibling : null;
    const body = aside.querySelector("[data-preview-body]");
    if (!form || !body) continue;
    let data;
    try {
      data = JSON.parse(aside.dataset.preview);
    } catch {
      continue;
    }
    const value = (sel) => form.querySelector(sel)?.value ?? "";
    const firstFilled = (name) => [...form.querySelectorAll(`textarea[name="${name}"]`)].map((x) => x.value.trim()).find(Boolean) ?? "";
    const draw = () => {
      const select = form.querySelector('select[name="account_id"]');
      const account = select?.value ? (select.selectedOptions[0]?.textContent ?? "") : data.account;
      const trigger = form.querySelector('input[name="trigger"]:checked')?.value ?? "comment";
      const input = {
        trigger,
        keyword: value('textarea[name="keywords"]').split("\n").map((k) => k.trim()).find(Boolean) ?? "",
        anyReply: Boolean(form.querySelector('input[name="any_reply"]')?.checked),
        message: data.locked ? data.message : firstFilled("dm_text"),
        // A mention's public reply has its own field.
        reply: firstFilled(trigger === "mention" ? "mention_reply" : "public_reply"),
        button: data.button,
        account,
        later: data.later,
      };
      body.replaceChildren(...buildPreview(document, previewModel(input, data.words)));
    };
    form.addEventListener("input", draw);
    form.addEventListener("change", draw);
    form.addEventListener("rb:trigger", draw);
    draw();
  }

  // The open tab of Ajustes in sight, when the row of tabs scrolls on a narrow screen.
  document.querySelector('.tabs [aria-current="page"], .tabs [aria-current="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });

  // <duration>
  // How long is left, in words: "menos de 1 min", "59 min", "1 h", "23 h 59 min", "1 día", "1 día y 1 h", "7 días".
  // Whole minutes, rounded down; a part that is zero is left out. The server writes the same (duration in views.js;
  // a test compares the two). `words`: t.inbox.duration of the page's language.
  const duration = (ms, words, lang) => {
    const put = (s, o) => String(s ?? "").replace(/\{(\w+)\}/g, (m, k) => (k in o ? String(o[k]) : m));
    const minutes = Math.floor(Math.max(0, Number(ms) || 0) / 60_000);
    if (minutes < 1) return String(words.lessThanMinute);
    if (minutes < 60) return put(words.minutes, { m: minutes });
    if (minutes < 24 * 60) {
      const h = Math.floor(minutes / 60);
      const m = minutes % 60;
      return m ? put(words.hours, { h, m }) : put(words.hour, { h });
    }
    const d = Math.floor(minutes / (24 * 60));
    const h = Math.floor((minutes % (24 * 60)) / 60);
    const days = put(words.day[new Intl.PluralRules(lang).select(d)] ?? words.day.other, { n: d });
    return h ? put(words.dayHours, { days, h }) : days;
  };
  // </duration>

  // <message-builder>
  // One message of a conversation, built node by node from the fields the server sends (its messageView): the same
  // markup the server writes (a test compares the two). Every field goes in as text, never as markup. `icon(kind)`
  // gives a copy of the icon for "auto" (an automation's message), "out" (any other of the account's) or a status's
  // kind (on, sent, failed, queued, dry_run). A status is its icon and its words (buildStatus, also used while sending).
  const buildStatus = (doc, s, icon) => {
    const span = doc.createElement("span");
    span.className = `msg-status msg-status-${s.kind}`;
    const mark = icon(s.kind);
    if (mark) span.append(mark);
    const words = doc.createElement("span");
    words.textContent = String(s.label);
    span.append(words);
    return span;
  };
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
    if (v.status && /^[a-z_]{1,20}$/.test(v.status.kind)) meta.append(doc.createTextNode(" "), buildStatus(doc, v.status, icon));
    if (v.error) meta.append(doc.createTextNode(" "), el("span", "err", v.error));
    if (v.retry) {
      const again = el("button", "btn msg-retry", v.retry);
      again.setAttribute("type", "submit");
      again.setAttribute("form", "retry-form");
      again.setAttribute("name", "message");
      again.setAttribute("value", String(Number(v.id)));
      meta.append(doc.createTextNode(" "), again);
    }
    body.append(meta);
    li.append(body);
    return li;
  };
  // </message-builder>

  // Dates arrive in UTC: shown in the reader's own time zone, in the page's language. A message's time is the hour
  // alone ("time"); the line between days of a conversation is the day alone ("day").
  const lang = document.documentElement.lang || undefined;
  const relative = new Intl.RelativeTimeFormat(lang, { numeric: "auto" });
  const formats = {
    full: new Intl.DateTimeFormat(lang, { dateStyle: "short", timeStyle: "short" }),
    time: new Intl.DateTimeFormat(lang, { timeStyle: "short" }),
    day: new Intl.DateTimeFormat(lang, { dateStyle: "long" }),
  };
  // "when": a conversation's last message in the list, as short as it can be said: the hour today, "yesterday", the
  // weekday this week, the date before. "ago": how long ago, kept current.
  const weekday = new Intl.DateTimeFormat(lang, { weekday: "long" });
  const shortDate = new Intl.DateTimeFormat(lang, { dateStyle: "short" });
  const daysAgo = (d) => {
    const today = new Date();
    return Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86_400_000);
  };
  const upper = (text) => text.charAt(0).toLocaleUpperCase(lang) + text.slice(1);
  const agoText = (d) => {
    const s = Math.round((d.getTime() - Date.now()) / 1000);
    const a = Math.abs(s);
    if (a < 3600) return relative.format(a < 60 ? 0 : Math.round(s / 60), "minute");
    if (a < 86_400) return relative.format(Math.round(s / 3600), "hour");
    return relative.format(Math.round(s / 86_400), "day");
  };
  const localTime = (el) => {
    const d = new Date(el.dateTime);
    if (Number.isNaN(d.getTime()) || el.dataset.fmt === "day") return;
    const fmt = el.dataset.fmt;
    if (fmt === "when") {
      const n = daysAgo(d);
      el.textContent = n <= 0 ? formats.time.format(d) : n === 1 ? upper(relative.format(-1, "day")) : n < 7 ? upper(weekday.format(d)) : shortDate.format(d);
      el.title = formats.full.format(d);
    } else if (fmt === "ago") el.textContent = agoText(d);
    else el.textContent = (formats[fmt] ?? formats.full).format(d);
  };
  // A conversation's days and runs, in the reader's time zone: a line before each day's first message ("Today",
  // "Yesterday" or the date), and a message by the same author within a few minutes of the one before joins its run
  // (its name and initial are then only read out). The server draws the same in UTC; this redraws it.
  const RUN_MS = 10 * 60_000;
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
    const avatar = el("span", `avatar avatar-t${Math.abs(Number(v.tint) || 0) % 6}`, v.initials);
    avatar.setAttribute("aria-hidden", "true");
    const top = el("span", "convo-top");
    top.append(el("strong", "convo-name", v.name));
    if (v.closed) top.append(doc.createTextNode(" "), el("span", "pill pill-off", v.closed));
    if (v.simulated) top.append(doc.createTextNode(" "), el("span", "pill pill-sim", v.simulated));
    const at = el("span", "convo-when");
    if (v.when) {
      const time = el("time", null, v.when.text);
      time.setAttribute("datetime", v.when.iso);
      time.setAttribute("data-fmt", "when");
      at.append(time);
    } else at.append(doc.createTextNode(String(v.never ?? "")));
    top.append(at);
    const bottom = el("span", "convo-bottom");
    const last = el("span", "convo-last");
    if (v.you) last.append(el("span", "convo-who", v.you));
    last.append(doc.createTextNode(String(v.last ?? "")));
    bottom.append(last);
    if (v.unread) {
      const count = el("span", "convo-count");
      const shown = el("span", null, v.count);
      shown.setAttribute("aria-hidden", "true");
      count.append(shown, el("span", "sr-only", v.unread));
      bottom.append(count);
    }
    a.append(avatar, top, bottom);
    li.append(a);
    return li;
  };
  // </convo-builder>

  // <live-watch>
  // Whether a live stream can be trusted, from when it was opened and what it brought: "waiting" for its first event,
  // "ok", or "stale". A stream must bring its "ready" event within READY_MS of being opened, and after that something
  // (an event or a ping) at least every two heartbeats. A proxy that holds the stream back (one that keeps the whole
  // response, or compresses it and waits for more) opens it and then brings nothing: that is "stale", never an error
  // the browser would see. `now`, `openedAt`, `lastAt`: milliseconds; `heartbeat`: the server's, from "ready".
  const READY_MS = 10_000;
  const liveWatch = ({ now, openedAt, lastAt = 0, ready = false, heartbeat = 15_000 }) => {
    if (!ready) return now - openedAt > READY_MS ? "stale" : "waiting";
    return now - Math.max(lastAt, openedAt) > 2 * Math.max(1000, heartbeat) ? "stale" : "ok";
  };
  // </live-watch>

  // Live updates, on every page of the panel. While the tab is in sight it listens to the server's stream
  // (/panel/events): ids and counts only, never content. The menu's unread number follows on any page, leaving out the
  // conversation open and in sight here. In an open conversation its new messages are added at the end and a changed
  // one is redrawn (a status, a reaction, an edit), both built from the JSON the page asks for; new ones are said once
  // to screen readers. The view follows the newest message while the reader is at the bottom; one who scrolled up stays
  // where they are, with a button that says how many came. A list of conversations is redrawn in place. A hidden tab
  // listens to nothing.
  // A stream that never opens, keeps failing, or opens and then brings nothing (see liveWatch) gives way to asking
  // every few seconds, and is tried again later. A note says "Reconnecting" only while neither works. Without this
  // script every page is still a page, current when it is loaded.
  const nav = document.getElementById("side-nav");
  if (nav?.dataset.events) {
    const live = document.querySelector("[data-live]");
    const thread = document.querySelector("[data-thread]");
    const openId = thread ? Number(thread.dataset.convo) || null : null;
    const lists = [...document.querySelectorAll("[data-rows]")];
    const announce = document.getElementById("thread-announce");
    const listAnnounce = document.getElementById("inbox-announce");
    const icons = document.getElementById("msg-icons");
    const down = document.querySelector("[data-live-down]");
    const pill = document.querySelector(".chat-new");
    const compose = document.querySelector("form[data-chat]");
    let latest = live ? Number(live.dataset.latest) || 0 : 0;
    let changed = Number(thread?.dataset.changed ?? live?.dataset.changed) || 0;
    let listMark = null;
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
    // Said once to screen readers: the region is emptied first, so the same words said again are heard again.
    // Screen readers (VoiceOver above all) skip a message equal to the one before, even with the region emptied in
    // between: a repeat gets a no-break space at the end, which is not read but makes it differ.
    let lastSaid = "";
    const say = (region, text) => {
      if (!region) return;
      let message = String(text ?? "");
      if (message === lastSaid) message += "\u00A0";
      lastSaid = message;
      region.textContent = "";
      setTimeout(() => (region.textContent = message), 60);
    };
    // The number next to the inbox in the menu.
    const badge = (n) => {
      const label = nav.querySelector('a[href="/panel/inbox"] .side-label');
      if (!label || !Number.isInteger(n) || n < 0) return;
      if (!n) for (const seg of document.querySelectorAll("[data-unread-segment]")) seg.hidden = true;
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
      // The inbox's "Unread" segment carries the same number.
      for (const seg of document.querySelectorAll("[data-unread-segment]")) {
        seg.textContent = n ? new Intl.NumberFormat(document.documentElement.lang || undefined).format(n) : "";
        seg.hidden = !n;
      }
    };
    // The icons in #msg-icons, in the server's order (MSG_ICONS in views.js).
    const ICON_KINDS = ["auto", "out", "on", "sent", "failed", "queued", "dry_run"];
    const icon = (kind) => {
      const svgs = icons?.content.querySelectorAll("svg");
      const svg = svgs?.[Math.max(0, ICON_KINDS.indexOf(kind))];
      return svg ? svg.cloneNode(true) : null;
    };
    const build = (v) => {
      const li = buildMessage(document, v, icon);
      const time = li.querySelector("time");
      if (time) localTime(time);
      return li;
    };

    // ---- where the reader is ----
    // On a desk the conversation scrolls in its own box; on a phone the page scrolls, with the composer kept at the
    // bottom of the screen. "At the bottom": the newest message is in sight, or nearly.
    const scroller = thread?.closest(".chat-scroll") ?? null;
    const NEAR = 96;
    const inBox = () => Boolean(scroller) && typeof getComputedStyle === "function" && getComputedStyle(scroller).overflowY !== "visible";
    const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const atBottom = () => {
      if (!thread) return false;
      if (inBox()) return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < NEAR;
      const last = thread.lastElementChild;
      if (!last || thread.hidden) return true;
      const bottom = last.getBoundingClientRect().bottom;
      const limit = compose && !compose.hidden ? Math.min(window.innerHeight, compose.getBoundingClientRect().top) : window.innerHeight;
      return bottom > 0 && bottom - limit < NEAR;
    };
    const toBottom = (smooth = false) => {
      if (!thread) return;
      const behavior = smooth && !reduced() ? "smooth" : "instant";
      if (inBox()) scroller.scrollTo({ top: scroller.scrollHeight, behavior });
      else if (thread.lastElementChild) pageEnd(thread.lastElementChild, behavior);
    };
    // A change to the thread that keeps the reader where they are: at the bottom they stay at the bottom; elsewhere
    // the first message in sight stays where it was on the screen (older messages added above, one redrawn taller).
    const keep = (change, { follow = null } = {}) => {
      const stick = follow ?? atBottom();
      let anchor = null;
      if (!stick && thread) {
        const top = inBox() ? scroller.getBoundingClientRect().top : 0;
        for (const li of thread.querySelectorAll(":scope > .msg")) {
          const r = li.getBoundingClientRect();
          if (r.bottom > top) {
            anchor = { li, top: r.top };
            break;
          }
        }
      }
      const out = change();
      if (stick) toBottom();
      else if (anchor?.li.isConnected) {
        const delta = anchor.li.getBoundingClientRect().top - anchor.top;
        if (Math.abs(delta) >= 1) {
          if (inBox()) scroller.scrollTop += delta;
          else window.scrollBy({ top: delta, behavior: "instant" });
        }
      }
      return out;
    };
    // The button that says how many new messages came while the reader was further up, and takes them down.
    let unseen = 0;
    const drawPill = () => {
      if (!pill) return;
      pill.hidden = unseen === 0;
      const words = pill.firstElementChild;
      if (words) words.textContent = unseen === 1 ? pill.dataset.one : (pill.dataset.many ?? "").replace("{n}", String(unseen));
    };
    const seenAll = () => {
      if (!unseen) return;
      unseen = 0;
      drawPill();
    };
    // On a phone the composer stays at the bottom of the screen: the new-messages button sits just above it.
    if (thread && compose && typeof ResizeObserver === "function") new ResizeObserver(() => document.documentElement.style.setProperty("--compose-h", `${compose.offsetHeight}px`)).observe(compose);
    if (thread) {
      const onScroll = () => {
        if (atBottom()) seenAll();
      };
      // The box changes from page to window at the desk's width: listen to both.
      if (scroller) scroller.addEventListener("scroll", onScroll, { passive: true });
      window.addEventListener("scroll", onScroll, { passive: true });
      pill?.addEventListener("click", () => {
        toBottom(true);
        seenAll();
        scroller?.focus({ preventScroll: true });
      });
    }

    // ---- the open conversation ----
    // The messages this page sent, and what was said about each: "sent" and "failed" are said once.
    const mine = new Map();
    const told = (v) => {
      const id = Number(v.id);
      if (!mine.has(id) || !compose) return;
      const kind = v.status?.kind;
      const was = mine.get(id);
      if (kind === was) return;
      mine.set(id, kind);
      if (kind === "on" || (kind === "sent" && was !== "on")) say(announce, compose.dataset.announceSent);
      else if (kind === "failed") say(announce, compose.dataset.announceFailed);
    };
    const showThread = () => {
      if (!thread.hidden) return;
      thread.hidden = false;
      const empty = scroller?.querySelector(":scope > .empty");
      if (empty) empty.hidden = true;
    };
    // The open conversation's new messages (after the last one here) and its changed ones (since the last mark),
    // asked for as read when the tab is in sight. false when they could not all be shown here.
    const sync = async () => {
      const res = await ask(`${thread.dataset.thread}?after=${after}&since=${changed}${document.hidden ? "" : "&read=1"}`);
      if (!res.ok) return true;
      const body = await res.json();
      const fresh = Array.isArray(body.messages) ? body.messages : [];
      const redrawn = Array.isArray(body.changed) ? body.changed : [];
      const gone = Array.isArray(body.gone) ? body.gone : [];
      const follow = atBottom();
      let added = 0;
      let theirs = 0;
      let lastText = "";
      keep(
        () => {
          for (const id of gone) document.getElementById(`msg-${Number(id)}`)?.remove();
          for (const v of [...redrawn, ...fresh]) {
            const id = Number(v.id);
            if (!Number.isInteger(id)) continue;
            const li = build(v);
            const old = document.getElementById(`msg-${id}`);
            if (old) {
              li.classList.toggle("msg-latest", old.classList.contains("msg-latest"));
              old.replaceWith(li);
            } else if (id > after && fresh.includes(v)) {
              thread.append(li);
              added++;
              if (!mine.has(id)) {
                theirs++;
                if (v.side === "in" && typeof v.body === "string") lastText = v.body;
              }
            }
            if (id > after && fresh.includes(v)) after = id;
            told(v);
          }
          if (added || gone.length || redrawn.length) regroup(thread);
          if (added) showThread();
        },
        { follow },
      );
      if (Number(body.mark) > changed) changed = Number(body.mark);
      if (theirs) {
        if (!follow) {
          unseen += theirs;
          drawPill();
        }
        // One new message is said with its start (100 characters), so two in a row are both heard.
        const start = theirs === 1 && lastText ? ` ${[...lastText.replace(/\s+/g, " ").trim()].slice(0, 100).join("")}` : "";
        say(announce, theirs === 1 ? `${thread.dataset.one}${start}` : thread.dataset.many.replace("{n}", String(theirs)));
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
        const wasUnread = old?.querySelector(".convo-count .sr-only")?.textContent ?? "";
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
      if (listAnnounce && fresh.length) say(listAnnounce, fresh.length === 1 ? listAnnounce.dataset.one.replace("{name}", fresh[0]) : listAnnounce.dataset.many.replace("{n}", String(fresh.length)));
    };

    // What has to be done, gathered from the events of a moment and done once.
    const want = { sync: false, list: false };
    let running = false;
    let again = false;
    const run = async () => {
      if (running) return void (again = true);
      running = true;
      try {
        do {
          again = false;
          const { sync: s, list } = want;
          want.sync = false;
          want.list = false;
          if (thread && s && !(await sync())) show(live?.dataset.text ?? "");
          if (list) for (const box of lists) await redraw(box);
        } while (again || want.sync || want.list);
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
    // A catch-up: where the page is against the server's newest message, last change and list.
    const caught = (state) => {
      if (Number.isInteger(state.unread)) badge(state.unread);
      if (Number(state.latest) > latest) {
        latest = Number(state.latest);
        want.sync = true;
        want.list = true;
      }
      if (Number(state.changed) > changed) {
        if (!thread) changed = Number(state.changed);
        want.sync = true;
        want.list = true;
      }
      if (typeof state.list === "string") {
        if (listMark !== null && state.list !== listMark) want.list = true;
        listMark = state.list;
      }
      if (want.sync || want.list) later();
    };

    // ---- the connection ----
    // "Reconnecting" shows only when neither the stream nor the asking has worked for a few seconds.
    let downTimer = null;
    const health = (ok) => {
      if (!down) return;
      if (ok) {
        clearTimeout(downTimer);
        downTimer = null;
        if (!down.hidden) {
          down.hidden = true;
          down.textContent = "";
        }
        return;
      }
      if (downTimer || !down.hidden) return;
      downTimer = setTimeout(() => {
        downTimer = null;
        down.textContent = down.dataset.liveDown;
        down.hidden = false;
      }, 6000);
    };
    const POLL_MS = 5000;
    const SSE_AGAIN_MS = 60_000;
    let source = null;
    let watch = null;
    let failures = 0;
    let polling = false;
    let timer = null;
    let retryTimer = null;
    let backoff = SSE_AGAIN_MS;
    const stream = { openedAt: 0, lastAt: 0, ready: false, heartbeat: 15_000 };
    const disconnect = () => {
      source?.close();
      source = null;
      clearInterval(watch);
      watch = null;
    };
    const check = async () => {
      try {
        const res = await ask(`${live.dataset.live}${openId ? `?open=${openId}` : ""}`);
        if (!res.ok) {
          // Signed out (a redirect) or refused: asking again will not help.
          if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) stopPolling();
          return health(false);
        }
        health(true);
        caught(await res.json());
      } catch {
        health(false); // offline for a moment: the next turn tries again
      }
    };
    const stopPolling = () => {
      clearInterval(timer);
      timer = null;
    };
    const startPolling = () => {
      if (!live || timer) return;
      timer = setInterval(check, POLL_MS);
    };
    // The stream gave up: ask now and then, and try the stream again later, waiting longer each time.
    const fallBack = (retry = true) => {
      disconnect();
      polling = true;
      if (!document.hidden) {
        check();
        startPolling();
      }
      clearTimeout(retryTimer);
      if (!retry) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!document.hidden) connect(true);
      }, backoff);
      backoff = Math.min(backoff * 2, 10 * 60_000);
    };
    // `trying`: a stream tried again while the page keeps asking; the asking stops once it proves itself.
    const connect = (trying = false) => {
      if (source || document.hidden || (polling && !trying)) return;
      if (typeof EventSource !== "function") return fallBack(false);
      source = new EventSource(`${nav.dataset.events}${openId ? `?open=${openId}` : ""}`);
      Object.assign(stream, { openedAt: Date.now(), lastAt: 0, ready: false });
      const alive = () => {
        stream.lastAt = Date.now();
        if (!stream.ready) {
          stream.ready = true;
          failures = 0;
          backoff = SSE_AGAIN_MS;
          if (polling) {
            polling = false;
            stopPolling();
          }
        }
        health(true);
      };
      watch = setInterval(() => {
        if (liveWatch({ now: Date.now(), ...stream }) === "stale") fallBack();
      }, 2000);
      source.addEventListener("error", () => {
        stream.ready = false;
        stream.openedAt = Date.now();
        health(false);
        if (source?.readyState === EventSource.CLOSED || ++failures >= 3) fallBack(source?.readyState !== EventSource.CLOSED);
      });
      source.addEventListener("ready", (e) => {
        const beat = Number(data(e).heartbeat);
        if (beat > 0) stream.heartbeat = beat;
        alive();
      });
      source.addEventListener("ping", alive);
      // Another tab of the same user took this stream's place (the server keeps a few per user): this one goes on
      // asking now and then, and opens a stream again when it is shown again, never straight away (no tug of war).
      source.addEventListener("replaced", () => fallBack(false));
      source.addEventListener("state", (e) => {
        alive();
        caught(data(e));
      });
      source.addEventListener("unread", (e) => {
        alive();
        badge(data(e).count);
      });
      source.addEventListener("conversations", () => {
        alive();
        if (!lists.length) return;
        want.list = true;
        later();
      });
      source.addEventListener("message", (e) => {
        alive();
        const m = data(e);
        const id = Number(m.id);
        if (!Number.isInteger(id)) return;
        latest = Math.max(latest, id);
        if (!thread || Number(m.conversation) !== openId) return;
        want.sync = true;
        later();
      });
    };
    const resume = () => {
      if (polling) {
        check();
        startPolling();
        if (!retryTimer) connect(true);
      } else connect();
    };
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        disconnect();
        stopPolling();
      } else resume();
    });
    // A page kept for the Back button closes its stream, and opens it again when it is shown.
    window.addEventListener("pagehide", () => {
      disconnect();
      stopPolling();
    });
    window.addEventListener("pageshow", (e) => {
      if (e.persisted) resume();
    });
    window.addEventListener("offline", () => health(false));
    window.addEventListener("online", () => {
      if (polling) check();
      else if (!source) connect();
    });
    connect();

    // ---- sending from the composer ----
    // With this script a reply is sent in the background: it shows at once at the end of the thread as "Sending",
    // the text box empties and keeps the focus, and its status follows by itself (queued, sent, seen, or failed with
    // why). A refusal (an empty text, too long, the window closed) puts the text back with the reason, as the page
    // without the script does; nothing was queued then. When the answer never comes, nobody knows whether it was
    // queued: the message says so and offers no "send again". Ctrl+Enter (Cmd+Enter) sends; Enter is a new line.
    const area = compose?.querySelector("textarea");
    if (thread && compose && area) {
      let pendingN = 0;
      const keys = document.getElementById("reply-keys");
      if (keys) {
        keys.hidden = false;
        area.setAttribute("aria-describedby", `${area.getAttribute("aria-describedby") ?? ""} reply-keys`.trim());
      }
      area.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) {
          e.preventDefault();
          compose.requestSubmit();
        }
      });
      const fieldError = (text) => {
        let p = document.getElementById("err-reply");
        if (!text) {
          p?.remove();
          area.removeAttribute("aria-invalid");
          area.setAttribute("aria-describedby", (area.getAttribute("aria-describedby") ?? "").replace(/\s*\berr-reply\b/g, ""));
          return;
        }
        if (!p) {
          p = document.createElement("p");
          p.id = "err-reply";
          p.className = "field-error";
          p.setAttribute("role", "alert");
          compose.append(p);
        }
        p.textContent = text;
        area.setAttribute("aria-invalid", "true");
        if (!/\berr-reply\b/.test(area.getAttribute("aria-describedby") ?? "")) area.setAttribute("aria-describedby", `${area.getAttribute("aria-describedby") ?? ""} err-reply`.trim());
      };
      // The pending message's status, in place: "Sending", or the words of a failure.
      const mark = (li, kind, label, error = null) => {
        const meta = li.querySelector(".msg-meta");
        if (!meta) return;
        meta.querySelector(".msg-status")?.remove();
        meta.querySelector(".err")?.remove();
        meta.append(document.createTextNode(" "), buildStatus(document, { kind, label }, icon));
        if (error) {
          const err = document.createElement("span");
          err.className = "err";
          err.textContent = error;
          meta.append(document.createTextNode(" "), err);
        }
      };
      compose.addEventListener("submit", async (e) => {
        if (e.submitter?.formMethod === "dialog") return;
        e.preventDefault();
        const text = area.value;
        const typed = text.replace(/\r\n?/g, "\n").trim();
        const body = new URLSearchParams({ csrf: compose.elements.csrf?.value ?? "", text });
        fieldError(null);
        const v = { id: 0, side: "out", by: "you", avatar: null, who: compose.dataset.you, body: typed, note: false, deleted: false, edited: null, reaction: null, time: { iso: new Date().toISOString(), text: "" }, status: { kind: "queued", label: compose.dataset.sending }, error: null, retry: null };
        const li = build(v);
        li.id = `msg-pending-${++pendingN}`;
        li.classList.add("msg-pending");
        // After sending, the view always goes down to it.
        keep(() => {
          thread.append(li);
          showThread();
          regroup(thread);
        }, { follow: true });
        seenAll();
        // Emptied as a new form is (reset): an emptied box that is required would otherwise be shown as invalid.
        compose.reset();
        area.value = "";
        area.dispatchEvent(new Event("input"));
        area.focus({ preventScroll: true });
        let res = null;
        let answer = null;
        try {
          res = await fetch(compose.action, { method: "POST", body, credentials: "same-origin", redirect: "manual", cache: "no-store", headers: { Accept: "application/json" } });
          answer = await res.json().catch(() => null);
        } catch {
          res = null;
        } finally {
          delete compose.dataset.sent;
        }
        if (res?.ok && answer?.ok === true && answer.message) {
          const id = Number(answer.message.id);
          mine.set(id, answer.message.status?.kind);
          const real = build(answer.message);
          keep(() => {
            // The live update may have brought it first.
            if (document.getElementById(`msg-${id}`)) li.remove();
            else li.replaceWith(real);
            regroup(thread);
          });
          return;
        }
        if (res && res.status >= 400 && res.status < 500 && answer?.ok === false) {
          // Refused: nothing was queued. The text comes back to be fixed, with why.
          keep(() => {
            li.remove();
            regroup(thread);
          });
          if (!area.value) {
            area.value = text;
            area.dispatchEvent(new Event("input"));
          }
          fieldError(typeof answer.error === "string" ? answer.error : compose.dataset.announceFailed);
          area.focus();
          return;
        }
        // No answer, or one that says nothing: it may have been queued. Never offered to be sent again from here.
        mark(li, "failed", compose.dataset.announceFailed, compose.dataset.unknown);
        say(announce, compose.dataset.unknown);
        want.sync = true;
        later();
      });

      // "Send again" on a reply that failed for good: the same message back in the queue (the server checks that
      // nothing says it may have gone out).
      const retryForm = document.getElementById("retry-form");
      thread.addEventListener("click", async (e) => {
        const button = e.target instanceof Element ? e.target.closest("button.msg-retry") : null;
        if (!button || !retryForm) return;
        e.preventDefault();
        button.disabled = true;
        try {
          const res = await fetch(retryForm.action, { method: "POST", body: new URLSearchParams({ csrf: retryForm.elements.csrf?.value ?? "", message: button.value }), credentials: "same-origin", redirect: "manual", cache: "no-store", headers: { Accept: "application/json" } });
          const answer = await res.json().catch(() => null);
          const li = button.closest(".msg");
          if (res.ok && answer?.ok === true && answer.message && li) {
            mine.set(Number(answer.message.id), answer.message.status?.kind);
            keep(() => li.replaceWith(build(answer.message)));
            area.focus({ preventScroll: true });
            return;
          }
          const err = document.createElement("span");
          err.className = "err";
          err.setAttribute("role", "status");
          err.textContent = typeof answer?.error === "string" ? answer.error : compose.dataset.announceFailed;
          button.replaceWith(err);
        } catch {
          button.disabled = false;
        }
      });
    }

    // ---- older messages ----
    // "Show earlier messages" adds them above, a page at a time, without moving what is in sight; so does reaching
    // the top of the thread after scrolling. Without this script the link opens a page of the older ones.
    const olderLink = document.querySelector("a[data-older]");
    if (thread && olderLink) {
      let loading = false;
      let scrolled = false;
      const loadOlder = async () => {
        const first = thread.querySelector(":scope > .msg");
        const firstId = Number(first?.id.replace("msg-", ""));
        if (loading || !Number.isInteger(firstId)) return;
        loading = true;
        olderLink.setAttribute("aria-busy", "true");
        olderLink.parentElement?.querySelector(".err")?.remove();
        try {
          const res = await ask(`${olderLink.dataset.older}?before=${firstId}`);
          if (!res.ok) throw new Error("older");
          const body = await res.json();
          const list = Array.isArray(body.messages) ? body.messages : [];
          keep(
            () => {
              const nodes = list.filter((v) => !document.getElementById(`msg-${Number(v.id)}`)).map(build);
              thread.prepend(...nodes);
              regroup(thread);
            },
            { follow: false },
          );
          if (!body.older || !list.length) {
            const box = olderLink.closest("p");
            if (document.activeElement === olderLink) scroller?.focus({ preventScroll: true });
            box?.remove();
          } else olderLink.href = `${location.pathname}?before=${Number(list[0].id)}`;
        } catch {
          const err = document.createElement("span");
          err.className = "err";
          err.setAttribute("role", "status");
          err.textContent = olderLink.dataset.failed;
          olderLink.after(document.createTextNode(" "), err);
        } finally {
          loading = false;
          olderLink.removeAttribute("aria-busy");
        }
      };
      olderLink.addEventListener("click", (e) => {
        e.preventDefault();
        loadOlder();
      });
      if (typeof IntersectionObserver === "function") {
        (inBox() ? scroller : window).addEventListener("scroll", () => (scrolled = true), { once: true, passive: true });
        new IntersectionObserver((entries) => {
          if (scrolled && entries.some((x) => x.isIntersecting)) loadOlder();
        }, { root: inBox() ? scroller : null, rootMargin: "200px 0px 0px 0px" }).observe(olderLink);
      }
    }

    // ---- the window to reply, kept current ----
    // "You can reply for 3 h 12 min more" counts down as time passes; once the window closes the composer says so
    // and its text box and button are switched off, as the server would refuse the reply. The server's clock counts:
    // the page knows how far the browser's is from it.
    const note = document.getElementById("window-note");
    const noteText = note?.querySelector("[data-window-text]");
    if (note && noteText && note.dataset.age) {
      const DAY = 86_400_000;
      // How long ago the person wrote, as the server counted it when it wrote the page, and the time since then.
      const loaded = Date.now();
      const put = (s, o) => String(s ?? "").replace(/\{(\w+)\}/g, (m, k) => (k in o ? String(o[k]) : m));
      let words = {};
      try {
        words = JSON.parse(note.dataset.duration ?? "{}");
      } catch {
        // the words stay the server's until the page is loaded again
      }
      const leftText = (ms) => (words.day ? duration(ms, words, document.documentElement.lang || undefined) : noteText.textContent);
      let every = null;
      const tickWindow = () => {
        const age = Number(note.dataset.age) + (Date.now() - loaded);
        let text;
        if (age < DAY) text = put(note.dataset.open, { left: leftText(DAY - age) });
        else if (note.dataset.human && age < 7 * DAY) text = put(note.dataset.humanText, { left: leftText(7 * DAY - age) });
        else {
          text = note.dataset.closed;
          clearInterval(every);
          for (const f of compose?.querySelectorAll("textarea, button[type=submit]") ?? []) f.disabled = true;
        }
        if (noteText.textContent !== text) noteText.textContent = text;
        // The contact's panel shows the same window as a bar and in words.
        const open = age < DAY || (note.dataset.human && age < 7 * DAY);
        const rest = open ? (age < DAY ? DAY : 7 * DAY) - age : 0;
        const bar = document.querySelector("[data-window-bar]");
        if (bar) bar.value = Math.max(0, Math.min(Number(bar.max) || DAY, rest));
        const words = document.querySelector("[data-window-left]");
        if (words && open) words.textContent = leftText(rest);
      };
      tickWindow();
      every = setInterval(tickWindow, 30_000);
    }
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

  // The conversation's subtitle is cut to one line: its title says it whole, as it reads now.
  const subTitle = () => {
    const sub = document.querySelector(".chat-sub");
    if (sub) sub.title = sub.textContent.trim();
  };
  for (const el of document.querySelectorAll("time[datetime]")) localTime(el);
  subTitle();
  for (const list of document.querySelectorAll("ol.thread")) regroup(list);
  // "5 minutes ago" stays true while the page is open.
  if (document.querySelector('time[data-fmt="ago"], time[data-fmt="when"]')) setInterval(() => {
    for (const el of document.querySelectorAll('time[data-fmt="ago"], time[data-fmt="when"]')) localTime(el);
    subTitle();
  }, 60_000);

  // Quick replies: without this script each is a link that opens the conversation with its text in the box. Here the
  // row becomes a toolbar (one stop for the Tab key, arrow keys between its buttons) whose buttons put the text where
  // the cursor is, replacing what is selected. Nothing is sent: the text can be changed first.
  const quick = document.querySelector("[data-quick]");
  const replyBox = document.getElementById("reply-text");
  const quickList = quick?.querySelector(".quick-list");
  if (quick && quickList && replyBox) {
    const bar = document.createElement("div");
    bar.className = "quick-list";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-labelledby", "quick-label");
    bar.setAttribute("aria-controls", "reply-text");
    bar.setAttribute("focusgroup", "toolbar wrap");
    const buttons = [...quickList.querySelectorAll("a[data-text]")].map((a) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip-btn";
      b.textContent = a.textContent;
      b.dataset.text = a.dataset.text;
      return b;
    });
    bar.append(...buttons);
    quickList.replaceWith(bar);
    bar.addEventListener("click", (e) => {
      const b = e.target instanceof Element ? e.target.closest("button[data-text]") : null;
      if (!b || replyBox.disabled) return;
      const start = replyBox.selectionStart ?? replyBox.value.length;
      const end = replyBox.selectionEnd ?? start;
      replyBox.setRangeText(b.dataset.text ?? "", start, end, "end");
      replyBox.dispatchEvent(new Event("input", { bubbles: true }));
      replyBox.focus();
    });
    // Where the browser has no focusgroup: one button in the Tab order, the arrows, Home and End move between them.
    if (!("focusGroup" in HTMLElement.prototype) && buttons.length) {
      buttons.forEach((b, i) => (b.tabIndex = i ? -1 : 0));
      bar.addEventListener("focusin", ({ target }) => {
        if (buttons.includes(target)) buttons.forEach((b) => (b.tabIndex = b === target ? 0 : -1));
      });
      bar.addEventListener("keydown", (e) => {
        const i = buttons.indexOf(document.activeElement);
        if (i < 0 || e.altKey || e.ctrlKey || e.metaKey) return;
        const rtl = getComputedStyle(bar).direction === "rtl";
        const step = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 }[e.key];
        const to = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : step ? (i + step + buttons.length) % buttons.length : -1;
        if (to < 0) return;
        e.preventDefault();
        buttons[to].focus();
      });
    }
  }

  // The contact's panel. On a wide screen it is a column of the page and "Details" hides it or shows it again (for
  // more room for the conversation); on a narrower one it opens over the page, as a popover, by itself.
  const details = document.querySelector(".chat-details[popovertarget]");
  const panel = document.getElementById("contact-panel");
  const inboxBox = panel?.closest(".inbox");
  if (details && panel && inboxBox) {
    // The stylesheet says when the panel is a column of the page (--panel-docks: 1, a container query).
    const wide = () => !panel.matches(":popover-open") && getComputedStyle(panel).getPropertyValue("--panel-docks").trim() === "1";
    const sync = () => {
      if (wide()) details.setAttribute("aria-expanded", String(!inboxBox.classList.contains("panel-hidden")));
      else {
        inboxBox.classList.remove("panel-hidden");
        details.removeAttribute("aria-expanded");
      }
    };
    details.addEventListener("click", (e) => {
      if (!wide()) return;
      e.preventDefault();
      inboxBox.classList.toggle("panel-hidden");
      sync();
    });
    if (typeof ResizeObserver === "function") new ResizeObserver(sync).observe(inboxBox);
    sync();
  }
  // Where the stylesheet cannot open a conversation at its newest message, the script does. On a phone the page itself
  // scrolls, and the stylesheet lands that message at the top of the screen: the script puts it at the bottom, just
  // above the composer, with the messages before it in sight. After the days and runs are redrawn, which may change
  // the thread's height.
  // Once more when the page has loaded (its fonts change the messages' height), unless the reader moved it meanwhile.
  const latestMessage = document.querySelector(".msg-latest");
  if (latestMessage && !location.hash) {
    const box = latestMessage.closest(".chat-scroll");
    const pageScrolls = !box || (typeof getComputedStyle === "function" && getComputedStyle(box).overflowY === "visible");
    if (pageScrolls) {
      pageEnd(latestMessage);
      const landed = window.scrollY;
      if (document.readyState !== "complete") window.addEventListener("load", () => window.scrollY === landed && pageEnd(latestMessage), { once: true });
    } else if (!CSS.supports("scroll-initial-target", "nearest")) latestMessage.scrollIntoView({ behavior: "instant", block: "nearest" });
  }

  // A destructive action asks in a dialog: the link to the page that asks the same gives way to the button that opens it.
  for (const button of document.querySelectorAll("button[data-ask][hidden]")) {
    const link = button.previousElementSibling;
    if (link && link.matches("a[data-ask]")) link.remove();
    button.hidden = false;
  }

  // The focus after a question closes. Opening a dialog closes every popover, so a question asked from inside the
  // contact's panel ("Detalles" on a laptop or a phone) has its button hidden by then: the dialog would give the focus
  // back to nothing. In that case it goes to "Detalles", which opens the panel again. "Detalles" takes the focus just
  // before the dialog opens, so the dialog itself gives it back there as it closes; each dialog also keeps who opened
  // it, and its close event moves the focus there if it still fell on nothing.
  const openers = new WeakMap();
  document.addEventListener(
    "click",
    (e) => {
      const button = e.target instanceof Element ? e.target.closest('button[commandfor][command="show-modal"]') : null;
      const target = button && document.getElementById(button.getAttribute("commandfor"));
      if (!(target instanceof HTMLDialogElement)) return;
      openers.set(target, button);
      const panel = button.closest("#contact-panel");
      const details = document.querySelector(".chat-details");
      if (panel?.matches(":popover-open") && details?.checkVisibility()) details.focus({ preventScroll: true });
    },
    true,
  );
  for (const dialog of document.querySelectorAll("dialog.ask")) {
    dialog.addEventListener("close", () => {
      const opener = openers.get(dialog);
      if (!opener || opener.checkVisibility() || !opener.closest("#contact-panel")) return;
      const details = document.querySelector(".chat-details");
      if (details?.checkVisibility()) details.focus();
    });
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
    const live = document.getElementById(`${area.dataset.count}-live`);
    const max = bytes || area.maxLength;
    // Said once when the text comes within 10% of its limit, and once when it goes over: never at every key.
    let band = "ok";
    const show = () => {
      const used = bytes ? utf8.encode(area.value.replace(/\r\n?/g, "\n").trim()).length : area.value.length;
      const left = max - used;
      out.textContent = (left >= 0 ? out.dataset.left : out.dataset.over).replace("{n}", String(Math.abs(left))).replace("{max}", String(max));
      const now = left < 0 ? "over" : left <= Math.ceil(max / 10) ? "near" : "ok";
      if (live && now !== band && now !== "ok") live.textContent = (now === "over" ? live.dataset.over : live.dataset.near).replace("{n}", String(Math.abs(left)));
      if (now === "ok" && live) live.textContent = "";
      band = now;
    };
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
      for (const el of copy.querySelectorAll(".count, [role=status], .field-weight .hint")) el.remove();
      copy.querySelector("textarea")?.removeAttribute("aria-describedby");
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

  // The session and an open tab. Neither the live stream nor the background checks keep a session alive, so a tab left
  // open with nobody at it still ends at the idle time. A tab in sight that somebody uses (a click, a key, a touch, the
  // wheel or a scroll since the last time) says so to the server now and then (/panel/session/alive, which counts as
  // using the session): at most once every 5 minutes, sooner with a short idle time. A hidden tab never does.
  {
    const nav = document.getElementById("side-nav");
    const url = nav?.dataset.alive;
    const idle = Number(nav?.dataset.idle) || 30 * 60_000;
    if (url) {
      const every = Math.min(5 * 60_000, Math.max(60_000, Math.floor(idle / 3)));
      let used = 0;
      let told = Date.now();
      const mark = () => (used = Date.now());
      for (const type of ["pointerdown", "keydown", "wheel", "touchstart", "scroll"]) window.addEventListener(type, mark, { passive: true, capture: true });
      setInterval(async () => {
        if (document.hidden || used <= told || Date.now() - told < every) return;
        const csrf = document.querySelector('input[name="csrf"]')?.value;
        if (!csrf) return;
        told = Date.now();
        try {
          await fetch(url, { method: "POST", body: new URLSearchParams({ csrf }), credentials: "same-origin", cache: "no-store", redirect: "manual", headers: { Accept: "application/json" } });
        } catch {
          // offline for a moment: the next one tries again
        }
      }, 30_000);
    }
  }

  // After a form. An error takes the focus, on its first wrong field or on the notice itself, unless the page already
  // puts it somewhere (autofocus). A success notice is a status region from the start, which many screen readers do
  // not read at load: its words are put back a moment later, so they are said once.
  {
    const error = document.querySelector("main [data-page-error]");
    if (error && !document.querySelector("[autofocus]")) (document.querySelector('main [aria-invalid="true"]') ?? error).focus();
    const done = document.querySelector("main [data-page-flash]");
    if (done) {
      const text = done.textContent;
      done.textContent = "";
      setTimeout(() => (done.textContent = text), 150);
    }
  }

  // Copy buttons: <button command="--copy" commandfor="id">, the text of that element; with data-copy-url, a value the
  // server gives only when asked (POST with the page's CSRF token), never kept in the page. The bubble beside the button
  // is the live region: it says "Copied" or that it failed, then empties.
  {
    const timers = new WeakMap();
    let lastMessage = "";
    const report = (button, ok) => {
      const tip = button.nextElementSibling;
      clearTimeout(timers.get(button));
      button.removeAttribute("data-done");
      button.removeAttribute("data-error");
      let message = (ok ? button.dataset.copiedText : button.dataset.failedText) ?? "";
      // VoiceOver skips a message equal to the one before: a no-break space makes it differ.
      if (message === lastMessage) message += "\u00A0";
      lastMessage = message;
      if (tip) tip.textContent = "";
      void button.offsetWidth;
      button.setAttribute(ok ? "data-done" : "data-error", "");
      requestAnimationFrame(() => tip && (tip.textContent = message));
      timers.set(
        button,
        setTimeout(() => {
          button.removeAttribute("data-done");
          button.removeAttribute("data-error");
          if (tip) tip.textContent = "";
        }, 2500),
      );
    };
    const fetchValue = async (url) => {
      const csrf = document.querySelector('input[name="csrf"]')?.value ?? "";
      const res = await fetch(url, { method: "POST", body: new URLSearchParams({ csrf }), credentials: "same-origin", cache: "no-store", redirect: "error", headers: { Accept: "application/json" } });
      const data = await res.json();
      if (!res.ok || data.ok !== true || typeof data.value !== "string") throw new Error("refused");
      return data.value;
    };
    const copy = async (button, target) => {
      const url = button.dataset.copyUrl;
      try {
        if (url) {
          // Safari only lets a page write to the clipboard during the click: a ClipboardItem that waits for the value
          // keeps that permission while the server answers.
          if (typeof ClipboardItem === "function" && navigator.clipboard?.write) {
            const blob = fetchValue(url).then((v) => new Blob([v], { type: "text/plain" }));
            await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
          } else await navigator.clipboard.writeText(await fetchValue(url));
        } else {
          const text = target.matches("input, textarea") ? target.value : target.innerText.trim();
          if (!text) return;
          await navigator.clipboard.writeText(text);
        }
        report(button, true);
      } catch {
        report(button, false);
      }
    };
    if ("CommandEvent" in window) {
      document.addEventListener(
        "command",
        (e) => {
          if (e.command === "--copy" && e.source instanceof HTMLButtonElement) copy(e.source, e.target);
        },
        true,
      );
    } else {
      document.addEventListener("click", (e) => {
        if (e.defaultPrevented) return;
        const button = e.target instanceof Element ? e.target.closest('button[command="--copy"]') : null;
        const target = button && document.getElementById(button.getAttribute("commandfor"));
        if (target) copy(button, target);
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

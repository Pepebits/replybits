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
  // markup the server writes (a test compares the two). Every field goes in as text, never as markup. `icon(side)`
  // gives a copy of the icon for "in" or "out".
  const buildMessage = (doc, v, icon) => {
    const el = (tag, cls, text) => {
      const n = doc.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = String(text);
      return n;
    };
    const side = v.side === "in" ? "in" : "out";
    const li = el("li", `msg msg-${side}${v.deleted ? " msg-deleted" : ""}`);
    li.id = `msg-${Number(v.id)}`;
    const who = el("p", "msg-who");
    const mark = icon(side);
    if (mark) who.append(mark);
    who.append(el("span", null, v.who));
    li.append(who, el("p", `bubble${v.note ? " bubble-note" : ""}`, v.body));
    if (v.reaction) li.append(el("p", "msg-reaction", v.reaction));
    const meta = el("p", "msg-meta");
    const time = el("time", null, v.time.text);
    time.setAttribute("datetime", v.time.iso);
    meta.append(time);
    if (v.edited) meta.append(doc.createTextNode(" "), el("span", "msg-edited", v.edited));
    if (v.status && /^[a-z_]{1,20}$/.test(v.status.kind)) meta.append(doc.createTextNode(" "), el("span", `badge badge-${v.status.kind}`, v.status.label));
    if (v.error) meta.append(doc.createTextNode(" "), el("span", "err", v.error));
    li.append(meta);
    return li;
  };
  // </message-builder>

  // The inbox: while the tab is in sight, ask every 20 seconds whether something came in. The menu's unread number
  // follows. In an open conversation its new messages are added at the end, built from JSON, and said once to screen
  // readers; the page keeps its place unless the reader was already at the bottom. Anything else new (another
  // conversation, an edit, a reaction, more than one check can bring) offers to reload instead: the page is never
  // rewritten under the reader. A hidden tab asks nothing; an ended session stops it.
  const live = document.querySelector("[data-live]");
  if (live) {
    let latest = Number(live.dataset.latest) || 0;
    let changed = Number(live.dataset.changed) || 0;
    const thread = document.querySelector("[data-thread]");
    const announce = document.getElementById("thread-announce");
    const icons = document.getElementById("msg-icons");
    let after = thread ? Number(thread.dataset.after) || 0 : 0;
    let timer = null;
    let busy = false;
    const stop = () => {
      clearInterval(timer);
      timer = null;
    };
    const ask = (url) => fetch(url, { credentials: "same-origin", redirect: "manual", cache: "no-store", headers: { Accept: "application/json" } });
    const show = (text) => {
      const again = document.createElement("a");
      again.href = location.pathname + location.search;
      again.textContent = live.dataset.reload;
      live.replaceChildren(document.createTextNode(`${text} `), again);
      live.hidden = false;
    };
    // The number next to the inbox in the menu.
    const badge = (n) => {
      const label = document.querySelector('#side-nav a[href="/panel/inbox"] .side-label');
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
      words.textContent = ` ${live.dataset.unreadLabel}`;
      count.replaceChildren(document.createTextNode(new Intl.NumberFormat(document.documentElement.lang || undefined).format(n)), words);
    };
    const icon = (side) => {
      const svgs = icons?.content.querySelectorAll("svg");
      const svg = svgs?.[side === "in" ? 0 : 1];
      return svg ? svg.cloneNode(true) : null;
    };
    const fmt = new Intl.DateTimeFormat(document.documentElement.lang || undefined, { dateStyle: "short", timeStyle: "short" });
    // The open conversation's new messages, at the end of the list. false when they could not all be added here.
    const append = async () => {
      const res = await ask(`${thread.dataset.thread}?after=${after}`);
      if (!res.ok) return false;
      const body = await res.json();
      const list = Array.isArray(body.messages) ? body.messages : [];
      const bottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120;
      let added = 0;
      for (const v of list) {
        if (!(Number(v.id) > after) || document.getElementById(`msg-${Number(v.id)}`)) continue;
        const li = buildMessage(document, v, icon);
        const time = li.querySelector("time");
        const d = new Date(time.dateTime);
        if (!Number.isNaN(d.getTime())) time.textContent = fmt.format(d);
        thread.append(li);
        after = Number(v.id);
        added++;
      }
      if (added) {
        thread.hidden = false;
        const empty = thread.previousElementSibling;
        if (empty?.matches(".empty")) empty.hidden = true;
        if (bottom) thread.lastElementChild.scrollIntoView({ block: "nearest" });
        if (announce) announce.textContent = added === 1 ? thread.dataset.one : thread.dataset.many.replace("{n}", String(added));
      }
      return !body.more;
    };
    const check = async () => {
      if (busy) return;
      busy = true;
      try {
        const res = await ask(live.dataset.live);
        if (!res.ok) return stop();
        const state = await res.json();
        badge(Number(state.unread));
        if (Number(state.latest) > latest) {
          const known = after;
          const whole = thread ? await append() : false;
          latest = Number(state.latest);
          // Something new that is not in this conversation, or more than fits: offer to reload.
          if (!whole || after === known || latest > after) show(live.dataset.text);
        }
        if (Number(state.changed) > changed) {
          changed = Number(state.changed);
          show(live.dataset.changedText);
        }
      } catch {
        // offline for a moment: the next turn tries again
      } finally {
        busy = false;
      }
    };
    const start = () => {
      if (!timer) timer = setInterval(check, 20_000);
    };
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) stop();
      else {
        check();
        start();
      }
    });
    if (!document.hidden) start();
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

  // Dates arrive in UTC: show them in the reader's own time zone.
  const fmt = new Intl.DateTimeFormat(document.documentElement.lang || undefined, { dateStyle: "short", timeStyle: "short" });
  for (const el of document.querySelectorAll("time[datetime]")) {
    const d = new Date(el.dateTime);
    if (!Number.isNaN(d.getTime())) el.textContent = fmt.format(d);
  }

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
    const show = () => (out.textContent = `${area.value.length} / ${area.maxLength}`);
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

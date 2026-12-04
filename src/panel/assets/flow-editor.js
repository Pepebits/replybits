// The steps of an automation on a canvas: cards joined by lines, moved and joined with the pointer or the keyboard,
// their fields in a side panel, the draft saved as it changes and published with one button. Loaded only on the
// editor page. Without it the page shows the draft drawn and in text, and the form edits it all.
// Everything is built with createElement / createElementNS and textContent: nothing is parsed as markup.
(() => {
  "use strict";
  const root = document.querySelector("[data-flow-editor]");
  if (!root) return;

  const SVG = "http://www.w3.org/2000/svg";
  const W = JSON.parse(root.dataset.words);
  const k = W.flows;
  const TAGS = JSON.parse(root.dataset.tags || "[]");
  const MAX_STEPS = Number(root.dataset.maxSteps) || 20;
  // The size of a card, as flows.js has it (a test checks they agree). A way out is a 44 px row.
  const CARD_W = 240;
  const CARD_HEAD = 62;
  const ROW_H = 44;
  const ROW_TEXT = 26;
  const CANVAS_MAX = 4000;
  const STEP = 20;
  const ADDABLE = ["message", "wait", "condition", "split", "tag"];
  const CONDITIONS = ["tapped", "clicked", "replied", "tag"];

  // <flow-model>
  // The model, with no page: the ways out of a step, joining one to a step, and the history of changes. The server
  // checks every graph again; a test runs this part on its own.
  const copy = (v) => JSON.parse(JSON.stringify(v));
  const stepIn = (steps, id) => steps.find((s) => s.id === id) ?? null;
  function outputsOf(s) {
    if (s.type === "message") return [...s.buttons.filter((b) => b.kind === "continue").map((b) => ({ key: b.id, to: b.next ?? null, button: b })), { key: "next", to: s.next ?? null }];
    if (s.type === "condition") return [{ key: "yes", to: s.yes ?? null }, { key: "no", to: s.no ?? null }];
    if (s.type === "split") return s.paths.map((p, i) => ({ key: `p${i}`, to: p.next ?? null }));
    return [{ key: "next", to: s.next ?? null }];
  }
  function setOutOf(s, key, to) {
    if (/^b[1-3]$/.test(key)) s.buttons.find((b) => b.id === key).next = to;
    else if (/^p[0-3]$/.test(key)) s.paths[Number(key.slice(1))].next = to;
    else if (key === "yes" || key === "no") s[key] = to;
    else s.next = to;
  }
  // Whether joining `from` to `to` would make a loop: `to` already leads back to `from`.
  function loops(steps, from, to) {
    if (!to) return false;
    if (from === to) return true;
    const seen = new Set();
    const walk = (id) => {
      if (id === from) return true;
      if (seen.has(id) || !stepIn(steps, id)) return false;
      seen.add(id);
      return outputsOf(stepIn(steps, id)).some((o) => o.to && walk(o.to));
    };
    return walk(to);
  }
  // Whether a way out of `from` may go to `to`: another step, never the start, with no loop.
  const canLink = (steps, from, to) => {
    const t = stepIn(steps, to);
    return Boolean(t) && t.type !== "start" && to !== from && !loops(steps, from, to);
  };
  // Joins a way out to a step, moves it to another, or cuts it (`to` null). false, and nothing changed, when it may not.
  function link(steps, from, key, to) {
    const s = stepIn(steps, from);
    if (!s || !outputsOf(s).some((o) => o.key === key)) return false;
    if (to !== null && !canLink(steps, from, to)) return false;
    setOutOf(s, key, to);
    return true;
  }
  // Back and forth through the changes: a copy of the steps before each one, with what it did in words.
  function history(limit = 100) {
    const back = [];
    const ahead = [];
    return {
      // The same steps as the last copy are not kept twice (a field noted, then the change it made in the panel).
      push(before, label) {
        const json = JSON.stringify(before);
        ahead.length = 0;
        if (back.at(-1)?.json === json) return;
        back.push({ steps: JSON.parse(json), json, label });
        if (back.length > limit) back.shift();
      },
      undo(now) {
        const e = back.pop();
        if (!e) return null;
        ahead.push({ steps: copy(now), label: e.label });
        return e;
      },
      redo(now) {
        const e = ahead.pop();
        if (!e) return null;
        back.push({ steps: copy(now), json: JSON.stringify(now), label: e.label });
        return e;
      },
      last: () => back.at(-1) ?? null,
      canUndo: () => back.length > 0,
      canRedo: () => ahead.length > 0,
    };
  }
  // </flow-model>

  let graph = JSON.parse(root.dataset.graph);
  let rev = Number(root.dataset.rev);
  let selected = null;
  // The selected link: "<step id>:<way out>", or null.
  let picked = null;
  let conflicted = false;
  const bad = new Set();
  const view = { x: 20, y: 20, scale: 1 };
  const hist = history();

  const publishForm = document.querySelector("[data-flow-publish]");
  const csrf = publishForm.elements.csrf.value;
  const revField = publishForm.querySelector("[data-flow-rev]");
  const errorsBox = publishForm.querySelector("[data-flow-errors]");
  const live = root.querySelector("[data-flow-status]");

  // ---------- small helpers ----------
  const fill = (text, vars = {}) => String(text).replace(/\{(\w+)\}/g, (_m, key) => (vars[key] ?? "").toString());
  const el = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [a, v] of Object.entries(attrs)) {
      if (v === false || v == null) continue;
      if (a === "text") e.textContent = v;
      else if (a === "class") e.className = v;
      else if (a.startsWith("on")) e.addEventListener(a.slice(2), v);
      else e.setAttribute(a, v === true ? "" : String(v));
    }
    for (const kid of kids) if (kid != null) e.append(kid);
    return e;
  };
  const sv = (tag, attrs = {}, ...kids) => {
    const e = document.createElementNS(SVG, tag);
    for (const [a, v] of Object.entries(attrs)) if (v != null && v !== false) a === "text" ? (e.textContent = v) : e.setAttribute(a, String(v));
    for (const kid of kids) if (kid != null) e.append(kid);
    return e;
  };
  // Said once by the status region: a new text at once, the same text again after a moment empty.
  const say = (text) => {
    if (live.textContent !== text) return void (live.textContent = text);
    live.textContent = "";
    setTimeout(() => (live.textContent = text), 50);
  };
  // A text in one short line, for a card: its first line, never its lines run together. "…" when there is more.
  const cut = (s, n) => {
    const [first, ...rest] = String(s ?? "").trim().split("\n");
    const chars = [...first.replace(/\s+/g, " ").trim()];
    return chars.length > n || rest.length ? `${chars.slice(0, n - 1).join("")}…` : chars.join("");
  };
  const clamp = (v) => Math.round(Math.min(CANVAS_MAX, Math.max(0, v)));
  const byId = (id) => stepIn(graph.steps, id);
  const outputs = outputsOf;
  const stepName = (s) => fill(k.stepTyped, { n: Number(s.id.slice(1)), type: k.types[s.type] ?? s.type });
  const cardOf = (id) => cards.querySelector(`[data-step="${id}"]`);

  // ---------- the model on the page ----------
  const height = (s) => CARD_HEAD + ROW_H * Math.max(1, outputs(s).length) + 10;
  const pct = (s, i) => {
    const total = s.paths.reduce((a, p) => a + (Number(p.weight) || 0), 0);
    return total ? Math.round(((Number(s.paths[i].weight) || 0) * 100) / total) : 0;
  };
  function outLabel(s, o) {
    if (o.button) return o.button.title ? fill(k.outs.button, { title: o.button.title }) : fill(k.outs.buttonBlank, { n: o.button.id.slice(1) });
    if (o.key === "yes" || o.key === "no") return k.outs[o.key];
    if (/^p\d$/.test(o.key)) return fill(k.outs.path, { n: Number(o.key.slice(1)) + 1, pct: pct(s, Number(o.key.slice(1))) });
    return s.type === "message" ? k.outs.sent : k.outs.next;
  }
  const outOf = (s, key) => outputs(s).find((o) => o.key === key) ?? { key };
  function waitText(m) {
    const h = Math.floor(m / 60);
    const mm = m % 60;
    return h ? (mm ? fill(k.sum.hoursMin, { h, m: mm }) : fill(k.sum.hours, { h })) : fill(k.sum.mins, { m: mm });
  }
  function summary(s) {
    switch (s.type) {
      case "start":
        return fill(k.sum.start, { trigger: W.triggers[W.trigger] ?? "" });
      case "message":
        return s.variants.find((v) => v.text)?.text || k.sum.noText;
      case "wait":
        return fill(k.sum.wait, { time: waitText(Number(s.minutes) || 0) });
      case "condition":
        if (s.test === "tapped" && s.button) {
          const [sid, bid] = s.button.split(".");
          return fill(k.sum.tests.tappedOne, { title: byId(sid)?.buttons?.find((b) => b.id === bid)?.title ?? bid });
        }
        return fill(k.sum.tests[s.test] ?? k.sum.tests.replied, { tag: s.tag || k.sum.noTag });
      case "split":
        return s.paths.map((_, i) => `${pct(s, i)} %`).join(" · ");
      default:
        return fill(s.action === "remove" ? k.sum.tagRemove : k.sum.tagAdd, { tag: s.tag || k.sum.noTag });
    }
  }
  function newId() {
    for (let i = 1; i < 1000; i++) if (!byId(`s${i}`)) return `s${i}`;
    return null;
  }
  function blank(type, x, y) {
    const base = { id: newId(), type, x: clamp(x), y: clamp(y) };
    if (type === "message") return { ...base, variants: [{ text: "", weight: 1 }], buttons: [], next: null };
    if (type === "wait") return { ...base, minutes: 60, next: null };
    if (type === "condition") return { ...base, test: "replied", button: null, tag: "", yes: null, no: null };
    if (type === "split") return { ...base, paths: [{ weight: 50, next: null }, { weight: 50, next: null }] };
    return { ...base, action: "add", tag: "", next: null };
  }
  function remove(id) {
    graph.steps = graph.steps.filter((s) => s.id !== id);
    for (const s of graph.steps) {
      for (const o of outputs(s)) if (o.to === id) setOutOf(s, o.key, null);
      if (s.type === "condition" && s.button && s.button.startsWith(`${id}.`)) s.button = null;
    }
  }
  // A line from a way out to a card: into its left side when it is to the right, else into its top. As the server
  // draws it. `edgeEnd`: where it ends, for the handle that moves it.
  function edgePath(x1, y1, to) {
    if (to.x >= x1 - 20) {
      const x2 = to.x - 6;
      const y2 = to.y + 15;
      const bend = Math.max(40, Math.abs(x2 - x1) / 2);
      return `M${x1} ${y1} C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`;
    }
    const x2 = to.x + CARD_W / 2;
    const y2 = to.y - 6;
    return `M${x1} ${y1} C${x1 + 60} ${y1} ${x2} ${Math.min(y2 - 40, y1 + 60)} ${x2} ${y2}`;
  }
  const edgeEnd = (x1, to) => (to.x >= x1 - 20 ? { x: to.x - 6, y: to.y + 15 } : { x: to.x + CARD_W / 2, y: to.y - 6 });
  const rowY = (s, i) => s.y + CARD_HEAD + ROW_H * i + ROW_TEXT;
  const portOf = (s, key) => {
    const i = Math.max(0, outputs(s).findIndex((o) => o.key === key));
    return { x: s.x + CARD_W, y: rowY(s, i) - 5 };
  };

  // ---------- changes: each one goes in the history, is drawn, saved and said ----------
  const did = (kind, s, o = null) => fill(k.editor.did[kind], { step: stepName(s), out: o ? outLabel(s, o) : "" });
  // `fn` changes the graph; it returns false when it changed nothing, and then nothing is kept.
  function act(label, fn, { focus = null, panelFocus = null } = {}) {
    const before = copy(graph.steps);
    if (fn() === false) return false;
    hist.push(before, label);
    editing = null;
    lastMove = null;
    settle();
    renderPanel(panelFocus);
    changed();
    if (focus) focus();
    return true;
  }
  // After a change of the whole graph: what was selected and no longer exists is let go, and it is all drawn again.
  function settle() {
    if (selected && !byId(selected)) selected = null;
    if (picked && !linkOf(picked)) picked = null;
    draw();
    syncHistory();
  }
  function travel(dir) {
    const e = dir === "undo" ? hist.undo(graph.steps) : hist.redo(graph.steps);
    if (!e) return;
    graph.steps = e.steps;
    editing = null;
    lastMove = null;
    settle();
    renderPanel();
    changed();
    say(fill(dir === "undo" ? k.editor.undone : k.editor.redone, { what: e.label }));
  }
  function connect(s, key, to) {
    const o = outOf(s, key);
    return act(did("connect", s, o), () => link(graph.steps, s.id, key, to.id) && void say(fill(k.editor.connected, { out: outLabel(s, o), to: stepName(to) })));
  }
  function disconnect(s, key, opts = {}) {
    const o = outOf(s, key);
    if (!o.to) return false;
    return act(
      did("disconnect", s, o),
      () => {
        link(graph.steps, s.id, key, null);
        if (picked === `${s.id}:${key}`) picked = null;
        say(fill(k.editor.disconnected, { out: outLabel(s, o) }));
      },
      opts,
    );
  }

  // Where a menu sits: tied to its button by CSS anchor positioning, so it follows the button as the page scrolls and
  // flips when there is no room (see .flow-menu in panel.css). Where the browser has no anchor positioning, placed
  // here from the button's box, again on every scroll and resize while it is open, and closed once its button has
  // scrolled out of sight.
  const ANCHORED = typeof CSS !== "undefined" && CSS.supports?.("position-area", "block-end");
  let anchors = 0;
  // <menu-place>
  // A menu's place in the viewport from its button's box: under it, or over it when there is no room below, never
  // past an edge. `gone`: the button is out of sight, so the menu closes.
  const menuPlace = (r, w, h, vw, vh) => ({
    left: Math.max(8, Math.min(r.left, vw - w - 8)),
    top: vh - r.bottom > h + 8 ? r.bottom + 4 : Math.max(8, r.top - h - 4),
    gone: r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw,
  });
  // </menu-place>
  // ---------- the page: the static drawing gives way to the canvas ----------
  root.querySelector("[data-flow-noscript]").hidden = true;
  root.querySelector("[data-flow-intro]").hidden = false;
  root.querySelector("[data-flow-static]").hidden = true;

  const saveState = el("p", { class: "flow-save-state hint", text: k.editor.saved });
  const alertBox = el("div", { class: "flow-alert", role: "alert" });
  // The toolbar, one row: "Add a step" opens a menu of the kinds of step; undo, redo and the zoom buttons are icons,
  // named by their words, which show as a tooltip. The icons come from the page (a template), as the panel's other
  // icons do.
  const icons = root.querySelector("template[data-flow-icons]")?.content;
  const iconOf = (name) => icons?.querySelector(`[data-icon="${name}"] svg`)?.cloneNode(true) ?? document.createTextNode("");
  const addTrigger = el("button", { type: "button", class: "btn flow-add", id: "flow-add", "aria-haspopup": "menu", "aria-expanded": "false" }, iconOf("plus"), el("span", { text: k.editor.add }));
  const addMenu = el("div", { class: "flow-menu", popover: "auto", id: "flow-add-menu" });
  const addList = el("div", { role: "menu", "aria-labelledby": "flow-add" });
  const addItems = ADDABLE.map((type) =>
    el("button", {
      type: "button",
      role: "menuitem",
      tabindex: "-1",
      class: "flow-menu-item",
      "data-add": type,
      text: k.types[type],
      onclick: () => {
        addMenu.hidePopover();
        add(type);
      },
    }),
  );
  addList.append(...addItems);
  addMenu.append(addList);
  wireMenu(addTrigger, addMenu, addList, addItems, () => addItems[0]);
  // A way out dropped on the empty canvas: the same kinds of step, in a menu where it was dropped. The new step goes
  // there, joined to that way out.
  const dropMenu = el("div", { class: "flow-menu flow-menu-free", popover: "auto", id: "flow-drop-menu" });
  const dropList = el("div", { role: "menu", "aria-label": k.editor.dropMenu });
  let dropAt = null;
  const dropItems = ADDABLE.map((type) =>
    el("button", {
      type: "button",
      role: "menuitem",
      tabindex: "-1",
      class: "flow-menu-item",
      "data-drop": type,
      text: k.types[type],
      onclick: () => {
        const at = dropAt;
        dropAt = null;
        dropMenu.hidePopover();
        if (at) add(type, at);
      },
    }),
  );
  dropList.append(...dropItems);
  dropMenu.append(dropList);
  menuKeys(dropMenu, dropList, dropItems);
  dropMenu.addEventListener("toggle", (e) => {
    if (e.newState === "open") return;
    const from = dropAt?.from;
    dropAt = null;
    if (from && (dropMenu.contains(document.activeElement) || document.activeElement === document.body)) cardOf(from)?.focus({ preventScroll: true });
  });
  const tool = (name, label, onclick, more = {}) => el("button", { type: "button", class: "btn btn-icon", onclick, ...more }, iconOf(name), el("span", { class: "btn-label", text: label }));
  // Undo and redo: aria-disabled rather than disabled, so they stay where the keyboard expects them.
  const undoButton = tool("undo", k.editor.undo, () => undoButton.getAttribute("aria-disabled") !== "true" && travel("undo"), { "aria-keyshortcuts": "Control+Z Meta+Z", "aria-disabled": "true" });
  const redoButton = tool("redo", k.editor.redo, () => redoButton.getAttribute("aria-disabled") !== "true" && travel("redo"), { "aria-keyshortcuts": "Control+Shift+Z Meta+Shift+Z Control+Y", "aria-disabled": "true" });
  function syncHistory() {
    undoButton.setAttribute("aria-disabled", hist.canUndo() ? "false" : "true");
    redoButton.setAttribute("aria-disabled", hist.canRedo() ? "false" : "true");
  }
  const zoomButtons = [tool("zoomOut", k.editor.zoomOut, () => zoom(view.scale - 0.2)), tool("zoomReset", k.editor.zoomReset, () => zoom(1, true)), tool("zoomIn", k.editor.zoomIn, () => zoom(view.scale + 0.2))];
  // On a touch screen one finger scrolls the page, as anywhere else. This switch makes one finger move the canvas
  // instead (and a card at once, without holding it); a mouse moves the canvas either way.
  const panToggle = el("button", { type: "button", class: "btn btn-icon flow-pan", "aria-pressed": "false", onclick: () => setPanMode(panToggle.getAttribute("aria-pressed") !== "true") }, iconOf("move"), el("span", { class: "btn-label", text: k.editor.panMode }));
  const toolbar = el(
    "div",
    { class: "flow-toolbar" },
    el("div", { class: "flow-tools" }, addTrigger, addMenu, dropMenu, undoButton, redoButton),
    el("div", { class: "flow-tools", role: "group", "aria-label": k.editor.zoom }, panToggle, ...zoomButtons),
  );
  const touchHint = el("p", { class: "hint flow-touch-hint", text: k.editor.touchHint });
  const help = el("p", { id: "flow-card-help", class: "sr-only", text: k.editor.cardHelp });
  const linkHelp = el("p", { id: "flow-link-help", class: "sr-only", text: k.editor.linkHelp });
  const svg = sv("svg", { class: "flow-canvas-svg", role: "group", "aria-label": k.editor.canvas });
  const arrow = (id, cls) => sv("marker", { id, class: cls, viewBox: "0 0 10 10", refX: 4, refY: 5, markerWidth: 8, markerHeight: 8, orient: "auto-start-reverse" }, sv("path", { d: "M0 0L10 5L0 10z" }));
  const defs = sv("defs", {}, arrow("flow-edit-arrow", "flow-arrow"), arrow("flow-edit-arrow-on", "flow-arrow flow-arrow-on"));
  const world = sv("g", { class: "flow-world" });
  // Under the cards, the lines (and a wider, unseen stroke to pick each one). Over them, in this order for Tab: the
  // cards, then one key per line (unseen until focused) with, after the selected one, its "×" and the handle at its
  // end that moves it.
  const edges = sv("g", { class: "flow-edges" });
  const ghost = sv("path", { class: "flow-edge flow-edge-ghost", d: "" });
  const cards = sv("g", { class: "flow-cards" });
  const keys = sv("g", { class: "flow-keys" });
  world.append(edges, cards, keys, ghost);
  svg.append(defs, sv("rect", { class: "flow-bg", x: -10000, y: -10000, width: 20000, height: 20000 }), world);
  const canvas = el("div", { class: "flow-canvas" }, svg);
  const panelBody = el("div", { class: "flow-panel-body" });
  const panelTitle = el("h2", { id: "h-flow-panel", tabindex: "-1", text: k.editor.panelTitle });
  const panel = el("aside", { class: "card flow-panel", "aria-labelledby": "h-flow-panel" }, panelTitle, panelBody);
  const workspace = el("div", { class: "flow-workspace" }, canvas, panel);
  root.append(toolbar, touchHint, saveState, alertBox, help, linkHelp, workspace);
  const startFacts = root.querySelector("template[data-flow-start]")?.content;
  function setPanMode(on) {
    panToggle.setAttribute("aria-pressed", on ? "true" : "false");
    canvas.classList.toggle("flow-pan-mode", on);
  }

  // ---------- drawing ----------
  function applyView() {
    world.setAttribute("transform", `translate(${view.x} ${view.y}) scale(${view.scale})`);
  }
  function zoom(scale, reset = false) {
    view.scale = Math.min(2, Math.max(0.4, Math.round(scale * 10) / 10));
    if (reset) Object.assign(view, { x: 20, y: 20 });
    applyView();
  }
  // Every line: from which step and way out, to which step.
  function links() {
    return graph.steps.flatMap((s) =>
      outputs(s)
        .filter((o) => o.to && byId(o.to))
        .map((o) => ({ id: `${s.id}:${o.key}`, s, o, to: byId(o.to) })),
    );
  }
  function linkOf(id) {
    const [sid, key] = String(id).split(":");
    const s = byId(sid);
    const o = s ? outputs(s).find((x) => x.key === key) : null;
    return o?.to && byId(o.to) ? { id, s, o, to: byId(o.to) } : null;
  }
  const linkName = (L) => fill(k.editor.linkName, { from: stepName(L.s), out: outLabel(L.s, L.o), to: stepName(L.to) });
  function drawEdges() {
    // The focus stays on the line or the "×" it was on while they are drawn again.
    const a = document.activeElement;
    const keep = keys.contains(a) ? { link: a.dataset.link, del: a.classList.contains("flow-link-del") } : null;
    const all = links();
    edges.replaceChildren(
      ...all.map((L) => {
        const p = portOf(L.s, L.o.key);
        const d = edgePath(p.x, p.y, L.to);
        const on = picked === L.id;
        return sv("g", { class: `flow-link${on ? " flow-link-on" : ""}`, "data-link": L.id }, sv("path", { class: "flow-link-hit", d }), sv("path", { class: "flow-edge", d, "marker-end": `url(#flow-edit-arrow${on ? "-on" : ""})` }));
      }),
    );
    const parts = [];
    for (const L of all) {
      const p = portOf(L.s, L.o.key);
      const on = picked === L.id;
      parts.push(sv("path", { class: "flow-link-key", d: edgePath(p.x, p.y, L.to), tabindex: "0", role: "button", "aria-pressed": on ? "true" : "false", "aria-label": linkName(L), "aria-describedby": "flow-link-help", "data-link": L.id }));
      if (!on) continue;
      const line = edges.querySelector(`[data-link="${L.id}"] .flow-edge`);
      const mid = line?.getTotalLength ? line.getPointAtLength(line.getTotalLength() / 2) : { x: (p.x + L.to.x) / 2, y: (p.y + L.to.y) / 2 };
      const end = edgeEnd(p.x, L.to);
      parts.push(
        sv(
          "g",
          { class: "flow-link-del", role: "button", tabindex: "0", "aria-label": fill(k.editor.disconnectFor, { out: outLabel(L.s, L.o), step: stepName(L.s) }), "data-link": L.id, transform: `translate(${Math.round(mid.x)} ${Math.round(mid.y)})` },
          sv("circle", { class: "flow-link-del-hit", r: 22 }),
          sv("circle", { class: "flow-link-del-face", r: 13 }),
          sv("path", { class: "flow-link-del-x", d: "M-5 -5L5 5M5 -5L-5 5" }),
        ),
        sv("g", { class: "flow-link-end", "aria-hidden": "true", "data-link": L.id, transform: `translate(${end.x} ${end.y})` }, sv("circle", { class: "flow-link-end-hit", r: 22 }), sv("circle", { class: "flow-link-end-face", r: 7 })),
      );
    }
    keys.replaceChildren(...parts);
    if (keep) keys.querySelector(`${keep.del ? ".flow-link-del" : ".flow-link-key"}[data-link="${keep.link}"]`)?.focus({ preventScroll: true });
  }
  function card(s) {
    const outs = outputs(s);
    const g = sv("g", {
      class: `flow-card flow-${s.type}${bad.has(s.id) ? " flow-card-bad" : ""}`,
      tabindex: "0",
      role: "button",
      "aria-pressed": selected === s.id ? "true" : "false",
      // Named by its own words, as a button is: the title and the line under it. The ways out (hidden from the name)
      // are said in the panel and by the lines.
      "aria-describedby": "flow-card-help",
      "data-step": s.id,
      transform: `translate(${s.x} ${s.y})`,
    });
    g.append(
      sv("rect", { class: "flow-card-box", x: 0, y: 0, width: CARD_W, height: height(s) }),
      sv("rect", { class: "flow-card-head", x: 0, y: 0, width: CARD_W, height: 30 }),
      sv("text", { class: "flow-card-title", id: `fc-${s.id}-t`, x: 12, y: 20, text: `${bad.has(s.id) ? "! " : ""}${stepName(s)}` }),
      sv("text", { class: "flow-card-text", id: `fc-${s.id}-s`, x: 12, y: 50, text: cut(summary(s), 30) }),
    );
    const rows = sv("g", { "aria-hidden": "true" });
    g.append(rows);
    // Where a line comes in: shown while a way out is being dragged to this card.
    if (s.type !== "start") rows.append(sv("circle", { class: "flow-in", cx: 0, cy: 15, r: 8 }));
    outs.forEach((o, i) => {
      const y = CARD_HEAD + ROW_H * i + ROW_TEXT;
      if (i) rows.append(sv("path", { class: "flow-row-line", d: `M12 ${CARD_HEAD + ROW_H * i}H${CARD_W - 12}` }));
      rows.append(sv("text", { class: "flow-out", x: 12, y, text: `${cut(outLabel(s, o), o.to ? 26 : 19)}${o.to ? "" : ` · ${k.endShort}`}` }));
      // The handle: a round port at the card's edge, with a "+" while it goes nowhere. A 44 px circle takes the pointer.
      const port = sv("g", { class: `flow-handle${o.to ? "" : " flow-handle-open"}` }, sv("circle", { class: "flow-port", cx: CARD_W, cy: y - 5, r: 9 }));
      if (!o.to) port.append(sv("path", { class: "flow-port-plus", d: `M${CARD_W - 4} ${y - 5}H${CARD_W + 4}M${CARD_W} ${y - 9}V${y - 1}` }));
      port.append(sv("circle", { class: "flow-port-hit", cx: CARD_W, cy: y - 5, r: 22, "data-out": o.key }));
      rows.append(port);
    });
    return g;
  }
  function draw() {
    const focused = document.activeElement?.closest?.(".flow-card")?.dataset.step ?? null;
    cards.replaceChildren(...graph.steps.map(card));
    drawEdges();
    if (focused) cardOf(focused)?.focus({ preventScroll: true });
  }
  function moveCard(s) {
    cardOf(s.id)?.setAttribute("transform", `translate(${s.x} ${s.y})`);
    drawEdges();
  }
  function pick(id, focus = false, quiet = false) {
    picked = id;
    drawEdges();
    if (id && !quiet) {
      if (focus) keys.querySelector(`.flow-link-key[data-link="${id}"]`)?.focus({ preventScroll: true });
      say(k.editor.linkSelected);
    }
  }

  // ---------- saving: the draft goes to the server a moment after each change ----------
  let timer = null;
  let saving = false;
  let again = false;
  const post = (url, fields) =>
    fetch(url, { method: "POST", body: new URLSearchParams({ csrf, ...fields }), credentials: "same-origin", redirect: "manual", cache: "no-store", headers: { Accept: "application/json" } });
  function showConflict(message) {
    conflicted = true;
    clearTimeout(timer);
    alertBox.replaceChildren(el("div", { class: "notice notice-error" }, el("p", { text: message || k.editor.conflict }), el("p", {}, el("button", { type: "button", class: "btn", text: k.editor.reload, onclick: () => location.reload() }))));
    saveState.textContent = "";
  }
  function changed() {
    if (conflicted) return;
    saveState.textContent = k.editor.saving;
    clearTimeout(timer);
    timer = setTimeout(save, 700);
  }
  async function save() {
    if (conflicted) return;
    if (saving) {
      again = true;
      return;
    }
    saving = true;
    try {
      const res = await post(root.dataset.draftUrl, { graph: JSON.stringify(graph), rev: String(rev) });
      const body = await res.json().catch(() => ({}));
      if (res.status === 409) return showConflict(body.message);
      if (res.status === 422) {
        saveState.textContent = fill(k.editor.invalid, { error: body.errors?.[0]?.message ?? "" });
        say(saveState.textContent);
        return;
      }
      if (!res.ok || !body.ok) throw new Error(String(res.status));
      rev = body.rev;
      revField.value = String(rev);
      saveState.textContent = k.editor.saved;
      alertBox.replaceChildren();
    } catch {
      // Said too: a failed save must not go unnoticed by somebody who cannot see the line under the canvas.
      saveState.textContent = k.editor.failed;
      say(k.editor.failed);
    } finally {
      saving = false;
      if (again) {
        again = false;
        save();
      }
    }
  }

  // ---------- publishing: the graph goes with it, the server's messages come back next to the steps ----------
  publishForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (conflicted) return showConflict();
    clearTimeout(timer);
    const button = e.submitter;
    if (button) button.disabled = true;
    try {
      const res = await post(publishForm.action, { graph: JSON.stringify(graph), rev: String(rev) });
      const body = await res.json().catch(() => ({}));
      if (res.status === 409) return showConflict(body.message);
      if (res.ok && body.ok) return location.assign(body.url);
      bad.clear();
      for (const err of body.errors ?? []) if (err.step) bad.add(err.step);
      errorsBox.setAttribute("role", "alert");
      errorsBox.replaceChildren(
        el("p", { class: "field-error", text: k.editor.publishErrors }),
        el(
          "ul",
          { class: "flow-errors" },
          ...(body.errors ?? []).map((err) => el("li", {}, err.step && byId(err.step) ? el("button", { type: "button", class: "flow-error-link", text: err.message, onclick: () => select(err.step, true) }) : document.createTextNode(err.message))),
        ),
      );
      draw();
    } catch {
      saveState.textContent = k.editor.failed;
      say(k.editor.failed);
    } finally {
      if (button) button.disabled = false;
    }
  });

  // ---------- adding, selecting, deleting ----------
  // A new step in the middle of what is in sight, or at `at` ({ x, y } on the canvas) joined to a way out
  // (`at.from`, `at.key`) when it was dropped there.
  function add(type, at = null) {
    if (graph.steps.length >= MAX_STEPS) return say(fill(k.editor.full, { n: MAX_STEPS }));
    const r = canvas.getBoundingClientRect();
    const s = at ? blank(type, at.x, at.y - 15) : blank(type, (r.width / 2 - view.x) / view.scale - CARD_W / 2, (r.height / 3 - view.y) / view.scale);
    const from = at ? byId(at.from) : null;
    act(did("add", s), () => {
      graph.steps.push(s);
      selected = s.id;
      picked = null;
      if (from) link(graph.steps, from.id, at.key, s.id);
    });
    cardOf(s.id)?.focus();
    say(from ? `${fill(k.editor.added, { step: stepName(s) })} ${fill(k.editor.connected, { out: outLabel(from, outOf(from, at.key)), to: stepName(s) })}` : fill(k.editor.added, { step: stepName(s) }));
  }
  function select(id, toPanel = false) {
    selected = id;
    picked = null;
    draw();
    renderPanel();
    if (toPanel) panelTitle.focus();
  }
  function askDelete(s) {
    const dialog = el("dialog", { class: "ask", "aria-labelledby": "flow-del-title", "aria-describedby": "flow-del-body" });
    const cancel = el("button", { type: "button", class: "btn", autofocus: true, text: W.cancel, onclick: () => dialog.close() });
    const yes = el("button", {
      type: "button",
      class: "btn btn-danger btn-solid",
      text: k.editor.deleteConfirm,
      onclick: () => {
        act(did("delete", s), () => {
          remove(s.id);
          if (selected === s.id) selected = null;
          bad.delete(s.id);
        });
        dialog.close();
        say(fill(k.editor.deleted, { step: stepName(s) }));
        (cards.querySelector(".flow-card") ?? addTrigger).focus();
      },
    });
    dialog.append(
      el("h1", { id: "flow-del-title", text: fill(k.editor.deleteAsk, { step: stepName(s) }) }),
      el("div", { class: "form ask-form" }, el("p", { id: "flow-del-body", text: k.editor.deleteBody }), el("div", { class: "card-foot" }, cancel, yes)),
    );
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (byId(s.id)) cardOf(s.id)?.focus();
    });
    document.body.append(dialog);
    dialog.showModal();
  }

  // ---------- the side panel: the selected step's fields ----------
  const field = (label, control, hint = null) => {
    const id = control.id;
    const parts = [el("label", { for: id, text: label }), control];
    if (hint) {
      control.setAttribute("aria-describedby", `${id}-hint`);
      parts.push(el("span", { id: `${id}-hint`, class: "hint", text: hint }));
    }
    return el("div", { class: "field" }, ...parts);
  };
  const select_ = (id, options, value, onchange) => {
    const s = el("select", { id }, ...options.map(([v, label]) => el("option", { value: v, text: label, selected: String(v) === String(value ?? "") })));
    s.addEventListener("change", () => onchange(s.value));
    return s;
  };
  const input = (id, attrs, value, oninput) => {
    const i = el("input", { id, ...attrs });
    i.value = value ?? "";
    i.addEventListener("input", () => oninput(i.value));
    return i;
  };
  const tagList = () => el("datalist", { id: "flow-panel-tags" }, ...TAGS.map((name) => el("option", { value: name })));
  // A field that changes only text: the card is redrawn, the panel stays as it is so the focus does not move.
  const edit = (fn) => (v) => {
    fn(v);
    draw();
    changed();
  };
  // Typing in a field is one change in the history, from its first key to leaving it. A list or a choice: each pick.
  let editing = null;
  const snap = (e) => {
    const f = e.target;
    if (!f.matches?.("input, textarea, select") || f === editing) return;
    const s = selected ? byId(selected) : null;
    if (!s) return;
    hist.push(graph.steps, did("edit", s));
    editing = e.type === "input" ? f : null;
    syncHistory();
  };
  panelBody.addEventListener("input", snap, true);
  panelBody.addEventListener("change", snap, true);
  panelBody.addEventListener("focusout", (e) => {
    if (e.target === editing) editing = null;
  });
  // A change of shape (a button, a path, a kind): the panel is built again, with the focus where it was.
  const reshape = (fn, focusId = null) => () => {
    const s = byId(selected);
    act(did("edit", s), fn, { panelFocus: focusId });
  };
  // Each way out: where it goes, in words, its "Connect to…" menu and, when it goes somewhere, "Disconnect".
  let menus = 0;
  function connectRow(s, o) {
    const n = ++menus;
    const target = o.to ? byId(o.to) : null;
    const forOut = fill(k.editor.connectFor, { out: outLabel(s, o), step: stepName(s) });
    const trigger = el("button", { type: "button", class: "btn flow-connect", id: `flow-connect-${n}`, "aria-haspopup": "menu", "aria-expanded": "false", text: k.editor.connect });
    trigger.append(el("span", { class: "sr-only", text: ` ${forOut}` }));
    const menu = el("div", { class: "flow-menu", popover: "auto", id: `flow-menu-${n}` });
    const list = el("div", { role: "menu", "aria-labelledby": trigger.id });
    const choices = [[null, k.editor.nowhere], ...graph.steps.filter((x) => x.id !== s.id && canLink(graph.steps, s.id, x.id)).map((x) => [x.id, stepName(x)])];
    const items = choices.map(([to, label]) =>
      el("button", {
        type: "button",
        role: "menuitem",
        tabindex: "-1",
        class: `flow-menu-item${(to ?? null) === (o.to ?? null) ? " flow-menu-current" : ""}`,
        "aria-current": (to ?? null) === (o.to ?? null) ? "true" : null,
        text: label,
        onclick: () => {
          menu.hidePopover();
          if ((to ?? null) === (o.to ?? null)) return;
          if (to) connect(s, o.key, byId(to));
          else disconnect(s, o.key);
          renderPanel(trigger.id);
        },
      }),
    );
    list.append(...items);
    menu.append(list);
    wireMenu(trigger, menu, list, items, () => items.find((i) => i.classList.contains("flow-menu-current")) ?? items[0]);
    const actions = el("span", { class: "flow-out-actions" }, trigger, menu);
    if (target)
      actions.append(
        el("button", { type: "button", class: "btn flow-disconnect", onclick: () => disconnect(s, o.key, { panelFocus: trigger.id }) }, document.createTextNode(k.editor.disconnect), el("span", { class: "sr-only", text: ` ${fill(k.editor.disconnectFor, { out: outLabel(s, o), step: stepName(s) })}` })),
      );
    return el("li", { class: "flow-out-row" }, el("span", { class: "flow-out-where" }, el("strong", { text: `${outLabel(s, o)}: ` }), document.createTextNode(target ? stepName(target) : k.ends)), actions);
  }
  // A menu's keys: arrows, Home and End move; Tab closes it. The pointer over an item focuses it.
  function menuKeys(menu, list, items) {
    list.addEventListener("keydown", (e) => {
      const i = items.indexOf(document.activeElement);
      const to = { ArrowDown: (i + 1) % items.length, ArrowUp: (i - 1 + items.length) % items.length, Home: 0, End: items.length - 1 }[e.key];
      if (to !== undefined) {
        e.preventDefault();
        items[to].focus();
      } else if (e.key === "Tab") menu.hidePopover();
    });
    list.addEventListener("pointermove", (e) => {
      const item = e.target.closest?.("[role=menuitem]");
      if (item && document.activeElement !== item) item.focus({ preventScroll: true });
    });
  }
  // A menu button: opened at once, placed under its button (or over it near the bottom), its state said and, from the
  // keyboard, the focus on `first()` (the current choice). Arrow keys, Home and End move; Tab or Escape closes it, and
  // closing gives the focus back to the button.
  function wireMenu(trigger, menu, list, items, first) {
    if (ANCHORED) {
      const name = `--flow-anchor-${++anchors}`;
      trigger.style.setProperty("anchor-name", name);
      menu.style.setProperty("position-anchor", name);
    }
    const place = () => {
      if (!menu.matches(":popover-open")) return;
      const at = menuPlace(trigger.getBoundingClientRect(), menu.offsetWidth, menu.offsetHeight, innerWidth, innerHeight);
      if (at.gone) return menu.hidePopover();
      menu.style.left = `${at.left}px`;
      menu.style.top = `${at.top}px`;
    };
    const follow = (on) => {
      if (ANCHORED) return;
      const how = { capture: true, passive: true };
      if (on) {
        addEventListener("scroll", place, how);
        addEventListener("resize", place, how);
      } else {
        removeEventListener("scroll", place, how);
        removeEventListener("resize", place, how);
      }
    };
    const open = (byKeyboard) => {
      // `source` keeps the button in the menu's light-dismiss group, so pressing it again closes the menu.
      menu.showPopover({ source: trigger });
      if (!ANCHORED) place();
      follow(true);
      trigger.setAttribute("aria-expanded", "true");
      if (byKeyboard) first().focus();
    };
    trigger.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") {
        e.preventDefault();
        if (!menu.matches(":popover-open")) open(true);
      }
    });
    trigger.addEventListener("click", () => (menu.matches(":popover-open") ? menu.hidePopover() : open(false)));
    menu.addEventListener("toggle", (e) => {
      if (e.newState === "open") return;
      follow(false);
      trigger.setAttribute("aria-expanded", "false");
      if (menu.contains(document.activeElement) || document.activeElement === document.body) trigger.focus();
    });
    menuKeys(menu, list, items);
  }
  // The drop menu, where the pointer let go: placed from that point as a menu is from its button.
  function openDrop(clientX, clientY, at) {
    dropAt = at;
    dropMenu.showPopover();
    const p = menuPlace({ left: clientX, right: clientX, top: clientY, bottom: clientY }, dropMenu.offsetWidth, dropMenu.offsetHeight, innerWidth, innerHeight);
    dropMenu.style.left = `${p.left}px`;
    dropMenu.style.top = `${p.top}px`;
    dropItems[0].focus({ preventScroll: true });
  }
  function renderPanel(focusId = null) {
    const s = selected ? byId(selected) : null;
    panelTitle.textContent = s ? stepName(s) : k.editor.panelTitle;
    menus = 0;
    if (!s) {
      panelBody.replaceChildren(el("p", { class: "hint", text: k.editor.panelNone }));
      return;
    }
    const F = k.fields;
    const p = `fp-${s.id}`;
    const parts = [];
    if (s.type === "start") {
      parts.push(el("p", { class: "hint", text: summary(s) }));
      if (startFacts) parts.push(el("div", { class: "flow-start-facts" }, startFacts.cloneNode(true)));
      else parts.push(el("p", { class: "hint", text: k.editor.startNote }));
    }
    if (s.type === "message") {
      // A message with no text yet (a new automation's) still shows its first, empty text box. Empty texts are not kept.
      if (!s.variants.length) s.variants.push({ text: "", weight: 1 });
      const texts = el("fieldset", { class: "variants" }, el("legend", { text: k.types.message }), el("p", { class: "hint", id: `${p}-texts-hint`, text: F.textHint }));
      s.variants.forEach((v, i) => {
        const area = el("textarea", { id: `${p}-text-${i}`, rows: "3", maxlength: s.buttons.length ? "640" : "1000", "aria-describedby": `${p}-texts-hint` });
        area.value = v.text;
        area.addEventListener("input", () => edit(() => (v.text = area.value))());
        texts.append(el("div", { class: "variant" }, el("div", { class: "field" }, el("label", { for: area.id, text: fill(F.text, { n: i + 1 }) }), area), field(F.weight, input(`${p}-weight-${i}`, { type: "number", min: "1", max: "100", step: "1", inputmode: "numeric" }, v.weight, edit((x) => (v.weight = x))))));
      });
      if (s.variants.length < 10) texts.append(el("button", { type: "button", class: "btn", id: `${p}-add-text`, text: F.addText, onclick: reshape(() => s.variants.push({ text: "", weight: 1 }), `${p}-text-${s.variants.length}`) }));
      parts.push(texts);
      const buttons = el("fieldset", { class: "variants" }, el("legend", { text: F.buttons }), el("p", { class: "hint", text: k.buttonsNote }));
      s.buttons.forEach((b, i) => {
        const box = el("div", { class: "flow-button" }, el("p", { class: "flow-button-name", text: fill(F.button, { n: i + 1 }) }));
        box.append(field(F.title, input(`${p}-b${i}-title`, { type: "text", maxlength: "20", autocomplete: "off" }, b.title, edit((x) => (b.title = x))), F.titleHint));
        box.append(
          field(
            F.kind,
            select_(`${p}-b${i}-kind`, [["continue", F.kinds.continue], ["link", F.kinds.link]], b.kind, (x) =>
              reshape(() => {
                b.kind = x;
                if (x === "link") delete b.next;
                else delete b.url;
              }, `${p}-b${i}-kind`)(),
            ),
          ),
        );
        if (b.kind === "link") box.append(field(F.url, input(`${p}-b${i}-url`, { type: "url", maxlength: "2000", autocomplete: "off", autocapitalize: "none", spellcheck: "false" }, b.url, edit((x) => (b.url = x))), F.urlHint));
        box.append(el("button", { type: "button", class: "btn btn-danger", text: fill(F.removeButton, { n: i + 1 }), onclick: reshape(() => s.buttons.splice(i, 1), `${p}-add-button`) }));
        buttons.append(box);
      });
      if (s.buttons.length < 3)
        buttons.append(
          el("button", {
            type: "button",
            class: "btn",
            id: `${p}-add-button`,
            text: F.addButton,
            onclick: reshape(() => {
              const free = ["b1", "b2", "b3"].find((x) => !s.buttons.some((b) => b.id === x));
              s.buttons.push({ id: free, title: "", kind: "continue", next: null });
            }, `${p}-b${s.buttons.length}-title`),
          }),
        );
      parts.push(buttons);
    }
    if (s.type === "wait") {
      const set = (h, m) => (s.minutes = (Number(h) || 0) * 60 + (Number(m) || 0));
      parts.push(
        el(
          "div",
          { class: "flow-wait" },
          field(F.hours, input(`${p}-hours`, { type: "number", min: "0", max: "23", step: "1", inputmode: "numeric" }, Math.floor(s.minutes / 60), edit((x) => set(x, s.minutes % 60)))),
          field(F.mins, input(`${p}-mins`, { type: "number", min: "0", max: "59", step: "1", inputmode: "numeric" }, s.minutes % 60, edit((x) => set(Math.floor(s.minutes / 60), x)))),
        ),
        el("p", { class: "hint", text: F.waitHint }),
      );
    }
    if (s.type === "condition") {
      parts.push(field(F.test, select_(`${p}-test`, CONDITIONS.map((c) => [c, F.tests[c]]), s.test, (x) => reshape(() => (s.test = x), `${p}-test`)())));
      if (s.test === "tapped") {
        const options = graph.steps.filter((m) => m.type === "message").flatMap((m) => m.buttons.filter((b) => b.kind === "continue").map((b) => [`${m.id}.${b.id}`, `${stepName(m)} · ${b.title || b.id}`]));
        parts.push(field(F.whichButton, select_(`${p}-button`, [["", F.anyButton], ...options], s.button ?? "", edit((x) => (s.button = x || null)))));
      }
      if (s.test === "tag") parts.push(field(F.tag, input(`${p}-tag`, { type: "text", list: "flow-panel-tags", maxlength: "32", autocomplete: "off" }, s.tag, edit((x) => (s.tag = x))), F.tagHint), tagList());
    }
    if (s.type === "split") {
      parts.push(el("p", { class: "hint", text: F.pathsHint }));
      s.paths.forEach((q, i) => {
        const row = el("div", { class: "flow-path" }, field(fill(F.pathWeight, { n: i + 1 }), input(`${p}-p${i}`, { type: "number", min: "1", max: "100", step: "1", inputmode: "numeric" }, q.weight, edit((x) => (q.weight = x)))));
        if (s.paths.length > 2) row.append(el("button", { type: "button", class: "btn btn-danger", text: fill(F.removePath, { n: i + 1 }), onclick: reshape(() => s.paths.splice(i, 1), `${p}-add-path`) }));
        parts.push(row);
      });
      if (s.paths.length < 4) parts.push(el("button", { type: "button", class: "btn", id: `${p}-add-path`, text: F.addPath, onclick: reshape(() => s.paths.push({ weight: 50, next: null }), `${p}-p${s.paths.length}`) }));
    }
    if (s.type === "tag") {
      parts.push(field(F.action, select_(`${p}-action`, [["add", F.actions.add], ["remove", F.actions.remove]], s.action, edit((x) => (s.action = x)))));
      parts.push(field(F.tag, input(`${p}-tag`, { type: "text", list: "flow-panel-tags", maxlength: "32", autocomplete: "off" }, s.tag, edit((x) => (s.tag = x))), F.tagHint), tagList());
    }
    parts.push(el("section", { class: "flow-outs-box", "aria-labelledby": `${p}-outs` }, el("h3", { id: `${p}-outs`, text: k.editor.outsTitle }), el("ul", { class: "flow-out-rows" }, ...outputs(s).map((o) => connectRow(s, o)))));
    const foot = el("div", { class: "card-foot" }, el("button", { type: "button", class: "btn", text: k.editor.close, onclick: () => cardOf(s.id)?.focus() }));
    if (s.type !== "start") foot.prepend(el("button", { type: "button", class: "btn btn-danger", text: k.editor.deleteStep, onclick: () => askDelete(s) }));
    parts.push(foot);
    panelBody.replaceChildren(...parts);
    if (focusId) document.getElementById(focusId)?.focus();
  }
  panel.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && selected && !e.target.closest?.("[popover]")) cardOf(selected)?.focus();
  });

  // ---------- the keyboard: cards, lines, undo ----------
  let movedTimer = null;
  // Arrow keys on the same card, one after the other, are one move in the history.
  let lastMove = null;
  cards.addEventListener("keydown", (e) => {
    const g = e.target.closest?.(".flow-card");
    if (!g) return;
    const s = byId(g.dataset.step);
    const d = e.shiftKey ? STEP * 3 : STEP;
    const delta = { ArrowLeft: [-d, 0], ArrowRight: [d, 0], ArrowUp: [0, -d], ArrowDown: [0, d] }[e.key];
    if (delta) {
      e.preventDefault();
      if (lastMove?.id !== s.id || hist.last() !== lastMove.entry) {
        hist.push(graph.steps, did("move", s));
        lastMove = { id: s.id, entry: hist.last() };
        syncHistory();
      }
      s.x = clamp(s.x + delta[0]);
      s.y = clamp(s.y + delta[1]);
      moveCard(s);
      changed();
      clearTimeout(movedTimer);
      movedTimer = setTimeout(() => say(fill(k.editor.moved, { step: stepName(s) })), 400);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      select(s.id, true);
    } else if ((e.key === "Delete" || e.key === "Backspace") && s.type !== "start") {
      e.preventDefault();
      askDelete(s);
    }
  });
  // A line: Enter or Space selects it (its "×" comes next in the Tab order), Delete or Backspace cuts it, Escape lets
  // it go. The "×": Enter or Space cuts its line.
  keys.addEventListener("keydown", (e) => {
    const t = e.target;
    const L = t.dataset?.link ? linkOf(t.dataset.link) : null;
    if (!L) return;
    const cutIt = () => {
      e.preventDefault();
      disconnect(L.s, L.o.key, { focus: () => cardOf(L.s.id)?.focus({ preventScroll: true }) });
    };
    if (t.classList.contains("flow-link-del")) {
      if (e.key === "Enter" || e.key === " " || e.key === "Delete" || e.key === "Backspace") cutIt();
      else if (e.key === "Escape") pick(null) || keys.querySelector(`.flow-link-key[data-link="${L.id}"]`)?.focus();
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      pick(picked === L.id ? null : L.id, true);
    } else if (e.key === "Delete" || e.key === "Backspace") cutIt();
    else if (e.key === "Escape" && picked) pick(null);
  });
  // Ctrl/Cmd+Z undoes, with Shift (or Ctrl+Y) redoes. In a text field they are the field's own.
  addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key !== "z" && key !== "y") return;
    const t = e.target;
    if (t.closest?.("dialog, [popover]") || t.matches?.("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    travel(key === "y" || e.shiftKey ? "redo" : "undo");
  });
  // Delete or Backspace with a line selected (picked with the pointer), wherever the focus is on the canvas.
  svg.addEventListener("keydown", (e) => {
    if ((e.key === "Delete" || e.key === "Backspace") && picked && !e.defaultPrevented && !e.target.closest?.(".flow-card")) {
      const L = linkOf(picked);
      if (L) {
        e.preventDefault();
        disconnect(L.s, L.o.key, { focus: () => cardOf(L.s.id)?.focus({ preventScroll: true }) });
      }
    }
  });

  // ---------- the pointer: move a card, join a way out to a card, pick or move a line, pan, zoom ----------
  const toWorld = (e) => {
    const r = svg.getBoundingClientRect();
    return { x: (e.clientX - r.left - view.x) / view.scale, y: (e.clientY - r.top - view.y) / view.scale };
  };
  let drag = null;
  // A finger on a touch screen, outside "move the canvas": the page scrolls as usual. Holding a card (or the end of
  // a line) still for a moment picks it up; moving first is a scroll, and the browser takes it. A tap on a line or its
  // "×" is a click.
  const HOLD_MS = 450;
  let held = null;
  const letGo = () => {
    if (held) clearTimeout(held.timer);
    held = null;
  };
  // While a card is picked up by a finger, the page does not scroll under it.
  addEventListener(
    "touchmove",
    (e) => {
      if (drag?.touch && e.cancelable) e.preventDefault();
    },
    { passive: false },
  );
  svg.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (e.pointerType === "touch" && !canvas.classList.contains("flow-pan-mode")) {
      letGo();
      if (!e.isPrimary || !e.target.closest?.(".flow-card, .flow-link-end, .flow-link-hit, .flow-link-del")) return;
      const start = { x: e.clientX, y: e.clientY, id: e.pointerId, target: e.target };
      const holds = Boolean(e.target.closest(".flow-card, .flow-link-end"));
      held = {
        ...start,
        timer: holds
          ? setTimeout(() => {
              if (!held || held.id !== start.id) return;
              held = null;
              grab({ clientX: start.x, clientY: start.y, pointerId: start.id, target: start.target }, true);
              canvas.classList.add("flow-dragging");
            }, HOLD_MS)
          : null,
      };
      return;
    }
    grab(e, false);
    e.preventDefault();
  });
  // A tap (a finger that did not hold): on a card it selects it, on a line it picks it, on a "×" it cuts the line.
  svg.addEventListener("pointerup", (e) => {
    if (!held || held.id !== e.pointerId) return;
    const t = held.target;
    letGo();
    const del = t.closest?.(".flow-link-del");
    const line = t.closest?.(".flow-link");
    const g = t.closest?.(".flow-card");
    if (del) {
      const L = linkOf(del.dataset.link);
      if (L) disconnect(L.s, L.o.key);
    } else if (line) pick(line.dataset.link, true);
    else if (g) {
      select(g.dataset.step);
      cardOf(g.dataset.step)?.focus({ preventScroll: true });
    }
  });
  svg.addEventListener("pointercancel", letGo);
  svg.addEventListener("pointermove", (e) => {
    if (held && held.id === e.pointerId && Math.hypot(e.clientX - held.x, e.clientY - held.y) > 10) letGo();
  });
  // Which cards a way out of `s` may go to, marked while it is dragged: the input port of each shows.
  function markTargets(s, on) {
    canvas.classList.toggle("flow-connecting", on);
    for (const g of cards.querySelectorAll(".flow-card")) {
      const ok = on && canLink(graph.steps, s.id, g.dataset.step);
      g.classList.toggle("flow-drop-ok", ok);
      g.classList.toggle("flow-drop-no", on && !ok);
      g.classList.remove("flow-drop-hot");
    }
  }
  const cardAt = (e) => document.elementFromPoint(e.clientX, e.clientY)?.closest?.(".flow-card") ?? null;
  function grab(e, touch) {
    const t = e.target;
    const port = t.closest?.(".flow-port-hit");
    const end = t.closest?.(".flow-link-end");
    const del = t.closest?.(".flow-link-del");
    const line = t.closest?.(".flow-link");
    const g = t.closest?.(".flow-card");
    const at = toWorld(e);
    if (del) drag = { kind: "del", link: del.dataset.link };
    else if (end || (port && g)) {
      const L = end ? linkOf(end.dataset.link) : null;
      const s = L ? L.s : byId(g.dataset.step);
      const key = L ? L.o.key : port.dataset.out;
      const p = portOf(s, key);
      drag = { kind: L ? "relink" : "connect", s, key, x1: p.x, y1: p.y, moved: false };
      markTargets(s, true);
    } else if (line) drag = { kind: "pick", link: line.dataset.link };
    else if (g) {
      const s = byId(g.dataset.step);
      drag = { kind: "move", s, dx: at.x - s.x, dy: at.y - s.y, moved: false, before: copy(graph.steps) };
    } else drag = { kind: "pan", x: e.clientX - view.x, y: e.clientY - view.y, sx: e.clientX, sy: e.clientY, moved: false };
    drag.touch = touch;
    try {
      svg.setPointerCapture(e.pointerId);
    } catch {
      // the finger already left
    }
  }
  svg.addEventListener("pointermove", (e) => {
    if (!drag || !svg.hasPointerCapture(e.pointerId)) return;
    const at = toWorld(e);
    if (drag.kind === "pan") {
      if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) drag.moved = true;
      view.x = e.clientX - drag.x;
      view.y = e.clientY - drag.y;
      applyView();
    } else if (drag.kind === "move") {
      const x = clamp(at.x - drag.dx);
      const y = clamp(at.y - drag.dy);
      if (Math.abs(x - drag.s.x) + Math.abs(y - drag.s.y) < 4 && !drag.moved) return;
      drag.moved = true;
      drag.s.x = x;
      drag.s.y = y;
      moveCard(drag.s);
      canvas.classList.add("flow-dragging");
    } else if (drag.kind === "connect" || drag.kind === "relink") {
      drag.moved = true;
      const hit = cardAt(e);
      for (const g of cards.querySelectorAll(".flow-drop-hot")) if (g !== hit) g.classList.remove("flow-drop-hot");
      const ok = hit?.classList.contains("flow-drop-ok");
      if (ok) hit.classList.add("flow-drop-hot");
      ghost.setAttribute("d", ok ? edgePath(drag.x1, drag.y1, byId(hit.dataset.step)) : `M${drag.x1} ${drag.y1} L${at.x} ${at.y}`);
    }
  });
  const endDrag = (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    canvas.classList.remove("flow-dragging");
    ghost.setAttribute("d", "");
    if (d.kind === "connect" || d.kind === "relink") markTargets(d.s, false);
    const up = e?.type === "pointerup";
    if (d.kind === "move") {
      if (d.moved) {
        hist.push(d.before, did("move", d.s));
        lastMove = null;
        syncHistory();
        changed();
        say(fill(k.editor.moved, { step: stepName(d.s) }));
      } else select(d.s.id);
      cardOf(d.s.id)?.focus({ preventScroll: true });
    } else if (d.kind === "pan") {
      if (up && !d.moved && picked) pick(null);
    } else if (d.kind === "pick") {
      if (up) pick(d.link, true);
    } else if (d.kind === "del") {
      const L = up ? linkOf(d.link) : null;
      if (L && document.elementFromPoint(e.clientX, e.clientY)?.closest?.(".flow-link-del")) disconnect(L.s, L.o.key, { focus: () => cardOf(L.s.id)?.focus({ preventScroll: true }) });
    } else if (up && d.moved) {
      const hit = cardAt(e);
      const to = hit ? byId(hit.dataset.step) : null;
      if (to && to.id !== outOf(d.s, d.key).to && canLink(graph.steps, d.s.id, to.id)) {
        connect(d.s, d.key, to);
        if (d.kind === "relink") pick(`${d.s.id}:${d.key}`, false, true);
      } else if (!hit && d.kind === "connect" && svg.contains(document.elementFromPoint(e.clientX, e.clientY))) {
        const at = toWorld(e);
        // After this pointerup is done with: opened during it, the menu would be closed at once as a click outside.
        setTimeout(() => openDrop(e.clientX, e.clientY, { x: at.x, y: at.y, from: d.s.id, key: d.key }));
      }
    }
  };
  svg.addEventListener("pointerup", endDrag);
  svg.addEventListener("pointercancel", endDrag);
  svg.addEventListener("lostpointercapture", () => endDrag(null));
  svg.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const r = svg.getBoundingClientRect();
        const before = toWorld(e);
        view.scale = Math.min(2, Math.max(0.4, view.scale * (e.deltaY < 0 ? 1.1 : 0.9)));
        view.x = e.clientX - r.left - before.x * view.scale;
        view.y = e.clientY - r.top - before.y * view.scale;
      } else {
        view.x -= e.deltaX;
        view.y -= e.deltaY;
      }
      applyView();
    },
    { passive: false },
  );

  // A page left with a save on its way: it goes now.
  addEventListener("pagehide", () => {
    if (timer && !conflicted) {
      clearTimeout(timer);
      navigator.sendBeacon?.(root.dataset.draftUrl, new URLSearchParams({ csrf, graph: JSON.stringify(graph), rev: String(rev) }));
    }
  });

  applyView();
  // The card in the address (a new automation's message) opens selected.
  if (root.dataset.select && byId(root.dataset.select)) selected = root.dataset.select;
  draw();
  renderPanel();
  syncHistory();
})();

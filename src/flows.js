import { cleanTag } from "./tags.js";
import { filledLength } from "./username.js";

// An automation's steps: a small graph, stored as JSON with a version number. Two editors send it (the canvas as JSON,
// the form as fields); both end here, in normalizeGraph(), which refuses what is malformed and returns the one
// canonical form that is stored. checkPublish() adds what a graph needs before it can go live.
//
// { steps: [
//   { id: "s1", type: "start", x, y, next },
//   { id, type: "message", x, y, variants: [{ text, weight }], buttons: [{ id: "b1", title, kind: "link" | "continue", url, next }], next },
//   { id, type: "wait", x, y, minutes, next },
//   { id, type: "condition", x, y, test: "tapped" | "clicked" | "replied" | "tag", button: "s2.b1" | null, tag, yes, no },
//   { id, type: "split", x, y, paths: [{ weight, next }] },
//   { id, type: "tag", x, y, action: "add" | "remove", tag, next },
// ] }
// A way out (next, yes, no, a path, a continue button) holds a step id or null: null ends the run there.

export const STEP_TYPES = ["start", "message", "wait", "condition", "split", "tag"];
export const ADDABLE = ["message", "wait", "condition", "split", "tag"];
export const CONDITIONS = ["tapped", "clicked", "replied", "tag"];
export const MAX_STEPS = 20;
export const MAX_BUTTONS = 3;
export const MAX_VARIANTS = 10;
export const MAX_WEIGHT = 100;
export const MIN_PATHS = 2;
export const MAX_PATHS = 4;
// Instagram: 1000 bytes for a text message; 640 characters for the text above buttons. The title of a button is
// kept to 20 characters, which Meta recommends.
export const TEXT_MAX = 1000;
export const TEXT_BUTTONS_MAX = 640;
export const TITLE_MAX = 20;
export const URL_MAX = 2000;
// A wait keeps the next step inside the 24-hour window: at most 23 hours.
export const WAIT_MAX = 23 * 60;
export const GRAPH_MAX_BYTES = 64 * 1024;
export const CANVAS_MAX = 4000;
// How long a run keeps waiting for a tap on a button after its last message, when nothing else is left for it.
export const TAP_WAIT_MS = 7 * 24 * 60 * 60 * 1000;
export const STEP_ID = /^s[1-9]\d{0,2}$/;
const BUTTON_ID = /^b[1-3]$/;

// The size of a card, as both the server's drawing and the canvas lay it out. A way out is a row of 44 px: its words
// and, at the card's edge, its handle, a 44 px target that never overlaps the next one.
export const CARD_W = 240;
export const CARD_HEAD = 62;
export const ROW_H = 44;
// The baseline of a way out's words in its row; its handle is centred 5 px above it.
export const ROW_TEXT = 26;
export const cardHeight = (step) => CARD_HEAD + ROW_H * Math.max(1, outputs(step).length) + 10;

// Every way out of a step: { key, to, button? }. key: next, b1..b3 (a continue button), yes, no, p0..p3.
export function outputs(step) {
  switch (step.type) {
    case "message":
      return [...step.buttons.filter((b) => b.kind === "continue").map((b) => ({ key: b.id, to: b.next ?? null, button: b })), { key: "next", to: step.next ?? null }];
    case "condition":
      return [
        { key: "yes", to: step.yes ?? null },
        { key: "no", to: step.no ?? null },
      ];
    case "split":
      return step.paths.map((p, i) => ({ key: `p${i}`, to: p.next ?? null }));
    default:
      return [{ key: "next", to: step.next ?? null }];
  }
}

// Points one way out of a step at another step (or nowhere). Returns a new step.
export function connect(step, key, to) {
  const s = structuredClone(step);
  if (/^b[1-3]$/.test(key)) {
    const b = s.buttons?.find((x) => x.id === key);
    if (b) b.next = to;
  } else if (/^p[0-3]$/.test(key)) {
    const p = s.paths?.[Number(key.slice(1))];
    if (p) p.next = to;
  } else if (key === "yes" || key === "no") s[key] = to;
  else s.next = to;
  return s;
}

// A link a button opens: http or https, no user or password.
export function linkOk(text) {
  try {
    const u = new URL(String(text));
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && Boolean(u.hostname);
  } catch {
    return false;
  }
}

const str = (v) => (v == null ? "" : String(v));
const text = (v) => str(v).replace(/\r\n?/g, "\n").trim();
const int = (v, dflt = null) => {
  if (v === "" || v == null) return dflt;
  const n = Number(v);
  return Number.isInteger(n) ? n : NaN;
};
const coord = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(Math.min(CANVAS_MAX, Math.max(0, n))) : 0;
};
const ref = (v) => (v == null || v === "" ? null : str(v));

// Whether the graph's ways out make a loop: a run must always come to an end.
export function hasCycle(steps) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const state = new Map();
  const visit = (id) => {
    if (state.get(id) === 2) return false;
    if (state.get(id) === 1) return true;
    state.set(id, 1);
    for (const o of outputs(byId.get(id))) if (o.to && byId.has(o.to) && visit(o.to)) return true;
    state.set(id, 2);
    return false;
  };
  return steps.some((s) => visit(s.id));
}

// Whether pointing `from` at `to` would make a loop: what the editors leave out of their lists.
export function wouldLoop(steps, from, to) {
  if (!to) return false;
  if (from === to) return true;
  const byId = new Map(steps.map((s) => [s.id, s]));
  const seen = new Set();
  const walk = (id) => {
    if (id === from) return true;
    if (seen.has(id) || !byId.has(id)) return false;
    seen.add(id);
    return outputs(byId.get(id)).some((o) => o.to && walk(o.to));
  };
  return walk(to);
}

// Any graph, from either editor -> { graph, errors }. `graph` is null when there is an error. Errors are
// { step, field, code, n? }: what is wrong, where. Unknown fields are dropped; numbers are checked, never trusted.
export function normalizeGraph(input) {
  const errors = [];
  const bad = (step, field, code, n) => errors.push({ step, field, code, ...(n != null ? { n } : {}) });
  let size = 0;
  try {
    size = Buffer.byteLength(JSON.stringify(input ?? null), "utf8");
  } catch {
    size = Infinity;
  }
  if (size > GRAPH_MAX_BYTES) return { graph: null, errors: [{ step: null, field: null, code: "too_big", n: GRAPH_MAX_BYTES / 1024 }] };
  const list = Array.isArray(input?.steps) ? input.steps : null;
  if (!list || !list.length) return { graph: null, errors: [{ step: null, field: null, code: "no_steps" }] };
  if (list.length > MAX_STEPS) return { graph: null, errors: [{ step: null, field: null, code: "too_many_steps", n: MAX_STEPS }] };
  const ids = new Set();
  const steps = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") {
      bad(null, null, "malformed");
      continue;
    }
    const id = str(raw.id);
    if (!STEP_ID.test(id) || ids.has(id)) {
      bad(null, "id", "bad_id");
      continue;
    }
    ids.add(id);
    const type = str(raw.type);
    if (!STEP_TYPES.includes(type)) {
      bad(id, "type", "bad_type");
      continue;
    }
    const s = { id, type, x: coord(raw.x), y: coord(raw.y) };
    if (type === "message") {
      const variants = (Array.isArray(raw.variants) ? raw.variants : []).map((v) => ({ text: text(v?.text), weight: int(v?.weight, 1) })).filter((v) => v.text);
      if (variants.length > MAX_VARIANTS) bad(id, "variants", "too_many_variants", MAX_VARIANTS);
      if (variants.some((v) => !Number.isInteger(v.weight) || v.weight < 1 || v.weight > MAX_WEIGHT)) bad(id, "variants", "bad_weight", MAX_WEIGHT);
      const buttons = [];
      const given = Array.isArray(raw.buttons) ? raw.buttons : [];
      if (given.length > MAX_BUTTONS) bad(id, "buttons", "too_many_buttons", MAX_BUTTONS);
      for (const [i, b] of given.slice(0, MAX_BUTTONS).entries()) {
        const kind = str(b?.kind) === "link" ? "link" : str(b?.kind) === "continue" ? "continue" : null;
        if (!kind) bad(id, `b${i + 1}`, "bad_button");
        const button = { id: BUTTON_ID.test(str(b?.id)) ? str(b.id) : `b${i + 1}`, title: text(b?.title).replace(/\s+/g, " "), kind: kind ?? "continue" };
        if ([...button.title].length > TITLE_MAX) bad(id, button.id, "title_long", TITLE_MAX);
        if (button.kind === "link") {
          button.url = str(b?.url).trim();
          if (button.url.length > URL_MAX) bad(id, button.id, "url_long", URL_MAX);
          else if (button.url && !linkOk(button.url)) bad(id, button.id, "bad_url");
        } else button.next = ref(b?.next);
        if (buttons.some((x) => x.id === button.id)) bad(id, button.id, "bad_button");
        buttons.push(button);
      }
      const max = buttons.length ? TEXT_BUTTONS_MAX : TEXT_MAX;
      // {username} counts as the longest name it can take.
      if (variants.some((v) => filledLength(v.text) > max)) bad(id, "variants", buttons.length ? "text_long_buttons" : "text_long", max);
      Object.assign(s, { variants, buttons, next: ref(raw.next) });
    } else if (type === "wait") {
      const minutes = int(raw.minutes);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > WAIT_MAX) bad(id, "minutes", "bad_wait", WAIT_MAX / 60);
      Object.assign(s, { minutes: Number.isFinite(minutes) ? minutes : 0, next: ref(raw.next) });
    } else if (type === "condition") {
      const test = str(raw.test);
      if (!CONDITIONS.includes(test)) bad(id, "test", "bad_test");
      const button = test === "tapped" && raw.button ? str(raw.button) : null;
      const tag = test === "tag" ? (raw.tag ? cleanTag(raw.tag) : "") : "";
      if (test === "tag" && raw.tag && tag === null) bad(id, "tag", "bad_tag");
      Object.assign(s, { test: CONDITIONS.includes(test) ? test : "replied", button, tag: tag ?? "", yes: ref(raw.yes), no: ref(raw.no) });
    } else if (type === "split") {
      const paths = (Array.isArray(raw.paths) ? raw.paths : []).map((p) => ({ weight: int(p?.weight, 1), next: ref(p?.next) }));
      if (paths.length < MIN_PATHS || paths.length > MAX_PATHS) bad(id, "paths", "bad_paths", MAX_PATHS);
      if (paths.some((p) => !Number.isInteger(p.weight) || p.weight < 1 || p.weight > MAX_WEIGHT)) bad(id, "paths", "bad_weight", MAX_WEIGHT);
      Object.assign(s, { paths: paths.slice(0, MAX_PATHS) });
    } else if (type === "tag") {
      const action = str(raw.action) === "remove" ? "remove" : "add";
      const tag = raw.tag ? cleanTag(raw.tag) : "";
      if (raw.tag && tag === null) bad(id, "tag", "bad_tag");
      Object.assign(s, { action, tag: tag ?? "" });
      s.next = ref(raw.next);
    } else s.next = ref(raw.next);
    steps.push(s);
  }
  const starts = steps.filter((s) => s.type === "start");
  if (starts.length !== 1) bad(null, null, "one_start");
  // Every way out points at a step that is there, never at the start or at itself.
  for (const s of steps)
    for (const o of outputs(s)) {
      if (o.to == null) continue;
      if (!ids.has(o.to) || o.to === s.id || o.to === starts[0]?.id) bad(s.id, o.key, "bad_ref");
    }
  // A condition on a button names a continue button of a message here.
  for (const s of steps.filter((x) => x.type === "condition" && x.button)) {
    const [sid, bid] = s.button.split(".");
    const m = steps.find((x) => x.id === sid && x.type === "message");
    if (!m || !m.buttons.some((b) => b.id === bid && b.kind === "continue")) bad(s.id, "button", "bad_button_ref");
  }
  if (!errors.length && hasCycle(steps)) bad(null, null, "cycle");
  // The canonical order: the start first, then by number.
  steps.sort((a, b) => (a.type === "start" ? -1 : b.type === "start" ? 1 : Number(a.id.slice(1)) - Number(b.id.slice(1))));
  // With errors nothing is stored; `typed` is what could be read, for a form to show again as it was sent.
  if (errors.length) return { graph: null, errors, typed: starts.length === 1 ? { steps } : null };
  return { graph: { steps }, errors: [] };
}

// What a graph needs before it can be published, beyond being well formed. `trigger`: the automation's.
export function checkPublish(graph) {
  const errors = [];
  const bad = (step, field, code, n) => errors.push({ step, field, code, ...(n != null ? { n } : {}) });
  const start = graph.steps.find((s) => s.type === "start");
  const first = graph.steps.find((s) => s.id === start?.next);
  // Every automation answers first: for a comment that is the private reply, the only message Instagram allows
  // before the person writes or taps.
  if (!first || first.type !== "message") bad(start?.id ?? null, "next", "first_message");
  for (const s of graph.steps) {
    if (s.type === "message") {
      if (!s.variants.length) bad(s.id, "variants", "no_text");
      for (const b of s.buttons) {
        if (!b.title) bad(s.id, b.id, "no_title");
        if (b.kind === "link" && !b.url) bad(s.id, b.id, "no_url");
      }
    }
    if ((s.type === "tag" || (s.type === "condition" && s.test === "tag")) && !s.tag) bad(s.id, "tag", "no_tag");
  }
  return errors;
}

// The canonical JSON a graph is stored as.
export const graphJson = (graph) => JSON.stringify(graph);
export const parseGraph = (json) => (json ? JSON.parse(json) : null);

// The graph of an automation that was one message: Start, then that message (its variants kept).
export function graphFromVariants(variants) {
  return {
    steps: [
      { id: "s1", type: "start", x: 40, y: 40, next: "s2" },
      { id: "s2", type: "message", x: 40, y: 200, variants: variants.map((v) => ({ text: v.text, weight: v.weight ?? 1 })), buttons: [], next: null },
    ],
  };
}

// The first message: the step right after the start, when it is one.
export function firstMessage(graph) {
  const start = graph?.steps.find((s) => s.type === "start");
  const s = graph?.steps.find((x) => x.id === start?.next);
  return s?.type === "message" ? s : null;
}

// One message and nothing else, without buttons: what the automation form can still edit by itself.
export const isSimple = (graph) => graph?.steps.length === 2 && Boolean(firstMessage(graph)) && !firstMessage(graph).buttons.length && !firstMessage(graph).next;

// Steps that were never published with a message: an automation created from its first step, still waiting for its
// text. It stays switched off until its steps are published.
export const unwritten = (graph) => firstMessage(graph)?.variants.length === 0;

// A free id for a new step, and a place for it below the lowest card.
export function newStepId(graph) {
  for (let i = 1; i < 1000; i++) if (!graph.steps.some((s) => s.id === `s${i}`)) return `s${i}`;
  return null;
}
export function blankStep(type, graph) {
  const id = newStepId(graph);
  const y = Math.min(CANVAS_MAX - 200, Math.max(0, ...graph.steps.map((s) => s.y + cardHeight(s))) + 40);
  const base = { id, type, x: 40, y };
  if (type === "message") return { ...base, variants: [], buttons: [], next: null };
  if (type === "wait") return { ...base, minutes: 60, next: null };
  if (type === "condition") return { ...base, test: "replied", button: null, tag: "", yes: null, no: null };
  if (type === "split") return { ...base, paths: [{ weight: 50, next: null }, { weight: 50, next: null }] };
  return { ...base, action: "add", tag: "", next: null };
}

// A step taken out: every way out that pointed at it now points nowhere, and a condition on one of its buttons
// asks about any button.
export function removeStep(graph, id) {
  const steps = graph.steps.filter((s) => s.id !== id).map((s) => {
    let out = s;
    for (const o of outputs(s)) if (o.to === id) out = connect(out, o.key, null);
    if (out.type === "condition" && out.button?.startsWith(`${id}.`)) out = { ...out, button: null };
    return out;
  });
  return { steps };
}

// One of several by weight. `random` gives [0, 1).
export function pickIndex(weights, random = Math.random) {
  const total = weights.reduce((a, w) => a + w, 0);
  let at = random() * total;
  for (let i = 0; i < weights.length; i++) if ((at -= weights[i]) < 0) return i;
  return weights.length - 1;
}

// The payload of a continue button: which run, which message, which button. Short and checked on the way back.
export const payloadOf = (runId, stepId, buttonId) => `RB1:${runId}:${stepId}:${buttonId}`;
export function readPayload(payload) {
  const m = /^RB1:(\d{1,12}):(s[1-9]\d{0,2}):(b[1-3])$/.exec(String(payload ?? ""));
  return m ? { runId: Number(m[1]), stepId: m[2], buttonId: m[3] } : null;
}

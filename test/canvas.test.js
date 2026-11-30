import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const editor = readFileSync(new URL("../src/panel/assets/flow-editor.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/panel/assets/panel.css", import.meta.url), "utf8");
const inVm = runInNewContext(`${editor.match(/\/\/ <menu-place>([\s\S]*?)\/\/ <\/menu-place>/)[1]}\nmenuPlace;`, {});
const place = (...args) => ({ ...inVm(...args) });
const box = (left, top, w = 120, h = 44) => ({ left, top, right: left + w, bottom: top + h });

// Where the browser has no anchor positioning, the script places a menu from its button's box: this is that rule.
test("canvas: a menu sits under its button, over it near the bottom, and inside the viewport", () => {
  assert.deepEqual(place(box(100, 100), 200, 300, 1440, 900), { left: 100, top: 148, gone: false });
  // No room below: over the button.
  assert.deepEqual(place(box(100, 700), 200, 300, 1440, 900), { left: 100, top: 396, gone: false });
  // Near the right edge: pulled in.
  assert.equal(place(box(1400, 100), 200, 300, 1440, 900).left, 1232);
  // Neither above nor below: kept 8 px from the top.
  assert.equal(place(box(10, 200), 200, 800, 390, 844).top, 8);
  // The page scrolled the button away: it is gone, and the menu closes.
  assert.equal(place(box(100, -60), 200, 300, 1440, 900).gone, true);
  assert.equal(place(box(100, 950), 200, 300, 1440, 900).gone, true);
});

test("canvas: menus are anchored where the browser can, placed again on scroll where it cannot", () => {
  assert.match(css, /@supports \(position-area: block-end\) \{\s*\.flow-menu \{ position-area: block-end span-inline-end; position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline;/);
  assert.match(editor, /CSS\.supports\?\.\("position-area", "block-end"\)/);
  assert.match(editor, /setProperty\("anchor-name", name\)/);
  assert.match(editor, /setProperty\("position-anchor", name\)/);
  assert.match(editor, /addEventListener\("scroll", place, how\)/);
  assert.match(editor, /removeEventListener\("scroll", place, how\)/);
  // Both menus go through it: "Add a step" and every "Connect to…".
  assert.equal(editor.match(/wireMenu\(/g).length, 3);
});

test("canvas: one finger scrolls the page; the canvas takes it only in its own mode, or after holding a card", () => {
  assert.match(css, /\.flow-canvas-svg \{[^}]*touch-action: manipulation;/);
  assert.match(css, /\.flow-pan-mode \.flow-canvas-svg \{ touch-action: none; \}/);
  assert.match(editor, /e\.pointerType === "touch" && !canvas\.classList\.contains\("flow-pan-mode"\)/);
  assert.match(editor, /const HOLD_MS = \d+;/);
  assert.match(editor, /"aria-pressed": "false"/);
});

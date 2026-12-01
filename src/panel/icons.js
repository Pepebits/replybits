// The panel's icons: hand-drawn on a 24 grid, 2 px strokes with square caps and mitred joins, in the text colour.
// Decorative everywhere: the control or heading that holds one carries the words.
const SLIDERS = "M3 6h10M3 12h2M11 12h10M3 18h12M13 4h6v4h-6zM5 10h6v4H5zM15 16h6v4h-6z";
const PATHS = {
  // sections
  home: "M3 3h8v8H3zM13 3h8v5h-8zM13 10h8v11h-8zM3 13h8v8H3z",
  accounts: "M8 7a4 4 0 1 0 8 0a4 4 0 1 0-8 0M4 21v-3a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v3",
  rules: "M13 2L4 14h7l-1 8 9-12h-7z",
  log: "M8 6h13M8 12h13M8 18h13M3 6h2M3 12h2M3 18h2",
  simulator: "M9 3h6M10 3v6L4 21h16L14 9V3M7 15h10",
  settings: SLIDERS,
  account: "M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M9 10a3 3 0 1 0 6 0a3 3 0 1 0-6 0M6.5 18.5a6 6 0 0 1 11 0",
  // The menu folded to its icons, and open again: a column with an arrow out of it or into it.
  sidebarFold: "M3 3h18v18H3zM9 3v18M17 9l-3 3 3 3",
  sidebarOpen: "M3 3h18v18H3zM9 3v18M14 9l3 3-3 3",
  // Mi cuenta and Ajustes blocks
  contrast: "M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M12 3v18M12 7l5-3M12 12l8-3M12 17l7-1",
  globe: "M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
  users: "M5 8a3 3 0 1 0 6 0a3 3 0 1 0-6 0M2 20v-2a3 3 0 0 1 3-3h6a3 3 0 0 1 3 3v2M15 5a3 3 0 0 1 0 6M17 15a3 3 0 0 1 3 3v2",
  key: "M3 15a4 4 0 1 0 8 0a4 4 0 1 0-8 0M10 12l10-10M16 6l3 3M13 9l2 2",
  shield: "M12 3l8 3v6c0 5-3.5 8-8 9c-4.5-1-8-4-8-9V6zM8 12l3 3 5-6",
  ticket: "M3 6h18v4a2 2 0 0 0 0 4v4H3v-4a2 2 0 0 0 0-4zM9 9v1M9 14v1",
  phone: "M7 2h10v20H7zM11 18h2",
  danger: "M12 3L2 21h20zM12 10v5M12 17v1",
  sessions: "M3 4h18v12H3zM8 20h8M12 16v4",
  history: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM12 7v5l3 3",
  behaviour: SLIDERS,
  apps: "M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4",
  bell: "M6 17v-7a6 6 0 0 1 12 0v7l2 2H4zM10 21h4",
  alert: "M8 2h8l6 6v8l-6 6H8l-6-6V8zM12 7v6M12 16v1",
  lock: "M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4M12 15v2",
  inbox: "M3 13l3-9h12l3 9v7H3zM3 13h5l1 3h6l1-3h5",
  contacts: "M3 4h18v16H3zM6 10a2 2 0 1 0 4 0a2 2 0 1 0-4 0M5 17a3 3 0 0 1 6 0M14 9h4M14 13h4",
  tag: "M3 3h8l10 10-8 8L3 11zM7 7h1",
  close: "M6 6l12 12M18 6L6 18",
  // the inbox: search, the contact's details, and a message's status (sent, seen)
  search: "M3 10a7 7 0 1 0 14 0a7 7 0 1 0-14 0M15 15l6 6",
  info: "M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M12 11v6M12 7v1",
  check: "M5 12l5 5 9-10",
  checks: "M2 12l5 5 9-10M12 16l1 1 9-10",
  download: "M12 3v12M7 10l5 5 5-5M4 21h16",
  // figures: a comparison with the period before, the chart, the service's state, a counted link
  trendUp: "M4 17l6-6 4 4 7-7M15 8h6v6",
  trendDown: "M4 7l6 6 4-4 7 7M15 16h6v-6",
  trendSame: "M4 12h16M16 8l4 4-4 4",
  chart: "M3 3v18h18M7 17v-5M12 17V7M17 17v-8",
  pulse: "M3 12h4l3-7 4 14 3-7h4",
  link: "M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1",
  // row actions
  trash: "M4 7h16M10 3h4M6 7l1 14h10l1-14M10 11v6M14 11v6",
  unlink: "M10 14l-3 3a3 3 0 0 1-4-4l3-3M14 10l3-3a3 3 0 0 1 4 4l-3 3M8 3v3M3 8h3M16 21v-3M21 16h-3",
  edit: "M4 20h4L19 9l-4-4L4 16zM13 7l4 4",
  signOut: "M10 4H4v16h6M15 8l4 4-4 4M19 12H9",
  send: "M21 3L10 14M21 3l-7 18-4-7-7-4z",
  copy: "M8 8h12v12H8zM4 16V4h12",
  archive: "M3 4h18v4H3zM5 8v12h14V8M10 12h4",
  restore: "M3 12a9 9 0 1 0 3-6.7M3 3v5h5",
  // the canvas's toolbar
  plus: "M12 4v16M4 12h16",
  zoomIn: "M3 10a7 7 0 1 0 14 0a7 7 0 1 0-14 0M15 15l6 6M7 10h6M10 7v6",
  zoomOut: "M3 10a7 7 0 1 0 14 0a7 7 0 1 0-14 0M15 15l6 6M7 10h6",
  zoomReset: "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5",
  move: "M12 3v18M3 12h18M9 6l3-3l3 3M9 18l3 3l3-3M6 9l-3 3l3 3M18 9l3 3l-3 3",
  // Undo and redo: a hooked arrow back, and forward.
  undo: "M9 5L4 10l5 5M4 10h10a6 6 0 0 1 0 12h-3",
  redo: "M15 5l5 5-5 5M20 10H10a6 6 0 0 0 0 12h3",
};

export const ICONS = Object.keys(PATHS);

// <svg> markup for one icon. `name` is always one of ours, never user input.
export function iconSvg(name, size = 20) {
  const d = PATHS[name];
  if (!d) throw new Error(`no icon ${name}`);
  return `<svg class="icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true" focusable="false"><path d="${d}"/></svg>`;
}

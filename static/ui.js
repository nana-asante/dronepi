"use strict";

const HTML_ESCAPES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const TOAST_DURATION_MS = 4200;
const LEFT_SIDEBAR_MIN_PX = 205;
const LEFT_SIDEBAR_MAX_PX = 350;
const RIGHT_SIDEBAR_MIN_PX = 265;
const RIGHT_SIDEBAR_MAX_PX = 430;

/** Return first matching element within root. */
const $ = (selector, root = document) => root.querySelector(selector);

/** Return all matching elements as an array within root. */
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/** Escape HTML special characters for safe string-template interpolation. */
const esc = (value = "") =>
  String(value ?? "").replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);

/** Generate a random RFC 4122 v4 UUID string. */
const uid = () => crypto.randomUUID();

const glyph = {
  search: "M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0M16 16l6 6",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5M17.5 17.5 19 19M19 5l-1.5 1.5M6.5 17.5 5 19",
  moon: "M21 13A9 9 0 1 1 11 3a8 8 0 0 0 10 10Z",
  image:
    "M6 3h12q3 0 3 3v12q0 3-3 3H6q-3 0-3-3V6q0-3 3-3ZM3 17l5-5 5 5 4-4 4 4M15 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  play: "M6 4l13 8-13 8Z",
  Fly: "m21 3-7 18-3-8-8-3zM11 13 21 3",
  Findings: "M5 21V4q4-3 8 0t8 0v10q-4 3-8 0t-8 0",
  History: "M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l3 2",
  settings:
    "M9.5 4 10 2h4l.5 2 3 1.8 2-.5 2 3.5L20 11v2l1.5 2.2-2 3.5-2-.5-3 1.8-.5 2h-4l-.5-2-3-1.8-2 .5-2-3.5L4 13v-2L2.5 8.8l2-3.5 2 .5zM16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  battery: "M2 6h17v12H2zM22 10v4",
  plus: "M5 12h14M12 5v14",
  minus: "M5 12h14",
  draw: "M7 5h10M5 7v10M7 19h10M19 7v10M3 3h4v4H3zM17 3h4v4h-4zM3 17h4v4H3zM17 17h4v4h-4z",
  import: "M12 16V3m-5 5 5-5 5 5M4 15v5h16v-5",
  download: "M12 3v13m-5-5 5 5 5-5M4 15v5h16v-5",
  pin: "M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 1 1 16 0M15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  layers: "m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
  down: "m6 9 6 6 6-6",
  up: "m6 15 6-6 6 6",
  right: "m9 6 6 6-6 6",
  left: "m15 6-6 6 6 6",
  arrow: "M3 12h17m-7-7 7 7-7 7",
  fit: "M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6",
  close: "M6 6l12 12M18 6 6 18",
  gps: "M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M12 1v5m0 12v5M1 12h5m12 0h5M12 12h.1",
  camera: "M2 7h5l2-3h6l2 3h5v13H2zM16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  video: "M3 6h12v12H3zM15 10l6-3v10l-6-3",
  route:
    "M8 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0M8 6h9a3 3 0 0 1 0 6H7a3 3 0 0 0 0 6h9m6 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  list: "M9 5h12M9 12h12M9 19h12M3 5h1m-1 7h1m-1 7h1",
  edit: "m4 16 13-13 4 4-13 13-5 1zM14 6l4 4",
  swap: "M3 7h18l-4-4M21 17H3l4 4",
  copy: "M8 8h13v13H8zM15 4V3H3v12h1",
  radio:
    "M8 8a6 6 0 0 0 0 8M16 8a6 6 0 0 1 0 8M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  chart: "M2 12h5l3-8 4 16 3-8h5",
  check: "M4 12l5 5L20 6",
  leaf: "M4 16C1 6 14 7 20 3c1 9-1 20-13 16M3 21l11-10",
};

/** Render a stroked inline SVG icon from the built-in path table. */
const icon = (name, size = 18) =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${glyph[name]}"/></svg>`;

/** Build a data-action button with optional SVG icon and ARIA title attributes. */
function btn(action, label, symbol, cls = "", title = "", extra = "") {
  const titleAttrs = title ? `title="${esc(title)}" aria-label="${esc(title)}"` : "";
  const symbolHtml = symbol ? icon(symbol) : "";
  return `<button type="button" data-do="${esc(action)}" class="${cls}" ${titleAttrs} ${extra}>${symbolHtml}${label}</button>`;
}

/** Build a compact square icon-only toolbar button. */
const tool = (action, symbol, title, extra = "") => btn(action, "", symbol, "tool", title, extra);

/** Render one key-value metric row inside the telemetry sidebar. */
const line = (label, value) => `<div class="line"><span>${label}</span><strong>${value}</strong></div>`;

/** Build a labeled modal text input HTML snippet. */
const entry = (label, name, value = "", extra = "required") =>
  `<label>${label}<input name="${name}" value="${esc(value)}" ${extra}></label>`;

/** Build a labeled modal dropdown `<select>` HTML snippet. */
const choice = (label, name, rows, value) =>
  `<label>${label}<select name="${name}">${rows.map(([id, text]) => `<option value="${esc(id)}" ${value === id ? "selected" : ""}>${esc(text)}</option>`).join("")}</select></label>`;

/** Build a labeled modal multiline `<textarea>` HTML snippet. */
const note = (label, name, value = "") =>
  `<label>${label}<textarea name="${name}" rows="3" maxlength="4000">${esc(value)}</textarea></label>`;

let toastTimer;

/** Briefly display a non-blocking status toast banner at the bottom of the screen. */
function toast(message) {
  clearTimeout(toastTimer);
  $("#toast").textContent = message;
  $("#toast").hidden = false;
  toastTimer = setTimeout(() => ($("#toast").hidden = true), TOAST_DURATION_MS);
}

const dialog = $("dialog");

/** Open the reusable `<dialog>` modal with form serialization and async submit error handling. */
function modal(title, body, submit, handler, wide = false) {
  dialog.className = wide ? "wide" : "";
  const actionsHtml = submit
    ? `<div class="actions">${btn("close", "Cancel")}<button class="primary">${esc(submit)}</button></div>`
    : "";
  $("#modal").innerHTML =
    `<div class="row"><h2>${esc(title)}</h2>${tool("close", "close", "Close")}</div>` +
    `${body}${actionsHtml}<p class="error" role="alert"></p>`;

  if (!dialog.open) dialog.showModal();

  $("#editor").onsubmit = async (event) => {
    event.preventDefault();
    if (!handler) return;

    const submitter = event.submitter;
    if (submitter) submitter.disabled = true;
    try {
      const data = Object.fromEntries(new FormData(event.target));
      if ((await handler(data)) !== false) dialog.close();
    } catch (error) {
      report(error);
    } finally {
      if (submitter) submitter.disabled = false;
    }
  };
}

/** Display an error message inside an open modal or fall back to a toast notification. */
function report(error) {
  if (dialog.open) $(".error", dialog).textContent = error.message;
  else toast(error.message);
}

/** Perform an uncached fetch and surface text/HTML HTTP failures cleanly as Errors. */
async function api(url, options = {}) {
  const result = await fetch(url, { cache: "no-store", ...options });
  if (!result.ok) {
    const text = await result.text();
    throw Error(
      text.startsWith("<")
        ? `Request failed (${result.status}). Check your file and try again.`
        : text,
    );
  }
  return result;
}

/** Wire drag-to-resize split handles for left/right sidebars within clamped width bounds. */
function resizePanels() {
  $$(".split").forEach((divider) => {
    divider.onpointerdown = (startEv) => {
      const isLeft = divider.parentNode.tagName === "ASIDE";
      const property = isLeft ? "--left" : "--right";
      const startWidth = divider.parentNode.offsetWidth;
      const minW = isLeft ? LEFT_SIDEBAR_MIN_PX : RIGHT_SIDEBAR_MIN_PX;
      const maxW = isLeft ? LEFT_SIDEBAR_MAX_PX : RIGHT_SIDEBAR_MAX_PX;

      divider.setPointerCapture(startEv.pointerId);
      divider.onpointermove = (moveEv) => {
        const delta = (moveEv.clientX - startEv.clientX) * (isLeft ? 1 : -1);
        const clamped = Math.min(maxW, Math.max(minW, startWidth + delta));
        document.documentElement.style.setProperty(property, `${clamped}px`);
      };
      divider.onlostpointercapture = () => (divider.onpointermove = null);
    };
  });
}

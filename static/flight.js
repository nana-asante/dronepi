"use strict";

const MOVEMENTS = {
  Q: "Turn left",
  W: "Forward",
  E: "Turn right",
  A: "Left",
  S: "Back",
  D: "Right",
  R: "Climb",
  F: "Descend",
};
const DIRECTION_ALT_KEYS = {
  W: "ArrowUp",
  A: "ArrowLeft",
  S: "ArrowDown",
  D: "ArrowRight",
};
const KEY_SYMBOLS = {
  ArrowUp: "↑",
  ArrowLeft: "←",
  ArrowDown: "↓",
  ArrowRight: "→",
};
const KEY_STORAGE_KEY = "farm.simKeys.v1";
const TAP_HOLD_LEASE_MS = 150;
const GAMEPAD_DEADZONE = 0.14;

// Keep movement IDs independent of the user's keyboard layout and pointer controls.
const movements = MOVEMENTS;
let sim = new PracticeFlight();

/** Return the default primary/alternate shortcut mapping for each flight axis. */
function defaultKeys() {
  return Object.fromEntries(
    Object.keys(movements).map((id) => [id, [id, DIRECTION_ALT_KEYS[id] || ""]]),
  );
}

/** Normalize a keyboard event key into an arrow name or printable uppercase token. */
function shortcut(key) {
  if (Object.hasOwn(KEY_SYMBOLS, key)) return key;
  return /^[!-~]$/.test(key) ? key.toUpperCase() : "";
}

/** Load and validate unique saved keyboard bindings from localStorage, or fall back to defaults. */
function readBindings() {
  const defaults = defaultKeys();
  try {
    const saved = JSON.parse(localStorage.getItem(KEY_STORAGE_KEY));
    const seen = new Set();

    for (const id of Object.keys(movements)) {
      const pair = saved?.[id];
      if (!Array.isArray(pair) || pair.length !== 2 || !pair[0]) return defaults;
      for (const key of pair) {
        if (key === "") continue;
        if (typeof key !== "string" || shortcut(key) !== key || seen.has(key)) return defaults;
        seen.add(key);
      }
    }

    return Object.fromEntries(Object.keys(movements).map((id) => [id, saved[id]]));
  } catch {
    return defaults;
  }
}

let bindings = readBindings();
const keyLabel = (key) => KEY_SYMBOLS[key] || key;
const controlLabel = (id) => bindings[id].filter(Boolean).map(keyLabel).join(" · ");
const keyOwner = (layout, key) => Object.keys(movements).find((id) => layout[id].includes(key));

/** Apply one captured key press onto a draft shortcut slot, swapping if already bound. */
function assignShortcutSlot(draft, id, slot, rawKey, refresh) {
  const key = shortcut(rawKey);
  if (!key) {
    $("#keyHelp").textContent = "Use a letter, number, punctuation key or arrow.";
    return;
  }

  const owner = keyOwner(draft, key);
  const previous = draft[id][slot];
  if (previous === key) return refresh();

  if (owner) {
    if (!previous) {
      $("#keyHelp").textContent =
        `${keyLabel(key)} is assigned to ${movements[owner]}. Choose another key.`;
      return;
    }
    draft[owner][draft[owner].indexOf(key)] = previous;
  }

  draft[id][slot] = key;
  refresh(
    owner
      ? `Swapped ${keyLabel(key)} and ${keyLabel(previous)}.`
      : `Assigned ${keyLabel(key)} to ${movements[id]}.`,
  );
}

/** Open the modal key-binding editor for browser-local simulation shortcuts. */
function editKeys() {
  clearInput();
  let draft = structuredClone(bindings);
  const rowsHtml = Object.entries(movements)
    .map(
      ([id, label]) => `<span>${label}</span>
      <button type="button" class="outline" data-id="${id}" data-slot="0"></button>
      <button type="button" class="outline" data-id="${id}" data-slot="1"></button>`,
    )
    .join("");

  modal(
    "Simulation keys",
    `<p>Select a shortcut and press a letter, number, punctuation key or arrow. Assigned keys swap places. Delete clears an alternate. Esc cancels a change.</p>
    <div id="keyRows"><small>Movement</small><small>Primary</small><small>Alternate</small>
    ${rowsHtml}</div>
      <p id="keyHelp" aria-live="polite"></p>
      <button class="text" type="button" id="resetKeys">Restore defaults</button>`,
    "Save keys",
    () => {
      localStorage.setItem(KEY_STORAGE_KEY, JSON.stringify(draft));
      bindings = draft;
      for (const button of $$(".keys button")) {
        const id = button.dataset.do.split(":")[1];
        $("strong", button).textContent = controlLabel(id);
      }
    },
  );

  const buttons = $$("#keyRows button");
  const help = $("#keyHelp");

  /** Redraw modal shortcut button labels and reset listening ARIA state. */
  function refresh(message = "Saved in this browser for simulation only.") {
    help.textContent = message;
    for (const button of buttons) {
      const { id, slot } = button.dataset;
      const key = draft[id][slot];
      button.textContent = keyLabel(key) || "Add";
      button.setAttribute(
        "aria-label",
        `${movements[id]} ${slot === "0" ? "primary" : "alternate"}, ${key || "unassigned"}`,
      );
      button.setAttribute("aria-pressed", "false");
    }
  }

  for (const button of buttons) {
    const { id, slot } = button.dataset;
    const isListening = () => button.getAttribute("aria-pressed") === "true";

    button.onclick = () => {
      button.focus();
      refresh(`Press a key for ${movements[id]}.`);
      button.textContent = "Press key";
      button.setAttribute("aria-pressed", "true");
    };
    button.onblur = () => {
      if (isListening()) refresh();
    };
    button.onkeydown = (ev) => {
      if (!isListening() || ev.key === "Tab") return;
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (ev.key === "Escape") return refresh();

      if (ev.key === "Delete" || ev.key === "Backspace") {
        if (slot === "0") return refresh("Choose a replacement for the primary key.");
        draft[id][slot] = "";
        return refresh();
      }
      assignShortcutSlot(draft, id, slot, ev.key, refresh);
    };
  }

  $("#resetKeys").onclick = () => {
    draft = defaultKeys();
    refresh("Default keys restored. Save to keep them.");
  };
  refresh();
}

const keyboard = new Map();
const pointers = new Map();
const taps = new Map();

/** Release all active keyboard, pointer, and tap-hold control inputs cleanly. */
function clearInput() {
  keyboard.clear();
  pointers.clear();
  taps.clear();
}

/** Return truthy if the DOM event target is a text editing field. */
function textInput(target) {
  return target?.closest?.("input,textarea,select,[contenteditable=true]");
}

/** Trigger ground takeoff on R press or register a short tap impulse during manual hover. */
function commandKey(key) {
  if (sim.phase === "ground" && key === "R") sim.action("takeoff");
  if (sim.phase === "manual") taps.set(key, performance.now() + TAP_HOLD_LEASE_MS);
}

/** Wire touch/pointer/keyboard handlers for the on-screen movement keypad buttons. */
function bindSimButtons() {
  $$(".keys button").forEach((button) => {
    const key = button.dataset.do.split(":")[1];
    button.onpointerdown = (ev) => {
      if (ev.button !== 0 || button.disabled) return;
      button.setPointerCapture(ev.pointerId);
      pointers.set(ev.pointerId, key);
      commandKey(key);
    };
    button.onlostpointercapture =
      button.onpointercancel =
      button.onpointerup =
        (ev) => pointers.delete(ev.pointerId);

    // Keyboard activation of an on-screen control produces a click with no pointer.
    button.onclick = (ev) => {
      if (ev.detail === 0) commandKey(key);
    };
  });
}

/** Blend keyboard, pointer, tap, and deadzoned USB gamepad sticks into [-1, 1] control axes. */
function inputAxes(now) {
  const keys = new Set([...keyboard.values(), ...pointers.values()]);
  for (const [key, until] of taps) {
    if (now < until) keys.add(key);
    else taps.delete(key);
  }

  let pad;
  try {
    pad = Array.from(navigator.getGamepads?.() || []).find((device) => device?.connected);
  } catch {
    /* Embedded browsers may deny gamepad access. */
  }

  const combineAxis = (index, positiveKey, negativeKey) => {
    const raw = pad?.axes[index] || 0;
    const stick =
      (Math.sign(raw) * Math.max(0, Math.abs(raw) - GAMEPAD_DEADZONE)) /
      (1 - GAMEPAD_DEADZONE);
    const digital = Number(keys.has(positiveKey)) - Number(keys.has(negativeKey));
    return Math.min(1, Math.max(-1, digital + stick));
  };

  return {
    right: combineAxis(0, "D", "A"),
    forward: -combineAxis(1, "S", "W"),
    yaw: combineAxis(2, "E", "Q"),
    climb: -combineAxis(3, "F", "R"),
  };
}

document.addEventListener("keydown", (ev) => {
  if (dialog.open || textInput(ev.target) || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (!sim.active || page !== "Fly") return;

  const key = shortcut(ev.key);
  const action = key && keyOwner(bindings, key);
  if (!action) return;

  ev.preventDefault();
  if (ev.repeat) return;
  keyboard.set(ev.code || key, action);
  commandKey(action);
});

document.addEventListener("keyup", (ev) => keyboard.delete(ev.code || shortcut(ev.key)));
window.addEventListener("blur", clearInput);
document.addEventListener("visibilitychange", clearInput);
document.addEventListener("focusin", (ev) => {
  if (textInput(ev.target)) clearInput();
});

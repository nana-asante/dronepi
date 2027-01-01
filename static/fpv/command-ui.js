import { parse, describe } from "./pilot.mjs";

const LIVE_DEBOUNCE_MS = 180;
const MAX_COMMAND_HISTORY = 25;
const IME_COMPOSITION_KEYCODE = 229;
const AUTO_EXECUTE_MAX_STEPS = 2;
const STICKY_PANEL_KINDS = new Set(["preview", "error", "thinking", "clarify"]);
const TRANSIENT_PANEL_KINDS = new Set(["hint", "draft"]);

/** Wire live command hint/draft feedback, multi-line paste normalization, and Up/Down history. */
export function typing(input, { onEdit, onFocus, submit, grounded, question, goalMode, previewPlan }) {
  const panel = document.createElement("div");
  panel.id = "interpretation";
  panel.hidden = true;
  panel.setAttribute("role", "status");
  input.parentElement.append(panel);
  input.setAttribute("aria-describedby", panel.id);
  input.removeAttribute("maxlength");
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("enterkeyhint", "go");

  const history = [];
  let cursor = -1;
  let draft = "";
  let timer;

  /** Hide the feedback pill and clear ARIA invalid markers. */
  function clear() {
    clearTimeout(timer);
    panel.hidden = true;
    input.removeAttribute("aria-invalid");
  }

  /** Display a typed status pill above/beside the command bar. */
  function show(kind, title, text) {
    clear();
    panel.hidden = false;
    panel.dataset.kind = kind;

    const strong = document.createElement("b");
    strong.textContent = title;
    const detail = document.createElement("span");
    detail.textContent = text;

    panel.replaceChildren(strong, detail);
    if (kind === "error") input.setAttribute("aria-invalid", "true");
  }

  /** Re-parse the current draft locally to show live step counts or example prompts. */
  function updateLivePreview() {
    if (question()) {
      show(
        "clarify",
        "Answer",
        question() + " · Enter to send · Esc to start over",
      );
      return;
    }

    if (goalMode?.()) {
      show("hint", "Goal agent", "Describe your goal · Start with preview to review first");
      return;
    }
    if (!input.value.trim()) {
      const promptExample = grounded()
        ? "Take off to 3 m, turn left 90°, then fly forward 2 m"
        : "Climb to 5 m, turn left 90°, then fly forward 2 m";
      const suffix = history.length ? " · ↑ recalls your last plan" : "";
      show("hint", "Try", promptExample + suffix);
      return;
    }

    try {
      const plan = previewPlan ? previewPlan(input.value) : parse(input.value);
      const heading =
        plan.length > AUTO_EXECUTE_MAX_STEPS ? "Enter to preview" : "Enter to fly";
      show("draft", heading, plan.map(describe).join(" → "));
    } catch {
      show(
        "hint",
        "Enter to send",
        "1–2 actions fly immediately · Say “preview” first for review.",
      );
    }
  }

  /** Schedule a debounced live parse update while focus stays on the input. */
  function handleEdit() {
    onEdit();
    clear();
    if (document.activeElement === input) {
      timer = setTimeout(updateLivePreview, LIVE_DEBOUNCE_MS);
    }
  }

  input.onfocus = () => {
    onFocus();
    if (!panel.hidden && STICKY_PANEL_KINDS.has(panel.dataset.kind)) return;
    updateLivePreview();
  };

  input.onblur = () => {
    clearTimeout(timer);
    if (TRANSIENT_PANEL_KINDS.has(panel.dataset.kind)) clear();
  };

  input.oninput = () => {
    cursor = -1;
    handleEdit();
  };

  input.onpaste = (event) => {
    const raw = event.clipboardData?.getData("text/plain");
    if (!raw || !/[\r\n]/.test(raw)) return;

    event.preventDefault();
    const normalized = raw.trim().replace(/[,;.]?[ \t]*[\r\n]+[ \t]*/g, "; ");
    input.setRangeText(
      normalized,
      input.selectionStart,
      input.selectionEnd,
      "end",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };

  input.onkeydown = (event) => {
    const hasModifier =
      event.isComposing ||
      event.keyCode === IME_COMPOSITION_KEYCODE ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey;
    if (hasModifier) return;

    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) submit();
      return;
    }

    if (!history.length || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    if (cursor < 0 && input.value) return;

    event.preventDefault();
    if (cursor === -1) draft = input.value;

    const step = event.key === "ArrowUp" ? 1 : -1;
    cursor = Math.max(-1, Math.min(history.length - 1, cursor + step));
    input.value = history[cursor] ?? draft;
    handleEdit();
  };

  /** Prepend a submitted command string to ring-buffered Up/Down history. */
  function remember(text) {
    if (history[0] !== text) history.unshift(text);
    history.length = Math.min(history.length, MAX_COMMAND_HISTORY);
    cursor = -1;
    draft = "";
  }

  return { show, clear, remember };
}

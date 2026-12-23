// F450 desktop browser handoff
const HANDOFF_ENDPOINT = "http://127.0.0.1:18748/f450";
const HANDOFF_TIMEOUT_MS = 9500;
const HOTSPOT_HTTP_ORIGIN = "http://10.42.0.1";

/** Detect desktop macOS Safari/WebKit browsers while excluding iPads and touch devices. */
function isDesktopMacBrowser() {
  const isMac =
    /^Mac/.test(navigator.platform) ||
    /Macintosh|CaptiveNetworkSupport/.test(navigator.userAgent);
  return isMac && navigator.maxTouchPoints <= 1;
}

/** Render a direct HTTPS fallback link if the captive portal cannot reach the Mac helper. */
function appendManualBrowserHelp(button) {
  if (document.getElementById("manual-browser")) return;

  const help = document.createElement("p");
  help.id = "manual-browser";
  help.textContent = "On the paired Mac the cockpit opens automatically. In a regular browser, ";

  const link = document.createElement("a");
  link.href = button.href;
  link.textContent = "Sign in here";

  help.append(link);
  button.after(help);
}

/** Ask the local Mac handoff daemon to verify TLS and open Chrome on click. */
async function handleHandoffClick(event, button) {
  if (location.origin !== HOTSPOT_HTTP_ORIGIN) return;

  event.preventDefault();
  if (button.dataset.pending) return;

  button.dataset.pending = "yes";
  button.textContent = "Opening browser…";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HANDOFF_TIMEOUT_MS);

  try {
    const response = await fetch(HANDOFF_ENDPOINT, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      signal: controller.signal,
    });
    if (response.status !== 204 && response.status !== 429) throw Error();
    button.textContent = "Opened in your browser · Open again";
  } catch {
    button.textContent = "Check your default browser · Try again";
    appendManualBrowserHelp(button);
  } finally {
    clearTimeout(timer);
    delete button.dataset.pending;
  }
}

for (const id of ["secure", "secondary"]) {
  const button = document.getElementById(id);
  if (!button || !isDesktopMacBrowser()) continue;
  button.addEventListener("click", (event) => handleHandoffClick(event, button));
}

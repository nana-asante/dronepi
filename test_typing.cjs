/** Playwright E2E test for typed command previews, edits, interrupts, and sim-only isolation. */

// With the Mac cockpit open, run with playwright-core and Chrome. Uses an isolated simulator profile.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");

const SIMULATION_URL = "http://127.0.0.1:18747/#simulation";
const VIEWPORT = { width: 1440, height: 900 };
const DEFAULT_TIMEOUT_MS = 12000;
const COMPLETION_TIMEOUT_MS = 30000;
const CHROME_LAUNCH_OPTIONS = {
  channel: "chrome",
  args: ["--enable-unsafe-swiftshader"],
};

/** Builds small DOM and wait helpers bound to the Playwright page under test. */
function createPageHelpers(page) {
  const box = page.locator("footer:not(#bench) input");
  const key = (k) => page.keyboard.press(k);
  const event = () => page.innerText("#event");
  const label = () => page.innerText("#go");
  const info = () => page.innerText("#interpretation");

  const waitForGround = () =>
    page.waitForFunction(() => {
      const metrics = document.querySelector("#metrics").innerText;
      return (
        metrics.includes("Ground") &&
        metrics.includes("0%") &&
        metrics.includes("No") &&
        document.querySelector("#hud").innerText.startsWith("0.0 m")
      );
    });

  const completed = () =>
    page.waitForFunction(
      () =>
        document.querySelector("#event").textContent.startsWith("Completed"),
      null,
      { timeout: COMPLETION_TIMEOUT_MS },
    );

  return { box, key, event, label, info, waitForGround, completed };
}

/** Dispatches a synthetic clipboard paste event into the command input field. */
async function pasteIntoInput(box, text) {
  await box.evaluate((element, pastedText) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", pastedText);
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: dataTransfer,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, text);
}

/** Verifies command button grounding, takeoff preview execution, and reset flows. */
async function verifyGroundAndResetFlows(page, helpers) {
  const { box, key, label, info, waitForGround, completed } = helpers;

  await waitForGround();
  await key("ArrowUp");
  await waitForGround();

  // Verify Goal agent automatically plans takeoff + visit without requiring an LLM.
  await box.fill("visit hangar 1 then return home and land");
  await key("Enter");
  assert.equal(await label(), "Run in sim");
  assert.match(await info(), /Take off to 3 m/);
  await key("Escape");
  await waitForGround();

  // Switch to Strict steps to verify explicit grounded rejection still triggers cleanly.
  await page.selectOption("#agent", "strict");
  await box.fill("forward 5m");
  await key("Enter");
  assert.match(await info(), /Grounded/);
  await page.selectOption("#agent", "goal");

  await page.click("#ground");
  assert.equal(await label(), "Run in sim");
  await waitForGround();
  await page.click("#go");
  await completed();
  assert.match(await page.innerText("#hud"), /1.0 m/);

  await page.click("#ground");
  await page.click("#go");
  await completed();
  await waitForGround();

  await box.fill("take off to 3 m");
  await key("Enter");
  await completed();
  await page.click("#reset");
  await waitForGround();
  await box.fill("take off to 3 m");
  await key("Enter");
  await completed();
}

/** Verifies keyboard shortcuts, IME/repeat guards, running-plan blocking, paste, and long plans. */
async function verifyTypingAndPlanGuards(page, helpers) {
  const { box, key, event, label, info } = helpers;

  await key("Escape");
  await key("/");
  assert.ok(await box.evaluate((element) => document.activeElement === element));

  await page.keyboard.type(
    "fly forward 3 meters, fly backwards 6 meters, then spin 180 degrees and fly up 6 meters",
  );
  await page.waitForTimeout(420);
  console.log(await info());
  assert.match(await info(), /Yaw right 180°/);

  await key("Enter");
  console.log(await info());
  assert.equal(await label(), "Run in sim");
  if (process.env.FPV_SCREENSHOT) {
    await page.screenshot({ path: process.env.FPV_SCREENSHOT });
  }

  await key("Backspace");
  assert.equal(await label(), "Send");
  await box.fill("go up by 2 meters, then arm and land");
  await key("Enter");
  console.log(await info());
  assert.match(await info(), /Step 2/);

  await box.fill("preview turn left forty-five degrees");
  await box.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.equal(await label(), "Send");
  await key("Enter");
  await box.dispatchEvent("keydown", { key: "Enter", repeat: true });
  assert.equal(await label(), "Run in sim");
  await key("Escape");
  assert.equal(await label(), "Send");

  await box.fill("hover for 30 seconds");
  await key("Enter");
  assert.match(await event(), /Running/);
  await page.keyboard.type("wasd");
  await key("Enter");
  assert.match(await info(), /Plan running/);
  await box.fill("stop");
  await key("Enter");
  assert.match(await event(), /Stopped/);
  await key("ArrowUp");
  assert.equal(await box.inputValue(), "hover for 30 seconds");

  await box.fill("");
  await pasteIntoInput(
    box,
    "face east\nfly forward 1 meter,\nhover for .5 seconds",
  );
  await key("Enter");
  console.log(await info());
  assert.match(await info(), /Face heading 90°/);

  await box.fill("climb to 4 meters");
  await key("Enter");
  await page.waitForFunction(() =>
    document.querySelector("#event").innerText.includes("Completed"),
  );
  assert.match(await page.innerText("#metrics"), /4.0 m/);

  await box.fill(
    Array(10).fill("rotate counterclockwise by twenty degrees").join(", then "),
  );
  await key("Enter");
  assert.equal(await label(), "Run in sim");
  assert.ok((await box.inputValue()).length > 200);
  await key("Escape");

  await box.fill("don't land");
  await page.click("#go");
  assert.match(await info(), /Step 1/);
  await box.fill("preview turn left 90 degrees");
  await page.click("#go");
  assert.equal(await label(), "Run in sim");
  await page.click("#stop");
  assert.equal(await label(), "Send");
}

/** Runs the typed cockpit command E2E suite against the isolated #simulation route. */
async function runTypingSuite() {
  const browser = await chromium.launch(CHROME_LAUNCH_OPTIONS);
  try {
    const page = await browser.newPage({ viewport: VIEWPORT });
    const errors = [];
    page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      if (request.url().includes("/api/")) {
        errors.push("Unexpected " + request.url());
      }
    });

    await page.goto(SIMULATION_URL);
    await page.waitForSelector("#metrics div");
    const helpers = createPageHelpers(page);
    await verifyGroundAndResetFlows(page, helpers);
    await verifyTypingAndPlanGuards(page, helpers);

    assert.deepEqual(errors, []);
    console.log("PASS");
  } finally {
    await browser.close();
  }
}

runTypingSuite();

/** Playwright E2E test for voice dialogue flow with mocked SpeechRecognition and speechSynthesis APIs. */

const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");

const SIMULATION_URL = process.env.SIMULATION_URL || "http://127.0.0.1:18747/#simulation";
const VIEWPORT = { width: 1440, height: 900 };
const DEFAULT_TIMEOUT_MS = 12000;
const CHROME_LAUNCH_OPTIONS = {
  channel: "chrome",
  args: ["--enable-unsafe-swiftshader"],
};

const SEQUENTIAL_VOICE_STEPS = [
  ["Fly up.", /one meter/],
  ["Go forward.", /half a meter/],
  ["More.", /half a meter/],
  ["Less.", /quarter meter/],
  ["Turn right 30 degrees then turn left 30 degrees", /Okay/],
];

/** Registers stubbed SpeechRecognition and speechSynthesis globals before cockpit boot. */
async function installMockSpeechApis(page) {
  await page.addInitScript(() => {
    window.answers = [];
    window.SpeechRecognition = class {
      start() {
        window.testMic = this;
      }
      abort() {
        window.testMic = null;
        this.onend();
      }
    };
    speechSynthesis.speak = (utterance) => {
      if (window.testMic) {
        throw Error("Mic still open");
      }
      answers.push(utterance.text);
      setTimeout(() => utterance.onend(), 30);
    };
  });
}

/** Simulates a single spoken phrase and optionally asserts the spoken confirmation text. */
async function sayAndVerify(page, transcript, expectedPattern) {
  await page.waitForFunction(() => window.testMic);
  const previousCount = await page.evaluate((phrase) => {
    const mic = window.testMic;
    window.testMic = null;
    const count = answers.length;
    mic.onresult({
      results: [Object.assign([{ transcript: phrase }], { isFinal: true })],
    });
    mic.onend();
    return count;
  }, transcript);

  if (!expectedPattern) {
    return;
  }
  await page.waitForFunction((n) => answers.length > n, previousCount);
  const answer = await page.evaluate(() => answers.at(-1));
  console.log(answer);
  assert.match(answer, expectedPattern);
}

/** Runs the end-to-end voice dialogue test against the local Mac cockpit simulator. */
async function runDialogueSuite() {
  const browser = await chromium.launch(CHROME_LAUNCH_OPTIONS);
  try {
    const page = await browser.newPage({ viewport: VIEWPORT });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);

    await installMockSpeechApis(page);
    await page.goto(SIMULATION_URL);
    await page.waitForSelector("#metrics div");
    if (process.env.TEST_GOAL_CLIMB) {
      let calls = 0;
      await page.route("**/api/simulation/interpret", route => {
        calls++;
        return route.fulfill({json:{question:"",steps:[{action:"orbit_visible",value:0}],geometry:[],reverse:false}});
      });
      await page.fill('input[aria-label="Flight instruction"]', "preview circle around all the buildings in frame");
      await page.click("#go");
      await page.waitForFunction(() => document.querySelector("#interpretation").innerText.includes("perimeter"));
      await page.click("#talk");
      for (const [phrase, reply, altitude] of [
        ["Fly up.", /one meter/i, /Altitude 1\.0 meters.* 0\.0 meters from launch/],
        ["fly up", /half a meter/i, /Altitude 1\.5 meters.* 0\.0 meters from launch/],
      ]) {
        await sayAndVerify(page, phrase, reply);
        await page.waitForFunction(() => document.querySelector("#event").innerText.startsWith("Completed"));
        await sayAndVerify(page, "status", altitude);
      }
      assert.equal(calls, 1);
      assert.deepEqual(errors, []);
      return;
    }
    await page.click("#talk");

    await sayAndVerify(
      page,
      "Preview take off to two meters then head forward a bit",
      /How many/,
    );
    await sayAndVerify(page, "Three meters.", /Forward 3 meters/);
    await sayAndVerify(page, "status", /ground/);
    await sayAndVerify(page, "repeat", /Forward 3 meters/);
    await sayAndVerify(page, "Cancel.", /Stopped/);
    await sayAndVerify(page, "Preview take off to two meters", /2 meters/);
    await sayAndVerify(page, "actually make that four meters", /4 meters/);
    await sayAndVerify(page, "yes", /say run plan/);
    await sayAndVerify(page, "Run plan.", /Running/);
    await page.waitForTimeout(1800);
    await sayAndVerify(page, "Stop.", /Stopped/);
    await sayAndVerify(page, "Land", /Land/);

    await page.waitForFunction(() => answers.at(-1).includes("Landed"));
    for (const [phrase, responsePattern] of SEQUENTIAL_VOICE_STEPS) {
      await sayAndVerify(page, phrase, responsePattern);
      await page.waitForFunction(() =>
        document.querySelector("#event").innerText.startsWith("Completed"),
      );
    }

    await sayAndVerify(page, "status", /0.[78] meters from launch/);
    await sayAndVerify(page, "stop listening");
    await page.waitForTimeout(500);
    assert.equal(await page.getAttribute("#talk", "aria-pressed"), "false");
    assert.deepEqual(errors, []);
    console.log("PASS");
  } finally {
    await browser.close();
  }
}

runDialogueSuite();

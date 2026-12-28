/** Exercise the rendered world's obstacle list with the same planner and physics as the deck. */
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");

(async () => {
  const browser = await chromium.launch({
    channel: "chrome",
    args: ["--enable-unsafe-swiftshader"],
  });
  try {
    const page = await browser.newPage();
    await page.goto("http://127.0.0.1:18747/#simulation");
    await page.waitForSelector("#metrics div");
    const result = await page.evaluate(async () => {
      const { obstacles } = await import("/static/fpv/world.js");
      const { parseGoalRequest, createSupervisor } = await import(
        "/static/fpv/agent.mjs"
      );
      const { physics, onPad, physicsHz } = await import(
        "/static/fpv/dynamics.mjs"
      );
      const failures = [];
      let passed = 0;
      try {
        parseGoalRequest("fly to (15, -20) at 6m", onPad(), obstacles);
        failures.push("Blocked destination accepted");
      } catch (error) {
        if (!/obstructed/.test(error.message)) throw error;
      }
      const commands = [
        "patrol hangars",
        "patrol hangars and land",
        "fly to (15, -20) at 12m then return home and land",
        "inspect hangar 1",
        "inspect hangar 2",
        "inspect hangar 3",
        ...[1, 2, 3, 4].map((i) => "visit hangar " + i),
      ];
      for (const wind of [0, 2, 5])
        for (const command of commands) {
          try {
            const state = onPad();
            const { steps, target } = parseGoalRequest(
              command,
              state,
              obstacles,
            );
            const loop = createSupervisor();
            loop.begin(target);
            const keys = new Set();
            for (let i = 0; steps.length && i < physicsHz * 300; i++) {
              if (i % 2 === 0)
                loop.tick(state, steps, obstacles, 2 / physicsHz);
              if (
                physics(state, 1 / physicsHz, keys, steps, obstacles, {
                  wind,
                }) &&
                !steps.length
              )
                loop.verifyCompletion(state, steps, obstacles);
            }
            if (
              steps.length ||
              !(
                Math.hypot(
                  state.x - target.x,
                  state.z - target.z,
                  state.alt - target.alt,
                ) < 0.1
              ) ||
              state.armed !== target.alt > 0
            )
              throw Error("Incomplete goal");
            passed++;
          } catch (e) {
            failures.push({ wind, command, error: e.message });
          }
        }
      return { blocks: obstacles.length, passed, failures };
    });
    console.log(result);
    assert.ok(result.blocks > 4);
    assert.deepEqual(result.failures, []);
  } finally {
    await browser.close();
  }
})();

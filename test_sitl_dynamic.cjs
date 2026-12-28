const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto("http://127.0.0.1:18745/");
    await page.waitForSelector("#runGoal:enabled", { timeout: 70000 });
    await page.fill(
      "#goalText",
      "fly to (20, 4) at 4 m then return home and land",
    );
    await page.click("#runGoal");
    await page.waitForFunction(
      () => info.phase === "Manual" && info.xyz[0] > 1 && info.speed > 0.5,
    );
    if (process.argv.includes("--blocked")) {
      await page.click("#blockLeg");
      await page.waitForFunction(() =>
        goalState.textContent.includes("Braking"),
      );
      await page.click("#clearBlocks");
      await page.waitForFunction(
        () =>
          !boxes.length &&
          info.speed > 0.6 &&
          goalState.textContent.includes("goto"),
      );
      const pos = await page.evaluate(() => {
        const [x, z] = mapToLocal(0, 0);
        const [u, v] = mapToLocal(1, 1);
        return { x: (20 - x) / (u - x), y: -z / (v - z) };
      });
      await page.locator("#map").click({ position: pos });
      await page.waitForFunction(() =>
        goalState.textContent.includes("Stopped"),
      );
      const state = await page.evaluate(() => ({
        label: goalState.textContent,
        phase: info.phase,
        armed: info.armed,
        speed: info.speed,
        boxes,
      }));
      console.log(state);
      assert.match(state.label, /holding/);
      assert.equal(state.boxes.length, 1);
      assert.ok(state.armed && state.phase === "Manual" && state.speed < 0.4);
      await page.click("#land");
      await page.waitForFunction(() => !info.armed && info.phase === "Ready");
      assert.deepEqual(errors, []);
      console.log(
        "Cleared during braking, resumed, held before blocked destination, then landed and disarmed",
      );
      return;
    }
    await page.click("#blockLeg");
    const box = await page.evaluate(() => boxes[0]);
    assert.ok(box);
    console.log("Injected", box);
    let gap = Infinity,
      reached = false,
      detours = 0,
      last;
    for (let i = 0; i < 1500; i++) {
      const s = await page.evaluate(() => ({
        xyz: info.xyz,
        armed: info.armed,
        phase: info.phase,
        status: goalState.textContent,
        count: document.querySelector("#obstacleStatus").textContent,
        kind: leg?.kind,
      }));
      const [x, z] = s.xyz;
      gap = Math.min(
        gap,
        Math.hypot(
          Math.max(0, Math.abs(x - box[0]) - box[2]),
          Math.max(0, Math.abs(z + 4 - box[1]) - box[3]),
        ),
      );
      if (Math.hypot(x - 20, z) < 0.8) reached = true;
      detours = Math.max(
        detours,
        Number(s.count.match(/(\d+) detours?/)?.[1] || 0),
      );
      if (i % 50 === 0 || s.kind !== last)
        console.log(
          s.status,
          s.xyz.map((n) => n.toFixed(2)),
          s.count,
        );
      last = s.kind;
      if (/^(Stopped|Complete|Goal cancelled)/.test(s.status)) {
        console.log(s, { gap, reached, detours });
        assert.match(s.status, /^Complete/);
        assert.ok(gap > 0.5 && reached && detours >= 2);
        assert.ok(!s.armed && Math.hypot(x, z) < 1);
        assert.deepEqual(errors, []);
        return;
      }
      await page.waitForTimeout(100);
    }
    throw Error("Mission timeout");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

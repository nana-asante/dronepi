// Requires the isolated sitl_flight.py page and Chrome.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => {
      console.error(e.message);
      errors.push(e.message);
    });
    await page.goto("http://127.0.0.1:18745/");
    await page.waitForSelector("#runGoal:enabled, #reconnect:visible", {timeout: 60000});
    if (await page.isVisible("#reconnect")) {
      console.log("Initial connection closed", await page.textContent("#phase"));
      await page.click("#reconnect");
    }
    await page.waitForSelector("#runGoal:enabled", {timeout: 30000});
    const auto = process.env.SITL_MODE === "auto";
    if (auto) await page.selectOption("#navigationMode", "auto");
    const commands = process.argv.slice(2);
    if (commands[0] === "--interrupt") {
      await page.fill("#goalText", "fly to (-12, -8) at 3 m");
      await page.click("#runGoal");
      await page.waitForFunction(() =>
        document.querySelector("#goalState").textContent.includes("obstructed"),
      );
      assert.equal(await page.evaluate(() => info.armed), false);
      for (const button of ["#stopGoal", "#hold"]) {
        await page.waitForSelector("#runGoal:enabled");
        await page.fill(
          "#goalText",
          "fly to (10, 0) at 4 m then return home and land",
        );
        await page.click("#runGoal");
        await page.waitForFunction(
          () => info.phase === "Manual" && info.armed && info.xyz[2] > 2,
        );
        await page.click(button);
        if (button === "#hold") {
          await page.waitForTimeout(1200);
          assert.ok(
            await page.evaluate(
              () => info.phase === "Manual" && info.armed && !follow,
            ),
          );
          await page.click("#land");
        }
        await page.waitForFunction(
          () => info.phase === "Ready" && !info.armed && !follow,
        );
        console.log(button, "interruption passed, landed and disarmed");
      }
      assert.deepEqual(errors, []);
      return;
    }
    for (const command of commands.length
      ? commands
      : [
          "fly to (4, 0) at 3 m then return home and land",
          "visit hangar 1 then return home and land",
        ]) {
      await page.waitForSelector("#runGoal:enabled", { timeout: 30000 });
      await page.fill("#goalText", command);
      await page.click("#runGoal");
      let autoSeen=false, status,
        peak = 0,
        range = 0;
      for (let i = 0; i < 600; i++) {
        await page.waitForTimeout(500);
        const s = await page.evaluate(() => ({
          label: document.querySelector("#goalState").textContent,
          mode: info.mode, seq: info.mission_seq, phase: info.phase,
          xyz: info.xyz,
          yaw: info.yaw,
          armed: info.armed,
        }));
        status = s;
        if (s.mode===3 && s.seq>=1) autoSeen=true;
        peak = Math.max(peak, s.xyz[2]);
        range = Math.max(range, Math.hypot(...s.xyz.slice(0, 2)));
        if (i % 6 === 0)
          console.log(
            s.phase,
            s.label,
            s.xyz.map((v) => v.toFixed(2)),
            s.yaw.toFixed(1),
          );
        if (/^(Complete|Stopped|Goal cancelled)/.test(s.label)) break;
      }
      console.log(command, status, { peak, range });
      assert.match(status.label, /^Complete/);
      if(auto) assert.ok(autoSeen && range>2, "AUTO must reach a waypoint");
      assert.ok(peak > 1.5);
      if (command.includes("return home") && command.endsWith("land"))
        assert.ok(Math.hypot(...status.xyz.slice(0, 2)) <= 1);
      if (command.endsWith("land")) assert.equal(status.armed, false);
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

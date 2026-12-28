// End-to-end: substitute JPEGs only. The actual ONNX worker, planner, and SITL flight run.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => {
      if (!errors.length) console.error(e.message);
      errors.push(e.message);
    });
    page.on("console", (m) => {
      if (m.type() === "error") console.log(m.text().slice(0, 150));
    });
    await page.goto("http://127.0.0.1:18745/");
    const images = await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 640;
      c.height = 360;
      const ctx = c.getContext("2d");
      const grad = ctx.createLinearGradient(0, 0, 0, 360);
      grad.addColorStop(0, "#769dd1");
      grad.addColorStop(0.48, "#fff");
      grad.addColorStop(0.49, "#648256");
      grad.addColorStop(1, "#243329");
      return Array.from({ length: 6 }, (_, i) => {
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, 640, 360);
        ctx.fillStyle = "#90af72";
        for (let j = 0; j < 500; j++)
          ctx.fillRect(
            (j * 71 + i * 11) % 640,
            180 + ((j * j * 7) % 180),
            4,
            2,
          );
        if (i >= 2) {
          ctx.fillStyle = "#a34821";
          ctx.fillRect(212, 60, 210, 235);
          ctx.fillStyle = "#662918";
          ctx.fillRect(385, 60, 37, 235);
        }
        if (i >= 4) {
          ctx.fillStyle = i === 4 ? "#000" : "#999";
          ctx.fillRect(0, 0, 640, 360);
        }
        return c.toDataURL("image/jpeg").split(",")[1];
      });
    });
    let fixedFrame = null;
    let frames = 0,
      obstacle = false,
      fault = false;
    await page.context().route("**/sitl-camera", (r) => {
      frames++;
      if (fault) return r.fulfill({ status: 503 });
      return r.fulfill({
        contentType: "image/jpeg",
        body: Buffer.from(
          images[fixedFrame ?? (obstacle ? 2 : 0) + (frames % 2)],
          "base64",
        ),
      });
    });
    await page.waitForFunction(
      () => info?.online || !document.querySelector("#reconnect").hidden,
    );
    if (await page.isVisible("#reconnect")) await page.click("#reconnect");
    await page.waitForFunction(() => info?.online);
    if (process.argv.includes("--quality")) {
      for (const [id, reason] of [
        [4, "Too dark"],
        [5, "Too little detail"],
        [0, "Repeated camera frame"],
      ]) {
        fixedFrame = id;
        await page.click("#visionToggle");
        await page.waitForFunction(
          (reason) =>
            document
              .querySelector("#visionStatus")
              .textContent.includes(reason),
          reason,
          { timeout: 15000 },
        );
        assert.ok(await page.isDisabled("#runGoal"));
        assert.equal(await page.evaluate(() => !!info?.armed), false);
        if (await page.isVisible("#reconnect")) await page.click("#reconnect");
        await page.click("#visionToggle");
        console.log(reason, "blocked");
      }
      assert.deepEqual(errors, []);
      return;
    }
    if (process.argv.includes("--fault")) {
      // Exercise reconnect only while disarmed, before starting any mission.
      await page.waitForFunction(() => info?.phase === "Ready" && !info.armed);
      await page.evaluate(() => ws.close());
      await page.click("#reconnect");
      await page.waitForFunction(() => info?.online && !info.armed);
    }
    await page.click("#visionToggle");
    await page.waitForTimeout(5000);
    console.log(
      "Camera",
      await page.textContent("#visionStatus"),
      frames,
      await page.evaluate(() => [
        info?.phase,
        info?.mode,
        info?.fresh,
        gate?.clear(performance.now()),
        goalState.textContent,
      ]),
    );
    if (await page.isVisible("#reconnect")) await page.click("#reconnect");
    await page.waitForSelector("#runGoal:enabled", { timeout: 65000 });
    await page.fill(
      "#goalText",
      "fly to (20, 4) at 4 m then return home and land",
    );
    await page.click("#runGoal");
    await page.waitForFunction(
      () => info.phase === "Manual" && info.xyz[0] > 0.6,
    );
    assert.equal(await page.evaluate(() => boxes.length), 0);
    if (process.argv.includes("--fault")) {
      fault = true;
      await page.waitForFunction(() => !follow);
      const held = await page.evaluate(() => [
        info.phase,
        goalState.textContent,
        info.armed,
      ]);
      console.log(held);
      assert.match(held[1], /camera unavailable/);
      assert.equal(held[0], "Manual");
      assert.equal(held[2], true);
      await page.click("#land");
      await page.waitForFunction(() => info.phase === "Ready" && !info.armed);
      assert.deepEqual(errors, []);
      console.log("Camera failure hold and manual landing passed");
      return;
    }
    obstacle = true;
    await page.waitForFunction(() => boxes.length === 1, {}, { timeout: 9000 });
    console.log(
      "Foreground",
      await page.textContent("#visionStatus"),
      frames,
      await page.evaluate(() => [
        info?.phase,
        info?.mode,
        info?.fresh,
        gate?.clear(performance.now()),
        goalState.textContent,
      ]),
    );
    let gap = Infinity,
      arrived = false,
      detours = 0;
    for (let i = 0; i < 1500; i++) {
      const s = await page.evaluate(() => ({
        box: boxes[0],
        n: boxes.length,
        armed: info.armed,
        xyz: info.xyz,
        goal: goalState.textContent,
        count: document.querySelector("#obstacleStatus").textContent,
      }));
      assert.equal(s.n, 1);
      const [x, z] = s.xyz;
      const [cx, cz, w, d] = s.box;
      gap = Math.min(
        gap,
        Math.hypot(
          Math.max(0, Math.abs(x - cx) - w),
          Math.max(0, Math.abs(z + 4 - cz) - d),
        ),
      );
      if (Math.hypot(x - 20, z) < 0.8) arrived = true;
      detours = Math.max(
        detours,
        Number(s.count.match(/(\d+) detour/)?.[1] || 0),
      );
      if (i === 50) obstacle = false;
      if (i % 100 === 0) console.log(s.goal, frames);
      if (/^(Stopped|Complete|Goal cancelled)/.test(s.goal)) {
        console.log({ s, gap, arrived, detours, frames });
        assert.match(s.goal, /^Complete/);
        assert.ok(
          !s.armed &&
            arrived &&
            detours >= 2 &&
            gap > 0.5 &&
            Math.hypot(x, z) < 1,
        );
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

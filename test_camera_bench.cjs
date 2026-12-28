// Run with sitl_flight.py --camera-bench. All JPEGs are generated locally.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const p = await browser.newPage();
    const errors = [];
    p.on("pageerror", (e) => {
      console.error(e.message);
      errors.push(e.message);
    });
    await p.goto("http://127.0.0.1:18745/");
    assert.equal(await p.title(), "FarmDrone camera bench");
    const fixtures = await p.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 640;
      c.height = 360;
      const ctx = c.getContext("2d");
      const scenes = [];
      function draw(i, kind, size) {
        const grad = ctx.createLinearGradient(0, 0, 0, 360);
        grad.addColorStop(0, "#769dd1");
        grad.addColorStop(0.48, "#fff");
        grad.addColorStop(0.49, "#648256");
        grad.addColorStop(1, "#243329");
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
        ctx.fillStyle = ["#a34821", "#323844", "#759378", "#f5d4aa"][i % 4];
        if (kind === "side") ctx.fillRect(i % 2 ? 0 : 510, 50, 130, 230);
        if (kind === "center")
          ctx.fillRect(
            320 - size / 2 + (i >= 8 ? (i % 2 ? 32 : -32) : 0),
            50 + (i % 3) * 20,
            size,
            230,
          );
        if (kind === "marker") {
          ctx.fillStyle = "#ed13df";
          ctx.fillRect(320 - size / 2, 180 - size / 2, size, size);
        }
        ctx.fillStyle = "rgba(0,0,0," + 0.08 * (i % 3) + ")";
        ctx.fillRect(0, 0, 640, 360);
        return {
          kind,
          size,
          jpeg: c.toDataURL("image/jpeg", 0.85).split(",")[1],
        };
      }
      for (let i = 0; i < 8; i++)
        for (const kind of ["empty", "side", "center", "center"])
          scenes.push(
            draw(
              i,
              kind,
              kind === "center" ? (scenes.length % 4 === 2 ? 200 : 44) : 0,
            ),
          );
      // Shifted centers, different widths and textures for evaluation.
      for (let i = 8; i < 14; i++)
        for (const kind of ["empty", "side", "center", "center"])
          scenes.push(
            draw(
              i,
              kind,
              kind === "center" ? (scenes.length % 4 === 2 ? 115 : 32) : 0,
            ),
          );
      return {
        scenes,
        markers: [160, 64, 100, 80].map((size) =>
          Array.from({ length: 8 }, (_, i) => draw(i, "marker", size)),
        ),
      };
    });
    let frame = 0,
      marker = -1;
    await p.context().route("**/sitl-camera", (r) => {
      const f =
        marker < 0
          ? fixtures.scenes[frame % fixtures.scenes.length]
          : fixtures.markers[marker][frame % 8];
      frame++;
      return r.fulfill({
        contentType: "image/jpeg",
        body: Buffer.from(f.jpeg, "base64"),
      });
    });
    await p.click("#visionToggle");
    await p.waitForFunction(
      () =>
        JSON.parse(localStorage.getItem("dronepi-camera-report-v1") || "{}")
          .samples?.length >= 56,
      null,
      { timeout: 100000 },
    );
    const rows = await p.evaluate(() =>
      JSON.parse(
        localStorage.getItem("dronepi-camera-report-v1"),
      ).samples.slice(0, 56),
    );
    const truth = rows.map((r, i) => ({
      ...r,
      label: fixtures.scenes[i].kind === "center",
    }));
    const { stats } = await import("./static/sitl-range.mjs");
    console.log(
      "32 development frames",
      stats(truth.slice(0, 32)),
      "24 evaluation frames",
      stats(truth.slice(32)),
      "all",
      stats(truth),
      "model latency",
      stats(rows.map((r) => ({ ms: r.inferenceMs }))).median,
    );
    for (const [kind, size] of [
      ["side", 0],
      ["empty", 0],
      ["center", 200],
      ["center", 44],
      ["center", 115],
      ["center", 32],
    ]) {
      const subset = truth.filter(
        (_, i) =>
          fixtures.scenes[i].kind === kind && fixtures.scenes[i].size === size,
      );
      console.log(kind, size, stats(subset));
    }
    assert.ok(
      truth.some((r) => r.detected && r.label) &&
        truth.some((r) => !r.detected && !r.label),
    );
    for (const [id, m] of [
      [0, 1],
      [1, 2.5],
      [2, 1.6],
      [3, 2],
    ]) {
      marker = id;
      await p.waitForFunction(
        (width) =>
          document.querySelector("#rangeValue").textContent.includes(width),
        id === 3 ? "2.00 m" : [160, 64, 100][id] + " px",
        { timeout: 18000 },
      );
      if (id < 3) {
        await p.fill("#knownMeters", String(m));
        await p.click("#sampleRange");
      }
    }
    console.log(
      await p.textContent("#calStatus"),
      await p.textContent("#rangeValue"),
    );
    const [download] = await Promise.all([
      p.waitForEvent("download"),
      p.click("#exportBench"),
    ]);
    const report = JSON.parse(
      require("node:fs").readFileSync(await download.path(), "utf8"),
    );
    assert.equal(report.points.length, 3);
    assert.equal(report.samples.at(-1).meters, 2);
    assert.ok(!JSON.stringify(report).includes("jpeg"));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

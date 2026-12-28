import { stableWidth, calibrate, rangeMeters, stats } from "./sitl-range.mjs";

export function mountBench(root = document) {
  const $ = (id) => root.querySelector("#" + id);
  let widths = [],
    points = [],
    profile = null,
    samples = [],
    resolution = "",
    last = -Infinity,
    labelSince = 0;
  const unavailable = "Target range unavailable";
  const key = "dronepi-camera-report-v1";
  function reset() {
    widths = [];
    points = [];
    profile = null;
    $("calStatus").textContent = "No calibration";
    $("sampleRange").textContent = "Record near";
    $("sampleRange").disabled = true;
    $("rangeValue").textContent = unavailable;
  }
  const label = () => $("truth").value;
  $("truth").onchange = () => {
    labelSince = performance.now();
  };
  function save() {
    const report = {
      recordedAt: new Date().toISOString(),
      resolution,
      points,
      profile,
      summary: stats(samples),
      samples,
    };
    try {
      localStorage.setItem(key, JSON.stringify(report));
    } catch {}
    $("exportBench").disabled = false;
  }
  $("exportBench").onclick = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob(
        [
          JSON.stringify(
            {
              resolution,
              points,
              profile,
              summary: stats(samples),
              samples,
              recordedAt: new Date().toISOString(),
            },
            null,
            2,
          ),
        ],
        { type: "application/json" },
      ),
    );
    a.download = "FarmDrone-camera-report.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  };
  $("clearMetrics").onclick = () => {
    samples = [];
    $("benchMetrics").textContent = "No frames";
    $("truth").value = "";
    labelSince = performance.now();
    save();
  };
  $("resetRange").onclick = () => {
    reset();
    save();
  };
  $("sampleRange").onclick = () => {
    const px = stableWidth(widths),
      meters = $("knownMeters").valueAsNumber;
    if (!px || performance.now() - last > 2500 || profile) return;
    if (!(meters > 0 && Number.isFinite(meters))) {
      $("calStatus").textContent = "Enter measured meters";
      return;
    }
    const sample = { meters, px };
    try {
      if (points.length === 2) profile = calibrate(...points, sample);
      points.push(sample);
      $("calStatus").textContent = profile
        ? "Checked · " +
          (profile.error * 100).toFixed(1) +
          "% error at intermediate distance"
        : points.length === 1
          ? "Move farther away (at least 1.5×)."
          : "Move to a separate intermediate distance.";
      $("sampleRange").textContent = [
        "Record near",
        "Record far",
        "Check intermediate",
        "Calibration complete",
      ][points.length];
      widths = [];
      $("sampleRange").disabled = true;
      $("knownMeters").value = "";
      save();
    } catch (e) {
      $("calStatus").textContent = e.message;
    }
  };
  function stale() {
    widths = [];
    $("sampleRange").disabled = true;
    $("rangeValue").textContent = unavailable;
  }
  setInterval(() => {
    if (performance.now() - last > 2500) stale();
  }, 250);
  return {
    stop() {
      stale();
      last = -Infinity;
    },
    start() {
      reset();
      resolution = "";
      samples = [];
      last = -Infinity;
      $("truth").value = "";
      $("benchMetrics").textContent = "No frames";
    },
    frame(data, at) {
      const size = data.image.width + "×" + data.image.height;
      if (resolution && size !== resolution) {
        reset();
        samples = [];
      }
      resolution = size;
      if (at - last > 2500) stale();
      last = at;
      if (performance.now() - at > 2500) {
        stale();
        return;
      }
      widths.push(data.px);
      if (widths.length > 5) widths.shift();
      const px = stableWidth(widths);
      $("sampleRange").disabled = !px || !!profile;
      const meters = rangeMeters(profile, px);
      $("rangeValue").textContent =
        meters != null
          ? "Reference square · " + meters.toFixed(2) + " m"
          : px
            ? px +
              " px · " +
              (profile ? "outside calibrated span" : "stable square")
            : unavailable;
      samples.push({
        label: at < labelSince || !label() ? null : label() === "blocked",
        detected: data.detected,
        score: data.score,
        ms: Math.round(performance.now() - at),
        inferenceMs: Math.round(data.inferenceMs),
        px: data.px,
        meters,
      });
      if (samples.length > 1000) samples.shift();
      const { median, p95, tp, tn, fp, fn, accuracy } = stats(samples);
      $("benchMetrics").textContent =
        samples.length +
        " frames · request to display " +
        median +
        " ms median / " +
        p95 +
        " ms p95 · " +
        (accuracy == null
          ? "No labels"
          : (accuracy * 100).toFixed(1) +
            "% correct · " +
            tp +
            " hits, " +
            tn +
            " clear, " +
            fp +
            " false alerts, " +
            fn +
            " misses");
      save();
    },
  };
}

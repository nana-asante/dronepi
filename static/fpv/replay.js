import { recordings } from "./recording-store.js";
import { replayCsv, meanTrackDeviation } from "./telemetry.mjs";
import { indexAtOrBefore } from "./timeline.mjs";
export { meanTrackDeviation };

const $ = (selector) => document.querySelector(selector);

/** Create a DOM element with textContent and optional CSS class. */
const createEl = (tag, text, className = "") => {
  const elem = document.createElement(tag);
  elem.textContent = text;
  elem.className = className;
  return elem;
};

const MAX_SESSION_EVENTS = 500;
const FRAME_INTERVAL_SECONDS = 0.115;
const MAX_RECORDING_SECONDS = 30 * 60;
const MAX_ENCODED_CHARACTERS = 140_000_000;
const MAX_FRAME_WIDTH_PX = 960;
const FRAME_JPEG_QUALITY = 0.78;
const FRAME_GAP_SECONDS = 0.65;
const PLAYBACK_STEP_DT_SECONDS = 0.032;
const GRAPH_LEFT_PAD_PX = 47;
const GRAPH_RIGHT_PAD_PX = 20;
const GRAPH_TOTAL_HPAD_PX = GRAPH_LEFT_PAD_PX + GRAPH_RIGHT_PAD_PX;
const CLIP_EXPORT_FPS = 15;
const CLIP_POLL_MS = 50;
const REVOKE_CLIP_DELAY_MS = 5000;
const FILTER_LABELS = ["All ▾", "Flags ▾", "Flight ▾"];
const EVENT_LABELS = { mode: "Mode", armed: "Armed", fix: "GPS fix" };
const GRAPH_METRIC_LABELS = {
  roll: "Roll °",
  pitch: "Pitch °",
  alt: "Altitude m",
  speed: "Speed m/s",
  x: "East m",
  z: "North m",
  satellites: "Satellites",
  hdop: "HDOP",
};

const replayStylesheet = document.createElement("link");
replayStylesheet.rel = "stylesheet";
replayStylesheet.href = new URL("replay.css", import.meta.url);
document.head.append(replayStylesheet);

/** Build the Logs/Replay HTML template inside the article container. */
function buildReplayMarkup() {
  return `
<section id="library"><h2>Recordings<button id="rename" title="Rename recording">Rename</button></h2>
<input type="search" id="findRun" aria-label="Search recordings" placeholder="Search recordings…">
<div class="end"><button id="example">▷ Load example</button><button id="session" title="Export current session events">↓ Session</button></div><div id="files" class="scroll"></div><div id="alert" role="status"></div>
<div class="end"><button id="csv">↓ Export CSV</button><button id="remove" title="Delete recording">Delete</button></div></section>
<section><h3><b>01</b>Camera <small id="resolution">Recorded</small><button data-expand title="Expand camera">⤢</button></h3>
<div class="view" id="footage"><img hidden id="still" alt="Recorded FPV frame"><div id="empty">Select a recording</div><label id="source"></label></div></section>
<section><h3><b>02</b>GPS map <small id="distance"></small><button id="near">+</button><button id="far">−</button><button data-expand title="Expand map">⤢</button></h3>
<div class="view" id="track"><canvas></canvas><label id="gps"></label></div></section>
<section id="analysis"><h2>Postflight analysis <small id="title"></small><button id="mark">⚑ Bookmark</button><button data-expand title="Expand charts">⤢</button></h2><div id="graphs"><canvas></canvas></div></section>
<section id="events"><h2>Event log<button id="filter">All ▾</button><button id="json" title="Export events">↓</button></h2><div id="timeline" class="scroll"></div></section>
<div id="transport">
<button id="first" title="Start">|◀</button><button id="back" title="Previous sample">◀Ⅰ</button><button id="play" aria-label="Play or pause">▶</button><button id="next" title="Next sample">Ⅰ▶</button><button id="end" title="End">▶|</button>
<select id="rateReplay" aria-label="Playback speed"><option>0.25×</option><option>0.5×</option><option selected>1×</option><option>2×</option><option>4×</option></select>
<span id="stamp"></span><input id="seek" aria-label="Replay position" type="range" min="0" max="1" step="0.001" value="0">
<button id="inPoint" title="Mark clip start">[</button><span id="bounds"></span><button id="outPoint" title="Mark clip end">]</button><button id="clip">↓ Export clip</button></div>`;
}

/** Downsample and append one JPEG video frame to an active recording if cadence permits. */
function captureFrame(recording, source, time, onEvent) {
  if (!source) return;

  const lastFrame = recording.frames.at(-1);
  if (lastFrame && time - lastFrame.time <= FRAME_INTERVAL_SECONDS) return;

  const width = source.naturalWidth || source.width;
  const height = source.naturalHeight || source.height;
  if (!width || !height) return;

  try {
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(MAX_FRAME_WIDTH_PX, width);
    canvas.height = Math.round((height * canvas.width) / width);
    canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);

    const src = canvas.toDataURL("image/jpeg", FRAME_JPEG_QUALITY);
    recording.frames.push({ time, src });
    recording.bytes = (recording.bytes || 0) + src.length;
    recording.meta.size = `${canvas.width} × ${canvas.height}`;
  } catch {
    if (!recording.error) onEvent("Frame capture unavailable");
    recording.error = true;
  }
}

/** Render one subplot panel's vertical/horizontal grid, min/max bounds, and two color-coded series. */
function drawReplaySubplot(ctx, width, height, index, fields, rows, current, pos, duration, clock) {
  const css = getComputedStyle(document.body);
  const mutColor = css.getPropertyValue("--mut");
  const lineColor = css.getPropertyValue("--line");
  const panelHeight = (height - 26) / 3;
  const topY = index * panelHeight + 23;
  const innerHeight = panelHeight - 29;
  const xForTime = (time) => GRAPH_LEFT_PAD_PX + (time / (duration || 1)) * (width - GRAPH_TOTAL_HPAD_PX);

  let maxVal = 1;
  let minVal = 0;
  let hasSamples = false;

  for (const row of rows) {
    for (const key of fields) {
      if (!Number.isFinite(row[key])) continue;
      const val = key === "z" ? -row[key] : row[key];
      hasSamples = true;
      maxVal = Math.max(maxVal, Math.ceil(val));
      minVal = Math.min(minVal, Math.floor(val));
    }
  }

  if (index === 0) {
    maxVal = Math.max(maxVal, -minVal);
    minVal = -maxVal;
  }

  ctx.strokeStyle = lineColor;
  ctx.fillStyle = mutColor;
  ctx.lineWidth = 0.7;

  for (let col = 0; col <= 24; col++) {
    const gx = GRAPH_LEFT_PAD_PX + (col * (width - GRAPH_TOTAL_HPAD_PX)) / 24;
    ctx.beginPath();
    ctx.moveTo(gx, topY);
    ctx.lineTo(gx, topY + innerHeight);
    ctx.stroke();
    if (index === 2 && col % (width > 660 ? 3 : 6) === 0) {
      ctx.fillText(clock((duration * col) / 24), gx - 16, height - 10);
    }
  }

  for (let rowIdx = 0; rowIdx <= 4; rowIdx++) {
    const gy = topY + (innerHeight * rowIdx) / 4;
    ctx.beginPath();
    ctx.moveTo(GRAPH_LEFT_PAD_PX, gy);
    ctx.lineTo(width - GRAPH_RIGHT_PAD_PX, gy);
    ctx.stroke();
    if (rowIdx % 2 === 0) {
      ctx.fillText((maxVal - ((maxVal - minVal) * rowIdx) / 4).toFixed(1), 5, gy + 4);
    }
  }

  if (!hasSamples) {
    ctx.fillStyle = mutColor;
    ctx.fillText("No samples", width / 2 - 30, topY + innerHeight / 2);
  }

  fields.forEach((key, seriesIdx) => {
    ctx.strokeStyle = ctx.fillStyle = seriesIdx ? "#ff982a" : "#14caca";
    const value = current?.[key];
    const valueText =
      Number.isFinite(value) && Math.abs(current.time - pos) < 1
        ? (key === "z" ? -value : value).toFixed(1)
        : "—";

    ctx.fillText(
      `${GRAPH_METRIC_LABELS[key]}  ${valueText}`,
      48 + seriesIdx * Math.min(185, (width - 55) / 2),
      topY - 7,
    );

    ctx.beginPath();
    let prevTime = -2;
    for (const row of rows) {
      if (!Number.isFinite(row[key])) {
        prevTime = -2;
        continue;
      }
      const val = key === "z" ? -row[key] : row[key];
      const py = topY + (innerHeight * (maxVal - val)) / (maxVal - minVal);
      ctx[row.time - prevTime > 1 ? "moveTo" : "lineTo"](xForTime(row.time), py);
      prevTime = row.time;
    }
    ctx.lineWidth = 1.5;
    ctx.stroke();
  });
}

/** Draw trim region shading, event dashed lines, and active playhead caret over replay graphs. */
function drawReplayOverlays(ctx, width, height, run, pos, lo, hi, duration) {
  if (!run) return;

  const xForTime = (time) => GRAPH_LEFT_PAD_PX + (time / (duration || 1)) * (width - GRAPH_TOTAL_HPAD_PX);
  ctx.fillStyle = "#0006";
  ctx.fillRect(GRAPH_LEFT_PAD_PX, 0, xForTime(lo) - GRAPH_LEFT_PAD_PX, height - 22);
  ctx.fillRect(xForTime(hi), 0, width - GRAPH_RIGHT_PAD_PX - xForTime(hi), height - 22);

  ctx.setLineDash([3, 5]);
  for (const ev of run.events) {
    ctx.strokeStyle = ev.kind === "Bookmark" ? "#ff982a" : "#9ea6ae75";
    ctx.beginPath();
    ctx.moveTo(xForTime(ev.time), 22);
    ctx.lineTo(xForTime(ev.time), height - 30);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  const cursorX = xForTime(pos);
  ctx.fillStyle = "#ff941a";
  ctx.fillRect(cursorX, 16, 2, height - 44);
  ctx.beginPath();
  ctx.moveTo(cursorX - 6, 12);
  ctx.lineTo(cursorX + 6, 12);
  ctx.lineTo(cursorX, 21);
  ctx.fill();
}

/** Record live video+telemetry runs to IndexedDB and power the postflight Logs replay workspace. */
export function recorder({ map, save, clock, obstacles, getPage }) {
  const root = $("article");
  root.id = "review";
  root.innerHTML = buildReplayMarkup();

  const recordButton = createEl("button", "● Record");
  recordButton.id = "record";
  recordButton.title = "Record camera and telemetry in this browser";
  $("#pause").after(recordButton);

  const sessionEvents = [];
  const failed = new Map();
  let active = null;
  let run = null;
  let rows = [];
  let pos = 0;
  let playing = false;
  let lastTickSec = 0;
  let zoomLevel = 1;
  let clipStart = 0;
  let clipEnd = 0;
  let frameRef = null;
  let highlightedIndex = null;
  let eventFilter = 0;
  let token = 0;
  let pendingWrite = Promise.resolve();
  let recentId = null;
  let exporting = false;

  const duration = () => run?.meta.duration || 0;
  const nowSec = () => performance.now() / 1000;
  const formatPrecise = (time) => `${clock(time)}.${Math.floor((time * 10) % 10)}`;
  const showWarn = (message) => ($("#alert").textContent = message);

  /** Append one event to the session export log and any in-progress recording. */
  function event(text, kind = "Flight") {
    sessionEvents.push([new Date().toISOString(), getPage(), text]);
    if (sessionEvents.length > MAX_SESSION_EVENTS) sessionEvents.shift();
    if (active) active.events.push({ time: nowSec() - active.start, text, kind });
  }

  /** Record a planned 3D trajectory (e.g. simulator forecast) onto the active recording for replay comparison. */
  function plan(points) {
    if (!active || !Array.isArray(points) || !points.length) return;
    if (active.planned.length) active.planned.push({ x: NaN, z: NaN, alt: 0 });
    for (const p of points) {
      if (!Number.isFinite(p?.x) || !Number.isFinite(p?.z)) continue;
      active.planned.push({
        x: Number(p.x.toFixed(2)),
        z: Number(p.z.toFixed(2)),
        alt: Number((p.alt || 0).toFixed(2)),
      });
    }
  }

  /** Enqueue sequential IndexedDB persistence for a recording run. */
  function persist(entry) {
    pendingWrite = pendingWrite.then(async () => {
      try {
        await recordings.save(entry);
        failed.delete(entry.meta.id);
      } catch {
        failed.set(entry.meta.id, entry);
        showWarn("Storage unavailable · This run is in memory only");
      }
    });
    return pendingWrite;
  }

  /** Finalize the active local recording, reset button chrome, and persist asynchronously. */
  function finish() {
    if (!active) return;

    event("Log end");
    const completed = active;
    active = null;
    completed.meta.duration = completed.events.at(-1).time;
    recentId = completed.meta.id;
    recordButton.textContent = "● Record";
    recordButton.classList.remove("hot");
    $("#event").textContent = "Recording finished · Open Logs to replay";
    persist(completed);
  }

  /** Record discrete state changes (mode, arming, GPS fix) as replay timeline events. */
  function logDiscreteChanges(row, previousRow) {
    for (const [key, label] of Object.entries(EVENT_LABELS)) {
      const value = row[key];
      if (value == null || value === "—" || value === previousRow?.[key]) continue;
      event(`${label} · ${value}`);
    }
  }

  /** Append one telemetry sample and optional camera frame to the active recording. */
  function sample(row, source) {
    if (!active) return;

    const elapsed = nowSec() - active.start;
    logDiscreteChanges(row, active.samples.at(-1));
    active.samples.push({ ...row, time: elapsed });
    captureFrame(active, source, elapsed, event);
    recordButton.textContent = `■ ${clock(elapsed)}`;

    if (elapsed >= MAX_RECORDING_SECONDS || active.bytes > MAX_ENCODED_CHARACTERS) {
      event("Recording size limit");
      finish();
    }
  }

  /** Pause timeline playback. */
  function stopPlayback() {
    playing = false;
    $("#play").textContent = "▶";
  }

  /** Stop recording/playback cleanly when leaving the Logs workspace. */
  function leave() {
    finish();
    stopPlayback();
    token++;
    run = null;
    frameRef = null;
    $("#still").removeAttribute("src");
  }

  /** Render the grouped date list of saved recordings matching the search filter. */
  function renderFileList() {
    const box = $("#files");
    box.replaceChildren();
    let currentDay = "";
    const query = $("#findRun").value.toLowerCase();

    for (const meta of rows.filter((item) => item.name.toLowerCase().includes(query))) {
      const date = new Date(meta.created);
      const dayLabel = date.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
      if (currentDay !== dayLabel) {
        currentDay = dayLabel;
        box.append(createEl("div", dayLabel, "day"));
      }

      const item = createEl(
        "button",
        meta.name,
        `file${run?.meta.id === meta.id ? " selected" : ""}`,
      );
      item.prepend(createEl("span", clock(meta.duration)));
      const tag = `${meta.sim ? "SIM" : "PI"}  ·  ${date.toLocaleTimeString()}${failed.has(meta.id) ? " · Unsaved" : ""}`;
      item.append(createEl("small", tag));
      item.onclick = () => selectRecording(meta);
      box.append(item);
    }

    if (!box.children.length) {
      const helpMsg = rows.length
        ? "No matching recordings."
        : "Choose ● Record in Simulation or Flight test. Stop recording or open Logs to save it here.";
      const help = createEl("div", helpMsg, "help");
      if (!rows.length) {
        const simLink = createEl("a", "Open Simulation →");
        simLink.href = "#simulation";
        help.append(document.createElement("p"), simLink);
      }
      box.append(help);
    }
  }

  /** Rebuild the clickable postflight timeline filtered by All / Bookmarks / Flight events. */
  function renderTimeline() {
    const box = $("#timeline");
    box.replaceChildren();
    highlightedIndex = null;

    run?.events.forEach((ev, idx) => {
      if ((eventFilter === 1 && ev.kind !== "Bookmark") || (eventFilter === 2 && ev.kind === "Bookmark")) {
        return;
      }
      const rowBtn = createEl("button", ev.text);
      rowBtn.prepend(createEl("span", formatPrecise(ev.time)));
      rowBtn.dataset.idx = idx;
      rowBtn.onclick = () => seek(ev.time);
      box.append(rowBtn);
    });

    if (!box.children.length) {
      box.append(createEl("div", run ? "No matching events" : "Events will appear here.", "help"));
    }
  }

  /** Render replay graphs across Attitude, Altitude/Speed, and Position/GPS quality panels. */
  function renderGraphs() {
    const graphEl = $("#graphs");
    const canvas = graphEl.firstChild;
    const width = graphEl.clientWidth;
    const height = graphEl.clientHeight;
    if (!width || !height) return;

    canvas.width = width * 2;
    canvas.height = height * 2;
    const ctx = canvas.getContext("2d");
    ctx.scale(2, 2);
    ctx.font = "11px monospace";

    const sampleRows = run?.samples || [];
    const current = sampleRows[Math.max(0, indexAtOrBefore(sampleRows, pos))];
    const sets = [
      ["roll", "pitch"],
      ["alt", "speed"],
      run?.meta.sim ? ["x", "z"] : ["satellites", "hdop"],
    ];

    for (const [idx, fields] of sets.entries()) {
      drawReplaySubplot(ctx, width, height, idx, fields, sampleRows, current, pos, duration(), clock);
    }
    drawReplayOverlays(ctx, width, height, run, pos, clipStart, clipEnd, duration());
  }

  /** Sync replay camera image, map position, active event highlight, transport UI, and charts. */
  function draw() {
    if (root.hidden) return;

    $("time").textContent = `${clock(pos)} / ${clock(duration())}`;
    $("#stamp").textContent = `${formatPrecise(pos)} / ${formatPrecise(duration())}`;
    $("#seek").value = pos;
    $("#bounds").textContent =
      clipStart || clipEnd !== duration()
        ? `${formatPrecise(clipStart)} – ${formatPrecise(clipEnd)}`
        : "";

    const sampleIdx = run ? indexAtOrBefore(run.samples, pos) : -1;
    let point = run?.samples[Math.max(0, sampleIdx)] || {};
    if (Math.abs(point.time - pos) > 1) point = {};

    let frame = run?.frames[indexAtOrBefore(run.frames, pos)];
    if (!frame && pos < 0.3 && run?.frames[0]?.time < 0.3) frame = run.frames[0];
    if (frame && pos - frame.time > FRAME_GAP_SECONDS) frame = null;

    if (frame && frame !== frameRef) $("#still").src = frame.src;
    frameRef = frame;
    $("#still").hidden = !frame;
    $("#empty").hidden = Boolean(frame);
    $("#empty").textContent = !run
      ? "No recordings yet"
      : run.frames.length
        ? "Camera gap"
        : "No camera frames recorded";

    $("#distance").textContent = `${(10 / zoomLevel).toFixed(1)} m`;
    $("#gps").textContent = run?.meta.sim
      ? "Virtual · North up"
      : point.latitude != null
        ? `${point.latitude.toFixed(5)}  ${point.longitude.toFixed(5)}`
        : "No position";

    map({
      point,
      track: run?.samples.slice(0, sampleIdx + 1) || [],
      planned: run?.planned || [],
      level: zoomLevel,
      virtual: run?.meta.sim,
      blocks: run?.blocks || [],
    });

    const eventIdx = run ? indexAtOrBefore(run.events, pos) : -1;
    if (eventIdx !== highlightedIndex) {
      highlightedIndex = eventIdx;
      $("#timeline .selected")?.classList.remove("selected");
      const row = $(`#timeline [data-idx="${eventIdx}"]`);
      row?.classList.add("selected");
      if (row && playing) row.scrollIntoView({ block: "nearest" });
    }

    renderGraphs();
    $("#clip").disabled =
      exporting ||
      !run?.frames.some((item) => item.time >= clipStart && item.time <= clipEnd) ||
      !window.MediaRecorder;
  }

  /** Jump replay time to `targetSec` and pause active playback. */
  function seek(targetSec) {
    stopPlayback();
    pos = Math.max(0, Math.min(duration(), targetSec));
    draw();
  }

  /** Load a recording's samples and frames from memory or IndexedDB and reset transport bounds. */
  async function selectRecording(meta) {
    stopPlayback();
    const id = ++token;
    let selected;

    try {
      if (meta) selected = failed.get(meta.id) ?? (await recordings.get(meta.id));
    } catch {
      if (id === token) showWarn("Cannot open this recording. Check browser storage.");
      return;
    }

    if (id !== token) return;
    if (meta && !selected) {
      showWarn("Recording no longer available. Reopen Logs to refresh.");
      return;
    }

    run = selected;
    recentId = meta?.id;
    zoomLevel = 1;
    clipStart = 0;
    clipEnd = duration();
    pos = 0;
    frameRef = null;

    for (const control of root.querySelectorAll("button:not([data-expand]):not(#example):not(#session),select,#seek")) {
      control.disabled = !run;
    }

    $("#example").textContent = rows.some((item) => item.id === "example-hangar")
      ? "▷ Example"
      : "▷ Load example";
    const peakAlt = run?.samples?.length ? Math.max(...run.samples.map((s) => s.alt || 0)) : 0;
    const peakTilt = run?.samples?.length
      ? Math.max(...run.samples.map((s) => Math.max(Math.abs(s.roll || 0), Math.abs(s.pitch || 0))))
      : 0;
    const meanDev = meanTrackDeviation(run?.samples, run?.planned);
    const devText = Number.isFinite(meanDev) ? ` · mean dev ${meanDev.toFixed(1)} m` : "";
    const metricsSummary = meta && run?.samples?.length
      ? ` · peak ${peakAlt.toFixed(1)} m · max tilt ${Math.round(peakTilt)}°${devText}`
      : "";
    $("#title").textContent = (meta?.name || "No recording") + metricsSummary;
    $("#source").textContent = meta ? (meta.sim ? "SIMULATION" : "PI CAMERA") : "REPLAY";
    $("#resolution").textContent = meta?.size || "Recorded";
    $("#seek").max = clipEnd || 1;
    renderFileList();
    renderTimeline();
    draw();
  }

  /** Open the Logs view, flush pending saves, list runs, and select the most recent recording. */
  async function open() {
    const id = ++token;
    showWarn("");
    $("#state").textContent = "REPLAY";
    $("#findRun").value = "";
    await pendingWrite;

    try {
      rows = await recordings.list();
    } catch {
      rows = [];
      showWarn("Browser storage unavailable");
    }
    if (id !== token) return;

    rows = rows
      .filter((item) => !failed.has(item.id))
      .concat([...failed.values()].map((item) => item.meta))
      .sort((a, b) => b.created - a.created);

    if (failed.size) showWarn("Storage unavailable · Unsaved runs in memory");
    await selectRecording(rows.find((item) => item.id === recentId) || rows[0]);
  }

  /** Encode selected [clipStart, clipEnd] frames into a WebM video clip via MediaRecorder. */
  async function exportWebmClip() {
    if (exporting) return;

    stopPlayback();
    exporting = true;
    draw();
    const frames = run.frames;
    const start = clipStart;
    const end = clipEnd;
    const id = run.meta.id;
    let stream;

    try {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      const image = new Image();
      const chunks = [];
      image.src = frames[0].src;
      await image.decode();

      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      stream = canvas.captureStream(CLIP_EXPORT_FPS);

      const recorderMedia = new MediaRecorder(stream, { mimeType: "video/webm" });
      const done = new Promise((resolve, reject) => {
        recorderMedia.ondataavailable = (ev) => chunks.push(ev.data);
        recorderMedia.onstop = resolve;
        recorderMedia.onerror = reject;
      });
      recorderMedia.start();

      const started = nowSec();
      let previousFrame = null;
      do {
        const currentTime = start + nowSec() - started;
        const frame = frames[indexAtOrBefore(frames, currentTime)];
        if (!frame || currentTime - frame.time > FRAME_GAP_SECONDS) {
          ctx.fillStyle = "#101518";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = "white";
          ctx.fillText("Camera gap", 14, 28);
        } else if (frame !== previousFrame) {
          image.src = frame.src;
          await image.decode();
          ctx.drawImage(image, 0, 0);
        }
        previousFrame = frame;
        $("#clip").textContent = `${Math.min(100, Math.round(((currentTime - start) * 100) / (end - start)))}%`;
        await new Promise((resolve) => setTimeout(resolve, CLIP_POLL_MS));
      } while (nowSec() - started < end - start);

      recorderMedia.stop();
      await done;

      const url = URL.createObjectURL(new Blob(chunks, { type: "video/webm" }));
      const link = createEl("a", "");
      link.href = url;
      link.download = `F450-${id}.webm`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), REVOKE_CLIP_DELAY_MS);
    } catch {
      showWarn("Clip export unavailable in this browser. Try Chrome.");
    } finally {
      stream?.getTracks().forEach((track) => track.stop());
      exporting = false;
      $("#clip").textContent = "↓ Export clip";
      draw();
    }
  }

  /** Advance timeline playback during requestAnimationFrame ticks. */
  function stepPlayback() {
    if (!playing) return;
    const t = nowSec();
    if (t - lastTickSec > PLAYBACK_STEP_DT_SECONDS) {
      pos = Math.min(duration(), pos + (t - lastTickSec) * parseFloat($("#rateReplay").value));
      lastTickSec = t;
      draw();
      if (pos >= duration()) stopPlayback();
    }
    if (playing) requestAnimationFrame(stepPlayback);
  }

  recordButton.onclick = () => {
    if (active) return finish();

    const isSim = getPage() === "simulation";
    active = {
      meta: {
        id: crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-"),
        name: `${isSim ? "Simulator" : "Flight test"} · ${new Date().toLocaleTimeString()}`,
        created: Date.now(),
        sim: isSim,
        duration: 0,
      },
      start: nowSec(),
      events: [],
      samples: [],
      frames: [],
      planned: [],
      blocks: isSim ? structuredClone(obstacles) : [],
    };
    recordButton.classList.add("hot");
    recordButton.textContent = "■ Stop REC";
    $("#event").textContent = "Recording locally · Stop REC to save before closing";
    event("Log start");
  };

  addEventListener("beforeunload", (ev) => {
    if (active) {
      ev.preventDefault();
      ev.returnValue = true;
    }
  });

  $("#session").onclick = () => save("session.json", JSON.stringify(sessionEvents, null, 2));
  $("#findRun").oninput = renderFileList;
  $("#example").onclick = async () => {
    const id = token;
    const existing = rows.find((item) => item.id === "example-hangar");
    $("#findRun").value = "";
    if (existing) return selectRecording(existing);

    try {
      const sampleRun = await (await fetch(new URL("example.json", import.meta.url))).json();
      if (id !== token) return;
      recentId = sampleRun.meta.id;
      await persist(sampleRun);
      if (id === token) open();
    } catch {
      showWarn("Unable to load the example");
    }
  };

  $("#filter").onclick = () => {
    eventFilter = (eventFilter + 1) % 3;
    $("#filter").textContent = FILTER_LABELS[eventFilter];
    renderTimeline();
    draw();
  };

  $("#mark").onclick = () => {
    const label = prompt("Bookmark label", "Bookmark");
    if (!label?.trim()) return;
    run.events.push({ time: pos, text: `⚑ ${label.slice(0, 100)}`, kind: "Bookmark" });
    run.events.sort((a, b) => a.time - b.time);
    renderTimeline();
    draw();
    persist(run);
  };

  $("#rename").onclick = () => {
    const name = prompt("Recording name", run.meta.name);
    if (!name?.trim()) return;
    run.meta.name = name.trim().slice(0, 70);
    Object.assign(rows.find((item) => item.id === run.meta.id), run.meta);
    $("#title").textContent = run.meta.name;
    renderFileList();
    persist(run);
  };

  $("#remove").onclick = async () => {
    if (!confirm("Delete this recording from this browser?")) return;
    const id = run.meta.id;
    await pendingWrite;
    try {
      await recordings.remove(id);
    } catch {
      if (!failed.has(id)) return showWarn("Delete failed");
    }
    failed.delete(id);
    recentId = null;
    open();
  };

  addEventListener("keydown", (ev) => {
    if (root.hidden || ev.target.matches("input,select,button") || !run) return;
    if (ev.code === "Space") {
      ev.preventDefault();
      $("#play").click();
    }
    if (ev.key === "ArrowLeft") $("#back").click();
    if (ev.key === "ArrowRight") $("#next").click();
  });

  $("#first").onclick = () => seek(0);
  $("#end").onclick = () => seek(duration());
  $("#back").onclick = () => seek(run.samples[indexAtOrBefore(run.samples, pos - 0.0001)]?.time ?? 0);
  $("#next").onclick = () => seek(run.samples[indexAtOrBefore(run.samples, pos) + 1]?.time ?? duration());
  $("#seek").oninput = (ev) => seek(+ev.target.value);
  $("#near").onclick = () => {
    zoomLevel = Math.min(8, zoomLevel * 1.5);
    draw();
  };
  $("#far").onclick = () => {
    zoomLevel = Math.max(0.015625, zoomLevel / 1.5);
    draw();
  };
  $("#inPoint").onclick = () => {
    if (pos < clipEnd) clipStart = pos;
    else {
      clipStart = 0;
      clipEnd = duration();
    }
    draw();
  };
  $("#outPoint").onclick = () => {
    if (pos > clipStart) clipEnd = pos;
    else {
      clipStart = 0;
      clipEnd = duration();
    }
    draw();
  };
  $("#play").onclick = () => {
    if (playing) return stopPlayback();
    if (pos >= duration()) pos = 0;
    playing = true;
    lastTickSec = nowSec();
    $("#play").textContent = "Ⅱ";
    requestAnimationFrame(stepPlayback);
  };

  for (const btn of root.querySelectorAll("[data-expand]")) {
    btn.onclick = () =>
      document.fullscreenElement ? document.exitFullscreen() : btn.closest("section").requestFullscreen();
  }

  new ResizeObserver(() => {
    if (!root.hidden) draw();
  }).observe($("#graphs"));
  new ResizeObserver(() => {
    if (!root.hidden) draw();
  }).observe($("#track"));

  $("#csv").onclick = () => save(`${run.meta.id}.csv`, replayCsv(run.samples));
  $("#json").onclick = () =>
    save("events.json", JSON.stringify({ recording: run.meta, events: run.events }, null, 2));
  $("#clip").onclick = exportWebmClip;

  return { event, sample, plan, finish, leave, open };
}

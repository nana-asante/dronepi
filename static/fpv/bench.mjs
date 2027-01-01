import {sessionMemory,memoryControl} from "./session-memory.mjs";
import {skillLibrary} from "./skill-memory.mjs";
import {spatialWatch, createLiveMap, resolveVisualTarget} from "./live-tracks.mjs";
import {liveScene} from "./live-scene.mjs";
import {GOAL_TIMEOUT_MS} from "./goal-dialogue.mjs";
import {
  createShadowSession,
  draft,
  freshAnchor,
  localPreviewPath,
  overlay,
  report,
} from "./flight-preview.mjs";
import { observe, observation } from "./vision.mjs";
import { dialogue } from "./dialogue.js";

const MAX_HEARTBEAT_AGE_SECONDS = 3;
const BENCH_REQUEST_TIMEOUT_MS = 4500;
const MOTOR_COOLDOWN_MS = 10000;
const STATUS_STALE_MS = 4000;
const CAPTURE_TIMEOUT_MS = 10000;
const REVOKE_URL_DELAY_MS = 30000;
const PREVIEW_TIMEOUT_MS = GOAL_TIMEOUT_MS;
const VISION_TIMEOUT_MS = 45000;
const RENDER_TICK_MS = 500;

export const FLIGHT_MODES = [
  [0, "Stabilize"],
  [2, "AltHold"],
  [5, "Loiter"],
  [6, "RTL"],
  [9, "Land"],
];

export const QUAD_X = [
  { id: 1, seq: 4, out: 3, dir: "CW", arrow: "↻", pos: "Front-Left" },
  { id: 2, seq: 1, out: 1, dir: "CCW", arrow: "↺", pos: "Front-Right" },
  { id: 4, seq: 3, out: 2, dir: "CCW", arrow: "↺", pos: "Rear-Left" },
  { id: 3, seq: 2, out: 4, dir: "CW", arrow: "↻", pos: "Rear-Right" },
];

/** Evaluate whether live controller telemetry indicates a fresh disarmed heartbeat. */
export function connection(status, elapsed = 0) {
  const age = status.heartbeat_age;
  const fresh =
    status.flight_controller === true &&
    Number.isFinite(age) &&
    age >= 0 &&
    age + elapsed <= MAX_HEARTBEAT_AGE_SECONDS;

  if (!fresh) {
    return {
      label: status.pi_online === false ? "Pi offline" : "Awaiting heartbeat",
      ready: false,
    };
  }

  if (status.armed !== false) {
    return {
      label: status.armed === true ? "ARMED" : "Arm state unknown",
      ready: false,
    };
  }

  return { label: "Disarmed", ready: true };
}

/** Classify a Flight test input phrase into read-only query, watch, capture, or preview intent. */
export function benchIntent(text) {
  const command = text
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "")
    .replace(/^please /, "");

  if (/^(?:stop|stop now|cancel|clear preview|stop watching|abort|halt)$/.test(command)) {
    return "stop";
  }
  if (/^(?:watch|monitor|keep watching) (?:the )?(?:camera|scene|surroundings)$/.test(command)) {
    return "watch";
  }
  if (/^(how high are (we|you)|how fast are we going|how far (are we|are you) from (home|launch)|where are we|what.s (our|your|the) (altitude|speed|heading|battery|status))$/.test(command)) {
    return "status";
  }
  if (/^(am i drifting|are (we|you) drifting|position hold|drift|loiter status|how far have we drifted)$/.test(command)) {
    return "status";
  }
  if (observation.test(command)) return "vision";
  if (/^(status|report|flight status|are you armed|are you connected|check link)$/.test(command)) {
    return "status";
  }
  if (/^(read controller|read parameters|read settings|check failsafes)$/.test(command)) {
    return "read";
  }
  if (/^(take a photo|take a picture|capture|snapshot|save frame)$/.test(command)) {
    return "photo";
  }
  if (/^(stop listening|goodbye)$/.test(command)) return "quiet";
  if (/^(help|what can you do)$/.test(command)) return "help";
  if (/\b(arm|disarm|motor|motors|run plan|execute|override|read controller|take a photo)\b/.test(command)) {
    return "locked";
  }

  return "preview";
}

/** Build the HTML template for the Flight test footer bar and prop-off motor test drawer. */
function buildBenchMarkup() {
  const modeOptions = FLIGHT_MODES.map(
    ([id, name]) => `<option value="${id}">${name}</option>`,
  ).join("");

  const motorButtons = QUAD_X.map(
    (motor) => `<button type="button" class="motorBtn" data-motor="${motor.id}" data-seq="${motor.seq}" data-dir="${motor.dir}" disabled>
  <span class="motorTop"><i class="num">${motor.seq}</i><b>${motor.dir} ${motor.arrow}</b></span>
  <span class="motorPos">${motor.pos}</span>
  <small>Seq ${motor.seq} · OUT${motor.out}</small>
 </button>`,
  ).join("");

  return `<div class="linkState"><b>Flight test</b><small id="linkLabel"></small></div>
 <button id="motorLock" aria-expanded="false">Motor test ▴</button>
 <select id="modeSelect" aria-label="Flight mode" title="Change controller flight mode while disarmed" disabled>
  <option value="" disabled selected>Mode —</option>
  ${modeOptions}
  <option id="otherModeOption" value="" disabled hidden></option>
 </select>
 <select id="benchAgent" aria-label="Preview mode" title="Same planner as Simulation. Flight Test rehearses locally.">
  <option value="goal" selected>Goal agent</option>
  <option value="strict">Strict steps</option>
 </select>
 <input aria-label="Bench command" placeholder="Preview a goal or route · Ask status · Watch camera" maxlength="1200">
 <button id="benchVoice" aria-pressed="false">Hands-free</button><button id="benchSend">Send</button>
 <button id="photo">Save frame</button>
 <button id="watch">Watch camera</button>
 <div id="flightDraft" hidden><div class="draftActions"><button id="rehearseDraft" type="button" hidden>▶ Shadow loop</button><button id="clearDraft" type="button">Clear</button></div><b>LOCAL PREVIEW · NOT SENT</b><p></p><small></small></div>
 <div id="benchInfo" hidden><b>Bench only · 5% for 1 second</b>
 <p>Remove every propeller. Secure the frame and keep clear. The controller temporarily arms motor outputs and may suspend failsafes. Have a power disconnect ready.</p>
 <label>ArduPilot test sequence
  <select id="sequence">
    <option value="">Choose a sequence</option>
    ${[...QUAD_X].sort((a,b) => a.seq-b.seq).map(m =>
      `<option value="${m.seq}">${m.seq} · ${m.pos} · OUT${m.out}</option>`).join("")}
  </select>
 </label>
 <button type="button" id="pulse" disabled>Test selected sequence</button>
 <div class="motorX">
 <svg aria-hidden="true" class="frameX" viewBox="0 0 240 160">
  <line x1="56" y1="38" x2="184" y2="122"/>
  <line x1="184" y1="38" x2="56" y2="122"/>
  <path class="body" d="M120 56 131 66v28h-22V66Z"/>
  <path class="front" d="M120 44 125 53h-10Z"/>
  <text x="120" y="110" text-anchor="middle">FRONT ↑</text>
 </svg>
 ${motorButtons}
 </div>
 <p id="availability"></p><p id="outcome" role="status"></p></div>`;
}

/** Check whether the cockpit has an authenticated/paired bench channel to the Pi. */
function isBenchReady(status) {
  return Boolean((status.bridge || status.direct_pi) && status.bench_ready);
}

/** Create and wire the Flight test toolbar for disarmed mode changes, motor checks, camera watch, and route preview. */
export function benchBar(readButton, note, currentPoint) {
  const bar = document.createElement("footer");
  bar.id = "bench";
  bar.hidden = true;
  bar.innerHTML = buildBenchMarkup();
  document.body.append(bar);

  const find = (selector) => bar.querySelector(selector);
  const input = find("input");
  const lock = find("#motorLock");
  const sequence = find("#sequence");
  const pulse = find("#pulse");
  const modeSelect = find("#modeSelect");
  const agentSelect = find("#benchAgent");
  const otherModeOption = find("#otherModeOption");
  const info = find("#benchInfo");
  const photo = find("#photo");
  const mic = find("#benchVoice");
  const card = find("#flightDraft");
  const rehearseBtn = find("#rehearseDraft");
  const watch = find("#watch");
  const motorButtons = [...bar.querySelectorAll(".motorBtn")];
  bar.insertBefore(readButton, photo);

  let status = {};
  let updated = 0;
  let busy = false;
  let capturing = false;
  let session = 0;
  let context = {};
  const journal=sessionMemory("flight");
  const learnedSkills = skillLibrary();
  learnedSkills.sync();
  const liveMap = createLiveMap();
  mic.before(memoryControl(journal,()=>{context={};},()=>{learnedSkills.clear();liveMap.clear();},learnedSkills));
  let controller = null;
  let route = null;
  let shadowSession = null;
  let shadowSnapshot = null;
  let lastDraft = null;
  let watching = false;
  const camera=document.querySelector("#cam img");
  const spatial=spatialWatch(camera);
  setInterval(()=>{
    const active = !bar.hidden && !document.hidden && watching;
    spatial.tick(active);
    if (active) {
      const pt = currentPoint();
      if (Number.isFinite(pt?.x) && Number.isFinite(pt?.z)) {
        liveMap.update(
          spatial.objects(),
          { x: pt.x, z: pt.z, yaw: pt.yaw ?? 0, alt: Number.isFinite(pt.alt) ? pt.alt : 0 },
          Date.now(),
          status?.telemetry?.rangefinder_m ?? null,
        );
        if (shadowSession?.snapshot().running && lastDraft?.trackLabel) {
          const updatedTarget = resolveVisualTarget(liveMap.entries(), lastDraft.trackLabel);
          if (updatedTarget?.block) {
            shadowSession.updateTrackTarget(updatedTarget.block[0], updatedTarget.block[1]);
          }
        }
      }
    }
  },150);
  const caption=document.createElement("div");
  caption.id="scene-caption";
  caption.hidden=true;
  camera.parentElement.append(caption);
  const vision=liveScene({camera,read:source=>observe(source,AbortSignal.timeout(VISION_TIMEOUT_MS))});
  function captureLiveFrame() {
    if (!camera || camera.hidden || !camera.complete || !camera.naturalWidth || !camera.naturalHeight) return "";
    try {
      const c = document.createElement("canvas");
      c.width = Math.min(320, camera.naturalWidth);
      c.height = Math.round((camera.naturalHeight * c.width) / camera.naturalWidth);
      c.getContext("2d").drawImage(camera, 0, 0, c.width, c.height);
      const url = c.toDataURL("image/jpeg", 0.72);
      return url.startsWith("data:image/jpeg;base64,") ? url.slice("data:image/jpeg;base64,".length) : "";
    } catch {
      return "";
    }
  }
  function startWatching(){
    watching=true;
    watch.textContent="End watch";
  }
  let nextTestAt = 0;
  let motorSending = false;
  let pendingSequence = null;
  let checkHeartbeatUntil = 0;
  let modeSending = false;

  const linkState = () => connection(status, (performance.now() - updated) / 1000);

  /** Halt any active local shadow rehearsal without sending anything to the aircraft. */
  function stopShadow() {
    if (shadowSession) shadowSession.stop();
    shadowSession = null;
    shadowSnapshot = null;
    rehearseBtn.textContent = "▶ Shadow loop";
    rehearseBtn.setAttribute("aria-pressed", "false");
  }

  /** Cancel any in-flight route interpretation request and hide the preview card. */
  function clearDraft() {
    stopShadow();
    controller?.abort();
    controller = null;
    context = {};
    lastDraft = null;
    route = null;
    rehearseBtn.hidden = true;
    card.hidden = true;
    card.querySelector("b").textContent = "LOCAL PREVIEW · NOT SENT";
  }

  /** Stop periodic camera frame descriptions and reset the watch button label. */
  function stopWatching() {
    watching = false;
    vision.clear();
    caption.hidden=true;
    watch.textContent="Watch camera";
  }

  /** Return an explanation blocking flight mode changes, or empty string when safe to switch. */
  function modeBlockReason() {
    if (modeSending) return "Switching flight mode…";
    const current = linkState();
    if (!current.ready) return current.label;
    if (!isBenchReady(status)) return "Open the updated cockpit on FarmDrone Wi-Fi.";
    if (busy || motorSending) return "Wait for controller action.";
    return "";
  }

  /** Synchronize the Flight mode dropdown selection and availability against latest status. */
  function syncModeSelect() {
    modeSelect.disabled = Boolean(modeBlockReason());
    if (modeSending) return;

    if (status.mode == null || (!linkState().ready && status.flight_controller !== true)) {
      otherModeOption.hidden = true;
      modeSelect.value = "";
      return;
    }

    const known = FLIGHT_MODES.some(([id]) => id === status.mode);
    if (known) {
      otherModeOption.hidden = true;
    } else {
      otherModeOption.value = String(status.mode);
      otherModeOption.textContent = "Mode " + status.mode;
      otherModeOption.hidden = false;
    }
    modeSelect.value = String(status.mode);
  }

  /** Send a disarmed flight-mode change POST request to the Pi and update status optimistically. */
  async function submitModeChange() {
    const mode = Number(modeSelect.value);
    const label = FLIGHT_MODES.find(([id]) => id === mode)?.[1];
    if (bar.hidden || modeBlockReason() || !label) {
      syncModeSelect();
      return;
    }

    modeSending = true;
    modeSelect.disabled = true;
    note("Switching flight mode to " + label + "…");

    try {
      const response = await fetch("/api/mode", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Farm-Action": "set-mode",
        },
        body: JSON.stringify({ mode }),
        signal: AbortSignal.timeout(BENCH_REQUEST_TIMEOUT_MS),
        redirect: "error",
      });
      const result = await response.json();
      if (!response.ok || result.error) throw Error(result.error || "Mode switch failed.");
      status = { ...status, mode: result.mode };
      note(result.message);
    } catch (error) {
      note(error.message || "Could not switch flight mode.");
    } finally {
      modeSending = false;
      syncModeSelect();
      modeSelect.blur();
    }
  }

  /** Return an explanation blocking bench motor tests, or empty string when ready. */
  function motorBlockReason() {
    if (motorSending) return "Waiting for controller acknowledgement…";
    const current = linkState();
    if (!current.ready) return current.label;
    if (!isBenchReady(status)) return "Open the updated cockpit on FarmDrone Wi-Fi.";
    if (busy || modeSending) return "Wait for controller readback.";

    const cooldownSeconds = Math.ceil((nextTestAt - performance.now()) / 1000);
    return cooldownSeconds > 0 ? `Cooldown · ${cooldownSeconds} s` : "";
  }

  /** Confirm props-off safety, spin one motor at 5% for 1s via ArduPilot sequence ID, and show result. */
  async function runMotorTest(motor) {
    if (bar.hidden || info.hidden || motorBlockReason()) return;

    const promptText =
      `All propellers removed, frame secured and area clear? Test sequence ${motor.seq} ` +
      `(${motor.pos} · ${motor.dir}, APM OUT${motor.out}) at 5% for one second now?`;
    if (!confirm(promptText) || info.hidden || bar.hidden) return;

    pendingSequence = null;
    motorSending = true;
    motorButtons.forEach((button) =>
      button.classList.toggle("active", Number(button.dataset.motor) === motor.id),
    );
    find("#outcome").textContent = "";
    render();

    try {
      const response = await fetch("/api/motor-test", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Bench-Confirm": "props-off",
        },
        body: JSON.stringify({ motor: motor.seq }),
        signal: AbortSignal.timeout(BENCH_REQUEST_TIMEOUT_MS),
        redirect: "error",
      });
      const result = await response.json();
      const accepted = response.ok && result.message && !result.error;
      if (accepted) pendingSequence = motor.seq;
      checkHeartbeatUntil = accepted ? performance.now() + 15000 : 0;
      const outcome = accepted
        ? "Controller acknowledged. Rotation unverified. If stationary, disconnect motor power and inspect."
        : result.error || "No acknowledgement. Verify stop.";
      find("#outcome").textContent = `Sequence ${motor.seq} (${motor.pos}) · ${outcome}`;
    } catch {
      find("#outcome").textContent =
        "Response lost. Disconnect motor power and verify stop.";
    } finally {
      motorSending = false;
      nextTestAt = performance.now() + MOTOR_COOLDOWN_MS;
      render();
    }
  }

  /** Refresh toolbar buttons, mode selector, readiness labels, and map preview validity. */
  function render() {
    if (performance.now() < checkHeartbeatUntil && status.flight_controller !== true) {
      checkHeartbeatUntil = 0;
      pendingSequence = null;
      find("#outcome").textContent =
        "Controller link lost after acknowledgement. Disconnect motor power and verify stop.";
    }
    const observed = status.motor_observation;
    if (pendingSequence && observed?.sequence === pendingSequence && Array.isArray(observed.peak)) {
      const values = list => list?.map(v => v ?? "—").join(" / ") || "unavailable";
      find("#outcome").textContent += observed.samples
        ? ` Reported OUT1–4 (µs) · before ${values(observed.baseline)} · peak ${values(observed.peak)} · ${observed.samples} samples.`
        : " No output samples during test.";
      const output = QUAD_X.find(m => m.seq === pendingSequence)?.out;
      const before = observed.baseline?.[output-1], peak = observed.peak[output-1];
      const measured = Number.isFinite(before) && Number.isFinite(peak)
        ? "OUT" + output + " · baseline " + before + " µs · peak " + peak + " µs"
        : "No baseline and peak pair available";
      if (!(performance.now() < checkHeartbeatUntil && status.flight_controller !== true))
        note("Sequence " + pendingSequence + " · " + measured + " · Rotation unverified");
      pendingSequence = null;
    }
    const block = motorBlockReason();
    pulse.disabled = Boolean(block) || !sequence.value;
    sequence.disabled = motorSending;
    for (const button of motorButtons) button.disabled = Boolean(block);
    find("#availability").textContent = block;
    syncModeSelect();

    const current = linkState();
    find("#linkLabel").textContent = current.label;
    readButton.disabled = busy || !current.ready;
    readButton.textContent = busy ? "Reading…" : "Read controller";

    photo.disabled =
      capturing || status.camera !== true || performance.now() - updated > STATUS_STALE_MS;
    watch.disabled = !watching && photo.disabled;
    photo.textContent = capturing ? "Saving…" : "Save frame";

    if (route && !status.gps && !lastDraft) {
      route = null;
      card.querySelector("small").textContent =
        "GPS or disarmed heartbeat lost. Preview again to re-anchor.";
    }
  }

  /** Capture a full-res still frame from the Pi camera and download it locally. */
  async function captureStill() {
    render();
    if (photo.disabled) return "Camera unavailable or busy.";

    capturing = true;
    render();
    try {
      const result = await fetch("/capture", {
        method: "POST",
        signal: AbortSignal.timeout(CAPTURE_TIMEOUT_MS),
      });
      if (!result.ok || !result.headers.get("content-type")?.startsWith("image/jpeg")) {
        throw Error();
      }
      const url = URL.createObjectURL(await result.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = `F450-${Date.now()}.jpg`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), REVOKE_URL_DELAY_MS);
      return "Photo captured.";
    } catch {
      return "Camera capture failed.";
    } finally {
      capturing = false;
      render();
    }
  }

  /** Draft a local route preview and project it onto the GPS map without sending commands. */
  async function handlePreview(text, id) {
    stopShadow();
    controller?.abort();
    const task = (controller = new AbortController());
    const point = currentPoint();
    const ageSeconds = () => (performance.now() - updated) / 1000;
    const altitude =
      status.armed === true && Number.isFinite(point?.alt) ? Math.max(0, point.alt) : 0;
    const hasPoint = Number.isFinite(point?.x) && Number.isFinite(point?.z);

    route = null;
    lastDraft = null;
    rehearseBtn.hidden = true;
    card.hidden = false;
    card.querySelector("b").textContent = "LOCAL PREVIEW · NOT SENT";
    card.querySelector("p").textContent = "Interpreting…";
    card.querySelector("small").textContent = "";

    try {
      const observation={...vision.forGoal(), spatial:spatial.describe};
      const obsPose = { x: hasPoint ? point.x : 0, z: hasPoint ? point.z : 0, yaw: Number.isFinite(point?.yaw) ? point.yaw : 0, alt: altitude };
      liveMap.update(spatial.objects(), obsPose, Date.now(), status?.telemetry?.rangefinder_m ?? null);
      const liveBlocks = liveMap.blocks();
      if(task.signal.aborted || session!==id) return;
      const result = await draft(
        text,
        {
          ...context,
          altitude,
          x: obsPose.x,
          z: obsPose.z,
          yaw: obsPose.yaw,
          blocks: liveBlocks,
          liveTargets: liveMap.entries(),
          status,
          snapshot: captureLiveFrame(),
          skills: learnedSkills,
          modelGoal: true, observation,journal,
          goalAgent: agentSelect.value === "goal",
        },
        AbortSignal.any([task.signal, AbortSignal.timeout(PREVIEW_TIMEOUT_MS)]),
      );
      if (task.signal.aborted || session !== id) return;

      context = result;
      if (result.reply) {
        card.querySelector("p").textContent=result.reply;
        return result.reply;
      }
      if (result.question) {
        card.querySelector("p").textContent = result.question;
        card.querySelector("small").textContent = "Speak or type your answer · Clear to start over";
        return result.question;
      }
      const draftPoint = currentPoint();
      const plot = result.previous
        ? overlay(result.previous, draftPoint, status, ageSeconds(), result.anchor)
        : {};
      const fallbackPath =
        !plot.path && !hasPoint && !status.gps && result.previous
          ? localPreviewPath(result.previous, result.anchor, point?.yaw ?? 0)
          : null;

      // Keep unanchored rehearsals off the GPS route layer.
      route = plot.path || fallbackPath || null;
      lastDraft = {
        ...result,
        anchored: Boolean(plot.path),
        startPoint: plot.path
          ? { x: draftPoint.x, z: draftPoint.z, yaw: draftPoint.yaw }
          : { ...result.anchor, yaw: point?.yaw ?? 0 },
      };
      rehearseBtn.hidden = !result.previous?.length || status.armed === true || !(plot.path || fallbackPath);

      const bannerNotes = result.notes?.length ? ` · ${result.notes.join(" + ")}` : "";
      card.querySelector("b").textContent = `LOCAL PREVIEW${bannerNotes} · NOT SENT · Terrain and obstacles unchecked`;
      card.querySelector("p").textContent = result.reasoning ? `${result.reasoning} — ${result.summary}` : result.summary;
      card.querySelector("small").textContent = plot.path
        ? plot.reason
        : fallbackPath
          ? `${plot.reason || "No GPS fix."} Relative local preview ready — click ▶ Shadow loop to rehearse.`
          : plot.reason || "";
      return `Preview only (not sent). ${result.summary} ${plot.reason || ""}`;
    } catch (error) {
      if (task.signal.aborted || session !== id) return;
      const answer = `No command sent. ${error.message}`;
      card.querySelector("p").textContent = answer;
      return answer;
    } finally {
      if (controller === task) controller = null;
    }
  }

  /** Start or stop local closed-loop Shadow simulation of the active preview plan. */
  function toggleShadowRehearsal() {
    if (shadowSession?.snapshot().running) {
      stopShadow();
      return;
    }
    if (!lastDraft?.previous?.length) return;

    shadowSession = createShadowSession({
      steps: lastDraft.previous,
      startPoint: lastDraft.startPoint,
      target: lastDraft.target || null,
      anchor: lastDraft.anchor || { x: 0, z: 0 },
      blocks: liveMap.blocks(),
    });
    shadowSnapshot = shadowSession.snapshot();
    rehearseBtn.textContent = "■ Stop shadow";
    rehearseBtn.setAttribute("aria-pressed", "true");
    card.querySelector("small").textContent = shadowSnapshot.note;
    note("Shadow loop running locally · Commands not sent to aircraft");
  }

  /** Inspect the latest live camera frame with local Mac vision AI. */
  async function handleVisionQuery() {
    const camera = document.querySelector("#cam img");
    if (!camera || camera.hidden || photo.disabled) {
      return "No current camera frame.";
    }

    note("Checking the camera on this Mac…");
    try {
      const sighting=vision.snapshot() || await vision.sample();
      return [sighting?.description,spatial.describe()].filter(Boolean).join(" ") || "No fresh camera observation.";
    } catch {
      return "Could not interpret the camera frame.";
    }
  }

  /** Handle text or spoken Flight test commands safely (read/watch/capture/preview only). */
  async function respond(text) {
    if (bar.hidden) return;

    const id = session;
    let answer;
    render();

    switch (benchIntent(text)) {
      case "stop":
        clearDraft();
        stopWatching();
        answer = "Local preview and camera monitoring stopped. No aircraft stop command was sent.";
        break;
      case "watch":
        if (photo.disabled) {
          answer = "Camera unavailable.";
          break;
        }
        startWatching();
        answer = "Monitoring camera frames locally. Say stop watching to finish.";
        break;
      case "preview":
        answer = await handlePreview(text, id);
        if (answer == null) return;
        break;
      case "vision":
        answer = await handleVisionQuery();
        break;
      case "status":
        answer =
          report(status, currentPoint(), (performance.now() - updated) / 1000) +
          " Use the bench button for motor tests.";
        break;
      case "read":
        if (!readButton.disabled) readButton.click();
        answer = busy ? "Reading controller settings." : "Waiting for a fresh disarmed heartbeat.";
        break;
      case "photo":
        answer = await captureStill();
        break;
      case "quiet":
        voice.close("Hands-free off");
        return;
      case "help":
        answer = "Ask for status, say watch camera, or describe a route for a local preview.";
        break;
      default:
        answer = /run plan|execute/i.test(text)
          ? "The Pi has no flight path executor. Only local rehearsal is available. No command sent."
          : "No command sent. Use the bench button for motor tests. Try status, read controller or take a photo.";
    }

    if (!bar.hidden && id === session) {journal.add(text,answer,"flight");note(answer);}
    return answer;
  }

  const voice = dialogue(mic, respond, note);

  /** Submit non-empty bench command text and clear the input field. */
  function submitInput() {
    if (!input.value.trim()) return;
    const text = input.value;
    input.value = "";
    respond(text);
  }

  /** Silence voice, clear drafts, and collapse the motor test drawer when hiding/blurring. */
  function silence(keepVision=false) {
    if (!keepVision) stopWatching();
    clearDraft();
    voice.close();
    info.hidden = true;
    sequence.value = "";
    lock.setAttribute("aria-expanded", "false");
  }

  find("#clearDraft").onclick = clearDraft;
  rehearseBtn.onclick = toggleShadowRehearsal;
  agentSelect.onchange = () => {
    const peer = document.querySelector("#agent");
    if (peer) peer.value = agentSelect.value;
    clearDraft();
    note(
      agentSelect.value === "goal"
        ? "Goal preview · Auto-takeoff & coordinate routes locally (not sent)"
        : "Strict preview · Explicit instruction validation only",
    );
    agentSelect.blur();
  };
  watch.onclick = () => (watching ? stopWatching() : respond("watch camera"));
  modeSelect.onchange = submitModeChange;
  sequence.onchange = render;
  pulse.onclick = () => {
    const spec = QUAD_X.find(m => m.seq === Number(sequence.value));
    if (spec) runMotorTest(spec);
  };
  for (const button of motorButtons) {
    const spec = QUAD_X.find((motor) => motor.id === Number(button.dataset.motor));
    button.onclick = () => runMotorTest(spec);
  }
  find("#benchSend").onclick = submitInput;
  input.oninput = () => {
    if (controller) clearDraft();
  };
  input.onkeydown = (event) => {
    if (event.key === "Enter" && !event.repeat && !event.isComposing) submitInput();
  };
  photo.onclick = () => respond("save frame");
  mic.onclick = () =>
    voice.active
      ? voice.close("Hands-free off")
      : voice.open(
          "Flight test. Ask for status, say watch camera, or describe a route for a local preview. Motor tests require the bench button.",
        );
  lock.onclick = () => {
    info.hidden = !info.hidden;
    lock.setAttribute("aria-expanded", String(!info.hidden));
  };

  window.addEventListener("blur", () => silence(true));
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !bar.hidden) silence();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      silence(true);
      vision.clear();
      caption.hidden=true;
    }
  });
  setInterval(() => {
    if (!bar.hidden) {
      if (watching && !document.hidden) {
        const view=vision.update(false);
        const scene=spatial.describe();
        caption.hidden=false;
        caption.textContent=scene || (view.stale?"Vision · waiting for matched objects":view.text);
        caption.dataset.stale=String(!scene && view.stale);
      }
      if (route && lastDraft) {
        const point = currentPoint();
        const valid = lastDraft.anchored
          ? status.armed === false && freshAnchor(point, status, (performance.now() - updated) / 1000)
          : status.armed !== true && !status.gps && !Number.isFinite(point?.x);
        if (!valid) {
          clearDraft();
          note("Preview cleared · Flight state or GPS reference changed");
        }
      }
      render();
    }
  }, RENDER_TICK_MS);

  return {
    warn(message) {
      if (voice.active) voice.say(message);
    },
    get route() {
      return route;
    },
    get shadow() {
      return shadowSnapshot;
    },
    /** Advance local shadow rehearsal physics when active and report whether the map changed. */
    tickShadow(dt) {
      if (!shadowSession) return false;
      const wasRunning = shadowSnapshot?.running;
      if (!wasRunning) return false;

      shadowSnapshot = shadowSession.tick(dt);
      card.querySelector("small").textContent = shadowSnapshot.running
        ? "Shadow only · " + shadowSnapshot.alt.toFixed(1) + " m · pitch " +
          Math.round(shadowSnapshot.pitch) + "° · roll " + Math.round(shadowSnapshot.roll) +
          "° · heading " + Math.round(shadowSnapshot.yaw) + "°"
        : shadowSnapshot.note;
      if (!shadowSnapshot.running) {
        rehearseBtn.textContent = "▶ Shadow loop";
        rehearseBtn.setAttribute("aria-pressed", "false");
      }
      return true;
    },
    show(visible) {
      session++;
      silence();
      bar.hidden = !visible;
      if(visible && agentSelect.value==="goal") startWatching();
      status = {};
      input.value = "";
      render();
    },
    update(result, reading) {
      status = result;
      updated = performance.now();
      busy = reading;
      render();
    },
    reading(value) {
      busy = value;
      render();
    },
  };
}

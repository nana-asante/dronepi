import {reportState} from "./diagnostics.mjs";
import {sessionMemory,memoryControl} from "./session-memory.mjs";
import {skillLibrary} from "./skill-memory.mjs";
import {sceneTracker,describeView,rankedView} from "./perception.mjs";
import {flightGoal, flightRequest, GOAL_TIMEOUT_MS} from "./goal-dialogue.mjs";
import { cameraCheck } from "./frame-motion.mjs";
import {
  loiterAssignments,
  auditParameters,
  driftWatch,
  modeName,
  warningRadius,
} from "./drift.mjs";
import { validPosition, relativePosition, gridStart } from "./map-math.mjs";
import {
  inspection,
  perimeter,
  continuous,
  observe,
  observation,
  cruiseHazard,
} from "./vision.mjs";
import { recorder } from "./replay.js";
import { simulationMode, readSample, liveCsv } from "./telemetry.mjs";
import { basemap } from "./geo.js";
import {
  init,
  render,
  estimate,
  clearDepth,
  obstacles,
  visibleBuildings,
} from "./world.js";
import { physics, brake, predict, physicsHz, onPad, createWindEstimator } from "./dynamics.mjs";
import { typing } from "./command-ui.js";
import { interpret, planText, nudge, parseFlight } from "./conversation.mjs";
import { parse, labels } from "./pilot.mjs";
import { benchBar } from "./bench.mjs";
import { dialogue } from "./dialogue.js";
import { launch } from "./navigation.mjs";
import {
  createSupervisor,
  resolveGoalCommand,
  solvePlanPrerequisites,
} from "./agent.mjs";

const READY_ON_PAD =
  "On pad · Motors off · Select Take off or type “take off to 3 m”";
const STATUS_POLL_INTERVAL_MS = 300;
const windEst = createWindEstimator();
const effectiveSimWind = () => {
  const configured = parseFloat($("#wind").value);
  if (Number.isFinite(configured) && configured > 0) return configured;
  return windEst.speed >= 0.4 ? Number(windEst.speed.toFixed(1)) : 0;
};
const STATUS_POLL_TIMEOUT_MS = 2500;
const STATUS_RETRY_DELAY_MS = 350;
const MAX_TRANSIENT_MISSED_POLLS = 3;
const STALE_LINK_SECONDS = 4;
const STREAM_RETRY_DELAY_MS = 1500;
const DEPTH_ESTIMATE_INTERVAL_MS = 450;
const PARAM_READ_TIMEOUT_MS = 125_000;
const PARAM_REQUEST_TIMEOUT_MS = 5000;
const PARAM_POLL_INTERVAL_MS = 1000;
const VISION_TIMEOUT_MS = 45000;
const INTERPRET_TIMEOUT_MS = GOAL_TIMEOUT_MS;
const MAX_TRACK_POINTS = 1200;
const MAX_CHART_SAMPLES = 36000;
const SAMPLE_REFRESH_MS = 98;
const MAX_TICK_DT_SECONDS = 0.25;
const CRUISE_GROUND_CLEARANCE_M = 0.4;
const SAVE_REVOKE_DELAY_MS = 2000;
const PARAM_SUMMARY_NAMES = [
  "BATT_MONITOR",
  "BATT_VOLT_PIN",
  "BATT_CURR_PIN",
  "BATT_CAPACITY",
  "FS_THR_ENABLE",
  "FS_GCS_ENABLE",
  "FS_GPS_ENABLE",
  "FLOW_ENABLE",
  "RNGFND_TYPE",
  "ARMING_CHECK",
];

const $ = (selector) => document.querySelector(selector);
const setText = (id, text) => ($("#" + id).textContent = text);
const formatMetric = (value, unit = "", digits = 1) =>
  Number.isFinite(value) ? value.toFixed(digits) + unit : "—";
const formatClock = (seconds) =>
  [Math.floor(seconds / 60), Math.floor(seconds % 60)]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");

const input = $("footer input");
const img = $("img");
const keys = new Set();
const samplesByPage = { simulation: [], flight: [] };

let page;
let sim;
let aircraft;
let pendingSteps = [];
let preview;
let forecast;
let paused = false;
let frozen = [];
let zoom = 1;
let origin;
let path = [];
let startedAtMs;
let lastFrameMs = performance.now();
let lastSampleMs = 0;
let pageGeneration = 0;
let status = {};
let ready = false;
let approvedText = "";
let interpretation;
let context = "";
let goalMemory;
const journal=sessionMemory("simulation");
const learnedSkills = skillLibrary();
learnedSkills.sync();
let question = "";
let unit = "";
let previous = [];
let reviewRequested = false;
let drift = {};
let receivedAt = 0;
let missedPolls = 0;
let streamRetryAt = 0;
let pollTimer = null;
let battMonitor = null;
let lastStatusText = "";
let lastNudge;
let cruise;
let pendingGoalTarget = null;
const supervisor = createSupervisor();
const isGoalAgent = () => $("#agent")?.value === "goal";
let reading = false;

const replay = recorder({ map, save, clock: formatClock, obstacles, getPage: () => page });
const watchDrift = driftWatch();
const cameraMotion = cameraCheck();

const driftBadge = document.createElement("button");
driftBadge.id = "driftBadge";
driftBadge.hidden = true;
driftBadge.title =
  "Reference after settling in armed Loiter. Includes intentional movement and GPS error. Click to reset this display only.";
$("#map").append(driftBadge);

const awareness = sceneTracker();
const sightings = document.createElement("div");
sightings.id = "sightings";
$("#cam").append(sightings);
let lastScan = -Infinity;
function scanScene(now) {
  const view=awareness.update(aircraft,obstacles,visibleBuildings(),now);
  lastScan=now;
  const occupied=[];
  const tags=view.map(b=>{
    const tag=document.createElement("span");
    tag.textContent="H"+b.index+" · "+Math.round(b.distance)+" m";
    const x=Math.min(89,Math.max(11,b.x*100));
    let y=Math.min(82,Math.max(22,b.y*100));
    while (occupied.some(([u,v])=>Math.abs(u-x)<22 && Math.abs(v-y)<10) && y<84) y+=10;
    occupied.push([x,y]);
    tag.style.left=x+"%";
    tag.style.top=y+"%";
    return tag;
  });
  sightings.replaceChildren(...tags);
  const recent=awareness.recent(aircraft);
  $("#feed").title=describeView(view)+(recent.length?" Out of view: "+recent.map(b=>`${b.label} (${b.relativeSide||b.side}, ${Math.round(b.distance)}m)`).join(", "):"");
}

const bench = document.createElement("button");
bench.textContent = "Read controller";
bench.title =
  "Request parameters from the disarmed flight controller. No settings are changed.";
const controls = benchBar(bench, note, () => aircraft);

const talk = document.createElement("button");
talk.id = "talk";
talk.title =
  "Listen between spoken replies. The Mac relay uses offline Whisper. Other hosts use browser recognition. Click again to turn off.";
// A running Flask instance may still serve the previous cached template.
$("#voice")?.remove();
$("#go").before(memoryControl(journal,resetConversation,()=>learnedSkills.clear(),learnedSkills),talk);
const chat = dialogue(talk, handleVoiceReply, note, { bargeIn: true });

/** Record an event in the session log and update the bottom status banner. */
function note(message) {
  replay.event(message);
  setText("event", message);
}

/** Abort any in-flight AI planning or vision request and reset the Send button label. */
function abortInterpretation() {
  if (!interpretation) return;
  interpretation.abort();
  interpretation = undefined;
  setText("go", "Send");
}

/** Clear settled Loiter reference badge and optical camera motion tracker. */
function resetDrift() {
  watchDrift.clear();
  cameraMotion.reset();
  drift = {};
  driftBadge.hidden = true;
}

/** Clear multi-turn conversational clarification state in the simulator. */
function resetConversation() {
  goalMemory = undefined;
  reviewRequested = false;
  lastNudge = undefined;
  context = "";
  question = "";
  unit = "";
  previous = [];
}

/** Cancel active previews, queued autonomous steps, and manual key holds. */
function cancel() {
  if (pendingSteps.length) reportState("cancelled");
  cruise = null;
  lastNudge = undefined;
  supervisor.reset();
  pendingGoalTarget = null;
  abortInterpretation();
  approvedText = "";
  editor.clear();
  pendingSteps = [];
  keys.clear();
  forecast = null;
  preview = null;
  setText("go", "Send");
}

/** Stop simulated motion immediately, brake the airframe, and clear active plans. */
function stop() {
  resetConversation();
  if (sim && aircraft) brake(aircraft);
  cancel();
  note(aircraft.alt ? "Stopped · Simulation holding position" : READY_ON_PAD);
}

/** Reset page-level telemetry, timer, chart buffers, and camera retry state. */
function resetPageState() {

  resetConversation();
  replay.finish();
  cancel();
  resetDrift();
  windEst.reset();
  origin = null;
  path = [];
  startedAtMs = performance.now();
  aircraft = sim ? onPad() : {};
  input.placeholder = "Take off to 3 m, then fly forward 5 m";
  status = {};
  missedPolls = 0;
  streamRetryAt = 0;
  clearTimeout(pollTimer);
  pollTimer = null;
  battMonitor = null;
  lastStatusText = "";
  zoom = sim ? 1 : 0.25;
  paused = false;
  setText("pause", "Ⅱ Pause");
  input.value = "";
}

/** Schedule the next live telemetry `/api/status` poll for the active page generation. */
function schedulePoll(id, delayMs) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => pollStatus(id), delayMs);
}

/** Clear the Pi camera view and pause depth estimation when frames are unavailable. */
function showCameraOffline() {
  img.hidden = true;
  img.removeAttribute("src");
  $("#offline").hidden = false;
  setText("offline", "No Pi camera signal");
  setText("feed", "Offline");
  clearDepth();
  setText("depth", "No frames");
}

/** Apply live controller snapshot fields to aircraft state, Loiter drift monitor, and camera stream. */
function applyLiveStatus(result) {
  if (status.link !== result.link) note("Flight test · " + result.link);

  if (result.status_text && result.status_text !== lastStatusText) {
    lastStatusText = result.status_text;
    const banner = "Controller · " + result.status_text;
    note(banner);
    // STATUSTEXT is a point-in-time event, not the current heartbeat state.
    if (/initiali[sz]ing.*apm|apm.*initiali[sz]ing/i.test(result.status_text)) {
      setTimeout(() => {
        if (page === "flight" && $("#event").textContent === banner)
          setText("event", "Flight test · " + (status.link || "Waiting for telemetry"));
      }, 4000);
    }
  } else if (!result.status_text) {
    if (lastStatusText && $("#event").textContent === "Controller · " + lastStatusText)
      setText("event", "Flight test · " + (result.link || "Waiting for telemetry"));
    lastStatusText = "";
  }

  status = result;
  if (result.check_only) {
    setText("state", result.link);
    document.querySelector("#state").style.whiteSpace = "normal";
  }
  if (status.direct_pi) $("#connect").hidden = true;
  controls.update(result, reading);

  const metrics = status.telemetry || {};
  aircraft = {
    alt: metrics.relative_alt_m,
    speed: metrics.speed_mps,
    roll: metrics.roll,
    pitch: metrics.pitch,
    yaw: metrics.heading,
    climb: metrics.climb,
  };

  if (status.gps && validPosition(status.position)) {
    origin ??= status.position.slice();
    const [latitude, longitude] = status.position;
    Object.assign(aircraft, relativePosition(origin, status.position), {
      latitude,
      longitude,
      origin,
    });
  } else {
    status.position = null;
    status.gps = false;
  }

  receivedAt = performance.now() / 1000;
  drift = watchDrift.update(status, aircraft, receivedAt);
  drift.view = cameraMotion.sample(
    drift.reference,
    status.camera ? img : null,
    aircraft,
    drift.meters,
  );
  aircraft.drift = drift;

  if (drift.alert) {
    const message =
      `Position offset ${drift.meters.toFixed(1)} meters from Loiter reference. ` +
      `${drift.view || "Camera unavailable"}. Check movement or GPS error.`;
    note(message);
    controls.warn(message);
  }

  if (img.dataset.cameraOwner) return;
  if (status.camera && !document.hidden) {
    if (!img.hasAttribute("src") && performance.now() >= streamRetryAt) img.src = status.check_only ? "/stream?start="+Date.now() : "/stream";
  } else {
    showCameraOffline();
  }
}

/** Poll `/api/status` continuously while Flight test stays visible and active. */
async function pollStatus(id) {
  if (document.querySelector("#health")) return; // Live Check supplies both feeds.
  clearTimeout(pollTimer);
  pollTimer = null;
  if (id !== pageGeneration || document.hidden) return;

  let result;
  let ok = false;
  try {
    const response = await fetch("/api/status", {
      signal: AbortSignal.timeout(STATUS_POLL_TIMEOUT_MS),
      cache: "no-store",
    });
    if (!response.ok) throw Error(String(response.status));
    result = await response.json();
    ok = true;
  } catch {
    missedPolls += 1;
    // Ignore isolated transient poll hiccups so graphs/metrics stay uninterrupted.
    const withinGrace =
      id === pageGeneration &&
      missedPolls < MAX_TRANSIENT_MISSED_POLLS &&
      status.flight_controller != null &&
      performance.now() / 1000 - receivedAt < STALE_LINK_SECONDS;
    if (withinGrace) {
      schedulePoll(id, STATUS_RETRY_DELAY_MS);
      return;
    }
    result = { link: "Offline" };
  }

  if (id !== pageGeneration || document.hidden) return;
  if (ok) missedPolls = 0;
  applyLiveStatus(result);
  schedulePoll(id, STATUS_POLL_INTERVAL_MS);
}

/** Switch the cockpit between `#flight`, `#simulation`, and `#logs` routes. */
function handleRouteChange() {
  if (location.pathname === "/sim" && !["#simulation", "#logs"].includes(location.hash)) {
    location.replace("/welcome#connected");
    return;
  }

  chat.close();
  replay.leave();
  awareness.clear();
  sightings.replaceChildren();
  lastScan=-Infinity;
  $("#feed").title="";
  pageGeneration++;
  cancel();
  img.removeAttribute("src");
  img.hidden = true;

  page = ["flight", "logs", "simulation"].includes(location.hash.slice(1))
    ? location.hash.slice(1)
    : "flight";
  sim = page === "simulation";

  $("#conditions").hidden = !sim;
  document
    .querySelectorAll("nav a")
    .forEach((link) => link.classList.toggle("active", link.hash === "#" + page));
  $("main").hidden = page === "logs";
  $("article").hidden = page !== "logs";
  $("footer").hidden = !sim;
  controls.show(page === "flight");
  setText("state", sim ? "● SIM ONLY" : page === "flight" ? "● BENCH" : "SESSION");

  if (page === "logs") {
    $("time").textContent = "";
    replay.open();
    return;
  }

  resetPageState();
  samplesByPage[page] = [];
  $("#connect").hidden = sim;
  $("#offline").hidden = sim;
  setText("depth", sim ? "3D model" : "No frames");
  setText("feed", sim ? "FPV · 78°" : "Offline");
  setText("rate", sim ? "10 Hz" : "Pi");

  ready = false;
  try {
    init(sim);
    ready = true;
  } catch (error) {
    console.error(error);
    setText("depth", "WebGL unavailable");
    if (sim) {
      $("#offline").hidden = false;
      setText("offline", "Enable WebGL for 3D");
    }
  }

  note(sim ? READY_ON_PAD : "Checking controller · Monitor only");
  if (!sim) pollStatus(pageGeneration);
  refresh();
}

/** Format an approved preview sequence into clear spoken phrases. */
function spokenSteps() {
  return planText(preview)
    .replaceAll(" → ", ". Then ")
    .replace(/(\d) m\b/g, "$1 meters")
    .replace(/(\d) s\b/g, "$1 seconds")
    .replaceAll("°", " degrees");
}

/** Promote an approved or auto-run preview into the active execution queue. */
function executePreview(message) {
  const [key] = preview.at(-1);
  lastNudge = ["w", "a", "s", "d", "r", "f", "q", "e", "takeoff"].includes(key)
    ? key === "takeoff"
      ? "r"
      : key
    : undefined;

  const response =
    message ||
    (preview.length === 1 && key === "land"
      ? "Landing."
      : `Okay. ${spokenSteps()}.`);

  if(goalMemory && !goalMemory.pending) goalMemory.executed=true;
  context = `Last plan: ${planText(preview)}`;
  question = "";
  reviewRequested = false;
  reportState("started");
  pendingSteps = preview;
  supervisor.begin(isGoalAgent() ? pendingGoalTarget : null);
  pendingGoalTarget = null;
  replay.plan?.(forecast?.path);
  forecast = preview = null;
  editor.clear();
  editor.remember(approvedText);
  setText("go", "Send");
  note(`Running · ${planText(pendingSteps)}`);
  approvedText = input.value = "";
  return response;
}

/** Request vision-guided observation or building inspection planning over the sim FPV canvas. */
async function resolveVisionOrInspection(text, original, mission) {
  const controller = (interpretation = new AbortController());
  const visible = visibleBuildings();
  editor.show("thinking", "Vision", "Checking the FPV frame locally…");
  setText("go", "Looking…");

  let seen;
  try {
    seen = await observe(
      $("#cam canvas"),
      AbortSignal.any([controller.signal, AbortSignal.timeout(VISION_TIMEOUT_MS)]),
    );
  } catch (error) {
    if (controller.signal.aborted) return { aborted: true };
    if (!mission) throw error;
  } finally {
    if (interpretation === controller) {
      interpretation = undefined;
      setText("go", "Send");
    }
  }

  if (controller.signal.aborted || !sim || input.value !== original) {
    return { aborted: true };
  }

  if (!mission) {
    input.value = "";
    const view=rankedView(aircraft,obstacles,visible);
    if(view.length) seen.description += " " + describeView(view);
    editor.show("hint", "Camera", seen.description);
    note(seen.description);
    return { reply: seen.description };
  }

  if (isGoalAgent()) {
    const goalPlan = resolveGoalCommand(text, aircraft, obstacles, visible, undefined, { recent: awareness.recent(aircraft) });
    if (goalPlan) {
      return {
        steps: goalPlan.steps,
        notes: goalPlan.notes,
        target: goalPlan.target,
        visualLabel:
          seen && visible.some((item) => item.side === seen.building)
            ? "Vision + Goal agent"
            : goalPlan.notes.length
              ? `Goal agent · ${goalPlan.notes.join(" + ")}`
              : "Goal agent",
      };
    }
  }

  return {
    steps: perimeter(aircraft, visible, mission, seen?.building),
    visualLabel:
      seen && visible.some((item) => item.side === seen.building)
        ? "Local vision + 3D scene"
        : "Simulator visibility",
  };
}

/** Fall back to local Gemma 4 interpretation when strict local parsing throws. */
async function requestModelInterpretation(text, original, reviewing) {
  const controller = (interpretation = new AbortController());
  setText("go", "Thinking…");
  editor.show(
    "thinking",
    "Local AI",
    "Interpreting locally · Edit or press Esc to cancel",
  );
  setText("event", "Waiting for a local interpretation · Simulation paused");

  const timeout = setTimeout(() => controller.abort(), INTERPRET_TIMEOUT_MS);
  let result;
  try {
    result = await interpret(text, {
      altitude: aircraft.alt,
      context,
      question,
      unit,
      previous,
      signal: controller.signal,
    });
  } catch (error) {
    if (interpretation !== controller) return { aborted: true };
    if (error.name === "AbortError") {
      throw Error("Local model timed out. Try fewer steps.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    if (interpretation === controller) {
      interpretation = undefined;
      setText("go", "Send");
    }
  }

  if (!sim || input.value !== original || controller.signal.aborted) {
    return { aborted: true };
  }

  if (result.question) {
    reviewRequested = Boolean(reviewing);
    unit = result.unit || "";
    context = result.context;
    question = result.question;
    editor.show(
      "clarify",
      "One detail",
      `${question} · Speak or type your answer, or press Esc to start over.`,
    );
    setText("event", question);
    input.focus();
    input.select();
    return { clarified: true };
  }

  return { steps: result.steps, assisted: result.model };
}

/** Validate, preview, or immediately execute the user's text command in the Simulation tab. */
async function runSimulationCommand(source) {
  const text=input.value.trim(), generation=pageGeneration;
  const result=await processSimulationCommand();
  if(source!=="voice" && text && sim && generation===pageGeneration && isGoalAgent()){
    const reply=result || (preview ? readPlanAloud() : question);
    if(typeof reply==="string") journal.add(text,reply,preview?"preview":question?"clarification":"typed");
  }
  return result;
}

async function processSimulationCommand() {
  if (!sim) return;

  let text = input.value;
  if (/^(?:please )?(?:stop|cancel|abort|halt|stop now|stop immediately)[.!]?$/i.test(text.trim())) {
    stop();
    input.value = "";
    return;
  }

  if (interpretation) return;

  const direction = continuous(text, lastNudge);
  const canStartCruise =
    direction &&
    aircraft.alt &&
    pendingSteps.length <= 1 &&
    pendingSteps[0]?.[0] !== "takeoff";
  if (canStartCruise) {
    cancel();
    resetConversation();
    brake(aircraft);
    lastNudge = direction;
    cruise = new Set([direction]);
    input.value = "";
    editor.remember(text);
    const reply = `${labels[direction]} until stopped.`;
    note(`${reply} Say stop or press Esc.`);
    return reply;
  }

  if (direction && !aircraft.alt) {
    note(READY_ON_PAD);
    return READY_ON_PAD;
  }

  if (cruise) {
    brake(aircraft);
    cruise = null;
  }

  if (pendingSteps.length && !isGoalAgent()) {
    editor.show(
      "error",
      "Plan running",
      "Press Esc or type stop before submitting a replacement.",
    );
    return;
  }
  const midFlightRedirect = Boolean(pendingSteps.length && isGoalAgent());

  if (preview && approvedText === text) return executePreview();

  const savedDraft=preview && {preview,forecast,approvedText,pendingGoalTarget,reviewRequested};
  const original = text;
  const request = flightRequest(original);
  text = request.text;
  const requestedPreview = request.preview;
  const last = lastNudge;
  const move = !isGoalAgent() && !question && !preview ? nudge(text, aircraft.alt, last) : null;
  const reviewing =
    (isGoalAgent() && reviewRequested) || requestedPreview ||
    (!move && reviewRequested && (question || /^(actually|more|less|make it|change it)/i.test(text)));

  if (!midFlightRedirect) cancel();
  else {
    abortInterpretation();
    preview = forecast = null;
    approvedText = "";
  }
  try {
    const goalAgent = isGoalAgent();
    const mission = inspection(text);
    let steps;
    let visualLabel, goalResult;
    let assisted = false;
    let agentNotes = [];
    let resolvedTarget = null;

    if (goalAgent && !goalMemory?.pending && !requestedPreview && !observation.test(text) && !/\b(?:stop|cancel|abort|halt)\b/i.test(text)) {
      const quickMove = nudge(text, aircraft.alt, last);
      if (quickMove && !quickMove.step) throw Error(quickMove.message);
      if (quickMove?.step) {
        steps = [quickMove.step];
        goalResult = { message: quickMove.message };
        goalMemory = { frame: visibleBuildings(), pending: false, executed: false, history: [{ user: text.slice(0, 400), assistant: planText(steps).slice(0, 250) }] };
        visualLabel = "Goal agent";
      } else {
        try {
          const resolved = resolveGoalCommand(
            text,
            aircraft,
            obstacles,
            visibleBuildings(),
            (cmd) => parseFlight(cmd, aircraft.alt, last),
            { recent: awareness.recent(aircraft) },
          );
          if (resolved?.steps?.length) {
            steps = resolved.steps;
            agentNotes = resolved.notes || [];
            resolvedTarget = resolved.target || null;
            const summaryText = resolved.label || planText(steps);
            goalResult = {
              steps,
              notes: agentNotes,
              target: resolvedTarget,
              summary: resolved.label ? `${resolved.label}.` : undefined,
            };
            goalMemory = { frame: visibleBuildings(), pending: false, executed: false, history: [{ user: text.slice(0, 400), assistant: summaryText.slice(0, 250) }] };
            visualLabel = "Goal agent";
          }
        } catch (fastError) {
          if (/outside ±|more than 0|already landed|already on the launch pad|obstructed|boundary|Specify hangar/i.test(fastError.message)) {
            throw fastError;
          }
        }
      }
    }

    if (!steps && goalAgent && (mission || !observation.test(text))) {
      const controller = (interpretation = new AbortController());
      setText("go", "Thinking…");
      editor.show("thinking", "Goal agent", "Checking “" + text + "” · Esc cancels");
      let result;
      try {
        result = await flightGoal(original, { state: aircraft, blocks: obstacles, last, wind: effectiveSimWind(),
          visible: visibleBuildings(), recent: awareness.recent(aircraft), memory: goalMemory, journal, snapshot: captureSimFrame(), skills: learnedSkills, stream: true,
          onProgress: (msg) => {
            if (interpretation === controller) {
              editor.show("thinking", "Goal agent", msg);
              setText("event", msg);
            }
          },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(INTERPRET_TIMEOUT_MS)]) });
      } catch (error) {
        if (controller.signal.aborted) return null;
        throw error;
      } finally {
        if (interpretation === controller) {
          interpretation = undefined;
          setText("go", "Send");
        }
      }
      if (controller.signal.aborted || input.value !== original) return null;
      goalResult = result;
      goalMemory = result.memory || result.dialogue;
      if (result.reply) {
        if(result.cleared) resetConversation();
        input.value="";
        if(savedDraft && !result.cleared){
          ({preview,forecast,approvedText,pendingGoalTarget,reviewRequested}=savedDraft);
          input.value=approvedText;
          setText("go","Run in sim");
        }
        editor.show("hint","Goal agent",result.reply);
        note(result.reply);
        return result.reply;
      }
      if (result.question) {
        question = result.question;
        reviewRequested = Boolean(reviewing);
        editor.show("clarify", "Goal agent", question);
        setText("event", question);
        input.value = "";
        input.focus();
        return question;
      }
      steps = result.steps;
      agentNotes = result.notes || [];
      resolvedTarget = result.target;
      visualLabel = "Goal agent";
    }

    if (!steps && (mission || observation.test(text))) {
      const outcome = await resolveVisionOrInspection(text, original, mission);
      if (outcome.aborted) return;
      if (outcome.reply !== undefined) return outcome.reply;
      steps = outcome.steps;
      agentNotes = outcome.notes || [];
      resolvedTarget = outcome.target || null;
      visualLabel = outcome.visualLabel;
    }

    if (move && !move.step) throw Error(move.message);

    try {
      if (!steps) {
        if (move) {
          steps = [move.step];
        } else if (goalAgent && !question) {
          const directParser = preview
            ? parse
            : (cmd) => parseFlight(cmd, aircraft.alt);
          const resolved = resolveGoalCommand(
            text,
            aircraft,
            obstacles,
            visibleBuildings(),
            directParser,
            { recent: awareness.recent(aircraft) },
          );
          steps = resolved.steps;
          agentNotes = resolved.notes;
          resolvedTarget = resolved.target;
        } else {
          steps =
            question || preview
              ? parse(text)
              : parseFlight(text, aircraft.alt);
        }
      }
    } catch (parseError) {
      const hardSyntaxError =
        !text.trim() ||
        text.length > 1200 ||
        /at most|exceeds|unsupported|after the separator|already landed|outside ±|destination is obstructed|destination is blocked|no collision-free route|perimeter crosses/i.test(
          parseError.message,
        ) ||
        /\b(?:arm|disarm|motors?)\b/i.test(text);
      if (hardSyntaxError) throw parseError;

      const ai = await requestModelInterpretation(text, original, reviewing);
      if (ai.aborted || ai.clarified) return;
      if (goalAgent) {
        const solved = solvePlanPrerequisites(ai.steps, aircraft, obstacles);
        steps = solved.steps;
        agentNotes = solved.notes;
      } else {
        steps = ai.steps;
      }
      assisted = ai.assisted;
    }

    if (!steps.length) {
      resetConversation();
      note("Already at the requested goal.");
      return "Already at the requested goal.";
    }
    forecast = goalResult?.forecast ?? predict(aircraft, steps, obstacles, { wind: effectiveSimWind() });
    preview = steps;
    pendingGoalTarget = resolvedTarget;
    approvedText = original;

    const summary =
      `≈ ${Math.ceil(forecast.seconds)} s · ${formatMetric(forecast.end.alt, " m")} final · ` +
      formatMetric(forecast.end.yaw, "°", 0);
    const detail = planText(steps);
    previous = mission ? [] : structuredClone(steps);
    unit = "";
    reviewRequested = Boolean(reviewing || goalResult?.reviewChange);

    if ((steps.length <= 2 || goalAgent) && !reviewing && !goalResult?.alternative && !goalResult?.reviewChange) {
      const spokenMessage =
        goalResult?.message ||
        move?.message ||
        (goalResult?.summary && (steps.length > 2 || steps.some(([k]) => k === "motors" || k === "inspect"))
          ? `Okay. ${goalResult.summary.replace(/[·]+/g, ",").replace(/\.+$/, "")}.`
          : undefined);
      const statusReply = executePreview(spokenMessage);
      if (goalResult?.reasoning || agentNotes.length) {
        const prefix = goalResult?.reasoning || agentNotes.join(" + ");
        note(`Running · ${prefix} · ${planText(pendingSteps)}`);
      }
      return statusReply;
    }

    const badge =
      visualLabel ||
      (assisted
        ? agentNotes.length
          ? `Local AI + Goal agent · ${agentNotes.join(" + ")}`
          : "Local AI · Review"
        : agentNotes.length
          ? `Goal agent · ${agentNotes.join(" + ")}`
          : "Ready");
    context = `Draft: ${detail}`;
    question = "";
    editor.show("preview", goalResult?.alternative ? "Alternative · Awaiting approval" : goalResult?.reviewChange ? "New move from here · Awaiting approval" : `${badge} · ${summary}`,
      goalResult?.alternative ? goalResult.alternative+" "+detail : detail);
    note("Review · Enter or say “run plan” · Esc cancels");
    setText("go", "Run in sim");
    if (goalResult?.reviewChange) return "Review the new move from here. "+readPlanAloud();
    if (goalResult?.alternative) return goalResult.alternative+" "+readPlanAloud();
  } catch (error) {
    editor.show("error", "Check instruction", error.message);
    note(error.message);
  }
}

/** Capture a compact JPEG snapshot of the current sim FPV canvas for multimodal Goal Agent calls. */
function captureSimFrame() {
  const source = $("#cam canvas");
  if (!sim || !source?.width || !source?.height) return "";
  try {
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(320, source.width);
    canvas.height = Math.round((source.height * canvas.width) / source.width);
    canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
    return dataUrl.startsWith("data:image/jpeg;base64,") ? dataUrl.slice("data:image/jpeg;base64,".length) : "";
  } catch {
    return "";
  }
}

/** Speak a pending preview plan aloud for hands-free confirmation. */
function readPlanAloud() {
  return (
    `Here's the simulation plan. ${spokenSteps()}. ` +
    `About ${Math.ceil(forecast.seconds)} seconds. Say run plan, change it, or cancel.`
  );
}

/** Summarize current simulator pose and step progress for spoken reports. */
function simulatorStatusReport() {
  const distance = Math.hypot(aircraft.x - launch.x, aircraft.z - launch.z);
  const altText = aircraft.alt ? `Altitude ${aircraft.alt.toFixed(1)} meters` : "On the ground";
  const stepText = pendingSteps.length
    ? `Current step, ${labels[pendingSteps[0][0]]}`
    : preview
      ? "Waiting for approval."
      : "";

  const windRead = windEst.read();
  const windText = windRead.speed >= 0.5 ? ` Est. wind ${windRead.speed.toFixed(1)} meters per second.` : "";

  return `${altText}, heading ${Math.round(aircraft.yaw)} degrees, ${distance.toFixed(1)} meters from launch.${windText} ${stepText}`;
}

/** Process one spoken transcript turn during hands-free Simulation dialogue. */
async function handleVoiceReply(text) {
  const generation=pageGeneration;
  const reply=await voiceTurn(text);
  if(generation===pageGeneration && sim && reply)
    journal.add(text,reply,preview?"preview":question?"clarification":"voice");
  return reply;
}

async function voiceTurn(text) {
  const phrase = text.toLowerCase().replace(/[.,!?]/g, "").trim();

  if (/^(stop listening|hands free off|hands-free off|goodbye)$/.test(phrase)) {
    if (cruise) stop();
    chat.close("Hands-free off");
    return;
  }

  if (/^(please )?(stop|cancel|abort|halt|stop now|stop immediately|cancel plan)$/.test(phrase)) {
    stop();
    input.value = "";
    return `Stopped. ${simulatorStatusReport()}`;
  }

  if (/^(repeat( that| the plan)?|read (back )?(the )?plan|what('s| is) the plan)$/.test(phrase)) {
    return preview ? readPlanAloud() : question || `No pending plan. ${simulatorStatusReport()}`;
  }

  if (/^(hi|hello|hey|help|what can you do|can you hear me)$/.test(phrase)) {
    return "I'm here. Ask for status, or try take off to three meters and hover for five seconds. Goal plans fly immediately in simulation. Say preview first to review.";
  }

  if (/^(status|report|flight status|status report|where are (we|you)|how high (are we|are you|am i)|how far (are we|are you) from (home|launch)|what('s| is) (my |your |our |the )?(altitude|heading|status))$/.test(phrase)) {
    return simulatorStatusReport();
  }

  if (pendingSteps.length && !continuous(text, lastNudge) && !isGoalAgent()) {
    return "I'm flying the current plan. Say stop to replace it.";
  }

  if (/^run (the )?plan$/.test(phrase)) {
    if (!preview || approvedText !== input.value) return "Give me a plan to review first.";
    await runSimulationCommand("voice");
    return "Running.";
  }

  if (/^(yes|go|okay|ok|do it|go ahead|confirm)$/.test(phrase)) {
    return preview ? "Please say run plan to confirm." : "What would you like me to do?";
  }

  replay.event("Heard · " + text);
  input.value = text;
  const acknowledgement = await runSimulationCommand("voice");
  if (input.value === text) input.blur();
  if (acknowledgement === null) return "";
  if (acknowledgement) return acknowledgement;
  if (preview) return readPlanAloud();

  return $("#interpretation").dataset.kind === "clarify" ? question : $("#event").textContent;
}

/** Step simulation physics at substeps <= 1/physicsHz with closed-loop agent supervision. */
function stepSimulation(dt) {
  if (preview || interpretation) return;

  const goalAgent = isGoalAgent();
  if (cruise && cruiseHazard(aircraft, obstacles)) {
    const insideCorridor = Math.max(Math.abs(aircraft.x), Math.abs(aircraft.z)) < 47;
    if (goalAgent && insideCorridor && !cruise.has("f") && aircraft.alt < 17) {
      cruise.add("r");
      note("Loop · Climbing clear of obstacle");
    } else {
      stop();
      const hazardWarning = "Holding short of an obstacle or boundary.";
      note(hazardWarning);
      chat.say(hazardWarning);
      return;
    }
  } else if (goalAgent && cruise?.has("r") && (cruise.has("w") || cruise.has("s") || cruise.has("a") || cruise.has("d"))) {
    // Release temporary cruise climb assist once lookahead obstacle clears.
    cruise.delete("r");
  }

  try {
    const settings = {
      bank: !cruise && $("#handling").value === "Bank",
      cruise: Boolean(cruise),
      wind: parseFloat($("#wind").value),
    };

    if (goalAgent && pendingSteps.length) {
      const loopUpdate = supervisor.tick(aircraft, pendingSteps, obstacles, dt);
      if (loopUpdate) note(loopUpdate);
    }

    while (dt > 1e-9) {
      const h = Math.min(dt, 1 / physicsHz);
      if (cruise && (aircraft.alt <= 0 || (cruise.has("f") && aircraft.alt < CRUISE_GROUND_CLEARANCE_M))) {
        stop();
        chat.say("Holding near the ground.");
        return;
      }

      const finishedPhysics = physics(aircraft, h, cruise || keys, pendingSteps, obstacles, settings);
      const activeKey = pendingSteps[0]?.[0];
      if (activeKey !== "motors" && activeKey !== "stabilize") windEst.update(aircraft, h);
      if (finishedPhysics) {
        lastSampleMs = 0;
        if (!pendingSteps.length && goalAgent) {
          const trimNote = supervisor.verifyCompletion(aircraft, pendingSteps, obstacles);
          if (trimNote) {
            note(trimNote);
            dt -= h;
            continue;
          }
        }
        if (!pendingSteps.length) reportState("completed");
        if (!pendingSteps.length && !lastNudge) {
          chat.say(aircraft.alt ? "Done. Holding here." : "Landed. Motors off.");
        }
        note(
          pendingSteps.length
            ? `Next · ${labels[pendingSteps[0][0]]}`
            : `Completed · ${aircraft.alt ? "Holding" : "Landed"}`,
        );
      }
      dt -= h;
    }
  } catch (error) {
    // A collision is a hard stop. Never resume with an unverified climb.
    cancel();
    brake(aircraft);
    lastNudge = undefined;
    chat.say(error.message);
    note(error.message);
  }
}

/** Return the active flight mode name and armed label for either Simulation or Flight test. */
function readFlightStateLabels() {
  if (!sim) {
    return {
      mode: modeName(status.mode),
      armed: status.armed == null ? "—" : status.armed ? "YES" : "No",
    };
  }

  return {
    mode: simulationMode(aircraft, {
      hasPlan: pendingSteps.length > 0,
      manual: keys.size > 0,
      bank: $("#handling").value === "Bank",
    }),
    armed: aircraft.armed ? "SIM" : "No",
  };
}

/** Resolve human-readable GPS fix label from live Pi status or simulator state. */
function resolveGpsLabel(telemetry) {
  if (sim) return "Virtual";
  if (status.gps) return "3D fix";
  if (telemetry.fix === 2) return "2D fix";
  return telemetry.fix === 0 ? "No GPS" : "No fix";
}

/** Resolve diagnostic note describing BATT_MONITOR parameter state or missing pack readings. */
function resolveBatteryNote(sample, voltage) {
  if (sim) return null;
  if (battMonitor === 0) return "Off (BATT_MONITOR=0)";
  if (battMonitor === 3 && sample.battery == null) return "Voltage only (no current)";

  const hasSys =
    Array.isArray(status.fresh_messages) &&
    status.fresh_messages.includes("SYS_STATUS");
  return hasSys && voltage == null ? "No pack / BATT_MONITOR=0" : null;
}

/** Assemble categorized telemetry sidebar sections from a unified sample record. */
function buildTelemetryGroups(sample) {
  const telemetry = status.telemetry || {};
  const rc = Array.isArray(telemetry.rc) ? telemetry.rc : [];
  const servo = Array.isArray(telemetry.servo) ? telemetry.servo : [];
  const fmtRc = (us) => (Number.isFinite(us) ? `${Math.round(us)} µs` : "—");
  const voltage = sample.voltage ?? telemetry.battery2_v;
  const current = telemetry.current_a ?? telemetry.battery2_a;
  const batteryNote = resolveBatteryNote(sample, voltage);

  return {
    Flight: {
      Mode: sample.mode,
      Armed: sample.armed,
      Altitude: formatMetric(sample.alt, " m"),
      "Ground speed": formatMetric(sample.speed, " m/s"),
      Climb: formatMetric(sample.climb, " m/s"),
      ...(!sim && Number.isFinite(telemetry.throttle)
        ? { Throttle: `${Math.round(telemetry.throttle)}%` }
        : {}),
    },
    Attitude: {
      Roll: formatMetric(sample.roll, "°"),
      Pitch: formatMetric(sample.pitch, "°"),
      Heading: formatMetric(sample.yaw, "°", 0),
    },
    Power: {
      ...(sim ? { "Est. throttle": formatMetric(sample.throttle, "%", 0) } : {}),
      Voltage: formatMetric(voltage, " V"),
      ...(!sim ? { Current: formatMetric(current, " A") } : {}),
      Battery: formatMetric(sample.battery, "%", 0),
      ...(!sim && Number.isFinite(telemetry.mah_used)
        ? { Used: `${Math.round(telemetry.mah_used)} mAh` }
        : {}),
      ...(!sim ? { "Board 5V": formatMetric(telemetry.board_v, " V", 2) } : {}),
      ...(!sim && Number.isFinite(telemetry.servo_v)
        ? { "Servo rail": formatMetric(telemetry.servo_v, " V", 2) }
        : {}),
      ...(batteryNote ? { Monitor: batteryNote } : {}),
    },
    Link: {
      Controller: sim ? "Virtual" : status.link || "—",
      Heartbeat: formatMetric(status.heartbeat_age, " s"),
      Camera: sim ? "Rendered" : img.hidden ? "Offline" : "Pi",
      ...(!sim && status.status_text ? { Notice: status.status_text } : {}),
      ...(!sim && Number.isFinite(telemetry.i2c_errors) && telemetry.i2c_errors > 0
        ? { "I2C errors": telemetry.i2c_errors }
        : {}),
    },
    Navigation: {
      GPS: resolveGpsLabel(telemetry),
      Satellites: sample.satellites ?? "—",
      ...(!sim
        ? {
            "From first fix":
              sample.x == null ? "—" : formatMetric(Math.hypot(sample.x, sample.z), " m"),
            "Loiter watch": drift.label ?? "Unavailable",
            ...(drift.view ? { "View check": drift.view } : {}),
            ...(Number.isFinite(sample.hdop) ? { HDOP: sample.hdop.toFixed(2) } : {}),
            ...(Number.isFinite(telemetry.rangefinder_m)
              ? { Rangefinder: formatMetric(telemetry.rangefinder_m, " m", 2) }
              : {}),
          }
        : {}),
      [sim ? "East" : "Latitude"]: sim ? formatMetric(sample.x, " m") : formatMetric(sample.latitude, "", 5),
      [sim ? "North" : "Longitude"]: sim ? formatMetric(-sample.z, " m") : formatMetric(sample.longitude, "", 5),
    },
    ...(!sim
      ? {
          Radio: {
            "Roll (Ch1)": fmtRc(rc[0]),
            "Pitch (Ch2)": fmtRc(rc[1]),
            "Throttle (Ch3)": fmtRc(rc[2]),
            "Yaw (Ch4)": fmtRc(rc[3]),
            ...(Number.isFinite(rc[4]) ? { "Mode (Ch5)": fmtRc(rc[4]) } : {}),
            ...(Number.isFinite(rc[5]) ? { "Aux (Ch6)": fmtRc(rc[5]) } : {}),
            ...(Number.isFinite(telemetry.rc_rssi) ? { Signal: telemetry.rc_rssi } : {}),
            ...(servo.length
              ? {
                  "Motors (1–4)":
                    `${servo.map((us) => (Number.isFinite(us) ? Math.round(us) : "—")).join(" · ")} µs`,
                }
              : {}),
          },
        }
      : {}),
  };
}

/** Populate the right-hand Telemetry panel DOM nodes from categorized groups. */
function renderMetrics(groups) {
  const panel = $("#metrics");
  panel.replaceChildren();

  for (const [sectionName, rows] of Object.entries(groups)) {
    const heading = document.createElement("strong");
    heading.textContent = sectionName.toUpperCase();
    panel.append(heading);

    for (const [label, value] of Object.entries(rows)) {
      const rowEl = document.createElement("div");
      const labelEl = document.createElement("span");
      labelEl.textContent = label;
      rowEl.append(labelEl, String(value));
      panel.append(rowEl);
    }
  }
}

/** Refresh HUD readouts, Loiter drift badge, telemetry samples, map, and charts. */
function refresh() {
  if (sim) {
    takeoffLand.textContent = aircraft.alt ? "Land" : "Take off";
    takeoffLand.disabled = Boolean(pendingSteps.length);
    input.placeholder = aircraft.alt
      ? "Turn right 30 degrees then fly forward 5 meters"
      : "Take off to 3 m, then fly forward 5 m";
  }

  const elapsed = (performance.now() - startedAtMs) / 1000;
  const sample = { ...readSample(aircraft, status, elapsed), ...readFlightStateLabels() };
  const groups = buildTelemetryGroups(sample);
  renderMetrics(groups);

  $("time").textContent = formatClock(elapsed);
  setText("hud", `${groups.Flight.Altitude}   /   ${groups.Flight["Ground speed"]}`);

  if (!sim) {
    const stale =
      performance.now() / 1000 - receivedAt + (status.heartbeat_age || 0) > 3;
    if (stale && drift.reference) {
      resetDrift();
      aircraft.drift = null;
    }
    driftBadge.hidden =
      stale || modeName(status.mode) !== "Loiter" || status.armed !== true;
    driftBadge.classList.toggle("alert", Boolean(drift.alarm));
    driftBadge.textContent =
      `Loiter · ${drift.reference ? `${formatMetric(drift.meters, " m")} offset` : drift.label}`;
  }

  const location = sim
    ? "North up"
    : `${groups.Navigation.Latitude}, ${groups.Navigation.Longitude}`;
  setText("fix", `${groups.Navigation.GPS} · ${location}`);

  appendSample(sample);
  map();
  plot();
}

/** Append one telemetry sample to bounded track, chart, and active recording buffers. */
function appendSample(sample) {
  if (sample.x != null || path.at(-1)?.x != null) {
    path.push(sample);
    if (path.length > MAX_TRACK_POINTS) path.shift();
  }

  const series = samplesByPage[page];
  series.push(sample);
  if (series.length > MAX_CHART_SAMPLES) series.shift();

  const camera = sim ? $("#cam canvas") : img.hidden ? null : img;
  replay.sample(sample, camera);
}

/** Resize and HiDPI-scale a 2D canvas element inside container selector `id`. */
function setupCanvas2d(id) {
  const element = $(`${id} canvas`);
  const width = element.clientWidth;
  const height = element.clientHeight;
  element.width = width * 2;
  element.height = height * 2;

  const ctx = element.getContext("2d");
  ctx.scale(2, 2);
  ctx.font = "11px monospace";
  return [ctx, width, height];
}

/** Draw the 2D GPS/local map, obstacles, Loiter fence, breadcrumbs, preview route, and copter icon. */
function map(view) {
  const {
    point: mapPoint,
    track: trackPoints,
    planned: plannedTrack,
    level: mapZoom,
    virtual: isVirtual,
    blocks: mapObstacles,
  } = view || {
    point: aircraft,
    track: path,
    level: zoom,
    virtual: sim,
    blocks: obstacles,
  };

  const [ctx, width, height] = setupCanvas2d(view ? "#track" : "#map");
  const pxPerMeter = (Math.min(width, height) * mapZoom) / 62;
  if (!view) setText("scale", formatMetric(10 / mapZoom, " m", mapZoom > 10 ? 2 : 1));

  ctx.fillStyle = isVirtual ? "#485739" : "#18232a";
  ctx.fillRect(0, 0, width, height);

  const { dx, dz, local } = basemap(ctx, width, height, pxPerMeter, mapPoint, isVirtual, () => map(view));
  const hasIndoorPreview = !view && !isVirtual && mapPoint.x == null && (controls.route || controls.shadow);
  if (mapPoint.x == null && !hasIndoorPreview) {
    if (!view) setText("scale", "No fix");
    ctx.fillStyle = "#10161cee";
    ctx.fillRect(width / 2 - 90, height / 2 - 18, 180, 28);
    ctx.fillStyle = "#fff";
    ctx.fillText("Waiting for GPS position", width / 2 - 78, height / 2);
    return;
  }

  const drawPoint = mapPoint.x != null ? mapPoint : { x: 0, z: 0, yaw: null };
  const originX = width / 2 + dx - drawPoint.x * pxPerMeter;
  const originY = height / 2 + dz - drawPoint.z * pxPerMeter;

  if (isVirtual && local) {
    ctx.save();
    ctx.translate(originX, originY);
    ctx.scale(pxPerMeter, pxPerMeter);
    ctx.fillStyle = "#676a66";
    ctx.fillRect(-4.5, -75, 9, 150);

    for (const [ox, oz, halfW, halfD] of mapObstacles) {
      ctx.fillStyle = halfW > 5 ? "#adb2b2" : "#243e25";
      if (halfW > 5) {
        ctx.fillRect(ox - halfW, oz - halfD, 2 * halfW, 2 * halfD);
        ctx.fillStyle = "#747e81";
        ctx.fillRect(ox - 0.15, oz - halfD, 0.3, 2 * halfD);
      } else {
        ctx.beginPath();
        ctx.arc(ox, oz, halfW, 0, 7);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  const gridSpacing = (pxPerMeter * 10) / mapZoom;
  if (local && gridSpacing > 0) {
    ctx.strokeStyle = "#ffffff20";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let gx = gridStart(originX, gridSpacing); gx < width; gx += gridSpacing) {
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, height);
    }
    for (let gy = gridStart(originY, gridSpacing); gy < height; gy += gridSpacing) {
      ctx.moveTo(0, gy);
      ctx.lineTo(width, gy);
    }
    ctx.stroke();
  }

  if (!isVirtual) {
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(originX - 4, originY - 4, 8, 8);
    ctx.fillStyle = "#fff";
    ctx.fillText("First fix", originX + 8, originY - 9);
  }

  if (!view && !isVirtual && drift.reference) {
    ctx.save();
    ctx.strokeStyle = drift.alarm ? "#ff6653" : "#45ebdb";
    ctx.lineWidth = 2;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.arc(
      originX + drift.reference.x * pxPerMeter,
      originY + drift.reference.z * pxPerMeter,
      warningRadius * pxPerMeter,
      0,
      Math.PI * 2,
    );
    ctx.stroke();
    ctx.restore();
  }

  ctx.strokeStyle = "#ff9517";
  ctx.lineWidth = 3;
  ctx.beginPath();
  let startGap = true;
  let prevTime;
  for (const sample of trackPoints) {
    if (sample.x == null) {
      startGap = true;
      continue;
    }
    ctx[startGap || sample.time - prevTime > 1 ? "moveTo" : "lineTo"](
      width / 2 + dx + (sample.x - drawPoint.x) * pxPerMeter,
      height / 2 + dz + (sample.z - drawPoint.z) * pxPerMeter,
    );
    startGap = false;
    prevTime = sample.time;
  }
  ctx.stroke();

  const proposedPath = view ? plannedTrack : isVirtual ? forecast?.path : controls.route;
  if (proposedPath?.length) {
    ctx.save();
    ctx.strokeStyle = "#2efaff";
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    let penDown = false;
    for (const waypoint of proposedPath) {
      if (!Number.isFinite(waypoint?.x) || !Number.isFinite(waypoint?.z)) {
        penDown = false;
        continue;
      }
      const px = width / 2 + dx + (waypoint.x - drawPoint.x) * pxPerMeter;
      const py = height / 2 + dz + (waypoint.z - drawPoint.z) * pxPerMeter;
      if (penDown) ctx.lineTo(px, py);
      else ctx.moveTo(px, py);
      penDown = true;
    }
    ctx.stroke();
    ctx.restore();
  }

  const shadow = !view && !isVirtual ? controls.shadow : null;
  if (shadow) {
    ctx.save();
    if (shadow.trail?.length > 1) {
      ctx.strokeStyle = "#a855f7";
      ctx.lineWidth = 2;
      ctx.beginPath();
      shadow.trail.forEach((pt, idx) => {
        const sx = width / 2 + dx + (pt.x - drawPoint.x) * pxPerMeter;
        const sy = height / 2 + dz + (pt.z - drawPoint.z) * pxPerMeter;
        idx === 0 ? ctx.moveTo(sx, sy) : ctx.lineTo(sx, sy);
      });
      ctx.stroke();
    }

    const sx = width / 2 + dx + (shadow.x - drawPoint.x) * pxPerMeter;
    const sy = height / 2 + dz + (shadow.z - drawPoint.z) * pxPerMeter;
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(((shadow.yaw || 0) * Math.PI) / 180);
    ctx.strokeStyle = "#2efaff";
    ctx.fillStyle = "#a855f7aa";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, -11);
    ctx.lineTo(7, 8);
    ctx.lineTo(0, 5);
    ctx.lineTo(-7, 8);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = "#67e8f9";
    ctx.fillText(`SHADOW · ${shadow.alt.toFixed(1)} m`, sx + 12, sy - 6);
    ctx.restore();
  }

  ctx.fillStyle = "white";
  ctx.fillText("▲ N", 14, 22);
  if (hasIndoorPreview) {
    ctx.fillText("LOCAL PREVIEW (NO GPS FIX)", 14, 38);
  }
  ctx.fillRect(width - (pxPerMeter * 10) / mapZoom - 12, height - 18, (pxPerMeter * 10) / mapZoom, 2);

  if (mapPoint.x == null) return;

  ctx.translate(width / 2 + dx, height / 2 + dz);
  ctx.rotate(((mapPoint.yaw || 0) * Math.PI) / 180);
  ctx.fillStyle = "#369aff55";
  ctx.beginPath();
  ctx.arc(0, 0, 13, 0, 7);
  ctx.fill();

  ctx.strokeStyle = "white";
  ctx.lineWidth = 2;
  ctx.fillStyle = "#168bff";
  ctx.beginPath();
  if (mapPoint.yaw == null) {
    ctx.arc(0, 0, 7, 0, 7);
  } else {
    ctx.moveTo(0, -12);
    ctx.lineTo(8, 9);
    ctx.lineTo(0, 6);
    ctx.lineTo(-8, 9);
    ctx.closePath();
  }
  ctx.fill();
  ctx.stroke();
}

/** Render the scrolling Roll/Pitch and Altitude/Speed Flight recorder oscilloscope panels. */
function plot() {
  const [ctx, width, height] = setupCanvas2d("#plot");
  const windowSeconds = parseInt($("#rec select").value);
  const series = paused ? frozen : samplesByPage[page];
  const end = Math.max(windowSeconds, series.at(-1)?.time || 0);
  const visibleSamples = series.slice(-700).filter((item) => item.time >= end - windowSeconds);
  const plotWidth = width - 68;
  const panelHeight = (height - 56) / 2;
  const bodyStyle = getComputedStyle(document.body);

  for (let panelIndex = 0; panelIndex < 2; panelIndex++) {
    const topY = 20 + panelIndex * (panelHeight + 12);
    const range = panelIndex
      ? Math.max(
          5,
          ...visibleSamples.map((item) => Math.ceil(item.alt || 0)),
          ...visibleSamples.map((item) => Math.ceil(item.speed || 0)),
        )
      : Math.max(
          15,
          ...visibleSamples.map((item) =>
            Math.ceil(Math.max(Math.abs(item.roll || 0), Math.abs(item.pitch || 0))),
          ),
        );

    ctx.strokeStyle = bodyStyle.getPropertyValue("--line");
    ctx.fillStyle = bodyStyle.getPropertyValue("--mut");
    ctx.lineWidth = 0.7;

    for (let col = 0; col <= 24; col++) {
      const gx = 45 + (col * plotWidth) / 24;
      ctx.beginPath();
      ctx.moveTo(gx, topY);
      ctx.lineTo(gx, topY + panelHeight);
      ctx.stroke();
      if (panelIndex && col % 6 === 0) {
        ctx.fillText(formatClock(end - windowSeconds + (col * windowSeconds) / 24), gx - 16, height - 6);
      }
    }

    for (let rowIdx = 0; rowIdx <= 4; rowIdx++) {
      const gy = topY + (rowIdx * panelHeight) / 4;
      ctx.beginPath();
      ctx.moveTo(45, gy);
      ctx.lineTo(width - 23, gy);
      ctx.stroke();
      if (rowIdx % 2 === 0) {
        ctx.fillText((range * (1 - rowIdx / (panelIndex ? 4 : 2))).toFixed(1), 5, gy + 4);
      }
    }

    const keysForPanel = panelIndex ? ["alt", "speed"] : ["roll", "pitch"];
    const labelsForPanel = panelIndex ? ["Altitude (m)", "Speed (m/s)"] : ["Roll (°)", "Pitch (°)"];

    keysForPanel.forEach((key, seriesIdx) => {
      ctx.strokeStyle = ctx.fillStyle = seriesIdx ? "#ff9226" : "#00c8ca";
      ctx.fillText(labelsForPanel[seriesIdx], 50 + seriesIdx * 116, topY - 3);
      ctx.beginPath();

      let penDown = false;
      for (const sample of visibleSamples) {
        if (!Number.isFinite(sample[key])) {
          penDown = false;
          continue;
        }
        const px = 45 + ((sample.time - end + windowSeconds) * plotWidth) / windowSeconds;
        const py = topY + panelHeight * (panelIndex ? 1 - sample[key] / range : 0.5 - sample[key] / range / 2);
        penDown ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
        penDown = true;
      }

      ctx.lineWidth = 1.7;
      ctx.stroke();
    });
  }
}

/** Download a text CSV or JSON blob as an `F450-*` attachment. */
function save(name, contents) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([contents]));
  link.download = `F450-${name}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), SAVE_REVOKE_DELAY_MS);
}

/** Drive simulation stepping, 10 Hz HUD/chart sampling, and Three.js rendering per animation frame. */
function animateFrame(now) {
  if (page !== "logs") {
    const dt = now > lastFrameMs ? Math.min(MAX_TICK_DT_SECONDS, (now - lastFrameMs) / 1000) : 0;
    if (sim && dt > 0) {
      stepSimulation(dt);
    } else if (!sim && ready && dt > 0 && controls.tickShadow(dt)) {
      map();
    }
    if (now - lastSampleMs >= SAMPLE_REFRESH_MS) {
      refresh();
      lastSampleMs = now;
    }
    if (ready && !interpretation) {
      render(aircraft, path, preview && forecast?.path ? { points: forecast.path, ok: true } : null);
      if (sim && !document.hidden && now-lastScan>=350) scanScene(now);
    }
  }
  lastFrameMs = now;
  requestAnimationFrame(animateFrame);
}

/** Map keyboard navigation keys to simulator manual flight opcodes. */
const mapKeyCommand = (ev) => ({ ArrowUp: "r", ArrowDown: "f" }[ev.key] || ev.key.toLowerCase());

const editor = typing(input, {
  goalMode: isGoalAgent,
  grounded: () => !aircraft?.alt,
  question: () => question,
  previewPlan(draft) {
    if (isGoalAgent() && !question && !preview) {
      const resolved = resolveGoalCommand(
        draft,
        aircraft,
        obstacles,
        visibleBuildings(),
        parse,
        { recent: awareness.recent(aircraft) },
      );
      if (resolved?.steps?.length) return resolved.steps;
    }
    return parse(draft);
  },
  onFocus() {
    keys.clear();
  },
  onEdit() {
    chat.close();
    if (interpretation) {
      abortInterpretation();
      setText("event", "Draft changed · Send again");
    }
    if (preview) {
      cancel();
      setText("event", "Plan changed · Send again");
    }
  },
  submit: runSimulationCommand,
});

$("dialog").insertAdjacentHTML(
  "beforeend",
  "<p>Goal agent solves prerequisites automatically (taking off if grounded, routing around hangars and trees with A*, and replanning around drift or obstacles) using a local language model. Try “visit hangar 2”, “fly to 15 -20 at 12 m”, “inspect nearest building and land”, or “patrol hangars”. Switch to Strict steps to verify explicit step errors.</p><p>Try “keep going forward”, “stop”, “what do you see?” or “take off and circle the building then land”. Hands-free listens between replies. The Mac relay uses local Whisper. Other hosts use browser speech services. Say “status”, “repeat”, “run plan”, “stop” or “stop listening”. Esc stops both flight and voice.</p><p>Press / to type. Enter runs one or two actions. Long Strict plans wait for review. Goal agent runs in simulation unless you request a preview. Start with “preview” to review any request, and Esc stops. ↑ in an empty box recalls a previous plan. Optional Ollama on localhost can translate unfamiliar phrasing.</p><p>Assisted brakes on release. Bank levels out and coasts. Wind blows east. Preview pauses simulation while you review the path. Try “take off to 3 m, fly forward 3 meters, fly backwards 6 meters, then spin 180 degrees and fly up 6 meters”, “hover for 5 seconds” or “return home then land”.</p>",
);

$("#cam").insertAdjacentHTML(
  "beforeend",
  '<div id="conditions"><select id="agent" aria-label="Agent mode" title="Goal agent solves takeoff prerequisites and obstacle detours with local AI; Strict checks explicit steps"><option value="goal" selected>Goal agent</option><option value="strict">Strict steps</option></select><select id="handling" title="Assisted velocity hold or manual bank with automatic altitude hold"><option>Assisted</option><option>Bank</option></select><select id="wind" title="Wind toward east"><option value="0">Calm</option><option value="2">2 m/s E</option><option value="5">5 m/s E</option></select><select id="tilt" aria-label="Camera tilt" title="Camera tilt relative to airframe"><option value="12">Up 12°</option><option value="0">Level</option><option value="-18" selected>Down 18°</option><option value="-45">Belly 45°</option><option value="-90">Belly 90°</option></select></div>',
);

$("#tilt").onchange = () => {
  $("#tilt").blur();
  note(`Camera tilt · ${$("#tilt").value}°`);
};
for (const id of ["#handling", "#wind", "#agent"]) {
  $(id).addEventListener("change", () => {
    if (id === "#agent") {
      stop();
      const peer = $("#benchAgent");
      if (peer) peer.value = $("#agent").value;
    }
    else if (preview || interpretation) cancel();
    $(id).blur();
  });
}
$("#agent").onchange = () =>
  note(
    isGoalAgent()
      ? "Goal agent · Auto-takeoff, A* obstacle routing & feedback loop"
      : "Strict steps · Explicit instruction validation only",
  );
$("#handling").onchange = () =>
  note(
    $("#handling").value === "Bank"
      ? "Bank · Release to level, countersteer to brake"
      : "Assisted · Release to brake",
  );
$("#wind").onchange = () => note(`East wind · ${$("#wind").value} m/s`);

driftBadge.onclick = () => {
  resetDrift();
  note("Display reference cleared · Controller unchanged");
};

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    chat.close();
    if (cruise) stop();
  }
  if (page !== "flight") return;
  if (document.hidden) {
    clearTimeout(pollTimer);
    pollTimer = null;
    img.hidden = true;
    img.removeAttribute("src");
  } else {
    pollStatus(pageGeneration);
  }
});

window.addEventListener("checker-status", ({detail}) => {
  if (page !== "flight" || document.hidden || !document.querySelector("#health")) return;
  try {
    applyLiveStatus(detail);
  } catch (error) {
    console.error(error);
    navigator.sendBeacon("/view/render");
    setText("state", "Dashboard display error");
  }
});
window.addEventListener("retry-video", () => {
  if (page !== "flight" || document.hidden || !status.check_only) return;
  streamRetryAt = performance.now() + 300;
  showCameraOffline();
  setText("offline", "Video stalled · reconnecting…");
});
img.onerror = () => {
  if (page === "flight") {
    streamRetryAt = performance.now() + STREAM_RETRY_DELAY_MS;
    showCameraOffline();
  }
};
img.onload = () => {
  if (page === "flight") {
    img.hidden = false;
    $("#offline").hidden = true;
    setText("feed", `${img.naturalWidth} × ${img.naturalHeight}`);
  }
};
setInterval(() => {
  if (ready && page === "flight" && !img.hidden && !document.hidden) estimate(img);
}, DEPTH_ESTIMATE_INTERVAL_MS);

/** Read telemetry parameter table from the Pi controller without changing settings. */
bench.onclick = async () => {
  if (page !== "flight" || reading || bench.disabled) return;
  const id = pageGeneration;
  reading = true;
  controls.reading(true);

  try {
    let start = true;
    const deadline = Date.now() + PARAM_READ_TIMEOUT_MS;
    while (id === pageGeneration && Date.now() < deadline) {
      const response = await fetch("/api/parameters", {
        method: start ? "POST" : "GET",
        headers: { "X-Farm-Action": "read-parameters" },
        cache: "no-store",
        signal: AbortSignal.timeout(PARAM_REQUEST_TIMEOUT_MS),
      });
      const data = await response.json();
      if (id !== pageGeneration) return;
      if (!response.ok || data.error) throw Error(data.error || "Read failed");

      if (data.state === "complete") {
        const monitorParam = data.rows.find((row) => row.name === "BATT_MONITOR");
        battMonitor = monitorParam ? monitorParam.value : null;
        const audit = auditParameters(data.rows);
        const flags = data.rows
          .filter((row) => PARAM_SUMMARY_NAMES.includes(row.name))
          .map((row) => `${row.name}=${row.value}`);
        const fixHint = audit.remediations.length ? `Quick fixes: ${audit.remediations.join(" · ")}` : "";
        note([loiterAssignments(data.rows), audit.summary, fixHint, `${data.received} parameters`, ...flags].filter(Boolean).join(" · "));
        return;
      }

      if (data.state !== "reading") throw Error(`Read stopped · ${data.state}`);
      start = false;
      setText("event", `Reading controller · ${data.received} / ${data.count ?? "…"}`);
      await new Promise((resolve) => setTimeout(resolve, PARAM_POLL_INTERVAL_MS));
    }
    if (id === pageGeneration) note("Controller read timed out");
  } catch (error) {
    if (id === pageGeneration) note(error.message);
  } finally {
    reading = false;
    controls.reading(false);
  }
};

$("#connect").onclick = async () => {
  try {
    const response = await fetch("/api/connect", {
      method: "POST",
      headers: { "X-Farm-Action": "connect" },
    });
    const data = await response.json();
    if (page === "flight") {
      note(data.error || data.message || data.link || "Check FarmDrone Wi-Fi");
    }
  } catch {
    note("Connection failed");
  }
};

$("#go").onclick = runSimulationCommand;
$("#stop").onclick = () => {
  stop();
  chat.say("Stopped.");
};
$("#keys").onclick = () => $("dialog").showModal();

const takeoffLand = $("#ground");
takeoffLand.onclick = () => {
  if (!sim || pendingSteps.length) return;
  cancel();
  input.value = aircraft.alt ? "preview land" : "preview take off to 1 m";
  input.focus();
  runSimulationCommand();
};

$("#reset").onclick = () => {
  chat.close();
  stop();
  resetPageState();
  samplesByPage.simulation = [];
  note(READY_ON_PAD);
  refresh();
};

$("#theme").onclick = () => document.body.classList.toggle("light");
$("#plus").onclick = () => (zoom = Math.min(8, zoom * 1.5));
$("#minus").onclick = () => (zoom = Math.max(0.001, zoom / 1.5));
$("#pause").onclick = () => {
  paused = !paused;
  frozen = samplesByPage[page].slice();
  setText("pause", paused ? "▶ Resume" : "Ⅱ Pause");
};
$("#save").onclick = () => save(`${page}.csv`, liveCsv(samplesByPage[page]));

talk.onclick = () => {
  talk.blur();
  if (chat.active) {
    if (cruise) stop();
    if (interpretation) cancel();
    return chat.close("Hands-free off");
  }
  if (!sim || interpretation) return note("Finish the current request first");

  input.blur();
  keys.clear();
  const promptBody = preview
    ? readPlanAloud()
    : question ||
      `${simulatorStatusReport()} Goal plans fly immediately in simulation. Say preview first to review. Say fly up for one meter or go forward for half a meter. Say stop listening to turn me off.`;
  chat.open(`Simulator here. ${promptBody}`);
};

onkeydown = (ev) => {
  if (
    !sim ||
    $("dialog").open ||
    ev.metaKey ||
    ev.ctrlKey ||
    ev.altKey ||
    ev.isComposing ||
    ev.keyCode === 229
  ) {
    return;
  }

  const keyCode = mapKeyCommand(ev);
  if (keyCode === "escape") {
    chat.close();
    if (ev.repeat) return;
    stop();
    input.blur();
    return;
  }

  if (ev.target.tagName === "SELECT" && ev.key.startsWith("Arrow")) return;
  if (ev.target === input) return;

  if (keyCode === "/" && !ev.repeat) {
    ev.preventDefault();
    input.focus();
    return;
  }

  if (keyCode === "enter" && preview && ev.target === document.body) {
    ev.preventDefault();
    if (!ev.repeat) runSimulationCommand();
    return;
  }

  if (keyCode === " ") {
    chat.close();
    ev.preventDefault();
    stop();
    return;
  }

  if (keyCode.length === 1 && "wasdqerf".includes(keyCode)) {
    chat.close();
    ev.preventDefault();
    if (ev.repeat) return;
    if (cruise || pendingSteps.length || preview || interpretation) stop();
    if (!aircraft.alt) {
      note(READY_ON_PAD);
      return;
    }
    keys.add(keyCode);
    note(`Manual · ${labels[keyCode]}`);
  }
};

onkeyup = (ev) => {
  keys.delete(mapKeyCommand(ev));
};

onblur = () => {
  chat.close();
  if (sim && (cruise || pendingSteps.length || keys.size || interpretation)) stop();
};

onhashchange = handleRouteChange;
handleRouteChange();
requestAnimationFrame(animateFrame);

"use strict";

const SITL_WS_URL = "ws://127.0.0.1:18745/flight";
const CONTROL_SEND_INTERVAL_MS = 50;
const MAX_WS_BUFFERED_BYTES = 2048;
const MAX_TRAIL_POINTS = 3500;
const LOITER_CUSTOM_MODE = 5;
const MIN_GPS_FIX = 3;
const FRAME_STEP_MS = 30;
const POSITION_SMOOTHING = 0.5;
const MAX_ELEVATION_PX = 38;

const page = "Fly";
const mode = "";
const aerial = new Image();

let mapView;
let home;
let info;
let ws;
let action = "";
let zoomLevel = 1;
let following = false;
let path = [];
let lastFrame = 0;
let previousPhase;
let position = [0, 0, 0];
let launch;
let planner,
  follow,
  receivedAt = 0;
let route = [];
let benchPanel;
let cameraGate,
  cameraWorker,
  cameraFailed = false;
const visionButton = $("#visionToggle"),
  feed = $("#visionFeed"),
  visionStatus = $("#visionStatus");
feed.style.cssText =
  "position:static;width:100%;height:auto;pointer-events:none";
Promise.all([import("./sitl-vision.mjs"), import("./camera-bench.mjs")]).then(
  ([module, bench]) => {
    benchPanel = bench.mountBench();
    cameraGate = module.cameraGate;
    visionButton.disabled = false;
  },
);
let gate = null;
function stopCamera(message) {
  benchPanel?.stop();
  cameraWorker?.terminate();
  cameraWorker = null;
  gate = null;
  feed.hidden = true;
  feed.width = 294;
  visionStatus.textContent = message;
  visionButton.textContent = "Use Pi camera in SITL";
}
function visionFault(message) {
  if (follow) cameraFailed = true;
  stopCamera(message);
  // Require an explicit choice before allowing another camera-free goal.
  gate = cameraGate();
  visionButton.textContent = "Disable camera requirement";
}
visionButton.onclick = () => {
  if (follow) return;
  if (gate) return stopCamera("Camera off · simulation only");
  gate = cameraGate();
  benchPanel.start();
  visionButton.textContent = "Stop Pi camera";
  visionStatus.textContent = "Loading local depth model…";
  const worker = (cameraWorker = new Worker("/static/sitl-vision-worker.mjs", {
    type: "module",
  }));
  worker.onerror = () => {
    if (worker === cameraWorker) visionFault("Depth worker failed");
  };
  worker.onmessage = ({ data }) => {
    if (worker !== cameraWorker) {
      data.image?.close();
      return;
    }
    if (data.error) return visionFault(data.error);
    const at = data.at - performance.timeOrigin;
    gate.push(data.detected, at);
    benchPanel.frame(data, at);
    feed.hidden = false;
    const ctx = feed.getContext("2d");
    ctx.drawImage(data.image, 0, 0, 294, 168);
    data.image.close();
    ctx.strokeStyle = gate.active ? "#ff7962" : "#f9e797";
    ctx.lineWidth = 2;
    ctx.strokeRect(103, 37, 88, 79);
    visionStatus.textContent =
      (gate.active
        ? "Foreground detected"
        : data.detected
          ? "Checking foreground"
          : "Monitoring") +
      " · " +
      Math.round(data.score * 100) +
      "% center · " +
      Math.round(data.elapsed) +
      " ms · relative only";
    if (!follow) gate.consume();
  };
};
window.addEventListener("pagehide", () => stopCamera("Camera off"));
let boxes = [],
  mapToLocal,
  leg,
  noticeUntil = 0;
function addBlock(x, z) {
  if (
    !follow ||
    !info?.xyz ||
    info.phase !== "Manual" ||
    !leg ||
    leg.kind === "land"
  )
    return;
  if (boxes.length >= 12 || Math.hypot(x - info.xyz[0], z - info.xyz[1]) < 5) {
    noticeUntil = performance.now() + 1800;
    $("#obstacleStatus").textContent =
      "Place obstacles 5 m away or farther · maximum 12";
    return;
  }
  boxes.push([x + planner.launch.x, z + planner.launch.z, 1.5, 1.5, 25]);
}
$("#map").onclick = (event) => {
  if (mapToLocal) addBlock(...mapToLocal(event.offsetX, event.offsetY));
};
$("#blockLeg").onclick = () => {
  if (leg && info?.xyz)
    addBlock((leg.x + info.xyz[0]) / 2, (leg.z + info.xyz[1]) / 2);
};
$("#clearBlocks").onclick = () => {
  boxes = [];
};
const goalState = $("#goalState");
let sharedSkills;
Promise.all([import("./sitl-goal.mjs"), import("./fpv/skill-memory.mjs")])
  .then(async ([module, memory]) => {
    sharedSkills = memory.skillLibrary();
    await sharedSkills.sync();
    planner = module;
  })
  .catch((error) => {
    goalState.textContent = error.message;
  });

function stopGoal(message) {
  follow = null;
  visionButton.disabled = !cameraGate;
  route = [];
  leg = null;
  $("#obstacleTools").hidden = true;
  goalState.textContent = message;
  $("#stopGoal").hidden = true;
}

let compilingGoal = false;
$("#runGoal").onclick = async () => {
  if (
    compilingGoal ||
    follow ||
    !planner ||
    (gate && !gate.clear(performance.now())) ||
    info?.phase !== "Ready" ||
    !info.fresh ||
    info.armed
  )
    return;
  compilingGoal = true;
  $("#runGoal").disabled = true;
  goalState.textContent = "Planning goal…";
  try {
    boxes = [];
    leg = null;
    noticeUntil = 0;
    const compiled = planner.compileNaturalGoal
      ? await planner.compileNaturalGoal($("#goalText").value, info.yaw, {skills: sharedSkills})
      : { mission: planner.compileGoal($("#goalText").value, info.yaw) };
    if (info?.phase !== "Ready" || info.armed) return;
    route = compiled.mission;
    follow = planner.followGoal(route, performance.now(), {mode: $("#navigationMode").value});
    cameraFailed = false;
    visionButton.disabled = true;
    clearInput();
    action = "takeoff";
    $("#stopGoal").hidden = false;
    $("#obstacleTools").hidden = false;
    goalState.textContent = "Starting goal";
  } catch (error) {
    route = [];
    stopGoal(error.message);
  } finally {
    compilingGoal = false;
  }
};
$("#stopGoal").onclick = () => {
  stopGoal("Cancelled · landing");
  action = "land";
};

const STATUS_LABELS = {
  Starting: "Calibrating",
  Ready: "On ground",
  Preflight: "Preflight checks",
  Climbing: "Taking off",
  Demo: "Demo circuit",
  Manual: "Manual flight",
  Landing: "Landing",
};

const PHASE_HINTS = {
  Ready:
    "Fly a short circuit with automatic landing, or take off and steer with the keys below.",
  Preflight: "Waiting for the simulated flight controller.",
  Climbing: "Climbing to a hover over the launch point.",
  Demo: "Flying four legs, then landing. Press any movement key to take control.",
  Manual: "Hold a key to move. Release to brake and hover.",
  Landing: "Descending to the ground. Waiting for disarm.",
};

/** Apply incoming SITL telemetry packet to HUD readouts, buttons, and smoothed flight path. */
function update(snapshot) {
  if (snapshot.xyz) {
    if (
      !launch ||
      (snapshot.phase === "Preflight" && previousPhase !== "Preflight")
    ) {
      launch = snapshot.xyz.slice(0, 2);
    }
    snapshot.xyz = [
      snapshot.xyz[0] - launch[0],
      snapshot.xyz[1] - launch[1],
      snapshot.xyz[2],
    ];
  }

  receivedAt = performance.now();
  info = snapshot;
  visionButton.disabled = !!follow || !!info.armed || !cameraGate;
  $("#runGoal").disabled =
    !planner ||
    !!follow ||
    !info.fresh ||
    (gate && !gate.clear(performance.now())) ||
    info.phase !== "Ready" ||
    info.armed ||
    info.mode !== 5;
  if (!$("#runGoal").disabled && goalState.textContent === "Waiting for SITL")
    goalState.textContent = "Ready · virtual flight only";
  const phase = snapshot.phase;
  if (phase === "Preflight" && previousPhase !== phase) path = [];
  previousPhase = phase;

  sim.active = phase === "Demo" || phase === "Manual";
  sim.phase = sim.active ? "manual" : "setup";
  $("#phase").textContent = snapshot.online
    ? STATUS_LABELS[phase] || phase
    : "Waiting for SITL";
  $("#help").textContent =
    PHASE_HINTS[phase] ||
    "Waiting for the virtual GPS and position estimate. A cold start can take a minute.";
  $("#note").textContent =
    `${snapshot.gps >= MIN_GPS_FIX ? "Virtual GPS fixed" : "Waiting for GPS"} · ${snapshot.note || "Starting"}`;

  for (const el of [$("#demo"), $("#takeoff")]) {
    el.hidden = snapshot.armed;
    el.disabled =
      !!follow ||
      !snapshot.online ||
      phase !== "Ready" ||
      snapshot.mode !== LOITER_CUSTOM_MODE;
  }

  $("#edit").disabled = !!follow || snapshot.armed;
  $("#land").hidden = !snapshot.armed;
  $("#land").disabled = phase === "Landing";
  $("#hold").hidden = !sim.active;
  $("#hold").textContent = phase === "Demo" ? "Take control" : "Hold position";

  for (const button of $$(".keys button")) {
    button.disabled = !sim.active;
    const id = button.dataset.do.split(":")[1];
    button.classList.toggle(
      "pressed",
      [...keyboard.values(), ...pointers.values()].includes(id),
    );
  }

  if (!snapshot.xyz) return;

  const [x, y, z] = snapshot.xyz;
  const end = path.at(-1);
  if (snapshot.armed && (!end || Math.hypot(x - end[0], y - end[1]) > 0.08)) {
    path.push([x, y]);
  }
  if (path.length > MAX_TRAIL_POINTS) path.shift();

  $("#height").textContent = `${(snapshot.armed ? z : 0).toFixed(2)} m`;
  $("#speed").textContent = `${snapshot.speed.toFixed(1)} m/s`;
  $("#yaw").textContent = `${Math.round(snapshot.yaw) % 360}°`;
  $("#distance").textContent = `${Math.hypot(x, y).toFixed(1)} m`;
}

/** Open or replace the WebSocket link to the local ArduCopter SITL relay. */
let clockOffset = 0;
async function connect() {
  if (ws) ws.close();
  try {
    const start = performance.now();
    const response = await fetch("/clock", {cache: "no-store", signal: AbortSignal.timeout(2000)});
    const {ms} = await response.json();
    const elapsed = performance.now() - start;
    if (!Number.isFinite(ms) || elapsed > 200) throw Error();
    clockOffset = ms + elapsed / 2 - performance.now();
  } catch {
    $("#phase").textContent = "Simulator clock unavailable";
    $("#reconnect").hidden = false;
    return;
  }
  const link = (ws = new WebSocket(SITL_WS_URL));
  $("#reconnect").hidden = true;
  let error = "";

  link.onmessage = (event) => {
    if (ws !== link) return;
    const data = JSON.parse(event.data);
    if (data.error) error = data.error;
    else update(data);
  };

  link.onclose = () => {
    if (ws !== link) return;
    clearInput();
    action = "";
    sim.active = false;
    $("#phase").textContent = error || "Simulator offline";
    $("#help").textContent = "Reconnect to see current simulator status.";
    for (const el of $$("button", $("#side"))) el.disabled = true;
    $("#reconnect").hidden = false;
    $("#reconnect").disabled = false;
    if (follow) {
      if (gate) visionFault("Simulator connection lost");
      stopGoal("Stopped · connection lost");
    }
    info = null;
  };
}

/** Draw the 2D copter airframe icon and rotating rotors over the aerial base image. */
function drawVirtualDrone(ctx, sx, sy, x, y, z, timeMs) {
  ctx.save();
  ctx.translate(sx(x), sy(y));

  const elevation = Math.min(MAX_ELEVATION_PX, z * 7);
  ctx.fillStyle = "#101b1690";
  ctx.beginPath();
  ctx.ellipse(4, 3, 16, 10, 0, 0, 7);
  ctx.fill();

  ctx.translate(0, -elevation);
  ctx.rotate(((info?.yaw || 0) * Math.PI) / 180);
  ctx.lineWidth = 5;
  ctx.strokeStyle = "#172721";
  ctx.beginPath();
  ctx.moveTo(-14, -14);
  ctx.lineTo(14, 14);
  ctx.moveTo(-14, 14);
  ctx.lineTo(14, -14);
  ctx.stroke();

  for (const ix of [-1, 1]) {
    for (const iy of [-1, 1]) {
      ctx.save();
      ctx.translate(ix * 14, iy * 14);
      ctx.rotate(info?.armed ? timeMs * 0.046 * ix * iy : 0.6 * ix * iy);
      ctx.beginPath();
      ctx.arc(0, 0, 10, 0, 7);
      ctx.fillStyle = info?.armed ? "#ffffff77" : "#20282366";
      ctx.fill();
      ctx.lineWidth = 1.3;
      ctx.strokeStyle = "#ffffffe0";
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(-9, 0);
      ctx.lineTo(9, 0);
      ctx.strokeStyle = "#172721";
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    }
  }

  ctx.fillStyle = "#e4a438";
  ctx.strokeStyle = "white";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, -17);
  ctx.lineTo(9, 10);
  ctx.lineTo(0, 6);
  ctx.lineTo(-9, 10);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/** Paint either the main interactive flight map or the miniature overview canvas. */
function paint(canvas, isMini, timeMs) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;

  const ctx = canvas.getContext("2d");
  const ratio = Math.min(devicePixelRatio, 2);
  if (
    canvas.width !== Math.round(width * ratio) ||
    canvas.height !== Math.round(height * ratio)
  ) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

  const bounds = mapView.base;
  const [x, y, z] = position;
  const pxPerMeter = isMini
    ? Math.min(width / bounds.w, height / bounds.h)
    : (Math.min(width, height) / 42) * zoomLevel;

  const center = isMini
    ? [bounds.x + bounds.w / 2 - home[0], bounds.y + bounds.h / 2 - home[1]]
    : following ||
        Math.abs(x) * pxPerMeter > width * 0.38 ||
        Math.abs(y) * pxPerMeter > height * 0.38
      ? [x, y]
      : [0, 0];

  const sx = (worldX) => width / 2 + (worldX - center[0]) * pxPerMeter;
  const sy = (worldY) => height / 2 + (worldY - center[1]) * pxPerMeter;

  ctx.fillStyle = "#27382d";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(
    aerial,
    sx(bounds.x - home[0]),
    sy(bounds.y - home[1]),
    bounds.w * pxPerMeter,
    bounds.h * pxPerMeter,
  );
  ctx.fillStyle = "#14261f40";
  ctx.fillRect(0, 0, width, height);

  if (planner && !isMini) {
    ctx.save();
    ctx.strokeStyle = "#ffc66a";
    planner.hangars.forEach(([cx, cz, w, d], i) => {
      ctx.strokeRect(
        sx(cx - planner.launch.x - w),
        sy(cz - planner.launch.z - d),
        2 * w * pxPerMeter,
        2 * d * pxPerMeter,
      );
      ctx.fillStyle = "#fff";
      ctx.fillText(
        "H" + (i + 1),
        sx(cx - planner.launch.x),
        sy(cz - planner.launch.z),
      );
    });
    mapToLocal = (u, v) => [
      (u - width / 2) / pxPerMeter + center[0],
      (v - height / 2) / pxPerMeter + center[1],
    ];
    ctx.fillStyle = "#f3544d99";
    ctx.strokeStyle = "#ffb5a8";
    for (const [cx, cz, w, d] of boxes) {
      const rect = [
        sx(cx - planner.launch.x - w),
        sy(cz - planner.launch.z - d),
        2 * w * pxPerMeter,
        2 * d * pxPerMeter,
      ];
      ctx.fillRect(...rect);
      ctx.strokeRect(...rect);
    }
    ctx.strokeStyle = "#65f9da";
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(sx(x), sy(y));
    for (const pt of route) ctx.lineTo(sx(pt.x), sy(pt.z));
    ctx.stroke();
    ctx.restore();
  }
  if (isMini) {
    ctx.save();
    ctx.translate(sx(x), sy(y));
    ctx.beginPath();
    ctx.arc(0, 0, 4, 0, 7);
    ctx.fillStyle = "#f5b739";
    ctx.fill();
    ctx.strokeStyle = "white";
    ctx.stroke();
    ctx.restore();
    return;
  }

  const scaleMeters =
    pxPerMeter < 4 ? 25 : pxPerMeter < 12 ? 10 : pxPerMeter < 30 ? 5 : 2;
  $("#scale").style.width = `${scaleMeters * pxPerMeter}px`;
  $("#scale").textContent = `${scaleMeters} m`;

  ctx.beginPath();
  for (const [px, py] of path) ctx.lineTo(sx(px), sy(py));
  ctx.lineCap = "round";
  ctx.strokeStyle = "#223b31a0";
  ctx.lineWidth = 5;
  ctx.stroke();
  ctx.strokeStyle = "#fbe9a5";
  ctx.lineWidth = 2.6;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(sx(0), sy(0), 13, 0, 7);
  ctx.fillStyle = "#255738";
  ctx.fill();
  ctx.strokeStyle = "white";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = "white";
  ctx.textAlign = "center";
  ctx.font = "bold 13px system-ui";
  ctx.fillText("H", sx(0), sy(0) + 5);

  drawVirtualDrone(ctx, sx, sy, x, y, z, timeMs);
}

/** Render interpolated SITL position on main and overview canvases at ~33 FPS. */
function renderFrame(timeMs) {
  if (timeMs - lastFrame > FRAME_STEP_MS) {
    lastFrame = timeMs;
    if (info?.xyz) {
      position = position.map(
        (val, idx) => val + (info.xyz[idx] - val) * POSITION_SMOOTHING,
      );
    }
    if (mapView && aerial.naturalWidth) {
      paint($("#map"), false, timeMs);
      paint($("#mini"), true, timeMs);
    }
  }
  requestAnimationFrame(renderFrame);
}

$(".keys").innerHTML = Object.entries(movements)
  .map(([key, label]) =>
    btn(
      "move:" + key,
      `<strong>${esc(controlLabel(key))}</strong>${label}`,
      null,
      "outline",
    ),
  )
  .join("");
bindSimButtons();

$("#edit").onclick = editKeys;
dialog.onclick = (ev) => {
  if (ev.target.closest('[data-do="close"]')) dialog.close();
};
$("#themeButton").onclick = () => {
  document.documentElement.dataset.theme =
    document.documentElement.dataset.theme === "dark" ? "light" : "dark";
};
$("#follow").onclick = () => {
  following = !following;
  $("#follow").textContent = following ? "Home" : "Follow";
};
$("#in").onclick = () => (zoomLevel = Math.min(2, zoomLevel * 1.5));
$("#out").onclick = () => (zoomLevel = Math.max(0.1, zoomLevel / 1.5));

for (const name of ["demo", "takeoff", "land", "hold"]) {
  $("#" + name).onclick = () => {
    clearInput();
    if (!follow && (name === "demo" || name === "takeoff")) boxes = [];
    action = name;
  };
}

$("#reconnect").onclick = () => {
  $("#hold").disabled = false;
  connect();
};

window.addEventListener("gamepaddisconnected", () => {
  clearInput();
  action = "land";
});
window.addEventListener("blur", () => {
  clearInput();
  if (info?.armed || follow) action = "land";
  if (follow) stopGoal("Stopped · focus lost");
});
window.addEventListener("pagehide", () => ws?.close());

setInterval(() => {
  if (
    ws?.readyState !== 1 ||
    document.hidden ||
    ws.bufferedAmount > MAX_WS_BUFFERED_BYTES
  )
    return;
  const axes =
    sim.active && document.hasFocus() && !dialog.open
      ? inputAxes(performance.now())
      : {};
  let mission;
  let sticks = [
    axes.right || 0,
    axes.forward || 0,
    axes.climb || 0,
    axes.yaw || 0,
  ];
  if (follow) {
    try {
      if (!document.hasFocus() || performance.now() - receivedAt > 400)
        throw Error("Simulator link paused");
      if ((action && action !== "takeoff") || sticks.some(Boolean)) {
        stopGoal("Goal cancelled · operator control");
      } else {
        // A camera event is a sandbox stimulus, never a metric position estimate.
        if (cameraFailed || (gate && !gate.fresh(performance.now()))) {
          stopGoal("Stopped · camera unavailable");
          action = info.phase === "Manual" ? "hold" : "land";
        } else if (gate?.consume()) {
          const before = boxes.length;
          if (
            leg &&
            info.phase === "Manual" &&
            Math.hypot(leg.x - info.xyz[0], leg.z - info.xyz[1]) >= 10
          )
            addBlock((leg.x + info.xyz[0]) / 2, (leg.z + info.xyz[1]) / 2);
          if (before === boxes.length) {
            stopGoal(
              "Stopped · foreground detected without room for a virtual bypass",
            );
            action = info.phase === "Manual" ? "hold" : "land";
          }
        }
        if (follow) {
          const result = follow(info, performance.now(), boxes);
          route = result.remaining;
          leg = route[0];
          $("#blockLeg").disabled =
            !leg ||
            info.phase !== "Manual" ||
            Math.hypot(leg.x - info.xyz[0], leg.z - info.xyz[1]) < 10;
          if (performance.now() >= noticeUntil) {
            const count = boxes.length;
            $("#obstacleStatus").textContent = count
              ? count +
                " obstacle" +
                (count === 1 ? "" : "s") +
                " · " +
                result.detours +
                " detour" +
                (result.detours === 1 ? "" : "s")
              : "Click the map to add a virtual obstacle.";
          }
          goalState.textContent = result.label;
          if (result.done) stopGoal(result.label);
          if (result.action) action = result.action;
          mission = result.mission;
          if (result.axes) sticks = result.axes;
        }
      }
    } catch (error) {
      stopGoal("Stopped · " + error.message);
      action = "land";
      sticks = [0, 0, 0, 0];
    }
  }
  ws.send(
    JSON.stringify({
      at: performance.now() + clockOffset,
      action,
      mission,
      axes: sticks,
    }),
  );
  action = "";
}, CONTROL_SEND_INTERVAL_MS);

fetch("/terrain")
  .then((res) => res.json())
  .then((data) => {
    mapView = data;
    if (data.grid) $("#credit").textContent = "Virtual grid";
    home = [data.base.x + data.base.w / 2, data.base.y + data.base.h / 2];
    aerial.src = "/aerial";
    requestAnimationFrame(renderFrame);
  });

connect();

# DronePi · F450 FPV

Browser-based FPV simulator and Raspberry Pi telemetry/video cockpit for an ArduCopter F450 quadcopter.

- **Simulation (`/#simulation`, default):** Interactive 3D flight deck, simulated camera + relative depth view, offline map, and flight recorder. **Runs on any computer with zero drone hardware.**
- **Flight test (`/#flight`):** Live camera stream, MAVLink telemetry, GPS track, disarmed parameter/mode/motor bench checks, and recording via a Raspberry Pi companion computer.

---

## Quick Start (Run the UI Now)

You only need **Python 3.9+**, **Flask**, and a **WebGL 2 browser** (Chrome recommended for voice input):

```sh
git clone https://github.com/nana-asante/dronepi.git
cd dronepi
python3 -m venv .venv && source .venv/bin/activate
pip install flask
python3 -m flask --app app run --host 127.0.0.1 --port 18747
```

Open **http://127.0.0.1:18747** in your browser. It launches directly into **Simulation** with camera/serial hardware closed.

> **Optional local AI:** Direct commands work immediately without AI. To enable free-form phrasing (`qwen3:4b`) and camera descriptions (`qwen3-vl:2b`), run [Ollama](https://ollama.com) locally on `127.0.0.1:11434` with both models pulled.

---

## Required Hardware (for Real Drone / Flight Test)

No hardware is needed for Simulation. For live telemetry, camera video, and bench tests, the tested stack uses:

| Layer | Tested Hardware / Spec | Purpose & Connection |
| --- | --- | --- |
| **Airframe & Power** | **F450** Quad-X frame, 4× brushless motors & ESCs, LiPo pack | Propulsion & ESC power (`Quad-X`: 1 Front-Left CW, 2 Front-Right CCW, 3 Rear-Right CW, 4 Rear-Left CCW). Keep **propellers removed** for all bench tests. |
| **Flight Controller** | ArduPilot / **ArduCopter 3.2.1**-compatible board (e.g. APM 2.5-class) | MAVLink 1 telemetry & bench checks over USB serial (`/dev/ttyACM0` @ `115200` baud). |
| **Sensors (on FC)** | GPS receiver, RC receiver, optional power module | GPS feeds `GPS_RAW_INT` / `GLOBAL_POSITION_INT`. Enable `BATT_MONITOR` on the FC for pack voltage/current/percentage (otherwise only `Board 5V` is reported). |
| **Companion Computer** | **Raspberry Pi 5** (Raspberry Pi OS, systemd, 5V power supply) | Runs Flask + MAVLink monitor, CSI camera streamer, optional `FarmDrone` Wi-Fi hotspot (`10.42.0.1`), and session auth. |
| **Camera** | Raspberry Pi CSI camera (**IMX708** / Camera Module 3 tested) | `1280×720` @ `24 fps` MJPEG stream via `Picamera2` / `libcamera`. |
| **Workstation** | Any macOS or Linux computer with a WebGL 2 browser | Runs the cockpit UI locally or over SSH/HTTPS; optionally runs local Ollama (`127.0.0.1:11434`). |

> **Safety & Power:** Telemetry and video are monitor-only; autonomous commands never touch the real flight controller. Bench **Motor test** pulses one motor at 5% for 1 s and requires a fresh disarmed heartbeat, propellers removed, and LiPo power on the ESCs (Pi 5V USB power alone runs the controller logic, not the motors). Always verify RC failsafes and manual override on your flight controller independently before flying.

---

## Using the Simulator (`/#simulation`)

- **Goal Agent vs. Strict steps:** Simulation defaults to **Goal agent** (top-left selector, **zero AI required**). It automatically inserts takeoff prerequisites when grounded, routes around hangars and trees using A* + overflight fallback, replans dynamically if drift/obstacles appear mid-flight, and trims residual wind error on arrival. Switch to **Strict steps** to enforce explicit step-by-step errors (`Grounded`, `Obstacle`, etc.).
- **Take off & keyboard flight:** Click **Take off → Run in sim** (or type `take off to 3 m` and press **Enter**). Fly with **W/A/S/D** (move/strafe), **Q/E** (yaw), and **↑/↓** (altitude). Switch between **Assisted** (auto-brake) and **Bank** (coast), or enable wind. **Esc** or **Space** stops any active plan.
- **Typed English goals & plans:** Press **/** or click the command bar. Works 100% locally for both direct step plans (`meters`, `feet`/`inches`, `degrees`, `seconds`, squares) and high-level goals (`go to (15, -20) at 12 m`, `visit hangar 2`, `inspect nearest building`, `patrol hangars`). Recall history with **↑**.
- **Voice control:** Click **Hands-free** and allow microphone access in Chrome; say `stop listening` to turn it off. (Uses browser speech recognition.)
- **Cameras & 3D spatial view:** Switch mounts (`Up 12°`, `Level`, `Down 18°`, `Belly 45°`, `Belly 90°`). Spatial view (`02`) renders Solid/Cloud in sim or single-frame relative depth (`depth.onnx`) on live Pi frames (visualization only, not metric range).
- **Maps & Flight recorder:** Switch between `Offline` (bundled TIGER/Line 2024 Tennessee county roads), `TN aerial`, `Aerial`, `Streets`, and `Local` grid. Use **Pause**, **● Record**, **CSV** export, or **Logs → Load example** to scrub recorded runs and export silent WebM clips.

### Direct Command Keywords

The command bar (press **/** to focus) and **Hands-free** voice mode accept these direct keywords without Ollama (1–2 steps execute on **Enter**; 3+ steps or `preview ...` wait for review):

| Category | Accepted Keywords & Aliases | Notes & Limits |
| --- | --- | --- |
| **Launch & Land** | `take off`, `takeoff`, `lift off`, `launch`, `land`, `land here`, `touch down`, `return home`, `return to launch`, `rtl` | Default takeoff is `1 m` (`take off to 3 m` up to `20 m`). `rtl` returns at current height. |
| **Body Move** | `forward`, `forwards`, `ahead`, `straight`, `back`, `backward`, `backwards`, `left`, `right` (with optional `fly`, `go`, `move`, `strafe`, `head`, `travel`, `drift`) | Up to `50 m` per move (within `±50 m` bounds). |
| **Compass Move** | `north`, `northeast`, `east`, `southeast`, `south`, `southwest`, `west`, `northwest` (`north-east` etc.) | Moves along fixed compass bearing up to `50 m` (e.g. `fly west 2 m`). |
| **Altitude** | `climb`, `rise`, `ascend`, `up`, `go up`, `fly up`, `descend`, `lower`, `down`, `go down`, `fly down`, `altitude`, `set altitude to` | Use `to <N>` / `at <N>` for target height (`0–20 m`), or `<verb> <N>` / `by <N>` for relative change. |
| **Turn & Heading** | `turn`, `yaw`, `rotate`, `spin` + `left` / `right` / `clockwise` / `counterclockwise` (`anticlockwise`); `face`, `turn to`, `heading`, `set heading to` | Bare turn defaults to `45°`, `slightly`/`a little`/`a bit` = `15°`, `turn around` = `180°`, `spin` = `360°`. `face <bearing or 0–360>`. |
| **Hold & Cruise** | `hover`, `wait`, `hold`, `hold position`, `pause`, `stay put`, `stay here`; `keep going <dir>`, `keep moving <dir>`, `continue turning <left/right>`, `<dir> until stop` | Bare hold = `3 s` (`for 0.1–60 s`). Cruise holds motion 1 s clear of obstacles until `stop`. |
| **Shapes, Goals & Orbit** | `go/fly/navigate/visit/approach to (<x>, <z>)` or `[nearest/farthest/left/right/north/1–4] hangar/building`; `patrol [hangars/buildings]`; `fly a <N> m square`; `circle/orbit/inspect/survey [hangar 1–4 / building]` | Solves takeoff, climbs to clear height, and A*-routes around trees/hangars automatically in **Goal agent** mode (no AI needed). Append `at <H>m`, `hover <T>s`, `return home`, `land`. |
| **Chaining & Units** | Separate steps with `,`, `;`, `.`, `then`, `and`, `and then`, `after that`, `followed by`, or pasted newlines (max **12 steps** / **1,200 chars**) | Accepts `m`, `meters`, `ft`/`feet`, `in`/`inches`, `yd`/`yards`, `mi`/`miles`, `deg`/`°`, `s`/`seconds`, number words (`one`–`three hundred`), and `half` / `point`. |
| **Preview & Dialogue** | `preview`, `plan`, `run plan`, `stop`, `cancel`, `abort`, `halt`, `status`, `report`, `repeat`, `again`, `more`, `less`, `make it <N>`, `stop listening`, `what do you see?` | `more`/`less` adjusts a preview or repeats/reverses `0.5 m` / `0.25 m` nudges (`45°` / `15°` turns). `what do you see?` uses local Ollama (`qwen3-vl:2b`). |
| **Flight Test Bar** | `status`, `report`, `drift`, `am i drifting`, `position hold`, `read controller`, `read parameters`, `save frame`, `capture`, `snapshot`, `watch camera`, `help`, `stop`; plus any route or `fly to (x, z)` goal in **Goal preview** mode | Plans on `/#flight` stay **LOCAL PREVIEW · NOT SENT**. Use **▶ Shadow loop** to watch closed-loop goal rehearsal on GPS Map `03` (even indoors before GPS lock) without sending commands to the drone. |

*(Simulation dynamics use representative F450 defaults — 5 m/s cruise, 1 m/s² accel, 2.5 m/s climb, 1.5 m/s descent, 45° tilt — not measured thrust curves or ArduCopter SITL physics.)*

---

## Running with Real Pi Hardware

### 1. Prepare the Raspberry Pi

Install camera, Flask, and telemetry dependencies on Raspberry Pi OS:

```sh
sudo apt update
sudo apt install python3-picamera2 python3-libcamera python3-flask python3-venv curl
```

*(Full Pi runtime packages are listed in [requirements-wireless.txt](requirements-wireless.txt) and [requirements-telemetry.txt](requirements-telemetry.txt). Optional Wi-Fi hotspot, TLS portal, and macOS handoff scripts live under `tools/portal/`, `tools/wireless/`, `tools/account/`, and `tools/handoff/`.)*

### 2. Deploy over SSH (`tools/drone-deploy`)

From your workstation:

```sh
cp .env.example .env   # optional: customize DRONE_HOST, DRONE_PORT, F450_HOST
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/tools/drone-deploy" "$HOME/.local/bin/drone-deploy"
export PATH="$HOME/.local/bin:$PATH"

export DRONE_HOST=youruser@yourpi.local
export DRONE_PORT=/dev/ttyACM0
drone-deploy --local   # deploys committed branch to Pi without pushing GitHub
```

Open **http://127.0.0.1:18080** (`drone-deploy --stop` tears down the Pi service and tunnel). On `main`, `drone-deploy` (without `--local`) commits staged changes, pulls/merges `origin/main`, deploys to `~/.local/share/dronepi/releases/`, runs Pi unit checks, and pushes to GitHub if verified.

### 3. Connect Your Local Cockpit to an Already-Deployed Pi

If the Pi service (`farmdashboard` or `dronepi-dashboard.service`) is already running on port `8080`:

```sh
ssh -fNT -L 127.0.0.1:18080:127.0.0.1:8080 "${DRONE_HOST:-dronepi@dronepi.local}"
DRONE_BRIDGE_PORT=18080 python3 -m flask --app app run --host 127.0.0.1 --port 18747
```

On macOS, `./tools/f450-ui connect` opens the tunnel and `./tools/f450-ui open` starts the local cockpit using `.env`. **Do not run a second `app.py` directly on the Pi** while the systemd service owns the camera and serial port.

### Troubleshooting Live Pi Links

- **No dashboard:** On the Pi check `systemctl --user status dronepi-dashboard.service` (or `journalctl --user -u dronepi-dashboard -n 40`) and `curl -fsS http://127.0.0.1:8080/api/status`.
- **Port unavailable:** Check USB cable, `/dev/serial/by-id/`, dialout permissions, and `DRONE_PORT` / `DRONE_BAUD` (default `/dev/ttyACM0`, `115200`).
- **Heartbeat only:** Controller responds but sensor streams are missing; keep `DRONE_REQUEST_STREAMS=1` (default) to subscribe MAVLink 1 streams, or `0` to listen passively.
- **Camera not detected:** Power down the Pi before reseating the ribbon cable, then test with `rpicam-hello --list-cameras`.

---

## Development, Tests & Bundled Assets

```sh
# Python tests (install flask flask-sock pymavlink pyserial first)
python3 -m unittest discover -p "test_*.py"
python3 -m unittest discover -s tools/handoff -p "test_*.py"

# JavaScript unit tests (Node.js)
node --test test_*.mjs && node test_simulation.cjs

# Browser E2E tests (with local server running on :18747 + Chrome + playwright-core)
node test_typing.cjs
node test_dialogue.cjs
node test_goal_scene.cjs
```

- **Bundled browser assets (`static/fpv/`):** Three.js `0.180.0`, ONNX Runtime Web `1.22.0`, quantized [Depth Anything V2 Small ONNX](https://huggingface.co/onnx-community/depth-anything-v2-small), and 2024 Census TIGER/Line county road overlays (`static/fpv/tn/`). License files sit alongside each asset.
- **Optional NAIP Tennessee Aerial Imagery:** `TN aerial` downloads USGS National Agriculture Imagery Program tiles locally into `static/fpv/tennessee-aerial/` (gitignored). Run `python3 tools/tennessee_aerial.py` while online to fetch or resume tiles (skips completed files; pauses below 20 GiB free space).


## Goal Agent in ArduCopter SITL (Mac)

This optional page starts its own ArduCopter simulator. It accepts no physical controller address and uses a fresh temporary directory, private pseudo-terminal and local virtual inputs. The Pi is optional and supplies only camera images when enabled. From this repository, use a Python virtual environment and an ArduPilot checkout with a built Copter SITL binary.

```sh
python3 -m pip install flask flask-sock -r requirements-telemetry.txt
python3 sitl_flight.py /path/to/ardupilot
```

Open **http://127.0.0.1:18745/** in one foreground tab. Wait for **Ready**, then choose **Run goal in SITL**. Try `fly to (4, 0) at 3 m then return home and land`, `visit hangar 1 then return home and land`, or `patrol hangars and land`. Click **Stop goal and land** to interrupt. Losing focus requests landing. Loss of control updates expires the simulator lease. Stop the server with Ctrl-C.

- Coordinates use the FPV scene, with launch at (0, 4), east along positive X and south along positive Z. The SITL map shows offsets from launch. The dashed line is the plan. The moving trace comes from ArduCopter telemetry.
- The adapter uses the shared Goal Agent to plan around four virtual hangars. It converts each step to a fixed endpoint, then checks measured position, speed, altitude and heading before advancing. Landing completion requires reported disarm near the planned endpoint. A goal without landing ends in simulated Loiter.
- This sandbox uses a single takeoff and a minimum 2 m airborne endpoint. It does not import rendered trees or infer obstacles from imagery. The map background is illustrative. Missing imagery falls back to a grid.
- To repeat the browser checks, close other SITL tabs, keep the server running and run `node test_sitl.cjs` with Chrome and playwright-core available. Supply quoted mission strings for additional flights. Run `node test_sitl.cjs --interrupt` for blocked destinations, cancellation and manual takeover. The test uses the isolated local simulator only.

### Offline FarmDrone camera check (Mac)

With the Python dependencies above installed, run `tools/camera-bench.command`. You may start on your normal network. Join FarmDrone when prompted. The launcher uses the existing trusted camera tunnel or runs `tools/f450-ui connect` after joining the Pi subnet. It opens Chrome at 127.0.0.1 port 18745. Close any existing SITL server first. The camera-only mode does not launch ArduCopter or register a flight socket. To use a tunnel you already started, run `python3 sitl_flight.py --camera-bench` directly.

1. Start the Pi camera. The model and browser assets run locally. Keep the view steady and select **Center clear** or **Center blocked** only after you know the scene matches the label. Choose **Unlabeled** while moving objects. Vary lighting, position, object size and background.
2. The bench reports a rolling window of up to 1,000 frames. Accuracy compares raw detections against the labels you provided. It does not score skipped or failed frames. Adjacent frames are correlated. Median and p95 measure from the browser's frame request to the result callback, excluding sensor exposure timing, model startup and the additional confirmation frame for a flight event.
3. For optional ranging, face one solid magenta square (see [printable target](tools/camera-target.html)) toward the lens, centered and fully visible. Keep the same square, camera, focus and crop. Once five successive widths stabilize, record the actual near distance from the lens in meters. Repeat at least 1.5 times farther away, then check at a third distance between them. A discrepancy over 10% rejects the fit. Check several other measured positions before interpreting results.
4. **Save report** downloads a JSON file with timing, labels, calibration and numeric observations only. Save before restarting the stream or closing the page. The last report is also cached in local browser storage. Stop the server with Control-C and rejoin normal Wi-Fi. Do not commit personal reports.

Range uses the mean of the two measured distance × pixel-width products divided by the observed width of the same reference square. Values outside the calibrated pixel span are withheld. The model does not estimate meters for arbitrary obstacles. Changes in target size, orientation, optics and similar-colored objects can invalidate the result. Calibration resets on camera restart or resolution change. It is display-only and never drives the simulated bypass.

Run `node test_camera_bench.cjs` against the camera-only page with Chrome and playwright-core. It uses deterministic JPEG fixtures and the real local ONNX worker, tests 32 development frames and 24 separate evaluation frames, then exercises calibration and report export. This is a functional benchmark, not a live Pi measurement.

### Optional Pi camera input for the SITL Goal Agent

Start the normal Pi camera service and its existing SSH tunnel on 127.0.0.1 port 18080. In the **SITL** page select **Use Pi camera in SITL** before starting a goal. The local adapter reads only the Pi's MJPEG `/stream`, discards the buffered frame and waits for a new one. No frames are saved or sent to an external service. The browser worker runs the bundled Depth Anything model one frame at a time. The preview shows the center region, foreground coverage and processing time. Use **Stop Pi camera** between flights to disconnect.

The agent requires three consecutive clear observations before starting with the camera enabled. Two consecutive foreground observations trigger one event. Three clear frames allow another event. On a horizontal leg with at least 10 m remaining, the event inserts a **synthetic** obstacle halfway to the waypoint. It stays on the simulation map until cleared or the run resets. With insufficient room the goal stops. A lost feed, repeated JPEG, low-detail image or expired observation stops the camera-assisted goal. In simulated manual flight this requests a hold. During takeoff or landing it requests landing. Select **Disable camera requirement** to return to camera-free simulation after a fault.

Relative foreground contrast is a heuristic. It can miss uniform, thin or off-center objects and can mistake background contrast for a hazard. The Pi view is independent of the virtual aircraft. There is no calibrated range, camera pose registration, physical collision protection or hardware actuation. Never treat a clear display as proof of clearance.

With the isolated SITL server running, `node test_sitl_camera.cjs` substitutes controlled JPEGs at the camera endpoint and exercises the real ONNX worker and flight loop. `node test_sitl_camera.cjs --fault` interrupts the feed during flight. `node test_sitl_camera.cjs --quality` checks dark, low-detail and repeated images. The Python tests separately exercise the read-only adapter against a loopback MJPEG fixture.

### Dynamic obstacles in SITL

Start `fly to (20, 4) at 4 m then return home and land`. During horizontal flight, choose **Block current leg** to place a red 3 m square midway to the active waypoint. The button requires at least 10 m remaining. You can also click the map at least 5 m from the simulated aircraft. Up to 12 virtual obstacles persist for the run. **Clear obstacles** removes them together. The amber hangars remain fixed.

The agent checks the measured position to the active waypoint on each control update. A blocked leg pauses for braking. After the simulator slows, the planner computes a lateral A* bypass from that position and retains the original destination and later steps. Map edits invalidate provisional waypoints. The dashed line shows the remaining plan, which can change again when a later leg becomes active. An unreachable destination or exhausted eight-detour budget cancels the goal and leaves the simulator holding for manual control. Use **Land here** to finish.

With the SITL server running and no other control tab open, run these separately.

```sh
node test_sitl_dynamic.cjs
node test_sitl_dynamic.cjs --blocked
```

The first test samples the simulated track around an obstacle on both legs and checks destination arrival, return and disarm. The second clears a blockage during braking, then blocks the endpoint and checks the hold and manual landing. The boxes exist only in the planner and map. They are not physical collision objects inside ArduCopter, sensor detections or predictions of moving obstacles.

### Goal Agent validation and flight limitations

The browser scene test runs ten missions at each of 0, 2 and 5 m/s simulated wind. It uses the rendered scene’s obstacle list and checks arrival, landing state and rejection of a blocked destination. The simulator has exact map geometry, idealized braking and a controller that snaps settled positions to targets. These tests cannot establish real positioning accuracy or stopping distance.

Flight test and Shadow Loop only rehearse routes. GPS and heartbeat freshness govern map display. Indoor rehearsal has no geographic reference. The controller home position, terrain and obstacle clearance are unverified. There is no switch that enables autonomous flight after these checks.

Before considering hardware integration, collect evidence for each item below. Treat missing evidence as unresolved.

- Compare the planned and observed tracks using a firmware-matched software-in-the-loop environment. Include timing delays, position drift, wind, interruption and loss of sensor data. The local SITL sandbox runs Goal Agent waypoints using simulated Loiter inputs. Its firmware and airframe can differ from the aircraft.
- Verify coordinate frames, altitude reference, controller home and sensor timestamps against independent observations. Establish measured uncertainty and clearance limits.
- Validate command rejection, pilot takeover, geofence, battery and link-loss behavior independently of the browser. Record observed behavior and controller logs for review.
- Keep live actuation disabled pending a separate integration and safety review. A successful shadow run provides no aircraft authorization.

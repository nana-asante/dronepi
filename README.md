# DronePi · F450 FPV

The default route opens the isolated FPV simulator. Flight test reads the existing camera and status routes. Use a WebGL 2 browser.

- Run Python tests with `python3 -m unittest discover -p "test_*.py"` and `python3 -m unittest discover -s tools/handoff -p "test_*.py"` (with dependencies from `requirements-wireless.txt` and `flask` installed).
- Run JavaScript unit tests with `node --test test_*.mjs` and `node test_simulation.cjs`.
- To run the browser E2E specs against an isolated simulator profile, start the local server on port `18747` (`python3 -m flask --app app run --host 127.0.0.1 --port 18747`) and run `node test_typing.cjs` or `node test_dialogue.cjs` with Chrome and `playwright-core` installed.

The local browser assets under static/fpv include Three.js 0.180.0, ONNX Runtime Web 1.22.0 and the quantized [Depth Anything V2 Small ONNX model](https://huggingface.co/onnx-community/depth-anything-v2-small). License files are alongside the assets. Relative depth is for visualization only.

# F450 flight deck

Start the local server with `python3 -m flask --app app run --host 127.0.0.1 --port 18747` (or `./tools/f450-ui open` on macOS) and open http://127.0.0.1:18747 in Chrome (recommended for Web Speech microphone support). The page opens in Simulation.

## Fly a rehearsal

The F450 starts on the launch pad at 0 m with simulated motors off. Choose **Take off** then **Run in sim**, or type “take off to 3 m” and press Enter once. Execution arms the virtual motors and starts a one-second simulated spin-up before climbing. Use **Land** then **Run in sim** for a controlled descent and automatic disarm. Reset ends the recording and returns directly to the pad.

- W and S move forward and back. A and D strafe. Q and E turn. Up and Down change altitude. In Assisted, release to brake. In Bank, release to level and coast. Countersteer to slow down. Both modes assist altitude. The wind selector adds a gusting wind toward the east.
- Type “turn right 30 degrees then fly forward two meters”. Press Enter or select Send to run both steps. Try “land” followed by “take off to 4 meters”.
- Select **Hands-free** once and allow microphone access. Wait until the speaker finishes before talking. The browser may send audio to its speech provider. Say “stop listening” to turn the microphone off.
- Esc stops the plan even while typing. Outside the text field Space also stops it. Movement keys interrupt a plan.
- English commands support up to twelve steps. Use digits or number words one through twenty. Each turn can be up to 360 degrees and each move up to 50 meters.
- Try “take off to 3 m, fly forward 3 meters, fly backwards 6 meters, then spin 180 degrees and fly up 6 meters”. A spin defaults to clockwise. Preview pauses motion, predicts the path and checks for obstacles before execution. Other examples include “wait 5 seconds”, “return home” (direct to launch at current height) and “land”. The simulator uses simple collision boxes, ±50 m horizontal bounds and a 20 m ceiling.

## Type a plan

Press **/** or click the instruction box. The interpretation appears as you type. One or two actions run when you press **Enter**. Three or more wait for a second Enter. Say or type “preview” first to review any request. Editing a preview cancels approval. Type **stop** and press Enter or press Esc to interrupt a plan. Press ↑ in an empty box to recall a previous plan. While the typing box is focused, movement shortcuts stay disabled. Esc returns to keyboard flight.

- “Climb by 2 meters” adds 2 m. “Climb to 5 meters” targets 5 m above the runway.
- “Face west” changes heading. “Fly west 2 m” moves west while holding the current heading.
- “Fly a 3 meter square” uses eight steps, starting forward and turning right after each leg. Add “counterclockwise” to turn left.
- Separate steps with commas, then, and, semicolons, periods, or pasted line breaks. Use meters, degrees and seconds. The parser handles supported English phrases, not arbitrary questions or conditional logic. A plan can contain up to 1,200 characters and 12 steps.

## Conversational commands

Simulation handles standard commands immediately in the browser. When you press Enter with unfamiliar wording, the local cockpit server can ask a local Ollama instance (`qwen3:4b` on `127.0.0.1:11434`) to translate it. The first request can take several seconds. The local model receives your submitted text, virtual altitude and any relevant recent plan or clarification. It receives no camera feed or real aircraft controls. Browser speech recognition is a separate service.

Try “Hey buddy, get up in the air about three meters, scoot straight ahead five meters, hang out for two seconds and come back home and touch down.”

- Check the ordered steps, values and predicted endpoint before pressing Enter again. A language model can misunderstand a request.
- Try “Lift off to two meters then head forward a bit”. When asked for a distance, type “three meters”. The cockpit executes both steps.
- Before running a preview with one distance, select the text and type “actually make that four meters”. Esc clears the conversation. Direct commands remain available if Ollama is offline.
- The simulator supports sequential motion, heading changes, timed holds, squares, return and landing. It cannot follow a person, navigate to visible landmarks, interpret conditional tasks or set arbitrary speeds.

## Camera perspective

Camera 01 follows simulated roll, pitch and yaw. Choose Up 12°, Level or Down 18° for the front camera. Belly 45° and Belly 90° use an underside mount for inspection. The heading and dashed horizon are drawn into the simulated camera frames. The 3 m square H marks the starting point. Spatial view 02 remains an independent orbit view. The mount offsets and 78° vertical field of view are estimates, independent of the real camera.

## How closely does this match the F450?

The simulation model uses representative F450 baseline defaults: a 5 m/s navigation speed, 1 m/s² horizontal acceleration, 2.5 m/s ascent, 1.5 m/s descent, 0.5 m/s landing speed and a 45° tilt limit. Estimated throttle uses a baseline hover estimate. The model integrates velocity and attitude at steps up to 1/120 s. Drag, yaw rate, wind and bank response are approximations. There are no measured motor curves, airframe weight calibration or validation flights. This model does not run ArduCopter firmware or test failsafes.

## Map and spatial view

The Offline layer provides statewide road coverage using bundled 2024 Census TIGER/Line roads (`static/fpv/tn/`) for all 95 Tennessee counties. The square marks the first fix and the dot or arrow marks the reported position. From first fix measures horizontal offset, not receiver accuracy. Follow centers on the aircraft. Pin returns to the first fix. Drag to pan and scroll to zoom. Local shows a metric grid. Aerial and Streets need internet and request the visible area from outside providers (TDOT, Esri or OpenStreetMap).

Simulation starts on the local hangar layout. Site anchors the virtual track to latitude and longitude for geographic overlays. The default is a demo location in Iowa. The simulated obstacles stay fictional. The virtual origin is a display preference and is not written to the aircraft.

Drag the spatial view to orbit and scroll to zoom. Simulation offers Solid and Cloud. Live camera options include a textured surface, depth coloring (warm is closer) and soft splats. The live display pauses when the camera cannot see enough detail. These views use one camera and relative depth, without multi-view reconstruction.

## Record

Pause freezes only the plots. Export CSV before changing tabs to keep the current telemetry. Choose **● Record** to save camera frames and telemetry. Stop with the red timer or switch tabs before closing. Reset also ends recording. Each run stops at 30 minutes or about 140 MB of encoded frames. Runs are local to this browser profile and address. Clearing site data removes them.

## Review a recording

Open **Logs → Load example** for a recorded simulator run. Select a recording or search by name. Click an event or chart to seek, step between samples, change playback speed or bookmark a moment. The map follows the recorded track. The third chart shows virtual east/north offsets for simulation and available GPS quality for Pi recordings.

Set the clip start with [ and the end with ]. Export clip records silent WebM camera video in real time. Keep this tab visible during export. Capture uses sampled JPEG frames up to 960 pixels wide, so frame rate depends on browser performance. CSV covers the selected run. The Event log download includes bookmarks. Session exports up to 500 recent events from the current page session, including unrecorded activity.

## Monitor the Pi

Select Flight test. When running through a desktop SSH bridge, **Connect Pi** uses the configured `DRONE_CONNECT_HELPER` (if set) or an active loopback SSH tunnel. A camera or controller can be offline independently. The local track begins at the first valid GPS position. Unavailable readings display a dash.

The spatial view uses local single-frame depth estimation. Its scale varies between frames. It does not provide metric range, a persistent map or obstacle clearance. Telemetry and live video remain monitor-only; bench motor/mode actions are restricted to disarmed checks on the bench. ArduCopter controller hardware (such as legacy APM 2.5 boards) should never rely on this UI for manual takeover or failsafe behavior.


---

## Try it on a computer

In a Python environment with Flask installed, run the dashboard from the project folder.

```sh
python3 -m flask --app app run --host 127.0.0.1 --port 18747
```

Open [the local workspace](http://127.0.0.1:18747). This command leaves the camera and serial port closed. Your computer and the Pi each keep their own files; a code deployment does not copy personal records between them.

## Connect a local dashboard to a deployed Pi

Copy `.env.example` to `.env` (gitignored) to store workstation overrides such as `F450_HOST`, `DRONE_HOST`, `DRONE_PYTHON`, and `DRONE_CONNECT_HELPER`.

To forward the Pi's cockpit port over SSH to a local dashboard:

```sh
ssh -fNT -L 127.0.0.1:18080:127.0.0.1:8080 "${DRONE_HOST:-dronepi@dronepi.local}"
DRONE_BRIDGE_PORT=18080 python3 -m flask --app app run --host 127.0.0.1 --port 18747
```

On macOS, `./tools/f450-ui connect` opens the tunnel and `./tools/f450-ui open` starts the local cockpit using `.env` defaults if present. Optional macOS LaunchAgent / TLS handoff helpers live under `tools/handoff/`. The server reads the Pi status and camera stream only via loopback (`127.0.0.1`).

**Do not run a second copy of app.py on the Pi.** The deployed service already owns the camera and serial port. To check it, run `systemctl --user status dronepi-dashboard.service` and `curl -fsS http://127.0.0.1:8080/api/status` on the Pi. The Pi dashboard, camera and controller report separately. **Not detected** means the Pi found no camera at startup. The dashboard still checks for a controller heartbeat. Photos and video require fresh camera frames. Run `rpicam-hello --list-cameras` on the Pi to check detection. To inspect the camera log, use `journalctl _SYSTEMD_USER_UNIT=dronepi-dashboard.service -b --no-pager | grep -i camera`.

## Deploy from your computer

After setup, run one command from any folder on your computer (macOS or Linux). On `main`, it brings in teammates’ changes, deploys the combined code to your Pi and publishes your changes after the dashboard responds.

```sh
drone-deploy
```

Open [the dashboard](http://127.0.0.1:18080). The SSH tunnel stays open in the background. Run `drone-deploy --stop` to stop the dashboard and close the tunnel.

### First time here?

1. On the Pi, install the camera and Python packages.

   ```sh
   sudo apt update
   sudo apt install python3-picamera2 python3-libcamera python3-flask python3-venv curl
   ```

2. On your computer, install Git, Python 3.9+ and OpenSSH. Clone the project and put the command on your PATH. If you already have a clone, start inside it and skip the first two lines.

   ```sh
   git clone https://github.com/nana-asante/dronepi.git
   cd dronepi
   mkdir -p "$HOME/.local/bin"
   ln -s "$PWD/tools/drone-deploy" "$HOME/.local/bin/drone-deploy"
   export PATH="$HOME/.local/bin:$PATH"
   ```

3. Set your own SSH login and USB device. Save these exports and the PATH line in your local shell profile, such as `~/.zshrc`, to keep them across sessions. Replace the examples with your values.

   ```sh
   export DRONE_HOST=youruser@yourpi.local
   export DRONE_PORT=/dev/ttyACM0
   ssh "$DRONE_HOST" 'ls -l /dev/serial/by-id/'
   ```

4. Stop any old dashboard using the camera or port 8080. For a first test, run `drone-deploy --local`. Enter your Pi password if SSH asks. This works without GitHub write access.

## Working with others

| Goal | Command |
| --- | --- |
| Check the selected Pi and Git changes | `drone-deploy --check` |
| Test a committed branch on your Pi | `drone-deploy --local` |
| Deploy main and publish to your origin | `drone-deploy "Describe your change"` |
| Stop the dashboard | `drone-deploy --stop` |

### A teammate pushed changes

Run `drone-deploy` on `main`. No separate pull is needed. If you have no changes of your own, the command skips the push.

### You edited files too

Review your edits and add any new files with `git add path/to/file`. The command asks before committing tracked edits and staged files. It saves that commit locally before merging GitHub’s changes, so your work stays in Git even if deployment fails.

If Git can combine the changes automatically, deployment continues. **A conflict stops deployment and publication.** In your project folder, run `git status`, edit each conflicting file, then run `git add path/to/file` for each one. Run `git commit` to finish the merge and `drone-deploy` to retry. To cancel the merge and keep your local commit, run `git merge --abort`.

### You want a code review first

Commit your changes on a feature branch and run `drone-deploy --local`. This tests the current commit on your Pi without fetching or publishing. Open a pull request. Once it merges, switch to `main` and run `drone-deploy`.

### What gets checked

The Pi runs dashboard and simulated telemetry tests, restarts the dashboard and checks its status endpoint. Check sensor readings separately. If someone pushes during deployment, Git can reject your push. Run `drone-deploy` again to include their changes. The command never force-pushes.

## Where your files go

The Pi keeps deployments in `~/.local/share/dronepi/releases/`. The `current` link points to the latest successful deployment. Each commit gets its own environment. Old releases remain available for recovery and consume disk space.

Updates preserve captures and data. Your original project directory stays untouched.

## Hardware and troubleshooting

The tested setup uses a Raspberry Pi 5, an IMX708 camera and an APM-compatible controller running ArduCopter 3.2.1 over USB. For bench testing, remove propellers and leave motor power disconnected. Opening USB can reset the controller.

- **No dashboard** — Check SSH access and stop any previous server or tunnel. The Pi needs a working systemd user session. To see logs, run `journalctl --user -u dronepi-dashboard -n 40` on the Pi.
- **Port unavailable** — Check the USB cable, device path and serial permissions. Close other serial clients.
- **Heartbeat only** — The controller is responding, but no supported sensor messages are fresh. The launcher requests missing MAVLink 1 streams (2–10 Hz). Set `DRONE_REQUEST_STREAMS=0` to listen passively.
- **Missing readings** — Dashes indicate unknown or stale values. [Live status](http://127.0.0.1:18080/api/status) lists the message types received in the last five seconds.
- **Camera unavailable** — Check the camera logs. Power down the Pi before checking the ribbon cable.

Defaults are `DRONE_HOST=dronepi@dronepi.local`, `DRONE_PORT=/dev/ttyACM0`, `DRONE_BAUD=115200` and `DRONE_LOCAL_PORT=18080`. Use an SSH config alias for custom keys or SSH ports. The dashboard listens only on the Pi’s loopback interface. After a reboot, deploy again to start a new session.


### Short commands in Simulation

“Take off” and “fly up” start at 1 m. “Turn right” and “turn left” rotate 45°. “Turn slightly left” rotates 15°. “Turn around” rotates 180°. “Spin” rotates 360°. “Wait” and “hover” last 3 seconds. After a turn, “more” adds 45° and “less” turns back 15°. Explicit distances, durations and angles override defaults. Say “preview turn right and land” to check before flying.

In Flight test, **Read controller** requests settings over the Pi link after a fresh disarmed heartbeat, and the **Flight mode** selector can switch disarmed controller modes (`Stabilize`, `AltHold`, `Loiter`, `RTL`, `Land`) while awaiting a confirming heartbeat. It does not write EEPROM settings or arm motors.

## Autonomous inspection in Simulation

Say or type “Take off and circle the building then land.” The cockpit captures a single virtual camera frame and asks local Qwen3-VL 2B for a scene description and building location. The simulator checks the camera view against its known 3D scene. When vision is unavailable or disagrees with the visible geometry, the preview uses simulator visibility alone. The inferred description never becomes a flight command.

Check the cyan route and say “run plan” or press Enter. The drone climbs to at least 12 meters, travels to a corner, flies the four sides with the camera aimed toward the building, then returns to launch and lands. Omit “then land” to hover at the final corner. Try “inspect the left building” or “orbit the nearest hangar counterclockwise” after takeoff. A mission that leaves the simulation boundary is rejected.

“Keep going forward” maintains forward motion after takeoff. Try “keep moving left”, “continue turning right” or “stop”. The simulator checks one second of projected motion against virtual obstacles and boundaries. Esc stops immediately. Hands-free listens between spoken replies.

In Flight test and Simulation, “what do you see?” sends one camera frame to your local Ollama server (`qwen3-vl:2b`). Descriptions may be wrong. Flight test has no autonomous flight controls, and the imagery and visual estimates are for viewing only.

## Tennessee aerial imagery

TN aerial is the default Flight test layer. It uses local copies of USGS National Agriculture Imagery Program aerial photography, not a live satellite feed. Overview tiles show broad terrain. Detail tiles are about 1.4 meters per pixel. The label shows the tile count and whether the center has detail. Missing areas fall back to Tennessee roads. The separate online Aerial and Streets layers request visible tiles from outside providers.

The downloader uses a statewide grid derived from 2024 Census boundaries and never reads aircraft GPS. Any imagery already downloaded under `static/fpv/tennessee-aerial/` stays available offline while connected to FarmDrone Wi-Fi. While connected to the internet, run `python3 tools/tennessee_aerial.py` from the repository root to fetch or resume missing tiles (completed tiles are skipped, and downloads pause if fewer than 20 GiB remain free).

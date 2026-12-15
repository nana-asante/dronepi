# DronePi

Watch a Raspberry Pi camera feed, save snapshots and see live telemetry in your browser. The dashboard shows GPS fix, satellites, relative altitude, ground speed and battery readings when the controller supplies them.

DronePi currently supports camera and telemetry monitoring. Flight controls and mission planning are still placeholders.

## Deploy from your computer

After setup, run one command from any folder on your Mac or Linux computer. On `main`, it brings in teammates’ changes, deploys the combined code to your Pi and publishes your changes after the dashboard responds.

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

The Pi runs simulated telemetry tests, restarts the dashboard and checks its status endpoint. Check sensor readings separately. If someone pushes during deployment, Git can reject your push. Run `drone-deploy` again to include their changes. The command never force-pushes.

## Where your files go

The Pi keeps deployments in `~/.local/share/dronepi/releases/`. The `current` link points to the latest successful deployment. Each commit gets its own environment. Old releases remain available for recovery and consume disk space.

**Capture & Download** saves a JPEG in your browser and a copy in `~/.local/share/dronepi/captures/`. Updates preserve captures and data. Your original project directory stays untouched.

## Hardware and troubleshooting

The tested setup uses a Raspberry Pi 5, an IMX708 camera and an APM-compatible controller running ArduCopter 3.2.1 over USB. For bench testing, remove propellers and leave motor power disconnected. Opening USB can reset the controller.

- **No dashboard** — Check SSH access and stop any previous server or tunnel. The Pi needs a working systemd user session. To see logs, run `journalctl --user -u dronepi-dashboard -n 40` on the Pi.
- **Port unavailable** — Check the USB cable, device path and serial permissions. Close other serial clients.
- **Heartbeat only** — The controller is responding, but no supported sensor messages are fresh. The launcher requests missing MAVLink 1 streams at 1 Hz. Set `DRONE_REQUEST_STREAMS=0` to listen passively.
- **Missing readings** — Dashes indicate unknown or stale values. [Live status](http://127.0.0.1:18080/api/status) lists the message types received in the last five seconds.
- **Camera unavailable** — Check the camera logs. Power down the Pi before checking the ribbon cable.

Defaults are `DRONE_HOST=dronepi@dronepi.local`, `DRONE_PORT=/dev/ttyACM0`, `DRONE_BAUD=115200` and `DRONE_LOCAL_PORT=18080`. Use an SSH config alias for custom keys or SSH ports. The dashboard listens only on the Pi’s loopback interface. After a reboot, deploy again to start a new session.

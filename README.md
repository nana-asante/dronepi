# DronePi

DronePi is a Flask dashboard for viewing a Raspberry Pi camera feed and downloading snapshots. It requests a 1280 × 720 MJPEG stream at 24 fps with continuous autofocus.

The **Imagery** tab is functional. Optional USB telemetry adds battery voltage and charge, GPS fix and satellite count, relative altitude and ground speed. Flight, missions and vision remain placeholders.

## Run on the Raspberry Pi

Use Raspberry Pi OS with an autofocus camera such as the Camera Module 3. From the project directory, install the system packages and start the app.

```sh
sudo apt update
sudo apt install python3-flask python3-picamera2 python3-libcamera
python3 app.py
```

Open http://127.0.0.1:8080 on the Pi. To view the dashboard from another computer, open an SSH tunnel on that computer, replacing the username and hostname with your own.

```sh
ssh -N -L 8080:127.0.0.1:8080 username@raspberrypi.local
```

Leave the tunnel running and open http://127.0.0.1:8080 in your browser. The app listens on the Pi’s loopback interface and has no login screen.

## Bench test with an APM controller

Remove propellers and keep the motors unpowered. Use a USB data cable and close other serial clients. Opening a USB serial connection may reset the board. Use this setup only on the bench.

On the Pi, install python3-venv if needed. Keep the system camera packages visible.

```sh
python3 -m venv --system-site-packages .venv
.venv/bin/python -m pip install -r requirements-telemetry.txt
ls -l /dev/serial/by-id/
```

Set DRONE_PORT to the actual controller device. The path below is an example. DRONE_BAUD defaults to 115200. Use your previously tested rate if different.

```sh
DRONE_PORT=/dev/ttyACM0 .venv/bin/python app.py
```

The reader parses MAVLink 1 and defaults to passive listening. Omit DRONE_PORT for camera-only operation. No GPS coordinates are exposed by the dashboard.

- **Port unavailable** means the port cannot be opened. Check the path, serial permissions and other clients.
- **Waiting for heartbeat** means the port opened but no compatible ArduPilot heartbeat has arrived. Check the baud rate.
- **Heartbeat only** means the controller is present but no supported sensor messages have arrived in the last five seconds. A ground station may normally request streams on connection. Set DRONE_REQUEST_STREAMS=1 to enable MAVLink 1 REQUEST_DATA_STREAM for missing EXTENDED_STATUS, POSITION and EXTRA2 streams at 1 Hz. This sends up to three rounds per connection starting two seconds after a heartbeat. No flight commands or parameter writes are sent. Check fresh_messages and stream_requests (rounds sent) at /api/status.
- **Connected** means at least one supported sensor message is fresh. Missing or stale values display as dashes. The GPS flag requires a fresh 3D fix or better.
- **Heartbeat lost** clears all readings after five seconds without a heartbeat.

Run `python -m unittest -v` with Flask and the telemetry dependencies installed on Linux or macOS to test using a simulated serial port.

## Capture a snapshot

Select **Capture & Download** to save the latest frame as a timestamped JPEG. The browser downloads a copy and the Pi keeps one in `captures/`. Git ignores that directory and `data/`.

If the dashboard shows **Camera unavailable**, the app has no frame from the last five seconds. Check the Pi terminal for camera errors.

| Request | Response |
| --- | --- |
| GET / | Dashboard |
| GET /stream | MJPEG feed |
| POST /capture | JPEG attachment or HTTP 503 if no recent frame is available |
| GET /api/status | JSON with camera, link, flight controller, GPS and telemetry readings |

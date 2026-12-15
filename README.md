# DronePi

DronePi is a Flask dashboard for viewing a Raspberry Pi camera feed and downloading snapshots. It requests a 1280 × 720 MJPEG stream at 24 fps with continuous autofocus.

The **Imagery** tab is functional. Flight, missions, telemetry and vision are placeholders. The status endpoint currently reports GPS and the flight controller as disconnected.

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

## Capture a snapshot

Select **Capture & Download** to save the latest frame as a timestamped JPEG. The browser downloads a copy and the Pi keeps one in `captures/`. Git ignores that directory and `data/`.

If the dashboard shows **Camera unavailable**, the app has no frame from the last five seconds. Check the Pi terminal for camera errors.

| Request | Response |
| --- | --- |
| GET / | Dashboard |
| GET /stream | MJPEG feed |
| POST /capture | JPEG attachment or HTTP 503 if no recent frame is available |
| GET /api/status | JSON with camera, flight controller and GPS status |

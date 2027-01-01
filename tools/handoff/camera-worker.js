// The camera owns its connection and clock. Never wait for telemetry or inference.
// Draw directly into the compositor. The dashboard receives a separate,
// bounded sample for recording, drift and depth estimation.
let canvas, ctx, drawing = false, pending, drawn = 0;
async function draw(jpeg) {
  if (!ctx) return;
  pending = jpeg;
  if (drawing) return;
  drawing = true;
  try {
    while (pending) {
      const current = pending;
      pending = null;
      let bitmap;
      try {
        bitmap = await createImageBitmap(current);
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        ctx.drawImage(bitmap, 0, 0);
        drawn++;
      } catch {
        // A damaged frame should not end an otherwise healthy stream.
      } finally {
        bitmap?.close();
      }
    }
  } finally {
    drawing = false;
  }
}

let presenting = true;
let busy = false;
let latest = null;
function deliver() {
  if (busy || !latest) return;
  busy = true;
  postMessage({jpeg: latest, at: Date.now(), drawn});
  latest = null;
}
// Flight Test already polls status. While it is hidden, keep the APM
// monitor alive with read-only requests and never publish them to Simulation.
let backgroundTimer, checking = false;
async function backgroundStatus() {
  if (presenting || checking) return;
  checking = true;
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 2500);
  try {
    const response = await fetch("/api/status", {cache:"no-store", signal:abort.signal});
    await response.arrayBuffer();
  } catch {
    // The relay logs transport failures. Do not touch the camera connection.
  } finally {
    checking = false;
    clearTimeout(timeout);
    if (!presenting) backgroundTimer = setTimeout(backgroundStatus, 1000);
  }
}
onmessage = ({data}) => {
  if (typeof data.present === "boolean") {
    presenting = data.present;
    clearTimeout(backgroundTimer);
    if (!presenting) {
      pending = latest = null;
      backgroundTimer = setTimeout(backgroundStatus, 500);
    }
    return;
  }
  if (data.canvas) {
    canvas = data.canvas;
    ctx = canvas.getContext("2d", {alpha:false});
    return;
  }
  busy = false;
  deliver();
};

const viewerId = Math.random().toString(36).slice(2) + Date.now();
async function receive() {
  const controller = new AbortController();
  let timer;
  function watchdog(ms) {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), ms);
  }
  try {
    watchdog(18000);
    const response = await fetch("/stream?camera=" + viewerId, {
      cache: "no-store", signal: controller.signal,
    });
    if (!response.ok) return "HTTP " + response.status;
    const reader = response.body.getReader();
    // The Pi writes JPEGs as multipart frames. Detect split SOI/EOI markers
    // across arbitrary network reads and bound incomplete image storage.
    const buffer = new Uint8Array(4 * 1024 * 1024);
    let used = 0, previous = 0;
    watchdog(6000);
    while (true) {
      const {value, done} = await reader.read();
      if (done) return "Stream closed";
      for (let i = 0; i < value.length; i++) {
        const byte = value[i];
        if (used) {
          buffer[used++] = byte;
          if (previous === 255 && byte === 217) {
            // Keep consuming the same authenticated stream without decoding
            // or queuing camera images behind Simulation or a hidden tab.
            watchdog(6000);
            if (presenting) latest = new Blob([buffer.subarray(0, used)], {type:"image/jpeg"});
            used = 0;
            if (!presenting) continue;
            draw(latest);
            deliver();
          } else if (used === buffer.length) return "Oversize frame";
        } else if (previous === 255 && byte === 216) {
          buffer[0] = 255;
          buffer[1] = 216;
          used = 2;
        }
        previous = byte;
      }
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    latest = null;
  }
}

(async () => {
  while (true) {
    const reason = await receive().catch(e => e.name === "AbortError" ? "Video stalled" : "Camera unreachable");
    postMessage({reason});
    await new Promise(resolve => setTimeout(resolve, /HTTP 40[13]/.test(reason) ? 8000 : 1000));
  }
})();

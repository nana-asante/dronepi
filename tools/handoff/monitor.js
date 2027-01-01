// Runs only on the normal flight deck served by the Mac relay.
(() => {
  const img = document.querySelector("#cam img");
  if (!img || document.querySelector("#flight-link")) return;
  const bar = document.createElement("div");
  bar.id = "flight-link";
  const css = document.createElement("style");
  css.textContent = `
    #flight-link:not([hidden]){display:flex;flex-wrap:wrap;gap:6px;padding:6px 10px 0}
    #flight-link span{flex:auto;padding:7px 10px;border:1px solid var(--line);border-radius:6px;background:var(--card);font:600 13px system-ui}
    #flight-link span::before{content:"●";margin-right:7px;color:#edac46}
    #flight-link .ok::before{color:#38cc92}
    #flight-link .bad::before{color:#f06459}
    @media(min-width:1051px){#flight-link:not([hidden]) ~ main{height:calc(100dvh - 165px)}}
  `;
  document.head.append(css);
  document.querySelector("header").after(bar);
  function show(...rows) {
    bar.replaceChildren(...rows.map(([text, state]) => {
      const item = document.createElement("span");
      item.className = state || "";
      item.textContent = text;
      return item;
    }));
  }
  const active = () => !document.hidden && ["", "#flight"].includes(location.hash);
  const offline = document.querySelector("#offline");
  let surface;
  let worker, url, lastDisplay = 0, frames = 0, message = "Connecting camera…";
  function release() {
    if (url) URL.revokeObjectURL(url);
    url = null;
  }
  function stop() {
    worker?.terminate();
    worker = null;
    surface?.remove();
    surface = null;
    release();
    img.hidden = true;
    img.removeAttribute("src");
    lastDisplay = frames = 0;
  }
  function waiting(text) {
    message = text;
    if (!active()) return;
    img.hidden = true;
    if (surface) surface.hidden = true;
    offline.hidden = false;
    offline.textContent = text;
    lastDisplay = 0;
    document.querySelector("#feed").textContent = "Waiting";
  }
  function start() {
    if (worker) return;
    const camera = new Worker("/_f450/camera-worker.js");
    worker = camera;
    // Shadow DOM keeps the renderer separate from the simulator's #cam canvas.
    const canvas = document.createElement("canvas");
    if (canvas.transferControlToOffscreen) {
      surface = document.createElement("div");
      surface.id = "camera-surface";
      surface.style.cssText = "position:absolute;inset:0;background:#101518;pointer-events:none";
      canvas.style.cssText = "height:100%;width:100%;object-fit:contain";
      surface.attachShadow({mode:"open"}).append(canvas);
      img.after(surface);
      const target = canvas.transferControlToOffscreen();
      camera.postMessage({canvas:target}, [target]);
    }
    img.dataset.cameraOwner = "worker";
    camera.postMessage({present:active()});
    waiting("Connecting camera…");
    camera.onerror = () => {
      if (camera !== worker) return;
      stop();
      waiting("Camera worker unavailable · retrying");
      setTimeout(() => { if (keepConnected) start(); }, 1000);
    };
    camera.onmessage = async ({data}) => {
      if (worker !== camera) return;
      if (data.reason) {
        waiting(data.reason + " · retrying");
        return;
      }
      try {
        if (!active() || Date.now() - data.at > 2000) return;
        release();
        url = URL.createObjectURL(data.jpeg);
        img.src = url;
        await img.decode();
        if (worker !== camera || !active()) return;
        img.hidden = false;
        offline.hidden = true;
        lastDisplay = performance.now();
        img.dataset.frameAt = String(data.at);
        if (surface && data.drawn) {
          surface.hidden = false;
          frames = data.drawn;
        } else frames++;
      } catch {
        if (worker === camera && active()) waiting("Frame decode failed · retrying");
      } finally {
        if (worker === camera) camera.postMessage("ready");
      }
    };
  }
  let generation = 0;
  let keepConnected = false;
  function reset() {
    generation++;
    bar.hidden = !active();
    if (active()) {
      show(["Checking Mac and Pi…"]);
      keepConnected = true;
      start();
    } else {
      if (surface) surface.hidden = true;
      img.hidden = true;
      lastDisplay = 0;
      release();
    }
    worker?.postMessage({present:active()});
  }
  window.addEventListener("pagehide", () => {
    keepConnected = false;
    stop();
  });
  window.addEventListener("pageshow", e => { if (e.persisted) reset(); });
  window.addEventListener("hashchange", reset);
  document.addEventListener("visibilitychange", reset);
  reset();
  function update(s) {
    const online = s.code === 200 && s.status != null && s.status < 4;
    const login = [401,403].includes(s.code);
    const pi = login ? "Sign in to F450" : s.code === null ? "Waiting for Pi" :
      online ? "Pi online · " + s.status.toFixed(1) + "s ago" : "Pi link stalled";
    const heartbeat = online && s.controller && s.heartbeat != null && s.heartbeat < 3;
    const apm = !online ? "APM · waiting for Pi" : !s.controller ? "APM · heartbeat lost" :
      heartbeat ? "APM · " + s.heartbeat.toFixed(1) + "s ago" : "APM · heartbeat delayed";
    const live = lastDisplay && performance.now() - lastDisplay < 3500 && !img.hidden;
    const video = live ? "Live · " + frames + " frames · " +
      ((performance.now() - lastDisplay)/1000).toFixed(1) + "s ago" :
      lastDisplay ? "Video stalled" : message;
    show(["Mac online", "ok"], [pi, online ? "ok" : "bad"],
      [video, live ? "ok" : "bad"],
      [apm, heartbeat ? "ok" : "bad"],
      [online && s.gps ? "GPS fix" : "GPS waiting", online && s.gps ? "ok" : ""]);
  }
  function poll() {
    if (!active()) return setTimeout(poll, 500);
    const id = generation;
    const req = new XMLHttpRequest();
    req.open("GET", "/_f450/health");
    req.timeout = 2500;
    req.responseType = "json";
    req.onloadend = () => {
      setTimeout(poll, 500);
      if (!active() || id !== generation) return;
      if (req.status === 200 && req.response) update(req.response);
      else show(["Mac relay unavailable · retrying", "bad"]);
    };
    req.send();
  }
  poll();
})();

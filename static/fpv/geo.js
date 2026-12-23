import { aerial } from "./aerial.mjs";
import { offline } from "./offline.mjs";
import { mercator, circumference } from "./map-math.mjs";

const DEG_TO_RAD = Math.PI / 180;
const METERS_PER_LAT_DEGREE = 111320;
const DEFAULT_SIM_LAT = 42.017;
const DEFAULT_SIM_LON = -93.785;
const TN_OVERVIEW_LAT = 35.85;
const TN_OVERVIEW_LON = -86.35;
const TILE_TIMEOUT_MS = 5000;
const TILE_RETRY_COOLDOWN_MS = 30000;
const MAX_CACHED_TILES = 120;
const MIN_ZOOM = 2;
const MAX_ZOOM = 19;
const TILE_PIXELS = 256;
const MIN_TILE_DRAW_PX = 10;
const MAX_LATITUDE = 85;
const TN_BOUNDS = { latMin: 34.96, latMax: 36.69, lonMin: -90.36, lonMax: -81.6 };

const states = new Map();
const tiles = new Map();

/** Load and cache one remote web map tile image with failure cooldown eviction. */
function fetchCachedTile(url, update) {
  const cached = tiles.get(url);
  if (cached && (!cached.failed || Date.now() - cached.failed < TILE_RETRY_COOLDOWN_MS)) {
    return cached;
  }

  const img = new Image();
  const timeout = setTimeout(() => {
    img.failed = Date.now();
    update();
  }, TILE_TIMEOUT_MS);

  img.onload = () => {
    clearTimeout(timeout);
    img.failed = 0;
    update();
  };
  img.onerror = () => {
    clearTimeout(timeout);
    img.failed = Date.now();
    update();
  };

  img.src = url;
  tiles.set(url, img);
  if (tiles.size > MAX_CACHED_TILES) {
    tiles.delete(tiles.keys().next().value);
  }
  return img;
}

/** Attach map layer selector, follow/pin/recenter, virtual site prompt, and pan/zoom controls to a map container. */
function createMapControls(node) {
  const state = { lat: DEFAULT_SIM_LAT, lon: DEFAULT_SIM_LON };
  states.set(node, state);

  const box = document.createElement("div");
  box.className = "geobar";
  box.innerHTML =
    '<select aria-label="Map layer"><option value="TN aerial">TN aerial · offline</option><option value="Offline">TN roads · offline</option><option value="Aerial">Aerial · online</option><option value="Streets">Streets · online</option><option>Local</option></select><button title="Switch between the first fix and following the aircraft">Follow</button><button title="Set virtual origin">Site</button>';
  node.append(box);

  const credit = document.createElement("span");
  credit.className = "attribution";
  node.append(credit);

  state.credit = credit;
  state.menu = box.firstChild;
  state.followButton = box.children[1];
  state.site = box.lastChild;

  state.menu.onchange = () => state.redraw();
  state.followButton.onclick = () => {
    state.follow = state.center ? true : !state.follow;
    state.center = null;
    state.redraw();
  };

  state.site.onclick = () => {
    const val = prompt(
      "Virtual origin in decimal degrees. This anchors the simulated track only. The hangars and terrain are fictional.",
      `${state.lat}, ${state.lon}`,
    );
    if (val === null) return;

    const coords = val.split(",").map((part) => (part.trim() ? Number(part) : NaN));
    if (coords.length !== 2 || !(Math.abs(coords[0]) <= MAX_LATITUDE && Math.abs(coords[1]) <= 180)) {
      return alert("Enter latitude, longitude");
    }

    [state.lat, state.lon] = coords;
    state.menu.value = "Aerial";
    state.center = null;
    state.redraw();
  };

  const canvas = node.querySelector("canvas");
  canvas.style.touchAction = "none";
  canvas.style.cursor = "grab";

  canvas.onpointerdown = (event) => {
    state.drag = [event.clientX, event.clientY];
    canvas.setPointerCapture(event.pointerId);
  };
  canvas.onpointermove = (event) => {
    if (!state.drag || !state.p || state.p.x == null) return;

    const currentCenter = state.center || (state.follow ? state.p : { x: 0, z: 0 });
    state.center = {
      x: currentCenter.x - (event.clientX - state.drag[0]) / state.scale,
      z: currentCenter.z - (event.clientY - state.drag[1]) / state.scale,
    };
    state.drag = [event.clientX, event.clientY];
    state.redraw();
  };
  canvas.onlostpointercapture = () => (state.drag = null);
  canvas.onwheel = (event) => {
    event.preventDefault();
    const zoomIds = node.id === "map" ? ["#plus", "#minus"] : ["#near", "#far"];
    document.querySelector(zoomIds[event.deltaY > 0 ? 1 : 0]).click();
    state.redraw();
  };

  return state;
}

/** Build ordered remote tile fallback URLs (TDOT -> Esri -> OpenStreetMap) for a slippy map cell. */
function buildTileProviders(z, col, row, streetsOnly, insideTennessee) {
  const providers = [];
  if (!streetsOnly) {
    if (insideTennessee) {
      providers.push([
        "TDOT",
        `https://tnmap.tn.gov/arcgis/rest/services/BASEMAPS/IMAGERY_WEB_MERCATOR/MapServer/tile/${z}/${row}/${col}?blankTile=false`,
      ]);
    }
    providers.push([
      "Esri World Imagery",
      `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${row}/${col}`,
    ]);
  }
  providers.push([
    "© OpenStreetMap contributors",
    `https://tile.openstreetmap.org/${z}/${col}/${row}.png`,
  ]);
  return providers;
}

/** Draw online slippy tiles into the viewport and return attribution summary plus offline status. */
function drawOnlineTiles(ctx, width, height, scale, center, circ, lat, lon, node, state) {
  const zoomLevel = Math.max(
    MIN_ZOOM,
    Math.min(MAX_ZOOM, Math.round(Math.log2((scale * circ) / TILE_PIXELS))),
  );
  const gridCount = 2 ** zoomLevel;
  const tilePixels = (scale * circ) / gridCount;
  if (!(tilePixels > MIN_TILE_DRAW_PX) || Math.abs(lat) > MAX_LATITUDE) {
    return true;
  }

  const originCol = center.x * gridCount - width / (2 * tilePixels);
  const originRow = center.y * gridCount - height / (2 * tilePixels);
  const streetsOnly = state.menu.value === "Streets";
  const insideTennessee =
    lat > TN_BOUNDS.latMin &&
    lat < TN_BOUNDS.latMax &&
    lon > TN_BOUNDS.lonMin &&
    lon < TN_BOUNDS.lonMax;

  const sources = new Set();
  let missing = false;

  for (let col = Math.floor(originCol); col < originCol + width / tilePixels; col++) {
    for (let row = Math.floor(originRow); row < originRow + height / tilePixels; row++) {
      let loaded = false;
      for (const [provider, url] of buildTileProviders(zoomLevel, col, row, streetsOnly, insideTennessee)) {
        const image = fetchCachedTile(url, () => {
          if (node.clientWidth) state.redraw();
        });
        if (image.failed) continue;
        if (image.naturalWidth) {
          ctx.drawImage(
            image,
            Math.floor((col - originCol) * tilePixels),
            Math.floor((row - originRow) * tilePixels),
            Math.ceil(tilePixels) + 1,
            Math.ceil(tilePixels) + 1,
          );
          sources.add(provider);
          loaded = true;
        }
        break;
      }
      missing ||= !loaded;
    }
  }

  if (sources.size) {
    state.credit.textContent =
      (state.sim ? "SIM overlay · " : "") +
      [...sources].join(" / ") +
      (missing ? " · partial" : "");
    return false;
  }

  state.credit.textContent =
    "Online tiles unavailable · " + offline(ctx, width, height, scale, center, circ, state);
  return true;
}

/** Render the active offline/online map backdrop beneath flight tracks and return pixel offset deltas. */
export function basemap(ctx, width, height, scale, point, sim, redraw) {
  const node = ctx.canvas.parentNode;
  const state = states.get(node) || createMapControls(node);

  if (state.sim !== sim || state.lastTime > point.time) {
    state.center = null;
    state.follow = Boolean(sim);
    if (state.sim !== sim) state.menu.value = sim ? "Local" : "TN aerial";
  }

  state.sim = sim;
  state.lastTime = point.time;
  state.site.hidden = !sim;
  state.redraw = redraw;
  state.p = point;
  state.scale = scale;
  state.followButton.textContent = state.center ? "Recenter" : state.follow ? "Pin" : "Follow";

  const viewCenter = state.center || (state.follow ? point : { x: 0, z: 0 });
  const dx = (point.x - viewCenter.x) * scale;
  const dz = (point.z - viewCenter.z) * scale;
  const result = { dx: dx || 0, dz: dz || 0, local: true };

  const lat = sim ? state.lat - point.z / METERS_PER_LAT_DEGREE : point.latitude;
  const lon = sim
    ? state.lon + point.x / (METERS_PER_LAT_DEGREE * Math.cos(state.lat * DEG_TO_RAD))
    : point.longitude;
  state.credit.textContent = "";

  const waitingForGps = !sim && point.x == null && node.id === "map";
  state.followButton.disabled = waitingForGps;

  if (waitingForGps && width && height && state.menu.value !== "Local") {
    const overview = offline(
      ctx,
      width,
      height,
      Math.min(width / 900000, height / 300000),
      mercator(TN_OVERVIEW_LAT, TN_OVERVIEW_LON),
      circumference * Math.cos(TN_OVERVIEW_LAT * DEG_TO_RAD),
      state,
    );
    state.credit.textContent = `Tennessee overview · ${overview}`;
    return result;
  }

  if (
    state.menu.value === "Local" ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    !Number.isFinite(point.x) ||
    width <= 0 ||
    height <= 0 ||
    scale <= 0
  ) {
    return result;
  }

  const reference = point.origin || [lat, lon];
  const circ = circumference * Math.cos(reference[0] * DEG_TO_RAD);
  const anchor = mercator(...reference);
  const center = {
    x: anchor.x + (point.origin ? viewCenter.x : viewCenter.x - point.x) / circ,
    y: anchor.y + (point.origin ? viewCenter.z : viewCenter.z - point.z) / circ,
  };

  if (state.menu.value === "TN aerial") {
    const layer = aerial(ctx, width, height, scale, center, circ, state);
    const roads = layer.detailed ? "" : offline(ctx, width, height, scale, center, circ, state);
    state.credit.textContent = [roads, layer.label].filter(Boolean).join(" · ");
    result.local = !layer.loaded;
    return result;
  }

  if (state.menu.value === "Offline") {
    state.credit.textContent = offline(ctx, width, height, scale, center, circ, state);
    return result;
  }

  result.local = drawOnlineTiles(ctx, width, height, scale, center, circ, lat, lon, node, state);
  return result;
}

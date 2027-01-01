import {updateTracks,clearTracks} from "./live-tracks.mjs";
import { DEPTH_WIDTH, DEPTH_HEIGHT, preprocessDepthInput } from "./depth-input.mjs";
import { hangars } from "./hangars.mjs";
import { mountCamera } from "./mount.js";
import * as T from "./three.module.min.js";

const $ = (selector) => document.querySelector(selector);

const SKY_COLOR = 0x90bfdf;
const FOG_DENSITY = 0.008;
const INITIAL_SEED = 411;
const LCG_MULTIPLIER = 16807;
const LCG_MODULUS = 2147483647;
const TEMPORAL_SMOOTH_DELTA = 0.12;
const TEMPORAL_PREV_WEIGHT = 0.65;
const TRIANGLE_DISCONTINUITY_LIMIT = 0.13;
const DEPTH_LO_QUANTILE = 0.02;
const DEPTH_HI_QUANTILE = 0.98;
const MASK_WIDTH=160, MASK_HEIGHT=96;
let maskTarget,maskMaterial;
const maskPixels = new Uint8Array(MASK_WIDTH*MASK_HEIGHT*4);
const MIN_BUILDING_VOTES = 4;
const CENTER_VIEW_THRESHOLD = 0.24;

const TREE_COUNT = 230;
const GRASS_TUFT_COUNT = 1400;

let sim;
let scene;
let renderer;
let cam;
let orbit;
let cloud;
let drone;
let trail;
let previewLine;
let surface;
let previousDepth;
let grid;
let mount;
let depthWorker;
function inferDepth(input) {
  if (!depthWorker) {
    $("#depth").textContent = "Loading model";
    depthWorker = new Worker(new URL("./depth-worker.js", import.meta.url), {type:"module"});
  }
  return new Promise((resolve, reject) => {
    const fail = reason => {
      clearTimeout(timer);
      depthWorker.terminate();
      depthWorker = null;
      reject(new Error(reason));
    };
    const timer = setTimeout(() => fail("Depth worker timeout"), 30000);
    depthWorker.onerror = e => fail(e.message);
    depthWorker.onmessage = ({data}) => {
      clearTimeout(timer);
      if (data.error) return fail(data.error);
      resolve(data);
    };
    depthWorker.postMessage(input, [input.buffer]);
  });
}
let drag;
let angle = 0.58;
let height = 0.47;
let radius = 17;
let busy = false;
let epoch = 0;
let seed = INITIAL_SEED;

export const obstacles = [];

const mode = document.createElement("select");
mode.className = "viewmode";
mode.title = "Spatial rendering";

const warning = document.createElement("div");
warning.id = "warning";
warning.hidden = true;
$("#space").append(mode, warning);

/** Display or hide a spatial-view warning banner. */
function showWarning(text) {
  warning.textContent = text;
  warning.hidden = !text;
}

/** Deterministic Park-Miller PRNG for reproducible virtual foliage and hangars. */
function nextRandom() {
  seed = (seed * LCG_MULTIPLIER) % LCG_MODULUS;
  return seed / LCG_MODULUS;
}

/** Configure directional sunlight, hemisphere fill, sky gradient dome, and shadow map. */
function setupEnvironmentLighting() {
  scene.background = new T.Color(SKY_COLOR);
  scene.fog = new T.FogExp2(SKY_COLOR, FOG_DENSITY);
  scene.add(new T.HemisphereLight(0xfff9ef, 0xb2bbc3, 1.65));

  const sun = new T.DirectionalLight(0xffedce, 2.25);
  sun.position.set(30, 45, 20);
  scene.add(sun);

  renderer.shadowMap.enabled = true;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);

  Object.assign(sun.shadow.camera, {
    left: -62,
    right: 62,
    top: 62,
    bottom: -62,
    near: 0.1,
    far: 160,
  });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.normalBias = 0.035;

  const skyDome = new T.Mesh(
    new T.SphereGeometry(240, 32, 24),
    new T.ShaderMaterial({
      side: T.BackSide,
      vertexShader:
        "varying float y; void main(){y=normalize(position).y;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}",
      fragmentShader:
        "varying float y; void main(){gl_FragColor=vec4(mix(vec3(.87,.91,.93),vec3(.15,.47,.82),smoothstep(-.1,.68,y)),1.);}",
    }),
  );
  scene.add(skyDome);
}

/** Populate the instanced geometry accumulator and synthetic LiDAR point cloud arrays. */
function createSceneAccumulator() {
  const batches = new Map();
  let buildingID=0;
  const pos = [];
  const rgb = [];

  /** Add a transformed primitive box or cone and sample colored surface points for Cloud view. */
  function addItem(x, y, z, w, h, d, color, type = "box", rotation = 0) {
    if (!batches.has(type)) batches.set(type, []);

    const obj = new T.Object3D();
    obj.position.set(x, y, z);
    obj.scale.set(w, h, d);
    obj.rotation.z = rotation;
    obj.updateMatrix();
    batches.get(type).push([obj.matrix, color, buildingID]);

    if (Math.abs(x) > 50 || Math.abs(z) > 55 || w > 100) return;

    const sampleCount = Math.min(4000, (w * h + h * d + w * d) * 16);
    for (let k = 0; k < sampleCount; k++) {
      let u = nextRandom() - 0.5;
      let v = nextRandom() - 0.5;
      let t = nextRandom() - 0.5;

      if (type === "box") {
        const face = nextRandom() * (w * h + h * d + w * d);
        if (face < w * h) t = Math.sign(t) * 0.5;
        else if (face < w * h + h * d) u = Math.sign(u) * 0.5;
        else v = 0.5;
      } else {
        const azimuth = nextRandom() * 6.28;
        u = Math.sin(azimuth) * (0.5 - v) * 0.5;
        t = Math.cos(azimuth) * (0.5 - v) * 0.5;
      }

      const worldPoint = new T.Vector3(u, v, t).applyMatrix4(obj.matrix);
      pos.push(...worldPoint.toArray());
      rgb.push(...new T.Color(color).multiplyScalar(0.55 + nextRandom()).toArray());
    }
  }

  return { batches, pos, rgb, addItem, tag:id=>{buildingID=id;} };
}

/** Add runway markings, the 3m launch pad, terrain hills, four hangars, trees, and grass tufts. */
function populateTerrainAndObstacles({ addItem,tag }) {
  addItem(0, -0.15, 0, 400, 0.25, 400, 0x899855);
  addItem(0, -0.06, 0, 9, 0.12, 150, 0x515760);

  for (let i = -70; i < 71; i += 4) {
    addItem(0, 0.01, i, 0.11, 0.02, 2, 0xeee8cf);
    for (const side of [-1, 1]) {
      addItem(4.2 * side, 0.01, i, 0.09, 0.02, 4, 0xf7f0df);
    }
  }

  // A measured 3 m launch pad gives a visual scale directly below the hover.
  addItem(0, 0.024, 4, 3, 0.01, 3, 0x303942);
  for (const sign of [-1, 1]) {
    addItem(1.4 * sign, 0.034, 4, 0.08, 0.006, 2.88, 0xff981c);
    addItem(0, 0.034, 4 + 1.4 * sign, 2.88, 0.006, 0.08, 0xff981c);
    addItem(0.42 * sign, 0.034, 4, 0.17, 0.006, 1.55, 0xffffff);
    for (let z = -50; z <= 50; z += 5) {
      addItem(3.78 * sign, 0.022, z, 0.55, 0.008, 0.12, 0xffba49);
    }
  }
  addItem(0, 0.034, 4, 0.84, 0.006, 0.17, 0xffffff);

  for (let i = 0; i < 150; i++) {
    addItem(
      nextRandom() * 9 - 4.5,
      0.012,
      nextRandom() * 100 - 50,
      0.04,
      0.01,
      nextRandom() * 2,
      0x616366,
    );
  }

  for (let i = 0; i < 45; i++) {
    const theta = i * 0.33;
    addItem(
      Math.sin(theta) * 123,
      8,
      Math.cos(theta) * 123,
      98,
      14 + nextRandom() * 40,
      84,
      0x5b7282,
      "cone",
    );
  }

  for (const block of hangars) {
    const [x, z] = block;
    obstacles.push(block.slice());
    tag(obstacles.length);
    addItem(x, 2.5, z, 12, 5, 18, 0xc5cacf);
    for (const side of [-1, 1]) {
      addItem(x + 3 * side, 5.8, z, 6.7, 0.24, 18.8, 0x47515a, "box", -side * 0.25);
      for (let zOffset = -9; zOffset <= 9; zOffset += 0.5) {
        addItem(x + 6 * side, 2.5, z + zOffset, 0.095, 5, 0.07, 0xa3a9ab);
      }
      addItem(x + 6.1 * side, 2, z, 0.17, 4, 7, 0xf77319);
      for (let slat = -3; slat < 4; slat++) {
        addItem(x + 6.21 * side, 2, z + slat, 0.05, 4, 0.035, 0x9d401c);
      }
      addItem(x + 6.2 * side, 4.15, z, 0.3, 0.15, 7.5, 0x393e42);
      addItem(x, 2, z + side * 9.02, 7, 4, 0.12, 0x60676b);
    }
  }

  tag(0);
  for (let i = 0; i < TREE_COUNT; i++) {
    const x = (nextRandom() > 0.5 ? 1 : -1) * (7 + nextRandom() * 68);
    const z = nextRandom() * 145 - 72;
    const overlapsObstacle = obstacles.some(
      ([ox, oz, ow, od]) => Math.abs(ox - x) < ow + 1 && Math.abs(oz - z) < od + 1,
    );
    if (overlapsObstacle) continue;

    const treeH = 3 + nextRandom() * 8;
    obstacles.push([x, z, treeH * 0.23, treeH * 0.23, treeH]);
    addItem(x, treeH * 0.2, z, 0.4, treeH * 0.4, 0.4, 0x674732);
    for (let layer = 0; layer < 3; layer++) {
      addItem(
        x,
        treeH * (0.42 + layer * 0.15),
        z,
        treeH * (0.45 - layer * 0.08),
        treeH * 0.55,
        treeH * (0.45 - layer * 0.08),
        [0x284935, 0x39613b, 0x567635][layer],
        "cone",
      );
    }
  }

  for (let i = 0; i < GRASS_TUFT_COUNT; i++) {
    const x = (nextRandom() > 0.5 ? 1 : -1) * (4.6 + nextRandom() * 36);
    addItem(x, 0, nextRandom() * 100 - 50, 0.08, 0.12, 0.09, 0x9da351);
  }
}

/** Construct the 3D orbital drone marker, flight path line, and frustum beam. */
function buildOrbitDroneGroup() {
  drone = new T.Group();
  orbit.add(drone);

  for (let i = 0; i < 4; i++) {
    const armAngle = (i * Math.PI) / 2 + 0.785;
    const bar = new T.Mesh(
      new T.BoxGeometry(0.13, 0.1, 1.65),
      new T.MeshBasicMaterial({ color: 0xffffff }),
    );
    bar.rotation.y = armAngle;
    drone.add(bar);

    const disk = new T.Mesh(
      new T.CylinderGeometry(0.31, 0.31, 0.06, 20),
      new T.MeshBasicMaterial({
        color: i === 1 || i === 2 ? 0xff7520 : 0xffffff,
      }),
    );
    disk.position.set(Math.sin(armAngle) * 0.82, 0.09, Math.cos(armAngle) * 0.82);
    drone.add(disk);
  }

  trail = new T.Line(
    new T.BufferGeometry(),
    new T.LineBasicMaterial({ color: 0xff8417 }),
  );
  orbit.add(trail);

  previewLine = new T.Line(
    new T.BufferGeometry(),
    new T.LineBasicMaterial({ color: 0x39ca95 }),
  );
  previewLine.visible = false;
  orbit.add(previewLine);

  const hull = new T.Mesh(
    new T.BoxGeometry(0.52, 0.25, 0.72),
    new T.MeshBasicMaterial({ color: 0x242830 }),
  );
  drone.add(hull);

  const nose = new T.Mesh(
    new T.BoxGeometry(0.39, 0.12, 0.16),
    new T.MeshBasicMaterial({ color: 0xff7215 }),
  );
  nose.position.z = -0.42;
  drone.add(nose);

  const beam = new T.LineSegments(
    new T.BufferGeometry(),
    new T.LineBasicMaterial({
      color: 0x71e6ff,
      transparent: true,
      opacity: 0.6,
    }),
  );
  drone.add(beam);
  mount = mountCamera(scene, drone, beam);
}

/** Build both the simulated world scene and the matching spatial orbit overview scene. */
function buildSimulatorField() {
  seed = INITIAL_SEED;
  obstacles.length = 0;
  setupEnvironmentLighting();

  const accumulator = createSceneAccumulator();
  populateTerrainAndObstacles(accumulator);

  for (const [type, instances] of accumulator.batches) {
    const geometry =
      type === "box" ? new T.BoxGeometry() : new T.ConeGeometry(0.5, 1, 9);
    const mesh = new T.InstancedMesh(
      geometry,
      new T.MeshLambertMaterial({ flatShading: true }),
      instances.length,
    );
    geometry.setAttribute("buildingID",new T.InstancedBufferAttribute(
      Float32Array.from(instances, entry=>entry[2]),1));
    instances.forEach(([matrix, color], index) => {
      mesh.setMatrixAt(index, matrix);
      mesh.setColorAt(index, new T.Color(color));
    });
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
  }

  setPointCloud(accumulator.pos, accumulator.rgb, 0.068);
  grid = new T.GridHelper(110, 55, 0x526875, 0x29343b);
  orbit.add(grid);

  for (const child of scene.children) {
    if (child.isInstancedMesh || child.isLight) {
      const copy = child.clone();
      copy.castShadow = false;
      if (copy.isInstancedMesh) copy.receiveShadow = false;
      orbit.add(copy);
    }
  }

  buildOrbitDroneGroup();
}

/** Replace the spatial point cloud geometry in the orbit view while disposing old GPU buffers. */
function setPointCloud(pos, rgb, size) {
  if (cloud) {
    orbit.remove(cloud);
    cloud.geometry.dispose();
    cloud.material.dispose();
  }

  const geometry = new T.BufferGeometry();
  geometry.setAttribute("position", new T.Float32BufferAttribute(pos, 3));
  geometry.setAttribute("color", new T.Float32BufferAttribute(rgb, 3));
  cloud = new T.Points(
    geometry,
    new T.PointsMaterial({ size, vertexColors: true }),
  );
  orbit.add(cloud);
}

/** Reset orbital spherical camera angles and zoom radius to defaults for sim vs live Pi. */
function resetOrbitCamera() {
  angle = sim ? 0.58 : 0.24;
  height = sim ? 0.47 : 0.12;
  radius = sim ? 11 : 5.8;
}

/** Create the shared WebGLRenderer and attach pointer orbit + wheel zoom handlers once. */
function ensureWebGLRenderer() {
  if (renderer) return;

  renderer = new T.WebGLRenderer({
    antialias: true,
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));

  for (const id of ["cam", "space"]) {
    $(`#${id}`).prepend(document.createElement("canvas"));
  }

  const spaceEl = $("#space");
  spaceEl.onpointerdown = (event) => {
    drag = event;
    spaceEl.setPointerCapture(event.pointerId);
  };
  spaceEl.onpointermove = (event) => {
    if (!drag) return;
    angle -= (event.clientX - drag.clientX) * 0.009;
    height = Math.max(-1.4, Math.min(1.5, height + (event.clientY - drag.clientY) * 0.009));
    drag = event;
  };
  spaceEl.onlostpointercapture = () => (drag = null);
  spaceEl.onwheel = (event) => {
    event.preventDefault();
    radius = Math.max(2, Math.min(60, radius * Math.exp(0.002 * event.deltaY)));
  };
  $("#resetView").onclick = resetOrbitCamera;
}

/** Initialize or switch the 3D scene and spatial view panels between Simulation and Flight test. */
export function init(isSim) {
  epoch++;
  sim = isSim;
  const viewOptions = sim ? ["Solid", "Cloud"] : ["Surface", "Depth color", "Splats"];
  mode.innerHTML = viewOptions.map((name) => `<option>${name}</option>`).join("");

  previousDepth = surface = null;
  showWarning(sim ? "" : "Waiting for the Pi camera");
  resetOrbitCamera();
  ensureWebGLRenderer();

  for (const oldScene of [scene, orbit]) {
    oldScene?.traverse((obj) => {
      obj.shadow?.dispose();
      obj.geometry?.dispose();
      obj.material?.dispose();
      if (obj.isInstancedMesh) obj.dispose();
    });
  }

  renderer.shadowMap.needsUpdate = false;
  cloud = null;
  scene = new T.Scene();
  orbit = new T.Scene();
  orbit.background = new T.Color(0x101518);
  cam = new T.PerspectiveCamera(71, 1, 0.06, 350);

  $("#cam canvas").hidden = !sim;
  if (sim) buildSimulatorField();
}

/** Render one Three.js world scene into its paired 2D DOM canvas. */
function drawSceneToCanvas(id, world, camera = cam) {
  const outputCanvas = $(`${id} canvas`);
  const width = outputCanvas.clientWidth;
  const height = outputCanvas.clientHeight;
  if (!width || !height) return;

  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setSize(width, height, false);
  renderer.render(world, camera);

  const src = renderer.domElement;
  if (outputCanvas.width !== src.width || outputCanvas.height !== src.height) {
    outputCanvas.width = src.width;
    outputCanvas.height = src.height;
  }
  outputCanvas.getContext("2d").drawImage(src, 0, 0);
}

/** Render both the FPV camera view (in sim) and the 3D spatial orbit view on each frame. */
export function render(point, path, previewPath = null) {
  if (!renderer) return;

  const target = new T.Vector3();
  if (sim) {
    const output = $("#cam canvas");
    const leg = point.goal?.step;
    const tilt =
      leg?.[0] === "inspect"
        ? (-Math.atan2(point.alt - 3, Math.hypot(leg[4] - point.x, leg[5] - point.z)) * 180) / Math.PI
        : Number($("#tilt").value);

    mount.align(point, tilt, output.clientWidth / (output.clientHeight || 1));
    target.copy(drone.position);
    drawSceneToCanvas("#cam", scene, mount.lens);
    mount.overlay(output, point);

    const solid = mode.value === "Solid";
    for (const obj of orbit.children) {
      if (obj.isInstancedMesh) obj.visible = solid;
    }
    grid.visible = cloud.visible = !solid;
    height = Math.max(0.045, height);
    target.y = Math.max(target.y, 1.1);

    if (path.length > 1) {
      trail.geometry.dispose();
      trail.geometry = new T.BufferGeometry().setFromPoints(
        path.map((sample) => new T.Vector3(sample.x, Math.max(0.14, sample.alt), sample.z)),
      );
      trail.visible = true;
    } else {
      trail.visible = false;
    }

    if (previewLine) {
      if (previewPath?.points?.length > 1) {
        previewLine.geometry.dispose();
        previewLine.geometry = new T.BufferGeometry().setFromPoints(
          previewPath.points.map((pt) => new T.Vector3(pt.x, Math.max(0.18, pt.alt ?? point.alt ?? 1), pt.z)),
        );
        previewLine.material.color.setHex(previewPath.ok === false ? 0xef6359 : 0x39ca95);
        previewLine.visible = true;
      } else {
        previewLine.visible = false;
      }
    }
  }

  if (!sim && surface) {
    surface.visible = mode.value !== "Splats";
    cloud.visible = !surface.visible;
    surface.geometry.setAttribute(
      "color",
      surface.geometry.getAttribute(mode.value === "Depth color" ? "heat" : "photo"),
    );
  }

  cam.position
    .set(
      Math.sin(angle) * Math.cos(height),
      Math.sin(height),
      Math.cos(angle) * Math.cos(height),
    )
    .multiplyScalar(radius)
    .add(target);
  cam.lookAt(target);
  drawSceneToCanvas("#space", orbit);
}

/** Hide live depth surface meshes when the Pi camera stream goes offline. */
export function clearDepth() {
  clearTracks();
  epoch++;
  if (sim) return;
  if (cloud) cloud.visible = false;
  if (surface) surface.visible = false;
  previousDepth = null;
  showWarning("No frames · Check the Pi camera connection");
}

/** Reconstruct 3D triangle mesh and vertex point cloud buffers from normalized relative depths. */
function buildDepthGeometryBuffers(depths, pixels, aspectRatio) {
  const pixelCount = DEPTH_WIDTH * DEPTH_HEIGHT;
  const sorted = depths.slice().sort();
  const lo = sorted[Math.floor(pixelCount * DEPTH_LO_QUANTILE)];
  const hi = sorted[Math.floor(pixelCount * DEPTH_HI_QUANTILE)];

  const heat = [];
  const indices = [];
  const smoothed = new Float32Array(pixelCount);
  const pos = [];
  const rgb = [];

  for (let i = 0; i < pixelCount; i++) {
    let val = Math.max(0, Math.min(1, (depths[i] - lo) / (hi - lo || 1)));
    if (previousDepth && Math.abs(previousDepth[i] - val) < TEMPORAL_SMOOTH_DELTA) {
      val = TEMPORAL_PREV_WEIGHT * previousDepth[i] + (1 - TEMPORAL_PREV_WEIGHT) * val;
    }
    smoothed[i] = val;

    const depthZ = 8 / (1 + 1.75 * val);
    heat.push(...new T.Color().setHSL(0.65 * (1 - val), 0.85, 0.48).toArray());

    if (i >= DEPTH_WIDTH && i % DEPTH_WIDTH) {
      const topLeft = i - DEPTH_WIDTH - 1;
      const topRight = i - DEPTH_WIDTH;
      const bottomLeft = i - 1;
      for (const tri of [
        [topLeft, topRight, bottomLeft],
        [bottomLeft, topRight, i],
      ]) {
        const d0 = smoothed[tri[0]];
        const d1 = smoothed[tri[1]];
        const d2 = smoothed[tri[2]];
        if (Math.max(d0, d1, d2) - Math.min(d0, d1, d2) < TRIANGLE_DISCONTINUITY_LIMIT) {
          indices.push(...tri);
        }
      }
    }

    pos.push(
      ((i % DEPTH_WIDTH) / DEPTH_WIDTH - 0.5) * depthZ * 1.35,
      (0.5 - Math.floor(i / DEPTH_WIDTH) / DEPTH_HEIGHT) * depthZ * 1.35 * aspectRatio,
      4.5 - depthZ,
    );
    for (let ch = 0; ch < 3; ch++) rgb.push((pixels[4 * i + ch] / 255) ** 2.2);
  }

  previousDepth = smoothed;
  return { pos, rgb, heat, indices };
}

/** Update Three.js surface mesh and Gaussian splat point cloud shader from depth buffers. */
function applyDepthMeshes({ pos, rgb, heat, indices }) {
  if (surface) {
    orbit.remove(surface);
    surface.geometry.dispose();
    surface.material.dispose();
  }

  const geo = new T.BufferGeometry();
  geo.setAttribute("position", new T.Float32BufferAttribute(pos, 3));
  geo.setAttribute("photo", new T.Float32BufferAttribute(rgb, 3));
  geo.setAttribute("heat", new T.Float32BufferAttribute(heat, 3));
  geo.setIndex(indices);

  surface = new T.Mesh(
    geo,
    new T.MeshBasicMaterial({ vertexColors: true, side: T.DoubleSide }),
  );
  orbit.add(surface);

  setPointCloud(pos, rgb, 0.072);
  cloud.material.dispose();
  cloud.material = new T.ShaderMaterial({
    transparent: true,
    vertexColors: true,
    depthWrite: false,
    vertexShader:
      "varying vec3 rgb; void main(){vec4 v=modelViewMatrix*vec4(position,1.);gl_Position=projectionMatrix*v;gl_PointSize=clamp(36./max(.1,-v.z),2.,24.);rgb=color;}",
    fragmentShader:
      "varying vec3 rgb;void main(){vec2 d=gl_PointCoord-.5;gl_FragColor=vec4(pow(rgb,vec3(.4545)),.94*exp(-15.*dot(d,d)));}",
  });
}

/** Run local WebAssembly monocular relative depth estimation on a live Pi camera frame. */
export async function estimate(img) {
  if (busy || sim || !img.naturalWidth || img.complete===false) return;
  const frameTime=Number(img.dataset.frameAt);
  if(Number.isFinite(frameTime) && Date.now()-frameTime>1000){clearTracks();return;}

  const version = epoch;
  busy = true;
  try {
    const prepared = preprocessDepthInput(img);
    if (prepared.rejectedReason) {
      clearTracks();
      previousDepth = null;
      $("#depth").textContent = "Paused";
      showWarning(prepared.rejectedReason);
      return;
    }

    const aspect = img.naturalHeight / img.naturalWidth;
    const prediction = await inferDepth(prepared.buffer);
    if (version !== epoch) return;

    const buffers = buildDepthGeometryBuffers(
      prediction,
      prepared.pixels,
      aspect,
    );
    if(Number.isFinite(frameTime)) updateTracks(previousDepth,DEPTH_WIDTH,DEPTH_HEIGHT,frameTime,prepared.pixels);
    applyDepthMeshes(buffers);
    showWarning("");
    $("#depth").textContent = "Relative depth";
  } catch (error) {
    console.error(error);
    if (version === epoch) {
      $("#depth").textContent = "Unavailable";
      showWarning("Depth model unavailable · Reload the page");
    }
  } finally {
    busy = false;
  }
}

/** Render a small object-ID image using the actual FPV lens and depth buffer.
 * Trees, partial roofs and other occluders use the same meshes the pilot sees.
 * No extra render is copied to the displayed canvas.
 */
export function visibleBuildings() {
  if (!sim || !mount?.lens) return [];
  maskTarget ??= new T.WebGLRenderTarget(MASK_WIDTH,MASK_HEIGHT);
  maskMaterial ??= new T.ShaderMaterial({
    vertexShader:`
      varying float id;
      #ifdef USE_INSTANCING
      attribute float buildingID;
      #endif
      void main() {
        vec4 p=vec4(position,1.0);
        id=0.0;
        #ifdef USE_INSTANCING
        p=instanceMatrix*p;
        id=buildingID;
        #endif
        gl_Position=projectionMatrix*modelViewMatrix*p;
      }`,
    fragmentShader:`varying float id; void main(){gl_FragColor=vec4(id/255.0,0.0,0.0,1.0);}`
  });
  const target=renderer.getRenderTarget(), background=scene.background, material=scene.overrideMaterial;
  try {
    scene.overrideMaterial=maskMaterial;
    scene.background=new T.Color(0);
    renderer.setRenderTarget(maskTarget);
    renderer.render(scene,mount.lens);
    renderer.readRenderTargetPixels(maskTarget,0,0,MASK_WIDTH,MASK_HEIGHT,maskPixels);
  } finally {
    renderer.setRenderTarget(target);
    scene.overrideMaterial=material;
    scene.background=background;
  }
  const votes=new Map();
  for(let i=0;i<maskPixels.length;i+=4) {
    const id=maskPixels[i];
    if(!id || id>hangars.length) continue;
    const vote=votes.get(id) || {block:obstacles[id-1],count:0,sum:0,vertical:0};
    vote.count++;
    vote.sum+=((i/4)%MASK_WIDTH+0.5)/MASK_WIDTH;
    vote.vertical+=1-(Math.floor(i/4/MASK_WIDTH)+0.5)/MASK_HEIGHT;
    votes.set(id,vote);
  }
  return [...votes.values()].filter(v=>v.count>=MIN_BUILDING_VOTES).map(v=>{
    const screenX=v.sum/v.count, screenY=v.vertical/v.count;
    const u=2*screenX-1;
    return {...v,screenX,screenY,side:u < -CENTER_VIEW_THRESHOLD ? "left" : u>CENTER_VIEW_THRESHOLD ? "right":"center"};
  }).sort((a,b)=>b.count-a.count);
}

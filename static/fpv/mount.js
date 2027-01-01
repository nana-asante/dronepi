import * as T from "./three.module.min.js";

const DEG_TO_RAD = Math.PI / 180;
const FPV_FOV_DEG = 78;
const CAMERA_NEAR_M = 0.009;
const CAMERA_FAR_M = 350;
const MIN_LENS_ALTITUDE_M = 0.14;
const BELLY_TILT_THRESHOLD_DEG = -45;
const ARM_HALF_SPAN_M = 0.225;
const FRUSTUM_BEAM_DEPTH_M = 3;
const SPIN_BLADE_RAD_PER_SEC = 59;
const IDLE_BLADE_ANGLE_RAD = 0.45;
const COMPASS_LABELS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

/** Build the 3D F450 X-frame airframe meshes, FPV lens, frustum beam, and spinning rotor blades. */
// Nominal F450 X-frame geometry, in metres. Mount offsets are illustrative.
export function mountCamera(scene, marker, beam) {
  const rig = new T.Group();
  const lens = new T.PerspectiveCamera(FPV_FOV_DEG, 1, CAMERA_NEAR_M, CAMERA_FAR_M);
  scene.add(rig);
  rig.add(lens);

  /** Create a positioned mesh inside the airframe rig with optional transparency. */
  function addPart(geometry, color, x, y, z, alpha = 1) {
    const mesh = new T.Mesh(
      geometry,
      new T.MeshStandardMaterial({
        color,
        metalness: 0.2,
        roughness: 0.6,
        transparent: alpha < 1,
        opacity: alpha,
        depthWrite: alpha === 1,
        side: T.DoubleSide,
      }),
    );
    mesh.position.set(x, y, z);
    rig.add(mesh);
    return mesh;
  }

  const rotors = [];
  for (const side of [-1, 1]) {
    for (const end of [-1, 1]) {
      const armX = (side * ARM_HALF_SPAN_M) / Math.SQRT2;
      const armZ = (end * ARM_HALF_SPAN_M) / Math.SQRT2;
      const arm = addPart(
        new T.BoxGeometry(0.034, 0.023, ARM_HALF_SPAN_M),
        end < 0 ? 0xe95412 : 0x22252b,
        armX / 2,
        0,
        armZ / 2,
      );
      arm.rotation.y = (side * end * Math.PI) / 4;

      addPart(new T.CylinderGeometry(0.022, 0.022, 0.013, 24), 0x272b33, armX, 0.016, armZ);
      addPart(new T.CylinderGeometry(0.016, 0.016, 0.026, 24), 0x484d53, armX, 0.034, armZ);
      addPart(new T.CylinderGeometry(0.007, 0.009, 0.013, 16), 0xaaaeb1, armX, 0.055, armZ);

      const disk = addPart(new T.CircleGeometry(0.119, 56), 0x151922, armX, 0.05, armZ, 0.085);
      disk.rotation.x = -Math.PI / 2;

      const blade = addPart(new T.BoxGeometry(0.238, 0.002, 0.014), 0x292b30, armX, 0.05, armZ, 0.13);
      rotors.push({ disk, blade, side: side * end });
    }
  }

  let frustumKey;

  /** Sync 3D camera, third-person marker, FOV beam frustum, and rotor animation to airframe pose. */
  function align(point, tiltDeg, aspect) {
    rig.position.set(point.x, Math.max(MIN_LENS_ALTITUDE_M, point.alt), point.z);
    if (Array.isArray(point.quat) && point.quat.length === 4) {
      rig.quaternion.set(point.quat[1], point.quat[2], point.quat[3], point.quat[0]);
    } else {
      rig.rotation.set(point.pitch * DEG_TO_RAD, -point.yaw * DEG_TO_RAD, -point.roll * DEG_TO_RAD, "YXZ");
    }

    // Use a belly camera for steep ground inspection instead of looking through the frame.
    if (tiltDeg <= BELLY_TILT_THRESHOLD_DEG) lens.position.set(0, -0.055, -0.068);
    else lens.position.set(0, 0.135, -0.084);
    lens.rotation.x = tiltDeg * DEG_TO_RAD;

    marker.position.copy(rig.position);
    marker.quaternion.copy(rig.quaternion);
    beam.position.copy(lens.position);
    beam.quaternion.copy(lens.quaternion);

    if (frustumKey !== aspect) {
      const halfY = FRUSTUM_BEAM_DEPTH_M * Math.tan((lens.fov * DEG_TO_RAD) / 2);
      const halfX = halfY * aspect;
      const corners = [
        [-halfX, -halfY, -FRUSTUM_BEAM_DEPTH_M],
        [halfX, -halfY, -FRUSTUM_BEAM_DEPTH_M],
        [halfX, halfY, -FRUSTUM_BEAM_DEPTH_M],
        [-halfX, halfY, -FRUSTUM_BEAM_DEPTH_M],
      ];
      const segments = corners.flatMap((corner, i) => [
        [0, 0, 0],
        corner,
        corner,
        corners[(i + 1) % 4],
      ]);
      beam.geometry.dispose();
      beam.geometry = new T.BufferGeometry().setFromPoints(
        segments.map((coords) => new T.Vector3(...coords)),
      );
      frustumKey = aspect;
    }

    for (const { disk, blade, side } of rotors) {
      disk.visible = point.armed;
      blade.rotation.y = side * (point.armed ? (point.elapsed || 0) * SPIN_BLADE_RAD_PER_SEC : IDLE_BLADE_ANGLE_RAD);
      blade.material.opacity = point.armed ? 0.065 : 1;
    }
  }

  /** Draw artificial horizon and compass heading HUD over the rendered FPV canvas. */
  function overlay(canvas, point) {
    const ctx = canvas.getContext("2d");
    const width = canvas.width;
    const height = canvas.height;
    if (!width || !height) return;

    const up = new T.Vector3(0, 1, 0).applyQuaternion(
      lens.getWorldQuaternion(new T.Quaternion()).invert(),
    );
    const focalPx = (0.5 * height) / Math.tan((lens.fov * DEG_TO_RAD) / 2);

    ctx.save();
    ctx.shadowColor = "#000";
    ctx.shadowBlur = 3;
    ctx.lineWidth = Math.max(1, height / 380);
    ctx.strokeStyle = "#ffffffdf";
    ctx.fillStyle = "white";

    if (Math.abs(up.y) > 0.08) {
      ctx.save();
      ctx.translate(width / 2, height / 2 - (focalPx * up.z) / up.y);
      ctx.rotate(Math.atan2(up.x, up.y));
      ctx.setLineDash([width * 0.02, width * 0.012]);
      ctx.beginPath();
      for (const sign of [-1, 1]) {
        ctx.moveTo(sign * width * 0.065, 0);
        ctx.lineTo(sign * width * 0.25, 0);
      }
      ctx.stroke();
      ctx.restore();
    }

    const fontSize = Math.max(11, height * 0.033);
    ctx.font = `bold ${fontSize}px monospace`;
    ctx.textAlign = "right";
    const heading = Math.round(point.yaw) % 360;
    const cardinal = COMPASS_LABELS[Math.round(heading / 45) % 8];
    ctx.fillText(
      `${cardinal} ${String(heading).padStart(3, "0")}°`,
      width - fontSize,
      height - fontSize * 1.25,
    );
    ctx.restore();
  }

  return { lens, align, overlay };
}

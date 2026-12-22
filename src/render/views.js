// Camera angle definitions and the framing math behind them.
//
// World layout (set up by placeModel in main.js):
//   origin = centre of the model's footprint, on the floor (y = 0)
//   +X = the model's right as seen from the front, +Y = up, +Z = out of the front
//
// Angles around the model:
//   rotate 0° = straight in front, +90° = from the right, ±180° = from behind
//   height 0° = level with the look-at point, 90° = straight down
//
// Two kinds of shot:
//   'full'  — the whole model is fitted into the frame (tight, using its box corners)
//   'close' — a detail shot that frames a sphere around an anchor point on the model

import { MathUtils, Raycaster, Sphere, Vector3 } from 'three/webgpu';

export const VIEWS = {
  front: {
    label: 'Front',
    description: 'Straight on, at eye level',
    kind: 'full',
    rotate: 0,
    height: 6,
    lens: 50,
  },
  back: {
    label: 'Back',
    description: 'From behind',
    kind: 'full',
    rotate: 180,
    height: 12,
    lens: 50,
  },
  threeQuarter: {
    label: '3/4 view',
    description: 'Front-left angle — the hero shot',
    kind: 'full',
    rotate: -35,
    height: 15,
    lens: 50,
  },
  side: {
    label: 'Side profile',
    description: 'From the right, shows the depth',
    kind: 'full',
    rotate: 90,
    height: 5,
    lens: 50,
  },
  handCloseup: {
    label: 'Hand closeup',
    description: 'Armrest detail, from above',
    kind: 'close',
    anchor: 'arm',
    rotate: 30,
    height: 28,
    lens: 70,
    // Radius of the framed area, as a fraction of the model's largest dimension
    frame: 0.26,
  },
  leftCloseup: {
    label: 'Left closeup',
    description: 'Detail of the left side',
    kind: 'close',
    anchor: 'left',
    rotate: -48,
    height: 14,
    lens: 60,
    frame: 0.3,
  },
  rightCloseup: {
    label: 'Right closeup',
    description: 'Detail of the right side',
    kind: 'close',
    anchor: 'right',
    rotate: 48,
    height: 14,
    lens: 60,
    frame: 0.3,
  },
  dimensions: {
    label: 'Dimensions',
    description: 'Size guide with a 5′9″ person',
    kind: 'dimensions',
    rotate: -32,
    height: 9,
    lens: 50,
  },
};

export const VIEW_ORDER = Object.keys(VIEWS);

export const SENSOR_HEIGHT = 24; // mm, full-frame sensor
export const LENS_LIMITS = [18, 200];
export const HEIGHT_LIMITS = [-30, 88];

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function fovFromLens(lens) {
  return MathUtils.radToDeg(2 * Math.atan(SENSOR_HEIGHT / (2 * lens)));
}

export function lensFromFov(fov) {
  return SENSOR_HEIGHT / (2 * Math.tan(MathUtils.degToRad(fov) / 2));
}

export function wrapDegrees(deg) {
  return ((((deg + 180) % 360) + 360) % 360) - 180;
}

// Camera position on an orbit around `target`.
export function positionFromOrbit(target, rotate, height, distance) {
  const az = MathUtils.degToRad(rotate);
  const el = MathUtils.degToRad(height);
  return new Vector3(
    target.x + distance * Math.cos(el) * Math.sin(az),
    target.y + distance * Math.sin(el),
    target.z + distance * Math.cos(el) * Math.cos(az)
  );
}

// ---------------------------------------------------------------------------
// Anchors for the close-up shots, measured from the model's real surface
// ---------------------------------------------------------------------------

// Height of the model's top surface at (x, z), found by casting a ray straight
// down. Returns null where the ray misses the model.
function surfaceHeight(raycaster, meshes, box, x, z) {
  const origin = new Vector3(x, box.max.y + (box.max.y - box.min.y) * 0.5 + 0.01, z);
  raycaster.set(origin, new Vector3(0, -1, 0));
  raycaster.far = Infinity;
  const hits = raycaster.intersectObjects(meshes, false);
  return hits.length ? hits[0].point.y : null;
}

// Works out where each close-up should look.
//   arm   — the top of the right armrest, where a hand rests
//   left  — the left end of the model, in front, around mid height
//   right — the same on the right
export function computeAnchors(root, box) {
  const meshes = [];
  root.traverseVisible((obj) => {
    if (obj.isMesh) meshes.push(obj);
  });

  const raycaster = new Raycaster();
  const size = box.getSize(new Vector3());
  const halfX = size.x / 2;
  const halfZ = size.z / 2;
  const h = size.y;

  // Armrest: scan the front half of the model near its right edge and take
  // the highest surface. On a sofa or chair that is the top of the arm.
  // Among points at (nearly) that height, the one nearest the front-middle
  // of the arm is used — that's where a hand rests.
  const candidates = [];
  for (const fx of [0.9, 0.84, 0.78]) {
    for (const fz of [-0.1, 0.1, 0.3, 0.5, 0.7]) {
      const x = box.min.x + halfX + halfX * fx;
      const z = box.min.z + halfZ + halfZ * fz;
      const y = surfaceHeight(raycaster, meshes, box, x, z);
      // Ignore hits that are really the back rest (taller than 90% of the model)
      if (y !== null && y < box.min.y + h * 0.9) candidates.push({ point: new Vector3(x, y, z), fx, fz });
    }
  }
  let arm = null;
  if (candidates.length) {
    const top = Math.max(...candidates.map((c) => c.point.y));
    const near = candidates.filter((c) => c.point.y >= top - h * 0.03);
    near.sort((a, b) => Math.abs(a.fz - 0.3) - Math.abs(b.fz - 0.3) || Math.abs(a.fx - 0.84) - Math.abs(b.fx - 0.84));
    arm = near[0].point;
  }
  if (!arm) arm = new Vector3(box.min.x + halfX * 1.82, box.min.y + h * 0.6, box.min.z + halfZ * 1.2);

  const sideAnchor = (sign) => {
    const x = box.min.x + halfX + sign * halfX * 0.62;
    const z = box.min.z + halfZ + halfZ * 0.4;
    const top = surfaceHeight(raycaster, meshes, box, x, z);
    const y = top !== null ? box.min.y + (top - box.min.y) * 0.6 : box.min.y + h * 0.45;
    return new Vector3(x, y, z);
  };

  return { arm, left: sideAnchor(-1), right: sideAnchor(1) };
}

// ---------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------

const _corner = new Vector3();

// Distance along the orbit direction at which every corner of `box` fits in
// the camera's frame, leaving `margin` (fraction of the frame) on each side.
// Uses a binary search with the real perspective projection, so the model
// fills the frame tightly whatever its shape.
export function fitBoxDistance(camera, target, rotate, height, box, margin = 0.08) {
  const corners = [];
  for (let i = 0; i < 8; i++) {
    corners.push(
      new Vector3(
        i & 1 ? box.max.x : box.min.x,
        i & 2 ? box.max.y : box.min.y,
        i & 4 ? box.max.z : box.min.z
      )
    );
  }
  const radius = box.getBoundingSphere(new Sphere()).radius;
  const limit = 1 - margin * 2;

  const fits = (distance) => {
    camera.position.copy(positionFromOrbit(target, rotate, height, distance));
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
    for (const c of corners) {
      _corner.copy(c).project(camera);
      // Behind the camera, or outside the frame
      if (_corner.z > 1 || Math.abs(_corner.x) > limit || Math.abs(_corner.y) > limit) return false;
    }
    return true;
  };

  let lo = radius * 0.05;
  let hi = radius * 2;
  let guard = 0;
  while (!fits(hi) && guard++ < 40) hi *= 1.6;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

// A level camera (no tilt) with a shifted frame, like a photographer's shift
// lens: vertical lines stay perfectly vertical, and the frame is moved up or
// down to compose the shot instead of tilting the camera. Returns orbit
// parameters plus `shift` — fractions of the frame for camera.setViewOffset.
export function fitShiftedView(camera, rotate, eyeY, box, margin = 0.05) {
  const corners = [];
  for (let i = 0; i < 8; i++) {
    corners.push(
      new Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z)
    );
  }
  const centre = box.getCenter(new Vector3());
  const target = new Vector3(centre.x, eyeY, centre.z);
  camera.clearViewOffset();

  const measure = (distance) => {
    camera.position.copy(positionFromOrbit(target, rotate, 0, distance));
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
    const r = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, behind: false };
    for (const c of corners) {
      _corner.copy(c).project(camera);
      if (_corner.z > 1) r.behind = true;
      r.minX = Math.min(r.minX, _corner.x);
      r.maxX = Math.max(r.maxX, _corner.x);
      r.minY = Math.min(r.minY, _corner.y);
      r.maxY = Math.max(r.maxY, _corner.y);
    }
    return r;
  };
  const limit = 2 * (1 - margin);
  const fits = (distance) => {
    const r = measure(distance);
    return !r.behind && r.maxX - r.minX <= limit && r.maxY - r.minY <= limit;
  };

  const radius = box.getBoundingSphere(new Sphere()).radius;
  let lo = radius * 0.2;
  let hi = radius * 2;
  let guard = 0;
  while (!fits(hi) && guard++ < 40) hi *= 1.6;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) hi = mid;
    else lo = mid;
  }
  const r = measure(hi);
  return {
    target,
    rotate,
    height: 0,
    distance: hi,
    // Centre the content: positive x moves the frame right, positive y moves it down
    shift: { x: (r.minX + r.maxX) / 4, y: -(r.minY + r.maxY) / 4 },
  };
}

// Distance at which a sphere of `radius` fills the smaller side of the frame.
export function fitSphereDistance(camera, radius) {
  const vFov = MathUtils.degToRad(camera.fov);
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
  return radius / Math.sin(Math.min(vFov, hFov) / 2);
}


// Full camera setup for a view: { target, position, fov }.
// `framing` comes from main.js: { box, size, radius, anchors }.
export function computeViewCamera(key, camera, framing, lensOverride = null) {
  const view = VIEWS[key];
  const lens = lensOverride ?? view.lens;
  camera.fov = fovFromLens(lens);
  camera.updateProjectionMatrix();

  if (view.kind === 'dimensions') {
    // Frames the model together with its arrows and the person (framing.dimsBox,
    // from render/dimensions.js), so nothing of the size guide is cut off
    const box = framing.dimsBox || framing.box;
    // Eye a little above the top of the product, looking level (verticals upright)
    const eyeY = clamp(framing.size.y * 1.3, framing.size.y * 0.6, 1.6);
    // Every label should sit in a gap in its arrow. On a wide, shallow product
    // the depth arrow is short from the standard angle, so the camera turns a
    // little further to the side until it's long enough (labelSlack >= 1).
    let best = null;
    for (const rotate of [view.rotate, view.rotate - 4, view.rotate - 8, view.rotate - 12, view.rotate - 16]) {
      const shot = fitShiftedView(camera, rotate, eyeY, box, 0.045);
      const slack = framing.dimsLabelSlack ? framing.dimsLabelSlack(camera) : Infinity;
      if (slack >= 1) return { ...shot, lens };
      if (!best || slack > best.slack) best = { shot, slack };
    }
    // Still too short (very small or unusual products): the closest fit; any
    // label that can't sit in its gap is placed beside its line instead.
    return { ...best.shot, lens };
  }

  if (view.kind === 'full') {
    const target = new Vector3(0, framing.size.y * 0.45, 0);
    const distance = fitBoxDistance(camera, target, view.rotate, view.height, framing.box);
    return { target, rotate: view.rotate, height: view.height, distance, lens };
  }

  const target = framing.anchors[view.anchor].clone();
  const maxDim = Math.max(framing.size.x, framing.size.y, framing.size.z);
  const distance = fitSphereDistance(camera, maxDim * view.frame);
  return { target, rotate: view.rotate, height: view.height, distance, lens };
}

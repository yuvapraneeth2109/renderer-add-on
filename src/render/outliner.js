// Outliner: the model's own parts and groups, as named in the file (the same
// tree as Blender's Outliner), each of which can be switched on or off.
//
// Variant parts — e.g. a recliner's "Open" and "Closed" sets — are often
// exported "parked": scaled to almost nothing (and often moved away), with an
// animation that scales them back up. Hiding by scale keeps the default look
// right, but a plain on/off switch would show nothing. So a parked group is
// hidden when the model loads, and switching it on puts it back in its real
// pose — read from the file's animation, or, without one, copied from a
// sibling group that isn't parked.

import { Box3, Quaternion, Vector3 } from 'three/webgpu';

const PARKED_RATIO = 0.005; // world scale below 0.5% of the model's largest part = parked
const MAX_ROWS = 400; // beyond this, deeper parts are listed collapsed

function worldScale(obj) {
  const s = new Vector3();
  obj.matrixWorld.decompose(new Vector3(), new Quaternion(), s);
  return Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z));
}

function hasMesh(obj) {
  let found = false;
  obj.traverse((o) => {
    if (o.isMesh) found = true;
  });
  return found;
}

function countMeshes(obj) {
  let n = 0;
  obj.traverse((o) => {
    if (o.isMesh) n++;
  });
  return n;
}

// Pose where this node is fully "out": the animation keyframe with the
// largest scale. Returns { position, quaternion, scale } or null.
function poseFromAnimation(node, animations) {
  const names = new Set([node.name, node.uuid].filter(Boolean));
  for (const clip of animations || []) {
    const tracks = {};
    for (const track of clip.tracks) {
      const dot = track.name.lastIndexOf('.');
      const target = track.name.slice(0, dot);
      const prop = track.name.slice(dot + 1);
      if (names.has(target) && ['position', 'quaternion', 'scale'].includes(prop)) tracks[prop] = track;
    }
    if (!tracks.scale) continue;

    // Keyframe with the biggest scale
    const { times, values } = tracks.scale;
    let best = -1;
    let bestMag = -Infinity;
    for (let i = 0; i < times.length; i++) {
      const mag = Math.max(Math.abs(values[i * 3]), Math.abs(values[i * 3 + 1]), Math.abs(values[i * 3 + 2]));
      if (mag > bestMag) {
        bestMag = mag;
        best = i;
      }
    }
    if (best < 0 || bestMag <= 0) continue;
    const t = times[best];
    const sample = (track) => Array.from(track.createInterpolant().evaluate(t));
    return {
      scale: new Vector3().fromArray(sample(tracks.scale)),
      position: tracks.position ? new Vector3().fromArray(sample(tracks.position)) : node.position.clone(),
      quaternion: tracks.quaternion ? new Quaternion().fromArray(sample(tracks.quaternion)).normalize() : node.quaternion.clone(),
      source: 'animation',
    };
  }
  return null;
}

function meshBox(obj, box) {
  obj.updateMatrixWorld(true);
  box.makeEmpty();
  obj.traverse((o) => {
    if (o.isMesh) box.expandByObject(o, true);
  });
  return box;
}

// No animation (common in USD files): rebuild the pose from its counterpart —
// the sibling group with the most similar number of parts (e.g. "Open" pairs
// with "Closed"). The group keeps its own rotation, is grown to the
// counterpart's real-world scale, and is placed on the same floor, centred
// left to right, with its back on the same line. Exact for most variant sets;
// a few centimetres off when one variant reaches further back (a reclined back).
function poseFromSibling(node, parkedSet) {
  const original = { position: node.position.clone(), quaternion: node.quaternion.clone(), scale: node.scale.clone() };
  const mine = countMeshes(node);
  const siblings = (node.parent?.children || []).filter((c) => c !== node && !parkedSet.has(c) && hasMesh(c));
  siblings.sort((a, b) => Math.abs(countMeshes(a) - mine) - Math.abs(countMeshes(b) - mine));
  const twin = siblings[0];
  if (!twin || !node.parent) {
    return { ...original, scale: new Vector3(1, 1, 1), source: 'scale' };
  }

  node.updateMatrixWorld(true);
  const factor = worldScale(twin) / Math.max(worldScale(node), 1e-12);
  node.scale.multiplyScalar(factor);
  const nb = meshBox(node, new Box3());
  const tb = meshBox(twin, new Box3());
  const nc = nb.getCenter(new Vector3());
  const tc = tb.getCenter(new Vector3());
  const delta = new Vector3(tc.x - nc.x, tb.min.y - nb.min.y, tb.min.z - nb.min.z);
  const worldPos = node.getWorldPosition(new Vector3()).add(delta);
  const pose = {
    position: node.parent.worldToLocal(worldPos),
    quaternion: node.quaternion.clone(),
    scale: node.scale.clone(),
    source: 'aligned',
  };

  // put it back; it stays parked until switched on
  node.position.copy(original.position);
  node.quaternion.copy(original.quaternion);
  node.scale.copy(original.scale);
  node.updateMatrixWorld(true);
  return pose;
}

/**
 * Builds the outliner for a freshly loaded model (before it's re-centred).
 * Hides parked groups. Returns null when there's nothing worth switching
 * (a single part).
 *
 * @returns {{ rows: Array, items: Map<Object3D, object>, parkedCount: number } | null}
 */
export function buildOutliner(root, animations) {
  root.updateMatrixWorld(true);

  // How big the real parts are, to recognise parked ones
  let largest = 0;
  root.traverse((o) => {
    if (o.isMesh) largest = Math.max(largest, worldScale(o));
  });

  // Parked = the highest node where the world scale collapses
  const parked = new Set();
  root.traverse((o) => {
    if (o === root || !hasMesh(o)) return;
    const tiny = worldScale(o) < largest * PARKED_RATIO;
    const parentTiny = o.parent && o.parent !== root && worldScale(o.parent) < largest * PARKED_RATIO;
    if (tiny && !parentTiny) parked.add(o);
  });

  // Rows in tree order (depth-first), only nodes that contain geometry
  const rows = [];
  const items = new Map();
  const walk = (obj, depth, parentItem) => {
    for (const child of obj.children) {
      if (!hasMesh(child)) continue;
      const isParked = parked.has(child);
      const item = {
        obj: child,
        name: child.userData.outlinerName || child.name || (child.isMesh ? 'Mesh' : 'Group'),
        altName: child.name, // three.js' tidied name, also accepted from the designer
        depth,
        parent: parentItem,
        children: [],
        isMesh: !!child.isMesh && child.children.length === 0,
        meshCount: countMeshes(child),
        parked: isParked,
        defaultOn: !isParked && child.visible !== false,
        parkedPose: isParked ? { position: child.position.clone(), quaternion: child.quaternion.clone(), scale: child.scale.clone() } : null,
        shownPose: null,
        expanded: depth === 0, // first level open, like a tidy Blender outliner
      };
      if (isParked) item.shownPose = poseFromAnimation(child, animations) || poseFromSibling(child, parked);
      parentItem?.children.push(item);
      items.set(child, item);
      rows.push(item);
      if (rows.length < MAX_ROWS) walk(child, depth + 1, item);
    }
  };
  walk(root, 0, null);

  // Skip pass-through wrappers ("root", "Scene", the model's top empty): a lone
  // top group whose only job is to hold everything, so the list starts at the
  // groups you'd see in Blender
  while (rows.length && rows.filter((r) => r.depth === 0).length === 1 && rows[0].children.length >= 1 && !rows[0].parked) {
    const top = rows.shift();
    items.delete(top.obj);
    for (const r of rows) {
      r.depth -= 1;
      if (r.parent === top) r.parent = null;
    }
    for (const r of rows) if (r.depth === 0) r.expanded = true;
  }

  // Apply the defaults: parked groups hidden
  for (const item of rows) item.obj.visible = item.defaultOn;

  const toggleable = rows.length;
  if (toggleable < 2) return null;
  const approximate = rows.some((r) => r.parked && r.shownPose?.source !== 'animation');
  return { rows, items, parkedCount: parked.size, approximate };
}

/** Switches one part on or off; a parked group is moved into its real pose while on. */
export function setPartVisible(item, on) {
  const { obj } = item;
  if (item.parked) {
    const pose = on ? item.shownPose : item.parkedPose;
    if (pose) {
      obj.position.copy(pose.position);
      obj.quaternion.copy(pose.quaternion);
      obj.scale.copy(pose.scale);
    }
  }
  obj.visible = on;
  obj.updateMatrixWorld(true);
}

/** Effective state: a part only shows if it and all its parents are on. */
export function isEffectivelyOn(item) {
  for (let it = item; it; it = it.parent) if (!it.obj.visible) return false;
  return true;
}

// Cameras the user places by hand ("Add camera").
//
// A camera is stored in the renderer's normalised model space:
//   origin = centre of the model's footprint on the floor, metres,
//   +X = model's right, +Y = up, +Z = out of the front
// so it lands in the same place every time the same model is loaded.
//
//   { id: 'cam-…', label: 'Camera 1', position: [x, y, z], target: [x, y, z], lens: 50 }

import { LENS_LIMITS, clamp } from './views.js';

const STORAGE_PREFIX = 'studio-render:cameras:v1:';
export const MAX_CAMERAS = 24;

export function isCustomKey(key) {
  return typeof key === 'string' && key.startsWith('cam-');
}

export function newCameraId() {
  return `cam-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

const round = (n) => Math.round(n * 10000) / 10000;

function vec3(value) {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const v = value.map(Number);
  return v.every(Number.isFinite) ? v.map(round) : null;
}

// Validates a camera from storage or from the designer. Returns null if unusable.
export function sanitizeCamera(raw, fallbackLabel) {
  if (!raw || typeof raw !== 'object') return null;
  const position = vec3(raw.position);
  const target = vec3(raw.target);
  if (!position || !target) return null;
  const dist = Math.hypot(position[0] - target[0], position[1] - target[1], position[2] - target[2]);
  if (dist < 1e-4) return null;
  const lens = clamp(Math.round(Number(raw.lens) || 50), ...LENS_LIMITS);
  const label = String(raw.label || raw.name || fallbackLabel || 'Camera').trim().slice(0, 40) || fallbackLabel || 'Camera';
  const id = isCustomKey(raw.id) ? String(raw.id).slice(0, 40) : newCameraId();
  return { id, label, position, target, lens };
}

// What the designer receives (and can send back later).
export function publicCamera(cam) {
  return { name: cam.label, position: [...cam.position], target: [...cam.target], lens: cam.lens };
}

export function nextCameraLabel(cameras) {
  let n = 1;
  for (const c of cameras) {
    const m = /^Camera (\d+)$/.exec(c.label);
    if (m) n = Math.max(n, parseInt(m[1], 10) + 1);
  }
  return `Camera ${Math.max(n, cameras.length + 1)}`;
}

// The storage key ties cameras to the model's name *and* its measured size,
// so two different files that happen to share a name don't share cameras.
export function storageKey(modelSlug, size) {
  const sig = [size.x, size.y, size.z].map((v) => v.toFixed(2)).join('x');
  return `${STORAGE_PREFIX}${modelSlug}:${sig}`;
}

export function loadCameras(key) {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.map((c) => sanitizeCamera(c)).filter(Boolean).slice(0, MAX_CAMERAS);
  } catch {
    return [];
  }
}

export function saveCameras(key, cameras) {
  try {
    if (cameras.length) localStorage.setItem(key, JSON.stringify(cameras));
    else localStorage.removeItem(key);
  } catch {
    // Private mode / storage full — cameras still work for this session
  }
}

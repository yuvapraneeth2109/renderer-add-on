// Studio Render add-on — physically based, path-traced renders of any GLB or
// USD model from seven fixed camera angles, using three-gpu-pathtracer (WebGPU).
//
// Ways to give it a model:
//   1. Drop or pick a file on the page
//   2. A URL:            index.html?model=https://…/sofa.glb&name=Sofa
//   3. From the designer: index.html?embed=1 + postMessage (see src/bridge.js
//                         and addon/renderer-addon.js)
//
// Optional URL parameters (also accepted as postMessage options):
//   angles=front,back,threeQuarter   pre-tick these angles
//   size=square|fhd|portrait|uhd|square1k
//   quality=draft|high|ultra
//   background=studio|white|warm
//   delivery=files|zip
//   autoRender=1                     start rendering as soon as the model is ready

import './style.css';
import {
  ACESFilmicToneMapping,
  Box3,
  Color,
  EquirectangularReflectionMapping,
  Group,
  MathUtils,
  PerspectiveCamera,
  Quaternion,
  Scene,
  Sphere,
  Vector3,
  WebGPURenderer,
} from 'three/webgpu';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { WebGPUPathTracer, OIDNDenoiser } from 'three-gpu-pathtracer/webgpu';
import { GenerateMeshBVHWorker } from 'three-mesh-bvh/worker';
import { initUNetFromURL } from 'oidn-webgpu';

import { Backdrop } from './render/Backdrop.js';
import { ACCEPTED_EXTENSIONS, ModelLoadError, fetchModel, parseModel, splitDroppedFiles } from './render/modelLoader.js';
import {
  HEIGHT_LIMITS,
  VIEWS,
  VIEW_ORDER,
  clamp,
  computeAnchors,
  computeViewCamera,
  positionFromOrbit,
  wrapDegrees,
} from './render/views.js';
import { canvasToPngBlob, downloadBlob, downloadZip, slugify } from './render/download.js';
import { isEmbedded, listenForModels, postToHost } from './bridge.js';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const BASE = import.meta.env.BASE_URL || '/';
const ENV_URL = `${BASE}studio.hdr`;
const DENOISE_WEIGHTS_URL = `${BASE}denoise/rt_hdr_alb_nrm.tza`;

const QUALITY = {
  draft: { label: 'Draft', samples: 64, caption: '64 samples per pixel · quick check, some grain' },
  high: { label: 'High', samples: 384, caption: '384 samples per pixel · catalog quality' },
  ultra: { label: 'Ultra', samples: 1024, caption: '1024 samples per pixel · hero shots, slowest' },
};

const SIZES = {
  square: { label: 'Square · 2048 × 2048', size: [2048, 2048] },
  square1k: { label: 'Square · 1024 × 1024 (fast)', size: [1024, 1024] },
  fhd: { label: 'Landscape · 1920 × 1080', size: [1920, 1080] },
  portrait: { label: 'Portrait · 1600 × 2000', size: [1600, 2000] },
  uhd: { label: '4K · 3840 × 2160', size: [3840, 2160] },
};

// A custom size can be passed in the URL or by the designer: size=1200x900
function addCustomSize(value) {
  const m = String(value || '').match(/^(\d{2,5})x(\d{2,5})$/);
  if (!m) return null;
  const w = clamp(parseInt(m[1], 10), 64, 8192);
  const h = clamp(parseInt(m[2], 10), 64, 8192);
  SIZES.custom = { label: `Custom · ${w} × ${h}`, size: [w, h] };
  return 'custom';
}

const BACKGROUNDS = {
  studio: { label: 'Studio', color: 0xe4e4e8 },
  white: { label: 'White', color: 0xffffff },
  warm: { label: 'Warm', color: 0xe9e1d6 },
};

// While previewing, fewer samples keep the GPU (and laptop fans) calm.
const PREVIEW_MAX_SAMPLES = 128;
const PREVIEW_MAX_PIXEL_RATIO = 1.5;
const DEFAULT_PREVIEW_VIEW = 'threeQuarter';
const MIN_CAMERA_HEIGHT_FRACTION = 0.01; // of the model's size, keeps the camera above the floor

// ---------------------------------------------------------------------------
// URL parameters
// ---------------------------------------------------------------------------

const params = new URLSearchParams(window.location.search);
const EMBEDDED = isEmbedded();

function pick(value, table, fallback) {
  return value && Object.prototype.hasOwnProperty.call(table, value) ? value : fallback;
}

function parseAngles(value) {
  if (!value) return null;
  const list = (Array.isArray(value) ? value : String(value).split(','))
    .map((s) => String(s).trim())
    .filter((s) => VIEWS[s]);
  return list.length ? list : null;
}

const state = {
  modelName: '',
  quality: pick(params.get('quality'), QUALITY, 'high'),
  size: addCustomSize(params.get('size')) || pick(params.get('size'), SIZES, 'square'),
  background: pick(params.get('background'), BACKGROUNDS, 'studio'),
  delivery: params.get('delivery') === 'zip' ? 'zip' : 'files',
  exposure: 1.0,
  denoise: true,
  selected: new Set(parseAngles(params.get('angles')) || []),
  previewView: DEFAULT_PREVIEW_VIEW, // the angle shown in the preview, or null after a free orbit
  autoRender: params.get('autoRender') === '1',
  busy: false, // loading a model
  batch: null, // { cancelled, results: [...] } while rendering
};

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
const ui = {
  stage: $('stage'),
  dropzone: $('dropzone'),
  fileInput: $('file-input'),
  overlay: $('overlay'),
  overlayTitle: $('overlay-title'),
  overlayDetail: $('overlay-detail'),
  overlayBar: $('overlay-bar-fill'),
  overlayRetry: $('overlay-retry'),
  angleBadge: $('angle-badge'),
  modelTitle: $('model-title'),
  replaceBtn: $('replace-btn'),
  backBtn: $('back-btn'),
  status: $('status'),
  notice: $('notice'),
  statusText: $('status-text'),
  statusTime: $('status-time'),
  progress: $('progress-fill'),
  angleList: $('angle-list'),
  selectAll: $('select-all-btn'),
  clear: $('clear-btn'),
  sizeSelect: $('size-select'),
  qualityButtons: $('quality-buttons'),
  qualityCaption: $('quality-caption'),
  backgroundButtons: $('background-buttons'),
  exposure: $('exposure'),
  exposureValue: $('exposure-value'),
  denoise: $('denoise-toggle'),
  deliveryButtons: $('delivery-buttons'),
  deliveryCaption: $('delivery-caption'),
  renderBtn: $('render-btn'),
  cancelBtn: $('cancel-btn'),
  renderHint: $('render-hint'),
  resultsSection: $('results-section'),
  results: $('results'),
  zipAll: $('zip-all-btn'),
};

// ---------------------------------------------------------------------------
// Three.js / path tracer objects
// ---------------------------------------------------------------------------

let renderer, pathTracer, denoiser, camera, controls, scene;
let modelRoot = null;
let backdropPivot = null;
let backdrop = null;
let framing = null; // { box, size, radius, anchors, minDistance, maxDistance }
let sceneReady = false;
let movingCameraInCode = false;
let gpuReady = null; // Promise that resolves once the renderer is set up
let denoiseAvailable = true;
let holdStatus = false; // keeps the 'Done' message up until the user does something

// Capture handshake: the 'complete' event fires inside renderSample(), and
// the WebGPU canvas can only be read in the same task it was drawn in, so
// the capture happens right after renderSample() in the animation loop.
let pendingCapture = null; // { resolve, reject }
let captureNow = false;

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

buildPanel();
setControlsEnabled(false);
setupFileInputs();

gpuReady = initRenderer().catch((err) => {
  console.error(err);
  showError(
    'Studio Render couldn’t start',
    'Something went wrong while setting up the GPU. Reload the page, or try the latest Chrome or Safari.',
    false
  );
  return false;
});

gpuReady.then((ok) => {
  if (!ok) return;
  const modelUrl = params.get('model');
  if (modelUrl) {
    loadFromUrl(modelUrl, params.get('name'));
  } else if (EMBEDDED) {
    hideDropzone();
    setOverlay('Waiting for the designer…', 'The model is being sent from your 3D designer.', 0);
    setStatus('Waiting for the model…', 0);
  } else {
    setStatus('Waiting for a model', 0);
  }
});

if (EMBEDDED) {
  ui.backBtn.hidden = false;
  ui.backBtn.addEventListener('click', () => {
    if (state.batch && !confirm('A render is still running. Leave anyway?')) return;
    if (window.opener) window.close();
    else postToHost('close');
  });
  listenForModels(async ({ buffer, name, options, resources }) => {
    applyOptions(options);
    await loadModel(buffer, name, { resources });
  });
}

async function initRenderer() {
  if (!(await isWebGPUAvailable())) {
    showError(
      'Studio Render needs WebGPU',
      'This browser can’t run the path tracer. Use Chrome or Edge (desktop or Android), or Safari on macOS / iOS 26 or newer.',
      false
    );
    return false;
  }

  renderer = new WebGPURenderer({ antialias: false, trackTimestamp: true, preserveDrawingBuffer: true });
  await renderer.init();
  if (!renderer.backend || !renderer.backend.isWebGPUBackend) {
    showError('Studio Render needs WebGPU', 'Your browser fell back to WebGL, which the path tracer doesn’t support.', false);
    return false;
  }
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = state.exposure;
  ui.stage.appendChild(renderer.domElement);
  renderer.domElement.style.visibility = 'hidden';

  pathTracer = new WebGPUPathTracer(renderer);
  pathTracer.setBVHWorker(GenerateMeshBVHWorker);
  pathTracer.maxSamples = PREVIEW_MAX_SAMPLES;
  pathTracer.filterGlossyFactor = 0.5;
  pathTracer.addEventListener('progress', onTracerProgress);
  pathTracer.addEventListener('complete', onTracerComplete);

  denoiser = new OIDNDenoiser({ initUNetFromURL, auxWeightsUrl: DENOISE_WEIGHTS_URL });
  denoiser.addEventListener('error', (e) => {
    console.warn('Denoiser failed, continuing without it:', e.error);
    denoiseAvailable = false;
    state.denoise = false;
    ui.denoise.checked = false;
    ui.denoise.disabled = true;
    pathTracer.setDenoiser(null);
  });
  pathTracer.setDenoiser(state.denoise ? denoiser : null);

  camera = new PerspectiveCamera(40, 1, 0.01, 500);
  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = false; // damping would keep resetting the accumulation
  controls.enablePan = false;
  controls.minPolarAngle = MathUtils.degToRad(90 - HEIGHT_LIMITS[1]);
  controls.maxPolarAngle = MathUtils.degToRad(90 - HEIGHT_LIMITS[0]);
  controls.enabled = false;
  controls.addEventListener('change', onUserMovedCamera);

  scene = new Scene();
  scene.background = new Color(BACKGROUNDS[state.background].color);

  try {
    const envMap = await new HDRLoader().loadAsync(ENV_URL);
    envMap.mapping = EquirectangularReflectionMapping;
    scene.environment = envMap;
  } catch (err) {
    console.error(err);
    showError('Couldn’t load the studio lighting', 'The lighting file failed to download. Check your connection and reload.', false);
    return false;
  }

  // ?debug=1 exposes the internals in the console as window.studioRender
  if (params.has('debug')) window.studioRender = { renderer, pathTracer, camera, controls, scene, state, get framing() { return framing; } };

  new ResizeObserver(() => requestAnimationFrame(applyCanvasSize)).observe(ui.stage);
  applyCanvasSize();
  renderer.setAnimationLoop(animate);
  return true;
}

async function isWebGPUAvailable() {
  if (!navigator.gpu) return false;
  try {
    return !!(await navigator.gpu.requestAdapter());
  } catch {
    return false;
  }
}

function animate() {
  if (!sceneReady) return;
  pathTracer.renderSample();

  if (captureNow && pendingCapture) {
    captureNow = false;
    const { resolve, reject } = pendingCapture;
    pendingCapture = null;
    canvasToPngBlob(renderer.domElement).then(resolve, reject);
  }
}

// ---------------------------------------------------------------------------
// Loading models
// ---------------------------------------------------------------------------

function setupFileInputs() {
  ui.fileInput.addEventListener('change', () => {
    const files = [...(ui.fileInput.files || [])];
    ui.fileInput.value = '';
    if (files.length) loadFromFiles(files);
  });

  ui.replaceBtn.addEventListener('click', () => ui.fileInput.click());
  ui.overlayRetry.addEventListener('click', () => ui.fileInput.click());

  // Drag and drop anywhere on the stage
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  ui.stage.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || state.batch) return;
    e.preventDefault();
    depth++;
    ui.stage.classList.add('dragging');
  });
  ui.stage.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || state.batch) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  ui.stage.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) ui.stage.classList.remove('dragging');
  });
  ui.stage.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    ui.stage.classList.remove('dragging');
    if (state.batch) return;
    const files = await collectDroppedFiles(e.dataTransfer);
    if (files.length) loadFromFiles(files);
  });
  // A file dropped outside the stage shouldn't navigate away
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
}

// Files from a drop, including the contents of dropped folders.
async function collectDroppedFiles(dataTransfer) {
  const items = [...(dataTransfer.items || [])];
  const entries = items.map((item) => item.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return [...(dataTransfer.files || [])];

  const files = [];
  const readEntry = async (entry, depth) => {
    if (entry.isFile) {
      files.push(await new Promise((resolve, reject) => entry.file(resolve, reject)));
    } else if (entry.isDirectory && depth < 4) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await readEntry(child, depth + 1);
      }
    }
  };
  try {
    for (const entry of entries) await readEntry(entry, 0);
  } catch (err) {
    console.warn('Could not read part of the drop:', err);
  }
  return files.length ? files : [...(dataTransfer.files || [])];
}

// One model file, plus (optionally) its textures / .bin files.
async function loadFromFiles(files) {
  const { model, resources } = splitDroppedFiles(files);
  if (!model) {
    const names = files.slice(0, 3).map((f) => `“${f.name}”`).join(', ');
    showError('No 3D model in that drop', `${names} ${files.length > 1 ? 'aren’t models' : 'isn’t a model'} this renderer understands. Use ${ACCEPTED_EXTENSIONS.join(', ')}.`, true);
    return;
  }
  return loadFromFile(model, resources);
}

async function loadFromFile(file, resources = null) {
  hideDropzone();
  setOverlay('Reading file…', file.name, 0);
  let buffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    showError('Couldn’t read this file', 'Your browser couldn’t open it. Try copying it to your Mac first, then pick it again.', true);
    return;
  }
  await loadModel(buffer, file.name, { resources });
}

async function loadFromUrl(url, name) {
  let resolved;
  try {
    resolved = new URL(url, window.location.href);
    if (!/^https?:|^blob:/.test(resolved.protocol)) throw new Error('bad protocol');
  } catch {
    showError('Invalid model link', 'The “model” parameter must be an http(s) link to a .glb or .usdc file.', true);
    return;
  }
  hideDropzone();
  const label = name || decodeURIComponent(resolved.pathname.split('/').pop() || 'model');
  setOverlay('Downloading model…', label, 0);
  try {
    const mb = (n) => (n / 1048576).toFixed(1);
    const buffer = await fetchModel(resolved.href, (loaded, total) => {
      setOverlay('Downloading model…', total ? `${mb(loaded)} of ${mb(total)} MB` : `${mb(loaded)} MB`, total ? loaded / total : 0);
    });
    const baseUrl = resolved.href.slice(0, resolved.href.lastIndexOf('/') + 1);
    await loadModel(buffer, name || resolved.pathname, { baseUrl, displayName: label });
  } catch (err) {
    handleLoadError(err);
  }
}

async function loadModel(buffer, name, { baseUrl = '', displayName = null, resources = null } = {}) {
  if (state.batch) return;
  if (!(await gpuReady)) return;
  if (state.busy) return;
  state.busy = true;
  holdStatus = false;
  sceneReady = false;
  setControlsEnabled(false);
  hideDropzone();
  clearResults();
  showNotice('');

  try {
    setOverlay('Reading the model…', 'Parsing geometry and materials', 0.1);
    const { root, missing } = await parseModel(buffer, { name, renderer, baseUrl, resources });
    if (missing.length) {
      const list = missing.slice(0, 4).join(', ') + (missing.length > 4 ? ` and ${missing.length - 4} more` : '');
      showNotice(
        `${missing.length} texture${missing.length === 1 ? '' : 's'} not found (${list}), so ${missing.length === 1 ? 'it is' : 'they are'} left out. ` +
          'A .usdc or .gltf keeps its textures in separate files — drop the model together with its texture files (or its whole folder), or use .usdz / .glb, which carry their textures inside.'
      );
    }

    removeCurrentModel();
    modelRoot = root;
    prepareMaterials(modelRoot);
    scene.add(modelRoot);
    placeModel();

    state.modelName = cleanName(displayName || name);
    ui.modelTitle.textContent = state.modelName;
    document.title = `${state.modelName} · Studio Render`;

    usePreviewSize();
    applyView(state.previewView || DEFAULT_PREVIEW_VIEW);

    setOverlay('Preparing the scene…', 'Building acceleration structures', 0);
    await pathTracer.setScene(scene, camera);
    sceneReady = true;
    renderer.domElement.style.visibility = 'visible';

    ui.replaceBtn.hidden = false;
    setControlsEnabled(true);
    postToHost('model-loaded', { name: state.modelName });

    if (state.autoRender && state.selected.size) {
      state.autoRender = false;
      startBatch();
    }
  } catch (err) {
    handleLoadError(err);
  } finally {
    state.busy = false;
  }
}

function handleLoadError(err) {
  console.error(err);
  const title = err instanceof ModelLoadError ? err.title : 'Couldn’t load this model';
  const detail =
    err instanceof ModelLoadError ? err.message : 'Something went wrong while preparing the model. Try exporting it again as .glb.';
  showError(title, detail, true);
  postToHost('error', { message: `${title}: ${detail}` });
  ui.replaceBtn.hidden = false;
  state.busy = false;
}

function cleanName(name) {
  const base = String(name || 'Model').split(/[\\/]/).pop().split(/[?#]/)[0];
  const pretty = base.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').trim();
  return (pretty || 'Model').slice(0, 80);
}

function removeCurrentModel() {
  if (modelRoot) {
    scene.remove(modelRoot);
    disposeObject(modelRoot);
    modelRoot = null;
  }
  if (backdropPivot) {
    scene.remove(backdropPivot);
    backdrop?.dispose();
    backdropPivot = null;
    backdrop = null;
  }
  framing = null;
}

function disposeObject(root) {
  const textures = new Set();
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    obj.geometry?.dispose();
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!mat) continue;
      for (const value of Object.values(mat)) if (value && value.isTexture) textures.add(value);
      mat.dispose();
    }
  });
  for (const tex of textures) tex.dispose();
}

// Path tracers are strict about a few things rasterizers forgive.
function prepareMaterials(root) {
  // Parts scaled (almost) to zero are "switched off" — e.g. the other pose of an
  // animated footrest. They're hidden so they neither reach the path tracer nor
  // stretch the framing. "Almost zero" is relative to the model's own scale, so
  // files in centimetres (scale 0.01) work too.
  root.updateMatrixWorld(true);
  const pos = new Vector3();
  const quat = new Quaternion();
  const scale = new Vector3();
  const meshScales = new Map();
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    obj.matrixWorld.decompose(pos, quat, scale);
    meshScales.set(obj, Math.max(Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z)));
  });
  const largest = Math.max(0, ...meshScales.values());

  root.traverse((obj) => {
    if (!obj.isMesh) return;
    if (meshScales.get(obj) < largest * 0.005) {
      obj.visible = false;
      return;
    }
    // Skinned / morphed meshes are traced in their bind pose; make sure it's current.
    obj.frustumCulled = false;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!mat) continue;
      // A metal albedo above 1.0 adds energy and blows out in a path tracer.
      if (mat.color && mat.metalness > 0.5) {
        const max = Math.max(mat.color.r, mat.color.g, mat.color.b);
        if (max > 1) mat.color.multiplyScalar(1 / max);
      }
    }
  });
}

function computeVisibleBox(root) {
  root.updateMatrixWorld(true);
  const box = new Box3();
  root.traverseVisible((obj) => {
    if (obj.isMesh) box.expandByObject(obj, true);
  });
  return box;
}

// Centres the model on X/Z, stands it on y = 0, measures it and builds the studio.
function placeModel() {
  const box = computeVisibleBox(modelRoot);
  if (box.isEmpty()) throw new ModelLoadError('This model has no visible geometry', 'The file loaded, but there are no meshes to render.');

  const center = box.getCenter(new Vector3());
  const wrapper = new Group();
  wrapper.name = 'ModelWrapper';
  wrapper.add(modelRoot);
  modelRoot.position.sub(new Vector3(center.x, box.min.y, center.z));
  modelRoot = wrapper;
  scene.add(modelRoot);
  modelRoot.updateMatrixWorld(true);

  const placed = computeVisibleBox(modelRoot);
  const size = placed.getSize(new Vector3());
  const radius = placed.getBoundingSphere(new Sphere()).radius;
  const span = Math.max(size.x, size.z, size.y * 0.5, 1e-3);

  framing = {
    box: placed,
    size,
    radius,
    anchors: computeAnchors(modelRoot, placed),
    minDistance: radius * 0.12,
    maxDistance: radius * 10,
  };

  camera.near = Math.max(radius * 0.002, 1e-4);
  camera.far = radius * 200;
  camera.updateProjectionMatrix();
  controls.minDistance = framing.minDistance;
  controls.maxDistance = framing.maxDistance;

  // Seamless studio cyclorama behind the model. It turns to stay opposite
  // the camera, so every angle (including the back) gets a clean background.
  const wallDistance = Math.hypot(size.x, size.z) / 2 + span * 0.35;
  backdrop = new Backdrop({
    width: framing.maxDistance * 4,
    depth: wallDistance + framing.maxDistance * 1.2,
    curve: span * 1.2,
    height: Math.max(size.y * 4, span * 4),
    color: BACKGROUNDS[state.background].color,
  });
  backdrop.position.set(0, -radius * 0.0005, -wallDistance);
  backdropPivot = new Group();
  backdropPivot.name = 'BackdropPivot';
  backdropPivot.add(backdrop);
  scene.add(backdropPivot);
}

// ---------------------------------------------------------------------------
// Camera
// ---------------------------------------------------------------------------

function setCamera({ target, rotate, height, distance }) {
  // Keep the camera above the floor
  const minY = framing.radius * MIN_CAMERA_HEIGHT_FRACTION;
  let h = clamp(height, ...HEIGHT_LIMITS);
  const y = target.y + distance * Math.sin(MathUtils.degToRad(h));
  if (y < minY) h = MathUtils.radToDeg(Math.asin(clamp((minY - target.y) / distance, -1, 1)));

  camera.position.copy(positionFromOrbit(target, wrapDegrees(rotate), h, distance));
  controls.target.copy(target);
  movingCameraInCode = true;
  controls.update();
  movingCameraInCode = false;
  afterCameraMoved();
}

function applyView(key, { fromUser = false } = {}) {
  if (!framing || !VIEWS[key]) return;
  if (fromUser) holdStatus = false;
  setCamera(computeViewCamera(key, camera, framing));
  setPreviewView(key);
}

function setPreviewView(key) {
  state.previewView = key;
  for (const row of ui.angleList.querySelectorAll('.angle')) {
    row.classList.toggle('previewing', row.dataset.view === key);
  }
  ui.angleBadge.hidden = !framing;
  ui.angleBadge.textContent = key ? VIEWS[key].label : 'Free view — drag to orbit';
}

function onUserMovedCamera() {
  if (movingCameraInCode) return;
  // Keep the camera above the floor while orbiting
  const minY = framing.radius * MIN_CAMERA_HEIGHT_FRACTION;
  if (camera.position.y < minY) {
    camera.position.y = minY;
    movingCameraInCode = true;
    controls.update();
    movingCameraInCode = false;
  }
  holdStatus = false;
  if (state.previewView) setPreviewView(null);
  afterCameraMoved();
}

function afterCameraMoved() {
  if (backdropPivot) {
    const angle = Math.atan2(camera.position.x, camera.position.z);
    const delta = Math.abs(wrapDegrees(MathUtils.radToDeg(angle - backdropPivot.rotation.y)));
    if (delta > 0.05) {
      backdropPivot.rotation.y = angle;
      backdropPivot.updateMatrixWorld(true);
      if (sceneReady) pathTracer.updateTransforms();
    }
  }
  if (sceneReady) pathTracer.updateCamera();
}

// ---------------------------------------------------------------------------
// Canvas size: preview fits the stage, renders use the chosen output size
// ---------------------------------------------------------------------------

let fixedOutput = null; // [w, h] during a batch, null while previewing

function usePreviewSize() {
  fixedOutput = null;
  applyCanvasSize();
}

function useOutputSize([w, h]) {
  fixedOutput = [w, h];
  applyCanvasSize();
}

function applyCanvasSize() {
  if (!renderer || !camera) return;
  const rect = ui.stage.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return;
  const canvas = renderer.domElement;

  if (!fixedOutput) {
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, PREVIEW_MAX_PIXEL_RATIO));
    renderer.setSize(rect.width, rect.height);
    camera.aspect = rect.width / rect.height;
  } else {
    const [w, h] = fixedOutput;
    renderer.setPixelRatio(1);
    renderer.setSize(w, h, false);
    const fit = Math.min((rect.width - 32) / w, (rect.height - 32) / h);
    canvas.style.width = `${Math.floor(w * fit)}px`;
    canvas.style.height = `${Math.floor(h * fit)}px`;
    camera.aspect = w / h;
  }
  camera.updateProjectionMatrix();

  if (!framing) return;
  if (!state.batch && state.previewView) applyView(state.previewView);
  else if (sceneReady) pathTracer.updateCamera();
}

// ---------------------------------------------------------------------------
// Batch rendering
// ---------------------------------------------------------------------------

function selectedInOrder() {
  return VIEW_ORDER.filter((key) => state.selected.has(key));
}

function waitForCapture(batch) {
  return new Promise((resolve, reject) => {
    pendingCapture = { resolve, reject };
    batch.abortCapture = () => {
      pendingCapture = null;
      captureNow = false;
      reject(new DOMException('Cancelled', 'AbortError'));
    };
  });
}

let wakeLock = null;

async function startBatch() {
  const keys = selectedInOrder();
  if (!keys.length || !sceneReady || state.batch) return;

  const [w, h] = SIZES[state.size].size;
  const batch = { cancelled: false, results: [], abortCapture: null, startedAt: performance.now() };
  state.batch = batch;
  const slug = slugify(state.modelName);
  postToHost('render-progress', { done: 0, total: keys.length, angle: null });

  setControlsEnabled(false);
  controls.enabled = false;
  ui.renderBtn.hidden = true;
  ui.cancelBtn.hidden = false;
  ui.cancelBtn.disabled = false;
  ui.replaceBtn.disabled = true;
  showResults(keys);

  try {
    wakeLock = await navigator.wakeLock?.request('screen');
  } catch {
    wakeLock = null;
  }

  pathTracer.maxSamples = QUALITY[state.quality].samples;
  pathTracer.setDenoiser(state.denoise ? denoiser : null);
  useOutputSize([w, h]);

  for (let i = 0; i < keys.length; i++) {
    if (batch.cancelled) break;
    const key = keys[i];
    batch.current = { key, index: i, total: keys.length, startedAt: performance.now() };
    setResultState(key, 'rendering', 'Rendering…');
    ui.angleBadge.hidden = false;
    ui.angleBadge.textContent = `${i + 1} / ${keys.length} · ${VIEWS[key].label}`;
    markAngleRow(key);

    setCamera(computeViewCamera(key, camera, framing));

    let blob;
    try {
      blob = await waitForCapture(batch);
    } catch (err) {
      if (err?.name === 'AbortError') break;
      console.error(err);
      setResultState(key, 'failed', 'Export failed');
      continue;
    }

    const index = String(VIEW_ORDER.indexOf(key) + 1).padStart(2, '0');
    const filename = `${slug}-${index}-${slugify(VIEWS[key].label)}-${w}x${h}.png`;
    batch.results.push({ key, filename, blob });
    setResultDone(key, filename, blob);
    setStatus(`Saved ${VIEWS[key].label} · ${i + 1} of ${keys.length}`, (i + 1) / keys.length);
    postToHost('render-progress', { done: batch.results.length, total: keys.length, angle: key });

    if (state.delivery === 'files') downloadBlob(blob, filename);
  }

  const cancelled = batch.cancelled;
  const files = batch.results;
  if (!cancelled && state.delivery === 'zip' && files.length) {
    setStatus('Packing ZIP…', 1);
    await downloadZip(files, `${slug}-renders.zip`);
  }

  finishBatch(cancelled, files.length, keys.length);
  postToHost('renders-complete', { files: files.map((f) => f.filename), cancelled });
}

function finishBatch(cancelled, done, total) {
  const batch = state.batch;
  state.batch = null;
  captureNow = false;
  pendingCapture = null;
  wakeLock?.release?.().catch(() => {});
  wakeLock = null;

  for (const row of ui.angleList.querySelectorAll('.angle')) row.classList.remove('previewing');
  for (const [key, el] of resultEls) {
    if (el.dataset.state === 'queued' || el.dataset.state === 'rendering') setResultState(key, 'skipped', 'Skipped');
  }

  ui.cancelBtn.hidden = true;
  ui.renderBtn.hidden = false;
  ui.replaceBtn.disabled = false;
  ui.zipAll.hidden = done < 1;
  setControlsEnabled(true);

  const seconds = (performance.now() - batch.startedAt) / 1000;
  ui.status.classList.toggle('done', !cancelled);
  if (cancelled) {
    setStatus(`Cancelled · ${done} of ${total} rendered`, done / total);
  } else {
    setStatus(`Done · ${done} render${done === 1 ? '' : 's'} downloaded`, 1);
  }
  ui.statusTime.textContent = formatSeconds(seconds * 1000);

  // Back to the interactive preview (the result message stays until the user acts)
  holdStatus = true;
  pathTracer.maxSamples = PREVIEW_MAX_SAMPLES;
  usePreviewSize();
  applyView(state.previewView || DEFAULT_PREVIEW_VIEW);
}

function cancelBatch() {
  const batch = state.batch;
  if (!batch) return;
  batch.cancelled = true;
  ui.cancelBtn.disabled = true;
  setStatus('Cancelling…', 0);
  batch.abortCapture?.();
}

function markAngleRow(key) {
  for (const row of ui.angleList.querySelectorAll('.angle')) {
    row.classList.toggle('previewing', row.dataset.view === key);
  }
}

// ---------------------------------------------------------------------------
// Results list
// ---------------------------------------------------------------------------

const resultEls = new Map(); // key -> <li>
let lastResults = [];

function clearResults() {
  for (const el of resultEls.values()) {
    const img = el.querySelector('img');
    if (img) URL.revokeObjectURL(img.src);
  }
  resultEls.clear();
  lastResults = [];
  ui.results.textContent = '';
  ui.resultsSection.hidden = true;
  ui.zipAll.hidden = true;
}

function showResults(keys) {
  clearResults();
  ui.resultsSection.hidden = false;
  for (const key of keys) {
    const li = document.createElement('li');
    li.className = 'result';
    li.dataset.state = 'queued';
    li.innerHTML = `
      <div class="result-thumb"><div class="result-state">Queued</div></div>
      <div class="result-meta"><span></span></div>`;
    li.querySelector('.result-meta span').textContent = VIEWS[key].label;
    ui.results.appendChild(li);
    resultEls.set(key, li);
  }
}

function setResultState(key, stateName, text) {
  const li = resultEls.get(key);
  if (!li) return;
  li.dataset.state = stateName;
  li.classList.toggle('failed', stateName === 'failed');
  const label = li.querySelector('.result-state');
  if (label) label.textContent = text;
}

function setResultDone(key, filename, blob) {
  const li = resultEls.get(key);
  if (!li) return;
  li.dataset.state = 'done';
  lastResults.push({ key, filename, blob });

  const thumb = li.querySelector('.result-thumb');
  thumb.textContent = '';
  const img = document.createElement('img');
  img.alt = `${VIEWS[key].label} render`;
  img.src = URL.createObjectURL(blob);
  thumb.appendChild(img);

  const meta = li.querySelector('.result-meta');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'link-btn';
  btn.textContent = 'Save';
  btn.title = filename;
  btn.addEventListener('click', () => downloadBlob(blob, filename));
  meta.appendChild(btn);
}

// ---------------------------------------------------------------------------
// Progress + status
// ---------------------------------------------------------------------------

function onTracerProgress({ stage: phase, progress, samples }) {
  const batch = state.batch;
  if (phase === 'building') {
    setOverlay('Preparing the scene…', 'Building acceleration structures', progress ?? 0);
    setStatus('Preparing…', progress ?? 0);
  } else if (phase === 'compiling') {
    setOverlay('Compiling shaders…', 'The first render on a device can take up to a minute. Later renders start much faster.', progress ?? 0);
    setStatus('Compiling shaders…', progress ?? 0);
  } else if (phase === 'rendering') {
    hideOverlay();
    if (!batch && holdStatus) return;
    ui.status.classList.remove('done', 'failed');
    const target = pathTracer.maxSamples;
    const avg = samples ? Math.min(samples.avg, target) : 0;
    if (batch?.current) {
      const { index, total, key } = batch.current;
      const fraction = (index + avg / target) / total;
      setStatus(`Rendering ${index + 1} of ${total} · ${VIEWS[key].label} · ${Math.floor(avg)}/${target}`, fraction);
      ui.statusTime.textContent = formatSeconds(performance.now() - batch.startedAt);
      setResultState(key, 'rendering', `${Math.round((avg / target) * 100)}%`);
    } else {
      setStatus(samples ? `Preview · ${Math.floor(avg)} / ${target} samples` : 'Preview…', avg / target);
      ui.statusTime.textContent = samples ? formatSeconds(samples.renderTime) : '';
    }
  } else if (phase === 'denoising') {
    if (!batch && holdStatus) return;
    if (batch?.current) {
      setStatus(`Denoising ${batch.current.index + 1} of ${batch.current.total} · ${VIEWS[batch.current.key].label}`, (batch.current.index + 1) / batch.current.total);
      setResultState(batch.current.key, 'rendering', 'Denoising…');
    } else {
      setStatus('Denoising preview…', 1);
    }
  }
}

function onTracerComplete() {
  if (state.batch && pendingCapture) {
    captureNow = true; // captured right after this renderSample() call
    return;
  }
  if (!state.batch && !holdStatus) {
    ui.status.classList.add('done');
    setStatus('Preview ready ✓ — tick angles and render', 1);
    ui.statusTime.textContent = formatSeconds(pathTracer.getRenderTime());
  }
}

function setStatus(text, fraction) {
  ui.statusText.textContent = text;
  ui.progress.style.width = `${Math.round(clamp(fraction || 0, 0, 1) * 100)}%`;
}

function formatSeconds(ms) {
  if (!Number.isFinite(ms)) return '';
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} m ${String(Math.round(s % 60)).padStart(2, '0')} s`;
}

function setOverlay(title, detail, fraction) {
  ui.overlay.classList.remove('hidden', 'error', 'can-retry');
  ui.overlayTitle.textContent = title;
  ui.overlayDetail.textContent = detail || '';
  ui.overlayBar.style.width = `${Math.round(clamp(fraction || 0, 0, 1) * 100)}%`;
}

function showNotice(text) {
  ui.notice.textContent = text;
  ui.notice.hidden = !text;
}

function hideOverlay() {
  ui.overlay.classList.add('hidden');
}

function hideDropzone() {
  ui.dropzone.hidden = true;
}

function showError(title, detail, canRetry) {
  ui.overlay.classList.remove('hidden');
  ui.overlay.classList.add('error');
  ui.overlay.classList.toggle('can-retry', !!canRetry);
  ui.overlayTitle.textContent = title;
  ui.overlayDetail.textContent = detail;
  ui.status.classList.add('failed');
  setStatus(title, 1);
  ui.statusTime.textContent = '';
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

function buildPanel() {
  // Angles
  VIEW_ORDER.forEach((key, i) => {
    const view = VIEWS[key];
    const row = document.createElement('div');
    row.className = 'angle';
    row.dataset.view = key;
    row.innerHTML = `
      <input type="checkbox" />
      <button type="button" class="angle-name"><strong></strong><small></small></button>
      <span class="angle-index"></span>`;
    const checkbox = row.querySelector('input');
    checkbox.id = `angle-${key}`;
    checkbox.setAttribute('aria-label', `Render ${view.label}`);
    checkbox.checked = state.selected.has(key);
    row.querySelector('strong').textContent = view.label;
    row.querySelector('small').textContent = view.description;
    row.querySelector('.angle-index').textContent = String(i + 1);
    row.classList.toggle('selected', checkbox.checked);

    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.selected.add(key);
      else state.selected.delete(key);
      row.classList.toggle('selected', checkbox.checked);
      if (checkbox.checked && sceneReady && !state.batch) applyView(key, { fromUser: true });
      updateRenderButton();
    });
    row.querySelector('.angle-name').addEventListener('click', () => {
      if (sceneReady && !state.batch) applyView(key, { fromUser: true });
    });
    ui.angleList.appendChild(row);
  });

  ui.selectAll.addEventListener('click', () => setAllSelected(true));
  ui.clear.addEventListener('click', () => setAllSelected(false));

  // Size
  for (const [key, { label }] of Object.entries(SIZES)) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = label;
    ui.sizeSelect.appendChild(opt);
  }
  ui.sizeSelect.value = state.size;
  ui.sizeSelect.addEventListener('change', () => {
    state.size = ui.sizeSelect.value;
    updateRenderButton();
  });

  // Quality
  buildSegmented(ui.qualityButtons, QUALITY, 'quality', () => {
    ui.qualityCaption.textContent = QUALITY[state.quality].caption;
    updateRenderButton();
  });
  ui.qualityCaption.textContent = QUALITY[state.quality].caption;

  // Background
  buildSegmented(ui.backgroundButtons, BACKGROUNDS, 'background', () => {
    const color = BACKGROUNDS[state.background].color;
    scene?.background?.set(color);
    if (backdrop) {
      backdrop.material.color.set(color);
      if (sceneReady) pathTracer.updateMaterials();
    }
    if (sceneReady) pathTracer.updateEnvironment();
  });

  // Brightness (tone-mapping exposure — no re-render needed)
  ui.exposure.addEventListener('input', () => {
    state.exposure = parseFloat(ui.exposure.value);
    ui.exposureValue.textContent = state.exposure.toFixed(2);
    if (renderer) renderer.toneMappingExposure = state.exposure;
  });

  // Denoise
  ui.denoise.addEventListener('change', () => {
    state.denoise = ui.denoise.checked;
    if (pathTracer) pathTracer.setDenoiser(state.denoise ? denoiser : null);
  });

  // Delivery
  syncPressed(ui.deliveryButtons, 'data-delivery', state.delivery);
  ui.deliveryButtons.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-delivery]');
    if (!btn || btn.disabled) return;
    state.delivery = btn.dataset.delivery;
    syncPressed(ui.deliveryButtons, 'data-delivery', state.delivery);
    updateDeliveryCaption();
  });
  updateDeliveryCaption();

  ui.renderBtn.addEventListener('click', startBatch);
  ui.cancelBtn.addEventListener('click', cancelBatch);
  ui.zipAll.addEventListener('click', () => {
    if (lastResults.length) downloadZip(lastResults, `${slugify(state.modelName)}-renders.zip`);
  });

  // Rendering pauses while the tab is hidden — say so
  document.addEventListener('visibilitychange', () => {
    if (!state.batch) return;
    if (document.hidden) setStatus('Paused — bring this tab back to continue', 0);
  });
  window.addEventListener('beforeunload', (e) => {
    if (state.batch) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  updateRenderButton();
}

function buildSegmented(container, table, stateKey, onChange) {
  for (const [key, { label }] of Object.entries(table)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.value = key;
    btn.textContent = label;
    btn.setAttribute('aria-pressed', String(state[stateKey] === key));
    btn.addEventListener('click', () => {
      if (state[stateKey] === key) return;
      state[stateKey] = key;
      syncPressed(container, 'data-value', key);
      onChange();
    });
    container.appendChild(btn);
  }
}

function syncPressed(container, attr, value) {
  for (const el of container.querySelectorAll(`[${attr}]`)) {
    el.setAttribute('aria-pressed', String(el.getAttribute(attr) === value));
  }
}

function setAllSelected(on) {
  state.selected = new Set(on ? VIEW_ORDER : []);
  for (const row of ui.angleList.querySelectorAll('.angle')) {
    const cb = row.querySelector('input');
    cb.checked = on;
    row.classList.toggle('selected', on);
  }
  updateRenderButton();
}

function updateDeliveryCaption() {
  ui.deliveryCaption.textContent =
    state.delivery === 'files'
      ? 'Each PNG downloads as soon as it’s ready. If your browser asks to allow multiple downloads, choose Allow.'
      : 'All PNGs are packed into one .zip file at the end.';
}

function updateRenderButton() {
  const n = state.selected.size;
  const [w, h] = SIZES[state.size].size;
  ui.renderBtn.disabled = !n || !sceneReady || !!state.batch;
  ui.renderBtn.textContent = n ? `Render ${n} angle${n === 1 ? '' : 's'} · ${w}×${h}` : 'Select angles to render';
}

function setControlsEnabled(enabled) {
  const elements = [
    ...ui.angleList.querySelectorAll('input, button'),
    ...ui.qualityButtons.querySelectorAll('button'),
    ...ui.backgroundButtons.querySelectorAll('button'),
    ...ui.deliveryButtons.querySelectorAll('button'),
    ui.sizeSelect,
    ui.selectAll,
    ui.clear,
  ];
  for (const el of elements) el.disabled = !enabled;
  ui.denoise.disabled = !enabled || !denoiseAvailable;
  if (controls) controls.enabled = enabled && sceneReady;
  updateRenderButton();
}

// Options sent by the designer with the model
function applyOptions(options = {}) {
  if (state.batch) return;
  const angles = parseAngles(options.angles);
  if (angles) {
    state.selected = new Set(angles);
    for (const row of ui.angleList.querySelectorAll('.angle')) {
      const on = state.selected.has(row.dataset.view);
      row.querySelector('input').checked = on;
      row.classList.toggle('selected', on);
    }
  }
  const custom = addCustomSize(options.size);
  if (custom && !ui.sizeSelect.querySelector('option[value="custom"]')) {
    const opt = document.createElement('option');
    opt.value = 'custom';
    ui.sizeSelect.appendChild(opt);
  }
  if (custom) ui.sizeSelect.querySelector('option[value="custom"]').textContent = SIZES.custom.label;
  if (SIZES[options.size] || custom) {
    state.size = custom || options.size;
    ui.sizeSelect.value = state.size;
  }
  if (QUALITY[options.quality]) {
    state.quality = options.quality;
    syncPressed(ui.qualityButtons, 'data-value', state.quality);
    ui.qualityCaption.textContent = QUALITY[state.quality].caption;
  }
  if (BACKGROUNDS[options.background]) {
    state.background = options.background;
    syncPressed(ui.backgroundButtons, 'data-value', state.background);
    scene?.background?.set(BACKGROUNDS[state.background].color);
  }
  if (options.delivery === 'zip' || options.delivery === 'files') {
    state.delivery = options.delivery;
    syncPressed(ui.deliveryButtons, 'data-delivery', state.delivery);
    updateDeliveryCaption();
  }
  if (options.autoRender) state.autoRender = true;
  updateRenderButton();
}

syncPressed(ui.qualityButtons, 'data-value', state.quality);
syncPressed(ui.backgroundButtons, 'data-value', state.background);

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
//   quality=draft|high|ultra|custom
//   samples=600                      custom samples per pixel (implies quality=custom)
//   background=studio|white|warm|transparent
//   units=cm|in                      numbers on the Dimensions shot
//   person=0                         Dimensions shot without the 5′9″ person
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
import { SRGBColorSpace, WebGLRenderer } from 'three';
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
  fovFromLens,
  LENS_LIMITS,
  lensFromFov,
  positionFromOrbit,
  wrapDegrees,
} from './render/views.js';
import {
  MAX_CAMERAS,
  isCustomKey,
  loadCameras,
  newCameraId,
  nextCameraLabel,
  publicCamera,
  sanitizeCamera,
  saveCameras,
  storageKey,
} from './render/customCameras.js';
import { canvasToPngBlob, downloadBlob, downloadZip, slugify } from './render/download.js';
import { dimensionLayout, drawDimensionOverlay, labelSlack } from './render/dimensions.js';
import { buildOutliner, isEffectivelyOn, setPartVisible } from './render/outliner.js';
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
  custom: { label: 'Custom', samples: null, caption: '' }, // the user types the number
};

const SAMPLE_LIMITS = [1, 16384];
const DEFAULT_CUSTOM_SAMPLES = 512;
const SAMPLES_STORAGE_KEY = 'studio-render:custom-samples';

function cleanSamples(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? clamp(n, ...SAMPLE_LIMITS) : null;
}

function storedCustomSamples() {
  try {
    return cleanSamples(localStorage.getItem(SAMPLES_STORAGE_KEY));
  } catch {
    return null;
  }
}

// What a sample count means in practice (time grows in step with samples)
function samplesHint(n) {
  const vsHigh = n / QUALITY.high.samples;
  const time = vsHigh < 0.95 ? `≈ ${Math.max(0.01, vsHigh).toFixed(vsHigh < 0.1 ? 2 : 1)}× the time of High` : vsHigh > 1.05 ? `≈ ${vsHigh.toFixed(1)}× the time of High` : 'same time as High';
  const look =
    n < 32 ? 'very grainy — framing check only' :
    n < 128 ? 'some grain, the AI denoise cleans most of it' :
    n < 300 ? 'good — slight grain in dark or glossy areas' :
    n <= 700 ? 'catalog quality' :
    n <= 1500 ? 'hero-shot quality' :
    'beyond ~1500 the difference is hard to see';
  return `${n} samples per pixel · ${look} · ${time}`;
}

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
  // PNG with see-through background. The studio is still there for the light
  // (and reflections) but is invisible to the camera: the path tracer's "matte".
  transparent: { label: 'Transparent', color: 0xe4e4e8, transparent: true },
};

function isTransparent() {
  return !!BACKGROUNDS[state.background]?.transparent;
}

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
  quality: cleanSamples(params.get('samples')) ? 'custom' : pick(params.get('quality'), QUALITY, 'high'),
  customSamples: cleanSamples(params.get('samples')) || storedCustomSamples() || DEFAULT_CUSTOM_SAMPLES,
  size: addCustomSize(params.get('size')) || pick(params.get('size'), SIZES, 'square'),
  background: pick(params.get('background'), BACKGROUNDS, 'studio'),
  dimsUnits: params.get('units') === 'in' ? 'in' : 'cm', // Dimensions shot
  dimsPerson: params.get('person') !== '0',
  delivery: params.get('delivery') === 'zip' ? 'zip' : 'files',
  exposure: 1.0,
  denoise: true,
  selected: new Set(parseAngles(params.get('angles')) || []),
  previewView: DEFAULT_PREVIEW_VIEW, // the angle shown in the preview, or null after a free orbit
  autoRender: params.get('autoRender') === '1',
  busy: false, // loading a model
  batch: null, // { cancelled, results: [...] } while rendering
  customCameras: [], // cameras placed with "Add camera" (see render/customCameras.js)
  pendingCameras: null, // cameras sent by the designer before the model finished loading
  pendingParts: null, // Outliner on/off by name, sent by the designer: { 'LF3SR_Open': true, ... }
  cameraKey: null, // where this model's cameras are saved (fixed at load, whatever parts are switched on)
  cameraMode: false, // true while the user is placing a new camera
  camMove: 'orbit', // while placing: 'orbit' (circle the model's centre) or 'free' (can also pan)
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
  customList: $('custom-list'),
  customLabel: $('custom-label'),
  addCameraBtn: $('add-camera-btn'),
  outlinerSection: $('outliner-section'),
  outlinerTree: $('outliner'),
  outlinerReset: $('outliner-reset'),
  outlinerNote: $('outliner-note'),
  camToolbar: $('cam-toolbar'),
  camPanel: $('cam-panel'),
  camModeButtons: $('cam-mode-buttons'),
  camModeCaption: $('cam-mode-caption'),
  camHintText: $('cam-hint-text'),
  camAngle: $('cam-angle'),
  camAngleNum: $('cam-angle-num'),
  camElev: $('cam-elev'),
  camElevNum: $('cam-elev-num'),
  camDist: $('cam-dist'),
  camDistNum: $('cam-dist-num'),
  camPos: { x: $('cam-pos-x'), y: $('cam-pos-y'), z: $('cam-pos-z') },
  camTgt: { x: $('cam-tgt-x'), y: $('cam-tgt-y'), z: $('cam-tgt-z') },
  camTargetGroup: $('cam-target-group'),
  camTargetNote: $('cam-target-note'),
  camRecenter: $('cam-recenter'),
  camLens: $('cam-lens'),
  camLensValue: $('cam-lens-value'),
  camCancel: $('cam-cancel'),
  camSave: $('cam-save'),
  camSaveRender: $('cam-save-render'),
  selectAll: $('select-all-btn'),
  clear: $('clear-btn'),
  sizeSelect: $('size-select'),
  qualityButtons: $('quality-buttons'),
  qualityCaption: $('quality-caption'),
  samplesRow: $('samples-row'),
  samplesInput: $('samples-input'),
  backgroundButtons: $('background-buttons'),
  backgroundCaption: $('background-caption'),
  dimsSection: $('dims-section'),
  dimsUnits: $('dims-units'),
  dimsPerson: $('dims-person'),
  personFile: $('person-file'),
  personNote: $('person-image-note'),
  personReset: $('person-reset'),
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
let sceneReady = false; // the model is placed and shown in the 3D view
let tracerReady = false; // the path tracer has the scene (BVH built) — needed only to render
let tracerPromise = null; // in-flight preparation of the path tracer
let tracerVersion = 0; // bumped whenever the scene changes (Outliner), so a stale preparation is ignored
let outliner = null; // the model's parts and groups (render/outliner.js), or null for a single part
let quickDirty = true; // the 3D view needs redrawing
let dimsCanvas = null; // size-guide overlay on the 3D view (Dimensions shot)
let personImage = null; // your own person cut-out (a canvas), or null for the built-in figure
let defaultPersonImage = null; // the built-in figure, public/person.png
let defaultPersonReady = null; // Promise for it
const PERSON_STORAGE_KEY = 'studio-render:person-image';
let lastQuickDraw = 0;
let movingCameraInCode = false;
let gpuReady = null; // Promise that resolves once the renderer is set up
let denoiseAvailable = true;
let holdStatus = false; // keeps the 'Done' message up until the user does something
let rasterPreviewOk = true; // the 3D view (plain WebGL) works on this device
let quickRenderer = null; // WebGL renderer for the 3D view, on its own canvas over the frame
let cameraModeReturn = null; // where the camera was before "Add camera", for Cancel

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
  applyBackground();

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
  if (params.has('debug')) window.studioRender = { renderer, pathTracer, camera, controls, scene, state, enterCameraMode, saveCustomCamera, get framing() { return framing; }, get outliner() { return outliner; }, get tracerReady() { return tracerReady; } };

  new ResizeObserver(() => requestAnimationFrame(applyCanvasSize)).observe(ui.stage);
  // Browser zoom or moving the window to another display changes the pixel
  // density; redraw at the new density so the 3D view and labels stay sharp.
  const watchPixelRatio = () => {
    try {
      const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      mq.addEventListener('change', () => {
        applyCanvasSize();
        watchPixelRatio();
      }, { once: true });
    } catch {
      // very old browsers: the ResizeObserver still covers resizes
    }
  };
  watchPixelRatio();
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

function animate(time = performance.now()) {
  if (!sceneReady) return;

  // Outside a render the page shows only the 3D model: a plain (WebGL) view on
  // its own canvas, instant and sharp while orbiting. The path tracer does no
  // work until "Start rendering" is clicked.
  if (usingRasterPreview()) {
    // Redraw when something changed, plus a few times a second so textures
    // that finish loading late still appear.
    if (quickDirty || time - lastQuickDraw > 250) {
      try {
        quickRenderer.toneMappingExposure = state.exposure;
        // Transparent: the 3D view hides the studio so you see the checkerboard,
        // like the final PNG (the path tracer keeps it for the light)
        const hideStudio = isTransparent() && backdropPivot;
        if (hideStudio) backdropPivot.visible = false;
        quickRenderer.render(scene, camera);
        if (hideStudio) backdropPivot.visible = true;
        quickDirty = false;
        lastQuickDraw = time;
      } catch (err) {
        console.warn('3D view failed, falling back to the path traced preview:', err);
        disableQuickPreview();
      }
    }
    return;
  }

  // Path tracing: during a render — or as the preview only on devices where
  // the WebGL 3D view can't run.
  if (!tracerReady) return;
  if (!state.batch && rasterPreviewOk) return;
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
  if (state.cameraMode) exitCameraMode({ restore: false });
  sceneReady = false;
  // Never change the scene while the path tracer is still reading it
  if (tracerPromise) await tracerPromise.catch(() => {});
  tracerReady = false;
  tracerPromise = null;
  for (const cam of state.customCameras) state.selected.delete(cam.id);
  state.cameraKey = null;
  outliner = null;
  renderOutliner();
  state.customCameras = [];
  renderCustomRows();
  setControlsEnabled(false);
  hideDropzone();
  clearResults();
  showNotice('');

  try {
    setOverlay('Reading the model…', 'Parsing geometry and materials', 0.1);
    const { root, missing, animations } = await parseModel(buffer, { name, renderer, baseUrl, resources });
    if (missing.length) {
      const list = missing.slice(0, 4).join(', ') + (missing.length > 4 ? ` and ${missing.length - 4} more` : '');
      showNotice(
        `${missing.length} texture${missing.length === 1 ? '' : 's'} not found (${list}), so ${missing.length === 1 ? 'it is' : 'they are'} left out. ` +
          'A .usdc or .gltf keeps its textures in separate files — drop the model together with its texture files (or its whole folder), or use .usdz / .glb, which carry their textures inside.'
      );
    }

    removeCurrentModel();
    modelRoot = root;
    // The file's own parts and groups; parked variants (e.g. a recliner's
    // "Open" set) start switched off
    outliner = buildOutliner(root, animations);
    applyPendingParts();
    prepareMaterials(modelRoot, { hideTiny: !outliner });
    scene.add(modelRoot);
    placeModel();

    state.modelName = cleanName(displayName || name);
    ui.modelTitle.textContent = state.modelName;
    document.title = `${state.modelName} · Studio Render`;
    restoreCustomCameras();
    renderOutliner();

    getQuickRenderer();
    if (!rasterPreviewOk || !quickRenderer) {
      // No WebGL: the path tracer has to be ready before anything can be shown
      setOverlay('Preparing the scene…', 'Building acceleration structures', 0);
      await prepareTracer();
    }

    sceneReady = true;
    quickDirty = true;
    renderer.domElement.style.visibility = 'visible';
    usePreviewSize();
    applyView(state.previewView || DEFAULT_PREVIEW_VIEW);
    hideOverlay();

    ui.replaceBtn.hidden = false;
    setControlsEnabled(true);
    showReadyStatus();
    postToHost('model-loaded', { name: state.modelName });

    // Get the path tracer ready quietly in the background, so the first
    // render starts sooner. Nothing is rendered until "Start rendering".
    if (!tracerReady) prepareTracer().catch((err) => console.warn('Renderer preparation failed (will retry on render):', err));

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

// Hands the scene to the path tracer (builds its acceleration structure).
// Safe to call repeatedly: concurrent calls share one preparation.
function prepareTracer() {
  if (tracerReady) return Promise.resolve();
  if (tracerPromise) return tracerPromise;
  const forRoot = modelRoot;
  const forVersion = tracerVersion;
  tracerPromise = pathTracer
    .setScene(scene, camera)
    .then(() => {
      if (modelRoot !== forRoot || tracerVersion !== forVersion) return; // the scene changed meanwhile
      tracerReady = true;
      if (!state.batch && !holdStatus && sceneReady && !state.cameraMode) showReadyStatus();
    })
    .finally(() => {
      tracerPromise = null;
    });
  return tracerPromise;
}

function showReadyStatus() {
  ui.status.classList.remove('done', 'failed');
  const n = state.selected.size;
  setStatus(n ? `Ready · ${n} angle${n === 1 ? '' : 's'} ticked — click Start rendering` : 'Ready · tick angles or add a camera, then Start rendering', 0);
  ui.statusTime.textContent = tracerReady ? '' : 'warming up…';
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
function prepareMaterials(root, { hideTiny = true } = {}) {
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
    // (With an Outliner, parked parts are handled there, so they can be switched on.)
    if (hideTiny && meshScales.get(obj) < largest * 0.005) {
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

  const wrapper = new Group();
  wrapper.name = 'ModelWrapper';
  wrapper.add(modelRoot);
  modelRoot = wrapper;
  scene.add(modelRoot);
  recentreModel();
  stageModel();
}

// Centres what's switched on over the origin and stands it on the floor.
// Returns false if nothing is switched on.
function recentreModel() {
  const inner = modelRoot.children[0];
  const box = computeVisibleBox(modelRoot);
  if (box.isEmpty()) return false;
  const center = box.getCenter(new Vector3());
  inner.position.sub(new Vector3(center.x, box.min.y, center.z));
  modelRoot.updateMatrixWorld(true);
  return true;
}

// Measures the model and (re)builds everything that depends on its size:
// framing, close-up anchors, the size guide, camera limits and the studio.
function stageModel() {
  if (backdropPivot) {
    scene.remove(backdropPivot);
    backdrop?.dispose();
    backdropPivot = null;
    backdrop = null;
  }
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
  updateDimsLayout();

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
  backdrop.material.matte = isTransparent();
  backdrop.position.set(0, -radius * 0.0005, -wallDistance);
  backdropPivot = new Group();
  backdropPivot.name = 'BackdropPivot';
  backdropPivot.add(backdrop);
  scene.add(backdropPivot);
}

// ---------------------------------------------------------------------------
// Camera
// ---------------------------------------------------------------------------

function setCamera({ target, rotate, height, distance, shift = null }) {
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
  // Shifted frame (Dimensions shot): the camera stays level and the frame moves
  if (shift) camera.setViewOffset(1000, 1000, shift.x * 1000, shift.y * 1000, 1000, 1000);
  else camera.clearViewOffset();
  afterCameraMoved();
}

// --- Shots: the 7 fixed angles plus the user's own cameras -----------------

function getCustomCamera(key) {
  return isCustomKey(key) ? state.customCameras.find((c) => c.id === key) || null : null;
}

function isShot(key) {
  return !!VIEWS[key] || !!getCustomCamera(key);
}

function shotLabel(key) {
  return VIEWS[key]?.label ?? getCustomCamera(key)?.label ?? 'Camera';
}

function allShotKeys() {
  return [...VIEW_ORDER, ...state.customCameras.map((c) => c.id)];
}

// Orbit parameters for a shot, with the camera's lens set.
function shotCamera(key) {
  if (VIEWS[key]) return computeViewCamera(key, camera, framing);
  const cam = getCustomCamera(key);
  camera.fov = fovFromLens(cam.lens);
  camera.updateProjectionMatrix();
  const target = new Vector3(...cam.target);
  const offset = new Vector3(...cam.position).sub(target);
  const distance = Math.max(offset.length(), 1e-6);
  return {
    target,
    rotate: MathUtils.radToDeg(Math.atan2(offset.x, offset.z)),
    height: MathUtils.radToDeg(Math.asin(clamp(offset.y / distance, -1, 1))),
    distance,
    lens: cam.lens,
  };
}

function allRows() {
  return [...ui.angleList.querySelectorAll('.angle'), ...ui.customList.querySelectorAll('.angle')];
}

function applyView(key, { fromUser = false } = {}) {
  if (!framing || !isShot(key)) return;
  if (fromUser && holdStatus) {
    holdStatus = false;
    if (!state.cameraMode) showReadyStatus();
  }
  setCamera(shotCamera(key));
  setPreviewView(key);
  if (state.cameraMode) {
    syncLensSlider();
    if (state.camMove === 'orbit') {
      const offCentre = controls.target.distanceTo(modelCentre()) > framing.radius * 0.1;
      if (VIEWS[key]?.kind === 'full' || !offCentre) {
        // Whole-model angles: same direction, aimed at the centre so Orbit circles it
        moveCameraTo(camera.position.clone(), modelCentre());
      } else {
        // A close-up aims at a detail. Keep that aim by switching to Free move
        // (Orbit would swing it back to the centre).
        setCamMove('free', { keepAim: true });
        ui.camModeCaption.textContent = `Switched to Free move to keep the ${shotLabel(key)} aim. Pick Orbit around model to circle the centre again.`;
      }
    }
    syncCamPanel();
  }
}

function setPreviewView(key) {
  state.previewView = key;
  queueMicrotask(drawDimsPreview);
  for (const row of allRows()) {
    row.classList.toggle('previewing', row.dataset.view === key);
  }
  ui.angleBadge.hidden = !framing;
  if (state.cameraMode) {
    ui.angleBadge.textContent = key ? `Starting from ${shotLabel(key)}` : 'Your camera · 3D view';
  } else {
    ui.angleBadge.textContent = key ? `${shotLabel(key)} · 3D view` : 'Free view · drag to look around';
  }
}

function onUserMovedCamera() {
  if (movingCameraInCode) return;
  // Free orbiting uses a normal (unshifted) frame
  if (camera.view?.enabled) camera.clearViewOffset();
  // Keep the camera above the floor while orbiting
  const minY = framing.radius * MIN_CAMERA_HEIGHT_FRACTION;
  if (camera.position.y < minY) {
    camera.position.y = minY;
    movingCameraInCode = true;
    controls.update();
    movingCameraInCode = false;
  }
  if (holdStatus) {
    holdStatus = false;
    if (!state.cameraMode && rasterPreviewOk) showReadyStatus();
  }
  if (state.previewView) setPreviewView(null);
  afterCameraMoved();
  scheduleCamPanelSync();
}

function afterCameraMoved() {
  if (backdropPivot) {
    const angle = Math.atan2(camera.position.x, camera.position.z);
    const delta = Math.abs(wrapDegrees(MathUtils.radToDeg(angle - backdropPivot.rotation.y)));
    if (delta > 0.05) {
      backdropPivot.rotation.y = angle;
      backdropPivot.updateMatrixWorld(true);
      if (tracerReady && !usingRasterPreview()) pathTracer.updateTransforms();
    }
  }
  quickDirty = true;
  if (tracerReady && !usingRasterPreview()) pathTracer.updateCamera();
}

// The 3D view is shown whenever no render is running
function usingRasterPreview() {
  return !state.batch && rasterPreviewOk && !!quickRenderer;
}

// Created the first time "Add camera" is used. Shares the scene (geometry,
// materials, studio lighting) with the path tracer — only drawing differs.
function getQuickRenderer() {
  if (quickRenderer) return quickRenderer;
  try {
    quickRenderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    quickRenderer.setClearColor(0x000000, 0); // see-through where there is no background
    quickRenderer.toneMapping = ACESFilmicToneMapping;
    quickRenderer.outputColorSpace = SRGBColorSpace;
    const canvas = quickRenderer.domElement;
    canvas.className = 'quick-canvas';
    canvas.hidden = true;
    // Clicks and drags go through to the main canvas, where the orbit controls live
    canvas.style.pointerEvents = 'none';
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      disableQuickPreview();
    });
    ui.stage.appendChild(canvas);
  } catch (err) {
    console.warn('WebGL quick preview unavailable, using the path traced preview:', err);
    quickRenderer = null;
  }
  return quickRenderer;
}

function disableQuickPreview() {
  rasterPreviewOk = false;
  if (quickRenderer) quickRenderer.domElement.hidden = true;
  pathTracer.maxSamples = PREVIEW_MAX_SAMPLES;
  if (tracerReady) {
    pathTracer.updateTransforms();
    pathTracer.updateCamera();
  } else if (sceneReady) {
    prepareTracer().catch((err) => console.error(err));
  }
}

// Lays the quick canvas exactly over the main canvas, at the same size.
function syncQuickCanvas() {
  if (!quickRenderer) return;
  const canvas = quickRenderer.domElement;
  canvas.hidden = !usingRasterPreview();
  if (canvas.hidden) return;
  const main = renderer.domElement;
  const w = main.clientWidth;
  const h = main.clientHeight;
  quickRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  quickRenderer.setSize(w, h); // also sets the CSS size
  canvas.style.left = `${main.offsetLeft}px`;
  canvas.style.top = `${main.offsetTop}px`;
  quickDirty = true;
  drawDimsPreview();
}

// --- Dimensions shot -------------------------------------------------------

// Re-measures the size guide (arrows, labels, person) for the current model
function updateDimsLayout() {
  if (!framing) return;
  const layout = dimensionLayout(framing, { person: state.dimsPerson, units: state.dimsUnits });
  framing.dimsLayout = layout;
  framing.dimsBox = layout.box;
  framing.dimsLabelSlack = (cam) => labelSlack(layout, cam);
}


// Turns an uploaded picture of a person into a tight cut-out: a plain light
// background (e.g. a white JPG) is removed, then it's cropped to the figure.
async function makePersonCutout(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('This image could not be opened.'));
      el.src = url;
    });
    // SVGs without a size get a sensible one
    const natW = img.naturalWidth || 600;
    const natH = img.naturalHeight || 1800;
    const scale = Math.min(1, 2400 / Math.max(natW, natH)) || 1;
    const w = Math.max(1, Math.round(natW * scale));
    const h = Math.max(1, Math.round(natH * scale));
    const work = document.createElement('canvas');
    work.width = w;
    work.height = h;
    const ctx = work.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h);
    const px = data.data;

    let samples = 0;
    let transparent = 0;
    for (let i = 3; i < px.length; i += 4 * 7) {
      samples++;
      if (px[i] < 250) transparent++;
    }
    if (transparent < samples * 0.02) {
      // No transparency: treat the light background as transparent (soft edge)
      for (let i = 0; i < px.length; i += 4) {
        const lum = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
        px[i + 3] = Math.round(clamp((235 - lum) / 60, 0, 1) * px[i + 3]);
      }
      ctx.putImageData(data, 0, 0);
    }

    let minX = w;
    let minY = h;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (px[(y * w + x) * 4 + 3] > 24) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) throw new Error('No figure found in this image.');
    const out = document.createElement('canvas');
    out.width = maxX - minX + 1;
    out.height = maxY - minY + 1;
    out.getContext('2d').drawImage(work, minX, minY, out.width, out.height, 0, 0, out.width, out.height);
    return out;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function setPersonImage(canvas, { save = true, note = null } = {}) {
  personImage = canvas;
  ui.personNote.textContent = canvas ? note || 'Your image, scaled to 179.8 cm' : 'Built-in figure';
  ui.personReset.hidden = !canvas;
  if (save) {
    try {
      if (canvas) {
        const dataUrl = canvas.toDataURL('image/png');
        if (dataUrl.length < 3_000_000) localStorage.setItem(PERSON_STORAGE_KEY, dataUrl);
      } else {
        localStorage.removeItem(PERSON_STORAGE_KEY);
      }
    } catch {
      // storage full / private mode — still used for this session
    }
  }
  drawDimsPreview();
}

// The built-in 5′9″ figure. If it can't load, the vector figure in
// render/person.js is used instead.
function loadDefaultPerson() {
  defaultPersonReady = new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      defaultPersonImage = img;
      drawDimsPreview();
      resolve();
    };
    img.onerror = () => {
      console.warn('Built-in person image failed to load; using the vector figure.');
      resolve();
    };
    img.src = `${BASE}person.png`;
  });
}

function restorePersonImage() {
  let dataUrl = null;
  try {
    dataUrl = localStorage.getItem(PERSON_STORAGE_KEY);
  } catch {
    return;
  }
  if (!dataUrl) return;
  const img = new Image();
  img.onload = () => {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    setPersonImage(c, { save: false });
  };
  img.src = dataUrl;
}

// Draws the size guide over the frame while the Dimensions shot is shown,
// so you see exactly what the PNG will contain.
function syncDimsSection() {
  if (ui.dimsSection) ui.dimsSection.hidden = !(state.selected.has('dimensions') || state.previewView === 'dimensions');
}

function drawDimsPreview() {
  syncDimsSection();
  const key = state.batch ? state.batch.current?.key : state.previewView;
  const show = !!framing?.dimsLayout && key === 'dimensions' && sceneReady;
  if (!show) {
    if (dimsCanvas) dimsCanvas.hidden = true;
    return;
  }
  if (!dimsCanvas) {
    dimsCanvas = document.createElement('canvas');
    dimsCanvas.className = 'dims-canvas';
    dimsCanvas.style.pointerEvents = 'none';
    ui.stage.appendChild(dimsCanvas);
  }
  const main = renderer.domElement;
  const w = main.clientWidth;
  const h = main.clientHeight;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  dimsCanvas.hidden = false;
  dimsCanvas.width = Math.max(1, Math.round(w * ratio));
  dimsCanvas.height = Math.max(1, Math.round(h * ratio));
  dimsCanvas.style.width = `${w}px`;
  dimsCanvas.style.height = `${h}px`;
  dimsCanvas.style.left = `${main.offsetLeft}px`;
  dimsCanvas.style.top = `${main.offsetTop}px`;
  const ctx = dimsCanvas.getContext('2d');
  ctx.clearRect(0, 0, dimsCanvas.width, dimsCanvas.height);
  drawDimensionOverlay(ctx, camera, framing.dimsLayout, dimsCanvas.width, dimsCanvas.height, { personImage: personImage || defaultPersonImage });
}

// Puts the size guide onto the finished render (same camera, full resolution)
async function composeDimensions(blob, w, h) {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();
  await defaultPersonReady;
  drawDimensionOverlay(ctx, camera, framing.dimsLayout, w, h, { personImage: personImage || defaultPersonImage });
  return canvasToPngBlob(canvas);
}

// --- Background --------------------------------------------------------------

function applyBackground() {
  const bg = BACKGROUNDS[state.background];
  if (scene) scene.background = bg.transparent ? null : new Color(bg.color);
  if (backdrop) {
    backdrop.material.color.set(bg.color);
    backdrop.material.matte = !!bg.transparent;
  }
  document.body.classList.toggle('bg-transparent', !!bg.transparent);
  if (ui.backgroundCaption) {
    ui.backgroundCaption.textContent = bg.transparent
      ? 'PNG with a see-through background. The studio still lights the model, but there is no floor shadow.'
      : '';
  }
  quickDirty = true;
  if (tracerReady && pathTracer && !usingRasterPreview()) {
    pathTracer.updateMaterials();
    pathTracer.updateEnvironment();
  }
}

// ---------------------------------------------------------------------------
// Canvas size: the preview has the output image's shape (so what you frame is
// what you get), fitted to the stage; renders use the exact output size.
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
    const [ow, oh] = SIZES[state.size].size;
    // While placing a camera the toolbar sits under the frame, not over it
    const reserve = state.cameraMode && !ui.camToolbar.hidden ? ui.camToolbar.offsetHeight + 16 : 0;
    ui.stage.style.paddingBottom = reserve ? `${reserve}px` : '';
    const fit = Math.min((rect.width - 24) / ow, (rect.height - reserve - 24) / oh);
    const cw = Math.max(2, Math.floor(ow * fit));
    const ch = Math.max(2, Math.floor(oh * fit));
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, PREVIEW_MAX_PIXEL_RATIO));
    renderer.setSize(cw, ch); // also sets the CSS size
    camera.aspect = ow / oh;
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
  syncQuickCanvas();

  if (!framing) return;
  if (!state.batch && state.previewView) applyView(state.previewView);
  else if (tracerReady && !usingRasterPreview()) pathTracer.updateCamera();
}

// ---------------------------------------------------------------------------
// Batch rendering
// ---------------------------------------------------------------------------

function selectedInOrder() {
  return allShotKeys().filter((key) => state.selected.has(key));
}

// File-name number: 01–07 for the fixed angles, c1, c2… for your cameras
function shotIndex(key) {
  if (VIEWS[key]) return String(VIEW_ORDER.indexOf(key) + 1).padStart(2, '0');
  return `c${state.customCameras.findIndex((c) => c.id === key) + 1}`;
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

// keysOverride: render just these shots (used by "Save & render")
async function startBatch(keysOverride = null) {
  const keys = (Array.isArray(keysOverride) ? keysOverride : selectedInOrder()).filter(isShot);
  if (!keys.length || !sceneReady || state.batch || state.cameraMode) return;
  if (computeVisibleBox(modelRoot).isEmpty()) {
    showNotice('Every part is switched off in the Outliner — switch at least one on to render.');
    return;
  }
  clearTimeout(partsTimer); // apply a just-made Outliner change before rendering
  if (partsPending) applyPartsChange();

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
  ui.addCameraBtn.disabled = true;
  showResults(keys);

  try {
    wakeLock = await navigator.wakeLock?.request('screen');
  } catch {
    wakeLock = null;
  }

  // From here the path tracer takes over the stage
  useOutputSize([w, h]);
  if (!tracerReady) {
    ui.status.classList.remove('done', 'failed');
    setStatus('Preparing the renderer…', 0);
    ui.angleBadge.hidden = false;
    ui.angleBadge.textContent = 'Preparing the renderer…';
    try {
      // Loop: a preparation that started before the last change is ignored
      for (let i = 0; i < 4 && !tracerReady; i++) await prepareTracer();
      if (!tracerReady) throw new Error('The renderer could not catch up with the scene.');
    } catch (err) {
      console.error(err);
      finishBatch(true, 0, keys.length, 'The renderer couldn’t prepare this model. Reload the page and try again.');
      return;
    }
  }
  // Bring the path tracer up to date with what was changed in the 3D view
  pathTracer.updateMaterials();
  pathTracer.updateTransforms();
  pathTracer.updateEnvironment();
  pathTracer.maxSamples = currentSamples();
  pathTracer.setDenoiser(state.denoise ? denoiser : null);

  for (let i = 0; i < keys.length; i++) {
    if (batch.cancelled) break;
    const key = keys[i];
    batch.current = { key, index: i, total: keys.length, startedAt: performance.now() };
    setResultState(key, 'rendering', 'Rendering…');
    ui.angleBadge.hidden = false;
    ui.angleBadge.textContent = `${i + 1} / ${keys.length} · ${shotLabel(key)}`;
    markAngleRow(key);

    setCamera(shotCamera(key));
    drawDimsPreview();

    let blob;
    try {
      blob = await waitForCapture(batch);
      // The camera hasn't moved since the capture, so the size guide lines up
      if (key === 'dimensions') blob = await composeDimensions(blob, w, h);
    } catch (err) {
      if (err?.name === 'AbortError') break;
      console.error(err);
      setResultState(key, 'failed', 'Export failed');
      continue;
    }

    const suffix = isTransparent() ? '-transparent' : '';
    const filename = `${slug}-${shotIndex(key)}-${slugify(shotLabel(key), 'camera')}-${w}x${h}${suffix}.png`;
    batch.results.push({ key, filename, blob });
    setResultDone(key, filename, blob);
    setStatus(`Saved ${shotLabel(key)} · ${i + 1} of ${keys.length}`, (i + 1) / keys.length);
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

function finishBatch(cancelled, done, total, errorMessage = null) {
  const batch = state.batch;
  state.batch = null;
  captureNow = false;
  pendingCapture = null;
  wakeLock?.release?.().catch(() => {});
  wakeLock = null;

  for (const row of allRows()) row.classList.remove('previewing');
  for (const [key, el] of resultEls) {
    if (el.dataset.state === 'queued' || el.dataset.state === 'rendering') setResultState(key, 'skipped', 'Skipped');
  }

  ui.cancelBtn.hidden = true;
  ui.renderBtn.hidden = false;
  ui.replaceBtn.disabled = false;
  ui.addCameraBtn.disabled = false;
  ui.zipAll.hidden = done < 1;
  setControlsEnabled(true);

  const seconds = (performance.now() - batch.startedAt) / 1000;
  ui.status.classList.toggle('done', !cancelled);
  ui.status.classList.toggle('failed', !!errorMessage);
  if (errorMessage) {
    setStatus(errorMessage, 1);
    postToHost('error', { message: errorMessage });
  } else if (cancelled) {
    setStatus(`Cancelled · ${done} of ${total} rendered`, done / total);
  } else {
    setStatus(`Done · ${done} render${done === 1 ? '' : 's'} downloaded`, 1);
  }
  ui.statusTime.textContent = formatSeconds(seconds * 1000);

  // Back to the 3D model (the result message stays until the user acts).
  // The finished renders are in the list below.
  holdStatus = true;
  pathTracer.maxSamples = PREVIEW_MAX_SAMPLES;
  quickDirty = true;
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
  for (const row of allRows()) {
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
    li.querySelector('.result-meta span').textContent = shotLabel(key);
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
  img.alt = `${shotLabel(key)} render`;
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
  // While the 3D view is showing, the path tracer only prepares in the
  // background — it never takes over the screen or the status
  if (usingRasterPreview()) return;
  const batch = state.batch;
  if (phase === 'building') {
    if (!batch) setOverlay('Preparing the scene…', 'Building acceleration structures', progress ?? 0);
    setStatus('Preparing the renderer…', progress ?? 0);
  } else if (phase === 'compiling') {
    if (batch) {
      ui.angleBadge.textContent = 'Compiling shaders — first render only, up to a minute';
    } else {
      setOverlay('Compiling shaders…', 'The first render on a device can take up to a minute. Later renders start much faster.', progress ?? 0);
    }
    setStatus('Compiling shaders…', progress ?? 0);
  } else if (phase === 'rendering') {
    hideOverlay();
    if (batch?.current) ui.angleBadge.textContent = `${batch.current.index + 1} / ${batch.current.total} · ${shotLabel(batch.current.key)}`;
    if (!batch && holdStatus) return;
    ui.status.classList.remove('done', 'failed');
    const target = pathTracer.maxSamples;
    const avg = samples ? Math.min(samples.avg, target) : 0;
    if (batch?.current) {
      const { index, total, key } = batch.current;
      const fraction = (index + avg / target) / total;
      setStatus(`Rendering ${index + 1} of ${total} · ${shotLabel(key)} · ${Math.floor(avg)}/${target}`, fraction);
      ui.statusTime.textContent = formatSeconds(performance.now() - batch.startedAt);
      setResultState(key, 'rendering', `${Math.round((avg / target) * 100)}%`);
    } else {
      setStatus(samples ? `Preview · ${Math.floor(avg)} / ${target} samples` : 'Preview…', avg / target);
      ui.statusTime.textContent = samples ? formatSeconds(samples.renderTime) : '';
    }
  } else if (phase === 'denoising') {
    if (!batch && holdStatus) return;
    if (batch?.current) {
      setStatus(`Denoising ${batch.current.index + 1} of ${batch.current.total} · ${shotLabel(batch.current.key)}`, (batch.current.index + 1) / batch.current.total);
      setResultState(batch.current.key, 'rendering', 'Denoising…');
    } else {
      setStatus('Denoising preview…', 1);
    }
  }
}

function onTracerComplete() {
  if (usingRasterPreview()) return;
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
    applyCanvasSize(); // the preview takes the new image shape
    updateRenderButton();
  });

  // Quality: three presets, or Custom with your own number of samples
  buildSegmented(ui.qualityButtons, QUALITY, 'quality', () => {
    updateQualityUI();
    updateRenderButton();
    if (state.quality === 'custom') {
      ui.samplesInput.focus();
      ui.samplesInput.select();
    }
  });
  ui.samplesInput.min = String(SAMPLE_LIMITS[0]);
  ui.samplesInput.max = String(SAMPLE_LIMITS[1]);
  const applySamples = (commit) => {
    const n = cleanSamples(ui.samplesInput.value);
    if (n) {
      state.customSamples = n;
      ui.samplesInput.classList.remove('invalid');
    } else {
      ui.samplesInput.classList.toggle('invalid', !commit);
    }
    if (commit) {
      ui.samplesInput.value = String(state.customSamples);
      ui.samplesInput.classList.remove('invalid');
      try {
        localStorage.setItem(SAMPLES_STORAGE_KEY, String(state.customSamples));
      } catch {
        // private mode — fine for this session
      }
    }
    updateQualityUI({ keepInput: !commit });
    updateRenderButton();
  };
  ui.samplesInput.addEventListener('input', () => applySamples(false));
  ui.samplesInput.addEventListener('change', () => applySamples(true));
  ui.samplesInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') ui.samplesInput.blur();
  });
  for (const chip of ui.samplesRow.querySelectorAll('[data-samples]')) {
    chip.addEventListener('click', () => {
      ui.samplesInput.value = chip.dataset.samples;
      applySamples(true);
    });
  }
  updateQualityUI();

  // Background
  buildSegmented(ui.backgroundButtons, BACKGROUNDS, 'background', applyBackground);
  applyBackground();

  // Dimensions shot options
  const syncDimsButtons = () => {
    syncPressed(ui.dimsUnits, 'data-units', state.dimsUnits);
    ui.dimsPerson.checked = state.dimsPerson;
  };
  ui.dimsUnits.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-units]');
    if (!btn || btn.disabled) return;
    state.dimsUnits = btn.dataset.units;
    syncDimsButtons();
    updateDimsLayout();
    drawDimsPreview();
  });
  ui.dimsPerson.addEventListener('change', () => {
    state.dimsPerson = ui.dimsPerson.checked;
    updateDimsLayout();
    // The framing depends on the person, so re-frame if the shot is showing
    if (state.previewView === 'dimensions' && !state.batch) applyView('dimensions');
    else drawDimsPreview();
  });
  syncDimsButtons();

  // Your own person image
  ui.personFile.addEventListener('change', async () => {
    const file = ui.personFile.files?.[0];
    ui.personFile.value = '';
    if (!file) return;
    try {
      ui.personNote.textContent = 'Preparing your image…';
      setPersonImage(await makePersonCutout(file), { note: `${file.name.slice(0, 40)} · scaled to 179.8 cm` });
      if (!state.dimsPerson) {
        state.dimsPerson = true;
        ui.dimsPerson.checked = true;
        updateDimsLayout();
        if (state.previewView === 'dimensions' && !state.batch) applyView('dimensions');
      }
    } catch (err) {
      console.error(err);
      ui.personNote.textContent = err.message || 'This image could not be used.';
    }
  });
  ui.personReset.addEventListener('click', () => setPersonImage(null));
  loadDefaultPerson();
  restorePersonImage();

  // Brightness (tone-mapping exposure — no re-render needed)
  ui.exposure.addEventListener('input', () => {
    state.exposure = parseFloat(ui.exposure.value);
    ui.exposureValue.textContent = state.exposure.toFixed(2);
    if (renderer) renderer.toneMappingExposure = state.exposure;
    quickDirty = true;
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

  ui.renderBtn.addEventListener('click', () => startBatch());

  // Add camera
  ui.addCameraBtn.addEventListener('click', enterCameraMode);
  ui.outlinerReset.addEventListener('click', resetParts);
  ui.camCancel.addEventListener('click', () => exitCameraMode({ restore: true }));
  ui.camSave.addEventListener('click', () => saveCustomCamera({ render: false }));
  ui.camSaveRender.addEventListener('click', () => saveCustomCamera({ render: true }));
  ui.camLens.min = String(LENS_LIMITS[0]);
  ui.camLens.max = String(LENS_LIMITS[1]);
  ui.camLens.addEventListener('input', () => {
    const lens = clamp(parseInt(ui.camLens.value, 10) || 50, ...LENS_LIMITS);
    camera.fov = fovFromLens(lens);
    camera.updateProjectionMatrix();
    ui.camLensValue.textContent = `${lens} mm`;
    if (state.previewView) setPreviewView(null);
    afterCameraMoved();
    scheduleCamPanelSync();
  });
  document.addEventListener('keydown', (e) => {
    if (!state.cameraMode) return;
    if (e.key === 'Escape') exitCameraMode({ restore: true });
    // Enter saves — unless a button or a typing field has focus (they handle Enter themselves)
    const t = e.target;
    const ownsEnter = t instanceof HTMLButtonElement || (t instanceof HTMLInputElement && (t.type === 'text' || t.type === 'number'));
    if (e.key === 'Enter' && !ownsEnter) saveCustomCamera({ render: false });
  });
  buildCamPanel();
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
  state.selected = new Set(on ? allShotKeys() : []);
  for (const row of allRows()) {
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

// Samples per pixel for the next render
function currentSamples() {
  return state.quality === 'custom' ? state.customSamples : QUALITY[state.quality].samples;
}

function updateQualityUI({ keepInput = false } = {}) {
  const custom = state.quality === 'custom';
  ui.samplesRow.hidden = !custom;
  if (custom && !keepInput) ui.samplesInput.value = String(state.customSamples);
  for (const chip of ui.samplesRow.querySelectorAll('[data-samples]')) {
    chip.setAttribute('aria-pressed', String(Number(chip.dataset.samples) === state.customSamples));
  }
  ui.qualityCaption.textContent = custom ? samplesHint(state.customSamples) : QUALITY[state.quality].caption;
}

function updateRenderButton() {
  syncDimsSection();
  const n = state.selected.size;
  if (sceneReady && !state.batch && !state.cameraMode && !holdStatus && ui.statusText.textContent.startsWith('Ready')) showReadyStatus();
  const [w, h] = SIZES[state.size].size;
  ui.renderBtn.disabled = !n || !sceneReady || !!state.batch || state.cameraMode;
  ui.renderBtn.textContent = n ? `Start rendering · ${n} angle${n === 1 ? '' : 's'} · ${w}×${h}` : 'Select angles to render';
}

function setControlsEnabled(enabled) {
  const elements = [
    ...ui.angleList.querySelectorAll('input, button'),
    ...ui.customList.querySelectorAll('input, button'),
    ...ui.outlinerTree.querySelectorAll('input, button'),
    ui.outlinerReset,
    ...ui.qualityButtons.querySelectorAll('button'),
    ...ui.samplesRow.querySelectorAll('input, button'),
    ...ui.backgroundButtons.querySelectorAll('button'),
    ...ui.dimsUnits.querySelectorAll('button'),
    ui.dimsPerson,
    ui.personFile,
    ui.personReset,
    ...ui.deliveryButtons.querySelectorAll('button'),
    ui.sizeSelect,
    ui.selectAll,
    ui.clear,
  ];
  for (const el of elements) el.disabled = !enabled;
  ui.addCameraBtn.disabled = !enabled || !sceneReady || state.cameraMode || state.customCameras.length >= MAX_CAMERAS;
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
    for (const row of allRows()) {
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
  if (QUALITY[options.quality]) state.quality = options.quality;
  if (cleanSamples(options.samples)) {
    state.quality = 'custom';
    state.customSamples = cleanSamples(options.samples);
  }
  if (QUALITY[options.quality] || cleanSamples(options.samples)) {
    syncPressed(ui.qualityButtons, 'data-value', state.quality);
    updateQualityUI();
  }
  if (BACKGROUNDS[options.background]) {
    state.background = options.background;
    syncPressed(ui.backgroundButtons, 'data-value', state.background);
    applyBackground();
  }
  // Dimensions shot: { units: 'cm' | 'in', person: true | false }
  if (options.dimensions && typeof options.dimensions === 'object') {
    if (options.dimensions.units === 'in' || options.dimensions.units === 'cm') state.dimsUnits = options.dimensions.units;
    if (typeof options.dimensions.person === 'boolean') state.dimsPerson = options.dimensions.person;
    syncPressed(ui.dimsUnits, 'data-units', state.dimsUnits);
    ui.dimsPerson.checked = state.dimsPerson;
    updateDimsLayout();
  }
  if (options.delivery === 'zip' || options.delivery === 'files') {
    state.delivery = options.delivery;
    syncPressed(ui.deliveryButtons, 'data-delivery', state.delivery);
    updateDeliveryCaption();
  }
  // Cameras the designer saved earlier: [{ name, position: [x,y,z], target: [x,y,z], lens }]
  if (Array.isArray(options.cameras) && options.cameras.length) {
    state.pendingCameras = options.cameras;
  }
  // Outliner parts on/off by name: { 'LF3SR_Open': true, 'LF3SR_Closed': false }
  if (options.parts && typeof options.parts === 'object') {
    state.pendingParts = options.parts;
    if (outliner && sceneReady) {
      applyPendingParts();
      renderOutliner();
      schedulePartsChange(0);
    }
  }
  if (options.autoRender) state.autoRender = true;
  updateRenderButton();
}

// ---------------------------------------------------------------------------
// Outliner — switch the model's own parts and groups on and off
// ---------------------------------------------------------------------------

let partsTimer = 0;
let partsPending = false;
let tracerWarmTimer = 0;

function applyPendingParts() {
  const wanted = state.pendingParts;
  state.pendingParts = null;
  if (!wanted || !outliner) return;
  for (const item of outliner.rows) {
    const key = [item.name, item.altName].find((k) => k && Object.prototype.hasOwnProperty.call(wanted, k));
    if (key) setPartVisible(item, !!wanted[key]);
  }
}

function partsState() {
  const out = {};
  if (outliner) for (const item of outliner.rows) out[item.name] = item.obj.visible;
  return out;
}

// Re-measures and re-frames after parts change. Debounced, so clicking
// several switches quickly costs one update.
function schedulePartsChange(delay = 120) {
  partsPending = true;
  clearTimeout(partsTimer);
  partsTimer = setTimeout(applyPartsChange, delay);
}

function applyPartsChange() {
  partsPending = false;
  if (!sceneReady || !modelRoot) return;
  const anyOn = recentreModel();
  if (!anyOn) {
    showNotice('Every part is switched off — switch at least one on in the Outliner.');
    quickDirty = true;
    updateRenderButton();
    return;
  }
  showNotice('');
  stageModel();
  // The path tracer gets the new scene: quietly in the background now, and
  // Start rendering always waits until it's up to date
  tracerVersion++;
  tracerReady = false;
  clearTimeout(tracerWarmTimer);
  tracerWarmTimer = setTimeout(() => {
    if (!state.batch && !tracerReady) prepareTracer().catch((err) => console.warn('Renderer preparation failed (will retry on render):', err));
  }, 900);

  if (state.previewView) applyView(state.previewView);
  else afterCameraMoved();
  quickDirty = true;
  drawDimsPreview();
  updateRenderButton();
  postToHost('parts-changed', { parts: partsState() });
}

function renderOutliner() {
  const tree = ui.outlinerTree;
  tree.textContent = '';
  ui.outlinerSection.hidden = !outliner;
  if (!outliner) return;
  ui.outlinerNote.textContent = outliner.parkedCount
    ? `${outliner.parkedCount} group${outliner.parkedCount === 1 ? ' is' : 's are'} hidden in the file (e.g. another pose) and start${outliner.parkedCount === 1 ? 's' : ''} switched off — switch on to show it in its real position.` +
      (outliner.approximate
        ? ' This file has no animation for it, so its position is worked out from the matching group (same floor, centre and back) — a GLB exported with the animation gives the exact pose.'
        : '')
    : '';

  const isShown = (item) => {
    for (let p = item.parent; p; p = p.parent) if (!p.expanded) return false;
    return true;
  };

  for (const item of outliner.rows) {
    if (!isShown(item)) continue;
    const row = document.createElement('div');
    row.className = 'part';
    row.style.paddingLeft = `${6 + item.depth * 16}px`;
    row.classList.toggle('off', !isEffectivelyOn(item));

    const caret = document.createElement('button');
    caret.type = 'button';
    caret.className = 'part-caret';
    if (item.children.length) {
      caret.textContent = item.expanded ? '▾' : '▸';
      caret.setAttribute('aria-label', item.expanded ? `Collapse ${item.name}` : `Expand ${item.name}`);
      caret.addEventListener('click', () => {
        item.expanded = !item.expanded;
        renderOutliner();
      });
    } else {
      caret.disabled = true;
      caret.classList.add('leaf');
    }

    const label = document.createElement('label');
    label.className = 'part-label';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = item.obj.visible;
    box.setAttribute('aria-label', `Show ${item.name}`);
    box.addEventListener('change', () => {
      setPartVisible(item, box.checked);
      renderOutliner();
      schedulePartsChange();
    });
    const name = document.createElement('span');
    name.className = 'part-name';
    name.textContent = item.name;
    name.title = item.name;
    const meta = document.createElement('span');
    meta.className = 'part-meta';
    meta.textContent = item.isMesh ? '' : `${item.meshCount} part${item.meshCount === 1 ? '' : 's'}`;
    label.append(box, name, meta);
    if (item.parked) {
      const tag = document.createElement('span');
      tag.className = 'part-tag';
      const exact = item.shownPose?.source === 'animation';
      tag.textContent = exact ? 'pose' : 'auto';
      tag.title = exact
        ? 'Hidden in the file; switching it on moves it into the pose from the file’s animation'
        : 'Hidden in the file; switching it on places it next to its matching group (no animation in the file)';
      label.append(tag);
    }
    row.append(caret, label);
    tree.appendChild(row);
  }
  const busy = !!state.batch || !sceneReady;
  for (const el of tree.querySelectorAll('input, button:not(.leaf)')) el.disabled = busy;
  ui.outlinerReset.disabled = busy;
}

function resetParts() {
  if (!outliner) return;
  for (const item of outliner.rows) setPartVisible(item, item.defaultOn);
  renderOutliner();
  schedulePartsChange(0);
}

// ---------------------------------------------------------------------------
// Add camera — the user frames a shot by hand
// ---------------------------------------------------------------------------

function syncLensSlider() {
  const lens = clamp(Math.round(lensFromFov(camera.fov)), ...LENS_LIMITS);
  ui.camLens.value = String(lens);
  ui.camLensValue.textContent = `${lens} mm`;
}

// --- Orbit / Free move and the coordinate panel ----------------------------

// Centre of the model's bounding box — what Orbit circles around
function modelCentre() {
  return framing ? framing.box.getCenter(new Vector3()) : new Vector3();
}

function setCamMove(mode, { keepAim = false } = {}) {
  state.camMove = mode === 'free' ? 'free' : 'orbit';
  syncPressed(ui.camModeButtons, 'data-cam-mode', state.camMove);
  const orbit = state.camMove === 'orbit';
  controls.enablePan = !orbit;
  ui.camTargetGroup.classList.toggle('locked', orbit);
  for (const input of Object.values(ui.camTgt)) input.disabled = orbit;
  ui.camRecenter.hidden = orbit;
  ui.camTargetNote.textContent = orbit ? 'the centre of the model (locked in Orbit)' : 'any point — type it, or right-drag in the view';
  ui.camHintText.textContent = orbit
    ? 'Drag to circle around the centre of the model · scroll or pinch to zoom · fine-tune on the right · the frame is your image'
    : 'Drag to orbit · scroll or pinch to zoom · right-drag or two fingers to move · fine-tune on the right · the frame is your image';
  if (!keepAim) ui.camModeCaption.textContent = '';

  if (orbit && framing && !keepAim) {
    // Keep the camera where it is and turn it to face the model's centre
    moveCameraTo(camera.position.clone(), modelCentre());
  } else {
    syncCamPanel();
  }
}

// Moves the camera (and what it looks at) from code, keeping it above the floor.
function moveCameraTo(position, target) {
  camera.clearViewOffset();
  const minY = framing.radius * MIN_CAMERA_HEIGHT_FRACTION;
  if (position.y < minY) position.y = minY;
  camera.position.copy(position);
  controls.target.copy(target);
  movingCameraInCode = true;
  controls.update(); // applies the height-angle and distance limits
  movingCameraInCode = false;
  if (state.previewView) setPreviewView(null);
  afterCameraMoved();
  syncCamPanel();
}

const fmt = (v, digits) => (Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v).toFixed(digits);

// Writes the camera's current numbers into the panel (skipping the field
// the user is typing in).
function syncCamPanel() {
  if (!state.cameraMode || !framing) return;
  const target = controls.target;
  const offset = camera.position.clone().sub(target);
  const distance = Math.max(offset.length(), 1e-6);
  const around = wrapDegrees(MathUtils.radToDeg(Math.atan2(offset.x, offset.z)));
  const elev = MathUtils.radToDeg(Math.asin(clamp(offset.y / distance, -1, 1)));

  const put = (el, value) => {
    if (el && el !== document.activeElement) el.value = value;
  };
  put(ui.camAngle, Math.round(around));
  put(ui.camAngleNum, Math.round(around));
  put(ui.camElev, Math.round(elev));
  put(ui.camElevNum, Math.round(elev));
  put(ui.camDist, fmt(distance, 2));
  put(ui.camDistNum, fmt(distance, 2));
  for (const axis of ['x', 'y', 'z']) {
    put(ui.camPos[axis], fmt(camera.position[axis], 2));
    put(ui.camTgt[axis], fmt(target[axis], 2));
  }
}

let camPanelFrame = 0;
function scheduleCamPanelSync() {
  if (!state.cameraMode || camPanelFrame) return;
  camPanelFrame = requestAnimationFrame(() => {
    camPanelFrame = 0;
    syncCamPanel();
  });
}

function readNumber(el) {
  const v = parseFloat(String(el.value).replace(',', '.'));
  return Number.isFinite(v) ? v : null;
}

function buildCamPanel() {
  ui.camModeButtons.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-cam-mode]');
    if (btn && state.cameraMode) setCamMove(btn.dataset.camMode);
  });

  // Orbit sliders + their number boxes: angle around, height angle, distance
  const orbitFrom = (field, value) => {
    if (!state.cameraMode || value === null) return;
    const target = controls.target.clone();
    const offset = camera.position.clone().sub(target);
    const distance = Math.max(offset.length(), 1e-6);
    let around = MathUtils.radToDeg(Math.atan2(offset.x, offset.z));
    let elev = MathUtils.radToDeg(Math.asin(clamp(offset.y / distance, -1, 1)));
    let dist = distance;
    if (field === 'around') around = value;
    if (field === 'elev') elev = clamp(value, ...HEIGHT_LIMITS);
    if (field === 'dist') dist = clamp(value, controls.minDistance, controls.maxDistance);
    moveCameraTo(positionFromOrbit(target, around, elev, dist), target);
  };
  const pair = (slider, box, field) => {
    slider.addEventListener('input', () => orbitFrom(field, readNumber(slider)));
    box.addEventListener('input', () => orbitFrom(field, readNumber(box)));
    box.addEventListener('change', syncCamPanel);
  };
  pair(ui.camAngle, ui.camAngleNum, 'around');
  pair(ui.camElev, ui.camElevNum, 'elev');
  pair(ui.camDist, ui.camDistNum, 'dist');

  // X / Y / Z of the camera and of the point it looks at
  const setAxis = (which, axis, value) => {
    if (!state.cameraMode || value === null) return;
    const position = camera.position.clone();
    const target = controls.target.clone();
    if (which === 'pos') position[axis] = value;
    else if (state.camMove === 'free') target[axis] = value;
    else return;
    moveCameraTo(position, target);
  };
  for (const which of ['pos', 'tgt']) {
    const inputs = which === 'pos' ? ui.camPos : ui.camTgt;
    for (const axis of ['x', 'y', 'z']) {
      inputs[axis].addEventListener('input', () => setAxis(which, axis, readNumber(inputs[axis])));
      inputs[axis].addEventListener('change', syncCamPanel);
    }
  }

  // − / + buttons: 5 cm a click (hold Shift for 50 cm)
  ui.camPanel.addEventListener('click', (e) => {
    const btn = e.target.closest('.step-btn');
    if (!btn || !state.cameraMode) return;
    const input = document.getElementById(btn.dataset.stepFor);
    if (!input || input.disabled) return;
    const step = (e.shiftKey ? 0.5 : 0.05) * Number(btn.dataset.delta);
    const [which, axis] = [btn.dataset.stepFor.startsWith('cam-pos') ? 'pos' : 'tgt', btn.dataset.stepFor.slice(-1)];
    const current = which === 'pos' ? camera.position[axis] : controls.target[axis];
    setAxis(which, axis, Math.round((current + step) * 1000) / 1000);
  });

  ui.camRecenter.addEventListener('click', () => {
    if (state.cameraMode) moveCameraTo(camera.position.clone(), modelCentre());
  });
}

function enterCameraMode() {
  if (!sceneReady || state.batch || state.cameraMode || state.customCameras.length >= MAX_CAMERAS) return;
  cameraModeReturn = {
    view: state.previewView,
    position: camera.position.clone(),
    target: controls.target.clone(),
    fov: camera.fov,
  };
  state.cameraMode = true;
  holdStatus = false;
  getQuickRenderer();
  document.body.classList.add('camera-mode');
  ui.camToolbar.hidden = false;
  ui.camPanel.hidden = false;
  applyCanvasSize(); // makes room for the toolbar and lays the quick canvas over the frame
  hideOverlay();
  controls.screenSpacePanning = true;
  controls.enabled = true;
  syncLensSlider();
  setPreviewView(state.previewView);
  ui.camModeCaption.textContent = '';
  // Distance slider range fits this model
  for (const el of [ui.camDist, ui.camDistNum]) {
    el.min = String(Math.round(controls.minDistance * 100) / 100);
    el.max = String(Math.round(controls.maxDistance * 100) / 100);
  }
  // Default: circle around the centre of the model
  setCamMove('orbit');
  syncCamPanel();
  try {
    ui.camPanel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } catch {
    // older browsers
  }
  ui.addCameraBtn.disabled = true;
  ui.status.classList.remove('done', 'failed');
  setStatus('Add camera — move around the model, then save the shot', 0);
  ui.statusTime.textContent = '';
  updateRenderButton();
}

function exitCameraMode({ restore }) {
  if (!state.cameraMode) return;
  state.cameraMode = false;
  document.body.classList.remove('camera-mode');
  ui.camToolbar.hidden = true;
  ui.camPanel.hidden = true;
  controls.enablePan = false;
  applyCanvasSize(); // gives the frame its full size back

  if (restore && cameraModeReturn) {
    camera.fov = cameraModeReturn.fov;
    camera.updateProjectionMatrix();
    camera.position.copy(cameraModeReturn.position);
    controls.target.copy(cameraModeReturn.target);
    movingCameraInCode = true;
    controls.update();
    movingCameraInCode = false;
    setPreviewView(cameraModeReturn.view);
  }
  cameraModeReturn = null;

  if (sceneReady) afterCameraMoved();
  setControlsEnabled(!!sceneReady);
  showReadyStatus();
}

function saveCustomCamera({ render }) {
  if (!state.cameraMode || !framing) return;
  const cam = sanitizeCamera(
    {
      id: newCameraId(),
      label: nextCameraLabel(state.customCameras),
      position: camera.position.toArray(),
      target: controls.target.toArray(),
      lens: lensFromFov(camera.fov),
    },
    'Camera'
  );
  if (!cam) return;

  state.customCameras.push(cam);
  state.selected.add(cam.id);
  persistCustomCameras();
  renderCustomRows();
  postToHost('camera-added', { camera: publicCamera(cam), cameras: state.customCameras.map(publicCamera) });

  exitCameraMode({ restore: false });
  setPreviewView(cam.id);

  if (render) {
    startBatch([cam.id]);
  } else {
    holdStatus = true;
    ui.status.classList.add('done');
    setStatus(`${cam.label} saved ✓ — it's ticked for the next render`, 1);
  }
}

function deleteCustomCamera(id) {
  const index = state.customCameras.findIndex((c) => c.id === id);
  if (index < 0 || state.batch) return;
  state.customCameras.splice(index, 1);
  state.selected.delete(id);
  if (state.previewView === id) state.previewView = null;
  persistCustomCameras();
  renderCustomRows();
  postToHost('cameras-changed', { cameras: state.customCameras.map(publicCamera) });
  updateRenderButton();
}

function renameCustomCamera(id, label) {
  const cam = getCustomCamera(id);
  const clean = String(label || '').trim().slice(0, 40);
  if (!cam || !clean || clean === cam.label) return;
  cam.label = clean;
  persistCustomCameras();
  postToHost('cameras-changed', { cameras: state.customCameras.map(publicCamera) });
  if (state.previewView === id) setPreviewView(id);
}

function cameraStorageKey() {
  // Fixed when the model loads, so switching parts in the Outliner keeps your cameras
  if (!state.cameraKey && framing) state.cameraKey = storageKey(slugify(state.modelName), framing.size);
  return state.cameraKey;
}

function persistCustomCameras() {
  const key = cameraStorageKey();
  if (key) saveCameras(key, state.customCameras);
}

// After a model loads: cameras saved earlier for this model, plus any the designer sent
function restoreCustomCameras() {
  const key = cameraStorageKey();
  const cameras = key ? loadCameras(key) : [];
  const incoming = state.pendingCameras || [];
  state.pendingCameras = null;

  for (const raw of incoming) {
    const cam = sanitizeCamera({ ...raw, id: undefined }, nextCameraLabel(cameras));
    if (!cam) continue;
    const duplicate = cameras.find(
      (c) => c.lens === cam.lens && c.position.every((v, i) => Math.abs(v - cam.position[i]) < 1e-3) && c.target.every((v, i) => Math.abs(v - cam.target[i]) < 1e-3)
    );
    const use = duplicate || cam;
    if (!duplicate) cameras.push(cam);
    state.selected.add(use.id); // cameras the designer sends are ticked
  }
  state.customCameras = cameras.slice(0, MAX_CAMERAS);
  if (incoming.length) persistCustomCameras();
  renderCustomRows();
}

function renderCustomRows() {
  ui.customList.textContent = '';
  ui.customLabel.hidden = state.customCameras.length === 0;

  state.customCameras.forEach((cam, i) => {
    const row = document.createElement('div');
    row.className = 'angle custom';
    row.dataset.view = cam.id;
    row.innerHTML = `
      <input type="checkbox" />
      <button type="button" class="angle-name"><strong></strong><small></small></button>
      <span class="angle-tools">
        <button type="button" class="icon-btn" data-action="rename" aria-label="Rename" title="Rename">✎</button>
        <button type="button" class="icon-btn" data-action="delete" aria-label="Delete" title="Delete">✕</button>
      </span>`;
    const checkbox = row.querySelector('input');
    checkbox.id = `angle-${cam.id}`;
    checkbox.setAttribute('aria-label', `Render ${cam.label}`);
    checkbox.checked = state.selected.has(cam.id);
    row.classList.toggle('selected', checkbox.checked);
    row.classList.toggle('previewing', state.previewView === cam.id);
    row.querySelector('strong').textContent = cam.label;
    row.querySelector('small').textContent = `Your camera · ${cam.lens} mm lens · C${i + 1}`;

    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.selected.add(cam.id);
      else state.selected.delete(cam.id);
      row.classList.toggle('selected', checkbox.checked);
      if (checkbox.checked && sceneReady && !state.batch) applyView(cam.id, { fromUser: true });
      updateRenderButton();
    });
    row.querySelector('.angle-name').addEventListener('click', () => {
      if (sceneReady && !state.batch) applyView(cam.id, { fromUser: true });
    });
    row.querySelector('[data-action="delete"]').addEventListener('click', () => deleteCustomCamera(cam.id));
    row.querySelector('[data-action="rename"]').addEventListener('click', () => startRename(row, cam));

    ui.customList.appendChild(row);
  });

  const busy = !sceneReady || !!state.batch || state.cameraMode;
  for (const el of ui.customList.querySelectorAll('input, button')) el.disabled = !!state.batch || !sceneReady;
  ui.addCameraBtn.disabled = busy || state.customCameras.length >= MAX_CAMERAS;
  updateRenderButton();
}

// Inline rename: the name turns into a text field; Enter or leaving it saves
function startRename(row, cam) {
  const nameBtn = row.querySelector('.angle-name');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'rename-input';
  input.value = cam.label;
  input.maxLength = 40;
  input.setAttribute('aria-label', 'Camera name');
  nameBtn.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    if (save) renameCustomCamera(cam.id, input.value);
    renderCustomRows();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
    e.stopPropagation();
  });
  input.addEventListener('blur', () => finish(true));
}

syncPressed(ui.qualityButtons, 'data-value', state.quality);
syncPressed(ui.backgroundButtons, 'data-value', state.background);

// Loads a 3D model from a File, Blob, ArrayBuffer or URL.
// Supported: .glb, .gltf (self-contained), .usdc, .usdz, .usda, .usd
//
// The format is detected from the file's own bytes, so a wrong or missing
// extension (for example a blob: URL) still loads correctly.

import { LoadingManager } from 'three/webgpu';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { USDLoader } from 'three/examples/jsm/loaders/USDLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

export const ACCEPTED_EXTENSIONS = ['.glb', '.gltf', '.usdc', '.usdz', '.usda', '.usd'];
export const MAX_FILE_BYTES = 1024 * 1024 * 1024; // 1 GB — beyond that the browser tab will struggle

export class ModelLoadError extends Error {
  constructor(title, detail) {
    super(detail);
    this.title = title;
  }
}

// ---------------------------------------------------------------------------
// Format detection
// ---------------------------------------------------------------------------

function startsWith(bytes, text) {
  if (bytes.length < text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

export function detectFormat(buffer, nameHint = '') {
  const bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 64));
  if (startsWith(bytes, 'glTF')) return 'glb';
  if (startsWith(bytes, 'PXR-USDC')) return 'usdc';
  if (startsWith(bytes, 'PK')) return 'usdz';
  if (startsWith(bytes, '#usda')) return 'usda';

  // Text formats: skip a UTF-8 BOM and leading whitespace
  let i = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  while (i < bytes.length && /\s/.test(String.fromCharCode(bytes[i]))) i++;
  if (bytes[i] === 0x7b /* { */) return 'gltf';

  const ext = (nameHint.split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
  if (ext && ['glb', 'gltf', 'usdc', 'usdz', 'usda', 'usd'].includes(ext)) return ext === 'usd' ? 'usda' : ext;
  return null;
}

// ---------------------------------------------------------------------------
// Reading the bytes
// ---------------------------------------------------------------------------

// Downloads a URL with progress. onProgress(loadedBytes, totalBytes | 0)
export async function fetchModel(url, onProgress) {
  let response;
  try {
    response = await fetch(url, { mode: 'cors', credentials: 'omit' });
  } catch {
    throw new ModelLoadError(
      'Couldn’t download the model',
      'The file couldn’t be reached. If it is on another website, that server must allow cross-origin (CORS) requests.'
    );
  }
  if (!response.ok) {
    throw new ModelLoadError('Couldn’t download the model', `The server answered ${response.status} ${response.statusText}.`);
  }

  const total = Number(response.headers.get('content-length')) || 0;
  if (!response.body || !onProgress) return response.arrayBuffer();

  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress(loaded, total);
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

// Decoders are created once and shared (they keep worker pools alive).
let dracoLoader = null;
let ktx2Loader = null;

function getGLTFLoader(renderer, manager) {
  const base = import.meta.env.BASE_URL || '/';
  if (!dracoLoader) {
    dracoLoader = new DRACOLoader();
    dracoLoader.setDecoderPath(`${base}decoders/draco/`);
  }
  if (ktx2Loader === null) {
    ktx2Loader = new KTX2Loader();
    ktx2Loader.setTranscoderPath(`${base}decoders/basis/`);
    try {
      ktx2Loader.detectSupport(renderer);
    } catch (err) {
      console.warn('KTX2 textures are not supported on this device:', err);
      ktx2Loader = false;
    }
  }
  const loader = new GLTFLoader(manager);
  loader.setDRACOLoader(dracoLoader);
  if (ktx2Loader) loader.setKTX2Loader(ktx2Loader);
  loader.setMeshoptDecoder(MeshoptDecoder);
  return loader;
}

function baseName(url) {
  let clean = String(url).split(/[?#]/)[0];
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // keep as is
  }
  return clean.split(/[\\/]/).pop().toLowerCase();
}

// A LoadingManager that serves texture / .bin files the user dropped next to
// the model (matched by file name), and records the ones that are missing.
function createManager(resources) {
  const manager = new LoadingManager();
  const blobUrls = new Map();
  const missing = new Set();

  manager.setURLModifier((url) => {
    if (/^(data|blob):/.test(url)) return url;
    const key = baseName(url);
    const blob = resources?.get(key);
    if (!blob) return url;
    if (!blobUrls.has(key)) blobUrls.set(key, URL.createObjectURL(blob));
    return blobUrls.get(key);
  });
  manager.onError = (url) => {
    if (!/^(data|blob):/.test(url) || [...blobUrls.values()].includes(url)) missing.add(baseName(url) || url);
  };

  return {
    manager,
    missing,
    dispose() {
      for (const u of blobUrls.values()) URL.revokeObjectURL(u);
      blobUrls.clear();
    },
  };
}

const TEXTURE_SLOTS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap', 'bumpMap',
  'displacementMap', 'clearcoatMap', 'clearcoatNormalMap', 'clearcoatRoughnessMap', 'sheenColorMap',
  'sheenRoughnessMap', 'specularIntensityMap', 'specularColorMap', 'transmissionMap', 'thicknessMap',
  'iridescenceMap', 'iridescenceThicknessMap', 'anisotropyMap', 'lightMap',
];

function hasImage(tex) {
  const img = tex.image;
  if (!img) return false;
  if (Array.isArray(img)) return img.length > 0;
  if (img.data) return true; // DataTexture
  return (img.width || img.naturalWidth || 0) > 0;
}

// Textures that failed to load have no image, which the path tracer can't
// handle. They are removed so the model still renders (without that map).
// Returns the number of maps removed.
export function removeBrokenTextures(root) {
  let removed = 0;
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!mat) continue;
      for (const slot of TEXTURE_SLOTS) {
        const tex = mat[slot];
        if (tex && tex.isTexture && !tex.isRenderTargetTexture && !hasImage(tex)) {
          mat[slot] = null;
          removed++;
        }
      }
      mat.needsUpdate = true;
    }
  });
  return removed;
}

// Picks the model out of a set of dropped files and turns the rest into
// resources (textures, .bin) keyed by lower-case file name.
const MODEL_PRIORITY = ['.usdz', '.glb', '.usdc', '.usda', '.usd', '.gltf'];
export function splitDroppedFiles(files) {
  const ext = (f) => (f.name.match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
  const models = files.filter((f) => MODEL_PRIORITY.includes(ext(f)));
  models.sort((a, b) => MODEL_PRIORITY.indexOf(ext(a)) - MODEL_PRIORITY.indexOf(ext(b)) || a.name.localeCompare(b.name));
  const model = models[0] || null;
  const resources = new Map();
  for (const f of files) if (f !== model) resources.set(f.name.toLowerCase(), f);
  return { model, resources, otherModels: models.slice(1) };
}

// Parses model bytes into a three.js Object3D.
// resources: optional Map(lower-case file name -> Blob) for textures and .bin
// files that sit next to the model.
// Returns { root, format, animations, missing: [file names that couldn't be found] }
export async function parseModel(buffer, { name = '', renderer, baseUrl = '', resources = null } = {}) {
  if (!buffer || buffer.byteLength === 0) {
    throw new ModelLoadError('This file is empty', 'Pick a .glb or .usdc file that contains a 3D model.');
  }
  if (buffer.byteLength > MAX_FILE_BYTES) {
    throw new ModelLoadError('This file is too large', 'Models over 1 GB can’t be rendered in a browser tab. Reduce the polygon count or texture sizes first.');
  }

  const format = detectFormat(buffer, name);
  if (!format) {
    throw new ModelLoadError(
      'Unsupported file',
      `“${name || 'This file'}” isn’t a model this renderer understands. Use ${ACCEPTED_EXTENSIONS.join(', ')}.`
    );
  }

  const io = createManager(resources);
  try {
    if (format === 'glb' || format === 'gltf') {
      const loader = getGLTFLoader(renderer, io.manager);
      const data = format === 'gltf' ? new TextDecoder().decode(buffer) : buffer;
      const gltf = await loader.parseAsync(data, baseUrl);
      const root = gltf.scene || gltf.scenes?.[0];
      if (!root) throw new Error('The glTF file has no scene.');
      // three.js tidies node names ("Seat.001" becomes "Seat001"); keep the
      // exact names from the file for the Outliner
      const nodeDefs = gltf.parser?.json?.nodes || [];
      gltf.parser?.associations?.forEach((assoc, obj) => {
        const def = assoc && assoc.nodes !== undefined ? nodeDefs[assoc.nodes] : null;
        if (def?.name && obj?.isObject3D) obj.userData.outlinerName = def.name;
      });
      removeBrokenTextures(root);
      return { root, format, animations: gltf.animations || [], missing: [...io.missing] };
    }

    // USD family. A standalone .usdc/.usda looks for its textures next to
    // itself; with no base URL they're requested by file name, which the
    // manager maps to dropped files.
    const loader = new USDLoader(io.manager);
    const root = await new Promise((resolve, reject) => {
      try {
        loader.parse(format === 'usda' ? new TextDecoder().decode(buffer) : buffer, baseUrl, resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
    removeBrokenTextures(root);
    return { root, format, animations: root.animations || [], missing: [...io.missing] };
  } catch (err) {
    console.error(err);
    if (format === 'gltf' && /external|uri|fetch|404|Failed to load/i.test(String(err?.message))) {
      throw new ModelLoadError(
        'This .gltf needs its other files',
        'It points to separate .bin or texture files, which can’t be read from a single upload. Export it as .glb (one file) instead.'
      );
    }
    throw new ModelLoadError(
      `Couldn’t read this ${format.toUpperCase()} file`,
      'The file may be damaged or use a feature the loader doesn’t support. Try exporting it again as .glb.'
    );
  } finally {
    // Images are decoded by now; the blob URLs aren't needed any more
    setTimeout(() => io.dispose(), 5000);
  }
}

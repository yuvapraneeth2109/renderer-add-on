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

let gltfLoader = null;

function getGLTFLoader(renderer) {
  if (gltfLoader) return gltfLoader;
  const manager = new LoadingManager();
  gltfLoader = new GLTFLoader(manager);

  const base = import.meta.env.BASE_URL || '/';
  const draco = new DRACOLoader(manager);
  draco.setDecoderPath(`${base}decoders/draco/`);
  gltfLoader.setDRACOLoader(draco);

  const ktx2 = new KTX2Loader(manager);
  ktx2.setTranscoderPath(`${base}decoders/basis/`);
  try {
    ktx2.detectSupport(renderer);
    gltfLoader.setKTX2Loader(ktx2);
  } catch (err) {
    console.warn('KTX2 textures are not supported on this device:', err);
  }

  gltfLoader.setMeshoptDecoder(MeshoptDecoder);
  return gltfLoader;
}

// Parses model bytes into a three.js Object3D.
// Returns { root, format, animations }
export async function parseModel(buffer, { name = '', renderer, baseUrl = '' } = {}) {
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

  try {
    if (format === 'glb' || format === 'gltf') {
      const loader = getGLTFLoader(renderer);
      const data = format === 'gltf' ? new TextDecoder().decode(buffer) : buffer;
      const gltf = await loader.parseAsync(data, baseUrl);
      const root = gltf.scene || gltf.scenes?.[0];
      if (!root) throw new Error('The glTF file has no scene.');
      return { root, format, animations: gltf.animations || [] };
    }

    // USD family
    const loader = new USDLoader();
    const root = await new Promise((resolve, reject) => {
      try {
        loader.parse(format === 'usda' ? new TextDecoder().decode(buffer) : buffer, baseUrl, resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
    return { root, format, animations: root.animations || [] };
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
  }
}

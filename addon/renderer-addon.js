/**
 * Studio Render add-on — drop-in client for the 3D designer.
 *
 * No dependencies. Copy this file into the designer and call
 * openStudioRender() from a button's click handler:
 *
 *   import { openStudioRender } from './renderer-addon.js';
 *
 *   renderButton.addEventListener('click', () => {
 *     openStudioRender(currentModelFile, {            // File | Blob | ArrayBuffer | URL string
 *       rendererUrl: 'https://your-renderer.vercel.app/',
 *       name: 'Sofa.usdc',
 *     });
 *   });
 *
 * It opens the renderer in a new tab (or, if the popup is blocked or
 * mode: 'modal' is set, in a full-screen overlay on the designer page) and
 * hands the model over with postMessage — so local files and blob: URLs work.
 *
 * Call it directly inside the click handler: browsers only allow a new tab
 * that is opened in direct response to a click. If you need async work to
 * produce the model (for example exporting the live scene), pass a function
 * that returns a Promise — it is called after the tab is open:
 *
 *   openStudioRender(() => exportSceneAsGLB(scene), { rendererUrl, name: 'design.glb' });
 */

const PROTOCOL = 'renderer-addon';
const READY_TIMEOUT_MS = 45_000;

export const ANGLES = ['front', 'back', 'threeQuarter', 'side', 'handCloseup', 'leftCloseup', 'rightCloseup', 'dimensions'];

/**
 * @typedef {Object} StudioRenderOptions
 * @property {string} [rendererUrl]  Where the renderer is deployed. Defaults to window.STUDIO_RENDER_URL.
 * @property {string} [name]         File name shown in the renderer and used for the PNG names.
 * @property {'popup'|'modal'} [mode='popup']  New tab, or a full-screen overlay on this page.
 * @property {string[]} [angles]     Pre-ticked angles (see ANGLES).
 * @property {'square'|'square1k'|'fhd'|'portrait'|'uhd'} [size]
 * @property {'draft'|'high'|'ultra'|'custom'} [quality]
 * @property {number} [samples]     Custom samples per pixel (1–16384); sets quality to 'custom'.
 * @property {'studio'|'white'|'warm'|'transparent'} [background]  'transparent' = PNG with alpha
 * @property {{units?: 'cm'|'in', person?: boolean}} [dimensions]  Options for the Dimensions shot
 * @property {Object<string, boolean>} [parts]  Outliner parts on/off by their name in the file,
 *           e.g. { LF3SR_Open: true, LF3SR_Closed: false } for an open recliner
 * @property {'files'|'zip'} [delivery]
 * @property {boolean} [autoRender]  Start rendering the pre-ticked angles straight away.
 * @property {Array<{name?: string, position: number[], target: number[], lens?: number}>} [cameras]
 *           Your own cameras (e.g. saved from an earlier 'camera-added' event). They appear
 *           ticked under "Your cameras". Coordinates: metres, origin = centre of the model's
 *           footprint on the floor, +Y up, +Z out of the front.
 * @property {Array<File|{name: string, data: Blob|ArrayBuffer}>} [resources]
 *           Texture / .bin files that sit next to a .usdc or .gltf (matched by file name).
 *           Not needed for .glb or .usdz — those carry their textures inside.
 * @property {(event: {type: string} & Record<string, any>) => void} [onEvent]
 *           Receives 'model-loaded', 'camera-added', 'cameras-changed', 'parts-changed', 'render-progress',
 *           'renders-complete', 'error', 'closed'.
 */

/**
 * Opens the renderer and sends it a model.
 * @param {File|Blob|ArrayBuffer|ArrayBufferView|string|(() => Promise<File|Blob|ArrayBuffer|ArrayBufferView|string>)} model
 * @param {StudioRenderOptions} [options]
 * @returns {{ close: () => void, done: Promise<{files: string[], cancelled: boolean}> }}
 */
export function openStudioRender(model, options = {}) {
  const rendererUrl = options.rendererUrl || (typeof window !== 'undefined' && window.STUDIO_RENDER_URL);
  if (!rendererUrl) throw new Error('openStudioRender: set options.rendererUrl (or window.STUDIO_RENDER_URL) to where the renderer is deployed.');

  const url = new URL(rendererUrl, window.location.href);
  url.searchParams.set('embed', '1');
  const rendererOrigin = url.origin;
  const emit = (event) => {
    try {
      options.onEvent?.(event);
    } catch (err) {
      console.error(err);
    }
  };

  // 1. Open the renderer synchronously (popup blockers allow only that)
  let target = null;
  let modal = null;
  if (options.mode !== 'modal') {
    target = window.open(url.href, '_blank');
  }
  if (!target) {
    modal = createModal(url.href, () => cleanup('closed'));
    target = modal.frame.contentWindow;
  }

  let finished = false;
  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  done.catch(() => {}); // callers that ignore `done` shouldn't see an unhandled rejection

  const modelPromise = Promise.all([resolveModel(model, options.name), resolveResources(options.resources)]).then(
    ([m, resources]) => ({ ...m, resources })
  );
  let sent = false;
  let readyTimer = null;
  let closedPoll = null;

  function onMessage(event) {
    if (event.origin !== rendererOrigin || !event.data || event.data.source !== PROTOCOL) return;
    const fromTarget = modal ? event.source === modal.frame.contentWindow : event.source === target;
    if (!fromTarget) return;
    const data = event.data;

    if (data.type === 'ready' && !sent) {
      sent = true;
      clearTimeout(readyTimer);
      modelPromise.then(
        ({ buffer, name, resources }) => {
          const payload = {
            source: PROTOCOL,
            type: 'load-model',
            buffer,
            name,
            resources,
            options: pickOptions(options),
          };
          event.source.postMessage(payload, rendererOrigin, [buffer, ...resources.map((r) => r.buffer)]);
        },
        (err) => {
          console.error(err);
          emit({ type: 'error', message: String(err?.message || err) });
          rejectDone(err);
          cleanup('error');
        }
      );
      return;
    }

    if (data.type === 'close') {
      cleanup('closed');
      return;
    }
    if (data.type === 'ready') return; // repeated announcements after the model was sent

    emit(data);
    if (data.type === 'renders-complete') resolveDone({ files: data.files || [], cancelled: !!data.cancelled });
    if (data.type === 'error') {
      // The renderer stays open so the user can see the message and pick another file
    }
  }

  function cleanup(reason) {
    if (finished) return;
    finished = true;
    window.removeEventListener('message', onMessage);
    clearTimeout(readyTimer);
    clearInterval(closedPoll);
    if (modal) modal.remove();
    else if (reason !== 'closed' && target && !target.closed) target.close();
    emit({ type: 'closed', reason });
    resolveDone({ files: [], cancelled: true, reason });
  }

  window.addEventListener('message', onMessage);

  readyTimer = setTimeout(() => {
    if (sent) return;
    const err = new Error('The renderer did not answer. Check rendererUrl, and that the renderer is deployed and reachable.');
    emit({ type: 'error', message: err.message });
    rejectDone(err);
  }, READY_TIMEOUT_MS);

  if (!modal) {
    closedPoll = setInterval(() => {
      if (target.closed) cleanup('closed');
    }, 1000);
  }

  return { close: () => cleanup('closed-by-designer'), done };
}

/**
 * Adds a ready-made "Studio Render" button to a container.
 * @param {HTMLElement} container
 * @param {() => any} getModel   Returns what openStudioRender accepts (called on click)
 * @param {StudioRenderOptions & { label?: string, getName?: () => string }} [options]
 */
export function addStudioRenderButton(container, getModel, options = {}) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'studio-render-btn';
  btn.textContent = options.label || '✦ Studio Render';
  Object.assign(btn.style, {
    border: 'none',
    borderRadius: '30px',
    padding: '12px 20px',
    font: '600 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    background: '#000',
    color: '#fff',
    cursor: 'pointer',
  });
  btn.addEventListener('click', () => {
    const model = getModel();
    if (!model) {
      alert('Add a 3D model first.');
      return;
    }
    openStudioRender(model, { ...options, name: options.getName?.() || options.name });
  });
  container.appendChild(btn);
  return btn;
}

// ---------------------------------------------------------------------------

function pickOptions(o) {
  const out = {};
  for (const key of ['angles', 'cameras', 'parts', 'size', 'quality', 'samples', 'background', 'dimensions', 'delivery', 'autoRender']) {
    if (o[key] !== undefined) out[key] = o[key];
  }
  return out;
}

async function resolveModel(model, nameHint) {
  let value = typeof model === 'function' ? await model() : await model;
  let name = nameHint || (value && value.name) || '';

  if (typeof value === 'string') {
    const res = await fetch(value);
    if (!res.ok) throw new Error(`Could not read the model (${res.status}).`);
    if (!name) name = decodeURIComponent(new URL(value, window.location.href).pathname.split('/').pop() || 'model');
    value = await res.arrayBuffer();
  } else if (value instanceof Blob) {
    value = await value.arrayBuffer();
  } else if (ArrayBuffer.isView(value)) {
    value = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }

  if (!(value instanceof ArrayBuffer)) {
    throw new Error('openStudioRender: the model must be a File, Blob, ArrayBuffer, typed array or URL.');
  }
  return { buffer: value, name: name || 'model.glb' };
}

async function resolveResources(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const out = [];
  for (const item of list) {
    const name = item?.name;
    const data = item instanceof Blob ? item : item?.data;
    if (!name || !data) continue;
    const buffer = data instanceof Blob ? await data.arrayBuffer() : data instanceof ArrayBuffer ? data : null;
    if (buffer) out.push({ name: String(name), buffer });
  }
  return out;
}

function createModal(src, onClose) {
  const wrap = document.createElement('div');
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-label', 'Studio Render');
  Object.assign(wrap.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '2147483000',
    background: 'rgba(0,0,0,0.55)',
    display: 'flex',
    padding: '56px min(3vw, 28px) min(3vw, 28px)',
  });
  // Clicking the dimmed area around the renderer closes it
  wrap.addEventListener('click', (e) => {
    if (e.target === wrap) onClose();
  });

  const frame = document.createElement('iframe');
  frame.src = src;
  frame.title = 'Studio Render';
  frame.allow = 'screen-wake-lock; clipboard-write; fullscreen';
  Object.assign(frame.style, {
    flex: '1',
    border: 'none',
    borderRadius: '16px',
    background: '#f5f5f7',
    boxShadow: '0 20px 60px rgba(0,0,0,0.35)',
  });

  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '✕';
  close.setAttribute('aria-label', 'Close Studio Render');
  Object.assign(close.style, {
    position: 'absolute',
    top: '10px',
    right: '12px',
    width: '36px',
    height: '36px',
    borderRadius: '50%',
    border: 'none',
    background: '#fff',
    color: '#1d1d1f',
    fontSize: '16px',
    cursor: 'pointer',
    boxShadow: '0 2px 10px rgba(0,0,0,0.25)',
  });
  close.addEventListener('click', onClose);

  const onKey = (e) => {
    if (e.key === 'Escape') onClose();
  };
  document.addEventListener('keydown', onKey);

  wrap.append(frame, close);
  document.body.appendChild(wrap);

  return {
    frame,
    remove() {
      document.removeEventListener('keydown', onKey);
      wrap.remove();
    },
  };
}

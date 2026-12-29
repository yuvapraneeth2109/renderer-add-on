// Messaging between the 3D designer and this renderer.
//
// The designer opens this page (new tab or iframe) with ?embed=1, waits for
// "ready", then sends the model bytes:
//
//   renderer → designer   { source: 'renderer-addon', type: 'ready', version }
//   designer → renderer   { source: 'renderer-addon', type: 'load-model',
//                           buffer: ArrayBuffer, name: 'sofa.usdc',
//                           resources?: [{ name: 'Fabric_BaseColor.jpg', buffer: ArrayBuffer }, ...],
//                           options?: { angles: ['front', ...], size, quality,
//                                       background, delivery, autoRender } }
//   renderer → designer   { source: 'renderer-addon', type: 'model-loaded', name }
//                         { source: 'renderer-addon', type: 'error', message }
//                         { source: 'renderer-addon', type: 'camera-added', camera, cameras }
//                         { source: 'renderer-addon', type: 'cameras-changed', cameras }
//                         { source: 'renderer-addon', type: 'parts-changed', parts: { name: on } }
//                         { source: 'renderer-addon', type: 'render-progress', done, total, angle }
//                         { source: 'renderer-addon', type: 'renders-complete', files: [filename, ...] }
//
// Which sites may send models is set with VITE_ALLOWED_ORIGINS (comma
// separated, e.g. "https://designer.example.com,http://localhost:5173").
// Left empty, any site may send a model — the renderer only ever displays it.

export const PROTOCOL = 'renderer-addon';
export const PROTOCOL_VERSION = 1;

const allowed = String(import.meta.env.VITE_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().replace(/\/$/, ''))
  .filter(Boolean);

function originAllowed(origin) {
  if (origin === window.location.origin) return true;
  return allowed.length === 0 || allowed.includes(origin);
}

// The window that opened us: a popup's opener, or an iframe's parent.
function hostWindow() {
  if (window.opener && !window.opener.closed) return window.opener;
  if (window.parent && window.parent !== window) return window.parent;
  return null;
}

let hostOrigin = '*';

export function isEmbedded() {
  return new URLSearchParams(window.location.search).has('embed') && !!hostWindow();
}

export function postToHost(type, payload = {}) {
  const host = hostWindow();
  if (!host) return;
  try {
    host.postMessage({ source: PROTOCOL, type, ...payload }, hostOrigin);
  } catch (err) {
    console.warn('Could not message the designer:', err);
  }
}

// onModel({ buffer, name, options }) is called for every model the designer sends.
export function listenForModels(onModel) {
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.source !== PROTOCOL || data.type !== 'load-model') return;
    if (!originAllowed(event.origin)) {
      console.warn(`Ignored a model from ${event.origin} — not in VITE_ALLOWED_ORIGINS.`);
      return;
    }
    hostOrigin = event.origin && event.origin !== 'null' ? event.origin : '*';
    if (!(data.buffer instanceof ArrayBuffer)) {
      postToHost('error', { message: 'load-model needs the model as an ArrayBuffer in "buffer".' });
      return;
    }
    // Optional extra files (textures / .bin next to a .usdc or .gltf): [{ name, buffer }]
    let resources = null;
    if (Array.isArray(data.resources) && data.resources.length) {
      resources = new Map();
      for (const r of data.resources) {
        if (r && r.name && r.buffer instanceof ArrayBuffer) {
          resources.set(String(r.name).split(/[\\/]/).pop().toLowerCase(), new Blob([r.buffer]));
        }
      }
    }
    onModel({ buffer: data.buffer, name: String(data.name || 'model').slice(0, 120), options: data.options || {}, resources });
  });

  // Tell the designer we're listening. Sent a few times in case its
  // listener was attached a moment after the page loaded.
  let tries = 0;
  const announce = () => {
    postToHost('ready', { version: PROTOCOL_VERSION });
    if (++tries < 5) setTimeout(announce, 400);
  };
  announce();
}

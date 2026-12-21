// Saving finished renders: one PNG at a time, or all of them in one ZIP.

import { zipSync } from 'fflate';

export function slugify(text, fallback = 'model') {
  const slug = String(text || '')
    .replace(/\.[a-z0-9]+$/i, '') // drop a file extension
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || fallback;
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Safari needs the URL to stay alive for a moment after the click
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// files: [{ filename, blob }]
export async function downloadZip(files, zipName) {
  const entries = {};
  for (const { filename, blob } of files) {
    // PNGs are already compressed, so they are stored as they are (level 0) — fast, same size
    entries[filename] = [new Uint8Array(await blob.arrayBuffer()), { level: 0 }];
  }
  const zipped = zipSync(entries);
  downloadBlob(new Blob([zipped], { type: 'application/zip' }), zipName);
}

export function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The canvas could not be exported.'))), 'image/png');
  });
}

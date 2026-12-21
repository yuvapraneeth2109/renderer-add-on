/**
 * Optional helper for designers built on three.js.
 *
 * Sends what the user sees right now — including colour/material edits made
 * in the designer — instead of the original file. It exports the live
 * Object3D as a binary glTF (.glb) with the designer's own copy of three.js.
 *
 *   import { openStudioRender } from './renderer-addon.js';
 *   import { exportObjectAsGLB } from './renderer-addon-three.js';
 *
 *   button.addEventListener('click', () => {
 *     openStudioRender(() => exportObjectAsGLB(productGroup), {
 *       rendererUrl: 'https://your-renderer.vercel.app/',
 *       name: 'my-design.glb',
 *     });
 *   });
 *
 * Pass only the product (not lights, helpers, grids or the floor): the
 * renderer brings its own studio, lighting and floor.
 */

import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';

/**
 * @param {import('three').Object3D} object
 * @param {{ maxTextureSize?: number }} [options]
 * @returns {Promise<ArrayBuffer>}
 */
export function exportObjectAsGLB(object, { maxTextureSize = 4096 } = {}) {
  const exporter = new GLTFExporter();
  return new Promise((resolve, reject) => {
    exporter.parse(
      object,
      (result) => {
        if (result instanceof ArrayBuffer) resolve(result);
        else reject(new Error('GLTFExporter did not return binary data.'));
      },
      reject,
      {
        binary: true,
        onlyVisible: true,
        embedImages: true,
        maxTextureSize,
        animations: [],
      }
    );
  });
}

import { resolve } from 'path';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    // The path tracer uses modern JS (top-level await, WebGPU APIs).
    target: 'es2022',
    // three.js + the path tracer are one large chunk by nature
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        demo: resolve(__dirname, 'demo.html'),
      },
    },
  },
  worker: {
    // The BVH builder worker is an ES module.
    format: 'es',
  },
  optimizeDeps: {
    // Keep the worker's `new URL(..., import.meta.url)` intact in dev mode.
    exclude: ['three-mesh-bvh', 'three-gpu-pathtracer', 'oidn-webgpu'],
  },
  server: {
    port: 5180,
  },
});

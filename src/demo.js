// A tiny stand-in for the 3D designer: shows an uploaded model in a normal
// WebGL viewer and opens the Studio Render add-on with it — exactly the
// code the real designer needs (see addon/renderer-addon.js).

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { USDLoader } from 'three/examples/jsm/loaders/USDLoader.js';
import { openStudioRender } from '../addon/renderer-addon.js';

// The renderer lives next to this page; in your designer use its deployed URL.
const RENDERER_URL = new URL('./index.html', window.location.href).href;

const viewer = document.getElementById('viewer');
const empty = document.getElementById('empty');
const log = document.getElementById('log');
const fileInput = document.getElementById('file');
const renderTab = document.getElementById('render-tab');
const renderModal = document.getElementById('render-modal');

let currentFile = null;

// --- Viewer --------------------------------------------------------------

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
viewer.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xeeeef2);
scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;

const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
camera.position.set(2, 1.2, 3);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

let model = null;

function resize() {
  const { width, height } = viewer.getBoundingClientRect();
  renderer.setSize(width, height);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(viewer);
renderer.setAnimationLoop(() => {
  controls.update();
  renderer.render(scene, camera);
});

async function showModel(file) {
  const buffer = await file.arrayBuffer();
  const isUsd = /\.(usdc|usdz|usda|usd)$/i.test(file.name);
  const root = isUsd
    ? new USDLoader().parse(buffer)
    : (await new GLTFLoader().parseAsync(buffer, '')).scene;

  if (model) scene.remove(model);
  model = root;
  scene.add(model);

  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3()).length();
  const center = box.getCenter(new THREE.Vector3());
  controls.target.copy(center);
  camera.position.copy(center).add(new THREE.Vector3(0.6, 0.35, 1).multiplyScalar(size));
  camera.near = size / 200;
  camera.far = size * 50;
  camera.updateProjectionMatrix();
}

fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  try {
    await showModel(file);
    currentFile = file;
    empty.hidden = true;
    renderTab.disabled = false;
    renderModal.disabled = false;
    write(`Loaded ${file.name}`);
  } catch (err) {
    console.error(err);
    write(`Could not show ${file.name}: ${err.message}`);
  }
});

// --- The add-on ----------------------------------------------------------

function open(mode) {
  if (!currentFile) return;
  const { done } = openStudioRender(currentFile, {
    rendererUrl: RENDERER_URL,
    name: currentFile.name,
    mode,
    onEvent: (e) => write(`renderer → ${e.type}${e.type === 'render-progress' ? ` ${e.done}/${e.total}` : ''}${e.message ? `: ${e.message}` : ''}`),
  });
  done.then((result) => {
    if (result.files.length) write(`Finished: ${result.files.join(', ')}`);
  });
}

renderTab.addEventListener('click', () => open('popup'));
renderModal.addEventListener('click', () => open('modal'));

function write(text) {
  const line = document.createElement('div');
  line.textContent = text;
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
}

# Studio Render — renderer add-on for the 3D designer

Photoreal, **path-traced** product renders of any **GLB / glTF / USDC / USDZ / USDA** model, from **7 fixed camera angles**. The user ticks the angles they want, presses **Render**, and gets one PNG per angle (or one ZIP).

Built with Vite, three.js `0.187`, [`three-gpu-pathtracer`](https://github.com/gkjohnson/three-gpu-pathtracer) (WebGPU) and the OIDN AI denoiser — the same renderer stack as the amazon-3d-store Studio Render page, packaged as a standalone add-on any designer can open.

---

## What it does

| # | Angle | Shot |
|---|-------|------|
| 1 | Front | Straight on, at eye level |
| 2 | Back | From behind |
| 3 | 3/4 view | Front-left angle — the hero shot |
| 4 | Side profile | From the right, shows the depth |
| 5 | Hand closeup | Armrest detail from above (the arm's top surface is found automatically by ray casting) |
| 6 | Left closeup | Detail of the left side |
| 7 | Right closeup | Detail of the right side |
| 8 | Dimensions | Size guide like a product listing: height, depth and width arrows with the real measurements from the model file, plus a 5′9″ (179.8 cm) person for scale |

- Full shots are framed **tightly** with the real perspective projection of the model's box, so every model — tall, wide, tiny or huge — fills the frame the same way.
- The model is auto-centred, stood on the floor and placed on a **seamless studio cyclorama** that turns with the camera, so every angle (including the back) has a clean background.
- Units and up-axis are handled: USD files in centimetres or Z-up load correctly.
- A `.usdc` / `.gltf` whose textures are separate files: drop the model **together with its textures (or its whole folder)** — they're matched by file name. Missing textures are reported and left out instead of breaking the render. `.glb` and `.usdz` carry their textures inside, so they always just work.
- Output sizes: 2048² (default), 1024², 1920×1080, 1600×2000, 4K, or any custom size via `?size=1200x900`.
- Quality: Draft (64 spp), High (384 spp), Ultra (1024 spp), or **Custom** — type any number of samples per pixel (1–16384, quick picks 128 / 256 / 512 / 2048) + AI denoise. The caption tells you what that count looks like and how long it takes compared with High; your custom number is remembered. More samples = less grain but proportionally longer renders.
- Backgrounds: Studio grey, White, Warm, or **Transparent** — a PNG with a see-through background (alpha). The studio is still there for the lighting and reflections, but invisible to the camera, so the product looks exactly as lit as on the other backgrounds; there's no floor shadow. The 3D view shows a checkerboard, and file names end in `-transparent`.

### Dimensions shot

Tick **Dimensions** (angle 8) to get a size-guide image like a furniture listing:
- Front-left camera with the model on the right and a 5′9″ (179.8 cm) person — the man in a suit, hands in pockets, from your Photoshop design (`public/person.png`) — on the left for scale. To change the built-in figure, replace `public/person.png` with any tightly cropped transparent PNG of a person (feet at the bottom edge, top of head at the top edge).
- The camera is kept **level** and the frame is shifted instead (like a photographer's shift lens), so the person, the height arrows and the model's verticals stay perfectly upright.
- Arrows for **height** (at the back corner), **depth** (along the left side) and **width** (along the front), drawn in perspective along the model's edges: thin crisp lines, slim notched arrowheads, bold labels in a gap in the line, and clear space from the model.
- **Your own person image:** under *Dimensions shot → Person image → Upload…* pick a PNG / SVG / WebP / JPG of a figure. A plain light background is removed automatically, it's cropped to the figure and scaled to exactly 179.8 cm. It's remembered in your browser; *Use the built-in silhouette* switches back.
- The numbers come from the model file's real size (its visible bounding box, rounded to the nearest cm or inch). The model must be at real scale — for GLB, 1 unit = 1 metre; USD units are converted automatically.
- Options (appear when Dimensions is ticked or shown): **Centimetres / Inches**, and **Person for scale** on/off.
- The 3D view shows the arrows and person exactly as they'll appear; they're drawn onto the finished render at full resolution (also on transparent PNGs).
- Delivery: separate PNGs (downloaded as each finishes) or one ZIP. Every finished render also has its own **Save** button and a **Download all (ZIP)** button, so nothing is lost if the browser blocks a download.
- Cancel at any time; the screen is kept awake while rendering; leaving the page mid-render asks for confirmation.

File names look like `sofa-03-3-4-view-2048x2048.png` (model, angle number, angle, size). Your own cameras are named `sofa-c1-camera-1-2048x2048.png`.

### How the page works

- After a model loads you only see the **3D model** — a live, instant 3D view you can drag around. Tapping an angle moves the view to it, inside a frame that has the **exact shape of your output image**.
- **Nothing is path traced until you click Start rendering.** (The renderer quietly prepares the model in the background so the first render starts sooner, but it draws nothing.)
- While rendering, the stage shows the path-traced image building up. When it's done you're back on the 3D model, with the finished renders listed in the panel.

### Outliner — switch the model's parts on and off

If the model has more than one part, an **Outliner** section lists its groups and parts with the names they have in the file — the same tree as Blender's Outliner (e.g. `LF3SR_Closed`, `LF3SR_Full_View`, `LF3SR_Open` for a recliner). Tick or untick any of them:
- The 3D view, the measurements on the Dimensions shot, the framing of every angle and the renders all use what's switched on. Switch `…_Closed` off and `…_Open` on to render the recliner open (it gets its own measurements, e.g. 107 × 88 × 142 cm).
- Groups expand with ▸ to show their parts; a part inside a switched-off group is struck through.
- **Groups hidden in the file** — Blender exports often "park" a variant (like the open pose) by scaling it to almost nothing. Those start switched off and are tagged:
  - `pose` — switching on moves it into the pose from the file's animation (exact; GLB exported with animation).
  - `auto` — the file has no animation for it (common in USD), so it's placed from its matching group: same real-world scale, same floor, centred, back on the same line. Very close, but can be a few cm off against parts shared by both variants.
- **Reset** restores the file's defaults. Your saved cameras stay the same whichever parts are on.

### Add camera — frame your own shot

1. Load a model and press **＋ Add camera** (under the angle list). A **Your camera** panel opens on the right.
2. Pick how the camera moves (top of the panel):
   - **Orbit around model** (default) — the camera always looks at the **centre of the model** and circles around it. Drag to go around, scroll / pinch to go closer or further.
   - **Free move** — you can also slide the camera and its aim sideways / up / down (right-drag or two fingers), or type the point it looks at.
3. Fine-tune with numbers on the side:
   - **Orbit**: *Around* (degrees around the model), *Height angle* (how high above it, in degrees), *Distance* (metres).
   - **Camera position** X / Y / Z in metres — **Y is the height**. Use **−** / **+** for 5 cm steps (hold Shift for 50 cm), or type a value. In Orbit the camera keeps looking at the centre while you change it.
   - **Looks at** X / Y / Z — locked to the centre in Orbit; editable in Free move (*Look at the model centre again* resets it).
   - **Lens**: 18 mm (wide) to 200 mm (tele).
   - The numbers update live while you drag, and the view updates live while you type. Coordinates: 0, 0, 0 is the centre of the model's footprint on the floor, +X right, +Y up, +Z out of the front.
   - Tip: tap one of the 7 angles to start from it. Whole-model angles keep Orbit; a close-up switches to Free move so it keeps aiming at its detail.
4. Press **Save & render** to path-trace that camera right away, or **Save camera** to add it to the list for later. *Esc* cancels.
5. Saved cameras appear under **Your cameras** as *Camera 1, Camera 2…* — tick them like the fixed angles, tap to view, ✎ to rename, ✕ to delete. They're remembered for that model in this browser, and the designer is told about each one (`camera-added` event) so it can store them and send them back next time (`cameras` option).

### Browser support

The path tracer needs **WebGPU**: Chrome / Edge (Mac, Windows, Android) or Safari on macOS 26 / iOS 26+. On a MacBook Pro M1, Chrome is the fastest.
Keep the tab **visible** while rendering — browsers pause GPU work in hidden tabs.

---

## Run it on your Mac (baby steps)

1. Open **Terminal** (Cmd + Space → type `Terminal` → Enter).
2. Check Node is installed:
   ```bash
   node -v
   ```
   You need **v20.19 or newer** (v22 LTS recommended). If it says "command not found", install the LTS from https://nodejs.org and reopen Terminal.
3. Clone the repo and open it in VS Code:
   ```bash
   cd ~/Desktop
   git clone https://github.com/yuvapraneeth2109/renderer-add-on.git
   cd renderer-add-on
   code .
   ```
   (If `code` isn't found: in VS Code press Cmd + Shift + P → "Shell Command: Install 'code' command in PATH".)
4. In VS Code open the terminal (Ctrl + `) and install:
   ```bash
   npm install
   ```
5. Start it:
   ```bash
   npm run dev
   ```
6. Open **http://localhost:5180** in Chrome. Drop a `.glb` or `.usdc` file on the page.
7. Wait for **"Preview ready ✓"**, tick the angles you want, press **Render N angles**. The first render compiles shaders (up to a minute), later ones start immediately.
8. The integration demo (a mini designer that opens the add-on) is at **http://localhost:5180/demo.html**.

## Deploy to Vercel

1. Go to https://vercel.com/new → **Import** `yuvapraneeth2109/renderer-add-on`.
2. Framework preset: **Vite** (auto-detected). Build command `npm run build`, output `dist`. Click **Deploy**.
3. Optional: in **Settings → Environment Variables** add `VITE_ALLOWED_ORIGINS` = your designer's address(es), comma separated (e.g. `https://designer.yourdomain.com,http://localhost:5173`). This makes the renderer accept models only from those sites. Redeploy after adding it.
4. Your renderer URL is the Vercel address, e.g. `https://renderer-add-on.vercel.app/`.

---

## Add it to the 3D designer

Same idea as the earlier Render button: the designer gets a **Studio Render** button that opens this renderer with the current model.

### Option A — send the file the user uploaded (GLB or USDC)

1. Copy `addon/renderer-addon.js` into the designer (e.g. `src/addons/renderer-addon.js`).
2. Where you keep the model the user added (the `File` from the upload input):
   ```js
   import { openStudioRender } from './addons/renderer-addon.js';

   const RENDERER_URL = 'https://renderer-add-on.vercel.app/'; // your Vercel URL

   renderButton.addEventListener('click', () => {
     openStudioRender(currentModelFile, {   // File, Blob, ArrayBuffer or a URL string
       rendererUrl: RENDERER_URL,
       name: currentModelFile.name,
     });
   });
   ```
   Call `openStudioRender` **directly inside the click handler** — browsers only allow new tabs opened by a click.

### Option B — send the live scene (keeps colour / material edits)

If the designer is built on three.js and the user has changed colours or materials, send what they see:

```js
import { openStudioRender } from './addons/renderer-addon.js';
import { exportObjectAsGLB } from './addons/renderer-addon-three.js';

renderButton.addEventListener('click', () => {
  openStudioRender(() => exportObjectAsGLB(productGroup), {
    rendererUrl: RENDERER_URL,
    name: 'my-design.glb',
  });
});
```

Pass only the product group — not lights, grids or floors; the renderer brings its own studio.

### Option C — a plain link (model already hosted)

```
https://renderer-add-on.vercel.app/?model=https://cdn.example.com/sofa.glb&name=Sofa
```
The server hosting the model must allow CORS.

### Options (all optional, work with A, B and C)

| Option | Values | Default |
|--------|--------|---------|
| `angles` | `front, back, threeQuarter, side, handCloseup, leftCloseup, rightCloseup, dimensions` | none ticked |
| `size` | `square`, `square1k`, `fhd`, `portrait`, `uhd`, or `"WxH"` | `square` |
| `quality` | `draft`, `high`, `ultra`, `custom` | `high` |
| `samples` | custom samples per pixel, e.g. `600` (sets quality to `custom`) | — |
| `background` | `studio`, `white`, `warm`, `transparent` | `studio` |
| `dimensions` | Dimensions shot options: `{ units: 'cm' \| 'in', person: true \| false }` (URL: `units=in`, `person=0`) | `{ units: 'cm', person: true }` |
| `delivery` | `files`, `zip` | `files` |
| `autoRender` | `true` → start rendering the given angles immediately | `false` |
| `mode` | `popup` (new tab) or `modal` (full-screen overlay in the designer) | `popup`, falls back to `modal` if the popup is blocked |
| `resources` | texture / `.bin` files next to a `.usdc` or `.gltf` (array of `File`, or `{ name, data }`) | — |
| `parts` | Outliner on/off by name in the file: `{ LF3SR_Open: true, LF3SR_Closed: false }` | file defaults |
| `cameras` | your own cameras, ticked on arrival: `[{ name, position: [x,y,z], target: [x,y,z], lens }]` — metres, origin = centre of the model's footprint on the floor, +Y up, +Z out of the front | — |
| `onEvent` | callback: `model-loaded`, `camera-added` `{camera, cameras}`, `cameras-changed` `{cameras}`, `render-progress`, `renders-complete`, `error`, `closed` | — |

As URL parameters: `?angles=front,back&size=fhd&samples=600&background=white&delivery=zip&autoRender=1`.

`openStudioRender` returns `{ close(), done }`; `done` resolves with `{ files: [...filenames], cancelled }`.

### Message protocol (if you'd rather not use the helper)

Open `RENDERER_URL?embed=1`, then:

```
renderer → designer  { source: 'renderer-addon', type: 'ready', version: 1 }
designer → renderer  { source: 'renderer-addon', type: 'load-model', buffer: ArrayBuffer, name, options }
renderer → designer  model-loaded | camera-added {camera,cameras} | cameras-changed {cameras}
                     | render-progress {done,total,angle} | renders-complete {files,cancelled} | error {message} | close
```

---

## Changing the angles

All seven are defined in `src/render/views.js` (`VIEWS`). Each has a `rotate` (0 = front, 90 = right, 180 = back), `height` (degrees above the look-at point) and `lens` (mm). Close-ups also have an `anchor` (`arm`, `left`, `right`) and `frame` (how much of the model is in shot, as a fraction of its largest size — smaller = closer).

## Project structure

```
renderer-add-on/
├── index.html                 Renderer page
├── demo.html                  Mini designer showing the integration
├── addon/
│   ├── renderer-addon.js      Drop-in client for the designer (no dependencies)
│   └── renderer-addon-three.js  Optional: export the live three.js scene as GLB
├── src/
│   ├── main.js                App: scene, path tracer, preview, batch rendering
│   ├── bridge.js              postMessage protocol with the designer
│   ├── demo.js                Demo designer
│   ├── style.css
│   └── render/
│       ├── views.js           The 7 camera angles + framing math
│       ├── customCameras.js   "Add camera" cameras: validation + saving per model
│       ├── outliner.js        Outliner: parts tree, parked variants and their real pose
│       ├── dimensions.js      Dimensions shot: arrows, labels and person, projected in 3D
│       ├── person.js          Vector fallback figure (used only if person.png can't load)
│       ├── modelLoader.js     GLB / glTF / USDC / USDZ / USDA loading (format sniffed from bytes)
│       ├── download.js        PNG + ZIP downloads
│       └── Backdrop.js        Seamless studio cyclorama
└── public/
    ├── person.png             The 5′9″ figure for the Dimensions shot (from your PSD)
    ├── studio.hdr             Studio lighting
    ├── denoise/               OIDN denoiser weights (Apache-2.0, see LICENSE file)
    └── decoders/              Draco + Basis (KTX2) decoders for compressed glTF
```

## Troubleshooting

- **"Studio Render needs WebGPU"** — update Chrome / Safari. In Safari on older macOS, WebGPU is off by default.
- **Only the first PNG downloaded** — Chrome asks "This site is trying to download multiple files": click **Allow**, or switch *Download as* to **One ZIP**. Every render also has a **Save** button.
- **"This .gltf needs its other files"** — export as `.glb` (single file), or drop the `.gltf` together with its `.bin` and textures.
- **"N textures not found"** (common with `.usdc`) — drop the `.usdc` together with its texture files / folder, or export `.usdz`.
- **Render looks too dark / bright** — use the *Brightness* slider; it applies instantly without re-rendering.
- **3D view is blank or grey** — it needs WebGL; if WebGL can't start, the page falls back to a path-traced preview (noisier while moving; renders are identical).
- **Very slow** — choose *Draft* quality and *1024 × 1024* to check angles, then render the final set at *High*.

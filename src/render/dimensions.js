// "Dimensions" shot: the product with its height, depth and width drawn as
// arrows, and a 5′9″ person standing next to it for scale.
//
// Everything is placed in 3D (normalised model space: metres, origin = centre
// of the footprint on the floor, +X right, +Y up, +Z out of the front), then
// projected with the real camera, so the arrows follow the model's edges in
// perspective — on the 3D view and on the final render alike.

import { Box3, Vector3 } from 'three/webgpu';
import { clamp } from './views.js';

export const PERSON_HEIGHT_M = 1.798; // 5′9″
const PERSON_HALF_WIDTH_M = 0.26;

// The numbers on the arrows, from the measured size (metres)
export function formatLength(metres, units) {
  if (units === 'in') return `${Math.round(metres * 39.3701)} IN`;
  return `${Math.round(metres * 100)} CM`;
}

export function personLabel(units) {
  return units === 'in' ? `5'9"  (69 IN)` : `5'9"  (179.8 CM)`;
}

// Where everything goes, in 3D. `framing` comes from main.js ({ box, size }).
export function dimensionLayout(framing, { person = true, units = 'cm' } = {}) {
  const b = framing.box;
  const size = framing.size;
  const maxDim = Math.max(size.x, size.y, size.z);
  const off = clamp(maxDim * 0.07, 0.04, 0.3); // how far the arrows sit from the model
  const x0 = b.min.x;
  const x1 = b.max.x;
  const z0 = b.min.z;
  const z1 = b.max.z;
  const y0 = b.min.y;
  const y1 = b.max.y;

  const arrows = [
    // Height: standing at the back-left corner (the back is usually the tallest part)
    { a: new Vector3(x0 - off, y0, z0), b: new Vector3(x0 - off, y1, z0), label: formatLength(size.y, units) },
    // Depth: on the floor along the left side
    { a: new Vector3(x0 - off, y0, z0), b: new Vector3(x0 - off, y0, z1 + off * 0.4), label: formatLength(size.z, units) },
    // Width: on the floor along the front
    { a: new Vector3(x0, y0, z1 + off), b: new Vector3(x1, y0, z1 + off), label: formatLength(size.x, units) },
  ];

  const box = new Box3().copy(b);
  for (const arrow of arrows) box.expandByPoint(arrow.a).expandByPoint(arrow.b);

  let figure = null;
  if (person) {
    // Clear space between the person and the model's height arrow
    const gap = 0.4 + maxDim * 0.3;
    const x = x0 - off - gap - PERSON_HALF_WIDTH_M;
    const z = (z0 + z1) / 2;
    const arrowX = x - PERSON_HALF_WIDTH_M - 0.22;
    figure = {
      foot: new Vector3(x, y0, z),
      head: new Vector3(x, y0 + PERSON_HEIGHT_M, z),
      arrow: { a: new Vector3(arrowX, y0, z), b: new Vector3(arrowX, y0 + PERSON_HEIGHT_M, z), label: personLabel(units) },
    };
    box.expandByPoint(new Vector3(arrowX - 0.12, y0, z - 0.15));
    box.expandByPoint(new Vector3(x + PERSON_HALF_WIDTH_M, y0 + PERSON_HEIGHT_M + 0.04, z + 0.15));
  }
  box.expandByScalar(off * 0.5);
  box.min.y = Math.max(box.min.y, y0);

  return { arrows, figure, box };
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

const _v = new Vector3();

function project(point, camera, w, h) {
  _v.copy(point).project(camera);
  return { x: ((_v.x + 1) / 2) * w, y: ((1 - _v.y) / 2) * h };
}

function arrowHead(ctx, tip, dir, size) {
  const nx = -dir.y;
  const ny = dir.x;
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(tip.x - dir.x * size + nx * size * 0.45, tip.y - dir.y * size + ny * size * 0.45);
  ctx.lineTo(tip.x - dir.x * size - nx * size * 0.45, tip.y - dir.y * size - ny * size * 0.45);
  ctx.closePath();
  ctx.fill();
}

// A double-headed arrow with its label in a gap in the middle, turned along the line.
function drawArrow(ctx, A, B, label, s) {
  const dx = B.x - A.x;
  const dy = B.y - A.y;
  const len = Math.hypot(dx, dy);
  if (len < s.head * 2.5) return;
  const dir = { x: dx / len, y: dy / len };

  ctx.font = s.font;
  const textW = ctx.measureText(label).width;
  const gap = textW + s.fontSize * 1.2;
  const inGap = gap < len - s.head * 4;

  ctx.lineWidth = s.line;
  ctx.lineCap = 'butt';
  const headBack = s.head * 0.9;
  ctx.beginPath();
  if (inGap) {
    const m = len / 2;
    ctx.moveTo(A.x + dir.x * headBack, A.y + dir.y * headBack);
    ctx.lineTo(A.x + dir.x * (m - gap / 2), A.y + dir.y * (m - gap / 2));
    ctx.moveTo(A.x + dir.x * (m + gap / 2), A.y + dir.y * (m + gap / 2));
    ctx.lineTo(B.x - dir.x * headBack, B.y - dir.y * headBack);
  } else {
    ctx.moveTo(A.x + dir.x * headBack, A.y + dir.y * headBack);
    ctx.lineTo(B.x - dir.x * headBack, B.y - dir.y * headBack);
  }
  ctx.stroke();
  arrowHead(ctx, A, { x: -dir.x, y: -dir.y }, s.head);
  arrowHead(ctx, B, dir, s.head);

  // Label: along the line, never upside down
  let angle = Math.atan2(dy, dx);
  if (angle > Math.PI / 2) angle -= Math.PI;
  if (angle < -Math.PI / 2) angle += Math.PI;
  const mid = { x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 };
  ctx.save();
  ctx.translate(mid.x, mid.y);
  ctx.rotate(angle);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // Short arrows: label sits just beside the line instead of in a gap
  ctx.fillText(label, 0, inGap ? 0 : -s.fontSize * 0.9);
  ctx.restore();
}

// Smooth closed shape through the points (corners rounded)
function smoothShape(ctx, pts) {
  const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const n = pts.length;
  const start = mid(pts[n - 1], pts[0]);
  ctx.moveTo(start[0], start[1]);
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const m = mid(p, pts[(i + 1) % n]);
    ctx.quadraticCurveTo(p[0], p[1], m[0], m[1]);
  }
  ctx.closePath();
}

// Standing man in a jacket, hands at his sides — an original, generic figure.
// Units: height = 1 (top of head 0, soles 1), x centred on 0.
const BODY_RIGHT = [
  [0.03, 0.118], // neck
  [0.034, 0.148],
  [0.08, 0.157], // trapezius
  [0.124, 0.171], // shoulder
  [0.134, 0.205],
  [0.112, 0.265], // armpit
  [0.1, 0.34],
  [0.094, 0.425], // waist
  [0.1, 0.5], // hip / jacket hem
  [0.097, 0.57], // thigh
  [0.088, 0.74], // knee
  [0.078, 0.93], // ankle
  [0.094, 0.962], // shoe
  [0.098, 0.996],
  [0.02, 0.998],
  [0.022, 0.94],
  [0.026, 0.9], // inner ankle
  [0.022, 0.74], // inner knee
  [0.012, 0.56],
  [0.002, 0.545], // crotch
];
const ARM_RIGHT = [
  [0.118, 0.169],
  [0.146, 0.19],
  [0.158, 0.25],
  [0.161, 0.34], // elbow
  [0.154, 0.43],
  [0.146, 0.485], // wrist
  [0.14, 0.525], // hand
  [0.121, 0.53],
  [0.113, 0.49],
  [0.115, 0.43],
  [0.121, 0.34],
  [0.117, 0.27],
];

function drawPerson(ctx, cx, footY, heightPx) {
  const sx = (x) => cx + x * heightPx;
  const sy = (y) => footY - heightPx + y * heightPx;
  const toScreen = (pts, mirror) => pts.map(([x, y]) => [sx(mirror ? -x : x), sy(y)]);

  ctx.beginPath();
  // Head
  ctx.ellipse(sx(0), sy(0.062), heightPx * 0.042, heightPx * 0.061, 0, 0, Math.PI * 2);
  ctx.fill();

  // Body: right half down, then the left half back up (mirrored)
  const right = toScreen(BODY_RIGHT, false);
  const left = toScreen([...BODY_RIGHT].reverse(), true);
  ctx.beginPath();
  smoothShape(ctx, [...right, ...left]);
  ctx.fill();

  for (const mirror of [false, true]) {
    ctx.beginPath();
    smoothShape(ctx, toScreen(ARM_RIGHT, mirror));
    ctx.fill();
  }
}

// Draws the arrows, labels and person onto a 2D canvas the size of the image.
// `camera` must be the camera the image was (or will be) rendered with.
export function drawDimensionOverlay(ctx, camera, layout, width, height, { color = '#111111' } = {}) {
  camera.updateMatrixWorld(true);
  const unit = Math.min(width, height);
  // Everything scales with the image, so a 1024 and a 4K render look the same
  const fontSize = Math.max(5, unit * 0.03);
  const style = {
    line: Math.max(1, unit * 0.0036),
    head: Math.max(4, unit * 0.016),
    fontSize,
    font: `800 ${fontSize}px "Helvetica Neue", Helvetica, Arial, sans-serif`,
  };

  ctx.save();
  ctx.fillStyle = color;
  ctx.strokeStyle = color;

  for (const arrow of layout.arrows) {
    drawArrow(ctx, project(arrow.a, camera, width, height), project(arrow.b, camera, width, height), arrow.label, style);
  }

  if (layout.figure) {
    const foot = project(layout.figure.foot, camera, width, height);
    const head = project(layout.figure.head, camera, width, height);
    drawPerson(ctx, foot.x, foot.y, Math.max(1, foot.y - head.y));
    const a = layout.figure.arrow;
    drawArrow(ctx, project(a.a, camera, width, height), project(a.b, camera, width, height), a.label, style);
  }
  ctx.restore();
}

// "Dimensions" shot: the product with its height, depth and width drawn as
// arrows, and a 5′9″ person standing next to it for scale.
//
// Everything is placed in 3D (normalised model space: metres, origin = centre
// of the footprint on the floor, +X right, +Y up, +Z out of the front), then
// projected with the real camera, so the arrows follow the model's edges in
// perspective — on the 3D view and on the final render alike.

import { Box3, Vector3 } from 'three/webgpu';
import { clamp } from './views.js';
import { fillPerson } from './person.js';

export const PERSON_HEIGHT_M = 1.798; // 5′9″
const PERSON_HALF_WIDTH_M = 0.28; // the figure (public/person.png) is 0.30 × its height wide
const INK = '#111111';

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
  // Clear space between the model and its arrows, so labels never touch it
  const off = clamp(maxDim * 0.09, 0.05, 0.35);
  const x0 = b.min.x;
  const x1 = b.max.x;
  const z0 = b.min.z;
  const z1 = b.max.z;
  const y0 = b.min.y;
  const y1 = b.max.y;
  const sideX = x0 - off; // the line the height and depth arrows sit on

  const arrows = [
    // Height: standing at the back-left corner (the back is usually the tallest part)
    { a: new Vector3(sideX, y0, z0), b: new Vector3(sideX, y1, z0), label: formatLength(size.y, units) },
    // Depth: on the floor along the left side
    { a: new Vector3(sideX - off * 0.15, y0, z0 + off * 0.1), b: new Vector3(sideX - off * 0.15, y0, z1 + off * 0.35), label: formatLength(size.z, units) },
    // Width: on the floor along the front
    { a: new Vector3(x0 + off * 0.2, y0, z1 + off * 1.2), b: new Vector3(x1, y0, z1 + off * 1.2), label: formatLength(size.x, units) },
  ];

  const box = new Box3().copy(b);
  for (const arrow of arrows) box.expandByPoint(arrow.a).expandByPoint(arrow.b);

  let figure = null;
  if (person) {
    // Close beside the model, like a real size guide, with clear space to the
    // height arrow. The person stands on the same back line as that arrow, so
    // the space between them holds whichever way the camera is turned (anything
    // further forward slides right on screen as the camera turns to the side).
    const gap = 0.22 + maxDim * 0.05;
    const x = sideX - gap - PERSON_HALF_WIDTH_M;
    const z = z0;
    const arrowX = x - PERSON_HALF_WIDTH_M - 0.2;
    figure = {
      foot: new Vector3(x, y0, z),
      head: new Vector3(x, y0 + PERSON_HEIGHT_M, z),
      arrow: { a: new Vector3(arrowX, y0, z), b: new Vector3(arrowX, y0 + PERSON_HEIGHT_M, z), label: personLabel(units) },
    };
    box.expandByPoint(new Vector3(arrowX - 0.14, y0, z - 0.15));
    box.expandByPoint(new Vector3(x + PERSON_HALF_WIDTH_M, y0 + PERSON_HEIGHT_M + 0.03, z + 0.15));
  }
  box.expandByScalar(off * 0.35);
  box.min.y = Math.max(box.min.y, y0);

  // centre: where the product is, so a label that has to sit beside its line goes on the far side
  return { arrows, figure, box, centre: b.getCenter(new Vector3()) };
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

const _v = new Vector3();

function project(point, camera, w, h) {
  _v.copy(point).project(camera);
  return { x: ((_v.x + 1) / 2) * w, y: ((1 - _v.y) / 2) * h };
}

// Slim, sharp arrowhead with a notched back — the drafting style used on
// furniture size guides
function arrowHead(ctx, tip, dir, s) {
  const nx = -dir.y;
  const ny = dir.x;
  const back = { x: tip.x - dir.x * s.headLen, y: tip.y - dir.y * s.headLen };
  const notch = { x: tip.x - dir.x * s.headLen * 0.72, y: tip.y - dir.y * s.headLen * 0.72 };
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(back.x + nx * s.headHalf, back.y + ny * s.headHalf);
  ctx.lineTo(notch.x, notch.y);
  ctx.lineTo(back.x - nx * s.headHalf, back.y - ny * s.headHalf);
  ctx.closePath();
  ctx.fill();
}

function setFont(ctx, s) {
  ctx.font = s.font;
  if ('letterSpacing' in ctx) ctx.letterSpacing = `${(s.fontSize * 0.03).toFixed(2)}px`;
}

// Line, arrowhead and label sizes for an image of this size. Everything scales
// with the image, so a 1024 and a 4K render look the same.
function overlayStyle(width, height) {
  const unit = Math.min(width, height);
  const fontSize = unit * 0.0215;
  return {
    line: Math.max(1, unit * 0.0027),
    headLen: unit * 0.0175,
    headHalf: unit * 0.0062,
    fontSize,
    font: `700 ${fontSize}px Arial, "Helvetica Neue", Helvetica, sans-serif`,
    // A hairline outline in the same ink makes the bold labels a touch heavier.
    // Left out at small sizes, where it would only soften the letters.
    textStroke: fontSize >= 18 ? fontSize * 0.045 : 0,
  };
}

// Room an arrow needs to carry its label in a gap: label + padding + both heads
function neededLength(textW, s) {
  return textW + s.fontSize * 1.3 + s.headLen * 4;
}

function allArrows(layout) {
  return layout.figure ? [...layout.arrows, layout.figure.arrow] : layout.arrows;
}

let measureContext = null;
function getMeasureContext() {
  if (!measureContext) {
    const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(8, 8) : document.createElement('canvas');
    measureContext = canvas.getContext('2d');
  }
  return measureContext;
}

// How well the labels fit, for this camera: the shortest arrow's length divided
// by the length it needs for its label to sit in a gap. 1 or more = all fit.
// (Only proportions matter, so an image 1000 units tall is used.)
export function labelSlack(layout, camera) {
  camera.updateMatrixWorld(true);
  const height = 1000;
  const width = 1000 * camera.aspect;
  const s = overlayStyle(width, height);
  const ctx = getMeasureContext();
  setFont(ctx, s);
  let worst = Infinity;
  for (const arrow of allArrows(layout)) {
    const A = project(arrow.a, camera, width, height);
    const B = project(arrow.b, camera, width, height);
    const len = Math.hypot(B.x - A.x, B.y - A.y);
    worst = Math.min(worst, len / neededLength(ctx.measureText(arrow.label).width, s));
  }
  return worst;
}

// A double-headed arrow with its label in a clean gap in the middle, turned
// along the line (never upside down). If the arrow is too short for that, the
// line stays whole and the label sits beside it, on the side away from the
// product (`away` = the product's centre on screen), clear of line and model.
function drawArrow(ctx, A, B, label, s, away) {
  const dx = B.x - A.x;
  const dy = B.y - A.y;
  const len = Math.hypot(dx, dy);
  if (len < s.headLen * 3) return;
  const dir = { x: dx / len, y: dy / len };

  setFont(ctx, s);
  const textW = ctx.measureText(label).width;
  const gap = textW + s.fontSize * 1.3;
  const inGap = len >= neededLength(textW, s);
  const inset = s.headLen * 0.7; // the line stops inside the arrowhead

  ctx.lineWidth = s.line;
  ctx.lineCap = 'butt';
  ctx.beginPath();
  const at = (t) => ({ x: A.x + dir.x * t, y: A.y + dir.y * t });
  const segs = inGap ? [[inset, len / 2 - gap / 2], [len / 2 + gap / 2, len - inset]] : [[inset, len - inset]];
  for (const [t0, t1] of segs) {
    const p0 = at(t0);
    const p1 = at(t1);
    ctx.moveTo(p0.x, p0.y);
    ctx.lineTo(p1.x, p1.y);
  }
  ctx.stroke();
  arrowHead(ctx, A, { x: -dir.x, y: -dir.y }, s);
  arrowHead(ctx, B, dir, s);

  let angle = Math.atan2(dy, dx);
  if (angle > Math.PI / 2) angle -= Math.PI;
  if (angle < -Math.PI / 2) angle += Math.PI;
  let pos = at(len / 2);
  if (!inGap) {
    // Perpendicular to the line, pointing away from the product
    let nx = -dir.y;
    let ny = dir.x;
    if (away && nx * (pos.x - away.x) + ny * (pos.y - away.y) < 0) {
      nx = -nx;
      ny = -ny;
    }
    const clearance = s.fontSize * 0.62 + s.headHalf + s.line;
    pos = { x: pos.x + nx * clearance, y: pos.y + ny * clearance };
  }
  ctx.save();
  ctx.translate(pos.x, pos.y);
  ctx.rotate(angle);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const ty = s.fontSize * 0.04;
  if (s.textStroke) {
    ctx.lineWidth = s.textStroke;
    ctx.lineJoin = 'round';
    ctx.strokeText(label, 0, ty);
  }
  ctx.fillText(label, 0, ty);
  ctx.restore();
}

// Draws the person: an image (your upload, or the built-in figure from
// public/person.png), or the vector fallback if no image could be loaded.
// Feet at `foot`, `heightPx` tall.
function drawFigure(ctx, foot, heightPx, personImage) {
  if (personImage && personImage.width > 0 && personImage.height > 0) {
    const w = heightPx * (personImage.width / personImage.height);
    ctx.drawImage(personImage, foot.x - w / 2, foot.y - heightPx, w, heightPx);
    return;
  }
  fillPerson(ctx, foot.x, foot.y, heightPx);
}

// Draws the arrows, labels and person onto a 2D canvas the size of the image.
// `camera` must be the camera the image was (or will be) rendered with.
export function drawDimensionOverlay(ctx, camera, layout, width, height, { color = INK, personImage = null } = {}) {
  camera.updateMatrixWorld(true);
  const style = overlayStyle(width, height);
  const away = layout.centre ? project(layout.centre, camera, width, height) : null;

  ctx.save();
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  for (const arrow of layout.arrows) {
    drawArrow(ctx, project(arrow.a, camera, width, height), project(arrow.b, camera, width, height), arrow.label, style, away);
  }

  if (layout.figure) {
    const foot = project(layout.figure.foot, camera, width, height);
    const head = project(layout.figure.head, camera, width, height);
    drawFigure(ctx, foot, Math.max(1, foot.y - head.y), personImage);
    const a = layout.figure.arrow;
    // The person's label goes on the far side from the person
    drawArrow(ctx, project(a.a, camera, width, height), project(a.b, camera, width, height), a.label, style, foot);
  }
  ctx.restore();
}

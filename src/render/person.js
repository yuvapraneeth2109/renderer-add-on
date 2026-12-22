// The person silhouette used for scale on the Dimensions shot: a man in a
// suit, hands in his pockets, standing relaxed. Original drawing.
//
// Units: 1000 = full height (top of hair 0, soles 1000), x = 0 is the body's
// centre line, +x is the viewer's right. Each outline is a closed shape drawn
// as a smooth Catmull-Rom curve through its points; shapes overlap where they
// join, and the thin gaps between arms and body are left open on purpose.

// A point with a third value of 1 is a sharp corner (tailoring, soles);
// all other points are joined smoothly.
const HEAD = [
  [2, 0], [14, 1], [24, 4], [33, 9], [40, 16], [44, 25], [46, 36], [46, 48], [47, 57], [49, 65], [48, 76],
  [44, 83], [42, 92], [38, 102], [31, 111], [22, 118], [11, 122], [0, 123], [-11, 122], [-22, 118],
  [-31, 111], [-38, 102], [-42, 92], [-44, 83], [-48, 76], [-49, 65], [-47, 57], [-46, 47], [-46, 35],
  [-43, 23], [-37, 13], [-29, 6], [-19, 2], [-8, 0],
];

// One side of the body (the viewer's right), from the neck down to the crotch:
// neck, sloped shoulders with pads, chest, waist, jacket hem, trouser leg, shoe
// and the inside of the leg.
const BODY_RIGHT = [
  [24, 112], [26, 128], [29, 140], [52, 150], [84, 158], [108, 166], [121, 177], [128, 194],
  [118, 214], [101, 248], [93, 300], [89, 350], [88, 400], [90, 440], [96, 472], [104, 500], [108, 522, 1],
  [100, 531, 1], [97, 545], [96, 620], [95, 700], [94, 780], [93, 860], [92, 925], [90, 944],
  [96, 955], [104, 966], [109, 980], [108, 995, 1], [100, 1000, 1], [76, 1000, 1], [70, 993], [62, 993], [56, 1000, 1], [37, 999, 1], [34, 987],
  [35, 967], [37, 950], [36, 930], [34, 860], [30, 780], [25, 700], [19, 620], [11, 568], [5, 549],
];

// The viewer's left side: the same tailoring, the shoe turned out a touch, so
// the figure doesn't look mirrored.
const BODY_LEFT = [
  [-5, 549], [-11, 568], [-19, 620], [-25, 700], [-30, 780], [-34, 860], [-36, 930], [-38, 950], [-37, 967],
  [-37, 987], [-41, 999, 1], [-60, 1000, 1], [-66, 993], [-75, 993], [-82, 1000, 1], [-110, 1000, 1], [-119, 995, 1], [-118, 980], [-110, 966],
  [-100, 955], [-92, 944], [-93, 925], [-94, 860], [-95, 780], [-96, 700], [-97, 620], [-98, 545],
  [-100, 531, 1], [-108, 522, 1], [-104, 500], [-96, 472], [-90, 440], [-88, 400], [-89, 350], [-93, 300],
  [-101, 248], [-118, 214], [-128, 194], [-121, 177], [-108, 166], [-84, 158], [-52, 150], [-29, 140],
  [-26, 128], [-24, 112],
];

const BODY = [...BODY_RIGHT, [0, 544, 1], ...BODY_LEFT];

// Right arm: shoulder, outer sleeve, elbow bent out, forearm in to the
// trouser pocket; then up the inside of the sleeve, leaving a slim gap to the body
const RIGHT_ARM = [
  [110, 165], [128, 175], [137, 190], [141, 215], [143, 252], [146, 300], [148, 350], [149, 398], [146, 430],
  [138, 458], [127, 481], [115, 499], [104, 505, 1], [97, 494], [99, 470], [100, 440], [100, 410], [98, 372],
  [97, 332], [98, 296], [101, 262], [106, 232], [110, 200],
];

function mirror(points) {
  return points.map(([x, y, c]) => (c ? [-x, y, c] : [-x, y])).reverse();
}

const LEFT_ARM = mirror(RIGHT_ARM);

export const PERSON_SHAPES = [HEAD, BODY, RIGHT_ARM, LEFT_ARM];

// Bézier control points for the segment p1 → p2 (Catmull-Rom). A corner point
// gets no tangent, so the outline turns sharply there.
function controls(p0, p1, p2, p3) {
  const t1 = p1[2] ? [0, 0] : [(p2[0] - p0[0]) / 6, (p2[1] - p0[1]) / 6];
  const t2 = p2[2] ? [0, 0] : [(p3[0] - p1[0]) / 6, (p3[1] - p1[1]) / 6];
  return [p1[0] + t1[0], p1[1] + t1[1], p2[0] - t2[0], p2[1] - t2[1]];
}

// Smooth closed curve through the points (Catmull-Rom → cubic Bézier)
function traceClosed(ctx, pts, tx, ty) {
  const n = pts.length;
  const p = (i) => pts[(i + n) % n];
  ctx.moveTo(tx(p(0)[0]), ty(p(0)[1]));
  for (let i = 0; i < n; i++) {
    const p0 = p(i - 1);
    const p1 = p(i);
    const p2 = p(i + 1);
    const p3 = p(i + 2);
    const [c1x, c1y, c2x, c2y] = controls(p0, p1, p2, p3);
    ctx.bezierCurveTo(tx(c1x), ty(c1y), tx(c2x), ty(c2y), tx(p2[0]), ty(p2[1]));
  }
  ctx.closePath();
}

// Fills the silhouette with its feet at (cx, footY), heightPx tall.
export function fillPerson(ctx, cx, footY, heightPx) {
  const s = heightPx / 1000;
  const tx = (x) => cx + x * s;
  const ty = (y) => footY - heightPx + y * s;
  for (const shape of PERSON_SHAPES) {
    ctx.beginPath();
    traceClosed(ctx, shape, tx, ty);
    ctx.fill();
  }
}

// Same figure as an SVG string (for the README / for designers).
export function personSVG(fill = '#111') {
  const paths = PERSON_SHAPES.map((pts) => {
    const n = pts.length;
    const p = (i) => pts[(i + n) % n];
    let d = `M${p(0)[0] + 160} ${p(0)[1]}`;
    for (let i = 0; i < n; i++) {
      const p0 = p(i - 1);
      const p1 = p(i);
      const p2 = p(i + 1);
      const p3 = p(i + 2);
      const c = controls(p0, p1, p2, p3).map((v) => v.toFixed(1));
      d += ` C${(+c[0] + 160).toFixed(1)} ${c[1]} ${(+c[2] + 160).toFixed(1)} ${c[3]} ${p2[0] + 160} ${p2[1]}`;
    }
    return `<path d="${d} Z"/>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 1000" fill="${fill}">${paths.join('')}</svg>`;
}

import { BufferAttribute, BufferGeometry, DoubleSide, Mesh, MeshStandardMaterial } from 'three/webgpu';

// A seamless photo-studio "cyclorama": a flat floor that sweeps up into a back wall,
// so the sofa sits in a soft studio set with no visible horizon line.
// Adapted from the three-gpu-pathtracer examples (MIT License, Garrett Johnson).
//
// The curve starts at the object's origin. The floor extends toward +Z (where the
// camera is) and the wall rises behind, toward -Z.
export class Backdrop extends Mesh {

  constructor(options = {}) {

    const {
      width = 10,
      depth = 6,
      curve = 2,
      height = 4,
      curvature = 4,
      segments = 128,
      color = 0xe4e4e8,
      roughness = 0.85,
    } = options;

    super(
      createGeometry(width, depth, curve, height, curvature, segments),
      new MeshStandardMaterial({
        color,
        roughness,
        metalness: 0,
        side: DoubleSide,
      }),
    );

    this.name = 'StudioBackdrop';

  }

  dispose() {

    this.geometry.dispose();
    this.material.dispose();

  }

}

function createGeometry(width, depth, curve, height, curvature, segments) {

  // The flat floor only needs its two edges; the remaining rows describe the curve.
  const profile = [[depth, 0]];
  const scale = Math.exp(curvature) - 1;
  for (let i = 0; i <= segments; i++) {

    // Squaring the exponent keeps the curve tangent to the floor where they meet.
    const t = i / segments;
    profile.push([-t * curve, height * (Math.exp(curvature * t * t) - 1) / scale]);

  }

  const rows = profile.length;
  const positions = new Float32Array(rows * 2 * 3);
  const uvs = new Float32Array(rows * 2 * 2);
  const indices = [];

  const distances = [0];
  for (let i = 1; i < rows; i++) {

    const [z0, y0] = profile[i - 1];
    const [z1, y1] = profile[i];
    distances.push(distances[i - 1] + Math.hypot(z1 - z0, y1 - y0));

  }

  const length = distances[rows - 1] || 1;
  const uScale = width / length;

  for (let i = 0; i < rows; i++) {

    const [z, y] = profile[i];
    for (let j = 0; j < 2; j++) {

      const index = 2 * i + j;
      positions[3 * index + 0] = (j - 0.5) * width;
      positions[3 * index + 1] = y;
      positions[3 * index + 2] = z;

      uvs[2 * index + 0] = (j - 0.5) * uScale + 0.5;
      uvs[2 * index + 1] = distances[i] / length;

    }

    if (i < rows - 1) {

      const a = 2 * i;
      indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);

    }

  }

  const geometry = new BufferGeometry();
  geometry.setIndex(indices);
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new BufferAttribute(uvs, 2));
  geometry.computeVertexNormals();

  return geometry;

}

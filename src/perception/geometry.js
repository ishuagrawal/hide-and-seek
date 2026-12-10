// Turning decoded maps into a camera, a hidden "background" layer and a
// navigation grid the spider can walk on.
import * as THREE from "three";

/** Camera model: pinhole at the origin looking down -Z (OpenGL), z-depth in meters. */
export class PhotoCamera {
  constructor(width, height, hfov) {
    this.width = width;
    this.height = height;
    this.setFov(hfov);
  }
  setFov(hfov) {
    this.hfov = hfov;
    this.tanX = Math.tan(hfov / 2);
    this.tanY = this.tanX * (this.height / this.width);
    this.vfovDeg = THREE.MathUtils.radToDeg(2 * Math.atan(this.tanY));
  }
  /** Unproject normalized image coords (u right, v down, 0..1) at z-depth. */
  unproject(u, v, z, out = new THREE.Vector3()) {
    return out.set((2 * u - 1) * z * this.tanX, (1 - 2 * v) * z * this.tanY, -z);
  }
  /** Project a camera-space point to normalized image coords; z = depth in meters. */
  project(p) {
    const z = -p.z;
    return { u: (p.x / (z * this.tanX) + 1) / 2, v: (1 - p.y / (z * this.tanY)) / 2, z };
  }
}

/** Bilinear sample of a scalar grid at normalized coords. */
export function sampleGrid(grid, w, h, u, v) {
  const x = Math.min(Math.max(u * w - 0.5, 0), w - 1);
  const y = Math.min(Math.max(v * h - 0.5, 0), h - 1);
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, w - 1);
  const y1 = Math.min(y0 + 1, h - 1);
  const fx = x - x0;
  const fy = y - y0;
  const a = grid[y0 * w + x0] * (1 - fx) + grid[y0 * w + x1] * fx;
  const b = grid[y1 * w + x0] * (1 - fx) + grid[y1 * w + x1] * fx;
  return a * (1 - fy) + b * fy;
}

export function sampleNearest(grid, w, h, u, v) {
  const x = Math.min(Math.max(Math.floor(u * w), 0), w - 1);
  const y = Math.min(Math.max(Math.floor(v * h), 0), h - 1);
  return grid[y * w + x];
}

/** Area-average downsample (ignores NaN). */
export function downsample(src, w, h, nw, nh, reducer = "mean") {
  const out = new Float32Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const ya = Math.floor((y * h) / nh);
    const yb = Math.max(ya + 1, Math.floor(((y + 1) * h) / nh));
    for (let x = 0; x < nw; x++) {
      const xa = Math.floor((x * w) / nw);
      const xb = Math.max(xa + 1, Math.floor(((x + 1) * w) / nw));
      let acc = reducer === "min" ? Infinity : 0;
      let n = 0;
      for (let yy = ya; yy < yb; yy++) {
        for (let xx = xa; xx < xb; xx++) {
          const v = src[yy * w + xx];
          if (!Number.isFinite(v)) continue;
          if (reducer === "min") acc = Math.min(acc, v);
          else acc += v;
          n++;
        }
      }
      out[y * nw + x] = n ? (reducer === "min" ? acc : acc / n) : NaN;
    }
  }
  return out;
}

/**
 * Depth alone does not say how wide the lens was. Normals do: the right field
 * of view is the one where normals computed from unprojected depth agree with
 * the model's own normal map. We search for the horizontal FOV that minimizes
 * the angle between the two.
 */
export function estimateFov(depth, normals, normalsValid, w, h, { curve = null } = {}) {
  const gw = Math.min(128, w);
  const gh = Math.max(8, Math.round((gw * h) / w));
  const d = downsample(depth, w, h, gw, gh);
  const nx = downsample(normals.filter((_, i) => i % 3 === 0), w, h, gw, gh);
  const ny = downsample(normals.filter((_, i) => i % 3 === 1), w, h, gw, gh);
  const nz = downsample(normals.filter((_, i) => i % 3 === 2), w, h, gw, gh);
  const nv = downsample(Float32Array.from(normalsValid), w, h, gw, gh);

  const samples = [];
  for (let y = 2; y < gh - 2; y += 1) {
    for (let x = 2; x < gw - 2; x += 1) {
      const i = y * gw + x;
      const z = d[i];
      if (!(z > 0.05 && z < 40) || nv[i] < 0.9) continue;
      const zl = d[i - 1], zr = d[i + 1], zu = d[i - gw], zd = d[i + gw];
      const smooth = [zl, zr, zu, zd].every((q) => q > 0 && Math.abs(q / z - 1) < 0.04);
      if (!smooth) continue;
      const len = Math.hypot(nx[i], ny[i], nz[i]) || 1;
      samples.push({ x, y, zl, zr, zu, zd, n: [nx[i] / len, ny[i] / len, nz[i] / len] });
    }
  }
  if (samples.length < 50) return THREE.MathUtils.degToRad(60);

  const errorFor = (fovDeg) => {
    const cam = new PhotoCamera(gw, gh, THREE.MathUtils.degToRad(fovDeg));
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), e = new THREE.Vector3();
    const errs = [];
    for (const s of samples) {
      const u = (s.x + 0.5) / gw, v = (s.y + 0.5) / gh, du = 1 / gw, dv = 1 / gh;
      cam.unproject(u + du, v, s.zr, a);
      cam.unproject(u - du, v, s.zl, b);
      const dx = a.sub(b);
      cam.unproject(u, v - dv, s.zu, c);
      cam.unproject(u, v + dv, s.zd, e);
      const dyUp = c.sub(e);
      const n = dx.cross(dyUp).normalize();
      errs.push(1 - (n.x * s.n[0] + n.y * s.n[1] + n.z * s.n[2]));
    }
    errs.sort((p, q) => p - q);
    const keep = errs.slice(0, Math.floor(errs.length * 0.8));
    return keep.reduce((acc, v) => acc + v, 0) / keep.length;
  };

  // Depth and normals are separate predictions, so their agreement keeps
  // improving slowly at very wide angles. A gentle prior toward ordinary
  // camera lenses (~68 degrees) keeps the room from being over-stretched.
  const score = (f) => errorFor(f) * (1 + ((f - 68) / 35) ** 2);
  let best = 60, bestErr = Infinity;
  for (let f = 30; f <= 110; f += 2) {
    const err = score(f);
    if (curve) curve.push([f, +err.toFixed(5)]);
    if (err < bestErr) [best, bestErr] = [f, err];
  }
  for (let f = best - 2; f <= best + 2; f += 0.25) {
    const err = score(f);
    if (err < bestErr) [best, bestErr] = [f, err];
  }
  return THREE.MathUtils.degToRad(best);
}

/**
 * Tangent-plane bilateral depth smoother: removes 8-bit depth quantization steps
 * (6-14 mm stairsteps on flat floors/walls) with zero plane-slope bias, while
 * preserving razor-sharp edges at object silhouettes and sharp corners.
 */
export function smoothDepth(depth, labels, normals, w, h, cam, { passes = 2 } = {}) {
  let cur = Float32Array.from(depth);
  const next = new Float32Array(w * h);
  const tanX = cam.tanX;
  const tanY = cam.tanY;
  // Spatial weights for 5x5 neighborhood (sigma = 1.5 px).
  const spatial = new Float32Array(25);
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      spatial[(dy + 2) * 5 + (dx + 2)] = Math.exp(-(dx * dx + dy * dy) / 4.5);
    }
  }
  for (let pass = 0; pass < passes; pass++) {
    for (let y = 0; y < h; y++) {
      const v0 = (y + 0.5) / h;
      const ry0 = (1 - 2 * v0) * tanY;
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const z0 = cur[i];
        if (!(z0 > 0.05 && z0 < 50)) {
          next[i] = z0;
          continue;
        }
        const l0 = labels[i];
        const nx = normals[i * 3];
        const ny = normals[i * 3 + 1];
        const nz = normals[i * 3 + 2];
        const u0 = (x + 0.5) / w;
        const rx0 = (2 * u0 - 1) * tanX;
        // Local plane P0 . n0 = z0 * (rx0*nx + ry0*ny - nz)
        const planeD = z0 * (rx0 * nx + ry0 * ny - nz);
        let wSum = 1.0; // center pixel has residual 0, weight 1
        let rSum = 0.0;
        const yMin = Math.max(0, y - 2);
        const yMax = Math.min(h - 1, y + 2);
        const xMin = Math.max(0, x - 2);
        const xMax = Math.min(w - 1, x + 2);
        for (let yy = yMin; yy <= yMax; yy++) {
          const dy = yy - y;
          const ry = (1 - 2 * ((yy + 0.5) / h)) * tanY;
          const row = yy * w;
          const sRow = (dy + 2) * 5 + 2 - x;
          for (let xx = xMin; xx <= xMax; xx++) {
            if (xx === x && yy === y) continue;
            const j = row + xx;
            if (labels[j] !== l0) continue;
            const nd = nx * normals[j * 3] + ny * normals[j * 3 + 1] + nz * normals[j * 3 + 2];
            if (nd < 0.86) continue;
            const rx = (2 * ((xx + 0.5) / w) - 1) * tanX;
            const denom = rx * nx + ry * ny - nz;
            if (Math.abs(denom) < 0.15) continue;
            const zPred = planeD / denom;
            if (!(zPred > 0.05 && zPred < 50)) continue;
            const res = cur[j] - zPred;
            const rel = Math.abs(res) / z0;
            if (rel > 0.025) continue;
            const wt = spatial[sRow + xx] * Math.exp(-((rel / 0.01) ** 2)) * ((nd - 0.86) / 0.14);
            wSum += wt;
            rSum += wt * res;
          }
        }
        next[i] = Math.max(0.05, z0 + rSum / wSum);
      }
    }
    cur.set(next);
  }
  return cur;
}

/** Grow a binary mask by `r` cells. */
function dilate(mask, w, h, r) {
  let cur = mask;
  for (let k = 0; k < r; k++) {
    const next = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        next[i] = cur[i] || (x > 0 && cur[i - 1]) || (x < w - 1 && cur[i + 1]) || (y > 0 && cur[i - w]) || (y < h - 1 && cur[i + w]) ? 1 : 0;
      }
    }
    cur = next;
  }
  return cur;
}

/**
 * The room "behind" the furniture: remove every segmented object from the
 * depth map and fill the holes. Inverse depth is linear across planes, so a
 * harmonic fill of disparity continues floors and walls behind objects. This
 * is where the spider walks when it is out of sight.
 */
export function backgroundDepth(visDepth, objectMask, w, h) {
  const hole = dilate(objectMask, w, h, 1);
  const disp = new Float32Array(w * h);
  let sum = 0, cnt = 0;
  for (let i = 0; i < w * h; i++) {
    if (!hole[i]) {
      disp[i] = 1 / Math.max(visDepth[i], 0.05);
      sum += disp[i];
      cnt++;
    }
  }
  const init = cnt ? sum / cnt : 0.3;
  for (let i = 0; i < w * h; i++) if (hole[i]) disp[i] = init;
  // Gauss-Seidel relaxation with successive over-relaxation; borders are Neumann.
  for (let it = 0; it < 600; it++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (!hole[i]) continue;
        let s = 0, n = 0;
        if (x > 0) (s += disp[i - 1]), n++;
        if (x < w - 1) (s += disp[i + 1]), n++;
        if (y > 0) (s += disp[i - w]), n++;
        if (y < h - 1) (s += disp[i + w]), n++;
        disp[i] += 1.85 * (s / n - disp[i]);
      }
    }
  }
  const bg = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const filled = 1 / Math.max(disp[i], 1e-3);
    // Whatever was behind an object is at least as far away as the object.
    bg[i] = hole[i] ? Math.max(filled, visDepth[i] + 0.03) : visDepth[i];
  }
  return { bg, hole };
}

/** Normals from a depth grid, OpenGL camera space, lightly smoothed. */
export function normalsFromDepth(depth, w, h, cam) {
  const P = new Float32Array(w * h * 3);
  const v3 = new THREE.Vector3();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      cam.unproject((x + 0.5) / w, (y + 0.5) / h, depth[y * w + x], v3);
      P.set([v3.x, v3.y, v3.z], (y * w + x) * 3);
    }
  }
  let N = new Float32Array(w * h * 3);
  const a = new THREE.Vector3(), b = new THREE.Vector3();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const xl = Math.max(x - 1, 0), xr = Math.min(x + 1, w - 1);
      const yu = Math.max(y - 1, 0), yd = Math.min(y + 1, h - 1);
      a.fromArray(P, (y * w + xr) * 3).sub(v3.fromArray(P, (y * w + xl) * 3));
      b.fromArray(P, (yu * w + x) * 3).sub(v3.fromArray(P, (yd * w + x) * 3));
      a.cross(b).normalize();
      N.set([a.x, a.y, a.z], (y * w + x) * 3);
    }
  }
  for (let pass = 0; pass < 3; pass++) {
    const S = new Float32Array(N.length);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sx = 0, sy = 0, sz = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const j = (Math.min(Math.max(y + dy, 0), h - 1) * w + Math.min(Math.max(x + dx, 0), w - 1)) * 3;
            sx += N[j];
            sy += N[j + 1];
            sz += N[j + 2];
          }
        }
        const len = Math.hypot(sx, sy, sz) || 1;
        S.set([sx / len, sy / len, sz / len], (y * w + x) * 3);
      }
    }
    N = S;
  }
  return { P, N };
}

/**
 * Decide, per object, what "behind it" really means, so Itsy never walks
 * through solid furniture:
 *  - Flat objects (rugs, posters, curtains on glass) have almost no depth gap
 *    to the surface behind them: she walks on top of them.
 *  - Everything else is treated as solid: she may tuck in just behind its
 *    outline (within about one body width), but its deep interior is off-limits.
 * Returns the adjusted background depth and a "blocked" mask for navigation.
 */
export function solidifyObjects({ bg, vis, labelsNav, w, h, cam, radius, visWork, labelsWork, workW, workH }) {
  const out = Float32Array.from(bg);
  const blocked = new Uint8Array(w * h);
  const byId = new Map();
  for (let i = 0; i < w * h; i++) {
    const id = labelsNav[i];
    if (!id) continue;
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(i);
  }
  // Flat = the object's outline blends smoothly into the surface around it
  // (a rug into the floor, a poster into the wall). Solid furniture shows a
  // depth jump along most of its outline.
  const smooth = new Map();
  const total = new Map();
  for (let y = 1; y < workH - 1; y++) {
    for (let x = 1; x < workW - 1; x++) {
      const i = y * workW + x;
      const id = labelsWork[i];
      if (!id) continue;
      for (const j of [i - 1, i + 1, i - workW, i + workW]) {
        if (labelsWork[j] !== 0) continue; // only compare against bare room surface
        const rel = Math.abs(visWork[i] - visWork[j]) / Math.max(visWork[i], 0.1);
        total.set(id, (total.get(id) || 0) + 1);
        if (rel < 0.04) smooth.set(id, (smooth.get(id) || 0) + 1);
      }
    }
  }
  const flat = new Set();
  for (const [id, cells] of byId) {
    const t = total.get(id) || 0;
    if (t >= 6 && (smooth.get(id) || 0) / t > 0.7) {
      flat.add(id);
      for (const i of cells) out[i] = vis[i];
    }
  }
  // Distance (in cells) from each solid-object cell to the nearest cell outside it.
  const solid = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) solid[i] = labelsNav[i] && !flat.has(labelsNav[i]) ? 1 : 0;
  const dist = new Int32Array(w * h).fill(-1);
  const queue = [];
  for (let i = 0; i < w * h; i++) {
    if (!solid[i]) {
      dist[i] = 0;
      queue.push(i);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head];
    const x = i % w;
    const y = (i / w) | 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const j = yy * w + xx;
      if (dist[j] < 0) {
        dist[j] = dist[i] + 1;
        queue.push(j);
      }
    }
  }
  for (let i = 0; i < w * h; i++) {
    if (!solid[i]) continue;
    // About one body width, measured in cells at this depth.
    const footprint = (out[i] * 2 * cam.tanX) / w;
    const k = Math.min(5, Math.max(2, Math.round((1.9 * radius) / Math.max(footprint, 1e-3))));
    if (dist[i] > k) blocked[i] = 1;
  }
  return { bg: out, blocked, flatCount: flat.size, solidCount: byId.size - flat.size };
}

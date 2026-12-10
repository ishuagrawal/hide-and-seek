// Deterministic decoders for Nano Banana 3 perception maps.
//
// Ports of the pure-NumPy helpers in Google's "Promptable visual perception"
// cookbook, following the encodings described in "Image Generators are
// Generalist Vision Learners" (Gabeur et al., 2026):
//   depth   -> power transform + walk along the RGB cube edges ("Hilbert" path)
//   normals -> R=(1-nx)/2, G=(1+ny)/2, B=(1+nz)/2, camera space
//   masks   -> flat colors on black; instances clustered by color

/** Draw any image source into a canvas of the given size and return its pixels. */
export function rasterize(source, width, height, { smooth = false } = {}) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = smooth;
  if (smooth) ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, width, height);
  return { canvas, data: ctx.getImageData(0, 0, width, height).data, width, height };
}

// ---------------------------------------------------------------------------
// Metric depth
// ---------------------------------------------------------------------------

const CONTROLS = [
  [0, 0, 0], // black   0.00 m
  [1, 0, 0], // red     0.80 m
  [1, 1, 0], // yellow  1.83 m
  [0, 1, 0], // green   3.23 m
  [0, 1, 1], // cyan    5.28 m
  [0, 0, 1], // blue    8.71 m
  [1, 0, 1], // magenta 16.46 m
  [1, 1, 1], // white   infinity
];

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Precompute the 7 truncated segments and 6 rounded corners (radius 10/255). */
function buildHilbertGeometry(radius = 10 / 255) {
  const dirs = [];
  for (let i = 0; i < 7; i++) dirs.push(sub(CONTROLS[i + 1], CONTROLS[i]));
  const segs = [];
  const arcs = [];
  let cum = 0;
  for (let i = 0; i < 7; i++) {
    const start = CONTROLS[i].map((v, k) => v + (i > 0 ? radius * dirs[i][k] : 0));
    const end = CONTROLS[i + 1].map((v, k) => v - (i < 6 ? radius * dirs[i][k] : 0));
    const len = Math.hypot(...sub(end, start));
    segs.push({ start, dir: dirs[i], len, cum });
    cum += len;
    if (i < 6) {
      const corner = CONTROLS[i + 1];
      const dIn = dirs[i];
      const dOut = dirs[i + 1];
      arcs.push({
        center: corner.map((v, k) => v - radius * dIn[k] + radius * dOut[k]),
        u: dOut.map((v) => -v),
        v: dIn,
        cum,
      });
      cum += 2 * radius;
    }
  }
  return { radius, segs, arcs, total: 7 };
}

const HILBERT = buildHilbertGeometry();

/** Project one RGB color (0..1) onto the rounded color path; returns w in [0, 1]. */
export function hilbertW(r, g, b) {
  const p = [r, g, b];
  let best = Infinity;
  let bestW = 0;
  for (const s of HILBERT.segs) {
    let t = dot(sub(p, s.start), s.dir);
    t = Math.min(Math.max(t, 0), s.len);
    const q = [s.start[0] + t * s.dir[0], s.start[1] + t * s.dir[1], s.start[2] + t * s.dir[2]];
    const d = dot(sub(p, q), sub(p, q));
    if (d < best) {
      best = d;
      bestW = (s.cum + t) / HILBERT.total;
    }
  }
  const R = HILBERT.radius;
  for (const a of HILBERT.arcs) {
    const delta = sub(p, a.center);
    const uc = dot(delta, a.u);
    const vc = dot(delta, a.v);
    let theta = Math.atan2(vc, uc);
    if (!(theta >= 0 && theta <= Math.PI / 2)) {
      const d0 = Math.min(Math.abs(theta), Math.abs(theta - 2 * Math.PI));
      const dHalf = Math.min(Math.abs(theta - Math.PI / 2), Math.abs(theta + 1.5 * Math.PI));
      theta = d0 < dHalf ? 0 : Math.PI / 2;
    }
    const pu = R * Math.cos(theta);
    const pv = R * Math.sin(theta);
    const q = [0, 1, 2].map((k) => a.center[k] + pu * a.u[k] + pv * a.v[k]);
    const d = dot(sub(p, q), sub(p, q));
    if (d < best) {
      best = d;
      bestW = (a.cum + R * (1 + Math.sin(theta) - Math.cos(theta))) / HILBERT.total;
    }
  }
  return Math.min(Math.max(bestW, 0), 1);
}

/** Inverse Barron power transform (lambda=-3, c=10/3): d = 10 * ((1 - w)^-0.5 - 1). */
export function wToMeters(w) {
  const safe = Math.min(Math.max(w, 0), 1 - 1e-6);
  return 10 * (Math.pow(1 - safe, -0.5) - 1);
}

/** Forward mapping, used by the built-in test room to fake model output. */
export function metersToRgb(d) {
  const w = 1 - Math.pow(1 + d / 10, -2);
  const pos = Math.min(w * 7, 6.99999);
  const i = Math.floor(pos);
  const f = pos - i;
  return CONTROLS[i].map((v, k) => v + (CONTROLS[i + 1][k] - v) * f);
}

/** Decode a depth visualization (already resized with NEAREST) to meters. */
export function decodeDepth({ data, width, height }, { maxMeters = 60 } = {}) {
  const out = new Float32Array(width * height);
  const cache = new Map();
  for (let i = 0; i < width * height; i++) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const key = (r << 16) | (g << 8) | b;
    let m = cache.get(key);
    if (m === undefined) {
      m = Math.min(wToMeters(hilbertW(r / 255, g / 255, b / 255)), maxMeters);
      cache.set(key, m);
    }
    out[i] = m;
  }
  return out;
}

/** 3x3 median filter: removes single-pixel color noise without blurring edges. */
export function median3(src, width, height) {
  const out = new Float32Array(src.length);
  const win = new Float32Array(9);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = Math.min(Math.max(y + dy, 0), height - 1);
        for (let dx = -1; dx <= 1; dx++) {
          const xx = Math.min(Math.max(x + dx, 0), width - 1);
          win[n++] = src[yy * width + xx];
        }
      }
      win.sort();
      out[y * width + x] = win[4];
    }
  }
  return out;
}

/**
 * Impulse-only depth despiker: removes isolated 1-pixel color-decode spikes
 * without eroding thin 1-2 px structures (iron bed bars, chair spindles,
 * chandelier arms, plant stems) that a standard 3x3 median would destroy.
 */
export function despikeDepth(src, width, height, relTol = 0.06) {
  const out = Float32Array.from(src);
  const neigh = new Float32Array(8);
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const c = src[i];
      const tol = Math.max(c, 0.1) * relTol;
      let diff = 0;
      let k = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const r = (y + dy) * width;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const v = src[r + x + dx];
          neigh[k++] = v;
          if (Math.abs(v - c) > tol) diff++;
        }
      }
      // Only replace strictly isolated single-pixel outliers (>= 7 of 8 neighbors disagree).
      // Any 1-px thin bar or diagonal spindle has >= 2 matching neighbors, so it stays intact.
      if (diff >= 7) {
        neigh.sort();
        out[i] = 0.5 * (neigh[3] + neigh[4]);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Surface normals
// ---------------------------------------------------------------------------

/**
 * Decode to OpenGL camera-space unit normals (+X right, +Y up, +Z to viewer).
 * Rescale to [-1, 1], normalize, then flip X because R encodes (1 - nx).
 */
export function decodeNormals({ data, width, height }) {
  const normals = new Float32Array(width * height * 3);
  const valid = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    let x = (data[i * 4] / 255) * 2 - 1;
    let y = (data[i * 4 + 1] / 255) * 2 - 1;
    let z = (data[i * 4 + 2] / 255) * 2 - 1;
    const len = Math.hypot(x, y, z);
    valid[i] = len >= 0.5 && len <= 1.2 ? 1 : 0;
    if (len < 1e-6) {
      x = 0;
      y = 0;
      z = 1;
    } else {
      x /= len;
      y /= len;
      z /= len;
    }
    normals[i * 3] = -x;
    normals[i * 3 + 1] = y;
    normals[i * 3 + 2] = z;
  }
  return { normals, valid };
}

// ---------------------------------------------------------------------------
// Binary masks (referring / reasoning segmentation)
// ---------------------------------------------------------------------------

export function decodeBinary({ data, width, height }, threshold = 127) {
  const out = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    out[i] = (data[i * 4] + data[i * 4 + 1] + data[i * 4 + 2]) / 3 > threshold ? 1 : 0;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Instance masks: core-seeded flood fill + union-find color merging +
// nearest-color refinement (same three steps as the cookbook decoder).
// ---------------------------------------------------------------------------

export function decodeInstances(
  { data, width: w, height: h },
  { colorTol = 36, mergeTol = 22, mergeBoxFactor = 5, minAreaFrac = 1e-4, bandPct = 0.15 } = {},
) {
  const n = w * h;
  const tolSq = colorTol * colorTol;
  const rgb = (i) => [data[i * 4], data[i * 4 + 1], data[i * 4 + 2]];
  const isBg = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const [r, g, b] = rgb(i);
    isBg[i] = r * r + g * g + b * b <= tolSq ? 1 : 0;
  }

  // Step 1: seeds are "core" pixels whose 8 neighbours are non-background and close in color.
  const labels = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) if (isBg[i]) labels[i] = 0;
  const minArea = Math.floor(minAreaFrac * n);
  const minPx = Math.min(Math.max(20, Math.floor(minArea / 5)), Math.max(1, minArea));
  const comps = [];
  const queue = new Int32Array(n);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const seed = y * w + x;
      if (labels[seed] !== -1) continue;
      const [sr, sg, sb] = rgb(seed);
      let core = true;
      for (let dy = -1; dy <= 1 && core; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const j = seed + dy * w + dx;
          if (isBg[j] || labels[j] === 0) {
            core = false;
            break;
          }
          const [r, g, b] = rgb(j);
          if ((r - sr) ** 2 + (g - sg) ** 2 + (b - sb) ** 2 > tolSq) {
            core = false;
            break;
          }
        }
      }
      if (!core) continue;
      const lbl = comps.length + 1;
      let head = 0;
      let tail = 0;
      queue[tail++] = seed;
      labels[seed] = lbl;
      let rs = 0, gs = 0, bs = 0;
      let x0 = x, x1 = x, y0 = y, y1 = y;
      while (head < tail) {
        const idx = queue[head++];
        const [r, g, b] = rgb(idx);
        rs += r;
        gs += g;
        bs += b;
        const cy = (idx / w) | 0;
        const cx = idx - cy * w;
        if (cx < x0) x0 = cx;
        if (cx > x1) x1 = cx;
        if (cy < y0) y0 = cy;
        if (cy > y1) y1 = cy;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = cx + dx;
            if (nx < 0 || nx >= w) continue;
            const j = ny * w + nx;
            if (labels[j] !== -1) continue;
            const [nr, ng, nb] = rgb(j);
            if ((nr - sr) ** 2 + (ng - sg) ** 2 + (nb - sb) ** 2 <= tolSq) {
              labels[j] = lbl;
              queue[tail++] = j;
            }
          }
        }
      }
      if (tail < minPx) {
        for (let k = 0; k < tail; k++) labels[queue[k]] = 0;
        continue;
      }
      comps.push({ count: tail, sum: [rs, gs, bs], box: [x0, y0, x1, y1] });
    }
  }
  if (!comps.length) return { labels: new Int32Array(n), instances: [] };

  // Step 2: merge components with near-identical mean colors that sit close together.
  const parent = comps.map((_, i) => i);
  const find = (a) => {
    while (parent[a] !== a) {
      parent[a] = parent[parent[a]];
      a = parent[a];
    }
    return a;
  };
  const means = comps.map((c) => c.sum.map((s) => s / c.count));
  const boxArea = (b) => (b[2] - b[0] + 1) * (b[3] - b[1] + 1);
  for (let i = 0; i < comps.length; i++) {
    for (let j = i + 1; j < comps.length; j++) {
      const d2 = (means[i][0] - means[j][0]) ** 2 + (means[i][1] - means[j][1]) ** 2 + (means[i][2] - means[j][2]) ** 2;
      if (d2 > mergeTol * mergeTol) continue;
      const a = comps[i].box;
      const b = comps[j].box;
      const comb = (Math.max(a[2], b[2]) - Math.min(a[0], b[0]) + 1) * (Math.max(a[3], b[3]) - Math.min(a[1], b[1]) + 1);
      if (comb <= mergeBoxFactor * (boxArea(a) + boxArea(b))) {
        const ri = find(i);
        const rj = find(j);
        if (ri !== rj) parent[Math.max(ri, rj)] = Math.min(ri, rj);
      }
    }
  }
  const groups = new Map();
  comps.forEach((c, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, { count: 0, sum: [0, 0, 0], box: [w, h, 0, 0], members: [] });
    const g = groups.get(root);
    g.count += c.count;
    for (let k = 0; k < 3; k++) g.sum[k] += c.sum[k];
    g.box = [Math.min(g.box[0], c.box[0]), Math.min(g.box[1], c.box[1]), Math.max(g.box[2], c.box[2]), Math.max(g.box[3], c.box[3])];
    g.members.push(i + 1);
  });
  const finals = [...groups.values()].filter((g) => g.count >= minArea);

  // Step 3: every non-background pixel goes to the nearest instance color within its band.
  const band = Math.max(1, Math.round((bandPct / 100) * Math.hypot(w, h)));
  const out = new Int32Array(n);
  const best = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const [r, g, b] = rgb(i);
    best[i] = r * r + g * g + b * b;
  }
  const memberToFinal = new Map();
  finals.forEach((g, k) => g.members.forEach((m) => memberToFinal.set(m, k + 1)));
  finals.forEach((g, k) => {
    const mean = g.sum.map((s) => s / g.count);
    const id = k + 1;
    const [bx0, by0, bx1, by1] = g.box;
    for (let y = Math.max(0, by0 - band); y <= Math.min(h - 1, by1 + band); y++) {
      for (let x = Math.max(0, bx0 - band); x <= Math.min(w - 1, bx1 + band); x++) {
        const i = y * w + x;
        // Only pixels inside or within `band` of this instance's seed region qualify.
        let near = memberToFinal.get(labels[i]) === id;
        for (let dy = -band; !near && dy <= band; dy++) {
          for (let dx = -band; dx <= band; dx++) {
            const yy = y + dy;
            const xx = x + dx;
            if (yy >= 0 && yy < h && xx >= 0 && xx < w && memberToFinal.get(labels[yy * w + xx]) === id) {
              near = true;
              break;
            }
          }
        }
        if (!near) continue;
        const [r, gg, b] = rgb(i);
        const d = (r - mean[0]) ** 2 + (gg - mean[1]) ** 2 + (b - mean[2]) ** 2;
        if (d < best[i]) {
          best[i] = d;
          out[i] = id;
        }
      }
    }
  });

  // Largest first, like the cookbook.
  const stats = finals.map((g, k) => ({ id: k + 1, color: g.sum.map((s) => Math.round(s / g.count)), area: 0, box: [w, h, 0, 0] }));
  for (let i = 0; i < n; i++) {
    const id = out[i];
    if (!id) continue;
    const s = stats[id - 1];
    s.area++;
    const y = (i / w) | 0;
    const x = i - y * w;
    s.box = [Math.min(s.box[0], x), Math.min(s.box[1], y), Math.max(s.box[2], x), Math.max(s.box[3], y)];
  }
  const order = stats.filter((s) => s.area > 0).sort((a, b) => b.area - a.area);
  const remap = new Int32Array(stats.length + 1);
  order.forEach((s, k) => {
    remap[s.id] = k + 1;
    s.id = k + 1;
  });
  for (let i = 0; i < n; i++) out[i] = remap[out[i]];
  return { labels: out, instances: order };
}

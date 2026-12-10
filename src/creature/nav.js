// Navigation over the room's surfaces, seen as a grid in image space.
//
// Each cell holds a 3D point on the "background" layer (the room with the
// furniture removed), so the spider can walk on floors, walls and ceilings,
// including the parts hidden behind furniture. For every cell we also know
// how much of a spider-sized body would be visible from the camera there.
import * as THREE from "three";
import { normalsFromDepth, sampleNearest, sampleGrid } from "../perception/geometry.js";

const NEIGHBORS = [
  [-1, 0], [1, 0], [0, -1], [0, 1],
  [-1, -1], [1, -1], [-1, 1], [1, 1],
];
// Index of the opposite direction for each neighbor.
const REVERSE = [1, 0, 3, 2, 7, 6, 5, 4];

class MinHeap {
  constructor() {
    this.items = [];
  }
  push(id, f) {
    const a = this.items;
    a.push([id, f]);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][1] <= a[i][1]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.items;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l][1] < a[m][1]) m = l;
        if (r < a.length && a[r][1] < a[m][1]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
  get size() {
    return this.items.length;
  }
}

export class NavGrid {
  constructor({ cam, navW, navH, bgDepth, visDepth, workW, workH, labels, hidingMask, radius, height, blocked = null }) {
    Object.assign(this, { cam, navW, navH, bgDepth, visDepth, workW, workH, labels, hidingMask, radius, height });
    const n = navW * navH;
    const { P, N } = normalsFromDepth(bgDepth, navW, navH, cam);
    this.P = P;
    this.N = N;
    this.walk = new Uint8Array(n);
    for (let i = 0; i < n; i++) this.walk[i] = bgDepth[i] > 0.15 && bgDepth[i] < 25 && !(blocked && blocked[i]) ? 1 : 0;

    // Which of the 8 neighbours can be stepped to (no jumps across depth gaps).
    this.edges = new Uint8Array(n);
    const pi = new THREE.Vector3(), pj = new THREE.Vector3(), ray = new THREE.Vector3();
    for (let y = 0; y < navH; y++) {
      for (let x = 0; x < navW; x++) {
        const i = y * navW + x;
        if (!this.walk[i]) continue;
        pi.fromArray(P, i * 3);
        ray.copy(pi).normalize();
        NEIGHBORS.forEach(([dx, dy], k) => {
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= navW || yy >= navH) return;
          const j = yy * navW + xx;
          if (!this.walk[j]) return;
          pj.fromArray(P, j * 3);
          const z = (bgDepth[i] + bgDepth[j]) / 2;
          const footprint = (z * 2 * cam.tanX) / navW * (k >= 4 ? Math.SQRT2 : 1);
          const nDot = N[i * 3] * N[j * 3] + N[i * 3 + 1] * N[j * 3 + 1] + N[i * 3 + 2] * N[j * 3 + 2];
          const facing = Math.abs(N[i * 3] * ray.x + N[i * 3 + 1] * ray.y + N[i * 3 + 2] * ray.z);
          const maxStep = (2.4 * footprint) / Math.max(facing, 0.18);
          if (pi.distanceTo(pj) < maxStep && nDot > -0.2) this.edges[i] |= 1 << k;
        });
      }
    }
    // Make every step reversible (the facing test above is one-sided).
    for (let i = 0; i < n; i++) {
      const x = i % navW;
      const y = (i / navW) | 0;
      for (let k = 0; k < 8; k++) {
        if (!(this.edges[i] & (1 << k))) continue;
        const j = (y + NEIGHBORS[k][1]) * navW + x + NEIGHBORS[k][0];
        this.edges[j] |= 1 << REVERSE[k];
      }
    }

    // Keep the largest connected region; stray islands are unreachable.
    this.region = new Int32Array(n).fill(-1);
    let best = -1, bestSize = 0, regionId = 0;
    const stack = [];
    for (let s = 0; s < n; s++) {
      if (!this.walk[s] || this.region[s] >= 0) continue;
      let size = 0;
      stack.push(s);
      this.region[s] = regionId;
      while (stack.length) {
        const i = stack.pop();
        size++;
        for (const j of this.neighbors(i)) {
          if (this.region[j] < 0) {
            this.region[j] = regionId;
            stack.push(j);
          }
        }
      }
      if (size > bestSize) [best, bestSize] = [regionId, size];
      regionId++;
    }
    this.mainRegion = best;

    // Exposure, what object hides each cell, and whether it is a "nook".
    this.exposure = new Float32Array(n);
    this.behind = new Int32Array(n);
    this.nook = new Uint8Array(n);
    this.C = new Float32Array(n * 3);
    const c = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      if (!this.walk[i]) continue;
      this.bodyCenter(i, c);
      c.toArray(this.C, i * 3);
      this.exposure[i] = this.visibleFraction(c);
      const { u, v } = cam.project(c);
      this.behind[i] = this.exposure[i] < 0.5 ? sampleNearest(labels, workW, workH, u, v) : 0;
      const uv = this.uvOf(i);
      this.nook[i] = hidingMask ? sampleNearest(hidingMask, workW, workH, uv.u, uv.v) : 0;
    }

    // Hiding spots: fully out of sight, with a spot to peek from nearby. Spiders are
    // thigmotactic: they hide pressed into a crevice against something, not on a far wall
    // behind an object with open air between, so she must be right up against what hides her.
    this.hidingCells = [];
    this.peekOf = new Map();
    const body = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      if (this.region[i] !== this.mainRegion || this.exposure[i] > 0) continue;
      if (this.gapBehindFront(body.fromArray(this.C, i * 3)) > 0.85) continue;
      // Best peek spot: about half of her showing (eyes over the edge), close by.
      const peek = this.bestNearby(i, 10, (j, steps) =>
        this.exposure[j] < 0.2 || this.exposure[j] > 0.85 ? -Infinity : -Math.abs(this.exposure[j] - 0.55) - steps * 0.02,
      );
      if (peek >= 0) {
        this.hidingCells.push(i);
        this.peekOf.set(i, peek);
      }
    }
    // Rooms without anything to hide behind: fall back to the "nooks" the model marked.
    this.nookCells = [];
    for (let i = 0; i < n; i++) {
      if (this.region[i] === this.mainRegion && this.nook[i] && this.exposure[i] > 0) this.nookCells.push(i);
    }
  }

  uvOf(i) {
    const x = i % this.navW;
    const y = (i / this.navW) | 0;
    return { u: (x + 0.5) / this.navW, v: (y + 0.5) / this.navH };
  }

  cellAt(u, v) {
    const x = Math.min(Math.max(Math.floor(u * this.navW), 0), this.navW - 1);
    const y = Math.min(Math.max(Math.floor(v * this.navH), 0), this.navH - 1);
    return y * this.navW + x;
  }

  *neighbors(i) {
    const e = this.edges[i];
    if (!e) return;
    const x = i % this.navW;
    const y = (i / this.navW) | 0;
    for (let k = 0; k < 8; k++) {
      if (e & (1 << k)) yield (y + NEIGHBORS[k][1]) * this.navW + x + NEIGHBORS[k][0];
    }
  }

  point(i, out = new THREE.Vector3()) {
    return out.fromArray(this.P, i * 3);
  }

  normal(i, out = new THREE.Vector3()) {
    return out.fromArray(this.N, i * 3);
  }

  bodyCenter(i, out = new THREE.Vector3()) {
    return this.point(i, out).addScaledVector(this.normal(i, new THREE.Vector3()), this.height);
  }

  /** Bilinear surface point + normal at continuous image coords. */
  surfaceAt(u, v, outP, outN) {
    const fx = Math.min(Math.max(u * this.navW - 0.5, 0), this.navW - 1);
    const fy = Math.min(Math.max(v * this.navH - 0.5, 0), this.navH - 1);
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const x1 = Math.min(x0 + 1, this.navW - 1), y1 = Math.min(y0 + 1, this.navH - 1);
    const tx = fx - x0, ty = fy - y0;
    const w = [(1 - tx) * (1 - ty), tx * (1 - ty), (1 - tx) * ty, tx * ty];
    const ids = [y0 * this.navW + x0, y0 * this.navW + x1, y1 * this.navW + x0, y1 * this.navW + x1];
    outP.set(0, 0, 0);
    outN.set(0, 0, 0);
    ids.forEach((id, k) => {
      outP.x += this.P[id * 3] * w[k];
      outP.y += this.P[id * 3 + 1] * w[k];
      outP.z += this.P[id * 3 + 2] * w[k];
      outN.x += this.N[id * 3] * w[k];
      outN.y += this.N[id * 3 + 1] * w[k];
      outN.z += this.N[id * 3 + 2] * w[k];
    });
    outN.normalize();
  }

  /**
   * Fraction (0..1) of a spider-sized body at `center` the camera can see:
   * sample points around the body are compared with the photo's depth.
   */
  visibleFraction(center) {
    const r = this.radius * 0.9;
    const pts = [
      [0, 0, 0], [r, 0, 0], [-r, 0, 0], [0, r, 0], [0, -r * 0.6, 0],
    ];
    const toCam = center.clone().negate().normalize();
    let seen = 0;
    const p = new THREE.Vector3();
    for (const [dx, dy] of pts) {
      p.set(center.x + dx, center.y + dy, center.z).addScaledVector(toCam, r * 0.6);
      const proj = this.cam.project(p);
      if (proj.u < 0 || proj.u > 1 || proj.v < 0 || proj.v > 1 || proj.z <= 0) continue;
      const d = sampleNearest(this.visDepth, this.workW, this.workH, proj.u, proj.v);
      if (proj.z <= d + 0.02 + 0.01 * proj.z) seen++;
    }
    return seen / pts.length;
  }

  /** Depth of the nearest visible surface at (u, v), in meters. */
  frontDepthAt(u, v) {
    return sampleNearest(this.visDepth, this.workW, this.workH, u, v);
  }

  /**
   * How far `p` sits behind whatever the camera sees in front of it (0 if it's in view).
   * Furniture is rarely more than ~0.8 m deep, so a small gap means "against the object";
   * a big gap means there's open air between her and it.
   */
  gapBehindFront(p) {
    const q = this.cam.project(p);
    if (q.u < 0 || q.u > 1 || q.v < 0 || q.v > 1) return 0;
    return Math.max(0, q.z - this.frontDepthAt(q.u, q.v));
  }

  /**
   * Does light from `from` actually reach `to`?
   *
   * Clips the 3D ray to the camera frustum first (so rays starting near the camera
   * plane don't waste steps off-screen) and marches at ~1-pixel screen spacing.
   * A crossing from in-front of the visible depth sheet to behind it blocks the ray
   * UNLESS the ray stepped laterally across a foreground silhouette jump while
   * already deeper than that foreground surface (matching the torn shadowMesh).
   */
  lightReaches(from, to) {
    // Clip segment P(t) = from + t*(to - from), t in [0, 1], to z >= 0.08 and u,v in [0, 1].
    const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
    const z0 = -from.z, z1 = -to.z, dZ = z1 - z0;
    let tMin = 0, tMax = 1;
    const clip = (num, den) => {
      // Keep points satisfying num + den * t >= 0
      if (Math.abs(den) < 1e-9) return num >= 0;
      const t = -num / den;
      if (den > 0) { if (t > tMin) tMin = t; }
      else { if (t < tMax) tMax = t; }
      return tMin <= tMax;
    };
    const tx = this.cam.tanX, ty = this.cam.tanY;
    if (!clip(z0 - 0.08, dZ)) return true;
    if (!clip(z0 * tx + from.x, dZ * tx + dx)) return true;
    if (!clip(z0 * tx - from.x, dZ * tx - dx)) return true;
    if (!clip(z0 * ty + from.y, dZ * ty + dy)) return true;
    if (!clip(z0 * ty - from.y, dZ * ty - dy)) return true;
    if (tMax <= tMin + 1e-5) return true;

    const s = (this._s ||= new THREE.Vector3());
    s.set(from.x + dx * tMin, from.y + dy * tMin, from.z + dz * tMin);
    const a = this.cam.project(s);
    s.set(from.x + dx * tMax, from.y + dy * tMax, from.z + dz * tMax);
    const b = this.cam.project(s);
    const pixels = Math.hypot((b.u - a.u) * this.workW, (b.v - a.v) * this.workH);
    const dist3 = Math.hypot(dx, dy, dz) * (tMax - tMin);
    const steps = Math.min(320, Math.max(24, Math.ceil(Math.max(pixels / 1.1, dist3 / 0.025))));

    let prevBehind = false;
    let prevZ = 0;
    let prevZr = 0;
    let hasPrev = false;
    for (let i = 1; i < steps; i++) {
      const t = tMin + ((tMax - tMin) * i) / steps;
      s.set(from.x + dx * t, from.y + dy * t, from.z + dz * t);
      const q = this.cam.project(s);
      if (q.z <= 0.08 || q.u < 0 || q.u > 1 || q.v < 0 || q.v > 1) {
        hasPrev = false;
        continue;
      }
      const zb = sampleGrid(this.bgDepth, this.navW, this.navH, q.u, q.v);
      if (q.z > zb * 1.02 + 0.04) return false; // dipped behind a wall / floor
      const zr = this.frontDepthAt(q.u, q.v);
      const behind = q.z > zr * 1.012 + 0.025;
      if (behind && hasPrev && !prevBehind) {
        // Only allowed if we stepped laterally across a foreground silhouette jump
        // while the ray was ALREADY deeper than that foreground surface.
        const jumpedToFront = zr < prevZr * 0.96;
        const alreadyPast = prevZ > zr * 1.012 + 0.025;
        if (!(jumpedToFront && alreadyPast)) return false;
      } else if (behind && !hasPrev && tMin === 0) {
        // Started directly inside/behind an object surface.
        return false;
      }
      prevBehind = behind;
      prevZ = q.z;
      prevZr = zr;
      hasPrev = true;
    }
    return true;
  }

  /** Is there a depth edge (an object's outline) right around (u, v)? */
  isSilhouette(u, v) {
    const W = this.workW, H = this.workH;
    const x = Math.round(u * W - 0.5), y = Math.round(v * H - 0.5);
    const at = (xx, yy) => this.visDepth[Math.min(H - 1, Math.max(0, yy)) * W + Math.min(W - 1, Math.max(0, xx))];
    const z = at(x, y);
    let jump = 0;
    for (const [dx, dy] of [[3, 0], [-3, 0], [0, 3], [0, -3], [2, 2], [-2, -2], [2, -2], [-2, 2]]) jump = Math.max(jump, Math.abs(at(x + dx, y + dy) - z) / z);
    return jump > 0.08;
  }

  /** Breadth-first search for the nearest cell matching `test`, within `maxSteps`. */
  findNearby(start, maxSteps, test) {
    const seen = new Set([start]);
    let frontier = [start];
    for (let step = 0; step < maxSteps && frontier.length; step++) {
      const next = [];
      for (const i of frontier) {
        for (const j of this.neighbors(i)) {
          if (seen.has(j)) continue;
          if (test(j)) return j;
          seen.add(j);
          next.push(j);
        }
      }
      frontier = next;
    }
    return -1;
  }

  /** Highest-scoring cell within `maxSteps` (score -Infinity = not allowed); -1 if none. */
  bestNearby(start, maxSteps, score) {
    const seen = new Set([start]);
    let frontier = [start];
    let best = -1;
    let bestScore = -Infinity;
    for (let step = 1; step <= maxSteps && frontier.length; step++) {
      const next = [];
      for (const i of frontier) {
        for (const j of this.neighbors(i)) {
          if (seen.has(j)) continue;
          seen.add(j);
          next.push(j);
          const s = score(j, step);
          if (s > bestScore) [best, bestScore] = [j, s];
        }
      }
      frontier = next;
    }
    return best;
  }

  /** A* over surface distance. `penalty` is an optional Float32Array cost multiplier per cell. */
  findPath(start, goal, penalty = null, maxExpand = 40000) {
    if (start === goal) return [goal];
    const n = this.navW * this.navH;
    const g = new Float32Array(n).fill(Infinity);
    const came = new Int32Array(n).fill(-1);
    const closed = new Uint8Array(n);
    const P = this.P;
    const gx = P[goal * 3], gy = P[goal * 3 + 1], gz = P[goal * 3 + 2];
    const h = (i) => Math.hypot(P[i * 3] - gx, P[i * 3 + 1] - gy, P[i * 3 + 2] - gz);
    const open = new MinHeap();
    g[start] = 0;
    open.push(start, h(start));
    let expanded = 0;
    while (open.size && expanded < maxExpand) {
      const [i] = open.pop();
      if (closed[i]) continue;
      closed[i] = 1;
      expanded++;
      if (i === goal) break;
      for (const j of this.neighbors(i)) {
        if (closed[j]) continue;
        const d = Math.hypot(P[i * 3] - P[j * 3], P[i * 3 + 1] - P[j * 3 + 1], P[i * 3 + 2] - P[j * 3 + 2]);
        const ng = g[i] + d * (1 + (penalty ? penalty[j] : 0));
        if (ng < g[j]) {
          g[j] = ng;
          came[j] = i;
          open.push(j, ng + h(j));
        }
      }
    }
    return came[goal] < 0 ? null : this.trace(came, goal);
  }

  /** Dijkstra from `start` to every reachable cell (for picking escape routes). */
  costsFrom(start, penalty = null, maxCost = Infinity) {
    const n = this.navW * this.navH;
    const g = new Float32Array(n).fill(Infinity);
    const came = new Int32Array(n).fill(-1);
    const closed = new Uint8Array(n);
    const P = this.P;
    const open = new MinHeap();
    g[start] = 0;
    open.push(start, 0);
    while (open.size) {
      const [i, f] = open.pop();
      if (closed[i]) continue;
      closed[i] = 1;
      if (f > maxCost) break;
      for (const j of this.neighbors(i)) {
        if (closed[j]) continue;
        const d = Math.hypot(P[i * 3] - P[j * 3], P[i * 3 + 1] - P[j * 3 + 1], P[i * 3 + 2] - P[j * 3 + 2]);
        const ng = g[i] + d * (1 + (penalty ? penalty[j] : 0));
        if (ng < g[j]) {
          g[j] = ng;
          came[j] = i;
          open.push(j, ng);
        }
      }
    }
    return { g, came };
  }

  trace(came, goal) {
    const path = [goal];
    for (let i = goal; came[i] >= 0; i = came[i]) path.push(came[i]);
    return path.reverse();
  }
}

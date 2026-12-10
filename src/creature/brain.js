// Itsy's behavior: hide, peek, sneak between hiding spots, panic in the light.
import * as THREE from "three";

/** Chaikin smoothing so grid paths read as natural curves. */
function smoothUv(points, passes = 2) {
  let pts = points;
  for (let p = 0; p < passes; p++) {
    if (pts.length < 3) return pts;
    const next = [pts[0]];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      next.push({ u: a.u * 0.75 + b.u * 0.25, v: a.v * 0.75 + b.v * 0.25 });
      next.push({ u: a.u * 0.25 + b.u * 0.75, v: a.v * 0.25 + b.v * 0.75 });
    }
    next.push(pts[pts.length - 1]);
    pts = next;
  }
  return pts;
}

const SECTORS_X = 6;
const SECTORS_Y = 4;

export class Brain {
  constructor({ spider, nav, cam, audio, round = 1 }) {
    Object.assign(this, { spider, nav, cam, audio, round });
    // Smaller spiders are relatively quicker (more body lengths per second).
    const scale = Math.sqrt(spider.r / 0.1);
    this.walkSpeed = 0.3 * scale;
    // Once spotted she sprints: roughly a third of the screen per second, faster each round.
    this.runSpeed = (2.3 + 0.14 * (round - 1)) * scale;
    this.state = "hide";
    this.stateTime = 0;
    this.u = 0.5;
    this.v = 0.5;
    this.path = null;
    this.pathPts = null;
    this.pathLen = 0;
    this.progress = 0;
    this.speed = 0;
    this.home = -1;
    this.peekTimer = 3 + Math.random() * 3;
    this.wanderTimer = 5 + Math.random() * 4;
    this.hiddenFor = 0;
    this.exposure = 0;
    this.lit = 0;
    this.heading = new THREE.Vector3(0, 0, 1);
    this.lookAt = null;
    this.recent = [];
    this.sectorVisits = new Float32Array(SECTORS_X * SECTORS_Y);
    this.objectVisits = new Map();
    this.caught = false;
    this.events = [];
    this._p = new THREE.Vector3();
    this._n = new THREE.Vector3();
    this._c = new THREE.Vector3();
  }

  sectorOf(u, v) {
    const sx = Math.min(SECTORS_X - 1, Math.max(0, Math.floor(u * SECTORS_X)));
    const sy = Math.min(SECTORS_Y - 1, Math.max(0, Math.floor(v * SECTORS_Y)));
    return sy * SECTORS_X + sx;
  }

  /** Record a hiding spot so she explores different parts of the room instead of ping-ponging. */
  recordVisit(cell) {
    if (cell < 0) return;
    const { u, v } = this.nav.uvOf(cell);
    const behind = this.nav.behind[cell] || 0;
    // Gently decay older visit counts so explored areas eventually become viable again.
    for (let i = 0; i < this.sectorVisits.length; i++) this.sectorVisits[i] *= 0.88;
    this.sectorVisits[this.sectorOf(u, v)] += 1;
    for (const [id, count] of this.objectVisits) {
      const next = count * 0.85;
      if (next < 0.05) this.objectVisits.delete(id);
      else this.objectVisits.set(id, next);
    }
    if (behind > 0) this.objectVisits.set(behind, (this.objectVisits.get(behind) || 0) + 1);
    this.recent = [{ cell, u, v, behind }, ...this.recent].slice(0, 10);
  }

  /** Pick an opening hiding spot and drop Itsy there. */
  spawn() {
    const nav = this.nav;
    const pool = nav.hidingCells.length ? nav.hidingCells : nav.nookCells;
    let cell = pool.length ? pool[Math.floor(Math.random() * pool.length)] : -1;
    if (cell < 0) {
      for (let i = 0; i < nav.walk.length; i++) if (nav.region[i] === nav.mainRegion) cell = i;
    }
    this.home = cell;
    this.recordVisit(cell);
    const { u, v } = nav.uvOf(cell);
    this.u = u;
    this.v = v;
    this.place(0);
    this.spider.resetFeet();
    this.setState("hide");
  }

  setState(s) {
    this.state = s;
    this.stateTime = 0;
  }

  /** Current body center + where it sits on the surface. */
  place(dt) {
    const nav = this.nav;
    nav.surfaceAt(this.u, this.v, this._p, this._n);
    let heading = this.heading;
    if (this.lookAt && this.speed < 0.01) {
      heading = this._c.subVectors(this.lookAt, this._p);
    }
    this.spider.setPose(this._p, this._n, heading, dt, this.state === "flee" ? 16 : 9);
  }

  /** Route to a cell; returns false if unreachable. */
  goTo(cell, speed, penalty = null) {
    const start = this.nav.cellAt(this.u, this.v);
    const path = this.nav.findPath(start, cell, penalty);
    return path ? this.follow(path, speed) : false;
  }

  follow(path, speed) {
    if (!path || path.length < 2) return false;
    const pts = smoothUv([{ u: this.u, v: this.v }, ...path.slice(1).map((i) => this.nav.uvOf(i))]);
    const P = new THREE.Vector3(), N = new THREE.Vector3(), prev = new THREE.Vector3();
    let len = 0;
    const cum = [0];
    pts.forEach((p, k) => {
      this.nav.surfaceAt(p.u, p.v, P, N);
      if (k) len += P.distanceTo(prev);
      cum[k] = len;
      prev.copy(P);
    });
    this.pathPts = pts;
    this.pathCum = cum;
    this.pathLen = len;
    this.progress = 0;
    this.speed = speed;
    this.target = path[path.length - 1];
    return true;
  }

  /** Per-cell route penalties: avoid the beam, prefer staying out of sight. */
  penalties(flash, exposureWeight = 0.6) {
    const nav = this.nav;
    const n = nav.walk.length;
    const pen = new Float32Array(n);
    const c = new THREE.Vector3();
    for (let j = 0; j < n; j++) {
      if (!nav.walk[j]) continue;
      c.fromArray(nav.C, j * 3);
      const lit = flash.on ? flash.coneFactor(c, 1.3) : 0;
      pen[j] = (lit > 0.05 ? 30 * lit : 0) + exposureWeight * nav.exposure[j];
      if (this.lamps?.length) for (const l of this.lamps) if (l.litCells?.[j]) pen[j] += 20;
    }
    return pen;
  }

  /** Is a switched-on lamp shining on `p` (close enough, and nothing in the way)? */
  lampLitAt(p) {
    if (!this.lamps?.length) return false;
    for (const l of this.lamps) if (p.distanceToSquared(l.pos) < l.r * l.r && this.nav.lightReaches(l.pos, p)) return true;
    return false;
  }

  /** Is she right up against whatever hides her (behind furniture, among leaves), not across open air? */
  inContact(center) {
    return this.nav.gapBehindFront(center) < 0.85;
  }

  /** Choose a fresh hiding spot away from the flashlight and recent stops, and go there. */
  flee(flash, urgent = true, speedOverride = null) {
    const nav = this.nav;
    const pool = nav.hidingCells.length ? nav.hidingCells : nav.nookCells;
    if (!pool.length) return false;
    const start = nav.cellAt(this.u, this.v);
    const { g, came } = nav.costsFrom(start, this.penalties(flash));
    const away = flash?.on ? flash.beamUv : { u: this.u, v: this.v };
    const here = nav.uvOf(start);
    const curBehind = this.recent[0]?.behind || 0;
    const prevBehind = this.recent[1]?.behind || 0;

    const scorePool = (minDist) => {
      const scored = [];
      for (const cell of pool) {
        if (!Number.isFinite(g[cell])) continue;
        const p = nav.uvOf(cell);
        const distHere = Math.hypot(p.u - here.u, p.v - here.v);
        if (distHere < minDist) continue;
        const fromBeam = Math.hypot(p.u - away.u, (p.v - away.v) * 0.85);
        // Saturate escape distance so she gets safely clear of the beam without always
        // snapping to the same two extreme opposite corners of the room.
        const escape = urgent
          ? Math.min(fromBeam, 0.52) * 1.65
          : Math.min(fromBeam, 0.38) * 1.1 + Math.min(distHere, 0.5) * 0.55;

        // Strong anti-backtrack / anti-ping-pong penalty across recent hiding zones.
        let recentPen = 0;
        for (let idx = 0; idx < this.recent.length; idx++) {
          const r = this.recent[idx];
          const d = Math.hypot(p.u - r.u, p.v - r.v);
          if (d >= 0.28) continue;
          const t = 1 - d / 0.28;
          const w = idx === 0 ? 2.6 : idx === 1 ? 2.2 : 1.5 / (1 + idx * 0.55);
          recentPen += w * t * t;
        }

        // Encourage moving to different pieces of furniture and unexplored room sectors.
        const behind = nav.behind[cell] || 0;
        let objPen = 0;
        if (behind > 0) {
          if (behind === curBehind) objPen += 1.4;
          else if (behind === prevBehind) objPen += 1.1;
          objPen += (this.objectVisits.get(behind) || 0) * 0.65;
        }
        const novelty = 1.2 / (1 + this.sectorVisits[this.sectorOf(p.u, p.v)]);

        let lampPen = 0;
        if (this.lamps?.length) {
          for (const l of this.lamps) if (l.litCells?.[cell]) { lampPen = 2.5; break; }
        }
        const pathPen = (urgent ? 0.045 : 0.035) * g[cell];
        const score = escape + novelty - pathPen - recentPen - objPen - lampPen;
        scored.push({ cell, u: p.u, v: p.v, behind, score });
      }
      return scored;
    };

    let scored = scorePool(0.14);
    if (!scored.length) scored = scorePool(0.06);
    if (!scored.length) return false;
    scored.sort((a, b) => b.score - a.score);

    // Pick spatially distinct top candidates so large furniture doesn't dominate by cell count,
    // then softmax-sample among them for natural, unpredictable variety.
    const top = [];
    for (const cand of scored) {
      const tooClose = top.some((t) => Math.hypot(t.u - cand.u, t.v - cand.v) < 0.15);
      if (tooClose) continue;
      top.push(cand);
      if (top.length >= 6) break;
    }
    const temp = urgent ? 0.35 : 0.45;
    const maxScore = top[0].score;
    let totalW = 0;
    const weights = top.map((c) => {
      const w = Math.exp((c.score - maxScore) / temp);
      totalW += w;
      return w;
    });
    let r = Math.random() * totalW;
    let chosen = top[0];
    for (let i = 0; i < top.length; i++) {
      r -= weights[i];
      if (r <= 0) { chosen = top[i]; break; }
    }

    const moveSpeed = speedOverride ?? (urgent ? this.runSpeed : this.walkSpeed);
    if (!this.follow(nav.trace(came, chosen.cell), moveSpeed)) return false;
    this.home = chosen.cell;
    this.hiddenFor = 0;
    this.returningHome = false;
    this.recordVisit(chosen.cell);
    return true;
  }

  /**
   * Player knocked at `point` (on object `objectId`, or 0 for a wall/floor).
   *
   * Knocks go through things: if she's behind the spot you knocked (as seen from where
   * you stand), she bolts, however deep the furniture is. Close but not on her, she
   * flinches and whatever she's hiding behind twitches right where she is, so the next
   * knock can land. `touching` = she's behind / on the very object that was knocked.
   */
  knock(objectId, { touching = false, point = null } = {}) {
    if (this.caught || this.state === "startled" || this.state === "flee" || !point) return "none";
    const center = this.spider.center(this._c);
    const cell = this.nav.cellAt(this.u, this.v);
    // Physically: a knock travels through the object you hit, so it reaches her fully only if
    // she's on it or pressed against it (behind it, but not across open air). Then what
    // matters is how far along the object, sideways from where you knocked, she is.
    const ray = (this._ray ||= new THREE.Vector3()).copy(point).normalize();
    const along = center.dot(ray);
    const lateral = Math.sqrt(Math.max(0, center.lengthSq() - along * along));
    const onKnocked = touching && this.inContact(center);
    let strength;
    if (onKnocked) {
      // Fades to nothing 1.2 m along the object; within ~30 cm of her it flushes her out.
      strength = Math.max(0, 1 - lateral / 1.2);
    } else {
      // Not on the knocked thing: only what carries through the floor or wall she's on.
      const onFloor = this.nav.N[cell * 3 + 1] > 0.7;
      const reach = onFloor ? 1.1 : 0.6;
      strength = 0.8 * Math.max(0, 1 - center.distanceTo(point) / reach);
    }
    if (strength < 0.12) return "none";
    this.spider.hop(0.25 + 0.5 * strength);
    if (strength >= 0.75) {
      // Rattled right where she's sitting: she scurries to another spot.
      this.audio?.squeak(this.pan());
      this.events.push("startled");
      if (this.flee({ on: false }, true)) {
        this.setState("flee");
        return "flushed";
      }
      return "flinch";
    }
    // A near miss: she startles in place, and the thing she's behind twitches where she is.
    this.spider.face.set("nervous");
    this.jumpy = 1.2;
    // She jolts; if she's pressed against what hides her, it twitches there.
    const hideId = this.nav.behind[cell];
    if (this.exposure < 0.6 && hideId > 0 && this.inContact(center)) this.onRustle?.(hideId, this.u, this.v, 0.5 + 0.5 * strength);
    return "flinch";
  }

  /** Forced peek with a giggle: the hint system. */
  hint() {
    // Whatever she's hiding behind twitches, so nobody stays stuck for long.
    const behind = this.nav.behind[this.nav.cellAt(this.u, this.v)];
    if (this.exposure < 0.6 && behind > 0 && this.inContact(this.spider.center(this._c))) this.onRustle?.(behind, this.u, this.v, 0.8);
    if (this.state === "hide" && this.nav.peekOf.has(this.home)) {
      this.giggleOnPeek = true;
      this.peekTimer = 0;
    } else {
      this.audio?.giggle(this.pan());
      this.spider.face.giggle = 0.8;
    }
  }

  pan() {
    const { u } = this.cam.project(this.spider.center(this._c));
    return Math.max(-1, Math.min(1, (u - 0.5) * 2));
  }

  /** Screen position + radius (normalized) for click hit-testing. */
  screenCircle() {
    const c = this.spider.center(new THREE.Vector3());
    const p = this.cam.project(c);
    const edge = this.cam.project(c.clone().add(new THREE.Vector3(this.spider.r * 2.2, 0, 0)));
    return { u: p.u, v: p.v, r: Math.abs(edge.u - p.u) };
  }

  catchIt() {
    this.caught = true;
    this.path = null;
    this.pathPts = null;
    this.speed = 0;
    this.spider.hop();
    this.setState("caught");
  }

  update(dt, flash, cameraPos) {
    this.stateTime += dt;
    const spider = this.spider;
    const face = spider.face;

    // Move along the current path.
    if (this.pathPts) {
      this.progress = Math.min(this.progress + this.speed * dt, this.pathLen);
      const cum = this.pathCum;
      let k = 1;
      while (k < cum.length - 1 && cum[k] < this.progress) k++;
      const seg = Math.max(cum[k] - cum[k - 1], 1e-6);
      const f = Math.min(Math.max((this.progress - cum[k - 1]) / seg, 0), 1);
      const a = this.pathPts[k - 1];
      const b = this.pathPts[k];
      const nu = a.u + (b.u - a.u) * f;
      const nv = a.v + (b.v - a.v) * f;
      const P0 = new THREE.Vector3(), P1 = new THREE.Vector3(), N = new THREE.Vector3();
      this.nav.surfaceAt(this.u, this.v, P0, N);
      this.nav.surfaceAt(nu, nv, P1, N);
      if (P1.distanceToSquared(P0) > 1e-10) this.heading.subVectors(P1, P0).normalize();
      this.u = nu;
      this.v = nv;
      if (this.progress >= this.pathLen - 1e-4) {
        this.pathPts = null;
        this.speed = 0;
        this.arrived = true;
      }
    }

    const center = spider.center(this._c);
    this.exposure = this.nav.visibleFraction(center);

    // Clues for cluttered rooms: whatever she scurries behind twitches and rustles,
    // and when the beam comes close to her hiding place she trembles and so does it.
    this.rustleT = (this.rustleT || 0) - dt;
    const behind = this.nav.behind[this.nav.cellAt(this.u, this.v)];
    if (behind > 0 && this.exposure < 0.6 && !this.caught && this.rustleT <= 0 && this.inContact(center)) {
      if (this.pathPts && this.speed > 0.05) {
        this.onRustle?.(behind, this.u, this.v, Math.min(1, 0.4 + this.speed / this.runSpeed));
        this.rustleT = 0.18 + Math.random() * 0.1;
      } else if (flash.on && this.state === "hide" && flash.coneFactor(center, 2.6) > 0.12) {
        this.onRustle?.(behind, this.u, this.v, 0.45);
        this.spider.face.set("nervous");
        this.rustleT = 0.6 + Math.random() * 0.5;
      }
    }
    // Light on her, physically: inside the beam and not shadowed by anything between the
    // flashlight and her (whether or not the camera can see her). Shine into a gap from
    // the side and she'll feel it.
    const cone = flash.on ? flash.coneFactor(center) : 0;
    this.lit = cone > 0.02 && this.nav.lightReaches(flash.position, center) ? cone : 0;
    if (this.lampLitAt(center)) this.lit = Math.max(this.lit, 0.5);
    const beamNear = flash.on && this.exposure > 0.15 ? flash.coneFactor(center, 2.0) : 0;

    // Eyes: look at the flashlight when it is near, at the player when peeking.
    this.lookAt = null;
    if (this.state === "caught" || this.state === "peek") this.lookAt = cameraPos;
    else if (beamNear > 0.05 || this.lit > 0) this.lookAt = flash.position;
    this.aimPupils(this.lookAt || cameraPos, dt);

    switch (this.state) {
      case "hide": {
        if (this.lit > 0.03) return this.startle();
        face.set(this.jumpy > 0 ? "nervous" : this.hiddenFor > 22 ? "sleepy" : "sneaky");
        this.jumpy = Math.max(0, (this.jumpy || 0) - dt);
        this.hiddenFor += dt;
        this.peekTimer -= dt;
        this.wanderTimer -= dt;
        const beamFar = !flash.on || flash.beamDistance(center) > 0.35;
        // Never camp in one spot for too long: relocate once wanderTimer expires when safe,
        // or force a quicker sneak away if she's overdue even with the beam nearby.
        const overdue = this.wanderTimer <= -3.5;
        const wantsWander = (this.wanderTimer <= 0 && beamFar) || overdue;
        if (wantsWander && !this.giggleOnPeek) {
          const speed = overdue && !beamFar ? this.walkSpeed * 1.8 : this.walkSpeed;
          if (this.flee(flash, false, speed)) this.setState("relocate");
          this.wanderTimer = 6 + Math.random() * 4;
        } else if (this.peekTimer <= 0 && (beamFar || this.giggleOnPeek)) {
          const peek = this.nav.peekOf.get(this.home);
          if (peek !== undefined && this.goTo(peek, this.walkSpeed * 0.8)) {
            this.setState("peek");
            this.arrived = false;
            this.peekHold = 2.4 + Math.random() * 1.8;
            if (this.giggleOnPeek) this.audio?.giggle(this.pan());
          }
          this.giggleOnPeek = false;
          this.peekTimer = 4 + Math.random() * 5 - Math.min(this.round, 4) * 0.4;
        }
        break;
      }
      case "peek": {
        face.set("curious");
        this.wanderTimer -= dt;
        if (this.lit > 0.03) return this.startle();
        if (beamNear > 0.2) {
          face.set("nervous");
          if (this.stateTime > 0.4) this.retreat();
        }
        if (this.arrived && this.stateTime > this.peekHold) this.retreat();
        break;
      }
      case "relocate": {
        face.set("sneaky");
        if (this.lit > 0.03) return this.startle();
        if (beamNear > 0.3) {
          face.set("nervous");
          this.speed = this.runSpeed;
        }
        if (!this.pathPts) this.settle();
        break;
      }
      case "startled": {
        face.set("scared");
        this.speed = 0;
        this.pathPts = null;
        // A split-second flinch (your only easy chance to click her), then she's gone.
        if (this.stateTime > Math.max(0.15, 0.28 - 0.03 * this.round)) {
          if (this.flee(flash, true)) this.setState("flee");
          else this.setState("hide");
        }
        break;
      }
      case "flee": {
        face.set(this.lit > 0.2 ? "squint" : this.stateTime < 0.7 ? "scared" : "nervous");
        if (!this.pathPts) this.settle();
        break;
      }
      case "caught": {
        face.set(this.stateTime < 1.2 ? "shy" : "happy");
        spider.waving = this.stateTime > 0.9 && this.stateTime < 3.2;
        spider.dancing = this.stateTime > 3.2;
        break;
      }
    }

    this.place(dt);
    this.updateShine(flash);
  }

  retreat() {
    this.returningHome = true;
    if (this.goTo(this.home, this.walkSpeed * 1.4)) this.setState("relocate");
    else {
      this.returningHome = false;
      this.setState("hide");
    }
  }

  settle() {
    this.setState("hide");
    if (!this.returningHome) {
      this.hiddenFor = 0;
      this.wanderTimer = 6 + Math.random() * 4;
    }
    this.returningHome = false;
    this.peekTimer = 2.5 + Math.random() * 3;
  }

  startle() {
    this.spider.hop();
    this.audio?.squeak(this.pan());
    this.setState("startled");
    this.events.push("startled");
  }

  aimPupils(target, dt) {
    const spider = this.spider;
    const local = spider.body.worldToLocal(target.clone()).normalize();
    const tilt = spider.faceTilt;
    const faceUp = new THREE.Vector3(0, Math.cos(tilt), -Math.sin(tilt));
    const lx = Math.max(-1, Math.min(1, local.x * 1.6));
    const ly = Math.max(-1, Math.min(1, -local.dot(faceUp) * 1.6));
    spider.face.lookTarget.x = lx;
    spider.face.lookTarget.y = ly;
  }

  /** Her toon highlight and rim follow the light that physically reaches her. Eyes never glow. */
  updateShine(flash) {
    const spider = this.spider;
    const center = spider.center(this._c);
    const cone = flash.on && this.exposure > 0 ? flash.coneFactor(center, 1.35) : 0;
    let lightPos = flash.position;
    let amount = cone > 0.01 && this.nav.lightReaches(flash.position, center) ? cone : 0;
    if (this.lamps?.length && this.exposure > 0) {
      for (const l of this.lamps) {
        const d2 = center.distanceToSquared(l.pos);
        if (d2 < l.r * l.r && this.nav.lightReaches(l.pos, center)) {
          const lampAmt = Math.min(1, 0.9 / (0.4 + d2 * 0.4));
          if (lampAmt > amount) {
            amount = lampAmt;
            lightPos = l.pos;
          }
        }
      }
    }
    spider.setLight(lightPos, amount);
    spider.setShine(0);
  }
}

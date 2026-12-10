import * as THREE from "three";
import { rasterize, decodeDepth, decodeNormals, decodeInstances, decodeBinary, despikeDepth, metersToRgb } from "./perception/decode.js";
import { PhotoCamera, estimateFov, smoothDepth, backgroundDepth, downsample, sampleNearest, solidifyObjects } from "./perception/geometry.js";
import { Room } from "./scene/room.js";
import { Flashlight } from "./scene/flashlight.js";
import { Spider } from "./creature/spider.js";
import { NavGrid } from "./creature/nav.js";
import { Brain } from "./creature/brain.js";
import { Audio } from "./game/audio.js";
import { buildTestRoom } from "./test/testRoom.js";

const $ = (s) => document.querySelector(s);
// Exposed for the dev scripts in scripts/ and tests/ (portraits, smoke tests).
window.__THREE = THREE;
const params = new URLSearchParams(location.search);
const audio = new Audio();
const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
const SPIDER_RADIUS = 0.04; // meters
const LAMP_UNLOCK = 60; // seconds of searching before you may switch a lamp on
const LAMP_COOLDOWN = 25; // seconds between lamps
const LAMP_REACH = 2.2; // meters a switched-on lamp lights up well enough to spot her
const LEVELS = { easy: 0, medium: 1, hard: 2 };
const ease = (a, b, t) => clamp((t - a) / (b - a), 0, 1);

// ---------------------------------------------------------------------------
// Perception: decode the five images into everything the game needs.
// ---------------------------------------------------------------------------

function findLamps(image, W, H, depth, cam, photo) {
  const empty = { labels: null, list: [] };
  if (!image) return empty;
  const { labels } = decodeInstances(rasterize(image, W, H));
  const px = rasterize(photo, W, H, { smooth: true }).data;
  const lum = (i) => 0.2126 * px[i * 4] + 0.7152 * px[i * 4 + 1] + 0.0722 * px[i * 4 + 2];
  const acc = new Map();
  for (let i = 0; i < W * H; i++) {
    const l = labels[i];
    if (!l) continue;
    let a = acc.get(l);
    if (!a) acc.set(l, (a = { n: 0, idx: [] }));
    a.n++;
    a.idx.push(i);
  }
  // The bulb is where the fixture is brightest in the photo (the shade, not the pole):
  // average the brightest third of its pixels.
  for (const a of acc.values()) {
    const sorted = a.idx.map((i) => [lum(i), i]).sort((p, q) => q[0] - p[0]);
    const top = sorted.slice(0, Math.max(6, Math.ceil(sorted.length / 3)));
    a.x = 0;
    a.y = 0;
    a.ds = [];
    for (const [, i] of top) {
      a.x += i % W;
      a.y += Math.floor(i / W);
      a.ds.push(depth[i]);
    }
    a.x /= top.length / a.n;
    a.y /= top.length / a.n;
  }
  const keep = new Int32Array(W * H);
  const list = [];
  for (const [l, a] of acc) {
    if (a.n < 25) continue; // specks
    a.ds.sort((p, q) => p - q);
    const u = (a.x / a.n + 0.5) / W;
    const v = (a.y / a.n + 0.5) / H;
    const z = a.ds[Math.floor(a.ds.length * 0.3)];
    // The bulb sits inside the fixture, a few centimeters in front of its visible surface.
    const pos = cam.unproject(u, v, Math.max(0.3, z - 0.06));
    list.push({ id: list.length + 1, label: l, u, v, pos, pixels: a.n, on: false });
  }
  const byLabel = new Map(list.map((x) => [x.label, x.id]));
  for (let i = 0; i < W * H; i++) keep[i] = byLabel.get(labels[i]) || 0;
  return { labels: keep, list };
}

function analyze(src) {
  const t0 = performance.now();
  const aspect = src.photo.width / src.photo.height;
  const W = Math.min(768, src.photo.width);
  const H = Math.round(W / aspect);

  // Depth: nearest-neighbor resize (blending would invent false depths), then decode
  // with impulse-only despiking so thin bars, spindles and stems are preserved intact.
  const rawDepth = despikeDepth(decodeDepth(rasterize(src.depth, W, H)), W, H);
  const { normals, valid } = decodeNormals(rasterize(src.normals, W, H));
  const { labels, instances } = src.objects
    ? decodeInstances(rasterize(src.objects, W, H))
    : { labels: new Int32Array(W * H), instances: [] };
  const hiding = src.hiding ? decodeBinary(rasterize(src.hiding, W, H, { smooth: true })) : null;

  // The lens: whichever field of view makes depth-derived normals match the model's normals.
  const hfov = estimateFov(rawDepth, normals, valid, W, H);
  const cam = new PhotoCamera(W, H, hfov);
  // Edge-preserving tangent-plane smoothing removes 8-bit depth quantization stairsteps
  // without softening silhouettes or corners, giving clean shadow geometry and smooth walking.
  const depth = smoothDepth(rawDepth, labels, normals, W, H, cam);

  // Walkable surfaces, with the furniture removed so she can sneak behind it.
  const navW = 128;
  const navH = Math.max(16, Math.round((navW * H) / W));
  const visNav = downsample(depth, W, H, navW, navH);
  const objFrac = downsample(Float32Array.from(labels, (l) => (l > 0 ? 1 : 0)), W, H, navW, navH);
  const objMask = Uint8Array.from(objFrac, (f) => (f > 0.25 ? 1 : 0));
  const filled = backgroundDepth(visNav, objMask, navW, navH).bg;

  const sorted = Float32Array.from(depth).sort();
  const minDepth = Math.max(0.25, sorted[Math.floor(sorted.length * 0.002)] || 0.5);
  const maxDepth = Math.min(35, sorted[Math.floor(sorted.length * 0.998)] || 12);
  const medianDepth = sorted[Math.floor(sorted.length / 2)];
  // Same real size in every room (Nano Banana 3's depth is metric). Only in a very deep
  // uploaded room (a hall, a barn) does she grow a little so she doesn't shrink to a few pixels.
  const r = Math.max(SPIDER_RADIUS, medianDepth * 0.009);
  // Flat objects become floor; solid ones only hide her near their edges.
  const labelsNav = new Int32Array(navW * navH);
  for (let y = 0; y < navH; y++) for (let x = 0; x < navW; x++) labelsNav[y * navW + x] = sampleNearest(labels, W, H, (x + 0.5) / navW, (y + 0.5) / navH);
  const solid = solidifyObjects({ bg: filled, vis: visNav, labelsNav, w: navW, h: navH, cam, radius: r, visWork: depth, labelsWork: labels, workW: W, workH: H });
  const bg = solid.bg;
  const nav = new NavGrid({
    cam, navW, navH, bgDepth: bg, visDepth: depth, workW: W, workH: H,
    labels, hidingMask: hiding, radius: r, height: 0.75 * r, blocked: solid.blocked,
  });

  const photoW = Math.min(2048, src.photo.width);
  const photo = rasterize(src.photo, photoW, Math.round(photoW / aspect), { smooth: true }).canvas;
  const info = {
    hfovDeg: +THREE.MathUtils.radToDeg(hfov).toFixed(1),
    medianDepth: +medianDepth.toFixed(2),
    objects: instances.length,
    flatObjects: solid.flatCount,
    solidObjects: solid.solidCount,
    hidingSpots: nav.hidingCells.length,
    nooks: nav.nookCells.length,
    radius: +r.toFixed(3),
    ms: Math.round(performance.now() - t0),
  };
  console.info("[hide-and-seek] scene analyzed", info);
  // Switchable lights: one per light fixture Nano Banana 3 outlined, placed in 3D at its pixels' depth.
  const lamps = findLamps(src.lights, W, H, depth, cam, src.photo);
  info.lamps = lamps.list.length;
  return { W, H, depth, normals, labels, instances, hiding, cam, nav, r, minDepth, maxDepth, photo, src, info, lamps, bgNav: { depth: bg, w: navW, h: navH } };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const canvas = $("#view");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;

let game = null;

function fitStage() {
  const aspect = game ? game.data.W / game.data.H : 16 / 9;
  const w = Math.min(innerWidth, innerHeight * aspect);
  const h = w / aspect;
  renderer.setSize(Math.round(w), Math.round(h));
}
addEventListener("resize", fitStage);

const MOON = new THREE.Color(0.55, 0.64, 1.0);
// How much of the room you can still make out with the lights off (1 = lights on).
const DARK = 0.012;
const WHITE = new THREE.Color(1, 1, 1);
const HINTS = [
  "Watch for leaves and things that twitch, then knock right there.",
  "The instant the light touches her, she runs. Be ready to click.",
  "Listen: the giggle comes from her side of the room.",
  "She peeks out when the light is far away.",
];

// The reveal: a quick plain look at the photo, then one layer every couple of seconds.
const REVEAL = { lead: 0.4, beat: 2.4, sweep: 0.8, fade: 0.35 };

function revealBeats(data) {
  const n = data.instances.length;
  const beats = [
    { key: "depth", kind: "sweep", title: "Depth", text: "Distance to everything, in meters", legend: () => depthLegend(data) },
    { key: "normals", kind: "sweep", title: "Surfaces", text: "Which way each surface faces", legend: normalsLegend },
    { key: "objects", kind: "fade", title: "Objects", text: "Each one found and outlined", legend: () => el("span", "legend legend-count", `${n}`) },
  ];
  if (data.hiding) beats.push({ key: "hiding", kind: "fade", title: "Hiding spots", text: "Where a small spider could hide", legend: () => el("span", "legend legend-hide") });
  if (data.src.empty) beats.push({ key: "empty", kind: "sweep", title: "Behind the furniture", text: "Everything removed, the room painted in", legend: () => el("span", "legend") });
  return beats;
}

function el(tag, cls, html = "") {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.innerHTML = html;
  return e;
}

/** The depth colormap as a small bar, with this room's near and far distances. */
function depthLegend(data) {
  const sorted = Float32Array.from(data.depth).filter((d) => d > 0).sort();
  const near = sorted[Math.floor(sorted.length * 0.02)] || 0.5;
  const far = sorted[Math.floor(sorted.length * 0.98)] || 5;
  const stops = Array.from({ length: 10 }, (_, i) => {
    const [r, g, b] = metersToRgb(near + ((far - near) * i) / 9);
    return `rgb(${Math.round(r * 255)} ${Math.round(g * 255)} ${Math.round(b * 255)}) ${((i / 9) * 100).toFixed(1)}%`;
  });
  const wrap = el("span", "legend legend-depth", `<i></i>${near.toFixed(1)}–${far.toFixed(1)} m`);
  wrap.firstChild.style.background = `linear-gradient(90deg, ${stops.join(", ")})`;
  return wrap;
}

/** A tiny ball painted with the normal-map colors (each color is a direction). */
function normalsLegend() {
  const c = document.createElement("canvas");
  const n = 48;
  c.width = c.height = n;
  const ctx = c.getContext("2d");
  const img = ctx.createImageData(n, n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const nx = ((x + 0.5) / n) * 2 - 1;
      const ny = 1 - ((y + 0.5) / n) * 2;
      const rr = nx * nx + ny * ny;
      if (rr > 1) continue;
      const nz = Math.sqrt(1 - rr);
      const a = clamp((1 - Math.sqrt(rr)) * n * 0.5, 0, 1);
      img.data.set([((1 - nx) / 2) * 255, ((1 + ny) / 2) * 255, ((1 + nz) / 2) * 255, a * 255], (y * n + x) * 4);
    }
  }
  ctx.putImageData(img, 0, 0);
  const wrap = el("span", "legend legend-normals");
  wrap.append(c);
  return wrap;
}

class Game {
  constructor(data, name, { reveal = false } = {}) {
    this.data = data;
    this.name = name;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x050407);
    this.camera = new THREE.PerspectiveCamera(data.cam.vfovDeg, data.W / data.H, 0.02, 200);
    this.room = new Room({
      photo: data.photo,
      normalsImage: data.src.normals,
      depthImage: data.src.depth,
      depth: data.depth,
      normals: data.normals,
      labels: data.labels,
      instanceCount: data.instances.length,
      cam: data.cam,
      workW: data.W,
      workH: data.H,
      empty: data.src.empty || null,
      bg: data.bgNav,
      hiding: data.hiding,
      lampLabels: data.lamps.labels,
    });
    this.scene.add(this.room.group);
    this.ambient = new THREE.AmbientLight(0xffffff, Math.PI);
    this.scene.add(this.ambient);
    this.flash = new Flashlight(this.scene, data.cam, (u, v) => sampleNearest(data.depth, data.W, data.H, u, v), {
      minDepth: data.minDepth,
      maxDepth: data.maxDepth,
    });
    this.flash.viewportHeight = () => renderer.domElement.height;
    this.round = 1;
    this.found = 0;
    this.lights = 1;
    this.hintIndex = 0;
    this.spawnSpider();
    // The layer-by-layer reveal of what Nano Banana 3 saw is opt-in ("See how it works").
    // Normally you get a moment to look around with the lights on, then they go out.
    this.setPhase(reveal ? "intro" : "preview");
  }

  spawnSpider() {
    if (this.spider) this.scene.remove(this.spider.object);
    this.spider = new Spider(this.data.r);
    this.scene.add(this.spider.object);
    this.brain = new Brain({ spider: this.spider, nav: this.data.nav, cam: this.data.cam, audio, round: this.round });
    this.brain.lamps = this.data.lamps.list.filter((l) => l.on).map((l) => ({ pos: l.pos, r: LAMP_REACH, litCells: l.litCells }));
    this.brain.onRustle = (id, u, v, amount) => {
      const d = sampleNearest(this.data.depth, this.data.W, this.data.H, u, v);
      this.room.rustle(id, u, v, clamp(0.22 / (2 * d * this.data.cam.tanX), 0.015, 0.1), amount);
      if (this.phase === "play") audio.rustle(this.brain.pan(), amount);
    };
    this.spider.onStep = () => {
      if (this.brain.speed > 0.15 && this.phase === "play") audio.tick(this.brain.pan(), this.brain.speed);
    };
    this.brain.spawn();
  }

  setPhase(p) {
    if (this.phase === "intro" && p !== "intro") this.endReveal();
    this.phase = p;
    this.t = 0;
    this.lightsStart = this.lights;
    if (p === "intro") this.beginReveal();
  }

  // -------------------------------------------------------------------------
  // "What Nano Banana 3 sees": each of its five images, one at a time.
  // -------------------------------------------------------------------------

  beginReveal() {
    this.beats = revealBeats(this.data);
    this.revealIndex = -1;
    this.spider.object.visible = false; // no spoilers
    document.body.classList.add("revealing");
    $("#reveal-dots").innerHTML = this.beats.map(() => "<span><i></i></span>").join("");
    for (const id of ["#reveal", "#reveal-top", "#reveal-skip"]) $(id).hidden = false;
    requestAnimationFrame(() => document.body.classList.add("reveal-on"));
  }

  endReveal() {
    const U = this.room.uniforms;
    for (const k of ["uOverlayDepth", "uOverlayNormal", "uOutlineAll", "uOverlayHide", "uOverlayEmpty", "uSweepDepth", "uSweepNormal", "uSweepEmpty", "uDim"]) U[k].value = 0;
    U.uOutlineProg.value = 1;
    this.spider.object.visible = true;
    document.body.classList.remove("revealing", "reveal-on");
    for (const id of ["#reveal", "#reveal-top", "#reveal-skip"]) $(id).hidden = true;
  }

  skipReveal() {
    if (this.phase === "intro") this.setPhase("lightsout");
  }

  revealFrame(t) {
    const U = this.room.uniforms;
    const beats = this.beats;
    const on = { depth: 0, normals: 0, objects: 0, hiding: 0, empty: 0 };
    const sweep = { depth: 0, normals: 0, empty: 0 };
    const end = REVEAL.lead + beats.length * REVEAL.beat;
    beats.forEach((b, j) => {
      const s = REVEAL.lead + j * REVEAL.beat;
      const e = s + REVEAL.beat;
      const next = beats[j + 1];
      let v;
      if (b.kind === "sweep") {
        sweep[b.key] = ease(s, s + REVEAL.sweep, t);
        v = t >= s ? 1 : 0;
      } else v = ease(s, s + REVEAL.fade, t);
      if (next) {
        // A sweep paints over this layer; a fade crossfades with it.
        if (next.kind === "sweep") v = t >= e + REVEAL.sweep ? 0 : v;
        else v *= 1 - ease(e, e + REVEAL.fade, t);
      } else if (b.kind === "sweep") {
        // The last layer rolls back up to the photo.
        sweep[b.key] = Math.min(sweep[b.key], 1 - ease(end, end + 0.6, t));
        if (t > end + 0.6) v = 0;
      } else v *= 1 - ease(end, end + 0.4, t);
      on[b.key] = v;
    });
    U.uOverlayDepth.value = on.depth;
    U.uSweepDepth.value = sweep.depth;
    U.uOverlayNormal.value = on.normals;
    U.uSweepNormal.value = sweep.normals;
    U.uOutlineAll.value = on.objects;
    U.uOverlayHide.value = on.hiding;
    U.uOverlayEmpty.value = on.empty;
    U.uSweepEmpty.value = sweep.empty;
    U.uDim.value = Math.max(0.6 * on.objects, 0.78 * on.hiding);
    const ob = beats.findIndex((b) => b.key === "objects");
    const os = REVEAL.lead + ob * REVEAL.beat;
    U.uOutlineProg.value = ease(os + 0.05, os + 1.3, t);

    // Caption + progress dots.
    const i = clamp(Math.floor((t - REVEAL.lead + 0.15) / REVEAL.beat), 0, beats.length - 1);
    if (i !== this.revealIndex) {
      this.revealIndex = i;
      const b = beats[i];
      const copy = $("#reveal-copy");
      copy.classList.remove("swap");
      void copy.offsetWidth;
      copy.classList.add("swap");
      $("#reveal-step").textContent = `Step ${i + 1} of ${beats.length}`;
      $("#reveal-title").textContent = b.title;
      $("#reveal-text").textContent = b.text;
      $("#reveal-legend").replaceChildren(b.legend());
      document.querySelectorAll("#reveal-dots span").forEach((d, j) => {
        d.classList.toggle("done", j < i);
        d.classList.toggle("current", j === i);
      });
    }
    const cur = document.querySelectorAll("#reveal-dots i")[i];
    if (cur) cur.style.transform = `scaleX(${ease(REVEAL.lead + i * REVEAL.beat, REVEAL.lead + (i + 1) * REVEAL.beat, t).toFixed(3)})`;
    if (t > end) document.body.classList.remove("reveal-on");
    if (t >= end + 0.7) this.setPhase("lightsout");
  }

  setLights(level) {
    this.lights = level;
    const tint = WHITE.clone().lerp(MOON, 1 - clamp((level - DARK) / 0.6, 0, 1));
    this.room.setAmbient(level, tint, 1 - clamp((level - DARK) / (0.45 - DARK), 0, 1));
    this.ambient.intensity = level * Math.PI;
    this.ambient.color.copy(tint);
  }

  start() {
    this.elapsed = 0;
    this.nextHint = 16;
    this.resetLamps();
    $("#timer").textContent = "0.0";
    $("#round").textContent = `Round ${this.round}`;
  }

  /** Pointer in normalized image coordinates. */
  pointer(u, v) {
    this.flash.setPointer(u, v);
  }

  /** True if (u, v) is on Itsy and she can be seen. */
  hitsSpider(u, v) {
    const hit = this.brain.screenCircle();
    const aspect = this.data.H / this.data.W;
    const d = Math.hypot(u - hit.u, (v - hit.v) * aspect);
    return d < Math.max(hit.r * 1.15, 0.02) && this.brain.exposure > 0.15;
  }

  // -------------------------------------------------------------------------
  // Lamps: after a minute of searching you may switch one on, then wait for the next.
  // -------------------------------------------------------------------------

  resetLamps() {
    for (const lamp of this.data.lamps.list) {
      lamp.on = false;
      this.room.setLampOn(lamp.id, false);
      if (lamp.light) {
        this.scene.remove(lamp.light);
        lamp.light.dispose?.();
        lamp.light = null;
      }
    }
    this.brain.lamps = [];
    this.lampReadyAt = LAMP_UNLOCK;
    this.lampWasReady = false;
    this.lampHintT = 0;
    this.updateLampChip();
  }

  get lampsLeft() {
    return this.data.lamps.list.filter((l) => !l.on).length;
  }

  switchOn(lamp) {
    lamp.on = true;
    this.room.setLampOn(lamp.id, true);
    const light = new THREE.PointLight(0xffd29a, 0, 0, 2);
    light.position.copy(lamp.pos);
    light.castShadow = true;
    light.shadow.mapSize.set(1024, 1024);
    // Switched-on fixture geometry is discarded in shadowMesh's customDistanceMaterial,
    // so near can stay tight for crisp shadows on nearby furniture and walls.
    light.shadow.camera.near = 0.14;
    light.shadow.camera.far = Math.min(28, this.data.maxDepth + 4);
    light.shadow.bias = -0.0004;
    light.shadow.normalBias = 0.008;
    light.shadow.radius = 2.5;
    this.scene.add(light);
    lamp.light = light;
    lamp.t = 0;
    if (!lamp.litCells) {
      const nav = this.data.nav;
      const c = new THREE.Vector3();
      lamp.litCells = new Uint8Array(nav.walk.length);
      for (let j = 0; j < nav.walk.length; j++) {
        if (!nav.walk[j]) continue;
        c.fromArray(nav.C, j * 3);
        if (c.distanceTo(lamp.pos) < LAMP_REACH && nav.lightReaches(lamp.pos, c)) lamp.litCells[j] = 1;
      }
    }
    this.brain.lamps = this.data.lamps.list.filter((l) => l.on).map((l) => ({ pos: l.pos, r: LAMP_REACH, litCells: l.litCells }));
    this.lampReadyAt = this.elapsed + LAMP_COOLDOWN;
    this.lampWasReady = false;
    this.lampHintT = 0;
    this.room.uniforms.uLampHint.value = 0;
    audio.click();
    hideHint();
    this.updateLampChip();
  }

  updateLamps(dt) {
    for (const lamp of this.data.lamps.list) {
      if (!lamp.light) continue;
      // Warm up with a little flicker, like an old bulb.
      lamp.t += dt;
      const k = lamp.t < 0.35 ? [0.3, 0.9, 0.2, 1][Math.floor(lamp.t / 0.09)] ?? 1 : 1;
      lamp.light.intensity = 3.2 * k;
    }
    if (this.phase !== "play" || !this.lampsLeft) return;
    const ready = this.elapsed >= this.lampReadyAt;
    if (ready && !this.lampWasReady) {
      this.lampWasReady = true;
      this.lampHintT = 3.5;
      setHint(this.data.lamps.list.some((l) => l.on) ? "Another lamp is ready. Click one to switch it on." : "Lamps unlocked: click a lamp to switch it on.", 4500);
    }
    this.lampHintT = Math.max(0, this.lampHintT - dt);
    this.room.uniforms.uLampHint.value = this.lampHintT > 0 ? Math.min(1, this.lampHintT) * (0.6 + 0.4 * Math.sin(this.t * 6)) : 0;
    this.updateLampChip();
  }

  updateLampChip() {
    const chip = $("#lamp-chip");
    const has = this.data.lamps.list.length > 0;
    chip.hidden = !has;
    if (!has) return;
    const left = this.lampsLeft;
    const wait = Math.max(0, Math.ceil(this.lampReadyAt - (this.elapsed || 0)));
    const state = !left ? "done" : wait > 0 ? "wait" : "ready";
    chip.dataset.state = state;
    const text = state === "done" ? "All on" : state === "ready" ? "Lamp ready" : `${Math.floor(wait / 60)}:${String(wait % 60).padStart(2, "0")}`;
    if (chip.lastText !== text) {
      chip.lastText = text;
      $("#lamp-text").textContent = text;
    }
    const total = this.data.lamps.list.some((l) => l.on) ? LAMP_COOLDOWN : LAMP_UNLOCK;
    chip.style.setProperty("--p", state === "wait" ? (1 - (this.lampReadyAt - this.elapsed) / total).toFixed(3) : 1);
  }

  click(u, v) {
    if (this.phase !== "play") return;
    if (this.hitsSpider(u, v)) return this.win();
    // A light fixture: switch it on if a lamp is available.
    const lampId = this.room.lampAt(u, v);
    const lamp = lampId ? this.data.lamps.list[lampId - 1] : null;
    if (lamp && !lamp.on) {
      if (this.elapsed >= this.lampReadyAt) return this.switchOn(lamp);
      const wait = Math.ceil(this.lampReadyAt - this.elapsed);
      toast(this.data.lamps.list.some((l) => l.on) ? `Next lamp in ${wait}s` : `Lamps unlock in ${wait}s`);
    }
    // Knock on whatever is there: furniture wobbles locally (about 45 cm around the spot);
    // walls and floors just thud.
    const id = this.room.objectAt(u, v);
    const d = sampleNearest(this.data.depth, this.data.W, this.data.H, u, v);
    if (id > 0) this.room.knock(id, u, v, clamp(0.45 / (2 * d * this.data.cam.tanX), 0.03, 0.2));
    audio.knock((u - 0.5) * 2);
    const b = this.brain;
    // "Touching" = the knocked object is what's in front of her (at her feet or her body).
    const sc = b.screenCircle();
    const touching = id > 0 && (this.room.objectAt(b.u, b.v) === id || this.room.objectAt(sc.u, sc.v) === id);
    const result = b.knock(id, { touching, point: this.data.cam.unproject(u, v, d) });
    if (result === "flushed") toast("Something scurried");
    else if (result === "flinch") toast("Something stirred nearby");
    else if (Math.random() < 0.4) toast(["Nothing there", "Just dust", "Silence"][Math.floor(Math.random() * 3)]);
  }

  win() {
    this.found++;
    this.brain.catchIt();
    audio.win();
    this.setPhase("won");
    hideHint();
    const time = this.elapsed;
    // Stars: quick finds earn more. Best time is remembered per room.
    const stars = time <= 30 ? 3 : time <= 60 ? 2 : 1;
    const key = `hs-best:${this.name}`;
    let best = null;
    try {
      best = Number(localStorage.getItem(key)) || null;
      if (!best || time < best) localStorage.setItem(key, String(time));
    } catch {}
    const newBest = !best || time < best;
    $("#win-time").innerHTML = `${time.toFixed(1)}<small>s</small>`;
    $("#win-best").textContent = `${(newBest ? time : best).toFixed(1)}s`;
    $("#win-round").textContent = String(this.round);
    $("#win-note").textContent = newBest && best ? "New best time" : stars === 3 ? "Sharp eyes." : stars === 2 ? "Nice find." : "Got her in the end.";
    document.querySelectorAll("#stars .star").forEach((el, i) => {
      el.classList.remove("on");
      el.style.animationDelay = `${0.45 + i * 0.18}s`;
      if (i < stars) requestAnimationFrame(() => el.classList.add("on"));
    });
    hearts(this);
  }

  again() {
    $("#win").hidden = true;
    this.round++;
    this.setPhase("lightsout");
  }

  update(dt) {
    this.t += dt;
    const t = this.t;
    const U = this.room.uniforms;
    switch (this.phase) {
      case "intro": {
        this.setLights(1);
        this.revealFrame(t);
        break;
      }
      case "preview": {
        this.setLights(1);
        if (t === dt) setHint("Take a good look around. Lights out in a moment…", 2400);
        if (t >= 2.2) this.setPhase("lightsout");
        break;
      }
      case "lightsout": {
        if (t === dt) {
          audio.clunk();
          setHint("Lights out…");
        }
        // A dying-bulb flicker, then darkness.
        const seq = [[0, 0.35], [0.1, 0.85], [0.17, 0.15], [0.24, 0.5], [0.3, 0]];
        let level = 0;
        for (const [at, l] of seq) if (t >= at) level = l;
        this.setLights(Math.max(DARK, level * this.lightsStart));
        if (this.round > 1 && t > 0.45 && !this.respawned) {
          this.spawnSpider();
          this.respawned = true;
        }
        if (t > 0.9) {
          this.respawned = false;
          this.flash.on = true;
          audio.click();
          this.start();
          setHint("Itsy is hiding somewhere in this room. Find her!");
          this.setPhase("play");
        }
        break;
      }
      case "play": {
        this.elapsed += dt;
        $("#timer").textContent = this.elapsed.toFixed(1);
        if (this.t > 4 && this.elapsed >= this.nextHint) {
          this.brain.hint();
          setHint(HINTS[this.hintIndex++ % HINTS.length]);
          this.nextHint = this.elapsed + 14;
        }
        break;
      }
      case "won": {
        this.setLights(DARK + (0.7 - DARK) * ease(0.2, 1.8, t));
        if (t > 1.9 && $("#win").hidden) {
          $("#win").hidden = false;
          $("#stage").classList.add("menu");
        }
        break;
      }
    }

    this.flash.update(dt);
    this.room.setFlashlight(this.flash);
    this.brain.update(dt, this.flash, this.camera.position);
    this.updateLamps(dt);
    this.spider.update(dt);
    this.room.update(dt);
    for (const e of this.brain.events.splice(0)) if (e === "startled") bubble(this, "!");
  }

  render() {
    renderer.render(this.scene, this.camera);
  }

  dispose() {
    if (this.phase === "intro") this.endReveal();
    this.scene.traverse((o) => {
      o.geometry?.dispose?.();
      if (o.material) [].concat(o.material).forEach((m) => m.dispose());
    });
  }
}

// ---------------------------------------------------------------------------
// Little screen effects and UI helpers
// ---------------------------------------------------------------------------

function screenOf(g) {
  const c = g.spider.center(new THREE.Vector3()).add(new THREE.Vector3(0, g.spider.r * 1.6, 0));
  const p = g.data.cam.project(c);
  const rect = canvas.getBoundingClientRect();
  return { x: rect.left + p.u * rect.width, y: rect.top + p.v * rect.height };
}

function bubble(g, text) {
  const { x, y } = screenOf(g);
  const el = document.createElement("div");
  el.className = "bubble";
  el.textContent = text;
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  $("#fx").append(el);
  setTimeout(() => el.remove(), 1000);
}

function hearts(g) {
  for (let i = 0; i < 7; i++) {
    setTimeout(() => {
      const { x, y } = screenOf(g);
      const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      el.setAttribute("class", "heart");
      el.innerHTML = '<use href="#i-heart" />';
      el.style.color = ["#ffc977", "#f3ede4"][i % 2];
      el.style.left = `${x + (Math.random() - 0.5) * 80}px`;
      el.style.top = `${y + (Math.random() - 0.5) * 30}px`;
      $("#fx").append(el);
      setTimeout(() => el.remove(), 1700);
    }, 250 + i * 220);
  }
}

let toastTimer = 0;
function toast(text, ms = 1400) {
  const el = $("#toast");
  el.textContent = text;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), ms);
}

let hintTimer = 0;
function setHint(text, ms = 4500) {
  const el = $("#hint-text");
  if (el.textContent === text) return;
  el.textContent = text;
  const pill = $("#hint");
  pill.hidden = false;
  requestAnimationFrame(() => pill.classList.add("show"));
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => pill.classList.remove("show"), ms);
}

function hideHint() {
  clearTimeout(hintTimer);
  $("#hint").classList.remove("show");
  $("#hint-text").textContent = "";
}

function showScreen(id) {
  for (const s of ["#title", "#scan", "#win"]) $(s).hidden = s !== id;
  const playing = id === null;
  if (!playing && game?.phase === "intro") game.endReveal();
  $("#hud").hidden = !playing;
  if (!playing) hideHint();
  if (id === "#title") refreshBestTimes();
  $("#stage").classList.toggle("menu", !playing);
}

// ---------------------------------------------------------------------------
// Loading rooms
// ---------------------------------------------------------------------------

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Could not load ${url}`));
    img.src = url;
  });
}

async function startRoom(sources, name, opts = {}) {
  const data = analyze(sources);
  if (game) game.dispose();
  game = new Game(data, name, { reveal: Boolean(opts.reveal) });
  window.__hs = { game, THREE, renderer };
  $("#room-name").textContent = name;
  fitStage();
  showScreen(null);
}

async function playTestRoom(opts = {}) {
  showScreen(null);
  setHint("Building the test bedroom…");
  await new Promise((r) => setTimeout(r, 30));
  await startRoom(buildTestRoom(), "Test bedroom", opts);
}

let loadingRoom = false;

async function playBuiltIn(room, opts = {}) {
  if (loadingRoom) return; // a second click while the images download
  loadingRoom = true;
  toast("Loading room…", 120000);
  try {
    await loadBuiltIn(room, opts);
  } finally {
    loadingRoom = false;
    $("#toast").classList.remove("show");
  }
}

async function loadBuiltIn(room, opts) {
  const base = `/rooms/${room.slug}`;
  const [photo, depth, normals, objects, hiding, empty, lights] = await Promise.all(
    [room.photo || "photo.png", "depth.png", "normals.png", "objects.png", "hiding.png", "empty.jpg", "lights.png"].map((f) => loadImage(`${base}/${f}`).catch(() => null)),
  );
  await startRoom({ photo, depth, normals, objects, hiding, empty, lights }, room.name, opts);
}

const SUPPORTED = { "1:1": 1, "2:3": 2 / 3, "3:2": 3 / 2, "3:4": 3 / 4, "4:3": 4 / 3, "4:5": 4 / 5, "5:4": 5 / 4, "9:16": 9 / 16, "16:9": 16 / 9, "21:9": 21 / 9 };

/** Crop to the nearest aspect ratio the model supports so every map lines up with the photo. */
function preparePhoto(img) {
  const a = img.naturalWidth / img.naturalHeight;
  const [ratio, value] = Object.entries(SUPPORTED).sort((p, q) => Math.abs(Math.log(p[1] / a)) - Math.abs(Math.log(q[1] / a)))[0];
  let sw = img.naturalWidth, sh = img.naturalHeight;
  if (a > value) sw = Math.round(sh * value);
  else sh = Math.round(sw / value);
  const scale = Math.min(1, 1536 / Math.max(sw, sh));
  const c = document.createElement("canvas");
  c.width = Math.round(sw * scale);
  c.height = Math.round(sh * scale);
  c.getContext("2d").drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, 0, 0, c.width, c.height);
  return { canvas: c, ratio };
}

async function postJson(url, body) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `${res.status} ${res.statusText}`);
  return json;
}

const STEPS = [
  { task: "depth", label: "Measuring depth in meters" },
  { task: "normals", label: "Reading which way every surface faces" },
  { task: "objects", label: "Outlining every piece of furniture" },
  { task: "hiding", label: "Asking: where could a spider hide?" },
  { task: "empty", label: "Painting the room behind the furniture" },
  { task: "lights", label: "Finding every lamp you could switch on" },
];

async function scanPhoto(file) {
  showScreen("#scan");
  const list = $("#scan-steps");
  $("#scan-error").hidden = true;
  $("#scan-back").hidden = true;
  list.innerHTML = STEPS.map((s) => `<li data-task="${s.task}"><span class="state"></span><span>${s.label}</span><span class="time"></span></li>`).join("");
  const bar = $("#scan-progress");
  bar.style.width = "4%";
  let finished = 0;
  try {
    const img = await loadImage(URL.createObjectURL(file));
    const { canvas: photo, ratio } = preparePhoto(img);
    $("#scan-thumb").src = photo.toDataURL("image/jpeg", 0.8);
    const { id } = await postJson("/api/upload", { image: photo.toDataURL("image/png"), aspectRatio: ratio });
    const started = performance.now();
    const results = await Promise.all(
      STEPS.map(async ({ task }) => {
        const li = list.querySelector(`[data-task="${task}"]`);
        li.classList.add("busy");
        const { url } = await postJson("/api/perceive", { id, task });
        li.classList.remove("busy");
        li.classList.add("done");
        li.querySelector(".state").innerHTML = '<svg><use href="#i-check" /></svg>';
        bar.style.width = `${(++finished / STEPS.length) * 100}%`;
        li.querySelector(".time").textContent = `${((performance.now() - started) / 1000).toFixed(1)}s`;
        return url ? loadImage(url) : null;
      }),
    );
    const [depth, normals, objects, hiding, empty, lights] = results;
    if (!depth || !normals) throw new Error("The model did not return depth or normals for this photo.");
    await startRoom({ photo, depth, normals, objects, hiding, empty, lights }, "Your photo", { reveal: true });
  } catch (err) {
    console.error(err);
    $("#scan-error").textContent = err.message;
    $("#scan-error").hidden = false;
    $("#scan-back").hidden = false;
  }
}

// ---------------------------------------------------------------------------
// Title screen, with a live 3D Itsy
// ---------------------------------------------------------------------------

function startMascot() {
  const el = $("#mascot");
  const r3 = new THREE.WebGLRenderer({ canvas: el, antialias: true, alpha: true });
  r3.setPixelRatio(Math.min(devicePixelRatio, 2));
  r3.setSize(el.clientWidth || 240, el.clientHeight || 240, false);
  r3.outputColorSpace = THREE.SRGBColorSpace;
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(30, 1, 0.01, 10);
  cam.position.set(0, 0.22, 0.95);
  cam.lookAt(0, 0.06, -0.02);
  scene.add(new THREE.AmbientLight(0xc9d2e6, 1.1));
  const key = new THREE.SpotLight(0xffe6c4, 7, 0, 0.45, 0.6, 2);
  key.position.set(0.25, 0.6, 0.8);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0x9fb4ff, 1.5);
  rim.position.set(-1, 0.6, -1);
  scene.add(rim);
  const spider = new Spider(0.1);
  scene.add(spider.object);
  cam.updateMatrixWorld();
  spider.setLight(key.position.clone().applyMatrix4(cam.matrixWorldInverse), 1);
  const origin = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  spider.setPose(origin, up, new THREE.Vector3(0, 0, 1), 0);
  spider.resetFeet();
  const moods = ["neutral", "curious", "sneaky", "nervous", "shy", "happy"];
  let mood = 0;
  let last = performance.now();
  let moodT = 0;
  let pointer = { x: 0, y: 0 };
  const menuBg = $("#title .menu-bg");
  const light = { x: innerWidth * 0.72, y: innerHeight * 0.38, tx: null, ty: null };
  addEventListener("pointermove", (e) => {
    light.tx = e.clientX;
    light.ty = e.clientY;
    const rect = el.getBoundingClientRect();
    pointer = { x: clamp((e.clientX - rect.left) / rect.width - 0.5, -1, 1), y: clamp((e.clientY - rect.top) / rect.height - 0.5, -1, 1) };
  });
  const loop = (now) => {
    if (!$("#title").hidden) {
      const dt = Math.min((now - last) / 1000, 0.05);
      moodT += dt;
      if (moodT > 1.8) {
        moodT = 0;
        mood = (mood + 1) % moods.length;
        spider.face.set(moods[mood]);
        if (moods[mood] === "happy") spider.hop();
      }
      spider.waving = moods[mood] === "shy";
      const a = Math.sin(now / 1400) * 0.35;
      spider.setPose(origin, up, new THREE.Vector3(Math.sin(a), 0, Math.cos(a)), dt);
      spider.face.lookTarget.x = clamp(pointer.x * 2.2, -1, 1);
      spider.face.lookTarget.y = clamp(pointer.y * 2.2, -1, 1);
      spider.update(dt);
      r3.render(scene, cam);
      const tx = light.tx ?? innerWidth * (0.66 + 0.12 * Math.sin(now / 3100));
      const ty = light.ty ?? innerHeight * (0.36 + 0.08 * Math.sin(now / 2300));
      const k = 1 - Math.exp(-dt * 6);
      light.x += (tx - light.x) * k;
      light.y += (ty - light.y) * k;
      menuBg.style.setProperty("--lx", `${light.x.toFixed(1)}px`);
      menuBg.style.setProperty("--ly", `${light.y.toFixed(1)}px`);
    }
    last = now;
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

async function buildRoomList() {
  const status = await fetch("/api/status").then((r) => r.json()).catch(() => ({ offline: true })); // a static host has no API
  const rooms = await fetch("/rooms/index.json").then((r) => (r.ok ? r.json() : [])).catch(() => []);
  // Easiest first.
  const level = (room) => LEVELS[room.difficulty?.toLowerCase()] ?? 9;
  rooms.sort((a, b) => level(a) - level(b));
  const list = $("#rooms");
  const card = (html, onClick, disabled = false, extra = "") => {
    const b = document.createElement("button");
    b.className = `room ${extra}`.trim();
    b.innerHTML = html;
    if (disabled) b.disabled = true;
    else b.addEventListener("click", () => {
      audio.unlock();
      onClick();
    });
    list.append(b);
  };
  const label = (name, blurb, best = null) =>
    `<div class="room-label"><div class="room-name"><b>${name}</b>${best ? `<span class="room-best">Best ${best.toFixed(1)}s</span>` : ""}</div><small>${blurb}</small></div>`;
  const go = '<span class="room-go"><svg><use href="#i-play" /></svg></span>';
  rooms.forEach((room, i) => {
    card(
      `<div class="room-thumb"><span class="room-no">${String(i + 1).padStart(2, "0")}</span>${room.difficulty ? `<span class="room-level" data-level="${room.difficulty.toLowerCase()}">${room.difficulty}</span>` : ""}<img src="/rooms/${room.slug}/${room.photo || "photo.png"}" alt="" loading="lazy">${go}</div>` +
        label(room.name, room.blurb || "", bestTime(room.name)),
      () => playBuiltIn(room),
    );
  });
  // The menu backdrop is the first room, sitting in the dark.
  if (rooms[0]) {
    $("#title").style.setProperty("--menu-photo", `url("/rooms/${rooms[0].slug}/${rooms[0].photo || "photo.png"}")`);
    // Optional: replay the depth / surface / outline reveal before playing.
    const reveal = $("#btn-reveal");
    reveal.hidden = false;
    reveal.onclick = () => {
      audio.unlock();
      playBuiltIn(rooms[0], { reveal: true });
    };
  }
  // The procedural test room is for development only: /?room=test
  if (!rooms.length || params.has("dev")) {
    card(`<div class="room-thumb">${go}</div>` + label("Test bedroom", "Procedural test scene"), playTestRoom);
  }
  card(
    `<div class="room-thumb"><span class="upload-icon"><svg><use href="#i-camera" /></svg>Upload a photo</span></div>` +
      label("Your own room", status.hasKey ? "Ready in about a minute" : status.offline ? "Run it on your computer to use your photos" : "Needs GEMINI_API_KEY on the server"),
    () => $("#file").click(),
    !status.hasKey,
    "upload",
  );
}

function bestTime(name) {
  try {
    return Number(localStorage.getItem(`hs-best:${name}`)) || null;
  } catch {
    return null;
  }
}

function refreshBestTimes() {
  document.querySelectorAll("#rooms .room").forEach((el) => {
    const name = el.querySelector(".room-name b")?.textContent;
    const best = name && bestTime(name);
    let tag = el.querySelector(".room-best");
    if (!best || el.classList.contains("upload")) return;
    if (!tag) {
      tag = document.createElement("span");
      tag.className = "room-best";
      el.querySelector(".room-name").append(tag);
    }
    tag.textContent = `Best ${best.toFixed(1)}s`;
  });
}

// Hovering a room card shines a small flashlight where the pointer is.
$("#rooms").addEventListener("pointermove", (e) => {
  const thumb = e.target.closest(".room")?.querySelector(".room-thumb");
  if (!thumb) return;
  const r = thumb.getBoundingClientRect();
  thumb.style.setProperty("--mx", `${e.clientX - r.left}px`);
  thumb.style.setProperty("--my", `${e.clientY - r.top}px`);
});

// ---------------------------------------------------------------------------
// Input + main loop
// ---------------------------------------------------------------------------

function toUv(e) {
  const rect = canvas.getBoundingClientRect();
  return { u: (e.clientX - rect.left) / rect.width, v: (e.clientY - rect.top) / rect.height };
}
$("#stage").addEventListener("pointermove", (e) => {
  if (!game) return;
  const { u, v } = toUv(e);
  game.pointer(u, v);
});
// Click/tap: catch her if she's under the pointer, otherwise knock on whatever is there.
$("#stage").addEventListener("pointerdown", (e) => {
  if (!game) return;
  audio.unlock();
  const { u, v } = toUv(e);
  game.pointer(u, v);
  game.click(u, v);
});
$("#file").addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  if (file) scanPhoto(file);
  e.target.value = "";
});
$("#scan-back").addEventListener("click", () => showScreen("#title"));
$("#btn-again").addEventListener("click", () => {
  audio.unlock();
  $("#stage").classList.remove("menu");
  game?.again();
});
$("#btn-rooms").addEventListener("click", () => showScreen("#title"));
$("#reveal-skip").addEventListener("click", () => game?.skipReveal());
$("#btn-exit").addEventListener("click", () => showScreen("#title"));
$("#btn-sound").addEventListener("click", (e) => {
  audio.setMuted(!audio.muted);
  e.currentTarget.querySelector("use").setAttribute("href", audio.muted ? "#i-mute" : "#i-sound");
});

addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const inGame = game && $("#title").hidden && $("#scan").hidden;
  if (inGame && game.phase === "intro" && (e.key === " " || e.key === "Enter")) {
    e.preventDefault();
    return game.skipReveal();
  }
  if (!$("#win").hidden) {
    if (e.key === "Enter" || e.key === " ") {
      if (e.target.closest?.("button")) return; // the focused button handles it
      e.preventDefault();
      $("#btn-again").click();
    } else if (e.key === "Escape") $("#btn-rooms").click();
  } else if (inGame && e.key === "Escape") $("#btn-exit").click();
  if ((e.key === "m" || e.key === "M") && inGame) $("#btn-sound").click();
});

let last = performance.now();
function frame(now) {
  const dt = Math.min((now - last) / 1000, 0.05);
  last = now;
  if (game && $("#title").hidden && $("#scan").hidden) {
    game.update(dt);
    game.render();
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

startMascot();
buildRoomList();
showScreen("#title");
fitStage();
// Deep links: /?room=attic (built-in room) or /?room=test (procedural test scene).
// `&reveal` applies to the deep-linked room only (handy for testing); picking rooms from the menu never reveals.
if (params.get("room") === "test") playTestRoom({ reveal: params.has("reveal") });
else if (params.get("room")) {
  fetch("/rooms/index.json")
    .then((r) => r.json())
    .then((rooms) => rooms.find((r) => r.slug === params.get("room")))
    .then((room) => room && playBuiltIn(room, { reveal: params.has("reveal") }));
}

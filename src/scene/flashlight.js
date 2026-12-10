// The flashlight: a physically handheld LED spot light held beside the viewer,
// aimed smoothly at the cursor.
//
// The light stays at the player's hand near the camera (offset to chest height
// and slightly right), never teleporting into the room or clipping behind
// furniture. That keeps beam optics, spot shape, inverse-square falloff,
// parallax shadows, and airborne dust 100% consistent across every surface.
import * as THREE from "three";

const smoothstep = (a, b, x) => {
  const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
};

const linearToSrgb = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

/**
 * Clean, rotationally symmetric parabolic-reflector LED flashlight profile:
 * a smooth central hotspot blending monotonically into a gentle outer spill.
 * Zero hard rings and zero artificial smudges, so the beam's texture stays
 * identical across every surface (and only foreshortens geometrically on
 * oblique planes).
 */
function cookieTexture() {
  const s = 512;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = s;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(s, s);
  const data = img.data;
  const half = (s - 1) * 0.5;
  for (let y = 0; y < s; y++) {
    const dy = (y - half) / half;
    for (let x = 0; x < s; x++) {
      const dx = (x - half) / half;
      const r = Math.hypot(dx, dy);
      if (r >= 1) {
        data[(y * s + x) * 4 + 3] = 255;
        continue;
      }
      // Smooth Gaussian hotspot + soft outer spill, fading cleanly to 0 before the square edge.
      const hotspot = 0.72 * Math.exp(-((r / 0.44) ** 2));
      const spill = 0.28 * Math.pow(1 - r, 1.35);
      const edge = 1 - smoothstep(0.82, 0.99, r);
      const v = (hotspot + spill) * edge;
      // Subtle realistic LED color shift: warm core, slightly cooler outer spill.
      const coreMix = Math.exp(-((r / 0.5) ** 2));
      const rl = v * (0.96 + 0.04 * coreMix);
      const gl = v * (0.94 + 0.03 * coreMix);
      const bl = v * (0.94 - 0.05 * coreMix);
      const i = (y * s + x) * 4;
      data[i] = Math.round(Math.min(1, Math.max(0, linearToSrgb(rl))) * 255);
      data[i + 1] = Math.round(Math.min(1, Math.max(0, linearToSrgb(gl))) * 255);
      data[i + 2] = Math.round(Math.min(1, Math.max(0, linearToSrgb(bl))) * 255);
      data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return tex;
}

const DUST_PER_M3 = 1100; // subtle, realistic motes per cubic meter of air
const DUST_MIN_Z = 0.45; // meters in front of camera
const DUST_MAX_Z = 6.5; // meters where motes remain faintly visible
const DUST_MAX = 36000;

/**
 * Motes hang uniformly throughout the room's actual 3D air volume (between the
 * viewer and the room's surfaces), sampled strictly proportional to frustum
 * volume so the density per cubic meter is identical everywhere. Each mote is
 * tested against the flashlight's live shadow map, so shadowed air stays dark.
 */
function makeDust(cam, depthAt) {
  const span = (d) => {
    const z1 = DUST_MIN_Z;
    const z2 = Math.min(d * 0.96, DUST_MAX_Z);
    const w = z2 > z1 ? z2 ** 3 - z1 ** 3 : 0;
    return [z1, z2, w];
  };
  let mean = 0;
  let maxW = 0;
  const N = 3000;
  for (let i = 0; i < N; i++) {
    const w = span(depthAt(Math.random(), Math.random()))[2];
    mean += w / N;
    maxW = Math.max(maxW, w);
  }
  const area1 = 2 * cam.tanX * 2 * cam.tanY; // frustum cross-section at 1 m
  const volume = (area1 * mean) / 3;
  const count = maxW > 0 ? Math.min(DUST_MAX, Math.max(200, Math.round(volume * DUST_PER_M3))) : 0;
  const pos = new Float32Array(count * 3);
  const seed = new Float32Array(count);
  const p = new THREE.Vector3();
  let attempts = 0;
  const maxAttempts = count * 30 + 1000;
  for (let i = 0; i < count && attempts < maxAttempts; attempts++) {
    const u = Math.random();
    const v = Math.random();
    const [z1, , w] = span(depthAt(u, v));
    if (w <= 0 || Math.random() * maxW * 1.02 > w) continue; // exact uniform 3D density
    const z = Math.cbrt(z1 ** 3 + Math.random() * w);
    cam.unproject(u, v, z, p);
    pos.set([p.x, p.y, p.z], i * 3);
    seed[i++] = Math.random();
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("aSeed", new THREE.BufferAttribute(seed, 1));
  const points = new THREE.Points(
    geo,
    new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uOn: { value: 0 },
        uLightPos: { value: new THREE.Vector3() },
        uLightDir: { value: new THREE.Vector3(0, 0, -1) },
        uCosOuter: { value: 0.99 },
        uCosInner: { value: 0.995 },
        uViewportH: { value: 800 },
        uShadowMap: { value: null },
        uShadowMatrix: { value: new THREE.Matrix4() },
      },
      vertexShader: /* glsl */ `
        uniform float uTime;
        uniform float uOn;
        uniform vec3 uLightPos;
        uniform vec3 uLightDir;
        uniform float uCosOuter;
        uniform float uCosInner;
        uniform float uViewportH;
        uniform highp sampler2DShadow uShadowMap;
        uniform mat4 uShadowMatrix;
        attribute float aSeed;
        varying float vA;
        void main() {
          float s = aSeed * 6.2831;
          vec3 p = position + 0.025 * vec3(
            sin(uTime * 0.13 + s * 3.0),
            sin(uTime * 0.09 + s * 5.0) - 0.25 * fract(uTime * 0.004 + aSeed),
            cos(uTime * 0.11 + s * 7.0)
          );
          vec3 L = p - uLightPos;
          float d = length(L);
          float cs = dot(L / max(d, 1e-4), uLightDir);
          float cone = smoothstep(uCosOuter, uCosInner, cs);
          float ahead = step(0.25, dot(L, uLightDir));
          // Shadow-test each dust mote against the flashlight's live shadow map.
          float sh = 1.0;
          if (cone * ahead * uOn > 0.003) {
            vec4 sc = uShadowMatrix * vec4(p, 1.0);
            if (sc.w > 0.0) {
              vec3 sp = sc.xyz / sc.w;
              if (sp.x >= 0.0 && sp.x <= 1.0 && sp.y >= 0.0 && sp.y <= 1.0 && sp.z >= 0.0 && sp.z <= 1.0) {
                sh = texture(uShadowMap, vec3(sp.xy, sp.z - 0.00015));
              }
            }
          }
          float twinkle = 0.65 + 0.35 * sin(uTime * (1.2 + aSeed * 1.6) + s * 11.0);
          // Smooth inverse-square distance falloff (brighter near lens, naturally faint farther out).
          float falloff = 1.0 / (0.6 + d * d * 0.55);
          float nearFade = smoothstep(0.35, 0.75, d);
          vA = cone * ahead * sh * uOn * twinkle * falloff * nearFade;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          // Subtle real speck size (~1.5 mm), never giant blobs.
          float px = 0.0016 * projectionMatrix[1][1] * 0.5 * uViewportH / max(-mv.z, 0.2);
          gl_PointSize = clamp(px, 1.0, 2.6);
          if (vA < 0.004) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        varying float vA;
        void main() {
          float r = length(gl_PointCoord - 0.5);
          float a = vA * smoothstep(0.5, 0.12, r) * 0.36;
          gl_FragColor = vec4(vec3(1.0, 0.95, 0.86), a);
        }`,
    }),
  );
  points.frustumCulled = false;
  points.visible = false;
  points.userData.count = count;
  return points;
}

export class Flashlight {
  constructor(scene, cam, depthAt, { minDepth = 0.5, maxDepth = 15 } = {}) {
    this.cam = cam;
    this.depthAt = depthAt; // (u, v) -> visible depth in meters
    this.minDepth = minDepth;
    this.maxDepth = maxDepth;
    this.on = false;
    // Focused handheld beam: tight bright core (~0.042 rad) + soft outer spill out to 0.095 rad.
    this.angle = 0.095;
    this.penumbra = 0.35;
    this.pointer = { u: 0.5, v: 0.55 };
    this.beamUv = { u: 0.5, v: 0.55 };
    // Coaxial with the camera lens so the beam stays perfectly circular across receding floors
    // and never casts jagged 1-5 px parallax outlines from the 640x360 depth mesh onto itself.
    this.baseZ = 0;
    this.position = new THREE.Vector3(0, 0, 0);
    this.targetPoint = new THREE.Vector3(0, 0, -3);
    this.aimDir = new THREE.Vector3(0, 0, -1);
    this.dir = new THREE.Vector3(0, 0, -1);
    this.aimInitialized = false;
    this.time = 0;
    this.power = 0;

    // Constant physical candlepower (real inverse-square decay = 2).
    const spot = (this.spot = new THREE.SpotLight(0xfff1dc, 0, 0, this.angle, this.penumbra, 2));
    spot.castShadow = true;
    spot.map = cookieTexture();
    spot.shadow.mapSize.set(2048, 2048);
    // Tight near/far planes maximize 24-bit shadow depth precision so even Itsy's 4mm legs cast crisp contact shadows.
    spot.shadow.camera.near = Math.max(0.2, minDepth * 0.35);
    spot.shadow.camera.far = Math.min(35, maxDepth + 3.0);
    spot.shadow.camera.updateProjectionMatrix();
    spot.shadow.bias = -0.00015;
    spot.shadow.normalBias = 0.004;
    spot.shadow.radius = 2.0;
    scene.add(spot, spot.target);

    this.dust = makeDust(cam, depthAt);
    scene.add(this.dust);

    this._rawTarget = new THREE.Vector3();
    this._desiredDir = new THREE.Vector3();
    this._right = new THREE.Vector3();
    this._up = new THREE.Vector3();
  }

  setPointer(u, v) {
    this.pointer.u = Math.min(Math.max(u, 0), 1);
    this.pointer.v = Math.min(Math.max(v, 0), 1);
  }

  /** 0..1 how strongly the beam covers `point`; `widen` > 1 includes the spill. */
  coneFactor(point, widen = 1) {
    if (!this.on) return 0;
    const to = (this._to ||= new THREE.Vector3()).subVectors(point, this.position);
    const dist = to.length();
    if (dist < 1e-4) return 1;
    const cos = to.dot(this.dir) / dist;
    // Matches the bright core + spill of our optical profile.
    const effAngle = this.angle * 0.72 * widen;
    const outer = Math.cos(Math.min(effAngle, 1.5));
    const inner = Math.cos(Math.min(effAngle * (1 - this.penumbra), 1.5));
    const falloff = Math.min(1, 12 / (dist * dist + 1));
    return smoothstep(outer, inner, cos) * falloff * this.power;
  }

  /** Normalized screen distance between the beam's center and a point. */
  beamDistance(point) {
    const p = this.cam.project(point);
    return Math.hypot(p.u - this.beamUv.u, (p.v - this.beamUv.v) * (this.cam.height / this.cam.width));
  }

  update(dt) {
    this.time += dt;
    const t = this.time;

    // Ease aim toward the pointer like a real hand.
    const k = 1 - Math.exp(-dt * 14);
    this.beamUv.u += (this.pointer.u - this.beamUv.u) * k;
    this.beamUv.v += (this.pointer.v - this.beamUv.v) * k;

    // Keep light origin coaxial with the camera so the spot remains circular and artifact-free.
    this.position.set(0, 0, this.baseZ);

    // Look up the target 3D point at the clean (un-jittered) beamUv so silhouette edges never flicker.
    const d = Math.max(this.depthAt(this.beamUv.u, this.beamUv.v), 0.3);
    this.cam.unproject(this.beamUv.u, this.beamUv.v, d, this._rawTarget);
    this._desiredDir.subVectors(this._rawTarget, this.position).normalize();
    if (!this.aimInitialized) {
      this.aimDir.copy(this._desiredDir);
      this.aimInitialized = true;
    } else {
      // Smooth wrist rotation across depth jumps.
      this.aimDir.lerp(this._desiredDir, 1 - Math.exp(-dt * 22)).normalize();
    }

    // Organic hand tremor applied purely as angular wrist sway (never shifts depth lookup).
    const swayRad = 0.0022;
    const yaw = (Math.sin(t * 1.7) + 0.3 * Math.sin(t * 5.3)) * swayRad;
    const pitch = (Math.cos(t * 1.3) + 0.3 * Math.sin(t * 4.1)) * swayRad;
    this._right.set(0, 1, 0).cross(this.aimDir).normalize();
    if (this._right.lengthSq() < 1e-6) this._right.set(1, 0, 0);
    this._up.crossVectors(this.aimDir, this._right).normalize();
    this.dir.copy(this.aimDir).addScaledVector(this._right, yaw).addScaledVector(this._up, pitch).normalize();

    const reach = this.position.distanceTo(this._rawTarget);
    this.targetPoint.copy(this.position).addScaledVector(this.dir, Math.max(reach, 0.5));

    this.power += ((this.on ? 1 : 0) - this.power) * (1 - Math.exp(-dt * 18));
    this.spot.position.copy(this.position);
    this.spot.target.position.copy(this.targetPoint);
    this.spot.target.updateMatrixWorld();
    // Constant physical luminous intensity (real inverse-square law).
    this.spot.intensity = 68 * this.power;
    this.spot.visible = this.power > 0.01;

    // Shadow-tested uniform room dust.
    const shadowTex = this.spot.shadow.map?.depthTexture || null;
    this.dust.visible = this.power > 0.01 && Boolean(shadowTex);
    const D = this.dust.material.uniforms;
    D.uTime.value = t;
    D.uOn.value = this.power;
    D.uLightPos.value.copy(this.position);
    D.uLightDir.value.copy(this.dir);
    D.uCosOuter.value = Math.cos(this.angle * 0.92);
    D.uCosInner.value = Math.cos(this.angle * 0.42);
    D.uViewportH.value = this.viewportHeight?.() ?? 800;
    D.uShadowMap.value = shadowTex;
    D.uShadowMatrix.value = this.spot.shadow.matrix;
  }
}

// Itsy: a faceless, toon-shaded spider that lives inside the photo's 3D scene.
//
// 3D so she can crawl on floors, walls and ceilings, slip behind real
// furniture, and cast proper leg shadows from the flashlight. Cel shading and
// an ink outline make her read as a clean 2D cartoon. She has no face: mood is
// shown with body language (crouch, tremble, splay, shield, dance) and a
// cluster of glowing eye-dots that catch the flashlight.
import * as THREE from "three";

const UP = new THREE.Vector3(0, 1, 0);
const tmpA = new THREE.Vector3();
const tmpB = new THREE.Vector3();
const tmpC = new THREE.Vector3();
const tmpQ = new THREE.Quaternion();
const tmpM = new THREE.Matrix4();

const COLORS = {
  body: 0x7f6cf0, // lilac
  leg: 0x6f5ce6,
  mint: 0x7dffd8,
  eye: 0x0e0907,
  outline: 0x1f120b, // dark brown ink
  rim: 0xffd9b0,
};

/** Soft stylized light ramp: two gentle steps blended, so forms read as round, not flat. */
const GRADIENT = (() => {
  const n = 64;
  const data = new Uint8Array(n);
  const ss = (a, b, x) => {
    const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
    return t * t * (3 - 2 * t);
  };
  for (let i = 0; i < n; i++) {
    const x = i / (n - 1);
    const v = 0.34 + 0.36 * ss(0.3, 0.5, x) + 0.3 * ss(0.62, 0.8, x);
    data[i] = Math.round(v * 255);
  }
  const t = new THREE.DataTexture(data, n, 1, THREE.RedFormat);
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
})();

/** Uniforms shared by every Itsy material (flashlight position in view space, how lit she is). */
function sharedUniforms() {
  return {
    uLightView: { value: new THREE.Vector3(0, 1, 1) },
    uLit: { value: 0 },
    uRimColor: { value: new THREE.Color(COLORS.rim) },
    uTime: { value: 0 },
  };
}

/**
 * Stylized material: a color gradient base (top/bottom or along the leg),
 * a soft light ramp, warm light vs. cool shadow, an iridescent sheen at
 * grazing angles, a rim light and a crisp highlight. `extra` adds patterns.
 */
function toonMaterial(shared, { key, top, bottom, along = false, gloss = 1, rim = 0.5, irid = 0.35, extra = null, colors = {} }) {
  const m = new THREE.MeshToonMaterial({ color: 0xffffff, gradientMap: GRADIENT });
  m.customProgramCacheKey = () => `itsy-${key}`;
  const own = {
    uGloss: { value: gloss },
    uRim: { value: rim },
    uIrid: { value: irid },
    uGlow: { value: 0 },
    uTop: { value: new THREE.Color(top) },
    uBottom: { value: new THREE.Color(bottom) },
  };
  for (const [name, hex] of Object.entries(colors)) own[name] = { value: new THREE.Color(hex) };
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, shared, own);
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vLocal;\nattribute float aT;\nvarying float vT;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvLocal = position;\nvT = aT;");
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
        varying vec3 vLocal;
        varying float vT;
        uniform vec3 uLightView;
        uniform float uLit;
        uniform vec3 uRimColor;
        uniform float uGloss;
        uniform float uRim;
        uniform float uIrid;
        uniform float uGlow;
        uniform float uTime;
        uniform vec3 uTop;
        uniform vec3 uBottom;
        ${Object.keys(colors).map((n) => `uniform vec3 ${n};`).join("\n")}`,
      )
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
        ${along
          ? "diffuseColor.rgb = mix(uBottom, uTop, smoothstep(0.0, 0.8, vT));"
          : "diffuseColor.rgb = mix(uBottom, uTop, smoothstep(-0.85, 0.75, normalize(vLocal).y));"}
        ${extra?.color || ""}`,
      )
      .replace(
        "#include <lights_fragment_end>",
        `#include <lights_fragment_end>
        // Match the room's smooth highlight rolloff so Itsy stays rich at close range
        // under constant-intensity inverse-square light, while shadows remain exact.
        reflectedLight.directDiffuse = reflectedLight.directDiffuse / (1.0 + reflectedLight.directDiffuse * 0.78);`,
      )
      .replace(
        "#include <opaque_fragment>",
        `vec3 V = normalize(vViewPosition);
        vec3 N = normalize(normal);
        float ndv = clamp(dot(N, V), 0.0, 1.0);
        float fres = pow(1.0 - ndv, 2.2);
        // Warm where the light lands, cool violet in shadow.
        float lumO = dot(outgoingLight, vec3(0.3, 0.59, 0.11));
        float lumD = max(dot(diffuseColor.rgb, vec3(0.3, 0.59, 0.11)), 1e-3);
        float litAmt = clamp(lumO / lumD, 0.0, 1.5);
        // Gate extra stylized sheen/rim/spec by actual received illumination so Itsy
        // stays truly dark when shadowed by furniture or outside the beam.
        float litMask = smoothstep(0.04, 0.28, litAmt);
        float effLit = uLit * litMask;
        outgoingLight *= mix(vec3(0.86, 0.84, 1.02), vec3(1.06, 1.0, 0.94), smoothstep(0.25, 1.0, litAmt));
        // Iridescent sheen, like a jumping spider's shimmer.
        vec3 irid = 0.5 + 0.5 * cos(6.2831 * (fres * 1.3 + vec3(0.0, 0.33, 0.67)) + 2.4);
        outgoingLight += irid * fres * uIrid * (0.25 * litMask + 0.75 * effLit) * diffuseColor.rgb * 2.0;
        vec3 L = normalize(uLightView + vViewPosition);
        vec3 H = normalize(L + V);
        float spec = smoothstep(0.985, 0.994, dot(N, H)) * uGloss * effLit * (1.0 - 0.7 * smoothstep(0.6, 0.9, ndv));
        outgoingLight += uRimColor * smoothstep(0.5, 0.8, fres) * uRim * (0.03 * litMask + 0.97 * effLit);
        outgoingLight += vec3(spec);
        ${extra?.light || ""}
        #include <opaque_fragment>`,
      );
  };
  m.userData.own = own;
  return m;
}

/** Ink outline: the back faces of a slightly inflated copy. */
function outlineMaterial(width, { perVertexRadius = false } = {}) {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide,
    uniforms: { uWidth: { value: width }, uColor: { value: new THREE.Color(COLORS.outline) } },
    vertexShader: /* glsl */ `
      uniform float uWidth;
      ${perVertexRadius ? "attribute float aRad;" : ""}
      void main() {
        float w = ${perVertexRadius ? "uWidth * aRad" : "uWidth"};
        vec3 p = position + normal * w;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      void main() { gl_FragColor = vec4(uColor, 1.0); }`,
  });
}

/** A smooth tapered tube whose spine is rewritten every frame (one per leg). */
class LegTube {
  constructor(r, material, outline, samples = 26, radial = 12) {
    this.r = r;
    this.samples = samples;
    this.radial = radial;
    const verts = samples * radial + 1;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(verts * 3), 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(verts * 3), 3).setUsage(THREE.DynamicDrawUsage));
    const t = new Float32Array(verts);
    const rad = new Float32Array(verts);
    for (let i = 0; i < samples; i++) {
      const s = i / (samples - 1);
      for (let k = 0; k < radial; k++) {
        t[i * radial + k] = s;
        rad[i * radial + k] = this.radiusAt(s) / r;
      }
    }
    t[verts - 1] = 1;
    rad[verts - 1] = 0.2;
    geo.setAttribute("aT", new THREE.BufferAttribute(t, 1));
    geo.setAttribute("aRad", new THREE.BufferAttribute(rad, 1));
    const index = [];
    for (let i = 0; i < samples - 1; i++) {
      for (let k = 0; k < radial; k++) {
        const a = i * radial + k;
        const b = i * radial + ((k + 1) % radial);
        const c = (i + 1) * radial + k;
        const d = (i + 1) * radial + ((k + 1) % radial);
        index.push(a, b, c, b, d, c);
      }
    }
    const tip = verts - 1;
    const last = (samples - 1) * radial;
    for (let k = 0; k < radial; k++) index.push(last + k, last + ((k + 1) % radial), tip);
    geo.setIndex(index);
    this.geometry = geo;
    this.mesh = new THREE.Mesh(geo, material);
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    this.outline = new THREE.Mesh(geo, outline);
    this.outline.frustumCulled = false;
    this.curve = new THREE.CatmullRomCurve3([new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()], false, "centripetal");
    this.pts = Array.from({ length: samples }, () => new THREE.Vector3());
    this.tan = Array.from({ length: samples }, () => new THREE.Vector3());
    this.nrm = new THREE.Vector3();
  }

  /** Thick at the hip, a slight swell at the knee, tapering to a fine tip. */
  radiusAt(s) {
    const r = this.r;
    // Chubby and nearly even, swelling into a round little foot.
    const foot = 0.03 * Math.exp(-(((s - 0.9) / 0.07) ** 2));
    const base = 0.1 - 0.025 * s + foot;
    const cap = s > 0.93 ? Math.sqrt(Math.max(0, 1 - ((s - 0.93) / 0.07) ** 2)) : 1;
    return Math.max(0.004, base * cap) * r;
  }

  /** Rebuild the tube along hip -> knee -> ankle -> foot. */
  update(hip, knee, ankle, foot, side) {
    const pts = this.curve.points;
    pts[0].copy(hip);
    pts[1].copy(knee);
    pts[2].copy(ankle);
    pts[3].copy(foot);
    const n = this.samples;
    for (let i = 0; i < n; i++) {
      this.curve.getPoint(i / (n - 1), this.pts[i]);
    }
    for (let i = 0; i < n; i++) {
      const a = this.pts[Math.max(i - 1, 0)];
      const b = this.pts[Math.min(i + 1, n - 1)];
      this.tan[i].subVectors(b, a).normalize();
    }
    // Rotation-minimizing frame (parallel transport) so the tube never twists.
    const N = this.nrm.copy(side).cross(this.tan[0]).normalize();
    if (N.lengthSq() < 1e-6) N.set(0, 1, 0);
    const pos = this.geometry.attributes.position.array;
    const nor = this.geometry.attributes.normal.array;
    const B = tmpB;
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        tmpQ.setFromUnitVectors(this.tan[i - 1], this.tan[i]);
        N.applyQuaternion(tmpQ).normalize();
      }
      B.crossVectors(this.tan[i], N).normalize();
      const rad = this.radiusAt(i / (n - 1));
      for (let k = 0; k < this.radial; k++) {
        const th = (k / this.radial) * Math.PI * 2;
        const cx = Math.cos(th);
        const sy = Math.sin(th);
        const nx = N.x * cx + B.x * sy;
        const ny = N.y * cx + B.y * sy;
        const nz = N.z * cx + B.z * sy;
        const j = (i * this.radial + k) * 3;
        pos[j] = this.pts[i].x + nx * rad;
        pos[j + 1] = this.pts[i].y + ny * rad;
        pos[j + 2] = this.pts[i].z + nz * rad;
        nor[j] = nx;
        nor[j + 1] = ny;
        nor[j + 2] = nz;
      }
    }
    const tip = (n * this.radial) * 3;
    const end = this.pts[n - 1];
    const tdir = this.tan[n - 1];
    pos[tip] = end.x + tdir.x * this.r * 0.02;
    pos[tip + 1] = end.y + tdir.y * this.r * 0.02;
    pos[tip + 2] = end.z + tdir.z * this.r * 0.02;
    nor[tip] = tdir.x;
    nor[tip + 1] = tdir.y;
    nor[tip + 2] = tdir.z;
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.normal.needsUpdate = true;
    this.geometry.computeBoundingSphere();
  }
}

/** Two-bone IK: knee position for a hip, a foot and a pole direction. */
function solveKnee(hip, foot, l1, l2, pole, outKnee, outFoot) {
  const d = tmpA.subVectors(foot, hip);
  let dist = d.length();
  const dir = d.normalize();
  dist = Math.min(Math.max(dist, Math.abs(l1 - l2) + 1e-4), l1 + l2 - 1e-4);
  const a = (l1 * l1 - l2 * l2 + dist * dist) / (2 * dist);
  const h = Math.sqrt(Math.max(l1 * l1 - a * a, 0));
  const p = tmpB.copy(pole).addScaledVector(dir, -pole.dot(dir)).normalize();
  outKnee.copy(hip).addScaledVector(dir, a).addScaledVector(p, h);
  outFoot.copy(hip).addScaledVector(dir, dist);
}

/** Body-language poses that replace facial expressions (same names the game uses). */
const MOODS = {
  neutral: { crouch: 0.1, raise: 0.05, splay: 1, tremble: 0, abdomen: 0, wiggle: 0, shield: 0, dance: 0 },
  curious: { crouch: 0, raise: 0.45, splay: 1, tremble: 0, abdomen: 0.2, wiggle: 0.15, shield: 0, dance: 0 },
  sneaky: { crouch: 0.6, raise: -0.1, splay: 1.15, tremble: 0, abdomen: -0.1, wiggle: 0, shield: 0, dance: 0 },
  nervous: { crouch: 0.35, raise: 0.1, splay: 0.86, tremble: 1, abdomen: 0, wiggle: 0, shield: 0, dance: 0 },
  scared: { crouch: 0.05, raise: 0.35, splay: 1.35, tremble: 0.6, abdomen: 0.3, wiggle: 0, shield: 0, dance: 0 },
  squint: { crouch: 0.75, raise: 0.2, splay: 0.95, tremble: 0.25, abdomen: -0.15, wiggle: 0, shield: 1, dance: 0 },
  shy: { crouch: 0.45, raise: 0.1, splay: 0.82, tremble: 0, abdomen: 0.25, wiggle: 0.35, shield: 0.5, dance: 0 },
  happy: { crouch: 0, raise: 0.25, splay: 1.05, tremble: 0, abdomen: 0.7, wiggle: 1, shield: 0, dance: 1 },
  sleepy: { crouch: 1, raise: -0.15, splay: 0.8, tremble: 0, abdomen: -0.2, wiggle: 0, shield: 0, dance: 0 },
};

/** Stand-in for the old face API: the game sets moods and where she "looks". */
class Mood {
  constructor() {
    this.name = "neutral";
    this.target = MOODS.neutral;
    this.state = { ...MOODS.neutral };
    this.lookTarget = { x: 0, y: 0 };
    this.look = { x: 0, y: 0 };
    this.giggle = 0;
    this.openness = 1;
    this.nextBlink = 0;
    this.blink = 0;
  }
  set(name) {
    if (MOODS[name]) {
      this.name = name;
      this.target = MOODS[name];
    }
  }
  update(dt) {
    const k = 1 - Math.exp(-dt * 7);
    for (const key of Object.keys(this.state)) this.state[key] += (this.target[key] - this.state[key]) * k;
    this.look.x += (this.lookTarget.x - this.look.x) * (1 - Math.exp(-dt * 8));
    this.look.y += (this.lookTarget.y - this.look.y) * (1 - Math.exp(-dt * 8));
    this.giggle = Math.max(0, this.giggle - dt);
  }
}

function glowTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext("2d");
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, "rgba(255,255,255,1)");
  g.addColorStop(0.3, "rgba(190,255,235,0.7)");
  g.addColorStop(1, "rgba(120,255,210,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(canvas);
}

/** A point on an ellipsoid (center c, radii R) in direction d. */
const onEllipsoid = (c, R, d) => {
  const n = new THREE.Vector3(...d).normalize();
  return new THREE.Vector3(c.x + R.x * n.x, c.y + R.y * n.y, c.z + R.z * n.z);
};

export class Spider {
  constructor(radius) {
    const r = (this.r = radius);
    this.height = 0.62 * r; // front body center above the surface
    this.object = new THREE.Group();
    this.root = new THREE.Group();
    this.body = new THREE.Group();
    this.object.add(this.root);
    this.root.add(this.body);
    this.face = new Mood();
    this.faceTilt = 0.25;
    this.time = 0;
    this.hopT = -1;
    this.waving = false;
    this.dancing = false;
    this.velocity = new THREE.Vector3();
    this.prevPos = null;
    this.speed = 0;
    this.gaitPhase = 0;
    this.shine = 0;
    this.uniforms = sharedUniforms();
    const U = this.uniforms;

    // Front body (cephalothorax), waist, and the big raised abdomen.
    this.cephC = new THREE.Vector3(0, 0.02 * r, 0.5 * r);
    this.cephR = new THREE.Vector3(0.5 * r, 0.44 * r, 0.48 * r);
    const bodyMat = toonMaterial(U, { key: 'body', top: 0x6e4a33, bottom: 0x2a1b11, gloss: 0.45, rim: 0.35, irid: 0.12 });
    const sphere = new THREE.SphereGeometry(1, 64, 48);
    const ceph = new THREE.Mesh(sphere, bodyMat);
    ceph.position.copy(this.cephC);
    ceph.scale.copy(this.cephR);
    this.head = ceph;

    const waist = new THREE.Mesh(sphere, bodyMat);
    waist.position.set(0, 0.08 * r, 0.06 * r);
    waist.scale.setScalar(0.22 * r);

    // Abdomen markings: a folium leaf down the back and paired pale spots.
    const abdomenMat = toonMaterial(U, {
      key: 'abdomen',
      top: 0x775036,
      bottom: 0x2b1c12,
      gloss: 0.4,
      rim: 0.35,
      irid: 0.12,
      colors: { uBelly: 0x33231a, uHeart: 0xc9a77f, uDot: 0xe3cfb1, uEdge: 0x3a2417 },
      extra: {
        color: /* glsl */ `
          vec3 p = normalize(vLocal);
          // Folium: the scalloped leaf pattern many real spiders carry down the back.
          float along = -p.z;
          float halfW = (0.2 + 0.07 * sin(along * 15.0)) * smoothstep(-0.95, -0.2, -abs(along + 0.05) * 1.3);
          float top = smoothstep(0.05, 0.4, p.y);
          float leaf = (1.0 - smoothstep(halfW - 0.02, halfW + 0.02, abs(p.x))) * top;
          float edge = (1.0 - smoothstep(halfW + 0.02, halfW + 0.07, abs(p.x))) * top - leaf;
          float heart = leaf;
          // Paired pale spots along the sides of the leaf.
          float dots = 0.0;
          for (int k = 0; k < 4; k++) {
            float zz = 0.35 - float(k) * 0.28;
            vec3 dl = normalize(vec3( 0.38, 0.75 - abs(zz) * 0.3, zz));
            vec3 dr = normalize(vec3(-0.38, 0.75 - abs(zz) * 0.3, zz));
            dots = max(dots, 1.0 - smoothstep(0.045, 0.06, distance(p, dl)));
            dots = max(dots, 1.0 - smoothstep(0.045, 0.06, distance(p, dr)));
          }
          float belly = smoothstep(-0.2, -0.6, p.y);
          diffuseColor.rgb = mix(diffuseColor.rgb, uBelly, belly);
          diffuseColor.rgb = mix(diffuseColor.rgb, uEdge, clamp(edge, 0.0, 1.0));
          diffuseColor.rgb = mix(diffuseColor.rgb, uHeart, heart);
          diffuseColor.rgb = mix(diffuseColor.rgb, uDot, dots);
          float markGlow = heart * 0.06 + dots * 0.06;`,
        light: /* glsl */ `outgoingLight += diffuseColor.rgb * markGlow * (0.12 * litMask + uGlow);`,
      },
    });
    const abdomen = new THREE.Mesh(sphere, abdomenMat);
    this.abdomenBase = new THREE.Vector3(0, 0.3 * r, -0.5 * r);
    abdomen.position.copy(this.abdomenBase);
    abdomen.scale.set(0.86 * r, 0.8 * r, 0.9 * r);
    abdomen.rotation.x = 0.18;
    this.abdomen = abdomen;
    this.abdomenMat = abdomenMat;

    // Ink outlines for the body parts.
    const ol = outlineMaterial(0.035);
    const mkOutline = (mesh) => {
      const o = new THREE.Mesh(sphere, ol);
      o.position.copy(mesh.position);
      o.scale.copy(mesh.scale);
      o.rotation.copy(mesh.rotation);
      return o;
    };
    this.headOutline = mkOutline(ceph);
    this.abdomenOutline = mkOutline(abdomen);
    for (const m of [ceph, waist, abdomen]) {
      m.castShadow = true;
      m.receiveShadow = true;
    }
    this.body.add(ceph, waist, abdomen, this.headOutline, this.abdomenOutline);

    // Eye-dots: no face, just glowing beads that catch the flashlight.
    this.eyeMat = new THREE.MeshStandardMaterial({ color: COLORS.eye, emissive: COLORS.mint, emissiveIntensity: 0, roughness: 0.08, metalness: 0.1 });
    const eyeGeo = new THREE.SphereGeometry(1, 24, 16);
    const eyeDirs = [
      { d: [0.3, 0.22, 0.93], s: 0.11 },
      { d: [-0.3, 0.22, 0.93], s: 0.11 },
      { d: [0.55, 0.5, 0.67], s: 0.045 },
      { d: [-0.55, 0.5, 0.67], s: 0.045 },
      { d: [0.2, 0.72, 0.66], s: 0.038 },
      { d: [-0.2, 0.72, 0.66], s: 0.038 },
    ];
    const glow = glowTexture();
    this.eyes = eyeDirs.map(({ d, s }, i) => {
      const local = onEllipsoid(new THREE.Vector3(), this.cephR, d);
      const bead = new THREE.Mesh(eyeGeo, this.eyeMat);
      bead.receiveShadow = true;
      bead.position.copy(local).add(this.cephC);
      bead.scale.setScalar(s * r);
      this.body.add(bead);
      let sprite = null;
      if (i < 2) {
        sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow, color: 0x7dffd8, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
        sprite.position.copy(bead.position).addScaledVector(new THREE.Vector3(...d).normalize(), s * r * 1.2);
        sprite.scale.setScalar(0.3 * r);
        sprite.renderOrder = 3;
        this.body.add(sprite);
      }
      return { local: bead.position.clone(), bead, sprite };
    });

    // Eight smooth tapered legs (world space so feet stay planted).
    this.legGroup = new THREE.Group();
    this.object.add(this.legGroup);
    const legMat = toonMaterial(U, {
      key: 'leg',
      top: 0x6f4b33,
      bottom: 0x2c1c12,
      along: true,
      irid: 0.1,
      colors: { uBand: 0xbf9b77, uSock: 0x1e130c },
      gloss: 0.8,
      rim: 0.5,
      extra: {
        color: /* glsl */ `
          // Real spider legs are ringed: pale bands at each joint, dark tips.
          float band = 0.0;
          band = max(band, smoothstep(0.30, 0.31, vT) * (1.0 - smoothstep(0.37, 0.38, vT)));
          band = max(band, smoothstep(0.55, 0.56, vT) * (1.0 - smoothstep(0.61, 0.62, vT)));
          band = max(band, smoothstep(0.74, 0.75, vT) * (1.0 - smoothstep(0.79, 0.80, vT)));
          diffuseColor.rgb = mix(diffuseColor.rgb, uBand, band);
          diffuseColor.rgb = mix(diffuseColor.rgb, uSock, smoothstep(0.86, 0.9, vT));`,
      },
    });
    const legOutline = outlineMaterial(0.35, { perVertexRadius: true });
    // Outline width scales with the tube radius (aRad is radius / r).
    legOutline.uniforms.uWidth.value = 0.22 * r;
    this.l1 = 0.95 * r;
    this.l2 = 1.05 * r;
    this.legs = [];
    const attach = [0.7, 0.3, -0.05, -0.4];
    const restAngles = [34, 70, 108, 142].map(THREE.MathUtils.degToRad);
    const reach = [1.85, 1.75, 1.75, 1.85];
    for (const side of [1, -1]) {
      restAngles.forEach((a, i) => {
        const hip = onEllipsoid(this.cephC, this.cephR, [side * 0.95, -0.35, attach[i]]);
        const tube = new LegTube(r, legMat, legOutline);
        this.legGroup.add(tube.mesh, tube.outline);
        this.legs.push({
          side,
          index: i,
          group: (i + (side > 0 ? 0 : 1)) % 2,
          hip,
          rest: new THREE.Vector3(side * Math.sin(a) * reach[i] * r, 0, this.cephC.z + Math.cos(a) * reach[i] * r),
          foot: new THREE.Vector3(),
          from: new THREE.Vector3(),
          to: new THREE.Vector3(),
          stepping: false,
          t: 0,
          override: null,
          tube,
        });
      });
    }
    this.onStep = null;
    this._v = Array.from({ length: 8 }, () => new THREE.Vector3());
  }

  get position() {
    return this.root.position;
  }

  center(out = new THREE.Vector3()) {
    return this.body.localToWorld(out.copy(this.cephC).add(this.abdomenBase).multiplyScalar(0.5));
  }

  /** Direction the eye-dots face, in world space. */
  faceNormal(out = new THREE.Vector3()) {
    out.set(0, Math.sin(this.faceTilt), Math.cos(this.faceTilt));
    return out.applyQuaternion(this.root.quaternion).normalize();
  }

  setPose(surfacePoint, normal, heading, dt, turnRate = 10) {
    this.root.position.copy(surfacePoint);
    const up = tmpA.copy(normal).normalize();
    const fwd = tmpB.copy(heading).addScaledVector(up, -heading.dot(up));
    if (fwd.lengthSq() < 1e-8) fwd.set(0, 0, 1).applyQuaternion(this.root.quaternion).addScaledVector(up, -up.dot(fwd));
    fwd.normalize();
    const right = tmpC.crossVectors(up, fwd).normalize();
    fwd.crossVectors(right, up);
    tmpM.makeBasis(right, up, fwd);
    tmpQ.setFromRotationMatrix(tmpM);
    if (dt <= 0) this.root.quaternion.copy(tmpQ);
    else this.root.quaternion.slerp(tmpQ, 1 - Math.exp(-dt * turnRate));
  }

  hop(amount = 1) {
    this.hopT = 0;
    this.hopAmp = amount;
  }

  resetFeet() {
    this.root.updateMatrixWorld(true);
    for (const leg of this.legs) {
      this.restWorld(leg, leg.foot);
      leg.stepping = false;
    }
    this.prevPos = this.root.position.clone();
  }

  restWorld(leg, out, lead = null) {
    const m = this.face.state;
    out.copy(leg.rest);
    out.x *= m.splay;
    out.z = this.cephC.z + (out.z - this.cephC.z) * (0.85 + 0.15 * m.splay);
    if (lead) out.add(lead);
    return this.root.localToWorld(out);
  }

  /** Light info for the toon shader: flashlight position in view space and how lit she is. */
  setLight(viewPos, amount) {
    this.uniforms.uLightView.value.copy(viewPos);
    this.uniforms.uLit.value = THREE.MathUtils.clamp(amount, 0, 1);
  }

  update(dt) {
    this.time += dt;
    const r = this.r;
    const t = this.time;
    this.face.update(dt);
    const m = this.face.state;
    this.uniforms.uTime.value = t;

    if (this.prevPos) {
      tmpA.subVectors(this.root.position, this.prevPos).divideScalar(Math.max(dt, 1e-4));
      this.velocity.lerp(tmpA, 1 - Math.exp(-dt * 12));
    }
    this.prevPos = (this.prevPos || new THREE.Vector3()).copy(this.root.position);
    this.speed = this.velocity.length();
    const moving = this.speed > 0.02;
    this.gaitPhase += dt * (moving ? 6 + this.speed * 14 : 0);

    // Body language.
    const dance = Math.max(m.dance, this.dancing ? 1 : 0);
    let lift = this.height * (1 - 0.35 * m.crouch) + (moving ? 0.06 * r * Math.abs(Math.sin(this.gaitPhase)) : 0.02 * r * Math.sin(t * 3.2));
    lift += dance * 0.2 * r * Math.abs(Math.sin(t * 7));
    let squash = 1;
    if (this.hopT >= 0) {
      this.hopT += dt / 0.4;
      const p = Math.min(this.hopT, 1);
      lift += 0.9 * r * (this.hopAmp ?? 1) * Math.sin(Math.PI * p);
      squash = p < 0.15 ? 1 - (0.15 - p) * 1.4 : p > 0.85 ? 1 - (p - 0.85) * 1.5 : 1.06;
      if (this.hopT >= 1) this.hopT = -1;
    }
    const tremble = m.tremble * 0.012 * r;
    this.body.position.set(Math.sin(t * 61) * tremble, lift + Math.sin(t * 47) * tremble, Math.sin(t * 53) * tremble * 0.5);
    const breathe = 1 + 0.02 * Math.sin(t * 2 * Math.PI * 1.1);
    this.body.scale.set(1 / Math.sqrt(squash), squash, 1 / Math.sqrt(squash));
    const localVel = tmpA.copy(this.velocity).applyQuaternion(tmpQ.copy(this.root.quaternion).invert());
    const lean = Math.max(-0.25, Math.min(0.25, localVel.z * 0.2));
    this.body.rotation.x = THREE.MathUtils.lerp(this.body.rotation.x, lean - 0.38 * m.raise, 1 - Math.exp(-dt * 6));
    this.body.rotation.y = dance * 0.22 * Math.sin(t * 7) + 0.18 * m.wiggle * Math.sin(t * 9);
    // "Looking" without a face: the front body turns a little toward the target.
    this.head.rotation.set(-0.12 * this.face.look.y, 0.22 * this.face.look.x, 0);
    this.headOutline.rotation.copy(this.head.rotation);
    // Abdomen raises and wiggles (the dance), and breathes.
    const ab = this.abdomen;
    ab.rotation.x = 0.18 + 0.4 * m.abdomen + dance * 0.15 * Math.sin(t * 14);
    ab.rotation.z = 0.25 * m.wiggle * Math.sin(t * 11) + (this.face.giggle > 0 ? 0.15 * Math.sin(t * 40) : 0);
    ab.scale.set(0.86 * r * breathe, 0.8 * r * breathe, 0.9 * r);
    ab.position.copy(this.abdomenBase).add(tmpB.set(0, 0.12 * r * m.abdomen, 0));
    this.abdomenOutline.position.copy(ab.position);
    this.abdomenOutline.rotation.copy(ab.rotation);
    this.abdomenOutline.scale.copy(ab.scale);
    this.abdomenMat.userData.own.uGlow.value = 0.2 * dance + 0.5 * this.shine;
    this.root.updateMatrixWorld(true);

    // Gait: alternating tetrapod; feet step when they drift from their rest spot.
    const up = (this._up ||= new THREE.Vector3()).set(0, 1, 0).applyQuaternion(this.root.quaternion);
    const planePoint = this.root.position;
    const stepDur = moving ? Math.max(0.07, 0.16 - this.speed * 0.05) : 0.18;
    const threshold = (moving ? 0.5 : 0.3) * r + this.speed * 0.04;
    const groupStepping = [0, 0];
    for (const leg of this.legs) if (leg.stepping) groupStepping[leg.group]++;
    const leadLocal = tmpC.copy(this.velocity).multiplyScalar(stepDur * 1.2).applyQuaternion(tmpQ.copy(this.root.quaternion).invert()).clone();
    for (const leg of this.legs) {
      // Front legs: raised to shield from the light, or waving hello, or dancing.
      const front = leg.index === 0;
      const shieldAmt = front ? m.shield : 0;
      const waveIt = this.waving && front && leg.side > 0;
      const danceIt = dance > 0.3 && leg.index <= 1;
      if (shieldAmt > 0.3 || waveIt || danceIt) {
        const o = (leg.override ||= new THREE.Vector3());
        if (waveIt) o.set(0.9 * r, 1.1 * r + 0.35 * r * Math.sin(t * 12), this.cephC.z + 1.3 * r);
        else if (danceIt) {
          const ph = t * 7 + (leg.side > 0 ? 0 : Math.PI) + leg.index * 0.8;
          o.set(leg.side * (1.1 + 0.25 * leg.index) * r, (0.7 + 0.45 * Math.max(0, Math.sin(ph))) * r, this.cephC.z + (1.35 - 0.4 * leg.index) * r);
        } else o.set(leg.side * 0.55 * r, (0.4 + 0.75 * shieldAmt) * r, this.cephC.z + 1.25 * r);
        this.body.localToWorld(o);
        leg.foot.lerp(o, 1 - Math.exp(-dt * 16));
        leg.raised = true;
        continue;
      }
      if (leg.raised) {
        leg.raised = false;
        leg.override = null;
        leg.stepping = true;
        leg.t = 0;
        leg.from.copy(leg.foot);
        this.restWorld(leg, leg.to);
      }
      const desired = this.restWorld(leg, this._v[0], leadLocal);
      desired.addScaledVector(up, -tmpA.subVectors(desired, planePoint).dot(up));
      if (!leg.stepping) {
        const drift = leg.foot.distanceTo(desired);
        const otherBusy = groupStepping[1 - leg.group] > 0;
        if ((drift > threshold && !otherBusy) || drift > threshold * 3) {
          leg.stepping = true;
          leg.t = 0;
          leg.from.copy(leg.foot);
          leg.to.copy(desired);
          groupStepping[leg.group]++;
        }
      } else {
        leg.to.lerp(desired, 1 - Math.exp(-dt * 20));
      }
      if (leg.stepping) {
        leg.t += dt / stepDur;
        const p = Math.min(leg.t, 1);
        const e = p * p * (3 - 2 * p);
        leg.foot.lerpVectors(leg.from, leg.to, e).addScaledVector(up, Math.sin(Math.PI * p) * 0.45 * r);
        if (leg.t >= 1) {
          leg.stepping = false;
          leg.foot.copy(leg.to);
          if (this.onStep) this.onStep(leg);
        }
      }
    }

    // IK + smooth leg tubes: hip -> knee (high, out) -> ankle -> tip.
    const hipW = this._v[1], knee = this._v[2], reachP = this._v[3], pole = this._v[4], ankle = this._v[5], side = this._v[6];
    const center = this.body.localToWorld(this._v[7].copy(this.cephC));
    for (const leg of this.legs) {
      this.body.localToWorld(hipW.copy(leg.hip));
      pole.subVectors(hipW, center);
      pole.addScaledVector(up, -pole.dot(up)).normalize();
      side.copy(pole);
      pole.multiplyScalar(0.9).addScaledVector(up, 0.8).normalize();
      solveKnee(hipW, leg.foot, this.l1, this.l2, pole, knee, reachP);
      ankle.lerpVectors(knee, reachP, 0.6).addScaledVector(up, 0.05 * r).addScaledVector(side, 0.04 * r);
      leg.tube.update(hipW, knee, ankle, reachP, up);
    }

    this.updateEyes();
  }

  setShine(amount) {
    this.shine = amount;
  }

  updateEyes() {
    const s = Math.min(1, this.shine);
    this.eyeMat.emissiveIntensity = 1.2 * s;
    for (const eye of this.eyes) {
      if (!eye.sprite) continue;
      eye.sprite.material.opacity = Math.min(0.85, s);
      eye.sprite.scale.setScalar(this.r * (0.12 + 0.14 * s));
    }
  }

  eyeWorld(i, out = new THREE.Vector3()) {
    return this.body.localToWorld(out.copy(this.eyes[i].local));
  }
}
